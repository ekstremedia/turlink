//! A route as something to look at, and not a task: how far away it is and where, which of it has been walked, how far it is to
//! each end, and a goal for whoever wants one.
//!
//! `docs/map-screen.md` (R27): nothing assumes where a walker began, which way they go or how much of the route they
//! want. The [`Follower`] still says where on the route they are, since an out-and-back lies on itself, and [`Guide`]
//! says the rest from that. The web asks through WebAssembly and the app through a Kotlin port proved against the cases
//! `tests/guide.rs` writes. This text is the whole of the rule: a port is written from it. Metres, "along" and "closed"
//! are as in [`crate::follow`].
//!
//! # The nearest point
//!
//! The nearest point of the **whole** route, the first along it of those within 5 m of as near. (The follower's own
//! distance is to where the walker can have come to, which on a detour is not the way back.)
//!
//! # On the route and off it
//!
//! By the nearest point: more than 50 m from it in two fixes in a row is off the route, and within 40 m in two in a row
//! is on it again. The first fix decides alone. The fix that takes somebody who was on it off it has *strayed*, and the
//! one that brings them back has *returned*. Whoever has not come to the route yet is off it without having strayed.
//!
//! # What has been walked
//!
//! Stretches of the route, in metres along it, whichever way they were walked. A fix is *by* the route when the
//! follower has it within 40 m, and the place along the route it tells is within 40 m of the fix too: where a loop
//! closes it may still tell the end of somebody on the first leg, and that fix is passed over. From one fix by the
//! route to the next, what lies between their places along is walked when it is no more than twice the distance between
//! the two fixes and 20 m: more is a shortcut, or the other leg of an out-and-back. On a closed route the way over its
//! start counts too, when that is what is short enough: up to the end, and from the start. One fix farther off is
//! passed over as well, and two in a row end the stretch: a detour is not the route. Stretches with less than 20 m
//! between them are one.
//!
//! # The two ends
//!
//! To the start is the metres along, and to the end those that are left. Whoever stands within 30 m of the start of a closed
//! route has the whole of it both ways: they are at home, and either way is a round.
//!
//! # A goal
//!
//! An end, or a place on the route: the nearest point to where the person pressed, and of points as near the one nearest along to
//! where they are. The metres to it are those between it and the walker along the route, on a closed route the shorter way round
//! for a place, and for an end the way that end stands for. It is *forwards* when it lies farther along (or, on a closed route,
//! that way is the shorter).
//!
//! A goal is **left** once the walker has been more than 30 m from it since it was chosen. One that has not been left
//! is not reached, and an end of a closed route is then a whole round away. It is **reached** when it has been left,
//! the fix is within 30 m of it and no more than 60 m along the route remain; it is then gone.

use crate::follow::{ARRIVED_M, BACK_ON_ROUTE_M, CLOSED_M, FIXES_IN_A_ROW, Follower, OFF_ROUTE_M, Route, Status};
use crate::recorded::distance_between;

/// Of the ground between two fixes, so much more may lie along the route, for its bends and the noise.
const BENDS: f64 = 2.0;
/// And so many metres.
const SPARE_M: f64 = 20.0;
/// Walked stretches nearer one another than this are one.
const JOINED_M: f64 = 20.0;
/// A goal is not reached with more than this left along the route: the route may pass by it before.
const REACHED_LEFT_M: f64 = 2.0 * ARRIVED_M;

/// Where the person wants to go on the route.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Goal {
    /// The route's start, going back along it.
    Start,
    /// The route's end, going on along it.
    End,
    /// So many metres along it.
    At(f64),
}

/// The nearest point of the route.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Nearest {
    pub away_m: f64,
    pub lat: f64,
    pub lon: f64,
}

/// How it stands with the goal.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ToGoal {
    /// Metres along the route to it.
    pub left_m: f64,
    /// Where it is: so many metres along the route, and its place.
    pub at_m: f64,
    pub lat: f64,
    pub lon: f64,
    /// It lies on along the route, and not back.
    pub forwards: bool,
    /// This fix reached it: it is gone.
    pub reached: bool,
}

/// What one fix says.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Told {
    pub status: Status,
    pub nearest: Nearest,
    pub off: bool,
    pub strayed: bool,
    pub returned: bool,
    pub to_start_m: f64,
    pub to_end_m: f64,
    pub goal: Option<ToGoal>,
}

