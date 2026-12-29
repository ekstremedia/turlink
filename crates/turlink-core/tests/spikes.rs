//! Suggested fixes for GPS spikes: finding them (with times and without), never finding one in a clean
//! track, and that removing one through the editor does exactly what the suggestion said.
//!
//! The rule and its constants are in `turlink_core::spikes`. The constants were tuned on these tests, so a
//! change to one of them is judged by this file: every clean track below must stay without a suggestion and
//! every planted spike must stay found. Random tracks use a fixed generator, so a failing seed runs again.

mod support;

use support::{fixture, manifest};
use turlink_core::spikes::{MAX_RUN, MAX_SPIKES};
use turlink_core::{Basis, EditError, Editor, Point, Segment, Spike, Trip, compute_stats, find_spikes, parse_gpx};

/// The trip of a committed fixture (read from its bytes: some are not UTF-8).
fn load(name: &str) -> Trip {
    parse_gpx(&fixture(name)).unwrap_or_else(|error| panic!("{name}: {error}"))
}

// ---------------------------------------------------------------------------------------------
// Building tracks

/// A small, fixed random number generator (xorshift64*).
struct Random(u64);

impl Random {
    fn seeded(seed: u64) -> Random {
        Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    /// From -1 to 1.
    fn signed(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1_u64 << 52) as f64 - 1.0
    }
    /// From `low` to `high`.
    fn between(&mut self, low: f64, high: f64) -> f64 {
        low + (self.signed() + 1.0) / 2.0 * (high - low)
    }
    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
}

/// Metres in a degree of latitude on the core's sphere.
const DEGREE_M: f64 = 111_195.0;

/// A fix `north_m` and `east_m` metres from a point in Jotunheimen.
fn at(north_m: f64, east_m: f64, ele: f64, millis: Option<i64>) -> Point {
    let mut point = Point::new(
        61.5 + north_m / DEGREE_M,
        8.8 + east_m / (DEGREE_M * 61.5_f64.to_radians().cos()),
    );
    point.ele = Some(ele);
    point.time_ms = millis;
    point
}

fn trip_of(segments: Vec<Vec<Point>>) -> Trip {
    Trip {
        segments: segments.into_iter().map(|points| Segment { points }).collect(),
        ..Trip::default()
    }
}

/// The kinds of recording the rule must leave alone, and find spikes in.
#[derive(Clone, Copy, Debug)]
enum Kind {
    /// 1.3 m/s, a fix every 2 to 6 s, GPS noise of a metre or two.
    Walker,
    /// A walker with bad reception: noise of 6 m, a fix every second.
    NoisyWalker,
    /// 8 m/s, a fix every 2 s.
    Cyclist,
    /// 20 to 33 m/s with stops at lights and the slow start after them, a fix a second.
    Vehicle,
    /// Walks, then stands for several hundred fixes with the receiver wandering by a few metres, then walks.
    Paused,
    /// A recorder in power-saving: a fix every 30 to 90 s, 100 to 500 m apart.
    Sparse,
    /// A walker over a staircase: heights that jump 8 m at a time and back, which must not matter to anything here.
    Stairs,
}

const KINDS: [Kind; 7] = [
    Kind::Walker,
    Kind::NoisyWalker,
    Kind::Cyclist,
    Kind::Vehicle,
    Kind::Paused,
    Kind::Sparse,
    Kind::Stairs,
];

impl Kind {
    /// How far from the track a spike must be here to be one that the rule is meant to find: far enough that
    /// a run of up to five points, which the track itself carries a few steps over, still leaves the jumps
    /// well over the line that replaces them (see `RETURN_RATIO`).
    fn smallest_offset_m(self, timed: bool) -> f64 {
        match (self, timed) {
            (Kind::Walker | Kind::Stairs | Kind::Paused, true) => 150.0,
            (Kind::Walker | Kind::Stairs | Kind::Paused, false) => 400.0,
            (Kind::NoisyWalker, true) => 300.0,
            (Kind::NoisyWalker, false) => 400.0,
            (Kind::Cyclist, true) => 400.0,
            (Kind::Cyclist, false) => 800.0,
            (Kind::Vehicle, true) => 1500.0,
            (Kind::Vehicle, false) => 3000.0,
            (Kind::Sparse, true) => 12_000.0,
            (Kind::Sparse, false) => 14_000.0,
        }
    }
}

