//! The identity rules of the route catalogue (`docs/route-catalogue.md`, "Identities"), without a database: each at
//! its boundary, and all of them over random histories in which routes grow, shrink, split, merge, change, are renamed
//! and reuse numbers, go away and return, while people answer and some of the candidates are published.
//!
//! A history has routes of **real** numbers (the odd ones) and of **made-up** ones (the even), with names, without one
//! and as stretches, as staging tells them apart.
//!
//! [`random_histories_keep_the_rules`] makes histories from seeds and holds every candidate against the named rules
//! of [`Case`]. They are written from the documentation and not from `identity/`, so that a rule and its
//! implementation are not wrong together. A failure is cut down to the few steps that still show it.
//!
//! `ROUTE_HISTORIES=1000000 cargo test --release --test route_identity random` runs more of them, and
//! `ROUTE_HISTORY_SEED=<seed>` starts at another seed.

use std::cell::OnceCell;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use app::support::route_catalogue::identity::{
    self, Answer, Assigned, Baseline, Content, DoubtKind, Key, Known, Members, Route, Withdrawn,
};

/// A route's number. The simulation has one family and one organisation.
type Number = u8;

/// Which of a number's routes one is. A stretch's figure only keeps them apart in a publication: nothing but its
/// ground says which stretch it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Part {
    Nameless,
    Name(u8),
    Stretch(u8),
}

use Part::{Name, Nameless, Stretch};

type At = (Number, Part);
type Publication = BTreeMap<At, Trail>;

fn is_real(number: Number) -> bool {
    number % 2 == 1
}

fn is_stretch(at: At) -> bool {
    matches!(at.1, Stretch(_))
}

/// A route with a name under a made-up number: its number carries no identity.
fn is_batch(at: At) -> bool {
    !is_real(at.0) && matches!(at.1, Name(_))
}

/// Two made-up numbers' routes of one name. The simulation has one keeper and one family.
fn mates(one: At, other: At) -> bool {
    is_batch(one) && is_batch(other) && one.1 == other.1
}

/// The segments of a route, and which edit of their attributes it is.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Trail {
    ground: BTreeSet<u8>,
    edit: u8,
}

impl Trail {
    fn on(ground: &[u8]) -> Self {
        Self {
            ground: ground.iter().copied().collect(),
            edit: 0,
        }
    }

    fn content(&self) -> Content {
        let mut content = [0; 32];
        for &segment in &self.ground {
            content[usize::from(segment)] = 1;
        }
        content[31] = self.edit;

        content
    }

    fn members(&self, (number, part): At) -> Members {
        Members {
            route: Route {
                family: 0,
                maintainer: [1; 16],
                organisation: [1; 16],
                number: [number; 16],
                name: match part {
                    Name(name) => Some([name; 16]),
                    Nameless | Stretch(_) => None,
                },
                is_real: is_real(number),
                is_stretch: matches!(part, Stretch(_)),
                content: self.content(),
            },
            segments: self.ground.iter().map(|&segment| [segment; 16]).collect(),
        }
    }

    fn shared(&self, other: &Trail) -> usize {
        self.ground.intersection(&other.ground).count()
    }

    /// Half of the smaller one is in the other.
    fn continues(&self, before: &Trail) -> bool {
        let shared = self.shared(before);

        shared > 0 && shared * 2 >= self.ground.len().min(before.ground.len())
    }
}

/// Which route a key is of. A stretch has none.
fn at_of(key: Key) -> At {
    (key.2[0], key.3.map_or(Nameless, |name| Name(name[0])))
}

#[derive(Debug, Clone)]
enum Step {
    /// Stages against the published candidate, or against nothing.
    Stage { publication: Publication, alone: bool },
    /// Answers one of the questions of the candidate that many before the newest.
    Answer { back: usize, nth: usize, same: bool },
    /// Publishes that candidate: the ones after it are staged against it.
    Publish { back: usize },
}

/// A route an identity last was, and the generation it was withdrawn in.
type Gone = (At, Trail, i64);

/// Whether the two are one route exactly as it was: of a stretch the figure says nothing.
fn same_route(one: At, ground: &Trail, other: At, others: &Trail) -> bool {
    let alike = one == other || (one.0 == other.0 && is_stretch(one) && is_stretch(other));

    alike && ground == others
}

/// One candidate, by what is stored of it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Generation {
    publication: Publication,
    held: BTreeMap<At, i64>,
    withdrawn: BTreeMap<i64, Gone>,
    /// Which route is asked to be which identity.
    doubts: BTreeMap<(At, i64), (DoubtKind, usize)>,
    /// The routes that have their identity by a yes.
    confirmed: BTreeSet<At>,
    /// The routes that have theirs by the ground alone.
    followed: BTreeSet<At>,
}

impl Generation {
    fn holder(&self, identity: i64) -> Option<At> {
        let mut held = self.held.iter();

        held.find(|(_, held)| **held == identity).map(|(&at, _)| at)
    }

    /// The identity of the route of that number that has a name, the first one.
    fn of(&self, number: Number) -> i64 {
        self.held[&(number, Name(1))]
    }

    /// The route an identity is, or last was.
    fn knows(&self, identity: i64) -> Option<(At, &Trail)> {
        match self.holder(identity) {
            Some(at) => Some((at, &self.publication[&at])),
            None => self.withdrawn.get(&identity).map(|(at, trail, _)| (*at, trail)),
        }
    }

    fn baseline(&self) -> Baseline {
        let routes = self.held.iter().map(|(&at, &identity)| Known {
            identity,
            route: self.publication[&at].members(at),
        });
        let withdrawn = self.withdrawn.iter().map(|(&identity, (at, trail, gone))| Withdrawn {
            identity,
            route: trail.members(*at),
            withdrawn_in: *gone,
        });

        Baseline {
            routes: routes.collect(),
            withdrawn: withdrawn.collect(),
        }
    }

    /// Every question it is linked to: also those it has an identity from.
    fn linked(&self) -> BTreeSet<(At, i64)> {
        let confirmed = self.confirmed.iter().map(|at| (*at, self.held[at]));

        self.doubts.keys().copied().chain(confirmed).collect()
    }
}

/// A rule that did not hold.
#[derive(Debug)]
struct Broken {
    rule: &'static str,
    how: String,
}

fn rule(rule: &'static str, holds: bool, how: impl FnOnce() -> String) -> Result<(), Broken> {
    if holds {
        Ok(())
    } else {
        Err(Broken { rule, how: how() })
    }
}

// -- What is stored between the candidates -----------------------------------------------------------------------

/// What the database holds, and a line for each step.
#[derive(Default)]
struct World {
    generations: Vec<Generation>,
    /// The generation each was staged against, and how many answers there were about that then.
    staged_on: Vec<(Option<usize>, usize)>,
    published: Option<usize>,
    /// By the generation the question was asked against.
    answers: BTreeMap<usize, Vec<Answer>>,
    given: i64,
    /// Each identity by the key and content it was made for, oldest first.
    registry: BTreeMap<(At, Content), Vec<i64>>,
    identities: i64,
    log: String,
}

impl World {
    fn play(&mut self, steps: &[Step]) -> Result<(), Broken> {
        for step in steps {
            match step {
                Step::Stage { publication, alone } => {
                    self.stage(publication, self.published.filter(|_| !alone))?;
                }
                Step::Answer { back, nth, same } => {
                    let Some(at) = self.generations.len().checked_sub(back + 1) else {
                        continue;
                    };
                    let linked = self.generations[at].linked();
                    if let Some(&(route, identity)) = linked.iter().nth(nth % linked.len().max(1)) {
                        self.answer(at, route, identity, *same);
                    }
                }
                Step::Publish { back } => {
                    if let Some(at) = self.generations.len().checked_sub(back + 1) {
                        self.publish(at);
                    }
                }
            }
        }

        self.staged_again()
    }

    fn publish(&mut self, generation: usize) {
        self.published = Some(generation);
        let _ = writeln!(self.log, "    {generation} is published");
    }

    /// Answers, in that generation, whether that route is that identity.
    fn answer(&mut self, generation: usize, at: At, identity: i64, same: bool) {
        let shown = &self.generations[generation];
        assert!(shown.linked().contains(&(at, identity)), "a question");
        let against = self.staged_on[generation].0.expect("a baseline");
        let route = shown.publication[&at].members(at).route;
        self.given += 1;
        self.answers.entry(against).or_default().push(Answer {
            order: self.given,
            identity,
            key: route.key().expect("nothing is asked about a stretch"),
            content: route.content,
            same,
        });
        let word = if same { "yes" } else { "no" };
        let _ = writeln!(self.log, "    in {generation}, is {at:?} #{identity}: {word}");
    }

    /// A no that no question asked for, against what is published: how a correction stands.
    fn correct(&mut self, at: At, ground: &[u8], identity: i64) {
        let against = self.published.expect("a published generation");
        let route = Trail::on(ground).members(at).route;
        self.given += 1;
        self.answers.entry(against).or_default().push(Answer {
            order: self.given,
            identity,
            key: route.key().expect("no stretch is corrected"),
            content: route.content,
            same: false,
        });
    }

    fn answers_against(&self, baseline: Option<usize>) -> &[Answer] {
        baseline.and_then(|at| self.answers.get(&at)).map_or(&[], Vec::as_slice)
    }

