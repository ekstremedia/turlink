//! What the person chose in the map's layers panel (`docs/app-api.md`, "The map's choices"): which map, and what
//! is drawn on it. One column each, as the other settings of the account are.
//!
//! Every column is nullable without a default on purpose: `NULL` is "never chosen", so an account says only what
//! its person pressed, and a client shows its own default for the rest. Adding them rewrites no row.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("users", |table| {
            table.string("map_layer").length(16).nullable();
            table.boolean("map_tracks").nullable();
            table.boolean("map_heat").nullable();
            table.boolean("map_heat_friends").nullable();
            table.boolean("map_paths").nullable();
            table.boolean("map_contours").nullable();
            table.boolean("map_huts").nullable();
            table.boolean("map_peaks").nullable();
        })
        .await?;

    tx.query("ALTER TABLE users ADD CONSTRAINT users_map_layer_known CHECK (map_layer IN ('outdoor', 'satellite'))")
        .statement()
        .await?;

    Ok(())
}
