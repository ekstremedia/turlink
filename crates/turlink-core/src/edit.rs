//! A working copy of a track that a visitor can correct, with an undo history back to the original.
//!
//! [`Editor`] takes a [`Trip`] and offers these edits ([`Op`]): move a point, insert one on a leg,
//! delete one or a run of them, trim the start or the end, draw a new point at the end of a segment or
//! as the start of a new one, and split a segment in two or merge two into one. Each is one step in
//! the history, which [`Editor::undo`]
//! and [`Editor::redo`] walk, all the way back to the file as it was opened (and forward again). It
//! knows nothing about screens: the page asks it for the points ([`Editor::trip`]) and the numbers
//! ([`Editor::stats`]) after every step.
//!
//! # What an edit does to a point
//!
//! * **Moving** keeps the point's time, height and sensor values: they are the recorder's, for the
//!   place it was, and the visitor is only saying the place was wrong. The point is marked
//!   [`Marks::MOVED`]. The exception is a height the editor worked out itself ([`Marks::ELE_COMPUTED`], an
//!   inserted point's): that was right for the old place only, so it is worked out again from the
//!   neighbours for the new one, or dropped when they no longer give one. A move back to where the
//!   point began leaves it marked moved: the mark says it was touched, and undo makes it untouched.
//! * **Inserting** puts a point between two neighbours of one segment, with no time and no sensor
//!   values, because nothing measured them ([`Marks::INSERTED`]). Its height is worked out from the
//!   neighbours', in proportion to the distance, and marked [`Marks::ELE_COMPUTED`]; without a
//!   height on both neighbours it has none. (Left unknown it would cut the height graph in two at
//!   the new point; a straight line between its neighbours is what the graph would draw anyway.) In a
//!   drawn route an insert can carry the terrain's height there ([`Op::InsertAt`]), which is used instead.
//!   Because it has no time, the two legs next to it have no known duration: they give no speed and
//!   are left out of moving and pause time (see [`stats`](crate::stats)), which is how any point
//!   without a time is treated.
//! * **Deleting** removes the point and joins its neighbours. A segment that loses its only point
//!   goes with it, and the segments around it stay apart.
//! * **Trimming** removes everything before (or after) a point, whole segments included.
//! * **Removing a run** ([`Op::DeleteRange`], [`Editor::remove_runs`]) is deleting several
//!   neighbouring points of one segment as one step; several runs at once are still one step.
//!
//! # Suggestions
//!
//! [`Editor::suggestions`] offers the GPS spikes [`find_spikes`] sees in the working copy, each
//! with what removing it would change (distance, climb and descent, measured by really taking the
//! run out and putting it back). [`Editor::accept_suggestion`] and
//! [`Editor::accept_all_suggestions`] remove them, the second as ONE step.
//! [`Editor::dismiss_suggestion`] turns one down: that is not an edit and not a step, so undo does
//! not bring it back, but a suggestion whose points were moved is a different one and is offered.
//! A suggestion is always accepted by the point it starts at and looked up again, so an answer
//! that went stale removes nothing. A drawn route ([`Editor::blank`]) has none: its points are the
//! visitor's own, not a recorder's, so nothing is offered and accepting or dismissing is refused.
//!
//! # Drawing, splitting and merging
//!
//! * **Appending** ([`Op::Append`]) puts a point at the end of a segment, and **starting a segment**
//!   ([`Op::NewSegment`]) puts it in a segment of its own, after one or first of all (a break). The point's
//!   place in the line is `at`, which must be where a segment ends (or 0): the page uses the end of the
//!   trip, or the end of the segment the visitor is drawing on. Like an inserted point it has no time and no
//!   sensor values. Its height is whatever the page looked up for the place (from the terrain, in the
//!   browser) and passes in `ele`, so the core stays pure and a journal replays the same trip without
//!   asking anyone: a known height is marked [`Marks::ELE_COMPUTED`], and none is none, never zero. In a
//!   trip opened with [`Editor::blank`] (a drawn route, which has no original file) every point is the
//!   visitor's, so the [`Marks::INSERTED`] mark would say nothing and is left off.
//! * **Splitting** ([`Op::Split`]) puts a break after point `at`: the point ends a segment and the next one
//!   starts another. **Merging** ([`Op::Merge`]) takes a break away: point `at` must end a segment that is
//!   followed by another, and the two become one (the leg between them is then a leg like any other).
//!   Both are undone by the other, and both keep every point.
//! * A blank editor has no point at all until the first is drawn, and undo goes back to that.
//!
//! **Breaks stay** unless the visitor merges them. No other edit joins two segments: an insert needs a
//! point on each side in the same segment (so there is nothing to insert after the last point of a
//! segment, where the break is), and trimming and deleting only take things away. A trip opened from
//! a file always keeps at least one point; a drawn route can be deleted to nothing, which is how it began.
//!
//! # Numbers
//!
//! [`Editor::stats`] returns what [`compute_stats`](crate::compute_stats) returns for
//! [`Editor::trip`], the same value to the last bit, but most of the costly work comes from
//! the last measurement (see [`memo`](crate::memo) for what an edit can change and what is
//! worked out again). `tests/edit.rs` compares the two after thousands of random edits.
//!
//! # History
//!
//! A step holds the points it took out and the points it put in, so it can be undone and done
//! again without recomputation of anything but the numbers. A move is two points, a trim is as
//! many as it removed. A new edit forgets the steps that were undone. The history is not limited:
//! to "go back to the untouched original" it must hold every step, and a step is a few hundred
//! bytes (a trim of the whole of a 100,000-point track is 9 MB, once).

use crate::geo::distance_m;
use crate::heights::known_height;
use crate::memo::Memo;
use crate::model::{Marks, Point, Segment, Trip, Waypoint};
use crate::spikes::{Basis, Spikes, find_spikes_where};
use crate::stats::{RouteStats, Totals, TripStats, measure_routes, measure_track};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use thiserror::Error;

