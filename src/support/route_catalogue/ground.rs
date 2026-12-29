//! Where a route's lines come near, cross or lie on each other without the source saying that they are joined.
//!
//! Everything here is **told and never acted on**: no gap is closed, no crossing becomes a joint and no line is
//! taken away. The measures are metres of the published projection and decide what a person should look at. They
//! are not shown to anyone as a length.
//!
//! Lines can meet in as many places as the square of their points, so the work is counted ([`Effort`]) and given up
//! at a ceiling. Then **nothing is known** of the ground: half an answer would read as a whole one.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet};

/// `[easting, northing]` as published.
pub type Position = [f64; 2];

/// A loose end this near a line of its route, and not joined to it there, is worth a look. Most trails were drawn
/// from maps or a handheld GPS, which the specification puts at 10 to 20 m.
pub const NEAR_M: f64 = 10.0;

/// Lines between the same two ends that never are further apart than this may be one path registered twice.
/// The same measure: nearer than the source is drawn, it does not say that they are two.
const TWIN_M: f64 = NEAR_M;

/// A gap is only worth a look when the way along the lines between its two sides is this many times longer, and longer
/// than [`NEAR_M`]. Otherwise every bend, every short side path and every hook of a few centimetres at the end of a line
/// would come near the trail it is part of.
const WAY_TO_GAP: f64 = 10.0;

/// Coordinates are published to the centimetre, so legs this near each other are on the same ground.
const ROUNDING_M: f64 = 0.01;

/// Far below the rounding, and far above what the arithmetic is off by: legs that only touch share no more than this.
const NOTHING_M: f64 = ROUNDING_M / 1000.0;

/// A segment that is no longer than this is not said to lie on another: the national file has connectors of 1 to 2 cm, and
/// those are within the rounding of whatever they touch.
const TELLING_M: f64 = 10.0 * ROUNDING_M;

/// Ground has to be shared over more than this to be gone twice. Lines of the national file have hooks of 10 to 30 cm
/// where someone drew a joint, and lines that cross at a small angle stay within [`ROUNDING_M`] for a while. No length is
/// told closer than to the metre.
const SHARED_M: f64 = 1.0;

/// Legs that share a box while pairs are looked for.
const CHUNK_LEGS: usize = 16;

/// What there can be to look at on the ground, in the order it is told.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Kind {
    /// Two legs lie on each other over some length, of one line or of two.
    RepeatedGround,
    /// Two lines run so close beside each other between the same two ends that they may be one path.
    TwinLines,
    /// A line meets itself, other than by closing.
    SelfCrossing,
    /// Two lines meet and at least one of them goes on: the source has no joint there.
    Crossing,
    /// A loose end comes nearer than [`NEAR_M`] to something it is not joined to there.
    NearEnds,
}

impl Kind {
    pub const ALL: [Self; 5] = [
        Self::RepeatedGround,
        Self::TwinLines,
        Self::SelfCrossing,
        Self::Crossing,
        Self::NearEnds,
    ];

    pub fn code(self) -> &'static str {
        match self {
            Self::RepeatedGround => "repeated_ground",
            Self::TwinLines => "twin_lines",
            Self::SelfCrossing => "self_crossing",
            Self::Crossing => "crossing",
            Self::NearEnds => "near_ends",
        }
    }
}

/// A stretch of a line, or a point of it, in metres from where the line begins.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Reach {
    /// The line's place among those that were looked at.
    pub line: usize,
    pub from_m: f64,
    pub to_m: f64,
}

impl Reach {
    fn point(line: usize, at_m: f64) -> Self {
        Self {
            line,
            from_m: at_m,
            to_m: at_m,
        }
    }

    /// Whether the other goes on where this one is, whichever way it was drawn.
    fn touches(&self, other: &Self) -> bool {
        other.from_m <= self.to_m + ROUNDING_M && other.to_m >= self.from_m - ROUNDING_M
    }

    fn extend(&mut self, other: &Self) {
        self.from_m = self.from_m.min(other.from_m);
        self.to_m = self.to_m.max(other.to_m);
    }
}

/// One place where there is something to look at: which lines it is about and where on each of them, so that a review of
/// some of the lines is asked about what touches them and nothing else, and can tell a new place from an old.
#[derive(Debug, Clone, PartialEq)]
pub struct Contact {
    pub kind: Kind,
    /// In order of the line and of where on it. A line that meets itself is there twice.
    pub reaches: Vec<Reach>,
}

