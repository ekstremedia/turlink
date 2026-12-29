//! The height of the ground at a place, read from our own terrain tiles: what a forecast is asked for, so that
//! MET corrects its temperature for the hills (`docs/app-api.md`, "Weather").
//!
//! It is the server's copy of `resources/js/map/terrain-heights.ts`, and both must give the same height: the
//! Terrarium-encoded WebP tile of zoom [`ZOOM`] of the newest `terrain-*.pmtiles`, and the bilinear mix of the
//! four pixels around the place, the edge's pixel beyond the edge (a neighbouring tile is not read), to a
//! decimetre.
//!
//! **A place with no tile has no height** (`Ok(None)`: unknown, never 0). The archive has zoom [`ZOOM`] for
//! Norway alone. A tile that cannot be read is [`Unread`], which says nothing about the ground. Reading is
//! blocking file I/O and a couple of milliseconds of decoding: run it through `place_names::within`.

use std::f64::consts::PI;
use std::io::Cursor;
use std::path::Path;

use image_webp::WebPDecoder;
use pmtiles::{PmTilesReader, TileCoord};

use crate::support::place_names::Unread;

/// The highest zoom of the terrain archive (`TERRAIN_MAXZOOM` of `resources/js/map/style.ts`).
const ZOOM: u8 = 12;

/// The highest latitude of the Web Mercator map: there are no tiles beyond it.
const MAX_LATITUDE: f64 = 85.051_128_779_8;

/// Far above the 512 pixels a side of our tiles: a larger image is not one of them, and is not allocated for.
const MAX_SIDE: u32 = 2048;

/// The height in metres, to a decimetre, at `(lat, lon)` in the terrain `archive`, on this thread.
pub fn height_in(archive: &Path, lat: f64, lon: f64) -> Result<Option<f64>, Unread> {
    let Some(place) = Place::of(lat, lon) else {
        return Ok(None);
    };
    let reader = PmTilesReader::new_with_path(archive).map_err(|_| Unread)?;
    let coord = TileCoord::new(ZOOM, place.column, place.row).map_err(|_| Unread)?;
    let Some(bytes) = reader.get_tile_decompressed(coord).map_err(|_| Unread)? else {
        return Ok(None);
    };

    Ok(Some(Tile::decode(&bytes)?.height_at(place.across, place.down)))
}

/// Where a place is on the grid of zoom [`ZOOM`]: its tile, and how far into that tile it is, 0 to 1 from the
/// top left corner.
struct Place {
    column: u32,
    row: u32,
    across: f64,
    down: f64,
}

impl Place {
    /// `None` for what is not a place on the map.
    fn of(lat: f64, lon: f64) -> Option<Self> {
        if !lat.is_finite() || !lon.is_finite() || lat.abs() > MAX_LATITUDE || lon.abs() > 180.0 {
            return None;
        }
        let scale = f64::from(1_u32 << ZOOM);
        let x = (lon + 180.0) / 360.0 * scale;
        let y = (1.0 - lat.to_radians().tan().asinh() / PI) / 2.0 * scale;
        // The cast saturates at 0, which is where a rounding error just north of the top row belongs.
        let last = (1_u32 << ZOOM) - 1;
        let (column, row) = ((x.floor() as u32).min(last), (y.floor() as u32).min(last));

        Some(Self {
            column,
            row,
            across: x - f64::from(column),
            down: y - f64::from(row),
        })
    }
}

/// A decoded square tile.
struct Tile {
    side: usize,
    /// Bytes to a pixel: red, green and blue, and alpha where the image has it.
    stride: usize,
    pixels: Vec<u8>,
}

impl Tile {
    fn decode(webp: &[u8]) -> Result<Self, Unread> {
        let mut decoder = WebPDecoder::new(Cursor::new(webp)).map_err(|_| Unread)?;
        let (width, height) = decoder.dimensions();
        if width == 0 || width != height || width > MAX_SIDE {
            return Err(Unread);
        }
        let mut pixels = vec![0; decoder.output_buffer_size().ok_or(Unread)?];
        decoder.read_image(&mut pixels).map_err(|_| Unread)?;

        Ok(Self {
            side: width as usize,
            stride: if decoder.has_alpha() { 4 } else { 3 },
            pixels,
        })
    }

    /// The height a Terrarium pixel says.
    fn pixel(&self, column: usize, row: usize) -> f64 {
        let at = (row * self.side + column) * self.stride;
        let [red, green, blue] = [0, 1, 2].map(|channel| f64::from(self.pixels[at + channel]));

        red * 256.0 + green + blue / 256.0 - 32768.0
    }

    /// The mix of the four pixels around the point `across`, `down` (0 to 1) of the tile, where a pixel's centre
    /// is half a pixel in.
    fn height_at(&self, across: f64, down: f64) -> f64 {
        let last = self.side - 1;
        let inside = |part: f64| (part * self.side as f64 - 0.5).clamp(0.0, last as f64);
        let (x, y) = (inside(across), inside(down));
        let (left, top) = (x.floor() as usize, y.floor() as usize);
        let (right, bottom) = ((left + 1).min(last), (top + 1).min(last));
        let (fx, fy) = (x - left as f64, y - top as f64);
        let above = self.pixel(left, top) * (1.0 - fx) + self.pixel(right, top) * fx;
        let below = self.pixel(left, bottom) * (1.0 - fx) + self.pixel(right, bottom) * fx;
        let height = above * (1.0 - fy) + below * fy;

        // Half up, as `Math.round` does in the browser.
        (height * 10.0 + 0.5).floor() / 10.0
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::path::PathBuf;

    use super::*;

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join(name)
    }

