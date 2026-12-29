//! Deriving: what each route of a staged generation may be called, its shape and its drawings
//! (`docs/route-catalogue.md`, "Derived routes").
//!
//! It is **a function of the stored generation alone**: no file is read, no review and no other generation is asked,
//! and ties are settled by the segments' own identities, so the same generation gives the same rows whatever order
//! it was staged in. It runs after staging and in a transaction of its own. A fault here then costs no staging, and
//! newer rules can be applied to a generation without fetching anything. `route_derivations` carries
//! [`DERIVATION_VERSION`], and a generation without a row of this version is not ready to be read.
//!
//! Routes are read a batch at a time in order of their number ([`batches`]), worked out on a blocking thread
//! ([`route`]) and written, so memory holds one batch. A segment can be on hundreds of routes and is read for each, so a
//! batch is counted by what it reads and not by its routes alone.

use std::collections::BTreeMap;
use std::fmt::{self, Display, Formatter};
use std::ops::RangeInclusive;
use std::time::{Duration, Instant};

use laravel::db::{self, FromRow};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::assemble::{Assembly, Graph, Line, Run, Shape, Step, along, assemble, points};
use super::collect::{BATCH_BYTES, Rows};
use super::describe::{Description, Entry, Label, describe};
use super::draw::{self, Ceilings, Extent, Path, Pictures, Place, Preview, line_size, pictures};
use super::fold::fold;
use super::gml::Family;
use super::ground::{Effort, Kind, Position};
use super::key;
use super::projection::to_longitude_latitude;
use super::search::{Follow, LineFacts, Marked, NoFollow};
use super::stage::{failure, hold_alone, sized};
use super::{Failure, Reason, blocking, report};

/// Changes when the same generation would be derived differently. It is apart from
/// [`super::stage::PARSER_VERSION`], which is about what is read from the file.
pub const DERIVATION_VERSION: i32 = 5;

/// How many routes are read, worked out and written at a time, at the most.
const BATCH_ROUTES: usize = 256;

/// How much of the source is read at a time, unless one route has more: about two million points. No 256 routes of the
/// national file have as much.
const READ_BYTES: i64 = 32 << 20;

/// The longest route, in points, whose runs are kept in degrees while it is worked out. Those of a longer one are gone
/// along once to be measured, and again when they are drawn.
const KEPT_POINTS: usize = 1 << 20;

/// A derived generation. Its [`Display`] is the command's status output: counts only.
#[derive(Debug, Clone, PartialEq)]
pub struct Derived {
    pub generation_id: i64,
    pub version: i32,
    pub routes: i32,
    /// Those that a search can answer.
    pub searchable: i32,
    /// Paths without a name or a number: drawn on the map, and in no search.
    pub paths: i32,
    /// Whether it was derived by this version already, and nothing was written.
    pub was_there: bool,
    /// The most that looking at the ground of one route took, of those within the ceiling: how much room it leaves.
    pub effort: Effort,
    /// How many were over it, and are `ground_not_examined`.
    pub unexamined: i32,
    /// The most that the pictures of one route would take, also when that was over the ceiling.
    pub picture_work: u64,
    pub duration: Duration,
    pub peak_memory: Option<u64>,
}

/// Derives a generation, or answers what is there when this version has done it. What an older version made is
/// replaced in one transaction, so a reader sees the old or the new. **A generation that is or was published is
/// refused** ([`Reason::PublishedGeneration`]): what a visitor reads must not change under one generation. Stage
/// another.
pub async fn derive(generation: i64, ceilings: Ceilings) -> Result<Derived, Failure> {
    let started = Instant::now();

    db::transaction(async |_| derive_alone(generation, ceilings, started).await)
        .await
        .map_err(failure)
}

#[derive(FromRow)]
struct DerivationRow {
    version: i32,
    route_count: i32,
    searchable_count: i32,
}

async fn derive_alone(generation: i64, ceilings: Ceilings, started: Instant) -> laravel::Result<Derived> {
    hold_alone().await?;

    db::query!("SELECT id FROM route_generations WHERE id = {generation}")
        .scalar::<i64>()
        .await?
        .ok_or_else(|| Failure::from(Reason::GenerationMissing))?;
    let there = db::query!(
        "SELECT version, route_count, searchable_count FROM route_derivations WHERE generation_id = {generation}"
    )
    .select_as::<DerivationRow>()
    .await?
    .pop();
    let mut derived = Derived {
        generation_id: generation,
        version: DERIVATION_VERSION,
        routes: 0,
        searchable: 0,
        paths: 0,
        was_there: false,
        effort: Effort::default(),
        unexamined: 0,
        picture_work: 0,
        duration: started.elapsed(),
        peak_memory: report::peak_memory(),
    };
    if let Some(row) = there.filter(|row| row.version == DERIVATION_VERSION) {
        let paths = db::query!(
            "SELECT count(*)::int FROM route_summaries WHERE generation_id = {generation} AND label = 'unnamed'"
        )
        .scalar::<i32>()
        .await?;

        return Ok(Derived {
            routes: row.route_count,
            searchable: row.searchable_count,
            paths: paths.unwrap_or_default(),
            was_there: true,
            ..derived
        });
    }

    // A visitor's page must not change under one generation. Activation holds the same lock.
    let published = db::query!("SELECT count(*) FROM route_publications WHERE generation_id = {generation}")
        .scalar::<i64>()
        .await?;
    if published.unwrap_or_default() > 0 {
        return Err(Failure::from(Reason::PublishedGeneration).into());
    }

    db::query!("DELETE FROM route_derivations WHERE generation_id = {generation}")
        .delete()
        .await?;
    db::query!("INSERT INTO route_derivations (generation_id, version) VALUES ({generation}, {DERIVATION_VERSION})")
        .insert()
        .await?;

    for routes in batches(&loads(generation).await?) {
        let sources = read(generation, *routes.start(), *routes.end()).await?;
        let ceilings = ceilings.clone();
        let batch = blocking(move || {
            let mut batch = Batch::default();
            // Each is let go of as soon as it is worked out.
            for source in sources {
                // Between two routes, each of which has its own ceilings.
                if started.elapsed() >= ceilings.time {
                    return Err(Reason::TimeLimit.into());
                }
                batch.add(&source, &route(&source, &ceilings));
            }

            Ok(batch)
        })
        .await?;
        derived.routes += batch.routes;
        derived.searchable += batch.searchable;
        derived.paths += batch.paths;
        derived.effort = derived.effort.max(batch.effort);
        derived.unexamined += batch.unexamined;
        derived.picture_work = derived.picture_work.max(batch.picture_work);
        write(generation, batch).await?;
    }
    let (routes, searchable) = (derived.routes, derived.searchable);

    db::query!(
        "UPDATE route_derivations SET route_count = {routes}, searchable_count = {searchable}
          WHERE generation_id = {generation}"
    )
    .update()
    .await?;
    db::query!("ANALYZE route_evidence, route_summaries, route_names, route_previews, route_traversals")
        .statement()
        .await?;

    Ok(Derived {
        duration: started.elapsed(),
        peak_memory: report::peak_memory(),
        ..derived
    })
}

