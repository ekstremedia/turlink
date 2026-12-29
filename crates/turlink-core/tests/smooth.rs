//! R48 of `docs/map-screen.md`: height and speed of a recorded track are smoothed. Spikes go; hills,
//! stops and changes of pace stay; a planned or drawn line is left alone. Every walk here is
//! synthetic, with noise from a fixed seed.

use turlink_core::{Editor, Op, Point, Segment, Totals, Trip, compute_stats};

/// Metres in one degree of latitude on the core's sphere.
const DEGREE_M: f64 = 111_195.08;

/// The same numbers on every run: a linear congruential generator, giving -1 to 1.
struct Noise(u64);

impl Noise {
    fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        (self.0 >> 11) as f64 / (1_u64 << 52) as f64 - 1.0
    }
}

/// A walk due north, one fix every `step_s` seconds: `fix(i)` gives the metres walked so far and the height.
fn walk(count: usize, step_s: i64, fix: impl FnMut(usize) -> (f64, f64)) -> Trip {
    let mut fix = fix;
    let points = (0..count)
        .map(|i| {
            let (north_m, ele) = fix(i);
            let mut point = Point::new(61.5 + north_m / DEGREE_M, 8.8);
            point.ele = Some(ele);
            point.time_ms = Some(i as i64 * step_s * 1000);
            point
        })
        .collect();
    Trip {
        segments: vec![Segment { points }],
        ..Trip::default()
    }
}

fn totals(trip: &Trip) -> Totals {
    compute_stats(trip).totals.expect("a track has totals")
}

/// The shown speeds of the only segment from point `from` to point `to`.
fn speeds(trip: &Trip, from: usize, to: usize) -> Vec<f64> {
    let stats = compute_stats(trip);
    let series = stats.segments[0].series.speed_ms.as_ref().expect("a timed track");
    series[from..to].iter().flatten().copied().collect()
}

#[test]
fn a_flat_walk_with_noisy_heights_and_a_barometer_dip_climbs_next_to_nothing() {
    let mut noise = Noise(1);
    // Ten minutes at 100 m, 3 m of noise either way, and a ten second dip of 12 m.
    let trip = walk(600, 1, |i| {
        let dip = if (300..310).contains(&i) { -12.0 } else { 0.0 };
        (i as f64 * 1.4, 100.0 + 3.0 * noise.next() + dip)
    });

    let totals = totals(&trip);

    assert!(totals.ascent_m.unwrap() < 4.0, "ascent {:?}", totals.ascent_m);
    assert!(totals.descent_m.unwrap() < 4.0, "descent {:?}", totals.descent_m);
    assert!(totals.highest_m.unwrap() < 102.0, "highest {:?}", totals.highest_m);
    assert!(totals.lowest_m.unwrap() > 98.0, "lowest {:?}", totals.lowest_m);
}

#[test]
fn a_hill_is_still_there_after_smoothing() {
    let mut noise = Noise(2);
    // Up 60 m in five minutes and down again in five, a fix every five seconds.
    let trip = walk(121, 5, |i| {
        let height = 100.0 + if i <= 60 { i as f64 } else { (120 - i) as f64 };
        (i as f64 * 7.0, height + 1.5 * noise.next())
    });

    let totals = totals(&trip);

    assert!(
        (55.0..=63.0).contains(&totals.ascent_m.unwrap()),
        "{:?}",
        totals.ascent_m
    );
    assert!(
        (55.0..=63.0).contains(&totals.descent_m.unwrap()),
        "{:?}",
        totals.descent_m
    );
    assert!(
        (156.0..=161.0).contains(&totals.highest_m.unwrap()),
        "{:?}",
        totals.highest_m
    );
}

#[test]
fn a_bad_first_and_a_bad_last_height_are_not_the_highest_or_the_lowest() {
    let trip = walk(60, 5, |i| {
        let height = match i {
            0 => 40.0,
            59 => 190.0,
            _ => 100.0,
        };
        (i as f64 * 7.0, height)
    });

    let totals = totals(&trip);

    assert_eq!((totals.highest_m, totals.lowest_m), (Some(100.0), Some(100.0)));
    assert_eq!((totals.ascent_m, totals.descent_m), (Some(0.0), Some(0.0)));
}

#[test]
fn a_noisy_walking_speed_is_steady_and_a_stop_still_shows() {
    let mut noise = Noise(3);
    // Five minutes at 1.4 m/s, two minutes standing, five minutes walking; 0.8 m of position noise.
    let trip = walk(720, 1, |i| {
        let moving_s = match i {
            0..300 => i,
            300..420 => 300,
            _ => i - 120,
        };
        (moving_s as f64 * 1.4 + 0.8 * noise.next(), 100.0)
    });

    for speed in speeds(&trip, 30, 270).into_iter().chain(speeds(&trip, 450, 690)) {
        assert!((0.9..=1.9).contains(&speed), "walking at 1.4 m/s reads {speed}");
    }
    for speed in speeds(&trip, 340, 380) {
        assert!(speed < 0.9, "standing reads {speed}");
    }
    // And the stop is a clear drop in the graph, not a ripple: under half the walking pace (measured: 1.39 m/s
    // walking, 0.52 standing, which is what 0.8 m of noise makes of standing still at a fix a second).
    let mean = |speeds: Vec<f64>| speeds.iter().sum::<f64>() / speeds.len() as f64;
    let (walking, standing) = (mean(speeds(&trip, 30, 270)), mean(speeds(&trip, 340, 380)));
    assert!(standing < 0.5 * walking, "standing reads {standing}, walking {walking}");
}

