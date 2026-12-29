//! The days of the panel, which are Norwegian: a day runs from midnight to midnight in Oslo, daylight
//! saving included, and "this week" is the seven of them that end today. The dashboard's figures and the
//! users table's filters both ask here, so that a figure and the list it opens agree.

use laravel::time::civil::Date;
use laravel::time::{Timestamp, ToSpan};

/// The time zone of the panel's days, as both Rust and PostgreSQL know it.
pub const ZONE: &str = "Europe/Oslo";

/// The date in Norway now.
pub fn today() -> laravel::Result<Date> {
    Ok(laravel::now().in_tz(ZONE)?.date())
}

/// The moment `day` begins in Norway.
pub fn start_of(day: Date) -> laravel::Result<Timestamp> {
    Ok(day.in_tz(ZONE)?.timestamp())
}

/// The moment "this week" began: six days before today's midnight.
pub fn week_start() -> laravel::Result<Timestamp> {
    start_of(today()?.checked_sub(6.days())?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use laravel::time::civil::date;

    #[test]
    fn a_day_begins_at_midnight_in_oslo_in_winter_and_in_summer() {
        // The clocks went forward on 29 March and back on 25 October 2026.
        for (day, begins) in [
            (date(2026, 3, 29), "2026-03-28T23:00:00Z"),
            (date(2026, 3, 30), "2026-03-29T22:00:00Z"),
            (date(2026, 10, 25), "2026-10-24T22:00:00Z"),
            (date(2026, 10, 26), "2026-10-25T23:00:00Z"),
        ] {
            assert_eq!(start_of(day).expect("a day").to_string(), begins, "{day}");
        }
    }
}
