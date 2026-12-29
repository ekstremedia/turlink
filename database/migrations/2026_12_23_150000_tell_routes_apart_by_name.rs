//! A route is a name, or what hangs together (`docs/turrutebasen.md`; `docs/route-catalogue.md`, "Identities"), and no
//! longer whatever one maintainer and route number cover.
//!
//! * **A route's key gets its name.** `name_key` is it as names are compared (in lower case, spaces and underscores as
//!   one space), and `NULL` for none. It is never shown. `maintainer_key` now holds the *keeper*: of a real number the
//!   organisation, of a made-up one the maintainer as written.
//! * **A stretch** (`is_stretch`) is a route of nameless segments that lie together under a number that says nothing
//!   about them. It is told apart by its ground and has no key, so several share a `key_hash` in a generation, which
//!   their `content_hash` tells apart, and none is asked about or corrected.
//! * A withdrawn route says which kind it was.
//! * **A route without a name under a real number is called by that number** (the label `numbered`), which the summary
//!   then holds. One without a name under a made-up number stays `unnamed`: a path on the map and no row of a list.
//!   The labels of earlier derivations stay allowed, for their rows are still there.
//!
//! **What was published by the old rules is forgotten.** Its identities were numbers, not routes, and would be offered
//! as withdrawn routes. No deployed catalogue exists, so no link is lost. `route_identities` keeps its rows: history
//! and reviews refer to them.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE route_groups
            ADD COLUMN name_key text,
            ADD COLUMN is_stretch boolean NOT NULL DEFAULT false,
            DROP CONSTRAINT route_groups_generation_id_family_key_hash_key,
            ADD UNIQUE (generation_id, family, key_hash, content_hash)",
        "CREATE UNIQUE INDEX route_groups_one_of_a_key ON route_groups (generation_id, family, key_hash)
          WHERE NOT is_stretch",
        "ALTER TABLE route_identities ADD COLUMN name_key text",
        "ALTER TABLE route_identity_questions ADD COLUMN name_key text",
        "ALTER TABLE route_identity_corrections ADD COLUMN name_key text",
        "ALTER TABLE route_tombstones
            ADD COLUMN name_key text,
            ADD COLUMN is_stretch boolean NOT NULL DEFAULT false",
        "ALTER TABLE route_published_identities
            ADD COLUMN name_key text,
            ADD COLUMN is_stretch boolean NOT NULL DEFAULT false",
        "DELETE FROM route_published_identities",
        "ALTER TABLE route_summaries
            ADD COLUMN number text,
            DROP CONSTRAINT route_summaries_label_check,
            ADD CONSTRAINT route_summaries_label_check
                CHECK (label IN ('named', 'partly_named', 'several_names', 'numbered', 'unnamed')),
            ADD CHECK ((number IS NOT NULL) = (label = 'numbered'))",
        // A function cannot be given more columns in place.
        "DROP FUNCTION route_withdrawn_before(bigint)",
        "CREATE FUNCTION route_withdrawn_before(baseline bigint)
         RETURNS TABLE (identity_id bigint, family smallint, maintainer_key text, number_key text, name_key text,
                        is_stretch boolean, content_hash bytea, segments bytea, withdrawn_in bigint)
         LANGUAGE sql STABLE AS $$
             SELECT t.identity_id, t.family, t.maintainer_key, t.number_key, t.name_key, t.is_stretch, t.content_hash,
                    t.segments, t.withdrawn_in
               FROM route_tombstones t
              WHERE t.generation_id = baseline
                AND NOT EXISTS (SELECT 1 FROM route_published_identities p
                                 WHERE p.identity_id = t.identity_id AND p.generation_id >= t.withdrawn_in)
             UNION ALL
             SELECT p.identity_id, p.family, p.maintainer_key, p.number_key, p.name_key, p.is_stretch, p.content_hash,
                    p.segments, p.generation_id
               FROM route_published_identities p
              WHERE NOT EXISTS (SELECT 1 FROM route_groups g
                                 WHERE g.generation_id = baseline AND g.identity_id = p.identity_id)
                AND NOT EXISTS (SELECT 1 FROM route_tombstones t
                                 WHERE t.generation_id = baseline AND t.identity_id = p.identity_id
                                   AND t.withdrawn_in > p.generation_id)
         $$",
        "DROP FUNCTION route_corrections_standing(bigint)",
        "CREATE FUNCTION route_corrections_standing(baseline bigint)
         RETURNS TABLE (id bigint, identity_id bigint, family smallint, key_hash bytea, maintainer_key text,
                        number_key text, name_key text, same_route boolean)
         LANGUAGE sql STABLE AS $$
             WITH last AS (
                 SELECT DISTINCT ON (c.family, c.key_hash) c.*
                   FROM route_identity_corrections c
                  WHERE c.baseline_id = baseline
                  ORDER BY c.family, c.key_hash, c.id DESC)
             SELECT id, identity_id, family, key_hash, maintainer_key, number_key, name_key, true
               FROM last
              WHERE same_route AND NOT takes_back
             UNION ALL
             SELECT last.id, d.identity_id, last.family, last.key_hash, last.maintainer_key, last.number_key,
                    last.name_key, false
               FROM last CROSS JOIN LATERAL unnest(last.denied) AS d (identity_id)
         $$",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
