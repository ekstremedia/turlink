//! What a route's segments make together: the graph of their ends, what shape may be told of it, and the runs it
//! is drawn by.
//!
//! **Two ends are one joint when the source gives them exactly the same coordinates.** Nothing is simplified,
//! rounded or snapped. One thing is bridged, a small gap: two loose ends of different sections that are each other's
//! nearest, at most [`JOINED_M`] apart ([`joins`]). The way through goes straight over it; the lines that are drawn
//! stay the source's. Where segments come close, cross or lie on each other in any other way, [`super::ground`] says
//! so and nothing is joined.
//!
//! [`Graph`] follows one fixed rule, and is what [`super::survey`] counts. [`Shape`] is what a person may be told,
//! and is [`Shape::Unclear`] where the graph's answer rests on something doubtful.

use std::collections::{BTreeMap, HashMap, HashSet};

use super::ground::{self, Effort, Ground, Kind, Position};
use super::identity::Hash16;

/// How far apart two lines can lie and still hang together, in metres of the source's own projection: what counts
/// as one route ([`super::gather`]), and the widest gap between two loose ends that is no gap.
pub(super) const JOINED_M: f64 = 30.0;

/// One segment of a route: its line as published, and what orders it.
#[derive(Debug, Clone)]
pub struct Line {
    /// The segment's source identity. It decides ties, so that no row's number or place in the file does.
    pub identity: Hash16,
    /// The same for every segment on exactly the same ground, whichever way it was drawn.
    pub ground: Hash16,
    pub positions: Vec<Position>,
    /// How many entries of the segment name the route.
    pub entries: usize,
}

impl Line {
    /// Whether it is no line at all: it never leaves its first position.
    pub fn is_degenerate(&self) -> bool {
        self.positions.windows(2).all(|leg| leg[0] == leg[1])
    }

    /// Where it begins and ends when it is gone the way it was drawn, or against it.
    pub fn at(&self, reversed: bool) -> [Position; 2] {
        let [from, to] = [self.positions[0], self.positions[self.positions.len() - 1]];

        if reversed { [to, from] } else { [from, to] }
    }

    fn ends(&self) -> [Node; 2] {
        self.at(false).map(node)
    }
}

/// How the ends of a route's segments are joined: an undirected multigraph with an edge for each segment, both
/// ends of a segment that closes on itself counted, in the order the variants stand here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Graph {
    Disconnected,
    /// Connected, with a place where more than two ends meet.
    Branched,
    Loop,
    Chain,
}

impl Graph {
    pub fn code(self) -> &'static str {
        match self {
            Self::Disconnected => "disconnected",
            Self::Branched => "branched",
            Self::Loop => "loop",
            Self::Chain => "chain",
        }
    }

    /// What the segments' `edges` make, with the small gaps `joins` bridges.
    fn of(edges: &[[Node; 2]], joins: &[[Node; 2]]) -> Self {
        let nodes = Nodes::of(&[edges, joins].concat());

        if nodes.sections() > 1 {
            Self::Disconnected
        } else if nodes.degree.iter().any(|&degree| degree > 2) {
            Self::Branched
        } else if nodes.degree.iter().all(|&degree| degree == 2) {
            Self::Loop
        } else {
            Self::Chain
        }
    }
}

/// What may be told of a route's shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
    /// One continuous line with two ends. Which end is the start, the source does not say.
    Line,
    /// One continuous line that closes on itself and lies on no ground twice.
    Loop,
    /// Connected ways that part and meet. There is no one way through it.
    Network,
    /// Sections the source does not join.
    Sections,
    /// The source has the same ground more than once, or two lines too close to be told apart, and the answer depends
    /// on how that is read. Or its ground was more than is looked at, and any answer would rest on that.
    Unclear,
}

impl Shape {
    pub fn code(self) -> &'static str {
        match self {
            Self::Line => "line",
            Self::Loop => "loop",
            Self::Network => "network",
            Self::Sections => "sections",
            Self::Unclear => "unclear",
        }
    }
}

