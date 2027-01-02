//! Small self-contained route illustrations for mail and public pages. Only the simplified line and marker positions enter here.
//! No map request or public URL is needed to view a pending route.

use std::io::Cursor;
use std::sync::LazyLock;

use serde::Deserialize;

use crate::support::route_changes::{Place, place_changes};

/// Width of the full route illustration, in pixels.
pub(crate) const WIDTH: usize = 1008;
/// Height shared by the route illustration and the inset.
pub(crate) const HEIGHT: usize = 400;
const PADDING: f64 = 46.0;
type Point = (f64, f64);

// Light paper, grid, white casing, route red, start green, finish charcoal and camera purple.
const PALETTE: [[u8; 3]; 7] = [
    [232, 240, 227],
    [213, 225, 208],
    [255, 255, 255],
    [207, 63, 64],
    [46, 123, 82],
    [20, 43, 36],
    [114, 45, 132],
];
const CAMERA: u8 = 6;
/// The edge of an icon goes from its disc to white in this many steps, the last of which is white itself.
const SHADES: u8 = 4;
/// Radius of a place's disc and of a camera's, inside their white rims.
const PLACE_RADIUS: i32 = 26;
const CAMERA_RADIUS: i32 = 16;
const RIM: i32 = 3;
/// How far an icon may be moved from its place to make room for another.
const REACH: f64 = 120.0;

/// The icons of the map, drawn by `npm run place-icons`. Every colour has its own shades in the palette.
struct Icons {
    size: usize,
    kinds: Vec<String>,
    /// The first palette index of each kind's colour.
    inks: Vec<u8>,
    /// One shade for each pixel, from the disc (0) to white (`SHADES`).
    shades: Vec<u8>,
    palette: Vec<[u8; 3]>,
}

#[derive(Deserialize)]
struct Made {
    size: usize,
    kinds: Vec<String>,
    colours: Vec<String>,
}

static ICONS: LazyLock<Icons> = LazyLock::new(|| {
    let made: Made = serde_json::from_str(include_str!("../../resources/map/place-icons.json"))
        .expect("the place icons have their order and colours");
    let mut decoder = png::Decoder::new(Cursor::new(include_bytes!("../../resources/map/place-icons.png")));
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = decoder.read_info().expect("the place icons are a PNG");
    let mut bytes = vec![0; reader.output_buffer_size().expect("the place icons are small")];
    let frame = reader.next_frame(&mut bytes).expect("the place icons can be read");
    assert_eq!(
        (frame.width as usize, frame.height as usize),
        (made.size * made.kinds.len(), made.size)
    );
    let shades = bytes[..frame.buffer_size()]
        .chunks_exact(frame.color_type.samples())
        .map(|pixel| ((u16::from(pixel[0]) * u16::from(SHADES) + 127) / 255) as u8)
        .collect();
    let mut palette = PALETTE.to_vec();
    let mut seen: Vec<&str> = Vec::new();
    let mut inks = Vec::new();
    for colour in &made.colours {
        let at = seen.iter().position(|known| known == colour).unwrap_or_else(|| {
            let hex = u32::from_str_radix(&colour[1..], 16).expect("a colour is written as #rrggbb");
            for shade in 0..SHADES {
                let mix =
                    |ink: u32| ((ink * u32::from(SHADES - shade) + 255 * u32::from(shade)) / u32::from(SHADES)) as u8;
                palette.push([mix(hex >> 16), mix(hex >> 8 & 255), mix(hex & 255)]);
            }
            seen.push(colour);
            seen.len() - 1
        });
        inks.push((PALETTE.len() + at * usize::from(SHADES)) as u8);
    }
    Icons {
        size: made.size,
        kinds: made.kinds,
        inks,
        shades,
        palette,
    }
});

/// What is only there for context has the same colours further on in the palette.
fn muted() -> u8 {
    ICONS.palette.len() as u8
}

