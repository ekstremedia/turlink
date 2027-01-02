//! A trip as a phone records it, not as a file stores it: fixes in the order they were taken, each with a mark
//! that says whether it starts a new segment (`docs/app-api.md`, "One point").
//!
//! Three things come from here, so that the server and the apps compute them once:
//!
//! * [`trip_from_fixes`]: the [`Trip`] the numbers are computed from (`compute_stats`) and the GPX file is
//!   written from (`write_gpx`). A fix with `new_segment` begins a segment; every segment is measured alone and
//!   the trip's numbers are the sums, so nothing is added for a break (a hidden zone, a restart, a deleted
//!   stretch).
//! * [`fold`]: what one more batch of fixes adds to a trip being recorded, worked out from the batch and the
//!   position of the last stored fix alone, so that a trip of 10,000 fixes costs the same per batch as one of 200.
//!   The distance, the span of time, the bounding box and the line it adds are the same numbers the whole trip
//!   gives when it is folded in one go (a test checks that, for every way of cutting a trip into batches).
//! * [`visible`]: the part of a track that is left when the first and the last metres are hidden (a name read
//!   from the map, a share that cuts its ends).
//!
//! Every function takes plain slices and does no I/O.

use std::ops::Range;

use crate::geo::distance_m;
use crate::model::{Point, Segment, Trip};
use crate::simplify::{importance, keep_above};

/// How far from the track the simplified line may be, in metres. The phone's own fixes are worse than that.
pub const LINE_TOLERANCE_M: f64 = 10.0;

/// One fix as the device recorded it. The other columns of a point (accuracy, speed, sensors) are for the
/// server's storage and are not in any of the numbers, so they are not here.
///
/// A drawn or planned line has no times and is not made of these: give the core a [`Trip`] whose points have none. A
/// made-up time would pass for a recording, and be smoothed as one.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Fix {
    /// Degrees north, -90 to 90.
    pub lat: f64,
    /// Degrees east, -180 to 180.
    pub lon: f64,
    /// Metres above mean sea level, if the device knew.
    pub ele: Option<f64>,
    /// When the fix was taken, in milliseconds since 1970-01-01T00:00:00Z.
    pub time_ms: i64,
    /// This fix starts a new segment: the line is not joined to the fix before it. On the first fix it means
    /// nothing, and no empty segment comes of it.
    pub new_segment: bool,
}

/// What a batch of fixes adds to a trip: see [`fold`].
#[derive(Debug, Clone, PartialEq)]
pub struct Fold {
    /// Metres the batch adds: its own legs and the leg from the last stored fix, unless a segment starts.
    pub distance_m: f64,
    /// The earliest and the latest `time_ms` of the batch.
    pub earliest_ms: i64,
    /// The latest `time_ms` of the batch.
    pub latest_ms: i64,
    /// `[west, south, east, north]` of the batch's fixes, in degrees.
    pub extent: [f64; 4],
    /// The line the batch adds, simplified to [`LINE_TOLERANCE_M`]: one part for each unbroken run of fixes
    /// (the first one starts at the last stored fix when the batch continues the track), as `(lon, lat)`
    /// vertices, two at least. A run of one fix is no line and is left out.
    pub line: Vec<Vec<(f64, f64)>>,
}