/// One segment along a run, and whether the run goes against the way its line was drawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Step {
    /// Its place among the lines that were assembled.
    pub line: usize,
    pub reversed: bool,
}

/// Segments one after another between two places where the route ends or parts, or all the way round. The order is
/// for drawing: it is chosen by coordinate and identity, and **says nothing about which way anyone should go**.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    pub steps: Vec<Step>,
    pub closed: bool,
}

/// One of the parts of a route that is in parts: what hangs together, small gaps bridged.
#[derive(Debug, Clone)]
pub struct Part {
    /// Its segments, by their places among the lines that were assembled, copies among them.
    pub lines: HashSet<usize>,
    /// Those whose ground is not there without them: what its length is measured over when there is no way through.
    pub counted: Vec<usize>,
    pub shape: Shape,
}

/// A route's segments put together.
#[derive(Debug, Clone)]
pub struct Assembly {
    /// One edge for each segment, as the source joins them: no gap is bridged.
    pub graph: Graph,
    /// One edge for each entry: what counting a repeated entry as a segment would have given. For the report alone.
    pub graph_by_entries: Graph,
    /// `None` when no segment has any length: there is nothing to show.
    pub shape: Option<Shape>,
    /// How many parts do not hang together, segments without length left out.
    pub sections: usize,
    /// The whole route as the source has it: every segment that has length, those on exactly the same ground once.
    /// What is drawn.
    pub runs: Vec<Run>,
    /// The same with the small gaps bridged: what is followed. A run goes straight from the end of one step to the
    /// beginning of the next where they are not one place, and home so when it is closed.
    pub ways: Vec<Run>,
    /// The parts of a route whose shape is [`Shape::Sections`], in no order; none of any other.
    pub parts: Vec<Part>,
    /// What is found on the ground, by the places of the lines that were assembled. `None` when it takes more than the
    /// ceiling to look: then nothing is known of it, nor of the shape.
    pub ground: Option<Ground>,
    /// Whether the shape is unclear for segments that are copies of others or lie wholly on them. That is told as
    /// [`Kind::RepeatedGround`] also when they are so short that the ground itself is not.
    pub rests_on_repeats: bool,
    /// Segments without length.
    pub degenerate: usize,
}

impl Assembly {
    /// The one way through the route from end to end, or round it, if there is one.
    pub fn traversal(&self) -> Option<&Run> {
        match (self.shape, &self.ways[..]) {
            (Some(Shape::Line | Shape::Loop), [run]) => Some(run),
            _ => None,
        }
    }
}