    /// Stages, holds the result against every rule, and keeps it.
    fn stage(&mut self, publication: &Publication, baseline: Option<usize>) -> Result<(), Broken> {
        let on = baseline.map_or("-".into(), |at| at.to_string());
        let _ = write!(self.log, "{:>3} on {on:<4}", self.generations.len());
        for (at, trail) in publication {
            let _ = write!(self.log, " {at:?}:{:?}/{}", trail.ground, trail.edit);
        }

        let now = self.resolved(publication, baseline, None)?;
        let _ = write!(self.log, "\n           {:?}", now.held);
        for ((at, identity), (kind, _)) in &now.doubts {
            let _ = write!(self.log, "  {at:?} is #{identity}? ({})", kind.code());
        }
        self.log.push('\n');

        let mut random = Random::of(self.given.unsigned_abs());
        let shuffled = self.resolved(publication, baseline, Some(&mut random))?;
        rule(
            "the order of routes and answers decides nothing",
            shuffled == now,
            || format!("in another order: {:?}, {:?}", shuffled.held, shuffled.doubts),
        )?;

        let nothing = Generation::default();
        let answers = self.answers_against(baseline);
        let case = Case {
            base: baseline.map_or(&nothing, |at| &self.generations[at]),
            now: &now,
            answers,
            moved_first: OnceCell::new(),
        };
        case.check()?;

        self.staged_on.push((baseline, answers.len()));
        for (&at, &identity) in now.held.iter().filter(|(_, held)| **held > self.identities) {
            let content = publication[&at].content();
            self.registry
                .entry((registered(at), content))
                .or_default()
                .push(identity);
        }
        self.identities = now.held.values().copied().fold(self.identities, i64::max);
        self.generations.push(now);

        Ok(())
    }

    /// Every candidate staged once more against the same baseline, unless a person has answered since.
    fn staged_again(&self) -> Result<(), Broken> {
        for (at, (was, &(baseline, answers))) in self.generations.iter().zip(&self.staged_on).enumerate() {
            if self.answers_against(baseline).len() == answers {
                let again = self.resolved(&was.publication, baseline, None)?;
                rule(
                    "staging the same again gives the same",
                    again.held == was.held && again.doubts == was.doubts,
                    || format!("{at} again: {:?}, {:?}", again.held, again.doubts),
                )?;
            }
        }

        Ok(())
    }

    /// What `stage.rs` does with a resolution, without keeping it.
    fn resolved(
        &self,
        publication: &Publication,
        baseline: Option<usize>,
        shuffle: Option<&mut Random>,
    ) -> Result<Generation, Broken> {
        let base = baseline.map(|at| self.generations[at].clone()).unwrap_or_default();
        let mut routes: Vec<(At, Members)> = publication.iter().map(|(&at, trail)| (at, trail.members(at))).collect();
        let mut before = base.baseline();
        let mut answers = self.answers_against(baseline).to_vec();
        if let Some(random) = shuffle {
            random.shuffle(&mut routes);
            random.shuffle(&mut before.routes);
            random.shuffle(&mut before.withdrawn);
            random.shuffle(&mut answers);
        }
        let (ats, candidate): (Vec<At>, Vec<Members>) = routes.into_iter().unzip();

        let resolution = identity::resolve(&candidate, &before, &answers);
        let known = before.identities();
        let assigned: BTreeMap<At, Assigned> = ats.iter().copied().zip(resolution.assigned).collect();
        let mut made = self.identities;
        let mut now = Generation {
            publication: publication.clone(),
            ..Generation::default()
        };
        for (&at, assigned) in &assigned {
            let identity = assigned.identity().unwrap_or_else(|| {
                let own = self.registry.get(&(registered(at), publication[&at].content()));

                own.and_then(|own| identity::own_identity(own, &known))
                    .unwrap_or_else(|| {
                        made += 1;
                        made
                    })
            });
            now.held.insert(at, identity);
            match assigned {
                Assigned::Confirmed(_) => _ = now.confirmed.insert(at),
                Assigned::Followed(_) => _ = now.followed.insert(at),
                _ => {}
            }
        }
        let asked = resolution.doubts.len();
        now.doubts = resolution
            .doubts
            .into_iter()
            .map(|doubt| ((ats[doubt.to], doubt.from), (doubt.kind, doubt.shared)))
            .collect();
        rule("a doubt is asked once", now.doubts.len() == asked, || {
            format!("{asked} questions about {:?}", now.doubts)
        })?;
        let generation = self.generations.len() as i64;
        let left = base
            .held
            .iter()
            .map(|(at, &identity)| (identity, (*at, base.publication[at].clone(), generation)));
        now.withdrawn = left
            .chain(base.withdrawn.clone())
            .filter(|(identity, _)| now.holder(*identity).is_none())
            .collect();

        Ok(now)
    }
}

/// How the registry knows a route: it has no figure for a stretch.
fn registered(at: At) -> At {
    if is_stretch(at) { (at.0, Stretch(0)) } else { at }
}

// -- The rules -----------------------------------------------------------------------------------------------------

/// A candidate with its baseline and what people have answered against that.
struct Case<'a> {
    base: &'a Generation,
    now: &'a Generation,
    answers: &'a [Answer],
    /// [`Self::about_moved_ground`] as things stand before anything is followed, worked out once.
    moved_first: OnceCell<BTreeSet<(At, i64)>>,
}

