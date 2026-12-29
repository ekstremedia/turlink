//! The heatmap's cells (`docs/app-api.md`, "The heatmap"): the rows a trip leaves in `trip_cells` when it ends, the
//! rows of a cut trip in `trip_cut_cells`, and the read that counts them for a map view. The grid itself, and why a
//! coarser cell is a whole number of finer ones, is `turlink_core::cells`.
//!
//! A trip's cells are **made again, never patched**: every change to its points (the end, a late batch, a deleted
//! stretch) deletes the trip's rows and writes the ones its points give now, in the same transaction and under the
//! trip's lock, so the cells can never disagree with the points by a stretch that was deleted. A trip that is
//! being recorded has none.

use std::collections::HashSet;

use laravel::db::{self, FromRow};
use laravel::task;
use turlink_core::Fix;
use turlink_core::cells::{self, Cell, MAX_EXPONENT};

use crate::models::trip_cut;

/// How many cells one answer holds at most; past it the cells double in size (the contract's choice).
pub const MAX_CELLS: usize = 20_000;

/// Rows a statement inserts at once: at most six parameters each, so 10,000 rows are 60,000 of PostgreSQL's 65,535.
const INSERT_CHUNK: usize = 10_000;

/// A row of `trip_cells`.
struct CellRow {
    trip_id: u64,
    user_id: u64,
    level: i16,
    x: i32,
    y: i32,
}

/// A row of `trip_cut_cells`.
struct CutCellRow {
    trip_id: u64,
    hide_ends_m: i16,
    owner_id: u64,
    level: i16,
    x: i32,
    y: i32,
}

/// The cell numbers of the stored levels a walk touches, as the columns hold them.
fn rows_of(fixes: &[Fix]) -> Vec<(i16, i32, i32)> {
    cells::levels_of(&cells::cells_of(fixes))
        .into_iter()
        .map(|(level, cell)| {
            (
                i16::try_from(level).expect("a level is small"),
                i32::try_from(cell.x).expect("a cell number fits"),
                i32::try_from(cell.y).expect("a cell number fits"),
            )
        })
        .collect()
}

/// Writes the cells of `fixes`, the whole trip of `user_id`'s, replacing what the trip had.
pub async fn replace_cells(trip_id: u64, user_id: u64, fixes: &[Fix]) -> laravel::Result<()> {
    db::query!("DELETE FROM trip_cells WHERE trip_id = {trip_id}")
        .delete()
        .await?;

    let rows: Vec<CellRow> = rows_of(fixes)
        .into_iter()
        .map(|(level, x, y)| CellRow {
            trip_id,
            user_id,
            level,
            x,
            y,
        })
        .collect();
    for rows in rows.chunks(INSERT_CHUNK) {
        db::query!(
            "INSERT INTO trip_cells (trip_id, user_id, level, x, y) VALUES {...rows(trip_id, user_id, level, x, y)}"
        )
        .insert()
        .await?;
    }

    Ok(())
}

/// Removes a trip's cells: it is being recorded again, or its points are gone.
pub async fn remove_cells(trip_id: u64) -> laravel::Result<()> {
    db::query!("DELETE FROM trip_cells WHERE trip_id = {trip_id}")
        .delete()
        .await?;

    Ok(())
}

/// Writes the cells of `fixes` (the part of the trip a share leaves) for the cut `hide_ends_m` of `trip_id`, which
/// is `owner_id`'s. The cut's row exists already: `trip_cut_cells` is its child.
pub async fn write_cut_cells(trip_id: u64, owner_id: u64, hide_ends_m: i16, fixes: &[Fix]) -> laravel::Result<()> {
    let rows: Vec<CutCellRow> = rows_of(fixes)
        .into_iter()
        .map(|(level, x, y)| CutCellRow {
            trip_id,
            hide_ends_m,
            owner_id,
            level,
            x,
            y,
        })
        .collect();
    for rows in rows.chunks(INSERT_CHUNK) {
        db::query!(
            "INSERT INTO trip_cut_cells (trip_id, hide_ends_m, owner_id, level, x, y)
             VALUES {...rows(trip_id, hide_ends_m, owner_id, level, x, y)}"
        )
        .insert()
        .await?;
    }

    Ok(())
}