/// Composite context at 45% opacity against the paper so mail clients need no transparency support.
fn palette() -> Vec<u8> {
    let mut colours = ICONS.palette.concat();
    for rgb in &ICONS.palette {
        for (&ink, paper) in rgb.iter().zip(PALETTE[0]) {
            colours.push(((45 * u16::from(ink) + 55 * u16::from(paper)) / 100) as u8);
        }
    }
    colours
}

/// Fit a short longitude/latitude preview to the frame with north up, preserving local aspect.
fn project(line: &[Point], width: usize) -> Vec<Point> {
    let mut west = f64::INFINITY;
    let mut east = f64::NEG_INFINITY;
    let mut south = f64::INFINITY;
    let mut north = f64::NEG_INFINITY;
    for &(lon, lat) in line {
        west = west.min(lon);
        east = east.max(lon);
        south = south.min(lat);
        north = north.max(lat);
    }
    let mid_lat = (north + south) / 2.0;
    let aspect = mid_lat.to_radians().cos();
    let scale = ((width as f64 - 2.0 * PADDING) / ((east - west) * aspect).max(1e-10))
        .min((HEIGHT as f64 - 2.0 * PADDING) / (north - south).max(1e-10));
    line.iter()
        .map(|&(lon, lat)| {
            (
                WIDTH as f64 / 2.0 + (lon - (east + west) / 2.0) * aspect * scale,
                HEIGHT as f64 / 2.0 + (mid_lat - lat) * scale,
            )
        })
        .collect()
}

/// All centres lie within the padded frame, including those interpolated between vertices.
fn dot(pixels: &mut [u8], (x, y): Point, radius: i32, colour: u8) {
    for offset in -radius..=radius {
        let half = f64::from(radius * radius - offset * offset).sqrt().round() as usize;
        let centre = (y.round() as i32 + offset) as usize * WIDTH + x.round() as usize;
        pixels[centre - half..=centre + half].fill(colour);
    }
}

/// A straight stroke. Nothing outside the padded frame is ever asked for.
fn stroke(pixels: &mut [u8], (x, y): Point, to: Point, radius: i32, colour: u8) {
    let (dx, dy) = (to.0 - x, to.1 - y);
    let steps = dx.abs().max(dy.abs()).ceil().max(1.0) as usize;
    for i in 0..=steps {
        let f = i as f64 / steps as f64;
        dot(pixels, (x + dx * f, y + dy * f), radius, colour);
    }
}

/// Stroke the whole line twice so the casing never cuts across a junction.
fn draw(line: &[Point], breaks: &[usize]) -> Vec<u8> {
    let mut pixels = vec![0; WIDTH * HEIGHT];
    for (y, row) in pixels.as_chunks_mut::<WIDTH>().0.iter_mut().enumerate() {
        if y % 64 == HEIGHT / 2 % 64 {
            row.fill(1);
        } else {
            for p in row.iter_mut().skip(WIDTH / 2 % 64).step_by(64) {
                *p = 1;
            }
        }
    }
    for (radius, colour) in [(9, 2), (5, 3)] {
        for (index, segment) in line.windows(2).enumerate() {
            if breaks.binary_search(&(index + 1)).is_err() {
                stroke(&mut pixels, segment[0], segment[1], radius, colour);
            }
        }
    }
    pixels
}

/// Where the route starts and ends, over everything else.
fn ends(pixels: &mut [u8], line: &[Point]) {
    if let (Some(&start), Some(&end)) = (line.first(), line.last()) {
        dot(pixels, start, 20, 2);
        dot(pixels, start, 15, 4);
        let radius = if (start.0 - end.0).hypot(start.1 - end.1) < 20.0 {
            8
        } else {
            20
        };
        dot(pixels, end, radius, 2);
        dot(pixels, end, radius - 4, 5);
    }
}

/// How a place stands in the version that the picture is about.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum State {
    /// As before, for context.
    Same,
    /// New or edited in this version.
    Changed,
    /// Only in the version before. The picture says what kind of place it was and where, and nothing else.
    Removed,
}

/// An icon of a place, or a camera where a photo was taken, and where there is room for it.
struct Marker {
    at: Point,
    shown: Point,
    /// The index in `ICONS`. A camera has none.
    kind: Option<usize>,
    state: State,
}

