//! A suspension also closes what lies on the same line as its ground, and what is beside an end that a segment no
//! longer reaches (`src/support/route_catalogue/closing.rs`). `160000` has run where the catalogue is, so it is changed
//! here.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE INDEX route_features_coincident ON route_features (generation_id, line_hash) WHERE coincident",
        // Ground that comes to be kept of a review makes what was worked out for it wrong.
        "CREATE FUNCTION route_review_closures_are_forgotten() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             DELETE FROM route_review_closures WHERE review_id = NEW.review_id;
             RETURN NEW;
         END $$",
        "CREATE TRIGGER forgets AFTER INSERT ON route_review_ground
         FOR EACH ROW EXECUTE FUNCTION route_review_closures_are_forgotten()",
        // `ways` are the segments closed by what they are, `near` the places that everything within 30 m of is closed.
        "CREATE OR REPLACE FUNCTION route_review_closes(of_generation bigint, of_review bigint)
         RETURNS integer[] LANGUAGE sql STABLE AS $$
             WITH ground AS MATERIALIZED (
                 SELECT g.line, f.id AS feature_id, f.line_hash, f.coincident, f.line_source AS now,
                        CASE WHEN f.id IS NULL THEN true
                             WHEN ST_OrderingEquals(f.line_source, g.line) THEN false
                             ELSE NOT ST_CoveredBy(g.line, ST_Buffer(f.line_source, 30))
                        END AS is_missing
                   FROM route_review_ground g
                   LEFT JOIN route_features f
                     ON f.generation_id = of_generation AND f.identity_hash = g.identity_hash
                  WHERE g.review_id = of_review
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
        // What was worked out by the rule before is worked out again, so that no read has to.
        "DELETE FROM route_review_closures",
        "INSERT INTO route_review_closures (generation_id, review_id, group_ids)
         SELECT d.generation_id, r.id, route_review_closes(d.generation_id, r.id)
           FROM route_derivations d
          CROSS JOIN route_outings o
           JOIN route_reviews r ON r.outing_id = o.id
          WHERE (SELECT e.kind FROM route_outing_events e WHERE e.outing_id = o.id ORDER BY e.id DESC LIMIT 1)
                = 'suspended'",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
