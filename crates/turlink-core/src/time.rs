//! ISO 8601 / RFC 3339 date-times, the one format GPX uses for `<time>`.
//!
//! Written by hand, in a few lines, so the crate needs no date library (it is compiled to
//! WebAssembly and every dependency adds to the download). The accepted *shapes* are the ones
//! kart3d's parser accepts. The values are not always the same, in two cases: kart3d hands the text
//! to V8's `Date.parse`, which rolls an impossible date over (`2026-02-30` is 2 March) and reads
//! `T24:00:00` as midnight of the next day, where this parser says `None`, because a time that
//! is not on the calendar is not a time. `tests/core_vs_kart3d.test.mjs` pins both differences.

/// Milliseconds since 1970-01-01T00:00:00Z for a date-time such as `2026-07-04T06:30:00Z`,
/// or `None` when the text is not one.
///
/// Accepted: `YYYY-MM-DDTHH:MM`, optionally with `:SS` and a fraction of a second (cut to
/// milliseconds), optionally followed by `Z` or an offset `+HH`, `+HHMM` or `+HH:MM`. A time with
/// no zone is UTC. `T` and `Z` may be lower case. Impossible dates and times (30 February, hour 24,
/// minute 60, a leap second `:60`) are `None`, like anything else that is not in the shapes above.
pub(crate) fn parse_time_ms(text: &str) -> Option<i64> {
    let bytes = text.trim().as_bytes();
    let mut at = Cursor { bytes, at: 0 };

    let year = at.digits(4)?;
    at.byte(b'-')?;
    let month = at.digits(2)?;
    at.byte(b'-')?;
    let day = at.digits(2)?;
    at.t()?;
    let hour = at.digits(2)?;
    at.byte(b':')?;
    let minute = at.digits(2)?;
    let second = if at.eat(b':') { at.digits(2)? } else { 0 };
    let millis = if at.eat(b'.') { at.fraction_ms()? } else { 0 };
    let offset_minutes = at.zone()?;
    if at.at != bytes.len() {
        return None;
    }

    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }

    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds * 1_000 + millis)
}

/// The date-time text of `ms` milliseconds since 1970-01-01T00:00:00Z, in UTC: `2026-07-04T06:30:00Z`,
/// with `.mmm` between the seconds and the `Z` only when the milliseconds are not zero. It reads back as
/// the same `ms` ([`parse_time_ms`]). `None` for an instant whose year does not fit the four digits
/// GPX (and the reader) use, which only a hand-made trip has.
pub(crate) fn format_time_ms(ms: i64) -> Option<String> {
    let days = ms.div_euclid(86_400_000);
    let millis_of_day = ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    if !(0..=9999).contains(&year) {
        return None;
    }
    let (hour, minute, second, millis) = (
        millis_of_day / 3_600_000,
        millis_of_day / 60_000 % 60,
        millis_of_day / 1000 % 60,
        millis_of_day % 1000,
    );
    let mut text = format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}");
    if millis != 0 {
        text.push_str(&format!(".{millis:03}"));
    }
    text.push('Z');
    Some(text)
}

