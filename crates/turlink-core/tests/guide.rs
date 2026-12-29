//! A route as something to look at: the cases the web and the app prove their guide against (`docs/map-screen.md`, R27).
//!
//! What each step must say is written by hand from the ground: every route lies on the meridian 10 E from 60 N, where
//! 0.001 degree of latitude is 111.195 m and 0.0001 degree of longitude is 5.56 m, or on the square loop below.
//! `tests/cases/guide.json` is written when it is missing and **never rewritten**, as `follow.json` is
//! (`tests/follow.rs`).

mod support;

use std::path::PathBuf;
use support::write_or_check;
use turlink_core::follow::{Route, RoutePoint};
use turlink_core::guide::{Goal, Guide, Told};

/// Metres in 0.001 degree of latitude.
const STEP_M: f64 = 111.195;

#[derive(Clone, Copy)]
enum Step {
    Fix(f64, f64),
    /// Chooses the start or the end, or takes the goal away.
    Aim(Option<Goal>),
    /// A press on the map.
    Press(f64, f64),
}
use Step::{Aim, Fix, Press};

/// What a step must say. `NAN` is not asked about.
#[derive(Clone, Copy)]
struct Says {
    away: f64,
    to_start: f64,
    to_end: f64,
    /// Metres to the goal, whether it lies on along the route, and whether it was reached.
    goal: Option<(f64, bool, bool)>,
}

const fn on(to_start: f64, to_end: f64) -> Says {
    Says {
        away: 0.0,
        to_start,
        to_end,
        goal: None,
    }
}

const fn off(away: f64) -> Says {
    Says {
        away,
        to_start: f64::NAN,
        to_end: f64::NAN,
        goal: None,
    }
}

impl Says {
    const fn goal(self, left: f64, forwards: bool) -> Says {
        Says {
            goal: Some((left, forwards, false)),
            ..self
        }
    }
    const fn reached(self, left: f64, forwards: bool) -> Says {
        Says {
            goal: Some((left, forwards, true)),
            ..self
        }
    }
}

struct Case {
    name: &'static str,
    segments: Vec<Vec<[f64; 2]>>,
    steps: Vec<(Step, Says)>,
    /// What has been walked at the end, in metres along.
    walked: Vec<(f64, f64)>,
}

fn meridian(legs: usize) -> Vec<[f64; 2]> {
    (0..=legs).map(|i| [60.0 + i as f64 * 0.001, 10.0]).collect()
}

/// Up the meridian and down the same line.
fn out_and_back(legs: usize) -> Vec<[f64; 2]> {
    let mut line = meridian(legs);
    line.extend((0..legs).rev().map(|i| [60.0 + i as f64 * 0.001, 10.0]));
    line
}

/// A loop: 0.004 degree north (444.8 m), 0.008 east (444.7 m), and back the same way round, 1,779.1 m in all.
fn square() -> Vec<[f64; 2]> {
    vec![
        [60.0, 10.0],
        [60.004, 10.0],
        [60.004, 10.008],
        [60.0, 10.008],
        [60.0, 10.0],
    ]
}

const ROUND_M: f64 = 1_779.1;

