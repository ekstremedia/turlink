//! The publication's coordinates, EPSG:25833 (ETRS89, UTM zone 33): what is plausible for Norway, and
//! the way back to longitude and latitude. Geometry is kept as published. PostGIS transforms the parts a search
//! filters; this checks and reports what was read, and gives the places of what is derived from it.

use std::f64::consts::PI;

/// Eastings of Norway in zone 33. The far west is negative, so zero is no boundary.
const EASTINGS: std::ops::RangeInclusive<f64> = -150_000.0..=1_200_000.0;
/// Northings from the south coast to past Svalbard. A swapped pair falls outside both ranges.
const NORTHINGS: std::ops::RangeInclusive<f64> = 6_400_000.0..=9_100_000.0;

const LONGITUDES: std::ops::RangeInclusive<f64> = -2.0..=36.0;
const LATITUDES: std::ops::RangeInclusive<f64> = 57.0..=82.0;

pub fn is_plausible([easting, northing]: [f64; 2]) -> bool {
    EASTINGS.contains(&easting) && NORTHINGS.contains(&northing)
}

pub fn is_in_norway([longitude, latitude]: [f64; 2]) -> bool {
    LONGITUDES.contains(&longitude) && LATITUDES.contains(&latitude)
}

/// `[easting, northing]` to `[longitude, latitude]` in degrees: the inverse Transverse Mercator by
/// Krüger's series on GRS80, good to well under a millimetre across zone 33 and its neighbours.
pub fn to_longitude_latitude([easting, northing]: [f64; 2]) -> [f64; 2] {
    const SEMI_MAJOR: f64 = 6_378_137.0;
    const FLATTENING: f64 = 1.0 / 298.257_222_101;
    const SCALE: f64 = 0.9996;
    const FALSE_EASTING: f64 = 500_000.0;
    const CENTRAL_MERIDIAN: f64 = 15.0;

    let n = FLATTENING / (2.0 - FLATTENING);
    let (n2, n3) = (n * n, n * n * n);
    let radius = SEMI_MAJOR / (1.0 + n) * (1.0 + n2 / 4.0 + n2 * n2 / 64.0);
    let inverse = [
        n / 2.0 - 2.0 * n2 / 3.0 + 37.0 * n3 / 96.0,
        n2 / 48.0 + n3 / 15.0,
        17.0 * n3 / 480.0,
    ];
    let latitude_series = [
        2.0 * n - 2.0 * n2 / 3.0 - 2.0 * n3,
        7.0 * n2 / 3.0 - 8.0 * n3 / 5.0,
        56.0 * n3 / 15.0,
    ];

    let xi = northing / (SCALE * radius);
    let eta = (easting - FALSE_EASTING) / (SCALE * radius);
    let (mut xi_prime, mut eta_prime) = (xi, eta);
    for (order, beta) in (1..).zip(inverse) {
        let twice = f64::from(2 * order);
        xi_prime -= beta * (twice * xi).sin() * (twice * eta).cosh();
        eta_prime -= beta * (twice * xi).cos() * (twice * eta).sinh();
    }

    let conformal = (xi_prime.sin() / eta_prime.cosh()).asin();
    let mut latitude = conformal;
    for (order, delta) in (1..).zip(latitude_series) {
        latitude += delta * (f64::from(2 * order) * conformal).sin();
    }
    let longitude = eta_prime.sinh().atan2(xi_prime.cos());

    [CENTRAL_MERIDIAN + longitude * 180.0 / PI, latitude * 180.0 / PI]
}