impl Marker {
    fn new(at: Point, kind: Option<usize>, state: State) -> Self {
        Self {
            at,
            shown: at,
            kind,
            state,
        }
    }

    fn radius(&self) -> f64 {
        f64::from(
            RIM + if self.kind.is_some() {
                PLACE_RADIUS
            } else {
                CAMERA_RADIUS
            },
        )
    }

    /// Where its colours begin in the palette.
    fn offset(&self) -> u8 {
        if self.state == State::Changed { 0 } else { muted() }
    }

    /// A thin line to its place when it had to move.
    fn lead(&self, pixels: &mut [u8]) {
        let offset = self.offset();
        if (self.shown.0 - self.at.0).hypot(self.shown.1 - self.at.1) > 8.0 {
            for (radius, colour) in [(4, 2), (2, 5)] {
                stroke(pixels, self.at, self.shown, radius, offset + colour);
            }
            dot(pixels, self.at, 5, offset + 5);
        }
    }

    /// A disc as on the map.
    fn draw(&self, pixels: &mut [u8]) {
        let offset = self.offset();
        let Some(kind) = self.kind else {
            return camera(pixels, self.shown, offset);
        };
        dot(pixels, self.shown, PLACE_RADIUS + RIM, offset + 2);
        dot(pixels, self.shown, PLACE_RADIUS, offset + ICONS.inks[kind]);
        let size = ICONS.size;
        let (left, top) = (
            self.shown.0.round() as usize - size / 2,
            self.shown.1.round() as usize - size / 2,
        );
        for y in 0..size {
            let row = &ICONS.shades[y * size * ICONS.kinds.len() + kind * size..][..size];
            for (x, &shade) in row.iter().enumerate().filter(|(_, shade)| **shade > 0) {
                pixels[(top + y) * WIDTH + left + x] =
                    offset + if shade == SHADES { 2 } else { ICONS.inks[kind] + shade };
            }
        }
        if self.state == State::Removed {
            let reach = f64::from(PLACE_RADIUS) * 0.72;
            let (x, y) = self.shown;
            for (radius, colour) in [(5, 2), (3, 3)] {
                stroke(pixels, (x - reach, y + reach), (x + reach, y - reach), radius, colour);
            }
        }
    }
}

fn camera(pixels: &mut [u8], center: Point, offset: u8) {
    let (white, colour) = (offset + 2, offset + CAMERA);
    dot(pixels, center, CAMERA_RADIUS + RIM, white);
    dot(pixels, center, CAMERA_RADIUS, colour);
    for dy in -6..=6 {
        for dx in -10..=10 {
            dot(pixels, (center.0 + f64::from(dx), center.1 + f64::from(dy)), 0, white);
        }
    }
    dot(pixels, (center.0, center.1 - 6.0), 4, white);
    dot(pixels, center, 5, colour);
    dot(pixels, center, 3, white);
}

/// Move icons that would cover each other, or the start and the finish, apart. With more of them than there is room
/// for, some still overlap: an icon never goes far from its place, nor outside the picture.
fn make_room(markers: &mut [Marker], fixed: &[Point]) {
    // Two at the very same position part in different directions, always the same ones.
    let apart = |from: Point, to: Point, turn: usize| {
        let (dx, dy) = (to.0 - from.0, to.1 - from.1);
        let metres = dx.hypot(dy);
        if metres > 0.5 {
            (metres, (dx / metres, dy / metres))
        } else {
            let angle = turn as f64 * 2.4 - 1.2;
            (0.0, (angle.cos(), angle.sin()))
        }
    };
    for _ in 0..80 {
        let mut moved = false;
        for i in 0..markers.len() {
            for j in i + 1..markers.len() {
                let (distance, (x, y)) = apart(markers[i].shown, markers[j].shown, i + j);
                let missing = markers[i].radius() + markers[j].radius() + 2.0 - distance;
                if missing > 0.5 {
                    let half = missing / 2.0;
                    markers[i].shown = (markers[i].shown.0 - x * half, markers[i].shown.1 - y * half);
                    markers[j].shown = (markers[j].shown.0 + x * half, markers[j].shown.1 + y * half);
                    moved = true;
                }
            }
            for &point in fixed {
                let (distance, (x, y)) = apart(point, markers[i].shown, i);
                let missing = 22.0 + markers[i].radius() - distance;
                if missing > 0.5 {
                    markers[i].shown = (markers[i].shown.0 + x * missing, markers[i].shown.1 + y * missing);
                    moved = true;
                }
            }
            let Marker { at, shown, .. } = markers[i];
            let far = ((shown.0 - at.0).hypot(shown.1 - at.1) / REACH).max(1.0);
            let edge = markers[i].radius() + 2.0;
            markers[i].shown = (
                (at.0 + (shown.0 - at.0) / far).clamp(edge, WIDTH as f64 - 1.0 - edge),
                (at.1 + (shown.1 - at.1) / far).clamp(edge, HEIGHT as f64 - 1.0 - edge),
            );
        }
        if !moved {
            break;
        }
    }
}

