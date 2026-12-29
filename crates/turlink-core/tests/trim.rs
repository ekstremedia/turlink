//! Trimming a recorded trip: the cases the web and the app prove their cut suggestions and numbers against.
//!
//! This file
//!
//!   * holds the cases (a walk into a drive, a drive into a walk, a ferry, GPS jumps, a long stop, no times, a break, and
//!     one on each side of every limit) as tracks, with the cuts and the numbers written by hand;
//!   * writes `tests/cases/trim.json`, which the web's unit test (through the WebAssembly) and the Android port read. The
//!     file is written when it is missing and **never rewritten**: a file that differs from what this table says fails the
//!     test. Delete it and run again to accept a change, then copy it to the Android app.
//!
//! The ground: every track goes north along the meridian 10 E from 60 N, where 111,195 m is a degree. A fix comes every
//! ten seconds; a walker covers 12 m in it and a car 150 m, and the walker climbs 1 m at each fix.

mod support;

use std::path::PathBuf;
use support::write_or_check;
use turlink_core::trim::{Cuts, Numbers, Reason, Sample, Track, WALKING};
use turlink_core::{Fix, compute_stats, trip_from_fixes};

/// Walking and driving, metres per second.
const WALK: f64 = 1.2;
const DRIVE: f64 = 15.0;

/// 10 and 25 km/h, the limits themselves.
const PACE: f64 = 10.0 / 3.6;
const FAST: f64 = 25.0 / 3.6;

/// A track being laid out, from one fix at the start.
struct Path {
    samples: Vec<Sample>,
    north_m: f64,
    millis: i64,
    ele: f64,
}

/// A coordinate as the file writes it, so that the file and this table hold the very same number.
fn degrees(value: f64) -> f64 {
    (value * 1e7).round() / 1e7
}

impl Path {
    fn new() -> Path {
        let mut path = Path {
            samples: Vec::new(),
            north_m: 0.0,
            millis: 1_766_052_000_000,
            ele: 100.0,
        };
        path.push(0.0, None, false);
        path
    }

    /// A fix at the place reached, `off_m` metres further north than the track (a wander or a jump).
    fn push(&mut self, off_m: f64, speed_ms: Option<f64>, new_segment: bool) {
        self.samples.push(Sample {
            lat: degrees(60.0 + (self.north_m + off_m) / 111_195.0),
            lon: 10.0,
            ele: Some(self.ele),
            time_ms: Some(self.millis),
            speed_ms,
            new_segment,
        });
    }

    /// One leg of `seconds` at `speed` metres per second, which the last fix records when `recorded`.
    fn leg(mut self, seconds: i64, speed: f64, recorded: bool) -> Path {
        self.north_m += speed * seconds as f64;
        self.millis += seconds * 1000;
        self.push(0.0, recorded.then_some(speed), false);
        self
    }

    fn walk(mut self, seconds: i64) -> Path {
        for _ in 0..seconds / 10 {
            self.ele += 1.0;
            self = self.leg(10, WALK, false);
        }
        self
    }

    fn drive(mut self, seconds: i64) -> Path {
        for _ in 0..seconds / 10 {
            self = self.leg(10, DRIVE, false);
        }
        self
    }

    /// Standing still, the position wandering 2 m.
    fn stand(mut self, seconds: i64) -> Path {
        for index in 0..seconds / 10 {
            self.millis += 10_000;
            self.push(if index % 2 == 0 { 2.0 } else { 0.0 }, None, false);
        }
        self
    }

    /// One fix `off_m` away from where the walk is, ten seconds on.
    fn jump(mut self, off_m: f64, speed_ms: Option<f64>) -> Path {
        self.millis += 10_000;
        self.push(off_m, speed_ms, false);
        self
    }

    /// The recording stops, and starts again ten minutes later, 5 km on and 500 m up.
    fn break_off(mut self) -> Path {
        self.north_m += 5_000.0;
        self.millis += 600_000;
        self.ele += 500.0;
        self.push(0.0, None, true);
        self
    }

    fn done(self) -> Vec<Sample> {
        self.samples
    }
}

fn without_times(mut samples: Vec<Sample>) -> Vec<Sample> {
    for sample in &mut samples {
        sample.time_ms = None;
    }
    samples
}