/// How much work a route's ground took, or may take.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Effort {
    /// Points of the lines, which are counted before anything is made of them: the memory it takes goes with them.
    pub points: u64,
    /// Boxes and legs held against each other, and lines gone along.
    pub steps: u64,
    /// Places found, before those that belong together are made one.
    pub places: u64,
}

impl Effort {
    /// The most of each.
    pub fn max(self, other: Self) -> Self {
        Self {
            points: self.points.max(other.points),
            steps: self.steps.max(other.steps),
            places: self.places.max(other.places),
        }
    }
}

/// Why looking stopped before the end.
enum Halt {
    OverCeiling,
    /// What was looked for is found.
    Found,
}

/// What is used of a ceiling.
struct Budget {
    used: Effort,
    ceiling: Effort,
}

impl Budget {
    fn of(ceiling: Effort) -> Self {
        Self {
            used: Effort::default(),
            ceiling,
        }
    }

    fn points(&mut self, points: usize) -> Result<(), Halt> {
        self.used.points += points as u64;

        match self.used.points <= self.ceiling.points {
            true => Ok(()),
            false => Err(Halt::OverCeiling),
        }
    }

    fn step(&mut self, steps: usize) -> Result<(), Halt> {
        self.used.steps += steps as u64;

        match self.used.steps <= self.ceiling.steps {
            true => Ok(()),
            false => Err(Halt::OverCeiling),
        }
    }

    fn place(&mut self) -> Result<(), Halt> {
        self.used.places += 1;

        match self.used.places <= self.ceiling.places {
            true => Ok(()),
            false => Err(Halt::OverCeiling),
        }
    }
}

/// All that was found on the ground of one route.
#[derive(Debug, Clone)]
pub struct Ground {
    contacts: Vec<Contact>,
    /// The contacts that are about each line, so that a few lines are asked about without going through all.
    by_line: HashMap<usize, Vec<usize>>,
    /// The smallest gap at a loose end, in metres.
    pub gap_m: Option<f64>,
    /// The lines that are one of [`Kind::TwinLines`] beside an earlier one.
    pub later_twins: HashSet<usize>,
    /// The lines whose ground there is also without them ([`left_out`]): the later twins and those that lie on others.
    pub left_out: HashSet<usize>,
    pub effort: Effort,
}

impl Ground {
    pub fn has(&self, kind: Kind) -> bool {
        self.contacts.iter().any(|contact| contact.kind == kind)
    }

    /// Every contact about one of these lines or more, each once.
    pub fn touching(&self, lines: &BTreeSet<usize>) -> Vec<&Contact> {
        let found: BTreeSet<usize> = lines
            .iter()
            .filter_map(|line| self.by_line.get(line))
            .flatten()
            .copied()
            .collect();

        found.into_iter().map(|at| &self.contacts[at]).collect()
    }

    /// The same with every line under another number, in the same order.
    pub fn renumbered(self, number: impl Fn(usize) -> usize) -> Self {
        let mut contacts = self.contacts;
        for reach in contacts.iter_mut().flat_map(|contact| &mut contact.reaches) {
            reach.line = number(reach.line);
        }

        Self {
            contacts,
            by_line: self.by_line.into_iter().map(|(line, at)| (number(line), at)).collect(),
            later_twins: self.later_twins.into_iter().map(&number).collect(),
            left_out: self.left_out.into_iter().map(number).collect(),
            ..self
        }
    }
}

/// Looks at the lines of one route, none of them without length. `copy_of` names for each line the first one on exactly
/// the same ground: itself when it is that one. `None` when it takes more than the ceiling.
pub fn examine(lines: &[&[Position]], copy_of: &[usize], ceiling: Effort) -> Option<Ground> {
    look(lines, copy_of, &mut Budget::of(ceiling)).ok()
}

/// Whether a way goes over the same ground more than once: the rule of [`Kind::RepeatedGround`], for one line as it is
/// gone. `None` when it takes more than the ceiling.
pub fn goes_twice(way: &[Position], ceiling: Effort) -> Option<bool> {
    let mut budget = Budget::of(ceiling);
    let mut shared = Vec::new();
    let mut look = || {
        budget.points(way.len())?;
        let legs = legs(0, way);
        let chunks: Vec<Chunk> = legs.chunks(CHUNK_LEGS).map(chunk).collect();
        each_pair(&Tree::of(chunks.iter().collect()), &mut budget, |a, b, budget| {
            let Some(ground) = shared_ground(a, b) else {
                return Ok(());
            };
            budget.place()?;
            // Two legs can be enough, and a long way back need not be gone through.
            if is_enough(&ground) {
                return Err(Halt::Found);
            }
            shared.push(ground);

            Ok(())
        })
    };

    match look() {
        Ok(()) => Some(stretches(shared).iter().any(is_enough)),
        Err(Halt::Found) => Some(true),
        Err(Halt::OverCeiling) => None,
    }
}