impl Case<'_> {
    fn check(&self) -> Result<(), Broken> {
        self.an_identity_is_on_one_route()?;
        for (&at, &identity) in &self.now.held {
            self.an_identity_moves_by_a_yes_or_with_its_ground(at, identity)?;
        }
        self.a_route_that_goes_on_keeps_its_identity()?;
        self.a_route_that_is_back_has_its_own()?;
        self.the_ground_is_followed()?;
        self.a_yes_is_applied()?;
        self.nothing_is_asked_about_a_stretch()?;

        self.exactly_the_doubts_are_asked()
    }

    /// The last answer about that identity and exactly this route. A stretch is never answered about.
    fn last(&self, identity: i64, at: At) -> Option<&Answer> {
        let content = self.now.publication[&at].content();

        self.answers
            .iter()
            .filter(|_| !is_stretch(at))
            .filter(|answer| (answer.identity, at_of(answer.key), answer.content) == (identity, at, content))
            .max_by_key(|answer| answer.order)
    }

    /// When a person said that the route is the identity, if that is the last word.
    fn yes(&self, identity: i64, at: At) -> Option<i64> {
        self.last(identity, at)
            .filter(|answer| answer.same)
            .map(|answer| answer.order)
    }

    fn no(&self, identity: i64, at: At) -> bool {
        self.last(identity, at).is_some_and(|answer| !answer.same)
    }

    /// A yes has given the identity to another route.
    fn given_elsewhere(&self, identity: i64, at: At) -> bool {
        self.now
            .holder(identity)
            .is_some_and(|other| other != at && self.yes(identity, other).is_some())
    }

    /// Which baseline route each route of a name under made-up numbers is on the ground of: pairs that share half of
    /// the smaller, the most shared first, then the same number, the older identity and the lowest segment.
    fn on_ground(&self) -> BTreeMap<At, At> {
        let mut pairs = Vec::new();
        for (&at, trail) in &self.now.publication {
            for (&was, before) in &self.base.publication {
                if mates(was, at) && trail.continues(before) {
                    let order = (
                        Reverse(trail.shared(before)),
                        was.0 != at.0,
                        self.base.held[&was],
                        trail.ground.first().copied(),
                        at.0,
                    );
                    pairs.push((order, at, was));
                }
            }
        }
        pairs.sort_unstable();

        let mut found = BTreeMap::new();
        for (_, at, was) in pairs {
            if !found.contains_key(&at) && !found.values().any(|&taken| taken == was) {
                found.insert(at, was);
            }
        }

        found
    }

    /// The baseline's route that this one is compared with: of a name under made-up numbers the one on its ground; the
    /// one of its number, where a real number is one route before and now; otherwise the one of its key, unless the
    /// ground has given that one to another, and for a stretch the one that is exactly it.
    fn compared(&self, at: At) -> Option<At> {
        let on_ground = self.on_ground();
        if let Some(&was) = on_ground.get(&at) {
            return Some(was);
        }
        let of_number = |publication: &Publication| {
            let routes = publication.keys().copied().filter(|other| other.0 == at.0);
            routes.collect::<Vec<_>>()
        };
        let (before, now) = (of_number(&self.base.publication), of_number(&self.now.publication));
        if let ([before], [_]) = (before.as_slice(), now.as_slice())
            && is_real(at.0)
            && !is_stretch(*before)
            && !is_stretch(at)
        {
            return Some(*before);
        }
        let trail = &self.now.publication[&at];

        before.into_iter().find(|&other| match is_stretch(at) {
            true => same_route(other, &self.base.publication[&other], at, trail),
            false => other == at && !on_ground.values().any(|&taken| taken == other),
        })
    }

    /// The baseline's route that this one is compared with, if it continues it.
    fn continued(&self, at: At) -> Option<(At, &Trail)> {
        let was = self.compared(at)?;
        let before = &self.base.publication[&was];

        self.now.publication[&at].continues(before).then_some((was, before))
    }

    /// The baseline has exactly this route.
    fn is_unchanged(&self, at: At) -> bool {
        self.compared(at)
            .is_some_and(|was| same_route(was, &self.base.publication[&was], at, &self.now.publication[&at]))
    }

    /// The route has an identity that the baseline does not know.
    fn is_new(&self, at: At) -> bool {
        self.base.knows(self.now.held[&at]).is_none()
    }

    /// What the steps before following gave is out of its reach, and the rest is free.
    fn is_free(&self, at: At) -> bool {
        self.is_new(at) || self.now.followed.contains(&at)
    }

    /// The route that has the identity before anything is followed.
    fn holder_first(&self, identity: i64) -> Option<At> {
        self.now
            .holder(identity)
            .filter(|holder| !self.now.followed.contains(holder))
    }

    /// The identities that the route is asked about, or would be if following did not give them away, and that nobody
    /// has answered no about. Those of its key: the one it is compared with and those withdrawn under the key, while
    /// no route before following has them, unless the route is a stretch, one the baseline has exactly, or one that
    /// has its identity. And those of ground that moved, as things stand before anything is followed.
    fn unanswered(&self, at: At) -> BTreeSet<i64> {
        let moved = self.moved_first.get_or_init(|| self.about_moved_ground(true));
        let mut waiting: BTreeSet<i64> = moved
            .iter()
            .filter(|(asked, _)| *asked == at)
            .map(|&(_, identity)| identity)
            .collect();
        if !is_stretch(at) && !self.is_unchanged(at) && self.is_free(at) {
            let compared = self.compared(at).map(|was| self.base.held[&was]);
            let withdrawn = self.base.withdrawn.iter().filter(|(_, gone)| gone.0 == at);
            let own = compared.into_iter().chain(withdrawn.map(|(&identity, _)| identity));
            waiting.extend(own.filter(|&identity| self.holder_first(identity).is_none()));
        }
        waiting.retain(|&identity| !self.no(identity, at));

        waiting
    }

    /// Whether the documentation lets the identity of the baseline's route `was` follow the ground to the route `at`:
    /// enough is shared, neither has a question that is unanswered, and nobody has said no.
    fn may_follow(&self, identity: i64, was: At, at: At) -> bool {
        let (before, trail) = (&self.base.publication[&was], &self.now.publication[&at]);
        let shared = trail.shared(before);
        let (smaller, larger) = (
            trail.ground.len().min(before.ground.len()),
            trail.ground.len().max(before.ground.len()),
        );
        let is_enough = match (was.0 == at.0, is_stretch(was), is_stretch(at)) {
            (true, true, true) => shared * 2 >= smaller,
            (true, ..) | (false, true, _) | (false, _, true) => shared * 2 >= larger,
            (false, false, false) => false,
        };
        let is_waiting = !self.unanswered(at).is_empty()
            || self
                .now
                .publication
                .keys()
                .any(|&other| self.unanswered(other).contains(&identity));

        shared > 0 && is_enough && !self.no(identity, at) && !is_waiting
    }

    fn an_identity_is_on_one_route(&self) -> Result<(), Broken> {
        let held: BTreeSet<&i64> = self.now.held.values().collect();

        rule(
            "an identity is on one route at most",
            held.len() == self.now.held.len(),
            || format!("{:?}", self.now.held),
        )
    }

    fn an_identity_moves_by_a_yes_or_with_its_ground(&self, at: At, identity: i64) -> Result<(), Broken> {
        rule("a denied identity is not on that route", !self.no(identity, at), || {
            format!("{at:?} is #{identity}")
        })?;
        let Some((was_at, was)) = self.base.knows(identity) else {
            return Ok(());
        };
        let said = self.yes(identity, at).is_some();
        let trail = &self.now.publication[&at];
        rule(
            "an identity is on no ground it shares nothing with, unless a person said so",
            trail.shared(was) > 0 || said,
            || format!("#{identity} went from {was_at:?} to {at:?}"),
        )?;
        if self.base.withdrawn.contains_key(&identity) {
            return rule(
                "a withdrawn identity returns with exactly its route, or by a yes",
                same_route(was_at, was, at, trail) || said,
                || format!("#{identity} is on {at:?}"),
            );
        }
        if self.now.followed.contains(&at) {
            return rule(
                "an identity follows the ground where no key says and enough is shared",
                self.may_follow(identity, was_at, at),
                || format!("#{identity} followed from {was_at:?} to {at:?}"),
            );
        }

        rule(
            "an identity stays on the route that continues it, or goes by a yes",
            said || self.continued(at).is_some_and(|(compared, _)| compared == was_at),
            || format!("#{identity} went from {was_at:?} to {at:?}"),
        )
    }

    fn a_route_that_goes_on_keeps_its_identity(&self) -> Result<(), Broken> {
        for (&at, &is) in &self.now.held {
            let Some((was_at, _)) = self.continued(at) else {
                continue;
            };
            let was = self.base.held[&was_at];
            let by_an_answer = self.no(was, at) || self.yes(is, at).is_some() || self.given_elsewhere(was, at);
            rule(
                "a route that goes on keeps its identity unless an answer says otherwise",
                is == was || by_an_answer,
                || format!("{at:?} was #{was} and is #{is}"),
            )?;
        }

        Ok(())
    }

    fn a_route_that_is_back_has_its_own(&self) -> Result<(), Broken> {
        for (&identity, (was_at, trail, withdrawn_in)) in &self.base.withdrawn {
            for (&at, &is) in &self.now.held {
                if !same_route(*was_at, trail, at, &self.now.publication[&at]) {
                    continue;
                }
                let by_an_answer =
                    self.no(identity, at) || self.yes(is, at).is_some() || self.given_elsewhere(identity, at);
                let goes_on = self
                    .compared(at)
                    .is_some_and(|compared| self.base.held.get(&compared) == Some(&is));
                // The route has been exactly this under several identities.
                let last = self.base.withdrawn.get(&is).is_some_and(|(other, same, later)| {
                    same_route(*other, same, at, trail) && (later, is) > (withdrawn_in, identity)
                });
                rule(
                    "a route back exactly as it was has the identity it had",
                    is == identity || by_an_answer || goes_on || last,
                    || format!("{at:?} is #{is} and not #{identity}"),
                )?;
            }
        }

        Ok(())
    }

    /// Where the ground can be followed it is, and the pair that says the most goes first: one number's before
    /// another's, then the most shared, the same kind, the older identity and the lowest segment.
    fn the_ground_is_followed(&self) -> Result<(), Broken> {
        let rank = |identity: i64, was: At, at: At| {
            let trail = &self.now.publication[&at];

            (
                was.0 != at.0,
                Reverse(trail.shared(&self.base.publication[&was])),
                is_stretch(was) != is_stretch(at),
                identity,
                trail.ground.first().copied(),
            )
        };
        let followed: Vec<(i64, At, At)> = self
            .now
            .followed
            .iter()
            .filter_map(|&at| {
                let identity = self.now.held[&at];
                self.base.holder(identity).map(|was| (identity, was, at))
            })
            .collect();
        for (&was, &identity) in &self.base.held {
            let holder = self.now.holder(identity);
            if holder.is_some_and(|holder| !self.now.followed.contains(&holder)) {
                continue;
            }
            for &at in self.now.held.keys().filter(|&&at| self.is_free(at)) {
                if !self.may_follow(identity, was, at) {
                    continue;
                }
                let is_beaten = followed
                    .iter()
                    .filter(|other| other.0 == identity || other.2 == at)
                    .any(|&(other, was_other, at_other)| rank(other, was_other, at_other) <= rank(identity, was, at));
                rule("the ground is followed, the closest first", is_beaten, || {
                    format!("#{identity} of {was:?} did not follow to {at:?}")
                })?;
            }
        }

        Ok(())
    }

    fn a_yes_is_applied(&self) -> Result<(), Broken> {
        for answer in self.answers {
            let (at, identity) = (at_of(answer.key), answer.identity);
            if !self.now.held.contains_key(&at) || self.yes(identity, at) != Some(answer.order) {
                continue;
            }
            let is = self.now.held[&at];
            let other = self.now.holder(identity).and_then(|other| self.yes(identity, other));
            let newer = self.yes(is, at).max(other).is_some_and(|order| order > answer.order);
            rule(
                "a yes is applied unless a newer one has the route or the identity",
                is == identity || newer,
                || format!("{at:?} is #{is} and not #{identity}"),
            )?;
        }

        Ok(())
    }

    fn nothing_is_asked_about_a_stretch(&self) -> Result<(), Broken> {
        for &(at, identity) in self.now.doubts.keys() {
            let from = self.base.knows(identity).map(|(from, _)| from);
            rule(
                "nothing is asked about a stretch",
                !is_stretch(at) && !from.is_some_and(is_stretch),
                || format!("{at:?} is #{identity}?"),
            )?;
        }

        Ok(())
    }

    fn exactly_the_doubts_are_asked(&self) -> Result<(), Broken> {
        let mut doubtful = self.about_their_keys();
        doubtful.extend(self.about_moved_ground(false));
        let asked: BTreeSet<(At, i64)> = self.now.doubts.keys().copied().collect();
        for (at, identity) in &asked {
            rule(
                "a route that has not changed is not asked about",
                !self.is_unchanged(*at),
                || format!("{at:?} is #{identity}?"),
            )?;
        }

        rule("every doubt is asked", asked.is_superset(&doubtful), || {
            format!("{:?}", doubtful.difference(&asked))
        })?;
        rule("nothing is asked without a doubt", asked.is_subset(&doubtful), || {
            format!("{:?}", asked.difference(&doubtful))
        })
    }

    /// A route with a key that had an identity that no route has now, or one that continues with less than half of
    /// the larger.
    fn about_their_keys(&self) -> BTreeSet<(At, i64)> {
        let mut doubtful = BTreeSet::new();
        for (&at, trail) in self.now.publication.iter().filter(|(at, _)| !is_stretch(**at)) {
            let is = self.now.held[&at];
            if let Some((was, before)) = self.continued(at)
                // Batches that come and go make a route grow and shrink.
                && !mates(was, at)
                && is == self.base.held[&was]
                && self.yes(is, at).is_none()
                && trail.shared(before) * 2 < trail.ground.len().max(before.ground.len())
            {
                doubtful.insert((at, is));
            }
            if self.is_new(at) && !self.is_unchanged(at) {
                let had = self.compared(at).map(|was| self.base.held[&was]);
                let withdrawn = self.base.withdrawn.iter().filter(|(_, gone)| gone.0 == at);
                let free = had
                    .into_iter()
                    .chain(withdrawn.map(|(&identity, _)| identity))
                    .filter(|&identity| self.now.holder(identity).is_none());
                doubtful.extend(free.map(|identity| (at, identity)));
            }
        }

        doubtful
    }

    /// A route that has got half of itself, or of another one, from ground the other has lost. Never a stretch, and
    /// not ground that passes between the routes of one number now, or between made-up numbers of one name. With
    /// `first`, as things stand before anything is followed.
    fn about_moved_ground(&self, first: bool) -> BTreeSet<(At, i64)> {
        let mut doubtful = BTreeSet::new();
        let identities = self.base.held.values().chain(self.base.withdrawn.keys());
        for &identity in identities {
            let (from, whole) = self.base.knows(identity).expect("a known identity");
            if is_stretch(from) {
                continue;
            }
            let lost = self.lost(identity, first);
            for (&at, trail) in self.now.publication.iter().filter(|(at, _)| !is_stretch(**at)) {
                let is_within = ((from.0 == at.0 && from.1 != at.1) || mates(from, at))
                    && !self.base.withdrawn.contains_key(&identity);
                if is_within {
                    continue;
                }
                let is = self.now.held[&at];
                // Its question is answered, or it is itself again.
                let settled = self.now.confirmed.contains(&at) || self.base.withdrawn.contains_key(&is);
                let nothing = Trail::default();
                let had = self.compared(at).map_or(&nothing, |was| &self.base.publication[&was]);
                let got = lost
                    .iter()
                    .filter(|segment| trail.ground.contains(segment) && !had.ground.contains(segment))
                    .count();
                if !settled && got > 0 && (got * 2 >= trail.ground.len() || got * 2 >= whole.ground.len()) {
                    doubtful.insert((at, identity));
                }
            }
        }

        doubtful
    }

    /// What an identity had and its route now is without. A withdrawn one has lost only ground that no route of the
    /// baseline has, and that no identity withdrawn later has lost.
    fn lost(&self, identity: i64, first: bool) -> BTreeSet<u8> {
        let nothing = Trail::default();
        let without = |identity: i64| {
            let (_, had) = self.base.knows(identity).expect("a known identity");
            let holder = if first {
                self.holder_first(identity)
            } else {
                self.now.holder(identity)
            };
            let has = holder.map_or(&nothing, |at| &self.now.publication[&at]);

            had.ground.difference(&has.ground).copied().collect::<BTreeSet<u8>>()
        };
        let mut lost = without(identity);
        if let Some((_, _, withdrawn_in)) = self.base.withdrawn.get(&identity) {
            for trail in self.base.publication.values() {
                lost.retain(|segment| !trail.ground.contains(segment));
            }
            for (&later, _) in self.base.withdrawn.iter().filter(|(_, gone)| gone.2 > *withdrawn_in) {
                let theirs = without(later);
                lost.retain(|segment| !theirs.contains(segment));
            }
        }

        lost
    }
}

