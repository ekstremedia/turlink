//! Every number TurLink shows about a trip, computed from a [`Trip`].
//!
//! # The rules
//!
//! * **Nothing crosses a break.** Each segment is measured on its own (distance, height changes,
//!   time, speed, pauses) and the trip's numbers are the sums, so a 2.5 km gap between two
//!   segments adds no distance, no ascent and no time.
//! * **Every point counts, a GPS spike too.** The points are the file's and nothing changes them. A
//!   point that cannot be where it says (kart3d's own number for the example trip includes one) adds
//!   its two long legs to the distance. Whether to drop it is the visitor's decision, taken in the
//!   page, which then measures the trip again without it. The one point the core does not
//!   measure is a point whose position is not a finite number: a parsed file never has one, a
//!   hand-built trip can, and it counts in `pointCount` and adds nothing else (it also breaks the
//!   run, like a gap).
//! * **Distance** is the haversine sum over the points on a sphere of
//!   [`EARTH_RADIUS_M`](crate::EARTH_RADIUS_M), kart3d's.
//! * **Heights and speeds are shown smoothed** (`docs/map-screen.md`, R48; the `smooth` module): the
//!   height and speed series of a recorded segment, and with them ascent, descent, highest and
//!   lowest. A segment with fewer than two times, and a route, is planned or drawn: its heights are
//!   shown as they are, and only the counting of ascent and descent takes a five-point median.
//! * **Ascent and descent** are counted on the filtered heights with a 3 m threshold
//!   ([`heights`](crate::heights)). Each unbroken run of heights is counted on its own, and a point
//!   without a height is skipped.
//! * **Time** is whole milliseconds inside, seconds in the output.
//!   * `durationS` of a segment is its latest minus its earliest time, a pause included, and is
//!     known from two timed points. The trip's `durationS` is the sum of the segments'.
//!   * `elapsedS` is the same over the whole file, so it includes the time between segments (what a
//!     clock on the wall would say). A segment with one timed point takes part with that time, so a
//!     lone timed point after a long gap still stretches it; two timed points in the whole file
//!     are still needed for it to be known.
//!   * Moving and pause time split the time that is measurable, which is each unbroken run of
//!     timed points ([`movement`](crate::movement)). A leg to a point with no time, or to a time
//!     that is earlier than the one before, ends the run: the clock cannot say how long that leg
//!     took. So `movingTimeS + pauseTimeS` is never more than `durationS`: it is less where legs
//!     were left out, and if a clock that wrapped back makes the runs overlap, both are cut so
//!     that their sum is the duration (the pause first, then the moving time).
//!   * The average moving speed is the distance moved while moving divided by the moving time.
//! * **Unknown is absent.** A number the file cannot give is `None` and is left out of the JSON,
//!   never zero: no heights means no ascent, descent, highest or lowest; fewer than two timed
//!   points means no duration (kart3d says 0 for one timed point; zero would read as "no time
//!   passed"); no timed leg means no moving time, pause time, average speed or speed series. A
//!   file with no `<trkseg>` (a route or waypoints only) has no totals at all: the trip's own keys
//!   are left out and only `routes` (and their sum, `routeTotals`) have numbers. Distance of a
//!   segment is always known: it is 0 for a single point, which is true. A route has no times, so
//!   it has distance and heights only.
//! * **Speed series.** Metres per second over the leg that ends at each point, smoothed. A GPS jump
//!   does not show in it; [`find_spikes`](crate::find_spikes) judges the raw legs and offers to
//!   remove it. The average moving speed is not taken from the series.
//!
//! # Differences from kart3d
//!
//! Distance agrees to rounding on every fixture. Ascent, descent, highest and lowest differ on a
//! recorded file because the heights are smoothed. `tests/core_vs_kart3d.test.mjs` runs both on every
//! fixture and states the differences.

use crate::geo::distance_m;
use crate::heights::{climb, known_height};
use crate::model::{Point, Route, Segment, Trip};
use crate::movement::pauses;
use crate::smooth::{Profile, Rule, Sample};
use serde::Serialize;