/// Puts a route's segments together. `lines` must be in the order of their identities, and there is at least one.
/// `ceiling` is the most that looking at the ground may take.
pub fn assemble(lines: &[&Line], ceiling: Effort) -> Assembly {
    debug_assert!(lines.is_sorted_by_key(|line| line.identity));
    let every: Vec<[Node; 2]> = lines.iter().map(|line| line.ends()).collect();
    let by_entry: Vec<[Node; 2]> = lines
        .iter()
        .zip(&every)
        .flat_map(|(line, &ends)| std::iter::repeat_n(ends, line.entries.max(1)))
        .collect();

    // A segment without length is no ground, and says nothing about where the others lead.
    let real: Vec<usize> = (0..lines.len()).filter(|&at| !lines[at].is_degenerate()).collect();
    let mut first_on = HashMap::new();
    let copy_of: Vec<usize> = real
        .iter()
        .enumerate()
        .map(|(nth, &at)| *first_on.entry(lines[at].ground).or_insert(nth))
        .collect();
    let paths: Vec<&[Position]> = real.iter().map(|&at| &lines[at].positions[..]).collect();
    let edges = |of: &[usize]| of.iter().map(|&at| every[at]).collect::<Vec<_>>();
    let without = |left_out: &HashSet<usize>| -> Vec<usize> {
        (0..real.len())
            .filter(|&nth| copy_of[nth] == nth && !left_out.contains(&nth))
            .map(|nth| real[nth])
            .collect()
    };

    let once = without(&HashSet::new());
    let distinct = edges(&once);
    let ground = ground::examine(&paths, &copy_of, ceiling);
    // The gaps are a property of the ground: they are looked for where each piece of it is counted once.
    let counted = ground
        .as_ref()
        .map_or_else(|| once.clone(), |ground| without(&ground.left_out));
    let joins = joins(&edges(&counted));
    let graph = |of: &[usize]| Graph::of(&edges(of), &joins);
    // Read with the doubled ground once, it can be something else.
    let told = graph(&real);
    let is_other = |left_out: &HashSet<usize>| graph(&without(left_out)) != told;
    // Copies alone can be the reason, and so can what lies on others. Otherwise it is the twins, which are told as that.
    let rests_on_repeats = ground.as_ref().is_some_and(|ground| {
        is_other(&ground.left_out) && (is_other(&HashSet::new()) || !is_other(&ground.later_twins))
    });
    let shape = (!real.is_empty()).then(|| {
        // Any of the ways and parts can lie on another, and nobody has looked.
        let Some(ground) = &ground else {
            return Shape::Unclear;
        };

        shape_of(told, is_other(&ground.left_out), ground.has(Kind::RepeatedGround))
    });
    let parts = match (shape, &ground) {
        (Some(Shape::Sections), Some(ground)) => parts(&every, &real, &counted, &joins, ground),
        _ => Vec::new(),
    };

    Assembly {
        graph: Graph::of(&every, &[]),
        graph_by_entries: Graph::of(&by_entry, &[]),
        shape,
        sections: Nodes::of(&[&distinct[..], &joins].concat()).sections(),
        runs: runs(&once, &distinct, &[]),
        ways: runs(&once, &distinct, &joins),
        parts,
        rests_on_repeats,
        ground: ground.map(|ground| ground.renumbered(|nth| real[nth])),
        degenerate: lines.len() - real.len(),
    }
}

/// What may be told of a graph. `is_other`: it would be another with the doubled ground counted once. `is_repeated`:
/// it goes over some ground twice.
fn shape_of(graph: Graph, is_other: bool, is_repeated: bool) -> Shape {
    match graph {
        _ if is_other => Shape::Unclear,
        // There and back on the same ground is not a loop, and a line that turns on itself has no plain length.
        Graph::Loop | Graph::Chain if is_repeated => Shape::Unclear,
        Graph::Loop => Shape::Loop,
        Graph::Chain => Shape::Line,
        Graph::Branched => Shape::Network,
        Graph::Disconnected => Shape::Sections,
    }
}

/// The small gaps that are no gaps: two loose ends of different sections that are each other's nearest such, at most
/// [`JOINED_M`] apart. Never two ends of one section, so an open loop stays open, and never an end to the middle of a
/// line.
fn joins(edges: &[[Node; 2]]) -> Vec<[Node; 2]> {
    let mut nodes = Nodes::of(edges);
    // In the order of their coordinates, so that only those close by in easting are looked at.
    let ends: Vec<usize> = (0..nodes.places.len()).filter(|&at| nodes.degree[at] == 1).collect();
    let loose: Vec<(Node, Position, usize)> = ends
        .into_iter()
        .map(|at| (nodes.places[at], place(nodes.places[at]), nodes.root(at)))
        .collect();
    let nearest: Vec<Option<usize>> = (0..loose.len())
        .map(|from| {
            let (_, [x, y], section) = loose[from];
            let is_near = |&to: &usize| (loose[to].1[0] - x).abs() <= JOINED_M;
            (0..from)
                .rev()
                .take_while(is_near)
                .chain((from + 1..loose.len()).take_while(is_near))
                .filter(|&to| loose[to].2 != section)
                .map(|to| ((loose[to].1[0] - x).hypot(loose[to].1[1] - y), to))
                .filter(|&(metres, _)| metres <= JOINED_M)
                .min_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)))
                .map(|(_, to)| to)
        })
        .collect();

    (0..loose.len())
        .filter_map(|from| {
            let to = nearest[from].filter(|&to| from < to && nearest[to] == Some(from))?;

            Some([loose[from].0, loose[to].0])
        })
        .collect()
}