fn look(lines: &[&[Position]], copy_of: &[usize], budget: &mut Budget) -> Result<Ground, Halt> {
    budget.points(lines.iter().map(|line| line.len()).sum())?;
    let legs: Vec<Vec<Leg>> = lines.iter().enumerate().map(|(line, path)| legs(line, path)).collect();
    let chunks: Vec<Vec<Chunk>> = legs
        .iter()
        .map(|legs| legs.chunks(CHUNK_LEGS).map(chunk).collect())
        .collect();
    let tree = Tree::of(chunks.iter().flatten().collect());
    let joints = Joints::of(lines, &legs, copy_of);

    let (mut contacts, shared) = meetings(&tree, &joints.length_m, budget)?;
    let (near, gap_m) = near_ends(&joints, &tree, budget)?;
    contacts.extend(near);
    let twins = twins(lines, &chunks, copy_of, budget)?;
    let mut copies: Vec<Vec<usize>> = vec![Vec::new(); lines.len()];
    for (line, &first) in copy_of.iter().enumerate() {
        copies[first].push(line);
    }
    // A copy of either is as much beside the other, and each two are a place of their own: one that goes away leaves the
    // others as they were.
    for &[earlier, later] in &twins {
        for (&one, &other) in copies[earlier]
            .iter()
            .flat_map(|one| copies[later].iter().map(move |other| (one, other)))
        {
            budget.place()?;
            contacts.push(Contact {
                kind: Kind::TwinLines,
                reaches: [one.min(other), one.max(other)]
                    .map(|line| Reach {
                        line,
                        from_m: 0.0,
                        to_m: joints.length_m[line],
                    })
                    .to_vec(),
            });
        }
    }
    let left_out = left_out(&joints.length_m, copy_of, &twins, &shared, budget)?;

    let mut by_line: HashMap<usize, Vec<usize>> = HashMap::new();
    for (at, contact) in contacts.iter().enumerate() {
        for line in contact.reaches.iter().map(|reach| reach.line).collect::<BTreeSet<_>>() {
            by_line.entry(line).or_default().push(at);
        }
    }

    Ok(Ground {
        contacts,
        by_line,
        gap_m,
        later_twins: twins.into_iter().map(|[_, later]| later).collect(),
        left_out,
        effort: budget.used,
    })
}

/// The lines that a route can be read without and have the same ground: the later of two twins, and one that lies wholly
/// on others. Never all that lie on each other: **what a line rests on stays, or rests on others itself**, and nothing
/// rests on itself in the end. The longest go first, because the short ones have the joints.
fn left_out(
    length_m: &[f64],
    copy_of: &[usize],
    twins: &[[usize; 2]],
    shared: &Shared,
    budget: &mut Budget,
) -> Result<HashSet<usize>, Halt> {
    let mut found = HashSet::new();
    // By each line, those that were left out because it is there.
    let mut carries: HashMap<usize, Vec<usize>> = HashMap::new();
    for &[earlier, later] in twins {
        found.insert(later);
        carries.entry(earlier).or_default().push(later);
    }

    // Where the others lie on each line. A copy has nothing that the first of them does not.
    let mut under: HashMap<usize, Vec<(Reach, usize)>> = HashMap::new();
    for (&[a, b], stretches) in shared {
        if a == b || copy_of[a] != a || copy_of[b] != b {
            continue;
        }
        for [on_a, on_b] in stretches {
            under.entry(a).or_default().push((*on_a, b));
            under.entry(b).or_default().push((*on_b, a));
        }
    }
    let mut candidates: Vec<usize> = under
        .keys()
        .copied()
        .filter(|&line| length_m[line] > TELLING_M && !found.contains(&line))
        .collect();
    candidates.sort_by(|&a, &b| length_m[b].total_cmp(&length_m[a]).then(b.cmp(&a)));

    for line in candidates {
        let mut resting = HashSet::new();
        let mut next = vec![line];
        while let Some(at) = next.pop() {
            for &other in carries.get(&at).into_iter().flatten() {
                budget.step(1)?;
                if resting.insert(other) {
                    next.push(other);
                }
            }
        }

        let mut others = under.remove(&line).unwrap_or_default();
        budget.step(others.len())?;
        others.retain(|(_, other)| !resting.contains(other));
        others.sort_by(|a, b| a.0.from_m.total_cmp(&b.0.from_m));
        let covered_m = others.iter().fold(0.0_f64, |so_far, (reach, _)| {
            match reach.from_m <= so_far + ROUNDING_M {
                true => so_far.max(reach.to_m),
                false => so_far,
            }
        });
        if !others.is_empty() && covered_m >= length_m[line] - ROUNDING_M {
            found.insert(line);
            for (_, other) in others {
                carries.entry(other).or_default().push(line);
            }
        }
    }

    Ok(found)
}