fn cases() -> Vec<Case> {
    vec![
        Case {
            name: "somebody who joins in the middle has the way to both ends, and has walked only what they walked",
            segments: vec![meridian(10)],
            steps: vec![
                (Fix(60.004, 10.0), on(4.0 * STEP_M, 6.0 * STEP_M)),
                (Fix(60.005, 10.0), on(5.0 * STEP_M, 5.0 * STEP_M)),
                (Fix(60.006, 10.0), on(6.0 * STEP_M, 4.0 * STEP_M)),
            ],
            walked: vec![(4.0 * STEP_M, 6.0 * STEP_M)],
        },
        Case {
            name: "the opposite way is as good: what is behind is walked, and nothing else changes",
            segments: vec![meridian(10)],
            steps: vec![
                (Fix(60.006, 10.0), on(6.0 * STEP_M, 4.0 * STEP_M)),
                (Fix(60.005, 10.0), on(5.0 * STEP_M, 5.0 * STEP_M)),
                (Fix(60.004, 10.0), on(4.0 * STEP_M, 6.0 * STEP_M)),
            ],
            walked: vec![(4.0 * STEP_M, 6.0 * STEP_M)],
        },
        Case {
            name: "whoever comes to where a later part begins is shown that place, and not where the part before it ended",
            segments: vec![
                meridian(4),
                (0..=4).map(|i| [60.0 + f64::from(i) * 0.001, 10.01]).collect(),
            ],
            steps: vec![
                (
                    Fix(59.9998, 10.01),
                    Says {
                        away: 22.2,
                        ..on(4.0 * STEP_M, 4.0 * STEP_M)
                    },
                ),
                (Fix(60.001, 10.01), on(5.0 * STEP_M, 3.0 * STEP_M)),
                (Fix(60.002, 10.01), on(6.0 * STEP_M, 2.0 * STEP_M)),
            ],
            walked: vec![(4.0 * STEP_M, 6.0 * STEP_M)],
        },
        Case {
            name: "a detour is told as metres to the nearest point, and what it passed by is not walked",
            segments: vec![meridian(10)],
            steps: vec![
                (Fix(60.001, 10.0), on(STEP_M, 9.0 * STEP_M)),
                (Fix(60.002, 10.0), on(2.0 * STEP_M, 8.0 * STEP_M)),
                (Fix(60.003, 10.002), off(111.2)),
                (Fix(60.004, 10.003), off(166.8)),
                (Fix(60.005, 10.002), off(111.2)),
                (Fix(60.006, 10.0), on(6.0 * STEP_M, 4.0 * STEP_M)),
                (Fix(60.007, 10.0), on(7.0 * STEP_M, 3.0 * STEP_M)),
            ],
            walked: vec![(STEP_M, 2.0 * STEP_M), (6.0 * STEP_M, 7.0 * STEP_M)],
        },
        Case {
            name: "one bad position does not break what has been walked",
            segments: vec![meridian(10)],
            steps: vec![
                (Fix(60.001, 10.0), on(STEP_M, 9.0 * STEP_M)),
                (Fix(60.0015, 10.002), off(111.2)),
                (Fix(60.002, 10.0), on(2.0 * STEP_M, 8.0 * STEP_M)),
            ],
            walked: vec![(STEP_M, 2.0 * STEP_M)],
        },
        Case {
            name: "before anybody has come to the route it is so far to its nearest point, not to its start",
            segments: vec![meridian(10)],
            steps: vec![
                (Fix(60.007, 10.01), off(555.9)),
                (Fix(60.007, 10.004), off(222.4)),
                (Fix(60.007, 10.0), on(7.0 * STEP_M, 3.0 * STEP_M)),
            ],
            walked: vec![],
        },
        Case {
            name: "the first leg of an out-and-back leaves the way home unwalked",
            segments: vec![out_and_back(5)],
            steps: vec![
                (Fix(60.0, 10.0), on(10.0 * STEP_M, 10.0 * STEP_M)),
                (Fix(60.001, 10.0), on(STEP_M, 9.0 * STEP_M)),
                (Fix(60.002, 10.0), on(2.0 * STEP_M, 8.0 * STEP_M)),
                (Fix(60.003, 10.0), on(3.0 * STEP_M, 7.0 * STEP_M)),
            ],
            walked: vec![(0.0, 3.0 * STEP_M)],
        },
        Case {
            name: "the end as a goal: the metres left, reached once, and then gone",
            segments: vec![meridian(10)],
            steps: vec![
                (Fix(60.007, 10.0), on(7.0 * STEP_M, 3.0 * STEP_M)),
                (
                    Aim(Some(Goal::End)),
                    on(7.0 * STEP_M, 3.0 * STEP_M).goal(3.0 * STEP_M, true),
                ),
                (
                    Fix(60.008, 10.0),
                    on(8.0 * STEP_M, 2.0 * STEP_M).goal(2.0 * STEP_M, true),
                ),
                (Fix(60.009, 10.0), on(9.0 * STEP_M, STEP_M).goal(STEP_M, true)),
                (
                    Fix(60.0099, 10.0),
                    on(9.9 * STEP_M, 0.1 * STEP_M).reached(0.1 * STEP_M, true),
                ),
                (Fix(60.010, 10.0), on(10.0 * STEP_M, 0.0)),
            ],
            walked: vec![(7.0 * STEP_M, 10.0 * STEP_M)],
        },
        Case {
            name: "the start as a goal is behind, and a goal can be taken away",
            segments: vec![meridian(10)],
            steps: vec![
                (Aim(Some(Goal::Start)), off(f64::NAN)),
                (
                    Fix(60.003, 10.0),
                    on(3.0 * STEP_M, 7.0 * STEP_M).goal(3.0 * STEP_M, false),
                ),
                (
                    Fix(60.002, 10.0),
                    on(2.0 * STEP_M, 8.0 * STEP_M).goal(2.0 * STEP_M, false),
                ),
                (Aim(None), on(2.0 * STEP_M, 8.0 * STEP_M)),
                (Fix(60.001, 10.0), on(STEP_M, 9.0 * STEP_M)),
            ],
            walked: vec![(STEP_M, 3.0 * STEP_M)],
        },
        Case {
            name: "a press beside the route is a goal on it, reached from either side",
            segments: vec![meridian(10)],
            steps: vec![
                (Fix(60.002, 10.0), on(2.0 * STEP_M, 8.0 * STEP_M)),
                (
                    Press(60.004, 10.0005),
                    on(2.0 * STEP_M, 8.0 * STEP_M).goal(2.0 * STEP_M, true),
                ),
                // Past it by a detour, so that it lies behind.
                (Fix(60.003, 10.002), off(111.2).goal(STEP_M, true)),
                (Fix(60.004, 10.003), off(166.8).goal(0.0, true)),
                (Fix(60.005, 10.002), off(111.2).goal(STEP_M, false)),
                (Fix(60.005, 10.0), on(5.0 * STEP_M, 5.0 * STEP_M).goal(STEP_M, false)),
                (
                    Fix(60.0041, 10.0),
                    on(4.1 * STEP_M, 5.9 * STEP_M).reached(0.1 * STEP_M, false),
                ),
            ],
            walked: vec![(4.1 * STEP_M, 5.0 * STEP_M)],
        },
        Case {
            name: "a goal chosen where one stands is not reached before one has left it",
            segments: vec![meridian(10)],
            steps: vec![
                (Fix(60.005, 10.0), on(5.0 * STEP_M, 5.0 * STEP_M)),
                (
                    Press(60.0051, 10.0),
                    on(5.0 * STEP_M, 5.0 * STEP_M).goal(0.1 * STEP_M, true),
                ),
                (Fix(60.0051, 10.0), on(5.1 * STEP_M, 4.9 * STEP_M).goal(0.0, true)),
                (
                    Fix(60.006, 10.0),
                    on(6.0 * STEP_M, 4.0 * STEP_M).goal(0.9 * STEP_M, false),
                ),
                (
                    Fix(60.0052, 10.0),
                    on(5.2 * STEP_M, 4.8 * STEP_M).reached(0.1 * STEP_M, false),
                ),
            ],
            walked: vec![(5.0 * STEP_M, 6.0 * STEP_M)],
        },
        Case {
            name: "at home on a loop either way is a whole round, and coming home reaches it",
            segments: vec![square()],
            steps: vec![
                (Fix(60.0, 10.0), on(ROUND_M, ROUND_M)),
                (Aim(Some(Goal::End)), on(ROUND_M, ROUND_M).goal(ROUND_M, true)),
                (
                    Fix(60.002, 10.0),
                    on(222.4, ROUND_M - 222.4).goal(ROUND_M - 222.4, true),
                ),
                (
                    Fix(60.004, 10.0),
                    on(444.8, ROUND_M - 444.8).goal(ROUND_M - 444.8, true),
                ),
                (
                    Fix(60.004, 10.004),
                    on(667.1, ROUND_M - 667.1).goal(ROUND_M - 667.1, true),
                ),
                (
                    Fix(60.004, 10.008),
                    on(889.5, ROUND_M - 889.5).goal(ROUND_M - 889.5, true),
                ),
                (Fix(60.002, 10.008), on(1_111.9, 667.2).goal(667.2, true)),
                (Fix(60.0, 10.008), on(1_334.3, 444.8).goal(444.8, true)),
                (Fix(60.0, 10.004), on(1_556.7, 222.4).goal(222.4, true)),
                (Fix(60.0, 10.001), on(1_723.5, 55.6).goal(55.6, true)),
                (Fix(60.0, 10.0002), on(ROUND_M, ROUND_M).reached(11.1, true)),
            ],
            walked: vec![(0.0, 1_768.0)],
        },
        Case {
            name: "a place on a loop is the shorter way round",
            segments: vec![square()],
            steps: vec![
                (Fix(60.002, 10.0), on(222.4, ROUND_M - 222.4)),
                // On the last leg, 222.4 m before the end: back over the start.
                (Press(60.0, 10.004), on(222.4, ROUND_M - 222.4).goal(444.8, false)),
                (Press(60.004, 10.004), on(222.4, ROUND_M - 222.4).goal(444.7, true)),
            ],
            walked: vec![],
        },
        Case {
            name: "over the start of a loop what is walked is its end and its beginning",
            segments: vec![square()],
            steps: vec![
                (Fix(60.0, 10.002), off(0.0)),
                (Fix(60.0, 10.001), off(0.0)),
                (Fix(60.0005, 10.0), off(0.0)),
                (Fix(60.0015, 10.0), off(0.0)),
                (Fix(60.0025, 10.0), off(0.0)),
            ],
            walked: vec![(0.0, 278.0), (1_667.9, ROUND_M)],
        },
        Case {
            name: "a break in the line is not walked over",
            segments: vec![vec![[60.0, 10.0], [60.002, 10.0]], vec![[60.05, 10.0], [60.052, 10.0]]],
            steps: vec![
                (Fix(60.0005, 10.0), on(0.5 * STEP_M, 3.5 * STEP_M)),
                (Fix(60.0015, 10.0), on(1.5 * STEP_M, 2.5 * STEP_M)),
            ],
            walked: vec![(0.5 * STEP_M, 1.5 * STEP_M)],
        },
    ]
}