/// What the visitor does. Points are addressed the way the page's columns are: by their index in
/// the line, which is every segment's points one after the other.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Op {
    /// Puts point `at` at a new place. With `merge`, a move of the same point straight after a move of
    /// that point (the visitor's arrow keys, one step each) is added to that step instead of
    /// being a step of its own, so one undo takes the point back to where it was before the first.
    Move {
        /// The point.
        at: usize,
        /// Degrees east.
        lon: f64,
        /// Degrees north.
        lat: f64,
        /// Join the step before, if it moved this point.
        merge: bool,
    },
    /// A move that comes with a height the page looked up for the new place (the terrain's). In a drawn route the
    /// point takes it, and with none (`ele` is `None`) the height becomes unknown: a drawn route's heights are all
    /// the terrain's, never worked out from neighbours. In a trip opened from a file a point whose height the editor
    /// worked out ([`Marks::ELE_COMPUTED`]) has it worked out again from its neighbours as for [`Op::Move`], and the
    /// look-up serves only where that gives none; a recorded height is never replaced.
    MoveTo {
        /// The point.
        at: usize,
        /// Degrees east.
        lon: f64,
        /// Degrees north.
        lat: f64,
        /// The height at the new place in metres; `None` when unknown (a number that is not finite is none).
        ele: Option<f64>,
        /// As for [`Op::Move`].
        merge: bool,
    },
    /// Puts a new point at the end of a segment: the new point takes place `at` in the line, and the point
    /// before it must be the last of its segment (`at` is 0 only in a trip with no point). Not a move or an insert:
    /// this is how a route is drawn.
    Append {
        /// The new point's index in the line.
        at: usize,
        /// Degrees east.
        lon: f64,
        /// Degrees north.
        lat: f64,
        /// The height the page looked up for the place, in metres; `None` when it has none (a number that is not
        /// finite is none).
        ele: Option<f64>,
    },
    /// Puts a new point in a segment of its own, at index `at` of the line, which must be where a segment ends
    /// or 0: a break between it and the point before.
    NewSegment {
        /// The new point's index in the line.
        at: usize,
        /// Degrees east.
        lon: f64,
        /// Degrees north.
        lat: f64,
        /// As for [`Op::Append`].
        ele: Option<f64>,
    },
    /// Breaks the segment after point `at`: `at` ends one segment and the point after it starts the next.
    Split {
        /// The last point of the first part; it must not be the last of its segment.
        at: usize,
    },
    /// Takes away the break after point `at`, which must be the last of a segment followed by another: the two become one.
    Merge {
        /// The last point of the first segment.
        at: usize,
    },
    /// Connect two segment ends in either selection order. Only drawings may change direction or order.
    Connect {
        /// First selected endpoint.
        at: usize,
        /// Second selected endpoint.
        to: usize,
    },
    /// Puts a new point between `after` and the point that follows it.
    Insert {
        /// The point before the new one; the one after it must be in the same segment.
        after: usize,
        /// Degrees east.
        lon: f64,
        /// Degrees north.
        lat: f64,
    },
    /// An [`Op::Insert`] that comes with the height the page looked up for the place (the terrain's). In a drawn
    /// route the new point takes it. With none (`ele` is `None`, or not finite), and in a trip opened from a file,
    /// it is the insert above: the height is worked out from the neighbours'. So an insert journalled with no
    /// height means what it always meant.
    InsertAt {
        /// As for [`Op::Insert`].
        after: usize,
        /// Degrees east.
        lon: f64,
        /// Degrees north.
        lat: f64,
        /// The height at the place in metres; `None` when unknown.
        ele: Option<f64>,
    },
    /// Removes point `at`.
    Delete {
        /// The point.
        at: usize,
    },
    /// Removes `count` points from `at` on, which must all lie in one segment: a run of points the
    /// visitor accepted as a GPS spike (see [`spikes`](crate::spikes)). One step, however many points.
    DeleteRange {
        /// The first point.
        at: usize,
        /// How many.
        count: usize,
    },
    /// Removes every point before `at`; `at` becomes the first.
    TrimStart {
        /// The new first point.
        at: usize,
    },
    /// Removes every point after `at`; `at` becomes the last.
    TrimEnd {
        /// The new last point.
        at: usize,
    },
}

/// Why an edit was not made. Nothing has changed when one is returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum EditError {
    /// The trip has no such point.
    #[error("the trip has no such point")]
    NoSuchPoint,
    /// The place is not a latitude of -90 to 90 and a longitude of -180 to 180 (or not a number).
    #[error("that is not a place on the earth")]
    NotAPlace,
    /// The edit would change nothing: the point is already there, or the trim cuts nothing off.
    #[error("the edit would change nothing")]
    Unchanged,
    /// A new point goes between two points of a segment, and this is the last of its segment: after
    /// it comes a break, and breaks are never bridged.
    #[error("there is no leg after the last point of a segment")]
    NoLegAfter,
    /// The edit would leave a trip opened from a file without a point.
    #[error("the trip must keep at least one point")]
    LastPoint,
    /// The trip has a point whose position is not a number, which a hand-made trip can have and a
    /// file never does. The editor measures with that assumption.
    #[error("a point has no position")]
    PointWithoutPlace,
    /// A run of points to remove reaches past the end of its segment: after it comes a break (or the end
    /// of the trip), and a run is never taken across one.
    #[error("the points are not all in one stretch of the track")]
    RangeAcrossBreak,
    /// Two runs to remove share a point.
    #[error("the runs of points overlap")]
    OverlappingRanges,
    /// A new point can only be drawn where a segment ends (or first of all): after a point in the middle of a
    /// segment it would be an insert.
    #[error("a new point goes at the end of a segment")]
    NotAtSegmentEnd,
    /// There is no break after the point to take away: it is not the last of its segment, or the segment is the last one.
    #[error("there is no break after that point")]
    NoBreakAfter,
    /// No suggestion starts at that point (it was accepted, dismissed or changed by an edit since the
    /// page was told of it).
    #[error("there is no such suggestion")]
    NoSuchSuggestion,
}

impl EditError {
    /// A stable name for the kind of refusal, for the page to say in the visitor's words.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoSuchPoint => "no_such_point",
            Self::NotAPlace => "not_a_place",
            Self::Unchanged => "unchanged",
            Self::NoLegAfter => "no_leg_after",
            Self::LastPoint => "last_point",
            Self::PointWithoutPlace => "point_without_place",
            Self::RangeAcrossBreak => "range_across_break",
            Self::OverlappingRanges => "overlapping_ranges",
            Self::NotAtSegmentEnd => "not_at_segment_end",
            Self::NoBreakAfter => "no_break_after",
            Self::NoSuchSuggestion => "no_such_suggestion",
        }
    }
}

