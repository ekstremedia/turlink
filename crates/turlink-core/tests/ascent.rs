//! The heights and the ascent the map screen shows while a walk is recorded, and the cases both clients prove them against.
//!
//! What the device shows for a set of fixes is what the server stores for them (`docs/map-screen.md`, R36 and R48): the
//! core's smoothed heights and a 3 m threshold, each unbroken run of heights counted alone. This file
//!
//!   * pins a table of cases against [`turlink_core::heights::ascent_of_runs`] and [`smooth_heights`], and against
//!     `compute_stats` over the same fixes (the very numbers the server stores), so that "the device and the server say the
//!     same" is a test and not a hope;
//!   * pins the profile's sampling rule (at most 300 samples, the `k`-th being sample `round(k * (n - 1) / 299)`);
//!   * writes `tests/cases/ascent.json`, which the web's unit test and the Android port read. The file is written when it
//!     is missing and **never rewritten**: when it differs from what the code computes the test fails and says so, because
//!     a case that changes must be a decision somebody sees (delete the file and run again to accept it, then copy it to the
//!     Android app).

mod support;

use std::path::PathBuf;
use support::write_or_check;
use turlink_core::heights::{HeightFix, ascent_of_runs, smooth_heights};
use turlink_core::{Fix, Point, Segment, Trip, compute_stats, trip_from_fixes};

/// A fix with no height.
const NO: Option<f64> = None;

/// One unbroken run of fixes: the heights (`None` is a fix with no height) and, in whole seconds from the start of the
/// case, when each was taken (`None` in a line that was planned or drawn).
struct Run {
    heights: Vec<Option<f64>>,
    times_s: Vec<Option<i64>>,
}

/// One case of the table: its name, its runs and the ascent the core gives.
struct Case {
    name: &'static str,
    segments: Vec<Run>,
    ascent_m: Option<f64>,
}

/// A run whose fixes are `step_s` seconds apart from `start_s`.
fn every(start_s: i64, step_s: i64, heights: Vec<Option<f64>>) -> Run {
    let times_s = (0..heights.len()).map(|i| Some(start_s + i as i64 * step_s)).collect();
    Run { heights, times_s }
}

/// A walk of one run at the app's own interval, five seconds.
fn walk(values: &[f64]) -> Vec<Run> {
    vec![every(0, 5, heights(values))]
}

fn heights(values: &[f64]) -> Vec<Option<f64>> {
    values.iter().copied().map(Some).collect()
}

/// Heights made by a rule, for the longer cases.
fn made(count: usize, height: impl Fn(usize) -> f64) -> Vec<Option<f64>> {
    (0..count).map(|i| Some(height(i))).collect()
}

