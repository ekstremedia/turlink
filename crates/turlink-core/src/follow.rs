//! Following a route: where on it a walker is, how far is left, whether they strayed and whether they arrived.
//!
//! The web map follows a saved trip (a ghost, one of your own, a friend's, a link), and the finder lists the trips near
//! you. Both need "the nearest point of a line". `docs/map-screen.md` (R27) says that the numbers of following are the
//! core's, so that the web and the app give the same answers. The web asks through WebAssembly, and the app has a
//! Kotlin port that is proved against the cases `tests/follow.rs` writes. This text is the whole of the rule: a port is
//! written from it.
//!
//! # The line
//!
//! A [`Route`] is a list of segments, and a segment is a list of places. The length of a leg, from one place to the
//! next, is measured on the core's sphere ([`crate::distance_between`]: haversine, radius 6,371,008.8 m). "Along" means
//! metres along the line from its start. A gap between two segments is a break in the recording, not a stretch to walk:
//! it adds no length, and no position is ever projected onto it. A leg of no length is left out.
//!
//! The distance from a place to a leg is measured on a plane round the place. Metres north are the degrees north times
//! the metres of a degree (radius · π / 180). Metres east are the degrees east times the same number and the cosine of
//! the place's latitude. The nearest point of the leg is the foot of the perpendicular, held to the leg's ends. Its
//! share of the way along the leg on the plane is also its share of the leg's length. Every other distance below is
//! between two places, and is measured on the sphere.
//!
//! The line goes past a place at its **passes**. A pass is a point of the line within 50 m of the place, at which the
//! line is nearer than just before it and just after it. The passes are taken in the order of the line. A pass less
//! than 20 m along from the pass before it is the same pass. The two are then one pass where the nearer of them is: at
//! the first, unless the second is nearer by more than a millimetre.
//!
//! # The walk
//!
//! The nearest point alone does not say where a walker is. An out-and-back lies on itself, the last leg of a loop comes
//! home beside its first, two rounds cross, and one position may be wrong. So the [`Follower`] keeps every
//! **explanation** of the walk that is still worth keeping. It adds up what speaks against each of them, in metres, and
//! *tells* the cheapest, by the rule in "What is told" below. An explanation has
//!
//! * a place along the line and a direction: *forwards*, the way the route was recorded, or *backwards*;
//! * its *farthest*: the farthest place it has come to in that direction since it began or turned;
//! * what it has *paid*. Its **cost** is what it has paid plus the metres its place is short of its farthest, rounded
//!   to a thousandth. The rounding makes explanations that are as cheap as one another equal on every machine. Going
//!   back along the line is thus a debt, and a walker who goes on again gets it back;
//! * the metres of the route it has *seen walked*, and the place along the line up to which they are *counted*. Only
//!   what lies beyond that place is new;
//! * the metres it has *gone on* since it was last by the end, and the metres it must have seen walked before it
//!   arrives (*to prove*);
//! * the last position it took, its last *step*, and how many positions it has *left out* since.
//!
//! These words are used below:
//!
//! * The *news* of a position is 1, or 0.1 if the position is less than 20 m from the last position whose news was 1.
//!   Somebody who stands still says the same thing again and again.
//! * **Being on a pass** costs news · (metres away)² / 50.
//! * The *pace* says how far apart the positions come. It is 0 at first. After every position it becomes the greater of
//!   two numbers: the distance from the position before, and half the pace.
//! * A place is **by the end** when at least 90 % of the line is behind it and no more than 60 m of the line is left.
//!   An explanation is by the end when its place is.
//! * An explanation has seen *enough* walked at 50 m. On a closed route, whose end is within 50 m of its start, enough
//!   is a quarter of the route's length if that is more. Enough is never more than 90 % of the route's length.
//! * An explanation is *past* when at least 90 % of the line is behind it, it has seen enough walked and it has nothing
//!   left to prove.
//! * An explanation may *skip* metres of the line, in the cases named below. If it was not past before it did, it then
//!   has to prove 50 m more than it has seen walked by then.
//!
//! ## The first position with a pass
//!
//! Each pass begins an explanation. It goes forwards, has seen nothing walked, is counted up to the pass, and its step
//! is 0. It has paid for being on the pass. Within 50 m of the start only the first pass begins one, because the walker
//! is then at the beginning. Then comes *turning*, as below. In all of this, being on a pass costs as if the news of
//! the position were 1.
//!
//! Of the explanations that were begun, the follower tells the first whose pass is no more than 5 m farther away than
//! the nearest pass. Within 50 m of the start only one was begun, and it tells that one.
//!
//! ## Every position after it
//!
//! When a position has no pass, each explanation leaves it out and pays nothing. Otherwise every pass gets one
//! explanation in each direction: the cheapest of the following, and the first of them if several are as cheap. Each of
//! them also pays for being on its pass.
//!
//! 1. **Walking on** from each explanation, in its direction, in the order they are kept. *Direct* is the distance from
//!    the position it last took. Its *reach* along the line is 20 m more than the greater of twice direct and its last
//!    step. It pays
//!    * a metre for each metre along beyond its reach;
//!    * for a *leap*. Direct is a leap when it is more than 50 m, and also more than 2 · pace · (the positions it has
//!      left out + 1). Each metre beyond the greater of these two costs 2, but a leap never costs more than 100.
//!
//!    It is counted up to the new place if that is beyond where it was counted to. What lies between is then seen
//!    walked and gone on, but not after a leap, and not after two or more positions left out. After two or more
//!    positions left out, going more than 20 m forwards along the line is skipping. Its step becomes the greatest of
//!    three numbers: direct, the metres along up to its reach (0 for a leap), and half its last step.
//! 2. **A jump** from the cheapest explanation. It goes forwards, and costs 240 on top of the cost of that explanation.
//!    Jumping more than 20 m forwards along the line is skipping. It is counted up to the new place, and its step
//!    becomes the greater of direct and half its last step.
//! 3. **Beginning** again, as at the first position. Only a position within 50 m of the start can do it, and only on
//!    the first pass. On top of the cost of the cheapest explanation it costs the metres that explanation has seen
//!    walked, or 1 if they are fewer. Those metres are thrown away.
//! 4. **Turning**, from the cheapest of what the passes got by 1 to 3, to every pass. On top of the cost of that
//!    explanation it costs 45 to turn forwards and 160 to turn backwards. Everything else is kept, but it is counted up
//!    to the new place if that is more than a metre along from the old one. Turning forwards to a pass farther along
//!    the line is skipping, when the two passes are more than 20 m apart on the ground.
//!
//! This holds for all four. After walking on, the farthest is the new place if that is beyond the old farthest in its
//! direction. After the other three it is always the new place. An explanation that is by the end at its new place has
//! gone on 0 m. One that takes a position counts the positions it has left out from 0 again.
//!
//! Finally, each of the old explanations also **leaves the position out**. That costs news · 120.
//!
//! ## What is told
//!
//! The follower looks for the cheapest explanation that goes in the same direction as the one told before, and lies
//! within that one's reach of its place. It tells this one, unless the cheapest explanation of all is cheaper by more
//! than 30. Then it tells the cheapest of all instead, at once. When several are as cheap it takes the first of them.
//! Their order is by the passes along the line, forwards before backwards at each pass, and after them those that left
//! the position out.
//!
//! The follower keeps the told explanation first, and then the others from the cheapest up. The least cost of them all
//! is subtracted from what each has paid. An explanation is dropped when one that is kept before it says the same. That
//! is when the two go in the same direction, their places and their farthests are each less than 20 m apart, and the
//! one kept before has not left out more positions. The first 32 that are not dropped stay.
//!
//! The walker is said to be at the place of the told explanation, and as far from the route as the position is from
//! that place.
//!
//! While the told explanation leaves positions out, the walker is said to be at the nearest point of the line that is
//! within reach of where they were last said to be. Reach is here measured along the line, and is 20 m more than twice
//! the distance between the last two positions. They are as far from the route as from that nearest point, or as from
//! the nearest pass if that is nearer. Points up to 5 m farther away than the nearest count as near as it. Of those the
//! walker is at the one nearest, along the line, to where they were last said to be. When others are within a metre of
//! being as near to that, it is the first of them all that does not lie before where they were last said to be. If they
//! all lie before it, it is the nearest.
//!
//! Before the walker has come to the route, they are said to be at the nearest point of the whole line. Of the points
//! up to 5 m farther away than the nearest, it is the first along the line.
//!
//! ## Off the route, and arrived
//!
//! The walker is **off the route** after **two positions in a row with no pass**. That is one event, when it begins.
//! They are back on it, and the event is **armed again**, after **two positions in a row within 40 m** of the line.
//!
//! The walker has **arrived** when all of this is true:
//!
//! * the told explanation has taken the position, and it goes forwards;
//! * it is by the end, has seen enough walked and has proved what it had to;
//! * the position is within 30 m of the end;
//! * no explanation that is not by the end costs less than 30 more than the told one.
//!
//! The last of these is not asked of an explanation that has been told all the way. To see whether it has, take the
//! metres it has seen walked, less the metres it had seen walked when it was told instead of another (or fewer, if it
//! has thrown them away since). It has been told all the way when a place so many metres along the line would be by the
//! end.
//!
//! An arrival falls when the told explanation has gone on 100 m, and the walker may then arrive again. Nothing else
//! takes an arrival back: not staying, not leaving and not going home the way they came.
//!
//! A position that is not two finite numbers changes nothing. What was last said is said again, without its events.
//!
//! `tests/follow_walks.rs` walks whole routes by these rules, most of them made up at random, and holds the limits on
//! how often the answers may be wrong. Nothing here reads a clock or a file.

