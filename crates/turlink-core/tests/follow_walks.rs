//! Whole walks of whole routes, with the noise of a position, judged from the walker's side: where they truly are, what
//! they have truly walked, and so what they ought to be told. Nothing here knows how `src/follow.rs` comes to its
//! answers, and every walk is made before the follower is asked about it, so that two rules can be laid beside each
//! other walk for walk.
//!
//! Three kinds of walk:
//!
//! * **walks somebody thought of** ([`walks`]): each arrives by the end and nowhere else, and what is left is right;
//! * **walks a review found wrong**, one test each, by name;
//! * **walks made up at random** ([`made_up`]) over every shape of [`shapes`], in the profiles of [`PROFILES`].
//!
//! **What is left** is the length less where the walker is along the line. It is asked at every position but two kinds:
//! while they go a way of their own (a drive, a short cut, the way to the start), and after something happens (they
//! turn, the route doubles back under them, a position is wrong, a gap) until they have walked 100 m on, or stood for
//! as long as that takes. Nothing else is forgiven: a wrong answer is counted for as long as it lasts, by the metre
//! walked and the minute stood.
//!
//! **Arriving** is right once they are at the end having walked, along the route and seen, a quarter of a closed route or 50 m of
//! any other (90 % of one shorter than that), added over all pieces. It stays right while they stay, leave, go home the way they
//! came or drive away, and is wrong again once they have gone 100 m on along the route with more than 60 m of it left.
//!
//! The made-up walks print one table, a row a route and a column a profile. A cell is `false/stuck/missed km min flips`:
//!
//! * `false`: walks told "arrived" when it was not so; `stuck`: of them those where it never fell again;
//! * `missed`: walks that walked to the end and were never told;
//! * `km` and `min`: ground walked, and minutes stood, with what is left more than 60 m wrong;
//! * `flips`: how often what is left jumped by more than 60 m and then back, with no turn of the walker in between.
//!
//! The bounds are in [`whole`] and [`limits`], and are what the rule was measured to do, with room for chance. It
//! replaced a rule that told 37,522 false arrivals and missed 20,872 of 720,000 walks, where it told 5,356 and missed
//! 13,145 (23 December 2026). A few of each run with the suite. After a change to `src/follow.rs`, with so many walks a
//! route, shared by the profiles, and at most 4 threads:
//!
//! ```text
//! FOLLOW_WALKS=20000 FOLLOW_THREADS=4 cargo test --release -p turlink-core --test follow_walks made_up -- --nocapture
//! ```
//!
//! `FOLLOW_FROM=1667` begins with that walk of each cell instead of the first: other walks than a rule was weighed on.
//! `FOLLOW_SHOW=faults` lists under the table walks that came to something wrong, and `FOLLOW_SHOW='route/profile/seed'` writes
//! that walk out, position by position, with what was true and what was told:
//!
//! ```text
//! FOLLOW_SHOW='a loop of 2000 m/rest/17' cargo test -p turlink-core --test follow_walks shows_one -- --nocapture
//! ```

use std::f64::consts::{FRAC_PI_2, TAU};
use std::sync::atomic::{AtomicUsize, Ordering};

use turlink_core::follow::{CLOSED_M, Follower, OFF_ROUTE_M, Route, RoutePoint, Status};

/// Metres north and east of 60 N 10 E.
type Spot = (f64, f64);

/// How far what is left may be from the truth.
const WITHIN_M: f64 = 60.0;
/// After something happens the truth is not asked for until the walker has walked this far, or has had the time it takes.
const FORGIVEN_M: f64 = 100.0;
const WALK_M_A_S: f64 = 1.3;
const CAR_M_A_S: f64 = 12.0;
/// The walker is at the end this near it (less on a route so short that this is most of it).
const AT_THE_END_M: f64 = 75.0;
/// What the noise of two positions may take from, or give to, the metres a rule can see.
const SLACK_M: f64 = 30.0;
/// A wrong answer that lasts over so much ground, or so long at rest, is no more a moment's. With positions farther apart than
/// that it is one that lasts over more than one of them: nothing can be asked to be known from one.
const LASTING_M: f64 = 50.0;
const LASTING_S: f64 = 60.0;
/// Two pieces of a walk that begin and end farther apart than this have a way across country between them.
const SAME_PLACE_M: f64 = 30.0;

fn degrees((north, east): Spot) -> (f64, f64) {
    const A_DEGREE: f64 = 111_195.08;
    (
        60.0 + north / A_DEGREE,
        10.0 + east / A_DEGREE / 60_f64.to_radians().cos(),
    )
}

fn far((a, b): Spot, (c, d): Spot) -> f64 {
    (a - c).hypot(b - d)
}

/// So many metres from a spot, in a direction from north.
fn off((north, east): Spot, metres: f64, towards: f64) -> Spot {
    (north + metres * towards.cos(), east + metres * towards.sin())
}

struct Random(u64);

impl Random {
    fn even(&mut self) -> f64 {
        // SplitMix64.
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) >> 11) as f64 / (1_u64 << 53) as f64
    }
    fn between(&mut self, from: f64, to: f64) -> f64 {
        from + self.even() * (to - from)
    }
    fn one_of<T: Copy>(&mut self, of: &[T]) -> T {
        of[(self.even() * of.len() as f64) as usize]
    }
    fn normal(&mut self) -> f64 {
        (-2.0 * (1.0 - self.even()).ln()).sqrt() * (TAU * self.even()).cos()
    }
}

/// A line with a corner at each spot.
#[derive(Clone)]
struct Line {
    corners: Vec<Spot>,
    along: Vec<f64>,
    /// The corners that begin a new piece: the line has a break before each.
    breaks: Vec<usize>,
}

impl Line {
    fn new(corners: Vec<Spot>) -> Line {
        Line::in_pieces(vec![corners])
    }

    fn in_pieces(pieces: Vec<Vec<Spot>>) -> Line {
        let (mut corners, mut along, mut breaks) = (Vec::new(), Vec::new(), Vec::new());
        let mut long = 0.0;
        for piece in pieces {
            if !corners.is_empty() {
                breaks.push(corners.len());
            }
            for (i, spot) in piece.into_iter().enumerate() {
                if i > 0 {
                    long += far(corners[corners.len() - 1], spot);
                }
                corners.push(spot);
                along.push(long);
            }
        }
        Line { corners, along, breaks }
    }

    fn long(&self) -> f64 {
        self.along[self.along.len() - 1]
    }

    /// The spot so many metres along; at a break the end of the piece before it.
    fn at(&self, metres: f64) -> Spot {
        let to = self
            .along
            .partition_point(|along| *along < metres)
            .clamp(1, self.along.len() - 1);
        let share = ((metres - self.along[to - 1]) / (self.along[to] - self.along[to - 1])).clamp(0.0, 1.0);
        let ((a, b), (c, d)) = (self.corners[to - 1], self.corners[to]);
        (a + share * (c - a), b + share * (d - b))
    }

    /// The direction of the line there.
    fn heading(&self, metres: f64) -> f64 {
        let (a, b) = self.at(metres - 3.0);
        let (c, d) = self.at(metres + 3.0);
        (d - b).atan2(c - a)
    }

    fn end(&self) -> Spot {
        self.corners[self.corners.len() - 1]
    }

    fn closed(&self) -> bool {
        far(self.corners[0], self.end()) <= CLOSED_M
    }

    /// Metres from a spot to the line.
    fn away(&self, (north, east): Spot) -> f64 {
        (1..self.corners.len())
            .filter(|i| !self.breaks.contains(i))
            .map(|i| {
                let ((a, b), (c, d)) = (self.corners[i - 1], self.corners[i]);
                let (up, over) = (c - a, d - b);
                let share = ((north - a) * up + (east - b) * over) / (up * up + over * over).max(1e-9);
                let share = share.clamp(0.0, 1.0);
                far((north, east), (a + share * up, b + share * over))
            })
            .fold(f64::INFINITY, f64::min)
    }

    /// Whether the straight way between two places of the line keeps to it: then taking it is no short cut.
    fn straight(&self, from: f64, to: f64) -> bool {
        let ((a, b), (c, d)) = (self.at(from), self.at(to));
        (1..20).all(|i| {
            let share = f64::from(i) / 20.0;
            self.away((a + share * (c - a), b + share * (d - b))) <= OFF_ROUTE_M
        })
    }

    /// Where somebody at `spot` who leaves the route for good is after `metres`, of twelve ways from `first` round the one that
    /// gets farthest from the line and does not pass the finish: a way home along the route, or over its end, is walking it.
    fn away_from(&self, spot: Spot, metres: f64, first: f64) -> Spot {
        let clear = |towards: f64| {
            (1..=12)
                .map(|i| {
                    let there = off(spot, metres * f64::from(i) / 12.0, towards);
                    let past_the_end = far(there, self.end()) < 50.0 && far(spot, self.end()) > 50.0;
                    if past_the_end {
                        -1_000.0
                    } else {
                        self.away(there).min(100.0)
                    }
                })
                .sum::<f64>()
        };
        let ways = (0..12).map(|i| first + TAU * f64::from(i) / 12.0);
        let way = ways
            .map(|way| (clear(way), way))
            .max_by(|a, b| a.0.total_cmp(&b.0))
            .expect("twelve ways");
        off(spot, metres, way.1)
    }

    /// Metres along of the corners where the line doubles back on itself, by more than 150 degrees.
    fn turns(&self) -> Vec<f64> {
        let leg = |i: usize| {
            let ((a, b), (c, d)) = (self.corners[i - 1], self.corners[i]);
            (!self.breaks.contains(&i) && far((a, b), (c, d)) > 0.0).then_some((d - b).atan2(c - a))
        };
        (1..self.corners.len() - 1)
            .filter(|&i| {
                let ways = leg(i).zip(leg(i + 1));
                ways.is_some_and(|(before, after)| (after - before).cos() < -(3_f64.sqrt()) / 2.0)
            })
            .map(|i| self.along[i])
            .collect()
    }