/// The publication as staging would tell its routes apart: a real number with one name or none is one route; several
/// names are a route each, and nameless ground beside them, or under a made-up number, is stretches. Stretches of a
/// number share no segment with one another or with its names.
fn told_apart(publication: &mut Publication) {
    let numbers: BTreeSet<Number> = publication.keys().map(|at| at.0).collect();
    for number in numbers {
        let routes: Vec<At> = publication.keys().copied().filter(|at| at.0 == number).collect();
        let names: Vec<At> = routes.iter().copied().filter(|at| matches!(at.1, Name(_))).collect();
        let mut nameless: Vec<Trail> = routes
            .iter()
            .filter(|at| !matches!(at.1, Name(_)))
            .filter_map(|at| publication.remove(at))
            .collect();
        if is_real(number) && names.len() < 2 {
            let only = names.first().copied().unwrap_or((number, Nameless));
            for trail in nameless {
                publication.entry(only).or_default().ground.extend(trail.ground);
            }
            continue;
        }
        let named: BTreeSet<u8> = names.iter().flat_map(|at| publication[at].ground.clone()).collect();
        for trail in &mut nameless {
            trail.ground.retain(|segment| !named.contains(segment));
        }
        let mut stretches: Vec<Trail> = Vec::new();
        for mut trail in nameless.into_iter().filter(|trail| !trail.ground.is_empty()) {
            while let Some(at) = stretches.iter().position(|other| other.shared(&trail) > 0) {
                trail.ground.extend(stretches.remove(at).ground);
            }
            stretches.push(trail);
        }
        for (figure, trail) in (0..).zip(stretches) {
            publication.insert((number, Stretch(figure)), trail);
        }
    }
    publication.retain(|_, trail| !trail.ground.is_empty());
}

// -- Random histories ----------------------------------------------------------------------------------------------

/// xorshift64, and the size of the world it makes histories in: in a small one the same routes meet more often.
struct Random {
    state: u64,
    numbers: usize,
    segments: usize,
}

impl Random {
    fn of(seed: u64) -> Self {
        let mut random = Self {
            state: seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1,
            numbers: 0,
            segments: 0,
        };
        random.numbers = 2 + random.below(3);
        random.segments = 4 + random.below(7);

        random
    }

    fn below(&mut self, limit: usize) -> usize {
        self.state ^= self.state << 13;
        self.state ^= self.state >> 7;
        self.state ^= self.state << 17;

        (self.state >> 11) as usize % limit
    }

    fn one_in(&mut self, times: usize) -> bool {
        self.below(times) == 0
    }

    fn shuffle<T>(&mut self, items: &mut [T]) {
        for at in (1..items.len()).rev() {
            items.swap(at, self.below(at + 1));
        }
    }

    fn number(&mut self) -> Number {
        1 + self.below(self.numbers) as Number
    }

    fn segment(&mut self) -> u8 {
        self.below(self.segments) as u8
    }

    fn part(&mut self) -> Part {
        match self.below(5) {
            0 => Nameless,
            1 | 2 => Name(1),
            3 => Name(2),
            _ => Stretch(self.below(3) as u8),
        }
    }

    /// One of the routes of a publication, if it has any.
    fn route(&mut self, publication: &Publication) -> Option<At> {
        let at = self.below(publication.len().max(1));

        publication.keys().nth(at).copied()
    }

    /// One change to a publication. `past` is what has been staged before.
    fn change(&mut self, publication: &mut Publication, past: &[Publication]) {
        let at = self.route(publication).unwrap_or((1, Name(1)));
        let segment = self.segment();
        match self.below(10) {
            // Away, for good or to return.
            0 => {
                publication.remove(&at);
            }
            // Renumbered, also onto a number in use.
            1 => {
                if let Some(trail) = publication.remove(&at) {
                    publication.insert((self.number(), at.1), trail);
                }
            }
            // Split in two.
            2 => {
                let to = (if self.one_in(2) { at.0 } else { self.number() }, self.part());
                if let Some(trail) = publication.get(&at).filter(|_| to != at) {
                    let (here, there): (BTreeSet<u8>, BTreeSet<u8>) = trail.ground.iter().partition(|_| self.one_in(2));
                    if !here.is_empty() && !there.is_empty() {
                        publication.insert(at, Trail { ground: here, edit: 0 });
                        publication.insert(to, Trail { ground: there, edit: 0 });
                    }
                }
            }
            // Merged into another.
            3 => {
                if let Some(to) = self.route(publication).filter(|&to| to != at)
                    && let Some(trail) = publication.remove(&at)
                {
                    publication.entry(to).or_default().ground.extend(trail.ground);
                }
            }
            // On other ground: a new route, or a key that is reused.
            4 => {
                let ground = (0..=self.below(4)).map(|_| self.segment()).collect();
                let to = (self.number(), self.part());
                publication.insert(to, Trail { ground, edit: 0 });
            }
            5 => {
                if let Some(trail) = publication.get_mut(&at) {
                    trail.edit = self.below(3) as u8;
                }
            }
            // One route, or all, as they were at some time.
            6 => {
                let then = &past[self.below(past.len())];
                if self.one_in(2) {
                    *publication = then.clone();
                } else if let Some(to) = self.route(then) {
                    publication.insert(to, then[&to].clone());
                }
            }
            7 => {
                if let Some(trail) = publication.get_mut(&at) {
                    trail.ground.insert(segment);
                }
            }
            // A name corrected, filled in or taken away.
            8 => {
                if let Some(trail) = publication.remove(&at) {
                    publication
                        .entry((at.0, self.part()))
                        .or_default()
                        .ground
                        .extend(trail.ground);
                }
            }
            _ => {
                if let Some(trail) = publication.get_mut(&at).filter(|trail| trail.ground.len() > 1) {
                    trail.ground.pop_first();
                }
            }
        }
        told_apart(publication);
    }

