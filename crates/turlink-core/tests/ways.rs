//! A route that is followed as the lines it is made of: the cases the web and the app prove their ways against
//! (`docs/map-screen.md`, R27, "A route that branches").
//!
//! What each fix must say and what is walked in the end is written by hand from the ground, as in `tests/guide.rs`: the
//! lines lie on the meridian 10 E from 60 N and on the parallels it crosses. There 0.001 degree of latitude is 111.195 m,
//! 0.001 degree of longitude is 55.6 m, and 0.002 degree of longitude on 60 N is 111.195 m again.
//! `tests/cases/ways.json` is written when it is missing and **never rewritten**, as `guide.json` is. The tests that are
//! not in the file hold the rule against [`Guide`], against measuring every leg, and against walks of a made-up network.

mod support;

use std::path::PathBuf;
use std::time::{Duration, Instant};
use support::write_or_check;
use turlink_core::follow::{Route, RoutePoint};
use turlink_core::guide::Guide;
use turlink_core::ways::{Seen, Ways};

/// Metres in 0.001 degree of latitude.
const STEP_M: f64 = 111.195;

type Place = [f64; 2];
type Line = Vec<Place>;

/// On which side of the route a fix has them, and whether it took them there.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Side {
    On,
    Off,
    Strayed,
    Returned,
}
use Side::{Off, On, Returned, Strayed};

/// A fix and what it must say.
struct Step {
    fix: Place,
    away_m: f64,
    nearest: Place,
    side: Side,
}

/// A fix on one of the lines.
const fn on(lat: f64, lon: f64) -> Step {
    by([lat, lon], 0.0, [lat, lon], On)
}

/// A fix beside them.
const fn by(fix: Place, away_m: f64, nearest: Place, side: Side) -> Step {
    Step {
        fix,
        away_m,
        nearest,
        side,
    }
}

struct Case {
    name: &'static str,
    lines: Vec<Line>,
    steps: Vec<Step>,
    /// What has been walked at the end: the line, and the metres along it.
    walked: Vec<(usize, f64, f64)>,
}

/// The meridian from one latitude to another, a point every 0.001 degree, thousandths of a degree north of 60 N.
fn meridian(from: i32, to: i32) -> Line {
    let points = (0..=(to - from).abs()).map(|i| from + i * (to - from).signum());
    points.map(|i| [60.0 + f64::from(i) * 0.001, 10.0]).collect()
}

/// Three lines that meet at 60.004 N, 10 E: from the south, on to the north, and to the east. The first two are 4 steps long.
fn junction() -> Vec<Line> {
    vec![
        meridian(0, 4),
        meridian(4, 8),
        vec![[60.004, 10.0], [60.004, 10.004], [60.004, 10.008]],
    ]
}