/// The table: the heights of a walk, and the ascent they must give.
fn cases() -> Vec<Case> {
    let case = |name, segments, ascent_m| Case {
        name,
        segments,
        ascent_m,
    };
    vec![
        case(
            "flat walk with GPS wobble",
            walk(&[100.0, 101.5, 99.0, 101.0, 100.0, 102.0, 99.5, 101.0]),
            Some(0.0),
        ),
        case("exactly the threshold", walk(&[100.0, 103.0]), Some(3.0)),
        case("just under the threshold", walk(&[100.0, 102.9]), Some(0.0)),
        case(
            "one-fix spike in the middle is removed",
            walk(&[100.0, 100.0, 160.0, 100.0, 100.0]),
            Some(0.0),
        ),
        case(
            "a steady 1 m per fix counts in steps of the threshold",
            walk(&[100.0, 101.0, 102.0, 103.0, 104.0, 105.0, 106.0]),
            Some(6.0),
        ),
        case(
            "the last metres below the threshold are not counted",
            walk(&[0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0]),
            Some(9.0),
        ),
        case(
            "two climbs with a descent between",
            vec![every(0, 5, made(40, |i| if (i / 10) % 2 == 0 { 100.0 } else { 110.0 }))],
            Some(17.142857142857125),
        ),
        case(
            "a fix with no height is skipped, the run goes on",
            vec![every(0, 5, vec![Some(100.0), NO, NO, Some(104.0)])],
            Some(4.0),
        ),
        case(
            "a pause is a segment: nothing is counted across it",
            vec![
                every(0, 5, heights(&[100.0, 102.0, 110.0])),
                every(600, 5, heights(&[200.0, 205.0])),
            ],
            Some(15.0),
        ),
        case(
            "one run of one height counts for nothing",
            vec![every(0, 5, heights(&[100.0])), every(600, 5, heights(&[200.0]))],
            None,
        ),
        case(
            "one run of one height beside one of two",
            vec![every(0, 5, heights(&[100.0])), every(600, 5, heights(&[200.0, 205.0]))],
            Some(5.0),
        ),
        case("no heights at all", vec![every(0, 5, vec![NO, NO, NO])], None),
        case("heights, nothing climbed", walk(&[100.0, 100.0, 100.0]), Some(0.0)),
        case(
            "a bad first fix is neither a descent nor the lowest",
            walk(&[160.0, 100.0, 100.0, 100.0, 100.0]),
            Some(0.0),
        ),
        case(
            "a bad last fix is not a climb",
            walk(&[100.0, 100.0, 100.0, 100.0, 160.0]),
            Some(0.0),
        ),
        case("whole metres round half up", walk(&[100.0, 103.5]), Some(3.5)),
        case(
            "whole metres round down below the half",
            walk(&[100.0, 103.4]),
            Some(3.4),
        ),
        case(
            "eight seconds of dip at a fix a second are gone",
            vec![every(
                0,
                1,
                made(40, |i| if (15..23).contains(&i) { 92.0 } else { 100.0 }),
            )],
            Some(0.0),
        ),
        case(
            "a hill stays, and a sharp turn at its top is rounded off",
            vec![every(
                0,
                5,
                made(41, |i| 100.0 + 2.0 * (if i <= 20 { i } else { 40 - i }) as f64),
            )],
            Some(35.14285714285714),
        ),
        case(
            "a height at rest that wobbles by metres climbs nothing",
            vec![every(
                0,
                2,
                heights(&[
                    100.0, 102.5, 98.0, 101.0, 99.0, 103.0, 97.5, 100.5, 102.0, 99.0, 101.0, 98.5, 100.0, 103.5, 99.0,
                    100.0,
                ]),
            )],
            Some(0.0),
        ),
        case(
            "nothing is averaged across a gap of ten minutes",
            vec![Run {
                heights: made(10, |i| if i < 5 { 100.0 } else { 130.0 }),
                times_s: (0..10).map(|i| Some(if i < 5 { i * 5 } else { 600 + i * 5 })).collect(),
            }],
            Some(30.0),
        ),
        case(
            "a fix a minute is filtered by the five-point median alone",
            vec![every(
                0,
                60,
                heights(&[100.0, 101.0, 130.0, 103.0, 104.0, 105.0, 106.0]),
            )],
            Some(3.0),
        ),
        case(
            "without times the line is planned: the last height is as it is",
            vec![Run {
                heights: heights(&[100.0, 100.0, 100.0, 100.0, 160.0]),
                times_s: vec![None; 5],
            }],
            Some(60.0),
        ),
        case(
            "a stretch drawn onto a recording keeps its hill and its last point",
            vec![drawn_onto(
                10,
                made(24, |i| match i {
                    // Up 500 m and down again, 50 m a point, then a last point on a knoll.
                    0..=20 => (600 - 50 * (i as i32 - 10).abs()) as f64,
                    23 => 160.0,
                    _ => 100.0,
                }),
            )],
            Some(510.0),
        ),
    ]
}

/// A run of `recorded` fixes at 100 m, five seconds apart, with `drawn` appended to it without times.
fn drawn_onto(recorded: usize, drawn: Vec<Option<f64>>) -> Run {
    let mut run = every(0, 5, made(recorded, |_| 100.0));
    run.times_s.extend(drawn.iter().map(|_| None));
    run.heights.extend(drawn);
    run
}

/// The fixes of a run as the live screen holds them.
fn height_fixes(run: &Run) -> Vec<HeightFix> {
    run.heights
        .iter()
        .zip(&run.times_s)
        .map(|(&ele, &time_s)| HeightFix {
            ele,
            time_ms: time_s.map(|second| second * 1000),
        })
        .collect()
}

/// The case's ascent and its shown heights, run by run.
fn computed(case: &Case) -> (Option<f64>, Vec<Vec<Option<f64>>>) {
    let runs: Vec<Vec<HeightFix>> = case.segments.iter().map(height_fixes).collect();
    (
        ascent_of_runs(runs.iter().map(Vec::as_slice)),
        runs.iter().map(|run| smooth_heights(run)).collect(),
    )
}

