//! One recorder per trip, an explicit audience per epoch and immutable receipts for completed asks.
//! No backfill. An old trip has no device proof, even if it is still running.

use laravel::db::Transaction;

/// Install the shared live policy and cover terminal writes on either mount, including cascades.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE live_sources (
            trip_id bigint PRIMARY KEY REFERENCES trips(id) ON DELETE CASCADE,
            credential_hash text NOT NULL,
            epoch bigint NOT NULL DEFAULT 0,
            pulse bigint NOT NULL DEFAULT 0,
            verified_next_seq integer,
            projection_version bigint NOT NULL DEFAULT 0,
            grant_until timestamptz,
            source_until timestamptz,
            expiry_pending boolean NOT NULL DEFAULT false
        )",
        "CREATE INDEX live_expiry ON live_sources(least(source_until,grant_until),trip_id) WHERE expiry_pending",
        "CREATE TABLE live_grants (
            trip_id bigint NOT NULL REFERENCES live_sources(trip_id) ON DELETE CASCADE,
            friendship_id bigint NOT NULL REFERENCES friendships(id) ON DELETE CASCADE,
            viewer_id bigint NOT NULL,
            epoch bigint NOT NULL,
            PRIMARY KEY(trip_id,friendship_id)
        )",
        "CREATE INDEX live_viewer ON live_grants(viewer_id,trip_id)",
        "CREATE INDEX live_friendship ON live_grants(friendship_id)",
        // A retry after cancellation, rename or erasure must never create a replacement request.
        "CREATE TABLE live_request_receipts (
            owner_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            operation uuid NOT NULL,
            intent_hash text NOT NULL,
            status smallint NOT NULL CHECK (status IN (201,412,422)),
            friendship_id bigint,
            CHECK ((status=201) = (friendship_id IS NOT NULL)),
            PRIMARY KEY(owner_id,operation)
        )",
        // Recheck both ends, even though the grant also stores the viewer for indexed discovery.
        // Current grants follow committed state even with clock skew. Only expiry reconstructs an earlier audience.
        "CREATE FUNCTION live_access(at_time timestamptz, historical boolean DEFAULT false)
         RETURNS TABLE (trip_id bigint, owner_id bigint, viewer_id bigint, epoch bigint,
                        projection_version bigint, deadline timestamptz)
         LANGUAGE sql STABLE AS $$
           SELECT t.id,t.user_id,g.viewer_id,s.epoch,s.projection_version,least(s.source_until,s.grant_until)
             FROM live_grants g JOIN live_sources s ON s.trip_id=g.trip_id AND s.epoch=g.epoch
             JOIN trips t ON t.id=g.trip_id AND t.ended_at IS NULL AND s.verified_next_seq=t.next_seq
             JOIN friendships f ON f.id=g.friendship_id AND f.state='accepted'
              AND (NOT historical OR f.accepted_at<=at_time)
              AND ((f.requester_id=t.user_id AND f.addressee_id=g.viewer_id)
                OR (f.addressee_id=t.user_id AND f.requester_id=g.viewer_id))
            WHERE s.grant_until>at_time AND s.source_until>at_time
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id=t.user_id AND blocked_id=g.viewer_id)
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocked_id=t.user_id AND blocker_id=g.viewer_id)
         $$",
        // Use the previous audience before revocation. A pending peer receives only relationship hints.
        "CREATE FUNCTION wake_live(walk bigint, at_time timestamptz, historical boolean DEFAULT false) RETURNS void LANGUAGE plpgsql AS $$
         BEGIN
             IF current_setting('turlink.updates',true)='on' THEN
                 INSERT INTO update_outbox(recipients)
                 SELECT array_agg(recipient) FROM (
                     SELECT recipient,(row_number() OVER ()-1)/128 AS batch FROM (
                         SELECT user_id AS recipient FROM trips WHERE id=walk
                         UNION ALL SELECT viewer_id FROM live_access(at_time,historical) WHERE trip_id=walk
                     ) audience
                 ) batches GROUP BY batch;
             END IF;
         END $$",
        "CREATE FUNCTION wake_expired_live() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             PERFORM wake_live(OLD.trip_id,least(OLD.source_until,OLD.grant_until)-interval '1 microsecond',true);
             RETURN NULL;
         END $$",
        "CREATE TRIGGER expired_live AFTER UPDATE OF expiry_pending ON live_sources
         FOR EACH ROW WHEN (OLD.expiry_pending AND NOT NEW.expiry_pending AND OLD.epoch=NEW.epoch)
         EXECUTE FUNCTION wake_expired_live()",
        "CREATE FUNCTION retire_live_walk() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             IF EXISTS(SELECT 1 FROM live_sources WHERE trip_id=OLD.id) THEN
                 IF EXISTS(SELECT 1 FROM live_grants WHERE trip_id=OLD.id) THEN
                     PERFORM wake_live(OLD.id, statement_timestamp());
                 END IF;
                 DELETE FROM live_sources WHERE trip_id=OLD.id;
             END IF;
             RETURN COALESCE(NEW,OLD);
         END $$",
        "CREATE TRIGGER retire_deleted_walk BEFORE DELETE ON trips
         FOR EACH ROW EXECUTE FUNCTION retire_live_walk()",
        "CREATE TRIGGER retire_finished_walk BEFORE UPDATE OF ended_at ON trips
         FOR EACH ROW WHEN (OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL)
         EXECUTE FUNCTION retire_live_walk()",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}
