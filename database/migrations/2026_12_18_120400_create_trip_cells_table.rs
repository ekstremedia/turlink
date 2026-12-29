//! The heatmap's cells (`docs/app-api.md`, "The heatmap"; the grid is `turlink_core::cells`): one row for each trip,
//! each stored level and each cell the trip went through, made when the trip ends and made again whenever its
//! points change. A cell is a pair of whole numbers (`x` east, `y` north) on the Web Mercator plane, 50 m on a
//! side at `level` 0 (25 m of ground at 60 degrees north, 50 m at the equator) and `2^level` times that at the
//! coarser stored levels, so a coarse cell is always a whole number of finer ones.
//!
//! **Why levels are stored.** A map zoomed out over a country asks for cells of 50 km, and the answer is a
//! count of **trips** in each (`count(DISTINCT trip_id)`, never the sum of the finer counts). Counting that from
//! the 50 m rows would read every cell every trip ever touched; from the 12.8 km level it reads a few hundred.
//! The five levels cost a third more rows than the finest alone.
//!
//! `user_id` is the trip's owner, kept here so that an account's own heat is one range of the covering index
//! `(user_id, level, x, y) INCLUDE (trip_id)` and never reads the table: the whole read is an index-only scan.
//! The primary key `(trip_id, level, x, y)` is the "one row per trip and cell" of the contract and what a trip's
//! cells are removed by. The rows go with the trip (`ON DELETE CASCADE`), and so with the account.
//!
//! This table holds **the owner's whole trip, never a cut one**: what a friend's map shows of a shared trip is in
//! `trip_cut_cells`, so that no read of a friend can reach a cell of a hidden end.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE TABLE trip_cells (
            trip_id bigint NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
            user_id bigint NOT NULL,
            level smallint NOT NULL,
            x integer NOT NULL,
            y integer NOT NULL,
            PRIMARY KEY (trip_id, level, x, y)
        )",
    )
    .statement()
    .await?;
    tx.query("CREATE INDEX trip_cells_by_account ON trip_cells (user_id, level, x, y) INCLUDE (trip_id)")
        .statement()
        .await?;

    Ok(())
}
