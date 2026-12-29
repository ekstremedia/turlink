//! Where to cut the start and the end off a recorded trip, and what a cut keeps.
//!
//! A recording often runs on: it is started in the car on the way to the walk, or left running on the way home and
//! at the kitchen table. [`Track::suggest`] finds such an end and [`Track::measure`] says what is kept and lost by
//! cutting at two points. Nothing is cut here: a suggestion is only a place, and a track without times has none.
//! The cases a client proves itself against are `tests/cases/trim.json`.
//!
//! The limits are [`WALKING`]: walking pace ends at 10 km/h, a drive stays over 25 km/h for at least 30 seconds, less
//! than 10 minutes of walking may lie beyond a drive, and a standstill lasts at least 10 minutes.
//!
//! * **The speed of a leg** (two fixes of one segment) is the recorded one of the fix it ends at, else distance over
//!   time. A leg without a time at both ends, or over a break, has none.
//! * **A drive** is a stretch faster than walking pace that somewhere stays over the drive speed for the drive's
//!   time. It is cut where the speed left walking pace: the end loses everything after the last fix before it, the
//!   start everything before the first fix after it. A stop inside a drive (a junction, a petrol station) does
//!   not end what is cut: the next drive towards the middle of the track is taken too.
//! * **How far in a drive is looked for:** less than the limit of walking lies between it and that end, and less
//!   walking than lies on its other side. The second half keeps the walk: in "drive, short walk, drive" both drives
//!   are cut and the walk stays, and the two ends can never cross. Walking is the time of the legs that are neither
//!   a drive nor a pause ([`movement`](crate::movement)), so a car left recording in the drive is no walk.
//! * **A standstill** is looked for at the end only: a pause that reaches the last fix and is long enough. A stray
//!   fix does not end it: a pause that resumes where the last one was, within a minute, is the same stay.
//! * **A kept range** is measured as the saved trip will be: distance and height gain leg by leg and run by run,
//!   time as the sum of the runs, and nothing across a break.

use std::ops::Range;

use crate::geo::distance_m;
use crate::heights::{HeightFix, ascent_of_runs};
use crate::model::Point;
use crate::movement::{PAUSE_MIN_S, PAUSE_RADIUS_M, pauses};

/// What counts as a drive and as a standstill for one kind of activity.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Limits {
    /// Metres per second a leg must be **over** to have left the activity's own pace.
    pub walking_pace_ms: f64,
    /// Metres per second a drive is **over**...
    pub drive_speed_ms: f64,
    /// ...for at least this many milliseconds in a row.
    pub drive_min_ms: i64,
    /// A drive is suggested with **less than** this many milliseconds of walking beyond it.
    pub walking_beyond_ms: i64,
    /// A pause at the end that lasts at least this many milliseconds is a standstill.
    pub standstill_ms: i64,
}

/// The limits for walking, the only activity a trip has today. 10 km/h is above a brisk walker going downhill and
/// the noise on top of it; 25 km/h for half a minute is beyond a runner.
pub const WALKING: Limits = Limits {
    walking_pace_ms: 10.0 / 3.6,
    drive_speed_ms: 25.0 / 3.6,
    drive_min_ms: 30_000,
    walking_beyond_ms: 10 * 60_000,
    standstill_ms: 10 * 60_000,
};

/// One fix of a recorded track, with what trimming looks at.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sample {
    /// Degrees north.
    pub lat: f64,
    /// Degrees east.
    pub lon: f64,
    /// Metres above sea level, if known.
    pub ele: Option<f64>,
    /// When the fix was taken, in milliseconds since 1970-01-01T00:00:00Z, if known.
    pub time_ms: Option<i64>,
    /// The speed the device measured, metres per second, if it did.
    pub speed_ms: Option<f64>,
    /// This fix starts a new segment: it is not joined to the fix before it.
    pub new_segment: bool,
}

/// Why a cut is suggested.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    /// The end is a car's (or a boat's) and not a walk.
    Drive,
    /// The recorder stayed put until it was stopped.
    Standstill,
}

