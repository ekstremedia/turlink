//! Which public identity each route of a candidate carries (`docs/route-catalogue.md`, "Identities").
//!
//! A route's number is only its maintainer's, and can be reused, changed, split or merged, and its name corrected, so
//! the key alone never decides. [`resolve`] compares the candidate with its baseline by the segments they hold, and
//! keeps an identity only where continuity is evident. What a person should look at becomes a [`Doubt`]: "is the route
//! with this key and this content that identity?"
//!
//! **A made-up number carries no identity where a route has a name**: between a keeper's made-up numbers under one
//! name, the ground says which route is which, and nothing is asked.
//!
//! **A stretch has no key** ([`Route::key`]): nameless segments that hang together are told apart by their ground, so
//! its identity follows that ground and nothing is ever asked about it.
//!
//! The result depends on the candidate, the baseline and the answers given against that baseline, and on nothing
//! else. Nothing here reads or writes: `stage` does.

mod ground;
mod moves;

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

/// A segment or a text as a fingerprint.
pub type Hash16 = [u8; 16];
/// A canonical content hash.
pub type Content = [u8; 32];
/// Family, keeper, number and name.
pub type Key = (i16, Hash16, Hash16, Option<Hash16>);
/// Family, keeper and number: what the source calls a route. Several routes can have one.
type Number = (i16, Hash16, Hash16);
/// A number, a name and whether it is a stretch.
type Slot = (Number, Option<Hash16>, bool);
/// Family, keeper and name: the routes of one name under a keeper's made-up numbers.
type Batches = (i16, Hash16, Hash16);

/// A route's key and content.
#[derive(Debug, Clone)]
pub struct Route {
    pub family: i16,
    /// Under whom the number is kept ([`super::key::keeper`]).
    pub maintainer: Hash16,
    /// The organisation the keeper names, to say what has changed of a key.
    pub organisation: Hash16,
    pub number: Hash16,
    /// `None` for a route without a name.
    pub name: Option<Hash16>,
    /// The number was given by its maintainer, so it holds a route together.
    pub is_real: bool,
    /// Nameless segments that hang together.
    pub is_stretch: bool,
    pub content: Content,
}

impl Route {
    /// What finds it from one generation to the next. A stretch has none.
    pub fn key(&self) -> Option<Key> {
        (!self.is_stretch).then_some((self.family, self.maintainer, self.number, self.name))
    }

    /// A route with a name under a made-up number: it is compared by its ground, whatever its number.
    pub fn is_batch(&self) -> bool {
        self.batches().is_some()
    }

    fn number_of(&self) -> Number {
        (self.family, self.maintainer, self.number)
    }

    fn slot(&self) -> Slot {
        (self.number_of(), self.name, self.is_stretch)
    }

    /// Of a route with a name under a made-up number: what it shares with the others that its number says nothing
    /// apart from.
    fn batches(&self) -> Option<Batches> {
        self.name
            .filter(|_| !self.is_real && !self.is_stretch)
            .map(|name| (self.family, self.maintainer, name))
    }

    /// The two are under made-up numbers of one keeper and family, with one name.
    fn is_batch_mate(&self, other: &Route) -> bool {
        self.batches().is_some() && self.batches() == other.batches()
    }

    /// The same number, name and kind with the same content.
    fn is_exactly(&self, other: &Route) -> bool {
        self.slot() == other.slot() && self.content == other.content
    }
}

/// A route with the segments it holds. A segment that is the same one has the same name in the candidate and the
/// baseline (the caller decides that).
#[derive(Debug, Clone)]
pub struct Members {
    pub route: Route,
    pub segments: HashSet<Hash16>,
}

impl Members {
    fn shared(&self, other: &Members) -> usize {
        self.segments.intersection(&other.segments).count()
    }

    /// The two share at least half of the smaller one's segments, so a route that grew or was shortened
    /// continues and a number put on other ground does not.
    fn continues(&self, before: &Members) -> bool {
        let shared = self.shared(before);

        shared > 0 && shared * 2 >= self.segments.len().min(before.segments.len())
    }

    /// They share at least half of the larger one's: less is continuity a person should look at.
    fn closely_continues(&self, before: &Members) -> bool {
        self.shared(before) * 2 >= self.segments.len().max(before.segments.len())
    }
}

