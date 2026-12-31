//! Colour the actual lines of finished walks. The fixed grid measures use only. No point is moved
//! onto it and no two segments are linked, even when they occupy the same square.

use std::collections::HashMap;

use serde::Serialize;

use crate::cells::plane;

type Place = [f64; 2];

/// The part of a walk between two changes of colour, or an isolated visit.
#[derive(Debug, Serialize, PartialEq)]
pub struct Part {
    /// Distinct walks here, saturated at the hottest colour.
    pub n: usize,
    /// Longitudes and latitudes along the original line, including both ends.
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

/// Call twice in the same order, first to count distinct walks, then to split only where the colour changes.
fn sample(line: &[Place], left: &mut usize, mut visit: impl FnMut(u64, Place, Place)) -> Option<()> {
    let &[lon, lat] = line.first()?;
    let mut a = plane(lat, lon);
    if line.len() == 1 {
        *left = left.checked_sub(1)?;
        visit(square(a.0, a.1), line[0], line[0]);
    }
    for leg in line.windows(2) {
        let [x, y] = leg[0];
        let [lon, lat] = leg[1];
        let b = plane(lat, lon);
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let steps = ((dx.abs().max(dy.abs()) / (EDGE / 2.0)).ceil() as usize).clamp(1, 4000);
        *left = left.checked_sub(steps)?;
        let mut start = leg[0];
        for i in 1..=steps {
            let mid = (i as f64 - 0.5) / steps as f64;
            let t = i as f64 / steps as f64;
            let end = if i == steps {
                leg[1]
            } else {
                [x + (lon - x) * t, y + (lat - y) * t]
            };
            visit(square(a.0 + dx * mid, a.1 + dy * mid), start, end);
            start = end;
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
            sample(line, &mut left, |key, _, _| {
                let (last, count) = counts.entry(key).or_insert((usize::MAX, 0));
                if *last != index {
                    *last = index;
                    *count = (*count + weight).min(HOT);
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
            let mut vertex = 1;
            sample(line, &mut left, |key, start, end| {
                let n = counts[&key].1;
                if current != n {
                    if current != 0 && parts.last().unwrap().line.last() != Some(&start) {
                        parts.last_mut().unwrap().line.push(start);
                    }
                    parts.push(Part { n, line: vec![start] });
                    current = n;
                }
                if line.get(vertex) == Some(&end) {
                    parts.last_mut().unwrap().line.push(end);
                    vertex += 1;
                }
            })?;
        }
        result.push(parts);
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_overlap_colours_the_line_without_moving_it_or_joining_a_gap() {
        let (a, b, c) = ([10., 60.], [10.01, 60.], [10.02, 60.]);
        let trails = colour_walks(&[(1, vec![vec![a, c, c, a], vec![a]]), (2, vec![vec![c, b]])]).unwrap();
        assert_eq!(trails[0].iter().map(|p| p.n).collect::<Vec<_>>(), [1, 3, 1, 1]);
        assert_eq!(trails[0][0].line[0], a);
        assert_eq!(trails[0][0].line.last(), trails[0][1].line.first());
        assert!(trails[0].iter().flat_map(|p| &p.line).all(|p| p[1] == 60.));
        assert_eq!(trails[0].last().unwrap().line, [a]);
        assert_eq!(trails[1][0].n, 3);
        assert!(colour_walks(&[(1, vec![vec![[0., 0.], [180., 0.]].repeat(400)])]).is_none());
    }
}
