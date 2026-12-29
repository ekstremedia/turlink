//! Finding GPS spikes: points that are somewhere the walker cannot have been.
//!
//! A receiver sometimes reports a fix hundreds of metres or kilometres off, for one point or a few, and
//! then is back on the track. The numbers count such a point as real (see [`stats`](crate::stats)): its
//! two long legs add to the distance. (The graphs and the climb are smoothed, see the `smooth` module, so
//! the distance and the map are where it shows.) [`find_spikes`] finds them so that the page can offer to
//! take them out. It only ever *finds*: nothing is corrected, smoothed or moved, and the visitor decides.
//!
//! # The rule
//!
//! A spike is a run of points that the track **jumps to and jumps straight back from**. Each segment is
//! looked at on its own (nothing across a break), by its legs:
//!
//! 1. A leg is a *jump* when it is long for this track. With times that means a speed above
//!    [`SPEED_FACTOR`] times the track's own upper-quartile speed and at least [`SPEED_FLOOR_MS`];
//!    a leg with no usable time (no time, two equal times, time running backwards) is judged by its
//!    length instead: above [`LEG_FACTOR`] times the upper-quartile leg and at least [`LEG_FLOOR_M`].
//!    So a file without any times is judged entirely by geometry. A jump is never shorter than
//!    [`MIN_JUMP_M`]: a few metres is ordinary GPS error, not worth a suggestion.
//! 2. A jump into a point and the next jump, at most [`MAX_RUN`] points later, enclose a run. The
//!    run is a spike when the track *returns*: the straight leg that would replace the run from the point
//!    before it to the point after it is at most [`RETURN_RATIO`] of the shorter of the two jumps, and is
//!    not a jump itself (so removing the run leaves a line that is plausible, not another cut).
//!
//! Why those and not simply "a fast leg": a fast leg alone is also a vehicle, a sprint or a gap in the
//! recording (a tunnel, a flat battery) after which the track carries on somewhere else; those have no
//! way back. Only a there-and-back is a point that is *wrong*, and it is the only one removing helps.
//! A single jump with no return, and a spike at the very start or end of a segment (no leg on one side),
//! are therefore not found: trimming is for those.
//!
//! The upper quartile, not the median, is the track's "typical" speed on purpose: a walk with long stops
//! has a median near zero, and the factor would then flag every step. The upper quartile is the speed of
//! the moving part. It also tolerates a quarter of the legs being jumps, so that a short file with a
//! spike (two jump legs in nine) is judged against the walk and not against the spike.
//!
//! # Tuning
//!
//! The constants were tuned on the fixtures and on the random tracks of `tests/spikes.rs`, which
//! include a slow walk, a fast vehicle, a track that stops for long, a sparse recording and a
//! staircase of heights; no clean one has a suggestion, and every planted spike (one point, several
//! points, with and without times, from 40 m to 20 km away) is found. They lean towards **missing** a
//! doubtful spike: a wrong suggestion costs the visitor attention, a missed one costs nothing they did not
//! have before.
//!
//! | Constant | Value | What it guards against |
//! | --- | --- | --- |
//! | [`SPEED_FACTOR`] | 4 | a vehicle's own acceleration, which never reaches 4 times its cruising speed |
//! | [`SPEED_FLOOR_MS`] | 7 m/s | GPS wobble of a walker standing still (a few metres in a second or two) |
//! | [`LEG_FACTOR`] | 10 | a recording whose steps vary a lot (a sparse one) |
//! | [`LEG_FLOOR_M`] | 50 m | the same wobble on a track without times |
//! | [`MIN_JUMP_M`] | 20 m | ordinary GPS error |
//! | [`RETURN_RATIO`] | 0.25 | a real change of place, which does not come back |
//! | [`MAX_RUN`] | 20 points | a long detour that is no longer a glitch |
//! | [`MAX_SPIKES`] | 20 | cost: every spike that is offered is measured |
//!
//! # Known limits
//!
//! The rule judges shape and speed, not what the recorder meant, so it has two known blind spots, each
//! pinned in `tests/spikes.rs` so that a change to the rule shows:
//!
//! * **A sparse out-and-back with no times looks like a spike.** A recording that has no times and a point
//!   only at the far end of a spur (a viewpoint a kilometre or two from the path, reached and left in
//!   one leg each) has exactly the shape of a GPS jump: long out, long back, nothing between. It is
//!   suggested (by length, [`Basis::Distance`]); the visitor says "keep". With times the same spur is
//!   walked at walking speed and is no jump.
//! * **A mostly-walking track with a short vehicle stretch** (a bus ride, a ferry) has legs that are
//!   jumps by speed for a walk. Only the *comes back* test keeps it clean: the line that would replace
//!   a stretch of the ride is as long as the ride, not a quarter of a leg, so nothing is a spike. A ride
//!   that goes out and returns to the same place within [`MAX_RUN`] points would be.
//!
//! A spike so long that the track itself carries on several legs of the same size (a long run of
//! points at the same wrong place) is also not found: the return test needs a bridge far shorter than the
//! jump, and on a fast track that takes a large offset.
//!
//! # Safety
//!
//! Positions and times may be anything: a leg with a position that is not a number is never a jump,
//! times subtract with saturation, and the work is a few linear passes over the legs, so a hostile or huge
//! file costs time in proportion to its size and nothing more. At most [`MAX_SPIKES`] are returned.

