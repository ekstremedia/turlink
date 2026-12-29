//! The radar on the map, from MET's file to our picture (`src/support/radar/`): how the file is read in parts, that one
//! which is not as it was is refused, and that a place's rain is drawn where the place is. **Nothing asks MET**: the file
//! is made up (`tests/fixtures/radar/make.py`), and stray requests are refused.

use std::sync::LazyLock;

use app::support::radar::grid::{self, COLUMNS, ROWS};
use app::support::radar::picture::{self, HEIGHT, Pixel, Sight, WIDTH};
use laravel::Application;
use laravel::http::client::{self, FakeHandler, HttpFake, Request};
use laravel::time::Timestamp;

const FILE: &[u8] = include_bytes!("fixtures/radar/made-up.nc");
const TIME: &str = "2026-12-25T23:40:00Z";
const AGENT: &str = "turlink-tests example.com";

/// `(latitude, longitude)`, the cell MET's own files have there as `(column, row)`, and the pixel worked out by hand from the
/// Web Mercator formula.
type Known = ((f64, f64), (usize, usize), (usize, usize));
const OSLO: Known = ((59.9139, 10.7522), (559, 1460), (370, 1615));
const LINDESNES: Known = ((57.9826, 7.0467), (327, 1655), (164, 1823));
const VARDO: Known = ((70.3706, 31.1096), (1397, 227), (1503, 210));

fn app() -> Application {
    app::testing::configure().create()
}

fn at() -> Timestamp {
    TIME.parse().expect("a timestamp")
}

/// The asked part of `file`, as MET's server answers it.
fn part(file: &[u8], request: &Request) -> FakeHandler {
    let range = request
        .header("Range")
        .and_then(|range| range.strip_prefix("bytes="))
        .expect("a range");
    let (first, last) = range.split_once('-').expect("two ends");
    let (first, last): (usize, usize) = (first.parse().expect("a number"), last.parse().expect("a number"));
    let last = last.min(file.len() - 1);

    client::response()
        .status(206)
        .header("Content-Range", &format!("bytes {first}-{last}/{}", file.len()))
        .header("Last-Modified", "Fri, 25 Dec 2026 23:45:42 GMT")
        .body(file[first..=last].to_vec())
        .into()
}

fn met(answer: impl Into<FakeHandler>) -> HttpFake {
    client::fake().with("thredds.met.no/*", answer).prevent_stray_requests()
}

/// MET with this file at every address.
fn serving(file: Vec<u8>) -> HttpFake {
    met(move |request: &Request| part(&file, request))
}

/// The made-up file with one text in it written over by another of the same length.
fn with(from: &str, to: &str) -> Vec<u8> {
    assert_eq!(from.len(), to.len());
    let at = FILE
        .windows(from.len())
        .position(|bytes| bytes == from.as_bytes())
        .expect("the text");
    let mut file = FILE.to_vec();
    file[at..at + to.len()].copy_from_slice(to.as_bytes());

    file
}

async fn refusal(file: Vec<u8>) -> String {
    let _met = serving(file);

    grid::fetch(at(), AGENT).await.expect_err("a refusal").to_string()
}

#[laravel::test(app = app)]
async fn the_file_of_a_time_is_read_in_parts(_app: Application) {
    let met = serving(FILE.to_vec());
    let rain = grid::fetch(at(), AGENT).await.expect("an answer").expect("a file");

    let cell = |(column, row): (usize, usize)| rain.rates[row * COLUMNS + column];
    assert_eq!([cell(OSLO.1), cell(LINDESNES.1), cell(VARDO.1)], [3.0, 0.5, 12.0]);
    assert_eq!(cell((700, 700)), 0.0);
    assert!(cell((10, 1000)) >= grid::NO_VALUE);
    assert_eq!(rain.rates.len(), COLUMNS * ROWS);
    assert_eq!((rain.used.len(), rain.used[0].as_str()), (13, "norsg"));
    assert_eq!(rain.missing, ["nosta", "selul"]);

    for request in met.sent() {
        assert!(
            request.url().ends_with("nordiclcc-1000.20261225T234000Z.nc"),
            "{}",
            request.url()
        );
        assert!(request.has_header("User-Agent", AGENT) && request.header("Range").is_some());
    }
    assert!(met.sent().len() <= 3, "{} parts", met.sent().len());
}

#[laravel::test(app = app)]
async fn a_time_met_has_no_file_for_is_no_failure(_app: Application) {
    let _met = met(404);
    assert!(grid::fetch(at(), AGENT).await.expect("an answer").is_none());
}