/// The trip these fixes make, one segment for each run that starts at a fix with `new_segment` (and at the
/// first fix), every fix with its time and height. The name is left for the caller.
///
/// ```
/// use turlink_core::{Fix, compute_stats, trip_from_fixes};
///
/// let fix = |lat, time_ms, new_segment| Fix { lat, lon: 10.0, ele: None, time_ms, new_segment };
/// // Two legs of about 111 m, then a break that is 5 km of nothing.
/// let fixes = [fix(60.0, 0, false), fix(60.001, 60_000, false), fix(60.05, 120_000, true), fix(60.051, 180_000, false)];
/// let trip = trip_from_fixes(&fixes);
///
/// assert_eq!(trip.segments.len(), 2);
/// let totals = compute_stats(&trip).totals.unwrap();
/// assert_eq!(totals.point_count, 4);
/// assert!((totals.distance_m - 222.4).abs() < 0.5);
/// ```
pub fn trip_from_fixes(fixes: &[Fix]) -> Trip {
    let mut segments: Vec<Segment> = Vec::new();
    for (index, fix) in fixes.iter().enumerate() {
        if index == 0 || fix.new_segment {
            segments.push(Segment::default());
        }
        let mut point = Point::new(fix.lat, fix.lon);
        point.ele = fix.ele;
        point.time_ms = Some(fix.time_ms);
        if let Some(segment) = segments.last_mut() {
            segment.points.push(point);
        }
    }

    Trip {
        segments,
        ..Trip::default()
    }
}

/// What `fixes`, a batch that follows the fix at `last` (`(lat, lon)`, or `None` for the first batch of a trip),
/// adds to the trip. `None` for an empty batch.
///
/// The batch's first fix is joined to `last` unless it starts a new segment, and every other fix to the one
/// before it unless it starts a new segment. Nothing before `last` is needed: that is what makes the work of
/// a batch independent of the length of the trip.
///
/// ```
/// use turlink_core::{Fix, fold};
///
/// let fix = |lat| Fix { lat, lon: 10.0, ele: None, time_ms: 0, new_segment: false };
/// let first = fold(None, &[fix(60.0), fix(60.001)]).unwrap();
/// let second = fold(Some((60.001, 10.0)), &[fix(60.002)]).unwrap();
///
/// // 111 m, then another 111 m: the second batch is joined to where the first ended.
/// assert!((first.distance_m + second.distance_m - 222.4).abs() < 0.5);
/// ```
pub fn fold(last: Option<(f64, f64)>, fixes: &[Fix]) -> Option<Fold> {
    let first = fixes.first()?;

    let mut distance_m = 0.0;
    let mut previous = last;
    let mut extent = [first.lon, first.lat, first.lon, first.lat];
    let (mut earliest_ms, mut latest_ms) = (first.time_ms, first.time_ms);
    // The runs of the batch, each the positions of one unbroken stretch. The first starts at `last` when the
    // batch continues the track, so that the line is joined across batches.
    let mut runs: Vec<Vec<Fix>> = vec![Vec::new()];
    if let (Some((lat, lon)), false) = (last, first.new_segment) {
        runs[0].push(Fix {
            lat,
            lon,
            ele: None,
            time_ms: first.time_ms,
            new_segment: false,
        });
    }

    for fix in fixes {
        if fix.new_segment && !runs.last().is_some_and(Vec::is_empty) {
            runs.push(Vec::new());
        }
        if !fix.new_segment
            && let Some((lat, lon)) = previous
        {
            distance_m += distance_m_between((lat, lon), (fix.lat, fix.lon));
        }
        previous = Some((fix.lat, fix.lon));
        extent = [
            extent[0].min(fix.lon),
            extent[1].min(fix.lat),
            extent[2].max(fix.lon),
            extent[3].max(fix.lat),
        ];
        earliest_ms = earliest_ms.min(fix.time_ms);
        latest_ms = latest_ms.max(fix.time_ms);
        if let Some(run) = runs.last_mut() {
            run.push(Fix {
                new_segment: false,
                ..*fix
            });
        }
    }

    let line = runs
        .iter()
        .map(|run| {
            let importance = importance(run);
            keep_above(&importance, LINE_TOLERANCE_M)
                .into_iter()
                .map(|index| (run[index].lon, run[index].lat))
                .collect::<Vec<_>>()
        })
        .filter(|part| part.len() >= 2)
        .collect();

    Some(Fold {
        distance_m,
        earliest_ms,
        latest_ms,
        extent,
        line,
    })
}