use crate::geo::distance_m;
use crate::model::{Point, Trip};
use serde::Serialize;

/// A leg is a jump when its speed is more than this many times the track's upper-quartile speed.
pub const SPEED_FACTOR: f64 = 4.0;
/// ... and at least this fast, in metres per second (25 km/h), however slow the track is.
pub const SPEED_FLOOR_MS: f64 = 7.0;
/// Without a usable time, a leg is a jump when it is more than this many times the upper-quartile leg.
pub const LEG_FACTOR: f64 = 10.0;
/// ... and at least this long, in metres.
pub const LEG_FLOOR_M: f64 = 50.0;
/// No leg shorter than this, in metres, is a jump whatever the speed: it is within GPS error.
pub const MIN_JUMP_M: f64 = 20.0;
/// The line that replaces a run must be at most this much of the shorter jump into and out of it.
pub const RETURN_RATIO: f64 = 0.25;
/// The most points between a jump away and the jump back.
pub const MAX_RUN: usize = 20;
/// The most spikes returned for a trip. Each one is measured before it is offered
/// ([`Editor::suggestions`](crate::Editor::suggestions)), which takes about 4 ms on 100,000 points. A file with
/// more is mostly spikes; accepting these shows the next.
pub const MAX_SPIKES: usize = 20;

/// What a spike was found by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Basis {
    /// Both jumps are too fast for this track.
    Speed,
    /// At least one jump is judged by its length: the track has no times there.
    Distance,
}

/// A run of points that looks like a GPS jump: the track goes away and comes straight back.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spike {
    /// The first point of the run, as an index in the line (every segment's points one after the other).
    pub first: usize,
    /// How many points the run has; the run lies inside one segment, and the points on both sides of it exist.
    pub count: usize,
    /// How far the run is from the track, in metres: the largest distance of one of its points from
    /// the nearer of the two points that stay.
    pub offset_m: f64,
    /// What the run was found by.
    pub basis: Basis,
}

/// Finds the spikes of `trip`, in order along the line: at most [`MAX_SPIKES`], none of them overlapping.
///
/// ```
/// use turlink_core::{Point, Segment, Trip, find_spikes};
///
/// // A walk north at 1 m/s, one point a kilometre to the east of where it was.
/// let walk = |second: i64, east_m: f64| {
///     let mut point = Point::new(61.5 + second as f64 * 9e-6, 8.8 + east_m / 53_000.0);
///     point.time_ms = Some(second * 1000);
///     point
/// };
/// let points = (0..10).map(|i| walk(i, if i == 5 { 1000.0 } else { 0.0 })).collect();
/// let trip = Trip { segments: vec![Segment { points }], ..Trip::default() };
///
/// let spikes = find_spikes(&trip);
/// assert_eq!((spikes[0].first, spikes[0].count), (5, 1));
/// ```
pub fn find_spikes(trip: &Trip) -> Vec<Spike> {
    find_spikes_where(trip, |_| false).found
}

/// What [`find_spikes_where`] found: the spikes to offer, and whether there were more than the limit.
#[derive(Debug, Clone, PartialEq)]
pub struct Spikes {
    /// At most [`MAX_SPIKES`], in order along the line.
    pub found: Vec<Spike>,
    /// There is at least one more spike than `found` holds.
    pub more: bool,
}

/// Like [`find_spikes`], but a run that `skip` says no to (it is given the run's points) is left out
/// **before** the limit is counted. That is how a spike the visitor turned down never takes the place of
/// one that has not been looked at: with 25 spikes and 20 turned down, the other 5 are the ones found.
pub fn find_spikes_where(trip: &Trip, skip: impl Fn(&[Point]) -> bool) -> Spikes {
    let mut found = Vec::new();
    let mut base = 0;
    for segment in &trip.segments {
        // One more than the limit is looked for, only to know that there are more.
        if found.len() <= MAX_SPIKES {
            spikes_in(&segment.points, base, &skip, &mut found);
        }
        base += segment.points.len();
    }
    let more = found.len() > MAX_SPIKES;
    found.truncate(MAX_SPIKES);
    Spikes { found, more }
}