    /// Metres along at which the line crosses itself.
    fn crossings(&self) -> Vec<f64> {
        let legs: Vec<usize> = (1..self.corners.len()).filter(|i| !self.breaks.contains(i)).collect();
        let mut found = Vec::new();
        for (n, &i) in legs.iter().enumerate() {
            for &j in legs.iter().skip(n + 2) {
                let ((a, b), (c, d)) = (self.corners[i - 1], self.corners[i]);
                let ((e, f), (g, h)) = (self.corners[j - 1], self.corners[j]);
                let (r, s) = ((c - a, d - b), (g - e, h - f));
                let turn = r.0 * s.1 - r.1 * s.0;
                if turn.abs() < 1e-6 {
                    continue;
                }
                let t = ((e - a) * s.1 - (f - b) * s.0) / turn;
                let u = ((e - a) * r.1 - (f - b) * r.0) / turn;
                if t > 0.001 && t < 0.999 && u > 0.001 && u < 0.999 {
                    found.push(self.along[i - 1] + t * far((a, b), (c, d)));
                    found.push(self.along[j - 1] + u * far((e, f), (g, h)));
                }
            }
        }
        found
    }

    /// The way out along this one, and the same way back.
    fn and_back(&self) -> Line {
        let mut corners = self.corners.clone();
        corners.extend(self.corners.iter().rev().skip(1));
        Line::new(corners)
    }

    fn route(&self) -> Route {
        let points: Vec<RoutePoint> = self
            .corners
            .iter()
            .enumerate()
            .map(|(i, corner)| {
                let (lat, lon) = degrees(*corner);
                RoutePoint {
                    lat,
                    lon,
                    new_segment: i == 0 || self.breaks.contains(&i),
                }
            })
            .collect();
        Route::new(&points).expect("a route")
    }
}

/// A route walks are made on.
struct Shape {
    name: &'static str,
    line: Line,
    route: Route,
    /// Ground the line passes there and back, `[a, b, c, d]`: what is walked from `a` to `b` is walked again from `c` to `d`.
    retraced: Option<[f64; 4]>,
    crossings: Vec<f64>,
    /// Where the line doubles back: who walks past one of these has turned.
    turns: Vec<f64>,
}

impl Shape {
    fn new(name: &'static str, line: Line) -> Shape {
        Shape {
            name,
            route: line.route(),
            crossings: line.crossings(),
            turns: line.turns(),
            line,
            retraced: None,
        }
    }

    fn retraced(mut self, retraced: [f64; 4]) -> Shape {
        self.retraced = Some(retraced);
        self
    }

    /// Where the way out ends, for a route that goes out and comes back the same way.
    fn turn(&self) -> Option<f64> {
        self.retraced
            .filter(|[a, b, c, _]| *a == 0.0 && b == c)
            .map(|retraced| retraced[1])
    }

    /// For an out-and-back recorded late, how far before the line's start the walk begins: at the car, where the line ends.
    fn late(&self) -> f64 {
        let late = self
            .retraced
            .filter(|_| self.turn().is_some())
            .map_or(0.0, |retraced| self.line.long() - retraced[3]);
        if late > 1.0 { late } else { 0.0 }
    }

    /// The pieces of the line, as walked, of somebody who is at `from` and goes `metres` back towards where they came from. On
    /// ground that the line passes both ways they are on the pass that goes their way, else they walk the line backwards.
    fn back(&self, mut from: f64, mut metres: f64) -> Vec<(f64, f64)> {
        let mut pieces = Vec::new();
        metres = metres.min(from);
        while metres > 1e-3 {
            let within = |low: f64, high: f64| from > low + 1e-3 && from <= high + 1e-3;
            let (take, piece) = match self.retraced {
                Some([a, b, c, d]) if within(c, d) => {
                    let take = metres.min(from - c);
                    let there = |s: f64| a + (d - s) * (b - a) / (d - c);
                    (take, (there(from), there(from - take)))
                }
                Some([a, b, c, d]) if within(a, b) => {
                    let take = metres.min(from - a);
                    let there = |s: f64| d - (s - a) * (d - c) / (b - a);
                    (take, (there(from), there(from - take)))
                }
                retraced => {
                    let low = retraced
                        .map_or([0.0, 0.0], |[_, b, _, d]| [b, d])
                        .into_iter()
                        .filter(|end| *end < from - 1e-3)
                        .fold(0.0, f64::max);
                    let take = metres.min(from - low);
                    (take, (from, from - take))
                }
            };
            pieces.push(piece);
            from -= take;
            metres -= take;
        }
        pieces
    }
}

/// The error of a position: of `sigma` metres each way, much the same as the one before for about `tau` seconds (0: new each
/// time), and `jitter` metres that is new each time.
#[derive(Clone, Copy, Debug)]
struct Noise {
    sigma: f64,
    tau: f64,
    jitter: f64,
}

const NO_NOISE: Noise = Noise {
    sigma: 0.0,
    tau: 0.0,
    jitter: 0.0,
};

/// One position of a walk, and what is true when it comes.
struct Fix {
    spot: Spot,
    /// Ground walked and seconds gone since the position before.
    moved: f64,
    after_s: f64,
    /// What is left, when it is asked for.
    left: Option<f64>,
    /// "Arrived" is true of them.
    may_arrive: bool,
    /// So many turns and jumps of the truth before this one.
    turns: u32,
}

/// Somebody who walks a route with a phone. It only writes down what the phone says and what is true.
struct Walker<'a> {
    shape: &'a Shape,
    random: Random,
    noise: Noise,
    error: Spot,
    /// Metres between two positions, and so far since the last.
    every: f64,
    since: f64,
    here: Spot,
    /// Metres along the route where they are, or were last, on it, and whether that is something to be told of now.
    along: f64,
    on_it: bool,
    forwards: bool,
    ground: f64,
    seconds: f64,
    seen: (f64, f64),
    forgiven: (f64, f64),
    turns: u32,
    /// Metres of the route walked forwards and seen, and of them those since they last went a way of their own, whether they did,
    /// and whether they were then past 90 % with enough walked.
    walked: f64,
    on_foot: f64,
    cut: bool,
    past: bool,
    /// They have arrived, and how far along the route they have gone on since with more than 60 m of it left.
    arrived: bool,
    gone_on: f64,
    /// The position with which they walked to the end for good: by then they have to have been told.
    came_at: Option<usize>,
    fixes: Vec<Fix>,
    /// What they did, to be read.
    did: Vec<String>,
}

