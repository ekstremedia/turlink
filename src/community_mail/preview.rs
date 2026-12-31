//! Small self-contained route illustrations for mail and public pages. Only the simplified line and marker positions enter here.
//! No map request or public URL is needed to view a pending route.

use serde::Deserialize;

/// Width of the full route illustration, in pixels.
pub(crate) const WIDTH: usize = 1008;
/// Height shared by the route illustration and the inset.
pub(crate) const HEIGHT: usize = 400;
const PADDING: f64 = 46.0;
type Point = (f64, f64);

// Light paper, grid, white casing, route red, start green, finish charcoal, place blue and camera purple.
const PALETTE: [[u8; 3]; 8] = [
    [232, 240, 227],
    [213, 225, 208],
    [255, 255, 255],
    [207, 63, 64],
    [46, 123, 82],
    [20, 43, 36],
    [15, 94, 151],
    [114, 45, 132],
];

// Composite context at 35% opacity against the paper so mail clients need no transparency support.
const MUTED: u8 = PALETTE.len() as u8;

fn palette() -> Vec<u8> {
    let mut colours = PALETTE.concat();
    for rgb in PALETTE {
        for (ink, paper) in rgb.into_iter().zip(PALETTE[0]) {
            colours.push(((35 * u16::from(ink) + 65 * u16::from(paper)) / 100) as u8);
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
            if breaks.binary_search(&(index + 1)).is_ok() {
                continue;
            }

            let (x, y) = segment[0];
            let dx = segment[1].0 - x;
            let dy = segment[1].1 - y;
            let steps = dx.abs().max(dy.abs()).ceil().max(1.0) as usize;
            for i in 0..=steps {
                let f = i as f64 / steps as f64;
                dot(&mut pixels, (x + dx * f, y + dy * f), radius, colour);
            }
        }
    }
    if let (Some(&start), Some(&end)) = (line.first(), line.last()) {
        dot(&mut pixels, start, 20, 2);
        dot(&mut pixels, start, 15, 4);
        let radius = if (start.0 - end.0).hypot(start.1 - end.1) < 20.0 {
            8
        } else {
            20
        };
        dot(&mut pixels, end, radius, 2);
        dot(&mut pixels, end, radius - 4, 5);
    }
    pixels
}

/// A blue location pin above the point and a purple camera below it can share a stop.
fn marker(pixels: &mut [u8], (x, y): Point, photo: bool, highlighted: bool) {
    let sign = if photo { 1.0 } else { -1.0 };
    let offset = if highlighted { 0 } else { MUTED };
    let white = offset + 2;
    let colour = offset + if photo { 7 } else { 6 };
    let center = (x, y + sign * 26.0);
    for (extra, ink) in [(3, white), (0, colour)] {
        for i in 0..=16 {
            dot(pixels, (x, y + sign * f64::from(i)), i / 2 + extra, ink);
        }
        dot(pixels, center, 16 + extra, ink);
    }
    if photo {
        for dy in -6..=6 {
            for dx in -10..=10 {
                dot(pixels, (x + f64::from(dx), center.1 + f64::from(dy)), 0, white);
            }
        }
        dot(pixels, (x, center.1 - 6.0), 4, white);
        dot(pixels, center, 5, colour);
        dot(pixels, center, 3, white);
    } else {
        dot(pixels, center, 6, white);
    }
}

/// Locations from the version shown in this message and its currently public gallery.
#[derive(Deserialize)]
pub(crate) struct Preview {
    line: Vec<Point>,
    // Longitude, latitude and whether the feature changed in this revision.
    places: Vec<(f64, f64, bool)>,
    photos: Vec<(f64, f64, bool)>,
}

impl Preview {
    /// Encode at twice the display resolution with no source text or location metadata.
    pub(crate) fn render(mut self, highlight_line: bool) -> laravel::Result<Vec<u8>> {
        let length = self.line.len();
        let markers = self.places.iter().chain(&self.photos);
        self.line.extend(markers.clone().map(|&(x, y, _)| (x, y)));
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
        let mut pixels = draw(&points[..length], &[]);
        if !highlight_line {
            for pixel in &mut pixels {
                if *pixel >= 2 {
                    *pixel += MUTED;
                }
            }
        }
        // Paint changes last so an existing pin can never hide a nearby change.
        for highlight in [false, true] {
            for (i, (_, _, changed)) in markers.clone().enumerate() {
                if *changed == highlight {
                    marker(&mut pixels, points[length + i], i >= self.places.len(), highlight);
                }
            }
        }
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
    marker(&mut pixels, pin, true, true);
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

    #[test]
    fn north_is_up_and_flat_and_closed_routes_keep_both_markers() {
        let north = project(&[(10., 60.), (10., 61.)], WIDTH);
        assert_eq!(north, [(504., 354.), (504., 46.)]);
        for line in [
            north,
            project(&[(4., 60.), (5., 60.)], WIDTH),
            project(&[(4., 60.), (5., 60.), (4., 60.)], WIDTH),
        ] {
            let pixels = draw(&line, &[]);
            for colour in 2..=5 {
                assert!(pixels.contains(&colour));
            }
        }
    }

    #[test]
    fn shared_stops_keep_both_symbols_inside_the_frame() {
        let line = vec![(10., 60.), (10., 61.)];
        let pins: Vec<_> = line.iter().map(|&(x, y)| (x, y, true)).collect();
        let bytes = Preview {
            places: pins.clone(),
            photos: pins,
            line,
        }
        .render(true)
        .unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(bytes)).read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut pixels).unwrap();
        for y in [46, 354] {
            let row = |y: usize| &pixels[y * WIDTH..(y + 1) * WIDTH];
            assert!(row(y - 26).contains(&6));
            assert!(row(y + 26).contains(&7));
        }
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
        let png = render(&[(10., 60.), (10.01, 60.002), (10.008, 60.004), (10., 60.)]).unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(png.len() < 25_000);
    }
}
