//! The one smoothing of a recorded track's heights and speeds (`docs/map-screen.md`, R48).
//!
//! A GPS or barometer profile has single bad readings, short dips and a wobble of some metres, and a
//! speed worked out between two fixes jumps with the position noise. Two passes over the known values,
//! each centred on the value it replaces:
//!
//! 1. the **median** of the neighbourhood, which drops spikes and short dips and keeps edges, and
//! 2. the **mean** of those medians over the same neighbourhood, which takes the wobble out.
//!
//! The neighbourhood is the values recorded within [`SMOOTH_WINDOW_MS`] on either side, at most
//! [`SMOOTH_REACH`] of them, and **the same number on both sides**, so a steady slope is not bent. Near
//! an end it shrinks to stay centred, and the two end values get Tukey's end rule, so a bad first or
//! last fix is dropped without inventing a trend.
//!
//! There is no speed limit anywhere: a value is an outlier only against the values around it, so a
//! walk, a bike ride and a ski run each set their own limit. A line without times is planned or drawn,
//! not recorded, and keeps the older five-point median ([`Rule::Planned`]). So does a stretch drawn onto
//! a recording: a value without a time is near no other, so it gets the five-point median at most (at an
//! end, no end rule) and no neighbourhood grows across it.
//!
//! The Android app ports this file; `tests/cases/ascent.json` holds what both must give. The mean is
//! the middle median plus the sum, in order from the earliest, of each median's difference from it,
//! divided by their number; keep that order, so that the two agree to the last digit.

use crate::heights::MEDIAN_WINDOW;

/// How far in time, to each side, a neighbourhood reaches, in milliseconds.
pub const SMOOTH_WINDOW_MS: i64 = 15_000;

/// The most values a neighbourhood takes from each side (15 s of a fix a second).
pub const SMOOTH_REACH: usize = 15;

/// The fewest values on each side the median takes where there are that many: the five-point median of
/// a planned line, so a sparse recording is never filtered less than a plan is.
const MEDIAN_HALF: usize = MEDIAN_WINDOW / 2;

/// The fewest values for Tukey's end rule: each end needs the two medians beside it.
const END_RULE_FROM: usize = 4;

/// How far from a changed value a median can change: the reach, and the two values the end rule looks past it.
const SPLICE_MARGIN: usize = SMOOTH_REACH + 3;

/// One known value of a profile: a height in metres or a speed in metres per second.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Sample {
    pub value: f64,
    /// When it was recorded; `None` for a drawn point. A value without a time is near no other.
    pub time_ms: Option<i64>,
}

/// Which filter a profile gets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Rule {
    /// Recorded with times: the two passes above.
    Recorded,
    /// Planned or drawn: the five-point median alone, shrinking at the ends.
    Planned,
}

impl Rule {
    /// The rule for a run of points with these times: recorded once two of them have one.
    pub(crate) fn of(times: impl Iterator<Item = Option<i64>>) -> Rule {
        if times.flatten().nth(1).is_some() {
            Rule::Recorded
        } else {
            Rule::Planned
        }
    }
}

/// A profile and its filtered values, kept so that an edit recomputes only what it can have changed.
pub(crate) struct Profile {
    rule: Rule,
    samples: Vec<Sample>,
    /// The first pass, parallel to `samples`.
    medians: Vec<f64>,
    /// The result, parallel to `samples`.
    values: Vec<f64>,
}

impl Profile {
    pub(crate) fn new(rule: Rule, samples: Vec<Sample>) -> Profile {
        let length = samples.len();
        let mut profile = Profile {
            rule,
            samples,
            medians: vec![0.0; length],
            values: vec![0.0; length],
        };
        profile.refresh(0, length, 0, length);
        profile
    }

    pub(crate) fn rule(&self) -> Rule {
        self.rule
    }

    pub(crate) fn len(&self) -> usize {
        self.samples.len()
    }

    /// The filtered values, one for each sample.
    pub(crate) fn values(&self) -> &[f64] {
        &self.values
    }