fn cases() -> Vec<Case> {
    vec![
        Case {
            name: "from one branch round to another both are walked up to where they meet, and the third is not",
            lines: junction(),
            // 124 m from the second fix to the third, and 166.8 m over the junction between them.
            steps: vec![
                on(60.002, 10.0),
                on(60.003, 10.0),
                on(60.004, 10.001),
                on(60.004, 10.003),
            ],
            walked: vec![(0, 2.0 * STEP_M, 4.0 * STEP_M), (2, 0.0, 166.8)],
        },
        Case {
            name: "out on a branch and back again is that ground once, and then on",
            lines: junction(),
            steps: vec![
                on(60.003, 10.0),
                on(60.004, 10.001),
                on(60.004, 10.003),
                on(60.004, 10.002),
                on(60.004, 10.0005),
                on(60.005, 10.0),
                on(60.006, 10.0),
            ],
            walked: vec![(0, 3.0 * STEP_M, 4.0 * STEP_M), (1, 0.0, 2.0 * STEP_M), (2, 0.0, 166.8)],
        },
        Case {
            name: "straight over a crossing of four lines the two at the sides are not walked, whichever way each was drawn",
            lines: vec![
                meridian(2, 4),
                vec![[60.004, 10.0], [60.004, 10.006]],
                meridian(7, 4),
                vec![[60.004, 9.994], [60.004, 10.0]],
            ],
            steps: vec![
                on(60.003, 10.0),
                on(60.0039, 10.0),
                on(60.004, 10.0),
                on(60.0041, 10.0),
                // 33 m beyond it they are on the line there, and at the crossing no longer.
                on(60.0043, 10.0),
            ],
            walked: vec![(0, STEP_M, 2.0 * STEP_M), (2, 2.7 * STEP_M, 3.0 * STEP_M)],
        },
        Case {
            name: "a line that is crossed between its ends is not walked by whoever goes over it",
            lines: vec![vec![[60.004, 9.996], [60.004, 10.004]], meridian(0, 8)],
            steps: vec![
                on(60.003, 10.0),
                on(60.0039, 10.0),
                on(60.004, 10.0),
                on(60.0041, 10.0),
                on(60.005, 10.0),
            ],
            walked: vec![(1, 3.0 * STEP_M, 5.0 * STEP_M)],
        },
        Case {
            name: "onto a line between its ends the first step along it is not walked: the ways join at their ends alone",
            lines: vec![meridian(0, 4), vec![[60.004, 9.996], [60.004, 10.004]]],
            // By the ends it is 222.4 m to the east one and 166.8 m back along the line, for a step of 55.6 m.
            steps: vec![
                on(60.003, 10.0),
                on(60.004, 10.0),
                on(60.004, 10.001),
                on(60.004, 10.003),
            ],
            walked: vec![(0, 3.0 * STEP_M, 4.0 * STEP_M), (1, 278.0, 389.1)],
        },
        Case {
            name: "a shortcut from one branch to another is not walked, nor is the way round that it saves",
            // Two lines from one place: north, and 111.195 m east before it goes north beside the first.
            lines: vec![
                meridian(0, 6),
                vec![[60.0, 10.0], [60.0, 10.002], [60.003, 10.002], [60.006, 10.002]],
            ],
            steps: vec![
                on(60.003, 10.0),
                on(60.004, 10.0),
                by([60.004, 10.0008], 44.5, [60.004, 10.0], On),
                on(60.004, 10.002),
                on(60.005, 10.002),
            ],
            walked: vec![(0, 3.0 * STEP_M, 4.0 * STEP_M), (1, 5.0 * STEP_M, 6.0 * STEP_M)],
        },
        Case {
            name: "from one line across to another beside it nothing is walked: the metres between their ends count",
            // Side by side, 55.6 m apart, and 55.6 m up from their ends: 166.8 m by the ends, for a step of 55.6 m.
            lines: vec![
                vec![[60.0, 10.0], [60.002, 10.0]],
                vec![[60.0, 10.001], [60.002, 10.001]],
            ],
            steps: vec![
                on(60.001, 10.0),
                on(60.0005, 10.0),
                on(60.0005, 10.001),
                on(60.001, 10.001),
            ],
            walked: vec![(0, 0.5 * STEP_M, STEP_M), (1, 0.5 * STEP_M, STEP_M)],
        },
        Case {
            name: "a line shorter than the step from one fix to the next is stepped over, and those it joins are walked",
            lines: vec![
                meridian(0, 2),
                vec![[60.002, 10.0], [60.0022, 10.0]],
                vec![[60.0022, 10.0], [60.004, 10.0]],
            ],
            steps: vec![on(60.001, 10.0), on(60.0017, 10.0), on(60.0025, 10.0), on(60.003, 10.0)],
            walked: vec![(0, STEP_M, 2.0 * STEP_M), (2, 0.0, 0.8 * STEP_M)],
        },
        Case {
            name: "over the start of a ring its end and its beginning are walked, and not the line that comes to it",
            // 444.8 m, 444.7 m, 444.8 m and 444.8 m: 1,779.1 m round.
            lines: vec![
                vec![[59.997, 10.0], [60.0, 10.0]],
                vec![
                    [60.0, 10.0],
                    [60.004, 10.0],
                    [60.004, 10.008],
                    [60.0, 10.008],
                    [60.0, 10.0],
                ],
            ],
            steps: vec![
                on(60.0, 10.002),
                on(60.0, 10.001),
                on(60.0005, 10.0),
                on(60.0015, 10.0),
                on(60.0025, 10.0),
            ],
            walked: vec![(1, 0.0, 2.5 * STEP_M), (1, 1_667.9, 1_779.1)],
        },
        Case {
            name: "of two lines over the same ground the one they are on is walked, whole, whichever is the nearer now and then",
            // The other is drawn the opposite way, 2.8 m to the east.
            lines: vec![meridian(0, 6), vec![[60.006, 10.000_05], [60.0, 10.000_05]]],
            steps: vec![
                on(60.001, 10.0),
                on(60.002, 10.000_05),
                by([60.003, 9.9999], 5.6, [60.003, 10.0], On),
                by([60.004, 10.000_15], 5.6, [60.004, 10.000_05], On),
                on(60.005, 10.0),
            ],
            walked: vec![(0, STEP_M, 5.0 * STEP_M)],
        },
        Case {
            name: "between two loose parts it is so far to the nearer of them, and where the next one begins is its place",
            // 444.8 m of nothing between them, though the second is the next in the list.
            lines: vec![meridian(0, 2), meridian(6, 9)],
            steps: vec![
                on(60.001, 10.0),
                on(60.002, 10.0),
                by([60.003, 10.0], STEP_M, [60.002, 10.0], On),
                by([60.0035, 10.0], 1.5 * STEP_M, [60.002, 10.0], Strayed),
                by([60.0045, 10.0], 1.5 * STEP_M, [60.006, 10.0], Off),
                by([60.0055, 10.0], 0.5 * STEP_M, [60.006, 10.0], Off),
                by([60.0065, 10.0], 0.0, [60.0065, 10.0], Off),
                by([60.0075, 10.0], 0.0, [60.0075, 10.0], Returned),
            ],
            walked: vec![(0, STEP_M, 2.0 * STEP_M), (1, 0.5 * STEP_M, 1.5 * STEP_M)],
        },
        Case {
            name: "a gap of 20 m between the ends of two lines is walked over, and nothing is walked in it",
            lines: vec![meridian(0, 2), vec![[60.002_18, 10.0], [60.004, 10.0]]],
            steps: vec![
                on(60.001, 10.0),
                on(60.0015, 10.0),
                by([60.002_05, 10.0], 5.6, [60.002, 10.0], On),
                on(60.0025, 10.0),
                on(60.003, 10.0),
            ],
            walked: vec![(0, STEP_M, 2.0 * STEP_M), (1, 0.0, 0.82 * STEP_M)],
        },
        Case {
            name: "over a gap of 200 m two fixes in a row are by no line, and each is walked where they were by it",
            lines: vec![meridian(0, 2), vec![[60.0038, 10.0], [60.006, 10.0]]],
            steps: vec![
                on(60.001, 10.0),
                on(60.0018, 10.0),
                by([60.0024, 10.0], 44.5, [60.002, 10.0], On),
                by([60.0028, 10.0], 89.0, [60.002, 10.0], On),
                by([60.0034, 10.0], 44.5, [60.0038, 10.0], On),
                on(60.004, 10.0),
                on(60.005, 10.0),
            ],
            walked: vec![(0, STEP_M, 1.8 * STEP_M), (1, 0.2 * STEP_M, 1.2 * STEP_M)],
        },
        Case {
            name: "one bad position by a junction does not break what is walked over it",
            lines: junction(),
            steps: vec![
                on(60.003, 10.0),
                // 111.2 m north and 111.2 m west of the junction.
                by([60.005, 9.998], STEP_M, [60.005, 10.0], On),
                on(60.005, 10.0),
            ],
            walked: vec![(0, 3.0 * STEP_M, 4.0 * STEP_M), (1, 0.0, STEP_M)],
        },
        Case {
            name: "whoever begins far away is off the route without having left it, and comes to it without having returned",
            lines: junction(),
            steps: vec![
                by([60.001, 9.99], 555.9, [60.001, 10.0], Off),
                by([60.001, 9.996], 222.4, [60.001, 10.0], Off),
                by([60.001, 10.0], 0.0, [60.001, 10.0], Off),
                on(60.002, 10.0),
                on(60.003, 10.0),
            ],
            walked: vec![(0, STEP_M, 3.0 * STEP_M)],
        },
        Case {
            name: "a line with no length is not there, and the others keep their numbers",
            lines: vec![
                vec![[60.0, 10.0]],
                vec![[60.001, 10.001], [60.001, 10.001]],
                meridian(0, 4),
            ],
            steps: vec![
                // 11 m from the one that is a place alone.
                by([60.001, 10.0008], 44.5, [60.001, 10.0], On),
                on(60.002, 10.0),
                on(60.003, 10.0),
            ],
            walked: vec![(2, 2.0 * STEP_M, 3.0 * STEP_M)],
        },
    ]
}