/// The numbers of one segment, one route or a whole trip. Every `Option` is left out of the JSON
/// when it is `None`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    /// Points in the file.
    pub point_count: usize,
    /// Horizontal length in metres. Always known.
    pub distance_m: f64,
    /// Metres climbed (positive). `None` without at least two heights in one unbroken run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ascent_m: Option<f64>,
    /// Metres descended (positive). `None` under the same condition as `ascent_m`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub descent_m: Option<f64>,
    /// The highest shown height ([`Series::ele_m`]), metres above sea level. `None` without any height.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub highest_m: Option<f64>,
    /// The lowest shown height. `None` without any height.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lowest_m: Option<f64>,
    /// Seconds from the earliest to the latest time. `None` with fewer than two timed points.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_s: Option<f64>,
    /// Seconds spent moving: the measurable time minus the pauses. `None` when no stretch of the
    /// track has a time at both ends.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moving_time_s: Option<f64>,
    /// Seconds spent standing still (see [`movement`](crate::movement)). `None` under the same
    /// condition as `moving_time_s`; `Some(0.0)` there means "measured, and there was none".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pause_time_s: Option<f64>,
    /// Metres per second while moving. `None` when there is no moving time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub average_moving_speed_ms: Option<f64>,
}

/// One value per point of a segment or route, for graphs. Arrays are as long as the points, so
/// index `i` is point `i`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Series {
    /// Metres along the trip from its start to each point. Segments follow each other with nothing
    /// added for the gap between them, so the last segment ends at the trip's distance.
    pub distance_m: Vec<f64>,
    /// The height to show at each point, in metres: smoothed on a recorded segment, the file's on a
    /// planned or drawn line (see the module docs). `null` where the point has none. The whole series
    /// is left out when no point has a height.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ele_m: Option<Vec<Option<f64>>>,
    /// Metres per second over the leg that ends at each point, smoothed. `null` where there is no
    /// such leg: the first point, a point without a time, two points at the same time, time going
    /// backwards. The whole series is left out when no point has a speed (no times, or a route).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed_ms: Option<Vec<Option<f64>>>,
}

/// A segment: its numbers and its series.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentStats {
    /// The numbers, in the same JSON object.
    #[serde(flatten)]
    pub totals: Totals,
    /// The per-point values.
    pub series: Series,
    /// Anchor index and measured milliseconds of the longest rest, for the owner's optional stop.
    #[serde(skip)]
    pub longest_pause: Option<(usize, i64)>,
}

/// A planned route: the numbers of a segment that cannot have times, so no speed.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteStats {
    /// The route's name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The numbers and series, in the same JSON object.
    #[serde(flatten)]
    pub stats: SegmentStats,
}

/// A whole file: the sums over its segments, then each segment and each route.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TripStats {
    /// The sums over the segments, in the same JSON object. `None` (and so no keys at all) for a
    /// file without segments: a route or a waypoint is not something that was walked, so the trip
    /// has no distance, not a distance of 0 m. Routes are not in the sums. `durationS` here is the
    /// sum of the segments' durations, so it leaves out the time between segments.
    #[serde(flatten)]
    pub totals: Option<Totals>,
    /// Seconds from the earliest to the latest time of the whole file, the time between segments
    /// included (what a clock on the wall would say). `None` with fewer than two timed points.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elapsed_s: Option<f64>,
    /// One per segment, in file order.
    pub segments: Vec<SegmentStats>,
    /// One per route, in file order.
    pub routes: Vec<RouteStats>,
    /// The sums over the routes, as `totals` is over the segments: a page that shows a planned
    /// route (a file with no track) reads its numbers here. `None` (key absent) without routes.
    /// A route has no times, so it has distance and heights only, and no points of a route count
    /// towards `totals`: a plan is not something that was walked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route_totals: Option<Totals>,
}

/// Computes every number for `trip`. Never fails and never panics, whatever the trip holds: what
/// cannot be known is `None`, a position that is not a finite number is skipped, and time
/// arithmetic saturates instead of overflowing.
///
/// ```
/// let gpx = br#"<gpx><trk><trkseg>
///   <trkpt lat="61.5" lon="8.8"><ele>1000</ele><time>2026-07-04T06:30:00Z</time></trkpt>
///   <trkpt lat="61.5009" lon="8.8"><ele>1010</ele><time>2026-07-04T06:31:40Z</time></trkpt>
/// </trkseg></trk></gpx>"#;
/// let stats = turlink_core::compute_stats(&turlink_core::parse_gpx(gpx)?);
/// let totals = stats.totals.as_ref().unwrap();
/// assert_eq!(totals.distance_m.round(), 100.0);
/// assert_eq!(totals.ascent_m, Some(10.0));
/// assert_eq!(totals.duration_s, Some(100.0));
/// # Ok::<(), turlink_core::Error>(())
/// ```
pub fn compute_stats(trip: &Trip) -> TripStats {
    let mut fresh = vec![Fresh; trip.segments.len()];
    let track = measure_track(&trip.segments, &mut fresh);
    let (routes, route_totals) = measure_routes(&trip.routes);
    TripStats {
        totals: track.totals,
        elapsed_s: track.elapsed_s,
        segments: track.segments,
        routes,
        route_totals,
    }
}

