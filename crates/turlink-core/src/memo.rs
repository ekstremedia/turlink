//! What an edit does not have to measure again.
//!
//! Measuring a segment is mostly cheap passes over its points (sums, a comparison per point) and
//! three costly things: a distance per leg (trigonometry), the smoothing of the height and speed
//! profiles (a sort of up to 31 values per point) and the search for pauses (distances to the fixes
//! that follow each fix, about ten per fix for a walker). On 100,000 points the three are most of the
//! time. [`Memo`] keeps their results for one segment. When the visitor changes some points,
//! [`Memo::spliced`] works out again only what those points can have changed, and
//! [`measure`](crate::stats) reads the rest from here (it is [`Compute`]) and does its cheap passes
//! over everything as it always does. So a number after an edit is made by the same code as the number
//! of a file just opened, and differs only in where the costly results come from; `tests/edit.rs`
//! checks that they agree, bit for bit, after random edits.
//!
//! What an edit can change, which is the whole of the rule:
//!
//! * **Legs.** A leg is the distance between two neighbours, so only the legs at the changed
//!   points can change: the one into the first changed point, and the one out of the last (which is
//!   the leg into the point after the change, new neighbours or not).
//! * **Smoothed profiles.** A smoothed value depends only on the values near it
//!   ([`Profile::splice`] says how near), so a change to some entries of a profile is filtered again
//!   around those entries and nowhere else. A speed is a leg over its time, so the speeds that change
//!   are those of the changed points and of the one after. An edit that leaves a segment with fewer
//!   than two times, or gives it two, changes which filter its heights get, and they are all done
//!   again. The *counting* of ascent and descent (the 3 m rule, which depends on where the count last
//!   stood) is not remembered: it is one pass of a comparison per point and can change from the edit to
//!   the end, so it is simply done again.
//! * **Pauses.** A stay anchored at a fix looks only at fixes after it, up to
//!   [`Probe::reach`]. So a change can only matter to the anchors at or before it whose reach
//!   gets to it, and those are searched again (an anchor one before the change is searched again as
//!   well: whether a leg exists between two fixes decides where a run of timed fixes ends). Every
//!   anchor after the change, and every one before that cannot see it, keeps its answer, and an
//!   answer is valid wherever the fixes it was made from end up, because it is kept as distances.
//!
//! Positions are assumed to be numbers: the editor refuses any other (see [`crate::edit`]), where
//! [`compute_stats`](crate::compute_stats) also copes with a hand-made trip that has none.

use crate::geo::distance_m;
use crate::model::Point;
use crate::movement::{Probe, pauses_remembering};
use crate::smooth::{Profile, Rule, Sample};
use crate::stats::{Compute, height_rule, height_sample, leg_speed, speed_sample};

/// The remembered work for one segment, parallel to its points.
pub(crate) struct Memo {
    /// Metres from the previous point to each point (0 for the first).
    legs: Vec<f64>,
    /// The filtered profile of the points that have a height.
    heights: Profile,
    /// The smoothed profile of the legs that have a speed.
    speeds: Profile,
    /// Whether each point has a speed: where in `speeds` a point's leg stands.
    speedy: Vec<bool>,
    /// The result of the pause search anchored at each point, if it has been made and is still valid.
    probes: Vec<Probe>,
}

impl Memo {
    /// Everything for `points`, which is as much work as measuring them once, minus the pauses, which
    /// are searched the first time they are asked for.
    pub(crate) fn build(points: &[Point]) -> Memo {
        let legs: Vec<f64> = (0..points.len()).map(|index| leg(points, index)).collect();
        let speeds: Vec<Option<Sample>> = (0..points.len()).map(|index| speed(points, &legs, index)).collect();
        Memo {
            heights: Profile::new(height_rule(points), heights(points)),
            speedy: speeds.iter().map(Option::is_some).collect(),
            speeds: Profile::new(Rule::Recorded, speeds.into_iter().flatten().collect()),
            probes: vec![Probe::default(); points.len()],
            legs,
        }
    }

