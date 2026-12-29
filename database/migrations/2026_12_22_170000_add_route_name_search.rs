//! What the readers of the catalogue need beside what was derived (`docs/route-catalogue.md`, "Finding routes").
//!
//! Each name in its folded form (`support::route_catalogue::fold`), with the segments that carry it, so that a
//! reviewed outing is found by the names of its own segments alone. Both are derived with the name. The rows an older
//! version of the rules derived get nothing and need nothing: a generation of that version is not read.
//!
//! And two functions, so that a search and a preview cannot come to say different things:
//!
//! * `route_parts_in_order`: the pieces of line of one route, **numbered as they are told to a client**. A search says
//!   which piece matched and a preview is asked for that piece by its number.
//! * `route_outing_covers`: whether an outing is all of its route, for what the route is for.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE route_names
            ADD COLUMN folded text NOT NULL DEFAULT '',
            ADD COLUMN feature_ids integer[] NOT NULL DEFAULT '{}'",
        // Only for the rows that were there: whoever writes a name says both.
        "ALTER TABLE route_names ALTER COLUMN folded DROP DEFAULT, ALTER COLUMN feature_ids DROP DEFAULT",
        // The order is the segment's number and then the place along it, both of one generation: the numbers hold
        // only within it, as a publication's `revision` does.
        "CREATE FUNCTION route_parts_in_order(of_generation bigint, of_group integer)
         RETURNS TABLE (number bigint, feature_id integer, part smallint) LANGUAGE sql STABLE AS $$
             SELECT row_number() OVER (ORDER BY p.feature_id, p.part) - 1, p.feature_id, p.part
               FROM route_edges e
               JOIN route_parts p ON p.generation_id = e.generation_id AND p.feature_id = e.feature_id
              WHERE e.generation_id = of_generation AND e.group_id = of_group
         $$",
        "CREATE FUNCTION route_outing_covers(of_generation bigint, of_group integer, way integer[], used_for text)
         RETURNS boolean LANGUAGE sql STABLE AS $$
             SELECT used_for = s.activity
                    AND NOT EXISTS (SELECT 1 FROM route_edges e
                                     WHERE e.generation_id = of_generation AND e.group_id = of_group
                                       AND e.feature_id <> ALL (way))
               FROM route_summaries s
              WHERE s.generation_id = of_generation AND s.group_id = of_group
         $$",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