/// What cutting to `from..=to` must keep and lose, each `(metres, seconds, metres climbed)`.
struct Measured {
    from: usize,
    to: usize,
    kept: Numbers,
    lost_start: Numbers,
    lost_end: Numbers,
}

struct Case {
    name: &'static str,
    samples: Vec<Sample>,
    /// The suggested first fix, always for a drive.
    from: Option<usize>,
    /// The suggested last fix and why.
    to: Option<(usize, Reason)>,
    measures: Vec<Measured>,
}

fn case(name: &'static str, samples: Vec<Sample>, from: Option<usize>, to: Option<(usize, Reason)>) -> Case {
    Case {
        name,
        samples,
        from,
        to,
        measures: Vec::new(),
    }
}

fn numbers(distance_m: f64, duration_s: Option<f64>, ascent_m: Option<f64>) -> Numbers {
    Numbers {
        distance_m,
        duration_s,
        ascent_m,
    }
}

/// An end that loses nothing: one fix.
fn nothing() -> Numbers {
    numbers(0.0, None, None)
}

fn cases() -> Vec<Case> {
    let drive = |at| Some((at, Reason::Drive));
    let stop = |at| Some((at, Reason::Standstill));
    let walk = |seconds| Path::new().walk(seconds);
    vec![
        Case {
            measures: vec![Measured {
                from: 0,
                to: 12,
                kept: numbers(144.0, Some(120.0), Some(12.0)),
                lost_start: nothing(),
                lost_end: numbers(900.0, Some(60.0), Some(0.0)),
            }],
            ..case("walk then drive", walk(120).drive(60).done(), None, drive(12))
        },
        Case {
            measures: vec![Measured {
                from: 6,
                to: 18,
                kept: numbers(144.0, Some(120.0), Some(12.0)),
                lost_start: numbers(900.0, Some(60.0), Some(0.0)),
                lost_end: nothing(),
            }],
            ..case("drive then walk", Path::new().drive(60).walk(120).done(), Some(6), None)
        },
        case(
            "a drive with a shorter walk after it is cut with that walk",
            walk(300).drive(60).walk(120).done(),
            None,
            drive(30),
        ),
        case(
            "a drive between two walks of one length is cut from neither end",
            walk(120).drive(60).walk(120).done(),
            None,
            None,
        ),
        case(
            "drive, a short walk, drive: both drives are cut and the walk stays",
            Path::new().drive(60).walk(120).drive(60).done(),
            Some(6),
            drive(18),
        ),
        case(
            "a drive home with a walk at a stop is one drive",
            walk(700).drive(60).walk(300).drive(60).done(),
            None,
            drive(70),
        ),
        case(
            "standing between two drives is not walking",
            walk(120).drive(60).stand(900).drive(60).done(),
            None,
            drive(12),
        ),
        case(
            "a ferry in the middle",
            (0..60)
                .fold(walk(660), |path, _| path.leg(10, 8.0, false))
                .walk(660)
                .done(),
            None,
            None,
        ),
        case(
            "GPS jumps out and back",
            walk(120)
                .jump(500.0, None)
                .walk(120)
                .jump(-500.0, None)
                .walk(120)
                .done(),
            None,
            None,
        ),
        case(
            "a jump the device says it walked",
            (0..6)
                .fold(walk(120), |path, index| path.jump(f64::from(index) * 500.0, Some(WALK)))
                .done(),
            None,
            None,
        ),
        case(
            "the recorded speed, not the positions, says it was driven",
            (0..6)
                .fold(walk(120), |mut path, _| {
                    path.north_m += 12.0;
                    path.jump(0.0, Some(DRIVE))
                })
                .done(),
            None,
            drive(12),
        ),
        Case {
            measures: vec![Measured {
                from: 0,
                to: 12,
                kept: numbers(144.0, Some(120.0), Some(12.0)),
                lost_start: nothing(),
                lost_end: numbers(180.1, Some(900.0), Some(0.0)),
            }],
            ..case("a long stop at the end", walk(120).stand(900).done(), None, stop(12))
        },
        case(
            "a drive and then a long stop is a drive",
            walk(120).drive(60).stand(900).done(),
            None,
            drive(12),
        ),
        case(
            "a stray fix does not end a long stop",
            walk(120).stand(300).jump(40.0, None).stand(310).done(),
            None,
            stop(12),
        ),
        case(
            "standing at the start",
            Path::new().stand(900).walk(120).done(),
            None,
            None,
        ),
        case(
            "a long stop the walk goes on from",
            walk(120).stand(900).walk(120).done(),
            None,
            None,
        ),
        Case {
            measures: vec![Measured {
                from: 0,
                to: 12,
                kept: numbers(144.0, None, Some(12.0)),
                lost_start: nothing(),
                lost_end: numbers(900.0, None, Some(0.0)),
            }],
            ..case("no times", without_times(walk(120).drive(60).done()), None, None)
        },
        case("only a drive", Path::new().drive(600).done(), None, None),
        case(
            "exactly 25 km/h is not a drive",
            (0..6).fold(walk(120), |path, _| path.leg(10, FAST, true)).done(),
            None,
            None,
        ),
        case(
            "just over 25 km/h is a drive",
            (0..6).fold(walk(120), |path, _| path.leg(10, 25.1 / 3.6, true)).done(),
            None,
            drive(12),
        ),
        case("30 s over 25 km/h", walk(120).drive(30).done(), None, drive(12)),
        case(
            "29 s over 25 km/h",
            walk(120).drive(20).leg(9, DRIVE, false).done(),
            None,
            None,
        ),
        case(
            "599 s of walking after a drive",
            walk(700).drive(60).walk(590).leg(9, WALK, false).done(),
            None,
            drive(70),
        ),
        case(
            "600 s of walking after a drive",
            walk(700).drive(60).walk(600).done(),
            None,
            None,
        ),
        case(
            "exactly 10 km/h is still walking pace: the cut is after it",
            (0..3)
                .fold(walk(120), |path, _| path.leg(10, PACE, true))
                .drive(60)
                .done(),
            None,
            drive(15),
        ),
        case(
            "just over 10 km/h has left walking pace: the cut is before it",
            (0..3)
                .fold(walk(120), |path, _| path.leg(10, 10.1 / 3.6, true))
                .drive(60)
                .done(),
            None,
            drive(12),
        ),
        case("a stop of 599 s", walk(120).stand(590).stand_for(9).done(), None, None),
        case("a stop of 600 s", walk(120).stand(600).done(), None, stop(12)),
        Case {
            measures: vec![
                Measured {
                    from: 0,
                    to: 25,
                    kept: numbers(288.0, Some(240.0), Some(24.0)),
                    lost_start: nothing(),
                    lost_end: numbers(900.0, Some(60.0), Some(0.0)),
                },
                Measured {
                    from: 6,
                    to: 19,
                    kept: numbers(144.0, Some(120.0), Some(12.0)),
                    lost_start: numbers(72.0, Some(60.0), Some(6.0)),
                    lost_end: numbers(972.0, Some(120.0), Some(6.0)),
                },
            ],
            ..case(
                "nothing is counted across a break",
                walk(120).break_off().walk(120).drive(60).done(),
                None,
                drive(25),
            )
        },
    ]
}

