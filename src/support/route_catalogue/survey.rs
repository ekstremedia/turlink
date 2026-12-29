//! What an operator reads of a derived generation: [`Survey`], which counts, and [`Area`], which lists the routes
//! of one box for a person to judge.
//!
//! The survey follows the dry run's rule: no name, identifier or coordinate. The area **does** print names, public ids
//! and the ends of lines, because nobody can judge a trail by a count. It is made only when a box is asked for, and what it
//! prints is the provider's data, which never goes into Git.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{self, Display, Formatter};

use laravel::db::{self, FromRow, Json};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use turlink_core::distance_between;

use super::assemble::{Graph, Shape};
use super::closing::{ClosedRoute, Closer, closed_in_part, closes, without_ground};
use super::derive::DERIVATION_VERSION;
use super::describe::{Activity, Label, Remark};
use super::draw::Place;
use super::gml::Family;
use super::outings::{Outing, called, outings};
use super::projection::to_longitude_latitude;
use super::review::Lapse;
use super::search::{Follow, LineFacts, Marked, NoFollow};
use super::stage::failure;
use super::{Failure, Reason};

/// A point this near a line or its end is worth mentioning. It proves neither access nor membership.
const BESIDE_M: f64 = 50.0;

/// The most points beside the routes of an area, one counted for each route. The whole national file has fewer than
/// 20 000.
const AREA_POINTS: i64 = 200_000;

/// Counts in rows and columns, printed as they stand.
#[derive(Debug, Clone, Default)]
struct Table {
    title: &'static str,
    columns: Vec<&'static str>,
    rows: Vec<(String, Vec<i64>)>,
}

impl Table {
    fn new(title: &'static str, columns: Vec<&'static str>) -> Self {
        Self {
            title,
            columns,
            rows: Vec::new(),
        }
    }

    /// Adds to a cell. A new row goes last, and a column that is not there is nobody's.
    fn add(&mut self, row: &str, column: &str, count: i64) {
        let Some(column) = self.columns.iter().position(|name| *name == column) else {
            return;
        };
        let at = self.rows.iter().position(|(name, _)| name == row).unwrap_or_else(|| {
            self.rows.push((row.to_owned(), vec![0; self.columns.len()]));
            self.rows.len() - 1
        });
        self.rows[at].1[column] += count;
    }

    fn rows(mut self, names: &[&str]) -> Self {
        self.rows = names
            .iter()
            .map(|name| ((*name).to_owned(), vec![0; self.columns.len()]))
            .collect();

        self
    }
}

impl Display for Table {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        write!(out, "\n{:<26}", self.title)?;
        for column in &self.columns {
            write!(out, "{column:>12}")?;
        }
        writeln!(out)?;
        if self.rows.is_empty() {
            writeln!(out, "  none")?;
        }
        for (row, cells) in &self.rows {
            write!(out, "  {row:<24}")?;
            for cell in cells {
                write!(out, "{cell:>12}")?;
            }
            writeln!(out)?;
        }

        Ok(())
    }
}

/// The counts of a derived generation, from the source to what may be shown.
#[derive(Debug, Clone)]
pub struct Survey {
    generation: GenerationRow,
    tables: Vec<Table>,
    /// What each suspension closes of the generation.
    closed: BTreeMap<Closer, Vec<ClosedRoute>>,
    /// Those of which no ground is kept, for all their versions ([`without_ground`]).
    groundless: Vec<Uuid>,
}

#[derive(Debug, Clone, FromRow)]
struct GenerationRow {
    id: i64,
    sha256: String,
    parser_version: i32,
    rejected_count: i32,
}

/// One cell of a table: how many of `item` there are in the column `place`.
#[derive(FromRow)]
struct Cell {
    item: String,
    place: String,
    count: i64,
}

/// Counts a derived generation, with what may be followed at that moment.
pub async fn survey(generation: i64, moment: Timestamp) -> Result<Survey, Failure> {
    let outings = outings(generation, moment).await?;
    let row =
        db::query!("SELECT id, sha256, parser_version, rejected_count FROM route_generations WHERE id = {generation}")
            .select_as::<GenerationRow>()
            .await
            .map_err(failure)?
            .pop()
            .ok_or(Reason::GenerationMissing)?;

    Ok(Survey {
        generation: row,
        tables: tables(generation, &outings).await.map_err(failure)?,
        closed: closes(generation).await.map_err(failure)?,
        groundless: without_ground().await.map_err(failure)?,
    })
}