fn guide(segments: &[Vec<[f64; 2]>]) -> Guide {
    let places: Vec<RoutePoint> = segments
        .iter()
        .flat_map(|segment| {
            segment.iter().enumerate().map(|(i, at)| RoutePoint {
                lat: at[0],
                lon: at[1],
                new_segment: i == 0,
            })
        })
        .collect();
    Guide::new(Route::new(&places).expect("a line with a length"))
}

fn walk(case: &Case) -> (Vec<Option<Told>>, Guide) {
    let mut guide = guide(&case.segments);
    let told = case
        .steps
        .iter()
        .map(|(step, _)| match *step {
            Fix(lat, lon) => guide.fix(lat, lon),
            Aim(goal) => guide.aim(goal),
            Press(lat, lon) => {
                let goal = guide.goal_near(lat, lon);
                guide.aim(goal)
            }
        })
        .collect();
    (told, guide)
}

#[track_caller]
fn close(got: f64, wanted: f64, what: &str) {
    assert!(
        wanted.is_nan() || (got - wanted).abs() < 0.6,
        "{what}: {got}, not {wanted}"
    );
}

#[test]
fn every_step_says_what_the_ground_does() {
    for case in cases() {
        let (told, guide) = walk(&case);
        for (i, (told, (step, says))) in told.iter().zip(&case.steps).enumerate() {
            let at = format!("{}, step {i}", case.name);
            let Some(told) = told else {
                assert!(says.away.is_nan(), "{at}: nothing was said");
                continue;
            };
            close(told.nearest.away_m, says.away, &format!("{at}, away"));
            // The arrow points to this place, so it must be as far away as is said.
            if let Fix(lat, lon) = *step {
                let there = turlink_core::distance_between((lat, lon), (told.nearest.lat, told.nearest.lon));
                close(there, told.nearest.away_m, &format!("{at}, the nearest place"));
            }
            close(told.to_start_m, says.to_start, &format!("{at}, to the start"));
            close(told.to_end_m, says.to_end, &format!("{at}, to the end"));
            match (told.goal, says.goal) {
                (None, None) => {}
                (Some(goal), Some((left, forwards, reached))) => {
                    close(goal.left_m, left, &format!("{at}, to the goal"));
                    assert_eq!((goal.forwards, goal.reached), (forwards, reached), "{at}");
                }
                (got, wanted) => panic!("{at}: {got:?}, not {wanted:?}"),
            }
        }
        let walked = guide.walked();
        assert_eq!(walked.len(), case.walked.len(), "{}: {walked:?}", case.name);
        for (got, wanted) in walked.iter().zip(&case.walked) {
            close(got.0, wanted.0, &format!("{}, walked from", case.name));
            close(got.1, wanted.1, &format!("{}, walked to", case.name));
        }
    }
}