/// A suggested cut at one end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cut {
    /// The index of the fix that becomes the track's new first or last one: it is kept.
    pub at: usize,
    /// What was found beyond it.
    pub reason: Reason,
}

/// The cuts worth offering. When both are there, `start.at` is before `end.at`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Cuts {
    /// The new first fix.
    pub start: Option<Cut>,
    /// The new last fix.
    pub end: Option<Cut>,
}

/// The numbers of a stretch of a track.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Numbers {
    /// Horizontal metres.
    pub distance_m: f64,
    /// Seconds, the sum of the runs' own spans; `None` when no run has two timed fixes.
    pub duration_s: Option<f64>,
    /// Metres climbed ([`ascent_of_runs`]); `None` when no run has two heights.
    pub ascent_m: Option<f64>,
}

/// What cutting at two fixes keeps and loses. The three share the fixes they are cut at, so the distances and times
/// add up to the whole track's. The height gains need not: each is counted on its own, as a saved trip's is.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Measure {
    /// From the new first fix to the new last one.
    pub kept: Numbers,
    /// From the track's first fix to the new first one.
    pub lost_start: Numbers,
    /// From the new last fix to the track's last one.
    pub lost_end: Numbers,
}

/// A track made ready for trimming. The costly part of measuring (the trigonometry) is done once in [`Track::new`],
/// so that [`Track::measure`] is cheap enough to ask at every step of a dragged handle.
#[derive(Debug, Clone)]
pub struct Track {
    points: Vec<Point>,
    speeds_ms: Vec<Option<f64>>,
    /// Kept beside `points` so that a run of heights is a slice, with nothing to copy while a handle is dragged.
    /// With their times, which say how far the smoothing of a recorded track reaches.
    pub(crate) heights: Vec<HeightFix>,
    /// Whether the fix is joined to the one before it: not the first, no break, both with a position.
    joined: Vec<bool>,
    /// Metres along the track to each fix.
    pub(crate) along_m: Vec<f64>,
}

impl Track {
    /// Takes the fixes of a track in the order they were recorded.
    pub fn new(samples: &[Sample]) -> Track {
        let count = samples.len();
        let mut track = Track {
            points: Vec::with_capacity(count),
            speeds_ms: Vec::with_capacity(count),
            heights: Vec::with_capacity(count),
            joined: Vec::with_capacity(count),
            along_m: Vec::with_capacity(count),
        };
        let placed = |point: &Point| point.lat.is_finite() && point.lon.is_finite();
        let mut travelled = 0.0;
        for sample in samples {
            let mut point = Point::new(sample.lat, sample.lon);
            point.ele = sample.ele;
            point.time_ms = sample.time_ms;
            let join = match track.points.last() {
                Some(before) if !sample.new_segment && placed(before) && placed(&point) => {
                    travelled += distance_m(before, &point);
                    true
                }
                _ => false,
            };
            track.points.push(point);
            track.speeds_ms.push(sample.speed_ms);
            track.heights.push(HeightFix {
                ele: sample.ele,
                time_ms: sample.time_ms,
            });
            track.joined.push(join);
            track.along_m.push(travelled);
        }
        track
    }

