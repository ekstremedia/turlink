//! The numbers: hand-checkable answers, breaks, routes, missing data, jumps and pauses, the JSON
//! shape, and the committed fixtures against what the manifest knows about them.

mod support;

use serde_json::Value;
use std::f64::consts::PI;
use support::{fixture, gpx, manifest, parse, point, ramp, stats_of, track};
use turlink_core::heights::highest_point;
use turlink_core::{EARTH_RADIUS_M, Point, Segment, Totals, Trip, TripStats, compute_stats, parse_gpx};

/// Metres in 0.0001 degrees of latitude on kart3d's sphere: the step of the hand-checkable walks.
const TENTH_MILLIDEGREE_M: f64 = EARTH_RADIUS_M * PI / 180.0 * 0.0001;

fn close(actual: f64, expected: f64, tolerance: f64, what: &str) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{what}: {actual} is not {expected} (+-{tolerance})"
    );
}

/// The trip's totals of a trip that has segments.
fn totals(stats: &TripStats) -> &Totals {
    stats.totals.as_ref().expect("a trip with segments has totals")
}

/// The trip's totals of GPX text with segments.
fn totals_of(text: &str) -> Totals {
    totals(&stats_of(text)).clone()
}

fn json(stats: &TripStats) -> Value {
    serde_json::to_value(stats).unwrap()
}

/// The keys of a JSON object, sorted: whether `serde_json` keeps them sorted or in insertion order
/// depends on a feature that other crates in the workspace switch on for everyone.
fn keys(value: &Value) -> Vec<&str> {
    let mut keys: Vec<&str> = value.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    keys
}

// ---------------------------------------------------------------------------------------------
// Known answers
// ---------------------------------------------------------------------------------------------

/// Eleven points 11.1195 m apart, ten seconds apart, up 5 m a point and back down. By hand:
/// distance is 10 steps; the median (window 5) turns the sharp top into a flat one (the peak 125
/// becomes 120 and the profile reads 100 105 110 115 120 120 120 115 110 105 100), and the mean of
/// three (ten seconds each way reach one neighbour) rounds its corners to 118 1/3. So the climb counts
/// 100 to 118 1/3 where the raw heights say 25, and the highest height shown is 120.
const UP_AND_DOWN: [f64; 11] = [
    100.0, 105.0, 110.0, 115.0, 120.0, 125.0, 120.0, 115.0, 110.0, 105.0, 100.0,
];

#[test]
fn a_walk_you_can_check_by_hand() {
    let stats = stats_of(&ramp(11.1195, &UP_AND_DOWN));
    let totals = totals(&stats);
    close(totals.distance_m, 10.0 * TENTH_MILLIDEGREE_M, 1e-6, "distance");
    close(totals.ascent_m.unwrap(), 55.0 / 3.0, 1e-9, "ascent");
    close(totals.descent_m.unwrap(), 55.0 / 3.0, 1e-9, "descent");
    assert_eq!((totals.highest_m, totals.lowest_m), (Some(120.0), Some(100.0)));
    assert_eq!(totals.point_count, 11);
    // Time: ten legs of ten seconds, never still.
    assert_eq!(totals.duration_s, Some(100.0));
    assert_eq!(stats.elapsed_s, Some(100.0));
    assert_eq!((totals.moving_time_s, totals.pause_time_s), (Some(100.0), Some(0.0)));
    close(
        totals.average_moving_speed_ms.unwrap(),
        TENTH_MILLIDEGREE_M / 10.0,
        1e-9,
        "average speed",
    );

    let series = &stats.segments[0].series;
    assert_eq!(series.distance_m.len(), 11);
    assert_eq!(series.distance_m[0], 0.0);
    close(
        series.distance_m[10],
        totals.distance_m,
        1e-9,
        "the series ends at the distance",
    );
    let speeds = series.speed_ms.as_ref().unwrap();
    assert_eq!(speeds[0], None, "nothing arrives at the first point");
    assert!(
        speeds[1..]
            .iter()
            .all(|speed| (speed.unwrap() - TENTH_MILLIDEGREE_M / 10.0).abs() < 1e-9)
    );
}

#[test]
fn the_median_and_the_threshold_decide_what_counts_as_a_climb() {
    // Heights that wobble by 2 m: below the 3 m threshold, so a flat walk has no climb.
    let wobble: Vec<f64> = (0..30).map(|i| 1000.0 + if i % 2 == 0 { 0.0 } else { 2.0 }).collect();
    let flat = totals_of(&ramp(10.0, &wobble));
    assert_eq!((flat.ascent_m, flat.descent_m), (Some(0.0), Some(0.0)));
    // One bad height (a spike in the profile) is removed by the median, so it counts for nothing.
    let mut spiked = vec![1000.0; 30];
    spiked[15] = 1050.0;
    let spike = totals_of(&ramp(10.0, &spiked));
    assert_eq!((spike.ascent_m, spike.descent_m), (Some(0.0), Some(0.0)));
    assert_eq!(spike.highest_m, Some(1000.0), "nor is it the highest point");
    // A real step of 40 m that lasts is counted in full.
    let mut step = vec![1000.0; 15];
    step.extend(vec![1040.0; 15]);
    let climb = totals_of(&ramp(10.0, &step));
    assert_eq!((climb.ascent_m, climb.descent_m), (Some(40.0), Some(0.0)));
    // Three metres exactly counts; two and a half does not.
    assert_eq!(
        totals_of(&ramp(10.0, &[100.0, 100.0, 103.0, 103.0, 103.0])).ascent_m,
        Some(3.0)
    );
    assert_eq!(
        totals_of(&ramp(10.0, &[100.0, 100.0, 102.5, 102.5, 102.5])).ascent_m,
        Some(0.0)
    );
}