/// A recording of `count` fixes of this kind, with times when `timed`.
fn recording(random: &mut Random, kind: Kind, count: usize, timed: bool) -> Vec<Point> {
    let (mut north, mut east, mut second, mut heading) =
        (0.0_f64, 0.0_f64, 0.0_f64, random.between(0.0, std::f64::consts::TAU));
    let mut speed = 0.0_f64;
    let mut standing = 0;
    let mut points = Vec::with_capacity(count);
    for i in 0..count {
        let (dt, step, noise) = match kind {
            Kind::Walker | Kind::Stairs => (random.between(2.0, 6.0), random.between(1.0, 1.6), 1.5),
            Kind::NoisyWalker => (1.0, random.between(0.8, 1.8), 6.0),
            Kind::Cyclist => (2.0, random.between(5.0, 9.5), 1.5),
            Kind::Vehicle => {
                // Lights: stop, wait, accelerate at 3 m/s² to a cruise of 20 to 33 m/s.
                if standing > 0 {
                    standing -= 1;
                    speed = 0.0;
                } else if random.chance(1) {
                    standing = 5 + random.below(20);
                    speed = (speed - 6.0).max(0.0);
                } else {
                    speed = (speed + 3.0).min(random.between(20.0, 33.0));
                }
                (1.0, speed, 3.0)
            }
            Kind::Paused => {
                if standing > 0 {
                    standing -= 1;
                    (random.between(2.0, 6.0), 0.0, 4.0)
                } else {
                    if random.chance(1) {
                        standing = 150 + random.below(250);
                    }
                    (random.between(2.0, 6.0), random.between(1.0, 1.6), 1.5)
                }
            }
            Kind::Sparse => (random.between(30.0, 90.0), random.between(100.0, 500.0), 5.0),
        };
        if i > 0 {
            heading += random.signed() * 0.3;
            north += step * dt_scale(kind, dt) * heading.cos();
            east += step * dt_scale(kind, dt) * heading.sin();
            second += dt;
        }
        // The staircase: a height that holds, then steps 8 m up or down.
        let ele = match kind {
            Kind::Stairs => 1000.0 + 8.0 * ((i / 15) % 2) as f64 + 8.0 * ((i / 60) % 3) as f64,
            _ => 1000.0 + 20.0 * (i as f64 / 50.0).sin(),
        };
        points.push(at(
            north + noise * random.signed(),
            east + noise * random.signed(),
            ele,
            timed.then_some((second * 1000.0) as i64),
        ));
    }
    points
}

/// The metres a step is: walkers' and the others' `step` are speeds, so they grow with the time between fixes,
/// and a sparse recorder's is already a distance.
fn dt_scale(kind: Kind, dt: f64) -> f64 {
    match kind {
        Kind::Sparse => 1.0,
        _ => dt,
    }
}

/// Moves `count` points from `first` on by the same `offset_m` in the direction `bearing`, as a bad fix does.
fn plant(points: &mut [Point], first: usize, count: usize, offset_m: f64, bearing: f64) {
    for point in &mut points[first..first + count] {
        point.lat += offset_m * bearing.cos() / DEGREE_M;
        point.lon += offset_m * bearing.sin() / (DEGREE_M * point.lat.to_radians().cos());
    }
}

fn found(trip: &Trip) -> Vec<(usize, usize)> {
    find_spikes(trip)
        .iter()
        .map(|spike| (spike.first, spike.count))
        .collect()
}

// ---------------------------------------------------------------------------------------------
// The fixtures

fn spikes_of_fixture(name: &str) -> Vec<(usize, usize, f64)> {
    manifest()["fixtures"][name]["facts"]["spikes"]
        .as_array()
        .unwrap_or_else(|| panic!("{name} has planted spikes"))
        .iter()
        .map(|spike| {
            (
                spike["index"].as_u64().unwrap() as usize,
                spike["count"].as_u64().unwrap() as usize,
                spike["offsetM"].as_f64().unwrap(),
            )
        })
        .collect()
}

#[test]
fn the_planted_spikes_of_a_timed_fixture_are_found_by_speed_and_nothing_else() {
    let trip = load("spikes-timed");
    let spikes = find_spikes(&trip);
    let planted = spikes_of_fixture("spikes-timed");
    assert_eq!(planted.len(), 3);
    assert_eq!(spikes.len(), planted.len(), "{spikes:?}");
    for (spike, (index, count, offset)) in spikes.iter().zip(planted) {
        assert_eq!((spike.first, spike.count), (index, count));
        assert_eq!(spike.basis, Basis::Speed);
        assert!(
            (spike.offset_m - offset).abs() < 0.05 * offset + 10.0,
            "{spike:?} vs {offset}"
        );
    }
}

#[test]
fn the_planted_spikes_of_a_fixture_without_times_are_found_by_geometry() {
    let trip = load("spikes-no-times");
    assert!(trip.segments[0].points.iter().all(|point| point.time_ms.is_none()));
    let spikes = find_spikes(&trip);
    let planted = spikes_of_fixture("spikes-no-times");
    assert_eq!(planted.len(), 2);
    assert_eq!(spikes.len(), planted.len(), "{spikes:?}");
    for (spike, (index, count, offset)) in spikes.iter().zip(planted) {
        assert_eq!((spike.first, spike.count), (index, count));
        assert_eq!(spike.basis, Basis::Distance);
        assert!(
            (spike.offset_m - offset).abs() < 0.05 * offset + 10.0,
            "{spike:?} vs {offset}"
        );
    }
}