#[test]
fn the_nearest_point_is_on_the_whole_route_and_is_a_place() {
    // A hairpin: the walker leaves its first leg and is soon nearer its last, a long way on along it.
    let line = vec![[60.0, 10.0], [60.03, 10.0], [60.03, 10.01], [60.0, 10.01]];
    let mut guide = guide(&[line]);
    guide.fix(60.01, 10.0);
    guide.fix(60.01, 10.003);
    let told = guide.fix(60.01, 10.007).expect("a fix");
    close(told.nearest.away_m, 166.8, "to the last leg");
    assert!((told.nearest.lat - 60.01).abs() < 1e-6 && (told.nearest.lon - 10.01).abs() < 1e-9);
}

/// What each distance from the route says, in degrees east of the meridian: `f` off it, `s` strayed, `r` returned, `.` on it.
fn sides(east: &[f64]) -> String {
    let mut guide = guide(&[meridian(10)]);
    east.iter()
        .map(|east| {
            let told = guide.fix(60.005, 10.0 + east).expect("a fix");
            match (told.off, told.strayed, told.returned) {
                (true, true, false) => 's',
                (false, false, true) => 'r',
                (true, false, false) => 'f',
                (false, false, false) => '.',
                other => panic!("{other:?}"),
            }
        })
        .collect()
}

