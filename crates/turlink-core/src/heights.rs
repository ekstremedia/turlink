//! Ascent, descent and the shown heights from a noisy height profile.
//!
//! A GPS height wobbles by several metres while standing still, so adding up every rise would
//! count a flat walk as a climb. Two steps keep that out, in this order:
//!
//! 1. the filter of the `smooth` module (`docs/map-screen.md`, R48) on a recorded track, or the
//!    five-point median alone on a planned or drawn line, and
//! 2. a threshold (`climb`) ignores changes smaller than [`ASCENT_THRESHOLD_M`].
//!
//! The threshold and the median are TurLink's own rules. kart3d does the second step only, so on a noisy
//! file the core's ascent is lower than kart3d's; on a smooth one they agree.

use crate::smooth::{Profile, Rule, Sample};
use crate::stats::Series;

/// The number of points the median of a planned or drawn line is taken over, and the fewest a
/// recorded one's takes.
pub const MEDIAN_WINDOW: usize = 5;

/// The smallest change in metres that counts towards ascent or descent: a change counts only once
/// the height is this far from the last height that counted. kart3d's default is the same.
pub const ASCENT_THRESHOLD_M: f64 = 3.0;

/// A point's height if it has one that is a number: what goes into the profile. A point without one is
/// skipped (it neither breaks the run nor counts).
pub(crate) fn known_height(point: &crate::model::Point) -> Option<f64> {
    point.ele.filter(|height| height.is_finite())
}

/// The index of the highest point of the series laid end to end (the segments of a track, or the routes of a
/// file with no track), counted across all of them: the position of that point in the columns a page draws.
///
/// The heights are the shown ones ([`Series::ele_m`]). The first of several equally high points wins. A point with no
/// height, or no position, is never the answer, so a trip with no heights has no highest point: `None`, not point 0.
/// It always agrees with [`Totals::highest_m`](crate::Totals::highest_m).
///
/// ```
/// let gpx = br#"<gpx><trk><trkseg>
///   <trkpt lat="61.5" lon="8.8"><ele>1000</ele></trkpt>
///   <trkpt lat="61.5001" lon="8.8"></trkpt>
///   <trkpt lat="61.5002" lon="8.8"><ele>1200</ele></trkpt>
///   <trkpt lat="61.5003" lon="8.8"><ele>1200</ele></trkpt>
/// </trkseg></trk></gpx>"#;
/// let stats = turlink_core::compute_stats(&turlink_core::parse_gpx(gpx)?);
/// let series = stats.segments.iter().map(|segment| &segment.series);
/// assert_eq!(turlink_core::heights::highest_point(series), Some(2));
/// # Ok::<(), turlink_core::Error>(())
/// ```
pub fn highest_point<'a>(series: impl IntoIterator<Item = &'a Series>) -> Option<usize> {
    let mut best: Option<(usize, f64)> = None;
    let mut start = 0;
    for run in series {
        for (index, height) in run.ele_m.iter().flatten().enumerate() {
            if let Some(height) = *height
                && best.is_none_or(|(_, highest)| height > highest)
            {
                best = Some((start + index, height));
            }
        }
        start += run.distance_m.len();
    }
    best.map(|(index, _)| index)
}

/// `(ascent, descent)` in metres of a profile, both positive: the sum of the rises, and of the
/// falls, that are each at least [`ASCENT_THRESHOLD_M`] away from the height that last counted.
/// Starts from the first height, so a profile of one point has neither.
pub(crate) fn climb(profile: &[f64]) -> (f64, f64) {
    climb_with(profile, |_, _| {})
}

/// Reports each rise at the reading where it reached the threshold, including measured flat legs.
pub(crate) fn climb_with(profile: &[f64], mut rise: impl FnMut(usize, f64)) -> (f64, f64) {
    let Some((&first, rest)) = profile.split_first() else {
        return (0.0, 0.0);
    };
    let (mut ascent, mut descent, mut reference) = (0.0, 0.0, first);
    for (index, &height) in rest.iter().enumerate() {
        let before = ascent;
        if height - reference >= ASCENT_THRESHOLD_M {
            ascent += height - reference;
            reference = height;
        } else if reference - height >= ASCENT_THRESHOLD_M {
            descent += reference - height;
            reference = height;
        }
        rise(index + 1, ascent - before);
    }
    (ascent, descent)
}

/// One fix as the recorder of a walk in progress knows it: what the live numbers are made from.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct HeightFix {
    /// Metres above mean sea level, if the fix has a height.
    pub ele: Option<f64>,
    /// When it was taken, in milliseconds since 1970. Every recorded fix has one; a run of fewer
    /// than two times is read as planned, as a file's segment is.
    pub time_ms: Option<i64>,
}

impl From<&crate::model::Point> for HeightFix {
    /// The point's height and time, each only if it has one.
    fn from(point: &crate::model::Point) -> HeightFix {
        HeightFix {
            ele: point.ele,
            time_ms: point.time_ms,
        }
    }
}

