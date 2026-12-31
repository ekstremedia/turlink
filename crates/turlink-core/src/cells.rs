//! The grid under the heatmap: which cells of the map a walk went through (`docs/app-api.md`, "The heatmap").
//!
//! # The grid
//!
//! Cells are squares of the **Web Mercator plane**, the plane the map is drawn on, 50 m on a side
//! ([`CELL_M`]). A metre of that plane is `cos(latitude)` metres of ground, so the finest cell is **50 m on the
//! ground at the equator and about 25 m at 60 degrees north** (the latitude of Norway, which is what the app is
//! for). The plane's origin is the point 180 degrees west and at the south edge of the plane
//! (85.05 degrees south), so every cell number is a whole number from 0 up, and `x` grows east and `y` north.
//!
//! **A coarser grid is the same grid in whole steps.** The cell of exponent `e` is `2^e` of the finest cells
//! on a side, and its number is the finest cell's number shifted right by `e`: `cell(x, y, e) = (x >> e, y >> e)`.
//! Nothing is stored for a coarser grid except where speed asks for it ([`LEVELS`]), and a coarse cell is
//! always a whole number of fine ones, so a count of **trips** in a coarse cell is a count of the distinct
//! trips of the fine cells it holds, never a sum.
//!
//! A walk is more than its fixes: a fix every five seconds is a step of 7 m and a run or a sparse upload is
//! more, so the **legs between two fixes** are walked cell by cell ([`cells_of`]) and nothing is left out where
//! the line went. A break (`new_segment`) is not walked across.

use crate::recorded::Fix;

/// The edge of the finest cell, in metres of the Web Mercator plane.
pub const CELL_M: f64 = 50.0;

/// The exponents a trip's cells are stored at: `50 m`, `200 m`, `800 m`, `3.2 km` and `12.8 km` of the plane. A
/// view is served from the coarsest stored level that is not coarser than the cells it asks for, so that a
/// country is read from a few hundred rows and a street from a few thousand, whatever the trips are worth in all.
pub const LEVELS: [u32; 5] = [0, 2, 4, 6, 8];

/// The exponent at map zoom 0: `50 · 2^13` m cells (the contract's choice, `docs/app-api.md`).
pub const MAX_EXPONENT: u32 = 13;

/// The most steps one leg is walked in. A longer leg (a hundred kilometres of ferry between two fixes) is not
/// walked at all: only its two ends count, and a hole in a line is better than a line across a sea.
const MAX_STEPS: f64 = 4_000.0;

/// Half the plane's width, in metres: where the grid's origin is.
const ORIGIN_M: f64 = 20_037_508.342_789_244;

/// The sphere's radius the plane is made on, in metres.
const RADIUS_M: f64 = 6_378_137.0;

/// The latitude the plane ends at.
const MAX_LAT: f64 = 85.051_128_779_806_59;

/// One cell of the finest grid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Cell {
    /// The column, from the west edge of the plane.
    pub x: u32,
    /// The row, from the south edge of the plane.
    pub y: u32,
}

impl Cell {
    /// The cell of exponent `exponent` that holds this one.
    pub fn at(self, exponent: u32) -> Cell {
        Cell {
            x: self.x >> exponent,
            y: self.y >> exponent,
        }
    }
}

/// The exponent of the cells a map at zoom `zoom` is shown with: `max(0, 13 - zoom)`.
pub fn exponent_for_zoom(zoom: u32) -> u32 {
    MAX_EXPONENT.saturating_sub(zoom)
}

/// How many tiles of zoom `zoom` a side a map view may be and still be asked for (the contract's choice). A tile
/// is one of the `2^zoom` round the world: 512 CSS pixels at MapLibre's zoom, so 64 is 32,768 pixels, at least four
/// times a 4K screen's 3,840 (a rotated view is no more than its diagonal), and the whole world at zoom 6 and
/// below, where a map cannot show more than the world. A client clamps its box to this (a pitched view's can exceed it).
pub const MAX_VIEW_TILES: f64 = 64.0;

/// How wide and how tall, in tiles of zoom `zoom`, the box `[west, south, east, north]` is: width along the
/// equator's scale (a tile is `360 / 2^zoom` degrees of longitude), height on the plane (a tile is
/// `2π·R / 2^zoom` metres of it), because a view's height is that of the plane and not of the latitudes.
pub fn view_tiles(bbox: [f64; 4], zoom: u32) -> (f64, f64) {
    let tiles = f64::from(1_u32 << zoom.min(30));
    let width = (bbox[2] - bbox[0]) / 360.0 * tiles;
    let south = RADIUS_M
        * (std::f64::consts::FRAC_PI_4 + bbox[1].clamp(-MAX_LAT, MAX_LAT).to_radians() / 2.0)
            .tan()
            .ln();
    let north = RADIUS_M
        * (std::f64::consts::FRAC_PI_4 + bbox[3].clamp(-MAX_LAT, MAX_LAT).to_radians() / 2.0)
            .tan()
            .ln();
    let height = (north - south) / (2.0 * ORIGIN_M) * tiles;

    (width, height)
}