/// How each route of the generation can be followed at this moment, by its number, with its activity: by an outing of
/// it, or as the source marks it.
async fn follows(generation: i64, outings: &[Outing]) -> laravel::Result<BTreeMap<i32, (String, Follow)>> {
    #[derive(FromRow)]
    struct Row {
        group_id: i32,
        activity: String,
        shape: String,
        crossing: Option<String>,
        length_m: Option<f64>,
        within_limits: Option<bool>,
        line_facts: Json<LineFacts>,
    }

    let closed = closed_in_part(generation).await?;
    let reviewed: BTreeSet<i32> = outings
        .iter()
        .filter(|outing| outing.eligibility.is_ok())
        .filter_map(|outing| outing.group_id)
        .collect();
    let routes = db::query!(
        "SELECT s.group_id, s.activity, s.shape, s.crossing, s.line_length_m AS length_m, t.within_limits,
                CASE WHEN p.measurements -> 'line_m' IS NOT NULL THEN p.measurements
                     ELSE route_mapped_facts(s.generation_id, s.group_id, s.activity, s.shape) END AS line_facts
           FROM route_summaries s
           LEFT JOIN route_traversals t USING (generation_id, group_id)
           LEFT JOIN route_previews p USING (generation_id, group_id)
          WHERE s.generation_id = {generation}"
    )
    .select_as::<Row>()
    .await?;

    Ok(routes
        .into_iter()
        .map(|route| {
            let marked = Marked {
                crossing: route.crossing.as_deref(),
                shape: &route.shape,
                within_limits: route.within_limits,
                length_m: route.length_m,
                lines: route.line_facts.0,
                is_closed: closed.contains_key(&route.group_id),
            };
            let follow = match reviewed.contains(&route.group_id) {
                true => Follow::Line,
                false => Follow::of_route(false, &marked),
            };

            (route.group_id, (route.activity, follow))
        })
        .collect())
}