/// One straight piece between two different positions.
#[derive(Clone, Copy)]
struct Leg {
    line: usize,
    /// Its place among the line's legs.
    at: usize,
    is_last: bool,
    from: Position,
    to: Position,
    /// How far along the line it begins.
    start_m: f64,
    length_m: f64,
}

impl Leg {
    /// Whether the line begins or ends there with this leg. A line can also come by its own end on the way.
    fn is_outer(&self, position: Position) -> bool {
        (self.at == 0 && self.from == position) || (self.is_last && self.to == position)
    }

    fn reach(&self, position: Position) -> Reach {
        Reach::point(self.line, self.start_m + distance(self.from, position))
    }

    fn low(&self) -> Position {
        [self.from[0].min(self.to[0]), self.from[1].min(self.to[1])]
    }

    fn high(&self) -> Position {
        [self.from[0].max(self.to[0]), self.from[1].max(self.to[1])]
    }
}

fn legs(line: usize, path: &[Position]) -> Vec<Leg> {
    let mut start_m = 0.0;
    let mut legs: Vec<Leg> = path
        .windows(2)
        .filter(|leg| leg[0] != leg[1])
        .enumerate()
        .map(|(at, leg)| {
            let length_m = distance(leg[0], leg[1]);
            start_m += length_m;

            Leg {
                line,
                at,
                is_last: false,
                from: leg[0],
                to: leg[1],
                start_m: start_m - length_m,
                length_m,
            }
        })
        .collect();
    if let Some(last) = legs.last_mut() {
        last.is_last = true;
    }

    legs
}

/// Some legs after one another, and the box they are in.
struct Chunk<'a> {
    legs: &'a [Leg],
    low: Position,
    high: Position,
}

fn chunk(legs: &[Leg]) -> Chunk<'_> {
    let mut found = Chunk {
        legs,
        low: [f64::INFINITY; 2],
        high: [f64::NEG_INFINITY; 2],
    };
    for leg in legs {
        (found.low, found.high) = around((found.low, found.high), (leg.low(), leg.high()));
    }

    found
}

type Box2 = (Position, Position);

/// The box around two boxes.
fn around(a: Box2, b: Box2) -> Box2 {
    (
        [a.0[0].min(b.0[0]), a.0[1].min(b.0[1])],
        [a.1[0].max(b.1[0]), a.1[1].max(b.1[1])],
    )
}

/// Whether there is more than `room` between two boxes on one of the axes.
fn is_apart(a: Box2, b: Box2, room: f64) -> bool {
    (0..2).any(|axis| a.1[axis] + room < b.0[axis] || b.1[axis] + room < a.0[axis])
}

/// The chunks of a route by where they are, so that those near a box are found without going through all.
struct Tree<'a> {
    chunks: Vec<&'a Chunk<'a>>,
    /// Each box before those inside it.
    nodes: Vec<Node>,
}

struct Node {
    area: Box2,
    /// The node after all that are inside this one.
    next: usize,
    chunk: Option<usize>,
}

impl<'a> Tree<'a> {
    fn of(mut chunks: Vec<&'a Chunk<'a>>) -> Self {
        let mut nodes = Vec::with_capacity(2 * chunks.len());
        if !chunks.is_empty() {
            Self::split(&mut chunks, 0, &mut nodes);
        }

        Self { chunks, nodes }
    }

    /// Halves the chunks along the wider side of their box until there is one in each.
    fn split(chunks: &mut [&'a Chunk<'a>], first: usize, nodes: &mut Vec<Node>) {
        let area = chunks
            .iter()
            .map(|chunk| (chunk.low, chunk.high))
            .reduce(around)
            .expect("there is a chunk");
        let here = nodes.len();
        nodes.push(Node {
            area,
            next: 0,
            chunk: (chunks.len() == 1).then_some(first),
        });
        if chunks.len() > 1 {
            let (low, high) = area;
            let axis = usize::from(high[1] - low[1] > high[0] - low[0]);
            let middle = chunks.len() / 2;
            chunks.select_nth_unstable_by(middle, |a, b| {
                (a.low[axis] + a.high[axis]).total_cmp(&(b.low[axis] + b.high[axis]))
            });
            let (before, after) = chunks.split_at_mut(middle);
            Self::split(before, first, nodes);
            Self::split(after, first + middle, nodes);
        }
        nodes[here].next = nodes.len();
    }