/// The filter a run of fixes gets and its filtered heights, one for each fix that has a height.
pub(crate) fn filtered(run: &[HeightFix]) -> (Rule, Vec<f64>) {
    let rule = Rule::of(run.iter().map(|fix| fix.time_ms));
    let samples = run
        .iter()
        .filter_map(|fix| {
            fix.ele.filter(|height| height.is_finite()).map(|value| Sample {
                value,
                time_ms: fix.time_ms,
            })
        })
        .collect();
    (rule, Profile::new(rule, samples).into_values())
}

/// The heights to show for one unbroken run of fixes (a segment), one for each fix and `None` where a fix
/// has none: the live height profile, and the live height (the last of them that is the latest fix's).
/// They are [`Series::ele_m`] of the same fixes once saved, so that what the phone shows is what the
/// server and the trip page show. The fixes themselves are not changed.
///
/// ```
/// use turlink_core::heights::{HeightFix, smooth_heights};
/// let fix = |second: i64, ele: f64| HeightFix { ele: Some(ele), time_ms: Some(second * 1000) };
/// // One bad reading in a level walk is gone.
/// let run = [fix(0, 100.0), fix(5, 100.0), fix(10, 160.0), fix(15, 100.0), fix(20, 100.0)];
/// assert_eq!(smooth_heights(&run), [Some(100.0); 5]);
/// ```
pub fn smooth_heights(run: &[HeightFix]) -> Vec<Option<f64>> {
    let (rule, values) = filtered(run);
    let mut values = values.into_iter();
    run.iter()
        .map(|fix| {
            let height = fix.ele.filter(|height| height.is_finite())?;
            let filtered = values.next()?;
            Some(match rule {
                Rule::Recorded => filtered,
                Rule::Planned => height,
            })
        })
        .collect()
}

/// The ascent in metres of runs of fixes laid end to end, the way a trip's totals add it up: each run is one unbroken
/// stretch of a track (a segment), a fix with no height (`None`, or a height that is not a number) is skipped and does not
/// break its run, a run of fewer than two heights counts for nothing, and the runs are added. `None` when no run has two
/// heights, as `Totals::ascent_m` is.
///
/// This is the number the map screen shows while a walk is recorded (`docs/map-screen.md`, R36 and R48): the filter and
/// the 3 m threshold that `compute_stats` takes, so what the phone shows for a set of fixes is what the server stores
/// for them. The runs need not be a whole trip: the screen passes the walk so far.
///
/// ```
/// use turlink_core::heights::{HeightFix, ascent_of_runs};
/// // A pause is a run of its own: nothing is counted across it.
/// let fix = |ele: f64| HeightFix { ele: Some(ele), time_ms: None };
/// let before = [fix(100.0), fix(102.0), fix(110.0)];
/// let after = [fix(200.0), fix(205.0)];
/// assert_eq!(ascent_of_runs([&before[..], &after[..]]), Some(15.0));
/// assert_eq!(ascent_of_runs([&before[..1]]), None);
/// ```
pub fn ascent_of_runs<'a>(runs: impl IntoIterator<Item = &'a [HeightFix]>) -> Option<f64> {
    route_ascent(runs, false)
}

/// The metres a route climbs as it is walked: [`ascent_of_runs`] one way and, when `returning` there and back the same
/// way, also what the way home climbs, which is what the way out descends. It is measured from the one filtered profile,
/// not by measuring the line backwards: the 3 m threshold does not count the same steps that way.
///
/// The sender's dialog and the server both take a route's climb from here, so that they show the same number.
///
/// ```
/// use turlink_core::heights::{HeightFix, route_ascent};
/// let fix = |ele: f64| HeightFix { ele: Some(ele), time_ms: None };
/// let run = [100.0, 130.0, 130.0, 130.0, 120.0, 120.0, 120.0].map(fix);
/// assert_eq!(route_ascent([&run[..]], false), Some(30.0));
/// assert_eq!(route_ascent([&run[..]], true), Some(40.0));
/// ```
pub fn route_ascent<'a>(runs: impl IntoIterator<Item = &'a [HeightFix]>, returning: bool) -> Option<f64> {
    let mut total: Option<f64> = None;
    for run in runs {
        let (_, profile) = filtered(run);
        if profile.len() < 2 {
            continue;
        }
        let (ascent, descent) = climb(&profile);
        let climbed = if returning { ascent + descent } else { ascent };
        total = Some(total.unwrap_or(0.0) + climbed);
    }
    total
}

