//! What waited or was declined as a version of a published route becomes a suggestion. In a transaction of its own, so that
//! nobody waits for the tables while this reads the routes.

use laravel::db::Transaction;

/// The same function takes along what the old program accepts until the restart (`support::retention`).
pub async fn migrate(_tx: &mut Transaction<'_>) -> laravel::Result<()> {
    crate::support::route_suggestions::adopt().await
}
