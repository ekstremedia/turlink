//! A map illustration for an explicitly published live preview. The contours are decorative.
//! All geography comes from the permitted display lines and the separately shared position.

use std::io::Cursor;
use std::sync::LazyLock;

use png::EncodingError;

const WIDTH: usize = 1200;
const HEIGHT: usize = 630;
const LIMIT: usize = 32_768;
type Point = (f64, f64);

// Each ring of a brush goes from its edge shade to its solid ink in eight steps.
// Taking the brightest index keeps the stroke continuous even at self-intersections.
const WHITE: u8 = 55;
const TRAIL: u8 = 63;
const HALO: u8 = 71;
const RING: u8 = 79;
const HERE: u8 = 87;

static GROUND: LazyLock<(Vec<u8>, Vec<u8>)> = LazyLock::new(|| {
    let decoder = png::Decoder::new(Cursor::new(include_bytes!("../../resources/map/walk-card.png")));
    let mut reader = decoder.read_info().expect("the card background is a PNG");
    assert_eq!(reader.info().size(), (WIDTH as u32, HEIGHT as u32));
    let mut pixels = vec![0; WIDTH * HEIGHT];
    reader.next_frame(&mut pixels).expect("the card has one byte per pixel");
    let mut palette = reader.info().palette.as_deref().expect("the card is indexed").to_vec();
    assert_eq!(palette.len(), 48 * 3);
    let paper = [16, 44, 36];
    let white = [255_u16; 3];
    let blue = [34, 79, 113];
    for (from, to) in [
        (paper, white),
        (white, [228, 83, 30]),
        (paper, blue),
        (blue, white),
        (white, [47, 123, 217]),
    ] {
        for fraction in 1..=8 {
            palette.extend((0..3).map(|i| ((from[i] * (8 - fraction) + to[i] * fraction) / 8) as u8));
        }
    }
    (pixels, palette)
});

/// Fit the walk below the mark, inside the centre square that survives a cropped preview.
fn projection(lines: &[Vec<Point>], position: Option<Point>) -> Result<impl Fn(Point) -> Point, EncodingError> {
    if lines.len() > LIMIT || lines.iter().map(Vec::len).sum::<usize>() > LIMIT {
        return Err(EncodingError::LimitsExceeded);
    }
    let points = lines.iter().flatten().copied().chain(position);
    let Some((origin, _)) = points.clone().next() else {
        return Err(std::io::Error::other("No shared geometry").into());
    };
    // Keep a short walk crossing the date line short on the card too.
    let longitude = move |lon: f64| (lon - origin + 180.).rem_euclid(360.) - 180.;
    let (mut west, mut east, mut south, mut north) = (180_f64, -180_f64, 90_f64, -90_f64);
    for (lon, lat) in points {
        if !(-180.0..=180.0).contains(&lon) || !(-90.0..=90.0).contains(&lat) {
            return Err(std::io::Error::other("Invalid shared geometry").into());
        }
        west = west.min(longitude(lon));
        east = east.max(longitude(lon));
        south = south.min(lat);
        north = north.max(lat);
    }
    let latitude = (north + south) / 2.;
    let aspect = latitude.to_radians().cos();
    let scale = (540. / ((east - west) * aspect).max(1e-10)).min(414. / (north - south).max(1e-10));
    Ok(move |(lon, lat)| {
        (
            600. + (longitude(lon) - (west + east) / 2.) * aspect * scale,
            352. + (latitude - lat) * scale,
        )
    })
}

// The projection leaves at least 71 pixels to the edge. Only a one-pixel rim needs blending.
fn dot(pixels: &mut [u8], (x, y): Point, radius: usize, ink: u8) {
    let outer = radius as f64 + 0.5;
    let inner = outer - 1.;
    let left = x.round() as usize - radius;
    for row in y.round() as usize - radius..=y.round() as usize + radius {
        let dy = (row as f64 - y).powi(2);
        let start = row * WIDTH + left;
        for (i, pixel) in pixels[start..=start + 2 * radius].iter_mut().enumerate() {
            let d = dy + ((left + i) as f64 - x).powi(2);
            if d <= inner * inner {
                *pixel = ink;
            } else if d < outer * outer {
                *pixel = (*pixel).max(ink - ((d.sqrt() - inner) * 7.).round() as u8);
            }
        }
    }
}

