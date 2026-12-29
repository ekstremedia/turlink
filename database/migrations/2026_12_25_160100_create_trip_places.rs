//! Markers belong to a trip and disappear with it. The primary key serves lists and single writes.
use laravel::db::Transaction;

/// Keep the distance to the nearest end and to the line with the owner's place for privacy decisions.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("trip_places", |table| {
            table.foreign_id("trip_id").constrained().cascade_on_delete();
            table.uuid("uuid");
            table.string("kind").length(24);
            table.double("lat");
            table.double("lon");
            table.string("name").length(120).nullable();
            table.string("note").length(500).nullable();
            table.double("along_m");
            table.double("offset_m");
            table.double("edge_m");
            table.boolean("only_for_me");
            table.boolean("show_near_ends");
            table.timestamp("created_at").precision(3);
            table.timestamp("updated_at").precision(3);
            table.primary(["trip_id", "uuid"]);
        })
        .await
}
