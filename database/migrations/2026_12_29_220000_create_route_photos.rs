//! Account photos belong to a saved plan, an owned recording or a stable catalogue identifier.
use laravel::db::Transaction;

/// Store both copies together, so deleting a plan, a walk or an account leaves no files behind.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_photos (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            owner_id bigint NOT NULL REFERENCES users ON DELETE CASCADE,
            kind text NOT NULL CHECK (kind IN ('plan','trip','route')),
            subject uuid NOT NULL,
            target text, CHECK ((kind='route') = (target IS NOT NULL)),
            edition bigint REFERENCES contributed_route_versions ON DELETE CASCADE,
            CHECK ((target IS NOT DISTINCT FROM 'community') = (edition IS NOT NULL)),
            plan_id uuid GENERATED ALWAYS AS (CASE WHEN kind='plan' THEN subject END) STORED
                REFERENCES route_plans ON DELETE CASCADE,
            trip_uuid uuid GENERATED ALWAYS AS (CASE WHEN kind='trip' THEN subject END) STORED
                REFERENCES trips(uuid) ON DELETE CASCADE,
            lon float8 CHECK (lon BETWEEN -180 AND 180),
            lat float8 CHECK (lat BETWEEN -90 AND 90),
            method text CHECK (method IN ('gps','time','manual')),
            CHECK (num_nonnulls(lon,lat,method) IN (0,3)),
            source_photo uuid CHECK (source_photo IS NULL OR edition IS NOT NULL),
            camera jsonb CHECK (camera IS NULL OR kind <> 'route'),
            image bytea NOT NULL, thumbnail bytea NOT NULL,
            created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())",
        "CREATE INDEX route_photos_album ON route_photos (owner_id,kind,subject,created_at,id)",
        "CREATE INDEX route_photos_public ON route_photos (subject,target,created_at DESC,id) WHERE kind='route'",
        "CREATE INDEX route_photos_edition ON route_photos (edition) WHERE edition IS NOT NULL",
        "CREATE INDEX route_photos_plan ON route_photos (plan_id) WHERE plan_id IS NOT NULL",
        "CREATE INDEX route_photos_trip ON route_photos (trip_uuid) WHERE trip_uuid IS NOT NULL",
        "CREATE VIEW published_route_photos AS
         SELECT f.* FROM route_photos f JOIN users u ON u.id=f.owner_id AND u.banned_at IS NULL
         LEFT JOIN public_contributed_routes r ON r.route_id=f.subject AND f.target='community'
         LEFT JOIN contributed_route_versions v ON v.id=f.edition AND v.route_id=f.subject
         LEFT JOIN contributed_routes c ON c.id=v.route_id
         WHERE f.kind='route' AND (f.target<>'community' OR (
             r.route_id IS NOT NULL AND v.status='accepted' AND v.revision>=c.history_from
             AND (f.lon IS NULL OR ST_DWithin(r.geom::geography,ST_SetSRID(ST_Point(f.lon,f.lat),4326)::geography,100))))",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}