async fn tables(generation: i64, outings: &[Outing]) -> laravel::Result<Vec<Table>> {
    let families = || Family::ALL.map(Family::name).to_vec();
    let activities = || Activity::ALL.map(Activity::code).to_vec();

    let mut source = Table::new("source, by family", families()).rows(&[
        "segments",
        "on no route",
        "entries",
        "in no route",
        "repeating a route",
        "routes",
    ]);
    let cells = db::query!(
        "SELECT c.item, f.family::text AS place, sum(c.count)::bigint AS count
           FROM (SELECT f.id, f.family,
                        (SELECT count(*) FROM route_memberships m
                          WHERE m.generation_id = f.generation_id AND m.feature_id = f.id) AS entries,
                        (SELECT count(*) FROM route_memberships m
                          WHERE m.generation_id = f.generation_id AND m.feature_id = f.id
                            AND m.group_id IS NULL) AS loose,
                        (SELECT count(*) FROM route_edges e
                          WHERE e.generation_id = f.generation_id AND e.feature_id = f.id) AS routes
                   FROM route_features f WHERE f.generation_id = {generation}) f
          CROSS JOIN LATERAL (VALUES ('segments', 1), ('on no route', (f.routes = 0)::int), ('entries', f.entries),
                        ('in no route', f.loose), ('repeating a route', f.entries - f.loose - f.routes))
                     AS c (item, count)
          GROUP BY c.item, f.family
         UNION ALL
         SELECT 'routes', family::text, count(*) FROM route_groups WHERE generation_id = {generation} GROUP BY family"
    )
    .select_as::<Cell>()
    .await?;
    fill(&mut source, cells);

    let mut tables = vec![source];
    for (title, counted_twice) in [
        ("graph, an edge per entry", true),
        ("graph, an edge per segment", false),
    ] {
        // A route without a name is counted as that, whatever its graph.
        let mut table = Table::new(title, families()).rows(&[
            "no name",
            Graph::Disconnected.code(),
            Graph::Branched.code(),
            Graph::Loop.code(),
            Graph::Chain.code(),
        ]);
        let cells = db::query!(
            "SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM route_memberships m
                                           WHERE m.generation_id = g.generation_id AND m.group_id = g.id
                                             AND btrim(m.name) <> '') THEN 'no name'
                         WHEN {counted_twice} THEN e.graph_by_entries ELSE e.graph END AS item,
                    g.family::text AS place, count(*) AS count
               FROM route_evidence e JOIN route_groups g ON g.generation_id = e.generation_id AND g.id = e.group_id
              WHERE e.generation_id = {generation}
              GROUP BY 1, 2"
        )
        .select_as::<Cell>()
        .await?;
        fill(&mut table, cells);
        tables.push(table);
    }

    let reviewed: BTreeSet<i32> = outings.iter().filter_map(|outing| outing.group_id).collect();
    let reviewed = serde_json::to_string(&reviewed)?;
    let mut funnel = Table::new("from source to shown", activities()).rows(&[
        "segments",
        "entries",
        "routes",
        "left out: no line",
        "searchable",
        "paths",
        "boat crossings",
        "with a reviewed outing",
        "followable",
        "followable as lines",
        "preview only",
        "  over limit",
        "  by boat",
        "  suspended or too short",
    ]);
    let cells = db::query!(
        "SELECT 'segments' AS item, activity AS place, count(DISTINCT d.feature_id) AS count
           FROM route_evidence e JOIN route_edges d USING (generation_id, group_id)
          WHERE e.generation_id = {generation} GROUP BY activity
         UNION ALL
         SELECT 'entries', activity, count(*)
           FROM route_evidence e JOIN route_memberships m USING (generation_id, group_id)
          WHERE e.generation_id = {generation} GROUP BY activity
         UNION ALL
         SELECT 'routes', activity, count(*) FROM route_evidence WHERE generation_id = {generation} GROUP BY activity
         UNION ALL
         SELECT 'left out: no line', activity, count(*)
           FROM route_evidence WHERE generation_id = {generation} AND excluded = 'no_line' GROUP BY activity
         UNION ALL
         SELECT CASE WHEN label = 'unnamed' THEN 'paths' WHEN crossing = 'all' THEN 'boat crossings'
                     ELSE 'searchable' END, activity, count(*)
           FROM route_summaries WHERE generation_id = {generation} GROUP BY 1, 2
         UNION ALL
         SELECT 'with a reviewed outing', activity, count(*) FROM route_summaries
          WHERE generation_id = {generation} AND group_id IN (SELECT jsonb_array_elements({reviewed}::jsonb)::int)
          GROUP BY activity"
    )
    .select_as::<Cell>()
    .await?;
    fill(&mut funnel, cells);
    // What cannot be followed is only looked at, and is told by why.
    for (activity, follow) in follows(generation, outings).await?.values() {
        let rows = match follow {
            Follow::Line => &["followable"][..],
            Follow::Lines(_) => &["followable as lines"],
            Follow::No(NoFollow::Boat) => &["preview only", "  by boat"],
            Follow::No(reason) if *reason == NoFollow::TooLong || NoFollow::NO_ONE_LINE.contains(reason) => {
                &["preview only", "  over limit"]
            }
            Follow::No(_) => &["preview only", "  suspended or too short"],
        };
        for row in rows {
            funnel.add(row, activity, 1);
        }
    }
    tables.push(funnel);

    let mut states = Table::new("reviewed outings", activities()).rows(&["followable"]);
    for outing in outings {
        let state = outing.eligibility.map_or_else(Lapse::code, |()| "followable");
        states.add(state, &outing.activity, 1);
    }
    tables.push(states);

    let mut shapes = Table::new("shape", activities()).rows(
        &[
            Shape::Line,
            Shape::Loop,
            Shape::Network,
            Shape::Sections,
            Shape::Unclear,
        ]
        .map(Shape::code),
    );
    let mut labels = Table::new("label", activities()).rows(&Label::ALL.map(Label::code));
    let mut grades = Table::new("grade", activities()).rows(&[
        "easy",
        "medium",
        "demanding",
        "expert",
        "ungraded",
        "unknown",
        "partial",
        "mixed",
        "not_understood",
    ]);
    for (table, column) in [(&mut shapes, 0), (&mut labels, 1), (&mut grades, 2)] {
        let cells = db::query!(
            "SELECT (ARRAY[shape, label, coalesce(grade, grade_state)])[{column} + 1] AS item, activity AS place,
                    count(*) AS count
               FROM route_summaries WHERE generation_id = {generation} GROUP BY 1, 2"
        )
        .select_as::<Cell>()
        .await?;
        fill(table, cells);
    }
    tables.extend([shapes, labels, grades]);

    let mut types = Table::new("special type", activities());
    let cells = db::query!(
        "SELECT t AS item, activity AS place, count(*) AS count
           FROM route_summaries, unnest(special_types) t WHERE generation_id = {generation}
          GROUP BY 1, 2 ORDER BY 1, 2"
    )
    .select_as::<Cell>()
    .await?;
    fill(&mut types, cells);
    let mut remarks = Table::new("worth a look", activities());
    let cells = db::query!(
        "SELECT r AS item, activity AS place, count(*) AS count
           FROM route_evidence, unnest(remarks) r WHERE generation_id = {generation}
          GROUP BY 1, 2 ORDER BY 1, 2"
    )
    .select_as::<Cell>()
    .await?;
    fill(&mut remarks, cells);
    tables.extend([types, remarks]);

    let mut sizes = Table::new("sizes", vec!["median", "95 %", "largest"]);
    let cells = db::query!(
        "SELECT s.item, q.place, coalesce(q.count, 0)::bigint AS count
           FROM (SELECT 1 AS nth, 'drawing, bytes' AS item,
                        percentile_disc(ARRAY[0.5, 0.95, 1]) WITHIN GROUP (ORDER BY octet_length(drawing::text)) AS of
                   FROM route_summaries WHERE generation_id = {generation}
                 UNION ALL
                 SELECT 2, 'preview, bytes',
                        percentile_disc(ARRAY[0.5, 0.95, 1]) WITHIN GROUP (ORDER BY octet_length(lines::text))
                   FROM route_previews WHERE generation_id = {generation}
                 UNION ALL
                 SELECT 3, 'preview, vertices',
                        percentile_disc(ARRAY[0.5, 0.95, 1]) WITHIN GROUP (ORDER BY vertex_count)
                   FROM route_previews WHERE generation_id = {generation}
                 UNION ALL
                 SELECT 4, 'whole line, points',
                        percentile_disc(ARRAY[0.5, 0.95, 1]) WITHIN GROUP (ORDER BY point_count)
                   FROM route_traversals WHERE generation_id = {generation}
                 UNION ALL
                 SELECT 5, 'whole line, bytes',
                        percentile_disc(ARRAY[0.5, 0.95, 1]) WITHIN GROUP (ORDER BY line_bytes)
                   FROM route_traversals WHERE generation_id = {generation}) s
          CROSS JOIN LATERAL (VALUES ('median', s.of[1]), ('95 %', s.of[2]), ('largest', s.of[3])) AS q (place, count)
          ORDER BY s.nth"
    )
    .select_as::<Cell>()
    .await?;
    fill(&mut sizes, cells);
    tables.push(sizes);

    Ok(tables)
}