#[test]
fn the_meridian_line_fixture_has_a_known_distance_and_an_ascent_the_median_shaves() {
    let stats = compute_stats(&parse_gpx(&fixture("meridian-line")).unwrap());
    let totals = totals(&stats);
    // 0.1 degrees of latitude: 11,119.5 m, to a metre.
    close(totals.distance_m, 11_119.5, 1.0, "distance");
    // The fixture's manifest gives the plain sums, 640 up and 150 down. The median filter shaves
    // each turning point by the step beside it: the peak (500) is read as 490 and the valley (350)
    // as 357.5, so 10 m of ascent and 7.5 m of descent go with each: 622.5 up and 132.5 down.
    assert_eq!((totals.ascent_m, totals.descent_m), (Some(622.5), Some(132.5)));
    assert_eq!((totals.highest_m, totals.lowest_m), (Some(590.0), Some(100.0)));
    assert_eq!(totals.duration_s, Some(8000.0));
}

// ---------------------------------------------------------------------------------------------
// Breaks
// ---------------------------------------------------------------------------------------------

#[test]
fn nothing_is_computed_across_a_break_between_segments() {
    // Two walks of 50 m, the second 2.5 km further north, 40 minutes later, 100 m higher.
    let first: Vec<String> = (0..6)
        .map(|i| point(i as f64 * 10.0, Some(100.0 + i as f64 * 10.0), Some(i * 10)))
        .collect();
    let second: Vec<String> = (0..6)
        .map(|i| {
            point(
                2500.0 + i as f64 * 10.0,
                Some(250.0 + i as f64 * 10.0),
                Some(2450 + i * 10),
            )
        })
        .collect();
    let stats = stats_of(&track(&[&first, &second]));

    let (a, b) = (&stats.segments[0].totals, &stats.segments[1].totals);
    close(a.distance_m, 50.0, 0.1, "first");
    close(b.distance_m, 50.0, 0.1, "second");
    let total = totals(&stats);
    close(
        total.distance_m,
        a.distance_m + b.distance_m,
        1e-9,
        "the total is the sum",
    );
    assert!(total.distance_m < 101.0, "the 2.5 km gap adds nothing");
    // The climb from 150 to 250 between them is not counted.
    assert_eq!(
        (a.ascent_m, b.ascent_m, total.ascent_m),
        (Some(50.0), Some(50.0), Some(100.0))
    );
    assert_eq!(total.descent_m, Some(0.0));
    // Time: the totals add the segments' durations; `elapsed_s` is the wall clock including the gap.
    assert_eq!(
        (a.duration_s, b.duration_s, total.duration_s),
        (Some(50.0), Some(50.0), Some(100.0))
    );
    assert_eq!(stats.elapsed_s, Some(2500.0));
    assert_eq!(total.moving_time_s, Some(100.0));
    // The series carry on from where the last one stopped, and the first point of a segment has no speed.
    let tail = &stats.segments[0].series;
    let head = &stats.segments[1].series;
    close(
        head.distance_m[0],
        *tail.distance_m.last().unwrap(),
        1e-9,
        "no jump in the graph at the break",
    );
    close(
        *head.distance_m.last().unwrap(),
        total.distance_m,
        1e-9,
        "the last segment ends at the total",
    );
    assert_eq!(head.speed_ms.as_ref().unwrap()[0], None);
    let speeds = head.speed_ms.as_ref().unwrap();
    assert!(
        speeds[1..]
            .iter()
            .all(|speed| speed.is_some_and(|speed| (speed - 1.0).abs() < 0.01))
    );
}

#[test]
fn the_two_segments_fixture_measures_each_side_and_not_the_gap() {
    let stats = compute_stats(&parse_gpx(&fixture("two-segments")).unwrap());
    let facts = &manifest()["fixtures"]["two-segments"]["facts"];
    for (segment, fact) in stats.segments.iter().zip(facts["segments"].as_array().unwrap()) {
        close(
            segment.totals.distance_m,
            fact["distanceM"].as_f64().unwrap(),
            0.1,
            "segment distance",
        );
        assert_eq!(segment.totals.point_count as u64, fact["pointCount"]);
    }
    let total = totals(&stats);
    close(
        total.distance_m,
        facts["distanceM"].as_f64().unwrap(),
        facts["distanceToleranceM"].as_f64().unwrap(),
        "distance",
    );
    let gap_m = facts["gapM"].as_f64().unwrap();
    assert!(total.distance_m < gap_m, "the {gap_m} m gap is not in the distance");
    // The wall clock is the manifest's duration; the sum of the two walks leaves out the 40 minutes between.
    assert_eq!(stats.elapsed_s, facts["durationS"].as_f64());
    assert_eq!(
        total.duration_s,
        Some(facts["durationS"].as_f64().unwrap() - facts["gapS"].as_f64().unwrap())
    );
}

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

#[test]
fn a_route_has_distance_and_heights_but_no_time_and_no_speed() {
    let stats = stats_of(&gpx(&format!(
        r#"<rte><name>Plan</name>{}</rte>"#,
        [(0.0, 1000.0), (100.0, 1010.0), (200.0, 1020.0), (300.0, 1010.0)]
            .iter()
            .map(|(north, ele)| point(*north, Some(*ele), Some(5)).replace("trkpt", "rtept"))
            .collect::<String>()
    )));
    let route = &stats.routes[0];
    assert_eq!(route.name.as_deref(), Some("Plan"));
    close(route.stats.totals.distance_m, 300.0, 0.1, "distance");
    // Median-filtered profile 1000 1010 1010 1010: one rise of 10 m.
    assert_eq!(
        (route.stats.totals.ascent_m, route.stats.totals.descent_m),
        (Some(10.0), Some(0.0))
    );
    assert_eq!(
        (route.stats.totals.highest_m, route.stats.totals.lowest_m),
        (Some(1020.0), Some(1000.0))
    );
    // Even a time in the file is not read for a plan.
    let t = &route.stats.totals;
    assert_eq!(
        (t.duration_s, t.moving_time_s, t.pause_time_s, t.average_moving_speed_ms),
        (None, None, None, None)
    );
    assert_eq!(route.stats.series.speed_ms, None);
    assert_eq!(route.stats.series.distance_m.len(), 4);

    let value = json(&stats);
    let route = &value["routes"][0];
    for key in ["durationS", "movingTimeS", "pauseTimeS", "averageMovingSpeedMs"] {
        assert!(route.get(key).is_none(), "{key} must be absent, not zero");
    }
    assert!(route["series"].get("speedMs").is_none());
    assert_eq!(value["segments"], serde_json::json!([]));
}