/// The numbers of the file as it was opened, for comparing with the edited ones.
#[derive(Debug, Clone, PartialEq)]
pub struct Original {
    /// The trip's sums.
    pub totals: Option<Totals>,
    /// From the first time to the last, the gaps included.
    pub elapsed_s: Option<f64>,
}

/// A run of points that looks like a GPS spike, with what removing exactly those points would do to the
/// numbers (see [`Editor::suggestions`]). The changes are the edited trip's minus the present trip's, so
/// removing a spike is negative for the distance.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    /// The first point of the run, as an index in the line.
    pub first: usize,
    /// How many points the run has.
    pub count: usize,
    /// How far the run is from the track, in metres.
    pub offset_m: f64,
    /// What it was found by.
    pub basis: Basis,
    /// The change in the trip's distance, in metres.
    pub distance_change_m: f64,
    /// The change in ascent, in metres; left out when the trip has none to compare.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ascent_change_m: Option<f64>,
    /// The change in descent, in metres; left out under the same condition.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub descent_change_m: Option<f64>,
}

/// The suggestions of a trip: what is offered, and whether there are more than the limit lets through.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Suggestions {
    /// At most [`MAX_SPIKES`](crate::spikes::MAX_SPIKES), in order along the line.
    pub items: Vec<Suggestion>,
    /// More spikes were found than `items` holds: accepting or turning down these shows the next.
    pub more: bool,
}

/// A suggestion the visitor turned down, remembered by the places of **every** point of its run (latitude
/// and longitude as the bits of the numbers, so exactly): a run in which an edit moves any point, or that
/// is no longer the same run, is a different suggestion and shows again.
type Dismissed = Vec<[u64; 2]>;

/// What identifies the run `points` for the visitor's "no".
fn dismissal(points: &[Point]) -> Dismissed {
    points
        .iter()
        .map(|point| [point.lat.to_bits(), point.lon.to_bits()])
        .collect()
}

/// Only the affected words or waypoint go into history. Box these changes so long strokes keep small steps.
#[derive(Debug, Clone)]
struct Change<T> {
    before: T,
    after: T,
}

#[derive(Debug, Clone, PartialEq)]
struct Details {
    name: Option<String>,
    description: Option<String>,
}

/// One step of the history: what changed, in a form that can be run either way.
#[derive(Debug, Clone)]
enum Edit {
    Details(Box<Change<Details>>),
    Waypoint {
        at: usize,
        change: Box<Change<Option<Waypoint>>>,
    },
    /// In segment `segment`, `remove` were at `at` and `insert` take their place.
    Points {
        segment: usize,
        at: usize,
        remove: Vec<Point>,
        insert: Vec<Point>,
    },
    /// In the list of segments, `remove` were at `at` and `insert` take their place.
    Segments {
        at: usize,
        remove: Vec<Segment>,
        insert: Vec<Segment>,
    },
    /// A break at place `at` of segment `segment`: with `makes`, running it splits the segment there (the points from `at`
    /// on become the next segment) and undoing it joins them again; without, it is the other way round (a merge). It
    /// holds no point, so a split or a merge of a whole 100,000-point track costs the history nothing.
    Break {
        segment: usize,
        at: usize,
        makes: bool,
    },
    /// Flip one drawn stroke in place. Undo flips it back.
    Reverse(usize),
    /// Move a stroke beside its partner while keeping the intervening strokes in order.
    Relocate {
        from: usize,
        to: usize,
    },
    /// Several, done in order and undone in reverse: a trim that takes whole segments and part of one.
    Sequence(Vec<Edit>),
}

/// The working copy of a trip and its history.
pub struct Editor {
    trip: Trip,
    /// What is remembered of each segment's measurement, one per segment.
    memos: Vec<Memo>,
    /// The routes never change, so they are measured once.
    routes: Vec<RouteStats>,
    route_totals: Option<Totals>,
    original: Original,
    /// The steps made, the last on top, and the steps undone, the next to redo on top.
    done: Vec<Edit>,
    undone: Vec<Edit>,
    /// The step on top of `done` is a move that the next move may carry on (see [`Op::Move`]). Anything
    /// but a move ends it, so an undo or an edit in between never leads to a move joining the wrong step.
    open_to_merge: bool,
    /// The suggestions the visitor turned down. Not part of the history: dismissing is not an edit.
    dismissed: HashSet<Dismissed>,
    /// Counts every change made to the points (a step done or taken back), so that what was measured about
    /// the trip can be told from what is out of date.
    version: u64,
    /// What [`Editor::offer`] measured for the runs of the trip as it was at version `effects_of`, by their
    /// first point and size.
    effects: HashMap<(usize, usize), Suggestion>,
    effects_of: u64,
    /// The trip is a drawn route: it began as nothing at all ([`Editor::blank`]) and has no original file.
    drawing: bool,
}

impl Editor {
    /// A working copy of nothing: the start of a route the visitor draws. It has no point and is editable; the
    /// first [`Op::Append`] or [`Op::NewSegment`] gives it one, and undo goes back to this.
    pub fn blank() -> Editor {
        let mut editor = Editor::new(Trip::default()).expect("a trip with no point has no point without a place");
        editor.drawing = true;
        editor
    }

    /// A working copy of `trip`, measured. Refuses a trip with a point that has no position (a file
    /// never has one).
    pub fn new(trip: Trip) -> Result<Editor, EditError> {
        let finite = |point: &Point| point.lat.is_finite() && point.lon.is_finite();
        if !trip.segments.iter().all(|segment| segment.points.iter().all(finite)) {
            return Err(EditError::PointWithoutPlace);
        }
        let memos = trip
            .segments
            .iter()
            .map(|segment| Memo::build(&segment.points))
            .collect();
        let (routes, route_totals) = measure_routes(&trip.routes);
        let mut editor = Editor {
            trip,
            memos,
            routes,
            route_totals,
            original: Original {
                totals: None,
                elapsed_s: None,
            },
            done: Vec::new(),
            undone: Vec::new(),
            open_to_merge: false,
            dismissed: HashSet::new(),
            version: 0,
            effects: HashMap::new(),
            effects_of: 0,
            drawing: false,
        };
        let first = editor.stats();
        editor.original = Original {
            totals: first.totals,
            elapsed_s: first.elapsed_s,
        };
        Ok(editor)
    }

