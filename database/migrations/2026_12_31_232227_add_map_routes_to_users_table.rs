//! The route layer is independent of the apps' OpenStreetMap paths.
use laravel::db::Transaction;

/// Leave the choice unset until the person changes it on one of their devices.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("users", |table| {
            table.boolean("map_routes").nullable();
        })
        .await
}