#[test]
fn the_example_trip_has_its_one_spike_and_no_other() {
    let trip = load("jotunheimen");
    let spikes = find_spikes(&trip);
    let facts = &manifest()["fixtures"]["jotunheimen"]["facts"]["spike"];
    let index = facts["index"].as_u64().unwrap() as usize;
    assert_eq!(index, 1100, "the page and its browser test count on this index");
    assert_eq!(spikes.len(), 1, "{spikes:?}");
    assert_eq!(
        (spikes[0].first, spikes[0].count, spikes[0].basis),
        (index, 1, Basis::Speed)
    );
    assert!((spikes[0].offset_m - facts["offsetM"].as_f64().unwrap()).abs() < 15.0);
}

/// Every fixture the manifest lists that is a clean track: no planted spike and not the example trip.
fn clean_fixtures() -> Vec<String> {
    let manifest = manifest();
    manifest["fixtures"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(name, entry)| {
            entry["expect"] == "ok"
                && entry["committed"] == true
                && entry["facts"]["kind"] == "track"
                && entry["facts"].get("spikes").is_none()
                && name.as_str() != "jotunheimen"
        })
        .map(|(name, _)| name.clone())
        .collect()
}

#[test]
fn no_clean_fixture_has_a_suggestion() {
    let names = clean_fixtures();
    // These must be among them, so that a manifest that lost a file is noticed.
    for name in [
        "meridian-line",
        "loop",
        "out-and-back",
        "two-segments",
        "spain",
        "no-heights",
        "no-times",
    ] {
        assert!(
            names.iter().any(|candidate| candidate == name),
            "{name} is not in {names:?}"
        );
    }
    for name in &names {
        let trip = load(name);
        assert_eq!(found(&trip), [], "{name}");
    }
}

// ---------------------------------------------------------------------------------------------
// No false positives

#[test]
fn clean_recordings_of_every_kind_have_no_suggestion_with_times_and_without() {
    let mut checked = 0;
    for kind in KINDS {
        for timed in [true, false] {
            for seed in 1..=60_u64 {
                let mut random = Random::seeded(seed * 31 + kind as u64);
                let count = 400 + random.below(1200);
                let points = recording(&mut random, kind, count, timed);
                let trip = trip_of(vec![points]);
                assert_eq!(found(&trip), [], "{kind:?}, timed {timed}, seed {seed}");
                checked += 1;
            }
        }
    }
    assert_eq!(checked, 7 * 2 * 60);
}

#[test]
fn a_clean_track_with_a_leg_or_two_that_is_fast_for_it_is_not_a_spike() {
    // A walker who is driven for a stretch (the track has no way back) and a stretch of rapid fixes.
    let mut random = Random::seeded(5);
    let mut points = recording(&mut random, Kind::Walker, 300, true);
    // A car ride: from point 150 on, everything is 20 km further, which is one jump with no return.
    for point in &mut points[150..] {
        point.lat += 0.18;
    }
    assert_eq!(
        found(&trip_of(vec![points.clone()])),
        [],
        "one long jump is a gap, not a spike"
    );

    // Two jumps in the same direction (a gap, then another) do not return either.
    for point in &mut points[200..] {
        point.lat += 0.18;
    }
    assert_eq!(found(&trip_of(vec![points])), []);
}

#[test]
fn a_turn_back_on_the_same_points_is_not_a_spike() {
    // Out along a path and back over the very same points, with and without times: a point whose
    // neighbours are the same point is a turn, whose legs are as short as any.
    for timed in [true, false] {
        let mut random = Random::seeded(9);
        let out = recording(&mut random, Kind::Walker, 200, timed);
        let mut points = out.clone();
        let last_second = out.last().and_then(|point| point.time_ms).unwrap_or(0);
        points.extend(out.iter().rev().skip(1).enumerate().map(|(i, point)| {
            let mut back = point.clone();
            back.time_ms = timed.then_some(last_second + 4000 * (i as i64 + 1));
            back
        }));
        assert_eq!(found(&trip_of(vec![points])), [], "timed {timed}");
    }
}

#[test]
fn a_jump_whose_way_back_is_too_far_or_too_slow_is_not_a_spike() {
    // Out 1 km and back 700 m short of where it left: the line that would replace the run is a jump itself.
    let mut random = Random::seeded(3);
    let mut points = recording(&mut random, Kind::Walker, 200, true);
    plant(&mut points, 100, 1, 1000.0, 0.5);
    for point in &mut points[101..] {
        point.lat += 700.0 / DEGREE_M;
    }
    // Only the jump out remains a jump, and the one back lands 700 m from where the track was.
    assert_eq!(found(&trip_of(vec![points])), []);
}

// ---------------------------------------------------------------------------------------------
// True positives

/// The random planted spikes: where they are and how many points each has.
fn plant_randomly(random: &mut Random, points: &mut [Point], kind: Kind, timed: bool) -> Vec<(usize, usize)> {
    let mut planted = Vec::new();
    let mut at = 5 + random.below(40);
    while planted.len() < 3 {
        let count = 1 + random.below(5);
        if at + count + 4 >= points.len() {
            break;
        }
        let offset = random.between(kind.smallest_offset_m(timed), 20_000.0);
        plant(points, at, count, offset, random.between(0.0, std::f64::consts::TAU));
        planted.push((at, count));
        at += count + 25 + random.below(60);
    }
    planted
}

