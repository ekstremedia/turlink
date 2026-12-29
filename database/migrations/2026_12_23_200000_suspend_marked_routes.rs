//! A person can suspend one marked route (`src/support/route_catalogue/closing.rs`). It closes what a suspended outing
//! closes, **by the one rule**, which is therefore `route_ground_closes` from here on, over the ground of either.
//!
//! * `route_suspension_events`: suspended and lifted, with a reference. The last one of a route counts.
//! * `route_suspension_ground`: of one suspension, each segment the route had then, by the source's identity, with its
//!   line. Both outlive every generation and are only ever added to.
//! * `route_suspension_closures`: the routes of one generation over that ground, worked out once.
//!
//! `route_suspensions_held` are the suspensions that are not lifted.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_suspension_events (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            identity_id bigint NOT NULL REFERENCES route_identities (id),
            kind text NOT NULL CHECK (kind IN ('suspended', 'lifted')),
            reference text NOT NULL,
            recorded_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE INDEX route_suspension_events_by_identity ON route_suspension_events (identity_id, id)",
        "CREATE TRIGGER kept BEFORE UPDATE OR DELETE ON route_suspension_events
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
        // One segment can be there with two lines, as two generations had it.
        "CREATE TABLE route_suspension_ground (
            suspension_id bigint NOT NULL REFERENCES route_suspension_events (id),
            identity_hash bytea NOT NULL,
            line geometry(LineString, 25833) NOT NULL
        )",
        "CREATE INDEX route_suspension_ground_by_suspension ON route_suspension_ground (suspension_id)",
        "CREATE TRIGGER kept BEFORE UPDATE OR DELETE ON route_suspension_ground
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
        "CREATE TABLE route_suspension_closures (
            generation_id bigint NOT NULL REFERENCES route_derivations (generation_id) ON DELETE CASCADE,
            suspension_id bigint NOT NULL REFERENCES route_suspension_events (id),
            group_ids integer[] NOT NULL,
            PRIMARY KEY (generation_id, suspension_id)
        )",
        "CREATE TRIGGER kept BEFORE UPDATE ON route_suspension_closures
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
        "CREATE VIEW route_suspensions_held AS
         SELECT id, identity_id, reference, recorded_at
           FROM (SELECT DISTINCT ON (identity_id) * FROM route_suspension_events
                  ORDER BY identity_id, id DESC) AS last
          WHERE kind = 'suspended'",
        // The rule of `170000`, over the ground of a review's version or of a route's suspension: one of the two is
        // named.
        "CREATE FUNCTION route_ground_closes(of_generation bigint, of_review bigint, of_suspension bigint)
         RETURNS integer[] LANGUAGE sql STABLE AS $$
             WITH held AS (
                 SELECT identity_hash, line FROM route_review_ground WHERE review_id = of_review
                  UNION ALL
                 SELECT identity_hash, line FROM route_suspension_ground WHERE suspension_id = of_suspension
             ),
             ground AS MATERIALIZED (
                 SELECT g.line, f.id AS feature_id, f.line_hash, f.coincident, f.line_source AS now,
                        CASE WHEN f.id IS NULL THEN true
                             WHEN ST_OrderingEquals(f.line_source, g.line) THEN false
                             ELSE NOT ST_CoveredBy(g.line, ST_Buffer(f.line_source, 30))
                        END AS is_missing
                   FROM held g
                   LEFT JOIN route_features f
                     ON f.generation_id = of_generation AND f.identity_hash = g.identity_hash
             ),
             ways AS (
                 SELECT feature_id FROM ground WHERE feature_id IS NOT NULL
                  UNION
                 -- Whatever lies on exactly the line of a found one, whichever way it is drawn.
                 SELECT twin.id
                   FROM ground
                   JOIN route_features twin ON twin.generation_id = of_generation
                    AND twin.coincident AND twin.line_hash = ground.line_hash
                  WHERE ground.coincident
                  UNION
                 -- And what is still on the line as it was judged, where the found one has moved.
                 SELECT twin.id
                   FROM ground
                   JOIN route_parts p ON p.generation_id = of_generation
                    AND p.line && ST_Transform(ST_Expand(ground.line, 5), 4326)
                   JOIN route_features twin ON twin.generation_id = of_generation AND twin.id = p.feature_id
                  WHERE NOT ground.is_missing AND NOT ST_OrderingEquals(ground.now, ground.line)
                    AND (ST_OrderingEquals(twin.line_source, ground.line)
                         OR ST_OrderingEquals(ST_Reverse(twin.line_source), ground.line))
             ),
             near AS (
                 SELECT line AS place FROM ground WHERE is_missing
                  UNION ALL
                 -- An end that a found segment no longer reaches: less than a metre is the same place.
                 SELECT ended.place
                   FROM ground
                  CROSS JOIN LATERAL (VALUES (ST_StartPoint(ground.line)), (ST_EndPoint(ground.line)))
                               AS ended (place)
                  WHERE NOT ground.is_missing AND NOT ST_DWithin(ended.place, ground.now, 1)
             ),
             closed AS (
                 SELECT e.group_id
                   FROM ways
                   JOIN route_edges e ON e.generation_id = of_generation AND e.feature_id = ways.feature_id
                  UNION
                 SELECT e.group_id
                   FROM near
                   JOIN route_parts p ON p.generation_id = of_generation
                    AND p.line && ST_Transform(ST_Expand(near.place, 50), 4326)
                   JOIN route_edges e ON e.generation_id = of_generation AND e.feature_id = p.feature_id
                  WHERE ST_DWithin(ST_Transform(p.line, 25833), near.place, 30)
             )
             SELECT coalesce(array_agg(group_id), '{}') FROM closed
         $$",
        // Kept for the program before this one, which may still be running.
        "CREATE OR REPLACE FUNCTION route_review_closes(of_generation bigint, of_review bigint)
         RETURNS integer[] LANGUAGE sql STABLE AS $$
             SELECT route_ground_closes(of_generation, of_review, NULL)
         $$",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