    /// Brings the memory up to date after `removed` (which were at `at`) were taken out of the
    /// segment and `inserted` points were put in their place, so that `points` is the segment as it is now.
    pub(crate) fn spliced(&mut self, points: &[Point], at: usize, removed: &[Point], inserted: usize) {
        // Legs: the new ones are worked out, and so is the one into the point after them.
        self.legs
            .splice(at..at + removed.len(), std::iter::repeat_n(0.0, inserted));
        let through = (at + inserted + 1).min(points.len());
        for (offset, metres) in self.legs[at..through].iter_mut().enumerate() {
            *metres = leg(points, at + offset);
        }

        // Pauses: an anchor before the change that can see it (or touches it) forgets its answer.
        // Looked at before the points are removed from the list, as the numbers are the old ones.
        let touches = at.saturating_sub(1);
        for (anchor, probe) in self.probes[..at].iter_mut().enumerate() {
            if probe.reach() > 0 && anchor + probe.reach() >= touches {
                *probe = Probe::default();
            }
        }
        self.probes
            .splice(at..at + removed.len(), std::iter::repeat_n(Probe::default(), inserted));

        // Heights: the entries of the profile that went and came.
        let rule = height_rule(points);
        if rule == self.heights.rule() {
            let before = points[..at].iter().filter_map(height_sample).count();
            let went = removed.iter().filter_map(height_sample).count();
            let came = points[at..at + inserted].iter().filter_map(height_sample).collect();
            self.heights.splice(before, went, came);
        } else {
            self.heights = Profile::new(rule, heights(points));
        }

        // Speeds: those of the points that went and came, and of the point after them, whose leg has a new start.
        let before = self.speedy[..at].iter().filter(|speedy| **speedy).count();
        let old_through = (at + removed.len() + 1).min(self.speedy.len());
        let went = self.speedy[at..old_through].iter().filter(|speedy| **speedy).count();
        let came: Vec<Option<Sample>> = (at..through).map(|index| speed(points, &self.legs, index)).collect();
        self.speedy.splice(at..old_through, came.iter().map(Option::is_some));
        self.speeds.splice(before, went, came.into_iter().flatten().collect());

        debug_assert_eq!(self.legs.len(), points.len());
        debug_assert_eq!(self.probes.len(), points.len());
        debug_assert_eq!(self.speedy.len(), points.len());
        debug_assert_eq!(self.heights.len(), heights(points).len());
    }
}

/// The leg into point `index`: 0 for the first point.
fn leg(points: &[Point], index: usize) -> f64 {
    if index == 0 {
        0.0
    } else {
        distance_m(&points[index - 1], &points[index])
    }
}

/// The speed of the leg into point `index`, as a sample of the speed profile; `None` where there is none.
fn speed(points: &[Point], legs: &[f64], index: usize) -> Option<Sample> {
    let from = points.get(index.checked_sub(1)?)?;
    let speed_ms = leg_speed(from, &points[index], legs[index])?;
    Some(speed_sample(&points[index], speed_ms))
}

/// The height profile of the points, in order.
fn heights(points: &[Point]) -> Vec<Sample> {
    points.iter().filter_map(height_sample).collect()
}

impl Compute for Memo {
    fn leg_m(&mut self, _points: &[Point], index: usize) -> f64 {
        self.legs[index]
    }

    // One run per segment, since no position is missing: these are the profiles the memory is of.
    fn heights(&mut self, rule: Rule, samples: Vec<Sample>) -> Vec<f64> {
        debug_assert_eq!(samples.len(), self.heights.len());
        if samples.len() == self.heights.len() && rule == self.heights.rule() {
            self.heights.values().to_vec()
        } else {
            Profile::new(rule, samples).into_values()
        }
    }

    fn speeds(&mut self, samples: Vec<Sample>) -> Vec<f64> {
        debug_assert_eq!(samples.len(), self.speeds.len());
        if samples.len() == self.speeds.len() {
            self.speeds.values().to_vec()
        } else {
            Profile::new(Rule::Recorded, samples).into_values()
        }
    }

    fn pauses(&mut self, first: usize, fixes: &[&Point]) -> Vec<(usize, usize)> {
        pauses_remembering(fixes, &mut self.probes[first..first + fixes.len()])
    }
}