/// A family is counted by its number, and shown by its name.
fn fill(table: &mut Table, cells: Vec<Cell>) {
    for cell in cells {
        let family = cell
            .place
            .parse::<usize>()
            .ok()
            .and_then(|number| Family::ALL.get(number));
        let column = family.map_or(cell.place.as_str(), |family| family.name());
        table.add(&cell.item, column, cell.count);
    }
}

impl Display for Survey {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        writeln!(out, "Turrutebasen, derived. Nothing is published.\n")?;
        writeln!(out, "  generation   {}", self.generation.id)?;
        writeln!(out, "  sha256       {}", self.generation.sha256)?;
        writeln!(out, "  parser       {}", self.generation.parser_version)?;
        writeln!(out, "  derivation   {DERIVATION_VERSION}")?;
        writeln!(out, "  rejected     {}", self.generation.rejected_count)?;

        self.tables.iter().try_for_each(|table| write!(out, "{table}"))?;
        if !self.closed.is_empty() || !self.groundless.is_empty() {
            writeln!(out, "\nclosed by a suspension")?;
        }
        for outing in &self.groundless {
            writeln!(
                out,
                "  outing {outing}: no ground is kept of a version of it, so not all it went over is closed"
            )?;
        }
        for (closer, routes) in &self.closed {
            let counted = if routes.len() == 1 { "route" } else { "routes" };
            writeln!(out, "  {closer}: {} {counted}", routes.len())?;
            for closed in routes {
                let name = closed.name.as_deref().map(printable);
                let number = closed.number.as_deref().map(printable);
                writeln!(
                    out,
                    "    route {} {}",
                    closed.route,
                    called(name.as_deref(), number.as_deref())
                )?;
            }
        }