    /// Where a drive or a standstill begins at an end of the track, by the [`WALKING`] limits.
    ///
    /// ```
    /// use turlink_core::trim::{Reason, Sample, Track};
    ///
    /// // Two minutes of walking, then a minute at 54 km/h: a fix every ten seconds.
    /// let fix = |i: i64, north_m: f64| Sample {
    ///     lat: 60.0 + north_m / 111_195.0,
    ///     lon: 10.0,
    ///     ele: None,
    ///     time_ms: Some(i * 10_000),
    ///     speed_ms: None,
    ///     new_segment: false,
    /// };
    /// let walk = (0..=12).map(|i| fix(i, i as f64 * 12.0));
    /// let drive = (13..=18).map(|i| fix(i, 144.0 + (i - 12) as f64 * 150.0));
    /// let track = Track::new(&walk.chain(drive).collect::<Vec<_>>());
    ///
    /// let end = track.suggest().end.unwrap();
    /// assert_eq!((end.at, end.reason), (12, Reason::Drive));
    /// assert_eq!(track.measure(0, end.at).unwrap().kept.duration_s, Some(120.0));
    /// ```
    pub fn suggest(&self) -> Cuts {
        let pauses = self.pauses();
        let drives = self.drives(&WALKING);
        let walked = self.walked_ms(&pauses, &drives);
        let total = walked.last().copied().unwrap_or(0);
        // Whether a drive with `beyond` milliseconds of walking between it and its end, and `before` on its other
        // side, is part of that end.
        let is_end = |beyond: i64, before: i64| beyond < WALKING.walking_beyond_ms && beyond < before;

        // From each end inwards: the walking beyond a drive only grows, so the first refusal ends the search.
        let start = drives
            .iter()
            .take_while(|&&(first, last)| is_end(walked[first], total - walked[last]))
            .last()
            .map(|&(_, last)| Cut {
                at: last,
                reason: Reason::Drive,
            });
        let drive_end = drives
            .iter()
            .rev()
            .take_while(|&&(first, last)| is_end(total - walked[last], walked[first]))
            .last()
            .map(|&(first, _)| Cut {
                at: first,
                reason: Reason::Drive,
            });
        let standstill = self.standstill(&pauses, &WALKING).map(|at| Cut {
            at,
            reason: Reason::Standstill,
        });
        // The one that cuts more; a drive with a stop after it is a drive.
        let end = match (drive_end, standstill) {
            (Some(drive), Some(stop)) if stop.at < drive.at => Some(stop),
            (drive, stop) => drive.or(stop),
        };
        // A cut that leaves fewer than two fixes keeps no trip.
        let end = end.filter(|end| end.at > start.map_or(0, |start| start.at));

        Cuts { start, end }
    }

    /// The numbers of what is kept and lost when the track is cut to the fixes `from..=to`; `None` when `to` is
    /// before `from` or past the last fix. The time taken grows with the track's length, not with its square.
    pub fn measure(&self, from: usize, to: usize) -> Option<Measure> {
        let last = self.points.len().checked_sub(1)?;
        (from <= to && to <= last).then(|| Measure {
            kept: self.numbers(from, to),
            lost_start: self.numbers(0, from),
            lost_end: self.numbers(to, last),
        })
    }

    /// The numbers of the fixes `from..=to`.
    fn numbers(&self, from: usize, to: usize) -> Numbers {
        let runs = self.runs(from..to + 1);
        let mut duration_ms: Option<i64> = None;
        for run in &runs {
            let (mut earliest, mut latest, mut timed) = (i64::MAX, i64::MIN, 0);
            for time in self.points[run.clone()].iter().filter_map(|point| point.time_ms) {
                (earliest, latest, timed) = (earliest.min(time), latest.max(time), timed + 1);
            }
            // One time is no span: it would read as "no time passed".
            if timed >= 2 {
                let span = latest.saturating_sub(earliest);
                duration_ms = Some(duration_ms.unwrap_or(0).saturating_add(span));
            }
        }
        Numbers {
            distance_m: self.along_m[to] - self.along_m[from],
            duration_s: duration_ms.map(|millis| millis as f64 / 1000.0),
            ascent_m: ascent_of_runs(runs.into_iter().map(|run| &self.heights[run])),
        }
    }

    /// `range` split at its breaks.
    fn runs(&self, range: Range<usize>) -> Vec<Range<usize>> {
        let mut runs = Vec::new();
        let mut first = range.start;
        for (index, joined) in self.joined.iter().enumerate().take(range.end).skip(range.start + 1) {
            if !joined {
                runs.push(first..index);
                first = index;
            }
        }
        runs.push(first..range.end);
        runs
    }

    /// Milliseconds from the fix before `index` to it, or `None` when they are not joined, one of them has no time,
    /// or the clock ran backwards.
    fn leg_ms(&self, index: usize) -> Option<i64> {
        if !self.joined[index] {
            return None;
        }
        self.points[index - 1]
            .millis_until(&self.points[index])
            .filter(|millis| *millis >= 0)
    }