    /// The trip as it is now.
    pub fn trip(&self) -> &Trip {
        &self.trip
    }

    /// What the numbers were when the trip was opened.
    pub fn original(&self) -> &Original {
        &self.original
    }

    /// Whether there is a track to edit: a file of routes or waypoints only has none. A drawn route is editable
    /// from the start, before its first point.
    pub fn editable(&self) -> bool {
        self.drawing || !self.trip.segments.is_empty()
    }

    /// Whether the trip is a drawn route ([`Editor::blank`]): it has no original file to compare with.
    pub fn drawing(&self) -> bool {
        self.drawing
    }

    /// The numbers of the trip as it is now: `compute_stats(self.trip())`, made with what the last
    /// measurement left.
    pub fn stats(&mut self) -> TripStats {
        let track = measure_track(&self.trip.segments, &mut self.memos);
        TripStats {
            totals: track.totals,
            elapsed_s: track.elapsed_s,
            segments: track.segments,
            routes: self.routes.clone(),
            route_totals: self.route_totals.clone(),
        }
    }

    /// How many steps can be undone, and how many redone.
    pub fn steps(&self) -> (usize, usize) {
        (self.done.len(), self.undone.len())
    }

    /// Makes an edit, as one step. A new step ends whatever could still have been redone.
    pub fn apply(&mut self, op: Op) -> Result<(), EditError> {
        let edit = self.plan(op)?;
        // Only a move that asks to be joined can be joined to: a drag that was one step stays one step
        // when the visitor then nudges the point.
        let joins = matches!(op, Op::Move { merge: true, .. } | Op::MoveTo { merge: true, .. });
        self.commit(edit, joins);
        Ok(())
    }

    /// Change the title and description in one undo step. Empty text clears that field.
    pub fn set_details(&mut self, title: &str, description: &str) -> Result<(), EditError> {
        let after = Details {
            name: field(title),
            description: field(description),
        };
        let before = Details {
            name: self.trip.name.clone(),
            description: self.trip.description.clone(),
        };
        if before == after {
            return Err(EditError::Unchanged);
        }
        self.commit(Edit::Details(Box::new(Change { before, after })), false);
        Ok(())
    }

    /// Replace a waypoint, append at the end, or remove an existing one with `None`. Indices are in GPX order.
    pub fn set_waypoint(&mut self, at: usize, mut after: Option<Waypoint>) -> Result<(), EditError> {
        let places = &self.trip.waypoints;
        if at > places.len() || (at == places.len() && after.is_none()) {
            return Err(EditError::NoSuchPoint);
        }
        if let Some(place) = &mut after {
            check_place(place.lon, place.lat)?;
            place.ele = place.ele.filter(|ele| ele.is_finite());
            place.name = place.name.as_deref().and_then(field);
            place.desc = place.desc.as_deref().and_then(field);
            place.sym = place.sym.as_deref().and_then(field);
        } else if places.len() == 1 && !self.drawing && self.trip.segments.is_empty() && self.trip.routes.is_empty() {
            return Err(EditError::LastPoint);
        }
        let before = places.get(at).cloned();
        if before == after {
            return Err(EditError::Unchanged);
        }
        self.commit(
            Edit::Waypoint {
                at,
                change: Box::new(Change { before, after }),
            },
            false,
        );
        Ok(())
    }

    fn commit(&mut self, edit: Edit, joins: bool) {
        self.run(&edit, true);
        self.undone.clear();
        let may_merge = std::mem::replace(&mut self.open_to_merge, joins);
        // A move of the point the last step moved is that step, carried on.
        if let (
            true,
            true,
            Edit::Points {
                segment, at, insert, ..
            },
        ) = (joins, may_merge, &edit)
            && let Some(Edit::Points {
                segment: last_segment,
                at: last_at,
                insert: last_insert,
                ..
            }) = self.done.last_mut()
            && (*last_segment, *last_at) == (*segment, *at)
        {
            *last_insert = insert.clone();
            return;
        }
        self.done.push(edit);
    }

    /// Applies one gesture (a stroke or the movement of several points) in order as a single undo step.
    /// Roll back just the changed points if any operation fails, keeping even a large track in place.
    pub fn gesture(&mut self, operations: &[Op]) -> Result<(), EditError> {
        if operations.is_empty() {
            return Err(EditError::Unchanged);
        }
        let mut steps = Vec::with_capacity(operations.len());
        for &op in operations {
            match self.plan(op) {
                Ok(edit) => {
                    self.run(&edit, true);
                    steps.push(edit);
                }
                Err(error) => {
                    self.run(&Edit::Sequence(steps), false);
                    return Err(error);
                }
            }
        }
        self.open_to_merge = false;
        self.undone.clear();
        self.done.push(Edit::Sequence(steps));
        Ok(())
    }

    /// Takes the last step back. Returns false when there is none (the trip is as it was opened).
    pub fn undo(&mut self) -> bool {
        let Some(edit) = self.done.pop() else {
            return false;
        };
        self.open_to_merge = false;
        self.run(&edit, false);
        self.undone.push(edit);
        true
    }

    /// Does the step that was last undone again. Returns false when there is none.
    pub fn redo(&mut self) -> bool {
        let Some(edit) = self.undone.pop() else {
            return false;
        };
        self.open_to_merge = false;
        self.run(&edit, true);
        self.done.push(edit);
        true
    }

    /// Takes every step back: the trip as it was opened, with the steps ready to redo. Returns how many.
    pub fn undo_all(&mut self) -> usize {
        let steps = self.done.len();
        while self.undo() {}
        steps
    }

