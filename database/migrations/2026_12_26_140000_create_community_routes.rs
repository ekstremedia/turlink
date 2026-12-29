//! Private plans, immutable submissions and reports. Public discovery can see only a reviewed version.
use laravel::db::Transaction;

/// The public pointer and latest draft are independent so a second submission cannot publish itself.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_plans (
            id uuid PRIMARY KEY, owner_id bigint NOT NULL REFERENCES users ON DELETE CASCADE,
            title text NOT NULL, revision bigint NOT NULL DEFAULT 1, route jsonb NOT NULL, distance_m float8 NOT NULL,
            source text GENERATED ALWAYS AS (route->>'source') STORED,
            created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())",
        "CREATE INDEX route_plans_owner ON route_plans (owner_id, updated_at DESC, id)",
        "CREATE TABLE contributed_routes (
            id uuid PRIMARY KEY, owner_id bigint REFERENCES users ON DELETE SET NULL,
            latest_version bigint, published_version bigint, withdrawn boolean NOT NULL DEFAULT false,
            removed boolean NOT NULL DEFAULT false, deleted_at timestamp,
            created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())",
        "CREATE INDEX contributions_owner ON contributed_routes (owner_id, updated_at DESC, id)",
        "CREATE TABLE contributed_route_versions (
            id bigserial PRIMARY KEY, route_id uuid NOT NULL REFERENCES contributed_routes ON DELETE CASCADE,
            revision bigint NOT NULL, snapshot jsonb NOT NULL,
            metadata jsonb GENERATED ALWAYS AS (snapshot - 'segments' - 'checks') STORED, title text NOT NULL, folded text NOT NULL, activity text NOT NULL,
            geom geometry(LineString,4326) NOT NULL, preview jsonb NOT NULL, follow_line jsonb NOT NULL,
            status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
            locale text NOT NULL, terms text NOT NULL, accepted_at timestamp NOT NULL DEFAULT now(),
            reviewed_by bigint REFERENCES users ON DELETE SET NULL, reviewed_at timestamp, reason text,
            created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now(),
            UNIQUE(route_id, revision), UNIQUE(route_id,id))",
        "ALTER TABLE contributed_routes
            ADD FOREIGN KEY (id, latest_version) REFERENCES contributed_route_versions(route_id,id),
            ADD FOREIGN KEY (id, published_version) REFERENCES contributed_route_versions(route_id,id)",
        "CREATE INDEX contributed_routes_latest ON contributed_routes (latest_version)",
        "CREATE INDEX contributed_routes_live ON contributed_routes (published_version) WHERE published_version IS NOT NULL",
        "CREATE INDEX contributions_location ON contributed_route_versions USING gist (geom) WHERE status='accepted'",
        "CREATE INDEX contributions_search ON contributed_route_versions USING gin (folded gin_trgm_ops, title gin_trgm_ops)",
        "CREATE INDEX contributions_queue ON contributed_route_versions (status,created_at,id)",
        "CREATE TABLE route_review_receipts (
            admin_id bigint NOT NULL REFERENCES users ON DELETE CASCADE, reviewed boolean NOT NULL DEFAULT false,
            version_id bigint NOT NULL REFERENCES contributed_route_versions ON DELETE CASCADE,
            created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now(),
            PRIMARY KEY (admin_id,version_id))",
        "CREATE INDEX route_review_version ON route_review_receipts (version_id)",
        "CREATE TABLE route_reports (
            id uuid PRIMARY KEY, owner_id bigint NOT NULL REFERENCES users ON DELETE CASCADE,
            route_id uuid NOT NULL, target text NOT NULL, category text NOT NULL
                CHECK (category IN ('info','obstruction','danger','correction','privacy')),
            message text NOT NULL, observed_on date NOT NULL, lon float8, lat float8, locale text NOT NULL,
            status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','resolved')),
            expires_on date, reviewed_by bigint REFERENCES users ON DELETE SET NULL, reviewed_at timestamp, reason text,
            created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())",
        "CREATE INDEX route_reports_target ON route_reports (route_id,target,status,observed_on DESC)",
        "CREATE INDEX route_reports_owner ON route_reports (owner_id,created_at DESC)",
        "CREATE INDEX route_reports_queue ON route_reports (status,created_at,id)",
        "CREATE INDEX route_reports_search ON route_reports USING gin (message gin_trgm_ops)",
        "CREATE VIEW public_contributed_routes AS
            SELECT v.id,v.route_id,v.revision,v.snapshot - 'checks' AS snapshot,v.metadata,v.title,v.folded,v.activity,
                   v.geom,v.preview,v.follow_line,v.updated_at
            FROM contributed_routes r JOIN contributed_route_versions v ON v.id=r.published_version
            LEFT JOIN users u ON u.id=r.owner_id
            WHERE v.status='accepted' AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL AND u.banned_at IS NULL",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}