        Ok(())
    }
}

/// A box in degrees: `west,south,east,north`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    pub west: f64,
    pub south: f64,
    pub east: f64,
    pub north: f64,
}

impl std::str::FromStr for Bounds {
    type Err = &'static str;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let numbers: Option<Vec<f64>> = text.split(',').map(|number| number.trim().parse().ok()).collect();

        match numbers.as_deref() {
            Some(&[west, south, east, north])
                if west < east
                    && south < north
                    && west >= -180.0
                    && south >= -90.0
                    && east <= 180.0
                    && north <= 90.0 =>
            {
                Ok(Self {
                    west,
                    south,
                    east,
                    north,
                })
            }
            _ => Err("expected west,south,east,north in degrees"),
        }
    }
}

impl Bounds {
    fn holds(&self, [longitude, latitude]: Place) -> bool {
        (self.west..=self.east).contains(&longitude) && (self.south..=self.north).contains(&latitude)
    }
}

/// The routes with a line in a box.
#[derive(Debug, Clone)]
pub struct Area {
    pub bounds: Bounds,
    pub routes: Vec<AreaRoute>,
    /// How each route can be followed, in the area or not ([`follows`]).
    follows: BTreeMap<i32, (String, Follow)>,
}

/// One route of an area, with what the source has near it.
#[derive(Debug, Clone)]
pub struct AreaRoute {
    summary: AreaRow,
    /// The two ends of a route that is one line. **Neither is called a start**: the source has no such word.
    ends: Vec<End>,
    /// How many of each kind of point lie beside it.
    beside: BTreeMap<&'static str, usize>,
}

