//! Bounded, shared display geometry for the prefix verified by one recording device.

use laravel::db::Transaction;

/// Existing nonempty uploads have no proof of origin and keep a zero recorder watermark.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        // A future-dated reading must not become current on a later rebuild.
        "ALTER TABLE trip_points ADD COLUMN received_at timestamptz NOT NULL DEFAULT statement_timestamp()",
        "ALTER TABLE live_sources
            ADD COLUMN recorder_next integer NOT NULL DEFAULT 0,
            ADD COLUMN eligible int4multirange,
            ADD COLUMN eligible_tail int4multirange,
            ADD COLUMN consent_epoch bigint NOT NULL DEFAULT 0,
            ADD COLUMN confirmation uuid,
            ADD COLUMN display_id uuid NOT NULL DEFAULT gen_random_uuid(),
            ADD COLUMN suspended_at timestamptz,
            ADD COLUMN position jsonb,
            ADD COLUMN delta_part integer,
            ADD COLUMN replace_last boolean NOT NULL DEFAULT false,
            ADD COLUMN dirty_at timestamptz",
        // The previous policy granted only an empty source. A schema change is never
        // consent to a nonempty display, even if an old device later uploads with a valid key.
        "DELETE FROM live_grants",
        "UPDATE live_sources SET epoch=epoch+1,verified_next_seq=NULL,grant_until=NULL,
            source_until=NULL,expiry_pending=false WHERE verified_next_seq IS NOT NULL OR expiry_pending",
        "CREATE INDEX live_dirty ON live_sources(dirty_at,trip_id) WHERE dirty_at IS NOT NULL",
        "CREATE TABLE live_chunks (
            trip_id bigint NOT NULL REFERENCES live_sources(trip_id) ON DELETE CASCADE,
            part integer NOT NULL,
            display jsonb NOT NULL,
            PRIMARY KEY(trip_id,part)
        )",
        // Invalidation after a conflicting upload must reach previously authorized viewers. This
        // predicate alone never authorizes a read. Read access also requires a verified sequence.
        "CREATE FUNCTION live_audience(at_time timestamptz, historical boolean)
         RETURNS TABLE (trip_id bigint, owner_id bigint, viewer_id bigint, epoch bigint,
                        projection_version bigint, deadline timestamptz, verified boolean)
         LANGUAGE sql STABLE AS $$
           SELECT t.id,t.user_id,g.viewer_id,s.epoch,s.projection_version,
                  least(s.source_until,s.grant_until),s.verified_next_seq=t.next_seq
             FROM live_grants g JOIN live_sources s ON s.trip_id=g.trip_id AND s.epoch=g.epoch
             JOIN trips t ON t.id=g.trip_id AND t.ended_at IS NULL
             JOIN friendships f ON f.id=g.friendship_id AND f.state='accepted'
              AND (NOT historical OR f.accepted_at<=at_time)
              AND (s.suspended_at IS NULL OR f.accepted_at<=s.suspended_at)
              AND ((f.requester_id=t.user_id AND f.addressee_id=g.viewer_id)
                OR (f.addressee_id=t.user_id AND f.requester_id=g.viewer_id))
            WHERE s.grant_until>at_time AND s.source_until>at_time
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id=t.user_id AND blocked_id=g.viewer_id)
              AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocked_id=t.user_id AND blocker_id=g.viewer_id)
         $$",
        "CREATE OR REPLACE FUNCTION live_access(at_time timestamptz,historical boolean DEFAULT false)
         RETURNS TABLE (trip_id bigint, owner_id bigint, viewer_id bigint, epoch bigint,
                        projection_version bigint, deadline timestamptz)
         LANGUAGE sql STABLE AS $$
            SELECT trip_id,owner_id,viewer_id,epoch,projection_version,deadline
              FROM live_audience(at_time,historical) WHERE verified
         $$",
        // A stop or finish may win the race with the dirty worker. Its last hint must
        // include the accepted viewers from before suspension, never an outstanding offer.
        "CREATE OR REPLACE FUNCTION wake_live(walk bigint, at_time timestamptz, historical boolean DEFAULT false)
         RETURNS void LANGUAGE plpgsql AS $$
         BEGIN
             IF current_setting('turlink.updates',true)='on' THEN
                 INSERT INTO update_outbox(recipients)
                 SELECT array_agg(recipient) FROM (
                     SELECT recipient,(row_number() OVER ()-1)/128 AS batch FROM (
                         SELECT user_id AS recipient FROM trips WHERE id=walk
                         UNION ALL SELECT viewer_id FROM live_audience(at_time,historical) WHERE trip_id=walk
                     ) audience
                 ) batches GROUP BY batch;
             END IF;
         END $$",
        // A dirty source is claimed and acknowledged in one statement. No broker work under this lock.
        "CREATE FUNCTION relay_live_change() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             PERFORM wake_live(NEW.trip_id,statement_timestamp());
             RETURN NULL;
         END $$",
        "CREATE TRIGGER relay_live_change AFTER UPDATE OF dirty_at ON live_sources
         FOR EACH ROW WHEN (OLD.dirty_at IS NOT NULL AND NEW.dirty_at IS NULL AND NEW.epoch=OLD.epoch AND NEW.expiry_pending)
         EXECUTE FUNCTION relay_live_change()",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}
