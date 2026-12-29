//! Changes at the row boundary cover ordinary writes, conditional writes and foreign-key cascades alike.
//! A group grant captures the eligible friendships in bounded batches. No jobs or network calls in a writer.

use laravel::db::Transaction;

/// Install the journal without generating notifications for existing relationships or trips.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        // Match trip_shares.created_at exactly, including grants created in the same millisecond.
        "ALTER TABLE users ALTER COLUMN shared_seen_at TYPE timestamp(6)",
        "CREATE OR REPLACE FUNCTION trip_shares_readable_by(viewer bigint)
         RETURNS TABLE (trip_id bigint, share_id uuid, owner_id bigint, hide_ends_m smallint, gpx boolean, shared_at timestamp)
         LANGUAGE sql STABLE AS $$
             SELECT DISTINCT ON (c.trip_id)
                    c.trip_id, c.id, c.owner_id, c.hide_ends_m, c.gpx,
                    min(c.created_at) OVER (PARTITION BY c.trip_id)
               FROM (
                   SELECT s.trip_id, s.id, s.owner_id, s.hide_ends_m, s.gpx, s.created_at, 0 AS rank
                     FROM friends_of(viewer) f
                     JOIN trip_shares s ON s.friendship_id = f.friendship_id AND s.kind = 'friend' AND (s.expires_at IS NULL OR s.expires_at>statement_timestamp())
                                       -- A friendship has two ends; only the friend's own shares are read, never the viewer's.
                                       AND s.owner_id = f.friend_id
                   UNION ALL
                   SELECT s.trip_id, s.id, s.owner_id, s.hide_ends_m, s.gpx, s.created_at, 1
                     FROM friends_of(viewer) f
                     JOIN trip_shares s ON s.owner_id = f.friend_id AND s.kind = 'all_friends' AND (s.expires_at IS NULL OR s.expires_at>statement_timestamp())
               ) c
               JOIN trips t ON t.id = c.trip_id AND t.ended_at IS NOT NULL
              ORDER BY c.trip_id, c.rank
         $$",

        // xmin changes on every edit. Keep the inserting transaction only on new grants.
        "ALTER TABLE trip_shares ADD COLUMN granted_by xid8",
        // A finite grant can predate this migration or the worker. Keep one pending deadline
        // on the grant itself, without generating activity or an outbox backlog while disabled.
        "ALTER TABLE trip_shares ADD COLUMN expiry_pending boolean NOT NULL DEFAULT false",
        "UPDATE trip_shares SET expiry_pending=true WHERE kind<>'view' AND expires_at>statement_timestamp()",
        "CREATE INDEX pending_grant_expiry ON trip_shares(expires_at,id) WHERE expiry_pending",
        "CREATE FUNCTION track_grant_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             NEW.expiry_pending := NEW.kind<>'view' AND NEW.expires_at IS NOT NULL
                                   AND NEW.expires_at>statement_timestamp();
             RETURN NEW;
         END $$",
        "CREATE TRIGGER track_expiry BEFORE INSERT OR UPDATE OF expires_at ON trip_shares
         FOR EACH ROW EXECUTE FUNCTION track_grant_expiry()",
        "ALTER TABLE trip_shares ALTER COLUMN granted_by SET DEFAULT pg_current_xact_id()",
        "ALTER TABLE users ADD COLUMN shared_seen_snapshot pg_snapshot",
        "CREATE TABLE shared_list_receipts (
             viewer bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
             through_at timestamp(6) NOT NULL,
             visible pg_snapshot NOT NULL,
             PRIMARY KEY(viewer,through_at)
         )",
        // A transaction older than the displayed list can commit after it. A single visible covering grant
        // is enough, including an older group grant underneath a newer direct cut.
        "CREATE FUNCTION trip_shares_with_seen(viewer bigint)
         RETURNS TABLE (trip_id bigint, share_id uuid, owner_id bigint, hide_ends_m smallint, gpx boolean, shared_at timestamp, unseen boolean)
         LANGUAGE sql STABLE AS $$
             SELECT r.*, CASE WHEN u.shared_seen_snapshot IS NULL THEN
                 u.shared_seen_at IS NULL OR r.shared_at>u.shared_seen_at
                 ELSE NOT EXISTS (
                     SELECT 1 FROM trip_shares s
                      WHERE s.trip_id=r.trip_id AND (s.id=r.share_id OR s.kind='all_friends')
                        AND (s.expires_at IS NULL OR s.expires_at>statement_timestamp())
                        AND CASE WHEN s.granted_by IS NULL OR s.granted_by=pg_current_xact_id_if_assigned()
                            THEN s.created_at<=u.shared_seen_at
                            ELSE pg_visible_in_snapshot(s.granted_by,u.shared_seen_snapshot) END
                 ) END
               FROM trip_shares_readable_by(viewer) r CROSS JOIN users u WHERE u.id=viewer
         $$",
        "CREATE TABLE social_activity (
             id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
             kind text NOT NULL CHECK (kind IN ('request','accepted','share')),
             actor bigint NOT NULL,
             recipients bigint[] NOT NULL,
             pairs bigint[] NOT NULL,
             relationship bigint REFERENCES friendships(id) ON DELETE CASCADE,
             trip_id bigint REFERENCES trips(id) ON DELETE CASCADE,
             CHECK (cardinality(recipients) BETWEEN 1 AND 128 AND cardinality(recipients) = cardinality(pairs)),
             CHECK ((kind='share') = (trip_id IS NOT NULL) AND (kind='share') = (relationship IS NULL)),
             UNIQUE (relationship, kind)
         )",
        "CREATE INDEX social_activity_trip ON social_activity(trip_id)",
        "CREATE INDEX social_activity_audience ON social_activity USING gin(recipients)",
        "CREATE TABLE activity_reads (
             recipient bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
             activity bigint NOT NULL REFERENCES social_activity(id) ON DELETE CASCADE,
             PRIMARY KEY (recipient,activity)
         )",
        "CREATE INDEX activity_reads_activity ON activity_reads(activity)",
        // No recipient FK here. A cascade may already have locked the peer, and publication rechecks sessions.
        "CREATE TABLE update_outbox (
             id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
             recipients bigint[] NOT NULL,
             due timestamptz NOT NULL DEFAULT clock_timestamp(),
             lease uuid,
             after_session text NOT NULL DEFAULT '',
             retry_session text,
             attempts integer NOT NULL DEFAULT 0,
             expiry uuid,
             CHECK (cardinality(recipients) BETWEEN 1 AND 128)
         )",
        "CREATE INDEX update_lease ON update_outbox(lease) WHERE lease IS NOT NULL",
        "CREATE INDEX update_due ON update_outbox(due,id)",
        "CREATE INDEX update_expiry ON update_outbox(expiry) WHERE expiry IS NOT NULL",
        "CREATE INDEX update_single ON update_outbox((recipients[1]),due) WHERE cardinality(recipients)=1",
        "CREATE FUNCTION wake_accounts(ids bigint[], grant_id uuid DEFAULT NULL)
         RETURNS void LANGUAGE plpgsql AS $$
         BEGIN
             IF current_setting('turlink.updates',true) = 'on' AND cardinality(ids)>0 THEN
                 INSERT INTO update_outbox(recipients,expiry) VALUES(ids,grant_id);
             END IF;
         END $$",
        "CREATE FUNCTION account_removed() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             IF current_setting('turlink.updates',true)='on' THEN
                 INSERT INTO update_outbox(recipients)
                 SELECT array_agg(peer) FROM (
                     SELECT peer,(row_number() OVER ()-1)/128 AS bucket FROM (
                         SELECT requester_id AS peer FROM friendships WHERE addressee_id=OLD.id
                         UNION ALL SELECT addressee_id FROM friendships WHERE requester_id=OLD.id
                     ) peers
                 ) batches GROUP BY bucket;
             END IF;
             RETURN OLD;
         END $$",
        "CREATE TRIGGER account_removal BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION account_removed()",
        "CREATE FUNCTION relationship_changed() RETURNS trigger LANGUAGE plpgsql AS $$
         DECLARE f friendships = COALESCE(NEW, OLD);
         BEGIN
             -- Account deletion already captured its whole audience before the FK cascade.
             IF TG_OP='DELETE' AND pg_trigger_depth()>1 THEN RETURN NULL; END IF;
             IF TG_OP='UPDATE' AND OLD.state = NEW.state THEN RETURN NULL; END IF;
             IF TG_OP <> 'DELETE' THEN
                 DELETE FROM social_activity WHERE relationship=f.id AND kind='request';
                 IF f.state='pending' THEN
                     INSERT INTO social_activity(kind,actor,recipients,pairs,relationship)
                     VALUES('request',f.requester_id,ARRAY[f.addressee_id],ARRAY[f.id],f.id);
                 ELSIF TG_OP='UPDATE' THEN
                     INSERT INTO social_activity(kind,actor,recipients,pairs,relationship)
                     VALUES('accepted',f.addressee_id,ARRAY[f.requester_id],ARRAY[f.id],f.id);
                 END IF;
             END IF;
             PERFORM wake_accounts(ARRAY[f.addressee_id]);
             PERFORM wake_accounts(ARRAY[f.requester_id]);
             RETURN NULL;
         END $$",
        "CREATE TRIGGER relationship_change AFTER INSERT OR UPDATE OF state OR DELETE ON friendships
         FOR EACH ROW EXECUTE FUNCTION relationship_changed()",
        "CREATE FUNCTION own_list_changed() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             IF TG_TABLE_NAME='blocks' THEN
                 PERFORM wake_accounts(ARRAY[COALESCE(NEW.blocker_id,OLD.blocker_id)]);
             ELSIF TG_TABLE_NAME='users' THEN
                 PERFORM wake_accounts(ARRAY[NEW.id]);
             ELSE
                 PERFORM wake_accounts(ARRAY[NEW.recipient]);
             END IF;
             RETURN NULL;
         END $$",
        "CREATE TRIGGER block_change AFTER INSERT OR DELETE ON blocks FOR EACH ROW EXECUTE FUNCTION own_list_changed()",
        "CREATE TRIGGER seen_change AFTER UPDATE OF shared_seen_at ON users FOR EACH ROW
         WHEN (OLD.shared_seen_at IS DISTINCT FROM NEW.shared_seen_at) EXECUTE FUNCTION own_list_changed()",
        "CREATE TRIGGER read_change AFTER INSERT ON activity_reads FOR EACH ROW EXECUTE FUNCTION own_list_changed()",
        // Existing direct coverage suppresses an alert for a broader grant and vice versa. The original
        // event remains visible through either grant, but never through a replacement friendship.
        "CREATE FUNCTION grant_changed() RETURNS trigger LANGUAGE plpgsql AS $$
         DECLARE s trip_shares = COALESCE(NEW,OLD);
                 batch record;
                 checked_at timestamptz;
                 expired uuid;
                 created boolean;
         BEGIN
             IF s.kind='view' THEN RETURN NULL; END IF;
             IF TG_OP<>'DELETE' AND NOT EXISTS (SELECT 1 FROM trip_shares WHERE id=s.id) THEN RETURN NULL; END IF;
             IF TG_OP='DELETE' AND pg_trigger_depth()>1 AND (
                 NOT EXISTS (SELECT 1 FROM users WHERE id=s.owner_id) OR
                 (s.kind='friend' AND NOT EXISTS (SELECT 1 FROM friendships WHERE id=s.friendship_id))
             ) THEN
                 IF s.expires_at IS NOT NULL THEN DELETE FROM update_outbox WHERE expiry=s.id; END IF;
                 RETURN NULL;
             END IF;
             IF TG_OP='UPDATE' THEN
                 IF (OLD.hide_ends_m,OLD.gpx,OLD.expires_at) IS NOT DISTINCT FROM
                    (NEW.hide_ends_m,NEW.gpx,NEW.expires_at) THEN
                     IF NOT (OLD.expiry_pending AND NOT NEW.expiry_pending) THEN RETURN NULL; END IF;
                     expired := s.id;
                 END IF;
             END IF;
             IF TG_OP <> 'INSERT' AND OLD.expires_at IS NOT NULL AND expired IS NULL THEN
                 DELETE FROM update_outbox WHERE expiry=OLD.id;
             END IF;
             PERFORM wake_accounts(ARRAY[s.owner_id],expired);
             IF s.kind='link' THEN RETURN NULL; END IF;
             -- The owner wakeup can block until an overlapping grant expires.
             checked_at := clock_timestamp();
             created := TG_OP='INSERT' OR (TG_OP='UPDATE' AND expired IS NULL AND OLD.expires_at <= checked_at);
             FOR batch IN
                 WITH audience AS (
                     SELECT f.friend_id, f.friendship_id, (row_number() OVER ()-1)/128 AS bucket,
                            created AND (s.expires_at IS NULL OR s.expires_at>checked_at) AND
                            NOT EXISTS (
                                SELECT 1 FROM trip_shares other WHERE other.trip_id=s.trip_id AND other.id<>s.id
                                AND (other.kind='all_friends' OR other.friendship_id=f.friendship_id)
                                AND (other.expires_at IS NULL OR other.expires_at>checked_at)
                            ) AS alert
                     FROM (
                         SELECT * FROM friends_of(s.owner_id) WHERE s.kind='all_friends'
                         UNION ALL
                         SELECT CASE WHEN requester_id=s.owner_id THEN addressee_id ELSE requester_id END,id
                         FROM friendships WHERE s.kind='friend' AND id=s.friendship_id AND state='accepted'
                     ) f
                 )
                 SELECT array_agg(friend_id) AS viewers,
                        array_agg(friend_id ORDER BY friendship_id) FILTER (WHERE alert) AS notified,
                        array_agg(friendship_id ORDER BY friendship_id) FILTER (WHERE alert) AS pairs
                 FROM audience GROUP BY bucket
             LOOP
                 IF batch.notified IS NOT NULL THEN
                     INSERT INTO social_activity(kind,actor,recipients,pairs,trip_id)
                     VALUES('share',s.owner_id,batch.notified,batch.pairs,s.trip_id);
                 END IF;
                 PERFORM wake_accounts(batch.viewers,expired);
             END LOOP;
             RETURN NULL;
         END $$",
        // An overlapping grant may expire while the replacement is still uncommitted. Evaluate the
        // audience at commit while the owner and trip are still locked. Deletes need the live cascade.
        "CREATE CONSTRAINT TRIGGER grant_change AFTER INSERT OR UPDATE ON trip_shares
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION grant_changed()",
        "CREATE TRIGGER grant_removed AFTER DELETE ON trip_shares
         FOR EACH ROW EXECUTE FUNCTION grant_changed()",
        // A later point edit can move a cut without touching the grant itself. Ignore ordinary uploads.
        "CREATE FUNCTION finished_route_changed() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             IF current_setting('turlink.updates',true)='on' THEN
                 INSERT INTO update_outbox(recipients)
                 SELECT array_agg(peer) FROM (
                     SELECT peer,(row_number() OVER ()-1)/128 AS bucket FROM (
                         SELECT CASE WHEN f.requester_id=NEW.user_id THEN f.addressee_id ELSE f.requester_id END AS peer
                         FROM trip_shares s JOIN friendships f ON f.id=s.friendship_id
                         WHERE s.trip_id=NEW.id AND (s.expires_at IS NULL OR s.expires_at>statement_timestamp())
                         UNION
                         SELECT f.friend_id FROM trip_shares s CROSS JOIN LATERAL friends_of(s.owner_id) f
                         WHERE s.trip_id=NEW.id AND s.kind='all_friends' AND
                               (s.expires_at IS NULL OR s.expires_at>statement_timestamp())
                     ) recipients
                 ) batches GROUP BY bucket;
             END IF;
             RETURN NULL;
         END $$",
        "CREATE TRIGGER finished_route_change AFTER UPDATE OF ended_at,point_count,name ON trips FOR EACH ROW
         WHEN ((OLD.ended_at IS NOT NULL OR NEW.ended_at IS NOT NULL) AND
               (OLD.ended_at,OLD.point_count,OLD.name) IS DISTINCT FROM (NEW.ended_at,NEW.point_count,NEW.name))
         EXECUTE FUNCTION finished_route_changed()",
        // Only the newest availability interval on this friendship may be acknowledged or displayed.
        "CREATE FUNCTION activity_for(viewer bigint, before_id bigint DEFAULT 9223372036854775807, target bigint DEFAULT NULL)
         RETURNS TABLE (id bigint, kind text, name text, username text, is_read boolean)
         LANGUAGE sql STABLE AS $$
           SELECT a.id,a.kind,u.name::text,u.username::text,r.activity IS NOT NULL
             FROM social_activity a JOIN users u ON u.id=a.actor
             LEFT JOIN activity_reads r ON r.recipient=viewer AND r.activity=a.id
            WHERE a.recipients @> ARRAY[viewer] AND a.id < before_id AND (target IS NULL OR a.id=target)
              AND CASE WHEN a.kind='share' THEN
                  a.pairs[array_position(a.recipients,viewer)] IN (SELECT friendship_id FROM friends_of(viewer))
                  AND a.trip_id IN (SELECT trip_id FROM trip_shares_readable_by(viewer))
                  AND NOT EXISTS (
                      SELECT 1 FROM social_activity b
                       WHERE b.trip_id=a.trip_id AND b.id>a.id AND b.recipients @> ARRAY[viewer]
                  )
              ELSE EXISTS (
                  SELECT 1 FROM friendships f WHERE f.id=a.relationship
                     AND ((a.kind='request' AND f.state='pending' AND f.addressee_id=viewer)
                       OR (a.kind='accepted' AND f.state='accepted' AND f.requester_id=viewer))
              ) END
            ORDER BY a.id DESC LIMIT 21
         $$",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}
