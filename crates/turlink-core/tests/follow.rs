//! Following a route: the cases the web and the app prove their follow rules against.
//!
//! `docs/map-screen.md` (R27) says the numbers of following are the core's. This file
//!
//!   * holds the cases (a walk to the end, one stray fix, a stray and a return, a loop, an out-and-back, a break in
//!     the recording, a shortcut) as routes and fixes, with the events each fix must give written by hand;
//!   * checks the distance left, the distance to the route and the along-the-route distance against what the geometry says
//!     (a meridian, where a step of 0.001 degree is 111.195 m, and the east offsets below are known metres);
//!   * writes `tests/cases/follow.json`, which the web's unit test (through the WebAssembly) and the Android port read. The file
//!     is written when it is missing and **never rewritten**: a file that differs from what the code computes fails the test.
//!     Delete it and run again to accept a change, then copy it to the Android app.
//!
//! The ground: every route lies on the meridian 10 E from 60 N, where 0.001 degree of latitude is 111.195 m and 0.0001 degree of
//! longitude is 5.56 m, so the fixes' east offsets are `east` degrees of longitude: 0.0006 is 33.4 m, 0.0008 is 44.5 m and 0.0012
//! is 66.7 m.

mod support;

use std::path::PathBuf;
use support::write_or_check;
use turlink_core::follow::{Follower, Route, RoutePoint};

/// Metres in 0.001 degree of latitude.
const STEP_M: f64 = 111.195;

/// What a fix must say, besides the numbers: the flags that are true (every other is false).
type Flags = &'static [&'static str];

const FLAG_NAMES: [&str; 5] = ["off_route", "went_off", "back_on", "arrived", "just_arrived"];

struct Case {
    name: &'static str,
    /// The route's segments as `[lat, lon]` places.
    segments: Vec<Vec<[f64; 2]>>,
    /// The walk's fixes and what each must give.
    fixes: Vec<([f64; 2], Flags)>,
}

/// A segment up the meridian from 60 N, `legs` legs of 0.001 degree.
fn meridian(legs: usize) -> Vec<[f64; 2]> {
    (0..=legs).map(|i| [60.0 + i as f64 * 0.001, 10.0]).collect()
}

