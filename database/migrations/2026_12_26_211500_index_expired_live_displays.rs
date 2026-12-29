//! The updates worker can acknowledge expiry before the hourly cleanup runs.
//! Its `live_expiry` index then no longer contains the walk.

use laravel::db::Transaction;

/// Index only walks that still have a display, in the order the retention worker takes them.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE INDEX live_display_expiry ON live_sources(least(source_until,grant_until),trip_id)
         WHERE eligible IS NOT NULL",
    )
    .statement()
    .await?;
    Ok(())
}
