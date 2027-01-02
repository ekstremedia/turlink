//! Fewer points for the same walk: the thinning of a track that is drawn or sent, and the simplified line of
//! a trip (`docs/app-api.md`, "One trip and its track" and "Ghost lines").
//!
//! # The method
//!
//! A depth-limited variant of Douglas-Peucker, run once per segment and **without a tolerance**. Each point
//! gets an *importance*, the tolerance in metres at which the algorithm first drops it. Choosing a tolerance
//! ([`keep_above`]) or a number of points ([`keep_most_important`]) is then a filter over those numbers, so the
//! same pass serves "about 10 m" for a line and "about 2,000 points" for a request.
//!
//! * **The first and the last point of every segment are always kept** (importance infinite): a break in the
//!   track is never bridged and never moves, and no point is ever invented. Every point that is kept is one of
//!   the input's.
//! * **The importance of a point is never more than its parent's** (the point that split the stretch it was
//!   found in). A tolerance drops a whole stretch only when every point lies within it.
//! * After 32 nested splits, divide any remaining stretch in half, still measuring its farthest point. This
//!   keeps the same error bound even when peeling off one point at a time would take quadratic work.
//! * **A distance is to the chord as a segment**, not to the line it lies on, so a walk that returns to where
//!   it began (a chord of no length) still keeps its far point.
//! * Metres are measured on a flat local grid around the stretch's first point (a degree of longitude is
//!   `cos(latitude)` of a degree of latitude). Over a stretch of a walk that is right to a fraction of a
//!   metre; the core's own distance is the haversine ([`crate::EARTH_RADIUS_M`]), which this does not replace.

use crate::geo::EARTH_RADIUS_M;
use crate::recorded::Fix;

/// Metres in a degree of latitude, on the sphere the core measures on.
const METRES_PER_DEGREE: f64 = EARTH_RADIUS_M * std::f64::consts::PI / 180.0;

/// How much each of `fixes` matters, in metres (see the module documentation): `f64::INFINITY` for the first
/// and the last point of a segment (a segment starts at a fix with `new_segment`, and at the first fix), the
/// tolerance at which the point would be dropped for every other.
///
/// ```
/// use turlink_core::{Fix, importance};
///
/// let fix = |lat, lon| Fix { lat, lon, ele: None, time_ms: 0, new_segment: false };
/// // Three points: the middle one is 111 m north of the straight line between the others.
/// let line = [fix(60.0, 10.0), fix(60.001, 10.001), fix(60.0, 10.002)];
/// let importance = importance(&line);
/// assert!(importance[0].is_infinite() && importance[2].is_infinite());
/// assert!((importance[1] - 111.2).abs() < 0.5);
/// ```
pub fn importance(fixes: &[Fix]) -> Vec<f64> {
    let mut importance = vec![0.0; fixes.len()];
    let mut start = 0;
    for end in 1..=fixes.len() {
        // A segment ends where the next one starts, or with the last fix.
        if end == fixes.len() || fixes[end].new_segment {
            let positions: Vec<(f64, f64)> = fixes[start..end].iter().map(|fix| (fix.lat, fix.lon)).collect();
            importance[start..end].copy_from_slice(&importance_of_run(&positions));
            start = end;
        }
    }

    importance
}

/// The indices of the points whose importance is more than `tolerance_m`, in order.
/// The ends of every segment are always among them.
pub fn keep_above(importance: &[f64], tolerance_m: f64) -> Vec<usize> {
    importance
        .iter()
        .enumerate()
        .filter(|(_, importance)| **importance > tolerance_m)
        .map(|(index, _)| index)
        .collect()
}

/// The indices of the `count` most important points, in order, and **always** the ends of every segment, even
/// when they are more than `count` (a request for "about" that many points never breaks a segment). Points of
/// equal importance are taken from the front.
pub fn keep_most_important(importance: &[f64], count: usize) -> Vec<usize> {
    let mut kept: Vec<usize> = (0..importance.len())
        .filter(|&index| importance[index].is_infinite())
        .collect();
    let mut rest: Vec<usize> = (0..importance.len())
        .filter(|&index| !importance[index].is_infinite())
        .collect();
    let room = count.saturating_sub(kept.len()).min(rest.len());
    if room > 0 {
        // The `room` largest first; the stable sort keeps equal importances in the order of the track.
        rest.sort_by(|&a, &b| importance[b].total_cmp(&importance[a]));
        kept.extend(&rest[..room]);
        kept.sort_unstable();
    }

    kept
}