/// The edge, in metres of the plane, of a cell of exponent `exponent`: `50 · 2^exponent`.
pub fn edge_m(exponent: u32) -> f64 {
    CELL_M * f64::from(1_u32 << exponent)
}

/// The finest cell that holds `lat`, `lon`. A latitude past the plane's edge is read as the edge.
pub fn cell_of(lat: f64, lon: f64) -> Cell {
    let (x, y) = plane(lat, lon);

    Cell {
        x: (x / CELL_M).floor() as u32,
        y: (y / CELL_M).floor() as u32,
    }
}

/// The finest cells a walk went through, each once, in order of number: every fix's, and the cells along the
/// straight leg from each fix to the next one of its segment (a fix with `new_segment` is joined to nothing).
///
/// ```
/// use turlink_core::{Fix, cells::cells_of};
///
/// let fix = |lat| Fix { lat, lon: 10.0, ele: None, time_ms: 0, new_segment: false };
/// // Two fixes 222 m of ground apart (about 444 m of the plane, nine 50 m cells): every cell between them is there.
/// let walked = cells_of(&[fix(60.0), fix(60.002)]);
/// assert!(walked.len() >= 8);
/// ```
pub fn cells_of(fixes: &[Fix]) -> Vec<Cell> {
    let mut found = Vec::with_capacity(fixes.len());
    let mut before: Option<(f64, f64)> = None;

    for fix in fixes {
        let here = plane(fix.lat, fix.lon);
        match before.filter(|_| !fix.new_segment) {
            Some(from) => walk(from, here, &mut found),
            None => found.push(cell_at_plane(here)),
        }
        before = Some(here);
    }
    found.sort_unstable();
    found.dedup();

    found
}

/// The stored levels of a trip's cells: `(exponent, cell)` for every level of [`LEVELS`] and every cell of that
/// level the trip touches, once each. `fine` is what [`cells_of`] returned.
pub fn levels_of(fine: &[Cell]) -> Vec<(u32, Cell)> {
    let mut rows = Vec::new();
    for exponent in LEVELS {
        let mut level: Vec<Cell> = fine.iter().map(|cell| cell.at(exponent)).collect();
        level.sort_unstable();
        level.dedup();
        rows.extend(level.into_iter().map(|cell| (exponent, cell)));
    }

    rows
}

/// The stored level that serves cells of exponent `exponent`: the coarsest of [`LEVELS`] that is not coarser.
pub fn level_for(exponent: u32) -> u32 {
    LEVELS.into_iter().rev().find(|level| *level <= exponent).unwrap_or(0)
}

/// The centre of `cell`, a cell of exponent `exponent`, as `(lat, lon)`.
pub fn centre(cell: Cell, exponent: u32) -> (f64, f64) {
    let edge = edge_m(exponent);
    let x = (f64::from(cell.x) + 0.5) * edge - ORIGIN_M;
    let y = (f64::from(cell.y) + 0.5) * edge - ORIGIN_M;

    let lon = (x / RADIUS_M).to_degrees();
    let lat = (2.0 * (y / RADIUS_M).exp().atan() - std::f64::consts::FRAC_PI_2).to_degrees();

    (lat, lon)
}

/// The cells of exponent `exponent` a box `[west, south, east, north]` touches, as `(first, last)` corners
/// (both included): the south-west cell and the north-east one.
pub fn span(bbox: [f64; 4], exponent: u32) -> (Cell, Cell) {
    let south_west = cell_of(bbox[1], bbox[0]).at(exponent);
    let north_east = cell_of(bbox[3], bbox[2]).at(exponent);

    (south_west, north_east)
}

/// `(lat, lon)` on the plane, in metres from the grid's origin.
pub(crate) fn plane(lat: f64, lon: f64) -> (f64, f64) {
    let lat = lat.clamp(-MAX_LAT, MAX_LAT);
    let x = RADIUS_M * lon.to_radians() + ORIGIN_M;
    let y = RADIUS_M * (std::f64::consts::FRAC_PI_4 + lat.to_radians() / 2.0).tan().ln() + ORIGIN_M;

    (x.clamp(0.0, 2.0 * ORIGIN_M - 1e-6), y.clamp(0.0, 2.0 * ORIGIN_M - 1e-6))
}

fn cell_at_plane((x, y): (f64, f64)) -> Cell {
    Cell {
        x: (x / CELL_M).floor() as u32,
        y: (y / CELL_M).floor() as u32,
    }
}

