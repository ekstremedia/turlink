//! Small self-contained route illustrations for mail. Only the submitted preview enters here.
//! No map request or public URL is needed to view a pending route.

const WIDTH: usize = 1008;
const HEIGHT: usize = 400;
const PADDING: f64 = 46.0;
type Point = (f64, f64);

// Light paper, grid, white casing, route red, start green and finish charcoal.
const PALETTE: [[u8; 3]; 6] = [
    [232, 240, 227],
    [213, 225, 208],
    [255, 255, 255],
    [207, 63, 64],
    [46, 123, 82],
    [20, 43, 36],
];

/// Fit a short longitude/latitude preview to the frame with north up, preserving local aspect.
fn project(line: &[Point]) -> Vec<Point> {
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
    let scale = ((WIDTH as f64 - 2.0 * PADDING) / ((east - west) * aspect).max(1e-10))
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
fn draw(line: &[Point]) -> Vec<u8> {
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
        for segment in line.windows(2) {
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

/// Encode at twice the display resolution with no source text or location metadata.
pub(super) fn render(points: &[Point]) -> laravel::Result<Vec<u8>> {
    if points.len() < 2
        || points
            .iter()
            .any(|(x, y)| x.abs() > 180.0 || y.abs() > 90.0 || !x.is_finite() || !y.is_finite())
    {
        return Err(laravel::Error::msg("Invalid route preview"));
    }
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, WIDTH as u32, HEIGHT as u32);
    encoder.set_color(png::ColorType::Indexed);
    encoder.set_palette(PALETTE.concat());
    encoder.set_filter(png::Filter::NoFilter);
    let error = |error| laravel::Error::new(500, error);
    let mut writer = encoder.write_header().map_err(error)?;
    writer.write_image_data(&draw(&project(points))).map_err(error)?;
    writer.finish().map_err(error)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn north_is_up_and_flat_and_closed_routes_keep_both_markers() {
        let north = project(&[(10., 60.), (10., 61.)]);
        assert_eq!(north, [(504., 354.), (504., 46.)]);
        for line in [
            north,
            project(&[(4., 60.), (5., 60.)]),
            project(&[(4., 60.), (5., 60.), (4., 60.)]),
        ] {
            let pixels = draw(&line);
            for colour in 2..=5 {
                assert!(pixels.contains(&colour));
            }
        }
    }

    #[test]
    fn mail_contains_a_small_png_or_an_error_for_invalid_input() {
        assert!(render(&[]).is_err());
        assert!(render(&[(0., 0.), (0., f64::NAN)]).is_err());
        let png = render(&[(10., 60.), (10.01, 60.002), (10.008, 60.004), (10., 60.)]).unwrap();
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(png.len() < 25_000);
    }
}