/// How many bytes of lines and texts there are to read of one route.
#[derive(Debug, Clone, Copy, FromRow)]
pub struct Load {
    pub group_id: i32,
    pub bytes: i64,
}

/// What each route of a generation takes to read, by its number. No line is read for it: PostGIS knows the size of one
/// that is stored apart.
async fn loads(generation: i64) -> laravel::Result<Vec<Load>> {
    db::query!(
        "SELECT group_id, sum(bytes)::bigint AS bytes
           FROM (SELECT e.group_id, ST_MemSize(f.line_source) + octet_length(concat(f.season, f.follows, f.marking)) AS bytes
                   FROM route_edges e
                   JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
                  WHERE e.generation_id = {generation}
                 UNION ALL
                 SELECT group_id, octet_length(concat(name, special_type, grade))
                   FROM route_memberships WHERE generation_id = {generation} AND group_id IS NOT NULL) AS held
          GROUP BY group_id ORDER BY group_id"
    )
    .select_as::<Load>()
    .await
}

/// Which routes to read together, by their numbers: as many as there is room for, and one that is larger than that
/// alone.
pub fn batches(loads: &[Load]) -> Vec<RangeInclusive<i32>> {
    let mut found: Vec<RangeInclusive<i32>> = Vec::new();
    let (mut routes, mut bytes) = (0, 0);
    for load in loads {
        let has_room = routes < BATCH_ROUTES && bytes + load.bytes <= READ_BYTES;
        match found.last_mut().filter(|_| has_room) {
            Some(batch) => {
                *batch = *batch.start()..=load.group_id;
                (routes, bytes) = (routes + 1, bytes + load.bytes);
            }
            None => {
                found.push(load.group_id..=load.group_id);
                (routes, bytes) = (1, load.bytes);
            }
        }
    }

    found
}

/// One route as it is stored: its segments in the order of their identities.
#[derive(Debug, Clone)]
pub struct RouteSource {
    /// Its number in the generation.
    pub group_id: i32,
    pub family: Family,
    /// The number of its key, as published: what it is called by when it has no name and the number is a real one.
    pub number: String,
    pub segments: Vec<SegmentSource>,
}

#[derive(Debug, Clone)]
pub struct SegmentSource {
    pub feature_id: i32,
    pub line: Line,
    /// `sesong`.
    pub season: Option<String>,
    /// `ruteFølger`.
    pub follows: Option<String>,
    /// `merking`.
    pub marking: Option<String>,
    /// What it says of this route.
    pub entries: Vec<Entry>,
}

impl SegmentSource {
    /// Whether it is a ski track of the kind `SH`: the specification, 5.1.2.24 `SpesialSkiløypetype`, says of it
    /// "Løype for synshemmede — Enveiskjørt løype med slake kurver og lydfyr", so it is one way. Which way, it does not
    /// say, and it has no other word on direction.
    pub fn is_one_way(&self, family: Family) -> bool {
        family == Family::Ski
            && self
                .entries
                .iter()
                .any(|entry| entry.special_type.as_deref() == Some("SH"))
    }

    /// Whether a walking or cycling route is on water here, `VV`: "also used for transport by boat where that is part
    /// of the route".
    pub fn is_over_water(&self, family: Family) -> bool {
        matches!(family, Family::Foot | Family::Cycle) && self.follows.as_deref() == Some("VV")
    }
}

/// Whether some segments are marked, as a code: `unmarked` when every one says that it is not (`NEI`, which may still
/// have signs), `partly` when some say so and others that they are, permanently (`JA`) or in a season (`SM`). `None`
/// for marked ones, and where it is not said: that is not told as unmarked.
pub fn marking<'a>(segments: impl IntoIterator<Item = &'a SegmentSource>) -> Option<&'static str> {
    let (mut marked, mut unmarked, mut every) = (false, 0_usize, 0_usize);
    for segment in segments {
        every += 1;
        match segment.marking.as_deref() {
            Some("JA" | "SM") => marked = true,
            Some("NEI") => unmarked += 1,
            _ => {}
        }
    }

    match unmarked {
        0 => None,
        unmarked if unmarked == every => Some("unmarked"),
        _ => marked.then_some("partly"),
    }
}