#[derive(Debug, Clone)]
struct End {
    place: Place,
    is_inside: bool,
    /// The points within [`BESIDE_M`] of it, nearest first, in metres.
    near: Vec<(&'static str, f64)>,
}

#[derive(Debug, Clone, FromRow)]
struct AreaRow {
    group_id: i32,
    public_id: Uuid,
    activity: String,
    special_types: Json<Vec<String>>,
    label: String,
    /// What it is called by when it has no name (the label `numbered`).
    number: Option<String>,
    names: Json<Vec<String>>,
    grade_state: String,
    grade: Option<String>,
    marking: Option<String>,
    crossing: Option<String>,
    over_ice: bool,
    shape: String,
    section_count: i32,
    line_length_m: Option<f64>,
    gap_m: Option<f64>,
    remarks: Json<Vec<String>>,
}

#[derive(FromRow)]
struct PointRow {
    group_id: i32,
    facility: Option<String>,
    longitude: f64,
    latitude: f64,
}

/// An end of a line, in the projection of the source.
#[derive(FromRow)]
struct EndRow {
    group_id: i32,
    easting: f64,
    northing: f64,
}

/// Lists what a derived generation has in a box, with what may be followed at that moment.
pub async fn area(generation: i64, bounds: Bounds, moment: Timestamp) -> Result<Area, Failure> {
    let follows = follows(generation, &outings(generation, moment).await?)
        .await
        .map_err(failure)?;

    area_routes(generation, bounds)
        .await
        .map(|routes| Area {
            bounds,
            routes,
            follows,
        })
        .map_err(failure)
}

async fn area_routes(generation: i64, bounds: Bounds) -> laravel::Result<Vec<AreaRoute>> {
    let Bounds {
        west,
        south,
        east,
        north,
    } = bounds;
    let summaries = db::query!(
        "SELECT s.group_id, i.public_id, s.activity, to_jsonb(s.special_types) AS special_types, s.label, s.number,
                -- A numbered route has rows to be found by, and no name.
                to_jsonb(ARRAY(SELECT n.name FROM route_names n
                                WHERE n.generation_id = s.generation_id AND n.group_id = s.group_id
                                  AND s.label <> 'numbered'
                                ORDER BY n.ordinal)) AS names,
                s.grade_state, s.grade, s.marking, s.crossing,
                s.activity = 'skiing' AND EXISTS (
                    SELECT 1 FROM route_edges w
                      JOIN route_features f ON f.generation_id = w.generation_id AND f.id = w.feature_id
                     WHERE w.generation_id = s.generation_id AND w.group_id = s.group_id
                       AND btrim(f.follows) = 'VV') AS over_ice,
                s.shape, s.section_count, s.line_length_m, e.gap_m, to_jsonb(e.remarks) AS remarks
           FROM route_summaries s
           JOIN route_evidence e USING (generation_id, group_id)
           JOIN route_groups g ON g.generation_id = s.generation_id AND g.id = s.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE s.generation_id = {generation}
            AND s.group_id IN (SELECT d.group_id
                                 FROM route_parts p
                                 JOIN route_edges d ON d.generation_id = p.generation_id AND d.feature_id = p.feature_id
                                WHERE p.generation_id = {generation}
                                  AND ST_Intersects(p.line, ST_MakeEnvelope({west}, {south}, {east}, {north}, 4326)))
          ORDER BY s.activity, names, i.public_id"
    )
    .select_as::<AreaRow>()
    .await?;

    let groups = serde_json::to_string(&summaries.iter().map(|row| row.group_id).collect::<Vec<_>>())?;
    let mut points: BTreeMap<i32, Vec<(&'static str, Place)>> = BTreeMap::new();
    // By the index on the parts first, in degrees and generously, and then in metres. A point is there once for each route
    // it is beside, and nothing in the source bounds that.
    let one_too_many = AREA_POINTS + 1;
    let rows = db::query!(
        "SELECT DISTINCT d.group_id, p.id, p.facility, ST_X(p.position) AS longitude, ST_Y(p.position) AS latitude
           FROM route_points p
           JOIN route_parts l ON l.generation_id = p.generation_id AND l.line && ST_Expand(p.position, 0.003)
           JOIN route_features f ON f.generation_id = l.generation_id AND f.id = l.feature_id
           JOIN route_edges d ON d.generation_id = f.generation_id AND d.feature_id = f.id
          WHERE p.generation_id = {generation} AND d.group_id IN (SELECT jsonb_array_elements({groups}::jsonb)::int)
            AND ST_DWithin(f.line_source, p.position_source, {BESIDE_M})
          LIMIT {one_too_many}"
    )
    .select_as::<PointRow>()
    .await?;
    if rows.len() as i64 == one_too_many {
        return Err(Failure::from(Reason::TooManyPoints).into());
    }
    for row in rows {
        points
            .entry(row.group_id)
            .or_default()
            .push((facility(row.facility.as_deref()), [row.longitude, row.latitude]));
    }

    // The two ends of each that is one line, and not the line: it can be any length.
    let rows = db::query!(
        "SELECT t.group_id, ST_X(e.position) AS easting, ST_Y(e.position) AS northing
           FROM route_traversals t
          CROSS JOIN LATERAL (VALUES (0, t.feature_ids[1], t.reversed[1]),
                                     (1, t.feature_ids[cardinality(t.feature_ids)],
                                         NOT t.reversed[cardinality(t.reversed)])) AS s (nth, feature_id, is_last)
           JOIN route_features f ON f.generation_id = t.generation_id AND f.id = s.feature_id
          CROSS JOIN LATERAL (SELECT CASE WHEN s.is_last THEN ST_EndPoint(f.line_source)
                                          ELSE ST_StartPoint(f.line_source) END AS position) AS e
          WHERE t.generation_id = {generation} AND NOT t.closed
            AND t.group_id IN (SELECT jsonb_array_elements({groups}::jsonb)::int)
          ORDER BY t.group_id, s.nth"
    )
    .select_as::<EndRow>()
    .await?;
    let mut ends: BTreeMap<i32, Vec<Place>> = BTreeMap::new();
    for row in rows {
        ends.entry(row.group_id)
            .or_default()
            .push(to_longitude_latitude([row.easting, row.northing]));
    }

    let mut routes = Vec::with_capacity(summaries.len());
    for summary in summaries {
        let points = points.remove(&summary.group_id).unwrap_or_default();
        let ends = ends
            .remove(&summary.group_id)
            .unwrap_or_default()
            .into_iter()
            .map(|place| End::of(place, &points, bounds))
            .collect();
        let mut beside = BTreeMap::new();
        for (facility, _) in points {
            *beside.entry(facility).or_default() += 1;
        }
        routes.push(AreaRoute { summary, ends, beside });
    }

    Ok(routes)
}

impl End {
    fn of(place: Place, points: &[(&'static str, Place)], bounds: Bounds) -> Self {
        let mut near: Vec<(&'static str, f64)> = points
            .iter()
            .map(|(facility, point)| (*facility, distance_between((place[1], place[0]), (point[1], point[0]))))
            .filter(|(_, metres)| *metres <= BESIDE_M)
            .collect();
        near.sort_by(|a, b| a.1.total_cmp(&b.1));

        Self {
            place,
            is_inside: bounds.holds(place),
            near,
        }
    }
}

/// `FriluftslivTilrettelegging`, the kinds of a `RuteInfoPunkt`.
fn facility(code: Option<&str>) -> &'static str {
    match code.map(str::trim) {
        Some("4") => "bench",
        Some("5") => "bridge",
        Some("6") => "jetty",
        Some("7") => "fireplace",
        Some("8") => "boat ramp",
        Some("12") => "cabin",
        Some("13") => "information board",
        Some("14") => "kiosk",
        Some("18") => "ground work",
        Some("22") => "parking",
        Some("28") => "ski lift",
        Some("30") => "diving board",
        Some("32") => "tent site",
        Some("35") => "toilet",
        Some("38") => "bathing ramp",
        Some("41") => "bathing place",
        Some("42") => "staffed cabin",
        Some("43") => "self-service cabin",
        Some("44") => "unstaffed cabin",
        Some("45") => "shelter",
        Some("46") => "viewpoint",
        Some("50") => "sight",
        Some("51") => "cultural heritage",
        Some("52") => "exercise post",
        _ => "other",
    }
}

impl Area {
    /// What the area comes to, without a name: how many routes, and what there is to say of where they begin.
    fn counts(&self) -> Table {
        let mut table = Table::new("the area in counts", Activity::ALL.map(Activity::code).to_vec()).rows(&[
            "routes",
            "one line",
            "  with an end inside",
            "  end inside by parking",
            "loop",
            "  passing parking",
            "no one way through",
            "followable",
            "followable as lines",
        ]);
        for route in &self.routes {
            let activity = &route.summary.activity;
            let inside = || route.ends.iter().filter(|end| end.is_inside);
            let parking = |end: &&End| end.near.iter().any(|(facility, _)| *facility == "parking");
            let is = |shape: Shape| route.summary.shape == shape.code();
            let is_line = is(Shape::Line);
            let follow = self.follows.get(&route.summary.group_id).map(|(_, follow)| *follow);

            for (row, applies) in [
                ("routes", true),
                ("one line", is_line),
                ("  with an end inside", inside().count() > 0),
                ("  end inside by parking", inside().any(|end| parking(&end))),
                ("loop", is(Shape::Loop)),
                (
                    "  passing parking",
                    is(Shape::Loop) && route.beside.contains_key("parking"),
                ),
                ("no one way through", !is_line && !is(Shape::Loop)),
                ("followable", follow.is_some_and(Follow::is_line)),
                ("followable as lines", follow.is_some_and(Follow::is_lines)),
            ] {
                table.add(row, activity, i64::from(applies));
            }
        }

        table
    }
}

impl Display for Area {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let Bounds {
            west,
            south,
            east,
            north,
        } = self.bounds;
        writeln!(
            out,
            "routes with a line in {west},{south},{east},{north}: {}",
            self.routes.len()
        )?;
        writeln!(
            out,
            "The source has no field for a start, and a point beside a line proves no access. Provider data: keep it out of Git."
        )?;
        write!(out, "{}", self.counts())?;

        self.routes.iter().try_for_each(|route| write!(out, "\n{route}"))
    }
}

impl Display for AreaRoute {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let route = &self.summary;
        let names: Vec<String> = route.names.0.iter().map(|name| printable(name)).collect();

        write!(out, "{}  ", route.activity)?;
        match (names.is_empty(), &route.number) {
            // As `routes:find` tells it.
            (true, Some(number)) => write!(out, "none, called by its number \"{}\"", printable(number))?,
            (true, None) => write!(out, "({})", route.label)?,
            (false, _) => write!(out, "{}", names.join(" / "))?,
        }
        if !names.is_empty()
            && route
                .remarks
                .0
                .iter()
                .any(|remark| remark == Remark::NamePartial.code())
        {
            write!(out, " (on some of its segments)")?;
        }
        writeln!(out, "  {}", route.public_id)?;

        write!(out, "  {}", route.shape)?;
        if route.section_count > 1 {
            write!(out, " of {}", route.section_count)?;
        }
        if let Some(metres) = route.line_length_m {
            write!(out, ", {metres:.0} m along the line")?;
        }
        match (route.grade_state.as_str(), &route.grade) {
            ("mixed", Some(grade)) => write!(out, ", grade {grade}, the hardest of several")?,
            ("partial", Some(grade)) => write!(out, ", grade {grade} at least, parts not graded")?,
            (_, Some(grade)) => write!(out, ", grade {grade}")?,
            (state, None) => write!(out, ", grade {state}")?,
        }
        if !route.special_types.0.is_empty() {
            write!(out, ", {}", route.special_types.0.join(" and "))?;
        }
        writeln!(out)?;
        let told: Vec<&str> = [
            route.marking.as_deref().map(|marking| match marking {
                "unmarked" => "not marked",
                _ => "partly marked",
            }),
            route.crossing.as_deref().map(|crossing| match crossing {
                "all" => "a boat crossing, no walk",
                _ => "by boat in part",
            }),
            route.over_ice.then_some("over water or ice"),
        ]
        .into_iter()
        .flatten()
        .collect();
        if !told.is_empty() {
            writeln!(out, "  told as  {}", told.join(", "))?;
        }

        for end in &self.ends {
            let [longitude, latitude] = end.place;
            let place = if end.is_inside { "inside" } else { "outside" };
            write!(out, "  end {place}  {latitude:.5}, {longitude:.5}")?;
            for (facility, metres) in &end.near {
                write!(out, "  {facility} {metres:.0} m")?;
            }
            writeln!(out)?;
        }
        if !self.beside.is_empty() {
            let beside: Vec<String> = self
                .beside
                .iter()
                .map(|(facility, count)| format!("{facility} {count}"))
                .collect();
            writeln!(out, "  beside it  {}", beside.join(", "))?;
        }
        if let Some(gap) = route.gap_m {
            // 0.00 would read as joined, and it is not.
            let gap = match gap < 0.01 {
                true => "under 1 cm".to_owned(),
                false => format!("{gap:.2} m"),
            };
            writeln!(out, "  loose end {gap} from something it is not joined to")?;
        }
        if !route.remarks.0.is_empty() {
            writeln!(out, "  look at  {}", route.remarks.0.join(", "))?;
        }

        Ok(())
    }
}

/// A name from the file, without what a terminal would act on.
fn printable(name: &str) -> String {
    name.chars()
        .map(|letter| if letter.is_control() { '\u{fffd}' } else { letter })
        .collect()
}