/// What [`measure_track`] gives: the trip's own numbers, without the routes.
pub(crate) struct TrackStats {
    pub totals: Option<Totals>,
    pub elapsed_s: Option<f64>,
    pub segments: Vec<SegmentStats>,
}

/// Measures the recorded segments, each with its own `computes[i]` (see [`Compute`]), and adds them up.
pub(crate) fn measure_track(segments: &[Segment], computes: &mut [impl Compute]) -> TrackStats {
    debug_assert_eq!(segments.len(), computes.len());
    let mut measured = Vec::with_capacity(segments.len());
    let mut distance_so_far = 0.0;
    for (segment, compute) in segments.iter().zip(computes) {
        let part = measure(&segment.points, distance_so_far, compute);
        distance_so_far += part.stats.totals.distance_m;
        measured.push(part);
    }
    TrackStats {
        totals: combine(&measured),
        elapsed_s: elapsed_ms(&measured).map(seconds),
        segments: measured.into_iter().map(|part| part.stats).collect(),
    }
}

/// Measures the planned routes and their sum. Each route is measured from 0 m: a plan is a set of
/// alternatives or stages, and the page that lays them end to end adds the offsets itself.
pub(crate) fn measure_routes(routes: &[Route]) -> (Vec<RouteStats>, Option<Totals>) {
    let measured: Vec<Measured> = routes
        .iter()
        .map(|route| measure(&route.points, 0.0, &mut Fresh))
        .collect();
    let totals = combine(&measured);
    let stats = routes
        .iter()
        .zip(measured)
        .map(|(route, part)| RouteStats {
            name: route.name.clone(),
            stats: part.stats,
        })
        .collect();
    (stats, totals)
}

/// Where [`measure`] gets the three costly things from: the distance of a leg (trigonometry), the
/// smoothed height and speed profiles (a sort of up to 31 values for each point) and the search for
/// pauses (distances to the fixes that follow). [`Fresh`] works them out from the points, which is
/// [`compute_stats`]; a `memo::Memo` has them from the last time and had only what an edit
/// touched worked out again, which is how a visitor's edit is measured without going through
/// 100,000 points again. Everything else (the sums, the series, the rules) is the same code for both, so
/// they can differ only in what is remembered, and the tests check exactly that.
pub(crate) trait Compute {
    /// Metres from point `index - 1` to point `index` (`index` is at least 1; both have a position).
    fn leg_m(&mut self, points: &[Point], index: usize) -> f64;
    /// The filtered heights of `samples` (the points of the segment that have a height).
    fn heights(&mut self, rule: Rule, samples: Vec<Sample>) -> Vec<f64>;
    /// The smoothed speeds of `samples` (the points of the segment that have a speed).
    fn speeds(&mut self, samples: Vec<Sample>) -> Vec<f64>;
    /// The pauses in a run of timed fixes, which are `points[first..=last]` of the segment (the run
    /// never skips a point), as indices into `fixes`. See [`movement::pauses`](crate::movement).
    fn pauses(&mut self, first: usize, fixes: &[&Point]) -> Vec<(usize, usize)>;
}

/// [`Compute`] with no memory: everything from the points.
#[derive(Clone, Copy)]
pub(crate) struct Fresh;

impl Compute for Fresh {
    fn leg_m(&mut self, points: &[Point], index: usize) -> f64 {
        distance_m(&points[index - 1], &points[index])
    }

    fn heights(&mut self, rule: Rule, samples: Vec<Sample>) -> Vec<f64> {
        Profile::new(rule, samples).into_values()
    }

    fn speeds(&mut self, samples: Vec<Sample>) -> Vec<f64> {
        Profile::new(Rule::Recorded, samples).into_values()
    }

    fn pauses(&mut self, _first: usize, fixes: &[&Point]) -> Vec<(usize, usize)> {
        pauses(fixes)
    }
}

/// Whole milliseconds as seconds.
fn seconds(millis: i64) -> f64 {
    millis as f64 / 1000.0
}

/// Which height filter the points of a segment get.
pub(crate) fn height_rule(points: &[Point]) -> Rule {
    Rule::of(points.iter().map(|point| point.time_ms))
}

