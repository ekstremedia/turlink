//! Random walks through everything that happens to the published catalogue (`docs/route-catalogue.md`, "Identities"
//! and "Publication"): the source changes, people answer, correct, override, review and suspend, and runs, hand
//! publications, rollbacks, resumes, closings, prunings and hand stagings come in any order. After every step the
//! promises are held against what the database has, and **what is expected comes from the small model here, never
//! from the code under test**.
//!
//! The world is small so that things meet often: three foot routes, each on one of five grounds (one segment) with one
//! of two names, beside a ski, a cycle and another route that never change. A route continues under its number on the
//! same ground, so which route is which can be told without the identity rules.
//!
//! Far from them stands what is under made-up numbers ([`Made`]): a trail under several of them, one number with two
//! names and a nameless stretch. Each changes only in ways that leave it the same thing by its ground, so the promise
//! is that it keeps one identity through every publication and that nothing is ever asked about it.
//!
//! A failure names its seed and lists every step. `ROUTE_SEQUENCES` is how many walks each lane takes and
//! `ROUTE_SEQUENCE_SEED` the first seed:
//!
//! ```shell
//! ROUTE_SEQUENCES=33 cargo test --test route_sequences
//! ```

#[path = "support/trails.rs"]
mod trails;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use app::support::route_catalogue::derive::derive;
use app::support::route_catalogue::draw::Ceilings;
use app::support::route_catalogue::gates::Gates;
use app::support::route_catalogue::outings::{lift, store, suspend};
use app::support::route_catalogue::publish::{self, Verdict};
use app::support::route_catalogue::questions::{self, Came, Correction, Told};
use app::support::route_catalogue::stage::stage;
use app::support::route_catalogue::sync::{Options, Outcome, Returning, returning, sync};
use app::support::route_catalogue::{Failure, Limits, Reason, Source, prune};
use laravel::Application;
use laravel::db::{self, FromRow, Json};
use laravel::str::Uuid;
use trails::{CYCLE, FOOT, OTHER, SKI, Trail, on, walk, zipped};

/// One walk each in the suite: a lane is a test, and the run waits for its longest test.
const LANES: u64 = 24;
/// Walks of each lane in the suite.
const WALKS: u64 = 1;
const STEPS: usize = 40;
const NAMES: [&str; 2] = ["Testløypa", "Nyløypa"];
const NUMBERS: usize = 3;
const GROUNDS: usize = 5;
/// The holds over which what was said need not have been followed: it was not all said, or not yet heard.
const UNHEARD: [&str; 3] = ["identity_questions", "yes_not_applied", "answers_after_staging"];
/// The one hold for what has been corrected. A person who overrides it has looked at who is who.
const CORRECTIONS: &str = "corrections=";

/// The foot routes of a file: the ground and the name of each number, and how what is under made-up numbers lies.
#[derive(Debug, Clone, Default)]
struct File {
    walks: BTreeMap<u32, (u32, usize)>,
    made: Made,
}

/// What stands under made-up numbers, on ground of its own. Every one keeps the segments it is told by.
#[derive(Debug, Clone, Copy, Default)]
struct Made {
    /// The batch number each of the trail's first two segments is under, and of a third when it has one.
    trail: [u32; 2],
    trail_end: Option<u32>,
    /// Whether the first of them spells the name in capitals.
    shouted: bool,
    /// The number of each of the two names, and whether the first name goes a segment further.
    two: [u32; 2],
    longer: bool,
    /// The stretch's number, and whether it goes a segment further.
    stretch: u32,
    stretched: bool,
}

/// What each thing under a made-up number is told by: the first of these segments, which the others go with.
const THINGS: [&[&str]; 4] = [&["x0", "x1", "x2"], &["x3", "x5"], &["x4"], &["x6", "x7", "x8"]];

impl Made {
    /// The source says it in another way.
    fn stir(&mut self, random: &mut Random) {
        let other = |random: &mut Random, of: usize| random.below(of) as u32;
        match random.below(7) {
            0 => self.trail[random.below(2)] = other(random, 3),
            1 => self.trail_end = (!random.one_in(3)).then(|| other(random, 3)),
            2 => self.shouted = !self.shouted,
            3 => self.two[random.below(2)] = other(random, 2),
            4 => self.longer = !self.longer,
            5 => self.stretch = 1 - self.stretch,
            _ => self.stretched = !self.stretched,
        }
    }

    fn trails(self) -> Vec<Trail> {
        let segment = |id: u32, number: u32, name: &'static str, place: u32, row: u32| {
            let (east, north) = (262_000 + place * 100, 6_700_000 + row * 10_000);

            Trail {
                id: format!("x{id}"),
                number: format!("F_{number}"),
                name,
                course: vec![[east, north], [east + 100, north]],
                ..on(FOOT, 1)
            }
        };
        let [first, second] = self.trail;
        let spelt = if self.shouted { "BYDELSRUNDEN" } else { "Bydelsrunden" };
        let [alfa, beta] = self.two;
        let mut trails = vec![
            segment(0, 11 + first, spelt, 0, 0),
            segment(1, 11 + second, "Bydelsrunden", 1, 0),
            segment(3, 20 + alfa, "Alfatråkket", 0, 1),
            segment(4, 20 + beta, "Betatråkket", 0, 2),
            segment(6, 30 + self.stretch, "", 0, 3),
            segment(7, 30 + self.stretch, "", 1, 3),
        ];
        trails.extend(self.trail_end.map(|end| segment(2, 11 + end, "Bydelsrunden", 2, 0)));
        trails.extend(self.longer.then(|| segment(5, 20 + alfa, "Alfatråkket", 1, 1)));
        trails.extend(self.stretched.then(|| segment(8, 30 + self.stretch, "", 2, 3)));

        trails
    }
}

/// What a generation has of one route.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct State {
    number: u32,
    ground: u32,
    name: usize,
}

/// The routes of a generation by their number, with the public identity of each.
type Routes = BTreeMap<u32, (State, Uuid)>;