#[laravel::test(app = app)]
async fn a_file_that_is_not_as_it_was_is_refused(_app: Application) {
    for (from, to, why) in [
        ("+lon_0=15", "+lon_0=16", "projection"),
        ("mm/h", "cm/h", "unit"),
        ("lwe_precipitation_rate", "lwe_precipitation_rat3", "not found"),
    ] {
        // Each text stands in a checksummed header, so the reader may refuse the header before we see the text.
        let said = refusal(with(from, to)).await;
        assert!(
            said.contains(why) || said.to_lowercase().contains("checksum"),
            "{from}: {said}"
        );
    }
    let _met = serving(FILE.to_vec());
    let later = "2026-12-25T23:45:00Z".parse().expect("a timestamp");
    let said = grid::fetch(later, AGENT)
        .await
        .expect_err("another time's file")
        .to_string();
    assert!(said.contains("its time"), "{said}");
}

#[laravel::test(app = app)]
async fn a_broken_file_is_refused(_app: Application) {
    let half = refusal(FILE[..FILE.len() / 2].to_vec()).await;
    let mut bent = FILE.to_vec();
    // In the packed rain, which is the last thing in the file.
    let middle = bent.len() - 2_000;
    bent[middle..middle + 400].fill(0xff);
    let bent = refusal(bent).await;
    let page = refusal(b"<!doctype html><title>Sorry</title>".repeat(40)).await;

    for said in [half, bent, page] {
        assert!(said.contains("could not be read"), "{said}");
    }
}

#[laravel::test(app = app)]
async fn an_answer_that_is_not_the_part_asked_for_is_refused(_app: Application) {
    let whole = || client::response().status(200).body(FILE.to_vec());
    let elsewhere = || {
        client::response()
            .status(206)
            .header("Content-Range", "bytes 5-9/100")
            .body("12345")
    };
    let short = || {
        client::response()
            .status(206)
            .header("Content-Range", "bytes 0-99/100")
            .body("12345")
    };
    for (answer, why) in [
        (FakeHandler::from(whole()), "200"),
        (400.into(), "400"),
        (500.into(), "500"),
        (elsewhere().into(), "bytes 5-9/100"),
        (short().into(), "5 bytes for 100"),
    ] {
        let _met = met(answer);
        let said = grid::fetch(at(), AGENT).await.expect_err("a refusal").to_string();
        assert!(said.contains(why), "{said}");
    }
}

#[test]
fn a_place_is_the_pixel_it_should_be() {
    for ((lat, lon), _, pixel) in [OSLO, LINDESNES, VARDO] {
        assert_eq!(picture::pixel_at(lat, lon), Some(pixel), "{lat}, {lon}");
    }
    assert_eq!(picture::pixel_at(60.0, 4.0), None);
    assert_eq!(picture::pixel_at(71.7, 20.0), None);
    let [west, south, east, north] = picture::bounds();
    assert!(
        west <= 4.1 && south <= 57.5 && east >= 31.5 && north >= 71.6,
        "{:?}",
        picture::bounds()
    );
}

const SEEN: fn(usize, usize) -> Sight = |_, _| Sight::Seen;

fn pixel(pixels: &[Pixel], (column, row): (usize, usize)) -> Pixel {
    pixels[row * WIDTH + column]
}

#[test]
fn the_rain_of_a_cell_is_drawn_where_the_cell_is() {
    let mut rates = vec![0.0; COLUMNS * ROWS];
    for (_, (column, row), _) in [OSLO, LINDESNES, VARDO] {
        // The cell and those round it: a place near a cell's edge can have its pixel's middle in the next.
        for (east, south) in (0..9).map(|i| (column + i % 3 - 1, row + i / 3 - 1)) {
            rates[south * COLUMNS + east] = 5.0;
        }
    }
    let pixels = picture::pixels(&rates, SEEN);
    for (_, _, at) in [OSLO, LINDESNES, VARDO] {
        assert_eq!(pixel(&pixels, at), Pixel::Moderate, "{at:?}");
        assert_eq!(pixel(&pixels, (at.0 - 6, at.1)), Pixel::Dry);
        assert_eq!(pixel(&pixels, (at.0, at.1 - 6)), Pixel::Dry);
    }
    let wet = pixels.iter().filter(|pixel| **pixel == Pixel::Moderate).count();
    // 27 cells of 1 km, on a plane where 1 km is one pixel at 60 degrees north and one and a half at 70.
    assert!((25..=70).contains(&wet), "{wet} pixels");
}