    /// Removes several runs of points as **one** step, so that one undo brings them all back. A run is
    /// `(first, count)` like [`Op::DeleteRange`]'s; they may be given in any order but must not overlap, and
    /// the trip must keep a point. Nothing changes when one is refused.
    pub fn remove_runs(&mut self, runs: &[(usize, usize)]) -> Result<(), EditError> {
        // From the last run to the first, so removing one never moves the places of those still to be
        // removed (neither a point's place in its segment nor a segment's place in the trip).
        let mut runs = runs.to_vec();
        runs.sort_unstable_by_key(|run| std::cmp::Reverse(run.0));
        if runs.is_empty() {
            return Err(EditError::Unchanged);
        }
        for pair in runs.windows(2) {
            let (later, earlier) = (pair[0], pair[1]);
            if earlier.0.checked_add(earlier.1).is_none_or(|end| end > later.0) {
                return Err(EditError::OverlappingRanges);
            }
        }
        let steps = self.plan_runs(&runs)?;
        if runs.iter().fold(0_usize, |sum, run| sum.saturating_add(run.1)) >= self.point_count() {
            return Err(EditError::LastPoint);
        }
        let edit = Edit::Sequence(steps);
        self.run(&edit, true);
        self.undone.clear();
        self.open_to_merge = false;
        self.done.push(edit);
        Ok(())
    }

    /// The runs of points that look like GPS spikes and that the visitor has not turned down, each with
    /// what removing exactly those points would do to the distance and the ascent and descent: the change
    /// is measured by removing the run, measuring the trip as [`Editor::stats`] does, and taking the run back.
    /// So the numbers are the ones the trip would have, to the last bit, not an estimate. At most
    /// [`MAX_SPIKES`](crate::spikes::MAX_SPIKES) are given, in order along the line; the ones turned down
    /// do not count towards that. [`Editor::offer`] also says whether there are others.
    pub fn suggestions(&mut self) -> Vec<Suggestion> {
        self.offer(None).items
    }

    /// What [`Editor::suggestions`] gives, and whether there are more spikes than it holds.
    ///
    /// `known` is the totals of [`Editor::stats`] as they are now, for a caller that has just measured the
    /// trip, so that they are not worked out a second time; `None` measures them when they are needed.
    ///
    /// Measuring a run costs a measurement of the whole trip (about 4 ms at 100,000 points), so what was
    /// measured is kept for as long as the trip is the same: turning a suggestion down changes no point, and
    /// the others are then answered from memory; only one that has come into view is measured.
    pub fn offer(&mut self, known: Option<&Totals>) -> Suggestions {
        let spikes = self.open_spikes();
        if self.effects_of != self.version {
            self.effects.clear();
            self.effects_of = self.version;
        }
        let version = self.version;
        let mut before: Option<Option<Totals>> = known.map(|totals| Some(totals.clone()));
        let change = |after: Option<f64>, before: Option<f64>| Some(after? - before?);
        let mut items = Vec::with_capacity(spikes.found.len());
        for spike in spikes.found {
            let key = (spike.first, spike.count);
            if let Some(kept) = self.effects.get(&key) {
                items.push(*kept);
                continue;
            }
            let before = before.get_or_insert_with(|| measure_track(&self.trip.segments, &mut self.memos).totals);
            let (Some(before), Ok(edit)) = (before.as_ref(), self.plan_removal(spike.first, spike.count)) else {
                continue;
            };
            self.run(&edit, true);
            let after = measure_track(&self.trip.segments, &mut self.memos).totals;
            self.run(&edit, false);
            let Some(after) = after else { continue };
            let suggestion = Suggestion {
                first: spike.first,
                count: spike.count,
                offset_m: spike.offset_m,
                basis: spike.basis,
                distance_change_m: after.distance_m - before.distance_m,
                ascent_change_m: change(after.ascent_m, before.ascent_m),
                descent_change_m: change(after.descent_m, before.descent_m),
            };
            self.effects.insert(key, suggestion);
            items.push(suggestion);
        }
        // Taking a run out and back changed nothing: it is the same trip, and what was kept is still true.
        self.version = version;
        Suggestions {
            items,
            more: spikes.more,
        }
    }

    /// Removes the run of the suggestion that starts at point `first`, as one step. Refused with
    /// [`EditError::NoSuchSuggestion`] when none starts there *now*: the point may have been a suggestion
    /// when the page was told, and an edit since has changed that, which must never remove other points.
    pub fn accept_suggestion(&mut self, first: usize) -> Result<(), EditError> {
        let spike = self
            .open_spikes()
            .found
            .into_iter()
            .find(|spike| spike.first == first)
            .ok_or(EditError::NoSuchSuggestion)?;
        self.apply(Op::DeleteRange {
            at: spike.first,
            count: spike.count,
        })
    }

    /// Removes the runs of every open suggestion as **one** step, and returns how many points went.
    /// Refused as [`EditError::Unchanged`] when there is none.
    pub fn accept_all_suggestions(&mut self) -> Result<usize, EditError> {
        let runs: Vec<(usize, usize)> = self
            .open_spikes()
            .found
            .iter()
            .map(|spike| (spike.first, spike.count))
            .collect();
        self.remove_runs(&runs)?;
        Ok(runs.iter().map(|run| run.1).sum())
    }

    /// Turns the suggestion that starts at point `first` down: it is not offered again unless an edit changes
    /// the points of its run. Not an edit, so not a step of the history, and an undo does not bring it back.
    pub fn dismiss_suggestion(&mut self, first: usize) -> Result<(), EditError> {
        let spike = self
            .open_spikes()
            .found
            .into_iter()
            .find(|spike| spike.first == first)
            .ok_or(EditError::NoSuchSuggestion)?;
        let (segment, place) = self.locate(spike.first)?;
        let run = &self.trip.segments[segment].points[place..place + spike.count];
        self.dismissed.insert(dismissal(run));
        Ok(())
    }

    /// The spikes of the trip as it is, without the dismissed ones. A dismissed run is left out while the
    /// spikes are found, so it does not use up the limit.
    fn open_spikes(&self) -> Spikes {
        // A drawn route has no GPS: a detour the visitor drew is the route, not a spike to take out.
        if self.drawing {
            return Spikes {
                found: Vec::new(),
                more: false,
            };
        }
        if self.dismissed.is_empty() {
            return find_spikes_where(&self.trip, |_| false);
        }
        find_spikes_where(&self.trip, |run| self.dismissed.contains(&dismissal(run)))
    }