/// A point's height as a sample of the height profile; `None` when it has none.
pub(crate) fn height_sample(point: &Point) -> Option<Sample> {
    known_height(point).map(|value| Sample {
        value,
        time_ms: point.time_ms,
    })
}

/// Metres per second over a leg of `metres` from `from` to `to`; `None` when the times cannot say.
pub(crate) fn leg_speed(from: &Point, to: &Point, metres: f64) -> Option<f64> {
    from.millis_until(to)
        .filter(|millis| *millis > 0)
        .map(|millis| metres / seconds(millis))
}

/// The speed of the leg that ends at `point`, as a sample of the speed profile.
pub(crate) fn speed_sample(point: &Point, speed_ms: f64) -> Sample {
    Sample {
        value: speed_ms,
        time_ms: point.time_ms,
    }
}

/// The heights of one run of points, as they are shown and as they are counted.
struct Heights {
    /// The height to show at each point of the run of points, when any has one.
    series: Option<Vec<Option<f64>>>,
    ascent_m: Option<f64>,
    descent_m: Option<f64>,
    highest_m: Option<f64>,
    lowest_m: Option<f64>,
}

/// Filters the heights of `runs` (indices into `points`, one list for each unbroken run), sums what
/// they climb and finds their highest and lowest. Ascent and descent are `None` if no run has two.
fn measure_heights(points: &[Point], runs: &[Vec<usize>], compute: &mut impl Compute) -> Heights {
    let rule = height_rule(points);
    let mut series = vec![None; points.len()];
    let mut climbed: Option<(f64, f64)> = None;
    let (mut highest, mut lowest): (Option<f64>, Option<f64>) = (None, None);
    for run in runs.iter().filter(|run| !run.is_empty()) {
        let samples = run.iter().filter_map(|&index| height_sample(&points[index])).collect();
        let counted = compute.heights(rule, samples);
        for (&index, &filtered) in run.iter().zip(&counted) {
            // A planned line is shown as it is: its filter is for counting only.
            let shown = match rule {
                Rule::Recorded => Some(filtered),
                Rule::Planned => known_height(&points[index]),
            };
            series[index] = shown;
            if let Some(height) = shown {
                highest = Some(highest.map_or(height, |highest| highest.max(height)));
                lowest = Some(lowest.map_or(height, |lowest| lowest.min(height)));
            }
        }
        if run.len() >= 2 {
            let (ascent, descent) = climb(&counted);
            let (total_ascent, total_descent) = climbed.unwrap_or((0.0, 0.0));
            climbed = Some((total_ascent + ascent, total_descent + descent));
        }
    }
    Heights {
        series: highest.is_some().then_some(series),
        ascent_m: climbed.map(|(ascent, _)| ascent),
        descent_m: climbed.map(|(_, descent)| descent),
        highest_m: highest,
        lowest_m: lowest,
    }
}

/// A segment's stats, and what the trip needs from it to add segments up.
struct Measured {
    stats: SegmentStats,
    /// The same times as in `stats`, in whole milliseconds, which add up exactly.
    times: Times,
}

/// The time numbers of one segment in milliseconds.
struct Times {
    /// Earliest, latest and how many timed points. `None` without any.
    span: Option<Span>,
    /// The split of the measurable time, or `None` when no stretch has a time at both ends.
    movement: Option<Movement>,
}

/// The earliest and latest time of some points, and how many of them had one.
#[derive(Clone, Copy)]
struct Span {
    first: i64,
    last: i64,
    points: usize,
}

impl Span {
    /// The span of both.
    fn join(self, other: Span) -> Span {
        Span {
            first: self.first.min(other.first),
            last: self.last.max(other.last),
            points: self.points + other.points,
        }
    }

    /// Milliseconds from first to last, or `None` with fewer than two timed points (the span of a
    /// single time would say 0, which reads as "no time passed").
    fn length(self) -> Option<i64> {
        (self.points >= 2).then(|| self.last.saturating_sub(self.first))
    }
}

/// Time and distance split into moving and pausing.
#[derive(Clone, Copy)]
struct Movement {
    longest_pause: Option<(usize, i64)>,
    moving_ms: i64,
    pause_ms: i64,
    /// Metres covered while moving.
    moving_m: f64,
}