use crate::EARTH_RADIUS_M;
use crate::recorded::distance_between;
use std::ops::Range;

/// Metres of a degree of arc on the core's sphere (111,195 m).
const METRES_PER_DEGREE: f64 = EARTH_RADIUS_M * std::f64::consts::PI / 180.0;

/// A walker farther than this from the route is off it, after [`FIXES_IN_A_ROW`] such fixes (R27).
pub const OFF_ROUTE_M: f64 = 50.0;
/// A walker within this of the route is back on it, after [`FIXES_IN_A_ROW`] such fixes, and the off-route note is
/// armed again (R27).
pub const BACK_ON_ROUTE_M: f64 = 40.0;
/// A walker within this of the end has arrived, when [`ARRIVED_AFTER`] of the route is behind them (R27).
pub const ARRIVED_M: f64 = 30.0;
/// The share of the route that has to be behind the walker before arriving counts, so that a loop does not arrive at
/// its start.
pub const ARRIVED_AFTER: f64 = 0.9;
/// How many fixes in a row make a stray, and a return (R27: one bad fix does not fire the note).
pub const FIXES_IN_A_ROW: u8 = 2;
/// A walker arrives only when no more than this of the line is left, too. A line may pass its end before it ends there
/// (laps, a last small round).
const ARRIVED_LEFT_M: f64 = 2.0 * ARRIVED_M;
/// A route whose end is within this of its start is closed: a loop, or an out-and-back.
pub const CLOSED_M: f64 = 50.0;
/// The share of a closed route that has to be seen walked before anybody arrives, because its end is where they set
/// out.
const ENOUGH_OF_CLOSED: f64 = 0.25;
/// This many metres have to be seen walked before anybody arrives on any route, and again after some were skipped.
const PROVED_M: f64 = 50.0;
/// A walker who goes on this far along the route has not arrived after all.
const GONE_ON_M: f64 = 100.0;

// These are the prices of what speaks against an explanation, in metres. Only their sizes beside one another matter,
// and none of them has to be exact. When any of them is a quarter larger or smaller, the number of walks that go wrong
// in `tests/follow_walks.rs` changes by far less than what the method itself gained.

/// Another explanation is told when it is cheaper by more than this. Noise makes a smaller difference. Going farther
/// back along the line than this makes a larger one.
const MARGIN_M: f64 = 30.0;
/// The price of turning where the line passes twice. It is more than [`MARGIN_M`], or a turn at the end would always
/// speak against having arrived. The two together are how far back a walker is before they are told to be on the way
/// home.
const TURN_M: f64 = 45.0;
/// The price of turning against the way the route was recorded. People follow a route to walk it, so this is dearer
/// than leaving one position out. Somebody who does walk it backwards is still told where they are.
const TURN_BACK_M: f64 = 160.0;
/// The price of leaving a position out as wrong. It is more than any leap costs ([`LEAP_MOST`]), so a position far away
/// is believed when nothing else speaks against it.
const LEFT_OUT_M: f64 = 120.0;
/// The price of being anywhere, however the walker came there. It is as much as leaving out two positions, so that the
/// third is believed. It is also more than turning back and round again, or a walk the wrong way would be told as
/// jumps.
const JUMP_M: f64 = 2.0 * LEFT_OUT_M;
/// The square of the metres from a pass is divided by this. A pass is at most 50 m away, where being on it costs 50.
const OFFSET_M: f64 = 50.0;
/// The news of a position from somebody who stands still. If it were 0, a rest would never settle what the walk left
/// open. If it were 1, an hour's rest beside another leg would outweigh the walk.
const STANDING_STILL: f64 = 0.1;
/// A position at least this far from the last one that told something new tells something new itself.
const NEWS_M: f64 = 20.0;
/// Between two positions a walker gets at most this many times the straight distance along the line, because a path
/// winds, and [`REACH_SPARE_M`] more for the noise of both positions.
const REACH_FACTOR: f64 = 2.0;
const REACH_SPARE_M: f64 = 20.0;
/// A position is a leap from the one before when it is farther away than this, and than [`LEAP_FACTOR`] times the pace.
const LEAP_M: f64 = 50.0;
const LEAP_FACTOR: f64 = 2.0;
/// The price of each metre of a leap beyond that, and the most a leap costs.
const LEAP_PRICE: f64 = 2.0;
const LEAP_MOST: f64 = 100.0;
/// The share of the pace and of the last step that is kept at each position, however short the new step is. So a
/// position close to the one before (a turn, a rest) does not at once make the next one a leap.
const PACE_KEPT: f64 = 0.5;
/// The most explanations that are kept. Ten laps have twenty places for every position. With 16 the true one was lost
/// now and then, and above 32 nothing is gained.
const KEPT: usize = 32;

/// Two legs whose distances to the walker differ by less than this are the same distance: the walker is on both, as on
/// an out-and-back.
pub(crate) const TIE_M: f64 = 5.0;
/// Two passes whose places along the route are this near the walker's last one are equally near it (the turn of an
/// out-and-back).
const EQUALLY_NEAR_M: f64 = 1.0;
/// Two passes closer together than this, along the line, are one.
const SAME_PASS_M: f64 = 20.0;

/// Two distances that differ by less than this are the same. By the turn of an out-and-back both ways are as near, and
/// the last digits of a cosine must not choose between them.
pub(crate) const ALIKE_M: f64 = 0.001;

/// This many legs share one [`Bounds`], so that a search of the whole of a long route measures only the legs that are
/// near.
const BLOCK: usize = 64;

/// One place of a route: degrees, and whether it starts a new segment (the first place always does).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RoutePoint {
    pub lat: f64,
    pub lon: f64,
    /// A break in the recording before this place: it is not joined to the one before.
    pub new_segment: bool,
}

/// The whole route: no limit along it at either end.
const WHOLE: (f64, f64) = (f64::NEG_INFINITY, f64::INFINITY);

/// Degrees north and east.
type Place = (f64, f64);

/// One stretch of the route between two places of a segment.
#[derive(Debug, Clone, Copy)]
struct Leg {
    from: Place,
    to: Place,
    /// Metres along the route at `from`.
    start_m: f64,
    len_m: f64,
}

/// Metres of a degree of longitude at a latitude.
pub(crate) fn degree_east(lat: f64) -> f64 {
    METRES_PER_DEGREE * lat.to_radians().cos()
}

/// The box that a stretch of legs lies within, in degrees.
#[derive(Debug, Clone, Copy)]
struct Bounds {
    south: f64,
    north: f64,
    west: f64,
    east: f64,
}

/// Where the nearest point of the route to a place is.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Location {
    /// Metres from the place to that point.
    pub offset_m: f64,
    /// Metres along the route to that point.
    pub along_m: f64,
    /// Metres of the route from that point to its end.
    pub left_m: f64,
}

/// A line to follow: its legs, their lengths, the start and the end.
#[derive(Debug, Clone)]
pub struct Route {
    legs: Vec<Leg>,
    /// The bounds of each [`BLOCK`] of the legs, in their order.
    blocks: Vec<Bounds>,
    total_m: f64,
    start: Place,
    end: Place,
}