/// A route of the baseline, with the identity it has.
#[derive(Debug, Clone)]
pub struct Known {
    pub identity: i64,
    pub route: Members,
}

/// An identity the baseline knows and has no route for, as the route it last was.
#[derive(Debug, Clone)]
pub struct Withdrawn {
    pub identity: i64,
    pub route: Members,
    /// The generation it was first gone from: of two that held a segment, the later one had it last.
    pub withdrawn_in: i64,
}

/// What a candidate is compared with. Empty when it is compared with nothing.
#[derive(Debug, Clone, Default)]
pub struct Baseline {
    pub routes: Vec<Known>,
    pub withdrawn: Vec<Withdrawn>,
}

impl Baseline {
    /// Every identity it holds or has withdrawn.
    pub fn identities(&self) -> HashSet<i64> {
        let held = self.routes.iter().map(|known| known.identity);

        held.chain(self.withdrawn.iter().map(|gone| gone.identity)).collect()
    }
}

/// Why a person has to look at a route. Stored by [`DoubtKind::code`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum DoubtKind {
    /// The same key on other segments.
    ReusedNumber,
    /// A withdrawn key, or a withdrawn route of this number, is back with other content.
    Returned,
    Renumbered,
    MaintainerChanged,
    /// Both the maintainer and the number, or the family, changed.
    Rekeyed,
    /// Segments of one route are now in several.
    Split,
    /// Segments of several routes are now in one.
    Merge,
    /// The route continues, and less than half of the larger of the two is shared. It keeps the identity unless a
    /// person says no.
    WeakContinuity,
}

impl DoubtKind {
    pub fn code(self) -> &'static str {
        match self {
            Self::ReusedNumber => "reused_number",
            Self::Returned => "returned",
            Self::Renumbered => "renumbered",
            Self::MaintainerChanged => "maintainer_changed",
            Self::Rekeyed => "rekeyed",
            Self::Split => "split",
            Self::Merge => "merge",
            Self::WeakContinuity => "weak_continuity",
        }
    }
}

/// What a person said, against this baseline, to whether the route with this key and content is that identity.
#[derive(Debug, Clone)]
pub struct Answer {
    /// Grows with every answer to any question. The last one to a question counts.
    pub order: i64,
    pub identity: i64,
    pub key: Key,
    pub content: Content,
    /// `false` is "no, not the same route".
    pub same: bool,
}

/// What became of one candidate route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Assigned {
    /// The baseline's route of the same key, or of the same number where a real one is one route, continuing.
    Kept(i64),
    /// A withdrawn route that is back exactly as it was.
    Restored(i64),
    /// A person confirmed that this route is that identity.
    Confirmed(i64),
    /// The baseline's route on the same ground, followed without a question.
    Followed(i64),
    /// It gets an identity of its own ([`own_identity`]).
    New,
}

impl Assigned {
    pub fn identity(self) -> Option<i64> {
        match self {
            Self::Kept(identity) | Self::Restored(identity) | Self::Confirmed(identity) | Self::Followed(identity) => {
                Some(identity)
            }
            Self::New => None,
        }
    }
}

/// A question for a person: is the candidate route `to` the identity `from`?
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Doubt {
    pub kind: DoubtKind,
    pub from: i64,
    /// Index into the candidate routes.
    pub to: usize,
    pub shared: usize,
}

#[derive(Debug, Clone)]
pub struct Resolution {
    /// In the order of the candidate routes.
    pub assigned: Vec<Assigned>,
    /// Everything there is to ask about the candidate, each route and identity once, whether or not a person has
    /// answered it already.
    pub doubts: Vec<Doubt>,
}

/// Decides which identity each candidate route has: first what a person confirmed, then the routes that continue
/// under their own key, then the withdrawn ones that are back unchanged, then those that only the ground still tells
/// of. The rest get one of their own.
///
/// An identity is given to one route at most, and the order of the routes and the answers decides nothing.
pub fn resolve(candidate: &[Members], baseline: &Baseline, answers: &[Answer]) -> Resolution {
    let comparison = Comparison::new(candidate, baseline);
    let assigned = comparison.assign(&Answers::new(answers));
    let doubts = comparison.doubts(&assigned);

    Resolution { assigned, doubts }
}

