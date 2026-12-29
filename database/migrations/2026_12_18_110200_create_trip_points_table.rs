//! The points of a trip: one row per fix, the sensors of decision 12 as typed columns, no blob
//! (`docs/app-api.md`, "One point"). The rows go with the trip.
//!
//! `(trip_id, seq)` is the primary key: `seq` is the number of the point in the device's upload, and the
//! index is the read of a track in order. It is not what decides whether a batch is new: that is the trip's
//! `next_seq`, because a deleted stretch leaves no row to conflict with. `recorded_at` has a BRIN index, the
//! right one for a column that only ever grows with the table (append-only GPS points).
//!
//! The position is two `double precision` columns and not a PostGIS point: nothing asks "which points are
//! inside this box" (the line in `trip_lines` does that), and a point read as two numbers needs no function
//! per row. A key the device did not send is `NULL`, which is "unknown", never `0`. The two ranges that
//! keep a position a position are checks; the rest are the request's rules.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("trip_points", |table| {
            table.foreign_id("trip_id").constrained().cascade_on_delete();
            table.integer("seq");
            table.timestamp("recorded_at").precision(3);
            table.double("lat");
            table.double("lon");
            // Metres above mean sea level, always (never an ellipsoid height).
            table.double("ele").nullable();
            table.double("h_acc").nullable();
            table.double("v_acc").nullable();
            table.double("speed").nullable();
            table.double("bearing").nullable();
            table.double("compass").nullable();
            table.double("pressure").nullable();
            table.integer("steps").nullable();
            table.small_integer("battery").nullable();
            table.boolean("charging").nullable();
            table.double("battery_temp").nullable();
            table.string("net_transport").length(10).nullable();
            table.boolean("net_metered").nullable();
            table.boolean("net_roaming").nullable();
            table.boolean("net_validated").nullable();
            table.string("net_type").length(2).nullable();
            table.small_integer("net_signal_dbm").nullable();
            table.string("detected_activity").length(10).nullable();
            table.small_integer("satellites").nullable();
            // This point starts a new segment: the line is not joined to the point before it.
            table.boolean("new_segment").default(false);

            table.primary(["trip_id", "seq"]);
        })
        .await?;

    tx.query("ALTER TABLE trip_points ADD CONSTRAINT trip_points_position_range CHECK (lat BETWEEN -90 AND 90 AND lon BETWEEN -180 AND 180)")
        .statement()
        .await?;
    tx.query("ALTER TABLE trip_points ADD CONSTRAINT trip_points_seq_range CHECK (seq >= 0)")
        .statement()
        .await?;
    tx.query("CREATE INDEX trip_points_recorded_at_brin ON trip_points USING brin (recorded_at)")
        .statement()
        .await?;

    Ok(())
}