impl Route {
    /// The route through `points`, or `None` when it has no length (fewer than two places, or no leg with a length) or
    /// when a place is not two finite numbers.
    pub fn new(points: &[RoutePoint]) -> Option<Route> {
        let mut legs = Vec::new();
        let mut total_m = 0.0;
        let mut end = None;
        for (i, point) in points.iter().enumerate() {
            if !point.lat.is_finite() || !point.lon.is_finite() {
                return None;
            }
            let here = (point.lat, point.lon);
            if i > 0 && !point.new_segment {
                let from = (points[i - 1].lat, points[i - 1].lon);
                let len_m = distance_between(from, here);
                // A leg of no length can never be the nearest point that matters and would divide by nothing.
                if len_m > 0.0 {
                    legs.push(Leg {
                        from,
                        to: here,
                        start_m: total_m,
                        len_m,
                    });
                    total_m += len_m;
                }
            }
            end = Some(here);
        }
        let start = points.first().map(|first| (first.lat, first.lon));
        start.zip(end).filter(|_| total_m > 0.0).map(|(start, end)| Route {
            blocks: legs.chunks(BLOCK).map(Bounds::of).collect(),
            legs,
            total_m,
            start,
            end,
        })
    }

    /// The nearest point of the stretch within `reach` metres along the route of `last`, by the tie rule of
    /// [`Route::locate`].
    fn locate_within(&self, place: Place, last: f64, reach: f64) -> Location {
        let (low, high) = (last - reach, last + reach);
        let first = self.legs.partition_point(|leg| leg.start_m + leg.len_m < low);
        let last_leg = self.legs.partition_point(|leg| leg.start_m <= high);
        self.nearest_of(first..last_leg.max(first + 1), (low, high), place, Some(last))
    }

    /// The passes of the line by a place, in their order along it.
    pub(crate) fn passes(&self, place: Place) -> Vec<Pass> {
        let mut passes: Vec<Pass> = Vec::new();
        let east = degree_east(place.0);
        for (block, bounds) in self.blocks.iter().enumerate() {
            if bounds.away(place, east) > OFF_ROUTE_M {
                continue;
            }
            let from = block * BLOCK;
            for i in from..(from + BLOCK).min(self.legs.len()) {
                let (away_m, along_m) = self.legs[i].nearest(place, WHOLE);
                if away_m > OFF_ROUTE_M || !self.is_pass(i, along_m, place) {
                    continue;
                }
                let pass = Pass { away_m, along_m };
                match passes.last_mut() {
                    Some(last) if along_m - last.along_m < SAME_PASS_M => {
                        if away_m < last.away_m - ALIKE_M {
                            *last = pass;
                        }
                    }
                    _ => passes.push(pass),
                }
            }
        }
        passes
    }

    /// Whether the line goes farther away on both sides of the nearest point of leg `i`, which is at `along_m`. Inside
    /// a leg it always does. At a corner it depends on the other leg there, and the pass belongs to the later of the
    /// two.
    fn is_pass(&self, i: usize, along_m: f64, place: Place) -> bool {
        let leg = &self.legs[i];
        if along_m <= leg.start_m {
            let before = i.checked_sub(1).map(|before| &self.legs[before]);
            before.is_none_or(|before| before.to != leg.from || before.nearest(place, WHOLE).1 >= leg.start_m)
        } else if along_m >= leg.start_m + leg.len_m {
            self.legs.get(i + 1).is_none_or(|after| after.from != leg.to)
        } else {
            true
        }
    }

    /// Where the route begins and ends.
    pub(crate) fn start(&self) -> Place {
        self.start
    }

    pub(crate) fn end(&self) -> Place {
        self.end
    }

    /// The place `along` metres along the route.
    pub(crate) fn at(&self, along: f64) -> Place {
        let leg = self.legs[self
            .legs
            .partition_point(|leg| leg.start_m + leg.len_m < along)
            .min(self.legs.len() - 1)];
        let share = ((along - leg.start_m) / leg.len_m).clamp(0.0, 1.0);
        (
            leg.from.0 + share * (leg.to.0 - leg.from.0),
            leg.from.1 + share * (leg.to.1 - leg.from.1),
        )
    }

    /// The place `along` metres along the route, and of two such places the one nearer to `place`. At a break one
    /// number is two places, where a part ends and where the next begins, because a break adds no metres.
    pub(crate) fn at_by(&self, along: f64, place: Place) -> Place {
        let ended = self.at(along);
        self.legs
            .get(self.legs.partition_point(|leg| leg.start_m < along))
            .filter(|next| next.start_m <= along)
            .map(|next| next.from)
            .filter(|began| distance_between(place, *began) < distance_between(place, ended))
            .unwrap_or(ended)
    }

    /// The whole route's length in metres, the breaks not counted.
    pub fn length_m(&self) -> f64 {
        self.total_m
    }

    /// The nearest point of the route to `(lat, lon)`. Points within [`TIE_M`] of being as near count as equally near,
    /// as on an out-and-back. Of those it is the one nearest, along the route, to `around`, where the walker was last,
    /// and of two as near to that the one ahead. Without `around` it is the earliest.
    pub fn locate(&self, lat: f64, lon: f64, around: Option<f64>) -> Location {
        self.nearest_of(0..self.legs.len(), WHOLE, (lat, lon), around)
    }

    /// No point of the route is nearer to `place` than this, by the bounds of its blocks alone. `east` is
    /// [`degree_east`] at `place`.
    pub(crate) fn no_nearer(&self, place: Place, east: f64) -> f64 {
        self.blocks
            .iter()
            .map(|bounds| bounds.away(place, east))
            .fold(f64::INFINITY, f64::min)
    }

    /// The nearest point of the route, if it is nearer `place` than `than`, as `(metres away, metres along)`. Of points
    /// as near it is the first.
    pub(crate) fn nearer(&self, place: Place, than: f64) -> Option<(f64, f64)> {
        let mut nearest = None;
        let mut best = than;
        let east = degree_east(place.0);
        for (legs, bounds) in self.legs.chunks(BLOCK).zip(&self.blocks) {
            if bounds.away(place, east) >= best {
                continue;
            }
            for (away_m, along_m) in legs.iter().map(|leg| leg.nearest(place, WHOLE)) {
                if away_m < best {
                    best = away_m;
                    nearest = Some((away_m, along_m));
                }
            }
        }
        nearest
    }

    /// The least distance from `place` to the legs of `range`, and the points of them that are within [`TIE_M`] of
    /// being as near, as `(metres away, metres along)` in the order of the route. Only the part of a leg between the
    /// two metres along in `within` counts. A block of legs is not measured when its bounds are more than [`TIE_M`]
    /// farther away than the nearest point found so far, because it can hold none of these points.
    fn tied(&self, range: Range<usize>, within: (f64, f64), place: Place) -> (f64, Vec<(f64, f64)>) {
        let blocks = range.start / BLOCK..range.end.div_ceil(BLOCK);
        let measured = |block: usize| {
            let from = (block * BLOCK).max(range.start);
            let to = ((block + 1) * BLOCK).min(range.end);
            self.legs[from..to].iter().map(move |leg| leg.nearest(place, within))
        };
        let least =
            |of: &mut dyn Iterator<Item = (f64, f64)>| of.map(|(offset, _)| offset).fold(f64::INFINITY, f64::min);
        let east = degree_east(place.0);
        let away: Vec<f64> = self.blocks[blocks.clone()]
            .iter()
            .map(|bounds| bounds.away(place, east))
            .collect();
        // The block that begins nearest is measured first: most of the others are then too far off.
        let mut best = blocks
            .clone()
            .zip(&away)
            .min_by(|a, b| a.1.total_cmp(b.1))
            .map_or(f64::INFINITY, |(block, _)| least(&mut measured(block)));
        let mut found: Vec<(f64, f64)> = Vec::new();
        for (block, away) in blocks.zip(away) {
            if away <= best + TIE_M {
                let from = found.len();
                found.extend(measured(block));
                best = best.min(least(&mut found[from..].iter().copied()));
            }
        }
        found.retain(|(offset, _)| *offset <= best + TIE_M);
        (best, found)
    }