impl<'a> Walker<'a> {
    fn new(shape: &'a Shape, every: f64, noise: Noise, seed: u64) -> Walker<'a> {
        let mut random = Random(seed.wrapping_mul(7_919) + 17);
        let error = (noise.sigma * random.normal(), noise.sigma * random.normal());
        Walker {
            shape,
            random,
            noise,
            error,
            every,
            since: 0.0,
            here: shape.line.at(0.0),
            along: 0.0,
            on_it: true,
            forwards: true,
            ground: 0.0,
            seconds: 0.0,
            seen: (0.0, 0.0),
            forgiven: (0.0, 0.0),
            turns: 0,
            walked: 0.0,
            on_foot: 0.0,
            cut: false,
            past: false,
            arrived: false,
            gone_on: 0.0,
            came_at: None,
            fixes: Vec::new(),
            did: Vec::new(),
        }
    }

    fn long(&self) -> f64 {
        self.shape.line.long()
    }

    /// Metres of the route that arriving takes.
    fn needed(&self) -> f64 {
        if self.shape.line.closed() {
            0.25 * self.long()
        } else if self.long() < 50.0 {
            0.9 * self.long()
        } else {
            50.0
        }
    }

    /// By a way of their own they are where they stand: how far along they left the route says nothing of that.
    fn at_the_end(&self) -> bool {
        let near = (0.35 * self.long()).clamp(30.0, AT_THE_END_M);
        let left = if self.on_it { self.long() - self.along } else { 0.0 };
        left <= near && far(self.here, self.shape.line.end()) <= near
    }

    fn reckon(&mut self) {
        if self.at_the_end() && self.walked >= self.needed() - SLACK_M {
            self.arrived = true;
            self.gone_on = 0.0;
        }
    }

    /// Something happened: the truth is not asked for until they have walked on.
    fn forgive(&mut self) {
        self.forgiven = (self.ground + FORGIVEN_M, self.seconds + FORGIVEN_M / WALK_M_A_S);
    }

    /// The truth itself changes: they turn, or are somewhere else on the route.
    fn turned(&mut self) {
        self.turns += 1;
        self.forgive();
    }

    fn leaves_the_route(&mut self) {
        self.past = self.along >= 0.9 * self.long() && self.walked >= self.needed();
        self.on_foot = 0.0;
        self.cut = true;
    }

    /// The phone says `spot`, give or take.
    fn position(&mut self, spot: Spot) {
        let after_s = self.seconds - self.seen.1;
        let kept = if self.noise.tau > 0.0 {
            (-after_s / self.noise.tau).exp()
        } else {
            0.0
        };
        let new = (1.0 - kept * kept).sqrt() * self.noise.sigma;
        self.error = (
            kept * self.error.0 + new * self.random.normal(),
            kept * self.error.1 + new * self.random.normal(),
        );
        let mut spot = (spot.0 + self.error.0, spot.1 + self.error.1);
        if self.noise.jitter > 0.0 {
            spot.0 += self.noise.jitter * self.random.normal();
            spot.1 += self.noise.jitter * self.random.normal();
        }
        let forgiven = self.ground < self.forgiven.0 && self.seconds < self.forgiven.1;
        self.fixes.push(Fix {
            spot,
            moved: self.ground - self.seen.0,
            after_s,
            left: (self.on_it && !forgiven).then(|| self.long() - self.along),
            may_arrive: self.arrived,
            turns: self.turns,
        });
        self.seen = (self.ground, self.seconds);
        self.since = 0.0;
    }

    /// `metres` of ground on foot, with a position every [`Walker::every`]; `step` is told how far of it they are and
    /// the last step.
    fn pace(&mut self, metres: f64, mut step: impl FnMut(&mut Self, f64, f64)) {
        let mut done = 0.0;
        while metres - done > 1e-6 {
            let next = (self.every - self.since).max(0.5).min(metres - done);
            done += next;
            self.ground += next;
            self.seconds += next / WALK_M_A_S;
            self.since += next;
            step(self, done, next);
            self.reckon();
            if self.since >= self.every - 1e-6 {
                self.position(self.here);
            }
        }
    }

    /// Straight to a spot, off the route or not. With `asked` what is left stays the truth of where they left it.
    fn across(&mut self, to: Spot, asked: bool) {
        let from = self.here;
        let metres = far(from, to);
        self.on_it = asked;
        self.pace(metres, |walker, done, _| {
            let share = done / metres;
            walker.here = (from.0 + share * (to.0 - from.0), from.1 + share * (to.1 - from.1));
        });
        self.here = to;
    }

    /// The same as a way of their own: a short cut, the way to or from the route.
    fn astir(&mut self, to: Spot) {
        self.did.push(format!("across to {to:.0?}"));
        self.leaves_the_route();
        self.across(to, false);
    }

    /// They are on the route here, having come by a way of their own.
    fn is_at(&mut self, along: f64) {
        self.along = along;
        self.on_it = true;
        self.turned();
        self.reckon();
    }

    /// Along the route from `from` to `to`, forwards or backwards.
    fn along(&mut self, from: f64, to: f64) {
        self.did.push(format!("along {from:.0} -> {to:.0}"));
        let there = self.shape.line.at(from);
        let forwards = to >= from;
        if self.fixes.is_empty() && self.ground == 0.0 {
            (self.here, self.along) = (there, from);
            self.on_it = true;
            self.position(there);
        }
        let apart = far(self.here, there);
        if apart > SAME_PLACE_M {
            self.leaves_the_route();
        }
        if apart > 0.1 {
            self.across(there, false);
        }
        if (from - self.along).abs() > 1.0 || forwards != self.forwards {
            self.turned();
        }
        (self.along, self.on_it, self.forwards) = (from, true, forwards);
        // The walk is cut where the line itself does something: a turn, or a break, which is walked straight across with what
        // is left as it was at its edge.
        let line = &self.shape.line;
        let passed = |at: f64| {
            if forwards {
                at > from && at <= to
            } else {
                at >= to && at < from
            }
        };
        let breaks = line.breaks.iter();
        let breaks = breaks.map(|&i| (line.along[i], Some(line.corners[if forwards { i } else { i - 1 }])));
        let turns = self.shape.turns.iter().map(|&at| (at, None));
        let mut events: Vec<(f64, Option<Spot>)> = breaks.chain(turns).filter(|(at, _)| passed(*at)).collect();
        events.sort_by(|a, b| {
            if forwards {
                a.0.total_cmp(&b.0)
            } else {
                b.0.total_cmp(&a.0)
            }
        });
        let mut start = from;
        for (at, beyond) in events {
            self.stretch(start, at);
            match beyond {
                Some(beyond) => {
                    self.across(beyond, true);
                    self.forgive();
                }
                None => self.turned(),
            }
            start = at;
        }
        self.stretch(start, to);
    }

    /// Along one piece of the line.
    fn stretch(&mut self, from: f64, to: f64) {
        let metres = (to - from).abs();
        let sign = if to >= from { 1.0 } else { -1.0 };
        let long = self.long();
        self.pace(metres, |walker, done, step| {
            walker.along = from + sign * done;
            walker.here = walker.shape.line.at(walker.along);
            if sign > 0.0 {
                walker.walked += step;
                walker.on_foot += step;
                if walker.arrived && long - walker.along > WITHIN_M {
                    walker.gone_on += step;
                    walker.arrived = walker.gone_on < FORGIVEN_M + SLACK_M + walker.every;
                }
            }
        });
        self.along = to;
    }

    /// Along the route with no position seen of it.
    fn unseen_along(&mut self, to: f64) {
        self.did.push(format!("unseen along {:.0} -> {to:.0}", self.along));
        let metres = (to - self.along).abs();
        self.ground += metres;
        self.seconds += metres / WALK_M_A_S;
        self.on_foot += (to - self.along).max(0.0);
        (self.here, self.along, self.since) = (self.shape.line.at(to), to, 0.0);
        self.turned();
    }

    fn unseen_to(&mut self, spot: Spot) {
        self.did.push(format!("unseen to {spot:.0?}"));
        self.leaves_the_route();
        let metres = far(self.here, spot);
        self.ground += metres;
        self.seconds += metres / WALK_M_A_S;
        (self.here, self.on_it, self.since) = (spot, false, 0.0);
    }

    /// One position that is wrong.
    fn astray(&mut self, spot: Spot) {
        self.did.push(format!("one position at {spot:.0?}"));
        self.seconds += 1.0;
        self.forgive();
        self.position(spot);
    }

    /// Staying where they are for so many seconds, with a position every so many.
    fn rest(&mut self, seconds: f64, every_s: f64) {
        self.did
            .push(format!("rest {seconds:.0} s, a position every {every_s:.0} s"));
        for _ in 0..(seconds / every_s).round().max(1.0) as usize {
            self.seconds += every_s;
            self.reckon();
            self.position(self.here);
        }
    }

    fn drive(&mut self, to: Spot) {
        self.did.push(format!("drive to {to:.0?}"));
        self.leaves_the_route();
        self.on_it = false;
        let from = self.here;
        let steps = (far(from, to) / (2.0 * CAR_M_A_S)).ceil().max(1.0);
        for step in 1..=steps as usize {
            let share = step as f64 / steps;
            self.here = (from.0 + share * (to.0 - from.0), from.1 + share * (to.1 - from.1));
            self.ground += far(from, to) / steps;
            self.seconds += 2.0;
            self.position(self.here);
        }
    }

    /// From the car of an out-and-back recorded late up to where the line begins, over ground that is its last.
    fn walk_up(&mut self) {
        let (long, late) = (self.long(), self.shape.late());
        self.did
            .push(format!("from the car {late:.0} m up to the start of the line"));
        self.leaves_the_route();
        self.on_it = false;
        self.pace(late, |walker, done, _| walker.here = walker.shape.line.at(long - done));
        self.is_at(0.0);
    }

    /// They have walked to the end of their walk, and stand there. Being told is owed to who walked there, not to who drove,
    /// and only where the positions can show a walk: with fewer than three to the route's length they cannot.
    fn came_to_the_end(&mut self) {
        let by_foot = !self.cut || self.past || self.on_foot >= 50.0 + 2.0 * self.every;
        let seen = 3.0 * self.every <= self.long();
        if self.at_the_end() && self.walked >= self.needed() + SLACK_M && by_foot && seen {
            self.came_at = Some(self.fixes.len());
        }
    }
}

/// What came of walks.
#[derive(Clone, Copy, Default)]
struct Came {
    walks: u64,
    false_arrivals: u64,
    stuck: u64,
    missed: u64,
    /// Walks that had to be told, ground and seconds at rest asked about.
    had_to: u64,
    ground: f64,
    rest_s: f64,
    /// Of them with what is left wrong.
    wrong_ground: f64,
    wrong_rest_s: f64,
    flips: u64,
}

impl Came {
    fn add(&mut self, other: &Came) {
        self.walks += other.walks;
        self.false_arrivals += other.false_arrivals;
        self.stuck += other.stuck;
        self.missed += other.missed;
        self.had_to += other.had_to;
        self.ground += other.ground;
        self.rest_s += other.rest_s;
        self.wrong_ground += other.wrong_ground;
        self.wrong_rest_s += other.wrong_rest_s;
        self.flips += other.flips;
    }
}

/// What came of one walk, and what else is asked of a walk that is named.
struct Judged {
    came: Came,
    /// The first wrong answer that lasted, if one did: the position it lasted to.
    lasted: Option<usize>,
    /// "Arrived" was ever said, and stood with the last position.
    said: bool,
    stands: bool,
}

/// Asks the follower about every position of a walk and holds the answers against what was true.
fn judge(walker: &Walker, mut each: impl FnMut(usize, &Fix, &Status)) -> Judged {
    let mut follower = Follower::new(walker.shape.route.clone());
    let mut came = Came {
        walks: 1,
        had_to: u64::from(walker.came_at.is_some()),
        ..Came::default()
    };
    // Told in time is told in the stretch of positions that "arrived" is true of, up to and after the coming.
    let due = walker.came_at.map(|at| {
        let mut from = at.min(walker.fixes.len() - 1);
        while from > 0 && walker.fixes[from - 1].may_arrive {
            from -= 1;
        }
        from
    });
    let (mut told, mut was_false, mut fell, mut said, mut stands) = (false, false, false, false, false);
    let (mut lasted, mut run_m, mut run_s) = (None, 0.0, 0.0);
    let mut jumped: Option<(bool, u32)> = None;
    let mut left_before = None;
    for (i, fix) in walker.fixes.iter().enumerate() {
        let (lat, lon) = degrees(fix.spot);
        let status = follower.fix(lat, lon);
        each(i, fix, &status);
        assert_eq!(
            status.just_arrived,
            status.arrived && !stands,
            "`just_arrived` is the position with which `arrived` comes up"
        );
        stands = status.arrived;
        said |= status.arrived;
        was_false |= status.arrived && !fix.may_arrive;
        fell |= was_false && !status.arrived;
        told |= status.arrived && fix.may_arrive && due.is_some_and(|from| i >= from);

        // Whoever has arrived and is told so sees no metres.
        match fix.left.filter(|_| !(fix.may_arrive && status.arrived)) {
            Some(left) => {
                let wrong = (status.left_m - left).abs() > WITHIN_M;
                let at_rest = fix.moved < 0.5;
                let (metres, seconds) = if at_rest { (0.0, fix.after_s) } else { (fix.moved, 0.0) };
                came.ground += metres;
                came.rest_s += seconds;
                if wrong {
                    came.wrong_ground += metres;
                    came.wrong_rest_s += seconds;
                    run_m += metres;
                    run_s += seconds;
                    if lasted.is_none() && (run_m > LASTING_M.max(1.1 * walker.every) || run_s > LASTING_S) {
                        lasted = Some(i);
                    }
                } else {
                    (run_m, run_s) = (0.0, 0.0);
                }
            }
            None => (run_m, run_s) = (0.0, 0.0),
        }

        if let Some(before) = left_before {
            let change: f64 = status.left_m - before;
            if change.abs() > WITHIN_M + fix.moved {
                let up = change > 0.0;
                came.flips += u64::from(jumped.is_some_and(|(was_up, turns)| was_up != up && turns == fix.turns));
                jumped = Some((up, fix.turns));
            }
        }
        left_before = Some(status.left_m);
    }
    came.false_arrivals = u64::from(was_false);
    came.stuck = u64::from(was_false && !fell);
    came.missed = u64::from(due.is_some() && !told);
    Judged {
        came,
        lasted,
        said,
        stands,
    }
}

/// A walk of a route that somebody thought of has nothing wrong with it; `arrives` says whether it comes to the end.
fn holds(walker: &Walker, arrives: bool) -> Result<(), String> {
    let judged = judge(walker, |_, _, _| {});
    let mut wrong = Vec::new();
    if judged.came.false_arrivals > 0 {
        wrong.push("told arrived when it was not so".to_string());
    }
    if arrives && (judged.came.missed > 0 || !judged.stands) {
        wrong.push("not told arrived".to_string());
    }
    if !arrives && judged.said {
        wrong.push("told arrived".to_string());
    }
    if let Some(at) = judged.lasted {
        wrong.push(format!(
            "what is left stays wrong (to position {at} of {}; {:.0} m, {:.0} s in all)",
            walker.fixes.len(),
            judged.came.wrong_ground,
            judged.came.wrong_rest_s
        ));
    }
    if wrong.is_empty() {
        Ok(())
    } else {
        Err(wrong.join(", "))
    }
}

/// A piece of a walk somebody thought of.
#[derive(Clone, Debug)]
enum Part {
    /// Along the line from here to there, in metres along it: forwards, or back over what was walked.
    Along(f64, f64),
    /// Across country to a spot.
    To(Spot),
    /// So many positions on the spot, a second apart.
    Rest(usize),
    /// One position that is wrong.
    Astray(Spot),
}
use Part::{Along, Astray, Rest, To};

struct Walk {
    name: String,
    line: Line,
    parts: Vec<Part>,
    /// Whether it comes to the end: then it has to be told, else it never is.
    arrives: bool,
    /// Metres between two positions, or a stroll, a brisk one and a phone that is seldom asked in turn.
    every: Option<f64>,
}

/// A path that winds a little, some `long` metres of it, with a corner every 20 m.
fn path(long: f64) -> Line {
    let mut corners = vec![(0.0, 0.0)];
    let (mut north, mut east) = (0.0, 0.0);
    for i in 0..(long / 20.0).round() as usize {
        let towards = 0.7 * (i as f64 / 9.0).sin() + 0.4 * (i as f64 / 3.7).cos();
        north += 20.0 * towards.cos();
        east += 20.0 * towards.sin();
        corners.push((north, east));
    }
    Line::new(corners)
}

/// A path as real ones wind: a corner every 10 to 40 m, turned by up to 60 degrees, and on the whole northwards.
fn winding(long: f64) -> Line {
    let mut random = Random(5);
    let mut corners = vec![(0.0, 0.0)];
    let (mut metres, mut towards) = (0.0, 0.0_f64);
    while metres < long {
        let step = random.between(10.0, 40.0);
        let turn = random.between(-60.0, 60.0).to_radians();
        towards = (towards + turn).clamp(-100_f64.to_radians(), 100_f64.to_radians());
        corners.push(off(corners[corners.len() - 1], step, towards));
        metres += step;
    }
    Line::new(corners)
}

/// A square round of `side` metres from `(0, 0)`: north first, and to the east or (a negative one) the west.
fn square(side: f64, east: f64) -> Vec<Spot> {
    let across = side * east;
    vec![(0.0, 0.0), (side, 0.0), (side, across), (0.0, across), (0.0, 0.0)]
}

/// Rounds of so many sides from one place.
fn rounds(corners: &[Vec<Spot>]) -> Line {
    let all = corners.iter().flat_map(|round| round.iter().skip(1).copied());
    Line::new(std::iter::once((0.0, 0.0)).chain(all).collect())
}

/// A round of 3,000 m to the north-west and then one of `second` metres to the south-east.
fn eight(second: f64) -> Line {
    let south = square(second / 4.0, 1.0).into_iter().map(|(n, e)| (-n, e)).collect();
    rounds(&[square(750.0, -1.0), south])
}

/// A figure of eight whose two middle ways cross at 30 degrees: both going east, or (`against`) one east and one west.
fn crossing(long: f64, against: bool) -> Line {
    let (s, c) = 15_f64.to_radians().sin_cos();
    let arm = long / (4.0 * (1.0 + if against { s } else { c }));
    let [ne, se, nw, sw] = [(s, c), (-s, c), (s, -c), (-s, -c)].map(|(n, e)| (n * arm, e * arm));
    Line::new(if against {
        vec![sw, ne, se, nw, sw]
    } else {
        vec![sw, ne, nw, se, sw]
    })
}

/// A round of three ways, with so many degrees between the first and the last at its start.
fn pointed(degrees_between: f64, long: f64) -> Line {
    let between = degrees_between.to_radians();
    let arm = long / (2.0 + 2.0 * (between / 2.0).sin());
    Line::new(vec![(0.0, 0.0), (arm, 0.0), off((0.0, 0.0), arm, between), (0.0, 0.0)])
}

fn laps(times: usize, side: f64) -> Line {
    rounds(&vec![square(side, 1.0); times])
}

/// A stick of 400 m with a round of 1,200 m at its end.
fn lollipop() -> Line {
    let mut corners = vec![(0.0, 0.0)];
    corners.extend(square(300.0, 1.0).into_iter().map(|(n, e)| (n + 400.0, e)));
    corners.push((0.0, 0.0));
    Line::new(corners)
}

/// Ten hairpins, 200 m long and so far apart, up a slope.
fn hairpins(apart: f64) -> Line {
    let mut corners = Vec::new();
    for bend in 0..10 {
        let (near, end) = if bend % 2 == 0 { (0.0, 200.0) } else { (200.0, 0.0) };
        corners.extend([(apart * f64::from(bend), near), (apart * f64::from(bend), end)]);
    }
    Line::new(corners)
}

/// Switchbacks 20 m apart that begin at the start, and then the corners after them.
fn switchbacks(then: &[Spot]) -> Line {
    let mut corners = vec![
        (0.0, 0.0),
        (0.0, 80.0),
        (20.0, 80.0),
        (20.0, 0.0),
        (40.0, 0.0),
        (40.0, 80.0),
    ];
    corners.extend_from_slice(then);
    Line::new(corners)
}

/// The way out, and the way back as a watch records it: it wanders up to 10 m to either side of the way out.
fn as_recorded(long: f64) -> Line {
    let out = path(long).corners;
    let back = out.iter().rev().enumerate().skip(1);
    let back = back.map(|(i, (n, e))| (*n, e + 10.0 * (i as f64 / 7.0).sin()));
    Line::new(out.iter().copied().chain(back).collect())
}

/// An out-and-back of `out` metres whose recording began so far up the path, and ends at the car.
fn recorded_late(name: &'static str, out: f64, late: f64) -> Shape {
    let way = path(out);
    let mut corners = vec![way.at(late)];
    let after = way
        .corners
        .iter()
        .zip(&way.along)
        .filter(|(_, along)| **along > late + 1.0);
    corners.extend(after.map(|(corner, _)| *corner));
    corners.extend(way.corners.iter().rev().skip(1));
    let shared = way.long() - late;
    Shape::new(name, Line::new(corners)).retraced([0.0, shared, shared, 2.0 * shared])
}

fn there_and_back(name: &'static str, way: Line) -> Shape {
    let turn = way.long();
    Shape::new(name, way.and_back()).retraced([0.0, turn, turn, 2.0 * turn])
}

/// The routes walks are made up on.
fn shapes() -> Vec<Shape> {
    let last_bend = [
        (0.0, 0.0),
        (4_000.0, 0.0),
        (4_000.0, 150.0),
        (4_040.0, 150.0),
        (4_040.0, 0.0),
    ];
    let mut to_a_view = square(500.0, 1.0);
    to_a_view.splice(2..2, [(500.0, 250.0), (800.0, 250.0), (500.0, 250.0)]);
    let beside = Line::new(vec![(0.0, 0.0), (1_500.0, 0.0), (1_500.0, 45.0), (0.0, 45.0)]);
    let recorded = as_recorded(2_000.0);
    let (out, both) = (path(2_000.0).long(), recorded.long());

    let long_way = path(3_000.0);
    let piece = |from: f64, to: f64| {
        let between = long_way.corners.iter().zip(&long_way.along);
        let between = between.filter(|(_, along)| **along > from && **along < to);
        let mut corners = vec![long_way.at(from)];
        corners.extend(between.map(|(corner, _)| *corner));
        corners.push(long_way.at(to));
        corners
    };
    let broken = Line::in_pieces(vec![
        piece(0.0, 900.0),
        piece(1_150.0, 2_000.0),
        piece(2_300.0, 3_000.0),
    ]);
    let broken_loop = Line::in_pieces(vec![
        vec![(0.0, 0.0), (500.0, 0.0), (500.0, 300.0)],
        vec![(500.0, 450.0), (500.0, 500.0), (0.0, 500.0), (0.0, 0.0)],
    ]);

    vec![
        there_and_back("600 m out and back", path(600.0)),
        there_and_back("2000 m out and back", path(2_000.0)),
        there_and_back("5000 m out and back", path(5_000.0)),
        Shape::new("2000 m out and back as recorded", recorded).retraced([0.0, out, out, both]),
        Shape::new("3000 m one way", path(3_000.0)),
        Shape::new("back 45 m beside the way out", beside),
        Shape::new("a bend just before the end", Line::new(last_bend.to_vec())),
        Shape::new("a loop of 2000 m", Line::new(square(500.0, 1.0))),
        Shape::new("a loop of 5000 m", Line::new(square(1_250.0, 1.0))),
        Shape::new("a figure of eight, 3000 m and 250 m", eight(250.0)),
        Shape::new("a figure of eight, 3000 m and 1500 m", eight(1_500.0)),
        Shape::new("a lollipop", lollipop()).retraced([0.0, 400.0, 1_600.0, 2_000.0]),
        Shape::new("a loop of 2000 m with 300 m to a view", Line::new(to_a_view))
            .retraced([750.0, 1_050.0, 1_050.0, 1_350.0]),
        Shape::new("a loop of 400 m", laps(1, 100.0)),
        there_and_back("300 m out and back", path(300.0)),
        Shape::new("hairpins 25 m apart", hairpins(25.0)),
        Shape::new("hairpins 40 m apart", hairpins(40.0)),
        Shape::new("two laps of 2000 m", laps(2, 500.0)),
        Shape::new("ten laps of 400 m", laps(10, 100.0)),
        Shape::new("a loop of 5000 m, 30 degrees at the start", pointed(30.0, 5_000.0)),
        Shape::new("a loop of 2000 m, 50 degrees at the start", pointed(50.0, 2_000.0)),
        Shape::new("a loop of 300 m, 70 degrees at the start", pointed(70.0, 300.0)),
        Shape::new("a loop of 1000 m, 110 degrees at the start", pointed(110.0, 1_000.0)),
        recorded_late("1000 m out and back, recorded 60 m late", 1_000.0, 60.0),
        recorded_late("2000 m out and back, recorded 120 m late", 2_000.0, 120.0),
        Shape::new(
            "a loop with switchbacks at the start",
            switchbacks(&[(400.0, 80.0), (400.0, -200.0), (0.0, -200.0), (0.0, 0.0)]),
        ),
        Shape::new("one way with switchbacks at the start", switchbacks(&[(800.0, 80.0)])),
        there_and_back("1000 m winding, out and back", winding(1_000.0)),
        Shape::new("3000 m winding, one way", winding(3_000.0)),
        Shape::new("a crossing at 30 degrees", crossing(2_000.0, false)),
        Shape::new("a crossing at 30 degrees, against", crossing(1_500.0, true)),
        Shape::new("3000 m one way with two breaks", broken),
        Shape::new("a loop of 2000 m with a break", broken_loop),
        Shape::new("80 m one way", path(80.0)),
        there_and_back("160 m out and back", path(80.0)),
        Shape::new("a loop of 240 m", laps(1, 60.0)),
    ]
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Profile {
    Plain,
    Joined,
    Sparse,
    OneEvent,
    ManyEvents,
    Rest,
}

/// Plain: from the start, positions 5 to 40 m apart. Joined: the same from somewhere on the way. Sparse: from the start, 40 to
/// 300 m apart. Then one thing that happens, three to five, and a rest of 5 to 60 minutes; a quarter of these with sparse
/// positions. Some walks of each are given up and left for home, and on an out-and-back some are turned early.
const PROFILES: [(Profile, &str); 6] = [
    (Profile::Plain, "plain"),
    (Profile::Joined, "joined"),
    (Profile::Sparse, "sparse"),
    (Profile::OneEvent, "one"),
    (Profile::ManyEvents, "many"),
    (Profile::Rest, "rest"),
];

#[derive(Clone, Copy, Debug, PartialEq)]
enum Event {
    /// One position that is wrong, anywhere on the route or near it.
    Wrong,
    TwoWrong,
    /// One position 35 to 50 m off, along the line or beside it.
    Nudge,
    /// 40 to 200 m to the side and back.
    Detour,
    /// 100 m to 1 km with no position: walked on, cut straight across unseen, or cut across and seen.
    UnseenOn,
    UnseenAcross,
    CutAcross,
    /// From the first third back to the start for something, and out again.
    ToStart,
    /// Back a way, over a crossing where there is one, and on again.
    Back,
    /// 5 to 60 minutes, on the path or 60 m beside it.
    Rest,
    /// Ten minutes at the start before leaving.
    Stand,
    /// A drive past the start or the end before the walk.
    Drive,
    WrongWay,
    PassEnd,
    GoHome,
}

const EVENTS: [Event; 15] = [
    Event::Wrong,
    Event::TwoWrong,
    Event::Nudge,
    Event::Detour,
    Event::UnseenOn,
    Event::UnseenAcross,
    Event::CutAcross,
    Event::ToStart,
    Event::Back,
    Event::Rest,
    Event::Stand,
    Event::Drive,
    Event::WrongWay,
    Event::PassEnd,
    Event::GoHome,
];

/// Every walk is made from its route, its profile and its number alone, so that it is the same walk whatever the rule says.
fn seed_of(shape: &Shape, profile: Profile, number: u64) -> u64 {
    let name = shape.name.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3)
    });
    Random(name ^ ((profile as u64) << 56) ^ number).even().to_bits()
}