    /// How many points the history holds, which is what it costs: about 100 bytes each.
    pub fn history_points(&self) -> usize {
        fn points(edit: &Edit) -> usize {
            match edit {
                Edit::Details(_) | Edit::Waypoint { .. } => 0,
                Edit::Points { remove, insert, .. } => remove.len() + insert.len(),
                Edit::Segments { remove, insert, .. } => {
                    remove.iter().chain(insert).map(|segment| segment.points.len()).sum()
                }
                Edit::Break { .. } | Edit::Reverse(_) | Edit::Relocate { .. } => 0,
                Edit::Sequence(edits) => edits.iter().map(points).sum(),
            }
        }
        self.done.iter().chain(&self.undone).map(points).sum()
    }

    /// The segment and the place in it of the point at `index` in the line.
    fn locate(&self, index: usize) -> Result<(usize, usize), EditError> {
        let mut rest = index;
        for (segment, part) in self.trip.segments.iter().enumerate() {
            if rest < part.points.len() {
                return Ok((segment, rest));
            }
            rest -= part.points.len();
        }
        Err(EditError::NoSuchPoint)
    }

    /// How many points the line has.
    fn point_count(&self) -> usize {
        self.trip.segments.iter().map(|segment| segment.points.len()).sum()
    }

    /// The step an edit is, checked against the trip as it is. Changes nothing.
    fn plan(&self, op: Op) -> Result<Edit, EditError> {
        match op {
            Op::Move { at, lon, lat, .. } => self.plan_move(at, lon, lat, None),
            Op::MoveTo { at, lon, lat, ele, .. } => self.plan_move(at, lon, lat, ele),
            Op::Append { at, lon, lat, ele } => {
                check_place(lon, lat)?;
                let point = self.drawn_point(lon, lat, ele);
                match self.segment_end_before(at)? {
                    // Nothing before it: the first point of a trip with no segment (an opened file with segments never
                    // gets here).
                    None if self.trip.segments.is_empty() => Ok(Edit::Segments {
                        at: 0,
                        remove: Vec::new(),
                        insert: vec![Segment { points: vec![point] }],
                    }),
                    None => Err(EditError::NotAtSegmentEnd),
                    Some(segment) => Ok(Edit::Points {
                        segment,
                        at: self.trip.segments[segment].points.len(),
                        remove: Vec::new(),
                        insert: vec![point],
                    }),
                }
            }
            Op::NewSegment { at, lon, lat, ele } => {
                check_place(lon, lat)?;
                let point = self.drawn_point(lon, lat, ele);
                Ok(Edit::Segments {
                    at: self.segment_end_before(at)?.map_or(0, |segment| segment + 1),
                    remove: Vec::new(),
                    insert: vec![Segment { points: vec![point] }],
                })
            }
            Op::Split { at } => {
                let (segment, place) = self.locate(at)?;
                if place + 1 == self.trip.segments[segment].points.len() {
                    return Err(EditError::NoLegAfter);
                }
                Ok(Edit::Break {
                    segment,
                    at: place + 1,
                    makes: true,
                })
            }
            Op::Connect { at, to } => self.plan_connection(at.min(to), at.max(to)),
            Op::Merge { at } => {
                let (segment, place) = self.locate(at)?;
                let length = self.trip.segments[segment].points.len();
                if place + 1 != length || segment + 1 == self.trip.segments.len() {
                    return Err(EditError::NoBreakAfter);
                }
                Ok(Edit::Break {
                    segment,
                    at: length,
                    makes: false,
                })
            }
            Op::Insert { after, lon, lat } => self.plan_insert(after, lon, lat, None),
            Op::InsertAt { after, lon, lat, ele } => self.plan_insert(after, lon, lat, ele),
            Op::Delete { at } => self.plan_removal(at, 1),
            Op::DeleteRange { at, count } => self.plan_removal(at, count),
            Op::TrimStart { at } => {
                let (segment, place) = self.locate(at)?;
                if at == 0 {
                    return Err(EditError::Unchanged);
                }
                let mut steps = Vec::new();
                // The part of the segment before the point first, while its number is still right...
                if place > 0 {
                    steps.push(Edit::Points {
                        segment,
                        at: 0,
                        remove: self.trip.segments[segment].points[..place].to_vec(),
                        insert: Vec::new(),
                    });
                }
                // ...then the segments before it.
                if segment > 0 {
                    steps.push(Edit::Segments {
                        at: 0,
                        remove: self.trip.segments[..segment].to_vec(),
                        insert: Vec::new(),
                    });
                }
                Ok(Edit::Sequence(steps))
            }
            Op::TrimEnd { at } => {
                let (segment, place) = self.locate(at)?;
                if at + 1 == self.point_count() {
                    return Err(EditError::Unchanged);
                }
                let mut steps = Vec::new();
                if place + 1 < self.trip.segments[segment].points.len() {
                    steps.push(Edit::Points {
                        segment,
                        at: place + 1,
                        remove: self.trip.segments[segment].points[place + 1..].to_vec(),
                        insert: Vec::new(),
                    });
                }
                if segment + 1 < self.trip.segments.len() {
                    steps.push(Edit::Segments {
                        at: segment + 1,
                        remove: self.trip.segments[segment + 1..].to_vec(),
                        insert: Vec::new(),
                    });
                }
                Ok(Edit::Sequence(steps))
            }
        }
    }

    /// Bring the chosen ends together at the earlier stroke's place. History holds only indices.
    fn plan_connection(&self, low: usize, high: usize) -> Result<Edit, EditError> {
        let (a, x) = self.locate(low)?;
        let (b, y) = self.locate(high)?;
        let len = self.trip.segments[a].points.len();
        if a == b || (x != 0 && x + 1 != len) || (y != 0 && y + 1 != self.trip.segments[b].points.len()) {
            return Err(EditError::NotAtSegmentEnd);
        }
        let join = Edit::Break {
            segment: a,
            at: len,
            makes: false,
        };
        if b == a + 1 && x + 1 == len && y == 0 {
            return Ok(join);
        }
        // Reordering a recording would also reorder timestamps and sensor readings.
        if !self.drawing {
            return Err(EditError::NoBreakAfter);
        }
        let mut steps = Vec::new();
        if x + 1 != len {
            steps.push(Edit::Reverse(a));
        }
        if y != 0 {
            steps.push(Edit::Reverse(b));
        }
        if b != a + 1 {
            steps.push(Edit::Relocate { from: b, to: a + 1 });
        }
        steps.push(join);
        Ok(Edit::Sequence(steps))
    }