    /// The nearest point among the legs of `range`, the tie rule of [`Route::locate`] applied.
    fn nearest_of(&self, range: Range<usize>, within: (f64, f64), place: Place, around: Option<f64>) -> Location {
        let (best, found) = self.tied(range, within, place);
        let mut tied = found.iter();
        // The tied candidates are in route order. The walker is on the one nearest, along the route, to where they
        // were: a step of a few metres back must not carry them to the other pass of an out-and-back or to the end of a
        // loop. Only when two are as near to that (the turn) does the one ahead win. With no past it is the earliest.
        let (_, along_m) = match around {
            Some(past) => {
                let near = tied
                    .clone()
                    .map(|(_, along)| (along - past).abs())
                    .fold(f64::INFINITY, f64::min);
                // "As near" is within a metre (the turn of an out-and-back is two places a few centimetres apart).
                let as_near = tied
                    .clone()
                    .filter(|(_, along)| (along - past).abs() <= near + EQUALLY_NEAR_M);
                as_near
                    .clone()
                    .find(|(_, along)| *along >= past)
                    .or_else(|| as_near.min_by(|a, b| (a.1 - past).abs().total_cmp(&(b.1 - past).abs())))
                    .copied()
            }
            None => tied.next().copied(),
        }
        .expect("there is at least one leg");
        // The tie only chooses WHICH pass; the offset reported is the nearest the walker is to the route, on either.
        Location {
            offset_m: best,
            along_m,
            left_m: (self.total_m - along_m).max(0.0),
        }
    }
}

impl Bounds {
    fn of(legs: &[Leg]) -> Bounds {
        let mut bounds = Bounds {
            south: f64::INFINITY,
            north: f64::NEG_INFINITY,
            west: f64::INFINITY,
            east: f64::NEG_INFINITY,
        };
        for (lat, lon) in legs.iter().flat_map(|leg| [leg.from, leg.to]) {
            bounds.south = bounds.south.min(lat);
            bounds.north = bounds.north.max(lat);
            bounds.west = bounds.west.min(lon);
            bounds.east = bounds.east.max(lon);
        }
        bounds
    }

    /// No leg within the bounds is nearer to the place than this, in metres of the plane [`Leg::nearest`]
    /// measures in. `east` is the metres of a degree east there ([`degree_east`]). The caller works it out once for all
    /// the bounds it asks about, because a route of lines has thousands of them.
    fn away(&self, (lat, lon): Place, east: f64) -> f64 {
        let across = (self.west - lon).max(lon - self.east).max(0.0) * east;
        let along = (self.south - lat).max(lat - self.north).max(0.0) * METRES_PER_DEGREE;
        // It is a millimetre less, because the two ways of measuring may differ in their last digits.
        (across * across + along * along).sqrt() - 0.001
    }
}

impl Leg {
    /// The nearest point of the leg, as `(metres from the place to it, metres along the route to it)`. Only the part of
    /// the leg between `low` and `high` metres along the route counts.
    fn nearest(&self, place: Place, (low, high): (f64, f64)) -> (f64, f64) {
        // A plane round the place: x east, y north, in metres. A leg is short beside the earth, and 50 m is what
        // matters.
        let east = degree_east(place.0);
        let to_plane = |at: (f64, f64)| ((at.1 - place.1) * east, (at.0 - place.0) * METRES_PER_DEGREE);
        let (ax, ay) = to_plane(self.from);
        let (bx, by) = to_plane(self.to);
        let (dx, dy) = (bx - ax, by - ay);
        // Where the place falls on the leg, 0 at its start and 1 at its end, held to the part of the leg that counts.
        let from = ((low - self.start_m) / self.len_m).clamp(0.0, 1.0);
        let to = ((high - self.start_m) / self.len_m).clamp(from, 1.0);
        let along = (-(ax * dx + ay * dy) / (dx * dx + dy * dy)).clamp(from, to);
        let (px, py) = (ax + along * dx, ay + along * dy);
        (px.hypot(py), self.start_m + along * self.len_m)
    }
}

/// What one fix says about the walk of a route.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Status {
    /// Metres of the route from the place the walker is told to be at to its end.
    pub left_m: f64,
    /// Metres from the fix to that place. While fixes are left out as wrong, it is the metres to the nearest point of
    /// the route the walker can have come to, or to the nearest pass within 50 m if that is nearer.
    pub offset_m: f64,
    /// Metres along the route to that place.
    pub along_m: f64,
    /// The walker was more than [`OFF_ROUTE_M`] away for [`FIXES_IN_A_ROW`] fixes, and is not yet back: the note is up.
    pub off_route: bool,
    /// This fix is the one that made `off_route` true.
    pub went_off: bool,
    /// This fix is the one that made it false again.
    pub back_on: bool,
    /// The walker has arrived. It falls when they go on along the route.
    pub arrived: bool,
    /// This fix is the one that made `arrived` true.
    pub just_arrived: bool,
}

/// A place where the line passes near a position.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Pass {
    /// Metres from the position to it.
    pub(crate) away_m: f64,
    /// Metres along the line to it.
    pub(crate) along_m: f64,
}

/// One explanation of the walk so far. The text at the top of this file defines each of these words.
#[derive(Debug, Clone, Copy)]
struct Explanation {
    /// Where on the line it has the walker, how far that is from the position it last took, and whether they go the way
    /// the route was recorded.
    along_m: f64,
    away_m: f64,
    forwards: bool,
    /// The farthest it has come that way since it began or turned.
    farthest_m: f64,
    /// What it has paid. Being short of `farthest_m` is not in it: [`Explanation::cost`] adds that.
    paid: f64,
    /// The metres of the route it has seen walked, and the place along it up to which they are counted.
    walked_m: f64,
    counted_m: f64,
    /// The part of those metres that came since it was last by the end.
    gone_on_m: f64,
    /// It does not arrive before `walked_m` is this.
    to_prove_m: f64,
    /// The position it last took, the step that led there, and how many it has left out since.
    took: Place,
    step_m: f64,
    left_out: u32,
}

impl Explanation {
    /// What it has paid and the metres it is short of its farthest. It is rounded to a thousandth, so that explanations
    /// that are as cheap are equal on every machine, whatever the last digits of a cosine are.
    fn cost(&self) -> f64 {
        let short_m = if self.forwards {
            self.farthest_m - self.along_m
        } else {
            self.along_m - self.farthest_m
        };
        ((self.paid + short_m) * 1_000.0).round() / 1_000.0
    }

    /// How far along the line, either way, the walker can have come on the way to `place`. The last step counts too:
    /// somebody who is seen every 250 m may have come 250 m along a bend and be 30 m from where they were.
    fn reach_m(&self, place: Place) -> f64 {
        (REACH_FACTOR * distance_between(self.took, place)).max(self.step_m) + REACH_SPARE_M
    }

    /// The same explanation after taking a position on `pass`; `step_m` is the step there.
    fn takes(&self, place: Place, pass: Pass, step_m: f64) -> Explanation {
        Explanation {
            along_m: pass.along_m,
            away_m: pass.away_m,
            took: place,
            step_m: step_m.max(PACE_KEPT * self.step_m),
            left_out: 0,
            ..*self
        }
    }

    /// Whether `other` says the same as this one, but for differences too small to matter.
    fn says_the_same(&self, other: &Explanation) -> bool {
        self.forwards == other.forwards
            && (self.along_m - other.along_m).abs() < SAME_PASS_M
            && (self.farthest_m - other.farthest_m).abs() < SAME_PASS_M
    }
}

/// Puts `new` in its slot when it is cheaper than what is there.
fn put(slot: &mut Option<Explanation>, new: Explanation) {
    if slot.is_none_or(|held| new.cost() < held.cost()) {
        *slot = Some(new);
    }
}

/// The first of the cheapest.
fn cheapest(of: impl Iterator<Item = Explanation>) -> Explanation {
    of.min_by(|a, b| a.cost().total_cmp(&b.cost())).expect("an explanation")
}

/// A route being followed, fix by fix.
#[derive(Debug, Clone)]
pub struct Follower {
    route: Route,
    /// Every explanation that is kept, the told one first; none before the walker has come to the route.
    explanations: Vec<Explanation>,
    /// The metres the told one had seen walked when it was told instead of another.
    walked_untold_m: f64,
    /// The last position that told something new, the last position of all, and the pace: how far apart positions come.
    news: Option<Place>,
    last: Option<Place>,
    pace_m: f64,
    /// How many positions in a row had no pass, and how many were within [`BACK_ON_ROUTE_M`] of the line.
    far: u8,
    near: u8,
    /// The last answer.
    said: Status,
}

impl Follower {
    pub fn new(route: Route) -> Follower {
        Follower {
            said: Status {
                left_m: route.length_m(),
                offset_m: 0.0,
                along_m: 0.0,
                off_route: false,
                went_off: false,
                back_on: false,
                arrived: false,
                just_arrived: false,
            },
            route,
            explanations: Vec::new(),
            walked_untold_m: 0.0,
            news: None,
            last: None,
            pace_m: 0.0,
            far: 0,
            near: 0,
        }
    }

    /// The route's length, in metres.
    pub fn length_m(&self) -> f64 {
        self.route.length_m()
    }