/// Up to 192 points of a route profile, each [distance in metres, height in metres].
/// The input is the route's display line of (longitude, latitude, optional height). Fit its distances
/// to the original route length, including the way back when the same path is walked twice.
pub fn route_profile(line: &[(f64, f64, Option<f64>)], length_m: f64, returning: bool) -> Vec<[f64; 2]> {
    let mut distance = 0.0;
    let mut samples = Vec::<[f64; 2]>::with_capacity(line.len());
    for (i, &(lon, lat, height)) in line.iter().enumerate() {
        if i > 0 {
            let (x, y, _) = line[i - 1];
            distance += crate::distance_between((y, x), (lat, lon));
        }
        if let Some(height) = height.filter(|h| h.is_finite())
            && samples.last().is_none_or(|last| distance > last[0])
        {
            samples.push([distance, height]);
        }
    }
    if samples.len() < 2 || !length_m.is_finite() || length_m <= 0.0 {
        return Vec::new();
    }
    let limit = if returning { 96 } else { 192 };
    if samples.len() > limit {
        // Keep both extremes per distance interval, even when a summit and a dip are consecutive.
        let first = samples[0];
        let last = samples[samples.len() - 1];
        let intervals = (limit - 2) / 2;
        let width = (last[0] - first[0]) / intervals as f64;
        let interval = |p: &[f64; 2]| (((p[0] - first[0]) / width) as usize).min(intervals - 1);
        let mut kept = Vec::with_capacity(limit);
        kept.push(first);
        for group in samples[1..samples.len() - 1].chunk_by(|a, b| interval(a) == interval(b)) {
            let low = *group.iter().min_by(|a, b| a[1].total_cmp(&b[1])).unwrap();
            let high = *group.iter().max_by(|a, b| a[1].total_cmp(&b[1])).unwrap();
            if low[0] > high[0] {
                kept.extend([high, low]);
            } else {
                kept.push(low);
                if high[0] > low[0] {
                    kept.push(high);
                }
            }
        }
        kept.push(last);
        samples = kept;
    }
    let outward = if returning { length_m / 2.0 } else { length_m };
    for point in &mut samples {
        point[0] = point[0] / distance * outward;
    }
    if returning {
        for i in (0..samples.len()).rev() {
            let [at, height] = samples[i];
            if at < outward {
                samples.push([length_m - at, height]);
            }
        }
    }
    samples
}

#[cfg(test)]
mod tests {
    use super::{climb, route_profile};

    #[test]
    fn route_profile_keeps_the_ends_and_neighbouring_extremes_in_travel_order() {
        let mut line: Vec<_> = (0..9999).map(|i| (i as f64 / 10000.0, 0.0, Some(7.0))).collect();
        line[1800].2 = Some(456.0);
        line[1801].2 = Some(-12.0);
        for returning in [false, true] {
            let samples = route_profile(&line, 1000.0, returning);
            assert!((2..=192).contains(&samples.len()));
            assert_eq!(samples[0], [0.0, 7.0]);
            assert!(samples.windows(2).all(|pair| pair[0][0] < pair[1][0]));
            assert!(
                samples
                    .windows(2)
                    .any(|pair| pair[0][1] == 456.0 && pair[1][1] == -12.0)
            );
            let end = samples.last().unwrap();
            assert_eq!(*end, [1000.0, 7.0]);
            if returning {
                assert_eq!(samples[samples.len() / 2], [500.0, 7.0]);
            }
        }
    }

    #[test]
    fn route_profile_keeps_distance_across_unknown_heights_and_skips_stationary_fixes() {
        let line = [
            (0.0, 0.0, None),
            (1.0, 0.0, Some(7.0)),
            (1.0, 0.0, Some(8.0)),
            (2.0, 0.0, None),
            (3.0, 0.0, Some(0.0)),
            (4.0, 0.0, None),
        ];
        for length in 0..=4 {
            assert!(route_profile(&line[..length], 400.0, false).is_empty());
        }
        let samples = route_profile(&line, 400.0, false);
        assert_eq!(samples.len(), 2);
        assert!((samples[0][0] - 100.0).abs() < 1e-6);
        assert!((samples[1][0] - 300.0).abs() < 1e-6);
        assert_eq!(samples[0][1], 7.0);
        assert_eq!(samples[1][1], 0.0);
    }

    #[test]
    fn a_climb_counts_only_in_steps_of_the_threshold() {
        // Up 2, up 2 (4 from the start: counts), down 2, down 2 (4 from the top: counts).
        assert_eq!(climb(&[100.0, 102.0, 104.0, 102.0, 100.0]), (4.0, 4.0));
        // Wobble within 3 m never counts, however long it goes on.
        assert_eq!(climb(&[100.0, 102.9, 100.0, 102.9, 100.0]), (0.0, 0.0));
        // Exactly the threshold counts.
        assert_eq!(climb(&[100.0, 103.0]), (3.0, 0.0));
        assert_eq!(climb(&[103.0, 100.0]), (0.0, 3.0));
    }

    #[test]
    fn a_profile_of_nothing_or_one_point_climbs_nothing() {
        assert_eq!(climb(&[]), (0.0, 0.0));
        assert_eq!(climb(&[1234.0]), (0.0, 0.0));
    }
}
