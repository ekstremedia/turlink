//! The indexes of what the administrators' pages (`/admin`) ask: the users table's substring search, its
//! orders and filters, and the dashboard's counts of the last twelve months.
//!
//! The search is `ILIKE '%text%'` over three columns, which only trigrams can serve. `pg_trgm` is a
//! *trusted* extension, so the role that migrates creates it itself if it has `CREATE` on the database
//! (no superuser, unlike PostGIS).
//!
//! Names and creation times repeat, so those two orders end in `id` and their indexes hold it: a page far
//! into the list is read from the index alone. A username and an address are unique, and are ordered by
//! their unique indexes; a second index on either would only be one more to write, and the planner took it
//! from the unique one for the lookups of the forms. The banned and the administrators are a few among
//! many: a partial index each. `trips_finished_by_start` carries what the dashboard sums, so a year of
//! trips is one index-only scan.
//!
//! These are plain `CREATE INDEX` statements, which lock `users` and `trips` against writes while they build:
//! accepted at today's size. `CREATE INDEX CONCURRENTLY` cannot run in the transaction a migration has.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE EXTENSION IF NOT EXISTS pg_trgm",
        "CREATE INDEX users_search_trgm ON users USING gin (name gin_trgm_ops, username gin_trgm_ops, email gin_trgm_ops)",
        "CREATE INDEX users_name_id ON users (name, id)",
        "CREATE INDEX users_created_at_id ON users (created_at, id)",
        "CREATE INDEX users_banned ON users (id) WHERE banned_at IS NOT NULL",
        "CREATE INDEX users_admins ON users (id) WHERE is_admin",
        "CREATE INDEX trips_finished_by_start ON trips (started_at) INCLUDE (user_id, distance_m) WHERE ended_at IS NOT NULL",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