fn made_up(shape: &Shape, profile: Profile, number: u64) -> Walker<'_> {
    let seed = seed_of(shape, profile, number);
    let mut random = Random(seed);
    let line = &shape.line;
    let long = line.long();

    let mut events = Vec::new();
    let is_loop = line.closed() && shape.retraced.is_none();
    let many = match profile {
        Profile::OneEvent => 1,
        Profile::ManyEvents => random.one_of(&[3, 4, 5]),
        _ => 0,
    };
    while events.len() < many {
        let event = random.one_of(&EVENTS);
        let fits = event != Event::WrongWay || (is_loop && many == 1);
        if fits && !events.contains(&event) {
            events.push(event);
        }
    }
    if profile == Profile::Rest {
        events.push(Event::Rest);
    }

    let sparse = profile == Profile::Sparse || (many > 0 || profile == Profile::Rest) && random.even() < 0.25;
    let every = if sparse {
        40.0 * 7.5_f64.powf(random.even())
    } else {
        5.0 * 8_f64.powf(random.even())
    };
    let noise = if random.even() < 0.5 {
        Noise {
            sigma: random.one_of(&[0.0, 3.0, 5.0, 10.0]),
            ..NO_NOISE
        }
    } else {
        Noise {
            sigma: random.between(5.0, 15.0) / 2_f64.sqrt(),
            tau: random.between(60.0, 300.0),
            jitter: 1.0,
        }
    };
    let mut walker = Walker::new(shape, every, noise, seed);

    // What they walk of the route.
    let joined = (profile == Profile::Joined).then(|| random.between(0.0, 0.8 * long));
    let join = joined.unwrap_or(0.0);
    let wrong_way = events.contains(&Event::WrongWay);
    let after = events
        .iter()
        .any(|event| matches!(event, Event::PassEnd | Event::GoHome));
    let given_up = !after && !wrong_way && random.even() < 0.15;
    let leave = if given_up {
        random.between(join + 0.05 * long, long).min(long)
    } else {
        long
    };
    let mut spans = vec![(join, long)];
    if let Some(turn) = shape.turn()
        && random.even() < 0.4
    {
        let short = random.one_of(&[60.0, 0.5 * turn]) * random.even();
        if join < turn - short {
            let back = shape.back(turn - short, 1.0)[0].0;
            spans = vec![(join, turn - short), (back, long)];
        }
    }
    // Given up: so much of the way and no more.
    let mut room = leave - join;
    spans.retain_mut(|(from, to)| {
        let take = (*to - *from).min(room);
        *to = *from + take;
        room -= take;
        take > 1.0
    });

    // Before the walk.
    let start = line.at(0.0);
    let late = shape.late() > 0.0 && joined.is_none();
    if late {
        (walker.here, walker.on_it) = (line.end(), false);
    }
    if events.contains(&Event::Drive) {
        let past = random.one_of(&[start, line.end()]);
        let road = random.between(0.0, TAU);
        let past = off(past, random.between(0.0, 20.0), road + FRAC_PI_2);
        (walker.here, walker.on_it) = (off(past, -300.0, road), false);
        walker.drive(off(past, 300.0, road));
        let stop = if late { line.end() } else { start };
        walker.unseen_to(line.away_from(stop, 100.0, random.between(0.0, TAU)));
        walker.astir(stop);
        walker.on_it = !late;
    }
    if events.contains(&Event::Stand) {
        walker.rest(600.0, 5.0);
    }
    if let Some(join) = joined {
        walker.here = line.away_from(line.at(join), 150.0, random.between(0.0, TAU));
        walker.on_it = false;
        walker.astir(line.at(join));
        walker.is_at(join);
    } else if late {
        walker.walk_up();
    }

    if wrong_way {
        walker.along(long, 0.0);
        walker.rest(60.0, 2.0);
        return walker;
    }

    // Where on the way each thing happens, in metres of the walk.
    let walk_m: f64 = spans.iter().map(|(from, to)| to - from).sum();
    let offset = |along: f64| {
        let mut before = 0.0;
        for (from, to) in &spans {
            if (*from..=*to).contains(&along) {
                return Some(before + along - from);
            }
            before += to - from;
        }
        None
    };
    let turns_at = (spans.len() > 1).then(|| spans[0].1 - spans[0].0);
    let mut mid = Vec::new();
    for &event in &events {
        let at = match event {
            Event::Stand | Event::Drive | Event::WrongWay | Event::PassEnd | Event::GoHome => continue,
            Event::ToStart => offset(random.between(10.0_f64.min(long / 4.0), (long / 3.0).min(spans[0].1))),
            Event::Back if !shape.crossings.is_empty() => {
                let crossing = random.one_of(&shape.crossings);
                offset(crossing + random.between(30.0, 200.0))
            }
            Event::Detour | Event::Rest if turns_at.is_some() && random.even() < 0.25 => turns_at,
            _ => None,
        };
        // Where an event has no place of its own on this walk it happens anywhere on it.
        mid.push((at.unwrap_or_else(|| random.between(0.0, walk_m)), event));
    }
    mid.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut mid = mid.into_iter().peekable();

    let mut gone = 0.0;
    for &(mut from, to) in &spans {
        while from < to - 1e-6 {
            let next = mid.peek().map_or(f64::INFINITY, |event| event.0);
            let stop = (from + (next - gone).max(0.0)).min(to);
            if stop > from {
                walker.along(from, stop);
                gone += stop - from;
                from = stop;
            }
            let Some((_, event)) = mid.next_if(|event| event.0 <= gone + 1e-6) else {
                continue;
            };
            walker.did.push(format!("{event:?} at {from:.0}"));
            let gap = random.between(100.0, 1_000.0).min(to - from);
            let towards = random.between(0.0, TAU);
            match event {
                Event::Wrong | Event::TwoWrong => {
                    let anywhere = line.at(random.even() * long);
                    let beside = random.one_of(&[0.0, 300.0]) * random.even();
                    let wrong = off(anywhere, beside, towards);
                    walker.astray(wrong);
                    if event == Event::TwoWrong {
                        walker.astray((wrong.0 + 7.0, wrong.1 + 5.0));
                    }
                }
                Event::Nudge => {
                    let metres = random.between(35.0, 50.0);
                    let side = random.one_of(&[-1.0, 1.0]);
                    let spot = if random.even() < 0.5 {
                        line.at(from + side * metres)
                    } else {
                        off(walker.here, side * metres, line.heading(from) + FRAC_PI_2)
                    };
                    walker.astray(spot);
                }
                Event::Detour => {
                    let path = walker.here;
                    // To a side, the clearer one: straight on along the path is no detour.
                    let metres = random.between(40.0, 200.0);
                    let slant = line.heading(from) + random.between(-0.5, 0.5);
                    let sides = [
                        off(path, metres, slant + FRAC_PI_2),
                        off(path, metres, slant - FRAC_PI_2),
                    ];
                    let clearer = usize::from(line.away(sides[1]) > line.away(sides[0]));
                    walker.across(sides[clearer], true);
                    walker.across(path, true);
                    walker.forgive();
                }
                Event::Rest => {
                    let (path, seconds) = (walker.here, random.between(300.0, 3_600.0));
                    let beside = random.even() < 0.5;
                    if beside {
                        let side = random.one_of(&[-1.0, 1.0]);
                        walker.across(off(path, side * 60.0, line.heading(from) + FRAC_PI_2), true);
                    }
                    walker.rest(seconds, random.between(2.0, 8.0));
                    if beside {
                        walker.across(path, true);
                        walker.forgive();
                    }
                }
                Event::UnseenOn => walker.unseen_along(from + gap),
                // Where the line runs straight that way is the line, and they walk it.
                Event::UnseenAcross if line.straight(from, from + gap) => walker.unseen_along(from + gap),
                Event::UnseenAcross => {
                    walker.unseen_to(line.at(from + gap));
                    walker.is_at(from + gap);
                }
                Event::CutAcross if line.straight(from, from + gap) => walker.along(from, from + gap),
                Event::CutAcross => {
                    walker.astir(line.at(from + gap));
                    walker.is_at(from + gap);
                }
                Event::ToStart => {
                    for (a, b) in shape.back(from, from) {
                        walker.along(a, b);
                    }
                    walker.rest(random.between(20.0, 120.0), 5.0);
                    walker.along(0.0, from);
                }
                Event::Back => {
                    let crossed = shape.crossings.iter().copied().filter(|at| *at < from);
                    let crossed =
                        crossed.fold(None, |last: Option<f64>, at| Some(last.map_or(at, |last| last.max(at))));
                    let metres = match crossed {
                        Some(at) => from - at + random.between(50.0, 200.0),
                        None => random.between(50.0, 400.0),
                    }
                    .min(from);
                    for (a, b) in shape.back(from, metres) {
                        walker.along(a, b);
                    }
                    walker.along(from - metres, from);
                }
                Event::Stand | Event::Drive | Event::WrongWay | Event::PassEnd | Event::GoHome => unreachable!(),
            }
            if matches!(event, Event::UnseenOn | Event::UnseenAcross | Event::CutAcross) {
                from += gap;
                gone += gap;
            }
        }
    }

    // After it.
    if given_up {
        walker.astir(line.away_from(walker.here, 300.0, random.between(0.0, TAU)));
        return walker;
    }
    walker.came_to_the_end();
    walker.rest(60.0, 2.0);
    if events.contains(&Event::PassEnd) {
        if line.closed() && random.even() < 0.5 {
            walker.along(0.0, random.between(150.0, 500.0).min(long));
        } else {
            let (metres, on) = (random.between(100.0, 300.0), line.heading(long - 3.0));
            // Straight on past the end of a line that goes somewhere, and clear of one that comes round.
            walker.astir(if line.closed() {
                line.away_from(walker.here, metres, on)
            } else {
                off(walker.here, metres, on)
            });
        }
        walker.rest(30.0, 5.0);
    }
    if events.contains(&Event::GoHome) {
        let towards = random.between(0.0, TAU);
        match random.one_of(&[0, 1, 2]) {
            // Back the way they came, where that is not the way out again.
            0 if shape.retraced.is_none() && !events.contains(&Event::PassEnd) => {
                walker.along(long, long - random.between(100.0, 400.0).min(long))
            }
            1 => {
                walker.astir(line.away_from(walker.here, 40.0, towards));
                walker.drive(line.away_from(walker.here, 800.0, towards));
            }
            _ => walker.astir(line.away_from(walker.here, 300.0, towards)),
        }
        walker.rest(30.0, 5.0);
    }
    walker
}