impl Path {
    /// Standing where the last fix was, for one short leg.
    fn stand_for(mut self, seconds: i64) -> Path {
        self.millis += seconds * 1000;
        self.push(0.0, None, false);
        self
    }
}

fn reason_name(reason: Reason) -> &'static str {
    match reason {
        Reason::Drive => "drive",
        Reason::Standstill => "standstill",
    }
}

/// A value as JSON.
fn json(value: impl serde::Serialize) -> String {
    serde_json::to_string(&value).expect("a JSON value")
}

fn json_of_numbers(numbers: &Numbers) -> String {
    format!(
        "{{\"distance_m\":{},\"duration_s\":{},\"ascent_m\":{}}}",
        json(numbers.distance_m),
        json(numbers.duration_s),
        json(numbers.ascent_m)
    )
}

const ABOUT: &str = "Written by crates/turlink-core/tests/trim.rs, never by hand. Each case is a recorded track: \
`points` are its fixes in order, laid out as `point_columns` says (null is unknown, new_segment 1 starts a segment). \
`suggest` is the fixes to cut at (indices into `points`, the fix at the index is kept; null offers no cut at that end; \
the start's reason is always a drive). Each of `measure` is the numbers of the kept fixes from..=to and of what each end \
loses; compare metres to within 0.1.";