#[test]
fn one_fix_neither_strays_nor_returns_and_whoever_has_not_come_has_not_strayed() {
    // 0.0006 is 33 m, 0.0008 is 44 m and 0.0012 is 67 m.
    assert_eq!(sides(&[0.0, 0.0012, 0.0, 0.0012, 0.0012, 0.0012]), "....sf");
    assert_eq!(sides(&[0.0, 0.0012, 0.0012, 0.0006, 0.0008, 0.0006, 0.0006]), "..sfffr");
    assert_eq!(sides(&[0.0, 0.0012, 0.0012, 0.0, 0.0, 0.0012, 0.0012]), "..sfr.s");
    // On the way to it, and there: nothing has happened yet.
    assert_eq!(sides(&[0.02, 0.01, 0.0, 0.0, 0.0012, 0.0012]), "fff..s");
}

#[test]
fn a_position_that_is_no_number_says_again_what_was_said() {
    let mut guide = guide(&[meridian(10)]);
    assert!(guide.fix(f64::NAN, 10.0).is_none());
    let first = guide.fix(60.004, 10.0).expect("a fix");
    assert_eq!(guide.fix(60.0, f64::INFINITY), Some(first));
    assert!(guide.goal_near(f64::NAN, 10.0).is_none());
}

#[test]
fn standing_still_with_noise_walks_no_more_than_the_noise() {
    let mut guide = guide(&[meridian(10)]);
    for i in 0..400_i32 {
        let noise = f64::from(i * 7 % 11 - 5) * 0.000_01;
        guide.fix(60.005 + noise, 10.0 + noise);
    }
    let walked = guide.walked();
    assert!(walked.len() == 1 && walked[0].1 - walked[0].0 < 15.0, "{walked:?}");
}

