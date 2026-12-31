//! Addresses of a public route on the map, for the browser and for sharing. An installed app takes over external links to
//! the map and reads only what is after the `#`, so the route is named there (`docs/web-map.md`, "Addresses").
//! `resources/js/map/view-link.ts` reads and writes the same on the website.

use std::f64::consts::TAU;

use laravel::str::Uuid;

use crate::support::public_pages::PublicPage;

/// Internal navigation bypasses Android's exact app-link paths. Shares, email and SEO use `PublicPage::Map`.
pub const BROWSER_MAP: &str = "/kart/";

/// The digits of a route's code, `0` first.
const DIGITS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/// How many digits a code has: enough for every UUID.
const LENGTH: usize = 22;

/// The side of the whole world at zoom 0, and of the square that a route shall fit in: what a small phone shows of the
/// map beside the route's own panel.
const WORLD_PX: f64 = 512.0;
const ROUTE_PX: f64 = 280.0;

/// The farthest out and the closest that a link goes. A short path needs something around it to be recognised by.
const ZOOMS: (f64, f64) = (4.0, 15.0);

/// `/kart#zoom/latitude/longitude&r=code`: the route selected, and all of `[west, south, east, north]` in sight.
pub fn to_route(id: Uuid, [west, south, east, north]: [f64; 4]) -> String {
    let up = |lat: f64| lat.to_radians().tan().asinh() / TAU;
    let side = ((east - west) / 360.0).max(up(north) - up(south));
    // Down to a tenth, so that nothing falls outside.
    let zoom = (ROUTE_PX / WORLD_PX / side).log2().clamp(ZOOMS.0, ZOOMS.1);
    let zoom = (zoom * 10.0).floor() / 10.0;
    let degrees = |value: f64| (value * 1e5).round() / 1e5;
    let (lat, lon) = (degrees((south + north) / 2.0), degrees((west + east) / 2.0));

    format!("{}#{zoom}/{lat}/{lon}&r={}", PublicPage::Map.path(), code(id))
}

/// A route's id with fewer characters.
pub fn code(id: Uuid) -> String {
    let mut rest = id.as_u128();
    let mut digits = [DIGITS[0]; LENGTH];
    for digit in digits.iter_mut().rev() {
        *digit = DIGITS[(rest % 62) as usize];
        rest /= 62;
    }

    digits.map(char::from).iter().collect()
}

/// Decode the same fixed-width route code as the map. Reject out-of-range numbers instead of wrapping.
pub fn route_id(code: &str) -> Option<Uuid> {
    if code.len() != LENGTH {
        return None;
    }
    code.bytes()
        .try_fold(0u128, |value, byte| {
            let digit = DIGITS.iter().position(|candidate| *candidate == byte)?;
            value.checked_mul(62)?.checked_add(digit as u128)
        })
        .map(Uuid::from_u128)
}

#[cfg(test)]
mod tests {
    use laravel::str::Uuid;
    use serde::Deserialize;

    use super::{code, route_id, to_route};

    #[derive(Deserialize)]
    struct Example {
        about: String,
        route: Uuid,
        bounds: [f64; 4],
        link: String,
    }

    /// The examples that `tests/unit/view-link.test.ts` opens as the map does.
    #[test]
    fn a_link_to_a_route_is_the_one_the_map_reads() {
        let examples: Vec<Example> =
            serde_json::from_str(include_str!("../../tests/fixtures/map-links.json")).expect("the examples");
        assert!(!examples.is_empty());
        for example in examples {
            assert_eq!(
                to_route(example.route, example.bounds),
                example.link,
                "{}",
                example.about
            );
        }
    }

    #[test]
    fn every_id_has_a_code_of_the_same_length() {
        for id in [Uuid::nil(), Uuid::max(), Uuid::from_u128(99887766)] {
            assert_eq!(route_id(&code(id)), Some(id));
        }
        for invalid in [
            "",
            "000000000000000000000",
            "000000000000000000000!",
            "7n42DGM5Tflk9n8mt7Fhc8",
        ] {
            assert!(route_id(invalid).is_none());
        }
        assert_eq!(code(Uuid::nil()), "0000000000000000000000");
        assert_eq!(code(Uuid::max()), "7n42DGM5Tflk9n8mt7Fhc7");
    }

    /// A route without any extent is still a place to look at.
    #[test]
    fn one_point_is_shown_close_by() {
        assert!(to_route(Uuid::nil(), [10.0, 60.0, 10.0, 60.0]).starts_with("/kart#15/60/10&r="));
    }
}