    /// The chunks within `room` of a box, by their place in `chunks`.
    fn near(&self, area: Box2, room: f64, budget: &mut Budget) -> Result<Vec<usize>, Halt> {
        let mut found = Vec::new();
        let mut at = 0;
        while let Some(node) = self.nodes.get(at) {
            budget.step(1)?;
            if is_apart(node.area, area, room) {
                at = node.next;
            } else {
                found.extend(node.chunk);
                at += 1;
            }
        }

        Ok(found)
    }
}

/// Every two legs whose boxes meet, once, the earlier line and leg first.
fn each_pair(
    tree: &Tree,
    budget: &mut Budget,
    mut look: impl FnMut(&Leg, &Leg, &mut Budget) -> Result<(), Halt>,
) -> Result<(), Halt> {
    let mut hold = |a: &Leg, b: &Leg, budget: &mut Budget| {
        budget.step(1)?;
        if is_apart((a.low(), a.high()), (b.low(), b.high()), ROUNDING_M) {
            return Ok(());
        }

        match (a.line, a.at) < (b.line, b.at) {
            true => look(a, b, budget),
            false => look(b, a, budget),
        }
    };

    for (here, chunk) in tree.chunks.iter().enumerate() {
        for (at, a) in chunk.legs.iter().enumerate() {
            for b in &chunk.legs[at + 1..] {
                hold(a, b, budget)?;
            }
        }
        let near = tree.near((chunk.low, chunk.high), ROUNDING_M, budget)?;
        // Every two chunks find each other, and once is enough.
        for there in near.into_iter().filter(|there| *there > here) {
            let other = tree.chunks[there];
            for a in chunk.legs {
                budget.step(1)?;
                if !is_apart((a.low(), a.high()), (other.low, other.high), ROUNDING_M) {
                    for b in other.legs {
                        hold(a, b, budget)?;
                    }
                }
            }
        }
    }

    Ok(())
}

fn bits(position: Position) -> [u64; 2] {
    position.map(f64::to_bits)
}

/// Where on each line two legs lie on each other, if they do. It asks nothing of how they are joined: legs that follow
/// each other and those that begin in one joint can too. [`stretches`] says whether it comes to anything.
fn shared_ground(a: &Leg, b: &Leg) -> Option<[Reach; 2]> {
    let whole = |leg: &Leg| Reach {
        line: leg.line,
        from_m: leg.start_m,
        to_m: leg.start_m + leg.length_m,
    };
    if (a.from, a.to) == (b.from, b.to) || (a.from, a.to) == (b.to, b.from) {
        return Some([whole(a), whole(b)]);
    }

    // The shorter is held against the straight line that the longer is on: how far along it, and how far beside it.
    let is_a_longer = a.length_m >= b.length_m;
    let (long, short) = if is_a_longer { (a, b) } else { (b, a) };
    let [dx, dy] = [0, 1].map(|axis| (long.to[axis] - long.from[axis]) / long.length_m);
    let put = |position: Position| {
        let [x, y] = [0, 1].map(|axis| position[axis] - long.from[axis]);
        (x * dx + y * dy, x * dy - y * dx)
    };
    let ((begins, begins_beside), (ends, ends_beside)) = (put(short.from), put(short.to));
    let (low, high) = (begins.min(ends).max(0.0), begins.max(ends).min(long.length_m));
    // However short: those before and after it can be as short, and together they are a stretch.
    if high - low <= NOTHING_M {
        return None;
    }
    let share = |along: f64| (along - begins) / (ends - begins);
    let beside = |along: f64| (begins_beside + (ends_beside - begins_beside) * share(along)).abs();
    if beside(low) > ROUNDING_M || beside(high) > ROUNDING_M {
        return None;
    }

    let on_long = Reach {
        line: long.line,
        from_m: long.start_m + low,
        to_m: long.start_m + high,
    };
    let [one, other] = [low, high].map(|along| short.start_m + share(along) * short.length_m);
    let on_short = Reach {
        line: short.line,
        from_m: one.min(other),
        to_m: one.max(other),
    };

    Some(match is_a_longer {
        true => [on_long, on_short],
        false => [on_short, on_long],
    })
}

/// The stretches of ground that each two lines share, or one with itself, however short.
type Shared = BTreeMap<[usize; 2], Vec<[Reach; 2]>>;

