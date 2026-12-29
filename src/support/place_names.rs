//! The name of the place a track passes, read from our own map tiles (`docs/app-api.md`, "Rename and end").
//!
//! A trip is named after the nearest named peak or place in the part of it that may be shown, and the date
//! (`Storetoppen 18. des.`). The names are in the basemap's own vector tiles (`mountain_peak` and `place`
//! layers of the OpenMapTiles schema), so no other service is asked and nothing leaves the server. The newest
//! `basemap-*.pmtiles` of `TILES_PATH` is read with the `pmtiles` crate, a few tiles of zoom 12 around the track
//! (the layers are complete there for any peak or place worth a name) decoded with `mvt-reader`.
//!
//! **Naming never fails and never waits.** A track outside the archive and a track with nothing near it are
//! `Ok(None)`; a missing tiles directory and an archive or a tile that cannot be read are [`Unread`], which says
//! nothing about what is near. The caller names the trip by its date alone for either, unless it has a name to
//! keep. The reading is blocking file I/O, so it runs on a blocking thread, and it is given [`BUDGET`]: past it
//! the answer is [`Unread`] and the request goes on.
//!
//! **Privacy.** The caller passes the track **without** the first and last `share_hide_ends_m` metres of the
//! account, so the name, which every share shows, does not name the place a person left from. The allowed
//! place classes exclude `isolated_dwelling` because a single dwelling may identify someone’s home.
//!
//! The weather panel says "near …" with the same names: [`around`] looks around one point, as far as the caller
//! says, and answers the local and the English name together.

use std::path::{Path, PathBuf};
use std::time::Duration;

use laravel::task;
use mvt_reader::Reader;
use mvt_reader::feature::Value;
use pmtiles::{PmTilesReader, TileCoord};
use serde::{Deserialize, Serialize};

use crate::config::tiles::Tiles;
use crate::support::Locale;

/// How near a named peak or place must be to the track to name it, in metres. A summit walk passes within tens of
/// metres of its top; 500 m names the peak beside a path and the village at its foot, and not the city that is a
/// lake and a ridge away.
pub const NEAR_M: f64 = 500.0;

/// How long a trip's end waits for its name. A tile is read in a millisecond or two; this is for a disk that
/// is not (a network mount, a cold cache).
pub const BUDGET: Duration = Duration::from_millis(750);

/// The zoom the tiles are read at: the highest the basemap has everywhere it is built, and as detailed as the
/// peaks and places get. A tile there is about 5 km across in Norway.
const ZOOM: u8 = 12;

/// Most tiles read for one name. A long trip is named from its first stretch rather than from every tile of it.
const MAX_TILES: usize = 24;

/// The `place` classes that can name a trip: somewhere people live, from a city to a quarter. Not a country,
/// a region, a sea, and not `isolated_dwelling` (a farm, which may be somebody's home).
const PLACES: [&str; 7] = [
    "city",
    "town",
    "village",
    "hamlet",
    "suburb",
    "neighbourhood",
    "quarter",
];

/// Metres in a degree of latitude on the sphere the core measures on.
const METRES_PER_DEGREE: f64 = turlink_core::EARTH_RADIUS_M * std::f64::consts::PI / 180.0;

/// The tiles could not be read, or not in time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unread;

/// What a lookup found: the name of a peak or place, or `None` when nothing is near.
pub type Lookup = Result<Option<String>, Unread>;

/// A peak or place as the tiles name it: locally, and in English where they have an English name (else the
/// local one again).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Names {
    pub name: String,
    pub name_en: String,
}

/// Where the tile archives are (`TILES_PATH`).
pub(crate) fn tiles_directory() -> PathBuf {
    laravel::config()
        .app
        .base_path
        .join(&laravel::config().section::<Tiles>().path)
}

/// The name of the peak or place nearest to `track` (one line of `(lat, lon)` vertices for each segment of the
/// trip), in `locale`. Waits at most [`BUDGET`].
pub async fn nearest(track: Vec<Vec<(f64, f64)>>, locale: Locale) -> Lookup {
    if track.iter().all(Vec::is_empty) {
        return Ok(None);
    }
    let directory = tiles_directory();

    within(BUDGET, move || nearest_in(&directory, &track, locale)).await
}