/// How much of some segments is by boat, as a code: `part` of them, or `all`, which is then no walk. A paddling route
/// is meant to be on water, and ice is skied.
pub fn crossing<'a>(family: Family, segments: impl IntoIterator<Item = &'a SegmentSource>) -> Option<&'static str> {
    let (mut wet, mut dry) = (false, false);
    for segment in segments {
        match segment.is_over_water(family) {
            true => wet = true,
            false => dry = true,
        }
    }

    wet.then_some(if dry { "part" } else { "all" })
}

/// What is derived for one route.
#[derive(Debug, Clone)]
pub struct Route {
    pub group_id: i32,
    pub graph: Graph,
    pub graph_by_entries: Graph,
    /// The smallest gap between a loose end and something it is not joined to, in metres of the projection.
    pub gap_m: Option<f64>,
    /// What looking at its ground took. `None` when that was over the ceiling, and nothing is known of it.
    pub effort: Option<Effort>,
    /// Codes of what a person should know before building on the route, in a fixed order.
    pub remarks: Vec<&'static str>,
    pub description: Description,
    /// The number it is called by ([`Label::Numbered`]).
    pub number: Option<String>,
    /// Whether it is marked ([`marking`]).
    pub marking: Option<&'static str>,
    /// How much of it is by boat ([`crossing`]).
    pub crossing: Option<&'static str>,
    /// `None` when the source has no line for it. It is then left out of what may be found.
    pub picture: Option<Picture>,
}

/// The part of a route that can be shown on a map.
#[derive(Debug, Clone)]
pub struct Picture {
    pub shape: Shape,
    pub sections: usize,
    pub line_length_m: Option<f64>,
    /// How much of that length is by boat, where any of it is.
    pub crossing_m: Option<f64>,
    /// `[west, south, east, north]`.
    pub bounds: [f64; 4],
    pub drawing: Option<String>,
    pub preview: Preview,
    /// What drawing all of it would take ([`Ceilings::picture_work`]).
    pub work: u64,
    pub traversal: Option<Traversal>,
    /// The parts of a route that is in parts, longest first, at most [`TOLD_PARTS`]; none of any other.
    pub parts: Vec<Part>,
}

/// The most parts of one route that are told of. `sections` counts them all.
pub const TOLD_PARTS: usize = 50;

/// One part of a route that is in parts, as told and as stored with the preview.
#[derive(Debug, Clone, Serialize)]
pub struct Part {
    pub shape: Shape,
    /// Of the way through it, the bridged gaps counted; of a network or an unclear one, the ground it has.
    pub length_m: f64,
    /// As a route's: how much of it is by boat ([`crossing`]).
    pub crossing: Option<&'static str>,
    pub crossing_m: Option<f64>,
    /// Its segments, in the order of their numbers.
    pub feature_ids: Vec<i32>,
    /// The one way through a part that is a line or a loop.
    pub way: Option<Traversal>,
    /// Its own picture, as the coordinates of a GeoJSON `MultiLineString`: the way as one line where there is one.
    /// The parts that are told share the places of a preview.
    pub lines: Box<RawValue>,
}

/// A stored [`Part`], as much of it as is told and judged.
#[derive(Debug, Deserialize)]
pub(super) struct StoredPart {
    pub shape: String,
    pub length_m: f64,
    pub crossing: Option<String>,
    pub crossing_m: Option<f64>,
    pub way: Option<StoredWay>,
    pub lines: Box<RawValue>,
}

#[derive(Debug, Deserialize)]
pub(super) struct StoredWay {
    within_limits: bool,
}

impl StoredPart {
    /// How it can be followed, by the rules of a route that is this part alone ([`Follow::of_route`]). `lines` and
    /// `is_closed` are the whole route's: what closes some of it closes each part. So one that branches is told as too
    /// long where the route is, as it may have few lines itself.
    pub(super) fn follow(&self, follow_off: bool, lines: LineFacts, is_closed: bool) -> Follow {
        let follow = Follow::of_route(
            follow_off,
            &Marked {
                crossing: self.crossing.as_deref(),
                shape: &self.shape,
                within_limits: self.way.as_ref().map(|way| way.within_limits),
                length_m: Some(self.length_m),
                lines,
                is_closed,
            },
        );

        match follow {
            Follow::No(reason) if NoFollow::NO_ONE_LINE.contains(&reason) => Follow::No(NoFollow::TooLong),
            _ => follow,
        }
    }
}

/// The one way through a route or a part of one, by its segments.
#[derive(Debug, Clone, Serialize)]
pub struct Traversal {
    pub feature_ids: Vec<i32>,
    pub reversed: Vec<bool>,
    pub closed: bool,
    pub points: usize,
    pub line_bytes: usize,
    /// Whether the whole line is within the ceilings of one that can be followed.
    pub within_limits: bool,
}

/// Works out one route.
pub fn route(source: &RouteSource, ceilings: &Ceilings) -> Route {
    let entries: Vec<&[Entry]> = source.segments.iter().map(|segment| &segment.entries[..]).collect();
    let mut description = describe(source.family, &entries);
    let number =
        (description.label == Label::Unnamed && !key::is_made_up(&source.number)).then(|| source.number.clone());
    if number.is_some() {
        description.label = Label::Numbered;
    }
    let lines: Vec<&Line> = source.segments.iter().map(|segment| &segment.line).collect();
    let assembly = assemble(&lines, ceilings.ground);
    let picture = assembly.shape.map(|shape| picture(source, &assembly, shape, ceilings));

    Route {
        group_id: source.group_id,
        graph: assembly.graph,
        graph_by_entries: assembly.graph_by_entries,
        gap_m: assembly.ground.as_ref().and_then(|ground| ground.gap_m),
        effort: assembly.ground.as_ref().map(|ground| ground.effort),
        remarks: remarks(source, &assembly, &description, picture.as_ref()),
        description,
        number,
        marking: marking(&source.segments),
        crossing: crossing(source.family, &source.segments),
        picture,
    }
}