fn points(lines: &[Line]) -> Vec<RoutePoint> {
    lines
        .iter()
        .flat_map(|line| {
            line.iter().enumerate().map(|(i, at)| RoutePoint {
                lat: at[0],
                lon: at[1],
                new_segment: i == 0,
            })
        })
        .collect()
}

fn ways(lines: &[Line]) -> Ways {
    Ways::new(&points(lines)).expect("lines with a length")
}

fn walk(case: &Case) -> (Vec<Seen>, Ways) {
    let mut ways = ways(&case.lines);
    let seen = case
        .steps
        .iter()
        .map(|step| ways.fix(step.fix[0], step.fix[1]).expect("a fix"))
        .collect();
    (seen, ways)
}

fn side(seen: &Seen) -> Side {
    match (seen.off, seen.strayed, seen.returned) {
        (true, true, false) => Strayed,
        (false, false, true) => Returned,
        (true, false, false) => Off,
        (false, false, false) => On,
        other => panic!("{other:?}"),
    }
}

#[track_caller]
fn close(got: f64, wanted: f64, what: &str) {
    assert!((got - wanted).abs() < 0.6, "{what}: {got}, not {wanted}");
}

fn apart(a: Place, b: Place) -> f64 {
    turlink_core::distance_between((a[0], a[1]), (b[0], b[1]))
}

