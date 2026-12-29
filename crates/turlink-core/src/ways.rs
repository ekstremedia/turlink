//! A route that is followed as the lines it is made of: one that branches, that has no plain order, or that lies in loose
//! parts.
//!
//! `docs/map-screen.md` (R27, "A route that branches"): nothing says where such a route begins, ends or goes, and so nothing
//! here does. What is true of it is how far it is to the nearest of its lines and where, whether they are on it, and which of
//! it has been walked. [`crate::guide`] is the same for a route that is one line, and what the two have in common is its
//! code. The web asks through WebAssembly and the app through a Kotlin port proved against the cases `tests/ways.rs` writes.
//! This text is the whole of the rule: a port is written from it. Metres, "along" and a line's passes are as in
//! [`crate::follow`].
//!
//! # The lines
//!
//! Each is a [`Route`] of its own with its own metres, and a number: its place in the list, from 0. The order of the list and
//! the order of a line's points mean nothing. A line with no length is left out and the others keep their numbers. A route
//! with no line that has a length is none, nor is one with a place that is no number. What the source leaves apart is apart:
//! between two lines is nothing to walk.
//!
//! # The nearest point
//!
//! The nearest of all lines, and that very place. Of two lines as near, the first, unless the later is nearer by more than a
//! millimetre.
//!
//! # On the route and off it
//!
//! By the nearest point, as for a line ([`crate::guide`]): off it at more than 50 m twice in a row, on it again within 40 m
//! twice in a row. The first fix decides alone, and whoever has not come to it has not strayed.
//!
//! # What has been walked
//!
//! Stretches of the lines, each in metres along its own, whichever way they were walked. A fix is *by* the route when the
//! nearest point is within 40 m. One farther off is passed over, and two in a row end the stretch.
//!
//! **Where they are** at a fix by the route is on a pass of one of the lines, no more than 5 m farther away than the nearest
//! point: the one with the shortest way from where they were at the last fix by the route, and with no such fix the nearest.
//! So whoever walks one of two lines over the same ground stays on it, and at a junction nobody is on a branch before the
//! others are left behind. Of passes that are alike to a millimetre it is the first, by the numbers of the lines and then
//! along them.
//!
//! **The way** from one place to another is the shortest of these, the first of them if they are alike to a millimetre:
//!
//! 1. along the line, when both are on the same;
//! 2. over one pair of ends: along the first line to one of its ends, straight from there to an end of the other line, and
//!    along that to the place. The pairs are taken in this order: start and start, start and end, end and start, end and end.
//!    Both may be ends of the one line, which is then a ring. The metres between the two ends count like any others: ends in
//!    one place are a junction, and ends a few metres apart are nearly one.
//!
//! It is walked when it is no more than twice the distance between the two fixes and 20 m, as for a line. What is walked of
//! it is what lies on the lines: up to the one end, and from the other. Nothing is drawn between them. A longer way is a
//! shortcut across the ground, and neither it nor the way round is walked. Stretches of one line with less than 20 m between
//! them are one.
//!
//! # What stays
//!
//! A way goes over **one** pair of ends. A line that is shorter than the step from one fix to the next is stepped over, and
//! is not walked. A line that ends in the middle of another does not join it: the first step from the one onto the other is
//! not walked. Where two branches leave a junction within 5 m of each other, the few metres before they part may be told of
//! the wrong one, and the noise of a position can walk as much of a branch as it is wide.
//!
//! # Fast
//!
//! A phone asks this at every fix, of up to 20,000 points in some thousand lines. A line is measured only when the box round
//! it lies no farther off than the nearest point can be, which leaves a handful: 0.05 ms a fix in the WebAssembly module on a
//! Mac, in 2,664 lines of 21,312 points (27 December 2026).

use crate::follow::{ALIKE_M, BACK_ON_ROUTE_M, FIXES_IN_A_ROW, Route, RoutePoint, TIE_M, degree_east};
use crate::guide::{Nearest, Side, add, walked_at_most};
use crate::recorded::distance_between;

/// What one fix says.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Seen {
    /// The nearest point of all the lines.
    pub nearest: Nearest,
    pub off: bool,
    pub strayed: bool,
    pub returned: bool,
}

#[derive(Debug, Clone)]
struct Line {
    /// Its place in the list it came in.
    number: usize,
    route: Route,
    /// In their order along it, none touching another.
    walked: Vec<(f64, f64)>,
}

/// A place on one of the lines: which of [`Ways::lines`], and so many metres along it.
#[derive(Debug, Clone, Copy)]
struct Spot {
    line: usize,
    along_m: f64,
}

/// The shortest way between two spots.
#[derive(Debug, Clone, Copy)]
struct Way {
    metres: f64,
    /// Over which ends it goes, in metres along the line it leaves and along the one it comes to. None along one line.
    over: Option<(f64, f64)>,
}

/// The last fix by the route, and where on it that was.
#[derive(Debug, Clone, Copy)]
struct By {
    place: (f64, f64),
    spot: Spot,
}

/// The lines of a route on the map while somebody walks, on them or not.
#[derive(Debug, Clone)]
pub struct Ways {
    /// Those with a length, in their order.
    lines: Vec<Line>,
    by: Option<By>,
    /// Fixes in a row that were not by the route.
    away: u8,
    side: Side,
    seen: Option<Seen>,
}