/// The index range of the fixes that are left when the first `hide_start_m` and the last `hide_end_m` metres of
/// the track are hidden. Metres are along the track, the way its distance is counted: the legs inside each
/// segment, nothing for a break. Empty (`0..0`) when the two ends together are more than the track.
///
/// A fix is left when it is at least `hide_start_m` from the start and at least `hide_end_m` from the end, so
/// hiding nothing (`0.0` and `0.0`) leaves every fix, a single one included.
///
/// ```
/// use turlink_core::{Fix, visible};
///
/// // Ten fixes, each about 111 m after the one before: a track of about 1,000 m.
/// let fixes: Vec<Fix> = (0..10)
///     .map(|i| Fix { lat: 60.0 + f64::from(i) * 0.001, lon: 10.0, ele: None, time_ms: 0, new_segment: false })
///     .collect();
///
/// assert_eq!(visible(&fixes, 0.0, 0.0), 0..10);
/// // Hiding 200 m at each end takes the first two fixes (0 m and 111 m) and the last two.
/// assert_eq!(visible(&fixes, 200.0, 200.0), 2..8);
/// assert_eq!(visible(&fixes, 600.0, 600.0), 0..0);
/// ```
pub fn visible(fixes: &[Fix], hide_start_m: f64, hide_end_m: f64) -> Range<usize> {
    // Metres along the track at each fix.
    let mut along = Vec::with_capacity(fixes.len());
    let mut travelled = 0.0;
    for (index, fix) in fixes.iter().enumerate() {
        if index > 0 && !fix.new_segment {
            travelled += distance_m_between((fixes[index - 1].lat, fixes[index - 1].lon), (fix.lat, fix.lon));
        }
        along.push(travelled);
    }
    if hide_start_m + hide_end_m > travelled {
        return 0..0;
    }

    let first = along.iter().position(|metres| *metres >= hide_start_m);
    let last = along.iter().rposition(|metres| *metres <= travelled - hide_end_m);
    match (first, last) {
        (Some(first), Some(last)) if first <= last => first..last + 1,
        _ => 0..0,
    }
}

/// Great-circle metres between two `(lat, lon)` positions: the core's own measure of a leg, the one [`fold`] and
/// [`visible`] add up. It is public so that a phone's screen (the web map's strip, the cut of a hidden zone) counts a
/// walk with the same number the saved trip will have, and nothing counts it twice in another language.
///
/// ```
/// let metres = turlink_core::distance_between((60.0, 10.0), (60.001, 10.0));
/// assert!((metres - 111.2).abs() < 0.1);
/// ```
pub fn distance_between(from: (f64, f64), to: (f64, f64)) -> f64 {
    distance_m_between(from, to)
}