#[test]
fn every_fix_says_what_the_ground_does() {
    for case in cases() {
        let (seen, ways) = walk(&case);
        for (i, (seen, step)) in seen.iter().zip(&case.steps).enumerate() {
            let at = format!("{}, fix {i}", case.name);
            close(seen.nearest.away_m, step.away_m, &format!("{at}, away"));
            let there = [seen.nearest.lat, seen.nearest.lon];
            assert!(apart(there, step.nearest) < 0.6, "{at}, the nearest place: {there:?}");
            // The arrow points to it, so it must be as far away as is said.
            close(
                apart(step.fix, there),
                seen.nearest.away_m,
                &format!("{at}, to that place"),
            );
            assert_eq!(side(seen), step.side, "{at}");
        }
        let walked: Vec<_> = ways.walked().collect();
        assert_eq!(walked.len(), case.walked.len(), "{}: {walked:?}", case.name);
        for (got, wanted) in walked.iter().zip(&case.walked) {
            assert_eq!(got.0, wanted.0, "{}: {walked:?}", case.name);
            close(got.1, wanted.1, &format!("{}, walked from", case.name));
            close(got.2, wanted.2, &format!("{}, walked to", case.name));
        }
    }
}

#[test]
fn a_place_is_on_its_own_line() {
    let ways = ways(&junction());
    close(ways.length_m(), 8.0 * STEP_M + 444.7, "all three together");
    let place = |line, along_m| ways.place(line, along_m).map(|(lat, lon)| [lat, lon]);
    assert!(apart(place(1, STEP_M).expect("the line to the north"), [60.005, 10.0]) < 0.1);
    assert!(apart(place(2, 111.2).expect("the line to the east"), [60.004, 10.002]) < 0.1);
    assert_eq!(place(3, 0.0), None);
}

#[test]
fn lines_with_no_length_and_places_that_are_no_numbers_are_no_route() {
    assert!(Ways::new(&[]).is_none());
    assert!(Ways::new(&points(&[vec![[60.0, 10.0]], vec![[60.1, 10.0], [60.1, 10.0]]])).is_none());
    // One bad place refuses all of it, though the other line could be followed: a branch would be missing.
    assert!(Ways::new(&points(&[meridian(0, 4), vec![[60.1, 10.0], [f64::NAN, 10.0]]])).is_none());
}

#[test]
fn a_position_that_is_no_number_says_again_what_was_said() {
    let mut ways = ways(&junction());
    assert!(ways.fix(f64::NAN, 10.0).is_none());
    ways.fix(60.001, 10.0);
    ways.fix(60.001, 10.002);
    let strayed = ways.fix(60.001, 10.002).expect("a fix");
    assert!(strayed.strayed);
    let quiet = Seen {
        strayed: false,
        ..strayed
    };
    assert_eq!(ways.fix(60.0, f64::INFINITY), Some(quiet));
}

/// A hand's worth of chance, the same at every run.
struct Random(u64);

impl Random {
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 33) % limit as u64) as usize
    }

    fn between(&mut self, low: f64, high: f64) -> f64 {
        low + (high - low) * self.below(1_000_001) as f64 / 1_000_000.0
    }
}