/// The goal that is chosen.
#[derive(Debug, Clone, Copy)]
struct Chosen {
    goal: Goal,
    /// The walker has been away from it since.
    left: bool,
}

/// Whether they are on the route. [`crate::ways`] has it too.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Side {
    /// Nothing before the first fix.
    off: Option<bool>,
    /// They have been on it.
    been: bool,
    /// Fixes in a row that say the other thing.
    against: u8,
}

/// The last fix by the route.
#[derive(Debug, Clone, Copy)]
struct By {
    place: (f64, f64),
    along_m: f64,
}

/// A route on the map while somebody walks, on it or not.
#[derive(Debug, Clone)]
pub struct Guide {
    follower: Follower,
    closed: bool,
    /// In their order along the route, none touching another.
    walked: Vec<(f64, f64)>,
    by: Option<By>,
    /// Fixes in a row that were not by the route.
    away: u8,
    side: Side,
    chosen: Option<Chosen>,
    told: Option<((f64, f64), Told)>,
}

impl Side {
    pub(crate) fn is_off(&self) -> bool {
        self.off == Some(true)
    }

    /// The next fix, so far from the route: whether it strayed, and whether it returned.
    pub(crate) fn see(&mut self, away_m: f64) -> (bool, bool) {
        let Some(off) = self.off else {
            self.off = Some(away_m > OFF_ROUTE_M);
            self.been = away_m <= OFF_ROUTE_M;
            return (false, false);
        };
        let other = if off {
            away_m <= BACK_ON_ROUTE_M
        } else {
            away_m > OFF_ROUTE_M
        };
        self.against = if other { self.against + 1 } else { 0 };
        if self.against < FIXES_IN_A_ROW {
            return (false, false);
        }
        let been = self.been;
        *self = Side {
            off: Some(!off),
            been: true,
            against: 0,
        };
        (!off, off && been)
    }
}

impl Guide {
    pub fn new(route: Route) -> Guide {
        Guide {
            closed: distance_between(route.start(), route.end()) <= CLOSED_M,
            follower: Follower::new(route),
            walked: Vec::new(),
            by: None,
            away: 0,
            side: Side::default(),
            chosen: None,
            told: None,
        }
    }

    pub fn length_m(&self) -> f64 {
        self.follower.length_m()
    }

    /// A loop or an out-and-back: its two ends are one place.
    pub fn closed(&self) -> bool {
        self.closed
    }

    /// What of the route has been walked, as metres along it, in order.
    pub fn walked(&self) -> &[(f64, f64)] {
        &self.walked
    }

    /// The place so many metres along the route, as `(lat, lon)`.
    pub fn place(&self, along_m: f64) -> (f64, f64) {
        self.route().at(along_m)
    }

    /// Metres along and coordinates of the closest point, independent of the walker's progress.
    /// A photo taken at a segment boundary belongs on the nearer side of the break.
    pub fn project(&self, lat: f64, lon: f64) -> Option<(f64, f64, f64)> {
        let place = (lat, lon);
        let (_, along) = self.route().nearer(place, f64::INFINITY)?;
        let (lat, lon) = self.route().at_by(along, place);
        Some((along, lat, lon))
    }

    /// The next fix. One that is not two finite numbers says what was last said, without its events; `None` before any other.
    pub fn fix(&mut self, lat: f64, lon: f64) -> Option<Told> {
        let status = self.follower.fix(lat, lon);
        if !lat.is_finite() || !lon.is_finite() {
            return self.told.map(|(_, told)| Told { status, ..told });
        }
        let place = (lat, lon);
        self.walk(place, &status);
        let mut told = self.tell(place, status);
        (told.strayed, told.returned) = self.side.see(told.nearest.away_m);
        told.off = self.side.is_off();
        // What happened at a fix is told once.
        let kept = Told {
            strayed: false,
            returned: false,
            goal: told.goal.filter(|goal| !goal.reached),
            ..told
        };
        self.told = Some((place, kept));
        Some(told)
    }

    /// Chooses a goal, or none. What is known of it now, from the last fix.
    pub fn aim(&mut self, goal: Option<Goal>) -> Option<Told> {
        self.chosen = goal.map(|goal| Chosen { goal, left: false });
        let (place, told) = self.told?;
        let told = self.tell(place, told.status);
        self.told = Some((place, told));
        Some(told)
    }