    /// Candidates, of which half are published and the others discarded, with answers in between.
    fn history(&mut self) -> Vec<Step> {
        let mut publication = Publication::from([
            ((1, Name(1)), Trail::on(&[0, 1, 2, 3])),
            ((2, Name(1)), Trail::on(&[4, 5])),
            ((2, Stretch(0)), Trail::on(&[0, 1])),
        ]);
        let mut past = vec![publication.clone()];
        let mut steps = vec![
            Step::Stage {
                publication: publication.clone(),
                alone: true,
            },
            Step::Publish { back: 0 },
        ];
        for _ in 0..4 + self.below(6) {
            for _ in 0..self.below(4) {
                self.change(&mut publication, &past);
            }
            steps.push(Step::Stage {
                publication: publication.clone(),
                alone: self.one_in(20),
            });
            past.push(publication.clone());
            for _ in 0..self.below(4) {
                steps.push(Step::Answer {
                    back: if self.one_in(5) { self.below(4) } else { 0 },
                    nth: self.below(12),
                    same: self.one_in(2),
                });
            }
            if self.one_in(2) {
                steps.push(Step::Publish {
                    back: if self.one_in(6) { self.below(5) } else { 0 },
                });
            }
        }

        steps
    }
}

fn broken(steps: &[Step]) -> Option<(Broken, String)> {
    let mut world = World::default();

    world.play(steps).err().map(|broken| (broken, world.log))
}

/// The fewest and smallest steps that still break the same rule.
fn shrunk(mut steps: Vec<Step>, rule: &str) -> Vec<Step> {
    let still = |steps: &[Step]| broken(steps).is_some_and(|(broken, _)| broken.rule == rule);
    loop {
        let mut smaller: Vec<Vec<Step>> = Vec::new();
        for at in 0..steps.len() {
            let mut fewer = steps.clone();
            fewer.remove(at);
            smaller.push(fewer);
            let Step::Stage { publication, alone } = &steps[at] else {
                continue;
            };
            let mut with = |mut publication: Publication| {
                told_apart(&mut publication);
                let mut other = steps.clone();
                other[at] = Step::Stage {
                    publication,
                    alone: *alone,
                };
                smaller.push(other);
            };
            for (route, trail) in publication {
                let mut without = publication.clone();
                without.remove(route);
                with(without);
                for segment in trail.ground.iter().filter(|_| trail.ground.len() > 1) {
                    let mut less = publication.clone();
                    less.entry(*route).and_modify(|trail| {
                        trail.ground.remove(segment);
                    });
                    with(less);
                }
            }
        }
        match smaller
            .into_iter()
            .find(|other| !same_steps(other, &steps) && still(other))
        {
            Some(fewer) => steps = fewer,
            None => return steps,
        }
    }
}

fn same_steps(one: &[Step], other: &[Step]) -> bool {
    one.len() == other.len()
        && one.iter().zip(other).all(|pair| match pair {
            (Step::Stage { publication: a, .. }, Step::Stage { publication: b, .. }) => a == b,
            _ => true,
        })
}

fn setting(name: &str, otherwise: u64) -> u64 {
    std::env::var(name).map_or(otherwise, |value| value.parse().expect("a number"))
}