/// How far the noise of [`noisy`] takes a position at most: 6.7 m each way.
const NOISE_M: f64 = 9.5;

fn noisy(i: usize, [lat, lon]: Place) -> Place {
    let t = i as f64;
    [lat + (t * 0.9).sin() * 0.000_06, lon + (t * 1.3).cos() * 0.000_12]
}

/// The places every `every` metres along a line.
fn along(line: &[Place], every: f64) -> Line {
    let mut places = Line::new();
    for leg in line.windows(2) {
        let steps = (apart(leg[0], leg[1]) / every).ceil().max(1.0);
        places.extend((0..steps as u32).map(|i| {
            let part = f64::from(i) / steps;
            [
                leg[0][0] + part * (leg[1][0] - leg[0][0]),
                leg[0][1] + part * (leg[1][1] - leg[0][1]),
            ]
        }));
    }
    places.extend(line.last());
    places
}

/// One line is a route of one line: its ways say what its guide does, on it, off it and back, though nothing of ends or of order.
#[test]
fn one_line_is_as_near_and_as_far_off_as_its_guide_says() {
    let winding: Line = (0..400)
        .map(|i| {
            let t = f64::from(i);
            [60.0 + t * 0.000_08, 10.0 + (t / 23.0).sin() * 0.003]
        })
        .collect();
    let round: Line = (0..=360)
        .map(|i| {
            let turn = f64::from(i).to_radians();
            [60.0 + turn.sin() * 0.006, 10.0 - turn.cos() * 0.012]
        })
        .collect();
    let mut back = meridian(0, 12);
    back.extend(meridian(11, 0));
    for (name, line) in [("winding", winding), ("round", round), ("out and back", back)] {
        let mut ways = ways(std::slice::from_ref(&line));
        let mut guide = Guide::new(Route::new(&points(std::slice::from_ref(&line))).expect("a line"));
        let (mut strays, mut returns, mut walked_m) = (0, 0, 0.0);
        let mut last = None;
        for (i, place) in along(&line, 12.0).into_iter().enumerate() {
            let [lat, lon] = noisy(i, place);
            // Up to some 160 m off to the side now and then, for a while.
            let lon = lon + (((i % 60) as f64 - 40.0) / 20.0).max(0.0) * 0.003;
            let (seen, told) = (ways.fix(lat, lon).expect("a fix"), guide.fix(lat, lon).expect("a fix"));
            assert_eq!(seen.nearest.away_m, told.nearest.away_m, "{name}, fix {i}");
            assert_eq!(
                (seen.off, seen.strayed, seen.returned),
                (told.off, told.strayed, told.returned),
                "{name}, fix {i}"
            );
            strays += u32::from(seen.strayed);
            returns += u32::from(seen.returned);
            if let Some(last) = last.replace([lat, lon]) {
                walked_m += apart(last, [lat, lon]);
            }
        }
        assert!(
            strays >= 2 && returns >= 2,
            "{name}: {strays} and {returns} in {walked_m} m"
        );
        // The same ground is walked, but for the two legs of an out-and-back: here they are the one ground they are.
        if name != "out and back" {
            let of_ways: f64 = ways.walked().map(|(_, from, to)| to - from).sum();
            let of_guide: f64 = guide.walked().iter().map(|(from, to)| to - from).sum();
            assert!(
                (of_ways - of_guide).abs() < 60.0,
                "{name}: {of_ways} m, and {of_guide} m"
            );
            assert!(of_ways > 0.5 * guide.length_m(), "{name}: {of_ways} m");
        }
    }
}

#[test]
fn the_nearest_by_their_boxes_is_the_nearest_of_every_leg() {
    let mut random = Random(340);
    // Three hundred lines of one to nine legs, strewn over 11 km, each leg up to 330 m.
    let lines: Vec<Line> = (0..300)
        .map(|_| {
            let mut at = [random.between(60.0, 60.1), random.between(10.0, 10.2)];
            let mut line = vec![at];
            for _ in 0..=random.below(9) {
                at = [
                    at[0] + random.between(-0.003, 0.003),
                    at[1] + random.between(-0.006, 0.006),
                ];
                line.push(at);
            }
            line
        })
        .collect();
    let legs: Vec<Route> = lines
        .iter()
        .flat_map(|line| line.windows(2))
        .map(|leg| Route::new(&points(&[leg.to_vec()])).expect("a leg"))
        .collect();
    assert!(legs.len() > 1_300, "{}", legs.len());
    let mut ways = ways(&lines);
    for _ in 0..2_000 {
        let [lat, lon] = [random.between(59.95, 60.15), random.between(9.9, 10.3)];
        let nearest = ways.fix(lat, lon).expect("a fix").nearest;
        let away_m = legs
            .iter()
            .map(|leg| leg.locate(lat, lon, None).offset_m)
            .fold(f64::INFINITY, f64::min);
        assert!(
            (nearest.away_m - away_m).abs() < 0.0011,
            "{} and {away_m}",
            nearest.away_m
        );
        // Measured on the plane round the fix and on the sphere: alike to a metre in ten kilometres.
        let there = apart([lat, lon], [nearest.lat, nearest.lon]);
        assert!((there - away_m).abs() < 0.05 + away_m * 0.001, "{there} and {away_m}");
    }
}

