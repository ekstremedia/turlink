//! Distances on the earth, measured the way kart3d measures them so the page and the core agree.

use crate::model::Point;

/// Mean earth radius in metres (IUGG): the sphere kart3d (`EARTH_RADIUS_M`) and the fixtures'
/// manifest measure on. WGS84's ellipsoid differs from this sphere by about 0.2 % along a meridian
/// and 0.4 % along a parallel at 61.5 N; a trip's distance is never better than that.
pub const EARTH_RADIUS_M: f64 = 6_371_008.8;

/// Great-circle metres between two points (the haversine formula).
pub(crate) fn distance_m(a: &Point, b: &Point) -> f64 {
    let (lat_a, lat_b) = (a.lat.to_radians(), b.lat.to_radians());
    let sin_lat = ((lat_b - lat_a) / 2.0).sin();
    let sin_lon = ((b.lon - a.lon).to_radians() / 2.0).sin();
    // Rounding can push the sum a hair past [0, 1], which would make the square roots NaN.
    let h = (sin_lat * sin_lat + lat_a.cos() * lat_b.cos() * sin_lon * sin_lon).clamp(0.0, 1.0);
    2.0 * EARTH_RADIUS_M * h.sqrt().atan2((1.0 - h).sqrt())
}

#[cfg(test)]
mod tests {
    use super::{EARTH_RADIUS_M, distance_m};
    use crate::model::Point;

    #[test]
    fn a_degree_of_latitude_is_a_degree_of_arc() {
        let expected = EARTH_RADIUS_M * std::f64::consts::PI / 180.0;
        let metres = distance_m(&Point::new(61.0, 8.0), &Point::new(62.0, 8.0));
        assert!((metres - expected).abs() < 1e-6, "{metres} vs {expected}");
        assert!((expected - 111_195.0).abs() < 1.0);
    }

    #[test]
    fn the_same_point_is_zero_and_antipodes_are_half_the_circumference() {
        let a = Point::new(61.5, 8.8);
        assert_eq!(distance_m(&a, &a), 0.0);
        let half = EARTH_RADIUS_M * std::f64::consts::PI;
        assert!((distance_m(&Point::new(0.0, 0.0), &Point::new(0.0, 180.0)) - half).abs() < 1e-6);
        assert!((distance_m(&Point::new(90.0, 0.0), &Point::new(-90.0, 0.0)) - half).abs() < 1e-6);
    }

    #[test]
    fn a_parallel_shrinks_with_the_cosine_of_the_latitude() {
        let at_equator = distance_m(&Point::new(0.0, 8.0), &Point::new(0.0, 9.0));
        let at_60 = distance_m(&Point::new(60.0, 8.0), &Point::new(60.0, 9.0));
        // Not exactly one half: the great circle between the two points bows towards the pole.
        assert!((at_60 / at_equator - 0.5).abs() < 0.001, "{}", at_60 / at_equator);
    }
}
