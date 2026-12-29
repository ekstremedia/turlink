//! A marking, surface or season changes the catalogue's content hash but says nothing about a reported bridge.
//! Keep the edition on the report. Compare the ground for both a moderator and a visitor.

use laravel::db::Transaction;

/// Each segment's line hash already ignores direction. Take the set of those fixed-width hashes, so that the order
/// in the file, duplicated stretches and a change of local id make no difference. A reroute changes the set.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "CREATE INDEX route_groups_by_content ON route_groups (content_hash)",
        // Wait for reports already on their way. The next insert must see the new function through keep_reported_line.
        "LOCK TABLE route_reports IN SHARE ROW EXCLUSIVE MODE",
        "CREATE OR REPLACE FUNCTION reported_line(target text) RETURNS text LANGUAGE plpgsql STABLE AS $$
         DECLARE
             ground text;
         BEGIN
             IF target ~ '^community:[0-9]+$' THEN
                 SELECT 'walk:' || md5((snapshot->'segments')::text) INTO ground
                   FROM contributed_route_versions WHERE id = split_part(target, ':', 2)::bigint;
             ELSIF target ~ '^outing:[0-9]+$' THEN
                 SELECT 'way:' || md5((document->'segments')::text || (document->>'finish')) INTO ground
                   FROM route_reviews WHERE id = split_part(target, ':', 2)::bigint;
             ELSIF target ~ '^route:[0-9a-f]{64}$' THEN
                 SELECT 'marked:' || md5(string_agg(DISTINCT f.line_hash, ''::bytea ORDER BY f.line_hash)) INTO ground
                   FROM (SELECT generation_id, id FROM route_groups
                          WHERE content_hash = decode(substr(target, 7), 'hex') LIMIT 1) g
                   JOIN route_edges e ON e.generation_id = g.generation_id AND e.group_id = g.id
                   JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id;
             END IF;
             RETURN coalesce(ground, target);
         END $$",
    ] {
        tx.query(sql).statement().await?;
    }

    Ok(())
}