/// The identity of its own that a route gets: of those `made` for exactly its key and content, oldest first, the
/// first that is not `known` to the baseline. `None` means that a new one has to be made. So a file staged again gets
/// the same ones, also when more have been made since.
pub fn own_identity(made: &[i64], known: &HashSet<i64>) -> Option<i64> {
    made.iter().copied().find(|identity| !known.contains(identity))
}

/// Which route has each identity that is given.
fn holders(assigned: &[Assigned]) -> HashMap<i64, usize> {
    let given = assigned.iter().enumerate();

    given
        .filter_map(|(at, assigned)| assigned.identity().map(|identity| (identity, at)))
        .collect()
}

/// The last answer to each question.
struct Answers<'a>(HashMap<(i64, Key, Content), &'a Answer>);

impl<'a> Answers<'a> {
    fn new(answers: &'a [Answer]) -> Self {
        let mut last: HashMap<_, &Answer> = HashMap::new();
        for answer in answers {
            let kept = last
                .entry((answer.identity, answer.key, answer.content))
                .or_insert(answer);
            if answer.order > kept.order {
                *kept = answer;
            }
        }

        Self(last)
    }

    /// The questions whose last answer is a yes, the newest first.
    fn confirmed(&self) -> Vec<&'a Answer> {
        let mut yes: Vec<&Answer> = self.0.values().copied().filter(|answer| answer.same).collect();
        yes.sort_unstable_by_key(|answer| Reverse(answer.order));

        yes
    }

    fn denied(&self, identity: i64, route: &Route) -> bool {
        route.key().is_some_and(|key| {
            self.0
                .get(&(identity, key, route.content))
                .is_some_and(|answer| !answer.same)
        })
    }
}

/// A candidate beside its baseline.
struct Comparison<'a> {
    candidate: &'a [Members],
    baseline: &'a Baseline,
    /// The baseline's route that each candidate route is compared with ([`compared`]).
    before: Vec<Option<&'a Known>>,
    /// The withdrawn routes by what they were.
    withdrawn: HashMap<Slot, Vec<&'a Withdrawn>>,
}

/// The baseline's route that each candidate route is compared with: **the one of its number, where a real number is
/// one route both before and now**, whatever it is called, so that a name that is corrected, filled in or taken away
/// is looked at as any other change. **Of a name under made-up numbers, the one on its ground** ([`on_batch_ground`]).
/// Otherwise the one of its key, and for a stretch the one that is exactly it.
pub(super) fn compared<'a>(candidate: &[Members], baseline: &'a Baseline) -> Vec<Option<&'a Known>> {
    let mut by_key: HashMap<Key, &Known> = HashMap::new();
    let mut stretches: HashMap<(Number, Content), &Known> = HashMap::new();
    // `None` where a number is several routes.
    let mut alone: HashMap<Number, Option<&Known>> = HashMap::new();
    for known in &baseline.routes {
        let route = &known.route.route;
        match route.key() {
            Some(key) => _ = by_key.insert(key, known),
            None => _ = stretches.insert((route.number_of(), route.content), known),
        }
        alone
            .entry(route.number_of())
            .and_modify(|only| *only = None)
            .or_insert(Some(known));
    }
    let mut routes: HashMap<Number, usize> = HashMap::new();
    for members in candidate {
        *routes.entry(members.route.number_of()).or_default() += 1;
    }

    let on_ground = on_batch_ground(candidate, baseline);
    let claimed: HashSet<i64> = on_ground.iter().flatten().map(|known| known.identity).collect();

    candidate
        .iter()
        .zip(on_ground)
        .map(|(members, on_ground)| {
            let route = &members.route;
            let only = alone.get(&route.number_of()).copied().flatten().filter(|only| {
                route.is_real && routes[&route.number_of()] == 1 && !route.is_stretch && !only.route.route.is_stretch
            });

            on_ground.or(only).or_else(|| match route.key() {
                // Not one that the ground has given to a mate under another number.
                Some(key) => by_key
                    .get(&key)
                    .copied()
                    .filter(|known| route.batches().is_none() || !claimed.contains(&known.identity)),
                None => stretches.get(&(route.number_of(), route.content)).copied(),
            })
        })
        .collect()
}