/// Locations from the version shown in this message and its currently public gallery.
#[derive(Deserialize)]
pub(crate) struct Preview {
    line: Vec<Point>,
    // Longitude, latitude, kind and what this revision did to it (`mark`).
    #[serde(skip)]
    places: Vec<(f64, f64, String, State)>,
    // Longitude, latitude and whether the photo is new in this revision.
    photos: Vec<(f64, f64, bool)>,
}

impl Preview {
    /// Put in the route's places, and those that are taken away. Nothing of a place but its kind and position comes along.
    /// Without places from before, all are new.
    pub(crate) fn mark(&mut self, before: Option<Vec<Place>>, after: Vec<Place>) {
        let all_new = before.is_none();
        let changes = place_changes(before.unwrap_or_default(), after.clone());
        let changed = |place: &Place| all_new || changes.iter().any(|sides| sides.after.as_ref() == Some(place));
        let pin = |place: &Place, state| (place.lon, place.lat, place.kind.clone(), state);
        let shown = after.iter().map(|place| {
            let state = if changed(place) { State::Changed } else { State::Same };
            pin(place, state)
        });
        let gone = changes.iter().filter(|sides| sides.after.is_none());
        let gone = gone.filter_map(|sides| sides.before.as_ref());
        self.places = shown.chain(gone.map(|place| pin(place, State::Removed))).collect();
    }

    /// Encode at twice the display resolution with no source text or location metadata.
    pub(crate) fn render(mut self, highlight_line: bool) -> laravel::Result<Vec<u8>> {
        let length = self.line.len();
        self.line.extend(self.places.iter().map(|&(x, y, ..)| (x, y)));
        self.line.extend(self.photos.iter().map(|&(x, y, _)| (x, y)));
        if length < 2
            || self
                .line
                .iter()
                .any(|(x, y)| x.abs() > 180.0 || y.abs() > 90.0 || !x.is_finite() || !y.is_finite())
        {
            return Err(laravel::Error::msg("Invalid route preview"));
        }
        // Fit the route and pins together, but never draw a connecting line to an off-route place.
        let points = project(&self.line, WIDTH);
        let (line, pins) = points.split_at(length);
        let other = ICONS.kinds.iter().position(|kind| kind == "other");
        let places = self
            .places
            .iter()
            .map(|(_, _, name, state)| (ICONS.kinds.iter().position(|kind| kind == name).or(other), *state));
        let photos = self
            .photos
            .iter()
            .map(|&(.., new)| (None, if new { State::Changed } else { State::Same }));
        let mut markers: Vec<_> = pins
            .iter()
            .zip(places.chain(photos))
            .map(|(&at, (kind, state))| Marker::new(at, kind, state))
            .collect();
        make_room(&mut markers, &[line[0], line[length - 1]]);
        let mut pixels = draw(line, &[]);
        if !highlight_line {
            for pixel in &mut pixels {
                if *pixel >= 2 {
                    *pixel += muted();
                }
            }
        }
        for marker in &markers {
            marker.lead(&mut pixels);
        }
        // Paint changes last so that what was there already can never hide one.
        for state in [State::Same, State::Removed, State::Changed] {
            for marker in markers.iter().filter(|marker| marker.state == state) {
                marker.draw(&mut pixels);
            }
        }
        ends(&mut pixels, line);
        encode(&pixels, WIDTH)
    }
}

