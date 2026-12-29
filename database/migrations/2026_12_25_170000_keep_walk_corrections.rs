//! Only an explicit owner correction can put a point into history. A privacy deletion bypasses it.
use laravel::db::Transaction;

/// The archive keeps the whole measured row, including sensors. Version orders changes including undo.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("trips", |table| {
            table.integer("edit_version").default(0);
            table.integer("edit_end").nullable();
        })
        .await?;
    tx.schema()
        .alter("trip_points", |table| {
            table.integer("correction_gap").nullable();
        })
        .await?;
    tx.schema()
        .create("trip_points_removed", |table| {
            table.foreign_id("trip_id").constrained().cascade_on_delete();
            table.integer("seq");
            table.integer("step");
            table.integer("old_end").nullable();
            table.jsonb("point");
            table.primary(["trip_id", "seq"]);
            table.index(["trip_id", "step"]);
        })
        .await
}
