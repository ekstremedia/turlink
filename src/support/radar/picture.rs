//! One picture of the rain over mainland Norway: MET's grid laid on the map's projection, in the three strengths the
//! forecast panel has (R46 of `docs/map-screen.md`), clear where it is dry and veiled where in Norway the radar does not see.
//!
//! It is the same for everyone and names no place, and small enough for a phone: a pixel is 2 km of the Web Mercator
//! plane, which is 1 km of ground at 60 degrees north, as fine as the grid, and a PNG with a palette of six.

use std::f64::consts::FRAC_PI_4;
use std::io::Cursor;
use std::sync::LazyLock;

use super::grid::{CELL_M, COLUMNS, FIRST, NO_VALUE, ROWS};

pub const WIDTH: usize = 1526;
pub const HEIGHT: usize = 1874;
/// The picture's north-west corner, in degrees, and the side of a pixel in metres of the Web Mercator plane.
const WEST: f64 = 4.1;
const NORTH: f64 = 71.6;
const PIXEL_M: f64 = 2_000.0;

/// The radius of the Web Mercator plane.
const PLANE_M: f64 = 6_378_137.0;
/// The grid's own globe, and the parallel and the meridian its cone touches (`+proj=lcc +lat_0=63 +lon_0=15`).
const GLOBE_M: f64 = 6_371_000.0;
const PARALLEL: f64 = 63.0;
const MERIDIAN: f64 = 15.0;

/// What a pixel says. The numbers are the palette's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Pixel {
    /// The radar sees, and there is less than counts as rain.
    Dry = 0,
    Light = 1,
    Moderate = 2,
    Heavy = 3,
    /// In Norway, where the radar does not see: nothing is known, and it is never drawn as dry.
    Unseen = 4,
    /// Outside Norway, where none has measured rain: nobody has asked whether a radar sees, or MET has no value. A veil
    /// there would cover much of the sea and tell a walker nothing, so it looks as dry does, but a client can tell it
    /// from that.
    Unasked = 5,
}

/// What the mask says of a cell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sight {
    Seen,
    Unseen,
    Unasked,
}

/// Red, green, blue and opacity, by [`Pixel`]: chosen by eye on the map, and more rain is always darker, so that nobody has to
/// tell a blue from a purple (`tests/radar_colours.test.mjs` measures it). The grey of what is not seen is there to be
/// read by its opacity: no client draws it (R54). The last cannot be seen at all: its opacity too is there to be read,
/// and it is white because black takes one shade off the map's light sea, which shows as a line where the picture ends.
const PALETTE: [[u8; 4]; 6] = [
    [0, 0, 0, 0],
    [61, 155, 224, 191],
    [26, 84, 166, 209],
    [41, 1, 64, 240],
    [107, 112, 118, 46],
    [255, 255, 255, 1],
];

impl Pixel {
    /// What a cell of the grid says, with what the mask says of the place: a 0 is dry only where a radar sees, and rain is
    /// rain all the same. The limits are R46's (`levelOf` in `resources/js/weather/rain.ts`).
    pub fn of(rate: f32, sight: Sight) -> Self {
        // Also false for a NaN.
        let measured = (0.0..NO_VALUE).contains(&rate);
        match rate {
            10.0.. if measured => Self::Heavy,
            2.5.. if measured => Self::Moderate,
            0.2.. if measured => Self::Light,
            _ => match sight {
                Sight::Unasked => Self::Unasked,
                Sight::Seen if measured => Self::Dry,
                _ => Self::Unseen,
            },
        }
    }
}

/// `[west, south, east, north]` of the picture, in degrees.
pub fn bounds() -> [f64; 4] {
    let east = WEST + (WIDTH as f64 * PIXEL_M / PLANE_M).to_degrees();

    [WEST, latitude(HEIGHT as f64), east, NORTH]
}

/// The pixel a place is in, as `(column, row)`; `None` outside the picture.
pub fn pixel_at(lat: f64, lon: f64) -> Option<(usize, usize)> {
    let column = (lon - WEST).to_radians() * PLANE_M / PIXEL_M;
    let row = (northing(NORTH) - northing(lat)) / PIXEL_M;

    ((0.0..WIDTH as f64).contains(&column) && (0.0..HEIGHT as f64).contains(&row))
        .then_some((column as usize, row as usize))
}

/// Metres north of the equator on the Web Mercator plane.
fn northing(lat: f64) -> f64 {
    PLANE_M * lat.to_radians().tan().asinh()
}

/// The latitude at a picture's row, which can be between two.
fn latitude(row: f64) -> f64 {
    ((northing(NORTH) - row * PIXEL_M) / PLANE_M).sinh().atan().to_degrees()
}

/// Where MET's grid has each pixel's middle. On a cone a parallel is an arc and a meridian a line to its tip, so a
/// row of the picture has one distance from the tip and a column one angle, and no pixel needs more than two products.
struct Cone {
    /// The distance from the tip to the grid's origin, in metres.
    origin: f64,
    /// By row.
    distances: Vec<f64>,
    /// By column, the sine and the cosine of the angle.
    angles: Vec<(f64, f64)>,
}