/// The places where lines lie on each other, and those where they meet without both of them ending there. With them all
/// the ground that is shared.
fn meetings(tree: &Tree, length_m: &[f64], budget: &mut Budget) -> Result<(Vec<Contact>, Shared), Halt> {
    let mut shared = Shared::new();
    let mut met: Vec<([usize; 2], Position, [Reach; 2])> = Vec::new();
    each_pair(tree, budget, |a, b, budget| {
        let lines = [a.line, b.line];
        if let Some(ground) = shared_ground(a, b) {
            budget.place()?;
            shared.entry(lines).or_default().push(ground);
        }
        if let Some(position) = meeting(a, b) {
            let follow_each_other = a.line == b.line && b.at - a.at == 1;
            // Joined: both lines end here. One that goes on through its own end or another's does not end there.
            let is_joint = a.is_outer(position) && b.is_outer(position);
            if !follow_each_other && !is_joint {
                budget.place()?;
                met.push((lines, position, [a.reach(position), b.reach(position)]));
            }
        }

        Ok(())
    })?;
    let shared: Shared = shared
        .into_iter()
        .map(|(lines, found)| (lines, stretches(found)))
        .collect();
    // A segment that is there twice is told however short it is, if there is more to it than the rounding.
    let is_whole = |stretch: &[Reach; 2]| {
        stretch.iter().all(|reach| {
            let shared_m = reach.to_m - reach.from_m;

            shared_m > ROUNDING_M && shared_m >= length_m[reach.line] - ROUNDING_M
        })
    };
    let mut told = shared.clone();
    for stretches in told.values_mut() {
        stretches.retain(|stretch| is_enough(stretch) || is_whole(stretch));
    }

    // A position is one place however many legs have it.
    let mut places: BTreeMap<([usize; 2], [u64; 2]), Vec<Reach>> = BTreeMap::new();
    for (lines, position, reaches) in met {
        // Two lines that share a stretch do not cross at every point of it. Whatever else is there does.
        let stretches = told.get(&lines).map_or(&[][..], Vec::as_slice);
        budget.step(stretches.len())?;
        let is_shared = |stretch: &[Reach; 2]| (0..2).all(|side| stretch[side].touches(&reaches[side]));
        if !stretches.iter().any(is_shared) {
            places.entry((lines, bits(position))).or_default().extend(reaches);
        }
    }

    let doubled = told.into_values().flatten().map(|reaches| Contact {
        kind: Kind::RepeatedGround,
        reaches: reaches.to_vec(),
    });
    let crossings = places.into_iter().map(|((lines, _), reaches)| Contact {
        kind: match lines[0] == lines[1] {
            true => Kind::SelfCrossing,
            false => Kind::Crossing,
        },
        reaches: once_each(reaches),
    });

    Ok((doubled.chain(crossings).collect(), shared))
}

/// The ground that two lines, or one with itself, go over twice. What goes on from leg to leg is one stretch, so that it
/// does not depend on where either has its points.
fn stretches(mut found: Vec<[Reach; 2]>) -> Vec<[Reach; 2]> {
    // More than one can be open when a line goes over the same ground a third time.
    const OPEN: usize = 4;

    found.sort_by(|a, b| {
        a[0].from_m
            .total_cmp(&b[0].from_m)
            .then(a[1].from_m.total_cmp(&b[1].from_m))
    });
    let mut stretches: Vec<[Reach; 2]> = Vec::new();
    for [one, other] in found {
        let open = stretches
            .iter_mut()
            .rev()
            .take(OPEN)
            .find(|stretch| stretch[0].touches(&one) && stretch[1].touches(&other));
        match open {
            Some(stretch) => {
                stretch[0].extend(&one);
                stretch[1].extend(&other);
            }
            None => stretches.push([one, other]),
        }
    }

    stretches
}

/// Whether a stretch is long enough to be gone twice: **the one rule for it, for a route and for a review**.
fn is_enough(stretch: &[Reach; 2]) -> bool {
    stretch.iter().all(|reach| reach.to_m - reach.from_m > SHARED_M)
}

/// The points in order, those that several legs gave once.
fn once_each(mut reaches: Vec<Reach>) -> Vec<Reach> {
    reaches.sort_by(|a, b| a.line.cmp(&b.line).then(a.from_m.total_cmp(&b.from_m)));
    reaches.dedup_by(|later, earlier| later.line == earlier.line && earlier.touches(later));

    reaches
}

