//! The routes' paths as vector tiles (`docs/route-catalogue.md`, "Map tiles"). Nothing here refers to an account, a
//! trip or a share.
//!
//! * `route_tile_sets`: that a derived generation has its tiles, by which version of the drawing rules, and the random
//!   `token` that is in their addresses. It hangs on the derivation, so that deriving again, and pruning, take the
//!   whole set with one delete.
//! * `route_tiles`: one row for each tile that has a route in it, as the gzip that is served. A tile without a row has
//!   no routes.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_tile_sets (
            generation_id bigint PRIMARY KEY REFERENCES route_derivations (generation_id) ON DELETE CASCADE,
            version integer NOT NULL,
            token text NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', ''),
            tile_count integer NOT NULL DEFAULT 0,
            byte_count bigint NOT NULL DEFAULT 0,
            made_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE TABLE route_tiles (
            generation_id bigint NOT NULL REFERENCES route_tile_sets (generation_id) ON DELETE CASCADE,
            z smallint NOT NULL,
            x integer NOT NULL,
            y integer NOT NULL,
            tile bytea NOT NULL,
            PRIMARY KEY (generation_id, z, x, y)
        )",
        // Compressed already: PostgreSQL would only spend time trying again.
        "ALTER TABLE route_tiles ALTER COLUMN tile SET STORAGE EXTERNAL",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
