//! What a suspension closes (`docs/route-catalogue.md`, "Reviewed outings"): a suspended outing closes the ground it
//! went over, whatever happens to its review afterwards, so that ground is kept with the review.
//!
//! * `route_review_ground`: each segment of a version, by the source's identity, with its line as it was judged.
//!   Outlives every generation, and is **only ever added to**.
//! * `route_review_closures`: the routes of one generation over that ground, worked out once
//!   (`route_review_closes`). Only a suspension reads it.
//!
//! A segment is **found** in a generation by its identity, unless its line there no longer covers where it was, within
//! 30 m. Of a found one, the routes over it are closed; of one that is not found, every route with ground within 30 m of
//! where it was.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_review_ground (
            review_id bigint NOT NULL REFERENCES route_reviews (id),
            identity_hash bytea NOT NULL,
            line geometry(LineString, 25833) NOT NULL,
            PRIMARY KEY (review_id, identity_hash)
        )",
        "CREATE TRIGGER kept BEFORE UPDATE OR DELETE ON route_review_ground
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
        // Of the reviews that are there, as far as a generation still tells where they went.
        "INSERT INTO route_review_ground (review_id, identity_hash, line)
         SELECT DISTINCT ON (c.review_id, f.identity_hash) c.review_id, f.identity_hash, f.line_source
           FROM route_outing_outcomes c
          CROSS JOIN LATERAL unnest(c.feature_ids) AS u (feature_id)
           JOIN route_features f ON f.generation_id = c.generation_id AND f.id = u.feature_id
          ORDER BY c.review_id, f.identity_hash, c.generation_id DESC",
        "CREATE TABLE route_review_closures (
            generation_id bigint NOT NULL REFERENCES route_derivations (generation_id) ON DELETE CASCADE,
            review_id bigint NOT NULL REFERENCES route_reviews (id),
            group_ids integer[] NOT NULL,
            PRIMARY KEY (generation_id, review_id)
        )",
        "CREATE TRIGGER kept BEFORE UPDATE ON route_review_closures
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
        // The spatial index is of degrees: a box around the line finds what may be near, and the metres decide.
        "CREATE FUNCTION route_review_closes(of_generation bigint, of_review bigint)
         RETURNS integer[] LANGUAGE sql STABLE AS $$
             WITH ground AS MATERIALIZED (
                 SELECT g.line, f.id AS feature_id,
                        CASE WHEN f.id IS NULL THEN true
                             WHEN ST_OrderingEquals(f.line_source, g.line) THEN false
                             ELSE NOT ST_CoveredBy(g.line, ST_Buffer(f.line_source, 30))
                        END AS is_missing
                   FROM route_review_ground g
                   LEFT JOIN route_features f
                     ON f.generation_id = of_generation AND f.identity_hash = g.identity_hash
                  WHERE g.review_id = of_review
             ),
             closed AS (
                 SELECT e.group_id
                   FROM ground
                   JOIN route_edges e ON e.generation_id = of_generation AND e.feature_id = ground.feature_id
                  UNION
                 SELECT e.group_id
                   FROM ground
                   JOIN route_parts p ON p.generation_id = of_generation
                    AND p.line && ST_Transform(ST_Expand(ground.line, 50), 4326)
                   JOIN route_edges e ON e.generation_id = of_generation AND e.feature_id = p.feature_id
                  WHERE ground.is_missing AND ST_DWithin(ST_Transform(p.line, 25833), ground.line, 30)
             )
             SELECT coalesce(array_agg(group_id), '{}') FROM closed
         $$",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
