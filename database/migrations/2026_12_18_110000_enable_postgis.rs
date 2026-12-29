//! PostGIS, the one extension the trips need (`docs/app-api.md`, "Trips"): a trip's simplified line is a
//! `geometry(MultiLineString, 4326)` with a GiST index, which the map's "old trips" read by bounding box.
//!
//! PostGIS is not a trusted extension, so `CREATE EXTENSION` needs a superuser. The Docker stack's role is
//! one. Elsewhere a superuser installs it once: in the site's database, and in `template1` on a machine whose
//! test role (`CREATEDB` only) copies it into the throwaway test databases. Then this statement finds it there
//! and does nothing.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("CREATE EXTENSION IF NOT EXISTS postgis").statement().await?;

    Ok(())
}