/// One answer of the heatmap: the cells of one size, as the three arrays the contract writes.
pub struct Heat {
    /// The edge of a cell, in metres of the map plane (`50 · 2^exponent`).
    pub cell_m: u64,
    /// The longitudes of the cell centres, five decimals.
    pub lon: Vec<f64>,
    /// The latitudes of the cell centres, five decimals.
    pub lat: Vec<f64>,
    /// How many trips went through each cell.
    pub n: Vec<i64>,
}

#[derive(FromRow)]
struct HeatRow {
    cx: i32,
    cy: i32,
    n: i64,
}

/// A stored row of the view, as one fetch reads it: a trip's cell at the stored level. `hide_ends_m` is the cut a
/// friend's cell belongs to, and none for the viewer's own.
#[derive(FromRow)]
struct Stored {
    x: i32,
    y: i32,
    trip_id: i64,
    hide_ends_m: Option<i16>,
}

/// What one fetch of [`heat`] may hold: past it the database counts, one size at a time (`read`). A parameter, not
/// constants, so that a test reaches the slow paths without seeding 250,000 rows.
#[derive(Clone, Copy)]
pub struct Limits {
    /// The most stored rows one fetch may hold.
    pub fetch_rows: usize,
    /// How many doublings of the cell one fetch can answer from memory: the fetch is widened to the cell boundaries
    /// of that many sizes coarser than the first, so that a coarse cell at the view's edge still holds every fine
    /// row it has.
    pub reach: u32,
    /// How many cells one answer holds at most ([`MAX_CELLS`]).
    pub max_cells: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            fetch_rows: 250_000,
            reach: 2,
            max_cells: MAX_CELLS,
        }
    }
}

/// The heat of `user_id` inside `bbox` (`[west, south, east, north]`) at map zoom `zoom`; with `friends`, the cells
/// of the trips friends shared with them too, **cut as the shares say**.
///
/// The cells are the contract's: `50 · 2^max(0, 13 - zoom)` metres, a count of **distinct trips**, and when the
/// view holds more than [`MAX_CELLS`] the size doubles until they fit. The rows come from the coarsest stored level
/// that is not coarser than the answer (`cells::level_for`), widened to the answer's cell boundaries so that a coarse
/// cell counts every fine row it holds.
///
/// **One fetch, then counting in memory.** The rows of the view are read once, without a sort or a group in the
/// database (and, for the friends' cells, kept where a share covers the viewer: see `fetch`), and the trips of each
/// cell are counted here, for the first size and for the next [`Limits::reach`] doublings
/// until the cells fit: a view that holds too many cells at its own size (a dense one, the case that used to be read
/// twice, the first read thrown away) is answered by the one fetch. A view with more than [`Limits::fetch_rows`] rows,
/// or that needs more doublings than the fetch reaches, is read by the database one size at a time
/// (`read`); the answers are the same, which `tests/old_trips.rs` and `tests/sharing.rs` pin.
pub async fn heat(user_id: u64, bbox: [f64; 4], zoom: u32, friends: bool) -> laravel::Result<Heat> {
    heat_within(user_id, bbox, zoom, friends, Limits::default()).await
}

/// [`heat`] with the limits of the fetch given; the one place a test lowers them.
pub async fn heat_within(
    user_id: u64,
    bbox: [f64; 4],
    zoom: u32,
    friends: bool,
    limits: Limits,
) -> laravel::Result<Heat> {
    let first = cells::exponent_for_zoom(zoom);
    let mut exponent = first;

    if let Some(rows) = fetch(user_id, bbox, first, friends, limits).await? {
        // A full fetch is sorted once for each size, about 27 ms in all: not on a thread that serves requests.
        match task::spawn_blocking(move || from_rows(&rows, bbox, first, limits)).await? {
            Ok(heat) => return Ok(heat),
            Err(next) => exponent = next,
        }
    }

    loop {
        let rows = read(user_id, bbox, exponent, friends, limits.max_cells).await?;
        if rows.len() <= limits.max_cells || exponent >= MAX_EXPONENT {
            let cells = rows.iter().map(|row| {
                (
                    u32::try_from(row.cx).expect("a cell number is not negative"),
                    u32::try_from(row.cy).expect("a cell number is not negative"),
                    row.n,
                )
            });

            return Ok(answer(cells, exponent));
        }
        exponent += 1;
    }
}