/// Runs `reading` on a blocking thread and waits at most `budget` for it. A reading that is too slow or that
/// panics is [`Unread`]: what the tiles say is an extra, never a reason for a request to fail or to wait. Public
/// so that a test (`tests/trips.rs`, inside the application, which a blocking task needs) can give it a reading
/// that is slow and a budget that is short.
pub async fn within<T: Send + 'static>(
    budget: Duration,
    reading: impl FnOnce() -> Result<T, Unread> + Send + 'static,
) -> Result<T, Unread> {
    match tokio::time::timeout(budget, task::spawn_blocking(reading)).await {
        Ok(Ok(found)) => found,
        // The reading is still going on its thread, and its answer is dropped. Too slow, or it panicked.
        _ => Err(Unread),
    }
}

/// [`nearest`] on this thread, reading the archive in `directory`. A tile that cannot be read makes it
/// [`Unread`] only when no other tile gives a name.
pub fn nearest_in(directory: &Path, track: &[Vec<(f64, f64)>], locale: Locale) -> Lookup {
    let basemap = newest_archive(directory, "basemap").ok_or(Unread)?;
    let found = search(&basemap, tiles_near(track), track, NEAR_M, locale)?;

    Ok(found.and_then(|candidate| candidate.name_in(locale).map(str::to_owned)))
}

/// The peak or place nearest to `point` `(lat, lon)` and at most `radius_m` from it, in the archive `basemap`,
/// on this thread. A place with no local name does not count.
pub fn around(basemap: &Path, point: (f64, f64), radius_m: f64) -> Result<Option<Names>, Unread> {
    let found = search(
        basemap,
        tiles_around(point, radius_m),
        &[vec![point]],
        radius_m,
        Locale::Nb,
    )?;

    Ok(found.and_then(|candidate| {
        let name = candidate.name?;
        let name_en = candidate.name_en.unwrap_or_else(|| name.clone());

        Some(Names { name, name_en })
    }))
}

/// The candidate of `tiles` nearest to `track` and at most `radius_m` from it, among those with a name in
/// `locale`. A tile that cannot be read makes it [`Unread`] only when no other tile gives one.
fn search(
    basemap: &Path,
    tiles: Vec<(u32, u32)>,
    track: &[Vec<(f64, f64)>],
    radius_m: f64,
    locale: Locale,
) -> Result<Option<Candidate>, Unread> {
    let reader = PmTilesReader::new_with_path(basemap).map_err(|_| Unread)?;

    let mut best: Option<(f64, Candidate)> = None;
    let mut unread = false;
    for (x, y) in tiles {
        let Ok(coord) = TileCoord::new(ZOOM, x, y) else {
            continue;
        };
        let found = match reader.get_tile_decompressed(coord) {
            Ok(None) => continue,
            Ok(Some(tile)) => candidates(&tile, x, y),
            Err(_) => None,
        };
        let Some(found) = found else {
            unread = true;
            continue;
        };
        for candidate in found {
            let metres = distance_to_track(candidate.position, track);
            let Some(name) = candidate.name_in(locale) else {
                continue;
            };
            if metres <= radius_m
                && best.as_ref().is_none_or(|(nearest, best)| {
                    closer(metres, name, *nearest, best.name_in(locale).unwrap_or_default())
                })
            {
                best = Some((metres, candidate));
            }
        }
    }

    match best {
        Some((_, candidate)) => Ok(Some(candidate)),
        None if unread => Err(Unread),
        None => Ok(None),
    }
}

/// Whether `(metres, name)` beats the best so far: nearer, and for the same distance the name that sorts first,
/// so the answer does not depend on the order the tiles were read in.
fn closer(metres: f64, name: &str, best_metres: f64, best_name: &str) -> bool {
    metres < best_metres || (metres == best_metres && name < best_name)
}

/// The newest archive of `layer` in `directory`: the greatest `{layer}-*.pmtiles` by name, which sorts by
/// version (`basemap-2026-12`, `basemap-2027-03`).
pub(crate) fn newest_archive(directory: &Path, layer: &str) -> Option<PathBuf> {
    std::fs::read_dir(directory)
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_prefix(layer)?.strip_prefix('-')?.strip_suffix(".pmtiles"))
                .is_some()
        })
        .max()
}

/// A named peak or place found in a tile. The tiles hold the local name and an English one, nothing else; a
/// feature has at least one of them.
struct Candidate {
    name: Option<String>,
    name_en: Option<String>,
    /// `(lat, lon)`.
    position: (f64, f64),
}

