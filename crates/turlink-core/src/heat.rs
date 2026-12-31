//! Colour the actual lines of finished walks. The fixed grid measures use only. No point is moved
//! onto it and no two segments are linked, even when they occupy the same square.

use std::collections::HashMap;

use serde::Serialize;

use crate::cells::plane;

type Place = [f64; 2];

/// The part of a walk between two changes of colour, or an isolated visit.
#[derive(Debug, Serialize, PartialEq)]
pub struct Part {
    /// Average number of distinct walks along the stretch, saturated at the hottest colour.
    pub n: usize,
    /// Display coordinates along the walk. The first and last fix of each segment stay in place.
    pub line: Vec<Place>,
}

// About ten metres on the ground in Norway. Two samples per square on a straight leg.
// Cap work even for a series of GPS jumps across the world.
const EDGE: f64 = 20.0;
const HOT: usize = 12;
const MAX_SAMPLES: usize = 3_000_000;

fn square(x: f64, y: f64) -> u64 {
    ((x / EDGE) as u64) << 32 | (y / EDGE) as u64
}

/// Visit the start of each stretch. Only a bend in the original line has two neighbours.
/// This keeps the curve independent of where the colour changes.
/// Average the density over short stretches instead of flickering between colours at every grid edge.
fn sample(
    line: &[Place],
    left: &mut usize,
    mut visit: impl FnMut(&[u64], Place, Option<(Place, Place)>),
) -> Option<()> {
    let &[lon, lat] = line.first()?;
    let mut a = plane(lat, lon);
    if line.len() == 1 {
        *left = left.checked_sub(1)?;
        visit(&[square(a.0, a.1)], line[0], None);
    }
    for (index, leg) in line.windows(2).enumerate() {
        let [x, y] = leg[0];
        let [lon, lat] = leg[1];
        let b = plane(lat, lon);
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let steps = ((dx.abs().max(dy.abs()) / (EDGE / 2.0)).ceil() as usize).clamp(1, 4000);
        *left = left.checked_sub(steps)?;
        // At most 100 m of the map plane per colour (about 50 m on the ground in Norway).
        let stretches = steps.div_ceil(10);
        let mut keys = [0; 10];
        for i in 0..stretches {
            let first = i * steps / stretches;
            let last = (i + 1) * steps / stretches;
            let keys = &mut keys[..last - first];
            for (j, key) in keys.iter_mut().enumerate() {
                let mid = ((first + j) as f64 + 0.5) / steps as f64;
                *key = square(a.0 + dx * mid, a.1 + dy * mid);
            }
            let t = first as f64 / steps as f64;
            let neighbours = (first == 0 && index > 0).then(|| (line[index - 1], leg[1]));
            visit(keys, [x + (lon - x) * t, y + (lat - y) * t], neighbours);
        }
        a = b;
    }
    Some(())
}

/// One group per distinct geometry, weighted by the number of walks that share it. A return leg
/// through a square counts once. Refuse a view that would take unbounded work, never show a sample of its trips.
pub fn colour_walks(walks: &[(usize, Vec<Vec<Place>>)]) -> Option<Vec<Vec<Part>>> {
    let mut counts = HashMap::new();
    let mut left = MAX_SAMPLES;
    for (index, (weight, lines)) in walks.iter().enumerate() {
        for line in lines {
            sample(line, &mut left, |keys, _, _| {
                for &key in keys {
                    let (last, count) = counts.entry(key).or_insert((usize::MAX, 0));
                    if *last != index {
                        *last = index;
                        *count = (*count + weight).min(HOT);
                    }
                }
            })?;
        }
    }
    let mut result = Vec::with_capacity(walks.len());
    let mut left = MAX_SAMPLES;
    for (_, lines) in walks {
        let mut parts = Vec::<Part>::new();
        for line in lines {
            let mut current = 0;
            sample(line, &mut left, |keys, start, neighbours| {
                let total = keys.iter().map(|key| counts[key].1).sum::<usize>();
                let n = (total + keys.len() / 2) / keys.len();
                let split = current != n;
                // Adjacent colours share the middle of the curve. Start each segment afresh,
                // even when the previous segment ended in the same colour.
                let mut add = |point, middle: bool| {
                    if current != 0 {
                        parts.last_mut().unwrap().line.push(point);
                    }
                    if middle && split {
                        parts.push(Part { n, line: vec![point] });
                        current = n;
                    }
                };
                if let Some((a, c)) = neighbours {
                    bend(a, start, c, split, add);
                } else if split {
                    add(start, true);
                }
            })?;
            if line.len() > 1 {
                parts.last_mut()?.line.push(*line.last()?);
            }
        }
        result.push(parts);
    }
    Some(result)
}