    pub(crate) fn into_values(self) -> Vec<f64> {
        self.values
    }

    /// Takes out `went` samples at `at`, puts `came` there, and filters again as far as that reaches. The
    /// result is the same, bit for bit, as filtering the new profile from nothing.
    pub(crate) fn splice(&mut self, at: usize, went: usize, came: Vec<Sample>) {
        let count = came.len();
        self.samples.splice(at..at + went, came);
        self.medians.splice(at..at + went, std::iter::repeat_n(f64::NAN, count));
        self.values.splice(at..at + went, std::iter::repeat_n(f64::NAN, count));
        let around = |margin: usize| {
            let to = (at + count + margin).min(self.samples.len());
            (at.saturating_sub(margin).min(to), to)
        };
        // A value is the mean of medians up to a reach away, so it changes further out than a median does.
        let (from, to) = around(SPLICE_MARGIN);
        let (value_from, value_to) = around(2 * SPLICE_MARGIN);
        self.refresh(from, to, value_from, value_to);
    }

    fn refresh(&mut self, from: usize, to: usize, value_from: usize, value_to: usize) {
        for index in from..to {
            self.medians[index] = median_at(self.rule, &self.samples, index);
        }
        for index in value_from..value_to {
            self.values[index] = match self.rule {
                Rule::Planned => self.medians[index],
                Rule::Recorded => {
                    let reach = reach(&self.samples, index);
                    let near = &self.medians[index - reach..=index + reach];
                    // As differences from the middle one, so that values all alike stay exactly as they are.
                    let middle = self.medians[index];
                    middle + near.iter().fold(0.0, |sum, value| sum + (value - middle)) / near.len() as f64
                }
            };
        }
    }
}

/// How many samples on each side of `index` were recorded within the window: as many on one side as on
/// the other, never past an end and never more than [`SMOOTH_REACH`].
fn reach(samples: &[Sample], index: usize) -> usize {
    let near = |other: usize| match (samples[index].time_ms, samples[other].time_ms) {
        (Some(a), Some(b)) => a.abs_diff(b) <= SMOOTH_WINDOW_MS as u64,
        _ => false,
    };
    let most = SMOOTH_REACH.min(index).min(samples.len() - 1 - index);
    let mut reach = 0;
    while reach < most && near(index - reach - 1) && near(index + reach + 1) {
        reach += 1;
    }
    reach
}

/// The first pass at `index`.
fn median_at(rule: Rule, samples: &[Sample], index: usize) -> f64 {
    let length = samples.len();
    let end = index == 0 || index + 1 == length;
    if rule == Rule::Recorded && end && length >= END_RULE_FROM && samples[index].time_ms.is_some() {
        // Tukey's end rule: the median of the end value itself, its neighbour, and the line through the two
        // values beside it carried on to the end. A steady slope stays; a lone bad value goes.
        let (beside, beyond) = if index == 0 { (1, 2) } else { (length - 2, length - 3) };
        let beside = window_median(rule, samples, beside);
        let beyond = window_median(rule, samples, beyond);
        let mut three = [samples[index].value, beside, 3.0 * beside - 2.0 * beyond];
        sort(&mut three);
        return three[1];
    }
    window_median(rule, samples, index)
}

/// The median of the neighbourhood of `index`, which is centred and so has an odd number of values.
fn window_median(rule: Rule, samples: &[Sample], index: usize) -> f64 {
    let fewest = MEDIAN_HALF.min(index).min(samples.len() - 1 - index);
    let half = match rule {
        Rule::Planned => fewest,
        Rule::Recorded => fewest.max(reach(samples, index)),
    };
    let mut window = [0.0; 2 * SMOOTH_REACH + 1];
    let window = &mut window[..2 * half + 1];
    for (slot, sample) in window.iter_mut().zip(&samples[index - half..=index + half]) {
        *slot = sample.value;
    }
    sort(window);
    window[half]
}