/// A network of `size` times `size` places 334 m apart, joined to those beside them by lines of eight points that bend 15 m out,
/// each drawn the one way or the other. With the two places each line joins.
fn network(size: usize, random: &mut Random) -> Vec<([usize; 2], Line)> {
    let place = |node: usize| [60.0 + (node / size) as f64 * 0.003, 10.0 + (node % size) as f64 * 0.006];
    let mut lines = Vec::new();
    for node in 0..size * size {
        let beside = [
            (node % size + 1 < size).then_some(node + 1),
            (node / size + 1 < size).then_some(node + size),
        ];
        for other in beside.into_iter().flatten() {
            let ends = if random.below(2) == 0 {
                [node, other]
            } else {
                [other, node]
            };
            let [from, to] = ends.map(place);
            let line = (0..8).map(|i| {
                let part = f64::from(i) / 7.0;
                let bend = (part * std::f64::consts::PI).sin();
                [
                    from[0] + part * (to[0] - from[0]) + bend * (to[1] - from[1]) * 0.5 * 0.045,
                    from[1] + part * (to[1] - from[1]) - bend * (to[0] - from[0]) * 2.0 * 0.045,
                ]
            });
            lines.push((ends, line.collect()));
        }
    }
    lines
}

#[test]
fn a_walk_through_a_network_is_what_was_walked_and_nothing_of_the_branches_beside_it() {
    for seed in 0..40 {
        let mut random = Random(seed);
        let network = network(5, &mut random);
        let lines: Vec<Line> = network.iter().map(|(_, line)| line.clone()).collect();
        let mut ways = ways(&lines);
        let mut trodden = vec![false; lines.len()];
        let (mut node, mut came, mut i) = (12, usize::MAX, 0);
        for _ in 0..14 {
            // Any line from here but the one they came along.
            let on: Vec<usize> = (0..network.len())
                .filter(|&line| line != came && network[line].0.contains(&node))
                .collect();
            came = on[random.below(on.len())];
            trodden[came] = true;
            let ([from, to], line) = &network[came];
            let mut places = along(line, 12.0);
            if node == *to {
                places.reverse();
            }
            node = from + to - node;
            for place in places {
                let [lat, lon] = noisy(i, place);
                ways.fix(lat, lon).expect("a fix");
                i += 1;
            }
        }
        for (line, trodden) in trodden.into_iter().enumerate() {
            let long = Route::new(&points(&lines[line..=line])).expect("a line").length_m();
            let walked: f64 = ways.walked().filter(|one| one.0 == line).map(|(_, a, b)| b - a).sum();
            // Of a line that was walked the noise may take a little at each end, and of one that was not give as much.
            if trodden {
                assert!(
                    walked > long - 2.0 * NOISE_M,
                    "seed {seed}, line {line}: {walked} of {long}"
                );
            } else {
                assert!(
                    walked < 2.0 * NOISE_M,
                    "seed {seed}, line {line}: {walked} that nobody walked"
                );
            }
        }
    }
}

#[test]
fn whoever_stands_at_a_junction_walks_no_more_than_the_noise_of_any_branch() {
    let mut ways = ways(&junction());
    for i in 0..3_600 {
        let [lat, lon] = noisy(i, [60.004, 10.0]);
        ways.fix(lat, lon);
    }
    for (line, from, to) in ways.walked() {
        assert!(to - from < NOISE_M, "line {line}: {from} to {to}");
    }
}

/// So many times faster than measuring every leg a fix must be. It is 23 times on a Mac, and at most 2.3 times when
/// [`Ways`] is made to measure every leg itself (27 December 2026).
const FASTER: f64 = 5.0;

