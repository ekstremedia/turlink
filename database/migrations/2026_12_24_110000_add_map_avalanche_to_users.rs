//! Whether the person pressed the avalanche warnings on in the map's layers panel (`docs/app-api.md`, "The map's
//! choices"). Nullable without a default, like the other choices: `NULL` is "never chosen", and adding
//! the column rewrites no row.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("users", |table| {
            table.boolean("map_avalanche").nullable();
        })
        .await?;

    Ok(())
}