#[test]
fn planted_spikes_of_one_point_or_several_are_found_with_times_and_without() {
    let mut total = 0;
    for kind in KINDS {
        for timed in [true, false] {
            for seed in 1..=50_u64 {
                let mut random = Random::seeded(seed * 17 + kind as u64);
                let count = 600 + random.below(800);
                let mut points = recording(&mut random, kind, count, timed);
                let planted = plant_randomly(&mut random, &mut points, kind, timed);
                let spikes = find_spikes(&trip_of(vec![points]));
                let got: Vec<_> = spikes.iter().map(|spike| (spike.first, spike.count)).collect();
                assert_eq!(got, planted, "{kind:?}, timed {timed}, seed {seed}");
                total += planted.len();
            }
        }
    }
    assert!(total > 700, "{total} spikes planted");
}

#[test]
fn a_spike_is_found_in_the_segment_it_is_in_and_a_break_is_never_a_leg() {
    let mut random = Random::seeded(11);
    let first = recording(&mut random, Kind::Walker, 120, true);
    let mut second = recording(&mut random, Kind::Walker, 120, true);
    // The second segment begins 30 km from where the first ended: a break, not a jump.
    for point in &mut second {
        point.lat += 0.27;
        point.time_ms = point.time_ms.map(|time| time + 10_000_000);
    }
    plant(&mut second, 50, 2, 900.0, 1.0);
    let trip = trip_of(vec![first, second]);
    assert_eq!(
        found(&trip),
        [(120 + 50, 2)],
        "an index in the line, counted across the segments"
    );

    // The same spike one point from the end of its segment: found; at the end or at the start: not.
    for (index, expect) in [(118, true), (119, false), (0, false), (1, true)] {
        let mut points = recording(&mut Random::seeded(11), Kind::Walker, 120, true);
        plant(&mut points, index, 1, 900.0, 1.0);
        assert_eq!(found(&trip_of(vec![points])).len(), usize::from(expect), "at {index}");
    }
}

#[test]
fn a_run_longer_than_the_limit_is_not_a_spike() {
    for (count, expect) in [(MAX_RUN - 1, true), (MAX_RUN, true), (MAX_RUN + 1, false)] {
        let mut random = Random::seeded(2);
        let mut points = recording(&mut random, Kind::Walker, 200, true);
        plant(&mut points, 80, count, 3000.0, 2.0);
        assert_eq!(
            found(&trip_of(vec![points])).len(),
            usize::from(expect),
            "{count} points"
        );
    }
}

#[test]
fn a_spike_is_never_found_inside_a_bigger_one_and_none_overlap() {
    let mut random = Random::seeded(4);
    let mut points = recording(&mut random, Kind::Walker, 300, true);
    // Two runs of different offsets side by side with a few good points between.
    plant(&mut points, 100, 2, 800.0, 0.2);
    plant(&mut points, 105, 2, 1600.0, 3.0);
    let spikes = find_spikes(&trip_of(vec![points]));
    let mut end = 0;
    for spike in &spikes {
        assert!(spike.first >= end, "{spikes:?}");
        end = spike.first + spike.count;
    }
    assert_eq!(spikes.len(), 2, "{spikes:?}");
}

#[test]
fn a_spike_found_in_a_mix_of_timed_and_untimed_points_is_judged_where_the_times_are_missing() {
    // An editor inserts points that have no time: the legs next to them are judged by length.
    let mut random = Random::seeded(6);
    let mut points = recording(&mut random, Kind::Walker, 200, true);
    plant(&mut points, 100, 1, 2000.0, 0.7);
    points[100].time_ms = None;
    let spikes = find_spikes(&trip_of(vec![points]));
    assert_eq!(spikes.len(), 1);
    assert_eq!(spikes[0].basis, Basis::Distance);
}

// ---------------------------------------------------------------------------------------------
// Hostile input

#[test]
fn hostile_input_is_never_a_panic_and_never_more_than_the_limit() {
    // Positions that are not numbers, times at the ends of the range, a track of nothing but jumps.
    let mut random = Random::seeded(8);
    let mut points = recording(&mut random, Kind::Walker, 200, true);
    points[10].lat = f64::NAN;
    points[20].lon = f64::INFINITY;
    points[30].time_ms = Some(i64::MAX);
    points[31].time_ms = Some(i64::MIN);
    points[40].lat = 91.0;
    points[50].lon = -1e300;
    let _ = find_spikes(&trip_of(vec![points]));

    for size in [0, 1, 2, 3] {
        let tiny: Vec<Point> = (0..size)
            .map(|i| at(i as f64 * 1000.0, 0.0, 0.0, Some(i as i64)))
            .collect();
        let _ = find_spikes(&trip_of(vec![tiny]));
    }

    // Alternating between two far places, every leg a jump and every point a candidate: the relative
    // thresholds see an ordinary track, and what is found anyway is capped.
    let zigzag: Vec<Point> = (0..100_000)
        .map(|i| at(if i % 2 == 0 { 0.0 } else { 5000.0 }, 0.0, 0.0, Some(i * 1000)))
        .collect();
    assert_eq!(found(&trip_of(vec![zigzag])), []);

    // Many real spikes: capped, in order, none overlapping.
    let mut random = Random::seeded(12);
    let mut points = recording(&mut random, Kind::Walker, 20_000, true);
    for index in (10..19_000).step_by(100) {
        plant(&mut points, index, 1, 1000.0, 0.4);
    }
    let spikes = find_spikes(&trip_of(vec![points]));
    assert_eq!(spikes.len(), MAX_SPIKES);
    assert!(
        spikes
            .windows(2)
            .all(|pair| pair[0].first + pair[0].count < pair[1].first)
    );
}