/// For each candidate route of a name under made-up numbers, the baseline's route of that keeper and name that it
/// continues, whatever number either is under: the most shared first, then the same number, then the older identity.
/// Each identity is compared with one route.
fn on_batch_ground<'a>(candidate: &[Members], baseline: &'a Baseline) -> Vec<Option<&'a Known>> {
    let mut on: HashMap<(Batches, Hash16), Vec<&Known>> = HashMap::new();
    for known in &baseline.routes {
        if let Some(batches) = known.route.route.batches() {
            for segment in &known.route.segments {
                on.entry((batches, *segment)).or_default().push(known);
            }
        }
    }

    let mut pairs = Vec::new();
    for (at, members) in candidate.iter().enumerate() {
        let Some(batches) = members.route.batches() else {
            continue;
        };
        let mut sharing: HashMap<i64, (&Known, usize)> = HashMap::new();
        let segments = members.segments.iter();
        for known in segments.filter_map(|segment| on.get(&(batches, *segment))).flatten() {
            sharing.entry(known.identity).or_insert((known, 0)).1 += 1;
        }
        let lowest = members.segments.iter().min().copied();
        for (identity, (known, shared)) in sharing {
            if members.continues(&known.route) {
                let renumbered = known.route.route.number != members.route.number;
                let route = &members.route;
                let order = (
                    Reverse(shared),
                    renumbered,
                    identity,
                    lowest,
                    route.number,
                    route.content,
                );
                pairs.push((order, at, known));
            }
        }
    }
    pairs.sort_unstable_by_key(|pair| pair.0);

    let mut found = vec![None; candidate.len()];
    let mut taken = HashSet::new();
    for (_, at, known) in pairs {
        if found[at].is_none() && taken.insert(known.identity) {
            found[at] = Some(known);
        }
    }

    found
}

impl<'a> Comparison<'a> {
    fn new(candidate: &'a [Members], baseline: &'a Baseline) -> Self {
        let mut withdrawn: HashMap<Slot, Vec<&Withdrawn>> = HashMap::new();
        for gone in &baseline.withdrawn {
            withdrawn.entry(gone.route.route.slot()).or_default().push(gone);
        }

        Self {
            candidate,
            baseline,
            before: compared(candidate, baseline),
            withdrawn,
        }
    }

    /// The withdrawn routes that were of this number, name and kind.
    fn withdrawn_as(&self, route: &Route) -> &[&'a Withdrawn] {
        self.withdrawn.get(&route.slot()).map_or(&[], Vec::as_slice)
    }

    fn assign(&self, answers: &Answers) -> Vec<Assigned> {
        let mut assigned = vec![Assigned::New; self.candidate.len()];
        let mut taken = HashSet::new();
        self.confirm(answers, &mut assigned, &mut taken);
        self.keep(answers, &mut assigned, &mut taken);
        self.restore(answers, &mut assigned, &mut taken);
        self.follow(answers, &mut assigned, &mut taken);

        assigned
    }

    /// Gives each route what a person said it is. A yes that finds its route or its identity taken by a newer one
    /// gives way.
    fn confirm(&self, answers: &Answers, assigned: &mut [Assigned], taken: &mut HashSet<i64>) {
        let at_key: HashMap<Key, usize> = (0..)
            .zip(self.candidate)
            .filter_map(|(at, members)| Some((members.route.key()?, at)))
            .collect();
        for yes in answers.confirmed() {
            let at = at_key
                .get(&yes.key)
                .copied()
                .filter(|&at| self.candidate[at].route.content == yes.content);
            if let Some(at) = at
                && assigned[at] == Assigned::New
                && taken.insert(yes.identity)
            {
                assigned[at] = Assigned::Confirmed(yes.identity);
            }
        }
    }

    /// Keeps the identity of every route that continues the one it is compared with.
    fn keep(&self, answers: &Answers, assigned: &mut [Assigned], taken: &mut HashSet<i64>) {
        for (at, members) in self.candidate.iter().enumerate() {
            if let Some(before) = self.before[at]
                && assigned[at] == Assigned::New
                && members.continues(&before.route)
                && !answers.denied(before.identity, &members.route)
                && taken.insert(before.identity)
            {
                assigned[at] = Assigned::Kept(before.identity);
            }
        }
    }