/// The length of one segment's line on the ground.
pub(super) fn segment_length_m(segment: &SegmentSource) -> f64 {
    Path {
        places: segment
            .line
            .positions
            .iter()
            .copied()
            .map(to_longitude_latitude)
            .collect(),
        closed: false,
    }
    .length_m()
}

/// Runs over some segments, laid out in degrees and drawn.
struct Drawn {
    extents: Vec<Extent>,
    /// The places of each run, or of none when they are too many to hold at once.
    kept: Vec<Vec<Place>>,
    pictures: Pictures,
}

fn drawn<'a>(runs: &'a [Run], positions: impl Fn(usize) -> &'a [Position] + Copy + 'a, ceilings: &Ceilings) -> Drawn {
    let lay = |run| along(run, positions).map(to_longitude_latitude);
    let every: usize = runs.iter().map(|run| points(run, |at| positions(at).len())).sum();
    let kept: Vec<Vec<Place>> = match every <= KEPT_POINTS {
        true => runs.iter().map(|run| lay(run).collect()).collect(),
        false => Vec::new(),
    };
    let extents: Vec<Extent> = runs
        .iter()
        .enumerate()
        .map(|(at, run)| match kept.get(at) {
            Some(places) => Extent::of(places.iter().copied(), run.closed),
            None => Extent::of(lay(run), run.closed),
        })
        .collect();
    let pictures = pictures(
        &extents,
        |at| kept.get(at).cloned().unwrap_or_else(|| lay(&runs[at]).collect()),
        ceilings,
    );

    Drawn {
        extents,
        kept,
        pictures,
    }
}

/// The pictures of some segments of a route, **as a route of them alone would be drawn**: from their lines as the
/// source has them, and from nothing about how anyone goes over them. `lines` must be in the order of their identities.
pub(super) fn pictures_of(lines: &[&Line], ceilings: &Ceilings) -> Pictures {
    // Which runs there are does not depend on what lies on what on the ground, so none of that is looked at.
    let runs = assemble(lines, Effort::default()).runs;

    drawn(&runs, |at| &lines[at].positions[..], ceilings).pictures
}

fn picture(source: &RouteSource, assembly: &Assembly, shape: Shape, ceilings: &Ceilings) -> Picture {
    let positions = |at: usize| &source.segments[at].line.positions[..];
    let drawn_as_published = drawn(&assembly.runs, positions, ceilings);
    // A line that goes over a gap is the one that is followed: it is measured and previewed so. The drawing stays the
    // source's.
    let followed = (assembly.traversal().is_some() && assembly.ways != assembly.runs)
        .then(|| drawn(&assembly.ways, positions, ceilings));
    let line = followed.as_ref().unwrap_or(&drawn_as_published);
    // One way through is one run.
    let traversal = assembly
        .traversal()
        .map(|run| traversal(source, run, line.kept.first().map(Vec::as_slice), ceilings));

    // Of the way through it, so that it is a part of the length that is told.
    let crossing_m = by_boat_m(
        source,
        assembly
            .traversal()
            .iter()
            .flat_map(|run| &run.steps)
            .map(|step| step.line),
    );

    Picture {
        shape,
        sections: assembly.sections,
        line_length_m: traversal.is_some().then(|| line.extents[0].length_m),
        crossing_m,
        bounds: draw::bounds(&drawn_as_published.extents),
        preview: line.pictures.preview.clone(),
        work: drawn_as_published.pictures.work,
        drawing: drawn_as_published.pictures.drawing,
        traversal,
        parts: parts(source, assembly, ceilings),
    }
}

/// A run as it is stored: its segments, and the size of its line. `places` is the line laid out, where it is at hand.
fn traversal(source: &RouteSource, run: &Run, places: Option<&[Place]>, ceilings: &Ceilings) -> Traversal {
    let (points, line_bytes) = match places {
        Some(places) => line_size(places.iter().copied()),
        None => line_size(along(run, |at| &source.segments[at].line.positions[..]).map(to_longitude_latitude)),
    };

    Traversal {
        feature_ids: run
            .steps
            .iter()
            .map(|step| source.segments[step.line].feature_id)
            .collect(),
        reversed: run.steps.iter().map(|step| step.reversed).collect(),
        closed: run.closed,
        points,
        line_bytes,
        within_limits: points <= ceilings.line_points && line_bytes <= ceilings.line_bytes,
    }
}

/// The metres by boat among these segments, where any are.
fn by_boat_m(source: &RouteSource, lines: impl Iterator<Item = usize>) -> Option<f64> {
    let metres: f64 = lines
        .map(|at| &source.segments[at])
        .filter(|segment| segment.is_over_water(source.family))
        .map(segment_length_m)
        .sum();

    (metres > 0.0).then_some(metres)
}