/// One leg of a segment: the metres from the point before to this one, and the speed over it if the times say.
#[derive(Clone, Copy)]
struct Leg {
    metres: f64,
    speed_ms: Option<f64>,
}

/// The upper quartile (75th percentile) of the numbers that are finite, or `None` without any. Linear
/// time, and no multiplication that could overflow.
fn upper_quartile(values: impl Iterator<Item = f64>) -> Option<f64> {
    let mut values: Vec<f64> = values.filter(|value| value.is_finite()).collect();
    if values.is_empty() {
        return None;
    }
    let rank = values.len() - 1 - (values.len() - 1) / 4;
    Some(*values.select_nth_unstable_by(rank, f64::total_cmp).1)
}

/// Appends the spikes of one segment whose first point is `base` in the line, until one more than
/// [`MAX_SPIKES`] are in `found`. A run that `skip` refuses is not appended and does not count.
fn spikes_in(points: &[Point], base: usize, skip: &impl Fn(&[Point]) -> bool, found: &mut Vec<Spike>) {
    // The leg into point `i` is `legs[i]`; the first point has none.
    let legs: Vec<Leg> = (0..points.len())
        .map(|i| {
            if i == 0 {
                return Leg {
                    metres: f64::NAN,
                    speed_ms: None,
                };
            }
            let metres = distance_m(&points[i - 1], &points[i]);
            let speed_ms = points[i - 1]
                .millis_until(&points[i])
                .filter(|millis| *millis > 0)
                .map(|millis| metres / (millis as f64 / 1000.0))
                .filter(|speed| speed.is_finite());
            Leg { metres, speed_ms }
        })
        .collect();
    if legs.len() < 3 {
        return;
    }

    let fast_speed = upper_quartile(legs.iter().filter_map(|leg| leg.speed_ms))
        .map_or(SPEED_FLOOR_MS, |typical| (typical * SPEED_FACTOR).max(SPEED_FLOOR_MS));
    let fast_leg = upper_quartile(legs.iter().skip(1).map(|leg| leg.metres))
        .map_or(LEG_FLOOR_M, |typical| (typical * LEG_FACTOR).max(LEG_FLOOR_M));

    /// What a leg is judged as: not a jump, a jump by speed, or a jump by length.
    #[derive(Clone, Copy, PartialEq)]
    enum Jump {
        No,
        BySpeed,
        ByLength,
    }
    let jump = |leg: &Leg| {
        // `metres` is NaN for a leg with a position that is not a number: never a jump.
        if leg.metres.is_nan() || leg.metres < MIN_JUMP_M {
            return Jump::No;
        }
        match leg.speed_ms {
            Some(speed) if speed > fast_speed => Jump::BySpeed,
            None if leg.metres > fast_leg => Jump::ByLength,
            _ => Jump::No,
        }
    };
    let jumps: Vec<Jump> = legs.iter().map(jump).collect();

    // Whether a line from point `from` to point `to` is not itself a jump, by the same two kinds of measure.
    let plausible = |from: usize, to: usize| {
        let metres = distance_m(&points[from], &points[to]);
        match points[from].millis_until(&points[to]).filter(|millis| *millis > 0) {
            Some(millis) => metres / (millis as f64 / 1000.0) <= fast_speed,
            None => metres <= fast_leg,
        }
    };

    let mut entry = 1;
    while entry < points.len() {
        if jumps[entry] == Jump::No {
            entry += 1;
            continue;
        }
        // The next jump after this one, if it is near enough to be the way back.
        let last = (entry + MAX_RUN).min(points.len() - 1);
        let Some(exit) = (entry + 1..=last).find(|&i| jumps[i] != Jump::No) else {
            entry += 1;
            continue;
        };
        let (before, after) = (entry - 1, exit);
        let bridge = distance_m(&points[before], &points[after]);
        let shorter = legs[entry].metres.min(legs[exit].metres);
        if bridge <= RETURN_RATIO * shorter && plausible(before, after) {
            let offset_m = (entry..exit)
                .map(|i| distance_m(&points[i], &points[before]).min(distance_m(&points[i], &points[after])))
                .fold(0.0, f64::max);
            if !skip(&points[entry..exit]) {
                found.push(Spike {
                    first: base + entry,
                    count: exit - entry,
                    offset_m,
                    basis: if jumps[entry] == Jump::BySpeed && jumps[exit] == Jump::BySpeed {
                        Basis::Speed
                    } else {
                        Basis::Distance
                    },
                });
                if found.len() > MAX_SPIKES {
                    return;
                }
            }
            entry = exit + 1;
        } else {
            // Not a way back, but the jump out of this run may be the start of the next.
            entry = exit;
        }
    }
}