/// Where two legs meet: in a position that either has as its end, exactly that one, and otherwise between them.
fn meeting(a: &Leg, b: &Leg) -> Option<Position> {
    if is_apart((a.low(), a.high()), (b.low(), b.high()), 0.0) {
        return None;
    }
    for position in [a.from, a.to] {
        if position == b.from || position == b.to {
            return Some(position);
        }
    }

    let sides = [
        (side(a, b.from), b.from),
        (side(a, b.to), b.to),
        (side(b, a.from), a.from),
        (side(b, a.to), a.to),
    ];
    for (at, (side, position)) in sides.into_iter().enumerate() {
        let leg = if at < 2 { a } else { b };
        if side == 0.0 && !is_apart((leg.low(), leg.high()), (position, position), 0.0) {
            return Some(position);
        }
    }

    (sides[0].0 * sides[1].0 < 0.0 && sides[2].0 * sides[3].0 < 0.0).then(|| {
        let share = sides[2].0 / (sides[2].0 - sides[3].0);
        [0, 1].map(|axis| a.from[axis] + share * (a.to[axis] - a.from[axis]))
    })
}

/// Which side of a leg a position is on: the sign, and zero on its line.
fn side(leg: &Leg, position: Position) -> f64 {
    (leg.to[0] - leg.from[0]) * (position[1] - leg.from[1]) - (leg.to[1] - leg.from[1]) * (position[0] - leg.from[0])
}

/// The lines between each two ends, in their order. Copies are one line here.
fn between_same_ends(lines: &[&[Position]], copy_of: &[usize]) -> Vec<Vec<usize>> {
    let mut between: BTreeMap<[[u64; 2]; 2], Vec<usize>> = BTreeMap::new();
    for (line, path) in lines.iter().enumerate().filter(|(line, _)| copy_of[*line] == *line) {
        let (from, to) = (bits(path[0]), bits(path[path.len() - 1]));
        between.entry([from.min(to), from.max(to)]).or_default().push(line);
    }

    between.into_values().collect()
}

/// The pairs of lines that run beside each other between the same two ends, never further than [`TWIN_M`] apart: the
/// earlier line first.
fn twins(
    lines: &[&[Position]],
    chunks: &[Vec<Chunk>],
    copy_of: &[usize],
    budget: &mut Budget,
) -> Result<Vec<[usize; 2]>, Halt> {
    let mut found = Vec::new();
    for lines_between in between_same_ends(lines, copy_of) {
        for (at, &later) in lines_between.iter().enumerate() {
            for &earlier in &lines_between[..at] {
                if is_beside(lines[later], &chunks[earlier], budget)?
                    && is_beside(lines[earlier], &chunks[later], budget)?
                {
                    budget.place()?;
                    found.push([earlier, later]);
                }
            }
        }
    }

    Ok(found)
}

/// Whether every position is within [`TWIN_M`] of a line.
fn is_beside(path: &[Position], line: &[Chunk], budget: &mut Budget) -> Result<bool, Halt> {
    for &position in path {
        let mut is_near = false;
        for chunk in line {
            budget.step(1)?;
            if !is_apart((chunk.low, chunk.high), (position, position), TWIN_M) {
                budget.step(chunk.legs.len())?;
                is_near = chunk.legs.iter().any(|leg| nearest(position, leg).0 < TWIN_M);
            }
            if is_near {
                break;
            }
        }
        if !is_near {
            return Ok(false);
        }
    }

    Ok(true)
}

/// Where the lines are joined, and how long each is.
struct Joints<'a> {
    lines: &'a [&'a [Position]],
    copy_of: &'a [usize],
    length_m: Vec<f64>,
    /// The lines that end in each place, copies left out: twice when both ends of a line are there.
    at: HashMap<[u64; 2], Vec<usize>>,
}

impl<'a> Joints<'a> {
    fn of(lines: &'a [&'a [Position]], legs: &[Vec<Leg>], copy_of: &'a [usize]) -> Self {
        let mut joints = Self {
            lines,
            copy_of,
            length_m: legs
                .iter()
                .map(|legs| legs.last().map_or(0.0, |leg| leg.start_m + leg.length_m))
                .collect(),
            at: HashMap::new(),
        };
        for line in (0..lines.len()).filter(|&line| copy_of[line] == line) {
            for end in joints.ends(line) {
                joints.at.entry(bits(end)).or_default().push(line);
            }
        }