    /// The step that puts a point between `after` and the next; `ele` is the height the page looked up there, if it did.
    fn plan_insert(&self, after: usize, lon: f64, lat: f64, ele: Option<f64>) -> Result<Edit, EditError> {
        check_place(lon, lat)?;
        let (segment, place) = self.locate(after)?;
        let points = &self.trip.segments[segment].points;
        let Some(next) = points.get(place + 1) else {
            return Err(EditError::NoLegAfter);
        };
        let mut point = inserted_point(&points[place], next, lon, lat);
        // In a drawing the terrain's height is the truest there is; the neighbours' serves where it has none.
        if let Some(height) = ele.filter(|ele| self.drawing && ele.is_finite()) {
            point.ele = Some(height);
            point.marks = point.marks.with(Marks::ELE_COMPUTED);
        }
        Ok(Edit::Points {
            segment,
            at: place + 1,
            remove: Vec::new(),
            insert: vec![point],
        })
    }

    /// The step that puts point `at` at a new place; `ele` is the height the page looked up there, if it did.
    fn plan_move(&self, at: usize, lon: f64, lat: f64, ele: Option<f64>) -> Result<Edit, EditError> {
        check_place(lon, lat)?;
        let (segment, place) = self.locate(at)?;
        let old = &self.trip.segments[segment].points[place];
        let height = ele.filter(|ele| ele.is_finite());
        let same_place = (old.lon, old.lat) == (lon, lat);
        // In a drawing every height is the page's look-up, so a move that finds the same one at the same place is nothing.
        if same_place && (!self.drawing || old.ele == height) {
            return Err(EditError::Unchanged);
        }
        let mut moved = old.clone();
        (moved.lon, moved.lat) = (lon, lat);
        // A move that ends where the point began (a nudge north and then south) still leaves the point
        // marked moved: the mark says the visitor touched it, not that it is somewhere else, and
        // undo is what takes it back to untouched.
        moved.marks = moved.marks.with(Marks::MOVED);
        if self.drawing {
            // A drawn point's height is the terrain's at its place: the one the page looked up, and unknown (not
            // worked out from the neighbours, not the old place's) when it found none.
            moved.ele = height;
            moved.marks = if height.is_some() {
                moved.marks.with(Marks::ELE_COMPUTED)
            } else {
                moved.marks.without(Marks::ELE_COMPUTED)
            };
        } else if moved.marks.contains(Marks::ELE_COMPUTED) {
            // A height the editor worked out for the old place is wrong for the new one: it is worked out again from
            // the neighbours, as an insert would. Only where that gives none (the end of a segment, neighbours with
            // no height) does the page's look-up serve. A height the recorder measured is never touched.
            let points = &self.trip.segments[segment].points;
            let worked = match (place.checked_sub(1).map(|i| &points[i]), points.get(place + 1)) {
                (Some(before), Some(after)) => interpolated_height(before, after, &moved),
                _ => None,
            };
            moved.ele = worked.or(height);
            moved.marks = if moved.ele.is_some() {
                moved.marks
            } else {
                moved.marks.without(Marks::ELE_COMPUTED)
            };
        }
        Ok(Edit::Points {
            segment,
            at: place,
            remove: vec![old.clone()],
            insert: vec![moved],
        })
    }

    /// The segment whose last point comes just before place `at` in the line: `Some` when it is that, `None` when `at` is 0,
    /// and an error when a new point there would be in the middle of a segment (or the trip cannot be drawn on).
    fn segment_end_before(&self, at: usize) -> Result<Option<usize>, EditError> {
        if !self.editable() {
            return Err(EditError::NoSuchPoint);
        }
        let Some(last) = at.checked_sub(1) else {
            return Ok(None);
        };
        let (segment, place) = self.locate(last)?;
        if place + 1 == self.trip.segments[segment].points.len() {
            Ok(Some(segment))
        } else {
            Err(EditError::NotAtSegmentEnd)
        }
    }

    /// A point the visitor draws at `lon`, `lat`: no time and no sensors, and the height the page looked up if
    /// it has one, marked as computed. In a drawn route the point is not marked as inserted (they all are).
    fn drawn_point(&self, lon: f64, lat: f64, ele: Option<f64>) -> Point {
        let mut point = Point::new(lat, lon);
        point.marks = if self.drawing { Marks::NONE } else { Marks::INSERTED };
        point.ele = ele.filter(|ele| ele.is_finite());
        if point.ele.is_some() {
            point.marks = point.marks.with(Marks::ELE_COMPUTED);
        }
        point
    }

    /// The step that removes `count` points from `at` on: they must lie in one segment. A segment that
    /// loses all its points goes with it, and the segments around it stay apart.
    fn plan_removal(&self, at: usize, count: usize) -> Result<Edit, EditError> {
        let (segment, place) = self.locate(at)?;
        if count == 0 {
            return Err(EditError::Unchanged);
        }
        let points = &self.trip.segments[segment].points;
        let end = place
            .checked_add(count)
            .filter(|end| *end <= points.len())
            .ok_or(EditError::RangeAcrossBreak)?;
        if count < points.len() {
            return Ok(Edit::Points {
                segment,
                at: place,
                remove: points[place..end].to_vec(),
                insert: Vec::new(),
            });
        }
        // A file keeps a point. A drawing may be empty: it began so, and undo brings the point back.
        if self.trip.segments.len() == 1 && !self.drawing {
            return Err(EditError::LastPoint);
        }
        Ok(Edit::Segments {
            at: segment,
            remove: vec![self.trip.segments[segment].clone()],
            insert: Vec::new(),
        })
    }