/// Sorts a window by [`f64::total_cmp`], in place. An insertion sort written out: a window holds at most 31 values,
/// and the standard library's sort would add some 5 kB to the WebAssembly module the page downloads.
fn sort(values: &mut [f64]) {
    for next in 1..values.len() {
        let value = values[next];
        let mut at = next;
        while at > 0 && value.total_cmp(&values[at - 1]).is_lt() {
            values[at] = values[at - 1];
            at -= 1;
        }
        values[at] = value;
    }
}

#[cfg(test)]
mod tests {
    use super::{Profile, Rule, Sample};

    /// A linear congruential generator, so that the random splices are the same on every run.
    fn random(state: &mut u64, below: usize) -> usize {
        *state = state.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        (*state >> 33) as usize % below
    }

    /// A sample with a random height and a time that mostly steps forward, sometimes jumps and is sometimes missing.
    fn sample(state: &mut u64, at: usize) -> Sample {
        let value = random(state, 4000) as f64 / 37.0;
        let time = at as i64 * 1000 + random(state, 30) as i64 * random(state, 3000) as i64;
        Sample {
            value,
            time_ms: (random(state, 9) > 0).then_some(time),
        }
    }

    #[test]
    fn a_splice_gives_bit_for_bit_what_filtering_from_nothing_gives() {
        let mut state = 7;
        for rule in [Rule::Recorded, Rule::Planned] {
            let mut samples: Vec<Sample> = (0..200).map(|at| sample(&mut state, at)).collect();
            let mut kept = Profile::new(rule, samples.clone());
            for round in 0..600 {
                let at = match random(&mut state, 4) {
                    0 => 0,
                    1 => samples.len(),
                    _ => random(&mut state, samples.len() + 1),
                };
                let at = at.min(samples.len());
                let went = random(&mut state, 5).min(samples.len() - at);
                // Now and then down to a handful of values, where the end rule comes and goes.
                let went = if round % 97 == 0 { samples.len() - at } else { went };
                let came: Vec<Sample> = (0..random(&mut state, 5)).map(|i| sample(&mut state, at + i)).collect();

                samples.splice(at..at + went, came.clone());
                kept.splice(at, went, came);

                let fresh = Profile::new(rule, samples.clone());
                let bits = |profile: &Profile| profile.values().iter().map(|v| v.to_bits()).collect::<Vec<_>>();
                assert_eq!(bits(&kept), bits(&fresh), "{rule:?} round {round}");
            }
        }
    }

    /// The planned line's five-point median, on heights with no times.
    fn planned(heights: &[f64]) -> Vec<f64> {
        let samples = heights.iter().map(|&value| Sample { value, time_ms: None }).collect();
        Profile::new(Rule::Planned, samples).into_values()
    }

    #[test]
    fn a_planned_line_keeps_the_five_point_median() {
        // A lone spike goes, a step that lasts stays, and so do the ends.
        assert_eq!(planned(&[100.0, 100.0, 180.0, 100.0, 100.0, 100.0]), [100.0; 6]);
        assert_eq!(
            planned(&[0.0, 0.0, 0.0, 10.0, 10.0, 10.0]),
            [0.0, 0.0, 0.0, 10.0, 10.0, 10.0]
        );
        // Second point: window of 3 = {1, 50, 3} -> 3. Third: window of 5 = {1, 50, 3, 4, 5} -> 4.
        assert_eq!(
            planned(&[1.0, 50.0, 3.0, 4.0, 5.0, 6.0]),
            [1.0, 3.0, 4.0, 5.0, 5.0, 6.0]
        );
        assert_eq!(planned(&[]), [] as [f64; 0]);
        assert_eq!(planned(&[7.0]), [7.0]);
        assert_eq!(planned(&[7.0, 9.0]), [7.0, 9.0]);
    }

    #[test]
    fn a_steady_slope_is_not_bent() {
        let slope: Vec<Sample> = (0..100)
            .map(|i| Sample {
                value: f64::from(i),
                time_ms: Some(i64::from(i) * 5000),
            })
            .collect();
        let values = Profile::new(Rule::Recorded, slope).into_values();
        assert_eq!(values, (0..100).map(f64::from).collect::<Vec<_>>());
    }
}