#[test]
fn a_file_with_no_segments_has_no_trip_totals_and_still_has_its_routes() {
    let stats = stats_of(&gpx(&format!(
        "<rte>{}</rte>",
        [0.0, 100.0, 200.0]
            .iter()
            .map(|north| point(*north, Some(1000.0), None).replace("trkpt", "rtept"))
            .collect::<String>()
    )));
    assert_eq!(stats.totals, None, "nothing was walked: no 0 m, no 0 points");
    assert_eq!(stats.elapsed_s, None);
    close(
        stats.routes[0].stats.totals.distance_m,
        200.0,
        0.1,
        "the route is measured",
    );

    // In the JSON the trip's own keys are absent; the two lists are there, empty or not, and the
    // routes' sum is there because there is a route.
    let value = json(&stats);
    assert_eq!(keys(&value), ["routeTotals", "routes", "segments"]);
    assert_eq!(value["segments"], serde_json::json!([]));
    assert_eq!(value["routes"][0]["distanceM"].as_f64().map(f64::round), Some(200.0));
    // And the same for a trip that holds nothing at all.
    assert_eq!(keys(&json(&compute_stats(&Trip::default()))), ["routes", "segments"]);
}

/// Two routes of 200 m and 100 m, one of them 20 m higher than the other.
fn two_routes() -> String {
    let route = |norths: &[f64], base: f64| {
        let points: String = norths
            .iter()
            .map(|north| point(*north, Some(base + north / 10.0), None).replace("trkpt", "rtept"))
            .collect();
        format!("<rte>{points}</rte>")
    };
    gpx(&format!(
        "{}{}",
        route(&[0.0, 100.0, 200.0], 1000.0),
        route(&[0.0, 100.0], 1020.0)
    ))
}

#[test]
fn the_routes_are_summed_like_the_segments_and_a_plan_is_not_a_walk() {
    let stats = stats_of(&two_routes());
    let sum = stats.route_totals.as_ref().expect("two routes have a sum");

    close(sum.distance_m, 300.0, 0.2, "the lengths add up");
    assert_eq!(sum.point_count, 5);
    // Heights are summed per route (20 m up in the first, 10 in the second; the second starts at
    // 1020 m where the first ended, and that is no climb across the gap); the extremes are the file's.
    assert_eq!((sum.ascent_m, sum.descent_m), (Some(30.0), Some(0.0)));
    assert_eq!((sum.highest_m, sum.lowest_m), (Some(1030.0), Some(1000.0)));
    assert_eq!(
        (
            sum.duration_s,
            sum.moving_time_s,
            sum.pause_time_s,
            sum.average_moving_speed_ms
        ),
        (None, None, None, None)
    );
    // Each route is still measured from 0 m, and none of it is the trip's own numbers.
    assert_eq!(stats.routes[1].stats.series.distance_m[0], 0.0);
    assert_eq!(stats.totals, None);
}

#[test]
fn without_a_route_there_is_no_route_sum_in_the_json() {
    let walked = stats_of(&track(&[&[
        point(0.0, Some(10.0), None),
        point(10.0, Some(12.0), None),
    ]]));
    assert_eq!(walked.route_totals, None);
    assert!(json(&walked).get("routeTotals").is_none());
    // The whole of an empty trip is still the two lists.
    assert_eq!(
        serde_json::to_string(&compute_stats(&Trip::default())).unwrap(),
        r#"{"segments":[],"routes":[]}"#
    );
}

#[test]
fn the_route_fixture_measures_as_the_manifest_says() {
    let stats = compute_stats(&parse_gpx(&fixture("route-only")).unwrap());
    let facts = &manifest()["fixtures"]["route-only"]["facts"];
    let route = &stats.routes[0].stats.totals;
    close(
        route.distance_m,
        facts["distanceM"].as_f64().unwrap(),
        facts["distanceToleranceM"].as_f64().unwrap(),
        "distance",
    );
    assert_eq!(
        (route.lowest_m, route.highest_m),
        (facts["minEleM"].as_f64(), facts["maxEleM"].as_f64())
    );
    // A file with only a route has no trip of its own: the totals are of recorded segments.
    assert_eq!((stats.totals, stats.elapsed_s), (None, None));
}

// ---------------------------------------------------------------------------------------------
// Missing data
// ---------------------------------------------------------------------------------------------

#[test]
fn a_track_without_times_has_distance_and_heights_but_nothing_timed() {
    let stats = compute_stats(&parse_gpx(&fixture("no-times")).unwrap());
    let totals = totals(&stats);
    assert!(totals.distance_m > 1000.0 && totals.ascent_m.is_some() && totals.highest_m.is_some());
    assert_eq!(
        (
            totals.duration_s,
            totals.moving_time_s,
            totals.pause_time_s,
            totals.average_moving_speed_ms,
            stats.elapsed_s
        ),
        (None, None, None, None, None)
    );
    assert_eq!(stats.segments[0].series.speed_ms, None);
    let value = json(&stats);
    for key in [
        "durationS",
        "movingTimeS",
        "pauseTimeS",
        "averageMovingSpeedMs",
        "elapsedS",
    ] {
        assert!(value.get(key).is_none(), "{key} must be absent, not zero");
        assert!(value["segments"][0].get(key).is_none(), "{key} (segment)");
    }
    assert!(value["segments"][0]["series"].get("speedMs").is_none());
}

#[test]
fn a_track_without_heights_has_no_ascent_descent_highest_or_lowest() {
    let stats = compute_stats(&parse_gpx(&fixture("no-heights")).unwrap());
    let totals = totals(&stats);
    assert_eq!(
        (totals.ascent_m, totals.descent_m, totals.highest_m, totals.lowest_m),
        (None, None, None, None)
    );
    assert!(totals.distance_m > 1000.0 && totals.duration_s == Some(995.0));
    let value = json(&stats);
    for key in ["ascentM", "descentM", "highestM", "lowestM"] {
        assert!(value.get(key).is_none(), "{key} must be absent, not zero");
    }
}