/// The metres as the screen writes them: whole, rounded half up. `None` is the screen's dash.
fn shown(ascent_m: Option<f64>) -> Option<String> {
    ascent_m.map(|metres| format!("{}", (metres + 0.5).floor()))
}

/// The sample numbers the profile takes of `n` samples: all of them up to 300, else 300 of them with the first and the
/// last always in, the `k`-th being `round(k * (n - 1) / 299)`. Whole-number arithmetic: 299 is odd, so no `k` ever lands
/// exactly on a half and there is no tie to break.
fn profile_taken(n: usize) -> Vec<usize> {
    if n <= 300 {
        return (0..n).collect();
    }
    (0..300).map(|k| (2 * k * (n - 1) + 299) / (2 * 299)).collect()
}

/// The sizes the profile's cases cover: the edges of the rule (nothing, one, two, one under and over the limit) and a few
/// longer walks, up to a whole day at two seconds a fix.
const PROFILE_SIZES: [usize; 11] = [0, 1, 2, 3, 299, 300, 301, 302, 599, 1000, 43_200];

fn json_of_cases() -> String {
    let mut text = String::from("{\n  \"ascent\": [\n");
    let table = cases();
    for (i, case) in table.iter().enumerate() {
        let segments: Vec<&Vec<Option<f64>>> = case.segments.iter().map(|run| &run.heights).collect();
        let times: Vec<&Vec<Option<i64>>> = case.segments.iter().map(|run| &run.times_s).collect();
        let (_, smooth) = computed(case);
        // Written key by key: a JSON object's key order depends on whether some crate of the workspace turns on serde_json's
        // `preserve_order`, and the file is compared byte for byte.
        let entry = format!(
            "{{\"ascent_m\":{},\"name\":{},\"segments\":{},\"shown\":{},\"smooth\":{},\"times_s\":{}}}",
            serde_json::to_string(&case.ascent_m).expect("a number"),
            serde_json::to_string(case.name).expect("a text"),
            serde_json::to_string(&segments).expect("lists of heights"),
            serde_json::to_string(&shown(case.ascent_m)).expect("a text"),
            serde_json::to_string(&smooth).expect("lists of heights"),
            serde_json::to_string(&times).expect("lists of seconds"),
        );
        text.push_str(&format!("    {entry}{}\n", if i + 1 < table.len() { "," } else { "" }));
    }
    text.push_str("  ],\n  \"profile\": [\n");
    for (i, n) in PROFILE_SIZES.iter().enumerate() {
        let entry = format!(
            "{{\"n\":{n},\"taken\":{}}}",
            serde_json::to_string(&profile_taken(*n)).expect("a list of numbers")
        );
        text.push_str(&format!(
            "    {entry}{}\n",
            if i + 1 < PROFILE_SIZES.len() { "," } else { "" }
        ));
    }
    text.push_str("  ]\n}\n");
    text
}

/// The case as the trip the server has: a recorded walk from its fixes, a segment being a run that began with
/// `new_segment`, and a line with a point without a time (planned or drawn) as a file's segments.
fn trip_of(case: &Case) -> Trip {
    let mut fixes = Vec::new();
    for run in &case.segments {
        for (i, (ele, time_s)) in run.heights.iter().zip(&run.times_s).enumerate() {
            let Some(time_s) = time_s else {
                return file_trip_of(case);
            };
            fixes.push(Fix {
                lat: 60.0 + fixes.len() as f64 * 1e-5,
                lon: 10.0,
                ele: *ele,
                time_ms: time_s * 1000,
                new_segment: i == 0,
            });
        }
    }
    trip_from_fixes(&fixes)
}

fn file_trip_of(case: &Case) -> Trip {
    let segments = case
        .segments
        .iter()
        .map(|run| Segment {
            points: run
                .heights
                .iter()
                .zip(&run.times_s)
                .enumerate()
                .map(|(i, (&ele, &time_s))| {
                    let mut point = Point::new(60.0 + i as f64 * 1e-5, 10.0);
                    point.ele = ele;
                    point.time_ms = time_s.map(|second| second * 1000);
                    point
                })
                .collect(),
        })
        .collect();
    Trip {
        segments,
        ..Trip::default()
    }
}