    pub(crate) fn route(&self) -> &Route {
        &self.route
    }

    /// Takes the next fix of the walk and says what it makes of the walk.
    pub fn fix(&mut self, lat: f64, lon: f64) -> Status {
        if !lat.is_finite() || !lon.is_finite() {
            return Status {
                went_off: false,
                back_on: false,
                just_arrived: false,
                ..self.said
            };
        }
        let place = (lat, lon);
        let passes = self.route.passes(place);
        self.explain(place, &passes);
        let step_m = self.last.map_or(0.0, |last| distance_between(last, place));
        self.last = Some(place);
        self.pace_m = step_m.max(PACE_KEPT * self.pace_m);

        let here = self.here(place, &passes, step_m);
        let count = |so_far: u8, one_more: bool| if one_more { so_far.saturating_add(1) } else { 0 };
        self.far = count(self.far, passes.is_empty());
        self.near = count(self.near, passes.iter().any(|pass| pass.away_m <= BACK_ON_ROUTE_M));
        let was = self.said;
        let went_off = !was.off_route && self.far >= FIXES_IN_A_ROW;
        let back_on = was.off_route && self.near >= FIXES_IN_A_ROW;
        let arrived = self.arrived(place);
        self.said = Status {
            left_m: here.left_m,
            offset_m: here.offset_m,
            along_m: here.along_m,
            off_route: (was.off_route || went_off) && !back_on,
            went_off,
            back_on,
            arrived,
            just_arrived: arrived && !was.arrived,
        };
        self.said
    }

    /// Where the walker is told to be, and how far from the route.
    fn here(&self, place: Place, passes: &[Pass], step_m: f64) -> Location {
        match self.explanations.first() {
            Some(told) if told.left_out == 0 => Location {
                offset_m: told.away_m,
                along_m: told.along_m,
                left_m: (self.length_m() - told.along_m).max(0.0),
            },
            Some(_) => {
                // It is looked for near where they were last said to be. Far off the route, the nearest point of the
                // whole route jumps from bend to bend.
                let reach_m = REACH_FACTOR * step_m + REACH_SPARE_M;
                let near = self.route.locate_within(place, self.said.along_m, reach_m);
                // A position that is left out may still lie by the line, at a place they cannot have come to. Then they
                // are not far from the route.
                let offset_m = nearest(passes).min(near.offset_m);
                Location { offset_m, ..near }
            }
            None => self.route.locate(place.0, place.1, None),
        }
    }

    /// Whether they have arrived: now, or before and not gone on since.
    fn arrived(&self, place: Place) -> bool {
        let Some(told) = self.explanations.first().filter(|told| told.left_out == 0) else {
            return self.said.arrived;
        };
        if self.said.arrived {
            return told.gone_on_m < GONE_ON_M;
        }
        told.forwards
            && self.by_the_end(told.along_m)
            && distance_between(place, self.route.end) <= ARRIVED_M
            && self.walked_enough(told)
            // Only having been counted all the way tells laps of a few steps apart.
            && (self.by_the_end(told.walked_m - self.walked_untold_m)
                || !self
                    .explanations
                    .iter()
                    .any(|other| !self.by_the_end(other.along_m) && other.cost() < told.cost() + MARGIN_M))
    }

    fn by_the_end(&self, along_m: f64) -> bool {
        along_m >= ARRIVED_AFTER * self.length_m() && self.length_m() - along_m <= ARRIVED_LEFT_M
    }

    /// Whether this explanation has seen enough walked for the walker to arrive, and has nothing left to prove.
    fn walked_enough(&self, one: &Explanation) -> bool {
        let long = self.length_m();
        let closed = distance_between(self.route.start, self.route.end) <= CLOSED_M;
        let enough = PROVED_M.max(if closed { ENOUGH_OF_CLOSED * long } else { 0.0 });
        one.walked_m >= enough.min(ARRIVED_AFTER * long) && one.walked_m >= one.to_prove_m
    }

    /// Takes note that `to` came to its place from `from` over metres that nobody saw walked. A walker who had all but
    /// the last of the route behind them may still arrive: they only cut the last bend.
    fn skips(&self, to: &mut Explanation, from: &Explanation) {
        let past = from.along_m >= ARRIVED_AFTER * self.length_m() && self.walked_enough(from);
        if !past {
            to.to_prove_m = to.walked_m + PROVED_M;
        }
    }

    /// Brings the explanations up to a position and the passes by it.
    fn explain(&mut self, place: Place, passes: &[Pass]) {
        let is_news = self.news.is_none_or(|last| distance_between(last, place) >= NEWS_M);
        if is_news {
            self.news = Some(place);
        }
        if passes.is_empty() {
            // Off the line there is nothing to choose between.
            self.explanations.iter_mut().for_each(|one| one.left_out += 1);
        } else if self.explanations.is_empty() {
            self.begin(place, passes);
        } else {
            self.go_on(place, passes, if is_news { 1.0 } else { STANDING_STILL });
        }
    }

    fn by_the_start(&self, place: Place) -> bool {
        distance_between(place, self.route.start) <= OFF_ROUTE_M
    }

    /// The first position that has a pass.
    fn begin(&mut self, place: Place, passes: &[Pass]) {
        let begins = if self.by_the_start(place) { 1 } else { passes.len() };
        let mut on = vec![None; 2 * passes.len()];
        for (i, pass) in passes[..begins].iter().enumerate() {
            on[2 * i] = Some(begun(place, *pass, being_there(*pass, 1.0)));
        }
        self.turn(&mut on, passes, 1.0);
        let told = passes[..begins]
            .iter()
            .position(|pass| pass.away_m <= nearest(passes) + TIE_M)
            .unwrap_or(0);
        self.keep(&on.into_iter().flatten().collect::<Vec<_>>(), 2 * told);
    }

    /// Every position after the first with a pass: the cheapest way to each pass, in each direction, and leaving the
    /// position out.
    fn go_on(&mut self, place: Place, passes: &[Pass], news: f64) {
        // Two for each pass: forwards and backwards.
        let mut on: Vec<Option<Explanation>> = vec![None; 2 * passes.len()];
        let least = cheapest(self.explanations.iter().copied());
        for (i, &pass) in passes.iter().enumerate() {
            let there = being_there(pass, news);
            for from in &self.explanations {
                let slot = 2 * i + usize::from(!from.forwards);
                put(&mut on[slot], self.walk_on(from, place, pass, there));
            }
            put(&mut on[2 * i], self.jump(&least, place, pass, there));
        }
        if self.by_the_start(place) {
            // It costs a metre at least, so that somebody who has just begun walks on instead of beginning again at
            // every position.
            let price = least.cost() + least.walked_m.max(1.0) + being_there(passes[0], news);
            put(&mut on[0], begun(place, passes[0], price));
        }
        self.turn(&mut on, passes, news);

        // The turn has filled both directions at every pass.
        let mut all: Vec<Explanation> = on.into_iter().flatten().collect();
        all.extend(self.explanations.iter().map(|one| Explanation {
            paid: one.paid + LEFT_OUT_M * news,
            left_out: one.left_out + 1,
            ..*one
        }));
        let was = self.explanations[0];
        let reach_m = was.reach_m(place);
        let first_of_the_cheapest = |goes: &dyn Fn(&Explanation) -> bool| {
            (0..all.len())
                .filter(|&i| goes(&all[i]))
                .min_by(|&a, &b| all[a].cost().total_cmp(&all[b].cost()))
                .expect("it left the position out")
        };
        let mut told =
            first_of_the_cheapest(&|one| one.forwards == was.forwards && (one.along_m - was.along_m).abs() <= reach_m);
        let best = first_of_the_cheapest(&|_| true);
        if all[told].cost() - all[best].cost() > MARGIN_M {
            told = best;
            self.walked_untold_m = all[best].walked_m;
        }
        self.walked_untold_m = self.walked_untold_m.min(all[told].walked_m);
        self.keep(&all, told);
    }

