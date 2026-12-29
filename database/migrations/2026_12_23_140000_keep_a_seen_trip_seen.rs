//! A shared trip a friend has looked at stays looked at for as long as they could open it. The grants alone
//! cannot say how long that is: once the one they looked through is withdrawn or expires, another that covered them
//! all along looks newer than their last look.
//!
//! `social_activity` already gets a `share` row for each account at the moment its access to a trip begins, and none
//! while it goes on. The row now keeps that moment (`open_since`, the grant's own `created_at`, so that it compares
//! with `users.shared_seen_at`) and the transaction (`open_by`, what the web list's receipt is compared with).
//! `trip_shares_with_seen` reads them for a trip that would otherwise be unseen. `shared_at` stays the grants' own.
//!
//! Both are empty on the rows of requests and acceptances, and on the shares from before this migration, which keep
//! the old rule. It only adds, and the functions keep their signatures, so the release before keeps working.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE social_activity ADD COLUMN open_since timestamp(6), ADD COLUMN open_by xid8",
        // As `…_create_social_activity` made it, but the share row keeps when and by which transaction access began.
        "CREATE OR REPLACE FUNCTION grant_changed() RETURNS trigger LANGUAGE plpgsql AS $$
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
                     INSERT INTO social_activity(kind,actor,recipients,pairs,trip_id,open_since,open_by)
                     VALUES('share',s.owner_id,batch.notified,batch.pairs,s.trip_id,s.created_at,s.granted_by);
                 END IF;
                 PERFORM wake_accounts(batch.viewers,expired);
             END LOOP;
             RETURN NULL;
         END $$",
        // Seen if a grant in force was seen, as before, or else if the access now going on was: the account's
        // newest share row for the trip, and only under the friendship it was written for. The inner `OFFSET 0`
        // keeps that lookup on the trip's index, and it is only made for a trip the grants call unseen. That the
        // row's friendship still exists is one lookup by its id: a friendship that ends is deleted, and
        // `friends_of` here would read all of the viewer's friendships for every trip.
        "CREATE OR REPLACE FUNCTION trip_shares_with_seen(viewer bigint)
         RETURNS TABLE (trip_id bigint, share_id uuid, owner_id bigint, hide_ends_m smallint, gpx boolean, shared_at timestamp, unseen boolean)
         LANGUAGE sql STABLE AS $$
             SELECT r.*, CASE WHEN
                 CASE WHEN u.shared_seen_snapshot IS NULL THEN
                     u.shared_seen_at IS NULL OR r.shared_at>u.shared_seen_at
                     ELSE NOT EXISTS (
                         SELECT 1 FROM trip_shares s
                          WHERE s.trip_id=r.trip_id AND (s.id=r.share_id OR s.kind='all_friends')
                            AND (s.expires_at IS NULL OR s.expires_at>statement_timestamp())
                            AND CASE WHEN s.granted_by IS NULL OR s.granted_by=pg_current_xact_id_if_assigned()
                                THEN s.created_at<=u.shared_seen_at
                                ELSE pg_visible_in_snapshot(s.granted_by,u.shared_seen_snapshot) END
                     ) END
                 THEN u.shared_seen_at IS NULL OR NOT EXISTS (
                     SELECT 1 FROM (
                         SELECT a.open_since, a.open_by, a.pairs[array_position(a.recipients,viewer)] AS pair
                           FROM (
                               SELECT * FROM social_activity
                                WHERE social_activity.trip_id=r.trip_id AND recipients @> ARRAY[viewer] OFFSET 0
                           ) a
                          ORDER BY a.id DESC LIMIT 1
                     ) latest
                     JOIN friendships f ON f.id=latest.pair
                     WHERE CASE WHEN u.shared_seen_snapshot IS NULL OR latest.open_by=pg_current_xact_id_if_assigned()
                         THEN latest.open_since<=u.shared_seen_at
                         ELSE pg_visible_in_snapshot(latest.open_by,u.shared_seen_snapshot) END
                 )
                 ELSE false END
               FROM trip_shares_readable_by(viewer) r CROSS JOIN users u WHERE u.id=viewer
         $$",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}