fn distance_m_between(from: (f64, f64), to: (f64, f64)) -> f64 {
    distance_m(&Point::new(from.0, from.1), &Point::new(to.0, to.1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compute_stats;

    fn fix(lat: f64, lon: f64, time_ms: i64) -> Fix {
        Fix {
            lat,
            lon,
            ele: None,
            time_ms,
            new_segment: false,
        }
    }

    /// A walk of `count` fixes five seconds apart, wandering a little so that the line has corners, with a
    /// break after every `break_every` fixes (0 for none).
    fn walk(count: usize, break_every: usize) -> Vec<Fix> {
        (0..count)
            .map(|i| {
                let step = i as f64;
                Fix {
                    lat: 60.0 + step * 0.00012 + (step * 0.7).sin() * 0.00008,
                    lon: 10.0 + step * 0.00009 + (step * 0.3).cos() * 0.00012,
                    ele: Some(800.0 + (step * 0.2).sin() * 20.0),
                    time_ms: 1_766_052_000_000 + i as i64 * 5_000,
                    new_segment: break_every > 0 && i > 0 && i % break_every == 0,
                }
            })
            .collect()
    }

    #[test]
    fn a_trip_is_one_segment_for_every_fix_that_starts_one() {
        let mut fixes = walk(10, 0);
        fixes[0].new_segment = true; // a mark on the first fix means nothing
        fixes[4].new_segment = true;
        fixes[7].new_segment = true;

        let trip = trip_from_fixes(&fixes);

        let sizes: Vec<usize> = trip.segments.iter().map(|segment| segment.points.len()).collect();
        assert_eq!(sizes, vec![4, 3, 3]);
        assert_eq!(trip.segments[1].points[0].time_ms, Some(fixes[4].time_ms));
        assert_eq!(trip.segments[0].points[0].ele, fixes[0].ele);
        assert!(trip_from_fixes(&[]).segments.is_empty());
    }

    #[test]
    fn nothing_is_added_for_a_break() {
        let fixes = [
            fix(60.0, 10.0, 0),
            fix(60.001, 10.0, 5_000),
            Fix {
                new_segment: true,
                ..fix(60.5, 10.0, 600_000)
            },
            fix(60.501, 10.0, 605_000),
        ];

        let totals = compute_stats(&trip_from_fixes(&fixes)).totals.unwrap();

        // 111.2 m twice, and not the 55 km between the segments.
        assert!((totals.distance_m - 222.4).abs() < 0.5, "{}", totals.distance_m);
        assert_eq!(totals.point_count, 4);
    }

    #[test]
    fn a_trip_folded_in_batches_adds_up_to_the_trip_folded_whole() {
        let fixes = walk(120, 37);
        let whole = fold(None, &fixes).unwrap();
        let measured = compute_stats(&trip_from_fixes(&fixes)).totals.unwrap().distance_m;
        assert!(
            (whole.distance_m - measured).abs() < 1e-6,
            "the fold agrees with the core"
        );

        // Every way of cutting the walk in two, and into batches of 1, 7 and 50: the same numbers.
        let mut cuts: Vec<Vec<usize>> = (1..fixes.len()).map(|at| vec![at]).collect();
        cuts.extend([1, 7, 50].map(|size| (size..fixes.len()).step_by(size).collect()));
        for cut in cuts {
            let mut distance_m = 0.0;
            let mut extent: Option<[f64; 4]> = None;
            let (mut earliest, mut latest) = (i64::MAX, i64::MIN);
            let mut last = None;
            let mut start = 0;
            for end in cut.iter().copied().chain([fixes.len()]) {
                let batch = &fixes[start..end];
                let folded = fold(last, batch).unwrap();
                distance_m += folded.distance_m;
                earliest = earliest.min(folded.earliest_ms);
                latest = latest.max(folded.latest_ms);
                extent = Some(extent.map_or(folded.extent, |so_far| {
                    [
                        so_far[0].min(folded.extent[0]),
                        so_far[1].min(folded.extent[1]),
                        so_far[2].max(folded.extent[2]),
                        so_far[3].max(folded.extent[3]),
                    ]
                }));
                last = batch.last().map(|fix| (fix.lat, fix.lon));
                start = end;
            }

            assert!((distance_m - whole.distance_m).abs() < 1e-6, "distance of {cut:?}");
            assert_eq!(
                (earliest, latest),
                (whole.earliest_ms, whole.latest_ms),
                "time of {cut:?}"
            );
            assert_eq!(extent, Some(whole.extent), "extent of {cut:?}");
        }
    }

    #[test]
    fn a_batch_continues_the_line_from_the_last_stored_fix() {
        let fixes = walk(40, 0);
        let first = fold(None, &fixes[..20]).unwrap();
        assert_eq!(
            fold(Some((fixes[19].lat, fixes[19].lon)), &[]),
            None,
            "an empty batch adds nothing"
        );
        let second = fold(Some((fixes[19].lat, fixes[19].lon)), &fixes[20..]).unwrap();

        let end_of_first = first.line.last().and_then(|part| part.last()).copied();
        let start_of_second = second.line.first().and_then(|part| part.first()).copied();
        assert_eq!(end_of_first, Some((fixes[19].lon, fixes[19].lat)));
        assert_eq!(start_of_second, end_of_first, "joined, with no gap between the batches");
    }

    #[test]
    fn a_batch_that_starts_a_segment_is_not_joined_to_the_last_stored_fix() {
        let mut fixes = walk(10, 0);
        fixes[0].new_segment = true;
        fixes[0].lat += 0.05;

        let folded = fold(Some((60.0, 10.0)), &fixes).unwrap();

        // Neither the distance nor the line reaches back across the break.
        let own = fold(None, &fixes).unwrap();
        assert!((folded.distance_m - own.distance_m).abs() < 1e-9);
        assert_ne!(folded.line[0][0], (10.0, 60.0));
    }

    #[test]
    fn a_line_is_simplified_and_a_single_fix_is_no_line() {
        // A straight walk of 100 fixes is a line of two vertices.
        let straight: Vec<Fix> = (0..100)
            .map(|i| fix(60.0 + f64::from(i) * 0.0001, 10.0, i64::from(i) * 5_000))
            .collect();
        let line = fold(None, &straight).unwrap().line;
        assert_eq!(line.len(), 1);
        assert_eq!(line[0].len(), 2);
        assert_eq!(line[0][0], (10.0, 60.0));
        assert!((line[0][1].1 - 60.0099).abs() < 1e-9);

        assert_eq!(
            fold(None, &[fix(60.0, 10.0, 0)]).unwrap().line,
            Vec::<Vec<(f64, f64)>>::new()
        );
        // A segment of one fix between two others is no line either; the others are.
        let mut fixes = walk(9, 0);
        fixes[4].new_segment = true;
        fixes[5].new_segment = true;
        assert_eq!(fold(None, &fixes).unwrap().line.len(), 2);
    }

    #[test]
    fn what_is_hidden_is_counted_along_the_track_and_not_across_a_break() {
        // Two segments of five fixes, each about 444 m, 55 km apart: a track of 888 m.
        let mut fixes: Vec<Fix> = (0..5).map(|i| fix(60.0 + f64::from(i) * 0.001, 10.0, 0)).collect();
        fixes.extend((0..5).map(|i| fix(60.5 + f64::from(i) * 0.001, 10.0, 0)));
        fixes[5].new_segment = true;

        // Fixes along the track: 0, 111, 222, 333, 445, then 445, 556, 667, 778, 889.
        assert_eq!(visible(&fixes, 200.0, 200.0), 2..8);
        assert_eq!(visible(&fixes, 0.0, 0.0), 0..10);
    }

    #[test]
    fn a_track_shorter_than_what_is_hidden_has_nothing_visible() {
        let fixes = walk(10, 0);

        assert_eq!(visible(&fixes, 10_000.0, 0.0), 0..0);
        assert_eq!(visible(&[], 0.0, 0.0), 0..0);
        // Exactly the whole track hidden leaves nothing between the two cuts but possibly one fix at their meeting.
        let track_m = compute_stats(&trip_from_fixes(&fixes)).totals.unwrap().distance_m;
        let left = visible(&fixes, track_m / 2.0, track_m / 2.0);
        assert!(left.len() <= 1, "{left:?}");
    }

    #[test]
    fn the_distance_between_two_places_is_the_leg_the_trip_adds_up() {
        // The browser's strip counts a walk fix by fix with this number, and a hidden zone is cut with it: it must be
        // the very measure of `fold` and of the saved trip, so the strip and the server agree to the metre.
        let a = (60.0, 10.0);
        let b = (60.001, 10.0);
        assert!((distance_between(a, b) - 111.2).abs() < 0.1);
        assert_eq!(distance_between(a, a), 0.0);
        assert_eq!(distance_between(a, b), distance_between(b, a));
        let folded = fold(Some(a), &[fix(b.0, b.1, 0)]).unwrap();
        assert_eq!(folded.distance_m, distance_between(a, b));
    }
}