    /// The steps that remove `runs`, which are sorted from the last to the first and do not overlap, one
    /// step to be run after the other in this order. The runs of one segment are taken together: when they
    /// cover all its points (two runs side by side, say) the segment goes with them, as it does for one run
    /// that covers it, and no empty segment is left.
    fn plan_runs(&self, runs: &[(usize, usize)]) -> Result<Vec<Edit>, EditError> {
        let mut located = Vec::with_capacity(runs.len());
        let mut removed_from: BTreeMap<usize, usize> = BTreeMap::new();
        for &(at, count) in runs {
            let (segment, place) = self.locate(at)?;
            if count == 0 {
                return Err(EditError::Unchanged);
            }
            let len = self.trip.segments[segment].points.len();
            let end = place
                .checked_add(count)
                .filter(|end| *end <= len)
                .ok_or(EditError::RangeAcrossBreak)?;
            located.push((segment, place, end));
            *removed_from.entry(segment).or_default() += count;
        }
        let mut steps = Vec::with_capacity(located.len());
        let mut whole_segment_done = None;
        for (segment, place, end) in located {
            let points = &self.trip.segments[segment].points;
            if removed_from[&segment] == points.len() {
                // The runs of this segment are next to each other in `runs`: the segment goes once.
                if whole_segment_done != Some(segment) {
                    whole_segment_done = Some(segment);
                    steps.push(Edit::Segments {
                        at: segment,
                        remove: vec![self.trip.segments[segment].clone()],
                        insert: Vec::new(),
                    });
                }
                continue;
            }
            steps.push(Edit::Points {
                segment,
                at: place,
                remove: points[place..end].to_vec(),
                insert: Vec::new(),
            });
        }
        Ok(steps)
    }

    /// Does `edit` to the trip and its memory, or, with `forward` false, takes it back.
    fn run(&mut self, edit: &Edit, forward: bool) {
        // Only the line affects cached GPS spike measurements.
        if !matches!(edit, Edit::Details(_) | Edit::Waypoint { .. }) {
            self.version += 1;
        }
        match edit {
            Edit::Details(change) => {
                let details = if forward { &change.after } else { &change.before };
                self.trip.name.clone_from(&details.name);
                self.trip.description.clone_from(&details.description);
            }
            Edit::Waypoint { at, change } => {
                let (out, put) = if forward {
                    (&change.before, &change.after)
                } else {
                    (&change.after, &change.before)
                };
                self.trip
                    .waypoints
                    .splice(*at..*at + usize::from(out.is_some()), put.iter().cloned());
            }
            Edit::Points {
                segment,
                at,
                remove,
                insert,
            } => {
                let (out, put) = if forward { (remove, insert) } else { (insert, remove) };
                let points = &mut self.trip.segments[*segment].points;
                points.splice(*at..*at + out.len(), put.iter().cloned());
                self.memos[*segment].spliced(&self.trip.segments[*segment].points, *at, out, put.len());
            }
            Edit::Segments { at, remove, insert } => {
                let (out, put) = if forward { (remove, insert) } else { (insert, remove) };
                self.trip.segments.splice(*at..*at + out.len(), put.iter().cloned());
                self.memos.splice(
                    *at..*at + out.len(),
                    put.iter().map(|segment| Memo::build(&segment.points)),
                );
            }
            Edit::Reverse(segment) => {
                let points = &mut self.trip.segments[*segment].points;
                points.reverse();
                self.memos[*segment] = Memo::build(points);
            }
            Edit::Relocate { from, to } => {
                let (from, to) = if forward { (*from, *to) } else { (*to, *from) };
                let segment = self.trip.segments.remove(from);
                let memo = self.memos.remove(from);
                self.trip.segments.insert(to, segment);
                self.memos.insert(to, memo);
            }
            Edit::Break { segment, at, makes } => {
                if *makes == forward {
                    // Split: the points from `at` on become a segment of their own, after this one.
                    let tail = self.trip.segments[*segment].points.split_off(*at);
                    let head = &self.trip.segments[*segment].points;
                    self.memos[*segment].spliced(head, *at, &tail, 0);
                    let memo = Memo::build(&tail);
                    self.trip.segments.insert(*segment + 1, Segment { points: tail });
                    self.memos.insert(*segment + 1, memo);
                } else {
                    // Join: the next segment's points are put after this one's, and its own memory goes.
                    let tail = self.trip.segments.remove(*segment + 1);
                    self.memos.remove(*segment + 1);
                    let joined = tail.points.len();
                    let points = &mut self.trip.segments[*segment].points;
                    points.extend(tail.points);
                    self.memos[*segment].spliced(&self.trip.segments[*segment].points, *at, &[], joined);
                }
            }
            Edit::Sequence(steps) => {
                if forward {
                    steps.iter().for_each(|step| self.run(step, true));
                } else {
                    steps.iter().rev().for_each(|step| self.run(step, false));
                }
            }
        }
    }
}

/// Apply the GPX writer's character rules and the reader's whitespace rules before comparing a field.
fn field(value: &str) -> Option<String> {
    let text = value.trim_matches(|c: char| c.is_whitespace() || !crate::write::xml_character(c));
    (!text.is_empty()).then(|| text.chars().filter(|c| crate::write::xml_character(*c)).collect())
}

/// Refuses a place that is not on the earth.
fn check_place(lon: f64, lat: f64) -> Result<(), EditError> {
    if lat.is_finite() && lon.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon) {
        Ok(())
    } else {
        Err(EditError::NotAPlace)
    }
}

/// A new point at `lon`, `lat` between `before` and `after`: marked, with no time and no sensors, and
/// a height in proportion to the distance from each if both have one.
fn inserted_point(before: &Point, after: &Point, lon: f64, lat: f64) -> Point {
    let mut point = Point::new(lat, lon);
    point.marks = Marks::INSERTED;
    point.ele = interpolated_height(before, after, &point);
    if point.ele.is_some() {
        point.marks = point.marks.with(Marks::ELE_COMPUTED);
    }
    point
}

/// The height `point` has on the straight line in height between `before` and `after`, in proportion to
/// its distance from each; none unless both have one.
fn interpolated_height(before: &Point, after: &Point, point: &Point) -> Option<f64> {
    let (from, to) = (known_height(before)?, known_height(after)?);
    let (behind, ahead) = (distance_m(before, point), distance_m(point, after));
    let share = if behind + ahead > 0.0 {
        behind / (behind + ahead)
    } else {
        0.5
    };
    Some(from + (to - from) * share)
}