    /// Gives a withdrawn identity to the route that is back exactly as it was; of several the last withdrawn.
    fn restore(&self, answers: &Answers, assigned: &mut [Assigned], taken: &mut HashSet<i64>) {
        for (at, members) in self.candidate.iter().enumerate() {
            if assigned[at] != Assigned::New {
                continue;
            }
            let back = self
                .withdrawn_as(&members.route)
                .iter()
                .filter(|gone| {
                    gone.route.route.is_exactly(&members.route)
                        && !taken.contains(&gone.identity)
                        && !answers.denied(gone.identity, &members.route)
                })
                .max_by_key(|gone| (gone.withdrawn_in, gone.identity));
            if let Some(gone) = back {
                taken.insert(gone.identity);
                assigned[at] = Assigned::Restored(gone.identity);
            }
        }
    }

    /// Everything a person should look at, each route and identity once.
    fn doubts(&self, assigned: &[Assigned]) -> Vec<Doubt> {
        let holder = holders(assigned);
        let mut doubts = self.weakly_kept(assigned);
        doubts.extend(self.own_keys(assigned, &holder));
        doubts.extend(self.moves(assigned, &holder));
        let mut asked = HashSet::new();
        doubts.retain(|doubt| asked.insert((doubt.to, doubt.from)));

        doubts
    }

    /// The doubts about routes that continue under their key with little in common.
    fn weakly_kept(&self, assigned: &[Assigned]) -> Vec<Doubt> {
        let mut doubts = Vec::new();
        for (to, members) in self.candidate.iter().enumerate() {
            if let Some(before) = self.before[to]
                && assigned[to] == Assigned::Kept(before.identity)
                && !members.closely_continues(&before.route)
                // Batches that come and go make a route grow and shrink.
                && !members.route.is_batch_mate(&before.route.route)
            {
                doubts.push(Doubt {
                    kind: DoubtKind::WeakContinuity,
                    from: before.identity,
                    to,
                    shared: members.shared(&before.route),
                });
            }
        }

        doubts
    }

    /// What a route without an identity of a candidate is asked about, where no route has it: the identity of the
    /// one it is compared with, and those withdrawn as what it is. Nothing is asked of a stretch, nor of a route the
    /// baseline has exactly.
    fn offered(&self, to: usize) -> Vec<(DoubtKind, i64, &'a Members)> {
        let candidate: &'a [Members] = self.candidate;
        let members = &candidate[to];
        if members.route.is_stretch || self.is_unchanged(to) {
            return Vec::new();
        }
        let before = self.before[to].map(|before| {
            // It continues, and a person has said no to that.
            let kind = if members.continues(&before.route) {
                DoubtKind::WeakContinuity
            } else {
                DoubtKind::ReusedNumber
            };

            (kind, before.identity, &before.route)
        });
        // Also when another route has had the key since: the one withdrawn under it is still a choice.
        let withdrawn = self
            .withdrawn_as(&members.route)
            .iter()
            .map(|gone| (DoubtKind::Returned, gone.identity, &gone.route));

        before.into_iter().chain(withdrawn).collect()
    }

    /// The doubts about routes without an identity whose key had one that is free.
    fn own_keys(&self, assigned: &[Assigned], holder: &HashMap<i64, usize>) -> Vec<Doubt> {
        let mut doubts = Vec::new();
        for (to, members) in self.candidate.iter().enumerate() {
            if assigned[to] != Assigned::New {
                continue;
            }
            for (kind, from, route) in self.offered(to) {
                if !holder.contains_key(&from) {
                    let shared = members.shared(route);
                    doubts.push(Doubt { kind, from, to, shared });
                }
            }
        }

        doubts
    }

    /// The baseline has exactly this route. Nothing is asked about it, though a yes to another may have taken its
    /// identity.
    fn is_unchanged(&self, at: usize) -> bool {
        self.before[at].is_some_and(|before| before.route.route.is_exactly(&self.candidate[at].route))
    }
}