        joints
    }

    fn ends(&self, line: usize) -> [Position; 2] {
        [self.lines[line][0], self.lines[line][self.lines[line].len() - 1]]
    }

    /// The ends that nothing is joined to: the line, where it is, and how far along the line that is.
    fn loose(&self) -> impl Iterator<Item = (usize, Position, f64)> {
        (0..self.lines.len()).flat_map(move |line| {
            let [from, to] = self.ends(line);

            [(line, from, 0.0), (line, to, self.length_m[line])]
                .into_iter()
                .filter(|(_, end, _)| self.at[&bits(*end)].len() == 1)
        })
    }

    /// The joints within `reach_m` of a place along the lines, and how far that is.
    fn within(&self, from: Position, reach_m: f64, budget: &mut Budget) -> Result<HashMap<[u64; 2], f64>, Halt> {
        let mut found = HashMap::new();
        // Lengths are not negative, and then their bits are in the order of the numbers.
        let mut next = BinaryHeap::from([Reverse((0.0_f64.to_bits(), bits(from)))]);
        while let Some(Reverse((so_far, place))) = next.pop() {
            if found.contains_key(&place) {
                continue;
            }
            let so_far = f64::from_bits(so_far);
            found.insert(place, so_far);
            for &line in &self.at[&place] {
                budget.step(1)?;
                let there = so_far + self.length_m[line];
                if there <= reach_m {
                    next.extend(self.ends(line).map(|end| Reverse((there.to_bits(), bits(end)))));
                }
            }
        }

        Ok(found)
    }
}

/// Whether the way along the lines is so long that it says nothing of why there is so little between its two sides.
fn is_far(way_m: f64, gap_m: f64) -> bool {
    way_m > (gap_m * WAY_TO_GAP).max(NEAR_M)
}

/// Each loose end with each line it comes near and is not joined to there, and the smallest of the gaps. It is near by
/// nature where the way along the lines is about as short as the gap: on its own last leg, and beside a joint. So the
/// way decides, and not whether the two are joined somewhere.
fn near_ends(joints: &Joints, tree: &Tree, budget: &mut Budget) -> Result<(Vec<Contact>, Option<f64>), Halt> {
    let mut contacts = Vec::new();
    let mut smallest: Option<f64> = None;
    for (line, end, along_m) in joints.loose() {
        let mut beside: Vec<(usize, f64, f64)> = Vec::new();
        for chunk in tree.near((end, end), NEAR_M, budget)? {
            let chunk = tree.chunks[chunk];
            let other = chunk.legs[0].line;
            // A copy of the line ends here too.
            if other != line && joints.copy_of[other] == joints.copy_of[line] {
                continue;
            }
            budget.step(chunk.legs.len())?;
            for leg in chunk.legs {
                let (gap, on_leg_m) = nearest(end, leg);
                let there_m = leg.start_m + on_leg_m;
                let is_along = other == line && !is_far((there_m - along_m).abs(), gap);
                if gap < NEAR_M && !is_along {
                    beside.push((other, gap, there_m));
                }
            }
        }
        if beside.is_empty() {
            continue;
        }

        // Further than this along the lines is far enough for any gap that is near.
        let joined = joints.within(end, NEAR_M * WAY_TO_GAP, budget)?;
        let mut nearest_on: BTreeMap<usize, (f64, f64)> = BTreeMap::new();
        for (other, gap, there_m) in beside {
            let [from, to] = joints
                .ends(other)
                .map(|end| joined.get(&bits(end)).copied().unwrap_or(f64::INFINITY));
            let way = (from + there_m).min(to + joints.length_m[other] - there_m);
            if is_far(way, gap) {
                let nearest = nearest_on.entry(other).or_insert((gap, there_m));
                if gap < nearest.0 {
                    *nearest = (gap, there_m);
                }
            }
        }
        for (other, (gap, there_m)) in nearest_on {
            budget.place()?;
            smallest = Some(smallest.map_or(gap, |smallest| smallest.min(gap)));
            let mut reaches = vec![Reach::point(line, along_m), Reach::point(other, there_m)];
            reaches.sort_by(|a, b| a.line.cmp(&b.line).then(a.from_m.total_cmp(&b.from_m)));
            contacts.push(Contact {
                kind: Kind::NearEnds,
                reaches,
            });
        }
    }

    Ok((contacts, smallest))
}

fn distance(a: Position, b: Position) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

/// How far a position is from a leg, and how far along the leg that is.
fn nearest(position: Position, leg: &Leg) -> (f64, f64) {
    let (dx, dy) = (leg.to[0] - leg.from[0], leg.to[1] - leg.from[1]);
    let share = ((position[0] - leg.from[0]) * dx + (position[1] - leg.from[1]) * dy) / (dx * dx + dy * dy);
    let share = share.clamp(0.0, 1.0);

    (
        distance(position, [leg.from[0] + share * dx, leg.from[1] + share * dy]),
        share * leg.length_m,
    )
}