    /// Walking along the line to a pass, in the direction of `from`.
    fn walk_on(&self, from: &Explanation, place: Place, pass: Pass, there: f64) -> Explanation {
        let direct_m = distance_between(from.took, place);
        let (forwards_m, reach_m) = (pass.along_m - from.along_m, from.reach_m(place));
        let usual_m = LEAP_FACTOR * self.pace_m * f64::from(from.left_out + 1);
        let leap_m = direct_m - usual_m.max(LEAP_M);
        let step_m = if leap_m > 0.0 {
            0.0
        } else {
            forwards_m.abs().min(reach_m)
        };
        let mut to = from.takes(place, pass, direct_m.max(step_m));
        to.paid += there + (forwards_m.abs() - reach_m).max(0.0) + (LEAP_PRICE * leap_m).clamp(0.0, LEAP_MOST);
        to.farthest_m = if from.forwards {
            from.farthest_m.max(pass.along_m)
        } else {
            from.farthest_m.min(pass.along_m)
        };
        to.counted_m = from.counted_m.max(pass.along_m);
        // One position left out may be a wrong one; after two nobody knows which way they went.
        let unseen = from.left_out > 1;
        if !unseen && leap_m <= 0.0 {
            to.walked_m += to.counted_m - from.counted_m;
            to.gone_on_m += to.counted_m - from.counted_m;
        }
        if unseen && forwards_m > REACH_SPARE_M {
            self.skips(&mut to, from);
        }
        self.at_the_end_again(&mut to);
        to
    }

    /// Being at a pass, however they came there.
    fn jump(&self, from: &Explanation, place: Place, pass: Pass, there: f64) -> Explanation {
        let mut to = from.takes(place, pass, distance_between(from.took, place));
        to.paid = from.cost() + JUMP_M + there;
        (to.forwards, to.farthest_m, to.counted_m) = (true, pass.along_m, pass.along_m);
        if pass.along_m - from.along_m > REACH_SPARE_M {
            self.skips(&mut to, from);
        }
        self.at_the_end_again(&mut to);
        to
    }

    /// Turning at this position: from the cheapest explanation on any pass to each of the passes, in either direction.
    /// It is paid for when it happens, so nobody is on the last leg of a loop only because it meets the first.
    fn turn(&self, on: &mut [Option<Explanation>], passes: &[Pass], news: f64) {
        let from = cheapest(on.iter().flatten().copied());
        for (i, &pass) in passes.iter().enumerate() {
            let over_m = distance_between(self.route.at(from.along_m), self.route.at(pass.along_m));
            for (forwards, price) in [(true, TURN_M), (false, TURN_BACK_M)] {
                let mut to = from;
                to.paid = from.cost() + price + being_there(pass, news);
                (to.along_m, to.away_m) = (pass.along_m, pass.away_m);
                (to.forwards, to.farthest_m) = (forwards, pass.along_m);
                // The same pass is the same ground: somebody who walked it backwards and then forwards has seen nothing
                // new.
                if (pass.along_m - from.along_m).abs() > EQUALLY_NEAR_M {
                    to.counted_m = pass.along_m;
                }
                if forwards && over_m > SAME_PASS_M && pass.along_m > from.along_m {
                    self.skips(&mut to, &from);
                }
                self.at_the_end_again(&mut to);
                put(&mut on[2 * i + usize::from(!forwards)], to);
            }
        }
    }

    /// An explanation that is by the end begins again to count the metres it goes on.
    fn at_the_end_again(&self, one: &mut Explanation) {
        if self.by_the_end(one.along_m) {
            one.gone_on_m = 0.0;
        }
    }

    /// Keeps the one that is told, and the cheapest of the others that say something else.
    fn keep(&mut self, all: &[Explanation], told: usize) {
        let mut costs: Vec<f64> = all.iter().map(Explanation::cost).collect();
        let least = costs.iter().copied().fold(f64::INFINITY, f64::min);
        // They are taken one after another, the told one first. (A sort does the same, but adds some kilobytes in the
        // browser.)
        let mut next = told;
        self.explanations.clear();
        while self.explanations.len() < KEPT && costs[next].is_finite() {
            costs[next] = f64::INFINITY;
            let one = Explanation {
                paid: all[next].paid - least,
                ..all[next]
            };
            let said = |before: &Explanation| before.says_the_same(&one) && before.left_out <= one.left_out;
            if !self.explanations.iter().any(said) {
                self.explanations.push(one);
            }
            next = (0..all.len()).fold(told, |first, i| if costs[i] < costs[first] { i } else { first });
        }
    }
}

/// Metres to the nearest of the passes.
fn nearest(passes: &[Pass]) -> f64 {
    passes.iter().map(|pass| pass.away_m).fold(f64::INFINITY, f64::min)
}

/// What being on a pass costs. It grows with the square of the distance, because a position twice as far off is much
/// less than half as likely.
fn being_there(pass: Pass, news: f64) -> f64 {
    news * pass.away_m * pass.away_m / OFFSET_M
}

/// An explanation that begins at a pass, forwards, with nothing walked.
fn begun(place: Place, pass: Pass, paid: f64) -> Explanation {
    Explanation {
        along_m: pass.along_m,
        away_m: pass.away_m,
        forwards: true,
        farthest_m: pass.along_m,
        paid,
        walked_m: 0.0,
        counted_m: pass.along_m,
        gone_on_m: 0.0,
        to_prove_m: 0.0,
        took: place,
        step_m: 0.0,
        left_out: 0,
    }
}