/// A quadratic Bézier inside the two legs. Trim at most half of each leg and at most
/// 20 m, so neighbouring curves cannot cross and a corner moves at most 10 m.
fn bend(a: Place, b: Place, c: Place, split: bool, mut emit: impl FnMut(Place, bool)) {
    let east = b[1].to_radians().cos();
    let metres = |x: f64, y: f64| (x * east).hypot(y).to_radians() * crate::EARTH_RADIUS_M;
    let incoming = metres(a[0] - b[0], a[1] - b[1]);
    let outgoing = metres(c[0] - b[0], c[1] - b[1]);
    let short = incoming.min(outgoing);
    // Keep stops and isolated vertices with no nearby fixes.
    if short == 0. || short > 100. {
        return emit(b, true);
    }
    // The first possible colour change inside a long leg is at least 45 map
    // metres away. Keep the arc inside that stretch at high latitudes too.
    let trim = (short * 0.5).min(20.).min(40. * east);
    let left = [0, 1].map(|j| (a[j] - b[j]) * (trim / incoming));
    let right = [0, 1].map(|j| (c[j] - b[j]) * (trim / outgoing));
    let offset = metres(left[0] + right[0], left[1] + right[1]) * 0.25;
    // Skip small deviations, except for tight turns on short legs. A return along
    // the same leg needs its tip, not a shortcut back down the path.
    let tight = offset >= trim * 0.3;
    if offset < 1. || (offset < 2.5 && !tight) || offset >= trim * 0.49999 {
        return emit(b, true);
    }
    // On short zigzags pull the control point towards the chord. Even at a hairpin
    // the midpoint then moves only trim * (1 - trim / 40), at most 10 metres.
    let pull = 1. - trim / 20.;
    let at = |t: f64| {
        [0, 1].map(|j| {
            let p = b[j] + left[j] * (1. - t).powi(2) + right[j] * t * t + (left[j] + right[j]) * pull * t * (1. - t);
            (p * 1e6).round() / 1e6
        })
    };
    // Two samples suffice for a shallow arc. Spend the extra coordinates on
    // sharper bends and the common endpoint of adjoining colours.
    if offset < 4. && !tight {
        let (before, after) = (at(0.2), at(0.8));
        emit(before, false);
        if split {
            emit([0, 1].map(|j| f64::midpoint(before[j], after[j])), true);
        }
        emit(after, false);
    } else {
        for t in [0.1, 0.3, 0.5, 0.7, 0.9] {
            emit(at(t), t == 0.5);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_a_bend_inside_the_walk_and_keeps_each_cut_and_visit_separate() {
        let (a, b, c, d) = ([10., 60.], [10.001, 60.], [10.001, 60.0005], [10.0011, 60.0005]);
        let input = vec![(4, vec![vec![a, b, c], vec![d]])];
        let trails = colour_walks(&input).unwrap();
        let parts = &trails[0];
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].n, 4);
        let line = &parts[0].line;
        assert_eq!((line.first(), line.last()), (Some(&a), Some(&c)));
        assert!(line.len() > 3 && !line.contains(&b));
        assert!(
            line.iter()
                .all(|p| (a[0]..=b[0]).contains(&p[0]) && (b[1]..=c[1]).contains(&p[1]))
        );
        // Pass within ten metres of the corner, even on a right angle.
        assert!(
            line.iter()
                .any(|p| ((p[0] - b[0]) * 55600.).hypot((p[1] - b[1]) * 111200.) < 10.)
        );
        assert_eq!(parts[1], Part { line: vec![d], n: 4 });
    }

    #[test]
    fn the_colour_changes_on_the_curve_without_a_gap_or_a_new_count() {
        let (a, b, c) = ([10., 60.], [10.001, 60.], [10.001, 60.0005]);
        let trails = colour_walks(&[(1, vec![vec![a, b, c]]), (3, vec![vec![a, b]])]).unwrap();
        let parts = &trails[0];
        assert_eq!(parts.iter().map(|p| p.n).collect::<Vec<_>>(), [4, 2, 1]);
        assert_eq!(parts[0].line.last(), parts[1].line.first());
        assert_ne!(parts[0].line.last(), Some(&b));
        assert_eq!(trails[1], [Part { n: 4, line: vec![a, b] }]);
    }

    #[test]
    fn extra_colour_stops_do_not_move_the_bend() {
        let (a, b, c) = ([10., 60.], [10.001, 60.], [10.002, 60.0004]);
        let walk = (1, vec![vec![a, b, c]]);
        let alone = colour_walks(std::slice::from_ref(&walk)).unwrap();
        let together = colour_walks(&[walk, (3, vec![vec![a, b]])]).unwrap();
        let line = &alone[0][0].line;
        assert!(line.len() > 3);
        assert!(together[0].len() > 1);
        assert!(
            line.iter()
                .all(|p| together[0].iter().any(|part| part.line.contains(p)))
        );
    }

    #[test]
    fn keeps_a_turnaround_and_softens_short_zigzags_in_both_directions() {
        let (a, b, c, d) = ([10., 60.], [10.00025, 60.], [10.00001, 60.00003], [10.0003, 60.00008]);
        let back = vec![a, b, [10.0001, 60.]];
        let trails = colour_walks(&[(1, vec![back.clone(), vec![a, b, c, d], vec![d, c, b, a]])]).unwrap();
        let parts = &trails[0];
        assert_eq!(parts[0].line, back);
        let curve = &parts[1].line;
        assert!(!curve.contains(&b) && !curve.contains(&c));
        assert!(curve.iter().eq(parts[2].line.iter().rev()));
        assert!(curve.windows(2).all(|leg| leg[0][1] <= leg[1][1]));
    }

    #[test]
    fn partial_overlap_colours_the_line_without_moving_it_or_joining_a_gap() {
        let (a, b, c) = ([10., 60.], [10.01, 60.], [10.02, 60.]);
        let trails = colour_walks(&[(1, vec![vec![a, c, c, a], vec![a]]), (2, vec![vec![c, b]])]).unwrap();
        // The short stretch straddling b averages one and three. The return leg has the
        // same colours, without counting itself twice. The final dot starts a new segment.
        assert_eq!(trails[0].iter().map(|p| p.n).collect::<Vec<_>>(), [1, 2, 3, 2, 1, 1]);
        assert_eq!(trails[0][0].line[0], a);
        for pair in trails[0][..5].windows(2) {
            assert_eq!(pair[0].line.last(), pair[1].line.first());
        }
        assert!(trails[0][2].line.contains(&c));
        assert_eq!(trails[0][4].line.last(), Some(&a));
        assert!(trails[0].iter().flat_map(|p| &p.line).all(|p| p[1] == 60.));
        assert_eq!(trails[0].last().unwrap().line, [a]);
        assert_eq!(trails[1][0].n, 3);
        assert!(colour_walks(&[(1, vec![[[0., 0.], [180., 0.]].repeat(400)])]).is_none());
    }
}