impl Ways {
    /// The lines through `points`, each beginning at a `new_segment`. `None` when none has a length, or a place is no number.
    pub fn new(points: &[RoutePoint]) -> Option<Ways> {
        if points.iter().any(|point| !(point.lat + point.lon).is_finite()) {
            return None;
        }
        let lines: Vec<Line> = points
            .chunk_by(|_, next| !next.new_segment)
            .enumerate()
            .filter_map(|(number, points)| {
                Some(Line {
                    number,
                    route: Route::new(points)?,
                    walked: Vec::new(),
                })
            })
            .collect();
        (!lines.is_empty()).then(|| Ways {
            lines,
            by: None,
            away: 0,
            side: Side::default(),
            seen: None,
        })
    }

    /// All the lines together. It is no distance anybody walks.
    pub fn length_m(&self) -> f64 {
        self.lines.iter().map(|line| line.route.length_m()).sum()
    }

    /// What has been walked: the number of a line, and from where to where in metres along it, in order.
    pub fn walked(&self) -> impl Iterator<Item = (usize, f64, f64)> {
        self.lines
            .iter()
            .flat_map(|line| line.walked.iter().map(|&(from, to)| (line.number, from, to)))
    }

    /// The place so many metres along the line of a number, as `(lat, lon)`.
    pub fn place(&self, line: usize, along_m: f64) -> Option<(f64, f64)> {
        let at = self.lines.binary_search_by_key(&line, |line| line.number).ok()?;
        Some(self.lines[at].route.at(along_m))
    }

    /// The next fix. One that is not two finite numbers says what was last said, without its events; `None` before any other.
    pub fn fix(&mut self, lat: f64, lon: f64) -> Option<Seen> {
        if !lat.is_finite() || !lon.is_finite() {
            return self.seen;
        }
        let place = (lat, lon);
        let (nearest, near) = self.near(place)?;
        if nearest.away_m <= BACK_ON_ROUTE_M {
            self.away = 0;
            self.walk(&near, place, nearest.away_m);
        } else {
            self.away = self.away.saturating_add(1);
            if self.away >= FIXES_IN_A_ROW {
                self.by = None;
            }
        }
        let (strayed, returned) = self.side.see(nearest.away_m);
        let seen = Seen {
            nearest,
            off: self.side.is_off(),
            strayed,
            returned,
        };
        // What happened at a fix is told once.
        self.seen = Some(Seen {
            strayed: false,
            returned: false,
            ..seen
        });
        Some(seen)
    }

    /// The nearest point of all the lines, and the lines that can have one no more than [`TIE_M`] farther away.
    fn near(&self, place: (f64, f64)) -> Option<(Nearest, Vec<usize>)> {
        let east = degree_east(place.0);
        // The line whose box begins nearest is measured first: nearly all the others are then too far off.
        let first = self
            .lines
            .iter()
            .map(|line| (line.route.no_nearer(place, east), line))
            .min_by(|a, b| a.0.total_cmp(&b.0))?
            .1;
        let reach_m = first.route.locate(place.0, place.1, None).offset_m + TIE_M;
        let mut near = Vec::new();
        let mut nearest = (reach_m, 0.0, 0);
        for (i, line) in self.lines.iter().enumerate() {
            if line.route.no_nearer(place, east) > reach_m {
                continue;
            }
            near.push(i);
            if let Some((away_m, along_m)) = line.route.nearer(place, nearest.0 - ALIKE_M) {
                nearest = (away_m, along_m, i);
            }
        }
        let (away_m, along_m, line) = nearest;
        let (lat, lon) = self.lines[line].route.at(along_m);
        Some((Nearest { away_m, lat, lon }, near))
    }

    /// A fix by the route, `away_m` from it: where on it they are, and the way there from where they were.
    fn walk(&mut self, near: &[usize], place: (f64, f64), away_m: f64) {
        let mut here: Option<(Spot, Way)> = None;
        for &line in near {
            for pass in self.lines[line].route.passes(place) {
                if pass.away_m > away_m + TIE_M {
                    continue;
                }
                let spot = Spot {
                    line,
                    along_m: pass.along_m,
                };
                let way = self.by.map_or(
                    Way {
                        metres: pass.away_m,
                        over: None,
                    },
                    |by| self.way(by.spot, spot),
                );
                if here.is_none_or(|(_, least)| way.metres < least.metres - ALIKE_M) {
                    here = Some((spot, way));
                }
            }
        }
        let Some((spot, way)) = here else {
            return;
        };
        let Some(before) = self.by.replace(By { place, spot }) else {
            return;
        };
        if way.metres > walked_at_most(before.place, place) {
            return;
        }
        match way.over {
            None => self.add(spot.line, before.spot.along_m, spot.along_m),
            Some((left_m, entered_m)) => {
                self.add(before.spot.line, before.spot.along_m, left_m);
                self.add(spot.line, entered_m, spot.along_m);
            }
        }
    }

    /// The shortest way there: along the line, or over one pair of ends in the order the head of this file has them.
    fn way(&self, from: Spot, to: Spot) -> Way {
        let ends = |line: usize| {
            let route = &self.lines[line].route;
            [(0.0, route.start()), (route.length_m(), route.end())]
        };
        let mut way = Way {
            metres: if from.line == to.line {
                (from.along_m - to.along_m).abs()
            } else {
                f64::INFINITY
            },
            over: None,
        };
        for (left_m, left) in ends(from.line) {
            for (entered_m, entered) in ends(to.line) {
                let on_lines = (from.along_m - left_m).abs() + (to.along_m - entered_m).abs();
                let metres = on_lines + distance_between(left, entered);
                if metres < way.metres - ALIKE_M {
                    way = Way {
                        metres,
                        over: Some((left_m, entered_m)),
                    };
                }
            }
        }
        way
    }

    /// Between two places along a line, whichever comes first, it is walked.
    fn add(&mut self, line: usize, one: f64, other: f64) {
        add(&mut self.lines[line].walked, one.min(other), one.max(other));
    }
}