#[test]
fn a_hundred_thousand_points_of_noise_are_found_clean_in_a_blink() {
    let mut random = Random::seeded(13);
    let points = recording(&mut random, Kind::NoisyWalker, 100_000, true);
    let started = std::time::Instant::now();
    assert_eq!(found(&trip_of(vec![points])), []);
    // Generous, because this runs in a debug build.
    assert!(started.elapsed().as_secs_f64() < 3.0, "{:?}", started.elapsed());
}

// ---------------------------------------------------------------------------------------------
// The effect, and accepting

fn editor_of(trip: &Trip) -> Editor {
    Editor::new(trip.clone()).expect("a trip with positions")
}

/// The trip without the points of `spikes`.
fn without_spikes(trip: &Trip, spikes: &[Spike]) -> Trip {
    let mut clean = trip.clone();
    for spike in spikes.iter().rev() {
        // Single segment trips only: the line index is the point's place.
        clean.segments[0].points.drain(spike.first..spike.first + spike.count);
    }
    clean
}

#[test]
fn each_suggestion_gives_exactly_the_change_removing_its_points_makes() {
    let mut random = Random::seeded(21);
    let mut points = recording(&mut random, Kind::Stairs, 500, true);
    plant(&mut points, 100, 1, 1500.0, 0.5);
    plant(&mut points, 220, 12, 700.0, 2.5);
    // A bad fix is often bad in height too. The smoothing takes out a wrong height that lasts a few fixes, so it
    // is the twelve-point spike, some 50 s long, that adds climbing (and descending, when the heights come back).
    for point in &mut points[220..232] {
        point.ele = Some(1300.0);
    }
    let trip = trip_of(vec![points]);
    let mut editor = editor_of(&trip);
    let before = compute_stats(&trip).totals.unwrap();

    let suggestions = editor.suggestions();
    assert_eq!(suggestions.len(), 2);
    assert_eq!(
        editor.stats(),
        compute_stats(&trip),
        "asking leaves the numbers as they were"
    );
    assert_eq!(editor.steps(), (0, 0), "and the history too");
    assert_eq!(editor.trip(), &trip);

    for suggestion in &suggestions {
        let spike = find_spikes(&trip)
            .into_iter()
            .find(|spike| spike.first == suggestion.first)
            .unwrap();
        let after = compute_stats(&without_spikes(&trip, &[spike])).totals.unwrap();
        assert_eq!(suggestion.distance_change_m, after.distance_m - before.distance_m);
        assert_eq!(
            suggestion.ascent_change_m,
            Some(after.ascent_m.unwrap() - before.ascent_m.unwrap())
        );
        assert_eq!(
            suggestion.descent_change_m,
            Some(after.descent_m.unwrap() - before.descent_m.unwrap())
        );
        assert!(
            suggestion.distance_change_m < -1000.0,
            "{suggestion:?}: a spike adds its two long legs"
        );
    }
    // The spike with the wrong heights is the one that adds climbing and descending; the single one adds next to
    // none (its neighbourhood is smoothed over one fix fewer, which can move the count a little).
    assert!(
        suggestions[0].ascent_change_m.unwrap().abs() < 10.0,
        "{:?}",
        suggestions[0]
    );
    assert!(suggestions[1].ascent_change_m.unwrap() < -100.0, "{:?}", suggestions[1]);
    assert!(
        suggestions[1].descent_change_m.unwrap() < -100.0,
        "{:?}",
        suggestions[1]
    );
}

#[test]
fn a_trip_without_heights_has_a_distance_change_and_no_climbing_change() {
    let mut random = Random::seeded(22);
    let mut points = recording(&mut random, Kind::Walker, 300, true);
    for point in &mut points {
        point.ele = None;
    }
    plant(&mut points, 100, 2, 1000.0, 0.5);
    let mut editor = editor_of(&trip_of(vec![points]));
    let suggestion = editor.suggestions()[0];
    assert!(suggestion.distance_change_m < -1000.0);
    assert_eq!((suggestion.ascent_change_m, suggestion.descent_change_m), (None, None));
    // And so the JSON has no such key, the way every unknown is left out.
    let json = serde_json::to_string(&suggestion).unwrap();
    assert!(
        !json.contains("ascentChangeM") && json.contains("distanceChangeM"),
        "{json}"
    );
}