/// Metres from `(lat, lon)` to the nearest point of the line through `points`, or `None` when [`Route::new`] finds no
/// route in them. The finder's "Nearby" is this distance to each trip, not the one to its start.
pub fn distance_to_line(points: &[RoutePoint], lat: f64, lon: f64) -> Option<f64> {
    Route::new(points).map(|route| route.locate(lat, lon, None).offset_m)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A route up a meridian, `legs` legs of 0.001 degree (111.2 m) each, as one segment.
    fn meridian(legs: usize) -> Vec<RoutePoint> {
        (0..=legs)
            .map(|i| RoutePoint {
                lat: 60.0 + i as f64 * 0.001,
                lon: 10.0,
                new_segment: i == 0,
            })
            .collect()
    }

    /// The points of the legs of `range` within the tie, by measuring every one, as the blocks must give them.
    fn by_every_leg(route: &Route, range: Range<usize>, within: (f64, f64), place: Place) -> (f64, Vec<(f64, f64)>) {
        let mut all: Vec<_> = route.legs[range].iter().map(|leg| leg.nearest(place, within)).collect();
        let best = all.iter().map(|found| found.0).fold(f64::INFINITY, f64::min);
        all.retain(|found| found.0 <= best + TIE_M);
        (best, all)
    }

    #[test]
    fn passing_by_what_is_too_far_off_changes_no_answer() {
        // A winding route of some 1,500 legs that crosses itself, with a break in it.
        let points: Vec<RoutePoint> = (0..1_500)
            .map(|i| {
                let t = f64::from(i);
                RoutePoint {
                    lat: 60.0 + (t / 90.0).sin() * 0.02 + (t * 1.7).sin() * 0.000_05,
                    lon: 10.0 + (t / 140.0).cos() * 0.04 + (t * 2.3).cos() * 0.000_05,
                    new_segment: i == 0 || i == 700,
                }
            })
            .collect();
        let route = Route::new(&points).unwrap();
        for i in 0..2_000_u32 {
            let t = f64::from(i);
            // From on the route to some 30 km away from it.
            let far = 0.000_1 * 1.004_f64.powf(t);
            let place = (60.0 + (t * 0.37).sin() * far, 10.0 + (t * 0.61).cos() * far * 2.0);
            let last = route.length_m() * (t * 0.7).sin().abs();
            // The whole route, its first half, a stretch that begins and ends in the middle of a block, and the whole
            // route bounded in metres.
            let first = (i as usize * 7) % 1_400;
            for (range, within) in [
                (0..route.legs.len(), WHOLE),
                (0..700, WHOLE),
                (first..first + 1 + i as usize % 90, WHOLE),
                (0..route.legs.len(), (last - 300.0, last + 300.0)),
            ] {
                assert_eq!(
                    route.tied(range.clone(), within, place),
                    by_every_leg(&route, range.clone(), within, place),
                    "{place:?} in {range:?}, {within:?}"
                );
            }
        }
    }

    #[test]
    fn a_look_around_the_last_place_measures_nothing_from_before_it() {
        // Hairpins 20 m apart with a corner every 10 m, more of them than one block. The place is 5 m from the first
        // straight and 15 m from the second; the walker was at the beginning of the third.
        let mut corners = Vec::new();
        for straight in 0..6 {
            for step in 0..=25 {
                let east = f64::from(if straight % 2 == 0 { step } else { 25 - step }) * 10.0;
                corners.push((f64::from(straight) * 20.0, east));
            }
        }
        let route = follower(&corners).route;
        let (lat, lon) = place(5.0, 60.0);
        // The first straight, nearer the place, is out of reach.
        let found = route.locate_within((lat, lon), 560.0, 100.0);
        assert!((found.along_m - 470.0).abs() < 1.0, "{found:?}");
        let near = route.locate_within((lat, lon), 600.0, 40.0);
        assert!((560.0..=640.0).contains(&near.along_m), "{near:?}");
    }

    #[test]
    fn a_route_has_the_length_of_its_legs_and_none_across_a_break() {
        let mut points = meridian(2);
        points.push(RoutePoint {
            lat: 61.0,
            lon: 10.0,
            new_segment: true,
        });
        points.push(RoutePoint {
            lat: 61.001,
            lon: 10.0,
            new_segment: false,
        });
        let route = Route::new(&points).expect("a route");
        // Three legs of 0.001 degree; the degree between 60.002 and 61.0 is not walked.
        assert!((route.length_m() - 3.0 * 111.195).abs() < 0.01, "{}", route.length_m());
    }

    #[test]
    fn a_line_with_no_length_is_no_route() {
        assert!(Route::new(&[]).is_none());
        let one = RoutePoint {
            lat: 60.0,
            lon: 10.0,
            new_segment: true,
        };
        assert!(Route::new(&[one]).is_none());
        assert!(
            Route::new(&[
                one,
                RoutePoint {
                    new_segment: false,
                    ..one
                }
            ])
            .is_none()
        );
        let not_a_number = RoutePoint { lat: f64::NAN, ..one };
        assert!(Route::new(&[one, not_a_number]).is_none());
    }

    #[test]
    fn the_nearest_point_is_the_foot_of_the_perpendicular_and_never_past_an_end() {
        let route = Route::new(&meridian(10)).unwrap();
        // 0.0005 degree of longitude at 60 degrees is 27.8 m; the foot is at 0.0045 degree north.
        let beside = route.locate(60.0045, 10.0005, None);
        assert!((beside.offset_m - 27.8).abs() < 0.1, "{}", beside.offset_m);
        assert!((beside.along_m - 4.5 * 111.195).abs() < 0.1, "{}", beside.along_m);
        assert!((beside.left_m - 5.5 * 111.195).abs() < 0.1);
        // Beyond the start the nearest point is the start; beyond the end, the end.
        let before = route.locate(59.999, 10.0, None);
        assert_eq!(before.along_m, 0.0);
        assert!((before.offset_m - 111.195).abs() < 0.01);
        let after = route.locate(60.011, 10.0, None);
        assert!((after.left_m).abs() < 1e-9);
    }

    #[test]
    fn the_walk_back_over_an_out_and_back_is_not_taken_for_the_walk_out() {
        // Up 1 km and back down the very same line: 18 legs, the turn at 0.009 degree.
        let mut points = meridian(9);
        points.extend((0..9).rev().map(|i| RoutePoint {
            lat: 60.0 + i as f64 * 0.001,
            lon: 10.0,
            new_segment: false,
        }));
        let route = Route::new(&points).unwrap();
        let turn = 9.0 * 111.195;
        // With no past the earliest pass wins; with the walker already at the turn the pass ahead does.
        assert!((route.locate(60.008, 10.0, None).along_m - 8.0 * 111.195).abs() < 0.1);
        let back = route.locate(60.008, 10.0, Some(turn));
        assert!((back.along_m - (turn + 111.195)).abs() < 0.1, "{}", back.along_m);
        // Walking out, the far pass is not taken: the walker at 4 legs was at 3.5 legs a moment ago.
        let out = route.locate(60.004, 10.0, Some(3.5 * 111.195));
        assert!((out.along_m - 4.0 * 111.195).abs() < 0.1, "{}", out.along_m);
    }

    #[test]
    fn the_offset_is_the_nearest_the_walker_is_to_the_route_whichever_pass_is_chosen() {
        // Up the meridian at 10 E and back down it 2.8 m east of it (0.00005 degree at 60 N): two passes within the
        // tie.
        let mut points = meridian(9);
        points.extend((0..=9).rev().map(|i| RoutePoint {
            lat: 60.0 + i as f64 * 0.001,
            lon: 10.00005,
            new_segment: false,
        }));
        let route = Route::new(&points).unwrap();
        // The walker was 7 legs out; the fix lies exactly on the way back at the same height. The pass chosen is the
        // one it was on (7 legs along), but the walker IS on the route: the distance to the route is the nearer pass's,
        // nothing.
        let found = route.locate(60.007, 10.00005, Some(7.0 * 111.195));
        assert!((found.along_m - 7.0 * 111.195).abs() < 0.2, "{}", found.along_m);
        assert!(found.offset_m < 0.1, "{}", found.offset_m);
    }

    #[test]
    fn a_walker_far_from_the_last_place_is_looked_for_on_the_whole_route() {
        // A shortcut: the walker is 35 legs, almost 4 km, ahead of where it was last on the route.
        let route = Route::new(&meridian(40)).unwrap();
        let found = route.locate(60.035, 10.0, Some(0.0));
        assert!((found.along_m - 35.0 * 111.195).abs() < 0.1, "{}", found.along_m);
    }

    #[test]
    fn two_fixes_beyond_fifty_metres_make_a_stray_and_two_within_forty_a_return() {
        let mut follower = Follower::new(Route::new(&meridian(10)).unwrap());
        // 0.0012 degree of longitude is 66.7 m at this latitude, 0.0008 is 44.5 m and 0.0006 is 33.4 m.
        let step = |follower: &mut Follower, north: f64, east: f64| follower.fix(60.0 + north, 10.0 + east);
        assert!(!step(&mut follower, 0.001, 0.0).off_route);
        // One far fix is not a stray.
        assert!(!step(&mut follower, 0.002, 0.0012).off_route);
        assert!(!step(&mut follower, 0.003, 0.0).off_route);
        assert!(!step(&mut follower, 0.004, 0.0012).off_route);
        let second = step(&mut follower, 0.005, 0.0012);
        assert!(second.off_route && second.went_off, "two in a row");
        // It fires once: the third far fix is still off, but not an event.
        let third = step(&mut follower, 0.006, 0.0012);
        assert!(third.off_route && !third.went_off);
        // Between 40 and 50 m is neither far nor near: still off, and the count of near fixes starts again.
        assert!(step(&mut follower, 0.007, 0.0008).off_route);
        assert!(
            step(&mut follower, 0.007, 0.0006).off_route,
            "one near fix is not a return"
        );
        let back = step(&mut follower, 0.007, 0.0006);
        assert!(!back.off_route && back.back_on, "two near fixes in a row");
        // Armed again: a second stray is a second event.
        step(&mut follower, 0.008, 0.0012);
        assert!(step(&mut follower, 0.008, 0.0012).went_off);
    }

    #[test]
    fn a_loop_does_not_arrive_at_its_start_and_arriving_happens_once() {
        // A square of four sides of 0.002 degree, ending where it began.
        let corners = [
            (60.0, 10.0),
            (60.002, 10.0),
            (60.002, 10.004),
            (60.0, 10.004),
            (60.0, 10.0),
        ];
        let points: Vec<RoutePoint> = corners
            .iter()
            .enumerate()
            .map(|(i, (lat, lon))| RoutePoint {
                lat: *lat,
                lon: *lon,
                new_segment: i == 0,
            })
            .collect();
        let mut follower = Follower::new(Route::new(&points).unwrap());
        let start = follower.fix(60.0, 10.0);
        assert!(!start.arrived && !start.just_arrived, "the start of a loop is its end");
        assert_eq!(start.along_m, 0.0);
        follower.fix(60.002, 10.002);
        follower.fix(60.0, 10.004);
        let near = follower.fix(60.0, 10.0012);
        assert!(!near.arrived, "a hundred metres from the end is not there");
        let end = follower.fix(60.0, 10.0001);
        assert!(end.arrived && end.just_arrived);
        let after = follower.fix(60.0, 10.0);
        assert!(after.arrived && !after.just_arrived, "once");
    }

    /// A route of one segment through `[metres north, metres east]` of 60 N 10 E, and a place given the same way.
    fn place(north: f64, east: f64) -> (f64, f64) {
        let degrees = |metres: f64| metres / METRES_PER_DEGREE;
        (60.0 + degrees(north), 10.0 + degrees(east) / 60_f64.to_radians().cos())
    }
    fn follower(corners: &[(f64, f64)]) -> Follower {
        let points: Vec<RoutePoint> = corners
            .iter()
            .enumerate()
            .map(|(i, &(north, east))| {
                let (lat, lon) = place(north, east);
                RoutePoint {
                    lat,
                    lon,
                    new_segment: i == 0,
                }
            })
            .collect();
        Follower::new(Route::new(&points).expect("a route"))
    }
    fn step(follower: &mut Follower, north: f64, east: f64) -> Status {
        let (lat, lon) = place(north, east);
        follower.fix(lat, lon)
    }
    /// A loop of 2 km: the last leg comes home along the parallel the start is on.
    const LOOP: [(f64, f64); 5] = [(0.0, 0.0), (500.0, 0.0), (500.0, 500.0), (0.0, 500.0), (0.0, 0.0)];

    #[test]
    fn a_walker_who_looks_along_the_last_leg_of_a_loop_has_the_whole_of_it_left() {
        let mut follower = follower(&LOOP);
        for east in [10.0, 30.0, 49.0] {
            let near = step(&mut follower, 0.0, east);
            assert!(!near.arrived && near.left_m > 1_990.0, "{east} m: {near:?}");
        }
        // Beyond 50 m from the first metres the last leg is all there is, and it is on the route: no stray.
        let beside = step(&mut follower, 0.0, 80.0);
        assert!(beside.offset_m < 1.0 && !beside.off_route, "{beside:?}");
        // Back again they may be told by the start or by the end, which are one place; they have not arrived.
        assert!(!step(&mut follower, 0.0, 10.0).arrived);
        let out = step(&mut follower, 60.0, 0.0);
        assert!((out.left_m - 1_940.0).abs() < 1.0, "and on their way: {out:?}");
    }

    #[test]
    fn a_loop_followed_from_far_away_does_not_arrive_when_the_walker_reaches_its_start() {
        let mut follower = follower(&LOOP);
        step(&mut follower, -2_000.0, 0.0);
        step(&mut follower, -1_000.0, 0.0);
        let come = step(&mut follower, 0.0, 10.0);
        assert!(!come.arrived && come.left_m > 1_990.0, "{come:?}");
        for (north, east) in [(400.0, 0.0), (500.0, 400.0), (100.0, 500.0), (0.0, 90.0)] {
            assert!(!step(&mut follower, north, east).arrived);
        }
        assert!(step(&mut follower, 0.0, 10.0).just_arrived, "round, and home");
    }

    #[test]
    fn a_loop_walked_the_wrong_way_does_not_arrive_as_it_begins() {
        let mut follower = follower(&LOOP);
        for east in [10.0, 40.0, 70.0, 99.0, 60.0, 20.0, 0.0] {
            assert!(!step(&mut follower, 0.0, east).arrived, "{east} m");
        }
    }

    #[test]
    fn a_look_at_the_last_leg_before_the_walk_does_not_choose_the_pass_of_the_first() {
        // 400 m north and back, then 80 m east and back: the walker looks at the eastern spur before setting out north.
        let mut follower = follower(&[(0.0, 0.0), (400.0, 0.0), (0.0, 0.0), (0.0, 80.0), (0.0, 0.0)]);
        step(&mut follower, 0.0, 40.0);
        let out = step(&mut follower, 60.0, 0.0);
        assert!((out.left_m - 900.0).abs() < 1.0, "on the way out, not back: {out:?}");
    }

    #[test]
    fn a_small_loop_walked_in_many_laps_is_left_and_arrived_at() {
        // Ten laps of a square of 20 m: 800 m long and never more than 28 m from its start and its end.
        let mut corners = vec![(0.0, 0.0)];
        for _ in 0..10 {
            corners.extend([(20.0, 0.0), (20.0, 20.0), (0.0, 20.0), (0.0, 0.0)]);
        }
        let mut follower = follower(&corners);
        assert!(!step(&mut follower, 0.0, 3.0).arrived);
        let arrivals = corners[1..]
            .iter()
            .filter(|(north, east)| step(&mut follower, *north, *east).just_arrived)
            .count();
        assert_eq!(arrivals, 1);
    }

    #[test]
    fn a_route_that_is_not_closed_is_joined_anywhere_and_ended_after_fifty_metres() {
        // It ends 60 m beside its start: near, but not the same place.
        let mut open = follower(&[(0.0, 0.0), (500.0, 0.0), (500.0, 60.0), (0.0, 60.0)]);
        assert!(!step(&mut open, 45.0, 60.0).arrived);
        assert!(!step(&mut open, 0.0, 60.0).arrived, "45 m say too little");
        let mut open = follower(&[(0.0, 0.0), (500.0, 0.0), (500.0, 60.0), (0.0, 60.0)]);
        step(&mut open, 80.0, 60.0);
        step(&mut open, 40.0, 60.0);
        assert!(step(&mut open, 0.0, 60.0).just_arrived);
    }

    #[test]
    fn a_position_that_is_no_number_changes_nothing() {
        let corners = [(0.0, 0.0), (300.0, 0.0)];
        let mut with = follower(&corners);
        let before = with.fix(f64::NAN, 10.0);
        assert!(
            (before.left_m - 300.0).abs() < 0.1 && !before.arrived,
            "nothing is said yet: {before:?}"
        );
        let mut without = follower(&corners);
        // Along the route, off it, back, and to the end.
        let walk = [
            (0.0, 0.0),
            (60.0, 0.0),
            (100.0, 70.0),
            (140.0, 70.0),
            (180.0, 0.0),
            (200.0, 0.0),
            (240.0, 0.0),
            (290.0, 0.0),
        ];
        let mut events = 0;
        for (north, east) in walk {
            let said = step(&mut with, north, east);
            assert_eq!(said, step(&mut without, north, east));
            events += u8::from(said.went_off) + u8::from(said.back_on) + u8::from(said.just_arrived);
            for (lat, lon) in [(f64::NAN, 10.0), (60.0, f64::INFINITY), (f64::NEG_INFINITY, f64::NAN)] {
                // The same again, and no second vibration.
                let quiet = Status {
                    went_off: false,
                    back_on: false,
                    just_arrived: false,
                    ..said
                };
                assert_eq!(with.fix(lat, lon), quiet);
            }
        }
        assert_eq!(events, 3, "off the route, back and arrived");
    }

    #[test]
    fn a_pass_is_where_the_line_is_nearer_than_on_both_sides_of_it() {
        let along = |follower: &Follower, north: f64, east: f64| -> Vec<i64> {
            let passes = follower.route.passes(place(north, east));
            passes.iter().map(|pass| pass.along_m.round() as i64).collect()
        };
        // Out and back: twice everywhere, once at the turn.
        let out_and_back = follower(&[(0.0, 0.0), (200.0, 0.0), (0.0, 0.0)]);
        assert_eq!(along(&out_and_back, 120.0, 5.0), [120, 280]);
        assert_eq!(along(&out_and_back, 195.0, 5.0), [195]);
        // A corner is one pass from outside it, and two from inside, unless they are less than 20 m apart along the
        // line.
        let corner = follower(&[(0.0, 0.0), (200.0, 0.0), (200.0, 200.0)]);
        assert_eq!(along(&corner, 230.0, -10.0), [200]);
        assert_eq!(along(&corner, 170.0, 25.0), [170, 225]);
        assert_eq!(along(&corner, 192.0, 9.0), [209]);
        // 50 m from it is still by the line, and beyond its end the end is.
        assert_eq!(along(&corner, 100.0, 49.9), [100]);
        assert!(along(&corner, 100.0, 50.1).is_empty());
        assert_eq!(along(&corner, 200.0, 240.0), [400]);
    }

    #[test]
    fn no_more_explanations_are_kept_than_there_is_time_for() {
        // Sixty laps of 80 m: every place is by 240 passes.
        let mut corners = vec![(0.0, 0.0)];
        for _ in 0..60 {
            corners.extend([(20.0, 0.0), (20.0, 20.0), (0.0, 20.0), (0.0, 0.0)]);
        }
        let mut follower = follower(&corners);
        for (north, east) in corners[..41].iter().copied() {
            step(&mut follower, north, east);
            assert!(follower.explanations.len() <= KEPT);
        }
        let told = follower.explanations[0].along_m;
        assert!((told - 800.0).abs() < 1.0, "ten of them walked, at {told}");
    }

    #[test]
    fn the_distance_to_a_line_is_to_its_nearest_point_not_its_start() {
        let points = meridian(10);
        // 0.0045 degree north of the start and 27.8 m east of the line: 500 m from the start, 27.8 m from the line.
        let metres = distance_to_line(&points, 60.0045, 10.0005).unwrap();
        assert!((metres - 27.8).abs() < 0.1, "{metres}");
        assert!(distance_to_line(&points[..1], 60.0, 10.0).is_none());
    }
}