/// Whole routes, walked either way with the noise of a position, some 12 m a fix: a winding line, a loop and an
/// out-and-back. What is walked is all of it, but for what the ends lose to the noise, and half of it when half was
/// walked.
#[test]
fn whole_routes_are_walked_whole_either_way() {
    let winding: Vec<[f64; 2]> = (0..400)
        .map(|i| {
            let t = f64::from(i);
            [60.0 + t * 0.000_08, 10.0 + (t / 23.0).sin() * 0.003]
        })
        .collect();
    let round: Vec<[f64; 2]> = (0..=360)
        .map(|i| {
            let turn = f64::from(i).to_radians();
            [60.0 + turn.sin() * 0.006, 10.0 - turn.cos() * 0.012]
        })
        .collect();
    for (name, line) in [
        ("winding", winding),
        ("round", round),
        ("out and back", out_and_back(12)),
    ] {
        for (way, share) in [(1.0, 1.0), (-1.0, 1.0), (1.0, 0.5), (-1.0, 0.5)] {
            // The places every 12 m along it, by the straight legs between its points.
            let mut places: Vec<[f64; 2]> = Vec::new();
            for leg in line.windows(2) {
                let (north, east) = ((leg[1][0] - leg[0][0]) * 111_195.0, (leg[1][1] - leg[0][1]) * 55_597.0);
                let steps = (north.hypot(east) / 12.0).ceil();
                places.extend((0..steps as u32).map(|i| {
                    let part = f64::from(i) / steps;
                    [
                        leg[0][0] + part * (leg[1][0] - leg[0][0]),
                        leg[0][1] + part * (leg[1][1] - leg[0][1]),
                    ]
                }));
            }
            places.extend(line.last());
            if way < 0.0 {
                places.reverse();
            }
            let mut guide = guide(std::slice::from_ref(&line));
            for (i, place) in places[..(places.len() as f64 * share) as usize].iter().enumerate() {
                let t = i as f64;
                guide.fix(
                    place[0] + (t * 0.9).sin() * 0.000_06,
                    place[1] + (t * 1.3).cos() * 0.000_12,
                );
            }
            let walked: f64 = guide.walked().iter().map(|(from, to)| to - from).sum();
            let part = walked / guide.length_m();
            // An out-and-back walked backwards from its end is the same ground, and the follower takes it for the way out.
            assert!(
                (part - share).abs() < 0.04,
                "{name}, {way} x {share}: {part}, {:?}",
                guide.walked()
            );
        }
    }
}

/// Key by key, as in `tests/follow.rs`: the file is compared byte for byte.
fn json_of_cases() -> String {
    let number = |value: f64| serde_json::to_string(&((value * 1_000.0).round() / 1_000.0)).expect("a number");
    let place = |lat: f64, lon: f64| serde_json::to_string(&[lat, lon]).expect("two numbers");
    let table = cases();
    let mut text = String::from("{\n  \"guide\": [\n");
    for (i, case) in table.iter().enumerate() {
        let (told, guide) = walk(case);
        let steps: Vec<String> = case
            .steps
            .iter()
            .zip(&told)
            .map(|((step, _), told)| {
                let does = match *step {
                    Fix(lat, lon) => format!("\"fix\":{}", place(lat, lon)),
                    Press(lat, lon) => format!("\"press\":{}", place(lat, lon)),
                    Aim(None) => "\"aim\":\"none\"".to_owned(),
                    Aim(Some(Goal::Start)) => "\"aim\":\"start\"".to_owned(),
                    Aim(Some(_)) => "\"aim\":\"end\"".to_owned(),
                };
                let says = told.map_or("null".to_owned(), |told| {
                    let goal = told.goal.map_or("null".to_owned(), |goal| {
                        format!(
                            "{{\"left_m\":{},\"at_m\":{},\"forwards\":{},\"reached\":{}}}",
                            number(goal.left_m),
                            number(goal.at_m),
                            goal.forwards,
                            goal.reached
                        )
                    });
                    format!(
                        "{{\"off\":{},\"strayed\":{},\"returned\":{},\"away_m\":{},\"nearest\":[{:.7},{:.7}],\"to_start_m\":{},\"to_end_m\":{},\"goal\":{goal}}}",
                        told.off,
                        told.strayed,
                        told.returned,
                        number(told.nearest.away_m),
                        told.nearest.lat,
                        told.nearest.lon,
                        number(told.to_start_m),
                        number(told.to_end_m),
                    )
                });
                format!("{{{does},\"says\":{says}}}")
            })
            .collect();
        let walked: Vec<String> = guide
            .walked()
            .iter()
            .map(|(from, to)| format!("[{},{}]", number(*from), number(*to)))
            .collect();
        text.push_str(&format!(
            "    {{\"name\":{},\"segments\":{},\"closed\":{},\"steps\":[\n      {}\n    ],\"walked\":[{}]}}{}\n",
            serde_json::to_string(case.name).expect("a text"),
            serde_json::to_string(&case.segments).expect("lists of places"),
            guide.closed(),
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
    let file = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/cases/guide.json");
    if let Err(problem) = write_or_check(&file, &json_of_cases()) {
        panic!("{problem}");
    }
}