/// One square inset per thumbnail. Preserve gaps between the public route's segments.
pub(super) fn inset(lines: &[Vec<[f64; 2]>], pin: Point) -> laravel::Result<Vec<u8>> {
    let mut points = Vec::new();
    let mut breaks = Vec::new();
    for line in lines {
        breaks.push(points.len());
        points.extend(line.iter().map(|&[x, y]| (x, y)));
    }
    points.push(pin);
    let mut projected = project(&points, HEIGHT);
    let pin = projected.pop().unwrap();
    let mut pixels = draw(&projected, &breaks);
    ends(&mut pixels, &projected);
    // A tail from the camera to the exact point, for here the place of the photo is what the picture is about.
    let center = (pin.0, pin.1 + 26.0);
    for (extra, ink) in [(RIM, 2), (0, CAMERA)] {
        for i in 0..=16 {
            dot(&mut pixels, (pin.0, pin.1 + f64::from(i)), i / 2 + extra, ink);
        }
    }
    camera(&mut pixels, center, 0);
    let left = (WIDTH - HEIGHT) / 2;
    for y in 0..HEIGHT {
        let first = y * WIDTH + left;
        pixels.copy_within(first..first + HEIGHT, y * HEIGHT);
    }
    encode(&pixels[..HEIGHT * HEIGHT], HEIGHT)
}