/// [`importance`] of one segment given as its `(lat, lon)` positions, for a line that was never recorded and so has no
/// [`Fix`]es.
pub fn importance_of_run(points: &[(f64, f64)]) -> Vec<f64> {
    let mut importance = vec![0.0; points.len()];
    let Some(last) = points.len().checked_sub(1) else {
        return importance;
    };
    importance[0] = f64::INFINITY;
    importance[last] = f64::INFINITY;

    // Stretches at one depth have disjoint interiors. Beyond this depth a point is visited at most ceil(log2(n)) more times.
    const MAX_FARTHEST_DEPTH: usize = 32;
    let mut stretches = vec![(0, last, f64::INFINITY, 0)];
    while let Some((first, last, limit, depth)) = stretches.pop() {
        if last <= first + 1 {
            continue;
        }
        let (farthest, metres) = farthest_from_chord(points, first, last);
        let kept = metres.min(limit);
        if kept == 0.0 {
            continue;
        }
        let split = if depth < MAX_FARTHEST_DEPTH {
            farthest
        } else {
            first + (last - first) / 2
        };
        importance[split] = kept;
        stretches.push((first, split, kept, depth + 1));
        stretches.push((split, last, kept, depth + 1));
    }

    importance
}

/// The point strictly between `first` and `last` that is farthest from the chord between them, and how far.
fn farthest_from_chord(points: &[(f64, f64)], first: usize, last: usize) -> (usize, f64) {
    #[cfg(test)]
    tests::DISTANCES.update(|count| count + last - first - 1);
    let (lat_a, lon_a) = points[first];
    let to_metres = |(lat, lon): (f64, f64)| {
        // The shortest way round: a walk across the antimeridian is a few metres, not 360 degrees.
        let mut delta_lon = lon - lon_a;
        if delta_lon > 180.0 {
            delta_lon -= 360.0;
        } else if delta_lon < -180.0 {
            delta_lon += 360.0;
        }
        (
            delta_lon * lat_a.to_radians().cos() * METRES_PER_DEGREE,
            (lat - lat_a) * METRES_PER_DEGREE,
        )
    };
    let end = to_metres(points[last]);

    let mut farthest = (first + 1, -1.0);
    for (index, point) in points.iter().enumerate().take(last).skip(first + 1) {
        let metres = distance_to_segment((0.0, 0.0), end, to_metres(*point));
        if metres > farthest.1 {
            farthest = (index, metres);
        }
    }

    farthest
}