/// The largest route that is handed out: 20,000 points, and as many lines as the national file has in one network. A
/// phone asks at every fix, so a line that is far off must not be measured. How long that takes depends on the machine
/// and on what else it does, and so the bound is the time of measuring every leg, taken in the same run. `--nocapture`
/// shows both.
#[test]
fn a_fix_in_the_largest_network_is_many_times_faster_than_measuring_every_leg() {
    let network = network(37, &mut Random(1));
    let lines: Vec<Line> = network.into_iter().map(|(_, line)| line).collect();
    let places = points(&lines);
    assert!(
        lines.len() > 2_600 && places.len() > 20_000,
        "{} and {}",
        lines.len(),
        places.len()
    );
    let mut ways = Ways::new(&places).expect("lines");
    let routes: Vec<Route> = lines
        .iter()
        .map(|line| Route::new(&points(std::slice::from_ref(line))).expect("a line"))
        .collect();
    // Along every ninth line, and from one to the next over the whole of the network.
    let fixes: Vec<Place> = lines.iter().step_by(9).flat_map(|line| along(line, 12.0)).collect();
    let (mut asked, mut measured) = (Vec::new(), Vec::new());
    for (i, fix) in fixes.iter().enumerate() {
        let [lat, lon] = noisy(i, *fix);
        let begun = Instant::now();
        let seen = ways.fix(lat, lon).expect("a fix");
        asked.push(begun.elapsed());
        // Every twentieth is enough to compare with, and it is the slow one. In between the others, so that a busy
        // machine slows both.
        if i % 20 == 0 {
            let begun = Instant::now();
            let away_m = routes
                .iter()
                .map(|route| route.locate(lat, lon, None).offset_m)
                .fold(f64::INFINITY, f64::min);
            measured.push(begun.elapsed());
            assert!((seen.nearest.away_m - away_m).abs() < 0.0011, "fix {i}");
        }
    }
    let each = |times: &[Duration]| times.iter().sum::<Duration>().as_secs_f64() * 1e6 / times.len() as f64;
    let (asked, measured) = (each(&asked), each(&measured));
    println!(
        "{} lines, {} points: {asked:.0} us a fix over {} fixes, and {measured:.0} us to measure every leg",
        lines.len(),
        places.len(),
        fixes.len()
    );
    assert!(
        asked * FASTER < measured,
        "{asked} us a fix, and {measured} us to measure every leg"
    );
}

/// Key by key, as in `tests/guide.rs`: the file is compared byte for byte.
fn json_of_cases() -> String {
    let number = |value: f64| serde_json::to_string(&((value * 1_000.0).round() / 1_000.0)).expect("a number");
    let table = cases();
    let mut text = String::from("{\n  \"ways\": [\n");
    for (i, case) in table.iter().enumerate() {
        let (seen, ways) = walk(case);
        let steps: Vec<String> = case
            .steps
            .iter()
            .zip(&seen)
            .map(|(step, seen)| {
                format!(
                    "{{\"fix\":{},\"says\":{{\"off\":{},\"strayed\":{},\"returned\":{},\"away_m\":{},\"nearest\":[{:.7},{:.7}]}}}}",
                    serde_json::to_string(&step.fix).expect("two numbers"),
                    seen.off,
                    seen.strayed,
                    seen.returned,
                    number(seen.nearest.away_m),
                    seen.nearest.lat,
                    seen.nearest.lon,
                )
            })
            .collect();
        let walked: Vec<String> = ways
            .walked()
            .map(|(line, from, to)| format!("[{line},{},{}]", number(from), number(to)))
            .collect();
        text.push_str(&format!(
            "    {{\"name\":{},\"lines\":{},\"length_m\":{},\"steps\":[\n      {}\n    ],\"walked\":[{}]}}{}\n",
            serde_json::to_string(case.name).expect("a text"),
            serde_json::to_string(&case.lines).expect("lists of places"),
            number(ways.length_m()),
            steps.join(",\n      "),
            walked.join(","),
            if i + 1 < table.len() { "," } else { "" }
        ));
    }
    text.push_str("  ]\n}\n");
    text
}

#[test]
fn the_cases_file_is_written_once_and_never_rewritten() {
    let file = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/cases/ways.json");
    if let Err(problem) = write_or_check(&file, &json_of_cases()) {
        panic!("{problem}");
    }
}