/// What one part hangs together of: its segments, by their places among those with length, the ones of them that are
/// counted, by their places among all, and the gaps it goes over.
#[derive(Default)]
struct Members {
    segments: Vec<usize>,
    counted: Vec<usize>,
    joins: Vec<[Node; 2]>,
}

/// The parts of a route that is in parts, each told as a route of its segments alone would be. `ends` are the ends of
/// every line, `real` those with length, `counted` those of them whose ground is counted, and `ground` what was found
/// on the real ones, by their places among those.
fn parts(ends: &[[Node; 2]], real: &[usize], counted: &[usize], joins: &[[Node; 2]], ground: &Ground) -> Vec<Part> {
    let every: Vec<[Node; 2]> = real.iter().map(|&at| ends[at]).collect();
    let mut nodes = Nodes::of(&[&every[..], joins].concat());
    let mut part_of = |node: &Node| {
        let at = nodes.at[node];
        nodes.root(at)
    };
    let mut found: BTreeMap<usize, Members> = BTreeMap::new();
    for (nth, [from, _]) in every.iter().enumerate() {
        found.entry(part_of(from)).or_default().segments.push(nth);
    }
    for &at in counted {
        found.entry(part_of(&ends[at][0])).or_default().counted.push(at);
    }
    for join in joins {
        found.entry(part_of(&join[0])).or_default().joins.push(*join);
    }

    found
        .into_values()
        .map(
            |Members {
                 segments,
                 counted,
                 joins,
             }| {
                let edges = |of: &mut dyn Iterator<Item = usize>| of.map(|at| ends[at]).collect::<Vec<_>>();
                let told = Graph::of(&edges(&mut segments.iter().map(|&nth| real[nth])), &joins);
                let is_other = Graph::of(&edges(&mut counted.iter().copied()), &joins) != told;
                let is_repeated = ground
                    .touching(&segments.iter().copied().collect())
                    .iter()
                    .any(|contact| contact.kind == Kind::RepeatedGround);

                Part {
                    lines: segments.iter().map(|&nth| real[nth]).collect(),
                    counted,
                    shape: shape_of(told, is_other, is_repeated),
                }
            },
        )
        .collect()
}

/// The positions along a run, each joint once. Where two steps do not meet, the line goes straight from one to the
/// next, and a closed run ends where it began. They are not laid out: a run can be as long as the publication.
pub fn along<'a, P: Copy + PartialEq + 'a>(
    run: &'a Run,
    positions: impl Fn(usize) -> &'a [P] + Copy + 'a,
) -> impl Iterator<Item = P> {
    let at = move |step: Step, nth: usize| {
        let line = positions(step.line);

        match step.reversed {
            true => line[line.len() - 1 - nth],
            false => line[nth],
        }
    };
    let first = move |step: Step| at(step, 0);
    let last = move |step: Step| at(step, positions(step.line).len() - 1);
    let whole = run.steps.iter().enumerate().flat_map(move |(nth, &step)| {
        let is_joint = nth > 0 && last(run.steps[nth - 1]) == first(step);

        (usize::from(is_joint)..positions(step.line).len()).map(move |nth| at(step, nth))
    });
    let home = match (run.closed, run.steps.first(), run.steps.last()) {
        (true, Some(&from), Some(&to)) if first(from) != last(to) => Some(first(from)),
        _ => None,
    };

    whole.chain(home)
}

/// How many [`along`] gives where every step meets the next, counted without going along it: a few fewer than it
/// gives where gaps are bridged.
pub fn points(run: &Run, length: impl Fn(usize) -> usize) -> usize {
    1 + run.steps.iter().map(|step| length(step.line) - 1).sum::<usize>()
}

/// How many places more than two ends meet in, over lines told by their ground and their two ends: the branching
/// places of the graph [`assemble`] makes, with lines on exactly the same ground once. Give it no line without length:
/// the graph has none.
pub(super) fn branching_places(lines: impl Iterator<Item = (Hash16, [Position; 2])>) -> usize {
    let mut on = HashSet::new();
    let edges: Vec<[Node; 2]> = lines
        .filter(|(ground, _)| on.insert(*ground))
        .map(|(_, ends)| ends.map(node))
        .collect();

    Nodes::of(&edges).degree.iter().filter(|&&degree| degree > 2).count()
}