fn draw(lines: &[Vec<Point>], position: Option<Point>) -> Result<Vec<u8>, EncodingError> {
    let project = projection(lines, position)?;
    let mut pixels = GROUND.0.clone();
    // Draw every casing before any stroke. A malicious zigzag must not multiply the point limit by the image width.
    for (radius, ink) in [(10, WHITE), (6, TRAIL)] {
        let mut budget = 80_000_usize;
        for line in lines {
            let Some(&start) = line.first() else { continue };
            let mut from = project(start);
            dot(&mut pixels, from, radius, ink);
            for &point in &line[1..] {
                let to = project(point);
                let (dx, dy) = (to.0 - from.0, to.1 - from.1);
                let steps = dx.abs().max(dy.abs()).ceil() as usize;
                budget = budget.checked_sub(steps).ok_or(EncodingError::LimitsExceeded)?;
                for i in 1..=steps {
                    let f = i as f64 / steps as f64;
                    dot(&mut pixels, (from.0 + dx * f, from.1 + dy * f), radius, ink);
                }
                from = to;
            }
        }
    }
    if let Some(fix) = position {
        for (radius, ink) in [(36, HALO), (25, RING), (18, HERE)] {
            dot(&mut pixels, project(fix), radius, ink);
        }
    }
    Ok(pixels)
}

/// Encode an authorized trail without names, coordinates, text chunks or a location inferred from the line.
pub(crate) fn render(lines: &[Vec<Point>], position: Option<Point>) -> Result<Vec<u8>, EncodingError> {
    let pixels = draw(lines, position)?;
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, WIDTH as u32, HEIGHT as u32);
    encoder.set_color(png::ColorType::Indexed);
    encoder.set_palette(GROUND.1.as_slice());
    encoder.set_filter(png::Filter::NoFilter);
    let mut writer = encoder.write_header()?;
    writer.write_image_data(&pixels)?;
    writer.finish()?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_gap_has_no_ink_and_a_trail_without_a_position_has_no_marker() {
        let lines = [vec![(0., 0.), (1., 0.)], vec![(3., 0.), (4., 0.)]];
        let pixels = draw(&lines, None).unwrap();
        assert!(!pixels.contains(&HERE));
        let middle = 352 * WIDTH + 600;
        assert_eq!(pixels[middle], GROUND.0[middle]);
        assert_eq!(pixels[middle - 200], TRAIL);
        assert_eq!(pixels[middle + 200], TRAIL);
        assert_eq!(draw(&[], Some((0., 90.))).unwrap()[middle], HERE);
    }

    #[test]
    fn the_card_fits_a_square_crop_even_across_the_date_line() {
        let line = vec![(179.98, 1.), (-179.98, 1.), (-179.98, 1.04)];
        let bytes = render(&[line], Some((-179.98, 1.04))).unwrap();
        let mut reader = png::Decoder::new(Cursor::new(bytes)).read_info().unwrap();
        assert_eq!(reader.info().size(), (1200, 630));
        let mut pixels = vec![0; WIDTH * HEIGHT];
        reader.next_frame(&mut pixels).unwrap();
        assert_eq!(pixels[145 * WIDTH + 807], HERE);
        assert_eq!(pixels[559 * WIDTH + 393], TRAIL);
        for row in pixels.chunks(WIDTH) {
            assert!(!row[..285].contains(&TRAIL) && !row[915..].contains(&TRAIL));
        }
    }

    #[test]
    fn reject_bad_or_excessive_geometry_before_encoding() {
        assert!(render(&[], None).is_err());
        assert!(render(&[], Some((f64::NAN, 0.))).is_err());
        assert!(render(&[vec![(0., -90.1)]], None).is_err());
        assert!(render(&[vec![(0., 0.); LIMIT + 1]], None).is_err());
        assert!(render(&[[(1., 0.), (2., 0.)].repeat(200)], None).is_err());
    }
}