fn json_of_cases() -> String {
    // Written key by key: a JSON object's key order depends on whether some crate of the workspace turns on serde_json's
    // `preserve_order`, and the file is compared byte for byte.
    let mut text = format!(
        "{{\n  \"about\": {},\n  \"limits\": {{\"walking_pace_kmh\":10,\"drive_over_kmh\":25,\"drive_at_least_s\":30,\
         \"walking_beyond_under_s\":600,\"standstill_at_least_s\":600}},\n  \
         \"point_columns\": [\"lat\",\"lon\",\"ele_m\",\"time_ms\",\"speed_ms\",\"new_segment\"],\n  \"trim\": [\n",
        json(ABOUT)
    );
    let table = cases();
    for (i, case) in table.iter().enumerate() {
        let points: Vec<String> = case
            .samples
            .iter()
            .map(|sample| {
                format!(
                    "[{},{},{},{},{},{}]",
                    json(sample.lat),
                    json(sample.lon),
                    json(sample.ele),
                    json(sample.time_ms),
                    json(sample.speed_ms),
                    u8::from(sample.new_segment)
                )
            })
            .collect();
        let measures: Vec<String> = case
            .measures
            .iter()
            .map(|measured| {
                format!(
                    "{{\"from\":{},\"to\":{},\"kept\":{},\"lost_start\":{},\"lost_end\":{}}}",
                    measured.from,
                    measured.to,
                    json_of_numbers(&measured.kept),
                    json_of_numbers(&measured.lost_start),
                    json_of_numbers(&measured.lost_end)
                )
            })
            .collect();
        text.push_str(&format!(
            "    {{\"name\":{},\n      \"suggest\":{{\"from\":{},\"to\":{},\"to_reason\":{}}},\n      \"measure\":[{}],\n      \
             \"points\":[{}]}}{}\n",
            json(case.name),
            json(case.from),
            json(case.to.map(|(at, _)| at)),
            json(case.to.map(|(_, reason)| reason_name(reason))),
            measures.join(","),
            points.join(","),
            if i + 1 < table.len() { "," } else { "" }
        ));
    }
    text.push_str("  ]\n}\n");
    text
}

fn assert_numbers(actual: Numbers, expected: Numbers, what: &str) {
    assert!(
        (actual.distance_m - expected.distance_m).abs() < 0.1,
        "{what}: {actual:?}, not {expected:?}"
    );
    assert_eq!(actual.duration_s, expected.duration_s, "{what}: time");
    assert_eq!(actual.ascent_m, expected.ascent_m, "{what}: ascent");
}

fn offered(cuts: Cuts) -> (Option<usize>, Option<(usize, Reason)>) {
    assert!(cuts.start.is_none_or(|cut| cut.reason == Reason::Drive));
    (cuts.start.map(|cut| cut.at), cuts.end.map(|cut| (cut.at, cut.reason)))
}

#[test]
fn every_case_offers_the_cuts_it_says() {
    for case in cases() {
        let cuts = Track::new(&case.samples).suggest();
        assert_eq!(offered(cuts), (case.from, case.to), "{}", case.name);
    }
}

#[test]
fn every_measured_cut_keeps_and_loses_what_it_says() {
    let mut measured = 0;
    for case in cases() {
        let track = Track::new(&case.samples);
        for expected in &case.measures {
            let actual = track.measure(expected.from, expected.to).expect("a range of the track");
            assert_numbers(actual.kept, expected.kept, &format!("{}: kept", case.name));
            assert_numbers(
                actual.lost_start,
                expected.lost_start,
                &format!("{}: lost at the start", case.name),
            );
            assert_numbers(
                actual.lost_end,
                expected.lost_end,
                &format!("{}: lost at the end", case.name),
            );
            measured += 1;
        }
    }
    assert!(measured >= 6, "{measured}");
}