/// A place where segments end, by its exact coordinates.
type Node = [u64; 2];

fn node(position: Position) -> Node {
    position.map(f64::to_bits)
}

/// The coordinates of a node, for an order that means the same in every generation.
fn place([easting, northing]: Node) -> Position {
    [f64::from_bits(easting), f64::from_bits(northing)]
}

/// The nodes of a graph, in the order of their coordinates.
struct Nodes {
    places: Vec<Node>,
    at: HashMap<Node, usize>,
    degree: Vec<usize>,
    /// Union-find: each node's way towards the one that stands for its part of the graph.
    parent: Vec<usize>,
}

impl Nodes {
    fn of(edges: &[[Node; 2]]) -> Self {
        let mut found: Vec<Node> = edges.iter().flatten().copied().collect();
        found.sort_unstable_by(|a, b| {
            let (a, b) = (place(*a), place(*b));
            a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1]))
        });
        found.dedup();

        let mut nodes = Self {
            degree: vec![0; found.len()],
            parent: (0..found.len()).collect(),
            at: found.iter().copied().zip(0..).collect(),
            places: found,
        };
        for &[from, to] in edges {
            let (from, to) = (nodes.at[&from], nodes.at[&to]);
            nodes.degree[from] += 1;
            nodes.degree[to] += 1;
            let (from, to) = (nodes.root(from), nodes.root(to));
            nodes.parent[from.max(to)] = from.min(to);
        }

        nodes
    }

    fn root(&mut self, mut node: usize) -> usize {
        while self.parent[node] != node {
            self.parent[node] = self.parent[self.parent[node]];
            node = self.parent[node];
        }

        node
    }

    fn sections(&self) -> usize {
        self.parent
            .iter()
            .enumerate()
            .filter(|(at, parent)| at == *parent)
            .count()
    }
}

/// The runs of a graph: from each place that is not simply a joint of two ends, along every segment to the next
/// such place, and then the rings that have none. `lines` names the line of each edge; `joins` are gaps that are gone
/// over and are no step.
fn runs(lines: &[usize], edges: &[[Node; 2]], joins: &[[Node; 2]]) -> Vec<Run> {
    // The segments first: a run begins with one of them, also at the end of a gap.
    let edges = [edges, joins].concat();
    let nodes = Nodes::of(&edges);
    let ends: Vec<[usize; 2]> = edges.iter().map(|edge| edge.map(|node| nodes.at[&node])).collect();
    let mut at_node: Vec<Vec<usize>> = vec![Vec::new(); nodes.degree.len()];
    for (edge, [from, to]) in ends.iter().enumerate() {
        at_node[*from].push(edge);
        if from != to {
            at_node[*to].push(edge);
        }
    }

    let mut taken = vec![false; edges.len()];
    let mut found = Vec::new();
    let (joints, others): (Vec<usize>, Vec<usize>) = (0..nodes.degree.len()).partition(|&at| nodes.degree[at] == 2);
    for start in others.into_iter().chain(joints) {
        for &first in &at_node[start] {
            if taken[first] {
                continue;
            }
            let mut steps = Vec::new();
            let (mut here, mut next) = (start, Some(first));
            while let Some(edge) = next {
                taken[edge] = true;
                let [from, to] = ends[edge];
                if let Some(&line) = lines.get(edge) {
                    steps.push(Step {
                        line,
                        reversed: here != from,
                    });
                }
                here = if here == from { to } else { from };
                next = (nodes.degree[here] == 2 && here != start)
                    .then(|| at_node[here].iter().copied().find(|&edge| !taken[edge]))
                    .flatten();
            }
            // A gap between two places where other ground ends too is gone over by no run, and is none by itself.
            if !steps.is_empty() {
                found.push(Run {
                    steps,
                    closed: here == start,
                });
            }
        }
    }

    found
}