/// What is told of each part of a route that is in parts: the longest first, those of one length by their first
/// segment, so that a part has one number for as long as its generation.
fn parts(source: &RouteSource, assembly: &Assembly, ceilings: &Ceilings) -> Vec<Part> {
    let positions = |at: usize| &source.segments[at].line.positions[..];
    // Each gets its share of the places of a preview, and no fewer than a ring needs.
    let vertices = (ceilings.preview_vertices / assembly.parts.len().clamp(1, TOLD_PARTS)).max(4);
    let mut told: Vec<Part> = assembly
        .parts
        .iter()
        .map(|part| {
            let ways: Vec<&Run> = assembly
                .ways
                .iter()
                .filter(|run| part.lines.contains(&run.steps[0].line))
                .collect();
            let way = match (part.shape, &ways[..]) {
                (Shape::Line | Shape::Loop, &[run]) => Some(run),
                _ => None,
            };
            let measured: Vec<usize> = match way {
                Some(run) => run.steps.iter().map(|step| step.line).collect(),
                None => part.counted.clone(),
            };
            let length_m = match way {
                Some(run) => Extent::of(along(run, positions).map(to_longitude_latitude), run.closed).length_m,
                None => measured.iter().map(|&at| segment_length_m(&source.segments[at])).sum(),
            };
            let mut feature_ids: Vec<i32> = part.lines.iter().map(|&at| source.segments[at].feature_id).collect();
            feature_ids.sort_unstable();
            let pictured: Vec<Vec<Place>> = way
                .map_or_else(
                    || {
                        assembly
                            .runs
                            .iter()
                            .filter(|run| part.lines.contains(&run.steps[0].line))
                            .collect()
                    },
                    |run| vec![run],
                )
                .into_iter()
                .map(|run| along(run, positions).map(to_longitude_latitude).collect())
                .collect();
            let longest = (0..pictured.len()).max_by_key(|&at| pictured[at].len());
            let lines = draw::encode(&draw::within(&pictured, longest, vertices).0);

            Part {
                shape: part.shape,
                length_m,
                crossing: crossing(source.family, part.lines.iter().map(|&at| &source.segments[at])),
                crossing_m: by_boat_m(source, measured.into_iter()),
                feature_ids,
                way: way.map(|run| traversal(source, run, None, ceilings)),
                lines: RawValue::from_string(lines).expect("an encoded line is JSON"),
            }
        })
        .collect();
    told.sort_by(|a, b| {
        b.length_m
            .total_cmp(&a.length_m)
            .then_with(|| a.feature_ids.cmp(&b.feature_ids))
    });
    told.truncate(TOLD_PARTS);

    told
}

fn remarks(
    source: &RouteSource,
    assembly: &Assembly,
    description: &Description,
    picture: Option<&Picture>,
) -> Vec<&'static str> {
    let ground = Kind::ALL.map(|kind| {
        let is_there = assembly.ground.as_ref().is_some_and(|ground| ground.has(kind));

        (
            kind.code(),
            is_there || (kind == Kind::RepeatedGround && assembly.rests_on_repeats),
        )
    });
    let mut seasons: Vec<&str> = source
        .segments
        .iter()
        .filter_map(|segment| segment.season.as_deref())
        .collect();
    seasons.sort_unstable();
    seasons.dedup();

    let first = [
        ("degenerate_line", assembly.degenerate > 0),
        ("ground_not_examined", assembly.ground.is_none()),
    ];
    let rest = [
        // Summer on one segment and winter on another: the source gives no time when all of it is kept up.
        ("season_differs", seasons.len() > 1),
        (
            "one_way",
            source.segments.iter().any(|segment| segment.is_one_way(source.family)),
        ),
        (
            "over_water",
            source
                .segments
                .iter()
                .any(|segment| segment.is_over_water(source.family)),
        ),
        (
            "drawing_over_limit",
            picture.is_some_and(|picture| picture.drawing.is_none()),
        ),
        (
            "preview_partial",
            picture.is_some_and(|picture| picture.preview.shown < picture.preview.runs),
        ),
        (
            "line_over_limit",
            picture
                .and_then(|picture| picture.traversal.as_ref())
                .is_some_and(|traversal| !traversal.within_limits),
        ),
    ];

    first
        .into_iter()
        .chain(ground)
        .chain(rest)
        .filter(|(_, applies)| *applies)
        .map(|(code, _)| code)
        .chain(description.remarks.iter().map(|remark| remark.code()))
        .collect()
}

#[derive(FromRow)]
struct SegmentRow {
    group_id: i32,
    number_key: String,
    family: i16,
    feature_id: i32,
    identity_hash: Vec<u8>,
    line_hash: Vec<u8>,
    season: Option<String>,
    follows: Option<String>,
    marking: Option<String>,
    line: Vec<u8>,
    entries: String,
}

/// Refuses a generation that is not there, or that this version of the rules has not derived.
pub(super) async fn require_derived(generation: i64) -> Result<(), Failure> {
    let version = db::query!(
        "SELECT coalesce(d.version, 0) FROM route_generations g
           LEFT JOIN route_derivations d ON d.generation_id = g.id
          WHERE g.id = {generation}"
    )
    .scalar::<i32>()
    .await
    .map_err(failure)?;

    match version {
        Some(DERIVATION_VERSION) => Ok(()),
        Some(_) => Err(Reason::NotDerived.into()),
        None => Err(Reason::GenerationMissing.into()),
    }
}