#[test]
fn accepting_a_suggestion_is_one_ordinary_step_with_a_full_measurement_and_an_undo() {
    let trip = load("spikes-timed");
    let mut editor = editor_of(&trip);
    let original = compute_stats(&trip);

    let suggestions = editor.suggestions();
    assert_eq!(suggestions.len(), 3);
    // The middle one first: the others keep being suggestions, at the places the edit has moved them to.
    editor.accept_suggestion(suggestions[1].first).unwrap();
    assert_eq!(editor.steps(), (1, 0));
    assert_eq!(editor.stats(), compute_stats(editor.trip()));
    let after = editor.suggestions();
    assert_eq!(
        after.iter().map(|s| (s.first, s.count)).collect::<Vec<_>>(),
        [
            (suggestions[0].first, suggestions[0].count),
            (suggestions[2].first - suggestions[1].count, suggestions[2].count)
        ]
    );
    // The change the suggestion promised is the change that happened.
    let promised = original.totals.as_ref().unwrap().distance_m + suggestions[1].distance_change_m;
    assert_eq!(editor.stats().totals.unwrap().distance_m, promised);

    assert!(editor.undo());
    assert_eq!(editor.trip(), &trip);
    assert_eq!(editor.suggestions().len(), 3, "taking it back offers it again");
    assert!(editor.redo());
    assert_eq!(
        editor.trip().segments[0].points.len(),
        trip.segments[0].points.len() - 2
    );
}

#[test]
fn accepting_all_is_one_step_that_leaves_the_track_without_its_spikes() {
    for name in ["spikes-timed", "spikes-no-times", "jotunheimen"] {
        let trip = load(name);
        let spikes = find_spikes(&trip);
        let mut editor = editor_of(&trip);

        let removed = editor.accept_all_suggestions().unwrap();

        assert_eq!(removed, spikes.iter().map(|spike| spike.count).sum::<usize>(), "{name}");
        assert_eq!(editor.steps(), (1, 0), "{name}: one undo takes them all back");
        assert_eq!(editor.trip(), &without_spikes(&trip, &spikes), "{name}");
        assert_eq!(editor.stats(), compute_stats(editor.trip()), "{name}");
        assert_eq!(editor.suggestions(), [], "{name}: a clean track");
        let manifest = manifest();
        let facts = &manifest["fixtures"][name]["facts"];
        let expected = facts
            .get("distanceWithoutSpikesM")
            .or_else(|| facts.get("distanceWithoutSpikeM"))
            .unwrap()
            .as_f64()
            .unwrap();
        let distance = editor.stats().totals.unwrap().distance_m;
        assert!(
            (distance - expected).abs() < 0.001 * expected + 1.0,
            "{name}: {distance} vs {expected}"
        );

        assert!(editor.undo());
        assert_eq!(editor.trip(), &trip, "{name}");
        assert_eq!(editor.accept_all_suggestions().map(|_| ()), Ok(()));
    }
    // Nothing to accept is refused, and changes nothing.
    let clean = load("loop");
    let mut editor = editor_of(&clean);
    assert_eq!(editor.accept_all_suggestions(), Err(EditError::Unchanged));
    assert_eq!(editor.steps(), (0, 0));
}

#[test]
fn accepting_a_suggestion_that_is_no_longer_one_removes_nothing() {
    let trip = load("spikes-timed");
    let mut editor = editor_of(&trip);
    let first = editor.suggestions()[0].first;

    // A point where no suggestion starts, one inside a run, and one that is gone.
    for at in [first + 1, first - 1, 0, 100_000] {
        assert_eq!(editor.accept_suggestion(at), Err(EditError::NoSuchSuggestion), "{at}");
    }
    assert_eq!(editor.trip(), &trip);

    editor.accept_suggestion(first).unwrap();
    // The same request again (a double click, a page that was told before the first was made): refused.
    assert_eq!(editor.accept_suggestion(first), Err(EditError::NoSuchSuggestion));
    assert_eq!(editor.steps(), (1, 0));
}

#[test]
fn a_dismissed_suggestion_stays_away_until_an_edit_changes_its_points() {
    let trip = load("spikes-timed");
    let mut editor = editor_of(&trip);
    let all = editor.suggestions();
    assert_eq!(all.len(), 3);

    editor.dismiss_suggestion(all[0].first).unwrap();
    assert_eq!(editor.steps(), (0, 0), "turning one down is not an edit");
    assert_eq!(editor.suggestions().len(), 2);
    assert_eq!(editor.accept_suggestion(all[0].first), Err(EditError::NoSuchSuggestion));
    assert_eq!(
        editor.dismiss_suggestion(all[0].first),
        Err(EditError::NoSuchSuggestion)
    );

    // Accepting all takes the ones still offered and leaves the one turned down.
    editor.accept_all_suggestions().unwrap();
    assert_eq!(
        editor.trip().segments[0].points.len(),
        trip.segments[0].points.len() - all[1].count - all[2].count
    );
    assert_eq!(editor.suggestions(), []);

    // Undo and the dismissed one is still turned down; moving a point of it makes it a different run.
    assert!(editor.undo());
    assert_eq!(editor.suggestions().len(), 2);
    let spike = trip.segments[0].points[all[0].first].clone();
    editor
        .apply(turlink_core::Op::Move {
            at: all[0].first,
            lon: spike.lon + 0.0001,
            lat: spike.lat,
            merge: false,
        })
        .unwrap();
    assert_eq!(editor.suggestions().len(), 3, "a moved point is a new suggestion");
    // A point that was turned down is also still there after the file's history is taken all the way back.
    editor.undo_all();
    assert_eq!(editor.suggestions().len(), 2);
}