impl Candidate {
    /// Spanish and both Norwegians read the local name, which is Norwegian.
    fn name_in(&self, locale: Locale) -> Option<&str> {
        match locale {
            Locale::En => self.name_en.as_deref().or(self.name.as_deref()),
            _ => self.name.as_deref(),
        }
    }
}

/// The named peaks and places of one tile, with their positions on the earth; `None` when the tile cannot be
/// decoded.
fn candidates(tile: &[u8], x: u32, y: u32) -> Option<Vec<Candidate>> {
    let reader = Reader::new(tile.to_vec()).ok()?;
    let layers = reader.get_layer_metadata().ok()?;

    let mut found = Vec::new();
    for layer in layers
        .iter()
        .filter(|layer| layer.name == "mountain_peak" || layer.name == "place")
    {
        let features = reader.get_features(layer.layer_index).ok()?;
        for feature in features {
            let Some(properties) = feature.properties.as_ref() else {
                continue;
            };
            let text = |key: &str| match properties.get(key) {
                Some(Value::String(text)) if !text.trim().is_empty() => Some(text.trim().to_owned()),
                _ => None,
            };
            if layer.name == "place" && !text("class").is_some_and(|class| PLACES.contains(&class.as_str())) {
                continue;
            }
            let (name, name_en) = (text("name"), text("name_en"));
            if name.is_none() && name_en.is_none() {
                continue;
            }
            for (px, py) in points_of(feature.get_geometry()) {
                found.push(Candidate {
                    name: name.clone(),
                    name_en: name_en.clone(),
                    position: tile_position(
                        x,
                        y,
                        f64::from(px) / f64::from(layer.extent),
                        f64::from(py) / f64::from(layer.extent),
                    ),
                });
            }
        }
    }

    Some(found)
}

/// The positions, in tile coordinates, of a point or a multipoint; nothing for any other geometry.
fn points_of(geometry: &geo_types::Geometry<f32>) -> Vec<(f32, f32)> {
    match geometry {
        geo_types::Geometry::Point(point) => vec![(point.x(), point.y())],
        geo_types::Geometry::MultiPoint(points) => points.0.iter().map(|point| (point.x(), point.y())).collect(),
        _ => Vec::new(),
    }
}

/// The tile `(x, y)` at [`ZOOM`] that holds `(lat, lon)`, clamped to the grid.
fn tile_of(lat: f64, lon: f64) -> (u32, u32) {
    let n = f64::from(1_u32 << ZOOM);
    let x = (lon + 180.0) / 360.0 * n;
    let y = (1.0 - lat.to_radians().tan().asinh() / std::f64::consts::PI) / 2.0 * n;

    // A cast of a float to an integer saturates, so a latitude at the pole stays on the grid.
    (
        (x.floor().max(0.0) as u32).min((1 << ZOOM) - 1),
        (y.floor().max(0.0) as u32).min((1 << ZOOM) - 1),
    )
}

/// `(lat, lon)` of the point `fx`, `fy` (0 to 1, from the top left corner) of tile `(x, y)`: the web
/// mercator inverse.
fn tile_position(x: u32, y: u32, fx: f64, fy: f64) -> (f64, f64) {
    let n = f64::from(1_u32 << ZOOM);
    let lon = (f64::from(x) + fx) / n * 360.0 - 180.0;
    let lat = (std::f64::consts::PI * (1.0 - 2.0 * (f64::from(y) + fy) / n))
        .sinh()
        .atan()
        .to_degrees();

    (lat, lon)
}

/// The tiles worth reading for `track`: those of a point every kilometre along it and of the four points
/// [`NEAR_M`] around each (a peak just over a tile's edge is in the next tile), in the order the track meets
/// them, at most [`MAX_TILES`].
fn tiles_near(track: &[Vec<(f64, f64)>]) -> Vec<(u32, u32)> {
    let mut tiles: Vec<(u32, u32)> = Vec::new();
    let mut add = |lat: f64, lon: f64| {
        let tile = tile_of(lat, lon);
        if tiles.len() < MAX_TILES && !tiles.contains(&tile) {
            tiles.push(tile);
        }
    };

    let around = |lat: f64, lon: f64, add: &mut dyn FnMut(f64, f64)| {
        let d_lat = NEAR_M / METRES_PER_DEGREE;
        let d_lon = d_lat / lat.to_radians().cos().max(0.01);
        for (north, east) in [(0.0, 0.0), (d_lat, 0.0), (-d_lat, 0.0), (0.0, d_lon), (0.0, -d_lon)] {
            add((lat + north).clamp(-85.0, 85.0), lon + east);
        }
    };

    for line in track {
        if let [only] = line.as_slice() {
            around(only.0, only.1, &mut add);
        }
        for pair in line.windows(2) {
            let (from, to) = (pair[0], pair[1]);
            let metres = distance_to_line(from, &[to]);
            let steps = (metres / 1000.0).ceil().max(1.0) as u32;
            for step in 0..=steps {
                let t = f64::from(step) / f64::from(steps);
                around(from.0 + (to.0 - from.0) * t, from.1 + (to.1 - from.1) * t, &mut add);
            }
        }
    }

    tiles
}