/// Adds the cells along the straight leg `from` to `to` (both on the plane), sampled twice a cell.
fn walk(from: (f64, f64), to: (f64, f64), found: &mut Vec<Cell>) {
    let longest = (to.0 - from.0).abs().max((to.1 - from.1).abs());
    let steps = (longest / (CELL_M / 2.0)).ceil();
    if steps > MAX_STEPS {
        found.push(cell_at_plane(from));
        found.push(cell_at_plane(to));
        return;
    }

    let steps = steps.max(1.0) as u32;
    for step in 0..=steps {
        let share = f64::from(step) / f64::from(steps);
        found.push(cell_at_plane((
            from.0 + (to.0 - from.0) * share,
            from.1 + (to.1 - from.1) * share,
        )));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_view_is_measured_in_tiles_of_its_zoom() {
        // The world is 2^z tiles wide and, on the plane, 2^z tall.
        let world = view_tiles([-180.0, -MAX_LAT, 180.0, MAX_LAT], 6);
        assert!(
            (world.0 - 64.0).abs() < 1e-9 && (world.1 - 64.0).abs() < 1e-6,
            "{world:?}"
        );
        // One degree of longitude at zoom 13: 8192 / 360 tiles.
        let one = view_tiles([10.0, 60.0, 11.0, 60.1], 13);
        assert!((one.0 - 8192.0 / 360.0).abs() < 1e-9);
        // A 4K screen (15 tiles of 256 px a side) at zoom 14 is far inside the bound.
        let screen = view_tiles([10.0, 60.0, 10.0 + 15.0 * 360.0 / 16384.0, 60.05], 14);
        assert!(screen.0 < MAX_VIEW_TILES && screen.1 < MAX_VIEW_TILES);
        // The same degrees ask for 64 times more tiles six zooms deeper.
        assert!((view_tiles([0.0, 0.0, 1.0, 1.0], 12).0 / view_tiles([0.0, 0.0, 1.0, 1.0], 6).0 - 64.0).abs() < 1e-9);
    }

    fn fix(lat: f64, lon: f64, new_segment: bool) -> Fix {
        Fix {
            lat,
            lon,
            ele: None,
            time_ms: 0,
            new_segment,
        }
    }

    #[test]
    fn a_coarser_cell_is_a_whole_number_of_finer_ones() {
        // Any point: its cell at exponent e is the finest cell shifted, so the grids nest exactly.
        for (lat, lon) in [
            (59.3, 10.4),
            (60.1, 10.2),
            (-33.9, 151.2),
            (0.0, 0.0),
            (69.6, 18.9),
            (-0.0001, -179.99),
        ] {
            let fine = cell_of(lat, lon);
            for exponent in 0..=MAX_EXPONENT {
                let (south_west, north_east) = span([lon, lat, lon, lat], exponent);
                assert_eq!(south_west, north_east);
                assert_eq!(south_west, fine.at(exponent), "{lat},{lon} at {exponent}");
            }
        }
    }

    #[test]
    fn the_centre_of_a_cell_lies_inside_it_and_within_half_an_edge_of_the_point() {
        for (lat, lon) in [(59.3, 10.4), (60.1, 10.2), (-33.9, 151.2), (69.6, 18.9)] {
            for exponent in [0, 3, 8] {
                let cell = cell_of(lat, lon).at(exponent);
                let (centre_lat, centre_lon) = centre(cell, exponent);

                assert_eq!(cell_of(centre_lat, centre_lon).at(exponent), cell);
                // The cell is at most half an edge of the plane from its centre, east or west: in degrees of longitude.
                let half_edge_degrees = (edge_m(exponent) / 2.0 / RADIUS_M).to_degrees();
                assert!(
                    (centre_lon - lon).abs() <= half_edge_degrees + 1e-9,
                    "{lat},{lon} {exponent}"
                );
            }
        }
    }

    #[test]
    fn a_leg_is_walked_cell_by_cell_with_no_gap() {
        // 220 m due north (440 m of the plane): far more than one 50 m cell between the two fixes.
        let walked = cells_of(&[fix(60.0, 10.0, false), fix(60.002, 10.0, false)]);

        assert!(walked.len() >= 8, "{}", walked.len());
        assert!(
            walked
                .windows(2)
                .all(|pair| pair[1].y - pair[0].y <= 1 && pair[0].x == pair[1].x)
        );
        assert_eq!(walked.first().copied(), Some(cell_of(60.0, 10.0)));
        assert_eq!(walked.last().copied(), Some(cell_of(60.002, 10.0)));
    }

    #[test]
    fn a_diagonal_leg_leaves_no_cell_out_either() {
        let walked = cells_of(&[fix(60.0, 10.0, false), fix(60.001, 10.002, false)]);

        // Every cell is next to another one (an 8-neighbourhood is enough: the sampling is twice a cell).
        for cell in &walked {
            assert!(
                walked
                    .iter()
                    .any(|other| other != cell && cell.x.abs_diff(other.x) <= 1 && cell.y.abs_diff(other.y) <= 1),
                "{cell:?} is alone"
            );
        }
    }

    #[test]
    fn a_break_is_not_walked_across() {
        let walked = cells_of(&[
            fix(60.0, 10.0, false),
            fix(60.0001, 10.0, false),
            fix(61.0, 10.0, true),
            fix(61.0001, 10.0, false),
        ]);

        // Four fixes and the two short legs: a handful of cells, not the 111 km between the segments.
        assert!(walked.len() <= 8, "{}", walked.len());
        let between = |cell: &&Cell| cell.y > cell_of(60.0001, 10.0).y && cell.y < cell_of(61.0, 10.0).y;
        assert_eq!(
            walked.iter().filter(between).count(),
            0,
            "nothing between the two segments"
        );
    }

    #[test]
    fn a_leg_too_long_to_walk_counts_only_its_ends() {
        let walked = cells_of(&[fix(59.0, 10.0, false), fix(63.0, 10.0, false)]);

        assert_eq!(walked, vec![cell_of(59.0, 10.0), cell_of(63.0, 10.0)]);
    }

    #[test]
    fn no_fix_is_no_cell_and_one_fix_is_one() {
        assert!(cells_of(&[]).is_empty());
        assert_eq!(cells_of(&[fix(60.0, 10.0, true)]), vec![cell_of(60.0, 10.0)]);
    }

    #[test]
    fn each_level_holds_a_cell_once_and_the_levels_nest() {
        let walked = cells_of(&[
            fix(60.0, 10.0, false),
            fix(60.02, 10.02, false),
            fix(60.03, 10.0, false),
        ]);
        let rows = levels_of(&walked);

        for exponent in LEVELS {
            let level: Vec<Cell> = rows
                .iter()
                .filter(|(e, _)| *e == exponent)
                .map(|(_, cell)| *cell)
                .collect();
            let mut expected: Vec<Cell> = walked.iter().map(|cell| cell.at(exponent)).collect();
            expected.sort_unstable();
            expected.dedup();
            assert_eq!(level, expected, "level {exponent}");
        }
        let counts: Vec<usize> = LEVELS
            .iter()
            .map(|e| rows.iter().filter(|(x, _)| x == e).count())
            .collect();
        assert!(counts.windows(2).all(|pair| pair[1] <= pair[0]), "{counts:?}");
    }

    #[test]
    fn the_stored_level_for_an_exponent_is_the_coarsest_that_is_not_coarser() {
        let expected = [(0, 0), (1, 0), (2, 2), (3, 2), (5, 4), (6, 6), (7, 6), (8, 8), (14, 8)];
        for (exponent, level) in expected {
            assert_eq!(level_for(exponent), level, "exponent {exponent}");
        }
    }

    #[test]
    fn zoom_gives_the_exponent_of_the_contract() {
        assert_eq!(exponent_for_zoom(22), 0);
        assert_eq!(exponent_for_zoom(14), 0);
        assert_eq!(exponent_for_zoom(13), 0);
        assert_eq!(exponent_for_zoom(12), 1);
        assert_eq!(exponent_for_zoom(11), 2);
        assert_eq!(exponent_for_zoom(0), 13);
        assert_eq!(edge_m(0), 50.0);
        assert_eq!(edge_m(2), 200.0);
        assert_eq!(edge_m(13), 50.0 * 8_192.0);
    }

    #[test]
    fn a_finest_cell_is_fifty_metres_of_ground_at_the_equator_and_about_twenty_five_at_sixty_north() {
        // The ground length of one cell's width, east-west, from the great-circle distance of its two edges.
        let ground = |lat: f64| {
            let cell = cell_of(lat, 10.0);
            let (_, west) = centre(cell, 0);
            let (_, east) = centre(
                Cell {
                    x: cell.x + 1,
                    y: cell.y,
                },
                0,
            );
            (east - west).to_radians() * RADIUS_M * lat.to_radians().cos()
        };

        assert!((ground(0.0) - 50.0).abs() < 0.01, "{}", ground(0.0));
        assert!((ground(60.0) - 25.0).abs() < 0.1, "{}", ground(60.0));
    }

    #[test]
    fn a_box_names_the_cells_it_touches_and_the_poles_are_cut_at_the_planes_edge() {
        let (south_west, north_east) = span([10.0, 60.0, 10.01, 60.005], 0);
        assert!(north_east.x > south_west.x && north_east.y > south_west.y);
        // Past the edge is the edge, never a panic or a wrapped number.
        assert_eq!(cell_of(90.0, 180.0), cell_of(85.06, 179.9999999));
        assert_eq!(cell_of(-90.0, -180.0).x, 0);
    }
}