static CONE: LazyLock<Cone> = LazyLock::new(|| {
    let narrow = PARALLEL.to_radians().sin();
    let reach = |lat: f64| (FRAC_PI_4 + lat.to_radians() / 2.0).tan().powf(narrow);
    let scale = GLOBE_M * PARALLEL.to_radians().cos() * reach(PARALLEL) / narrow;

    Cone {
        origin: scale / reach(PARALLEL),
        distances: (0..HEIGHT)
            .map(|row| scale / reach(latitude(row as f64 + 0.5)))
            .collect(),
        angles: (0..WIDTH)
            .map(|column| {
                let lon = WEST + ((column as f64 + 0.5) * PIXEL_M / PLANE_M).to_degrees();
                (narrow * (lon - MERIDIAN)).to_radians().sin_cos()
            })
            .collect(),
    }
});

impl Cone {
    /// The cell nearest to a pixel's middle, as `(column, row)` of the grid; `None` beyond its edge.
    fn cell(&self, column: usize, row: usize) -> Option<(usize, usize)> {
        let ((sine, cosine), distance) = (self.angles[column], self.distances[row]);
        let east = ((distance * sine - FIRST.0) / CELL_M).round();
        let south = ((FIRST.1 - (self.origin - distance * cosine)) / CELL_M).round();

        ((0.0..COLUMNS as f64).contains(&east) && (0.0..ROWS as f64).contains(&south))
            .then_some((east as usize, south as usize))
    }
}

/// The sides of a block of the mask, in cells of the grid (`BLOCK` in `bin/radar-mask.mjs`).
const BLOCK: usize = 5;
const BLOCKS: usize = COLUMNS.div_ceil(BLOCK);

/// Where in Norway a radar sees, by block. MET's Nowcast knows and its grid does not, so it was asked once for the whole
/// country (`bin/radar-mask.mjs`), and a test holds the picture to its size.
static MASK: LazyLock<Vec<Sight>> = LazyLock::new(|| {
    let decoder = png::Decoder::new(Cursor::new(include_bytes!("../../../resources/radar/seen.png")));
    let mut reader = decoder.read_info().expect("the mask is a PNG");
    assert_eq!(
        reader.info().size(),
        (BLOCKS as u32, ROWS.div_ceil(BLOCK) as u32),
        "the mask's size"
    );
    let mut lines = vec![0; reader.output_buffer_size().expect("a size that fits in memory")];
    let frame = reader.next_frame(&mut lines).expect("the mask can be read");

    lines
        .chunks(frame.line_size)
        .flat_map(|line| {
            (0..BLOCKS).map(|block| match line[block / 4] >> (6 - 2 * (block % 4)) & 3 {
                0 => Sight::Seen,
                3 => Sight::Unseen,
                _ => Sight::Unasked,
            })
        })
        .collect()
});

/// What the mask says of a cell of the grid.
pub fn sight(column: usize, row: usize) -> Sight {
    MASK[row / BLOCK * BLOCKS + column / BLOCK]
}

/// What every pixel says of `rates` (`grid::Rain`), row by row.
pub fn pixels(rates: &[f32], sight: impl Fn(usize, usize) -> Sight) -> Vec<Pixel> {
    let mut pixels = Vec::with_capacity(WIDTH * HEIGHT);
    for row in 0..HEIGHT {
        pixels.extend((0..WIDTH).map(|column| match CONE.cell(column, row) {
            Some((east, south)) => Pixel::of(rates[south * COLUMNS + east], sight(east, south)),
            // Norway is well inside the grid.
            None => Pixel::Unasked,
        }));
    }

    pixels
}

/// The PNG of `rates`. Some tens of milliseconds of work: not for a thread that answers requests.
pub fn draw(rates: &[f32]) -> Result<Vec<u8>, png::EncodingError> {
    encode(&pixels(rates, sight))
}

/// Pixels as a PNG, two to a byte.
fn encode(pixels: &[Pixel]) -> Result<Vec<u8>, png::EncodingError> {
    let mut picture = Vec::new();
    let mut encoder = png::Encoder::new(&mut picture, WIDTH as u32, HEIGHT as u32);
    encoder.set_color(png::ColorType::Indexed);
    encoder.set_depth(png::BitDepth::Four);
    encoder.set_palette(
        PALETTE
            .iter()
            .flat_map(|colour| &colour[..3])
            .copied()
            .collect::<Vec<_>>(),
    );
    encoder.set_trns(PALETTE.map(|colour| colour[3]).to_vec());
    // A row is like the one above it in a photograph; here a run of one number packs better as it is.
    encoder.set_filter(png::Filter::NoFilter);
    let packed: Vec<u8> = pixels
        .chunks(WIDTH)
        .flat_map(|row| {
            row.chunks(2)
                .map(|two| (two[0] as u8) << 4 | two.get(1).map_or(0, |second| *second as u8))
        })
        .collect();
    let mut writer = encoder.write_header()?;
    writer.write_image_data(&packed)?;
    writer.finish()?;

    Ok(picture)
}