#[test]
fn each_strength_begins_at_its_limit_and_no_value_is_never_dry() {
    for (rate, says) in [
        (0.0, Pixel::Dry),
        (0.199, Pixel::Dry),
        (0.2, Pixel::Light),
        (2.499, Pixel::Light),
        (2.5, Pixel::Moderate),
        (9.999, Pixel::Moderate),
        (10.0, Pixel::Heavy),
        (300.0, Pixel::Heavy),
        (9.96921e36, Pixel::Unseen),
        (f32::NAN, Pixel::Unseen),
        (f32::INFINITY, Pixel::Unseen),
        (-0.1, Pixel::Unseen),
    ] {
        assert_eq!(Pixel::of(rate, Sight::Seen), says, "{rate}");
    }
    // Where no radar sees and where nobody has asked, a dry cell says nothing, and rain is rain all the same.
    for (sight, says) in [(Sight::Unseen, Pixel::Unseen), (Sight::Unasked, Pixel::Unasked)] {
        assert_eq!(Pixel::of(0.0, sight), says);
        assert_eq!(Pixel::of(0.1, sight), says);
        assert_eq!(Pixel::of(0.2, sight), Pixel::Light);
        // Not even where MET itself has no value: the sea and the neighbours beyond every radar get no veil.
        assert_eq!(Pixel::of(f32::NAN, sight), says);
    }
}

#[test]
fn the_veil_lies_over_norway_alone() {
    // A grid with no value anywhere, with the real mask: all of Norway is veiled, and nothing else is.
    let pixels = picture::pixels(&vec![grid::NO_VALUE; COLUMNS * ROWS], picture::sight);
    let at = |lat, lon| pixel(&pixels, picture::pixel_at(lat, lon).expect("a place in the picture"));

    for (_, _, place) in [OSLO, LINDESNES, VARDO] {
        assert_eq!(pixel(&pixels, place), Pixel::Unseen, "{place:?}");
    }
    // The open sea, Estonia, the Swedish and the Finnish side, and the corners, where the picture reaches past MET's grid.
    for (lat, lon) in [(70.5, 5.0), (58.0, 27.0), (65.0, 17.0), (68.0, 28.0)] {
        assert_eq!(at(lat, lon), Pixel::Unasked, "{lat}, {lon}");
    }
    for corner in [(0, 0), (WIDTH - 1, 0), (0, HEIGHT - 1), (WIDTH - 1, HEIGHT - 1)] {
        assert_eq!(pixel(&pixels, corner), Pixel::Unasked, "{corner:?}");
    }
}

/// Rain in showers of some 20 km over `share` of the grid.
fn showers(share: f32) -> Vec<f32> {
    let wave = |n: usize, long: f32| (n as f32 / long).sin();
    let mut rates: Vec<f32> = (0..ROWS)
        .flat_map(|row| {
            (0..COLUMNS).map(move |column| wave(row + column / 3, 7.0) * wave(column, 9.0) + wave(row, 31.0))
        })
        .collect();
    let mut sorted = rates.clone();
    sorted.sort_by(f32::total_cmp);
    let from = sorted[((1.0 - share) * (sorted.len() - 1) as f32) as usize];
    for rate in &mut rates {
        *rate = ((*rate - from) * 8.0).max(0.0);
    }

    rates
}

static PNG: LazyLock<Vec<u8>> = LazyLock::new(|| picture::draw(&showers(0.4)).expect("a picture"));

#[test]
fn the_picture_is_a_png_of_six_colours_with_dry_left_clear() {
    let mut reader = png::Decoder::new(std::io::Cursor::new(PNG.as_slice()))
        .read_info()
        .expect("a PNG");
    let info = reader.info();
    assert_eq!((info.width as usize, info.height as usize), (WIDTH, HEIGHT));
    assert_eq!(
        (info.color_type, info.bit_depth),
        (png::ColorType::Indexed, png::BitDepth::Four)
    );
    let clear = info.trns.as_ref().expect("opacities").to_vec();
    assert_eq!(
        (info.palette.as_ref().map(|palette| palette.len()), clear.len()),
        (Some(18), 6)
    );
    assert_eq!(clear[Pixel::Dry as usize], 0);
    // Not to be seen, and not to be taken for dry.
    assert_eq!(clear[Pixel::Unasked as usize], 1);
    assert!(clear[1..Pixel::Unasked as usize].iter().all(|opacity| *opacity > 1));

    let mut lines = vec![0; reader.output_buffer_size().expect("a size")];
    reader.next_frame(&mut lines).expect("the pixels");
    let drawn = picture::pixels(&showers(0.4), picture::sight);
    let row = 900;
    let line = &lines[row * WIDTH.div_ceil(2)..];
    for column in 0..WIDTH {
        let number = (line[column / 2] >> (4 - 4 * (column % 2))) & 0xf;
        assert_eq!(number, drawn[row * WIDTH + column] as u8, "{column}");
    }
}

/// A phone fetches 13 of them. Real ones were 42 to 45 kB, with 7 % of the cells wet; this has 40 %, in many small showers.
/// Measured: 129,200 bytes, and the pin is that and 0.5 %.
#[test]
fn a_very_wet_picture_stays_small() {
    assert!(PNG.len() < 129_850, "{} bytes", PNG.len());
}
