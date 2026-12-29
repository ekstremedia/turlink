//! What a route that is in parts tells of them (`docs/route-catalogue.md`, "Derived routes"): for each of at most
//! fifty its shape and length, its segments, and the way through one that is a line or a loop. Kept with the preview,
//! which is what tells them. `NULL` for any other route, and for what an older version of the rules derived.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE route_previews ADD COLUMN sections jsonb")
        .statement()
        .await?;

    Ok(())
}
