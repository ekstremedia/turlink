//! The simplified line of a trip (`docs/app-api.md`, "Trips" and "Ghost lines"): a
//! `geometry(MultiLineString, 4326)` with a GiST index, which the map's old-trips layer reads by bounding box.
//!
//! One row per trip, made when the trip has a line (two vertices at least) and gone with it. It is a table of
//! its own, not a column of `trips`, because a model reads every column of its row: with the line in
//! `trips`, a list of fifty trips and every batch's lock on the trip would carry the line along, and the
//! line only grows. While a trip is recorded each batch adds a part to it; when the trip ends (or points
//! arrive or are deleted later) it is made again, one `LineString` per segment.
//!
//! Typed geometry and the GiST index are raw SQL: the schema builder's `geometry` column has no type
//! and no SRID.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE TABLE trip_lines (
            trip_id bigint PRIMARY KEY REFERENCES trips (id) ON DELETE CASCADE,
            line geometry(MultiLineString, 4326) NOT NULL
        )",
    )
    .statement()
    .await?;
    tx.query("CREATE INDEX trip_lines_line_gist ON trip_lines USING gist (line)")
        .statement()
        .await?;

    Ok(())
}