/// Whether two ascents are the same number: both none, or equal to the last digit that a sum of heights can keep (`103.4 -
/// 100.0` is `3.4000000000000057`). The cases file holds the table's own numbers, so a client compares the same way.
fn same(actual: Option<f64>, expected: Option<f64>) -> bool {
    match (actual, expected) {
        (Some(a), Some(b)) => (a - b).abs() < 1e-9,
        (None, None) => true,
        _ => false,
    }
}

#[test]
fn the_table_has_twenty_four_cases() {
    assert_eq!(cases().len(), 24);
}

#[test]
fn every_case_gives_the_ascent_the_table_says() {
    let wrong: Vec<String> = cases()
        .iter()
        .filter_map(|case| {
            let (ascent, _) = computed(case);
            // What the screen writes is the same whole number whichever way the sum came out.
            let right = same(ascent, case.ascent_m) && shown(ascent) == shown(case.ascent_m);
            (!right).then(|| format!("{}: {ascent:?}", case.name))
        })
        .collect();
    assert_eq!(wrong, Vec::<String>::new());
}

#[test]
fn what_the_device_shows_is_what_the_server_stores_for_the_same_fixes() {
    for case in cases() {
        let stats = compute_stats(&trip_of(&case));
        let (ascent, smooth) = computed(&case);
        let stored = stats.totals.as_ref().and_then(|totals| totals.ascent_m);
        assert!(same(stored, ascent), "{}: the stored trip says {stored:?}", case.name);
        for (segment, shown) in stats.segments.iter().zip(&smooth) {
            let kept = segment.series.ele_m.clone();
            let kept = kept.unwrap_or_else(|| vec![None; shown.len()]);
            assert_eq!(&kept, shown, "{}: the stored trip's heights", case.name);
        }
    }
}

#[test]
fn a_height_that_is_not_a_number_is_a_fix_with_no_height() {
    let fix = |ele: f64| HeightFix {
        ele: Some(ele),
        time_ms: None,
    };
    let run = [fix(100.0), fix(f64::NAN), fix(f64::INFINITY), fix(104.0)];
    assert_eq!(ascent_of_runs([&run[..]]), Some(4.0));
    assert_eq!(smooth_heights(&run), [Some(100.0), None, None, Some(104.0)]);
}

#[test]
fn the_screen_rounds_half_up() {
    assert_eq!(shown(Some(3.5)).as_deref(), Some("4"));
    assert_eq!(shown(Some(3.4)).as_deref(), Some("3"));
    assert_eq!(shown(Some(20.6)).as_deref(), Some("21"));
    assert_eq!(shown(Some(0.0)).as_deref(), Some("0"));
    assert_eq!(shown(None), None);
}

#[test]
fn the_profile_takes_at_most_300_samples_with_the_first_and_the_last_in() {
    for n in PROFILE_SIZES {
        let taken = profile_taken(n);
        assert_eq!(taken.len(), n.min(300), "n = {n}");
        if n > 0 {
            assert_eq!(taken.first(), Some(&0), "n = {n}");
            assert_eq!(taken.last(), Some(&(n - 1)), "n = {n}");
        }
        assert!(
            taken.windows(2).all(|pair| pair[0] < pair[1]),
            "n = {n}: in order, none twice"
        );
    }
    // The rule written out for three sizes.
    let thousand = profile_taken(1000);
    assert_eq!(&thousand[..4], [0, 3, 7, 10]);
    assert_eq!(thousand[299], 999);
    assert_eq!(profile_taken(2), [0, 1]);
    assert_eq!(profile_taken(300).len(), 300);
}

/// Where the cases are kept for the two clients to copy.
fn file() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/cases/ascent.json")
}

#[test]
fn the_cases_file_is_written_once_and_never_rewritten() {
    if let Err(problem) = write_or_check(&file(), &json_of_cases()) {
        panic!("{problem}");
    }
}

#[test]
fn a_file_that_differs_fails_the_check_and_is_left_alone() {
    let folder = std::env::temp_dir().join(format!("turlink-ascent-cases-{}", std::process::id()));
    let path = folder.join("ascent.json");
    // Missing: written.
    assert_eq!(write_or_check(&path, "one"), Ok(()));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "one");
    // The same: nothing to say.
    assert_eq!(write_or_check(&path, "one"), Ok(()));
    // Different: a failure, and the file is what it was.
    assert!(write_or_check(&path, "two").unwrap_err().contains("differs"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "one");
    std::fs::remove_dir_all(&folder).unwrap();
}