/// A promise that did not hold, and how.
#[derive(Debug)]
struct Broken(&'static str, String);

type Step<T = ()> = Result<T, Broken>;

fn ensure(holds: bool, promise: &'static str, how: impl FnOnce() -> String) -> Step {
    if holds {
        return Ok(());
    }

    Err(Broken(promise, how()))
}

fn is_unheard(hold: &str) -> bool {
    UNHEARD.iter().any(|name| hold.starts_with(name))
}

fn is_identity_hold(hold: &str) -> bool {
    is_unheard(hold) || hold.starts_with(CORRECTIONS)
}

fn trail(state: State) -> Trail {
    Trail {
        number: state.number.to_string(),
        name: NAMES[state.name],
        ..on(FOOT, state.ground)
    }
}

/// xorshift64.
struct Random(u64);

impl Random {
    fn of(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    fn below(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;

        (self.0 >> 11) as usize % limit
    }

    fn one_in(&mut self, times: usize) -> bool {
        self.below(times) == 0
    }

    fn of_these<T: Clone>(&mut self, items: &[T]) -> Option<T> {
        (!items.is_empty()).then(|| items[self.below(items.len())].clone())
    }

    /// Mostly one of the last.
    fn recent<T: Clone>(&mut self, items: &[T]) -> Option<T> {
        (!items.is_empty()).then(|| {
            let back = self.below(items.len()).min(self.below(items.len()));

            items[items.len() - 1 - back].clone()
        })
    }
}

/// An answer a person gave.
#[derive(Debug, Clone, Copy)]
struct Answered {
    order: u64,
    question: i64,
    baseline: i64,
    identity: Uuid,
    state: State,
    same: bool,
    /// A run has to follow it while nothing is published: the question was about a candidate that a run had told of,
    /// or about the one that waited then, whoever staged what was compared with it.
    told: bool,
}

/// The last correction of a number against a baseline.
#[derive(Debug, Clone)]
enum Corrected {
    /// Its own: none of these, which it had or had been withdrawn under when that was said.
    Own(Vec<Uuid>),
    Is(Uuid),
}

/// One version of an outing's review.
#[derive(Debug, Clone, Copy)]
struct Reviewed {
    outing: Uuid,
    review_id: i64,
    version: i32,
    route: Uuid,
    ground: u32,
    name: usize,
}

/// What can be known without asking the code under test.
#[derive(Default)]
struct Model {
    generations: BTreeMap<i64, Routes>,
    /// What each was compared with, and how much had been said when it was staged.
    staged: BTreeMap<i64, (Option<i64>, u64)>,
    /// The identities that a correction against its baseline named when each was staged.
    named_when_staged: BTreeMap<i64, BTreeSet<Uuid>>,
    /// How much had been said when each identity was first published.
    first_published: BTreeMap<Uuid, u64>,
    sequence: i64,
    shown: Option<i64>,
    /// A rollback was the last thing that changed which generation is shown.
    stepped_back: bool,
    /// Each identity as it was last published, and the identities in the order they were first published.
    published: Vec<(Uuid, State)>,
    /// The grounds each identity has been published on.
    grounds: Vec<(Uuid, u32)>,
    /// Where a person has said an identity belongs: on a ground, or under a number.
    put_on_ground: Vec<(Uuid, u32)>,
    put_under_number: Vec<(Uuid, u32)>,
    answers: Vec<Answered>,
    corrections: BTreeMap<(i64, u32), (u64, Corrected)>,
    said: u64,
    /// Every version of every review, the outings that are suspended, and the versions that the active publication
    /// may serve: those that were the last of their outing when it chose its reviews or, for a resume or reopening,
    /// that still are. Only those may be followed.
    reviews: Vec<Reviewed>,
    suspended: BTreeSet<Uuid>,
    listed: BTreeSet<i64>,
    /// Published generations, since whose publication nothing has been said, with what each was published over.
    unsaid: BTreeMap<i64, Vec<String>>,
    /// Candidates a run has told of.
    told: BTreeSet<i64>,
    /// Generations rolled back from since a new one was last published.
    rolled_back_from: BTreeSet<i64>,
    /// The identities that have been published under each number on each ground.
    had: BTreeSet<(u32, u32, Uuid)>,
    /// The identity of each segment under a made-up number in each generation, and of each thing there ([`THINGS`])
    /// as it was first published.
    made: BTreeMap<i64, BTreeMap<String, Uuid>>,
    made_published: Vec<Uuid>,
    /// How the file that is being staged has it, and the one each generation was staged from.
    staging: Made,
    made_in: BTreeMap<i64, Made>,
}

/// What stands about each identity and route: when the last word was said, and whether it was yes.
type Words = BTreeMap<(Uuid, State), (u64, bool)>;

impl Model {
    /// The last version of each outing's review.
    fn latest(&self) -> Vec<Reviewed> {
        let is_last = |review: &&Reviewed| {
            !self
                .reviews
                .iter()
                .any(|newer| newer.outing == review.outing && newer.version > review.version)
        };

        self.reviews.iter().filter(is_last).copied().collect()
    }

    /// What no longer counts, by the generation it was said of: questions with an answer and routes with a
    /// correction that stands.
    fn set_aside(&self) -> BTreeMap<i64, (i64, i64)> {
        self.rolled_back_from
            .iter()
            .filter(|&&generation| Some(generation) != self.shown)
            .map(|&generation| {
                let answered: BTreeSet<(Uuid, State)> = self
                    .answers
                    .iter()
                    .filter(|answer| answer.baseline == generation)
                    .map(|answer| (answer.identity, answer.state))
                    .collect();
                let corrected = self
                    .corrections
                    .keys()
                    .filter(|(against, _)| *against == generation)
                    .count();

                (generation, (answered.len() as i64, corrected as i64))
            })
            .filter(|(_, said)| *said != (0, 0))
            .collect()
    }

    fn say(&mut self) -> u64 {
        self.said += 1;
        self.unsaid.clear();

        self.said
    }

    /// The words that stand about the routes of `generation`, a candidate compared with `baseline`. Before anything
    /// is published, those about the candidates a run has told of that still reach it. A number that is not there has
    /// no route to follow a word on: that its correction is not lost quietly is a promise of its own.
    fn words(&self, baseline: Option<i64>, generation: i64) -> Words {
        let routes = &self.generations[&generation];
        let is_there = |state: &State| routes.get(&state.number).is_some_and(|(there, _)| there == state);
        let mut words = Words::new();
        let mut put = |identity, state, order, same| {
            let word = words.entry((identity, state)).or_insert((order, same));
            if order >= word.0 {
                *word = (order, same);
            }
        };
        for answer in &self.answers {
            let counts = match baseline {
                Some(baseline) => answer.baseline == baseline,
                None => answer.told && self.reaches(generation, answer),
            };
            if counts && is_there(&answer.state) {
                put(answer.identity, answer.state, answer.order, answer.same);
            }
        }
        for (&(against, number), (order, said)) in &self.corrections {
            let Some(&(state, _)) = routes.get(&number).filter(|_| baseline == Some(against)) else {
                continue;
            };
            match said {
                Corrected::Own(denied) => denied.iter().for_each(|&identity| put(identity, state, *order, false)),
                Corrected::Is(identity) => put(*identity, state, *order, true),
            }
        }

        words
    }

    /// Whether an answer given before anything was published still has to show in `generation`. Not once the route's
    /// identity has dropped out of what was continued since it was heard: nothing unpublished comes back. And not one
    /// that another comparison was spoken about after, before the next run: only one can be made, that of the last
    /// word.
    fn reaches(&self, generation: i64, said: &Answered) -> bool {
        // Nor a yes whose identity or number a later yes has since put on something else.
        let superseded = self.answers.iter().any(|later| {
            later.same
                && later.order > said.order
                && later.state != said.state
                && (later.identity == said.identity || later.state.number == said.state.number)
        });
        if said.same && superseded {
            return false;
        }
        let mut chain = vec![generation];
        while let Some(&(Some(compared), _)) = chain.last().and_then(|last| self.staged.get(last)) {
            chain.push(compared);
        }
        // Nor a no that a later yes has gone past: the identity was given to the same number under another name, and a
        // real number that is one route is that route under whatever name it gets back.
        let gone_past = !said.same
            && self.answers.iter().any(|later| {
                let number = later.state.number;

                later.same
                    && later.order > said.order
                    && (later.identity, number) == (said.identity, said.state.number)
                    && later.state != said.state
                    && chain.iter().any(|generation| {
                        self.generations[generation].get(&number) == Some(&(later.state, later.identity))
                    })
            });
        if gone_past {
            return false;
        }
        let heard = chain.iter().position(|generation| {
            let (compared, at) = self.staged[generation];

            compared == Some(said.baseline) && at >= said.order
        });
        if let Some(heard) = heard {
            return chain[..=heard].iter().all(|generation| {
                let routes = &self.generations[generation];

                routes.values().any(|(_, identity)| *identity == said.identity)
            });
        }
        let next_run = self
            .told
            .iter()
            .chain([&generation])
            .map(|told| self.staged[told].1)
            .filter(|&at| at >= said.order)
            .min();

        !self.answers.iter().any(|later| {
            later.baseline != said.baseline && later.order > said.order && next_run.is_none_or(|at| later.order <= at)
        })
    }

    /// How many routes of `baseline` have a correction that stands.
    fn corrected(&self, baseline: i64) -> usize {
        self.corrections
            .keys()
            .filter(|(against, _)| *against == baseline)
            .count()
    }

    /// A candidate compared with what is shown is held for all of them, whatever it came to.
    fn tells_of_corrections(&self, generation: i64, holds: &[String]) -> Step {
        let Some(shown) = self.shown else {
            return Ok(());
        };
        let standing = self.corrected(shown);
        let told: Vec<&String> = holds.iter().filter(|hold| hold.starts_with(CORRECTIONS)).collect();
        let expected = (standing > 0).then(|| format!("{CORRECTIONS}{standing}"));

        ensure(
            told == expected.iter().collect::<Vec<_>>(),
            "a standing correction holds",
            || format!("generation {generation} against {shown} with {standing} is held for {holds:?}"),
        )
    }

    /// Each line told of a held candidate's corrections, against the routes and words here: one for each route the
    /// hold counts, naming the identity its number has, and saying what is so of it.
    fn reads_true(&self, generation: i64, holds: &[String], told: &[Told]) -> Step {
        let counted = holds
            .iter()
            .find_map(|hold| hold.strip_prefix(CORRECTIONS)?.parse::<usize>().ok())
            .unwrap_or(0);
        ensure(told.len() == counted, "as many lines as the hold counts", || {
            format!("generation {generation} is held for {holds:?} and told {told:?}")
        })?;
        if told.is_empty() {
            return Ok(());
        }
        let (baseline, staged) = self.staged[&generation];
        let baseline = baseline.expect("what has corrections was compared with something");
        let routes = &self.generations[&generation];
        let mut numbers = BTreeSet::new();
        for line in told {
            let found = self.generations[&baseline]
                .iter()
                .find(|(_, (_, identity))| *identity == line.route);
            let corrected = found.and_then(|(&number, &(was, _))| {
                let (order, said) = self.corrections.get(&(baseline, number))?;

                Some((number, was, *order, said))
            });
            let Some((number, was, order, said)) = corrected else {
                return Err(Broken("a line is of a corrected route", format!("{line:?}")));
            };
            numbers.insert(number);
            let there = routes.get(&number).copied();
            let so = || {
                format!(
                    "generation {generation} against {baseline}: {line:?}, while {number} is {there:?} there, was \
                     {was:?}, and was said {said:?} at {order} (staged at {staged}); answers {:?}",
                    self.answers
                        .iter()
                        .filter(|answer| answer.baseline == baseline)
                        .collect::<Vec<_>>()
                )
            };
            ensure(
                line.here == there.map(|(_, identity)| identity),
                "a line names the identity the number has",
                so,
            )?;
            let Some((state, here)) = there else {
                ensure(line.came == Came::Missing, "a line says what the number came to", so)?;
                continue;
            };
            // Whether the number came to what was meant.
            let meant = match (said, line.said) {
                // A route of its own is one that nothing was published as when that was said: it may have been
                // published since, by what followed the word and was then rolled back from.
                (Corrected::Own(denied), Correction::Own) => {
                    let since = self.first_published.get(&here).is_none_or(|&first| first >= order);

                    since && !denied.contains(&here)
                }
                (Corrected::Is(identity), Correction::Is(named)) if named == *identity => here == named,
                _ => return Err(Broken("a line says what was said", so())),
            };
            let answer = self
                .answers
                .iter()
                .filter(|answer| answer.baseline == baseline && answer.identity == here && answer.state == state)
                .max_by_key(|answer| answer.order);
            let own = line.said == Correction::Own;
            // The question it names is one about the identity the route has, and its last answer is this.
            let names = |question: i64, same: bool| {
                self.answers
                    .iter()
                    .filter(|answer| answer.question == question)
                    .max_by_key(|answer| answer.order)
                    .is_some_and(|last| last.same == same && last.identity == here && last.baseline == baseline)
            };
            let other_ground = state.ground != was.ground;
            let true_of_it = match line.came {
                Came::Followed => meant && !other_ground,
                Came::OtherGround => meant && other_ground,
                Came::Missing => false,
                // What was staged before the word may have a published identity by an earlier one.
                Came::Unheard => order > staged && (!meant || (own && self.first_published.contains_key(&here))),
                Came::Overruled => !meant && order <= staged,
                // Also when the identity is one that was published since, by what followed the `--own`: the yes to it
                // still goes before.
                Came::Yes(question) => own && names(question, true),
                Came::Stale(question) => {
                    own && names(question, false) && answer.is_some_and(|last| last.order > staged)
                }
            };
            ensure(true_of_it, "a line says what the number came to", so)?;
            // A yes that stood when this was staged is what gave the identity: it is told, with how to take it back.
            ensure(
                !own || !answer.is_some_and(|last| last.same && last.order <= staged)
                    || matches!(line.came, Came::Yes(_)),
                "a yes that goes before an own correction is told",
                so,
            )?;
        }

        ensure(numbers.len() == told.len(), "as many lines as the hold counts", || {
            format!("generation {generation} is told twice of a route: {told:?}")
        })
    }

    /// A number on ground it has been published on gets an identity it had there, unless a person spoke about that
    /// very ground against what is shown, or overrode a hold about who is who.
    fn gets_what_was_there(&self, before: i64, routes: &Routes, overridden: &[String]) -> Step {
        if overridden.iter().any(|hold| is_identity_hold(hold)) {
            return Ok(());
        }
        for (&number, &(state, identity)) in routes {
            // One that has since been published under another number is that route's now.
            let had: Vec<Uuid> = self
                .had
                .iter()
                .filter(|(under, ground, _)| (*under, *ground) == (number, state.ground))
                .map(|(_, _, identity)| *identity)
                .filter(|had| {
                    self.published
                        .iter()
                        .any(|(known, last)| known == had && last.number == number)
                })
                .collect();
            let answered = self
                .answers
                .iter()
                .any(|answer| answer.baseline == before && answer.state.ground == state.ground);
            let corrected = self.corrections.keys().any(|&(against, number)| {
                against == before
                    && self.generations[&before]
                        .get(&number)
                        .is_some_and(|(was, _)| was.ground == state.ground)
            });
            // One identity is one route's: what a person gave to another number cannot be here as well.
            let given_away = had.iter().all(|had| {
                let elsewhere = routes.iter().any(|(&other, (_, used))| other != number && used == had);
                let said = self.corrections.iter().any(|((against, _), (_, said))| {
                    *against == before && matches!(said, Corrected::Is(identity) if identity == had)
                }) || self
                    .answers
                    .iter()
                    .any(|answer| answer.baseline == before && answer.identity == *had && answer.same);

                elsewhere && said
            });
            ensure(
                had.contains(&identity) || given_away || answered || corrected,
                "a number on ground it was on gets an identity it had there",
                || format!("{state:?} was {had:?} and is {identity}"),
            )?;
        }

        Ok(())
    }

    /// Whether a person has said something against `baseline` that can move this route or this identity.
    fn touched(&self, baseline: i64, state: State, identity: Uuid) -> bool {
        self.answers
            .iter()
            .any(|answer| answer.baseline == baseline && (answer.identity == identity || answer.state == state))
            || self.corrections.iter().any(|(&(against, number), (_, said))| {
                against == baseline
                    && (number == state.number || matches!(said, Corrected::Is(other) if *other == identity))
            })
    }

    /// The newest yes is followed first, each identity and each route once, and no no is gone against.
    fn follows(&self, routes: &Routes, words: &Words) -> Result<(), String> {
        let mut yes: Vec<_> = words.iter().filter(|(_, word)| word.1).collect();
        yes.sort_by_key(|(_, word)| std::cmp::Reverse(word.0));
        let (mut identities, mut numbers) = (BTreeSet::new(), BTreeSet::new());
        for (&(identity, state), _) in yes {
            if identities.contains(&identity) || numbers.contains(&state.number) {
                continue;
            }
            identities.insert(identity);
            numbers.insert(state.number);
            if routes[&state.number].1 != identity {
                return Err(format!(
                    "route {} was said to be {identity} and is {}",
                    state.number, routes[&state.number].1
                ));
            }
        }
        for (&(identity, state), _) in words.iter().filter(|(_, word)| !word.1) {
            if routes[&state.number].1 == identity {
                return Err(format!("route {} was said not to be {identity} and is", state.number));
            }
        }

        Ok(())
    }

    /// Holds a newly published generation against what was shown before it.
    fn on_published(&mut self, generation: i64, overridden: &[String]) -> Step {
        let routes = self.generations[&generation].clone();
        let before = self.shown;
        let identities: BTreeSet<Uuid> = routes.values().map(|(_, identity)| *identity).collect();
        ensure(identities.len() == routes.len(), "one identity, one route", || {
            format!("generation {generation} has one identity twice: {routes:?}")
        })?;
        let made = &self.made[&generation];
        let things: Vec<Uuid> = THINGS.iter().map(|segments| made[segments[0]]).collect();
        let is_whole = THINGS.iter().zip(&things).all(|(segments, thing)| {
            let mut present = segments.iter().filter_map(|segment| made.get(*segment));

            present.all(|identity| identity == thing)
        });
        let are_apart = things.iter().collect::<BTreeSet<_>>().len() == things.len();
        ensure(
            is_whole && are_apart,
            "what is under made-up numbers is one thing each",
            || format!("generation {generation}: {made:?}"),
        )?;
        ensure(
            self.made_published.is_empty() || self.made_published == things,
            "a thing under made-up numbers keeps its identity",
            || format!("{things:?} was {:?}", self.made_published),
        )?;
        self.made_published = things;
        for (&number, &(state, identity)) in &routes {
            let held: Vec<u32> = self
                .grounds
                .iter()
                .filter(|(known, _)| *known == identity)
                .map(|(_, ground)| *ground)
                .collect();
            ensure(
                held.is_empty()
                    || held.contains(&state.ground)
                    || self.put_on_ground.contains(&(identity, state.ground))
                    || self.put_under_number.contains(&(identity, number)),
                "one identity, one route",
                || format!("{identity} was published on ground {held:?} and is on {}", state.ground),
            )?;
            if !held.contains(&state.ground) {
                self.grounds.push((identity, state.ground));
            }
        }
        if let Some(before) = before {
            self.keeps(before, generation, overridden)?;
            self.gets_what_was_there(before, &routes, overridden)?;
            ensure(
                self.corrected(before) == 0 || overridden.iter().any(|hold| hold.starts_with("corrections")),
                "no standing correction is gone unless overridden or taken back",
                || {
                    format!(
                        "generation {generation} follows {before}, published over {overridden:?}: {:?}",
                        self.corrections
                    )
                },
            )?;
            self.tells_of_corrections(generation, overridden)?;
        }
        let was_told = before.is_some() || self.told.contains(&generation);
        if was_told && !overridden.iter().any(|hold| is_unheard(hold)) {
            let words = self.words(before, generation);
            self.follows(&routes, &words)
                .map_err(|how| Broken("what was said is followed or holds", how))?;
        }
        self.remember(generation);

        Ok(())
    }

    /// A route whose number and ground are what they were keeps its identity, and one that is back as it was
    /// published gets that identity, unless a person said something about it.
    ///
    /// Publishing over `answers_after_staging` takes the candidate as it was staged, what has been said since not
    /// heard: an identity that a correction named then may still be on the route it was given to.
    fn keeps(&self, before: i64, generation: i64, overridden: &[String]) -> Step {
        let routes = &self.generations[&generation];
        let shown = &self.generations[&before];
        let words = self.words(Some(before), generation);
        let is_as_staged = overridden.iter().any(|hold| hold.starts_with("answers_after_staging"));
        for (&number, &(state, identity)) in routes {
            let carried = shown.get(&number).filter(|(was, _)| was.ground == state.ground);
            if let Some(&(was, kept)) = carried {
                ensure(
                    identity == kept
                        || self.touched(before, state, kept)
                        || (is_as_staged && self.named_when_staged[&generation].contains(&kept)),
                    "a route that continues keeps its identity",
                    || format!("{was:?} was {kept} and {state:?} is {identity}"),
                )?;
                continue;
            }
            let back: Vec<Uuid> = self
                .published
                .iter()
                .filter(|(known, last)| {
                    *last == state
                        && words.get(&(*known, state)).is_none_or(|word| word.1)
                        && !routes
                            .values()
                            .any(|(other, used)| used == known && other.number != number)
                })
                .map(|(known, _)| *known)
                .collect();
            let said_yes = words.iter().any(|(about, word)| about.1 == state && word.1);
            ensure(
                back.is_empty() || back.contains(&identity) || said_yes,
                "a route that is back as it was published gets that identity",
                || format!("{state:?} was published as {back:?} and is {identity}"),
            )?;
        }

        Ok(())
    }

    fn remember(&mut self, generation: i64) {
        for &(state, identity) in self.generations[&generation].values() {
            self.first_published.entry(identity).or_insert(self.said);
            self.had.insert((state.number, state.ground, identity));
            match self.published.iter_mut().find(|(known, _)| *known == identity) {
                Some(last) => last.1 = state,
                None => self.published.push((identity, state)),
            }
        }
    }
}

/// A scratch directory that is removed with the walk.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "route-sequences-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).expect("a scratch directory");

        Self(path)
    }

    fn file(&self, trails: &[Trail]) -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = self.0.join(format!("{}.zip", NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::write(&path, zipped(trails)).expect("an archive");

        path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(FromRow)]
struct RouteRow {
    number: String,
    name: String,
    local_id: String,
    public_id: Uuid,
}

#[derive(Clone, FromRow)]
struct QuestionRow {
    id: i64,
    baseline_id: i64,
    asked: Uuid,
    generation_id: i64,
    number: String,
    name: String,
    local_id: String,
}

fn state(number: &str, name: &str, local_id: &str) -> State {
    State {
        number: number.parse().expect("a number"),
        ground: local_id[1..].parse().expect("a ground"),
        name: NAMES.iter().position(|known| *known == name).expect("a name"),
    }
}

/// One walk.
struct Walk {
    random: Random,
    model: Model,
    file: File,
    files: Vec<File>,
    scratch: Scratch,
    steps: Vec<String>,
}

fn database(failure: &Failure) -> Step {
    ensure(failure.reason != Reason::Database, "the database takes it", || {
        format!("{failure:?}")
    })
}

fn moment() -> laravel::time::Timestamp {
    laravel::now().timestamp()
}

impl Walk {
    fn new(seed: u64) -> Self {
        Self {
            random: Random::of(seed),
            model: Model::default(),
            file: File {
                walks: (1..=3).map(|number| (number, (number, 0))).collect(),
                made: Made {
                    trail: [0, 1],
                    ..Made::default()
                },
            },
            files: Vec::new(),
            scratch: Scratch::new(),
            steps: Vec::new(),
        }
    }

    fn note(&mut self, step: String) {
        self.steps.push(step);
    }

    async fn walk(&mut self) -> Step {
        if !self.random.one_in(4) {
            self.sync().await?;
            self.publish_by_hand().await?;
        }
        for _ in 0..STEPS {
            self.step().await?;
        }

        Ok(())
    }

    async fn step(&mut self) -> Step {
        let head = publish::head().await.expect("a query");
        let closed = head.as_ref().is_some_and(publish::Head::is_closed);
        let pinned = head.is_some_and(|head| head.pinned);
        // While a rollback or a closing stands, reviews are corrected, and then it is lifted.
        if (closed || pinned) && self.random.one_in(4) {
            return self.review_again().await;
        }
        if closed && self.random.one_in(2) {
            return self.reopen().await;
        }
        if self.model.published.is_empty() && self.random.one_in(3) {
            return self.yes_beside_the_waiting_one().await;
        }
        match self.random.below(100) {
            0..22 => {
                self.change();
                self.sync().await
            }
            22..32 => self.sync().await,
            32..42 => self.answer().await,
            42..46 => self.yes_and_own().await,
            46..56 => self.correct().await,
            56..64 => self.publish_by_hand().await,
            64..72 => self.roll_back().await,
            72..79 => self.resume().await,
            79..81 => self.close().await,
            81..84 => self.reopen().await,
            84..86 => self.prune().await,
            86..91 => self.stage_by_hand().await,
            91..96 => self.review().await,
            _ => self.suspend_or_lift().await,
        }
    }

    /// The source publishes something else.
    fn change(&mut self) {
        self.files.push(self.file.clone());
        if self.random.one_in(3) {
            self.file.made.stir(&mut self.random);
        }
        let number = 1 + self.random.below(NUMBERS) as u32;
        let other = 1 + self.random.below(NUMBERS) as u32;
        let free: Vec<u32> = (1..=GROUNDS as u32)
            .filter(|ground| self.file.walks.values().all(|(used, _)| used != ground))
            .collect();
        match self.random.below(8) {
            0 | 1 => {
                if let Some(route) = self.file.walks.get_mut(&number) {
                    route.1 = 1 - route.1;
                }
            }
            2 => {
                if self.file.walks.len() > 1 {
                    self.file.walks.remove(&number);
                }
            }
            // A number that comes back, mostly as it was.
            3 => {
                let was = self
                    .files
                    .iter()
                    .rev()
                    .find_map(|file| file.walks.get(&number).copied());
                let route = was
                    .filter(|(ground, _)| free.contains(ground))
                    .or_else(|| self.random.of_these(&free).map(|ground| (ground, 0)));
                if let Some(route) = route {
                    self.file.walks.entry(number).or_insert(route);
                }
            }
            // Two numbers change places.
            4 => {
                let walks = &mut self.file.walks;
                if let (Some(&first), Some(&second)) = (walks.get(&number), walks.get(&other)) {
                    walks.insert(number, second);
                    walks.insert(other, first);
                }
            }
            // A number is put on other ground.
            5 => {
                if let Some(ground) = self.random.of_these(&free) {
                    self.file.walks.insert(number, (ground, 0));
                }
            }
            // As it was once, under made-up numbers too.
            _ => {
                if let Some(earlier) = self.random.recent(&self.files) {
                    self.file = earlier;
                }
            }
        }
    }

    fn options(&self, file: &File, broken: bool) -> Options {
        let routes = file
            .walks
            .iter()
            .map(|(&number, &(ground, name))| trail(State { number, ground, name }));
        let others = [on(SKI, 901), on(CYCLE, 902), on(OTHER, 903)];
        let mut trails: Vec<Trail> = routes.chain(others).chain(file.made.trails()).collect();
        trails[0].broken = broken;
        let source = Source::File(self.scratch.file(&trails));
        let mut options = Options::new(source, self.scratch.0.join("downloads"));
        options.limits = Limits {
            retry_delay: Duration::ZERO,
            ..Limits::default()
        };
        options.min_free_bytes = 0;

        options
    }

    async fn sync(&mut self) -> Step {
        let broken = self.random.one_in(30);
        let file = self.file.clone();
        // What waits for no more than a look at the corrections is mostly published, as an operator would.
        match self.run(&file, broken).await? {
            Some(Outcome::Held { generation_id, holds })
                if holds.iter().all(|hold| hold.starts_with("corrections")) && !self.random.one_in(3) =>
            {
                self.publish_over(generation_id, holds).await
            }
            _ => Ok(()),
        }
    }

    async fn run(&mut self, file: &File, broken: bool) -> Step<Option<Outcome>> {
        let head = publish::head().await.expect("a query");
        let stands = head.as_ref().is_some_and(|head| head.pinned || head.is_closed());
        let sequence = self.model.sequence;
        self.model.staging = file.made;
        let synced = sync(&self.options(file, broken), moment()).await;
        let outcome = match synced {
            Ok(synced) => {
                if let Err(failure) = &synced.pruned {
                    database(failure)?;
                }
                synced.outcome
            }
            Err(failure) => Err(failure),
        };
        self.note(format!("sync {file:?} broken={broken} -> {outcome:?}"));
        if let Err(failure) = &outcome {
            database(failure)?;
        }
        self.observe().await?;
        ensure(
            !stands || self.model.sequence == sequence,
            "a pinned or closed catalogue publishes nothing",
            || format!("sequence {sequence} became {}", self.model.sequence),
        )?;
        if let Ok(Outcome::Held { generation_id, holds }) = &outcome {
            let routes = self.model.generations.get(generation_id);
            let holds_identity = holds.iter().any(|hold| is_identity_hold(hold));
            if let Some(routes) = routes.filter(|_| self.model.published.is_empty() && !holds_identity) {
                let words = self.model.words(None, *generation_id);
                self.model
                    .follows(routes, &words)
                    .map_err(|how| Broken("what was said before the first publication is followed or holds", how))?;
            }
            self.check_told(*generation_id, holds).await?;
            self.model.told.insert(*generation_id);
        }

        Ok(outcome.ok())
    }

    /// Holds what a candidate is held for, and what is told of it, against the model.
    async fn check_told(&mut self, generation: i64, holds: &[String]) -> Step {
        self.model.tells_of_corrections(generation, holds)?;
        let told = questions::told(generation).await.expect("a query");

        self.model.reads_true(generation, holds, &told)
    }

    /// Every question of every generation, however it was staged.
    async fn questions(&mut self) -> Vec<QuestionRow> {
        db::query!(
            "SELECT q.id, q.baseline_id, asked.public_id AS asked, l.generation_id, m.number, m.name, f.local_id
               FROM route_generation_questions l
               JOIN route_identity_questions q ON q.id = l.question_id
               JOIN route_identities asked ON asked.id = q.identity_id
               JOIN route_memberships m ON m.generation_id = l.generation_id AND m.group_id = l.group_id
               JOIN route_features f ON f.generation_id = m.generation_id AND f.id = m.feature_id
              ORDER BY q.id, l.generation_id"
        )
        .select_as::<QuestionRow>()
        .await
        .expect("a query")
    }

    async fn answer(&mut self) -> Step {
        let questions = self.questions().await;
        let Some(question) = self.random.recent(&questions) else {
            return Ok(());
        };
        let same = !self.random.one_in(3);

        self.say_answer(&questions, &question, same).await
    }

    /// The candidate that waits: the newest a run has told of that is still there.
    async fn waiting(&self) -> Option<i64> {
        for &generation in self.model.told.iter().rev() {
            if is_there(generation).await {
                return Some(generation);
            }
        }

        None
    }

    async fn say_answer(&mut self, questions: &[QuestionRow], question: &QuestionRow, same: bool) -> Step {
        let kept_to = self.model.published.is_empty() && self.waiting().await == Some(question.baseline_id);
        let told = kept_to
            || questions
                .iter()
                .any(|other| other.id == question.id && self.model.told.contains(&other.generation_id));
        let about = state(&question.number, &question.name, &question.local_id);
        let answered = questions::answer(question.id, same, "ticket 2").await;
        self.note(format!(
            "answer {about:?} is {} (against {}): {same} -> {answered:?}",
            question.asked, question.baseline_id
        ));
        match answered {
            Ok(()) => {
                let head = publish::head()
                    .await
                    .expect("a query")
                    .and_then(|head| head.generation_id);
                ensure(
                    head.is_none_or(|shown| shown == question.baseline_id),
                    "an answer that could count for nothing is refused",
                    || format!("against {} while {head:?} is shown", question.baseline_id),
                )?;
                let order = self.model.say();
                self.model.answers.push(Answered {
                    order,
                    question: question.id,
                    baseline: question.baseline_id,
                    identity: question.asked,
                    state: about,
                    same,
                    told,
                });
                if same {
                    self.model.put_on_ground.push((question.asked, about.ground));
                }
            }
            Err(failure) => database(&failure)?,
        }

        self.observe().await
    }

    async fn correct(&mut self) -> Step {
        let Some(shown) = self.model.shown else {
            return Ok(());
        };
        let routes = self.model.generations[&shown].clone();
        let foot: Vec<(State, Uuid)> = routes
            .values()
            .copied()
            .filter(|(state, _)| state.number < 900)
            .collect();
        let Some((about, route)) = self.random.of_these(&foot) else {
            return Ok(());
        };
        let known: Vec<Uuid> = self
            .model
            .published
            .iter()
            .filter(|(_, state)| state.number < 900)
            .map(|(identity, _)| *identity)
            .collect();
        let other = self.random.recent(&known).filter(|_| self.random.one_in(2));

        self.say_correction(shown, about, route, other).await
    }

    /// Says of the route that is published as `route` what it should have been known as: `other`, or one of its own.
    async fn say_correction(&mut self, shown: i64, about: State, route: Uuid, other: Option<Uuid>) -> Step {
        let routes = self.model.generations[&shown].clone();
        let correction = other.map_or(Correction::Own, Correction::Is);
        let corrected = questions::correct(route, correction, "ticket 3").await;
        self.note(format!("correct {about:?} {route}: {correction:?} -> {corrected:?}"));
        match corrected {
            Ok(()) => {
                let order = self.model.say();
                let key = (shown, about.number);
                match other {
                    None => {
                        let held: BTreeSet<Uuid> = routes.values().map(|(_, identity)| *identity).collect();
                        let gone = self
                            .model
                            .published
                            .iter()
                            .filter(|(identity, last)| last.number == about.number && !held.contains(identity))
                            .map(|(identity, _)| *identity);
                        let denied = gone.chain([route]).collect();
                        self.model.corrections.insert(key, (order, Corrected::Own(denied)));
                    }
                    // Naming what it has takes back what was said.
                    Some(other) if other == route => {
                        self.model.corrections.remove(&key);
                    }
                    Some(other) => {
                        self.model.put_under_number.push((other, about.number));
                        self.model.corrections.insert(key, (order, Corrected::Is(other)));
                    }
                }
            }
            Err(failure) => database(&failure)?,
        }

        self.observe().await
    }

    /// A yes about a route of what is shown, and that it is one of its own, in either order, and then the file the
    /// question was asked of: the two words that look as if they agree with each other and do not.
    async fn yes_and_own(&mut self) -> Step {
        let Some(shown) = self.model.shown else {
            return Ok(());
        };
        let questions = self.questions().await;
        let here: Vec<QuestionRow> = questions
            .iter()
            .filter(|question| question.baseline_id == shown)
            .cloned()
            .collect();
        let Some(question) = self.random.recent(&here) else {
            return Ok(());
        };
        let number: u32 = question.number.parse().expect("a number");
        let Some(&(was, route)) = self.model.generations[&shown].get(&number) else {
            return Ok(());
        };
        let own_first = self.random.one_in(2);
        if own_first {
            self.say_correction(shown, was, route, None).await?;
        }
        self.say_answer(&questions, &question, true).await?;
        if !own_first {
            self.say_correction(shown, was, route, None).await?;
        }
        let file = self.file_of(question.generation_id);
        self.run(&file, false).await?;
        // And sometimes the yes is taken back before anyone looks again.
        if self.random.one_in(4) {
            self.say_answer(&questions, &question, false).await?;
        }

        Ok(())
    }

    /// While nothing is published: a changed file staged by hand against the candidate that waits, a yes to what it
    /// asks, and then the run of that file. The run hears the yes, and does not only ask again.
    async fn yes_beside_the_waiting_one(&mut self) -> Step {
        // Mostly once the waiting one was itself compared with something, so that there is something beside it.
        let waiting = self.waiting().await;
        let Some(waiting) = waiting.filter(|waiting| self.model.staged[waiting].0.is_some() || self.random.one_in(3))
        else {
            self.change();

            return self.sync().await;
        };
        self.change();
        let file = self.file.clone();
        let Some(apart) = self.stage(&file, Some(waiting)).await? else {
            return Ok(());
        };
        let questions = self.questions().await;
        let asked: Vec<QuestionRow> = questions
            .iter()
            .filter(|question| question.generation_id == apart)
            .cloned()
            .collect();
        let Some(question) = self.random.of_these(&asked) else {
            return Ok(());
        };
        // Sometimes a person stages something else by hand, on what the waiting one was compared with, before the run.
        self.say_answer(&questions, &question, true).await?;
        if let Some(earlier) = self.model.staged[&waiting].0.filter(|_| self.random.one_in(2)) {
            let other = match self.random.recent(&self.files) {
                Some(other) if self.random.one_in(2) => other,
                _ => file.clone(),
            };
            self.stage(&other, Some(earlier)).await?;
        }
        // What was said of the waiting one's own comparison since it was staged goes before.
        let (compared, seen) = self.model.staged[&waiting];
        let older_unheard = self
            .model
            .answers
            .iter()
            .any(|answer| Some(answer.baseline) == compared && answer.order > seen);
        let about = state(&question.number, &question.name, &question.local_id);
        let Some(Outcome::Held { generation_id, .. }) = self.run(&file, false).await? else {
            return Ok(());
        };
        let there = self.model.generations[&generation_id].get(&about.number).copied();

        ensure(
            older_unheard || there == Some((about, question.asked)),
            "a yes about what was staged by hand against the waiting candidate is heard",
            || {
                format!(
                    "{about:?} was said to be {} and is {there:?} in {generation_id}",
                    question.asked
                )
            },
        )
    }

    /// Stages a file by hand and derives it.
    async fn stage(&mut self, file: &File, baseline: Option<i64>) -> Step<Option<i64>> {
        self.model.staging = file.made;
        let options = self.options(file, false);
        let staged = stage(
            options.source.clone(),
            &options.temporary,
            options.limits.clone(),
            baseline,
        )
        .await;
        self.note(format!(
            "stage by hand {file:?} against {baseline:?} -> {:?}",
            staged.as_ref().map(|staged| staged.generation_id)
        ));
        let staged = match staged {
            Ok(staged) => staged.generation_id,
            Err(failure) => {
                database(&failure)?;

                return Ok(None);
            }
        };
        if let Err(failure) = derive(staged, Ceilings::default()).await {
            database(&failure)?;
        }
        self.observe().await?;

        Ok(Some(staged))
    }

    /// The file a generation was staged from, as far as it matters here.
    fn file_of(&self, generation: i64) -> File {
        let walks = self.model.generations[&generation]
            .values()
            .filter(|(state, _)| state.number < 900)
            .map(|(state, _)| (state.number, (state.ground, state.name)))
            .collect();

        File {
            walks,
            made: self.model.made_in[&generation],
        }
    }

    async fn publish_by_hand(&mut self) -> Step {
        let candidates = db::query!("SELECT generation_id FROM route_candidates ORDER BY generation_id")
            .select_as::<i64>()
            .await
            .expect("a query");
        let Some(generation) = self.random.recent(&candidates) else {
            return Ok(());
        };
        let holds = db::query!("SELECT to_jsonb(holds) FROM route_candidates WHERE generation_id = {generation}")
            .scalar::<Json<Vec<String>>>()
            .await
            .expect("a query")
            .map_or_else(Vec::new, |holds| holds.0);

        self.publish_over(generation, holds).await
    }

    async fn publish_over(&mut self, generation: i64, holds: Vec<String>) -> Step {
        let mut verdict = publish::publish(generation, &holds, "ticket 4", &Gates::default(), moment()).await;
        if let Ok(Verdict::Held { holds, .. } | Verdict::Pinned { holds }) = &verdict {
            self.check_told(generation, holds).await?;
        }
        if let Ok(Verdict::Held { holds, .. }) = &verdict {
            // Not always over what has not been said or followed: that is what the other steps are for.
            if holds.iter().any(|hold| is_identity_hold(hold)) && self.random.one_in(2) {
                self.note(format!("publish {generation} -> left held for {holds:?}"));

                return self.observe().await;
            }
            verdict = publish::publish(generation, &holds.clone(), "ticket 4", &Gates::default(), moment()).await;
        }
        self.note(format!("publish {generation} over {holds:?} -> {verdict:?}"));
        if let Err(failure) = &verdict {
            database(failure)?;
        }

        self.observe().await
    }

    async fn roll_back(&mut self) -> Step {
        let rolled = publish::rollback("ticket 5").await;
        self.note(format!("rollback -> {rolled:?}"));
        if let Err(failure) = &rolled {
            database(failure)?;
            ensure(
                failure.reason != Reason::GenerationMissing || self.model.stepped_back,
                "the generation a rollback goes to is there",
                || "a rollback from a publication found its target gone".to_owned(),
            )?;
        }

        self.observe().await
    }

    /// Resumes, and takes `routes:resume` at its word when it names what comes next.
    async fn resume(&mut self) -> Step {
        let resumed = publish::resume("ticket 6").await;
        self.note(format!("resume -> {resumed:?}"));
        if let Err(failure) = &resumed {
            database(failure)?;
        }
        self.observe().await?;
        if resumed.is_err() {
            return Ok(());
        }
        let (next, named) = match returning().await.expect("a query") {
            Some(Returning::Generation(next)) => (next, Vec::new()),
            Some(Returning::HeldAgain(next, named)) => (next, named),
            _ => return Ok(()),
        };
        let Some(over) = self.model.unsaid.get(&next).cloned() else {
            return Ok(());
        };
        ensure(named == over, "what resume says comes next does", || {
            format!("generation {next} was published over {over:?}, and resume names {named:?}")
        })?;
        if self.random.one_in(4) {
            return Ok(());
        }
        let file = self.file_of(next);
        let outcome = self.run(&file, false).await?;
        // A review it was published over may be gone by now, suspended or expired: nothing else it was published
        // over ever is.
        let gone = |hold: &String| hold.starts_with("review_lost");
        let comes = match &outcome {
            Some(Outcome::Published { generation_id, .. }) => *generation_id == next && over.iter().all(gone),
            // What it was published over holds it again, and so may a review it would take away.
            Some(Outcome::Held { generation_id, holds }) => {
                let again = |hold: &String| over.contains(hold) || gone(hold);

                *generation_id == next && holds.iter().all(again)
            }
            _ => false,
        };

        ensure(comes, "what resume says comes next does", || {
            format!("generation {next} was next, published over {over:?}, and the run came to {outcome:?}")
        })
    }

    async fn close(&mut self) -> Step {
        let closed = publish::close("ticket 7").await;
        self.note(format!("close -> {closed:?}"));
        if let Err(failure) = &closed {
            database(failure)?;
        }

        self.observe().await
    }

    async fn reopen(&mut self) -> Step {
        let reopened = publish::reopen("ticket 8").await;
        self.note(format!("reopen -> {reopened:?}"));
        if let Err(failure) = &reopened {
            database(failure)?;
        }

        self.observe().await
    }

    async fn prune(&mut self) -> Step {
        let pruned = prune::prune().await;
        self.note(format!("prune -> {pruned:?}"));
        if let Err(failure) = &pruned {
            database(failure)?;
        }

        self.observe().await
    }

    async fn stage_by_hand(&mut self) -> Step {
        let generations = db::query!("SELECT id FROM route_generations ORDER BY id")
            .select_as::<i64>()
            .await
            .expect("a query");
        let file = match self.random.recent(&self.files) {
            Some(earlier) if self.random.one_in(3) => earlier,
            _ => self.file.clone(),
        };
        // Sometimes a person carries a file through by hand, which prunes nothing: then more than one step can be
        // rolled back.
        let through = self.model.shown.is_some() && self.random.one_in(2);
        let baseline = match through {
            true => self.model.shown,
            // While nothing is published, mostly against the candidate that waits, or against anything.
            false if self.model.shown.is_none() && self.random.one_in(2) => self.waiting().await,
            false => self.random.recent(&generations).filter(|_| self.random.one_in(2)),
        };
        let Some(staged) = self.stage(&file, baseline).await? else {
            return self.observe().await;
        };
        if through {
            return self.publish_over(staged, Vec::new()).await;
        }
        // Sometimes what it asks is answered at once, by the person who staged it.
        let questions = self.questions().await;
        let asked: Vec<QuestionRow> = questions
            .iter()
            .filter(|question| question.generation_id == staged)
            .cloned()
            .collect();
        match self.random.of_these(&asked).filter(|_| self.random.one_in(2)) {
            Some(question) => {
                let same = !self.random.one_in(3);

                self.say_answer(&questions, &question, same).await
            }
            None => Ok(()),
        }
    }

    async fn review(&mut self) -> Step {
        let Some(shown) = self.model.shown else {
            return Ok(());
        };
        let routes = self.model.generations[&shown].clone();
        let foot: Vec<(State, Uuid)> = routes
            .values()
            .copied()
            .filter(|(state, _)| state.number < 900)
            .collect();
        let Some((about, route)) = self.random.of_these(&foot) else {
            return Ok(());
        };
        let before = self
            .model
            .latest()
            .into_iter()
            .find(|review| review.route == route && self.random.one_in(2));

        self.store_review(shown, about, route, before).await
    }

    /// A new version of a review whose route is in the generation that is shown.
    async fn review_again(&mut self) -> Step {
        let Some(shown) = self.model.shown else {
            return Ok(());
        };
        let routes = &self.model.generations[&shown];
        let there: Vec<(State, Reviewed)> = self
            .model
            .latest()
            .into_iter()
            .filter_map(|review| {
                let (state, _) = routes.values().find(|(_, route)| *route == review.route)?;

                Some((*state, review))
            })
            .collect();
        let Some((about, review)) = self.random.of_these(&there) else {
            return Ok(());
        };

        self.store_review(shown, about, review.route, Some(review)).await
    }

    /// Reviews the route, as a new outing or as the next version of `before`'s.
    async fn store_review(&mut self, shown: i64, about: State, route: Uuid, before: Option<Reviewed>) -> Step {
        let outing = before.map(|review| review.outing);
        let document = walk(&trail(about), route, outing, before.map(|review| review.version));
        let stored = store(&document, shown, &Ceilings::default(), moment()).await;
        self.note(format!("review {about:?} {route} over {outing:?} -> {stored:?}"));
        if let Ok(stored) = stored {
            self.model.say();
            self.model.reviews.push(Reviewed {
                outing: stored.outing,
                review_id: stored.review_id,
                version: stored.version,
                route,
                ground: about.ground,
                name: about.name,
            });
        }

        self.observe().await
    }

    async fn suspend_or_lift(&mut self) -> Step {
        let Some(review) = self.random.recent(&self.model.latest()) else {
            return Ok(());
        };
        let was = self.model.suspended.contains(&review.outing);
        let done = match was {
            true => lift(review.outing, "ticket 9").await,
            false => suspend(review.outing, "ticket 9").await,
        };
        self.note(format!(
            "{} {} -> {done:?}",
            if was { "lift" } else { "suspend" },
            review.outing
        ));
        if done.is_ok() && was {
            self.model.suspended.remove(&review.outing);
        } else if done.is_ok() {
            self.model.suspended.insert(review.outing);
        }

        self.observe().await
    }

    /// Takes in what the step did and holds every promise against it.
    async fn observe(&mut self) -> Step {
        let generations = db::query!("SELECT id FROM route_generations ORDER BY id")
            .select_as::<i64>()
            .await
            .expect("a query");
        for &generation in &generations {
            if self.model.generations.contains_key(&generation) {
                continue;
            }
            let routes = routes_of(generation).await;
            self.model.generations.insert(generation, routes);
            self.model.made.insert(generation, made_of(generation).await);
            self.model.made_in.insert(generation, self.model.staging);
            let asked = db::query!(
                "SELECT count(*) FROM route_generation_questions l
                   JOIN route_edges e ON e.generation_id = l.generation_id AND e.group_id = l.group_id
                   JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
                  WHERE l.generation_id = {generation} AND f.local_id LIKE 'x%'"
            )
            .scalar::<i64>()
            .await
            .expect("a query");
            ensure(
                asked == Some(0),
                "nothing is asked about what is under made-up numbers",
                || format!("generation {generation} asks"),
            )?;
            let compared = db::query!("SELECT baseline_id FROM route_generations WHERE id = {generation}")
                .scalar::<Option<i64>>()
                .await
                .expect("a query")
                .flatten();
            self.model.staged.insert(generation, (compared, self.model.said));
            let named = self
                .model
                .corrections
                .iter()
                .filter(|((against, _), _)| Some(*against) == compared)
                .filter_map(|(_, (_, said))| match said {
                    Corrected::Is(identity) => Some(*identity),
                    Corrected::Own(_) => None,
                })
                .collect();
            self.model.named_when_staged.insert(generation, named);
        }

        let sequence = self.model.sequence;
        let rows = db::query!(
            "SELECT id, kind, generation_id, to_jsonb(overridden) AS overridden, to_jsonb(review_ids) AS review_ids
               FROM route_publications
              WHERE id > {sequence} ORDER BY id"
        )
        .select()
        .await
        .expect("a query");
        for row in rows {
            let id: i64 = row.try_get(0).expect("a sequence");
            let kind: String = row.try_get(1).expect("a kind");
            let generation: Option<i64> = row.try_get(2).expect("a generation");
            let overridden: Json<Vec<String>> = row.try_get(3).expect("the reasons");
            match (kind.as_str(), generation) {
                ("published", Some(generation)) => {
                    self.note(format!(
                        "  published {generation}: {:?}",
                        self.model.generations[&generation]
                    ));
                    self.model.on_published(generation, &overridden.0)?;
                    self.model.stepped_back = false;
                    self.model.unsaid.insert(generation, overridden.0);
                    self.model.rolled_back_from.clear();
                }
                ("rolled_back", Some(generation)) => {
                    self.model.remember(generation);
                    self.model.stepped_back = true;
                    self.model.rolled_back_from.extend(self.model.shown);
                }
                _ => {}
            }
            let latest: BTreeSet<i64> = self.model.latest().iter().map(|review| review.review_id).collect();
            // A closing serves nothing, and may copy the list as it was.
            if kind != "closed" {
                let served: Json<Vec<i64>> = row.try_get(4).expect("the reviews");
                ensure(
                    served.0.iter().all(|review| latest.contains(review)),
                    "no activation lists a review that has been replaced",
                    || format!("{kind} {id} lists {:?}, the last versions are {latest:?}", served.0),
                )?;
            }
            match kind.as_str() {
                "published" | "reviews_changed" | "rolled_back" => self.model.listed = latest,
                "resumed" | "reopened" => self.model.listed.retain(|review| latest.contains(review)),
                _ => {}
            }
            self.model.sequence = id;
            self.model.shown = generation;
        }
        self.check_what_is_there().await
    }

    async fn check_what_is_there(&self) -> Step {
        let head = publish::head().await.expect("a query");
        let sequence = head.as_ref().map_or(0, |head| head.sequence);
        ensure(sequence == self.model.sequence, "the sequence only grows", || {
            format!(
                "the pointer is on {sequence}, the last publication was {}",
                self.model.sequence
            )
        })?;
        let generation = head.as_ref().and_then(|head| head.generation_id);
        if let Some(generation) = generation {
            ensure(is_there(generation).await, "the active generation is there", || {
                format!("generation {generation} is gone")
            })?;
        }
        if let Some(head) = head.as_ref().filter(|_| !self.model.stepped_back) {
            let previous = publish::previous_good(head).await.expect("a query");
            if let Some(previous) = previous.and_then(|previous| previous.generation_id) {
                ensure(
                    is_there(previous).await,
                    "the generation a rollback goes to is there",
                    || format!("generation {previous} is gone"),
                )?;
            }
        }
        let active = publish::active(moment()).await.expect("a query");
        let readable = generation.filter(|_| head.as_ref().is_some_and(|head| !head.is_closed()));
        ensure(
            active.as_ref().map(|active| active.generation_id) == readable,
            "readers get one whole generation or nothing",
            || format!("they get {active:?} while the pointer is on {head:?}"),
        )?;
        if let Some(active) = &active {
            let generation = active.generation_id;
            ensure(
                routes_of(generation).await == self.model.generations[&generation],
                "readers get one whole generation or nothing",
                || format!("generation {generation} has other routes than it was staged with"),
            )?;
            for review in &active.reviews {
                if review.eligibility.is_err() {
                    continue;
                }
                let stored = self
                    .model
                    .reviews
                    .iter()
                    .find(|stored| stored.review_id == review.review_id);
                let routes = &self.model.generations[&generation];
                let approved = self.model.listed.contains(&review.review_id)
                    && !self.model.suspended.contains(&review.outing)
                    && stored.is_some_and(|stored| {
                        routes.values().any(|(state, route)| {
                            *route == stored.route && state.ground == stored.ground && state.name == stored.name
                        })
                    });
                ensure(approved, "only what was approved may be followed", || {
                    format!("{review:?} of {stored:?} in {routes:?}")
                })?;
            }
        }
        let told: BTreeMap<i64, (i64, i64)> = publish::set_aside()
            .await
            .expect("a query")
            .into_iter()
            .map(|said| (said.generation_id, (said.answers, said.corrections)))
            .collect();
        ensure(told == self.model.set_aside(), "what stops counting is told", || {
            format!("told {told:?}, set aside {:?}", self.model.set_aside())
        })?;
        let stray = db::query!(
            "SELECT count(*) FROM route_changes c
              WHERE NOT EXISTS (SELECT 1 FROM route_generations g WHERE g.id = c.generation_id)
                AND NOT EXISTS (SELECT 1 FROM route_publications p WHERE p.generation_id = c.generation_id)"
        )
        .scalar::<i64>()
        .await
        .expect("a query");

        ensure(
            stray == Some(0),
            "the ledger keeps what was published or is there",
            || format!("{stray:?} rows are of neither"),
        )
    }
}

async fn is_there(generation: i64) -> bool {
    db::query!("SELECT id FROM route_generations WHERE id = {generation}")
        .scalar::<i64>()
        .await
        .expect("a query")
        .is_some()
}

async fn routes_of(generation: i64) -> Routes {
    db::query!(
        "SELECT m.number, m.name, f.local_id, i.public_id
           FROM route_memberships m
           JOIN route_features f ON f.generation_id = m.generation_id AND f.id = m.feature_id
           JOIN route_groups g ON g.generation_id = m.generation_id AND g.id = m.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE m.generation_id = {generation} AND f.local_id NOT LIKE 'x%'"
    )
    .select_as::<RouteRow>()
    .await
    .expect("a query")
    .into_iter()
    .map(|row| {
        let state = state(&row.number, &row.name, &row.local_id);

        (state.number, (state, row.public_id))
    })
    .collect()
}

/// The identity of the route that each segment under a made-up number is on.
async fn made_of(generation: i64) -> BTreeMap<String, Uuid> {
    db::query!(
        "SELECT f.local_id, i.public_id
           FROM route_edges e
           JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
           JOIN route_groups g ON g.generation_id = e.generation_id AND g.id = e.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE e.generation_id = {generation} AND f.local_id LIKE 'x%'"
    )
    .select_as::<(String, Uuid)>()
    .await
    .expect("a query")
    .into_iter()
    .collect()
}

/// Empties the catalogue for the next walk.
async fn forget() {
    db::query!(
        "TRUNCATE route_generations, route_identities, route_identity_questions, route_outings, route_publications,
                  route_publication_pointer, route_published_identities, route_identity_corrections,
                  route_source_state, route_sync_runs, route_import_attempts, route_changes CASCADE"
    )
    .statement()
    .await
    .expect("an empty catalogue");
}

fn setting(name: &str, otherwise: u64) -> u64 {
    std::env::var(name).map_or(otherwise, |value| value.parse().expect("a number"))
}

/// The walks of one lane. Lanes run beside each other, each in a database of its own.
async fn lane(lane: u64) {
    let (first, walks) = (setting("ROUTE_SEQUENCE_SEED", 1), setting("ROUTE_SEQUENCES", WALKS));
    // The lowest seed that broke each promise, its steps and how often it was broken.
    let mut broken: BTreeMap<&'static str, (u64, usize, String)> = BTreeMap::new();
    for walk in 0..walks {
        let seed = first + lane + walk * LANES;
        forget().await;
        let mut taken = Walk::new(seed);
        if let Err(Broken(promise, how)) = taken.walk().await {
            let found = broken
                .entry(promise)
                .or_insert_with(|| (seed, 0, format!("{}\n  => {how}", taken.steps.join("\n  "))));
            found.1 += 1;
        }
    }
    let report: Vec<String> = broken
        .iter()
        .map(|(promise, (seed, times, steps))| {
            format!("BROKEN: {promise} ({times} of {walks} walks, first seed {seed})\n  {steps}")
        })
        .collect();

    assert!(report.is_empty(), "\n{}", report.join("\n\n"));
}

macro_rules! lanes {
    ($($name:ident = $lane:literal),+) => {
        $(#[laravel::test]
        async fn $name(_app: Application) {
            lane($lane).await;
        })+
    };
}

lanes!(
    lane_0 = 0,
    lane_1 = 1,
    lane_2 = 2,
    lane_3 = 3,
    lane_4 = 4,
    lane_5 = 5,
    lane_6 = 6,
    lane_7 = 7,
    lane_8 = 8,
    lane_9 = 9,
    lane_10 = 10,
    lane_11 = 11,
    lane_12 = 12,
    lane_13 = 13,
    lane_14 = 14,
    lane_15 = 15,
    lane_16 = 16,
    lane_17 = 17,
    lane_18 = 18,
    lane_19 = 19,
    lane_20 = 20,
    lane_21 = 21,
    lane_22 = 22,
    lane_23 = 23
);