/// The answer counted from the fetched `rows`, at the first size whose cells fit; the size the database is to go on with
/// when they fit at none that the fetch reaches.
fn from_rows(rows: &[Stored], bbox: [f64; 4], first: u32, limits: Limits) -> Result<Heat, u32> {
    let level = cells::level_for(first);
    let reach = (first + limits.reach).min(MAX_EXPONENT);
    for size in first..=reach {
        let counted = count_trips(rows, bbox, size - level, size);
        if counted.len() <= limits.max_cells || size >= MAX_EXPONENT {
            return Ok(answer(counted.into_iter().map(|(cell, n)| (cell.x, cell.y, n)), size));
        }
    }

    Err(reach + 1)
}

/// The answer from `(x, y, trips)` cells of the size `exponent`.
fn answer(cells: impl Iterator<Item = (u32, u32, i64)>, exponent: u32) -> Heat {
    let (mut lon, mut lat, mut n) = (Vec::new(), Vec::new(), Vec::new());
    for (x, y, trips) in cells {
        let (cell_lat, cell_lon) = cells::centre(Cell { x, y }, exponent);
        // Five decimals are a metre: finer than a cell, and a third of the bytes of the full number.
        lat.push(round5(cell_lat));
        lon.push(round5(cell_lon));
        n.push(trips);
    }

    Heat {
        cell_m: 50 << exponent,
        lon,
        lat,
        n,
    }
}

/// The trips in each cell of size `exponent` in the view, from rows of the stored level `shift` doublings finer:
/// the **distinct** trips of the cell's rows, in the order of the database's `GROUP BY` (by `x`, then `y`). Rows
/// outside the view's cells at this size (the fetch is wider) are left out.
fn count_trips(rows: &[Stored], bbox: [f64; 4], shift: u32, exponent: u32) -> Vec<(Cell, i64)> {
    let (south_west, north_east) = cells::span(bbox, exponent);
    let mut keyed: Vec<(u32, u32, i64)> = rows
        .iter()
        .map(|row| {
            (
                u32::try_from(row.x).expect("a cell number is not negative") >> shift,
                u32::try_from(row.y).expect("a cell number is not negative") >> shift,
                row.trip_id,
            )
        })
        .filter(|(x, y, _)| (south_west.x..=north_east.x).contains(x) && (south_west.y..=north_east.y).contains(y))
        .collect();
    keyed.sort_unstable();
    keyed.dedup();

    let mut counted: Vec<(Cell, i64)> = Vec::new();
    for (x, y, _) in keyed {
        match counted.last_mut() {
            Some((cell, n)) if cell.x == x && cell.y == y => *n += 1,
            _ => counted.push((Cell { x, y }, 1)),
        }
    }

    counted
}

fn round5(degrees: f64) -> f64 {
    (degrees * 1e5).round() / 1e5
}

/// The view's cells at size `exponent`, written as the numbers of the stored level `level`: a whole number of
/// rows each, as `(west, south, east, north)` for `BETWEEN`.
fn stored_box(bbox: [f64; 4], exponent: u32, level: u32) -> (i32, i32, i32, i32) {
    let shift = exponent - level;
    let (south_west, north_east) = cells::span(bbox, exponent);
    let to_level = |cell: u32, past: u32| i32::try_from(((cell + past) << shift) - past).expect("a cell number fits");

    (
        to_level(south_west.x, 0),
        to_level(south_west.y, 0),
        to_level(north_east.x, 1),
        to_level(north_east.y, 1),
    )
}

