//! Following the ground, without a question, where no key can say: a route whose key is new and a route of the
//! baseline whose identity nobody has taken, on much the same segments.
//!
//! | The two | Followed when they share at least half of |
//! | --- | --- |
//! | two stretches of one number | the smaller |
//! | any other two of one number | the larger |
//! | of two numbers, one of them a stretch | the larger |
//!
//! **No question is silenced by it.** While a question about an identity is unanswered, that identity is not followed
//! anywhere, and the route it is asked of follows no other ground. Once it is answered no, both are free to. That is so
//! of a question about a key and of one about ground that moved. The latter are worked out here on the assignment as it
//! stands before anything is followed, where what no route has kept or taken back has lost its ground: once a path
//! without a name had taken an identity, nothing would be asked about the trail that got a real number.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

use super::{Answers, Assigned, Comparison, Hash16, Known, holders};

impl Comparison<'_> {
    /// Gives the routes still without an identity that of the baseline's route on their ground. Pairs of one number go
    /// first, then those that share the most, then those of the same kind, then the older identity; what is left is
    /// settled by the routes themselves, so that no order decides anything.
    pub(super) fn follow(&self, answers: &Answers, assigned: &mut [Assigned], taken: &mut HashSet<i64>) {
        let new: Vec<usize> = (0..self.candidate.len())
            .filter(|&at| assigned[at] == Assigned::New)
            .collect();
        // Both ends of a question that nobody has answered wait for the answer.
        let (mut waiting, mut held_back) = (HashSet::new(), HashSet::new());
        for &at in &new {
            let route = &self.candidate[at].route;
            for (_, identity, _) in self.offered(at) {
                if !taken.contains(&identity) && !answers.denied(identity, route) {
                    waiting.insert(at);
                    held_back.insert(identity);
                }
            }
        }
        for doubt in self.moves(assigned, &holders(assigned)) {
            if !answers.denied(doubt.from, &self.candidate[doubt.to].route) {
                waiting.insert(doubt.to);
                held_back.insert(doubt.from);
            }
        }

        // The routes of the baseline that can be followed, by their segments.
        let mut on: HashMap<Hash16, Vec<&Known>> = HashMap::new();
        for known in &self.baseline.routes {
            if taken.contains(&known.identity) || held_back.contains(&known.identity) {
                continue;
            }
            for segment in &known.route.segments {
                on.entry(*segment).or_default().push(known);
            }
        }

        let mut pairs = Vec::new();
        for at in new.into_iter().filter(|at| !waiting.contains(at)) {
            let members = &self.candidate[at];
            let now = &members.route;
            let mut sharing: HashMap<i64, (&Known, usize)> = HashMap::new();
            for known in members.segments.iter().filter_map(|segment| on.get(segment)).flatten() {
                sharing.entry(known.identity).or_insert((known, 0)).1 += 1;
            }
            let lowest = members.segments.iter().min().copied();
            for (identity, (known, shared)) in sharing {
                let was = &known.route.route;
                let within = now.number_of() == was.number_of();
                if now.family != was.family || !(within || now.is_stretch || was.is_stretch) {
                    continue;
                }
                let (here, there) = (members.segments.len(), known.route.segments.len());
                let whole = if within && now.is_stretch && was.is_stretch {
                    here.min(there)
                } else {
                    here.max(there)
                };
                // A correction reaches this: `routes:correct --own` on a real number's route, then a file where only
                // its name is corrected. The correction goes with the name, nothing is asked, the two share all their
                // ground, and only this keeps the old identity from coming back.
                if shared * 2 < whole || answers.denied(identity, now) {
                    continue;
                }
                let order = (
                    !within,
                    Reverse(shared),
                    now.is_stretch != was.is_stretch,
                    identity,
                    lowest,
                    now.slot(),
                    now.content,
                );
                pairs.push((order, at, identity));
            }
        }
        pairs.sort_unstable();

        for (_, at, identity) in pairs {
            if assigned[at] == Assigned::New && taken.insert(identity) {
                assigned[at] = Assigned::Followed(identity);
            }
        }
    }
}