/// What may go wrong: of the walks the share with a false arrival, with one that never falls, and of those that had to
/// be told the share never told; of the ground and of the rest asked about the share with what is left wrong; and flips
/// a walk.
#[derive(Clone, Copy)]
struct Limits {
    false_arrivals: f64,
    stuck: f64,
    missed: f64,
    wrong_ground: f64,
    wrong_rest: f64,
    flips: f64,
}

impl Limits {
    const fn new([false_arrivals, stuck, missed, wrong_ground, wrong_rest, flips]: [f64; 6]) -> Limits {
        Limits {
            false_arrivals,
            stuck,
            missed,
            wrong_ground,
            wrong_rest,
            flips,
        }
    }

    /// The wider of the two, bound by bound.
    fn or(self, other: Limits) -> Limits {
        Limits {
            false_arrivals: self.false_arrivals.max(other.false_arrivals),
            stuck: self.stuck.max(other.stuck),
            missed: self.missed.max(other.missed),
            wrong_ground: self.wrong_ground.max(other.wrong_ground),
            wrong_rest: self.wrong_rest.max(other.wrong_rest),
            flips: self.flips.max(other.flips),
        }
    }
}

// The bounds are not aims. They are what the rule was measured to do on 23 December 2026, over 20,000 walks a route, and about a
// fourth above: they guard against its getting worse. Change the rule, and measure them again.