    fn terrain() -> PathBuf {
        fixture("tests/fixtures/tiles/terrain-2026-12.pmtiles")
    }

    /// `tests/fixtures/example-terrain.json` is what the JavaScript sums read from the same archive at every
    /// point of the example trip (`tests/fixtures/terrain.mjs`), so the two are held to the same heights. It is
    /// read on the path **before** the trip's GPS spikes are put in, so the spiked points, which stand far from
    /// both their neighbours, are left out.
    #[test]
    fn every_point_of_the_example_trip_has_the_height_the_browser_sums_give_it() {
        let gpx = std::fs::read(fixture("tests/fixtures/gpx/jotunheimen.gpx")).expect("the example trip");
        let points: Vec<(f64, f64)> = turlink_core::parse_gpx(&gpx)
            .expect("the example trip parses")
            .segments
            .iter()
            .flat_map(|segment| segment.points.iter().map(|point| (point.lat, point.lon)))
            .collect();
        let table: serde_json::Value =
            serde_json::from_slice(&std::fs::read(fixture("tests/fixtures/example-terrain.json")).expect("the table"))
                .expect("the table is JSON");
        let heights = table["heights"].as_array().expect("heights");
        assert_eq!(points.len(), heights.len());

        // The same steps as `height_in`, with each tile decoded once: 2 820 decodes would take minutes here.
        let reader = PmTilesReader::new_with_path(terrain()).expect("the archive opens");
        let mut tiles = HashMap::new();
        // About 100 m: no walker is that far from the fix before and the fix after.
        let far = |a: (f64, f64), b: (f64, f64)| (a.0 - b.0).hypot((a.1 - b.1) / 2.0) > 0.001;
        let spiked = |index: usize| {
            let neighbours = [index.checked_sub(1), Some(index + 1)];
            neighbours
                .into_iter()
                .flatten()
                .filter_map(|other| points.get(other))
                .all(|other| far(points[index], *other))
        };
        let mut left_out = 0;
        for (index, ((lat, lon), expected)) in points.iter().zip(heights).enumerate() {
            if spiked(index) {
                left_out += 1;
                continue;
            }
            let place = Place::of(*lat, *lon).expect("on the map");
            let tile = tiles.entry((place.column, place.row)).or_insert_with(|| {
                let coord = TileCoord::new(ZOOM, place.column, place.row).expect("a tile");
                let bytes = reader
                    .get_tile_decompressed(coord)
                    .expect("reads")
                    .expect("in the fixture");
                Tile::decode(&bytes).expect("a tile")
            });

            assert_eq!(
                Some(tile.height_at(place.across, place.down)),
                expected.as_f64(),
                "{lat}, {lon}"
            );
        }
        assert!(left_out <= 10, "{left_out} points left out");
        assert!(tiles.len() > 1, "the trip crosses a tile edge");
        let (first, expected) = (points[0], heights[0].as_f64());
        assert_eq!(height_in(&terrain(), first.0, first.1), Ok(expected));
    }

    #[test]
    fn a_place_without_a_tile_has_no_height_and_a_broken_archive_says_nothing() {
        assert_eq!(height_in(&terrain(), 59.91, 10.75), Ok(None));
        for (lat, lon) in [(86.0, 10.0), (61.5, 181.0), (f64::NAN, 10.0)] {
            assert_eq!(height_in(&terrain(), lat, lon), Ok(None), "{lat}, {lon}");
        }
        assert_eq!(height_in(Path::new("/nonexistent/turlink"), 61.5, 8.7), Err(Unread));

        let scratch = std::env::temp_dir().join(format!("turlink-ground-{}.pmtiles", std::process::id()));
        std::fs::write(&scratch, b"this is not a map").expect("a file");
        let read = height_in(&scratch, 61.5, 8.7);
        std::fs::remove_file(&scratch).expect("clean up");
        assert_eq!(read, Err(Unread));
        assert!(Tile::decode(b"not a WebP").is_err());
    }

    #[test]
    fn a_height_is_the_mix_of_four_pixels_and_the_edge_pixel_beyond_the_edge() {
        // Two by two pixels of 0, 100, 200 and 300 metres. Terrarium: red 128 is zero, green the metres.
        let pixels = [[128, 0, 0], [128, 100, 0], [128, 200, 0], [129, 44, 0]].concat();
        let tile = Tile {
            side: 2,
            stride: 3,
            pixels,
        };

        assert_eq!(tile.height_at(0.25, 0.25), 0.0);
        assert_eq!(tile.height_at(0.75, 0.25), 100.0);
        assert_eq!(tile.height_at(0.5, 0.5), 150.0);
        assert_eq!(tile.height_at(0.0, 0.0), 0.0);
        assert_eq!(tile.height_at(1.0, 1.0), 300.0);
        assert_eq!(tile.height_at(0.375, 0.25), 25.0);
    }
}