/// Every row of the view at the stored level of size `first`, widened to the boundaries of the size
/// `limits.reach` doublings coarser (or the coarsest size there is), or `None` when there are more than
/// `limits.fetch_rows`.
///
/// **The friends' half is two plain reads and a filter here, not a join.** The cut cells are read from the friends'
/// own cells (`owner_id = ANY (friends_of)`, the `trip_cut_cells_by_owner` index), never from the box alone: a view's
/// box holds every account's cut cells and the strangers' are most of them. The shares that cover the viewer are read
/// by themselves (one row for each trip) and a cell is kept when its `(trip, hide_ends_m)` is among them. The join
/// was tried first and is not safe to leave to the planner: it counts one row in the function and chose a nested loop
/// that read the readable set again for every cell, 7 seconds on the benchmark's dense view; no statement shape
/// pins it short of switching nested loops off, which makes it scan `trips`. Two reads cannot be planned wrongly.
///
/// **The cells are read first and the shares second, never the other way round.** If a share changed from 200 m to
/// 500 m between the two reads while another friend keeps a 200 m cut of the same trip, the cells of that cut would
/// still be there and the shares read first would still name 200 m: one answer with the shorter cut.
async fn fetch(
    user_id: u64,
    bbox: [f64; 4],
    first: u32,
    friends: bool,
    limits: Limits,
) -> laravel::Result<Option<Vec<Stored>>> {
    let level = cells::level_for(first);
    let reach = (first + limits.reach).min(MAX_EXPONENT);
    let (west, south, east, north) = stored_box(bbox, reach, level);
    let level = i16::try_from(level).expect("a level is small");
    let limit = i64::try_from(limits.fetch_rows + 1).expect("a small number");

    let mut rows = if friends {
        db::query!(
            "SELECT trip_id, x, y, NULL::smallint AS hide_ends_m FROM trip_cells
              WHERE user_id = {user_id} AND level = {level}
                AND x BETWEEN {west} AND {east} AND y BETWEEN {south} AND {north}
             UNION ALL
             SELECT trip_id, x, y, hide_ends_m FROM trip_cut_cells
              WHERE owner_id = ANY (ARRAY(SELECT friend_id FROM friends_of({user_id})))
                AND level = {level} AND x BETWEEN {west} AND {east} AND y BETWEEN {south} AND {north}
              LIMIT {limit}"
        )
        .select_as::<Stored>()
        .await?
    } else {
        db::query!(
            "SELECT trip_id, x, y, NULL::smallint AS hide_ends_m FROM trip_cells
              WHERE user_id = {user_id} AND level = {level}
                AND x BETWEEN {west} AND {east} AND y BETWEEN {south} AND {north}
              LIMIT {limit}"
        )
        .select_as::<Stored>()
        .await?
    };

    if rows.len() > limits.fetch_rows {
        return Ok(None);
    }
    if friends {
        let readable: HashSet<i64> = trip_cut::readable_keys(user_id).await?.into_iter().collect();
        rows.retain(|row| {
            row.hide_ends_m
                .is_none_or(|hide| readable.contains(&trip_cut::cut_key(row.trip_id, hide)))
        });
    }

    Ok(Some(rows))
}

/// The cells of `exponent` in the view, at most `max_cells + 1` of them (one more than fits says "too many").
async fn read(
    user_id: u64,
    bbox: [f64; 4],
    exponent: u32,
    friends: bool,
    max_cells: usize,
) -> laravel::Result<Vec<HeatRow>> {
    let level = cells::level_for(exponent);
    let (west, south, east, north) = stored_box(bbox, exponent, level);
    let shift = i32::try_from(exponent - level).expect("a shift is small");
    let level = i16::try_from(level).expect("a level is small");
    let limit = i64::try_from(max_cells + 1).expect("a small number");

    if friends {
        // As in `fetch`, the shares are read alone and the cells filtered by their keys (`read_with_keys`).
        trip_cut::read_with_keys(user_id, move |keys| async move {
            let (list, _) = trip_cut::key_texts(&keys);
            db::query!(
                "SELECT (u.x >> {shift}) AS cx, (u.y >> {shift}) AS cy, count(DISTINCT u.trip_id) AS n
                   FROM (
                       SELECT trip_id, x, y FROM trip_cells
                        WHERE user_id = {user_id} AND level = {level}
                          AND x BETWEEN {west} AND {east} AND y BETWEEN {south} AND {north}
                       UNION ALL
                       SELECT trip_id, x, y FROM trip_cut_cells
                        WHERE owner_id = ANY (ARRAY(SELECT friend_id FROM friends_of({user_id})))
                          AND level = {level} AND x BETWEEN {west} AND {east} AND y BETWEEN {south} AND {north}
                          AND trip_id * 65536 + hide_ends_m = ANY (string_to_array({list}, ',')::bigint[])
                   ) u
                  GROUP BY 1, 2
                  LIMIT {limit}"
            )
            .select_as::<HeatRow>()
            .await
        })
        .await
    } else {
        db::query!(
            "SELECT (x >> {shift}) AS cx, (y >> {shift}) AS cy, count(DISTINCT trip_id) AS n
               FROM trip_cells
              WHERE user_id = {user_id} AND level = {level}
                AND x BETWEEN {west} AND {east} AND y BETWEEN {south} AND {north}
              GROUP BY 1, 2
              LIMIT {limit}"
        )
        .select_as::<HeatRow>()
        .await
    }
}