/// What one or two unlucky walks bring by themselves, allowed beside every share that is not none, in the order of
/// [`Limits`]: two walks of each kind, the metres of one long walk, ten minutes of rest and the flips of a walk that
/// jumps back and forth. With the few walks the suite makes, two a route and profile, one such walk is more than the
/// share; with many this is next to nothing.
const UNLUCKY: [f64; 6] = [2.0, 2.0, 2.0, 5_000.0, 600.0, 40.0];

/// Each profile as a whole, all routes together: about a fourth above what was measured.
fn whole(profile: Profile) -> Limits {
    Limits::new(match profile {
        Profile::Plain => [0.00004, 0.00004, 0.0055, 0.00015, 0.6, 0.0027],
        Profile::Joined => [0.00018, 0.00017, 0.047, 0.059, 0.56, 0.029],
        Profile::Sparse => [0.0, 0.0, 0.016, 0.017, 0.45, 0.001],
        Profile::OneEvent => [0.011, 0.0025, 0.022, 0.024, 0.13, 0.22],
        Profile::ManyEvents => [0.04, 0.0095, 0.059, 0.051, 0.16, 0.86],
        Profile::Rest => [0.0053, 0.0019, 0.02, 0.012, 0.155, 0.4],
    })
}

/// One route in one profile: about a fourth above the highest of any route, which catches one that falls apart while the whole
/// still holds. Where a sixth of the walks came out higher than all of them do (a rest between positions far apart, the flips of
/// a winding one), a fourth above that. A route has wider ones only where its positions cannot tell what is true.
fn limits(route: &str, profile: Profile) -> Limits {
    let any = Limits::new(match profile {
        Profile::Plain => [0.0004, 0.0004, 0.0009, 0.0012, 0.15, 0.022],
        Profile::Joined => [0.0012, 0.0012, 0.008, 0.0027, 0.29, 0.2],
        Profile::Sparse => [0.0, 0.0, 0.057, 0.19, 0.95, 0.0065],
        Profile::OneEvent => [0.03, 0.0038, 0.036, 0.057, 0.45, 0.41],
        Profile::ManyEvents => [0.125, 0.014, 0.13, 0.13, 0.41, 1.5],
        Profile::Rest => [0.0045, 0.0023, 0.029, 0.051, 0.56, 2.3],
    });
    let wider = match route {
        // A route of a few hundred metres is not much longer than the noise: 90 % of 80 m leaves 8.
        "80 m one way"
        | "160 m out and back"
        | "300 m out and back"
        | "a loop of 240 m"
        | "a loop of 400 m"
        | "a loop of 300 m, 70 degrees at the start" => match profile {
            Profile::Plain => [0.00075, 0.00075, 0.17, 0.0019, 1.0, 0.0],
            Profile::Joined => [0.0019, 0.0019, 0.038, 0.0, 0.88, 0.0],
            Profile::Sparse => [0.0, 0.0, 0.45, 0.32, 0.88, 0.0],
            Profile::OneEvent => [0.036, 0.017, 0.15, 0.11, 0.0, 0.0],
            Profile::ManyEvents => [0.0, 0.087, 0.0, 0.25, 0.0, 0.0],
            Profile::Rest => [0.082, 0.027, 0.16, 0.13, 0.0, 0.0],
        },
        // Which lap it is follows from having seen the ones before: not for one who joins on the way or is out of sight
        // for a part of one, and nothing on the way tells them.
        "two laps of 2000 m" | "ten laps of 400 m" => match profile {
            Profile::Plain => [0.0, 0.0, 0.0075, 0.0, 0.0, 0.0],
            Profile::Joined => [0.0, 0.0, 1.0, 1.0, 1.0, 0.0],
            Profile::Sparse => [0.0, 0.0, 0.3, 0.0, 0.0, 0.009],
            Profile::OneEvent => [0.047, 0.0, 0.32, 0.28, 0.0, 0.0],
            Profile::ManyEvents => [0.0, 0.0, 0.73, 0.54, 0.59, 0.0],
            Profile::Rest => [0.0, 0.0, 0.22, 0.099, 0.0, 0.0],
        },
        _ => return any,
    };
    any.or(Limits::new(wider))
}

fn walks_a_route() -> u64 {
    std::env::var("FOLLOW_WALKS").map_or(12, |n| n.parse().expect("a number of walks"))
}

fn threads() -> usize {
    let most = std::thread::available_parallelism().map_or(1, |n| n.get());
    std::env::var("FOLLOW_THREADS")
        .map_or(4, |n| n.parse().expect("a number of threads"))
        .clamp(1, most.min(4))
}

/// Does `of` for every number below `many`, on the threads, and gives the answers in their order.
fn side_by_side<T: Send>(many: usize, of: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let next = AtomicUsize::new(0);
    let mut done: Vec<(usize, T)> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads())
            .map(|_| {
                scope.spawn(|| {
                    let mut done = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        if i >= many {
                            return done;
                        }
                        done.push((i, of(i)));
                    }
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|worker| worker.join().expect("a worker"))
            .collect()
    });
    done.sort_by_key(|(i, _)| *i);
    done.into_iter().map(|(_, answer)| answer).collect()
}

fn cell(came: &Came) -> String {
    let arrivals = format!("{}/{}/{}", came.false_arrivals, came.stuck, came.missed);
    format!(
        "{arrivals:>15} {:>7.1} {:>6.0} {:>5}",
        came.wrong_ground / 1_000.0,
        came.wrong_rest_s / 60.0,
        came.flips
    )
}