impl Movement {
    /// The same with the times cut so that `moving + pause` is at most `duration_ms`: the pause
    /// first, since a pause is the stronger claim, then the moving time. Needed only when a clock
    /// that ran backwards makes two timed runs of one segment overlap.
    fn within(self, duration_ms: i64) -> Movement {
        let pause_ms = self.pause_ms.min(duration_ms);
        Movement {
            pause_ms,
            moving_ms: self.moving_ms.min(duration_ms - pause_ms),
            ..self
        }
    }
}

/// Measures one run of points. `start_distance_m` is where along the trip the run begins.
fn measure(points: &[Point], start_distance_m: f64, compute: &mut impl Compute) -> Measured {
    let mut distance_series = Vec::with_capacity(points.len());
    let mut speed_series = Vec::with_capacity(points.len());
    // The metres from the previous point to each point, for the pause sums below.
    let mut leg_m = vec![0.0; points.len()];
    let mut travelled = 0.0;
    let mut previous: Option<&Point> = None;

    // Runs of heights, speeds and timed points that are unbroken: a point with no position ends
    // them all, and a leg with an unknown or backwards time ends the timed one.
    let mut height_runs: Vec<Vec<usize>> = Vec::new();
    let mut speed_runs: Vec<Vec<usize>> = Vec::new();
    let mut timed_runs: Vec<Vec<usize>> = Vec::new();
    let mut span: Option<Span> = None;

    for (index, point) in points.iter().enumerate() {
        let mut speed = None;
        if !(point.lat.is_finite() && point.lon.is_finite()) {
            // A point that is not anywhere: nothing to measure, and nothing to connect across.
            distance_series.push(start_distance_m + travelled);
            speed_series.push(None);
            previous = None;
            continue;
        }
        match previous {
            Some(from) => {
                let metres = compute.leg_m(points, index);
                leg_m[index] = metres;
                travelled += metres;
                speed = leg_speed(from, point, metres);
                if !from.millis_until(point).is_some_and(|millis| millis >= 0) {
                    timed_runs.push(Vec::new());
                }
            }
            None => {
                height_runs.push(Vec::new());
                speed_runs.push(Vec::new());
                timed_runs.push(Vec::new());
            }
        }
        distance_series.push(start_distance_m + travelled);
        speed_series.push(speed);

        if let (Some(_), Some(run)) = (speed, speed_runs.last_mut()) {
            run.push(index);
        }
        if let (Some(_), Some(run)) = (known_height(point), height_runs.last_mut()) {
            run.push(index);
        }
        if let (Some(time), Some(run)) = (point.time_ms, timed_runs.last_mut()) {
            run.push(index);
            let single = Span {
                first: time,
                last: time,
                points: 1,
            };
            span = Some(span.map_or(single, |span| span.join(single)));
        }
        previous = Some(point);
    }

    for run in speed_runs.iter().filter(|run| !run.is_empty()) {
        let samples = run
            .iter()
            .filter_map(|&index| Some(speed_sample(&points[index], speed_series[index]?)))
            .collect();
        for (&index, speed) in run.iter().zip(compute.speeds(samples)) {
            speed_series[index] = Some(speed);
        }
    }
    let heights = measure_heights(points, &height_runs, compute);
    let duration = span.and_then(Span::length);
    let movement = split_movement(points, &timed_runs, &leg_m, compute)
        .map(|movement| duration.map_or(movement, |duration| movement.within(duration)));

    let any_speed = speed_series.iter().any(Option::is_some);
    Measured {
        stats: SegmentStats {
            longest_pause: movement.and_then(|m| m.longest_pause),
            totals: Totals {
                point_count: points.len(),
                distance_m: travelled,
                ascent_m: heights.ascent_m,
                descent_m: heights.descent_m,
                highest_m: heights.highest_m,
                lowest_m: heights.lowest_m,
                duration_s: duration.map(seconds),
                moving_time_s: movement.map(|movement| seconds(movement.moving_ms)),
                pause_time_s: movement.map(|movement| seconds(movement.pause_ms)),
                average_moving_speed_ms: movement.and_then(average_speed),
            },
            series: Series {
                distance_m: distance_series,
                ele_m: heights.series,
                speed_ms: any_speed.then_some(speed_series),
            },
        },
        times: Times { span, movement },
    }
}

/// Metres per second while moving, or `None` when there was no moving time (a stretch that is all
/// pause, or a remainder of nothing).
fn average_speed(movement: Movement) -> Option<f64> {
    (movement.moving_ms > 0).then(|| movement.moving_m / seconds(movement.moving_ms))
}