/// Every tile that something within `radius_m` of `(lat, lon)` can be in. A radius of kilometres is wider
/// than a tile, so [`tiles_near`]'s five points would leave holes.
fn tiles_around((lat, lon): (f64, f64), radius_m: f64) -> Vec<(u32, u32)> {
    let d_lat = radius_m / METRES_PER_DEGREE;
    let d_lon = d_lat / lat.to_radians().cos().max(0.01);
    let (west, north) = tile_of((lat + d_lat).clamp(-85.0, 85.0), lon - d_lon);
    let (east, south) = tile_of((lat - d_lat).clamp(-85.0, 85.0), lon + d_lon);

    (west..=east)
        .flat_map(|x| (north..=south).map(move |y| (x, y)))
        .collect()
}

/// How far `point` is from the nearest of the lines of `track`, in metres.
fn distance_to_track(point: (f64, f64), track: &[Vec<(f64, f64)>]) -> f64 {
    track
        .iter()
        .map(|line| distance_to_line(point, line))
        .fold(f64::INFINITY, f64::min)
}

/// How far `point` is from the line through `line`'s vertices, in metres, on a flat grid around `point`
/// (right to a fraction of a metre over the few hundred metres that matter).
fn distance_to_line(point: (f64, f64), line: &[(f64, f64)]) -> f64 {
    let scale = point.0.to_radians().cos();
    let to_metres = |(lat, lon): (f64, f64)| {
        let mut delta_lon = lon - point.1;
        if delta_lon > 180.0 {
            delta_lon -= 360.0;
        } else if delta_lon < -180.0 {
            delta_lon += 360.0;
        }

        (
            delta_lon * scale * METRES_PER_DEGREE,
            (lat - point.0) * METRES_PER_DEGREE,
        )
    };

    let vertices: Vec<(f64, f64)> = line.iter().copied().map(to_metres).collect();
    match vertices.as_slice() {
        [] => f64::INFINITY,
        [only] => only.0.hypot(only.1),
        _ => vertices
            .windows(2)
            .map(|pair| {
                let (from, to) = (pair[0], pair[1]);
                let (dx, dy) = (to.0 - from.0, to.1 - from.1);
                let length_squared = dx * dx + dy * dy;
                // The point is the origin, so its position along the segment is where the segment's
                // start is projected back.
                let along = if length_squared == 0.0 {
                    0.0
                } else {
                    ((-from.0 * dx - from.1 * dy) / length_squared).clamp(0.0, 1.0)
                };

                (from.0 + along * dx).hypot(from.1 + along * dy)
            })
            .fold(f64::INFINITY, f64::min),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tile_and_its_corners_agree() {
        // Besseggen's tile (2147, 1154) holds the point (8.7316, 61.5042).
        assert_eq!(tile_of(61.5042, 8.7316), (2147, 1154));

        let (lat, lon) = tile_position(2147, 1154, 0.0, 0.0);
        // Tile rows count down from the north, so just inside the top left corner is a hair south of its latitude.
        assert_eq!(tile_of(lat - 1e-9, lon + 1e-9), (2147, 1154));
        let (south_lat, east_lon) = tile_position(2147, 1154, 1.0, 1.0);
        assert!(south_lat < lat && east_lon > lon);
    }

    #[test]
    fn the_poles_and_the_antimeridian_stay_on_the_grid() {
        assert!(tile_of(90.0, 180.0).0 < 4096 && tile_of(-90.0, -180.0).1 < 4096);
    }

    #[test]
    fn a_distance_is_to_the_line_and_not_to_its_vertices() {
        // A line 2 km long along a parallel, and a point 100 m north of its middle.
        let track = vec![vec![(60.0, 10.0), (60.0, 10.0 + 0.036)]];
        let point = (60.0 + 100.0 / METRES_PER_DEGREE, 10.018);

        assert!((distance_to_track(point, &track) - 100.0).abs() < 1.0);
        // Past the end it is the distance to the end.
        let beyond = (60.0, 10.0 - 0.0018);
        assert!((distance_to_track(beyond, &track) - 100.0).abs() < 1.0);
        assert_eq!(distance_to_track(point, &[]), f64::INFINITY);
        assert!((distance_to_track(point, &[vec![(60.0, 10.018)]]) - 100.0).abs() < 1.0);
    }

    #[test]
    fn two_segments_are_two_lines_and_the_gap_between_them_is_not_a_line() {
        // Two lines 5 km apart along a meridian; a point in the middle of the gap is 2.5 km from either.
        let track = vec![vec![(60.0, 10.0), (60.001, 10.0)], vec![(60.045, 10.0), (60.046, 10.0)]];
        let middle = (60.0225, 10.0);

        assert!(distance_to_track(middle, &track) > 2_000.0);
    }

    #[test]
    fn a_long_track_reads_at_most_the_most_tiles_and_a_short_one_a_few() {
        // 200 km east along a parallel.
        let long = vec![vec![(60.0, 5.0), (60.0, 8.6)]];
        assert_eq!(tiles_near(&long).len(), MAX_TILES);

        let short = tiles_near(&[vec![(61.5042, 8.7316)]]);
        assert!(short.contains(&(2147, 1154)) && short.len() <= 5, "{short:?}");
    }

    #[test]
    fn the_nearer_name_wins_and_a_tie_goes_to_the_first_in_the_alphabet() {
        assert!(closer(10.0, "Z", 20.0, "A"));
        assert!(!closer(20.0, "A", 10.0, "Z"));
        assert!(closer(10.0, "A", 10.0, "B"));
        assert!(!closer(10.0, "B", 10.0, "A"));
    }

    #[test]
    fn only_a_basemap_is_a_basemap_and_the_newest_wins() {
        let directory = std::env::temp_dir().join(format!("turlink-place-names-{}", std::process::id()));
        std::fs::create_dir_all(&directory).expect("a scratch directory");
        for name in [
            "basemap-2026-12.pmtiles",
            "basemap-2027-03.pmtiles",
            "terrain-2028-01.pmtiles",
            "basemap-notes.txt",
        ] {
            std::fs::write(directory.join(name), b"").expect("a file");
        }

        let newest = newest_archive(&directory, "basemap");
        let terrain = newest_archive(&directory, "terrain");
        std::fs::remove_dir_all(&directory).expect("clean up");

        let name = |path: Option<PathBuf>| path.and_then(|path| path.file_name().map(ToOwned::to_owned));
        assert_eq!(name(newest), Some("basemap-2027-03.pmtiles".into()));
        assert_eq!(name(terrain), Some("terrain-2028-01.pmtiles".into()));
        assert_eq!(newest_archive(Path::new("/nonexistent/turlink"), "basemap"), None);
    }

    fn fixture_basemap() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tiles/basemap-2026-12.pmtiles")
    }

    #[test]
    fn a_point_is_named_from_as_far_as_it_is_told_to_look() {
        // About 2 km east of the peak that names the walk past it.
        let point = (61.5042, 8.7690);
        let basemap = fixture_basemap();

        assert_eq!(around(&basemap, point, NEAR_M), Ok(None));
        let found = around(&basemap, point, 5_000.0)
            .expect("the fixture reads")
            .expect("a name");
        // Both names in one answer, and the tiles' own English name is the local one where they have no other.
        assert!(!found.name.is_empty() && !found.name_en.is_empty(), "{found:?}");
        // What it names is within the radius, and nothing nearer than it is left out.
        assert_eq!(
            around(&basemap, (61.5042, 8.7316), NEAR_M),
            around(&basemap, (61.5042, 8.7316), 5_000.0)
        );
        assert_eq!(
            around(&basemap, (61.5042, 8.7316), NEAR_M).map(|found| found.map(|found| found.name)),
            Ok(Some("Besseggen".to_owned()))
        );
        // Far outside the archive there is nothing, which is an answer and not a failure.
        assert_eq!(around(&basemap, (10.0, 10.0), 5_000.0), Ok(None));
        assert_eq!(around(Path::new("/nonexistent/turlink"), point, 5_000.0), Err(Unread));
    }

    #[test]
    fn a_radius_wider_than_a_tile_reads_every_tile_it_reaches() {
        let radius = 5_000.0;
        for point in [(58.0, 7.0), (61.5042, 8.7316), (69.65, 18.96), (78.22, 15.65)] {
            let tiles = tiles_around(point, radius);
            // Walk the circle's edge: whatever tile it passes through is read.
            for degree in 0..360 {
                let angle = f64::from(degree).to_radians();
                let north = radius * angle.cos() / METRES_PER_DEGREE;
                let east = radius * angle.sin() / METRES_PER_DEGREE / f64::cos(f64::to_radians(point.0));
                assert!(
                    tiles.contains(&tile_of(point.0 + north * 0.999, point.1 + east * 0.999)),
                    "{point:?} at {degree} degrees"
                );
            }
        }
    }

    #[test]
    fn an_english_reader_gets_the_english_name_and_the_others_the_local_one() {
        let both = Candidate {
            name: Some("Nordkapp".to_owned()),
            name_en: Some("North Cape".to_owned()),
            position: (71.17, 25.78),
        };
        let english_only = Candidate {
            name: None,
            name_en: Some("North Cape".to_owned()),
            position: (71.17, 25.78),
        };

        assert_eq!(both.name_in(Locale::En), Some("North Cape"));
        for locale in [Locale::Nb, Locale::Nn, Locale::Es] {
            assert_eq!(both.name_in(locale), Some("Nordkapp"));
            assert_eq!(english_only.name_in(locale), None);
        }
        assert_eq!(english_only.name_in(Locale::En), Some("North Cape"));
    }

    /// A scratch directory holding one file called `name` with `content`, removed by [`Scratch::drop`].
    struct Scratch(PathBuf);

    impl Scratch {
        fn with_file(label: &str, name: &str, content: &[u8]) -> Scratch {
            let directory = std::env::temp_dir().join(format!("turlink-place-names-{label}-{}", std::process::id()));
            std::fs::create_dir_all(&directory).expect("a scratch directory");
            std::fs::write(directory.join(name), content).expect("a file");

            Scratch(directory)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A walk through the peak of the fixture tile (`tests/fixtures/tiles`).
    fn past_the_peak() -> Vec<Vec<(f64, f64)>> {
        vec![vec![(61.5042, 8.7216), (61.5042, 8.7416)]]
    }

    #[test]
    fn an_archive_that_cannot_be_read_is_told_from_one_with_nothing_near() {
        let track = past_the_peak();
        // The good archive names the peak, so the track is one that would have a name, and a track away from it
        // has nothing near.
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tiles");
        assert_eq!(
            nearest_in(&fixtures, &track, Locale::Nb),
            Ok(Some("Besseggen".to_owned()))
        );
        let away = vec![vec![(60.0, 10.0), (60.001, 10.0)]];
        assert_eq!(nearest_in(&fixtures, &away, Locale::Nb), Ok(None));

        // Not a PMTiles file at all, an empty one, one cut short after a valid-looking header start.
        for (label, content) in [
            ("garbage", b"this is not a map".to_vec()),
            ("empty", Vec::new()),
            ("header", b"PMTiles\x03".to_vec()),
        ] {
            let scratch = Scratch::with_file(label, "basemap-2026-12.pmtiles", &content);

            assert_eq!(nearest_in(&scratch.0, &track, Locale::Nb), Err(Unread), "{label}");
        }
        // A directory with no basemap in it, and one that is not there.
        let other = Scratch::with_file("terrain", "terrain-2026-12.pmtiles", b"");
        assert_eq!(nearest_in(&other.0, &track, Locale::Nb), Err(Unread));
        assert_eq!(
            nearest_in(Path::new("/nonexistent/turlink"), &track, Locale::Nb),
            Err(Unread)
        );
    }

    // A reading past its budget, or one that panics, is tested in `tests/trips.rs`: a blocking task needs the
    // application around it.

    #[tokio::test]
    async fn a_track_with_nothing_in_it_is_not_looked_up() {
        assert_eq!(nearest(Vec::new(), Locale::Nb).await, Ok(None));
        assert_eq!(nearest(vec![Vec::new()], Locale::Nb).await, Ok(None));
    }
}