/// How far `point` is from the segment `from`-`to`, on a flat grid.
fn distance_to_segment(from: (f64, f64), to: (f64, f64), point: (f64, f64)) -> f64 {
    let (dx, dy) = (to.0 - from.0, to.1 - from.1);
    let length_squared = dx * dx + dy * dy;
    let along = if length_squared == 0.0 {
        0.0
    } else {
        (((point.0 - from.0) * dx + (point.1 - from.1) * dy) / length_squared).clamp(0.0, 1.0)
    };
    let (nearest_x, nearest_y) = (from.0 + along * dx, from.1 + along * dy);

    (point.0 - nearest_x).hypot(point.1 - nearest_y)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fix(lat: f64, lon: f64) -> Fix {
        Fix {
            lat,
            lon,
            ele: None,
            time_ms: 0,
            new_segment: false,
        }
    }

    fn starting(mut fix: Fix) -> Fix {
        fix.new_segment = true;
        fix
    }

    /// A straight walk north with a 100 m sideways step at the fifth of ten points.
    fn walk_with_a_step() -> Vec<Fix> {
        (0..10)
            .map(|i| fix(60.0 + f64::from(i) * 0.0005, 10.0 + if i == 5 { 0.0018 } else { 0.0 }))
            .collect()
    }

    #[test]
    fn the_ends_of_every_segment_are_infinite_and_nothing_else_is() {
        let mut walk = walk_with_a_step();
        walk[6] = starting(walk[6]);
        let importance = importance(&walk);

        let infinite: Vec<usize> = (0..walk.len()).filter(|&i| importance[i].is_infinite()).collect();
        assert_eq!(infinite, vec![0, 5, 6, 9]);
    }

    #[test]
    fn a_tolerance_keeps_what_douglas_peucker_keeps() {
        let walk = walk_with_a_step();
        let importance = importance(&walk);

        // The step is about 100 m off the line: kept at 10 m, dropped at 500 m.
        assert!(keep_above(&importance, 10.0).contains(&5));
        assert_eq!(keep_above(&importance, 500.0), vec![0, 9]);
        // A straight walk has nothing between its ends to keep.
        let straight: Vec<Fix> = (0..20).map(|i| fix(60.0 + f64::from(i) * 0.0003, 10.0)).collect();
        assert_eq!(keep_above(&crate::importance(&straight), 1.0), vec![0, 19]);
    }

    /// Douglas-Peucker at one tolerance, written the textbook way (recursion, no importance): the points kept
    /// between `first` and `last`, the ends of the stretch included.
    fn textbook(points: &[(f64, f64)], first: usize, last: usize, tolerance_m: f64, kept: &mut Vec<usize>) {
        if last > first + 1 {
            let (farthest, metres) = farthest_from_chord(points, first, last);
            if metres > tolerance_m {
                textbook(points, first, farthest, tolerance_m, kept);
                kept.push(farthest);
                textbook(points, farthest, last, tolerance_m, kept);
                return;
            }
        }
        kept.extend([first, last]);
    }

    #[test]
    fn choosing_a_tolerance_gives_what_the_textbook_algorithm_gives_at_that_tolerance() {
        // A zigzag whose teeth grow and shrink, so that a part of the track is taller than the split above it:
        // the case in which importances that were not capped by their parent's would disagree.
        let zigzag: Vec<Fix> = (0..60)
            .map(|i| {
                let tooth = f64::from((i * 7) % 11) * 0.00004;
                fix(
                    60.0 + f64::from(i) * 0.0001,
                    10.0 + if i % 2 == 0 { 0.0 } else { tooth },
                )
            })
            .collect();
        let importance = importance(&zigzag);
        let points: Vec<(f64, f64)> = zigzag.iter().map(|fix| (fix.lat, fix.lon)).collect();

        for tolerance in [0.0, 0.5, 2.0, 5.0, 20.0, 60.0] {
            let mut expected = Vec::new();
            textbook(&points, 0, points.len() - 1, tolerance, &mut expected);
            expected.sort_unstable();
            expected.dedup();

            assert_eq!(keep_above(&importance, tolerance), expected, "at {tolerance} m");
        }
    }

    thread_local! {
        pub(super) static DISTANCES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    #[test]
    fn thinning_a_long_run_has_a_bounded_number_of_distance_checks_and_keeps_the_tolerance() {
        let points: Vec<_> = (0..4096)
            .map(|i| {
                let side = if i % 2 == 0 { -1.0 } else { 1.0 };
                fix(
                    60.0 + f64::from(i) * 0.000_005,
                    10.0 + side * (20.0 + f64::from(i) * 0.05) / 55_600.0,
                )
            })
            .collect();
        DISTANCES.set(0);
        let weights = importance(&points);
        let checks = DISTANCES.get();
        assert!(checks <= 48 * points.len(), "{checks} distance checks");
        let positions: Vec<_> = points.iter().map(|p| (p.lat, p.lon)).collect();
        for tolerance in [0.0, 10.0, 75.0, 300.0] {
            let kept = keep_above(&weights, tolerance);
            assert_eq!(kept.first(), Some(&0));
            assert_eq!(kept.last(), Some(&(points.len() - 1)));
            for pair in kept.windows(2) {
                if pair[1] > pair[0] + 1 {
                    assert!(farthest_from_chord(&positions, pair[0], pair[1]).1 <= tolerance);
                }
            }
        }
    }

    #[test]
    fn a_walk_back_to_where_it_began_keeps_its_far_point() {
        let there_and_back = [fix(60.0, 10.0), fix(60.01, 10.0), fix(60.0, 10.0)];

        assert_eq!(keep_above(&importance(&there_and_back), 10.0), vec![0, 1, 2]);
    }

    #[test]
    fn a_break_is_never_bridged_and_a_segment_is_simplified_alone() {
        let mut walk: Vec<Fix> = (0..6).map(|i| fix(60.0 + f64::from(i) * 0.0003, 10.0)).collect();
        // The second segment starts 5 km away: the straight chord of the whole track would be nonsense.
        walk.extend((0..6).map(|i| fix(60.05 + f64::from(i) * 0.0003, 10.05)));
        walk[6] = starting(walk[6]);

        assert_eq!(keep_above(&importance(&walk), 1.0), vec![0, 5, 6, 11]);
    }

    #[test]
    fn the_most_important_points_are_kept_and_the_ends_always() {
        let walk = walk_with_a_step();
        let importance = importance(&walk);

        // Two points are the ends; asking for fewer still keeps both.
        assert_eq!(keep_most_important(&importance, 1), vec![0, 9]);
        assert_eq!(keep_most_important(&importance, 2), vec![0, 9]);
        // The first point after the ends is the step.
        assert!(keep_most_important(&importance, 3).contains(&5));
        // Asking for more than there are is every point, in order.
        assert_eq!(keep_most_important(&importance, 99), (0..10).collect::<Vec<_>>());
    }

    #[test]
    fn a_segment_start_is_kept_however_few_points_are_asked_for() {
        let mut walk: Vec<Fix> = (0..30).map(|i| fix(60.0 + f64::from(i) * 0.0003, 10.0)).collect();
        walk[10] = starting(walk[10]);
        walk[20] = starting(walk[20]);

        let kept = keep_most_important(&importance(&walk), 2);

        // Each of the three segments keeps both its ends: six points, more than asked for.
        assert_eq!(kept, vec![0, 9, 10, 19, 20, 29]);
    }

    #[test]
    fn nothing_and_one_point_are_handled() {
        assert!(importance(&[]).is_empty());
        assert_eq!(importance(&[fix(60.0, 10.0)]), vec![f64::INFINITY]);
        assert_eq!(keep_most_important(&[], 5), Vec::<usize>::new());
    }
}