/// The routes numbered `first` to `last`, from the segments and entries as they were published. The segments of each
/// are in the order of their `identity_hash`.
pub(super) async fn read(generation: i64, first: i32, last: i32) -> laravel::Result<Vec<RouteSource>> {
    let rows = db::query!(
        "SELECT e.group_id, g.number_key, f.family, f.id AS feature_id, f.identity_hash, f.line_hash,
                nullif(btrim(f.season), '') AS season, nullif(btrim(f.follows), '') AS follows,
                nullif(btrim(f.marking), '') AS marking,
                ST_AsBinary(f.line_source, 'NDR') AS line,
                (SELECT jsonb_agg(jsonb_build_array(m.name, m.special_type, m.grade))::text
                   FROM route_memberships m
                  WHERE m.generation_id = e.generation_id AND m.feature_id = e.feature_id
                    AND m.group_id = e.group_id) AS entries
           FROM route_edges e
           JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
           JOIN route_groups g ON g.generation_id = e.generation_id AND g.id = e.group_id
          WHERE e.generation_id = {generation} AND e.group_id BETWEEN {first} AND {last}
          ORDER BY e.group_id, f.identity_hash"
    )
    .select_as::<SegmentRow>()
    .await?;

    let mut routes: Vec<RouteSource> = Vec::new();
    for row in rows {
        if routes.last().is_none_or(|route| route.group_id != row.group_id) {
            routes.push(RouteSource {
                group_id: row.group_id,
                family: family(row.family)?,
                number: row.number_key.clone(),
                segments: Vec::new(),
            });
        }
        let segment = segment(row)?;
        routes
            .last_mut()
            .expect("a route was just added")
            .segments
            .push(segment);
    }

    Ok(routes)
}

fn family(number: i16) -> Result<Family, Failure> {
    Family::ALL
        .into_iter()
        .find(|family| *family as i16 == number)
        .ok_or_else(|| Reason::Database.into())
}

fn segment(row: SegmentRow) -> laravel::Result<SegmentSource> {
    let entries: Vec<Entry> = serde_json::from_str::<Vec<[Option<String>; 3]>>(&row.entries)?
        .into_iter()
        .map(|entry| {
            // Blank is how a field says nothing, and the ends of a text are no part of it.
            let [name, special_type, grade] =
                entry.map(|text| text.map(|text| text.trim().to_owned()).filter(|text| !text.is_empty()));

            Entry {
                name,
                special_type,
                grade,
            }
        })
        .collect();

    Ok(SegmentSource {
        feature_id: row.feature_id,
        line: Line {
            identity: sized(&row.identity_hash),
            ground: sized(&row.line_hash),
            positions: positions(&row.line),
            entries: entries.len(),
        },
        season: row.season,
        follows: row.follows,
        marking: row.marking,
        entries,
    })
}

/// The positions of a little-endian WKB `LineString`, bit for bit: one byte of order, four of type and four of count
/// come before them.
fn positions(wkb: &[u8]) -> Vec<Position> {
    let number = |bytes: &[u8]| f64::from_le_bytes(sized(bytes));

    wkb.get(9..)
        .unwrap_or_default()
        .as_chunks::<16>()
        .0
        .iter()
        .map(|position| [number(&position[..8]), number(&position[8..])])
        .collect()
}

/// The whole line of a route that is one continuous line, exactly as the source has it, in degrees and in the order
/// of its traversal. `None` for any other route, and for a line that is over the ceilings.
pub async fn whole_line(generation: i64, group: i32) -> laravel::Result<Option<Path>> {
    let rows = db::query!(
        "SELECT ST_AsBinary(f.line_source, 'NDR') AS line, s.reversed, t.closed
           FROM route_traversals t
          CROSS JOIN LATERAL unnest(t.feature_ids, t.reversed) WITH ORDINALITY AS s (feature_id, reversed, ordinal)
           JOIN route_features f ON f.generation_id = t.generation_id AND f.id = s.feature_id
          WHERE t.generation_id = {generation} AND t.group_id = {group} AND t.within_limits
          ORDER BY s.ordinal"
    )
    .select_as::<StepRow>()
    .await?;

    Ok(laid_out(&rows))
}

/// [`whole_line`] of the part numbered `part` of a route that is in parts. `None` when that part has no way through
/// it.
pub(super) async fn part_line(generation: i64, group: i32, part: i32) -> laravel::Result<Option<Path>> {
    let rows = db::query!(
        "SELECT ST_AsBinary(f.line_source, 'NDR') AS line, s.reversed::boolean AS reversed,
                (w.way ->> 'closed')::boolean AS closed
           FROM route_previews p
          CROSS JOIN LATERAL (SELECT p.sections -> {part}::int -> 'way' AS way) w
          CROSS JOIN LATERAL ROWS FROM (jsonb_array_elements_text(w.way -> 'feature_ids'),
                                        jsonb_array_elements_text(w.way -> 'reversed'))
                     WITH ORDINALITY AS s (feature_id, reversed, ordinal)
           JOIN route_features f ON f.generation_id = p.generation_id AND f.id = s.feature_id::int
          WHERE p.generation_id = {generation} AND p.group_id = {group}
            AND jsonb_typeof(w.way) = 'object' AND (w.way ->> 'within_limits')::boolean
          ORDER BY s.ordinal"
    )
    .select_as::<StepRow>()
    .await?;

    Ok(laid_out(&rows))
}

/// A segment along a way that was stored, with its line as WKB.
#[derive(FromRow)]
pub(super) struct StepRow {
    line: Vec<u8>,
    reversed: bool,
    /// Whether the whole way closes on itself: the same on every row.
    closed: bool,
}

/// The line of a stored way in degrees, each joint once. `None` when there is no segment in it.
pub(super) fn laid_out(rows: &[StepRow]) -> Option<Path> {
    let first = rows.first()?;
    let run = Run {
        steps: rows
            .iter()
            .enumerate()
            .map(|(line, row)| Step {
                line,
                reversed: row.reversed,
            })
            .collect(),
        closed: first.closed,
    };
    let lines: Vec<Vec<Position>> = rows.iter().map(|row| positions(&row.line)).collect();

    Some(Path {
        places: along(&run, |at| &lines[at][..]).map(to_longitude_latitude).collect(),
        closed: run.closed,
    })
}