#[test]
fn a_walk_made_up_at_random_is_told_right_too() {
    let each = walks_a_route().div_ceil(PROFILES.len() as u64);
    let first = std::env::var("FOLLOW_FROM").map_or(0, |n| n.parse().expect("the number of a walk"));
    let shapes = shapes();
    let show_faults = std::env::var("FOLLOW_SHOW").is_ok_and(|show| show == "faults");
    let cells = side_by_side(shapes.len() * PROFILES.len(), |i| {
        let (shape, (profile, name)) = (&shapes[i / PROFILES.len()], PROFILES[i % PROFILES.len()]);
        let mut came = Came::default();
        // The first walks of the cell with each kind of fault.
        let mut faults: [Vec<u64>; 5] = Default::default();
        for number in first..first + each {
            let judged = judge(&made_up(shape, profile, number), |_, _, _| {});
            came.add(&judged.came);
            let one = &judged.came;
            let found = [
                one.false_arrivals > 0,
                one.stuck > 0,
                one.missed > 0,
                judged.lasted.is_some(),
                one.flips > 0,
            ];
            for (list, found) in faults.iter_mut().zip(found) {
                if found && show_faults && list.len() < 3 {
                    list.push(number);
                }
            }
        }
        let listed = ["false", "stuck", "missed", "wrong", "flips"]
            .iter()
            .zip(&faults)
            .filter(|(_, list)| !list.is_empty())
            .map(|(fault, list)| format!("{fault} {list:?}"))
            .collect::<Vec<_>>();
        let listed = (!listed.is_empty()).then(|| format!("  {}/{name}: {}", shape.name, listed.join(", ")));
        (came, listed)
    });

    println!("{each} walks a route and profile; a cell is false/stuck/missed arrivals, km and minutes wrong, flips");
    print!("{:<44}", "route");
    for (_, name) in PROFILES {
        print!(" | {name:^36}");
    }
    println!();
    let mut columns = [Came::default(); PROFILES.len()];
    for (shape, row) in shapes.iter().zip(cells.chunks(PROFILES.len())) {
        print!("{:<44}", shape.name);
        for (column, (came, _)) in columns.iter_mut().zip(row) {
            column.add(came);
            print!(" | {}", cell(came));
        }
        println!();
    }
    print!("{:<44}", "all");
    for column in &columns {
        print!(" | {}", cell(column));
    }
    println!();
    print!("{:<44}", "of walks to be told / km / minutes asked");
    for column in &columns {
        let asked = format!(
            "{} / {:.0} / {:.0}",
            column.had_to,
            column.ground / 1_000.0,
            column.rest_s / 60.0
        );
        print!(" | {asked:>36}");
    }
    println!();
    for (_, listed) in &cells {
        if let Some(listed) = listed {
            println!("{listed}");
        }
    }

    // Each profile as a whole, and with many walks each cell too.
    let mut broken = Vec::new();
    for (at, (profile, name)) in PROFILES.into_iter().enumerate() {
        let of_profile: Vec<(&str, Came)> = shapes
            .iter()
            .zip(cells.chunks(PROFILES.len()))
            .map(|(shape, row)| (shape.name, row[at].0))
            .collect();
        let mut over = |what: &str, of: &[(&str, Came)], bounds: &dyn Fn(&str) -> Limits| {
            let mut came = Came::default();
            let mut allowed = [0.0; 6];
            for (route, one) in of {
                came.add(one);
                let limits = bounds(route);
                for (allowed, more) in allowed.iter_mut().zip([
                    limits.false_arrivals * one.walks as f64,
                    limits.stuck * one.walks as f64,
                    limits.missed * one.had_to as f64,
                    limits.wrong_ground * one.ground,
                    limits.wrong_rest * one.rest_s,
                    limits.flips * one.walks as f64,
                ]) {
                    *allowed += more;
                }
            }
            let found = [
                came.false_arrivals as f64,
                came.stuck as f64,
                came.missed as f64,
                came.wrong_ground,
                came.wrong_rest_s,
                came.flips as f64,
            ];
            let names = ["false", "stuck", "missed", "metres wrong", "seconds wrong", "flips"];
            for (((found, share), unlucky), measure) in found.into_iter().zip(allowed).zip(UNLUCKY).zip(names) {
                let allowed = if share > 0.0 { share + unlucky } else { 0.0 };
                if found > allowed.ceil() {
                    broken.push(format!(
                        "{what}, {name}: {found:.0} {measure}, {:.0} allowed",
                        allowed.ceil()
                    ));
                }
            }
        };
        over("all routes", &of_profile, &|_| whole(profile));
        if each >= 200 {
            for one in &of_profile {
                over(one.0, std::slice::from_ref(one), &|route| limits(route, profile));
            }
        }
    }
    assert!(broken.is_empty(), "{broken:#?}");
}

/// Writes out the walk that `FOLLOW_SHOW='route/profile/number'` names.
#[test]
fn shows_one_walk_made_up() {
    let Ok(show) = std::env::var("FOLLOW_SHOW") else {
        return;
    };
    if show == "faults" {
        return;
    }
    let mut parts = show.rsplitn(3, '/');
    let number: u64 = parts.next().and_then(|n| n.parse().ok()).expect("route/profile/number");
    let profile = parts.next().expect("route/profile/number");
    let route = parts.next().expect("route/profile/number");
    let shapes = shapes();
    let shape = shapes
        .iter()
        .find(|shape| shape.name == route)
        .expect("a route of `shapes`");
    let profile = PROFILES.iter().find(|one| one.1 == profile).expect("a profile").0;
    let walker = made_up(shape, profile, number);
    println!(
        "{show}: {:.0} m of route, a position every {:.0} m, {:?}",
        shape.line.long(),
        walker.every,
        walker.noise
    );
    walker.did.iter().for_each(|did| println!("  {did}"));
    println!("    n   north    east | left: true    told   off | arrived: may told");
    let judged = judge(&walker, |i, fix, status| {
        let truth = fix.left.map_or("-".to_string(), |left| format!("{left:.0}"));
        let wrong = fix.left.is_some_and(|left| (status.left_m - left).abs() > WITHIN_M);
        println!(
            "{i:>5} {:>7.0} {:>7.0} | {truth:>10} {:>7.0} {:>5.0} | {:>12} {:>4}{}",
            fix.spot.0,
            fix.spot.1,
            status.left_m,
            status.offset_m,
            fix.may_arrive,
            status.arrived,
            if wrong { "  wrong" } else { "" }
        );
    });
    let came = judged.came;
    println!(
        "false {}, stuck {}, missed {}, wrong {:.0} m and {:.0} s, flips {}",
        came.false_arrivals, came.stuck, came.missed, came.wrong_ground, came.wrong_rest_s, came.flips
    );
}

fn walks() -> Vec<Walk> {
    let mut all = Vec::new();
    let mut add = |name: String, line: &Line, parts: Vec<Part>, arrives: bool, every: Option<f64>| {
        all.push(Walk {
            name,
            line: line.clone(),
            parts,
            arrives,
            every,
        });
    };
    for out in [600.0, 2_000.0, 5_000.0] {
        let line = path(out).and_back();
        let turn = line.long() / 2.0;
        for short in [0.0, 1.0, 3.0, 10.0, 25.0, 60.0] {
            let parts = vec![Along(0.0, turn - short), Along(turn + short, 2.0 * turn)];
            add(format!("{out} m out, turned {short} m short"), &line, parts, true, None);
        }
        let parts = vec![Along(0.0, turn - 10.0), Rest(300), Along(turn + 10.0, 2.0 * turn)];
        add(format!("{out} m out, a rest 10 m short"), &line, parts, true, None);
        let parts = vec![Along(0.0, 0.6 * turn), Along(1.4 * turn, 2.0 * turn)];
        add(format!("{out} m out, given up at 60 %"), &line, parts, true, None);
        let parts = vec![
            Along(0.0, turn),
            Along(turn, 1.5 * turn),
            Along(0.5 * turn, 0.8 * turn),
            Along(1.2 * turn, 2.0 * turn),
        ];
        add(format!("{out} m out, back for a glove"), &line, parts, true, None);
    }
    let line = path(5_000.0).and_back();
    let long = line.long();
    add(
        "5000 m out, looked at every 500 m".into(),
        &line,
        vec![Along(0.0, long / 2.0 - 170.0), Along(long / 2.0 + 170.0, long)],
        true,
        Some(500.0),
    );

    let line = as_recorded(2_000.0);
    let (turn, long) = (path(2_000.0).long(), line.long());
    let parts = vec![Along(0.0, turn - 25.0), Along(turn + 25.0, long)];
    add(
        "2000 m out as recorded, turned 25 m short".into(),
        &line,
        parts,
        true,
        None,
    );

    let round = Line::new(square(500.0, 1.0));
    add("a loop".into(), &round, vec![Along(0.0, 2_000.0)], true, None);
    let big = Line::new(square(1_250.0, 1.0));
    add(
        "a loop, looked at every 500 m".into(),
        &big,
        vec![Along(0.0, 5_000.0)],
        true,
        Some(500.0),
    );
    add(
        "a loop, one bad fix at its start".into(),
        &round,
        vec![Along(0.0, 2.0), Astray((30.0, 210.0)), Along(2.0, 2_000.0)],
        true,
        None,
    );
    add(
        "a loop, first seen by another side of it".into(),
        &round,
        vec![Astray((480.0, 250.0)), Along(0.0, 2_000.0)],
        true,
        None,
    );
    add(
        "a loop, come to along its last 100 m".into(),
        &round,
        vec![
            Astray((0.0, 100.0)),
            To((0.0, 100.0)),
            To((0.0, 0.0)),
            Along(0.0, 2_000.0),
        ],
        true,
        None,
    );
    add(
        "a loop, by road from 70 % to its last 200 m".into(),
        &round,
        vec![
            Along(0.0, 1_400.0),
            To((90.0, 410.0)),
            To((90.0, 200.0)),
            To((0.0, 200.0)),
            Along(1_800.0, 2_000.0),
        ],
        true,
        None,
    );
    add(
        "a loop, by road from 70 % to its end".into(),
        &round,
        vec![
            Along(0.0, 1_400.0),
            To((-90.0, 500.0)),
            To((-90.0, -90.0)),
            To((0.0, 0.0)),
        ],
        false,
        None,
    );
    add(
        "a loop walked the wrong way".into(),
        &round,
        vec![Along(2_000.0, 0.0)],
        false,
        None,
    );
    add(
        "a loop, 700 m the wrong way and back".into(),
        &round,
        vec![Along(2_000.0, 1_300.0), Along(1_300.0, 1_900.0), To((0.0, 0.0))],
        false,
        None,
    );
    for second in [250.0, 500.0, 800.0, 900.0, 1_500.0] {
        let line = eight(second);
        let long = line.long();
        add(
            format!("a figure of eight, 3000 m and {second} m"),
            &line,
            vec![Along(0.0, long)],
            true,
            None,
        );
    }
    for side in [20.0, 100.0] {
        let line = laps(10, side);
        let long = line.long();
        add(
            format!("ten laps of {} m", 4.0 * side),
            &line,
            vec![Along(0.0, long)],
            true,
            None,
        );
    }
    let line = lollipop();
    add("a lollipop".into(), &line, vec![Along(0.0, 2_000.0)], true, None);
    let line = hairpins(25.0);
    let long = line.long();
    add("hairpins 25 m apart".into(), &line, vec![Along(0.0, long)], true, None);
    // From half way along the third straight across to the fourth, and again from the seventh to the eighth.
    let straight = |n: f64| 225.0 * n + 100.0;
    let parts = vec![
        Along(0.0, straight(2.0)),
        Along(straight(3.0), straight(6.0)),
        Along(straight(7.0), long),
    ];
    add("hairpins 25 m apart, cut twice".into(), &line, parts, true, None);
    all
}