#[test]
fn unknown_values_are_never_written_as_zero_in_json() {
    // Everything unknown at once: one point, no height, no time.
    let stats = stats_of(&track(&[&[point(0.0, None, None)]]));
    let value = json(&stats);
    assert_eq!(keys(&value), ["distanceM", "pointCount", "routes", "segments"]);
    // Known zeros stay: a single point has travelled 0 m.
    assert_eq!(
        (value["distanceM"].as_f64(), value["pointCount"].as_u64()),
        (Some(0.0), Some(1))
    );
    let segment = &value["segments"][0];
    assert_eq!(keys(segment), ["distanceM", "pointCount", "series"]);
    assert_eq!(keys(&segment["series"]), ["distanceM"]);
    // And the whole of it, as text: nothing but the known zeros.
    let text = serde_json::to_string(&stats).unwrap();
    for word in [
        "ascent", "descent", "highest", "lowest", "duration", "moving", "pause", "average", "elapsed", "speed", "null",
    ] {
        assert!(!text.contains(word), "{word} in {text}");
    }
}

#[test]
fn one_timed_point_has_no_duration_where_kart3d_says_zero() {
    let points = [
        point(0.0, Some(10.0), Some(0)),
        point(10.0, Some(11.0), None),
        point(20.0, Some(12.0), None),
    ];
    let stats = stats_of(&track(&[&points]));
    let totals = totals(&stats);
    assert_eq!(totals.duration_s, None);
    assert_eq!(stats.elapsed_s, None);
    assert_eq!(totals.moving_time_s, None, "no stretch has a time at both ends");
    assert!(totals.distance_m > 19.0);
}

#[test]
fn a_segment_of_one_timed_point_still_stretches_the_wall_clock_of_the_file() {
    // A walk of 50 s, then a segment of a single timed point 10,000 s after the start.
    let walk: Vec<String> = (0..6).map(|i| point(i as f64 * 10.0, None, Some(i * 10))).collect();
    let lone = [point(5000.0, None, Some(10_000))];
    let stats = stats_of(&track(&[&walk, &lone]));
    assert_eq!(
        stats.elapsed_s,
        Some(10_000.0),
        "the lone time is the last time of the file"
    );
    let totals = totals(&stats);
    assert_eq!(
        totals.duration_s,
        Some(50.0),
        "the lone point has no duration of its own"
    );
    assert_eq!(stats.segments[1].totals.duration_s, None);

    // Two segments of one timed point each: the file has two times, so the wall clock is known and
    // the sums over segments (which need two points in one segment) are not.
    let (first, second) = ([point(0.0, None, Some(100))], [point(900.0, None, Some(160))]);
    let stats = stats_of(&track(&[&first, &second]));
    assert_eq!(stats.elapsed_s, Some(60.0));
    assert_eq!(stats.totals.as_ref().unwrap().duration_s, None);
    // One timed point in the whole file is still no time at all.
    assert_eq!(stats_of(&track(&[&first])).elapsed_s, None);
}

#[test]
fn a_segment_of_one_point_has_no_distance_to_speak_of_and_nothing_else() {
    let lone = [point(0.0, Some(500.0), Some(0))];
    let stats = stats_of(&track(&[&lone]));
    let totals = totals(&stats);
    assert_eq!((totals.point_count, totals.distance_m), (1, 0.0));
    // Heights are known: highest and lowest are that one height. A climb needs two.
    assert_eq!(
        (totals.highest_m, totals.lowest_m, totals.ascent_m, totals.descent_m),
        (Some(500.0), Some(500.0), None, None)
    );
    assert_eq!(
        (totals.duration_s, totals.moving_time_s, totals.average_moving_speed_ms),
        (None, None, None)
    );
    assert_eq!(stats.segments[0].series.distance_m, [0.0]);
    assert_eq!(stats.segments[0].series.speed_ms, None);
}

#[test]
fn a_one_point_segment_beside_a_real_one_changes_nothing() {
    let walk: Vec<String> = (0..5)
        .map(|i| point(i as f64 * 10.0, Some(100.0), Some(i * 10)))
        .collect();
    let lone = [point(5000.0, Some(900.0), Some(10_000))];
    let alone = totals_of(&track(&[&walk]));
    let both = totals_of(&track(&[&walk, &lone]));
    assert_eq!(both.distance_m, alone.distance_m);
    assert_eq!(both.ascent_m, alone.ascent_m);
    assert_eq!(both.duration_s, alone.duration_s);
    assert_eq!(both.highest_m, Some(900.0), "its height is still a height");
}