/// The rows of one table as JSON arrays, none much larger than PostgreSQL gets of them at a time when staging: it takes
/// no array over 256 MiB, and the names of one route can be more.
#[derive(Default)]
struct Table {
    full: Vec<String>,
    rows: Rows,
}

impl Table {
    fn push(&mut self, row: &impl Serialize) {
        self.rows.push(row);
        if self.rows.bytes() >= BATCH_BYTES {
            self.full.extend(self.rows.take());
        }
    }

    fn take(mut self) -> impl Iterator<Item = String> {
        self.full.into_iter().chain(self.rows.take())
    }
}

/// The derived rows of some routes.
#[derive(Default)]
struct Batch {
    routes: i32,
    searchable: i32,
    paths: i32,
    /// The most that one of them took, and how many took too much.
    effort: Effort,
    unexamined: i32,
    picture_work: u64,
    evidence: Table,
    summaries: Table,
    names: Table,
    previews: Table,
    traversals: Table,
}

#[derive(Serialize)]
struct EvidenceRow<'a> {
    group_id: i32,
    activity: &'static str,
    graph: &'static str,
    graph_by_entries: &'static str,
    gap_m: Option<f64>,
    remarks: &'a [&'static str],
    excluded: Option<&'static str>,
}

#[derive(Serialize)]
struct SummaryRow<'a> {
    group_id: i32,
    activity: &'static str,
    special_types: &'a [&'static str],
    label: &'static str,
    name: Option<&'a str>,
    number: Option<&'a str>,
    name_count: usize,
    grade_state: &'static str,
    grade: Option<&'static str>,
    shape: &'static str,
    section_count: usize,
    line_length_m: Option<f64>,
    marking: Option<&'static str>,
    crossing: Option<&'static str>,
    crossing_m: Option<f64>,
    west: f64,
    south: f64,
    east: f64,
    north: f64,
    drawing: Option<&'a str>,
}

#[derive(Serialize)]
struct NameRow<'a> {
    group_id: i32,
    ordinal: usize,
    name: &'a str,
    feature_count: usize,
    /// What a search compares, and the segments that carry the name.
    folded: String,
    feature_ids: &'a [i32],
}

/// The segments that carry each name, by the name as compared ([`key::compared_name`]), in the order of their
/// numbers, gone through once: a route can have as many names as segments.
fn carriers(source: &RouteSource) -> BTreeMap<String, Vec<i32>> {
    let mut carriers: BTreeMap<String, Vec<i32>> = BTreeMap::new();
    for segment in &source.segments {
        for name in segment.entries.iter().filter_map(|entry| entry.name.as_deref()) {
            carriers
                .entry(key::compared_name(name))
                .or_default()
                .push(segment.feature_id);
        }
    }
    for feature_ids in carriers.values_mut() {
        feature_ids.sort_unstable();
        feature_ids.dedup();
    }

    carriers
}

#[derive(Serialize)]
struct PreviewRow<'a> {
    group_id: i32,
    lines: &'a str,
    vertex_count: usize,
    shown_runs: usize,
    run_count: usize,
    #[serde(skip_serializing_if = "<[Part]>::is_empty")]
    sections: &'a [Part],
}

#[derive(Serialize)]
struct TraversalRow<'a> {
    group_id: i32,
    feature_ids: &'a [i32],
    reversed: &'a [bool],
    closed: bool,
    point_count: usize,
    line_bytes: usize,
    within_limits: bool,
}

impl Batch {
    fn add(&mut self, source: &RouteSource, route: &Route) {
        let (group_id, description) = (route.group_id, &route.description);
        self.routes += 1;
        self.effort = self.effort.max(route.effort.unwrap_or_default());
        self.unexamined += i32::from(route.effort.is_none());
        self.evidence.push(&EvidenceRow {
            group_id,
            activity: description.activity.code(),
            graph: route.graph.code(),
            graph_by_entries: route.graph_by_entries.code(),
            gap_m: route.gap_m,
            remarks: &route.remarks,
            excluded: route.picture.is_none().then_some("no_line"),
        });

        let Some(picture) = &route.picture else {
            return;
        };
        self.picture_work = self.picture_work.max(picture.work);
        let [west, south, east, north] = picture.bounds;
        let is_path = description.label == Label::Unnamed;
        // A boat crossing is no walk, and no search answers it (`search.rs`).
        self.searchable += i32::from(!is_path && route.crossing != Some("all"));
        self.paths += i32::from(is_path);
        self.summaries.push(&SummaryRow {
            group_id,
            activity: description.activity.code(),
            special_types: &description.special_types,
            label: description.label.code(),
            name: description.name(),
            number: route.number.as_deref(),
            name_count: description.names.len(),
            grade_state: description.grade.code(),
            grade: description.grade.grade(),
            shape: picture.shape.code(),
            section_count: picture.sections,
            line_length_m: picture.line_length_m,
            marking: route.marking,
            crossing: route.crossing,
            crossing_m: picture.crossing_m,
            west,
            south,
            east,
            north,
            drawing: picture.drawing.as_deref(),
        });
        let carriers = carriers(source);
        for (ordinal, (name, &feature_count)) in description.names.iter().enumerate() {
            self.names.push(&NameRow {
                group_id,
                ordinal,
                name,
                feature_count,
                folded: fold(name),
                feature_ids: carriers.get(&key::compared_name(name)).map_or(&[], Vec::as_slice),
            });
        }
        // A route that is called by its number is found by it, and by what it is called in the source's language. Such
        // a route has no name, so these are its only rows.
        if let Some(number) = &route.number {
            let every: Vec<i32> = source.segments.iter().map(|segment| segment.feature_id).collect();
            for (ordinal, written) in [number.clone(), format!("Rute {number}")].iter().enumerate() {
                self.names.push(&NameRow {
                    group_id,
                    ordinal,
                    name: written,
                    feature_count: every.len(),
                    folded: fold(written),
                    feature_ids: &every,
                });
            }
        }
        self.previews.push(&PreviewRow {
            group_id,
            lines: &picture.preview.lines,
            vertex_count: picture.preview.vertices,
            shown_runs: picture.preview.shown,
            run_count: picture.preview.runs,
            sections: &picture.parts,
        });
        if let Some(traversal) = &picture.traversal {
            self.traversals.push(&TraversalRow {
                group_id,
                feature_ids: &traversal.feature_ids,
                reversed: &traversal.reversed,
                closed: traversal.closed,
                point_count: traversal.points,
                line_bytes: traversal.line_bytes,
                within_limits: traversal.within_limits,
            });
        }
    }
}

