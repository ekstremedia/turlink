//! A published place is identified within its route by its type and exact coordinates.
use laravel::db::Transaction;

/// Keep the same visibility checks for both queues and galleries. A named stop can be off the path.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "ALTER TABLE route_photos ADD COLUMN place_kind text CHECK (place_kind IS NULL OR
         (edition IS NOT NULL AND method IS NOT DISTINCT FROM 'manual' AND length(place_kind) BETWEEN 1 AND 64))",
        "CREATE FUNCTION route_has_place(metadata jsonb, kind text, lon float8, lat float8)
         RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
         SELECT coalesce(metadata->'places' @> jsonb_build_array(jsonb_build_object('kind',kind,'lon',lon,'lat',lat)),false)
         $$",
        "CREATE OR REPLACE VIEW eligible_route_photos AS
         SELECT f.* FROM route_photos f JOIN users u ON u.id=f.owner_id AND u.banned_at IS NULL
         LEFT JOIN public_contributed_routes r ON r.route_id=f.subject AND f.target='community'
         LEFT JOIN contributed_route_versions v ON v.id=f.edition AND v.route_id=f.subject
         LEFT JOIN contributed_routes c ON c.id=v.route_id
         WHERE f.kind='route' AND (f.target<>'community' OR (
             r.route_id IS NOT NULL AND v.status='accepted' AND v.revision>=c.history_from
             AND CASE WHEN f.place_kind IS NOT NULL THEN route_has_place(r.metadata,f.place_kind,f.lon,f.lat)
                 ELSE f.lon IS NULL OR ST_DWithin(r.geom::geography,ST_SetSRID(ST_Point(f.lon,f.lat),4326)::geography,100) END))",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
