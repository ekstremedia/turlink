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

/// An original leg keeps its endpoints. Only long legs need extra points, and only at a colour change.
/// Average the density over short stretches instead of flickering between colours at every grid edge.
fn sample(line: &[Place], left: &mut usize, mut visit: impl FnMut(&[u64], Place, Option<Place>)) -> Option<()> {
    let &[lon, lat] = line.first()?;
    let mut a = plane(lat, lon);
    if line.len() == 1 {
        *left = left.checked_sub(1)?;
        visit(&[square(a.0, a.1)], line[0], None);
    }
    for leg in line.windows(2) {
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
            visit(
                keys,
                [x + (lon - x) * t, y + (lat - y) * t],
                (last == steps).then_some(leg[1]),
            );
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
            sample(line, &mut left, |keys, start, vertex| {
                let total = keys.iter().map(|key| counts[key].1).sum::<usize>();
                let n = (total + keys.len() / 2) / keys.len();
                if current != n {
                    if current != 0 {
                        let previous = &mut parts.last_mut().unwrap().line;
                        if previous.last() != Some(&start) {
                            previous.push(start);
                        }
                    }
                    parts.push(Part { n, line: vec![start] });
                    current = n;
                }
                if let Some(end) = vertex {
                    parts.last_mut().unwrap().line.push(end);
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