#[test]
fn removing_a_spike_that_is_a_whole_segment_is_not_offered() {
    // A segment is never a spike: the rule works inside a segment, and a break is a break.
    let mut random = Random::seeded(14);
    let first = recording(&mut random, Kind::Walker, 100, true);
    let lone = vec![at(30_000.0, 0.0, 1000.0, Some(5_000_000))];
    let last = recording(&mut random, Kind::Walker, 100, true);
    assert_eq!(found(&trip_of(vec![first, lone, last])), []);
}

// ---------------------------------------------------------------------------------------------
// The limit, and what was turned down

/// A walk of `count` fixes with `spikes` one-point spikes, 800 m off, 30 points apart from point 10 on.
fn walk_with_spikes(spikes: usize) -> Trip {
    let mut random = Random::seeded(21);
    let mut points = recording(&mut random, Kind::Walker, 40 + spikes * 30, true);
    for k in 0..spikes {
        plant(&mut points, 10 + k * 30, 1, 800.0, 0.7);
    }
    trip_of(vec![points])
}

#[test]
fn spikes_that_were_turned_down_do_not_use_up_the_limit() {
    let mut editor = editor_of(&walk_with_spikes(MAX_SPIKES + 5));
    let totals = editor.stats().totals;
    let first = editor.offer(totals.as_ref());
    assert_eq!(first.items.len(), MAX_SPIKES);
    assert!(first.more, "there are 5 more than are offered");

    // Turn the 20 offered ones down: the other 5 take their place, and then there are no more.
    for suggestion in &first.items {
        editor.dismiss_suggestion(suggestion.first).unwrap();
    }
    let totals = editor.stats().totals;
    let rest = editor.offer(totals.as_ref());
    assert_eq!(rest.items.len(), 5, "the five that were never looked at");
    assert!(!rest.more);
    let offered: Vec<usize> = first.items.iter().map(|s| s.first).collect();
    assert!(rest.items.iter().all(|s| !offered.contains(&s.first)));

    // Accepting all takes only what is offered; the dismissed stay in the trip.
    let removed = editor.accept_all_suggestions().unwrap();
    assert_eq!(removed, 5);
    assert_eq!(editor.suggestions(), []);
}

#[test]
fn what_was_measured_for_a_suggestion_is_never_out_of_date_after_an_edit_an_undo_or_a_turning_down() {
    // The effect of a suggestion is kept while the trip is the same. After every kind of change each one must still
    // be exactly what a full measurement of the trip without its points says.
    let trip = load("spikes-timed");
    let mut editor = editor_of(&trip);
    let mut random = Random::seeded(77);
    let mut checked = 0;
    for step in 0..400 {
        match random.below(6) {
            0 => {
                // Move a point of the trip (maybe one of a spike, maybe one near it, maybe far away).
                let at = random.below(editor.trip().segments[0].points.len());
                let point = editor.trip().segments[0].points[at].clone();
                let _ = editor.apply(turlink_core::Op::Move {
                    at,
                    lon: point.lon + random.signed() * 0.0003,
                    lat: point.lat + random.signed() * 0.0003,
                    merge: false,
                });
            }
            1 => {
                let _ = editor.apply(turlink_core::Op::Delete {
                    at: random.below(editor.trip().segments[0].points.len()),
                });
            }
            2 => {
                editor.undo();
            }
            3 => {
                editor.redo();
            }
            4 => {
                // Turning down is for good, so it is rare here; going back to the file is what refills the list.
                if step % 100 < 4 {
                    if let Some(first) = editor.suggestions().first() {
                        let _ = editor.dismiss_suggestion(first.first);
                    }
                } else {
                    editor.undo_all();
                }
            }
            _ => {
                let _ = editor.suggestions();
            }
        }
        let now = editor.trip().clone();
        let before = compute_stats(&now).totals.unwrap();
        for suggestion in editor.suggestions() {
            let mut clean = now.clone();
            clean.segments[0]
                .points
                .drain(suggestion.first..suggestion.first + suggestion.count);
            let after = compute_stats(&clean).totals.unwrap();
            assert_eq!(
                suggestion.distance_change_m,
                after.distance_m - before.distance_m,
                "step {step}: {suggestion:?}"
            );
            assert_eq!(
                suggestion.ascent_change_m,
                Some(after.ascent_m.unwrap() - before.ascent_m.unwrap()),
                "step {step}"
            );
            checked += 1;
        }
    }
    assert!(checked > 50, "only {checked} suggestions were checked");
}