/// The date `days` days after 1970-01-01 in the proleptic Gregorian calendar (the inverse of
/// [`days_from_civil`], Howard Hinnant's `civil_from_days`).
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153; // March is 0
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// A position in the text being read, with the few things a date-time needs.
struct Cursor<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Cursor<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }

    /// Moves past `expected` if it is next.
    fn eat(&mut self, expected: u8) -> bool {
        let found = self.peek() == Some(expected);
        if found {
            self.at += 1;
        }
        found
    }

    fn byte(&mut self, expected: u8) -> Option<()> {
        self.eat(expected).then_some(())
    }

    /// The `T` between date and time, in either case.
    fn t(&mut self) -> Option<()> {
        (self.eat(b'T') || self.eat(b't')).then_some(())
    }

    /// Exactly `count` decimal digits as a number.
    fn digits(&mut self, count: usize) -> Option<i64> {
        let slice = self.bytes.get(self.at..self.at + count)?;
        if !slice.iter().all(u8::is_ascii_digit) {
            return None;
        }
        self.at += count;
        Some(
            slice
                .iter()
                .fold(0, |value, digit| value * 10 + i64::from(digit - b'0')),
        )
    }

    /// One or more digits after the decimal point, as milliseconds (further digits are dropped).
    fn fraction_ms(&mut self) -> Option<i64> {
        let start = self.at;
        while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            self.at += 1;
        }
        let digits = &self.bytes[start..self.at];
        if digits.is_empty() {
            return None;
        }
        Some(
            (0..3)
                .map(|place| digits.get(place).map_or(0, |digit| i64::from(digit - b'0')))
                .fold(0, |value, digit| value * 10 + digit),
        )
    }

    /// The zone as minutes east of UTC: nothing or `Z` is 0.
    fn zone(&mut self) -> Option<i64> {
        let sign = match self.peek() {
            None => return Some(0),
            Some(b'Z' | b'z') => {
                self.at += 1;
                return Some(0);
            }
            Some(b'+') => 1,
            Some(b'-') => -1,
            Some(_) => return None,
        };
        self.at += 1;
        let hours = self.digits(2)?;
        let colon = self.eat(b':');
        let minutes = if colon || self.peek().is_some() {
            self.digits(2)?
        } else {
            0
        };
        (hours <= 23 && minutes <= 59).then_some(sign * (hours * 60 + minutes))
    }
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if is_leap_year(year) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Days from 1970-01-01 to the given date in the proleptic Gregorian calendar (Howard Hinnant's
/// `days_from_civil`). Months run 1 to 12.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let shifted_month = (month + 9) % 12; // March is 0
    let day_of_year = (153 * shifted_month + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::{format_time_ms, parse_time_ms};

    #[test]
    fn the_epoch_and_a_known_instant() {
        assert_eq!(parse_time_ms("1970-01-01T00:00:00Z"), Some(0));
        // Date.UTC(2026, 6, 4, 6, 30, 0), the start of every synthetic fixture.
        assert_eq!(parse_time_ms("2026-07-04T06:30:00Z"), Some(1_783_146_600_000));
    }

    #[test]
    fn a_missing_zone_is_utc_and_seconds_are_optional() {
        assert_eq!(
            parse_time_ms("2026-07-04T06:30:00"),
            parse_time_ms("2026-07-04T06:30:00Z")
        );
        assert_eq!(parse_time_ms("2026-07-04T06:30"), parse_time_ms("2026-07-04T06:30:00Z"));
    }

    #[test]
    fn offsets_move_the_instant_to_utc() {
        let utc = parse_time_ms("2026-07-04T06:30:00Z");
        assert_eq!(parse_time_ms("2026-07-04T08:30:00+02:00"), utc);
        assert_eq!(parse_time_ms("2026-07-04T08:30:00+0200"), utc);
        assert_eq!(parse_time_ms("2026-07-04T08:30:00+02"), utc);
        assert_eq!(parse_time_ms("2026-07-04T01:00:00-05:30"), utc);
    }

    #[test]
    fn fractions_are_cut_to_milliseconds() {
        let base = parse_time_ms("2026-07-04T06:30:00Z").unwrap();
        assert_eq!(parse_time_ms("2026-07-04T06:30:00.5Z"), Some(base + 500));
        assert_eq!(parse_time_ms("2026-07-04T06:30:00.123456Z"), Some(base + 123));
        assert_eq!(parse_time_ms("2026-07-04T06:30:00.0009Z"), Some(base));
    }

    #[test]
    fn lower_case_and_surrounding_space_are_fine() {
        assert_eq!(
            parse_time_ms("  2026-07-04t06:30:00z \n"),
            parse_time_ms("2026-07-04T06:30:00Z")
        );
    }

    #[test]
    fn leap_days_follow_the_gregorian_rule() {
        assert!(parse_time_ms("2024-02-29T00:00:00Z").is_some());
        assert!(parse_time_ms("2000-02-29T00:00:00Z").is_some());
        assert_eq!(parse_time_ms("2026-02-29T00:00:00Z"), None);
        assert_eq!(parse_time_ms("1900-02-29T00:00:00Z"), None);
    }

    #[test]
    fn impossible_or_malformed_times_are_none() {
        for text in [
            "",
            "yesterday",
            "2026-13-01T00:00:00Z",
            "2026-00-10T00:00:00Z",
            "2026-04-31T00:00:00Z",
            "2026-07-04T24:00:00Z",
            "2026-07-04T06:60:00Z",
            "2026-07-04T06:30:60Z",
            "2026-07-04 06:30:00Z",
            "2026-07-04",
            "2026-07-04T06:30:00.Z",
            "2026-07-04T06:30:00+25:00",
            "2026-07-04T06:30:00+02:",
            "2026-07-04T06:30:00ZZ",
            "2026-07-04T06:30:00 +02:00",
            "26-07-04T06:30:00Z",
            "２０２６-07-04T06:30:00Z",
        ] {
            assert_eq!(parse_time_ms(text), None, "{text:?}");
        }
    }

    #[test]
    fn dates_before_the_epoch_are_negative() {
        assert_eq!(parse_time_ms("1969-12-31T23:59:59Z"), Some(-1_000));
    }

    #[test]
    fn an_instant_is_written_in_utc_with_milliseconds_only_when_it_has_them() {
        assert_eq!(format_time_ms(0).as_deref(), Some("1970-01-01T00:00:00Z"));
        assert_eq!(
            format_time_ms(1_783_146_600_000).as_deref(),
            Some("2026-07-04T06:30:00Z")
        );
        assert_eq!(
            format_time_ms(1_783_146_600_005).as_deref(),
            Some("2026-07-04T06:30:00.005Z")
        );
        assert_eq!(format_time_ms(-1_000).as_deref(), Some("1969-12-31T23:59:59Z"));
        assert_eq!(format_time_ms(-1).as_deref(), Some("1969-12-31T23:59:59.999Z"));
    }

    #[test]
    fn what_is_written_reads_back_across_the_calendar() {
        // Every leap rule on the way, a day at a time, and odd milliseconds on the way.
        let mut ms = parse_time_ms("1899-12-31T23:59:59Z").unwrap();
        let end = parse_time_ms("2101-03-02T00:00:00Z").unwrap();
        while ms < end {
            let text = format_time_ms(ms).expect("a year of four digits");
            assert_eq!(parse_time_ms(&text), Some(ms), "{text}");
            ms += 86_400_000 + 1_234;
        }
        for text in [
            "0000-01-01T00:00:00Z",
            "9999-12-31T23:59:59.999Z",
            "2024-02-29T12:00:00Z",
            "2000-02-29T00:00:00Z",
        ] {
            let ms = parse_time_ms(text).unwrap();
            assert_eq!(format_time_ms(ms).as_deref(), Some(text));
        }
    }

    #[test]
    fn an_instant_outside_the_four_digit_years_is_not_written() {
        assert_eq!(format_time_ms(i64::MAX), None);
        assert_eq!(format_time_ms(i64::MIN), None);
        assert_eq!(format_time_ms(parse_time_ms("0000-01-01T00:00:00Z").unwrap() - 1), None);
        assert_eq!(
            format_time_ms(parse_time_ms("9999-12-31T23:59:59.999Z").unwrap() + 1),
            None
        );
    }
}