fn cases() -> Vec<Case> {
    // The square loop: 0.002 degree north, 0.004 east, back, ending where it began.
    let square = vec![
        [60.0, 10.0],
        [60.002, 10.0],
        [60.002, 10.004],
        [60.0, 10.004],
        [60.0, 10.0],
    ];
    // Up 9 legs and back down the same line.
    let mut there_and_back = meridian(9);
    there_and_back.extend((0..9).rev().map(|i| [60.0 + i as f64 * 0.001, 10.0]));
    vec![
        Case {
            name: "walking the line to the end arrives once",
            segments: vec![meridian(10)],
            fixes: vec![
                ([60.0, 10.0], &[]),
                ([60.003, 10.0], &[]),
                ([60.006, 10.0], &[]),
                // 55 m from the end and past 90 %: not within 30 m yet.
                ([60.0095, 10.0], &[]),
                ([60.0098, 10.0], &["arrived", "just_arrived"]),
                ([60.010, 10.0], &["arrived"]),
            ],
        },
        Case {
            name: "one fix beyond 50 m is not a stray",
            segments: vec![meridian(10)],
            fixes: vec![
                ([60.001, 10.0], &[]),
                ([60.002, 10.0012], &[]),
                ([60.003, 10.0], &[]),
                ([60.004, 10.0012], &[]),
                ([60.005, 10.0], &[]),
            ],
        },
        Case {
            name: "two fixes beyond 50 m in a row go off the route once; two within 40 m come back; it arms again",
            segments: vec![meridian(10)],
            fixes: vec![
                ([60.001, 10.0], &[]),
                ([60.005, 10.0012], &[]),
                ([60.006, 10.0012], &["off_route", "went_off"]),
                ([60.007, 10.0012], &["off_route"]),
                // 44.5 m: neither far nor near, and the count of near fixes starts again.
                ([60.0075, 10.0008], &["off_route"]),
                ([60.008, 10.0006], &["off_route"]),
                ([60.008, 10.0006], &["back_on"]),
                ([60.0085, 10.0012], &[]),
                ([60.0085, 10.0012], &["off_route", "went_off"]),
            ],
        },
        Case {
            name: "a loop does not arrive at its start",
            segments: vec![square],
            fixes: vec![
                ([60.0, 10.0], &[]),
                ([60.002, 10.002], &[]),
                ([60.0, 10.004], &[]),
                // 80 m from the end, past 90 %.
                ([60.0, 10.0012], &[]),
                ([60.0, 10.0001], &["arrived", "just_arrived"]),
                ([60.0, 10.0], &["arrived"]),
            ],
        },
        Case {
            name: "an out-and-back is walked back on its second pass, not its first",
            segments: vec![there_and_back],
            fixes: vec![
                ([60.004, 10.0], &[]),
                ([60.008, 10.0], &[]),
                ([60.009, 10.0], &[]),
                // The distance left grows from the turn: 890 m, not the 1112 m the first pass would give.
                ([60.008, 10.0], &[]),
                ([60.004, 10.0], &[]),
            ],
        },
        Case {
            name: "a break in the recording is not walked: it adds no length",
            segments: vec![vec![[60.0, 10.0], [60.002, 10.0]], vec![[60.05, 10.0], [60.052, 10.0]]],
            fixes: vec![
                ([60.0015, 10.0], &[]),
                ([60.0501, 10.0], &[]),
                ([60.0519, 10.0], &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "a shortcut beyond the first look is found on the whole route",
            segments: vec![meridian(40)],
            fixes: vec![([60.0, 10.0], &[]), ([60.035, 10.0], &[])],
        },
        // The cases below are the ones a few metres of GPS noise decide: where the two passes of a route lie on each other, the
        // pass the walker is ON is the one whose place along the route is nearest where they were, not the one that is ahead.
        Case {
            name: "a step back of two metres on an out-and-back stays on the pass being walked",
            segments: vec![out_and_back(4)],
            fixes: vec![
                (up(0.0), &[]),
                (up(10.0), &[]),
                (up(20.0), &[]),
                // Not the way back, 871.6 m along, with the end 18 m away: that is "arrived" at the start.
                (up(18.0), &[]),
                (up(22.0), &[]),
            ],
        },
        Case {
            name: "standing still on an out-and-back keeps the pass",
            segments: vec![out_and_back(4)],
            fixes: vec![
                (up(0.0), &[]),
                (up(20.0), &[]),
                (up(20.0), &[]),
                (up(20.0), &[]),
                (up(20.0), &[]),
            ],
        },
        Case {
            name: "the start of a loop is not its end, stepping back a few metres from it",
            segments: vec![vec![
                [60.0, 10.0],
                [60.002, 10.0],
                [60.002, 10.004],
                [60.0, 10.004],
                [60.0, 10.0],
            ]],
            fixes: vec![(up(4.0), &[]), (up(2.0), &[]), (up(0.0), &[]), (up(6.0), &[])],
        },
        Case {
            name: "a step back of three metres 300 m before the turn of a 4.4 km out-and-back stays on the way out",
            segments: vec![out_and_back(20)],
            fixes: vec![
                (up(1890.0), &[]),
                (up(1920.0), &[]),
                (up(1917.0), &[]),
                (up(1950.0), &[]),
            ],
        },
        // A loop's last leg runs beside its first where it begins: ten metres to that side (0.00018 degree east) the last leg is
        // the nearer one, and it is not where a walker who has just come is.
        Case {
            name: "a loop has not arrived at its start when the first fix lies on its last leg",
            segments: vec![square_loop(0.002)],
            fixes: vec![
                ([60.0, 10.00018], &[]),
                ([60.0005, 10.0], &[]),
                ([60.002, 10.002], &[]),
                ([60.0, 10.004], &[]),
                // 66.7 m from the end, past 90 %.
                ([60.0, 10.0012], &[]),
                ([60.0, 10.0001], &["arrived", "just_arrived"]),
                ([60.0, 10.0], &["arrived"]),
            ],
        },
        Case {
            name: "a loop of 267 m has not arrived at its start either, for a walker who came to it from 222 m away",
            segments: vec![square_loop(0.0006)],
            fixes: vec![
                // One fix off the route: far from the start, but not a walk that has begun.
                ([60.0, 9.996], &[]),
                ([60.0, 10.00018], &[]),
                ([60.0003, 10.0], &[]),
                // 74.6 m from the start, more than a quarter of the loop: it has been left.
                ([60.0006, 10.0006], &[]),
                ([60.0, 10.0012], &[]),
                ([60.0, 10.0006], &[]),
                ([60.0, 10.0001], &["arrived", "just_arrived"]),
            ],
        },
        // Where on the line somebody is follows from the walk, and not from the nearest point alone.
        Case {
            name: "whoever turns 3 m before the end of the way out is on the way home, and arrives",
            segments: vec![out_and_back(9)],
            fixes: vec![
                (up(0.0), &[]),
                (up(500.0), &[]),
                (up(9.0 * 111.195 - 3.0), &[]),
                (up(9.0 * 111.195 - 25.0), &[]),
                (up(9.0 * 111.195 - 50.0), &[]),
                (up(700.0), &[]),
                (up(450.0), &[]),
                (up(200.0), &[]),
                (up(35.0), &[]),
                (up(10.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "whoever goes back for a glove is on the way out again, and then on the way home",
            segments: vec![out_and_back(9)],
            fixes: vec![
                (up(0.0), &[]),
                (up(500.0), &[]),
                (up(1000.0), &[]),
                (up(700.0), &[]),
                (up(600.0), &[]),
                // Uphill again: 1,300 m are left and not 700.
                (up(700.0), &[]),
                (up(620.0), &[]),
                (up(300.0), &[]),
                (up(0.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "one bad fix by the last leg of a loop does not make its start its end",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![
                (spot(2.0, 0.0), &[]),
                (spot(1.0, 2.0), &[]),
                (spot(30.0, 210.0), &[]),
                (spot(2.0, 1.0), &[]),
                (spot(300.0, 0.0), &[]),
                (spot(500.0, 300.0), &[]),
                (spot(200.0, 500.0), &[]),
                (spot(0.0, 200.0), &[]),
                (spot(0.0, 10.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "a loop that was first seen from another side of it is not arrived at as it begins",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![(spot(480.0, 250.0), &[]), (spot(2.0, 1.0), &[]), (spot(60.0, 0.0), &[])],
        },
        Case {
            name: "700 m the wrong way round a loop and back to its start is no walk of it",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![
                (spot(0.0, 5.0), &[]),
                (spot(0.0, 120.0), &[]),
                (spot(0.0, 400.0), &[]),
                (spot(200.0, 500.0), &[]),
                (spot(0.0, 400.0), &[]),
                (spot(0.0, 120.0), &[]),
                (spot(0.0, 5.0), &[]),
            ],
        },
        Case {
            name: "the road home from 70 % of a loop is not the rest of it, though it comes to its end",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(500.0, 0.0), &[]),
                (spot(500.0, 500.0), &[]),
                (spot(100.0, 500.0), &[]),
                (spot(100.0, 400.0), &[]),
                (spot(100.0, 200.0), &["off_route", "went_off"]),
                (spot(100.0, 100.0), &["off_route"]),
                (spot(5.0, 5.0), &["off_route"]),
                (spot(5.0, 5.0), &["back_on"]),
            ],
        },
        Case {
            name: "at a crossing the walker stays on the pass they are on, though the last leg is nearer",
            // 1,200 m to the west and then 800 m to the east, both from the same place.
            segments: vec![rounds(&[(300.0, -1.0), (200.0, 1.0)])],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(300.0, -100.0), &[]),
                (spot(100.0, -300.0), &[]),
                (spot(0.0, -40.0), &[]),
                // 10 m from the leg they come along and from the next one, and 2 m from the last one of all.
                (spot(-2.0, 10.0), &[]),
                (spot(-60.0, 8.0), &[]),
                (spot(-200.0, 100.0), &[]),
                (spot(-100.0, 200.0), &[]),
                (spot(0.0, 40.0), &[]),
                (spot(0.0, 10.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "the start is not arrived at with a last small round of 200 m left",
            segments: vec![rounds(&[(550.0, -1.0), (50.0, 1.0)])],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(550.0, 0.0), &[]),
                (spot(550.0, -550.0), &[]),
                (spot(0.0, -550.0), &[]),
                (spot(0.0, -100.0), &[]),
                // 2,200 of 2,400 m: past 90 %.
                (spot(0.0, 0.0), &[]),
                (spot(-50.0, 25.0), &[]),
                (spot(-25.0, 50.0), &[]),
                (spot(0.0, 10.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "after a jump along the line nobody arrives before 50 m of it are walked",
            // Out, 60 m over and back: the end lies 60 m beside the start, so the route is not closed.
            segments: vec![vec![
                spot(0.0, 0.0),
                spot(500.0, 0.0),
                spot(500.0, 60.0),
                spot(0.0, 60.0),
            ]],
            fixes: vec![
                (spot(40.0, 0.0), &[]),
                // Straight over to the last leg, 960 m further along than 60 m of walking can bring anybody.
                (spot(40.0, 60.0), &[]),
                (spot(20.0, 60.0), &[]),
                (spot(5.0, 60.0), &[]),
                (spot(0.0, 60.0), &[]),
            ],
        },
        Case {
            name: "two positions nearer the way back do not carry a walk on the way out over to it",
            segments: vec![vec![
                spot(0.0, 0.0),
                spot(500.0, 0.0),
                spot(500.0, 56.0),
                spot(0.0, 56.0),
            ]],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(200.0, 0.0), &[]),
                (spot(210.0, 45.0), &[]),
                // As near the way out as the way back, and then on it.
                (spot(220.0, 29.0), &[]),
                (spot(240.0, 5.0), &[]),
                (spot(400.0, 0.0), &[]),
            ],
        },
        // Only what was seen walked counts, and nothing is decided on one position.
        Case {
            name: "whoever leaves the way out for a hut 45 m beside it and turns there is on the way home, and arrives",
            segments: vec![out_and_back(9)],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(500.0, 0.0), &[]),
                (spot(900.0, 0.0), &[]),
                (spot(940.0, 45.0), &[]),
                (spot(880.0, 0.0), &[]),
                (spot(700.0, 0.0), &[]),
                (spot(300.0, 0.0), &[]),
                (spot(0.0, 0.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "one wrong position far out does not make the start of an out-and-back its end",
            segments: vec![out_and_back(9)],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(600.0, 0.0), &[]),
                (spot(0.0, 0.0), &[]),
                (spot(5.0, 0.0), &[]),
                (spot(100.0, 0.0), &[]),
            ],
        },
        Case {
            name: "two wrong positions in a row, by the end, are taken back by the next one",
            segments: vec![out_and_back(9)],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(300.0, 0.0), &[]),
                (spot(600.0, 0.0), &[]),
                (spot(620.0, 0.0), &[]),
                (spot(200.0, 0.0), &[]),
                (spot(190.0, 10.0), &[]),
                (spot(640.0, 0.0), &[]),
                (spot(700.0, 0.0), &[]),
            ],
        },
        Case {
            name: "across a loop to its start, with positions far apart, is no walk of it",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![
                (spot(250.0, 480.0), &[]),
                (spot(48.0, 92.0), &[]),
                (spot(10.0, 19.0), &[]),
                (spot(1.0, 2.0), &[]),
                (spot(0.0, 0.0), &[]),
            ],
        },
        Case {
            name: "across a loop to its start, with positions close to one another, is no walk of it either",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![
                (spot(250.0, 480.0), &[]),
                (spot(200.0, 384.0), &[]),
                (spot(150.0, 288.0), &["off_route", "went_off"]),
                (spot(100.0, 192.0), &["off_route"]),
                (spot(48.0, 92.0), &["off_route"]),
                (spot(25.0, 48.0), &["off_route"]),
                // 10 m from the last leg, and 25 m the position before it.
                (spot(10.0, 19.0), &["back_on"]),
                (spot(0.0, 0.0), &[]),
            ],
        },
        Case {
            name: "a leap to where the walk has been does not count against it: the whole loop after it is walked",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(20.0, 0.0), &[]),
                (spot(-30.0, 170.0), &[]),
                (spot(-23.0, 175.0), &[]),
                (spot(500.0, 226.0), &[]),
                (spot(500.0, 400.0), &[]),
                (spot(400.0, 500.0), &[]),
                (spot(100.0, 500.0), &[]),
                (spot(0.0, 300.0), &[]),
                (spot(0.0, 100.0), &[]),
                (spot(0.0, 0.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "whoever cuts the last bend has arrived when they have been at the end for some positions",
            segments: vec![vec![
                spot(0.0, 0.0),
                spot(4_000.0, 0.0),
                spot(4_000.0, 150.0),
                spot(4_040.0, 150.0),
                spot(4_040.0, 0.0),
            ]],
            fixes: vec![
                (spot(3_900.0, 0.0), &[]),
                (spot(3_950.0, 0.0), &[]),
                (spot(4_000.0, 0.0), &[]),
                // 300 m of the line further on than anybody walks in 40 m: it may be a wrong position, and the next one too.
                (spot(4_040.0, 0.0), &[]),
                (spot(4_041.0, 0.0), &[]),
                (spot(4_060.0, 5.0), &["arrived", "just_arrived"]),
                (spot(4_040.0, 0.0), &["arrived"]),
            ],
        },
        Case {
            name: "one wrong position at the end of the route is no arrival",
            segments: vec![meridian(10)],
            fixes: vec![
                (up(950.0), &[]),
                (up(970.0), &[]),
                (up(990.0), &[]),
                (up(1_100.0), &[]),
                (up(1_010.0), &[]),
                (up(1_050.0), &[]),
                (up(1_100.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "two wrong positions on the other side of a lap do not lose count of the laps",
            segments: vec![laps(2)],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(300.0, 0.0), &[]),
                (spot(500.0, 160.0), &[]),
                (spot(500.0, 180.0), &[]),
                (spot(500.0, 200.0), &[]),
                (spot(0.0, 250.0), &[]),
                (spot(0.0, 240.0), &[]),
                (spot(500.0, 240.0), &[]),
                (spot(500.0, 260.0), &[]),
            ],
        },
        Case {
            name: "whoever comes to a loop along its last leg, and then walks the whole of it, arrives once",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![
                (spot(0.0, 150.0), &[]),
                (spot(0.0, 110.0), &[]),
                (spot(0.0, 70.0), &[]),
                (spot(0.0, 20.0), &[]),
                (spot(0.0, 0.0), &[]),
                (spot(300.0, 0.0), &[]),
                (spot(500.0, 300.0), &[]),
                (spot(200.0, 500.0), &[]),
                (spot(0.0, 200.0), &[]),
                (spot(0.0, 10.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "on and off the route again by the end of a loop is no walk of the last of it",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(500.0, 0.0), &[]),
                (spot(500.0, 500.0), &[]),
                (spot(100.0, 500.0), &[]),
                (spot(-90.0, 500.0), &[]),
                (spot(-90.0, 200.0), &["off_route", "went_off"]),
                (spot(-90.0, -30.0), &["off_route"]),
                (spot(-34.0, -34.0), &["off_route"]),
                (spot(-40.0, -40.0), &["off_route"]),
                (spot(-38.0, -38.0), &["off_route"]),
                (spot(-30.0, -30.0), &["off_route"]),
                (spot(-15.0, -15.0), &["off_route"]),
                (spot(-5.0, -5.0), &["back_on"]),
                (spot(0.0, 0.0), &[]),
            ],
        },
        Case {
            name: "of two laps the first is not the last, and after a walk to the side on it the second is still to come",
            segments: vec![laps(2)],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(200.0, 0.0), &[]),
                (spot(200.0, -60.0), &[]),
                (spot(200.0, -90.0), &["off_route", "went_off"]),
                (spot(210.0, -20.0), &["off_route"]),
                (spot(300.0, 0.0), &["back_on"]),
                (spot(500.0, 200.0), &[]),
                (spot(300.0, 500.0), &[]),
                (spot(0.0, 400.0), &[]),
                (spot(0.0, 100.0), &[]),
                (spot(0.0, 0.0), &[]),
                (spot(200.0, 0.0), &[]),
                (spot(500.0, 100.0), &[]),
                (spot(500.0, 400.0), &[]),
                (spot(200.0, 500.0), &[]),
                (spot(0.0, 300.0), &[]),
                (spot(0.0, 0.0), &["arrived", "just_arrived"]),
            ],
        },
        // The walks below were found by reviews to be told wrong, each by a rule that picked one place at every position.
        Case {
            name: "back to the car round the acute start of a loop is no arrival",
            segments: vec![places(&POINTED)],
            fixes: quiet([
                seen(&POINTED, 0.0, 300.0, 25.0),
                seen(&POINTED, 275.0, 0.0, 25.0),
                vec![spot(1.0, 1.0); 4],
            ]),
        },
        Case {
            name: "at the car of an out-and-back that was recorded late nobody has arrived, but after the walk they have",
            segments: vec![places(&LATE)],
            fixes: and_then(
                quiet([
                    vec![spot(0.0, 0.0), spot(1.0, 0.0), spot(30.0, 0.0)],
                    seen(&LATE, 0.0, 1_880.0, 94.0),
                ]),
                &[
                    (spot(25.0, 0.0), &["arrived", "just_arrived"]),
                    (spot(0.0, 0.0), &["arrived"]),
                ],
            ),
        },
        Case {
            name: "a drive past the end of a route is no arrival",
            segments: vec![places(&LATE)],
            // 10 m beside the line, from 300 m before it to 300 m along it.
            fixes: (-12..=12)
                .map(|i| {
                    let flags: Flags = match i {
                        -11 => &["off_route", "went_off"],
                        -10..=-1 => &["off_route"],
                        0 => &["back_on"],
                        _ => &[],
                    };
                    (spot(f64::from(i) * 25.0, 10.0), flags)
                })
                .collect(),
        },
        Case {
            name: "one position 48 m ahead on the way out does not turn the walker, and a rest after it does not either",
            segments: vec![places(&OUT_AND_BACK)],
            fixes: quiet([
                seen(&OUT_AND_BACK, 0.0, 600.0, 40.0),
                vec![spot(648.0, 0.0), spot(601.0, 0.0), spot(604.0, 0.0)],
                vec![spot(604.0, 0.0); 12],
                seen(&OUT_AND_BACK, 640.0, 760.0, 40.0),
            ]),
        },
        Case {
            name: "a rest on the way out, with positions all round it, stays on the way out",
            segments: vec![places(&OUT_AND_BACK)],
            fixes: quiet([
                seen(&OUT_AND_BACK, 0.0, 600.0, 50.0),
                [
                    (612.0, 5.0),
                    (588.0, -9.0),
                    (621.0, 14.0),
                    (579.0, -3.0),
                    (606.0, 22.0),
                    (594.0, -17.0),
                    (625.0, 2.0),
                    (577.0, 8.0),
                    (601.0, -21.0),
                    (618.0, 11.0),
                    (584.0, -6.0),
                    (603.0, 3.0),
                    (623.0, -12.0),
                    (580.0, 16.0),
                    (599.0, 0.0),
                ]
                .map(|(north, east)| spot(north, east))
                .to_vec(),
                seen(&OUT_AND_BACK, 650.0, 750.0, 50.0),
            ]),
        },
        Case {
            name: "two rests 100 m off a loop do not undo what was walked of it: it is arrived at",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(200.0, 0.0), &[]),
                (spot(400.0, 0.0), &[]),
                (spot(400.0, -60.0), &[]),
                (spot(400.0, -100.0), &["off_route", "went_off"]),
                (spot(400.0, -100.0), &["off_route"]),
                (spot(400.0, -60.0), &["off_route"]),
                (spot(400.0, 0.0), &["off_route"]),
                (spot(500.0, 0.0), &["back_on"]),
                (spot(500.0, 200.0), &[]),
                (spot(500.0, 400.0), &[]),
                (spot(400.0, 500.0), &[]),
                (spot(200.0, 500.0), &[]),
                (spot(200.0, 560.0), &[]),
                (spot(200.0, 600.0), &["off_route", "went_off"]),
                (spot(200.0, 560.0), &["off_route"]),
                (spot(200.0, 500.0), &["off_route"]),
                (spot(0.0, 500.0), &["back_on"]),
                (spot(0.0, 300.0), &[]),
                (spot(0.0, 100.0), &[]),
                (spot(0.0, 0.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "whoever turns at a hut 100 m beside the way out is on the way home from it, and arrives",
            segments: vec![places(&OUT_AND_BACK)],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(160.0, 0.0), &[]),
                (spot(320.0, 0.0), &[]),
                (spot(480.0, 0.0), &[]),
                (spot(480.0, 60.0), &[]),
                (spot(480.0, 100.0), &["off_route", "went_off"]),
                (spot(480.0, 100.0), &["off_route"]),
                (spot(480.0, 60.0), &["off_route"]),
                (spot(480.0, 0.0), &["off_route"]),
                (spot(320.0, 0.0), &["back_on"]),
                (spot(160.0, 0.0), &[]),
                (spot(0.0, 0.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "switchbacks by the start of a loop are told in their order",
            segments: vec![places(&SWITCHBACKS)],
            fixes: quiet([seen(&SWITCHBACKS, 0.0, 700.0, 20.0)]),
        },
        Case {
            name: "a second wrong position, off the route, does not lose a lap",
            segments: vec![laps(2)],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(300.0, 0.0), &[]),
                (spot(500.0, 160.0), &[]),
                (spot(500.0, 180.0), &[]),
                (spot(500.0, 200.0), &[]),
                (spot(0.0, 200.0), &[]),
                (spot(0.0, 1_300.0), &[]),
                (spot(500.0, 240.0), &[]),
            ],
        },
        Case {
            name: "the ground covered off the route reaches over a bend: outside it, and down the other side",
            segments: vec![vec![
                spot(0.0, 0.0),
                spot(300.0, 0.0),
                spot(300.0, 60.0),
                spot(0.0, 60.0),
            ]],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(150.0, 0.0), &[]),
                (spot(280.0, 0.0), &[]),
                (spot(360.0, 0.0), &[]),
                (spot(370.0, 40.0), &["off_route", "went_off"]),
                (spot(290.0, 62.0), &["off_route"]),
                (spot(200.0, 60.0), &["back_on"]),
                (spot(100.0, 60.0), &[]),
                (spot(0.0, 60.0), &["arrived", "just_arrived"]),
            ],
        },
        // An arrival is no seal.
        Case {
            name: "whoever goes on for a second round after 100 m of it has not arrived after all, and arrives again",
            segments: vec![rounds(&[(100.0, 1.0)])],
            fixes: vec![
                (spot(0.0, 0.0), &[]),
                (spot(60.0, 0.0), &[]),
                (spot(100.0, 20.0), &[]),
                (spot(100.0, 80.0), &[]),
                (spot(60.0, 100.0), &[]),
                (spot(0.0, 100.0), &[]),
                (spot(0.0, 50.0), &[]),
                (spot(0.0, 5.0), &["arrived", "just_arrived"]),
                (spot(0.0, 0.0), &["arrived"]),
                (spot(30.0, 0.0), &["arrived"]),
                (spot(60.0, 0.0), &["arrived"]),
                (spot(90.0, 0.0), &["arrived"]),
                (spot(100.0, 30.0), &[]),
                (spot(100.0, 60.0), &[]),
                (spot(100.0, 95.0), &[]),
                (spot(50.0, 100.0), &[]),
                (spot(5.0, 100.0), &[]),
                (spot(0.0, 50.0), &[]),
                (spot(0.0, 5.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "staying at the end, leaving the route there and driving home do not take the arrival back",
            segments: vec![meridian(5)],
            fixes: vec![
                (up(0.0), &[]),
                (up(150.0), &[]),
                (up(300.0), &[]),
                (up(450.0), &[]),
                (up(550.0), &["arrived", "just_arrived"]),
                (up(552.0), &["arrived"]),
                (up(549.0), &["arrived"]),
                (spot(556.0, 60.0), &["arrived"]),
                (spot(500.0, 120.0), &["arrived", "off_route", "went_off"]),
                (spot(200.0, 300.0), &["arrived", "off_route"]),
                (spot(-600.0, 900.0), &["arrived", "off_route"]),
            ],
        },
        Case {
            name: "going home the way one came does not take the arrival back",
            segments: vec![meridian(5)],
            fixes: vec![
                (up(0.0), &[]),
                (up(150.0), &[]),
                (up(300.0), &[]),
                (up(450.0), &[]),
                (up(550.0), &["arrived", "just_arrived"]),
                (up(450.0), &["arrived"]),
                (up(300.0), &["arrived"]),
                (up(150.0), &["arrived"]),
                (up(0.0), &["arrived"]),
            ],
        },
        // What has to be seen walked.
        Case {
            name: "standing at the end of a route that was not walked is no arrival, nor is going back from there and up again",
            segments: vec![meridian(5)],
            fixes: vec![
                (up(550.0), &[]),
                (up(552.0), &[]),
                (up(500.0), &[]),
                (up(470.0), &[]),
                (up(440.0), &[]),
                (up(470.0), &[]),
                (up(500.0), &[]),
                (up(550.0), &[]),
            ],
        },
        Case {
            name: "whoever comes to a route 80 m before its end has arrived after walking them",
            segments: vec![meridian(5)],
            fixes: vec![
                (spot(476.0, -90.0), &[]),
                (spot(476.0, -40.0), &[]),
                (up(476.0), &[]),
                (up(500.0), &[]),
                (up(530.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "a route of 40 m is arrived at when nine tenths of it are walked",
            segments: vec![vec![up(0.0), up(40.0)]],
            fixes: vec![
                (up(0.0), &[]),
                (up(15.0), &[]),
                (up(30.0), &[]),
                (up(38.0), &["arrived", "just_arrived"]),
            ],
        },
        Case {
            name: "a loop walked the wrong way is told backwards, and is no arrival",
            segments: vec![rounds(&[(500.0, 1.0)])],
            fixes: quiet([(0..=20).map(|i| backwards_on_the_loop(f64::from(i) * 60.0)).collect()]),
        },
        Case {
            name: "ten rounds of 80 m, a position every 25 m: counted all the way, they are told apart and arrived at",
            segments: vec![places(&small_rounds())],
            fixes: and_then(
                quiet([seen(&small_rounds(), 0.0, 725.0, 25.0)]),
                // 22 m from the end, with 50 m left.
                &[
                    (on(&small_rounds(), 750.0), &["arrived", "just_arrived"]),
                    (on(&small_rounds(), 775.0), &["arrived"]),
                    (spot(0.0, 0.0), &["arrived"]),
                ],
            ),
        },
    ]
}

/// Metres north and east of 60 N 10 E.
type Corner = (f64, f64);

/// A loop of 2,000 m whose first leg and last meet at 50 degrees.
const POINTED: [Corner; 4] = [(0.0, 0.0), (703.0, 0.0), (451.9, 538.5), (0.0, 0.0)];
/// 1,000 m north and back, recorded from 60 m after the car.
const LATE: [Corner; 3] = [(60.0, 0.0), (1_000.0, 0.0), (0.0, 0.0)];
const OUT_AND_BACK: [Corner; 3] = [(0.0, 0.0), (1_000.0, 0.0), (0.0, 0.0)];
/// Four bends 25 m apart right after the start, and round.
const SWITCHBACKS: [Corner; 11] = [
    (0.0, 0.0),
    (25.0, 80.0),
    (50.0, 0.0),
    (75.0, 80.0),
    (100.0, 0.0),
    (125.0, 80.0),
    (400.0, 80.0),
    (400.0, -200.0),
    (200.0, -200.0),
    (0.0, -200.0),
    (0.0, 0.0),
];

fn small_rounds() -> Vec<Corner> {
    let mut corners = vec![(0.0, 0.0)];
    for _ in 0..10 {
        corners.extend([(20.0, 0.0), (20.0, 20.0), (0.0, 20.0), (0.0, 0.0)]);
    }
    corners
}

fn places(corners: &[Corner]) -> Vec<[f64; 2]> {
    corners.iter().map(|&(north, east)| spot(north, east)).collect()
}

/// The place so many metres along the line through `corners`.
fn on(corners: &[Corner], along: f64) -> [f64; 2] {
    let mut left = along;
    for leg in corners.windows(2) {
        let ((north, east), (to_north, to_east)) = (leg[0], leg[1]);
        let long = (to_north - north).hypot(to_east - east);
        if left <= long {
            let share = left / long;
            return spot(north + share * (to_north - north), east + share * (to_east - east));
        }
        left -= long;
    }
    let &(north, east) = corners.last().expect("a corner");
    spot(north, east)
}

/// The positions of somebody who walks from one place along the line to another, one every so many metres.
fn seen(corners: &[Corner], from: f64, to: f64, every: f64) -> Vec<[f64; 2]> {
    let steps = ((to - from).abs() / every).round() as usize;
    let towards = (to - from).signum();
    (0..=steps)
        .map(|step| on(corners, from + towards * step as f64 * every))
        .collect()
}

/// So many metres from the end of the loop of 2,000 m, walked against the way it was recorded.
fn backwards_on_the_loop(metres: f64) -> [f64; 2] {
    let round = [(0.0, 0.0), (500.0, 0.0), (500.0, 500.0), (0.0, 500.0), (0.0, 0.0)];
    on(&round, 2_000.0 - metres)
}

/// Positions at which nothing is said but how far is left.
fn quiet<const N: usize>(walks: [Vec<[f64; 2]>; N]) -> Vec<([f64; 2], Flags)> {
    walks.into_iter().flatten().map(|place| (place, &[] as Flags)).collect()
}

fn and_then(mut fixes: Vec<([f64; 2], Flags)>, more: &[([f64; 2], Flags)]) -> Vec<([f64; 2], Flags)> {
    fixes.extend_from_slice(more);
    fixes
}

/// A place so many metres north and east of 60 N 10 E.
fn spot(north: f64, east: f64) -> [f64; 2] {
    [
        60.0 + north / 111_195.0,
        10.0 + east / 111_195.0 / 60_f64.to_radians().cos(),
    ]
}

/// Square rounds from 60 N 10 E, each `(side, 1 to the east or -1 to the west)`: the first goes north first, the next south.
fn rounds(all: &[(f64, f64)]) -> Vec<[f64; 2]> {
    let mut line = vec![spot(0.0, 0.0)];
    for (i, (side, east)) in all.iter().enumerate() {
        let (north, across) = (if i % 2 == 0 { *side } else { -side }, side * east);
        line.extend([spot(north, 0.0), spot(north, across), spot(0.0, across), spot(0.0, 0.0)]);
    }
    line
}

/// So many rounds of 2,000 m, each the same way.
fn laps(times: usize) -> Vec<[f64; 2]> {
    let round = rounds(&[(500.0, 1.0)]);
    let again = (1..times).flat_map(|_| round[1..].to_vec());
    round.iter().copied().chain(again).collect()
}

/// A square loop from 60 N 10 E: `side` degrees north, as far east (twice the degrees at 60 N), and back to where it began.
fn square_loop(side: f64) -> Vec<[f64; 2]> {
    let (north, east) = (60.0 + side, 10.0 + 2.0 * side);
    vec![[60.0, 10.0], [north, 10.0], [north, east], [60.0, east], [60.0, 10.0]]
}

/// A place `metres` north of 60 N on the meridian 10 E (111,195 m to a degree, as the rest of this file has it).
fn up(metres: f64) -> [f64; 2] {
    [60.0 + metres / 111_195.0, 10.0]
}

/// Up the meridian `legs` legs of 0.001 degree and back down the very same line.
fn out_and_back(legs: usize) -> Vec<[f64; 2]> {
    let mut line = meridian(legs);
    line.extend((0..legs).rev().map(|i| [60.0 + i as f64 * 0.001, 10.0]));
    line
}

fn route_of(segments: &[Vec<[f64; 2]>]) -> Route {
    let points: Vec<RoutePoint> = segments
        .iter()
        .flat_map(|segment| {
            segment.iter().enumerate().map(|(i, place)| RoutePoint {
                lat: place[0],
                lon: place[1],
                new_segment: i == 0,
            })
        })
        .collect();
    Route::new(&points).expect("every case has a route")
}

/// One fix's answer as the cases file has it: the metres to a tenth, every flag.
struct Step {
    left_m: f64,
    offset_m: f64,
    flags: [bool; 5],
}

fn steps(case: &Case) -> Vec<Step> {
    let mut follower = Follower::new(route_of(&case.segments));
    case.fixes
        .iter()
        .map(|(place, _)| {
            let status = follower.fix(place[0], place[1]);
            Step {
                left_m: (status.left_m * 10.0).round() / 10.0,
                offset_m: (status.offset_m * 10.0).round() / 10.0,
                flags: [
                    status.off_route,
                    status.went_off,
                    status.back_on,
                    status.arrived,
                    status.just_arrived,
                ],
            }
        })
        .collect()
}

#[test]
fn every_fix_gives_the_events_the_case_says() {
    for case in cases() {
        for (i, (step, (_, wanted))) in steps(&case).iter().zip(&case.fixes).enumerate() {
            for (name, actual) in FLAG_NAMES.iter().zip(step.flags) {
                assert_eq!(actual, wanted.contains(name), "{} (fix {i}): {name}", case.name);
            }
        }
    }
}

/// `actual` is `expected` to within `tolerance` metres.
fn close(actual: f64, expected: f64, tolerance: f64, what: &str) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{what}: {actual} is not {expected}"
    );
}

#[test]
fn the_distance_left_is_the_routes_end_less_the_way_walked() {
    let case = &cases()[0];
    let walked = steps(case);
    // 10 legs; a fix 3 legs up has 7 left, and the numbers are rounded to a tenth of a metre.
    close(walked[0].left_m, 10.0 * STEP_M, 0.1, "at the start");
    close(walked[1].left_m, 7.0 * STEP_M, 0.1, "three legs up");
    close(walked[2].left_m, 4.0 * STEP_M, 0.1, "six legs up");
    close(walked[5].left_m, 0.0, 0.1, "at the end");
    assert!(walked.iter().all(|step| step.offset_m < 0.1), "all on the line");
}

#[test]
fn the_distance_to_the_route_is_in_metres_at_the_fixes_latitude() {
    let stray = steps(&cases()[2]);
    // 0.0012 degree of longitude at 60 N on the sphere: 66.7 m.
    close(stray[1].offset_m, 66.7, 0.1, "0.0012 east");
    close(stray[5].offset_m, 33.4, 0.1, "0.0006 east");
}

#[test]
fn the_second_pass_of_an_out_and_back_has_the_distance_left_of_the_way_back() {
    let walked = steps(&cases()[4]);
    // The route is 18 legs. The fix on the way back at 60.008 is at 10 legs along (9 up, one down): 8 legs left.
    close(walked[1].left_m, 10.0 * STEP_M, 0.1, "60.008 on the way out");
    close(walked[3].left_m, 8.0 * STEP_M, 0.1, "60.008 on the way back");
    close(walked[4].left_m, 4.0 * STEP_M, 0.1, "60.004 on the way back");
}

#[test]
fn a_break_adds_no_length_to_the_route() {
    let walked = steps(&cases()[5]);
    // Two segments of one leg of 0.002 degree (222.4 m) each; the 5.5 km between them is not walked, so the route is 444.8 m.
    // 60.0015 is three quarters of the first leg: 55.6 m of it and all of the second are left.
    close(
        walked[0].left_m,
        0.5 * STEP_M + 2.0 * STEP_M,
        0.1,
        "a quarter of the first segment is left",
    );
    // 60.0501 is 0.1 of a step into the second leg: the rest of it is left, and nothing of the gap.
    close(
        walked[1].left_m,
        2.0 * STEP_M - 0.1 * STEP_M,
        0.1,
        "the second segment, just begun",
    );
    close(walked[2].left_m, 0.1 * STEP_M, 0.1, "a step from the end");
}

#[test]
fn a_step_back_does_not_jump_to_the_other_pass_and_the_distance_left_follows_the_walker() {
    let all = cases();
    // The 890 m out-and-back: 20 m out, then 18 m (not 871.6 m along the way back with the end 18 m off).
    let walked = steps(&all[7]);
    close(walked[2].left_m, 8.0 * STEP_M - 20.0, 0.2, "20 m out");
    close(walked[3].left_m, 8.0 * STEP_M - 18.0, 0.2, "18 m out, after 20");
    close(walked[4].left_m, 8.0 * STEP_M - 22.0, 0.2, "22 m out");
    // Standing still: the same answer every time.
    let still = steps(&all[8]);
    close(still[1].left_m, 8.0 * STEP_M - 20.0, 0.2, "standing at 20 m");
    close(still[4].left_m, still[1].left_m, 0.0, "standing still changes nothing");
    // The loop's start, then 2 m from it: the loop is 889.6 m, and the walker is at its start, not its end.
    let looped = steps(&all[9]);
    close(looped[0].left_m, 8.0 * STEP_M - 4.0, 0.2, "4 m into the loop");
    close(looped[1].left_m, 8.0 * STEP_M - 2.0, 0.2, "2 m into the loop");
    close(looped[2].left_m, 8.0 * STEP_M, 0.2, "at the loop's start");
    // 3 m back 300 m before the turn of the 4.4 km out-and-back: the way out, not the way back.
    let long = steps(&all[10]);
    close(long[1].left_m, 40.0 * STEP_M - 1920.0, 0.3, "1920 m out");
    close(long[2].left_m, 40.0 * STEP_M - 1917.0, 0.3, "1917 m out, after 1920");
    close(long[3].left_m, 40.0 * STEP_M - 1950.0, 0.3, "1950 m out");
}

#[test]
fn what_is_left_follows_the_walk_and_not_the_nearest_point() {
    let all = cases();
    let left = |name: &str| -> Vec<f64> {
        let case = all.iter().find(|case| case.name.starts_with(name)).expect("a case");
        steps(case).iter().map(|step| step.left_m).collect()
    };
    let turned = left("whoever turns 3 m before");
    close(
        turned[3],
        9.0 * STEP_M - 25.0,
        0.2,
        "25 m back, already on the way home",
    );
    close(turned[4], 9.0 * STEP_M - 50.0, 0.2, "50 m back: on the way home");
    close(turned[5], 700.0, 0.2, "700 m from home");
    let glove = left("whoever goes back for a glove");
    close(glove[4], 600.0, 0.2, "on the way home");
    close(glove[5], 18.0 * STEP_M - 700.0, 0.2, "uphill again");
    close(glove[6], 620.0, 0.2, "and home");
    let out = left("two positions nearer the way back");
    close(
        out[2],
        1_056.0 - 210.0,
        0.2,
        "11 m from the way back, and still on the way out",
    );
    close(out[3], 1_056.0 - 220.0, 0.2, "as near the one as the other");
    close(out[4], 1_056.0 - 240.0, 0.2, "and on it");
}

/// What is left, by hand, at some of the positions of the walks that reviews found.
#[test]
fn a_walk_that_a_review_found_is_told_what_is_left() {
    let table: [(&str, &[(usize, f64)]); 13] = [
        ("back to the car round", &[(12, 1_700.0), (24, 2_000.0), (28, 1_999.0)]),
        (
            "at the car of an out-and-back",
            &[(3, 1_940.0), (13, 1_000.0), (23, 60.0)],
        ),
        (
            "one position 48 m ahead",
            &[(15, 1_400.0), (17, 1_399.0), (30, 1_396.0), (34, 1_240.0)],
        ),
        (
            "a rest on the way out",
            &[
                (12, 1_400.0),
                (15, 1_379.0),
                (16, 1_421.0),
                (27, 1_401.0),
                (30, 1_250.0),
            ],
        ),
        ("two rests 100 m off a loop", &[(5, 1_600.0), (15, 700.0), (19, 100.0)]),
        // One position on the way home may be a wrong one; the second says they have turned.
        ("whoever turns at a hut 100 m", &[(8, 1_520.0), (10, 160.0)]),
        ("switchbacks by the start", &[(10, 1_373.8), (20, 1_173.8), (35, 873.8)]),
        ("a second wrong position", &[(4, 3_300.0), (7, 3_260.0)]),
        (
            "the ground covered off the route",
            &[(3, 360.0), (5, 290.0), (7, 100.0)],
        ),
        ("whoever goes on for a second", &[(6, 50.0), (12, 270.0), (15, 150.0)]),
        ("a loop walked the wrong way", &[(2, 120.0), (10, 600.0), (20, 1_200.0)]),
        ("ten rounds of 80 m", &[(1, 775.0), (15, 425.0), (29, 75.0)]),
        (
            "whoever comes to a loop along its last leg",
            &[(3, 20.0), (6, 1_200.0), (8, 200.0)],
        ),
    ];
    let all = cases();
    for (name, wanted) in table {
        let case = all.iter().find(|case| case.name.starts_with(name)).expect(name);
        let told = steps(case);
        for &(fix, left) in wanted {
            close(told[fix].left_m, left, 0.5, &format!("{name}, fix {fix}"));
        }
    }
}

/// The cases as the clients read them. Written key by key: a JSON object's key order depends on whether some crate of the
/// workspace turns on serde_json's `preserve_order`, and the file is compared byte for byte.
fn json_of_cases() -> String {
    let table = cases();
    let mut text = String::from("{\n  \"follow\": [\n");
    for (i, case) in table.iter().enumerate() {
        let result = steps(case);
        let fixes: Vec<String> = case
            .fixes
            .iter()
            .zip(&result)
            .map(|((place, _), step)| {
                format!(
                    "{{\"arrived\":{},\"back_on\":{},\"went_off\":{},\"just_arrived\":{},\"lat\":{},\"left_m\":{},\"lon\":{},\"off_route\":{},\"offset_m\":{}}}",
                    step.flags[3],
                    step.flags[2],
                    step.flags[1],
                    step.flags[4],
                    serde_json::to_string(&place[0]).expect("a number"),
                    serde_json::to_string(&step.left_m).expect("a number"),
                    serde_json::to_string(&place[1]).expect("a number"),
                    step.flags[0],
                    serde_json::to_string(&step.offset_m).expect("a number"),
                )
            })
            .collect();
        text.push_str(&format!(
            "    {{\"fixes\":[\n      {}\n    ],\"name\":{},\"segments\":{}}}{}\n",
            fixes.join(",\n      "),
            serde_json::to_string(case.name).expect("a text"),
            serde_json::to_string(&case.segments).expect("lists of places"),
            if i + 1 < table.len() { "," } else { "" }
        ));
    }
    text.push_str("  ]\n}\n");
    text
}

fn file() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/cases/follow.json")
}

#[test]
fn the_cases_file_is_written_once_and_never_rewritten() {
    if let Err(problem) = write_or_check(&file(), &json_of_cases()) {
        panic!("{problem}");
    }
}