#[test]
fn a_gps_jump_is_not_a_speed() {
    let trip = walk(120, 5, |i| {
        let off = if i == 60 { 900.0 } else { 0.0 };
        (i as f64 * 7.0 + off, 100.0)
    });

    let fastest = speeds(&trip, 0, 120).into_iter().fold(0.0, f64::max);

    assert!(fastest < 1.5, "a jump of 900 m reads {fastest} m/s");
}

#[test]
fn a_fast_descent_after_a_long_slow_climb_is_not_flattened() {
    // Ski touring: fifty minutes up at 0.8 m/s, five minutes down at 12 m/s.
    let trip = walk(660, 5, |i| {
        let north = if i < 600 {
            i as f64 * 4.0
        } else {
            2400.0 + (i - 600) as f64 * 60.0
        };
        (north, 100.0)
    });

    for speed in speeds(&trip, 615, 645) {
        assert!((speed - 12.0).abs() < 0.1, "skiing at 12 m/s reads {speed}");
    }
    for speed in speeds(&trip, 30, 570) {
        assert!((speed - 0.8).abs() < 0.1, "climbing at 0.8 m/s reads {speed}");
    }
}

#[test]
fn distance_time_and_average_speed_keep_the_raw_fixes() {
    let trip = walk(120, 5, |i| {
        let off = if i == 60 { 900.0 } else { 0.0 };
        (i as f64 * 7.0 + off, 100.0)
    });

    let totals = totals(&trip);

    // The jump's two long legs are in the distance, as they always were.
    assert!(
        (totals.distance_m - (118.0 * 7.0 + 907.0 + 893.0 - 7.0)).abs() < 8.0,
        "{}",
        totals.distance_m
    );
    assert_eq!(totals.duration_s, Some(595.0));
}

/// A minute of level recording at 100 m with `heights` drawn onto its end, as the GPX tool's draw tool appends them:
/// in the same segment, with a height from the terrain and no time.
fn drawn_onto_a_recording(heights: &[f64]) -> Trip {
    let mut trip = walk(60, 1, |i| (i as f64 * 1.4, 100.0));
    trip.segments[0]
        .points
        .extend(heights.iter().enumerate().map(|(i, &height)| {
            let mut point = Point::new(61.5 + (90.0 + i as f64 * 50.0) / DEGREE_M, 8.8);
            point.ele = Some(height);
            point
        }));
    trip
}

#[test]
fn a_hill_drawn_onto_a_recording_is_not_averaged_away() {
    // 100 m up to 600 m and down again, 50 m a point.
    let hill: Vec<f64> = (0..21).map(|i| f64::from(600 - 50 * (i32::abs(i - 10)))).collect();

    let totals = totals(&drawn_onto_a_recording(&hill));

    // The five-point median takes the tip of so sharp a turn off, one step, and no more.
    assert_eq!(totals.highest_m, Some(550.0));
    assert_eq!((totals.ascent_m, totals.descent_m), (Some(450.0), Some(450.0)));
}

#[test]
fn the_last_drawn_point_of_a_recording_is_not_an_outlier() {
    let totals = totals(&drawn_onto_a_recording(&[100.0, 100.0, 100.0, 160.0]));

    assert_eq!((totals.highest_m, totals.ascent_m), (Some(160.0), Some(60.0)));
}

#[test]
fn a_point_inserted_into_a_dip_ends_the_neighbourhoods_and_the_dip_shows_again() {
    // Ten minutes level at 100 m, a fix a second, with ten seconds at 88 m.
    let trip = walk(600, 1, |i| {
        let height = if (300..310).contains(&i) { 88.0 } else { 100.0 };
        (i as f64 * 1.4, height)
    });
    let mut editor = Editor::new(trip).expect("a trip with positions");
    let smoothed = editor.stats().totals.expect("a track has totals");

    // The inserted point has no time, so it is near no other: the fixes beside it are left with the five-point median.
    let (lat, lon) = (61.5 + 304.5 * 1.4 / DEGREE_M, 8.8);
    editor.apply(Op::Insert { after: 304, lon, lat }).expect("a new point");
    let inserted = editor.stats().totals.expect("a track has totals");

    assert_eq!((smoothed.lowest_m, smoothed.descent_m), (Some(100.0), Some(0.0)));
    assert_eq!(inserted.lowest_m, Some(88.0));
    // The whole 12 m down to the bottom of the dip; 9.6 m of it back up, the rest being under the 3 m threshold.
    let (ascent, descent) = (inserted.ascent_m.expect("a climb"), inserted.descent_m.expect("a fall"));
    assert!((descent - 12.0).abs() < 1e-9, "descent {descent}");
    assert!((ascent - 9.6).abs() < 1e-9, "ascent {ascent}");
}

#[test]
fn a_line_without_times_is_planned_and_left_alone() {
    let mut trip = walk(5, 5, |i| (i as f64 * 7.0, if i == 4 { 160.0 } else { 100.0 }));
    for point in &mut trip.segments[0].points {
        point.time_ms = None;
    }

    let totals = totals(&trip);

    assert_eq!((totals.highest_m, totals.ascent_m), (Some(160.0), Some(60.0)));
}