#[test]
fn an_empty_trip_computes_to_nothing_at_all() {
    let stats = compute_stats(&Trip::default());
    assert_eq!(stats.totals, None);
    assert!(stats.segments.is_empty() && stats.routes.is_empty());
    assert_eq!(serde_json::to_string(&stats).unwrap(), r#"{"segments":[],"routes":[]}"#);
}

#[test]
fn heights_missing_on_some_points_are_skipped_and_do_not_break_the_run() {
    // A 40 m step in the middle of a 30-point walk, with every third point lacking its height.
    let points: Vec<String> = (0..30)
        .map(|i| {
            let height = if i < 15 { 1000.0 } else { 1040.0 };
            point(i as f64 * 10.0, (i % 3 != 1).then_some(height), Some(i * 10))
        })
        .collect();
    let totals = totals_of(&track(&[&points]));
    assert_eq!((totals.ascent_m, totals.descent_m), (Some(40.0), Some(0.0)));
    assert_eq!((totals.highest_m, totals.lowest_m), (Some(1040.0), Some(1000.0)));
    assert_eq!(totals.point_count, 30, "the points are still points");
    close(totals.distance_m, 290.0, 0.1, "the legs over them are measured");

    // A single height among the gaps is a highest and lowest point and no climb.
    let sparse: Vec<String> = (0..5)
        .map(|i| point(i as f64 * 10.0, (i == 2).then_some(777.0), Some(i * 10)))
        .collect();
    let totals = totals_of(&track(&[&sparse]));
    assert_eq!((totals.highest_m, totals.lowest_m), (Some(777.0), Some(777.0)));
    assert_eq!((totals.ascent_m, totals.descent_m), (None, None));
}

#[test]
fn a_leg_across_the_antimeridian_is_short() {
    // 0.001 degrees of longitude either side of 180 on the equator: 111.2 m, not 40,000 km.
    let mut west = Point::new(0.0, 179.9995);
    let mut east = Point::new(0.0, -179.9995);
    (west.time_ms, east.time_ms) = (Some(0), Some(100_000));
    let trip = Trip {
        segments: vec![Segment {
            points: vec![west, east],
        }],
        ..Trip::default()
    };
    let stats = compute_stats(&trip);
    close(
        totals(&stats).distance_m,
        EARTH_RADIUS_M * PI / 180.0 * 0.001,
        1e-6,
        "distance",
    );
    assert!(totals(&stats).distance_m < 112.0);
}

#[test]
fn equal_and_backwards_times_make_no_speed_and_no_infinity() {
    let points = [
        point(0.0, None, Some(0)),
        point(10.0, None, Some(0)),
        point(20.0, None, Some(10)),
        point(30.0, None, Some(5)),
        point(40.0, None, Some(15)),
    ];
    let stats = stats_of(&track(&[&points]));
    let speeds = stats.segments[0].series.speed_ms.clone().unwrap();
    assert_eq!(speeds[1], None, "the same second");
    assert_eq!(speeds[3], None, "back in time");
    assert!(speeds[2].is_some() && speeds[4].is_some());
    let text = serde_json::to_string(&stats).unwrap();
    assert!(!text.contains("inf") && !text.contains("NaN"), "{text}");
}

// ---------------------------------------------------------------------------------------------
// GPS spikes
// ---------------------------------------------------------------------------------------------

#[test]
fn a_spike_keeps_its_distance_and_is_smoothed_out_of_the_graphs() {
    // Dropping a point is the visitor's decision (the page offers it), so until then its legs are in the
    // distance, as in kart3d and the manifest. The height and speed shown are smoothed (R48).
    let mut walk: Vec<String> = (0..8)
        .map(|i| point(i as f64 * 10.0, Some(1000.0), Some(i * 10)))
        .collect();
    // Point 4 is 2 km away and 5000 m high, for one reading.
    walk[4] = point(2000.0, Some(5000.0), Some(40));
    let stats = stats_of(&track(&[&walk]));
    let totals = totals(&stats);
    assert_eq!(totals.point_count, 8);
    // Two legs of about 1.96 km out and back, and five of 10 m.
    close(
        totals.distance_m,
        2.0 * 1960.0 + 50.0,
        5.0,
        "the spike's legs are in the distance",
    );
    assert_eq!(totals.highest_m, Some(1000.0));
    let series = &stats.segments[0].series;
    let speeds = series.speed_ms.as_ref().unwrap();
    assert!(
        speeds[4].unwrap() < 2.0,
        "the speed graph does not show the jump: {:?}",
        speeds[4]
    );
}

#[test]
fn the_example_trips_distance_is_the_manifests_spike_included() {
    let stats = compute_stats(&parse_gpx(&fixture("jotunheimen")).unwrap());
    let facts = &manifest()["fixtures"]["jotunheimen"]["facts"];
    close(
        totals(&stats).distance_m,
        facts["distanceM"].as_f64().unwrap(),
        facts["distanceToleranceM"].as_f64().unwrap(),
        "distance, the spike's 3 km included",
    );
    // The spike is in the distance and is offered for removal; the speed graph does not show it.
    let series = &stats.segments[0].series;
    let index = facts["spike"]["index"].as_u64().unwrap() as usize;
    let speeds = series.speed_ms.as_ref().unwrap();
    assert!(speeds[index].unwrap() < 3.0, "{:?}", speeds[index]);
    assert!(series.distance_m[index] - series.distance_m[index - 1] > 1400.0);
    let spikes = turlink_core::find_spikes(&parse_gpx(&fixture("jotunheimen")).unwrap());
    assert_eq!(spikes.iter().map(|spike| spike.first).collect::<Vec<_>>(), [index]);
}

// ---------------------------------------------------------------------------------------------
// Moving and pausing
// ---------------------------------------------------------------------------------------------

#[test]
fn a_rest_is_pause_time_and_not_moving_time() {
    // Walk 4 legs of 12 m (1.2 m/s), stand at 48 m for 120 s (a fix every 10 s), walk 5 more legs.
    let mut points: Vec<String> = (0..=4).map(|i| point(i as f64 * 12.0, None, Some(i * 10))).collect();
    points.extend((1..=12).map(|j| point(48.0, None, Some(40 + j * 10))));
    points.extend((1..=5).map(|k| point(48.0 + k as f64 * 12.0, None, Some(160 + k * 10))));
    let totals = totals_of(&track(&[&points]));
    assert_eq!(totals.duration_s, Some(210.0), "the pause is part of the duration");
    assert_eq!(totals.pause_time_s, Some(120.0));
    assert_eq!(totals.moving_time_s, Some(90.0));
    // 9 legs of 12 m while moving, in 90 s.
    close(
        totals.average_moving_speed_ms.unwrap(),
        108.0 / 90.0,
        0.001,
        "average moving speed",
    );
    close(totals.distance_m, 108.0, 0.1, "distance");
}

#[test]
fn a_stop_has_a_measured_anchor_and_never_combines_separate_rests() {
    let trip = walk([
        (0.0, 0),
        (50.0, 10_000),
        (50.0, 130_000),
        (130.0, 200_000),
        (130.0, 500_000),
    ]);
    assert_eq!(compute_stats(&trip).segments[0].longest_pause, Some((3, 300_000)));
}

#[test]
fn a_pause_does_not_reach_across_a_break() {
    // Standing for 40 s at the end of one segment and 40 s at the start of the next is two short
    // stops, not one pause of 80 s.
    let end: Vec<String> = (0..=4).map(|i| point(0.0, None, Some(i * 10))).collect();
    let start: Vec<String> = (0..=4).map(|i| point(0.0, None, Some(50 + i * 10))).collect();
    let totals = totals_of(&track(&[&end, &start]));
    assert_eq!(totals.pause_time_s, Some(0.0));
    assert_eq!(totals.moving_time_s, Some(80.0));
}

/// A hand-built trip of one segment from `(metres north of 61.5 N, milliseconds)` fixes, for the
/// cases a GPX text would make unreadable (thousands of fixes, extreme times, a fraction of a second).
fn walk(fixes: impl IntoIterator<Item = (f64, i64)>) -> Trip {
    let points = fixes
        .into_iter()
        .map(|(north_m, millis)| {
            let mut point = Point::new(61.5 + north_m / 111_195.0, 8.8);
            point.time_ms = Some(millis);
            point
        })
        .collect();
    Trip {
        segments: vec![Segment { points }],
        ..Trip::default()
    }
}

#[test]
fn a_dense_stationary_file_is_one_long_pause_and_is_found_quickly() {
    // 200,000 fixes a millisecond apart on one spot: 200 seconds of standing still. The pause
    // search once gave up on such a file (reporting it as moving at 0 m/s) after 7 seconds.
    let trip = walk((0..200_000).map(|i| (0.0, i)));
    let started = std::time::Instant::now();
    let stats = compute_stats(&trip);
    let took = started.elapsed();
    let totals = totals(&stats);
    assert_eq!(totals.duration_s, Some(199.999));
    assert_eq!(totals.pause_time_s, Some(199.999), "all of it is a pause");
    assert_eq!(totals.moving_time_s, Some(0.0));
    assert_eq!(totals.average_moving_speed_ms, None, "no moving time, no speed");
    assert!(took.as_secs_f64() < 2.0, "took {took:?}");
}

#[test]
fn a_dense_file_that_moves_slowly_is_measured_in_linear_time() {
    // A fix a millisecond and a millimetre: 1 m/s for 120 s, every fix near hundreds of thousands
    // of others for the pause search. Compared one by one, that is over a billion distances (27 s
    // in a release build); the search looks at a fix every 200 ms instead.
    let trip = walk((0..120_000).map(|i| (i as f64 * 0.001, i)));
    let started = std::time::Instant::now();
    let stats = compute_stats(&trip);
    let took = started.elapsed();
    let totals = totals(&stats);
    assert_eq!(totals.pause_time_s, Some(0.0));
    assert_eq!(totals.moving_time_s, Some(119.999));
    close(totals.average_moving_speed_ms.unwrap(), 1.0, 0.01, "a metre a second");
    assert!(took.as_secs_f64() < 2.0, "took {took:?}");
}

#[test]
fn the_example_trips_pause_is_found() {
    let stats = compute_stats(&parse_gpx(&fixture("jotunheimen")).unwrap());
    let pause = &manifest()["fixtures"]["jotunheimen"]["facts"]["pause"];
    let total = totals(&stats);
    let (made, found) = (pause["durationS"].as_f64().unwrap(), total.pause_time_s.unwrap());
    // The pause found starts as soon as the walker is within 10 m of where it stopped, a few
    // seconds before the six minutes the fixture added. Nothing else is a pause: the spike at
    // point 1100 is two long legs in a few seconds, which is moving (a second pause would be at
    // least a minute more).
    assert!(found >= made && found < made + 30.0, "{found} for a pause of {made}");
    let duration = total.duration_s.unwrap();
    assert_eq!(
        total.moving_time_s.unwrap() + found,
        duration,
        "moving and pause time split the duration exactly"
    );
    // Average moving speed is a walker's, and a little higher than distance over duration: the
    // spike's 3 km are in the distance, as the file says, which is why the bounds are wide.
    let average = total.average_moving_speed_ms.unwrap();
    assert!(
        average > total.distance_m / duration && (0.8..2.0).contains(&average),
        "{average}"
    );
}

#[test]
fn a_clock_that_runs_back_cannot_make_moving_and_pause_time_longer_than_the_duration() {
    // 100 s of walking, then the clock wraps back to 50 s and runs on to 100 s again. The two
    // timed runs overlap: 150 s of runs inside a duration (latest minus earliest time) of 100 s,
    // so moving time is cut to the duration.
    let fixes = (0..=10)
        .map(|i| (i as f64 * 10.0, i * 10_000))
        .chain((1..=6).map(|i| (100.0 + i as f64 * 10.0, 40_000 + i * 10_000)));
    let stats = compute_stats(&walk(fixes));
    let totals = totals(&stats);
    assert_eq!(totals.duration_s, Some(100.0));
    assert_eq!(totals.moving_time_s, Some(100.0), "capped at the duration");
    assert_eq!(totals.pause_time_s, Some(0.0));
    let speeds = stats.segments[0].series.speed_ms.as_ref().unwrap();
    assert_eq!(speeds[11], None, "the leg back in time has no speed");

    // Legs the clock cannot time (a point without a time) leave a gap in the sum instead:
    // moving and pause time are then less than the duration, never more.
    let mut trip = walk((0..=10).map(|i| (i as f64 * 10.0, i * 10_000)));
    trip.segments[0].points[5].time_ms = None;
    let totals = compute_stats(&trip).totals.unwrap();
    assert_eq!(totals.duration_s, Some(100.0));
    let split = totals.moving_time_s.unwrap() + totals.pause_time_s.unwrap();
    assert!(
        split < 100.0,
        "the two legs around the untimed point are unmeasured: {split}"
    );
}

#[test]
fn time_is_summed_in_whole_milliseconds_so_nothing_is_left_over() {
    // Fractional seconds that a float sum would smear: 0.1 s legs.
    let tenths = walk((0..=30).map(|i| (i as f64 * 0.05, i * 100)));
    let totals = compute_stats(&tenths).totals.unwrap();
    assert_eq!(totals.duration_s, Some(3.0));
    assert_eq!(totals.moving_time_s, Some(3.0));
    assert_eq!(totals.pause_time_s, Some(0.0));

    // Two pauses that share a fix, with times that are not whole seconds: 0 to 60.001 s at one
    // place, 60.001 to 120.002 s at the place the first ended (4 m on). All of it is pause, and
    // the moving time is exactly nothing, not a rounding error either side of it.
    let adjacent = walk([(0.0, 0), (2.0, 30_001), (4.0, 60_001), (6.0, 90_002), (8.0, 120_002)]);
    let stats = compute_stats(&adjacent);
    let totals = stats.totals.as_ref().unwrap();
    assert_eq!(totals.duration_s, Some(120.002));
    assert_eq!(totals.pause_time_s, Some(120.002));
    assert_eq!(totals.moving_time_s, Some(0.0), "never negative");
    assert_eq!(totals.average_moving_speed_ms, None);
    assert!(
        !serde_json::to_string(&stats).unwrap().contains("-0.0"),
        "no negative zero"
    );

    // A pause that ends a millisecond before the track does: one millisecond of moving.
    let nearly = walk([(0.0, 0), (0.0, 60_000), (30.0, 60_001)]);
    let totals = compute_stats(&nearly).totals.unwrap();
    assert_eq!(totals.pause_time_s, Some(60.0));
    assert_eq!(totals.moving_time_s, Some(0.001));
}

#[test]
fn a_trip_cannot_panic_the_computation_with_times_or_positions_it_cannot_use() {
    // Times at both ends of the i64 range: differences saturate instead of overflowing.
    for times in [
        vec![i64::MIN, 0, i64::MAX],
        vec![i64::MAX, i64::MIN],
        vec![i64::MIN, i64::MAX, i64::MIN, i64::MAX],
        vec![i64::MAX, i64::MAX],
    ] {
        let trip = walk(times.iter().enumerate().map(|(i, &t)| (i as f64 * 5.0, t)));
        let stats = compute_stats(&trip);
        let text = serde_json::to_string(&stats).unwrap();
        assert!(!text.contains("NaN") && !text.contains("inf"), "{times:?}: {text}");
        let totals = totals(&stats);
        assert!(totals.duration_s.is_none_or(|duration| duration >= 0.0), "{times:?}");
        assert!(totals.moving_time_s.is_none_or(|moving| moving >= 0.0), "{times:?}");
    }

    // A position that is not a number is a point that is nowhere: counted, and nothing else. It
    // breaks the track, so there is no leg from either side of it, and nothing becomes `null`.
    let mut points: Vec<Point> = (0..5).map(|i| Point::new(61.5 + i as f64 * 1e-4, 8.8)).collect();
    points[2] = Point::new(f64::NAN, 8.8);
    points.push(Point::new(61.5, f64::INFINITY));
    points.push(Point::new(61.5, 8.8));
    for point in &mut points {
        point.ele = Some(if point.lat.is_finite() { 100.0 } else { f64::NAN });
    }
    let trip = Trip {
        segments: vec![Segment { points }],
        ..Trip::default()
    };
    let stats = compute_stats(&trip);
    let totals = totals(&stats);
    assert_eq!(totals.point_count, 7);
    // Legs 0-1 and 3-4 only: two steps of 0.0001 degrees.
    close(
        totals.distance_m,
        2.0 * TENTH_MILLIDEGREE_M,
        1e-6,
        "distance of the usable legs",
    );
    assert_eq!((totals.highest_m, totals.lowest_m), (Some(100.0), Some(100.0)));
    let text = serde_json::to_string(&stats).unwrap();
    assert!(!text.contains("NaN"), "{text}");
    let numbers = serde_json::to_string(&stats.totals).unwrap();
    assert!(!numbers.contains("null"), "unknown is absent, never null: {numbers}");
    // In a series a point that is nowhere has no height, and the series keeps its length.
    assert_eq!(
        stats.segments[0].series.ele_m,
        Some(vec![
            Some(100.0),
            Some(100.0),
            None,
            Some(100.0),
            Some(100.0),
            None,
            Some(100.0)
        ])
    );
    // The graph stays as long as the points.
    assert_eq!(stats.segments[0].series.distance_m.len(), 7);
    assert!(
        stats.segments[0]
            .series
            .distance_m
            .iter()
            .all(|metres| metres.is_finite())
    );
}

// ---------------------------------------------------------------------------------------------
// Fixtures against the manifest
// ---------------------------------------------------------------------------------------------

#[test]
fn every_fixtures_totals_match_the_manifest_within_its_tolerance() {
    let manifest = manifest();
    let mut checked = 0;
    for (name, entry) in manifest["fixtures"].as_object().unwrap() {
        if entry["expect"] != "ok" || entry["committed"] != true {
            continue;
        }
        let facts = &entry["facts"];
        let stats = compute_stats(&parse_gpx(&fixture(name)).unwrap());
        if facts["kind"] == "waypoints" {
            // Nothing to measure: no segment, no route, so no totals at all.
            assert!(
                stats.totals.is_none() && stats.routes.is_empty(),
                "{name}: waypoints only"
            );
            checked += 1;
            continue;
        }
        let totals = if facts["kind"] == "route" {
            &stats.routes[0].stats.totals
        } else {
            totals(&stats)
        };

        // The example trip's manifest distance includes its spike, and so does the core's.
        close(
            totals.distance_m,
            facts["distanceM"].as_f64().unwrap(),
            facts["distanceToleranceM"].as_f64().unwrap(),
            &format!("{name} distance"),
        );
        if facts["hasHeights"] == true {
            let (highest, lowest) = (totals.highest_m.unwrap(), totals.lowest_m.unwrap());
            let (max, min) = (facts["maxEleM"].as_f64().unwrap(), facts["minEleM"].as_f64().unwrap());
            if facts["hasTimes"] == true {
                // Recorded: smoothed, so never outside the file's own heights.
                assert!(
                    highest <= max && lowest >= min,
                    "{name}: {lowest} to {highest} in {min} to {max}"
                );
            } else {
                assert_eq!(
                    (highest, lowest),
                    (max, min),
                    "{name}: a planned line is as the file says"
                );
            }
        } else {
            assert_eq!((totals.highest_m, totals.ascent_m), (None, None), "{name}: no heights");
        }
        if facts["hasTimes"] == true {
            assert_eq!(
                stats.elapsed_s,
                facts["durationS"].as_f64(),
                "{name}: first to last time"
            );
        } else {
            assert_eq!(stats.elapsed_s, None, "{name}: no times");
        }
        checked += 1;
    }
    assert!(checked >= 12, "only {checked} fixtures were checked");
}

#[test]
fn the_example_trip_has_the_heights_the_manifest_gives() {
    let totals = compute_stats(&parse_gpx(&fixture("jotunheimen")).unwrap())
        .totals
        .unwrap();
    // The file's own are 990.1 and 1993.9; smoothed (R48) they are a little inside.
    close(totals.lowest_m.unwrap(), 990.3, 0.05, "lowest");
    close(totals.highest_m.unwrap(), 1992.886, 0.001, "highest");
    assert_eq!(totals.point_count, 2820);
}

// ---------------------------------------------------------------------------------------------
// The JSON
// ---------------------------------------------------------------------------------------------

#[test]
fn the_json_is_camel_case_with_the_keys_pinned() {
    let stats = stats_of(&ramp(11.1195, &UP_AND_DOWN));
    let value = json(&stats);
    assert_eq!(
        keys(&value),
        [
            "ascentM",
            "averageMovingSpeedMs",
            "descentM",
            "distanceM",
            "durationS",
            "elapsedS",
            "highestM",
            "lowestM",
            "movingTimeS",
            "pauseTimeS",
            "pointCount",
            "routes",
            "segments"
        ]
    );
    assert_eq!(
        keys(&value["segments"][0]),
        [
            "ascentM",
            "averageMovingSpeedMs",
            "descentM",
            "distanceM",
            "durationS",
            "highestM",
            "lowestM",
            "movingTimeS",
            "pauseTimeS",
            "pointCount",
            "series"
        ]
    );
    assert_eq!(keys(&value["segments"][0]["series"]), ["distanceM", "eleM", "speedMs"]);
    // In an array an unknown entry is null (the array keeps its length); in an object it is absent.
    assert_eq!(value["segments"][0]["series"]["speedMs"][0], Value::Null);
    assert_eq!(value["highestM"], 120.0);
    assert_eq!(value["pointCount"], 11);
}

#[test]
fn the_parsed_trip_serialises_with_unknown_fields_left_out() {
    let trip = parse(&track(&[&[point(0.0, Some(10.0), None), point(10.0, None, None)]]));
    let value = serde_json::to_value(&trip).unwrap();
    assert_eq!(keys(&value["segments"][0]["points"][0]), ["ele", "lat", "lon"]);
    assert_eq!(keys(&value["segments"][0]["points"][1]), ["lat", "lon"]);
    assert_eq!(
        keys(&value),
        ["routes", "segments", "waypoints"],
        "no name when the file has none"
    );
}

/// The highest point of the trip's segments laid end to end, as the page counts them.
fn highest_of(text: &str) -> Option<usize> {
    let stats = stats_of(text);
    highest_point(stats.segments.iter().map(|segment| &segment.series))
}

#[test]
fn the_highest_point_is_counted_across_segments() {
    let text = track(&[
        &[point(0.0, Some(1000.0), None), point(10.0, Some(1010.0), None)],
        &[point(20.0, Some(1500.0), None), point(30.0, Some(1400.0), None)],
    ]);
    assert_eq!(
        highest_of(&text),
        Some(2),
        "the first point of the second segment is point 2 of the trip"
    );
    close(
        totals_of(&text).highest_m.unwrap(),
        1500.0,
        0.0,
        "the highest height it agrees with",
    );
}

#[test]
fn the_first_of_two_equally_high_points_is_the_highest_point() {
    // Without times the line is planned, and its heights are shown as the file has them.
    let points: Vec<String> = [100.0, 300.0, 200.0, 300.0]
        .iter()
        .enumerate()
        .map(|(i, &ele)| point(i as f64 * 10.0, Some(ele), None))
        .collect();
    assert_eq!(highest_of(&track(&[&points])), Some(1));
}

#[test]
fn a_point_without_a_height_is_skipped_and_no_heights_means_no_highest_point() {
    let text = track(&[&[
        point(0.0, None, None),
        point(10.0, Some(5.0), None),
        point(20.0, None, None),
    ]]);
    assert_eq!(highest_of(&text), Some(1));
    // Never point 0, never a height of 0 m: a track nobody measured the height of has no highest point.
    let flat = track(&[&[point(0.0, None, None), point(10.0, None, None)]]);
    assert_eq!(highest_of(&flat), None);
    assert_eq!(totals_of(&flat).highest_m, None);
    assert_eq!(highest_point([]), None);
}

#[test]
fn the_highest_point_of_the_jotunheimen_fixture_is_the_one_the_totals_name() {
    let trip = parse_gpx(&fixture("jotunheimen")).unwrap();
    let stats = compute_stats(&trip);
    let index = highest_point(stats.segments.iter().map(|segment| &segment.series)).unwrap();
    let all: Vec<Option<f64>> = stats
        .segments
        .iter()
        .flat_map(|segment| segment.series.ele_m.clone().unwrap())
        .collect();
    assert_eq!(
        all[index],
        stats.totals.as_ref().unwrap().highest_m,
        "the point and the number are one and the same"
    );
}

#[test]
fn the_same_input_always_gives_the_same_numbers() {
    let bytes = fixture("jotunheimen");
    let first = serde_json::to_string(&compute_stats(&parse_gpx(&bytes).unwrap())).unwrap();
    let second = serde_json::to_string(&compute_stats(&parse_gpx(&bytes).unwrap())).unwrap();
    assert_eq!(first, second);
}
