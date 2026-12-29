//! What a friend's map and list hold of a shared trip: its **cut** version (`docs/app-api.md`, "Sharing").
//!
//! `trip_lines` and `trip_cells` are the owner's whole trip and are never served to anyone else. A trip shared
//! with friends is therefore also stored **cut**, once for each distinct `hide_ends_m` of the trip's `friend` and
//! `all_friends` shares (the key is `(trip_id, hide_ends_m)`; a share that hides 200 m and another that hides
//! 200 m use one cut), so that the friends' ghost lines, heat and list are indexed reads with nothing computed
//! from points per request, and **no read of a friend touches a table that holds a hidden end**.
//!
//! * `trip_cuts` has the cut's numbers (what the list shows: the totals as JSON, the box, the first and last time
//!   that are left), `empty` for a trip too short to show anything after the cut, and the cut's simplified line
//!   with a GiST index. `line` is `NULL` when the cut has no line (empty, or a single point).
//! * `trip_cut_cells` has the cut's cells at the same levels as `trip_cells`. Its key starts with the cut's (the
//!   cells of one cut, to rebuild or drop it), and `trip_cut_cells_by_owner` finds the cells of a map view by the
//!   owner and the place: the cells of a viewer's friends, and no other account's.
//!
//! The rows are made when a share is made or changed, made again when the trip's points change after it ended,
//! and removed when no share uses their `hide_ends_m` any more (`models::trip_cut`). They go with the trip.
//! Link and view codes read a single trip and compute the cut from its points: nothing is stored for them.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE trip_cuts (
            trip_id bigint NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
            hide_ends_m smallint NOT NULL,
            empty boolean NOT NULL,
            totals jsonb NOT NULL,
            started_at_ms bigint,
            ended_at_ms bigint,
            west double precision,
            south double precision,
            east double precision,
            north double precision,
            line geometry(MultiLineString, 4326),
            PRIMARY KEY (trip_id, hide_ends_m)
        )",
        "CREATE INDEX trip_cuts_line_gist ON trip_cuts USING gist (line)",
        // `owner_id` is the trip's owner (it never changes), kept on every cell for the index below.
        "CREATE TABLE trip_cut_cells (
            trip_id bigint NOT NULL,
            hide_ends_m smallint NOT NULL,
            owner_id bigint NOT NULL,
            level smallint NOT NULL,
            x integer NOT NULL,
            y integer NOT NULL,
            PRIMARY KEY (trip_id, hide_ends_m, level, x, y),
            FOREIGN KEY (trip_id, hide_ends_m) REFERENCES trip_cuts (trip_id, hide_ends_m) ON DELETE CASCADE
        )",
        // By owner first, so a friends' heat view reads only its friends' cells, one range each (`friends_of`): an index
        // by place alone read every account's cells in the box (840,000 index rows for 165,000 wanted, `EXPLAIN`).
        "CREATE INDEX trip_cut_cells_by_owner ON trip_cut_cells (owner_id, level, x, y) INCLUDE (trip_id, hide_ends_m)",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