#[test]
fn random_histories_keep_the_rules() {
    let (first, count) = (setting("ROUTE_HISTORY_SEED", 1), setting("ROUTE_HISTORIES", 1_500));
    let threads = std::thread::available_parallelism().map_or(1, |threads| threads.get() as u64);
    let mut failures: BTreeMap<&'static str, (u64, u64)> = BTreeMap::new();
    std::thread::scope(|scope| {
        let runs: Vec<_> = (0..threads)
            .map(|thread| {
                scope.spawn(move || {
                    (first + thread..first + count)
                        .step_by(threads as usize)
                        .filter_map(|seed| broken(&Random::of(seed).history()).map(|(broken, _)| (broken.rule, seed)))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for (rule, seed) in runs.into_iter().flat_map(|run| run.join().expect("a run")) {
            let (times, lowest) = failures.entry(rule).or_insert((0, seed));
            *times += 1;
            *lowest = seed.min(*lowest);
        }
    });

    let mut report = String::new();
    for (rule, (times, seed)) in &failures {
        let (broken, log) = broken(&shrunk(Random::of(*seed).history(), rule)).expect("the same failure");
        let _ = write!(
            report,
            "\n{rule}: {times} of {count}, first seed {seed}\n{log}  => {}\n",
            broken.how
        );
    }
    assert!(failures.is_empty(), "{report}");
}

// -- The rules at their boundaries ---------------------------------------------------------------------------------

/// A route with a name under each of these numbers.
fn named(routes: &[(Number, &[u8])]) -> Vec<(At, Vec<u8>)> {
    routes
        .iter()
        .map(|&(number, ground)| ((number, Name(1)), ground.to_vec()))
        .collect()
}

impl World {
    /// Stages a named route under each of these numbers, against the published candidate. Every rule is checked.
    fn staged(&mut self, routes: &[(Number, &[u8])]) -> &Generation {
        self.staged_routes(&named(routes))
    }

    /// The same of any routes, as staging would tell them apart.
    fn staged_routes(&mut self, routes: &[(At, Vec<u8>)]) -> &Generation {
        let publication: Publication = routes.iter().map(|(at, ground)| (*at, Trail::on(ground))).collect();
        let mut apart = publication.clone();
        told_apart(&mut apart);
        assert!(
            apart.len() == publication.len(),
            "no publication staging makes: {publication:?}"
        );
        if let Err(broken) = self.stage(&publication, self.published) {
            panic!("{}: {}\n{}", broken.rule, broken.how, self.log);
        }

        self.generations.last().expect("a generation")
    }

    /// A world in which these routes are published. They have the identities 1, 2, ... in the order of their numbers.
    fn with(routes: &[(Number, &[u8])]) -> Self {
        let mut world = Self::default();
        world.then_published(routes);

        world
    }

    fn with_routes(routes: &[(At, Vec<u8>)]) -> Self {
        let mut world = Self::default();
        world.staged_routes(routes);
        world.publish(0);

        world
    }

    fn then_published(&mut self, routes: &[(Number, &[u8])]) {
        self.staged(routes);
        self.publish(self.generations.len() - 1);
    }

    /// Answers in the newest candidate, about the named route of that number.
    fn say(&mut self, number: Number, identity: i64, same: bool) {
        self.answer(self.generations.len() - 1, (number, Name(1)), identity, same);
    }
}

/// The questions of a candidate: the number, the identity, why and how many segments they share.
fn asked(generation: &Generation) -> Vec<(Number, i64, DoubtKind, usize)> {
    let doubts = generation.doubts.iter();

    doubts
        .map(|(&((number, _), identity), &(kind, shared))| (number, identity, kind, shared))
        .collect()
}

#[test]
fn a_route_continues_with_half_of_the_smaller_and_not_with_less() {
    let mut world = World::with(&[(1, &[1, 2, 3, 4])]);
    let mut identity = |ground: &[u8]| world.staged(&[(1, ground)]).of(1);

    assert_eq!(identity(&[1, 2, 8, 9]), 1, "half");
    assert_ne!(identity(&[1, 8, 9]), 1, "under half");
    assert_eq!(identity(&[1]), 1, "all of the smaller");
    assert_eq!(identity(&[1, 2, 3, 4, 5, 6, 7, 8, 9]), 1, "grown");
    assert_ne!(identity(&[8, 9]), 1, "nothing shared");
}

#[test]
fn an_identity_kept_on_less_than_half_of_the_larger_route_is_put_to_a_person() {
    let mut world = World::with(&[(1, &[1, 2, 3, 4])]);
    let mut questions = |ground: &[u8]| asked(world.staged(&[(1, ground)]));

    assert_eq!(questions(&[1]), [(1, 1, DoubtKind::WeakContinuity, 1)]);
    assert_eq!(questions(&[1, 2]), [], "half");
    assert_eq!(questions(&[1, 2, 3, 4, 5, 6, 7, 8]), [], "grown to twice");
    assert_eq!(
        questions(&[1, 2, 3, 4, 5, 6, 7, 8, 9]),
        [(1, 1, DoubtKind::WeakContinuity, 4)]
    );
}

#[test]
fn a_few_segments_passing_between_long_routes_ask_nothing() {
    let mut world = World::with(&[(1, &[1, 2, 3, 4, 5]), (2, &[11, 12, 13, 14, 15])]);

    assert_eq!(
        asked(world.staged(&[(1, &[1, 2, 3, 4]), (2, &[11, 12, 13, 14, 15, 5])])),
        []
    );
}

#[test]
fn a_route_that_leaves_shared_ground_hands_it_to_nobody() {
    let mut world = World::with(&[(1, &[1, 2, 3, 4]), (2, &[3, 4])]);

    assert_eq!(asked(world.staged(&[(1, &[1, 2]), (2, &[3, 4])])), []);
}

fn other_keeper(mut members: Members) -> Members {
    members.route.maintainer = [9; 16];

    members
}

#[test]
fn a_changed_key_is_named_by_the_part_that_changed() {
    let route = |family: i16, maintainer: u8, number: Number| {
        let mut members = Trail::on(&[1, 2]).members((number, Name(1)));
        members.route.family = family;
        members.route.maintainer = [maintainer; 16];
        members.route.organisation = [maintainer; 16];

        members
    };
    let baseline = Baseline {
        routes: vec![Known {
            identity: 1,
            route: route(0, 1, 1),
        }],
        withdrawn: Vec::new(),
    };

    for (moved, kind) in [
        (route(0, 1, 2), DoubtKind::Renumbered),
        (route(0, 2, 1), DoubtKind::MaintainerChanged),
        (route(0, 2, 2), DoubtKind::Rekeyed),
        (route(1, 1, 1), DoubtKind::Rekeyed),
        // The same organisation, though the maintainer is written otherwise: a made-up number that got a real one.
        (other_keeper(route(0, 1, 2)), DoubtKind::Renumbered),
    ] {
        let doubts = identity::resolve(&[moved], &baseline, &[]).doubts;
        assert_eq!(doubts.iter().map(|doubt| doubt.kind).collect::<Vec<_>>(), [kind]);
    }
}

#[test]
fn a_withdrawn_route_is_a_source_of_moves_for_ground_nobody_has() {
    use DoubtKind::{Merge, Renumbered, Returned};
    let mut world = World::with(&[(1, &[1, 2])]);
    world.then_published(&[]);
    assert_eq!(asked(world.staged(&[(2, &[1, 2])])), [(2, 1, Renumbered, 2)]);
    assert_eq!(asked(world.staged(&[(1, &[1, 5, 6])])), [(1, 1, Returned, 1)]);

    // While a route of the baseline has the ground, a new one beside it is asked nothing, nor is one that takes it
    // over asked about the route before that.
    world.then_published(&[(2, &[1, 2])]);
    assert_eq!(asked(world.staged(&[(2, &[1, 2]), (3, &[1, 2])])), []);
    assert_eq!(asked(world.staged(&[(3, &[1, 2])])), [(3, 2, Renumbered, 2)]);
    // Of two that had the same ground, the later one had it last.
    world.then_published(&[]);
    assert_eq!(asked(world.staged(&[(3, &[1, 2])])), [(3, 2, Renumbered, 2)]);

    // Both gone at once are both asked about.
    let mut world = World::with(&[(1, &[1, 2]), (2, &[1, 2])]);
    world.then_published(&[]);
    assert_eq!(
        asked(world.staged(&[(3, &[1, 2])])),
        [(3, 1, Merge, 2), (3, 2, Merge, 2)]
    );
}

#[test]
fn of_several_yeses_the_newest_is_applied_and_an_older_one_when_its_route_is_gone() {
    // One identity for two routes.
    let mut world = World::with(&[(1, &[1, 2, 3, 4])]);
    let halves: [(Number, &[u8]); 2] = [(2, &[1, 2]), (3, &[3, 4])];
    world.staged(&halves);
    world.say(2, 1, true);
    world.say(3, 1, true);
    assert_eq!(world.staged(&halves).holder(1), Some((3, Name(1))));
    assert_eq!(world.staged(&halves[..1]).holder(1), Some((2, Name(1))));
    world.say(2, 1, true);
    assert_eq!(world.staged(&halves).holder(1), Some((2, Name(1))), "said again");

    // Two identities for one route.
    let mut world = World::with(&[(1, &[1, 2]), (2, &[3, 4])]);
    let merged: [(Number, &[u8]); 1] = [(3, &[1, 2, 3, 4])];
    world.staged(&merged);
    world.say(3, 2, true);
    world.say(3, 1, true);
    assert_eq!(world.staged(&merged).of(3), 1);
    world.say(3, 1, false);
    assert_eq!(world.staged(&merged).of(3), 2);
}

#[test]
fn an_answer_is_for_exactly_the_route_it_was_given_for() {
    let mut world = World::with(&[(1, &[1, 2])]);
    world.staged(&[(2, &[1, 2])]);
    world.say(2, 1, true);

    let changed = world.staged(&[(2, &[1, 2, 3])]);
    assert_ne!(changed.of(2), 1);
    assert_eq!(asked(changed), [(2, 1, DoubtKind::Renumbered, 2)]);
    world.say(2, 1, false);
    assert_ne!(world.staged(&[(2, &[1, 2, 3])]).of(2), 1);
    assert_eq!(world.staged(&[(2, &[1, 2])]).of(2), 1);
}

#[test]
fn a_route_confirmed_on_less_is_asked_about_again_only_when_it_changes_again() {
    let mut world = World::with(&[(1, &[1, 2, 3])]);
    world.staged(&[(1, &[1])]);
    world.say(1, 1, true);
    world.then_published(&[(1, &[1])]);

    assert_eq!(asked(world.staged(&[(1, &[1])])), []);
    assert_eq!(asked(world.staged(&[(1, &[1, 5])])), []);
    let grown = world.staged(&[(1, &[1, 5, 6])]);
    assert_eq!((grown.of(1), asked(grown).len()), (1, 1));
}

#[test]
fn a_published_no_stays_though_the_route_goes_on_changing() {
    let mut world = World::with(&[(1, &[1, 2, 3])]);
    world.staged(&[(1, &[1])]);
    world.say(1, 1, false);
    world.then_published(&[(1, &[1])]);
    let own = world.generations.last().expect("a generation").of(1);
    assert_ne!(own, 1);

    for ground in [&[1][..], &[1, 2], &[1, 2, 3]] {
        world.then_published(&[(1, ground)]);
        assert_eq!(world.generations.last().expect("a generation").of(1), own);
    }
}

#[test]
fn a_withdrawn_route_that_was_denied_is_not_given_back_because_it_is_unchanged() {
    let mut world = World::with(&[(1, &[1, 2])]);
    world.then_published(&[]);
    // Its identity goes to another route by a newer yes, so that a person is asked about the old one as it was.
    world.staged(&[(3, &[1])]);
    world.say(3, 1, true);
    let back: [(Number, &[u8]); 2] = [(1, &[1, 2]), (3, &[1])];
    assert_eq!(asked(world.staged(&back)), [(1, 1, DoubtKind::Returned, 1)]);
    world.say(1, 1, false);

    assert_ne!(world.staged(&back[..1]).of(1), 1);
}

#[test]
fn of_several_withdrawn_routes_that_were_the_same_the_last_withdrawn_returns() {
    let route = Trail::on(&[1, 2]).members((1, Name(1)));
    let gone = |identity: i64, withdrawn_in: i64| Withdrawn {
        identity,
        route: route.clone(),
        withdrawn_in,
    };

    // Neither the identity nor the place in the list decides it.
    for (withdrawn, last) in [
        ([gone(1, 5), gone(2, 3)], 1),
        ([gone(1, 3), gone(2, 5)], 2),
        ([gone(2, 3), gone(1, 5)], 1),
    ] {
        let baseline = Baseline {
            routes: Vec::new(),
            withdrawn: withdrawn.to_vec(),
        };
        let resolution = identity::resolve(std::slice::from_ref(&route), &baseline, &[]);
        assert_eq!(resolution.assigned, [Assigned::Restored(last)]);
        assert_eq!(resolution.doubts, []);
    }
}

#[test]
fn an_unchanged_route_is_not_asked_about_though_a_yes_gave_its_identity_to_another() {
    // Number 1 had another identity before, which would be a choice for it if it had changed.
    let mut world = World::with(&[(1, &[1, 2])]);
    world.then_published(&[(1, &[8, 9])]);
    assert_eq!(asked(world.staged(&[(2, &[8, 9])])), [(2, 2, DoubtKind::Renumbered, 2)]);
    world.say(2, 2, true);

    let both = world.staged(&[(1, &[8, 9]), (2, &[8, 9])]);
    assert_eq!(both.holder(2), Some((2, Name(1))));
    assert_eq!(asked(both), []);
}

// -- Names, stretches and the two kinds of number ------------------------------------------------------------------

/// A made-up number (the even ones): its nameless ground is stretches, and each name a route.
const MADE_UP: Number = 2;
/// A real one.
const REAL: Number = 1;

fn routes(routes: &[(Number, Part, &[u8])]) -> Vec<(At, Vec<u8>)> {
    routes
        .iter()
        .map(|&(number, part, ground)| ((number, part), ground.to_vec()))
        .collect()
}

fn ground(of: std::ops::Range<u8>) -> Vec<u8> {
    of.collect()
}

/// The identity of the route that is exactly on these segments.
fn on_ground(generation: &Generation, segments: &[u8]) -> Vec<i64> {
    let wanted = Trail::on(segments).ground;

    generation
        .held
        .iter()
        .filter(|(at, _)| generation.publication[at].ground == wanted)
        .map(|(_, &identity)| identity)
        .collect()
}

#[test]
fn a_segment_added_moves_no_identity() {
    // A real number with one name is one route; so is a made-up one's name, and a stretch keeps what it had.
    for before in [
        routes(&[(REAL, Name(1), &[1])]),
        routes(&[(REAL, Nameless, &[1])]),
        routes(&[(MADE_UP, Name(1), &[1])]),
        routes(&[(MADE_UP, Stretch(0), &[1])]),
    ] {
        let mut world = World::with_routes(&before);
        let grown = vec![(before[0].0, vec![1, 2, 3])];
        let now = world.staged_routes(&grown);
        assert_eq!(on_ground(now, &[1, 2, 3]), [1], "{before:?}");
        assert!(now.doubts.len() <= 1, "{before:?}");
    }
    // Nothing is asked of a stretch however much it grows, where a route's little that is left of it is.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Stretch(0), &[1])]));
    assert_eq!(
        asked(world.staged_routes(&routes(&[(MADE_UP, Stretch(0), &[1, 2, 3])]))),
        []
    );
}

#[test]
fn of_a_stretch_split_in_two_the_larger_part_keeps_the_identity() {
    let whole = ground(0..10);
    let parts = |cut: u8| {
        vec![
            ((MADE_UP, Stretch(0)), ground(0..cut)),
            ((MADE_UP, Stretch(1)), ground(cut..10)),
        ]
    };
    let mut world = World::with_routes(&[((MADE_UP, Stretch(0)), whole.clone())]);

    let six = world.staged_routes(&parts(6));
    assert_eq!(on_ground(six, &ground(0..6)), [1]);
    assert_ne!(on_ground(six, &ground(6..10)), [1]);
    // Also when the larger is the later one.
    let four = world.staged_routes(&parts(4));
    assert_eq!(on_ground(four, &ground(4..10)), [1]);
    // Two halves: the one with the lowest segment, always.
    let halves = world.staged_routes(&parts(5));
    assert_eq!(on_ground(halves, &ground(0..5)), [1]);
    assert_eq!(asked(halves), []);
    // Cut in three equal parts it is still one of them, and the same one.
    let mut world = World::with_routes(&[((MADE_UP, Stretch(0)), ground(0..9))]);
    let thirds = [ground(6..9), ground(0..3), ground(3..6)];
    let thirds: Vec<_> = (0..)
        .zip(thirds)
        .map(|(at, ground)| ((MADE_UP, Stretch(at)), ground))
        .collect();
    let cut = world.staged_routes(&thirds);
    assert_eq!(on_ground(cut, &ground(0..3)), [1]);
}

#[test]
fn two_stretches_joined_keep_the_larger_ones_identity_and_part_again_to_their_own() {
    let apart = routes(&[
        (MADE_UP, Stretch(0), &[0, 1, 2, 3]),
        (MADE_UP, Stretch(1), &[4, 5, 6, 7, 8, 9]),
    ]);
    let joined = vec![((MADE_UP, Stretch(0)), ground(0..10))];
    let mut world = World::with_routes(&apart);
    let (small, large) = (
        on_ground(&world.generations[0], &[0, 1, 2, 3])[0],
        on_ground(&world.generations[0], &ground(4..10))[0],
    );

    let one = world.staged_routes(&joined);
    assert_eq!(on_ground(one, &ground(0..10)), [large]);
    assert_eq!(one.withdrawn.keys().copied().collect::<Vec<_>>(), [small]);
    assert_eq!(asked(one), []);
    world.publish(world.generations.len() - 1);
    let again = world.staged_routes(&apart);
    assert_eq!(on_ground(again, &ground(4..10)), [large]);
    assert_eq!(on_ground(again, &[0, 1, 2, 3]), [small], "back exactly as it was");
}

#[test]
fn a_name_corrected_on_a_real_number_that_is_one_route_is_that_route() {
    let mut world = World::with_routes(&routes(&[(REAL, Name(1), &[1, 2, 3, 4])]));
    let mut staged = |part: Part, ground: &[u8]| {
        let now = world.staged_routes(&routes(&[(REAL, part, ground)]));
        (now.held[&(REAL, part)], asked(now))
    };

    // Corrected, taken away: the number says that it is the same route.
    assert_eq!(staged(Name(2), &[1, 2, 3, 4]), (1, vec![]));
    assert_eq!(staged(Nameless, &[1, 2, 3, 4]), (1, vec![]));
    let (identity, questions) = staged(Name(2), &[1]);
    assert_eq!(
        (identity, questions),
        (1, vec![(REAL, 1, DoubtKind::WeakContinuity, 1)])
    );
    // No ground shared: the number may be reused.
    let (identity, questions) = staged(Name(2), &[8, 9]);
    assert_ne!(identity, 1);
    assert_eq!(questions, [(REAL, 1, DoubtKind::ReusedNumber, 0)]);

    // Filled in.
    let mut world = World::with_routes(&routes(&[(REAL, Nameless, &[1, 2])]));
    assert_eq!(
        world.staged_routes(&routes(&[(REAL, Name(1), &[1, 2])])).held[&(REAL, Name(1))],
        1
    );
}

#[test]
fn a_name_corrected_elsewhere_stays_with_its_ground_and_nothing_is_asked() {
    // A made-up number, and a real one with several names.
    for number in [MADE_UP, REAL] {
        // Two others on their own ground: a real number needs two names beside to have stretches.
        let publication = |part: Part, ground: &[u8]| {
            vec![
                ((number, part), ground.to_vec()),
                ((number, Name(3)), vec![8, 9]),
                ((number, Name(4)), vec![10, 11]),
            ]
        };
        let mut world = World::with_routes(&publication(Name(1), &[0, 1, 2, 3]));
        let identity = world.generations[0].held[&(number, Name(1))];

        // Another name, then none: a stretch. The same ground, or half of the larger.
        for part in [Name(2), Stretch(0)] {
            for (ground, same) in [(&[0, 1, 2, 3][..], true), (&[0, 1][..], true), (&[0][..], false)] {
                let now = world.staged_routes(&publication(part, ground));
                assert_eq!(
                    now.held[&(number, part)] == identity,
                    same,
                    "{number} {part:?} {ground:?}"
                );
                assert_eq!(asked(now), [], "{number} {part:?} {ground:?}");
            }
        }
    }
    // Two names on the very same ground, both corrected at once: ground cannot tell them apart. Each still keeps one
    // of the two, always the same one.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2]), (MADE_UP, Name(2), &[1, 2])]));
    let now = world.staged_routes(&routes(&[(MADE_UP, Name(3), &[1, 2]), (MADE_UP, Name(4), &[1, 2])]));
    assert_eq!([now.held[&(MADE_UP, Name(3))], now.held[&(MADE_UP, Name(4))]], [1, 2]);
    assert_eq!(asked(now), []);
}

#[test]
fn ground_that_passes_between_the_routes_of_one_number_asks_nothing() {
    let mut world = World::with_routes(&routes(&[
        (REAL, Name(1), &[0, 1, 2, 3]),
        (REAL, Name(2), &[4, 5, 6, 7]),
    ]));
    let moved = world.staged_routes(&routes(&[
        (REAL, Name(1), &[0, 1]),
        (REAL, Name(2), &[2, 3, 4, 5, 6, 7]),
    ]));
    assert_eq!(asked(moved), []);
    assert_eq!((moved.held[&(REAL, Name(1))], moved.held[&(REAL, Name(2))]), (1, 2));
}

#[test]
fn a_renumbering_asks_of_a_route_with_a_key_and_follows_a_stretch() {
    use DoubtKind::Renumbered;
    // A real number, with a name or without: asked, and the identity moves on a yes.
    for part in [Name(1), Nameless] {
        let mut world = World::with_routes(&routes(&[(REAL, part, &[1, 2, 3])]));
        let moved = world.staged_routes(&routes(&[(REAL + 2, part, &[1, 2, 3])]));
        assert_ne!(moved.held[&(REAL + 2, part)], 1);
        assert_eq!(asked(moved), [(REAL + 2, 1, Renumbered, 3)]);
        world.answer(world.generations.len() - 1, (REAL + 2, part), 1, true);
        let yes = world.staged_routes(&routes(&[(REAL + 2, part, &[1, 2, 3])]));
        assert_eq!(yes.held[&(REAL + 2, part)], 1);
    }
    // A made-up number that becomes a real one: each name is asked about, and each yes carries its own identity.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2]), (MADE_UP, Name(2), &[3, 4])]));
    let renumbered = routes(&[(REAL, Name(1), &[1, 2]), (REAL, Name(2), &[3, 4])]);
    assert_eq!(
        asked(world.staged_routes(&renumbered)),
        [(REAL, 1, Renumbered, 2), (REAL, 2, Renumbered, 2)]
    );
    let at = world.generations.len() - 1;
    world.answer(at, (REAL, Name(1)), 1, true);
    world.answer(at, (REAL, Name(2)), 2, true);
    let yes = world.staged_routes(&renumbered);
    assert_eq!((yes.held[&(REAL, Name(1))], yes.held[&(REAL, Name(2))]), (1, 2));
    // A stretch is followed without a question, also into a route that has a name.
    for (number, part) in [(4, Stretch(0)), (REAL, Name(1)), (REAL, Nameless)] {
        let mut world = World::with_routes(&routes(&[(MADE_UP, Stretch(0), &[1, 2, 3, 4])]));
        let now = world.staged_routes(&routes(&[(number, part, &[1, 2, 3])]));
        assert_eq!(now.held[&(number, part)], 1, "{number} {part:?}");
        assert_eq!(asked(now), []);
    }
    // Across numbers it takes half of the larger.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Stretch(0), &[1, 2, 3, 4])]));
    assert_ne!(
        world.staged_routes(&routes(&[(4, Stretch(0), &[1])])).held[&(4, Stretch(0))],
        1
    );
}

#[test]
fn name_and_ground_changed_at_once_give_a_new_identity() {
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2, 3, 4])]));
    let changed = world.staged_routes(&routes(&[(MADE_UP, Name(2), &[4, 5, 6, 7])]));

    assert_ne!(changed.held[&(MADE_UP, Name(2))], 1);
    assert_eq!(asked(changed), []);
    // A stretch whose segments are all others is another.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Stretch(0), &[1, 2])]));
    assert_ne!(
        world.staged_routes(&routes(&[(MADE_UP, Stretch(0), &[3, 4])])).held[&(MADE_UP, Stretch(0))],
        1
    );
}