#[test]
fn a_walk_arrives_once_at_the_end_and_is_told_what_is_left() {
    let many = (walks_a_route() / 100).clamp(20, 200);
    let walks: Vec<(Walk, Shape)> = walks()
        .into_iter()
        .map(|walk| {
            let shape = Shape::new("thought of", walk.line.clone());
            (walk, shape)
        })
        .collect();
    const NOISES: [f64; 4] = [0.0, 3.0, 5.0, 10.0];
    let broken = side_by_side(walks.len() * NOISES.len(), |i| {
        let ((walk, shape), sigma) = (&walks[i / NOISES.len()], NOISES[i % NOISES.len()]);
        let noise = Noise {
            sigma,
            tau: 20.0,
            jitter: 0.0,
        };
        let amiss: Vec<String> = (0..many)
            .filter_map(|seed| {
                let every = walk.every.unwrap_or([1.4, 7.0, 25.0][seed as usize % 3]);
                let mut walker = Walker::new(shape, every, noise, seed);
                for part in &walk.parts {
                    match *part {
                        Along(from, to) => walker.along(from, to),
                        To(spot) => walker.astir(spot),
                        Rest(positions) => walker.rest(positions as f64, 1.0),
                        Astray(spot) => walker.astray(spot),
                    }
                }
                // They stand there for a minute, as somebody does who has come home.
                walker.came_to_the_end();
                walker.rest(60.0, 1.0);
                let wrong = holds(&walker, walk.arrives).err();
                wrong.map(|wrong| format!("walk {seed}: {wrong}"))
            })
            .collect();
        // Rounds of 80 m are never farther apart than the noise. At 10 m a position is now and then wrong enough, for long
        // enough, to be taken at its word: one walk in twenty may be told wrong, and one in ten between hairpins.
        let hopeless = sigma > 0.0 && walk.name == "ten laps of 80 m";
        let one_in = if walk.name.starts_with("hairpins") { 10 } else { 20 };
        let allowed = if sigma < 10.0 { 0 } else { many as usize / one_in };
        (amiss.len() > allowed && !hopeless)
            .then(|| format!("{} at {sigma} m: {} of {many}, {}", walk.name, amiss.len(), amiss[0]))
    });
    let broken: Vec<String> = broken.into_iter().flatten().collect();
    assert!(broken.is_empty(), "{broken:#?}");
}

// Walks that a review found wrong. Each is named for what has to hold.

#[test]
fn going_back_to_the_car_round_an_acute_start_is_no_arrival() {
    let shape = Shape::new("a pointed loop", pointed(50.0, 2_000.0));
    let mut walker = Walker::new(&shape, 5.0, NO_NOISE, 0);
    walker.along(0.0, 300.0);
    walker.along(300.0, 0.0);
    walker.rest(120.0, 2.0);
    assert_eq!(holds(&walker, false), Ok(()));
}

#[test]
fn the_car_before_a_late_out_and_back_is_no_arrival() {
    let line = Line::new(vec![(60.0, 0.0), (1_000.0, 0.0), (0.0, 0.0)]);
    let shape = Shape::new("recorded late", line).retraced([0.0, 940.0, 940.0, 1_880.0]);
    // Follow is pressed at the car, and then the walk is walked.
    let mut walker = Walker::new(&shape, 5.0, NO_NOISE, 0);
    (walker.here, walker.on_it) = (shape.line.end(), false);
    walker.rest(2.0, 1.0);
    let (mut early, long) = (Vec::new(), shape.line.long());
    judge(&walker, |i, _, status| early.extend(status.arrived.then_some(i)));
    assert_eq!(early, Vec::<usize>::new(), "arrived at the car with nothing walked");
    walker.walk_up();
    walker.along(0.0, long);
    walker.came_to_the_end();
    walker.rest(60.0, 2.0);
    assert_eq!(holds(&walker, true), Ok(()));
    // And a drive past the end.
    let mut driver = Walker::new(&shape, 5.0, NO_NOISE, 0);
    (driver.here, driver.on_it) = ((-300.0, 10.0), false);
    driver.drive((300.0, 10.0));
    assert_eq!(holds(&driver, false), Ok(()));
}

/// 1,000 m north and the same way back.
fn straight_out_and_back() -> Shape {
    there_and_back("straight out and back", Line::new(vec![(0.0, 0.0), (1_000.0, 0.0)]))
}

#[test]
fn one_position_ahead_does_not_turn_an_out_and_back_walker() {
    let shape = straight_out_and_back();
    let mut walker = Walker::new(&shape, 4.0, NO_NOISE, 0);
    walker.along(0.0, 600.0);
    walker.astray(shape.line.at(648.0));
    walker.along(600.0, 604.0);
    walker.rest(600.0, 2.0);
    walker.along(604.0, 2_000.0);
    walker.came_to_the_end();
    walker.rest(60.0, 2.0);
    assert_eq!(holds(&walker, true), Ok(()));
}

#[test]
fn a_long_rest_on_the_way_out_stays_on_the_way_out() {
    let shape = straight_out_and_back();
    let noise = Noise {
        sigma: 10.0,
        ..NO_NOISE
    };
    let turned = side_by_side(200, |seed| {
        let mut walker = Walker::new(&shape, 5.0, noise, seed as u64);
        walker.along(0.0, 600.0);
        walker.rest(1_800.0, 1.0);
        let came = judge(&walker, |_, _, _| {}).came;
        came.wrong_rest_s > 0.0 || came.flips > 0
    });
    assert_eq!(turned.iter().filter(|turned| **turned).count(), 0, "of 200 rests");
}

#[test]
fn rests_off_the_path_do_not_undo_a_whole_loop() {
    let shape = Shape::new("a loop of 12 km", Line::new(square(3_000.0, 1.0)));
    let mut walker = Walker::new(&shape, 10.0, NO_NOISE, 0);
    let mut from = 0.0;
    for at in [2_500.0, 5_000.0, 7_500.0, 10_000.0] {
        walker.along(from, at);
        let path = walker.here;
        walker.across(off(path, 100.0, shape.line.heading(at) + FRAC_PI_2), true);
        walker.rest(300.0, 5.0);
        walker.across(path, true);
        walker.forgive();
        from = at;
    }
    walker.along(from, 12_000.0);
    walker.came_to_the_end();
    walker.rest(60.0, 2.0);
    assert_eq!(holds(&walker, true), Ok(()));
}

#[test]
fn an_out_and_back_turned_at_a_hut_beside_the_path_arrives() {
    let shape = straight_out_and_back();
    let mut walker = Walker::new(&shape, 10.0, NO_NOISE, 0);
    walker.along(0.0, 480.0);
    walker.across((480.0, 100.0), true);
    walker.rest(600.0, 5.0);
    walker.across((480.0, 0.0), true);
    walker.forgive();
    walker.along(1_520.0, 2_000.0);
    walker.came_to_the_end();
    walker.rest(60.0, 2.0);
    assert_eq!(holds(&walker, true), Ok(()));
}

#[test]
fn switchbacks_by_the_start_are_told_right() {
    let shape = Shape::new(
        "switchbacks",
        switchbacks(&[(400.0, 80.0), (400.0, -200.0), (0.0, -200.0), (0.0, 0.0)]),
    );
    let mut walker = Walker::new(&shape, 5.0, NO_NOISE, 0);
    walker.along(0.0, shape.line.long());
    walker.came_to_the_end();
    walker.rest(60.0, 2.0);
    assert_eq!(holds(&walker, true), Ok(()));
}

/// What is told after each of these positions.
fn told(line: &Line, spots: &[Spot]) -> Vec<Status> {
    let mut follower = Follower::new(line.route());
    spots
        .iter()
        .map(|spot| {
            let (lat, lon) = degrees(*spot);
            follower.fix(lat, lon)
        })
        .collect()
}

#[test]
fn a_second_wrong_position_does_not_lose_a_lap() {
    let spots = [
        (0.0, 0.0),
        (300.0, 0.0),
        (500.0, 160.0),
        (500.0, 180.0),
        (500.0, 200.0),
        (0.0, 200.0),
        (0.0, 1_300.0),
        (500.0, 240.0),
    ];
    let told = told(&laps(2, 500.0), &spots);
    let left = told[told.len() - 1].left_m;
    assert!(
        (left - 3_260.0).abs() <= WITHIN_M,
        "{left} left, 3260 m of two laps are"
    );
}

#[test]
fn ground_covered_off_the_route_reaches_over_a_bend() {
    // A U of 300 m with 60 m between its ends: not closed. Over its top outside it, and down the other side.
    let line = Line::new(vec![(0.0, 0.0), (120.0, 0.0), (120.0, 60.0), (0.0, 60.0)]);
    let spots = [
        (0.0, 0.0),
        (50.0, 0.0),
        (180.0, 30.0),
        (40.0, 60.0),
        (20.0, 60.0),
        (0.0, 60.0),
        (0.0, 60.0),
        (0.0, 60.0),
    ];
    let told = told(&line, &spots);
    assert!(told[told.len() - 1].arrived, "{:?}", told[told.len() - 1]);
}
