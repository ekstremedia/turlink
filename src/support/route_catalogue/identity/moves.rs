//! The doubts about segments that have left one key for another.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use super::{Assigned, Comparison, Doubt, DoubtKind, Hash16, Members, Route};

/// A route that segments can have come from.
struct Source<'a> {
    identity: i64,
    route: &'a Members,
    /// `None` is a route of the baseline.
    withdrawn_in: Option<i64>,
}

/// How many segments went from a source to a candidate route, by the index of either.
type Transfers = BTreeMap<(usize, usize), usize>;

impl Comparison<'_> {
    /// The doubts about segments that left one key for another, from a route of the baseline or a withdrawn one.
    /// A segment counts only when the route that has that identity now is without it: a new route laid along an
    /// existing one moves nothing.
    pub(super) fn moves(&self, assigned: &[Assigned], holder: &HashMap<i64, usize>) -> Vec<Doubt> {
        let sources = self.sources();
        let lost_by = self.lost_by(&sources, holder);
        let transfers = self.transfers(assigned, &sources, &lost_by);

        // Where each source went and where each candidate route came from, its own continuation included.
        let mut destinations: HashMap<usize, BTreeSet<usize>> = HashMap::new();
        let mut origins: HashMap<usize, BTreeSet<usize>> = HashMap::new();
        let continuations = sources
            .iter()
            .enumerate()
            .filter_map(|(at, source)| holder.get(&source.identity).map(|&to| (at, to)));
        for (source, at) in transfers.keys().copied().chain(continuations) {
            destinations.entry(source).or_default().insert(at);
            origins.entry(at).or_default().insert(source);
        }

        transfers
            .into_iter()
            .filter(|&((source, to), _)| is_asked_about(&sources[source], &self.candidate[to].route))
            .map(|((source, to), shared)| Doubt {
                kind: kind_of_move(
                    &sources[source].route.route,
                    &self.candidate[to].route,
                    destinations[&source].len() > 1,
                    origins[&to].len() > 1,
                ),
                from: sources[source].identity,
                to,
                shared,
            })
            .collect()
    }

    fn sources(&self) -> Vec<Source<'_>> {
        let baseline = self.baseline.routes.iter().map(|known| Source {
            identity: known.identity,
            route: &known.route,
            withdrawn_in: None,
        });
        let withdrawn = self.baseline.withdrawn.iter().map(|gone| Source {
            identity: gone.identity,
            route: &gone.route,
            withdrawn_in: Some(gone.withdrawn_in),
        });

        baseline.chain(withdrawn).collect()
    }

    /// The sources that have lost each segment. A withdrawn one counts only for ground no route of the baseline
    /// has, and of several the last to be withdrawn.
    fn lost_by(&self, sources: &[Source], holder: &HashMap<i64, usize>) -> HashMap<Hash16, Vec<usize>> {
        let routes = self.baseline.routes.iter();
        let in_baseline: HashSet<&Hash16> = routes.flat_map(|known| &known.route.segments).collect();
        let mut lost_by: HashMap<Hash16, (Option<i64>, Vec<usize>)> = HashMap::new();
        for (at, source) in sources.iter().enumerate() {
            let keeper = holder.get(&source.identity).map(|&at| &self.candidate[at].segments);
            let lost = source.route.segments.iter().filter(|segment| {
                !keeper.is_some_and(|keeper| keeper.contains(*segment))
                    && (source.withdrawn_in.is_none() || !in_baseline.contains(segment))
            });
            for segment in lost {
                let (last, losers) = lost_by.entry(*segment).or_default();
                if source.withdrawn_in > *last {
                    *last = source.withdrawn_in;
                    losers.clear();
                }
                if source.withdrawn_in == *last {
                    losers.push(at);
                }
            }
        }

        lost_by
            .into_iter()
            .map(|(segment, (_, losers))| (segment, losers))
            .collect()
    }

    /// Where what went from one to the other is half of either.
    fn transfers(&self, assigned: &[Assigned], sources: &[Source], lost_by: &HashMap<Hash16, Vec<usize>>) -> Transfers {
        let mut transfers = Transfers::new();
        for (at, route) in self.candidate.iter().enumerate() {
            // A confirmed route has had its question, and one back exactly as it was asks nothing.
            if matches!(assigned[at], Assigned::Confirmed(_) | Assigned::Restored(_)) {
                continue;
            }
            let held = self.before[at].map(|before| &before.route.segments);
            let mut from: HashMap<usize, usize> = HashMap::new();
            for segment in &route.segments {
                if held.is_none_or(|held| !held.contains(segment)) {
                    for &source in lost_by.get(segment).map_or(&[][..], Vec::as_slice) {
                        *from.entry(source).or_default() += 1;
                    }
                }
            }
            for (source, shared) in from {
                if shared * 2 >= sources[source].route.segments.len() || shared * 2 >= route.segments.len() {
                    transfers.insert((source, at), shared);
                }
            }
        }

        transfers
    }
}

/// Whether a person is asked about ground that went from there to here. **Never about a stretch**, which is told
/// apart by its ground, nor about ground that passes between the routes of one number now: it is the number's own.
/// Nor about ground that passes now between a keeper's made-up numbers under one name: a batch number says nothing.
fn is_asked_about(source: &Source, to: &Route) -> bool {
    let from = &source.route.route;

    !from.is_stretch
        && !to.is_stretch
        && (source.withdrawn_in.is_some()
            || (!from.is_batch_mate(to) && (from.number_of() != to.number_of() || from.name == to.name)))
}

/// Organisations are compared and not keepers, so that a made-up number that becomes a real one is `renumbered`.
fn kind_of_move(old: &Route, new: &Route, split: bool, merged: bool) -> DoubtKind {
    // A withdrawn route that had the candidate's own number, or one that says no more than it.
    if old.number_of() == new.number_of() || old.is_batch_mate(new) {
        DoubtKind::Returned
    } else if split {
        DoubtKind::Split
    } else if merged {
        DoubtKind::Merge
    } else if old.family == new.family && old.number == new.number {
        DoubtKind::MaintainerChanged
    } else if old.family == new.family && old.organisation == new.organisation {
        DoubtKind::Renumbered
    } else {
        DoubtKind::Rekeyed
    }
}