#[test]
fn following_the_ground_silences_no_question() {
    // The name went to other ground and left its own nameless: the route of the name is asked about, and its
    // identity is not taken from under the question.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2])]));
    let now = world.staged_routes(&routes(&[(MADE_UP, Name(1), &[8, 9]), (MADE_UP, Stretch(0), &[1, 2])]));

    assert_ne!(now.held[&(MADE_UP, Stretch(0))], 1);
    assert_eq!(asked(now), [(MADE_UP, 1, DoubtKind::ReusedNumber, 0)]);
}

#[test]
fn a_real_number_that_changes_name_and_ground_keeps_its_identity_for_the_question() {
    // The route of the number is renamed and moved, and a stretch is left on its old ground.
    let mut world = World::with_routes(&routes(&[(REAL, Name(1), &[1, 2])]));
    let next = routes(&[(REAL, Name(2), &[8, 9]), (4, Stretch(0), &[1, 2])]);
    let now = world.staged_routes(&next);
    assert_ne!(now.held[&(4, Stretch(0))], 1);
    assert_eq!(asked(now), [(REAL, 1, DoubtKind::ReusedNumber, 0)]);
    // Yes gives it to the number's route. No lets the ground take it.
    let at = world.generations.len() - 1;
    world.answer(at, (REAL, Name(2)), 1, true);
    assert_eq!(world.staged_routes(&next).held[&(REAL, Name(2))], 1);
    world.answer(at, (REAL, Name(2)), 1, false);
    let no = world.staged_routes(&next);
    assert_eq!(no.held[&(4, Stretch(0))], 1);
    assert_eq!(asked(no), []);
}

