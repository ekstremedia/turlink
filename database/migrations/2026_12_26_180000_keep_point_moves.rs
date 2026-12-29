//! Coordinate history is private to the walk and erased with it, including on account deletion.
use laravel::db::Transaction;

/// Each move saves only the position it replaces. A later removal can still archive the entire fix.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("trip_point_moves", |table| {
            table.foreign_id("trip_id").constrained().cascade_on_delete();
            table.integer("seq");
            table.integer("step");
            table.integer("old_end").nullable();
            table.double("lat");
            table.double("lon");
            table.primary(["trip_id", "seq", "step"]);
            table.index(["trip_id", "step"]);
        })
        .await
}