    /// The drives, in order, as the fixes each begins and ends at.
    pub(crate) fn drives(&self, limits: &Limits) -> Vec<(usize, usize)> {
        let mut drives = Vec::new();
        // The stretch over walking pace being read, how long it has been over the drive speed in a row, and whether
        // that has been long enough.
        let mut stretch: Option<(usize, usize)> = None;
        let (mut fast_ms, mut driven) = (0_i64, false);
        for index in 1..self.points.len() {
            let millis = self.leg_ms(index);
            // Two fixes at the same time say nothing about speed, and must not end a drive.
            if millis == Some(0) {
                continue;
            }
            let speed = millis.map(|millis| {
                self.speeds_ms[index]
                    .filter(|speed| speed.is_finite() && *speed >= 0.0)
                    .unwrap_or_else(|| (self.along_m[index] - self.along_m[index - 1]) / (millis as f64 / 1000.0))
            });
            match (speed, millis) {
                (Some(speed), Some(millis)) if speed > limits.walking_pace_ms => {
                    stretch = Some((stretch.map_or(index - 1, |(first, _)| first), index));
                    fast_ms = if speed > limits.drive_speed_ms {
                        fast_ms.saturating_add(millis)
                    } else {
                        0
                    };
                    driven |= fast_ms >= limits.drive_min_ms;
                }
                _ => {
                    drives.extend(stretch.take().filter(|_| driven));
                    (fast_ms, driven) = (0, false);
                }
            }
        }
        drives.extend(stretch.filter(|_| driven));
        drives
    }

    /// The pauses of every unbroken run of timed fixes, as the fixes each begins and ends at, in order.
    pub(crate) fn pauses(&self) -> Vec<(usize, usize)> {
        let mut found = Vec::new();
        let mut run: Vec<&Point> = Vec::new();
        let mut first = 0;
        // One step past the last fix, so that the last run is searched like the others.
        for index in 0..=self.points.len() {
            let goes_on = index < self.points.len() && !run.is_empty() && self.leg_ms(index).is_some();
            if !goes_on {
                for (from, to) in pauses(&run) {
                    found.push((first + from, first + to));
                }
                run.clear();
                first = index;
            }
            if let Some(point) = self.points.get(index).filter(|point| point.time_ms.is_some()) {
                run.push(point);
            }
        }
        found
    }

    /// Milliseconds of walking from the first fix to each fix: the legs that are neither a drive nor a pause.
    fn walked_ms(&self, pauses: &[(usize, usize)], drives: &[(usize, usize)]) -> Vec<i64> {
        let mut walking = vec![true; self.points.len()];
        for &(first, last) in pauses.iter().chain(drives) {
            walking[first + 1..=last].fill(false);
        }
        let mut walked = Vec::with_capacity(self.points.len());
        let mut sum = 0_i64;
        for (index, walking) in walking.into_iter().enumerate() {
            if walking {
                sum = sum.saturating_add(self.leg_ms(index).unwrap_or(0));
            }
            walked.push(sum);
        }
        walked
    }

    /// The fix a standstill that lasts to the end of the track begins at.
    fn standstill(&self, pauses: &[(usize, usize)], limits: &Limits) -> Option<usize> {
        let &(mut first, last) = pauses.last()?;
        if last + 1 != self.points.len() {
            return None;
        }
        // Back over the pauses that are the same stay, broken by a fix or two that strayed.
        for &(earlier, end) in pauses.iter().rev().skip(1) {
            let same_stay = self.leg_run(end, first)
                && self.points[end]
                    .millis_until(&self.points[first])
                    .is_some_and(|millis| millis < PAUSE_MIN_S * 1000)
                && distance_m(&self.points[end], &self.points[first]) <= PAUSE_RADIUS_M;
            if !same_stay {
                break;
            }
            first = earlier;
        }
        let stayed = self.points[first].millis_until(&self.points[last])?;
        (stayed >= limits.standstill_ms).then_some(first)
    }

    /// Whether every leg from the fix `from` to the fix `to` has a time: no break between them.
    fn leg_run(&self, from: usize, to: usize) -> bool {
        (from + 1..=to).all(|index| self.leg_ms(index).is_some())
    }
}