#[test]
fn exactly_the_limit_is_not_more() {
    let mut editor = editor_of(&walk_with_spikes(MAX_SPIKES));
    let totals = editor.stats().totals;
    let offer = editor.offer(totals.as_ref());
    assert_eq!((offer.items.len(), offer.more), (MAX_SPIKES, false));
}

#[test]
fn moving_a_point_in_the_middle_of_a_dismissed_run_makes_it_a_new_suggestion() {
    let trip = load("spikes-timed");
    let mut editor = editor_of(&trip);
    // The four-point run at 330: turn it down, then move its third point a few metres (the run is still found).
    let run = editor.suggestions().into_iter().find(|s| s.count == 4).unwrap();
    editor.dismiss_suggestion(run.first).unwrap();
    assert!(editor.suggestions().iter().all(|s| s.first != run.first));

    let middle = run.first + 2;
    let point = editor.trip().segments[0].points[middle].clone();
    editor
        .apply(turlink_core::Op::Move {
            at: middle,
            lon: point.lon + 0.00008,
            lat: point.lat,
            merge: false,
        })
        .unwrap();

    let again = editor.suggestions();
    assert!(
        again.iter().any(|s| (s.first, s.count) == (run.first, run.count)),
        "a different run, so it is offered again: {again:?}"
    );
    // Moving it back (undo) is the run that was turned down: gone again.
    assert!(editor.undo());
    assert!(editor.suggestions().iter().all(|s| s.first != run.first));
}

// ---------------------------------------------------------------------------------------------
// Known limits (see the module docs of `turlink_core::spikes`): pinned, so that a change to the rule shows

#[test]
fn a_sparse_out_and_back_spur_with_no_times_is_suggested_by_length_and_can_be_kept() {
    // A path with a fix every 100 m, and one fix at a viewpoint 1.5 km off it, left and returned to in one leg
    // each. With no times this is exactly the shape of a GPS jump, and the rule says so; the visitor keeps it.
    let spur = |timed: bool| {
        let mut clock = 0_i64;
        let points: Vec<Point> = (0..60)
            .map(|i| {
                // 100 m legs in 77 s (1.3 m/s); the legs to and from the apex are 1.5 km, so 1150 s each.
                clock += if i == 30 || i == 31 { 1_150_000 } else { 77_000 };
                at(
                    i as f64 * 100.0,
                    if i == 30 { 1500.0 } else { 0.0 },
                    1000.0,
                    timed.then_some(clock),
                )
            })
            .collect();
        trip_of(vec![points])
    };

    let untimed = spur(false);
    let spikes = find_spikes(&untimed);
    assert_eq!(spikes.iter().map(|s| (s.first, s.count)).collect::<Vec<_>>(), [(30, 1)]);
    assert_eq!(spikes[0].basis, Basis::Distance);

    let mut editor = editor_of(&untimed);
    editor.dismiss_suggestion(30).unwrap();
    assert_eq!(editor.suggestions(), [], "keeping it is one press");

    // The same spur WITH times, walked at walking speed, is a place and no jump at all.
    assert_eq!(found(&spur(true)), []);
}

#[test]
fn a_walk_with_a_short_vehicle_stretch_is_clean_only_because_a_ride_does_not_come_back() {
    // A walk at 1.3 m/s, a ride of 30 fixes at 30 m/s (every leg is a jump for a walk, and over MIN_JUMP_M), then the walk again.
    let mut random = Random::seeded(8);
    let mut points = Vec::new();
    let (mut north, mut second) = (0.0, 0.0);
    for i in 0..300 {
        let ride = (100..130).contains(&i);
        let (step, dt) = if ride { (30.0, 1.0) } else { (1.3 * 4.0, 4.0) };
        north += step;
        second += dt;
        points.push(at(north, 1.5 * random.signed(), 1000.0, Some((second * 1000.0) as i64)));
    }
    assert_eq!(found(&trip_of(vec![points.clone()])), [], "one way, nothing comes back");

    // A ride that goes out and returns over the same road within MAX_RUN points IS a there-and-back: the apex
    // is suggested (the visitor keeps it if the bus really turned round there).
    const { assert!(MAX_RUN >= 10, "the ride's there and back must fit in a run") };
    let mut out_and_back = points[..100].to_vec();
    let origin = out_and_back[99].clone();
    let mut clock = origin.time_ms.unwrap();
    // Five fixes out at 30 m/s, then five back over the same places, the fifth being where it left.
    for k in 1..=10_i64 {
        let along = if k <= 5 { k } else { 10 - k };
        clock += 1000;
        let mut point = origin.clone();
        point.lat += along as f64 * 30.0 / DEGREE_M;
        point.time_ms = Some(clock);
        out_and_back.push(point);
    }
    for i in 1..=100_i64 {
        clock += 4000;
        let mut point = origin.clone();
        point.lat += i as f64 * 5.2 / DEGREE_M;
        point.time_ms = Some(clock);
        out_and_back.push(point);
    }
    // The apex is the fifth fix of the ride, which starts at index 100.
    assert_eq!(found(&trip_of(vec![out_and_back])), [(104, 1)]);
}