#[test]
fn the_limits_are_the_ones_the_file_states() {
    assert_eq!(WALKING.walking_pace_ms, PACE);
    assert_eq!(WALKING.drive_speed_ms, FAST);
    assert_eq!(
        (WALKING.drive_min_ms, WALKING.walking_beyond_ms, WALKING.standstill_ms),
        (30_000, 600_000, 600_000)
    );
}

/// Tracks of every mixture, from a fixed seed (xorshift): walking, driving, standing, breaks, clocks that stand still
/// or jump back, fixes with no time or no height.
fn random_tracks() -> impl Iterator<Item = Vec<Sample>> {
    let mut state = 0x9E37_79B9_7F4A_7C15_u64;
    let mut next = move |below: u64| {
        state ^= state >> 12;
        state ^= state << 25;
        state ^= state >> 27;
        state.wrapping_mul(0x2545_F491_4F6C_DD1D) % below
    };
    (0..300).map(move |_| {
        let mut path = Path::new();
        for _ in 0..1 + next(9) {
            let seconds = [10, 40, 120, 700][next(4) as usize];
            path = match next(4) {
                0 => path.walk(seconds),
                1 => path.drive(seconds),
                2 => path.stand(seconds),
                _ => path.break_off(),
            };
        }
        let mut samples = path.done();
        for sample in &mut samples {
            match next(60) {
                0 => sample.time_ms = None,
                1 => sample.time_ms = sample.time_ms.map(|time| time - 30_000),
                2 => sample.ele = None,
                3 => sample.lat = f64::NAN,
                _ => {}
            }
        }
        samples
    })
}

#[test]
fn whatever_the_track_the_cuts_keep_two_fixes_or_more() {
    let mut offers = 0;
    for (number, samples) in random_tracks().enumerate() {
        let cuts = Track::new(&samples).suggest();
        let from = cuts.start.map_or(0, |cut| cut.at);
        let to = cuts.end.map_or(samples.len() - 1, |cut| cut.at);
        if cuts.start.is_some() || cuts.end.is_some() {
            assert!(from < to && to < samples.len(), "track {number}: {cuts:?}");
            offers += 1;
        }
    }
    assert!(offers > 50, "the tracks must have something to cut: {offers}");
}

#[test]
fn a_kept_range_is_measured_as_the_saved_trip_is() {
    for (number, mut samples) in random_tracks().take(60).enumerate() {
        // A recorded trip has a time and a position at every fix.
        for (index, sample) in samples.iter_mut().enumerate() {
            sample.time_ms = sample.time_ms.or(Some(index as i64 * 10_000));
            if sample.lat.is_nan() {
                sample.lat = 60.0;
            }
        }
        let track = Track::new(&samples);
        let last = samples.len() - 1;
        for (from, to) in [(0, last), (last / 3, last), (0, last / 2), (last / 4, last * 3 / 4)] {
            let fixes: Vec<Fix> = samples[from..=to]
                .iter()
                .map(|sample| Fix {
                    lat: sample.lat,
                    lon: sample.lon,
                    ele: sample.ele,
                    time_ms: sample.time_ms.expect("every fix has a time"),
                    new_segment: sample.new_segment,
                })
                .collect();
            let saved = compute_stats(&trip_from_fixes(&fixes))
                .totals
                .expect("a track has totals");
            let kept = track.measure(from, to).expect("a range of the track").kept;
            assert_numbers(
                kept,
                numbers(saved.distance_m, saved.duration_s, saved.ascent_m),
                &format!("track {number}, {from}..={to}"),
            );
        }
    }
}

#[test]
fn there_is_no_range_of_an_empty_track_backwards_or_past_the_end() {
    assert_eq!(Track::new(&[]).suggest(), Cuts::default());
    assert!(Track::new(&[]).measure(0, 0).is_none());
    let track = Track::new(&Path::new().walk(30).done());
    assert!(track.measure(0, 3).is_some());
    assert!(track.measure(2, 2).is_some());
    assert!(track.measure(2, 1).is_none());
    assert!(track.measure(0, 4).is_none());
}

/// Where the cases are kept for the two clients to copy.
fn file() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/cases/trim.json")
}

#[test]
fn the_cases_file_is_written_once_and_never_rewritten() {
    if let Err(problem) = write_or_check(&file(), &json_of_cases()) {
        panic!("{problem}");
    }
}