    /// The goal a press at a place on the map stands for.
    pub fn goal_near(&self, lat: f64, lon: f64) -> Option<Goal> {
        let around = self.told.map(|(_, told)| told.status.along_m);
        (lat.is_finite() && lon.is_finite()).then(|| Goal::At(self.route().locate(lat, lon, around).along_m))
    }

    fn route(&self) -> &Route {
        self.follower.route()
    }

    fn tell(&mut self, place: (f64, f64), status: Status) -> Told {
        let near = self.route().locate(place.0, place.1, None);
        let (lat, lon) = self.route().at_by(near.along_m, place);
        let at_home = self.closed && distance_between(place, self.route().start()) <= ARRIVED_M;
        let whole = |metres: f64| if at_home { self.length_m() } else { metres };
        Told {
            status,
            nearest: Nearest {
                away_m: near.offset_m,
                lat,
                lon,
            },
            off: self.side.is_off(),
            strayed: false,
            returned: false,
            to_start_m: whole(status.along_m),
            to_end_m: whole(status.left_m),
            goal: self.towards(place, &status),
        }
    }

    /// The way to the goal, which goes when it is reached.
    fn towards(&mut self, place: (f64, f64), status: &Status) -> Option<ToGoal> {
        let chosen = self.chosen?;
        let length_m = self.length_m();
        let goal_m = match chosen.goal {
            Goal::Start => 0.0,
            Goal::End => length_m,
            Goal::At(along_m) => along_m.clamp(0.0, length_m),
        };
        let (lat, lon) = self.route().at(goal_m);
        let is_near = distance_between(place, (lat, lon)) <= ARRIVED_M;
        let left = chosen.left || !is_near;
        let direct_m = (goal_m - status.along_m).abs();
        let (left_m, forwards) = match chosen.goal {
            // Home, and not been away: the whole round, whichever way.
            Goal::Start | Goal::End if self.closed && !left => (length_m, chosen.goal == Goal::End),
            Goal::Start => (direct_m, false),
            Goal::End => (direct_m, true),
            Goal::At(_) => {
                let ahead = goal_m >= status.along_m;
                if self.closed && length_m - direct_m < direct_m {
                    (length_m - direct_m, !ahead)
                } else {
                    (direct_m, ahead)
                }
            }
        };
        let reached = left && is_near && left_m <= REACHED_LEFT_M;
        self.chosen = (!reached).then_some(Chosen { left, ..chosen });
        Some(ToGoal {
            left_m,
            at_m: goal_m,
            lat,
            lon,
            forwards,
            reached,
        })
    }

    fn walk(&mut self, place: (f64, f64), status: &Status) {
        if status.offset_m > BACK_ON_ROUTE_M {
            self.away = self.away.saturating_add(1);
            if self.away >= FIXES_IN_A_ROW {
                self.by = None;
            }
            return;
        }
        self.away = 0;
        if distance_between(place, self.route().at_by(status.along_m, place)) > BACK_ON_ROUTE_M {
            return;
        }
        let here = By {
            place,
            along_m: status.along_m,
        };
        let Some(before) = self.by.replace(here) else {
            return;
        };
        let reach_m = walked_at_most(before.place, place);
        let (low, high) = (before.along_m.min(here.along_m), before.along_m.max(here.along_m));
        let length_m = self.length_m();
        if high - low <= reach_m {
            add(&mut self.walked, low, high);
        } else if self.closed && length_m - (high - low) <= reach_m {
            add(&mut self.walked, 0.0, low);
            add(&mut self.walked, high, length_m);
        }
    }
}

/// The way along the route between two fixes is walked when it is no longer than this.
pub(crate) fn walked_at_most(from: (f64, f64), to: (f64, f64)) -> f64 {
    BENDS * distance_between(from, to) + SPARE_M
}

/// One stretch more among those that are walked, joined with those it touches.
pub(crate) fn add(walked: &mut Vec<(f64, f64)>, mut low: f64, mut high: f64) {
    if high <= low {
        return;
    }
    let from = walked.partition_point(|stretch| stretch.1 + JOINED_M < low);
    let to = walked.partition_point(|stretch| stretch.0 - JOINED_M <= high).max(from);
    if let [first, ..] = walked[from..to] {
        low = low.min(first.0);
    }
    if let [.., last] = walked[from..to] {
        high = high.max(last.1);
    }
    walked.splice(from..to, [(low, high)]);
}
