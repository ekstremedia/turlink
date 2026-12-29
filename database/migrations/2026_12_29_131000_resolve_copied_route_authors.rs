//! Keep source references through every generation of a route, without duplicating a walker's name.

use laravel::db::Transaction;

/// An immutable source revision supplies its own byline only while the author still exists.
/// One indexed join covers the whole ancestry, including copies of copies.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE FUNCTION route_credit(credit jsonb, display_names boolean) RETURNS jsonb
         LANGUAGE sql STABLE STRICT AS $$
         WITH RECURSIVE sources(depth, item) AS (
             SELECT 0, credit WHERE jsonb_typeof(credit) = 'object'
             UNION ALL
             SELECT depth + 1, item->'original' FROM sources WHERE jsonb_typeof(item->'original') = 'object'
         ), parts AS MATERIALIZED (
             SELECT s.depth, (s.item - 'original' - 'author') ||
                    CASE WHEN display_names THEN jsonb_build_object('author',
                        CASE WHEN u.id IS NOT NULL THEN v.metadata->'author' END)
                    ELSE '{}'::jsonb END AS part
             FROM sources s
             LEFT JOIN contributed_route_versions v ON display_names AND v.id = (s.item->>'revision')::bigint
                  AND v.route_id = (s.item->>'id')::uuid AND v.status = 'accepted'
             LEFT JOIN contributed_routes r ON r.id = v.route_id
             LEFT JOIN users u ON u.id = r.owner_id AND u.banned_at IS NULL
         ), chain(depth, item) AS (
             SELECT depth, part || jsonb_build_object('original', NULL) FROM parts WHERE depth = (SELECT max(depth) FROM parts)
             UNION ALL
             SELECT p.depth, p.part || jsonb_build_object('original', c.item) FROM chain c JOIN parts p ON p.depth = c.depth - 1
         )
         SELECT item FROM chain WHERE depth = 0
         $$",
    ).statement().await?;
    for sql in [
        "UPDATE route_plans SET route = jsonb_set(route, '{credit}', route_credit(route->'credit', false))
          WHERE jsonb_typeof(route->'credit') = 'object'",
        "UPDATE contributed_route_versions SET snapshot = jsonb_set(snapshot, '{credit}', route_credit(metadata->'credit', false))
          WHERE jsonb_typeof(metadata->'credit') = 'object'",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