/// Writes one batch, in the order its foreign keys need.
async fn write(generation: i64, batch: Batch) -> laravel::Result<()> {
    for rows in batch.evidence.take() {
        db::query!(
            "INSERT INTO route_evidence (generation_id, group_id, activity, graph, graph_by_entries, gap_m, remarks,
                    excluded)
             SELECT {generation}::bigint, r.*
               FROM jsonb_to_recordset({rows}::jsonb)
                 AS r (group_id int, activity text, graph text, graph_by_entries text, gap_m float8, remarks text[],
                       excluded text)"
        )
        .insert()
        .await?;
    }
    for rows in batch.summaries.take() {
        // A drawing travels as text: as part of the JSON it would come back with other spaces than it was measured with.
        db::query!(
            "INSERT INTO route_summaries (generation_id, group_id, activity, special_types, label, name, number,
                    name_count, grade_state, grade, shape, section_count, line_length_m, marking, crossing, crossing_m,
                    west, south, east, north, drawing)
             SELECT {generation}::bigint, r.group_id, r.activity, r.special_types, r.label, r.name, r.number,
                    r.name_count,
                    r.grade_state, r.grade, r.shape, r.section_count, r.line_length_m, r.marking, r.crossing,
                    r.crossing_m, r.west, r.south, r.east, r.north, r.drawing::json
               FROM jsonb_to_recordset({rows}::jsonb)
                 AS r (group_id int, activity text, special_types text[], label text, name text, number text,
                       name_count int,
                       grade_state text, grade text, shape text, section_count int, line_length_m float8,
                       marking text, crossing text, crossing_m float8, west float8, south float8, east float8,
                       north float8, drawing text)"
        )
        .insert()
        .await?;
    }
    for rows in batch.names.take() {
        db::query!(
            "INSERT INTO route_names (generation_id, group_id, ordinal, name, feature_count, folded, feature_ids)
             SELECT {generation}::bigint, r.*
               FROM jsonb_to_recordset({rows}::jsonb)
                 AS r (group_id int, ordinal int, name text, feature_count int, folded text, feature_ids int[])"
        )
        .insert()
        .await?;
    }
    for rows in batch.previews.take() {
        db::query!(
            "INSERT INTO route_previews
                    (generation_id, group_id, lines, vertex_count, shown_runs, run_count, sections, measurements)
             SELECT {generation}::bigint, r.group_id, r.lines::json, r.vertex_count, r.shown_runs, r.run_count,
                    r.sections, route_mapped_facts({generation}, r.group_id, s.activity, s.shape)
               FROM jsonb_to_recordset({rows}::jsonb)
                 AS r (group_id int, lines text, vertex_count int, shown_runs int, run_count int, sections jsonb)
               JOIN route_summaries s ON s.generation_id = {generation} AND s.group_id = r.group_id"
        )
        .insert()
        .await?;
    }
    for rows in batch.traversals.take() {
        db::query!(
            "INSERT INTO route_traversals (generation_id, group_id, feature_ids, reversed, closed, point_count,
                    line_bytes, within_limits)
             SELECT {generation}::bigint, r.*
               FROM jsonb_to_recordset({rows}::jsonb)
                 AS r (group_id int, feature_ids int[], reversed boolean[], closed boolean, point_count int,
                       line_bytes int, within_limits boolean)"
        )
        .insert()
        .await?;
    }

    Ok(())
}

impl Display for Derived {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        writeln!(out, "derived")?;
        writeln!(out, "  generation   {}", self.generation_id)?;
        writeln!(out, "  version      {}", self.version)?;
        writeln!(out, "  routes       {}", self.routes)?;
        writeln!(out, "  searchable   {}", self.searchable)?;
        writeln!(out, "  paths        {}", self.paths)?;
        if self.was_there {
            return write!(out, "  nothing to do: this version has derived it already");
        }
        writeln!(
            out,
            "  ground       at most {} points, {} steps and {} places for one route, {} not examined",
            self.effort.points, self.effort.steps, self.effort.places, self.unexamined
        )?;
        writeln!(
            out,
            "  pictures     at most {} measurements for one route",
            self.picture_work
        )?;
        writeln!(out, "  duration     {:.1} s", self.duration.as_secs_f64())?;
        match self.peak_memory {
            Some(bytes) => write!(out, "  peak memory  {:.0} MiB", bytes as f64 / f64::from(1 << 20)),
            None => write!(out, "  peak memory  unknown"),
        }
    }
}