/// Splits the runs of timed points into moving and pausing. `None` when no run has two points,
/// because then no stretch of the track has a known time.
fn split_movement(
    points: &[Point],
    runs: &[Vec<usize>],
    leg_m: &[f64],
    compute: &mut impl Compute,
) -> Option<Movement> {
    let mut overall: Option<Movement> = None;
    for run in runs.iter().filter(|run| run.len() >= 2) {
        let fixes: Vec<&Point> = run.iter().map(|&index| &points[index]).collect();
        // Inside a run no leg goes backwards, so none of these is negative.
        let millis = |from: usize, to: usize| fixes[from].millis_until(fixes[to]).unwrap_or(0);
        // The legs after fix `from`, up to and including fix `to`.
        let metres = |from: usize, to: usize| total(run[from + 1..=to].iter().map(|&index| leg_m[index]));

        let last = run.len() - 1;
        let (mut pause_ms, mut pause_m) = (0_i64, 0.0);
        let so_far = overall.get_or_insert(Movement {
            longest_pause: None,
            moving_ms: 0,
            pause_ms: 0,
            moving_m: 0.0,
        });
        // Remember the winner while measuring pauses so the page never scans these fixes a second time.
        for (from, to) in compute.pauses(run[0], &fixes) {
            let duration = millis(from, to);
            if so_far.longest_pause.is_none_or(|(_, longest)| duration > longest) {
                so_far.longest_pause = Some((run[from], duration));
            }
            pause_ms = pause_ms.saturating_add(duration);
            pause_m += metres(from, to);
        }
        // Pauses lie inside the run, so these remainders are never negative; `max` is for the
        // saturated sums of times at the ends of the `i64` range, which could not promise it.
        so_far.moving_ms = so_far
            .moving_ms
            .saturating_add(millis(0, last).saturating_sub(pause_ms).max(0));
        so_far.pause_ms = so_far.pause_ms.saturating_add(pause_ms);
        so_far.moving_m += (metres(0, last) - pause_m).max(0.0);
    }
    overall
}

/// The sum of some metres. (`Iterator::sum` of no floats is `-0.0`, which would reach the JSON as
/// `-0.0`.)
fn total(values: impl Iterator<Item = f64>) -> f64 {
    values.fold(0.0, |sum, value| sum + value)
}

/// Adds the numbers of several segments up, or `None` for no segments at all.
fn combine(parts: &[Measured]) -> Option<Totals> {
    if parts.is_empty() {
        return None;
    }
    // The sum of the values that are known, or `None` when none is.
    let sum = |value: fn(&Totals) -> Option<f64>| {
        parts
            .iter()
            .filter_map(|part| value(&part.stats.totals))
            .reduce(|a, b| a + b)
    };
    // The same for times, in whole milliseconds, which add up exactly.
    let sum_ms = |value: fn(&Times) -> Option<i64>| {
        parts
            .iter()
            .filter_map(|part| value(&part.times))
            .reduce(i64::saturating_add)
    };
    let moving_ms = sum_ms(|times| times.movement.map(|movement| movement.moving_ms));
    let moving_m = total(
        parts
            .iter()
            .filter_map(|part| part.times.movement)
            .map(|movement| movement.moving_m),
    );
    Some(Totals {
        point_count: parts.iter().map(|part| part.stats.totals.point_count).sum(),
        distance_m: total(parts.iter().map(|part| part.stats.totals.distance_m)),
        ascent_m: sum(|totals| totals.ascent_m),
        descent_m: sum(|totals| totals.descent_m),
        highest_m: parts
            .iter()
            .filter_map(|part| part.stats.totals.highest_m)
            .reduce(f64::max),
        lowest_m: parts
            .iter()
            .filter_map(|part| part.stats.totals.lowest_m)
            .reduce(f64::min),
        duration_s: sum_ms(|times| times.span.and_then(Span::length)).map(seconds),
        moving_time_s: moving_ms.map(seconds),
        pause_time_s: sum_ms(|times| times.movement.map(|movement| movement.pause_ms)).map(seconds),
        average_moving_speed_ms: moving_ms.and_then(|moving_ms| {
            average_speed(Movement {
                longest_pause: None,
                moving_ms,
                pause_ms: 0,
                moving_m,
            })
        }),
    })
}

/// Milliseconds from the earliest to the latest time of all the segments, or `None` with fewer
/// than two timed points in all.
fn elapsed_ms(parts: &[Measured]) -> Option<i64> {
    parts
        .iter()
        .filter_map(|part| part.times.span)
        .reduce(Span::join)
        .and_then(Span::length)
}