#[test]
fn a_path_does_not_silence_the_question_about_a_trail_that_got_a_real_number() {
    // The trail is under a real number now, and its made-up one stays on the same ground without the name.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2])]));
    let next = routes(&[(REAL, Name(1), &[1, 2]), (MADE_UP, Stretch(0), &[1, 2])]);
    let now = world.staged_routes(&next);
    assert_ne!(now.held[&(MADE_UP, Stretch(0))], 1);
    // The ground went to two places, the path among them.
    assert_eq!(asked(now), [(REAL, 1, DoubtKind::Split, 2)]);
    // Yes gives it to the trail. No lets the path take it.
    let at = world.generations.len() - 1;
    world.answer(at, (REAL, Name(1)), 1, true);
    assert_eq!(world.staged_routes(&next).held[&(REAL, Name(1))], 1);
    world.answer(at, (REAL, Name(1)), 1, false);
    let no = world.staged_routes(&next);
    assert_eq!(no.held[&(MADE_UP, Stretch(0))], 1);
    assert_ne!(no.held[&(REAL, Name(1))], 1);
}

#[test]
fn a_path_waits_while_the_rest_of_its_trail_is_asked_about() {
    // Half of the trail got a real number, and the other half is left without the name.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2, 3, 4])]));
    let next = routes(&[(REAL, Name(1), &[1, 2]), (MADE_UP, Stretch(0), &[3, 4])]);
    let now = world.staged_routes(&next);
    assert_ne!(now.held[&(MADE_UP, Stretch(0))], 1);
    assert_eq!(asked(now), [(REAL, 1, DoubtKind::Split, 2)]);
    let at = world.generations.len() - 1;
    world.answer(at, (REAL, Name(1)), 1, false);
    assert_eq!(world.staged_routes(&next).held[&(MADE_UP, Stretch(0))], 1);
}

#[test]
fn a_route_that_is_asked_about_follows_no_other_ground_before_the_answer() {
    let mut world = World::with_routes(&routes(&[(REAL, Name(1), &[1, 2]), (4, Stretch(0), &[8, 9])]));
    let next = routes(&[(REAL, Name(2), &[8, 9])]);
    let now = world.staged_routes(&next);
    assert!(![1, 2].contains(&now.held[&(REAL, Name(2))]));
    assert_eq!(asked(now), [(REAL, 1, DoubtKind::ReusedNumber, 0)]);
    let at = world.generations.len() - 1;
    world.answer(at, (REAL, Name(2)), 1, true);
    assert_eq!(world.staged_routes(&next).held[&(REAL, Name(2))], 1);
    world.answer(at, (REAL, Name(2)), 1, false);
    assert_eq!(world.staged_routes(&next).held[&(REAL, Name(2))], 2);
}

#[test]
fn after_a_no_the_ground_is_followed() {
    // The number's name moved to other ground, and its old ground has another name now.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2])]));
    let next = routes(&[(MADE_UP, Name(1), &[8, 9]), (MADE_UP, Stretch(0), &[1, 2])]);
    world.staged_routes(&next);
    let at = world.generations.len() - 1;
    world.answer(at, (MADE_UP, Name(1)), 1, false);
    let no = world.staged_routes(&next);
    assert_eq!(no.held[&(MADE_UP, Stretch(0))], 1);
    assert_eq!(asked(no), []);
    world.answer(at, (MADE_UP, Name(1)), 1, true);
    assert_eq!(world.staged_routes(&next).held[&(MADE_UP, Name(1))], 1);
    // The other way round: the route that is new has a key that was withdrawn.
    let mut world = World::with_routes(&routes(&[(REAL, Name(2), &[8, 9])]));
    world.then_published(&[]);
    world.staged_routes(&routes(&[(MADE_UP, Stretch(0), &[1, 2])]));
    world.publish(world.generations.len() - 1);
    let next = routes(&[(REAL, Name(2), &[1, 2])]);
    let back = world.staged_routes(&next);
    assert_eq!(asked(back), [(REAL, 1, DoubtKind::Returned, 0)]);
    assert!(![1, 2].contains(&back.held[&(REAL, Name(2))]));
    let at = world.generations.len() - 1;
    world.answer(at, (REAL, Name(2)), 1, false);
    assert_eq!(world.staged_routes(&next).held[&(REAL, Name(2))], 2);
    world.answer(at, (REAL, Name(2)), 1, true);
    assert_eq!(world.staged_routes(&next).held[&(REAL, Name(2))], 1);
}

#[test]
fn a_correction_keeps_the_ground_from_giving_an_identity_back_when_only_a_name_is_corrected() {
    // `routes:correct --own` on the route of a real number, then a file where only its name is corrected: the
    // correction goes with the name, the two share all their ground, and no question was ever there.
    let mut world = World::with_routes(&routes(&[(REAL, Name(1), &[1, 2])]));
    world.correct((REAL, Name(2)), &[1, 2], 1);
    let now = world.staged_routes(&routes(&[(REAL, Name(2), &[1, 2])]));

    assert_ne!(now.held[&(REAL, Name(2))], 1);
}

#[test]
fn made_up_numbers_of_one_name_hand_identities_over_by_the_ground_and_ask_nothing() {
    // The lowest number of a route changes, and nothing is asked.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2, 3])]));
    let now = world.staged_routes(&routes(&[(4, Name(1), &[1, 2, 3, 4])]));
    assert_eq!(now.held[&(4, Name(1))], 1);
    assert_eq!(asked(now), []);
    // Two become one: the identity with most of the ground stays, and the other is withdrawn without a question.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2]), (4, Name(1), &[3, 4, 5])]));
    let one = world.staged_routes(&routes(&[(MADE_UP, Name(1), &[1, 2, 3, 4, 5])]));
    assert_eq!(one.held[&(MADE_UP, Name(1))], 2);
    assert_eq!(asked(one), []);
    // A small part that goes on under another number is not asked about either.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2, 3, 4, 5, 6])]));
    let parted = world.staged_routes(&routes(&[(MADE_UP, Name(1), &[1, 2, 3, 4]), (4, Name(1), &[5, 6])]));
    assert_eq!(parted.held[&(MADE_UP, Name(1))], 1);
    assert_eq!(asked(parted), []);
    // A real number in or out is asked about.
    let mut world = World::with_routes(&routes(&[(REAL, Name(1), &[1, 2])]));
    let out = world.staged_routes(&routes(&[(MADE_UP, Name(1), &[1, 2])]));
    assert_eq!(asked(out), [(MADE_UP, 1, DoubtKind::Renumbered, 2)]);
    let mut world = World::with_routes(&routes(&[(MADE_UP, Name(1), &[1, 2])]));
    let within = world.staged_routes(&routes(&[(REAL, Name(1), &[1, 2])]));
    assert_eq!(asked(within), [(REAL, 1, DoubtKind::Renumbered, 2)]);
}

#[test]
fn a_withdrawn_route_that_is_back_under_another_name_is_asked_about() {
    let mut world = World::with_routes(&routes(&[(REAL, Name(1), &[1, 2])]));
    world.then_published(&[]);
    let back = world.staged_routes(&routes(&[(REAL, Name(2), &[1, 2])]));

    assert_ne!(back.held[&(REAL, Name(2))], 1);
    assert_eq!(asked(back), [(REAL, 1, DoubtKind::Returned, 2)]);
    // A withdrawn stretch is back only exactly as it was; otherwise it is new, and nobody is asked.
    let mut world = World::with_routes(&routes(&[(MADE_UP, Stretch(0), &[1, 2])]));
    world.then_published(&[]);
    assert_eq!(
        world.staged_routes(&routes(&[(MADE_UP, Stretch(0), &[1, 2])])).held[&(MADE_UP, Stretch(0))],
        1
    );
    let changed = world.staged_routes(&routes(&[(MADE_UP, Stretch(0), &[1, 2, 3])]));
    assert_ne!(changed.held[&(MADE_UP, Stretch(0))], 1);
    assert_eq!(asked(changed), []);
}
