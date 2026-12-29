//! How the server writes a moment it stamped (`docs/app-api.md`, "Conventions").

use laravel::time::Timestamp;

/// `2026-12-18T10:15:00.123Z`: UTC, ISO 8601, milliseconds and a `Z`. Every time the server stamped
/// (`server_time`, `updated_at`, `deleted_at`, `expires_at`, a cursor) is written like this; what a device
/// measured is an integer of milliseconds in a key that ends `_ms`.
pub fn iso(timestamp: Timestamp) -> String {
    timestamp.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// Reads a time in exactly the form [`iso`] writes (`2026-12-18T10:15:00.123Z`) and in no other: a device sends
/// back the `server_time` it was given, so anything else (an offset, no fraction, a space for the `T`, lower
/// case) is a mistake, not a variant to guess at. `None` for the wrong shape and for a date that does not exist.
pub fn parse_iso(text: &str) -> Option<Timestamp> {
    const SHAPE: &[u8; 24] = b"dddd-dd-ddTdd:dd:dd.dddZ";

    let shaped = text.len() == SHAPE.len()
        && text.bytes().zip(SHAPE).all(|(byte, shape)| match shape {
            b'd' => byte.is_ascii_digit(),
            other => byte == *other,
        });

    shaped.then(|| text.parse().ok()).flatten()
}

/// A time of the contract (UTC milliseconds since 1970) as a database timestamp: the other way round from
/// [`iso`]. The request's rules have checked the range (2020-01-01 to a day past now), so a value that does
/// not fit is a bug.
pub fn timestamp(ms: i64) -> Timestamp {
    Timestamp::from_millisecond(ms).expect("a time inside the range the request's rules allow")
}

#[cfg(test)]
mod tests {
    use super::{iso, parse_iso};
    use laravel::time::Timestamp;

    #[test]
    fn only_the_form_the_server_writes_is_read_back() {
        let moment = parse_iso("2025-12-18T10:00:00.123Z").expect("the server's own form");
        assert_eq!(moment.as_millisecond(), 1_766_052_000_123);
        assert_eq!(
            iso(moment),
            "2025-12-18T10:00:00.123Z",
            "what is written is what was read"
        );

        for refused in [
            "",
            "2025-12-18T10:00:00Z",
            "2025-12-18T10:00:00.1Z",
            "2025-12-18T10:00:00.123456Z",
            "2025-12-18T10:00:00.123+00:00",
            "2025-12-18T10:00:00.123+01:00",
            "2025-12-18 10:00:00.123Z",
            "2025-12-18t10:00:00.123z",
            "2025-12-18",
            "2025-13-18T10:00:00.123Z",
            "2025-02-30T10:00:00.123Z",
            "1766052000000",
        ] {
            assert_eq!(parse_iso(refused), None, "{refused:?}");
        }
    }

    #[test]
    fn the_contracts_earliest_time_is_the_first_of_january_2020() {
        assert_eq!(iso(super::timestamp(1_577_836_800_000)), "2020-01-01T00:00:00.000Z");
    }

    #[test]
    fn a_moment_is_utc_with_milliseconds_and_a_z() {
        let moment = Timestamp::from_millisecond(1_766_052_000_123).expect("a time");

        assert_eq!(iso(moment), "2025-12-18T10:00:00.123Z");
    }

    #[test]
    fn a_whole_second_still_has_its_milliseconds() {
        let moment = Timestamp::from_millisecond(1_766_052_000_000).expect("a time");

        assert_eq!(iso(moment), "2025-12-18T10:00:00.000Z");
    }
}