fn encode(pixels: &[u8], width: usize) -> laravel::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width as u32, HEIGHT as u32);
    encoder.set_color(png::ColorType::Indexed);
    encoder.set_palette(palette());
    encoder.set_filter(png::Filter::NoFilter);
    let error = |error| laravel::Error::new(500, error);
    let mut writer = encoder.write_header().map_err(error)?;
    writer.write_image_data(pixels).map_err(error)?;
    writer.finish().map_err(error)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINE: [Point; 4] = [(10., 60.), (10.01, 60.002), (10.008, 60.004), (10., 60.006)];

    fn picture(places: Vec<(f64, f64, String, State)>, photos: Vec<(f64, f64, bool)>) -> Preview {
        Preview {
            line: LINE.to_vec(),
            places,
            photos,
        }
    }

    #[test]
    fn a_place_that_is_taken_away_is_marked_by_kind_and_position_only() {
        let at = |lon: f64, kind: &str, name: &str| Place {
            kind: kind.into(),
            lon,
            lat: 60.,
            name: Some(name.into()),
            note: None,
        };
        let before = vec![
            at(10., "bench", ""),
            at(10.01, "water", "Kilden"),
            at(10.02, "view", "A"),
        ];
        let after = vec![at(10., "bench", ""), at(10.02, "view", "B"), at(10.03, "hut", "")];
        let mut shown = picture(vec![], vec![]);
        shown.mark(Some(before), after.clone());
        let pin = |lon, kind: &str, state| (lon, 60., kind.to_owned(), state);
        let (same, changed) = (State::Same, State::Changed);
        assert_eq!(
            shown.places,
            [
                pin(10., "bench", same),
                pin(10.02, "view", changed),
                pin(10.03, "hut", changed),
                pin(10.01, "water", State::Removed)
            ]
        );
        // Of a new route everything is new.
        shown.mark(None, after);
        assert!(shown.places.iter().all(|place| place.3 == State::Changed));
    }

    fn place(at: Point, kind: &str, state: State) -> (f64, f64, String, State) {
        (at.0, at.1, kind.to_owned(), state)
    }

    fn pixels(bytes: Vec<u8>) -> Vec<u8> {
        let mut reader = png::Decoder::new(Cursor::new(bytes)).read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut pixels).unwrap();
        pixels
    }

    fn ink(kind: &str) -> u8 {
        ICONS.inks[ICONS.kinds.iter().position(|known| known == kind).unwrap()]
    }

    #[test]
    fn north_is_up_and_flat_and_closed_routes_keep_both_ends() {
        let north = project(&[(10., 60.), (10., 61.)], WIDTH);
        assert_eq!(north, [(504., 354.), (504., 46.)]);
        for line in [
            north,
            project(&[(4., 60.), (5., 60.)], WIDTH),
            project(&[(4., 60.), (5., 60.), (4., 60.)], WIDTH),
        ] {
            let mut pixels = draw(&line, &[]);
            ends(&mut pixels, &line);
            for colour in 2..=5 {
                assert!(pixels.contains(&colour));
            }
        }
    }

    #[test]
    fn a_change_stands_out_and_a_removed_place_is_faded_and_crossed_out() {
        let at = LINE[1];
        let shown = |state| {
            pixels(
                picture(vec![place(at, "parking", state)], vec![])
                    .render(false)
                    .unwrap(),
            )
        };
        let (same, changed, removed) = (shown(State::Same), shown(State::Changed), shown(State::Removed));
        assert!(changed.contains(&ink("parking")) && !changed.contains(&(ink("parking") + muted())));
        for faded in [&same, &removed] {
            assert!(faded.contains(&(ink("parking") + muted())) && !faded.contains(&ink("parking")));
        }
        // The route is only context here, so the one strong red is the line through the icon.
        assert!(removed.contains(&3) && !same.contains(&3) && !changed.contains(&3));
    }

    #[test]
    fn icons_at_one_spot_move_apart_and_stay_in_the_picture() {
        let mut markers: Vec<_> = (0..4)
            .map(|i| Marker::new((48., 46.), (i < 3).then_some(i), State::Changed))
            .collect();
        make_room(&mut markers, &[(48., 46.)]);
        for (i, one) in markers.iter().enumerate() {
            let edge = one.radius();
            assert!(one.shown.0 > edge && one.shown.1 > edge);
            assert!((one.shown.0 - one.at.0).hypot(one.shown.1 - one.at.1) <= REACH + 1.0);
            for other in &markers[i + 1..] {
                let apart = (one.shown.0 - other.shown.0).hypot(one.shown.1 - other.shown.1);
                assert!(apart >= edge + other.radius() - 2.0, "{apart}");
            }
        }
        let mut alone = [Marker::new((400., 200.), Some(0), State::Same)];
        make_room(&mut alone, &[(48., 46.)]);
        assert_eq!(alone[0].shown, alone[0].at);
    }

    #[test]
    fn a_crowded_mail_still_holds_a_small_png() {
        let states = [State::Same, State::Changed, State::Removed];
        let places: Vec<_> = (0..50)
            .map(|i| {
                let at = LINE[i % 4];
                place(
                    (at.0 + i as f64 * 1e-5, at.1),
                    &ICONS.kinds[i % ICONS.kinds.len()],
                    states[i % 3],
                )
            })
            .collect();
        let photos = (0..100)
            .map(|i| (10. + f64::from(i) * 1e-4, 60.003, i % 2 == 0))
            .collect();
        let png = picture(places, photos).render(true).unwrap();
        // As many as a route can have. An ordinary picture is held to less below.
        assert!(png.len() < 40_000, "{}", png.len());
    }

    #[test]
    fn mail_contains_a_small_png_or_an_error_for_invalid_input() {
        let render = |line: &[Point]| {
            Preview {
                line: line.to_vec(),
                places: vec![],
                photos: vec![],
            }
            .render(true)
        };
        assert!(render(&[]).is_err());
        assert!(render(&[(0., 0.), (0., f64::NAN)]).is_err());
        // A kind that this version does not know is still a place.
        assert!(
            picture(vec![place(LINE[1], "sauna", State::Same)], vec![])
                .render(true)
                .is_ok()
        );
        let png = render(&[(10., 60.), (10.01, 60.002), (10.008, 60.004), (10., 60.)]).unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(png.len() < 25_000);
    }
}
