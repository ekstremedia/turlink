//! The public search of the route catalogue (`POST /api/routes/search`, docs/app-api.md "The route catalogue";
//! `support::route_catalogue::{search, fold}`).
//!
//! **The order is checked against an oracle written here apart from the statement**: small catalogues are made up
//! row by row, every result is worked out with geometry written here, and the answer must be the same across its
//! pages. Names are also taken the whole way, from a made-up source file through staging and derivation. Everything
//! is made up; no request leaves the machine.

#[path = "support/trails.rs"]
#[allow(dead_code)]
mod trails;

#[path = "../database/migrations/2026_12_27_091000_backfill_the_lines_of_routes.rs"]
mod backfill_lines;
#[path = "../database/migrations/2026_12_29_201000_backfill_the_lines_of_marked_routes.rs"]
mod backfill_marked_routes;
#[path = "../database/migrations/2026_12_26_181000_backfill_route_preview_measurements.rs"]
mod backfill_measurements;
#[path = "../database/migrations/2026_12_23_160000_add_outing_closed_ground.rs"]
mod closed_ground;
#[path = "../database/migrations/2026_12_23_170000_close_the_same_line.rs"]
mod same_line;

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Display;
use std::fs;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::time::Duration;

use app::http::handlers::api::route_searches::or_too_broad;
use app::models::{ApiToken, Trip, User};
use app::support::route_catalogue::derive::{DERIVATION_VERSION, derive};
use app::support::route_catalogue::draw::{Ceilings, Extent, pictures};
use app::support::route_catalogue::gates::Gates;
use app::support::route_catalogue::outings::{check, lift, settle, store, suspend};
use app::support::route_catalogue::projection::to_longitude_latitude;
use app::support::route_catalogue::publish::{self, Verdict};
use app::support::route_catalogue::review::{DirectedSegment, Direction, Document, Finish, Spot};
use app::support::route_catalogue::search::{Area, Bounds, Outcome, Position, Search, ran_out_of_time, search};
use app::support::route_catalogue::stage::{PARSER_VERSION, stage};
use app::support::route_catalogue::switches::{self, Switch};
use app::support::route_catalogue::{Failure, Limits, SOURCE, Source, describe::Activity};
use laravel::Application;
use laravel::db;
use laravel::model::create;
use laravel::str::Uuid;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::time::{Timestamp, ToSpan};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use trails::{CYCLE, FOOT, NAMESPACE, OTHER, SKI, Trail, on, walk, zipped};

const URI: &str = "/api/routes/search";
/// The most results one page may be asked for.
const MOST_ROWS: u64 = 1_000;
/// The most bytes of an answer.
const MOST_BYTES: usize = 1 << 20;
const DEGREE_M: f64 = 111_195.08;

// ---------------------------------------------------------------------------------------------
// Made-up catalogues, row by row
// ---------------------------------------------------------------------------------------------

type Point = [f64; 2];

/// A segment: its parts, each a line.
type Segment = Vec<Vec<Point>>;

#[derive(Clone)]
struct Name {
    written: String,
    /// How it is compared, **written out here by hand** and not asked of the program.
    folded: String,
    /// The route's segments that carry it, by their place.
    segments: Vec<usize>,
}

#[derive(Clone)]
struct Route {
    activity: &'static str,
    /// One at most: a route is told apart by its name.
    names: Vec<Name>,
    /// Its number is made up, so without a name it is a path omitted by the default search.
    made_up: bool,
    segments: Vec<Segment>,
    /// How it is graded, as a catalogue holds it: the state, and the grade when there is one.
    grade: (&'static str, Option<&'static str>),
    special_types: &'static [&'static str],
}

impl Route {
    fn walking(line: &[Point]) -> Self {
        Self {
            activity: "walking",
            names: Vec::new(),
            made_up: false,
            segments: vec![vec![line.to_vec()]],
            grade: ("ungraded", None),
            special_types: &[],
        }
    }

    fn graded(mut self, state: &'static str, grade: Option<&'static str>) -> Self {
        self.grade = (state, grade);

        self
    }

    fn special(mut self, types: &'static [&'static str]) -> Self {
        self.special_types = types;

        self
    }

    fn named(mut self, written: &str, folded: &str) -> Self {
        let segments = (0..self.segments.len()).collect();
        self.names.push(Name {
            written: written.to_owned(),
            folded: folded.to_owned(),
            segments,
        });

        self
    }

    fn and(mut self, line: &[Point]) -> Self {
        self.segments.push(vec![line.to_vec()]);

        self
    }

    fn label(&self) -> &'static str {
        match self.names.is_empty() {
            false => "named",
            true if self.made_up => "unnamed",
            true => "numbered",
        }
    }

    /// What it is found by, at this place in its world: its names, or of a numbered route its number, alone and after
    /// the source's word for a route.
    fn searched(&self, at: usize) -> Vec<Name> {
        if self.label() != "numbered" {
            return self.names.clone();
        }
        let number = number_of(at);

        [
            (number.clone(), number.clone()),
            (format!("Rute {number}"), format!("rute {number}")),
        ]
        .into_iter()
        .map(|(written, folded)| Name {
            written,
            folded,
            segments: (0..self.segments.len()).collect(),
        })
        .collect()
    }
}

/// The number that the route at this place of its world has when it is called by one.
fn number_of(at: usize) -> String {
    format!("{}a", at + 1)
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum State {
    Followable,
    Expired,
    Suspended,
    /// The route has changed since the review.
    Changed,
    /// Published before it was judged against this generation.
    NotJudged,
    /// Suspended and changed: nothing of it is shown.
    SuspendedAndChanged,
}

#[derive(Clone)]
struct Outing {
    route: usize,
    segments: Vec<usize>,
    activity: &'static str,
    start: Point,
    state: State,
    /// How it ends, as a review says it.
    finish: &'static str,
    /// The segments of the way that are gone from their last point to their first, by their place in the route.
    backwards: &'static [usize],
    /// What its review says otherwise than every review here does, as a JSON object.
    says: &'static str,
    /// The metres of its way that are by boat, where any are.
    by_boat_m: Option<f64>,
}

impl Outing {
    /// The way out, in the order it is gone.
    fn way(&self, route: &Route) -> Vec<Point> {
        let mut way: Vec<Point> = Vec::new();
        for &at in &self.segments {
            let mut line = route.segments[at][0].clone();
            if self.backwards.contains(&at) {
                line.reverse();
            }
            let joined = usize::from(way.last() == line.first());
            way.extend_from_slice(&line[joined..]);
        }

        way
    }
}

/// Words a review and the catalogue hold that no answer may.
const SECRETS: [&str; 8] = [
    "Hemmelig Tilsynsperson",
    "hemmelig-bevis",
    "hemmelig-adkomst",
    "hemmelig-notat",
    "Hemmelig Forvalter",
    "hemmelig-nummer",
    "urn:made:up",
    "hemmelig-sak",
];

#[derive(Clone, Default)]
struct World {
    routes: Vec<Route>,
    outings: Vec<Outing>,
}

/// What a world came to in the database.
struct Published {
    generation: i64,
    sequence: i64,
    routes: Vec<Uuid>,
    outings: Vec<Uuid>,
    reviews: Vec<i64>,
}

fn length_m(line: &[Point]) -> f64 {
    line.windows(2)
        .map(|step| turlink_core::distance_between((step[0][1], step[0][0]), (step[1][1], step[1][0])))
        .sum()
}

/// A line as derivation measures it: one that ends where it began is closed.
fn extent(line: &[Point]) -> Extent {
    Extent::of(line.iter().copied(), line.len() > 2 && line.first() == line.last())
}

fn line_string(line: &[Point]) -> String {
    json!({ "type": "LineString", "coordinates": line }).to_string()
}

fn bounds(route: &Route, segments: &[usize]) -> [f64; 4] {
    let points = segments.iter().flat_map(|&at| route.segments[at].iter().flatten());

    points.fold([180.0, 90.0, -180.0, -90.0], |[west, south, east, north], &[x, y]| {
        [west.min(x), south.min(y), east.max(x), north.max(y)]
    })
}

async fn one_id(query: &str) -> i64 {
    db::transaction(async |tx| tx.query(db::AssertSqlSafe(query.to_owned())).scalar::<i64>().await)
        .await
        .expect("a query")
        .expect("a row")
}

impl World {
    async fn publish(&self) -> Published {
        let (source, attribution, licence) = (SOURCE, "© Kartverket", "https://example.test/licence");
        let sha256 = Uuid::new_v4().to_string();
        let generation = db::query!(
            "INSERT INTO route_generations (source, sha256, parser_version, attribution, licence_url, source_url)
             VALUES ({source}, {sha256}, {PARSER_VERSION}, {attribution}, {licence}, 'https://example.test/source')
             RETURNING id"
        )
        .scalar::<i64>()
        .await
        .expect("a query")
        .expect("a generation");
        db::query!(
            "INSERT INTO route_derivations (generation_id, version) VALUES ({generation}, {DERIVATION_VERSION})"
        )
        .insert()
        .await
        .expect("a derivation");

        let mut published = Published {
            generation,
            sequence: 0,
            routes: Vec::new(),
            outings: Vec::new(),
            reviews: Vec::new(),
        };
        let mut identities = Vec::new();
        // The number of each route's segments, among all of the generation.
        let mut features: Vec<Vec<i32>> = Vec::new();
        let mut next = 0;
        for (at, route) in self.routes.iter().enumerate() {
            let group = i32::try_from(at + 1).expect("few routes");
            let public = Uuid::new_v4();
            let key = public.to_string();
            let identity = db::query!(
                "INSERT INTO route_identities
                        (public_id, source, family, key_hash, maintainer_key, number_key, content_hash, created_at)
                 VALUES ({public}::uuid, {source}, 1, sha256(convert_to({key}, 'UTF8')), 'Hemmelig Forvalter',
                         'hemmelig-nummer', '\\x00', '2024-06-30 22:30:00+00')
                 RETURNING id"
            )
            .scalar::<i64>()
            .await
            .expect("a query")
            .expect("an identity");
            db::query!(
                "INSERT INTO route_groups (generation_id, id, identity_id, family, key_hash, maintainer_key, number_key)
                 VALUES ({generation}, {group}, {identity}, 1, sha256(convert_to({key}, 'UTF8')), 'Hemmelig Forvalter',
                         'hemmelig-nummer')"
            )
            .insert()
            .await
            .expect("a group");
            identities.push(identity);
            published.routes.push(public);

            let mut own = Vec::new();
            for segment in &route.segments {
                next += 1;
                let (feature, local, first) = (next, format!("f{next}"), line_string(&segment[0]));
                db::query!(
                    "INSERT INTO route_features
                            (generation_id, id, identity_hash, namespace, local_id, family, content_hash, line_hash,
                             line_source)
                     VALUES ({generation}, {feature}, sha256(convert_to({local}, 'UTF8')), 'urn:made:up', {local}, 1,
                             '\\x00', sha256(ST_AsEWKB(ST_Normalize(ST_GeomFromGeoJSON({first})))),
                             ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON({first}), 4326), 25833))"
                )
                .insert()
                .await
                .expect("a feature");
                for (part, line) in segment.iter().enumerate() {
                    let (part, line) = (i32::try_from(part).expect("few parts"), line_string(line));
                    db::query!(
                        "INSERT INTO route_parts (generation_id, feature_id, part, line)
                         VALUES ({generation}, {feature}, {part}, ST_SetSRID(ST_GeomFromGeoJSON({line}), 4326))"
                    )
                    .insert()
                    .await
                    .expect("a part");
                }
                db::query!(
                    "INSERT INTO route_edges (generation_id, group_id, feature_id)
                     VALUES ({generation}, {group}, {feature})"
                )
                .insert()
                .await
                .expect("an edge");
                own.push(feature);
            }

            let every: Vec<usize> = (0..route.segments.len()).collect();
            let [west, south, east, north] = bounds(route, &every);
            let (activity, label) = (route.activity, route.label());
            let name = route.names.first().map(|name| name.written.clone());
            let number = (label == "numbered").then(|| number_of(at));
            let count = i32::try_from(route.names.len()).expect("few names");
            let sections = i32::try_from(route.segments.len()).expect("few segments");
            // As derivation tells them apart: one line that ends where it began is a loop.
            let is_closed = extent(&route.segments[0][0]).closed;
            let shape = match sections {
                1 if is_closed => "loop",
                1 => "line",
                _ => "sections",
            };
            let (grade_state, grade) = route.grade;
            let special_types = serde_json::to_string(route.special_types).expect("codes");
            let runs: Vec<&Vec<Point>> = route.segments.iter().flatten().collect();
            let extents: Vec<Extent> = runs.iter().map(|run| extent(run)).collect();
            // Drawn as derivation draws it.
            let drawing = pictures(&extents, |at| runs[at].clone(), &Ceilings::default()).drawing;
            // As derivation does: only one marked line has a length.
            let length: Option<f64> =
                (sections == 1).then(|| route.segments[0].iter().map(|line| length_m(line)).sum());
            db::query!(
                "INSERT INTO route_summaries
                        (generation_id, group_id, activity, special_types, label, name, number, name_count,
                         grade_state, grade, shape, section_count, line_length_m, west, south, east, north, drawing)
                 VALUES ({generation}, {group}, {activity},
                         ARRAY(SELECT jsonb_array_elements_text({special_types}::jsonb)), {label}, {name}, {number},
                         {count},
                         {grade_state}, {grade}, {shape}, {sections}, {length}, {west}, {south}, {east}, {north},
                         {drawing}::json)"
            )
            .insert()
            .await
            .expect("a summary");
            // Only one line has a way through it.
            if sections == 1 {
                let (feature, points) = (own[0], i32::try_from(route.segments[0][0].len()).expect("few points"));
                db::query!(
                    "INSERT INTO route_traversals
                            (generation_id, group_id, feature_ids, reversed, closed, point_count, line_bytes,
                             within_limits)
                     VALUES ({generation}, {group}, ARRAY[{feature}::int], ARRAY[false], {is_closed}, {points}, 1000,
                             true)"
                )
                .insert()
                .await
                .expect("a traversal");
            }
            // Store the same six decimal places as draw::encode, including for calculated coordinates.
            let lines: Vec<Vec<Point>> = route.segments.iter().flatten().map(|line| rounded(line)).collect();
            let vertices = i32::try_from(lines.iter().map(|line| line.len()).sum::<usize>()).expect("few points");
            let (runs, lines) = (
                i32::try_from(lines.len()).expect("few lines"),
                serde_json::to_string(&lines).expect("numbers"),
            );
            db::query!(
                "INSERT INTO route_previews (generation_id, group_id, lines, vertex_count, shown_runs, run_count)
                 VALUES ({generation}, {group}, {lines}::json, {vertices}, {runs}, {runs})"
            )
            .insert()
            .await
            .expect("a preview");
            // As derivation does: a route that is called by its number is found by rows of it.
            for (ordinal, name) in route.searched(at).iter().enumerate() {
                let ordinal = i32::try_from(ordinal).expect("few names");
                let carriers: Vec<i32> = name.segments.iter().map(|&at| own[at]).collect();
                let (carried, carriers) = (
                    i32::try_from(carriers.len()).expect("few segments"),
                    serde_json::to_string(&carriers).expect("numbers"),
                );
                let (written, folded) = (&name.written, &name.folded);
                db::query!(
                    "INSERT INTO route_names
                            (generation_id, group_id, ordinal, name, feature_count, folded, feature_ids)
                     VALUES ({generation}, {group}, {ordinal}, {written}, {carried}, {folded},
                             ARRAY(SELECT jsonb_array_elements_text({carriers}::jsonb)::int))"
                )
                .insert()
                .await
                .expect("a name");
            }
            features.push(own);
        }
        for outing in &self.outings {
            let route = &self.routes[outing.route];
            let carriers: Vec<i32> = outing.segments.iter().map(|&at| features[outing.route][at]).collect();
            let (public, review) = add_outing(generation, identities[outing.route], route, outing, &carriers).await;
            published.outings.push(public);
            published.reviews.push(review);
        }
        published.sequence = publish_reviews(generation, &published.reviews).await;
        // As a real run leaves them. Without, the planner takes each table to hold one row once autovacuum has been
        // over what an earlier test rolled back, and looks through a thousand routes once for each of them.
        db::query!(
            "ANALYZE route_features, route_parts, route_edges, route_groups, route_identities, route_summaries,
                     route_names, route_previews, route_outing_outcomes"
        )
        .statement()
        .await
        .expect("analyzed");

        published
    }
}

async fn add_outing(generation: i64, identity: i64, route: &Route, outing: &Outing, carriers: &[i32]) -> (Uuid, i64) {
    let public = Uuid::new_v4();
    let id = db::query!(
        "INSERT INTO route_outings (public_id, identity_id, created_at)
         VALUES ({public}::uuid, {identity}, '2025-01-31 23:30:00+00') RETURNING id"
    )
    .scalar::<i64>()
    .await
    .expect("a query")
    .expect("an outing");
    let way = outing.way(route);
    let mut document = json!({
        "activity": outing.activity,
        "finish": outing.finish,
        "start": { "longitude": outing.start[0], "latitude": outing.start[1] },
        "start_evidence": { "code": "visited", "reference": "hemmelig-bevis" },
        "access": { "code": "parking", "reference": "hemmelig-adkomst" },
        "restrictions": ["no_dogs", "fee"],
        "reviewer": "Hemmelig Tilsynsperson",
        "operator_note": "hemmelig-notat",
        "reviewed_on": "2026-12-01",
    });
    if outing.finish == "one_way" {
        let end = way[way.len() - 1];
        document["end"] = json!({ "longitude": end[0], "latitude": end[1] });
    }
    let says: Value = serde_json::from_str(outing.says).expect("JSON");
    for (key, value) in says.as_object().expect("an object") {
        document[key] = value.clone();
    }
    let document = document.to_string();
    let recheck = if outing.state == State::Expired {
        "2000-01-01"
    } else {
        "2999-01-01"
    };
    let review = db::query!(
        "INSERT INTO route_reviews (outing_id, version, document, remarks, fingerprint, recheck_on, generation_id)
         VALUES ({id}, 1, {document}::jsonb, '[]', '\\x00', {recheck}::date, {generation})
         RETURNING id"
    )
    .scalar::<i64>()
    .await
    .expect("a query")
    .expect("a review");

    if matches!(outing.state, State::Changed | State::SuspendedAndChanged) {
        db::query!(
            "INSERT INTO route_outing_outcomes (generation_id, review_id, lapse)
             VALUES ({generation}, {review}, 'changed')"
        )
        .insert()
        .await
        .expect("an outcome");
    } else if outing.state != State::NotJudged {
        let [west, south, east, north] = bounds(route, &outing.segments);
        let carriers = serde_json::to_string(carriers).expect("numbers");
        // Of its own segments, as derivation keeps it. What it is called is its route's.
        let name = route
            .names
            .first()
            .filter(|name| name.segments.iter().any(|at| outing.segments.contains(at)))
            .map(|name| name.written.clone());
        let label = if name.is_some() { "named" } else { "unnamed" };
        let turned: Vec<bool> = outing.segments.iter().map(|at| outing.backwards.contains(at)).collect();
        let turned = serde_json::to_string(&turned).expect("truths");
        let out_m = length_m(&way);
        let (one_way_m, total_m, points) = match outing.finish {
            "loop" => (None, out_m, way.len()),
            "return_same_way" => (Some(out_m), 2.0 * out_m, 2 * way.len() - 1),
            _ => (Some(out_m), out_m, way.len()),
        };
        let points = i32::try_from(points).expect("few points");
        // Drawn and thinned as a review's way is.
        let drawn = pictures(&[extent(&way)], |_| way.clone(), &Ceilings::default());
        let (drawing, preview) = (drawn.drawing, drawn.preview.lines);
        // Of its segments as they are drawn, for while it is suspended. The world draws each piece by itself: how they
        // are joined is derivation's, and is proved where a review is stored for real.
        let used: BTreeSet<usize> = outing.segments.iter().copied().collect();
        let pieces: Vec<&Vec<Point>> = used.iter().flat_map(|&at| &route.segments[at]).collect();
        let extents: Vec<Extent> = pieces.iter().map(|piece| extent(piece)).collect();
        let marked = pictures(&extents, |at| pieces[at].clone(), &Ceilings::default());
        let (marked_drawing, marked_preview) = (marked.drawing, marked.preview.lines);
        let (grade_state, grade) = route.grade;
        let special_types = serde_json::to_string(route.special_types).expect("codes");
        let by_boat_m = outing.by_boat_m;
        db::query!(
            "INSERT INTO route_outing_outcomes
                    (generation_id, review_id, feature_ids, reversed, label, name, special_types, grade_state, grade,
                     one_way_m, total_m, point_count, line_bytes, west, south, east, north, drawing, preview,
                     marked_drawing, marked_preview, marked_partial, crossing, crossing_m)
             VALUES ({generation}, {review}, ARRAY(SELECT jsonb_array_elements_text({carriers}::jsonb)::int),
                     ARRAY(SELECT jsonb_array_elements_text({turned}::jsonb)::boolean), {label}, {name},
                     ARRAY(SELECT jsonb_array_elements_text({special_types}::jsonb)), {grade_state}, {grade},
                     {one_way_m}, {total_m}, {points}, 40, {west}, {south}, {east}, {north}, {drawing}::json,
                     {preview}::json, {marked_drawing}::json, {marked_preview}::json, false,
                     CASE WHEN {by_boat_m}::float8 IS NULL THEN NULL ELSE 'part' END, {by_boat_m}::float8)"
        )
        .insert()
        .await
        .expect("an outcome");
    }
    if matches!(outing.state, State::Suspended | State::SuspendedAndChanged) {
        db::query!(
            "INSERT INTO route_outing_events (outing_id, kind, reference) VALUES ({id}, 'suspended', 'hemmelig-sak')"
        )
        .insert()
        .await
        .expect("an event");
    }

    (public, review)
}

/// Shows a generation with these reviews, and answers the publication's sequence.
async fn publish_reviews(generation: i64, reviews: &[i64]) -> i64 {
    let reviews = serde_json::to_string(reviews).expect("numbers");
    let source = SOURCE;
    let sequence = db::query!(
        "INSERT INTO route_publications
                (source, kind, generation_id, review_ids, pinned, reference, overridden, sha256, parser_version,
                 derivation_version, attribution, licence_url, source_url, source_updated)
         SELECT {source}, 'published', g.id, ARRAY(SELECT jsonb_array_elements_text({reviews}::jsonb)::bigint),
                false, 'test', '{{}}', g.sha256, g.parser_version, {DERIVATION_VERSION}, g.attribution,
                g.licence_url, g.source_url, '2026-12-15T06:00:00Z'
           FROM route_generations g WHERE g.id = {generation}
         RETURNING id"
    )
    .scalar::<i64>()
    .await
    .expect("a query")
    .expect("a publication");
    db::query!(
        "INSERT INTO route_publication_pointer (source, publication_id) VALUES ({source}, {sequence})
         ON CONFLICT (source) DO UPDATE SET publication_id = excluded.publication_id"
    )
    .statement()
    .await
    .expect("a pointer");

    sequence
}

// ---------------------------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------------------------

/// Another address for every request, so that only the test of the limit meets it.
fn address() -> [u8; 4] {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let [_, b, c, d] = NEXT.fetch_add(1, Ordering::Relaxed).to_be_bytes();

    [10, b, c, d]
}

async fn ask(app: &Application, body: &Value) -> TestResponse {
    app.post(URI).with_ip(address()).json(body.clone()).await
}

async fn ask_raw(app: &Application, kind: &str, body: impl Into<String>) -> TestResponse {
    app.post(URI)
        .with_ip(address())
        .header("content-type", kind)
        .body(body.into())
        .await
}

/// The answer to a search that holds.
async fn found(app: &Application, body: &Value) -> Value {
    let response = ask(app, body).await;
    response.assert_status(200);

    serde_json::from_str(&response.text()).expect("JSON")
}

fn results(answer: &Value) -> &Vec<Value> {
    answer["results"].as_array().expect("a list")
}

fn ids(answer: &Value) -> Vec<String> {
    results(answer)
        .iter()
        .map(|result| result["id"].as_str().expect("an id").to_owned())
        .collect()
}

/// Every result of a search, page after page, each page no longer than asked, all telling the same total: as many
/// as there are when the pages end, each once.
async fn walked(app: &Application, body: &Value) -> Vec<Value> {
    let mut body = body.clone();
    let limit = body["limit"].as_u64().unwrap_or(20);
    let mut all = Vec::new();
    let mut total = None;
    loop {
        let answer = found(app, &body).await;
        let page = results(&answer);
        assert!(page.len() as u64 <= limit, "{answer}");
        assert!(answer["total"].is_u64(), "{answer}");
        assert_eq!(*total.get_or_insert_with(|| answer["total"].clone()), answer["total"]);
        all.extend(page.iter().cloned());
        match answer.get("next_cursor") {
            Some(cursor) => {
                assert!(!page.is_empty(), "a page that goes on holds something");
                body["cursor"] = cursor.clone();
            }
            None => break,
        }
        assert!(all.len() < 2 * MOST_ROWS as usize, "the pages end");
    }
    let once: BTreeSet<&str> = all.iter().filter_map(|row| row["id"].as_str()).collect();
    assert_eq!(total, Some(json!(all.len())), "the total");
    assert_eq!(once.len(), all.len(), "each once");

    all
}

/// A box around a point, `half` degrees of latitude high on each side and twice that wide.
fn around([x, y]: Point, half: f64) -> Value {
    json!([x - 2.0 * half, y - half, x + 2.0 * half, y + half])
}

/// A short line from a point.
fn from([x, y]: Point) -> [Point; 2] {
    [[x, y], [x + 0.001, y + 0.0004]]
}

/// The status, the key and that nothing is kept: what every refusal is.
fn refused(response: &TestResponse, status: u16, key: Option<&str>) {
    response.assert_status(status);
    response.assert_header("cache-control", "private, no-store");
    response.assert_header_missing("set-cookie");
    if let Some(key) = key {
        response.assert_json(json!({ "message": key }));
    }
}

/// A `422` on one path, with one key.
fn invalid(response: &TestResponse, path: &str, key: &str) {
    refused(response, 422, Some(key));
    let answer: Value = serde_json::from_str(&response.text()).expect("JSON");
    assert_eq!(answer["errors"], json!({ path: [key] }), "{answer}");
}

// ---------------------------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------------------------

/// The part of a segment of a line that is inside a box (Liang and Barsky), edges included.
fn clipped(a: Point, b: Point, [west, south, east, north]: [f64; 4]) -> Option<(Point, Point)> {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let (mut from, mut to) = (0.0_f64, 1.0_f64);
    for (step, room) in [
        (-dx, a[0] - west),
        (dx, east - a[0]),
        (-dy, a[1] - south),
        (dy, north - a[1]),
    ] {
        if step == 0.0 {
            if room < 0.0 {
                return None;
            }
        } else if step < 0.0 {
            from = from.max(room / step);
        } else {
            to = to.min(room / step);
        }
    }
    let at = |t: f64| [a[0] + t * dx, a[1] + t * dy];

    (from <= to).then(|| (at(from), at(to)))
}

fn distance_to(point: Point, a: Point, b: Point) -> f64 {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let square = dx * dx + dy * dy;
    let t = if square == 0.0 {
        0.0
    } else {
        (((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / square).clamp(0.0, 1.0)
    };

    (a[0] + t * dx - point[0]).hypot(a[1] + t * dy - point[1])
}

#[derive(Clone)]
struct Query {
    area: [f64; 4],
    /// As typed, and as it is compared.
    text: Option<(&'static str, &'static str)>,
    activities: Vec<&'static str>,
}

impl Query {
    fn narrowing(&self) -> f64 {
        f64::midpoint(self.area[1], self.area[3]).to_radians().cos()
    }

    fn flat(&self, [x, y]: Point) -> Point {
        [x * self.narrowing(), y]
    }

    fn centre(&self) -> Point {
        let [west, south, east, north] = self.area;

        self.flat([f64::midpoint(west, east), f64::midpoint(south, north)])
    }

    fn holds(&self, [x, y]: Point) -> bool {
        let [west, south, east, north] = self.area;

        (west..=east).contains(&x) && (south..=north).contains(&y)
    }

    /// Whether the text is long enough to be looked for inside a name, and in the whole catalogue.
    fn is_long(&self) -> bool {
        self.text
            .is_some_and(|(_, text)| text.chars().filter(|&letter| letter != ' ').count() >= 3)
    }

    /// Metres from the middle of the area to the nearest point of a whole line, wherever it is.
    fn whole(&self, line: &[Point]) -> f64 {
        line.windows(2)
            .map(|pair| distance_to(self.centre(), self.flat(pair[0]), self.flat(pair[1])) * DEGREE_M)
            .fold(f64::INFINITY, f64::min)
    }

    /// Metres from the middle of the area to what of one line is inside it, `None` when nothing is.
    fn apart(&self, line: &[Point]) -> Option<f64> {
        let [west, south, east, north] = self.area;
        let n = self.narrowing();
        let flat = [west * n, south, east * n, north];

        line.windows(2)
            .filter_map(|pair| clipped(self.flat(pair[0]), self.flat(pair[1]), flat))
            .map(|(a, b)| distance_to(self.centre(), a, b) * DEGREE_M)
            .reduce(f64::min)
    }

    /// The least of that among these segments, and the numbers of the pieces that far away. A route's pieces are
    /// numbered through its segments as they are listed. With nothing of them in the area they are `None`, or where
    /// the whole catalogue is looked in they are elsewhere (`true`) and measured whole.
    fn nearest(&self, route: &Route, segments: &[usize], everywhere: bool) -> Option<(bool, f64, Vec<i64>)> {
        let pieces = || {
            route
                .segments
                .iter()
                .enumerate()
                .flat_map(|(at, segment)| segment.iter().map(move |line| (at, line)))
                .zip(0..)
                .filter(|((at, _), _)| segments.contains(at))
        };
        let mut elsewhere = false;
        let mut apart: Vec<(i64, f64)> = pieces()
            .filter_map(|((_, line), number)| Some((number, self.apart(line)?)))
            .collect();
        if apart.is_empty() && everywhere {
            elsewhere = true;
            apart = pieces().map(|((_, line), number)| (number, self.whole(line))).collect();
        }
        let least = apart.iter().map(|&(_, metres)| metres).reduce(f64::min)?;
        let nearest = apart.iter().filter(|(_, metres)| metres - least < 1e-6);

        Some((elsewhere, least, nearest.map(|&(number, _)| number).collect()))
    }

    /// How the route's name or number matches (0 all of it, 1 its beginning, 2 every word a part of it, 3 a part of it
    /// or like one), by its place in the world. An outing is found by what its route is called.
    fn matching(&self, route: &Route, at: usize) -> Option<i32> {
        let Some((_, text)) = self.text else {
            return Some(0);
        };

        route
            .searched(at)
            .iter()
            .filter_map(|name| {
                let holds = |word: &str| name.folded.contains(word);
                let is_like = |word: &str| LIKE.contains(&(word, name.folded.as_str()));
                let rank = if name.folded == text {
                    0
                } else if name.folded.starts_with(text) {
                    1
                } else if self.is_long() && text.split(' ').all(holds) {
                    2
                } else if self.is_long() && text.split(' ').all(|word| holds(word) || is_like(word)) {
                    3
                } else {
                    return None;
                };

                Some(rank)
            })
            .min()
    }

    fn body(&self, limit: u64) -> Value {
        let mut body = json!({ "box": self.area, "activities": self.activities, "limit": limit });
        if let Some((typed, _)) = self.text {
            body["text"] = json!(typed);
        }

        body
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Expected {
    elsewhere: bool,
    rank: i32,
    tier: i32,
    metres: i64,
    id: Uuid,
    kind: &'static str,
    follow: bool,
    /// Said of an outing alone.
    covers: Option<bool>,
    /// The pieces the marker may be on: those nearest the middle, which are several where lines meet or lie on each
    /// other.
    parts: Vec<i64>,
    near_mm: i64,
}

/// What a search of a world has to answer, in order, worked out one result at a time. `everywhere` is whether the
/// whole catalogue is looked in.
fn expected(world: &World, published: &Published, query: &Query, everywhere: bool) -> Vec<Expected> {
    let shown = |outing: &Outing| matches!(outing.state, State::Followable | State::Expired | State::Suspended);
    let whole = |outing: &Outing| {
        let route = &world.routes[outing.route];

        outing.segments.len() == route.segments.len() && outing.activity == route.activity
    };
    let mut all = Vec::new();
    for (at, route) in world.routes.iter().enumerate() {
        let segments: Vec<usize> = (0..route.segments.len()).collect();
        let is_told_by_an_outing = world
            .outings
            .iter()
            .any(|outing| outing.route == at && shown(outing) && outing.state != State::Expired && whole(outing));
        let (Some(rank), Some((elsewhere, metres, parts))) =
            (query.matching(route, at), query.nearest(route, &segments, everywhere))
        else {
            continue;
        };
        // One marked line under half a kilometre is no walk and comes after everything. Sections have no one length.
        let is_a_stub = segments.len() == 1 && route.segments[0].iter().map(|line| length_m(line)).sum::<f64>() < 500.0;
        if query.activities.contains(&route.activity) && !is_told_by_an_outing && route.label() != "unnamed" {
            all.push(Expected {
                elsewhere,
                rank,
                tier: if is_a_stub { 3 } else { 2 },
                metres: metres.round() as i64,
                id: published.routes[at],
                kind: "route",
                // Any route that is one line, reviewed or not, unless a suspended outing goes over some of it.
                follow: route.segments.len() == 1
                    && !world.outings.iter().any(|outing| {
                        outing.route == at && matches!(outing.state, State::Suspended | State::SuspendedAndChanged)
                    }),
                covers: None,
                parts,
                near_mm: (metres * 1000.0).round() as i64,
            });
        }
    }
    for (at, outing) in world.outings.iter().enumerate() {
        let route = &world.routes[outing.route];
        let (Some(rank), Some((elsewhere, near, parts))) = (
            query.matching(route, outing.route),
            query.nearest(route, &outing.segments, everywhere),
        ) else {
            continue;
        };
        if !shown(outing) || !query.activities.contains(&outing.activity) {
            continue;
        }
        let starts_inside = outing.state != State::Suspended && query.holds(outing.start);
        let tier = match (starts_inside, outing.state) {
            (false, _) => 2,
            (true, State::Followable) => 0,
            (true, _) => 1,
        };
        let metres = if tier < 2 {
            let [x, y] = query.flat(outing.start);
            let [cx, cy] = query.centre();

            (x - cx).hypot(y - cy) * DEGREE_M
        } else {
            near
        };
        all.push(Expected {
            elsewhere,
            rank,
            tier,
            metres: metres.round() as i64,
            id: published.outings[at],
            kind: "outing",
            follow: outing.state == State::Followable,
            covers: Some(whole(outing) && outing.state != State::Expired),
            parts,
            near_mm: (near * 1000.0).round() as i64,
        });
    }
    all.sort();

    all
}

/// A fixed sequence of numbers: a failure is the same failure the next time.
struct Dice(u64);

impl Dice {
    fn below(&mut self, sides: u64) -> usize {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;

        (self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 33) as usize % usize::try_from(sides).expect("small")
    }

    fn pick<T: Clone>(&mut self, from: &[T]) -> T {
        from[self.below(from.len() as u64)].clone()
    }

    fn chance(&mut self, in_ten: usize) -> bool {
        self.below(10) < in_ten
    }

    /// On a coarse grid, so that distances are often equal.
    fn point(&mut self) -> Point {
        [
            10.0 + self.below(20) as f64 * 0.01,
            60.0 + self.below(20) as f64 * 0.005,
        ]
    }

    fn line(&mut self) -> Vec<Point> {
        let mut line = vec![self.point()];
        for _ in 0..=self.below(2) {
            let [x, y] = line[line.len() - 1];
            line.push([
                x + (self.below(7) as f64 - 2.5) * 0.01,
                y + (self.below(7) as f64 - 2.5) * 0.005,
            ]);
        }

        line
    }
}

/// Names as written and as compared.
const NAMES: [(&str, &str); 7] = [
    ("Åsen", "asen"),
    ("Aasen rundt", "asen rundt"),
    ("Sti til Vannet", "sti til vannet"),
    ("Vannstien", "vannstien"),
    ("Øvre Vann", "ovre vann"),
    ("Nordåsen", "nordasen"),
    ("Sæterløypa", "saeterloypa"),
];

/// The words of the texts below that a name is like without holding them, which `pg_trgm`'s `word_similarity` says of
/// no other pair here: 0.73 and 0.63.
const LIKE: [(&str, &str); 2] = [("vanstien", "vannstien"), ("vanet", "sti til vannet")];

/// Texts as typed and as compared.
const TEXTS: [(&str, &str); 15] = [
    // Every numbered route, one of them, and one with its word.
    ("Rute", "rute"),
    ("3a", "3a"),
    ("RUTE 2a", "rute 2a"),
    ("åsen", "asen"),
    ("AASEN", "asen"),
    ("vann", "vann"),
    ("va", "va"),
    ("Øvre", "ovre"),
    ("v", "v"),
    ("stien", "stien"),
    ("SÆTER", "saeter"),
    ("zzz", "zzz"),
    ("Vanstien", "vanstien"),
    ("vanet", "vanet"),
    ("rundt Åsen", "rundt asen"),
];

const ACTIVITIES: [&str; 3] = ["walking", "skiing", "cycling"];

fn made_up(dice: &mut Dice) -> World {
    let mut world = World::default();
    for _ in 0..4 + dice.below(8) {
        // Some on the very ground of another: equal distances.
        let segments: Vec<Segment> = if dice.chance(2) && !world.routes.is_empty() {
            dice.pick(&world.routes).segments
        } else {
            (0..=dice.below(3))
                .map(|_| (0..=usize::from(dice.chance(2))).map(|_| dice.line()).collect())
                .collect()
        };
        let mut names = Vec::new();
        for _ in 0..dice.pick(&[0, 1, 1, 1]) {
            let (written, folded) = dice.pick(&NAMES);
            let mut carried: Vec<usize> = (0..segments.len()).filter(|_| dice.chance(8)).collect();
            if carried.is_empty() {
                carried.push(0);
            }
            names.push(Name {
                written: written.to_owned(),
                folded: folded.to_owned(),
                segments: carried,
            });
        }
        world.routes.push(Route {
            activity: dice.pick(&ACTIVITIES),
            // Every sixth, without a throw of the dice: the worlds are otherwise the ones they were.
            made_up: world.routes.len() % 6 == 5,
            names,
            segments,
            ..Route::walking(&[])
        });
    }
    for _ in 0..dice.below(6) {
        let route = dice.below(world.routes.len() as u64);
        let of = &world.routes[route];
        let mut segments: Vec<usize> = (0..of.segments.len()).filter(|_| dice.chance(7)).collect();
        if segments.is_empty() {
            segments.push(0);
        }
        let start = of.segments[segments[0]][0][0];
        world.outings.push(Outing {
            route,
            segments,
            activity: if dice.chance(8) {
                of.activity
            } else {
                dice.pick(&ACTIVITIES)
            },
            // Now and then somewhere else than on the line: only the start is judged by it.
            start: if dice.chance(8) { start } else { dice.point() },
            finish: "one_way",
            backwards: &[],
            says: "{}",
            by_boat_m: None,
            state: dice.pick(&[
                State::Followable,
                State::Followable,
                State::Followable,
                State::Expired,
                State::Suspended,
                State::Changed,
                State::NotJudged,
                State::SuspendedAndChanged,
            ]),
        });
    }

    world
}

fn a_query(dice: &mut Dice) -> Query {
    // No edge of a box runs along a line of the grid the points are on.
    let west = 9.9937 + dice.below(12) as f64 * 0.01;
    let south = 59.9981 + dice.below(12) as f64 * 0.005;

    Query {
        area: [
            west,
            south,
            west + 0.02 + dice.below(16) as f64 * 0.01,
            south + 0.01 + dice.below(16) as f64 * 0.005,
        ],
        text: dice.chance(5).then(|| dice.pick(&TEXTS)),
        activities: ACTIVITIES.into_iter().filter(|_| dice.chance(7)).collect(),
    }
}

/// Every result of a query as [`search`] itself answers it, looking a text up as `few_segments` says.
async fn searched(query: &Query, few_segments: i64, nationwide: i64) -> Vec<Value> {
    let criteria = Search {
        paths: false,
        area: Area::new(query.area).expect("an area"),
        text: query.text.map(|(_, folded)| folded.to_owned()),
        activities: query
            .activities
            .iter()
            .map(|code| Activity::from_code(code).expect("an activity"))
            .collect(),
        grades: Vec::new(),
    };
    let bounds = Bounds {
        few_segments,
        nationwide,
        ..Bounds::default()
    };
    let outcome = publish::read(laravel::now().timestamp(), async |publication| {
        search(&publication.expect("published"), &criteria, None, 1000, bounds).await
    })
    .await
    .expect("an outcome");
    let Outcome::Found(found) = outcome else {
        panic!("within its bounds: {outcome:?}")
    };

    found
        .results
        .iter()
        .map(|(_, hit)| serde_json::from_str(&serde_json::to_string(hit).expect("JSON")).expect("JSON"))
        .collect()
}

/// Thirty made-up catalogues, each with eight searches and how long their pages are. The same ones every time.
fn made_up_catalogues() -> impl Iterator<Item = (World, Vec<(Query, u64)>)> {
    let mut dice = Dice(0x7452_6c69_6e6b_2014);

    (0..30).map(move |_| {
        let world = made_up(&mut dice);
        let searches = (0..8).map(|_| (a_query(&mut dice), 1 + dice.below(5) as u64)).collect();

        (world, searches)
    })
}

/// How many tests share the made-up catalogues: they run beside each other.
const ORACLE_LANES: usize = 5;

/// The searches of every fifth made-up catalogue, from the `lane`th.
async fn the_oracles_lane(app: &Application, lane: usize) {
    for (round, (world, searches)) in made_up_catalogues().enumerate().skip(lane).step_by(ORACLE_LANES) {
        let published = world.publish().await;
        for (query, limit) in searches {
            let answer = walked(app, &query.body(limit)).await;

            let everywhere = query.is_long();
            let expected = expected(&world, &published, &query, everywhere);
            let in_area = expected.iter().filter(|row| !row.elsewhere).count();
            let counted = (everywhere && !query.activities.is_empty()).then(|| json!(in_area));
            let first = found(app, &query.body(limit)).await;
            assert_eq!(
                first.get("in_area"),
                counted.as_ref(),
                "round {round}, {:?}",
                query.text
            );
            let answered: Vec<(Uuid, &str, bool, bool)> = answer
                .iter()
                .map(|row| {
                    (
                        row["id"].as_str().and_then(|id| id.parse().ok()).expect("an id"),
                        row["kind"].as_str().expect("a kind"),
                        row["follow"].as_bool().expect("a yes or no"),
                        row["starts_inside"].as_bool().expect("a yes or no"),
                    )
                })
                .collect();
            let wanted: Vec<(Uuid, &str, bool, bool)> = expected
                .iter()
                .map(|row| (row.id, row.kind, row.follow, row.tier < 2))
                .collect();
            assert_eq!(
                answered, wanted,
                "round {round}, {:?} {:?} {:?}, limit {limit}: {expected:?}",
                query.area, query.text, query.activities
            );
            for (row, wanted) in answer.iter().zip(&expected) {
                assert_eq!(row.get("covers_route").and_then(Value::as_bool), wanted.covers, "{row}");
                let part = row["part"].as_i64().expect("a number");
                assert!(wanted.parts.contains(&part), "round {round}, {:?}: {row}", wanted.parts);

                // As it is answered, to six decimals: within a fifth of a metre.
                let marker: Point = serde_json::from_value(row["marker"].clone()).expect("a point");
                let [west, south, east, north] = query.area;
                let [x, y] = marker;
                assert!(
                    wanted.elsewhere || x >= west - 1e-6 && x <= east + 1e-6 && y >= south - 1e-6 && y <= north + 1e-6,
                    "the marker is in the box {:?}: {row}",
                    query.area
                );
                let outing = published.outings.iter().position(|&id| id == wanted.id);
                let route = outing.map_or_else(
                    || {
                        published
                            .routes
                            .iter()
                            .position(|&id| id == wanted.id)
                            .expect("a route")
                    },
                    |at| world.outings[at].route,
                );
                let lines: Vec<&Vec<Point>> = world.routes[route].segments.iter().flatten().collect();
                let line = lines[usize::try_from(part).expect("a number")];
                let off_line = line
                    .windows(2)
                    .map(|pair| distance_to(query.flat(marker), query.flat(pair[0]), query.flat(pair[1])) * DEGREE_M)
                    .fold(f64::INFINITY, f64::min);
                let from_middle = distance_to(query.centre(), query.flat(marker), query.flat(marker)) * DEGREE_M;
                assert!(off_line < 0.2, "{off_line} m off its piece: {row}");
                assert!(
                    (from_middle - wanted.near_mm as f64 / 1000.0).abs() < 0.2,
                    "{from_middle} m from the middle, {} mm at the nearest: {row}",
                    wanted.near_mm
                );
            }
            // Where the area alone is looked in, a text is looked up by the name or by the area, whichever is less to
            // read: both answer the same, which is what has a line in the area.
            if query.text.is_some() {
                let by_area = searched(&query, -1, 0).await;
                assert_eq!(
                    searched(&query, i64::MAX, 0).await,
                    by_area,
                    "round {round}, {:?}",
                    query.text
                );
                let told: Vec<&str> = by_area.iter().filter_map(|row| row["id"].as_str()).collect();
                let wanted: Vec<String> = self::expected(&world, &published, &query, false)
                    .iter()
                    .map(|row| row.id.to_string())
                    .collect();
                assert_eq!(told, wanted, "round {round}, {:?} in the area alone", query.text);
            }
        }
    }
}

/// The made-up catalogues reach what the lanes compare: the oracle's own answers, which need no database.
#[test]
fn the_made_up_catalogues_hold_every_kind_of_result() {
    let (mut told, mut by_both, mut told_elsewhere) = (0, 0, 0);
    let mut kinds = BTreeSet::new();
    for (world, searches) in made_up_catalogues() {
        let published = Published {
            generation: 0,
            sequence: 0,
            routes: world.routes.iter().map(|_| Uuid::new_v4()).collect(),
            outings: world.outings.iter().map(|_| Uuid::new_v4()).collect(),
            reviews: Vec::new(),
        };
        for (query, _) in searches {
            let expected = expected(&world, &published, &query, query.is_long());
            told += expected.len();
            told_elsewhere += expected.iter().filter(|row| row.elsewhere).count();
            kinds.extend(expected.iter().map(|row| (row.tier, row.rank, row.kind)));
            if query.text.is_some() {
                by_both += self::expected(&world, &published, &query, false).len();
            }
        }
    }

    assert!(told > 300, "{told} results");
    assert!(by_both > 40, "{by_both} results looked up by the area");
    assert!(told_elsewhere > 40, "{told_elsewhere} results elsewhere");
    assert_eq!(
        kinds.iter().map(|kind| kind.0).collect::<BTreeSet<_>>().len(),
        4,
        "{kinds:?}"
    );
    assert_eq!(
        kinds.iter().map(|kind| kind.1).collect::<BTreeSet<_>>().len(),
        4,
        "{kinds:?}"
    );
}

macro_rules! oracle_lanes {
    ($($name:ident = $lane:literal),+) => {
        $(#[laravel::test]
        async fn $name(app: Application) {
            the_oracles_lane(&app, $lane).await;
        })+
    };
}

oracle_lanes!(
    the_order_and_the_pages_are_the_oracles_for_many_made_up_catalogues_0 = 0,
    the_order_and_the_pages_are_the_oracles_for_many_made_up_catalogues_1 = 1,
    the_order_and_the_pages_are_the_oracles_for_many_made_up_catalogues_2 = 2,
    the_order_and_the_pages_are_the_oracles_for_many_made_up_catalogues_3 = 3,
    the_order_and_the_pages_are_the_oracles_for_many_made_up_catalogues_4 = 4
);

// ---------------------------------------------------------------------------------------------
// One result for each, whatever it is made of
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn equal_distances_are_told_apart_by_id_and_each_result_is_told_once(app: Application) {
    let line = from([10.001, 60.0]);
    let published = World {
        routes: (0..7).map(|_| Route::walking(&line)).collect(),
        ..World::default()
    }
    .publish()
    .await;

    let answer = walked(&app, &json!({ "box": around([10.0, 60.0], 0.02), "limit": 2 })).await;

    let told: Vec<&str> = answer.iter().filter_map(|row| row["id"].as_str()).collect();
    let mut wanted: Vec<String> = published.routes.iter().map(ToString::to_string).collect();
    wanted.sort();
    assert_eq!(told, wanted);
}

#[laravel::test]
async fn a_route_whose_segments_are_the_twenty_nearest_is_one_result(app: Application) {
    let at = |step: u32| from([10.0 + f64::from(step) * 0.00001, 60.0]);
    let mut many = Route::walking(&at(0));
    for step in 1..25 {
        many = many.and(&at(step));
    }
    let others: Vec<Route> = (1..=3)
        .map(|step| Route::walking(&from([10.0 + f64::from(step) * 0.005, 60.0])))
        .collect();
    let published = World {
        routes: [vec![many], others].concat(),
        ..World::default()
    }
    .publish()
    .await;

    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    let wanted: Vec<String> = published.routes.iter().map(ToString::to_string).collect();
    assert_eq!(ids(&answer), wanted);
    assert_eq!(results(&answer)[0]["sections"], 25);
    assert_eq!(results(&answer)[0]["part"], 0);
}

#[laravel::test]
async fn a_line_is_found_by_where_it_runs_and_marked_inside_the_box(app: Application) {
    // Across the box with both ends outside; and round a corner of it, its bounds over the whole box.
    let across = Route::walking(&[[9.0, 59.999], [11.0, 60.001]]);
    let round = Route::walking(&[[9.0, 60.3], [11.0, 60.3], [11.0, 59.0]]);
    // The nearest point of this one is above the box, which it only cuts further out.
    let bent = Route::walking(&[[9.99, 60.011], [10.0, 60.0101], [10.039, 60.011], [10.039, 59.995]]);
    let published = World {
        routes: vec![across, round, bent],
        ..World::default()
    }
    .publish()
    .await;

    let answer = found(&app, &json!({ "box": [9.96, 59.99, 10.04, 60.01] })).await;

    assert_eq!(
        ids(&answer),
        [published.routes[0].to_string(), published.routes[2].to_string()]
    );
    let across = &results(&answer)[0];
    assert_eq!(across["marker"][0], 10.0);
    assert_eq!(across["starts_inside"], false);
    assert!(across.get("start").is_none(), "the source has no start: {across}");
    assert_eq!(across["bounds"], json!([9.0, 59.999, 11.0, 60.001]));
    assert_eq!(results(&answer)[1]["marker"][0], 10.039, "on the piece inside");
}

#[laravel::test]
async fn the_marker_names_the_piece_it_is_on_among_the_routes_own(app: Application) {
    let route = Route::walking(&from([20.0, 60.0]))
        .and(&from([10.0, 60.0]))
        .and(&from([30.0, 60.0]));
    World {
        routes: vec![Route::walking(&from([10.0, 60.0])), route],
        ..World::default()
    }
    .publish()
    .await;

    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    let parts: Vec<i64> = results(&answer).iter().filter_map(|row| row["part"].as_i64()).collect();
    assert_eq!(parts.len(), 2);
    assert!(parts.contains(&0) && parts.contains(&1), "{answer}");
}

#[laravel::test]
async fn activities_are_a_set_and_walking_when_left_out(app: Application) {
    let line = from([10.0, 60.0]);
    let skiing = Route {
        activity: "skiing",
        ..Route::walking(&line)
    };
    let published = World {
        routes: vec![Route::walking(&line), skiing],
        ..World::default()
    }
    .publish()
    .await;
    let area = around([10.0, 60.0], 0.02);

    let walking = found(&app, &json!({ "box": area })).await;
    assert_eq!(ids(&walking), [published.routes[0].to_string()]);
    let null = found(
        &app,
        &json!({ "box": area, "activities": null, "text": null, "limit": null }),
    )
    .await;
    assert_eq!(ids(&null), ids(&walking));
    let skiing = found(&app, &json!({ "box": area, "activities": ["skiing", "skiing"] })).await;
    assert_eq!(ids(&skiing), [published.routes[1].to_string()]);
    let both = found(&app, &json!({ "box": area, "activities": ["walking", "skiing"] })).await;
    assert_eq!(ids(&both).len(), 2);
    let none = found(&app, &json!({ "box": area, "activities": [] })).await;
    assert_eq!(ids(&none), Vec::<String>::new());
    assert!(none.get("next_cursor").is_none());
}

#[laravel::test]
async fn an_answer_is_of_one_publication_and_names_the_provider_once(app: Application) {
    let published = World {
        routes: vec![Route::walking(&from([10.0, 60.0])).named("Åsen", "asen")],
        ..World::default()
    }
    .publish()
    .await;

    let response = ask(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    response.assert_status(200);
    response.assert_header("cache-control", "private, no-store");
    response.assert_header("content-type", "application/json");
    response.assert_header_missing("set-cookie");
    let answer: Value = serde_json::from_str(&response.text()).expect("JSON");
    assert_eq!(
        answer,
        json!({
            "revision": published.sequence.to_string(),
            "total": 1,
            "results": [{
                "kind": "route",
                "id": published.routes[0].to_string(),
                "label": "named",
                "name": "Åsen",
                "activity": "walking",
                "special_types": [],
                "grade_state": "ungraded",
                "shape": "line",
                "sections": 1,
                "length_m": 71,
                "bounds": [10.0, 60.0, 10.001, 60.0004],
                "starts_inside": false,
                "marker": [10.0, 60.0],
                "part": 0,
                "drawing": [[0, 216, 240, 24]],
                "follow": true,
            }],
            "notice": {
                "attribution": "© Kartverket",
                "licence_url": "https://example.test/licence",
                "source_url": "https://example.test/source",
                "source_updated": "2026-12-15T06:00:00Z",
            },
        })
    );
}

// ---------------------------------------------------------------------------------------------
// Outings
// ---------------------------------------------------------------------------------------------

fn outing(route: usize, segments: &[usize], state: State) -> Outing {
    Outing {
        route,
        segments: segments.to_vec(),
        activity: "walking",
        start: [10.0, 60.0],
        state,
        finish: "one_way",
        backwards: &[],
        says: "{}",
        by_boat_m: None,
    }
}

#[laravel::test]
async fn an_outing_that_is_the_whole_route_is_the_one_result_for_both(app: Application) {
    let published = World {
        routes: vec![Route::walking(&from([10.0, 60.0])).named("Åsen", "asen")],
        outings: vec![outing(0, &[0], State::Followable)],
    }
    .publish()
    .await;

    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    assert_eq!(ids(&answer), [published.outings[0].to_string()]);
    let row = &results(&answer)[0];
    assert_eq!(row["kind"], "outing");
    assert_eq!(row["route_id"], published.routes[0].to_string());
    assert_eq!(row["covers_route"], true);
    assert_eq!(row["name"], "Åsen");
    assert_eq!(row["start"], json!([10.0, 60.0]));
    assert_eq!(row["starts_inside"], true);
    assert_eq!(row["reviewed_on"], "2026-12-01");
    let out = length_m(&from([10.0, 60.0])).round();
    assert_eq!(
        (&row["finish"], &row["total_m"], &row["one_way_m"]),
        (&json!("one_way"), &json!(out as i64), &json!(out as i64))
    );
    assert_eq!(row["follow"], true);
    assert!(
        row.get("follow_reason").is_none() && row.get("length_m").is_none(),
        "{row}"
    );
}

#[laravel::test]
async fn an_outing_of_a_part_or_for_another_use_stands_beside_its_route(app: Application) {
    let two = Route::walking(&from([10.0, 60.0])).and(&from([10.002, 60.0]));
    let skiing = Outing {
        activity: "skiing",
        ..outing(1, &[0], State::Followable)
    };
    let published = World {
        routes: vec![two, Route::walking(&from([10.0, 60.001]))],
        outings: vec![outing(0, &[0], State::Followable), skiing],
    }
    .publish()
    .await;

    let answer = found(
        &app,
        &json!({ "box": around([10.0, 60.0], 0.02), "activities": ["walking", "skiing"] }),
    )
    .await;

    let told: BTreeSet<String> = ids(&answer).into_iter().collect();
    let wanted: BTreeSet<String> = published
        .routes
        .iter()
        .chain(&published.outings)
        .map(ToString::to_string)
        .collect();
    assert_eq!(told, wanted);
    for row in results(&answer).iter().filter(|row| row["kind"] == "outing") {
        assert_eq!(row["covers_route"], false, "{row}");
        // It is one way however its route branches.
        assert_eq!((&row["follow"], row.get("follow_lines")), (&json!(true), None), "{row}");
    }
}

#[laravel::test]
async fn an_outing_that_may_not_be_followed_says_why_and_a_lapsed_one_says_nothing(app: Application) {
    let world = |state| World {
        routes: vec![Route::walking(&from([10.0, 60.0]))],
        outings: vec![outing(0, &[0], state)],
    };
    let body = json!({ "box": around([10.0, 60.0], 0.02) });

    // A review that has run out does not stand for its route: the route is told beside it and can be followed.
    let expired = world(State::Expired).publish().await;
    let answer = found(&app, &body).await;
    let row = &results(&answer)[0];
    assert_eq!(
        ids(&answer),
        [expired.outings[0].to_string(), expired.routes[0].to_string()]
    );
    assert_eq!(row["covers_route"], false);
    assert_eq!(results(&answer)[1]["follow"], true);
    read(&line_of(&app, expired.routes[0], expired.sequence).await);
    let own = read(&look(&app, expired.outings[0], "").await);
    assert_eq!(own["result"]["covers_route"], false);
    assert_eq!(row["follow"], false);
    assert_eq!(row["follow_reason"], "catalogue.follow.expired");
    assert_eq!(row["start"], json!([10.0, 60.0]));
    assert_eq!(row["reviewed_on"], "2026-12-01");

    let suspended = world(State::Suspended).publish().await;
    let answer = found(&app, &body).await;
    let row = &results(&answer)[0];
    assert_eq!(ids(&answer), [suspended.outings[0].to_string()]);
    assert_eq!(row["follow_reason"], "catalogue.follow.suspended");
    assert_eq!(row["starts_inside"], false);
    assert!(
        row.get("start").is_none() && row.get("reviewed_on").is_none(),
        "what is doubted: {row}"
    );

    for state in [State::Changed, State::NotJudged, State::SuspendedAndChanged] {
        let lapsed = world(state).publish().await;
        let answer = found(&app, &body).await;
        assert_eq!(ids(&answer), [lapsed.routes[0].to_string()], "{state:?}");
    }
}

#[laravel::test]
async fn a_start_inside_the_box_goes_before_a_line_that_only_passes(app: Application) {
    // The route's line runs through the middle; the outings start further from it.
    let passing = Route::walking(&[[9.9, 60.0], [10.1, 60.0]]);
    let far = |state, start| Outing {
        start,
        ..outing(1, &[0], state)
    };
    let second = Route::walking(&[[10.01, 60.005], [10.011, 60.006]]).and(&from([10.012, 60.005]));
    let published = World {
        routes: vec![passing, second],
        outings: vec![
            far(State::Expired, [10.01, 60.005]),
            far(State::Followable, [10.015, 60.008]),
        ],
    }
    .publish()
    .await;

    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    let [expired, followable] = [published.outings[0], published.outings[1]].map(|id| id.to_string());
    let [passing, rest] = [published.routes[0], published.routes[1]].map(|id| id.to_string());
    assert_eq!(ids(&answer), [followable, expired, passing, rest]);
}

// ---------------------------------------------------------------------------------------------
// A marked line too short to be a walk
// ---------------------------------------------------------------------------------------------

/// A marked line of a kilometre from a point, northwards.
fn a_kilometre_from([x, y]: Point) -> [Point; 2] {
    [[x, y], [x, y + 0.009]]
}

/// Says what the catalogue holds of a published route's shape and of the length of its one line.
async fn held_as(published: &Published, at: usize, shape: &str, length_m: Option<f64>) {
    let (generation, id) = (published.generation, published.routes[at]);
    db::query!(
        "UPDATE route_summaries s SET shape = {shape}, line_length_m = {length_m}
           FROM route_groups g JOIN route_identities i ON i.id = g.identity_id
          WHERE i.public_id = {id}::uuid AND g.generation_id = {generation}
            AND s.generation_id = g.generation_id AND s.group_id = g.id"
    )
    .statement()
    .await
    .expect("a summary");
}

fn in_this_order(published: &Published, order: &[usize]) -> Vec<String> {
    order.iter().map(|&at| published.routes[at].to_string()).collect()
}

#[laravel::test]
async fn a_short_line_at_the_middle_comes_after_a_long_one_far_off(app: Application) {
    let published = World {
        routes: vec![
            Route::walking(&from([10.0, 60.0])),
            Route::walking(&a_kilometre_from([10.03, 60.005])),
        ],
        ..World::default()
    }
    .publish()
    .await;

    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    assert_eq!(ids(&answer), in_this_order(&published, &[1, 0]));
    assert_eq!(results(&answer)[1]["length_m"], 71, "{answer}");
}

#[laravel::test]
async fn under_half_a_kilometre_is_short_and_half_a_kilometre_is_not(app: Application) {
    let published = World {
        routes: [10.0, 10.01, 10.02].map(|x| Route::walking(&from([x, 60.0]))).to_vec(),
        ..World::default()
    }
    .publish()
    .await;
    for (at, length_m) in [499.7, 500.0, 5_000.0].into_iter().enumerate() {
        held_as(&published, at, "line", Some(length_m)).await;
    }

    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    // Judged as measured: the nearest is told as 500 m and is short all the same.
    assert_eq!(ids(&answer), in_this_order(&published, &[1, 2, 0]));
    assert_eq!(results(&answer)[2]["length_m"], 500, "{answer}");

    // A loop is a line that ends where it began.
    held_as(&published, 1, "loop", Some(499.0)).await;
    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;
    assert_eq!(ids(&answer), in_this_order(&published, &[2, 0, 1]));
}

#[laravel::test]
async fn a_short_network_or_sections_are_not_moved(app: Application) {
    let parts = |x: f64| Route::walking(&from([x, 60.0])).and(&from([x, 60.001]));
    let published = World {
        routes: vec![
            Route::walking(&from([10.0, 60.0])),
            parts(10.002),
            parts(10.004),
            Route::walking(&a_kilometre_from([10.03, 60.005])),
        ],
        ..World::default()
    }
    .publish()
    .await;
    held_as(&published, 1, "network", None).await;

    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    assert_eq!(ids(&answer), in_this_order(&published, &[1, 2, 3, 0]));
    let shapes: Vec<&Value> = results(&answer).iter().map(|row| &row["shape"]).collect();
    assert_eq!(shapes, ["network", "sections", "line", "line"], "{answer}");
}

#[laravel::test]
async fn a_short_line_with_the_whole_name_comes_before_longer_ones_with_less_of_it(app: Application) {
    let published = World {
        routes: vec![
            Route::walking(&a_kilometre_from([10.0, 60.0])).named("Nordåsen", "nordasen"),
            Route::walking(&a_kilometre_from([10.01, 60.0])).named("Aasen rundt", "asen rundt"),
            Route::walking(&from([10.03, 60.01])).named("Åsen", "asen"),
        ],
        ..World::default()
    }
    .publish()
    .await;

    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02), "text": "åsen" })).await;

    assert_eq!(ids(&answer), in_this_order(&published, &[2, 1, 0]));
}

#[laravel::test]
async fn an_outing_is_never_put_last_for_its_length(app: Application) {
    let published = World {
        routes: vec![
            Route::walking(&from([10.0, 60.0])),
            Route::walking(&from([10.01, 60.0])),
        ],
        // Suspended: its start is not told, so it stands among everything else.
        outings: vec![outing(1, &[0], State::Suspended)],
    }
    .publish()
    .await;

    let answer = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    let expected = [published.outings[0], published.routes[0]].map(|id| id.to_string());
    assert_eq!(ids(&answer), expected);
}

#[laravel::test]
async fn pages_go_on_from_the_walks_into_the_short_lines_and_among_them(app: Application) {
    let published = World {
        routes: vec![
            Route::walking(&from([10.0, 60.0])),
            Route::walking(&from([10.002, 60.0])),
            Route::walking(&from([10.004, 60.0])),
            Route::walking(&a_kilometre_from([10.02, 60.005])),
            Route::walking(&a_kilometre_from([10.03, 60.005])),
        ],
        ..World::default()
    }
    .publish()
    .await;

    for limit in 1..=4 {
        let body = json!({ "box": around([10.0, 60.0], 0.02), "limit": limit });

        let all = walked(&app, &body).await;

        let told: Vec<&str> = all.iter().filter_map(|row| row["id"].as_str()).collect();
        assert_eq!(told, in_this_order(&published, &[3, 4, 0, 1, 2]), "limit {limit}");
    }
}

// ---------------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------------

async fn a_first_page(app: &Application, world: &World) -> (Published, Value) {
    let published = world.publish().await;
    let mut body = json!({ "box": around([10.0, 60.0], 0.02), "limit": 1 });
    let answer = found(app, &body).await;
    body["cursor"] = answer["next_cursor"].clone();
    assert!(body["cursor"].is_string(), "{answer}");

    (published, body)
}

fn two_outings() -> World {
    World {
        routes: vec![
            Route::walking(&from([10.0, 60.0])),
            Route::walking(&from([10.002, 60.0])),
        ],
        outings: vec![outing(0, &[0], State::Followable), outing(1, &[0], State::Followable)],
    }
}

#[laravel::test]
async fn a_publication_between_two_pages_makes_the_cursor_stale(app: Application) {
    let (published, body) = a_first_page(&app, &two_outings()).await;

    // The same generation and reviews, shown anew: another revision.
    publish_reviews(published.generation, &published.reviews).await;

    refused(&ask(&app, &body).await, 409, Some("api.error.search_stale"));
}

#[laravel::test]
async fn a_suspension_between_two_pages_makes_the_cursor_stale(app: Application) {
    let (published, body) = a_first_page(&app, &two_outings()).await;
    ask(&app, &body).await.assert_status(200);

    suspend(published.outings[1], "ticket 1").await.expect("a suspension");

    refused(&ask(&app, &body).await, 409, Some("api.error.search_stale"));
}

#[laravel::test]
async fn a_review_that_expires_between_two_pages_makes_the_cursor_stale(app: Application) {
    let published = two_outings().publish().await;
    let tomorrow = app::support::route_catalogue::review::day(laravel::now().timestamp())
        .checked_add(1.days())
        .expect("a day")
        .to_string();
    // A second review of the second outing, to be looked at again tomorrow.
    let first = published.reviews[1];
    let review = db::query!(
        "INSERT INTO route_reviews (outing_id, version, document, remarks, fingerprint, recheck_on, generation_id)
         SELECT outing_id, 2, document, remarks, fingerprint, {tomorrow}::date, generation_id
           FROM route_reviews WHERE id = {first}
         RETURNING id"
    )
    .scalar::<i64>()
    .await
    .expect("a query")
    .expect("a review");
    db::query!(
        "INSERT INTO route_outing_outcomes
         SELECT generation_id, {review}, lapse, feature_ids, reversed, label, name, special_types, grade_state, grade,
                one_way_m, total_m, point_count, line_bytes, west, south, east, north, drawing, preview, marked_drawing,
                marked_preview, marked_partial
           FROM route_outing_outcomes WHERE review_id = {first}"
    )
    .insert()
    .await
    .expect("an outcome");
    publish_reviews(published.generation, &[published.reviews[0], review]).await;
    let mut body = json!({ "box": around([10.0, 60.0], 0.02), "limit": 1 });
    body["cursor"] = found(&app, &body).await["next_cursor"].clone();
    ask(&app, &body).await.assert_status(200);

    app.travel(2.days());

    refused(&ask(&app, &body).await, 409, Some("api.error.search_stale"));
}

#[laravel::test]
async fn a_cursor_goes_on_only_in_the_search_that_gave_it(app: Application) {
    let (_, body) = a_first_page(&app, &two_outings()).await;
    let with = |key: &str, value: Value| {
        let mut other = body.clone();
        other[key] = value;

        other
    };

    for other in [
        with("box", around([10.0, 60.0], 0.021)),
        with("text", json!("asen")),
        with("activities", json!(["walking", "skiing"])),
    ] {
        refused(&ask(&app, &other).await, 409, Some("api.error.search_stale"));
    }
    // What counts is what is searched for, not how it was written; and a page may be of another size.
    for same in [
        with("activities", json!(["walking", "walking"])),
        with("text", json!("  ")),
        with("limit", json!(20)),
    ] {
        ask(&app, &same).await.assert_status(200);
    }
}

#[laravel::test]
async fn a_cursor_shows_nothing_of_the_search_and_only_one_of_ours_is_read(app: Application) {
    let mut world = two_outings();
    for route in &mut world.routes {
        *route = route.clone().named("Hemmeligstien", "hemmeligstien");
    }
    world.publish().await;
    let mut body = json!({ "box": [9.98765, 59.98765, 10.01234, 60.01234], "text": "hemmelig", "limit": 1 });
    let cursor = found(&app, &body).await["next_cursor"]
        .as_str()
        .expect("a cursor")
        .to_owned();

    assert!(cursor.len() < 800, "{}", cursor.len());
    let sealed = laravel::crypt::decrypt_string(&cursor).expect("ours");
    for shown in [&cursor, &sealed] {
        assert!(
            !shown.contains("hemmelig") && !shown.contains("9.98") && !shown.contains("59.98"),
            "{shown}"
        );
    }

    let forge = |change: fn(&mut Value)| {
        let mut payload: Value = serde_json::from_str(&sealed).expect("JSON");
        change(&mut payload);

        laravel::crypt::encrypt_string(&payload.to_string()).expect("sealed")
    };
    let mut altered = cursor.clone();
    altered.replace_range(40..41, if &cursor[40..41] == "A" { "B" } else { "A" });
    for bad in [
        "not a cursor".to_owned(),
        "a".repeat(1025),
        altered,
        laravel::crypt::encrypt_string("{}").expect("sealed"),
        forge(|payload| payload["purpose"] = json!("something-else")),
        forge(|payload| payload["rank"] = json!(4)),
        forge(|payload| payload["tier"] = json!(-1)),
        forge(|payload| payload["tier"] = json!(4)),
        forge(|payload| payload["metres"] = json!(-1)),
        forge(|payload| payload["extra"] = json!(1)),
    ] {
        body["cursor"] = json!(bad);
        invalid(&ask(&app, &body).await, "cursor", "api.error.invalid");
    }
    body["cursor"] = json!(17);
    invalid(&ask(&app, &body).await, "cursor", "api.error.invalid");
    // A position that was never anyone's is only a place to go on from.
    body["cursor"] = json!(forge(|payload| payload["metres"] = json!(i64::MAX)));
    ask(&app, &body).await.assert_status(200);
}

// ---------------------------------------------------------------------------------------------
// Who may ask, and what is refused
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_guest_and_an_account_get_the_same_and_no_token_is_read(app: Application) {
    two_outings().publish().await;
    let user = create!(User::factory() { username: "mari".to_owned() })
        .await
        .expect("an account");
    let token = ApiToken::issue(&user, Some("phone")).await.expect("a token");
    let body = json!({ "box": around([10.0, 60.0], 0.02) });

    let guest = ask(&app, &body).await;
    let signed_in = app.post(URI).with_ip(address()).token(&token).json(body.clone()).await;
    let with_a_dead_token = app
        .post(URI)
        .with_ip(address())
        .token("tl_dead")
        .json(body.clone())
        .await;

    for response in [&signed_in, &with_a_dead_token] {
        response.assert_status(200);
        response.assert_header("cache-control", "private, no-store");
        response.assert_header_missing("set-cookie");
        assert_eq!(response.text(), guest.text());
    }
}

#[laravel::test]
async fn without_a_publication_the_search_is_unavailable(app: Application) {
    let body = json!({ "box": around([10.0, 60.0], 0.02) });
    refused(&ask(&app, &body).await, 503, Some("api.error.catalogue_unavailable"));

    let sequence = two_outings().publish().await.sequence;
    ask(&app, &body).await.assert_status(200);
    // The rules before these are still read (`publish::READABLE_DERIVATIONS`); older ones are not.
    let publish_as = async |older: i32| {
        db::query!(
            "INSERT INTO route_publications
                    (source, kind, generation_id, review_ids, pinned, reference, overridden, parser_version,
                     derivation_version, attribution, licence_url, source_url)
             SELECT source, kind, generation_id, review_ids, pinned, reference, overridden, parser_version,
                    derivation_version - {older}, attribution, licence_url, source_url
               FROM route_publications WHERE id = {sequence}"
        )
        .insert()
        .await
        .expect("a publication");
        db::query!("UPDATE route_publication_pointer SET publication_id = currval('route_publications_id_seq')")
            .statement()
            .await
            .expect("a pointer");
    };
    publish_as(1).await;
    ask(&app, &body).await.assert_status(200);
    publish_as(2).await;
    ask(&app, &body).await.assert_status(200);
    publish_as(3).await;
    refused(&ask(&app, &body).await, 503, Some("api.error.catalogue_unavailable"));
}

#[laravel::test]
async fn an_area_is_four_numbers_in_order_on_the_globe(app: Application) {
    two_outings().publish().await;

    invalid(&ask(&app, &json!({})).await, "box", "api.error.required");
    invalid(&ask(&app, &json!({ "box": null })).await, "box", "api.error.required");
    for bad in [
        json!("10,60,11,61"),
        json!([10.0, 60.0, 10.1]),
        json!([10.0, 60.0, 10.1, 60.1, 60.2]),
        json!(["10.0", "60.0", "10.1", "60.1"]),
        json!([10.1, 60.0, 10.0, 60.1]),
        json!([10.0, 60.1, 10.1, 60.0]),
        json!([10.0, 60.0, 10.0, 60.1]),
        json!([10.0, 60.0, 10.1, 60.0]),
        json!([179.9, 60.0, 180.1, 60.1]),
        json!([10.0, 89.9, 10.1, 90.1]),
        json!({ "west": 10.0 }),
    ] {
        invalid(&ask(&app, &json!({ "box": bad })).await, "box", "api.error.invalid");
    }
    // A number too large to be one.
    let huge = ask_raw(&app, "application/json", r#"{"box":[10,60,1e999,61]}"#).await;
    refused(&huge, 422, None);
}

#[laravel::test]
async fn an_area_is_at_most_two_hundred_kilometres_a_side_where_it_is(app: Application) {
    two_outings().publish().await;
    // 200 km is 1.798645 degrees of latitude, and of longitude 3.59729 at 60 degrees.
    let fits = [
        json!([10.0, 60.0, 10.1, 61.79864]),
        json!([10.0, 60.0, 13.5972, 60.1]),
        // The side nearest the equator is the widest one.
        json!([10.0, -60.1, 13.5972, -60.0]),
        json!([10.0, -0.1, 11.798, 0.1]),
        json!([10.0, 70.0, 15.25, 70.1]),
    ];
    let too_large = [
        json!([10.0, 60.0, 10.1, 61.7988]),
        json!([10.0, 60.0, 13.598, 60.1]),
        json!([10.0, -60.1, 13.598, -60.0]),
        json!([10.0, -0.1, 11.8, 0.1]),
        json!([10.0, 70.0, 15.28, 70.1]),
        json!([-180.0, -90.0, 180.0, 90.0]),
    ];

    for area in fits {
        assert_eq!(ask(&app, &json!({ "box": area })).await.status(), 200, "{area}");
    }
    for area in too_large {
        invalid(
            &ask(&app, &json!({ "box": area })).await,
            "box",
            "api.error.out_of_range",
        );
    }
}

#[laravel::test]
async fn each_field_is_refused_on_its_own_path_and_nothing_is_said_back(app: Application) {
    two_outings().publish().await;
    let area = around([10.0, 60.0], 0.02);
    let ask_with = |key: &str, value: Value| {
        let mut body = json!({ "box": area });
        body[key] = value;

        body
    };

    // Eighty characters, however many bytes they are.
    ask(&app, &ask_with("text", json!("å".repeat(80))))
        .await
        .assert_status(200);
    invalid(
        &ask(&app, &ask_with("text", json!("å".repeat(81)))).await,
        "text",
        "api.error.out_of_range",
    );
    invalid(
        &ask(&app, &ask_with("text", json!(7))).await,
        "text",
        "api.error.invalid",
    );
    for bad in [
        json!("walking"),
        json!(["flying"]),
        json!(["Walking"]),
        json!([1]),
        json!([null]),
    ] {
        invalid(
            &ask(&app, &ask_with("activities", bad)).await,
            "activities",
            "api.error.invalid",
        );
    }
    for rows in [1, 20, MOST_ROWS] {
        ask(&app, &ask_with("limit", json!(rows))).await.assert_status(200);
    }
    for bad in [json!(0), json!(MOST_ROWS + 1), json!(-1), json!(u64::MAX)] {
        invalid(
            &ask(&app, &ask_with("limit", bad)).await,
            "limit",
            "api.error.out_of_range",
        );
    }
    for bad in [json!(1.5), json!("5"), json!(true)] {
        invalid(&ask(&app, &ask_with("limit", bad)).await, "limit", "api.error.invalid");
    }

    let secret = "Hemmeligstien";
    let response = ask(
        &app,
        &json!({ "box": [11.0, 61.0, 10.0, 60.0], "text": secret, "limit": MOST_ROWS + 1 }),
    )
    .await;
    refused(&response, 422, Some("api.error.invalid"));
    assert!(
        !response.text().contains(secret) && !response.text().contains("61"),
        "{}",
        response.text()
    );
    let answer: Value = serde_json::from_str(&response.text()).expect("JSON");
    assert_eq!(
        answer["errors"],
        json!({ "box": ["api.error.invalid"], "limit": ["api.error.out_of_range"] })
    );
}

#[laravel::test]
async fn a_body_is_a_json_object_of_the_keys_named(app: Application) {
    two_outings().publish().await;
    let good = json!({ "box": around([10.0, 60.0], 0.02) }).to_string();

    for kind in [
        "application/json",
        "application/json; charset=utf-8",
        "APPLICATION/JSON",
    ] {
        ask_raw(&app, kind, good.clone()).await.assert_status(200);
    }
    for kind in [
        "application/x-www-form-urlencoded",
        "text/plain",
        "multipart/form-data; boundary=x",
        "",
    ] {
        invalid(&ask_raw(&app, kind, good.clone()).await, "body", "api.error.invalid");
    }
    for bad in [
        "",
        "{",
        "[]",
        "null",
        r#"[[10,60,10.1,60.1],null,null,null,null]"#,
        r#"{"box":[10,60,10.1,60.1],"boxes":1}"#,
        r#"{"box":[10,60,10.1,60.1],"box":[10,60,10.1,60.1]}"#,
        r#"{"box":[10,60,10.1,60.1],"activity":["skiing"]}"#,
    ] {
        invalid(
            &ask_raw(&app, "application/json", bad).await,
            "body",
            "api.error.invalid",
        );
    }
}

#[laravel::test]
async fn a_body_over_four_kibibytes_is_refused(app: Application) {
    two_outings().publish().await;
    let body = |bytes: usize| {
        let start = r#"{"box":[10,60,10.1,60.1]"#;

        format!("{start}{}}}", " ".repeat(bytes - start.len() - 1))
    };

    ask_raw(&app, "application/json", body(4096)).await.assert_status(200);
    for kind in ["application/json", "multipart/form-data; boundary=x", "text/plain"] {
        let response = ask_raw(&app, kind, body(4097)).await;
        refused(&response, 413, Some("api.error.too_large"));
    }
}

#[laravel::test]
async fn one_address_may_search_180_times_a_minute(app: Application) {
    two_outings().publish().await;
    let body = json!({ "box": around([10.0, 60.0], 0.02) });
    let search = |ip: [u8; 4]| app.post(URI).with_ip(ip).json(body.clone());

    // Three tokens come back each second.
    app.freeze_time();

    for _ in 0..180 {
        search([192, 0, 2, 1]).await.assert_status(200);
    }

    let response = search([192, 0, 2, 1]).await;
    refused(&response, 429, Some("account.error.throttled"));
    response.assert_header_present("retry-after");
    // Also for a request that would be refused for itself: the limit is looked at first.
    let response = app.post(URI).with_ip([192, 0, 2, 1]).json(json!({ "box": 1 })).await;
    refused(&response, 429, Some("account.error.throttled"));
    search([192, 0, 2, 2]).await.assert_status(200);
}

// ---------------------------------------------------------------------------------------------
// How many there are in all, and how many of them one page holds
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_total_counts_everything_that_matches_and_not_the_page(app: Application) {
    let line = |at: f64| Route::walking(&from([10.0 + at * 0.001, 60.0]));
    let skiing = Route {
        activity: "skiing",
        ..line(3.0)
    };
    World {
        routes: vec![
            line(0.0).named("Åsen", "asen"),
            line(1.0).named("Vann", "vann"),
            line(2.0).named("Vannet", "vannet"),
            skiing,
        ],
        outings: vec![outing(0, &[0], State::Followable), outing(2, &[0], State::Changed)],
    }
    .publish()
    .await;
    let total = async |mut body: Value| {
        body["box"] = around([10.0, 60.0], 0.02);
        body["limit"] = json!(1);
        let answer = found(&app, &body).await;

        answer["total"].as_u64().unwrap_or_else(|| panic!("{answer}"))
    };

    // The outing is all of its route: one result for both. The lapsed one is none.
    assert_eq!(total(json!({})).await, 3);
    assert_eq!(total(json!({ "activities": ["walking", "skiing"] })).await, 4);
    assert_eq!(total(json!({ "activities": ["skiing"] })).await, 1);
    assert_eq!(total(json!({ "text": "vann" })).await, 2);
    assert_eq!(total(json!({ "text": "fjell" })).await, 0);
    assert_eq!(total(json!({ "activities": [] })).await, 0);
    // And every answer of a chain says the same: `walked` holds it to what the pages come to.
    let area = around([10.0, 60.0], 0.02);
    let body = json!({ "box": area, "activities": ["walking", "skiing"], "limit": 3 });
    assert_eq!(walked(&app, &body).await.len(), 4);
    let body = json!({ "box": area, "text": "vann", "limit": 1 });
    assert_eq!(walked(&app, &body).await.len(), 2);
}

#[laravel::test]
async fn a_page_holds_twenty_unless_more_are_asked_for_up_to_a_thousand(app: Application) {
    let generation = World::default().publish().await.generation;
    spread(generation, 1, 1_001, 1, "10 + n * 0.00001", "60", "'Sti ' || n").await;
    db::query!("ANALYZE route_parts, route_edges, route_groups, route_identities, route_summaries, route_names")
        .statement()
        .await
        .expect("statistics");
    let area = around([10.0, 60.0], 0.02);

    for (body, rows) in [
        (json!({ "box": area }), 20),
        (json!({ "box": area, "limit": MOST_ROWS }), 1_000),
    ] {
        let answer = found(&app, &body).await;
        assert_eq!(results(&answer).len(), rows);
        assert_eq!(answer["total"], 1_001);
        assert!(answer["next_cursor"].is_string());
    }
    // A small answer first, and the rest after it at the largest: a cursor does not hold to the `limit`.
    let first = found(&app, &json!({ "box": area, "limit": 50 })).await;
    let body = json!({ "box": area, "limit": MOST_ROWS, "cursor": first["next_cursor"] });
    let rest = found(&app, &body).await;
    assert_eq!([results(&first).len(), results(&rest).len()], [50, 951]);
    assert_eq!(rest["total"], 1_001);
    assert!(rest.get("next_cursor").is_none(), "{}", rest["next_cursor"]);
    let ids: BTreeSet<String> = ids(&first).into_iter().chain(ids(&rest)).collect();
    assert_eq!(ids.len(), 1_001, "each once");
}

// ---------------------------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_full_page_stays_small(app: Application) {
    // Twenty rows with every key one row can have at once, each as long as the national file makes it: a name of
    // 64 bytes, the longest it holds, two special types, the most it gives a route, and a drawing of 32 places.
    let name = "Rundtur til Store Vassfjellvannet og Nordåsen om sommeren, øst";
    let mut world = World::default();
    for at in 0..21 {
        let start = [10.0 + f64::from(at) * 0.000_123_457, 60.000_123];
        let route = Route::walking(&zigzag(start, 32))
            .named(name, "rundtur sommer")
            .graded("graded", Some("demanding"))
            .special(&["mobility_impaired", "roller_skiing"]);
        world.routes.push(route);
        world.outings.push(Outing {
            start,
            finish: "return_same_way",
            ..outing(world.routes.len() - 1, &[0], State::Expired)
        });
    }
    world.publish().await;

    let response = ask(&app, &json!({ "box": around([10.03, 60.0], 0.02), "text": "rundtur" })).await;

    response.assert_status(200);
    let answer: Value = serde_json::from_str(&response.text()).expect("JSON");
    assert_eq!(results(&answer).len(), 20);
    let row = &results(&answer)[0];
    for key in [
        "route_id",
        "covers_route",
        "grade",
        "finish",
        "total_m",
        "one_way_m",
        "start",
        "reviewed_on",
        "follow_reason",
    ] {
        assert!(row.get(key).is_some(), "{key}: {row}");
    }
    assert_eq!(row["drawing"][0].as_array().expect("a line").len(), 64, "{row}");
    assert!(answer["next_cursor"].is_string());
    let bytes = response.text().len();
    // Pinned at what was measured and about half a per cent: a bigger number is a decision.
    assert!(bytes <= PAGE_BYTES, "{bytes} bytes");
}

/// Twenty full rows of outings, a cursor and the notice: 19,121 bytes measured. It was 22,565 while a row of several
/// names showed two of them, and 12,700 while the rows had short names, no grade or special types and a picture of
/// four numbers, which no real row is held to.
const PAGE_BYTES: usize = 19_200;

#[laravel::test]
async fn a_page_of_large_rows_is_cut_by_its_bytes_and_goes_on_after_the_last_sent(app: Application) {
    let name = "Å".repeat(60_000);
    let published = World {
        routes: (0..12)
            .map(|at| Route::walking(&from([10.0 + f64::from(at) * 0.001, 60.0])).named(&name, "a"))
            .collect(),
        ..World::default()
    }
    .publish()
    .await;
    let body = json!({ "box": around([10.005, 60.0], 0.02) });

    let response = ask(&app, &body).await;
    let answer: Value = serde_json::from_str(&response.text()).expect("JSON");
    assert!(response.text().len() <= MOST_BYTES, "{}", response.text().len());
    assert_eq!(answer["total"], 12);
    assert!(
        (1..12).contains(&results(&answer).len()),
        "cut: {}",
        results(&answer).len()
    );
    assert!(answer["next_cursor"].is_string());

    let all = walked(&app, &body).await;
    let told: BTreeSet<&str> = all.iter().filter_map(|row| row["id"].as_str()).collect();
    assert_eq!(
        (all.len(), told.len()),
        (published.routes.len(), published.routes.len())
    );
}

#[laravel::test]
async fn one_row_that_is_larger_than_a_page_is_still_told(app: Application) {
    let name = "a".repeat(MOST_BYTES + 1);
    World {
        routes: vec![
            Route::walking(&from([10.0, 60.0])).named(&name, "a"),
            Route::walking(&from([10.001, 60.0])),
        ],
        ..World::default()
    }
    .publish()
    .await;

    let all = walked(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;

    assert_eq!(all.len(), 2);
}

// ---------------------------------------------------------------------------------------------
// Names, the whole way from the source
// ---------------------------------------------------------------------------------------------

/// Stages, derives and publishes these trails, and answers the generation.
async fn from_the_source(trails: &[Trail]) -> i64 {
    let generation = derived_from(trails).await;
    shown(generation).await;

    generation
}

/// Stages and derives these trails, and answers the generation.
async fn derived_from(trails: &[Trail]) -> i64 {
    derived_against(trails, None).await
}

/// The same, held against the generation `baseline`, so that its routes keep their ids.
async fn derived_against(trails: &[Trail], baseline: Option<i64>) -> i64 {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let path = std::env::temp_dir().join(format!(
        "route-catalogue-{}-{}.zip",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    // One of each other family, far from the others: a file without one is refused.
    let far = [on(SKI, 901), on(CYCLE, 902), on(OTHER, 903)];
    let every: Vec<Trail> = trails.iter().cloned().chain(far).collect();
    fs::write(&path, zipped(&every)).expect("an archive");
    let limits = Limits {
        retry_delay: Duration::ZERO,
        ..Limits::default()
    };
    let staged = stage(Source::File(path.clone()), &std::env::temp_dir(), limits, baseline).await;
    fs::remove_file(&path).expect("the archive goes");
    let generation = staged.expect("staged").generation_id;
    derive(generation, Ceilings::default()).await.expect("derived");

    generation
}

/// Publishes a first generation, and answers the publication's sequence.
async fn shown(generation: i64) -> i64 {
    let overridden = ["first_publication".to_owned()];
    let verdict = publish::publish(
        generation,
        &overridden,
        "ticket 1",
        &Gates::default(),
        laravel::now().timestamp(),
    )
    .await
    .expect("a verdict");
    let Verdict::Published(sequence) = verdict else {
        panic!("published, not {verdict:?}")
    };

    sequence
}

/// The trail at `at`, of the route numbered `number`, under `name`.
fn trail(at: u32, number: &str, name: &'static str) -> Trail {
    Trail {
        number: number.to_owned(),
        name,
        ..on(FOOT, at)
    }
}

/// Where the trails of the source are.
fn around_the_trails() -> Value {
    let [longitude, latitude] =
        app::support::route_catalogue::projection::to_longitude_latitude([262_250.0, 6_650_000.0]);

    around([longitude, latitude], 0.05)
}

#[laravel::test]
async fn a_name_is_found_however_it_is_written_and_shown_as_the_source_has_it(app: Application) {
    from_the_source(&[
        trail(1, "1", "Østre Åsen–løypa"),
        // One number with two names, each on one of its segments: two routes.
        trail(3, "2", "Blåfjellstien"),
        trail(4, "2", "Sæterveien"),
    ])
    .await;
    let search = |text: &'static str| {
        let body = json!({ "box": around_the_trails(), "text": text });
        let app = &app;
        async move { found(app, &body).await }
    };

    for typed in [
        "Østre Åsen–løypa",
        "OSTRE AASEN",
        "østre   åsen, løypa",
        "aasen loy",
        "ost",
    ] {
        let answer = search(typed).await;
        assert_eq!(results(&answer).len(), 1, "{typed}: {answer}");
        assert_eq!(results(&answer)[0]["name"], "Østre Åsen–løypa");
        assert!(results(&answer)[0].get("matched_name").is_none(), "{answer}");
    }
    let answer = search("saeter").await;
    assert_eq!(results(&answer).len(), 1, "{answer}");
    let row = &results(&answer)[0];
    assert_eq!(row["label"], "named");
    assert_eq!(row["name"], "Sæterveien");
    // One or two letters are the beginning of a name and nothing else.
    assert_eq!(results(&search("bl").await).len(), 1);
    assert_eq!(results(&search("ve").await).len(), 0);
    assert_eq!(results(&search("vei").await).len(), 1);
}

#[laravel::test]
async fn a_text_is_letters_and_no_pattern(app: Application) {
    from_the_source(&[trail(1, "1", "Testløypa"), trail(3, "2", "Te%t_sti")]).await;
    let search = |text: &'static str| {
        let body = json!({ "box": around_the_trails(), "text": text });
        let app = &app;
        async move { results(&found(app, &body).await).len() }
    };

    // Marks alone are a text that no name has, and not no text.
    for typed in ["%", "_", "%%%", "\\", "'", "-"] {
        assert_eq!(search(typed).await, 0, "{typed}");
    }
    // Two words, each a part of both names, wherever it stands.
    assert_eq!(search("te%t").await, 2);
    assert_eq!(search("te%sti").await, 1, "the one written with it");
    // As a pattern it would be the beginning of the first.
    assert_eq!(search("t_s").await, 0);
    assert_eq!(search("testloypa%").await, 1);
    assert_eq!(search("'; DROP TABLE route_names; --").await, 0);
    assert_eq!(search("   ").await, 2, "blank is no text");
}

#[laravel::test]
async fn an_outing_is_found_by_and_called_by_its_routes_name_also_where_its_segments_leave_it_out(app: Application) {
    // One route with a name on one of its two segments.
    let generation = from_the_source(&[trail(3, "2", "Blåfjellstien"), trail(4, "2", "")]).await;
    let route = db::query!(
        "SELECT DISTINCT i.public_id FROM route_memberships m
           JOIN route_groups g ON g.generation_id = m.generation_id AND g.id = m.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE m.generation_id = {generation} AND m.number = '2'"
    )
    .scalar::<Uuid>()
    .await
    .expect("a query")
    .expect("the route");
    let mut reviews = Vec::new();
    let mut outings = Vec::new();
    for (at, name) in [(3, "Blåfjellstien"), (4, "")] {
        let document = walk(&trail(at, "2", name), route, None, None);
        let stored = store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
            .await
            .unwrap_or_else(|unfit| panic!("stored: {unfit:?}"));
        reviews.push(stored.review_id);
        outings.push(stored.outing.to_string());
    }
    publish_reviews(generation, &reviews).await;

    let answer = found(&app, &json!({ "box": around_the_trails(), "text": "blafjell" })).await;

    let found_ids: BTreeSet<String> = ids(&answer).into_iter().collect();
    assert_eq!(
        found_ids,
        BTreeSet::from([outings[0].clone(), outings[1].clone(), route.to_string()])
    );
    for row in results(&answer) {
        assert_eq!(
            (&row["label"], &row["name"]),
            (&json!("named"), &json!("Blåfjellstien")),
            "{row}"
        );
    }
    let nameless = read(&look(&app, &outings[1], "").await);
    assert_eq!(nameless["result"]["name"], "Blåfjellstien");
}

/// A list holds a named route and one that is called by its number, and not a path that has neither: that one is on the
/// map and opens. A maintainer is never told, and a number only where it names a route.
#[laravel::test]
async fn a_path_without_name_or_number_is_left_out_by_default_and_opens(app: Application) {
    let generation = from_the_source(&[
        trail(1, "1", "Testløypa"),
        trail(3, "12a", ""),
        trail(5, "F_19920701", ""),
    ])
    .await;
    let of = async |number: &str| {
        db::query!(
            "SELECT i.public_id FROM route_groups g JOIN route_identities i ON i.id = g.identity_id
              WHERE g.generation_id = {generation} AND g.number_key = {number}"
        )
        .scalar::<Uuid>()
        .await
        .expect("a query")
        .expect("the route")
        .to_string()
    };
    let (named, numbered, path) = (of("1").await, of("12a").await, of("F_19920701").await);

    let answer = found(&app, &json!({ "box": around_the_trails() })).await;

    assert_eq!(answer["total"], 2, "{answer}");
    assert_eq!(
        ids(&answer).into_iter().collect::<BTreeSet<_>>(),
        BTreeSet::from([named.clone(), numbered.clone()])
    );
    for row in results(&answer) {
        let is_numbered = row["id"] == numbered.as_str();
        assert_eq!(row["label"], if is_numbered { "numbered" } else { "named" }, "{row}");
        assert_eq!(row.get("number"), is_numbered.then(|| json!("12a")).as_ref(), "{row}");
        assert_eq!(row.get("name").is_some(), !is_numbered, "{row}");
    }

    // Found by its number, as it is typed and as the page calls it.
    for typed in ["12a", "12A", "Rute 12a"] {
        let answer = found(&app, &json!({ "box": around_the_trails(), "text": typed })).await;
        assert_eq!(ids(&answer), std::slice::from_ref(&numbered), "{typed}: {answer}");
        assert_eq!(answer["in_area"], 1, "{typed}: {answer}");
    }
    // A made-up number finds nothing, however it is typed.
    for typed in ["F_19920701", "19920701", "Rute F_19920701"] {
        let answer = found(&app, &json!({ "box": around_the_trails(), "text": typed })).await;
        assert_eq!(
            (ids(&answer).len(), &answer["total"]),
            (0, &json!(0)),
            "{typed}: {answer}"
        );
    }

    for (id, label, number) in [
        (&named, "named", None),
        (&numbered, "numbered", Some("12a")),
        (&path, "unnamed", None),
    ] {
        let response = look(&app, id, "").await;
        let said = response.text();
        let result = read(&response)["result"].clone();
        assert_eq!(result["label"], label);
        assert_eq!(result.get("number").and_then(Value::as_str), number, "{result}");
        for internal in ["Testlaget", "testlaget", "F_19920701"] {
            assert!(!said.contains(internal), "{internal}: {said}");
        }
    }

    // The operator's look says the number too.
    let printed = looked_up(&app, "12a", None).await;
    assert!(
        printed.contains("name         none, called by its number \"12a\"\n"),
        "{printed}"
    );
}

// ---------------------------------------------------------------------------------------------
// A name anywhere
// ---------------------------------------------------------------------------------------------

/// The area of these tests, and names in it and far from it.
fn here() -> Value {
    around([10.0, 60.0], 0.02)
}

#[laravel::test]
async fn a_name_is_looked_for_everywhere_and_what_is_in_the_area_comes_first(app: Application) {
    let far = [[13.0, 68.0], [13.002, 68.0]];
    let published = World {
        routes: vec![
            // Far off with the whole name, near with its beginning, farther off again with the whole name.
            Route::walking(&far).named("Kvernsti", "kvernsti"),
            Route::walking(&from([10.0, 60.01])).named("Kvernsti nord", "kvernsti nord"),
            Route::walking(&from([15.0, 69.0])).named("Kvernsti", "kvernsti"),
            Route::walking(&from([10.0, 60.0])).named("Elvestien", "elvestien"),
        ],
        ..World::default()
    }
    .publish()
    .await;
    let [far_one, near, farther, _] = published.routes[..] else {
        panic!("four routes");
    };

    let answer = found(&app, &json!({ "box": here(), "text": "kvernsti" })).await;

    // What is in the area comes before a better match elsewhere.
    assert_eq!(ids(&answer), [near, far_one, farther].map(|id| id.to_string()));
    assert_eq!((&answer["total"], &answer["in_area"]), (&json!(3), &json!(1)));
    // Elsewhere the marker is the line's point nearest the middle of the area, wherever that is.
    assert_eq!(results(&answer)[1]["marker"], json!(far[0]));
    assert_eq!(results(&answer)[1]["starts_inside"], false);

    // The pages go on from the area to elsewhere, and each says how many are in it.
    let mut body = json!({ "box": here(), "text": "kvernsti", "limit": 1 });
    assert_eq!(walked(&app, &body).await.len(), 3);
    body["cursor"] = found(&app, &body).await["next_cursor"].clone();
    assert_eq!(found(&app, &body).await["in_area"], 1);

    // Nothing in the area: said as none of them.
    let answer = found(&app, &json!({ "box": around([20.0, 70.0], 0.02), "text": "kvernsti" })).await;
    assert_eq!((&answer["total"], &answer["in_area"]), (&json!(3), &json!(0)));
    let answer = found(&app, &json!({ "box": here(), "text": "qzxvbnm" })).await;
    assert_eq!((&answer["total"], &answer["in_area"]), (&json!(0), &json!(0)));
    // Without a text, and for one of fewer than three letters, the area alone, and nothing is said of elsewhere.
    for body in [
        json!({ "box": here() }),
        json!({ "box": here(), "text": "kv" }),
        json!({ "box": here(), "text": "k v" }),
    ] {
        let answer = found(&app, &body).await;
        assert!(answer.get("in_area").is_none(), "{answer}");
        assert!(!ids(&answer).contains(&far_one.to_string()), "{answer}");
    }
}

#[laravel::test]
async fn a_name_of_too_much_to_look_at_is_looked_for_in_the_area_alone(_app: Application) {
    // Three routes of the name, of two segments each, one of them in the area.
    let route = |at: Point| {
        Route::walking(&from(at))
            .and(&from([at[0], at[1] + 0.001]))
            .named("Åsen", "asen")
    };
    World {
        routes: vec![route([10.0, 60.0]), route([20.0, 60.0]), route([20.0, 61.0])],
        ..World::default()
    }
    .publish()
    .await;
    let looked_in = async |nationwide: i64, parts: i64, candidates: i64| {
        let bounds = Bounds {
            nationwide,
            parts,
            candidates,
            ..Bounds::default()
        };
        match under(bounds, Some("asen")).await.expect("an outcome") {
            Outcome::Found(found) => (found.total, found.in_area),
            Outcome::TooBroad => panic!("too broad"),
        }
    };

    assert_eq!(looked_in(6, 100, 100).await, (3, Some(1)));
    // One segment, one part or one route more than may be looked at: the area alone, and not a refusal.
    assert_eq!(looked_in(5, 100, 100).await, (1, None));
    assert_eq!(looked_in(6, 5, 100).await, (1, None));
    assert_eq!(looked_in(6, 100, 3).await, (3, Some(1)));
    assert_eq!(looked_in(6, 100, 2).await, (1, None));
}

#[laravel::test]
async fn a_name_is_found_by_its_words_in_any_order_and_by_names_like_them(app: Application) {
    let at = |step: u32, name: &str, folded: &str| {
        Route::walking(&from([10.0 + f64::from(step) * 0.002, 60.0])).named(name, folded)
    };
    // The nearest to the middle has the poorest match, so that the order is the match's and not the distance's.
    let published = World {
        routes: vec![
            at(0, "Kvernsbuveten øst", "kvernsbuveten ost"),
            at(1, "Øst for Kvernsbuveten", "ost for kvernsbuveten"),
            at(2, "Kvernsbuveten øst rundt", "kvernsbuveten ost rundt"),
            at(3, "Kvernsbuveten", "kvernsbuveten"),
            at(4, "Grønnvassbrotet", "gronnvassbrotet"),
        ],
        ..World::default()
    }
    .publish()
    .await;
    let asked = |typed: &str| {
        let body = json!({ "box": here(), "text": typed });
        let (app, published) = (&app, &published);
        async move {
            let answer = found(app, &body).await;
            ids(&answer)
                .iter()
                .map(|id| {
                    published
                        .routes
                        .iter()
                        .position(|route| route.to_string() == *id)
                        .expect("a route of the world")
                })
                .collect::<Vec<_>>()
        }
    };

    // The whole name, its beginning, and then every word wherever it stands, nearest first.
    assert_eq!(asked("Kvernsbuveten øst").await, [0, 2, 1]);
    assert_eq!(asked("øst kvernsbuveten").await, [0, 1, 2]);
    // A letter missing, or one that is wrong: like it.
    assert_eq!(asked("kvernsbuvetn").await, [0, 1, 2, 3]);
    assert_eq!(asked("gronvasbrotet").await, [4]);
    assert_eq!(asked("kvernd").await, [0, 1, 2, 3]);
    // Each word has to be a part or like a part.
    assert_eq!(asked("kvernsbuvetn brotet").await, Vec::<usize>::new());
    // A word of fewer than four letters is a part of the name or nothing: "kvx" is like none.
    assert_eq!(asked("kvx").await, Vec::<usize>::new());
    assert_eq!(asked("ost kvx").await, Vec::<usize>::new());
    // Four letters are like a name only when nearly all of it is there: "kven" shares three of five with "kvern".
    assert_eq!(asked("kven").await, Vec::<usize>::new());
    for nonsense in ["qzxvbnm", "blorpfunk", "kvernxqzw"] {
        assert_eq!(asked(nonsense).await, Vec::<usize>::new(), "{nonsense}");
    }
}

#[laravel::test]
async fn a_cursor_made_before_results_elsewhere_is_stale(app: Application) {
    let (_, mut body) = a_first_page(&app, &two_outings()).await;
    let cursor = body["cursor"].as_str().expect("a cursor");
    let sealed = laravel::crypt::decrypt_string(cursor).expect("ours");
    let mut old: Value = serde_json::from_str(&sealed).expect("JSON");
    // As it was made: no word of elsewhere, and bound to the search without one of the order.
    old.as_object_mut()
        .expect("an object")
        .remove("elsewhere")
        .expect("said now");
    let area: [f64; 4] = serde_json::from_value(body["box"].clone()).expect("four numbers");
    let was = serde_json::to_vec(&(area.map(f64::to_bits), None::<String>, ["walking"])).expect("JSON");
    old["binding"]["search"] = json!(
        Sha256::digest(was)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    );
    body["cursor"] = json!(laravel::crypt::encrypt_string(&old.to_string()).expect("sealed"));

    refused(&ask(&app, &body).await, 409, Some("api.error.search_stale"));
}

// ---------------------------------------------------------------------------------------------
// What one search looks at
// ---------------------------------------------------------------------------------------------

/// What [`search`] makes of an area under bounds, asked as the handler asks it.
async fn under(bounds: Bounds, text: Option<&str>) -> laravel::Result<Outcome> {
    let criteria = Search {
        paths: false,
        area: Area::new([9.96, 59.99, 10.04, 60.01]).expect("an area"),
        text: text.map(str::to_owned),
        activities: vec![Activity::Walking],
        grades: Vec::new(),
    };

    publish::read(laravel::now().timestamp(), async |publication| {
        search(&publication.expect("published"), &criteria, None, 21, bounds).await
    })
    .await
}

fn count(outcome: laravel::Result<Outcome>) -> Option<usize> {
    match outcome.expect("an outcome") {
        Outcome::Found(found) => Some(found.results.len()),
        Outcome::TooBroad => None,
    }
}

/// Parallel workers take shared memory from one pool: ten readers of the densest box emptied it and got `500`.
#[laravel::test]
async fn a_search_asks_for_no_parallel_workers(_app: Application) {
    World {
        routes: vec![Route::walking(&from([10.0, 60.0]))],
        ..World::default()
    }
    .publish()
    .await;
    assert_eq!(count(under(Bounds::default(), None).await), Some(1));

    // The test's transaction is the search's, so what that set for itself still stands.
    let workers = db::query!("SELECT current_setting('max_parallel_workers_per_gather')")
        .scalar::<String>()
        .await
        .expect("a setting");
    assert_eq!(workers.as_deref(), Some("0"));
}

#[laravel::test]
async fn a_search_is_refused_past_its_bounds_and_not_cut_short(_app: Application) {
    // Six parts of three routes in the area, one of them of a name.
    let route = |at: f64| Route::walking(&from([at, 60.0])).and(&from([at, 60.001]));
    World {
        routes: vec![route(10.0), route(10.002), route(10.004).named("Åsen", "asen")],
        ..World::default()
    }
    .publish()
    .await;
    let bounds = |parts, candidates| Bounds {
        parts,
        candidates,
        ..Bounds::default()
    };

    assert_eq!(count(under(bounds(6, 3), None).await), Some(3));
    assert_eq!(count(under(bounds(5, 3), None).await), None);
    assert_eq!(count(under(bounds(6, 2), None).await), None);
    // A name of few parts is looked up by it, however many the area holds.
    assert_eq!(count(under(bounds(2, 3), Some("asen")).await), Some(1));
    // And one of more parts than a search looks at, by the area, which holds more still.
    assert_eq!(count(under(bounds(1, 3), Some("asen")).await), None);

    // A name carried far and wide is looked for in the area alone, and only what has it is told.
    let mut routes: Vec<Route> = (0..6)
        .map(|_| Route::walking(&from([20.0, 60.0])).named("Åsen", "asen"))
        .collect();
    routes.push(Route::walking(&from([10.0, 60.0])).named("Åsen", "asen"));
    routes.push(Route::walking(&from([10.002, 60.0])).named("Vann", "vann"));
    World {
        routes,
        ..World::default()
    }
    .publish()
    .await;
    assert_eq!(count(under(bounds(3, 3), Some("asen")).await), Some(1));

    // A route can have segments without its name. Looked up by the name, all of it has to fit, also what lies far
    // outside the area: what is cut off there is not seen to be missing.
    let mut partly = Route::walking(&from([10.0, 60.0])).named("Åsen", "asen");
    for step in 1..6 {
        partly = partly.and(&from([30.0 + f64::from(step) * 0.002, 60.0]));
    }
    World {
        routes: vec![partly],
        ..World::default()
    }
    .publish()
    .await;
    assert_eq!(count(under(bounds(6, 3), Some("asen")).await), Some(1));
    assert_eq!(count(under(bounds(5, 3), Some("asen")).await), None);
    assert_eq!(count(under(bounds(1, 3), Some("asen")).await), None);
}

// ---------------------------------------------------------------------------------------------
// At the catalogue's size
// ---------------------------------------------------------------------------------------------

/// `routes` routes of `segments` parts each, the `n`th route's `s`th part beginning where the two expressions say
/// (of `n` and `s`), and 100 to 150 m long.
async fn spread(generation: i64, first: i32, routes: i32, segments: i32, x: &str, y: &str, name: &str) {
    // The test's transaction is also the searches', and one before this left its two seconds on it: far too short for so many
    // rows on a busy machine.
    db::query!("SELECT set_config('statement_timeout', '0', true)")
        .statement()
        .await
        .expect("no limit");
    let last = first + routes - 1;
    let feature = "(n * 100 + s)";
    for statement in [
        format!(
            "INSERT INTO route_identities (public_id, source, family, key_hash, maintainer_key, number_key, content_hash)
             SELECT md5('r' || n)::uuid, '{SOURCE}', 1, sha256(convert_to(n::text, 'UTF8')), 'm', n::text, '\\x00'
               FROM generate_series({first}, {last}) n"
        ),
        format!(
            "INSERT INTO route_groups (generation_id, id, identity_id, family, key_hash, maintainer_key, number_key)
             SELECT {generation}, i.number_key::int, i.id, 1, i.key_hash, 'm', i.number_key
               FROM route_identities i WHERE i.number_key::int BETWEEN {first} AND {last}"
        ),
        format!(
            "INSERT INTO route_summaries (generation_id, group_id, activity, special_types, label, name, name_count,
                    grade_state, shape, section_count, west, south, east, north, drawing)
             SELECT {generation}, n, 'walking', '{{}}', 'named', {name}, 1, 'ungraded', 'sections', {segments},
                    10, 60, 10.1, 60.1, '[[0,0,240,240]]'
               FROM generate_series({first}, {last}) n"
        ),
        format!(
            "INSERT INTO route_features (generation_id, id, identity_hash, namespace, local_id, family, content_hash,
                    line_hash, line_source)
             SELECT {generation}, {feature}, sha256(convert_to({feature}::text, 'UTF8')), 'urn:volume',
                    {feature}::text, 1, '\\x00', '\\x00', ST_SetSRID(ST_MakeLine(ST_MakePoint(0, 0),
                    ST_MakePoint(1, 1)), 25833)
               FROM generate_series({first}, {last}) n, generate_series(0, {segments} - 1) s"
        ),
        format!(
            "INSERT INTO route_parts (generation_id, feature_id, part, line)
             SELECT {generation}, {feature}, 0,
                    ST_SetSRID(ST_MakeLine(ST_MakePoint({x}, {y}), ST_MakePoint({x} + 0.002, {y} + 0.0005)), 4326)
               FROM generate_series({first}, {last}) n, generate_series(0, {segments} - 1) s"
        ),
        format!(
            "INSERT INTO route_edges (generation_id, group_id, feature_id)
             SELECT {generation}, n, {feature}
               FROM generate_series({first}, {last}) n, generate_series(0, {segments} - 1) s"
        ),
        format!(
            "INSERT INTO route_names (generation_id, group_id, ordinal, name, feature_count, folded, feature_ids)
             SELECT {generation}, n, 0, {name}, {segments}, lower({name}),
                    ARRAY(SELECT n * 100 + s FROM generate_series(0, {segments} - 1) s)
               FROM generate_series({first}, {last}) n"
        ),
    ] {
        db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement.clone())).statement().await)
            .await
            .unwrap_or_else(|error| panic!("{error}: {statement}"));
    }
}

/// A catalogue of 155,000 parts, written by the database itself.
///
/// * **Dense:** 6,000 routes of 10 parts in a town's box at 10, 60: about what the densest 200 km square of the
///   national file holds.
/// * **Sparse:** 8,000 routes of 10 parts over the whole country north of it.
/// * **Edge:** 100 routes of 100 parts, each a route's ground on the western edge of a box at 20, 65.
/// * **Overlapping:** 500 routes on one and the same ground at 25, 70.
/// * **Far start:** one outing whose line passes 15, 62 and whose start is 100 km from there.
async fn volume() -> i64 {
    let empty = World::default().publish().await;
    let generation = empty.generation;
    spread(
        generation,
        1,
        6_000,
        10,
        "10 + (n % 100) * 0.001 + s * 0.0001",
        "60 + (n / 100) * 0.001",
        "'Tettsti ' || n",
    )
    .await;
    spread(
        generation,
        6_001,
        8_000,
        10,
        "5 + (n % 200) * 0.1 + s * 0.002",
        "63 + ((n - 6001) / 200) * 0.1",
        "'Fjernsti ' || n",
    )
    .await;
    spread(
        generation,
        14_001,
        100,
        100,
        "19.999",
        "65 + (n - 14001) * 0.0001 + s * 0.000001",
        "'Kantsti ' || n",
    )
    .await;
    spread(generation, 14_101, 500, 1, "25", "70", "'Lik sti ' || n").await;
    spread(generation, 14_601, 1, 1, "15", "62", "'Langt borte'").await;
    let identity = one_id("SELECT identity_id FROM route_groups ORDER BY id DESC LIMIT 1").await;
    let far = Outing {
        start: [15.0, 61.1],
        ..outing(0, &[0], State::Followable)
    };
    let (_, review) = add_outing(
        generation,
        identity,
        &Route::walking(&from([15.0, 62.0])),
        &far,
        &[1_460_100],
    )
    .await;
    publish_reviews(generation, &[review]).await;
    db::query!("ANALYZE route_parts, route_edges, route_groups, route_identities, route_summaries, route_names")
        .statement()
        .await
        .expect("statistics");

    generation
}

#[laravel::test]
async fn at_the_catalogues_size_a_search_answers_or_refuses(app: Application) {
    let generation = volume().await;
    let parts = one_id(&format!(
        "SELECT count(*) FROM route_parts WHERE generation_id = {generation}"
    ))
    .await;
    assert!(parts >= 150_000, "{parts}");
    let near = |point: Point, text: Option<&str>| {
        let mut body = json!({ "box": around(point, 0.1) });
        if let Some(text) = text {
            body["text"] = json!(text);
        }

        body
    };

    // Dense: answered, all of it counted.
    let answer = found(&app, &near([10.05, 60.03], None)).await;
    assert_eq!(answer["total"], 6_000);
    // With as much again it is more than a search looks at: refused, and found by a name that few have.
    spread(
        generation,
        15_001,
        5_000,
        10,
        "10 + (n % 100) * 0.001 + s * 0.0001",
        "60 + ((n - 15001) / 100) * 0.001",
        "'Tettsti ' || n",
    )
    .await;
    db::query!("ANALYZE route_parts, route_edges, route_groups, route_identities, route_summaries, route_names")
        .statement()
        .await
        .expect("statistics");
    refused(
        &ask(&app, &near([10.05, 60.03], None)).await,
        409,
        Some("api.error.search_too_broad"),
    );
    refused(
        &ask(&app, &near([10.05, 60.03], Some("tettsti"))).await,
        409,
        Some("api.error.search_too_broad"),
    );
    let answer = found(&app, &near([10.05, 60.03], Some("tettsti 4711"))).await;
    assert_eq!(results(&answer).len(), 1);
    assert_eq!(results(&answer)[0]["name"], "Tettsti 4711");
    // A name of over a thousand parts where the area alone holds too much: still found by the name.
    let answer = found(&app, &near([10.05, 60.03], Some("tettsti 47"))).await;
    assert_eq!(results(&answer).len(), 20);
    // A name that 80,000 parts have, where few are: looked for in the area.
    let answer = found(&app, &near([10.0, 64.0], Some("fjernsti"))).await;
    assert!(!results(&answer).is_empty());
    assert!(
        results(&answer)
            .iter()
            .all(|row| row["name"].as_str().is_some_and(|name| name.starts_with("Fjernsti "))),
        "{answer}"
    );

    // Sparse, edge, overlapping: twenty of each, and more after them.
    for (point, half) in [([10.0, 64.0], 0.3), ([20.199, 65.005], 0.1), ([25.0, 70.0], 0.1)] {
        let body = json!({ "box": around(point, half) });
        let answer = found(&app, &body).await;
        assert_eq!(results(&answer).len(), 20, "{point:?}");
        assert!(answer["next_cursor"].is_string());
        let mut second = body;
        second["cursor"] = answer["next_cursor"].clone();
        let after = found(&app, &second).await;
        assert!(ids(&after).iter().all(|id| !ids(&answer).contains(id)));
    }
    // Far start: found by its line, which is what is near.
    let answer = found(&app, &near([15.0, 62.0], None)).await;
    let row = &results(&answer)[0];
    assert_eq!((&row["kind"], &row["starts_inside"]), (&json!("outing"), &json!(false)));
    assert_eq!(row["start"], json!([15.0, 61.1]));

    // And the statement is stopped when it runs too long, which is told apart from a fault.
    let quick = Bounds {
        parts: 1_000_000,
        candidates: 1_000_000,
        time: Duration::from_millis(1),
        ..Bounds::default()
    };
    let criteria = Search {
        paths: false,
        area: Area::new([9.9, 59.9, 10.2, 60.2]).expect("an area"),
        text: None,
        activities: vec![Activity::Walking],
        grades: Vec::new(),
    };
    let error = publish::read(laravel::now().timestamp(), async |publication| {
        search(&publication.expect("published"), &criteria, None::<Position>, 21, quick).await
    })
    .await
    .expect_err("out of time");
    assert!(ran_out_of_time(&error), "{error}");
    // Which the route answers as a search that is too broad, and not as a fault.
    let told = or_too_broad(Err(error)).expect("an answer");
    assert_eq!(told.status(), 409);
    assert!(or_too_broad(Err(laravel::Error::from(std::io::Error::other("lost")))).is_err());
}

#[laravel::test]
async fn an_error_of_the_database_says_nothing_of_what_was_asked(app: Application) {
    World {
        routes: vec![Route::walking(&from([10.123_456, 60.654_321])).named("Hemmelig sti", "hemmelig sti")],
        ..World::default()
    }
    .publish()
    .await;
    // Functions of the search's, replaced by ones whose errors repeat what they are given.
    for statement in [
        "CREATE SCHEMA trap_text",
        "CREATE SCHEMA trap_box",
        "CREATE FUNCTION trap_text.starts_with(name text, asked text) RETURNS boolean LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'no % for %', asked, name; END $$",
        "CREATE FUNCTION trap_box.st_makeenvelope(a float8, b float8, c float8, d float8, e integer)
         RETURNS public.geometry LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'no box % % % %', a, b, c, d; END $$",
    ] {
        db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement)).statement().await)
            .await
            .expect("a trap");
    }
    let body = json!({ "box": [10.111_111, 60.611_111, 10.222_222, 60.699_999], "text": "hemmelig" });
    let is_silent = |failure: &Failure| {
        let logged = format!("{failure} {failure:?}");

        // The trap fired, and nothing of its words is kept.
        failure.detail.as_deref() == Some("P0001")
            && ["hemmelig", "10.1", "60.6", "no "]
                .iter()
                .all(|word| !logged.contains(word))
    };

    // One trap at a time: of the text, and of the area.
    for path in ["trap_text, pg_catalog, public", "trap_box, public"] {
        db::query!("SELECT set_config('search_path', {path}, true)")
            .statement()
            .await
            .expect("a path");
        ask(&app, &body).await.assert_status(500).assert_error_where(is_silent);
    }
}

// ---------------------------------------------------------------------------------------------
// The preview and the line to follow
// ---------------------------------------------------------------------------------------------

async fn look(app: &Application, id: impl Display, query: &str) -> TestResponse {
    app.get(format!("/api/routes/{id}{query}")).with_ip(address()).await
}

async fn line_of(app: &Application, id: impl Display, revision: i64) -> TestResponse {
    look(app, id, &format!("/geometry?revision={revision}")).await
}

/// The answer to a preview or a line that holds, which says nothing it may not.
fn read(response: &TestResponse) -> Value {
    response.assert_status(200);
    response.assert_header("cache-control", "private, no-store");
    response.assert_header_missing("set-cookie");
    let text = response.text();
    for secret in SECRETS {
        assert!(!text.contains(secret), "catalogue error exposed a private field");
    }
    // `maintainer` is also a code of what a start rests on: anywhere else it is the maintainer's own.
    let others = text.replace(r#""start_evidence":"maintainer""#, "");
    for key in [
        "generation",
        "review_id",
        "feature",
        "local_id",
        "reviewer",
        "reference",
        "operator",
        "maintainer",
    ] {
        assert!(!others.contains(&format!("\"{key}")), "{key} in {text}");
    }
    assert!(text.len() <= 64 << 10 || text.contains("\"line\":"), "{}", text.len());

    serde_json::from_str(&text).expect("JSON")
}

fn drawn(lines: &Value) -> Vec<Vec<Point>> {
    serde_json::from_value(lines.clone()).unwrap_or_else(|_| panic!("lines: {lines}"))
}

/// The places of every line of a preview, the whole and the stretch.
fn vertices(answer: &Value) -> usize {
    ["lines", "detail"]
        .iter()
        .filter_map(|key| answer["preview"].get(key))
        .flat_map(drawn)
        .map(|line| line.len())
        .sum()
}

/// A search result as a preview tells it: without what only a place in a list has.
fn as_previewed(row: &Value) -> Value {
    let mut told = row.clone();
    let fields = told.as_object_mut().expect("a result");
    for key in ["marker", "part", "starts_inside", "drawing"] {
        fields.remove(key);
    }

    told
}

/// To six decimals, as pictures are told.
fn rounded(line: &[Point]) -> Vec<Point> {
    line.iter()
        .map(|point| point.map(|degrees| (degrees * 1e6).round() / 1e6))
        .collect()
}

fn rounded_lines(lines: &[Vec<Point>]) -> Vec<Vec<Point>> {
    lines.iter().map(|line| rounded(line)).collect()
}

/// Whether one line has the other in it, place after place.
fn holds_piece(line: &[Point], piece: &[Point]) -> bool {
    let piece = rounded(piece);

    rounded(line).windows(piece.len()).any(|window| window == piece)
}

/// The places of a line that is followed, against those wanted: to about a centimetre.
fn assert_followed(told: &Value, wanted: &[Point]) {
    let told: Vec<Point> = serde_json::from_value(told.clone()).expect("a line");
    assert_eq!(told.len(), wanted.len(), "{told:?}");
    for (told, wanted) in told.iter().zip(wanted) {
        assert!(
            (told[0] - wanted[0]).abs() < 2e-7 && (told[1] - wanted[1]).abs() < 2e-7,
            "{told:?} {wanted:?}"
        );
    }
}

/// An outing of `route` over these segments that begins where its way does.
fn outing_of(world: &World, route: usize, segments: &[usize], backwards: &'static [usize], state: State) -> Outing {
    let outing = Outing {
        backwards,
        ..outing(route, segments, state)
    };

    Outing {
        start: outing.way(&world.routes[route])[0],
        ..outing
    }
}

/// A second review of an outing of a publication, shown in the first's place: to be looked at again on `recheck`,
/// and saying its way is `more_m` longer than it is.
async fn reviewed_again(published: &Published, at: usize, recheck: &str, more_m: f64) -> i64 {
    let first = published.reviews[at];
    let recheck = recheck.to_owned();
    let review = db::query!(
        "INSERT INTO route_reviews (outing_id, version, document, remarks, fingerprint, recheck_on, generation_id)
         SELECT outing_id, 2, document, remarks, fingerprint, {recheck}::date, generation_id
           FROM route_reviews WHERE id = {first}
         RETURNING id"
    )
    .scalar::<i64>()
    .await
    .expect("a query")
    .expect("a review");
    db::query!(
        "INSERT INTO route_outing_outcomes
         SELECT generation_id, {review}, lapse, feature_ids, reversed, label, name, special_types, grade_state, grade,
                one_way_m, total_m + {more_m}, point_count, line_bytes, west, south, east, north, drawing, preview,
                marked_drawing, marked_preview, marked_partial
           FROM route_outing_outcomes WHERE review_id = {first}"
    )
    .insert()
    .await
    .expect("an outcome");
    let mut reviews = published.reviews.clone();
    reviews[at] = review;

    publish_reviews(published.generation, &reviews).await
}

const RING: [Point; 5] = [
    [10.0, 60.0],
    [10.001, 60.0],
    [10.001, 60.001],
    [10.0, 60.001],
    [10.0, 60.0],
];

const BENT: [Point; 3] = [[10.01, 60.0], [10.011, 60.0005], [10.012, 60.0]];

#[laravel::test]
async fn a_preview_says_what_the_search_says_and_draws_the_whole(app: Application) {
    let route = Route::walking(&[[10.0, 60.0], [10.001, 60.0004], [10.002, 60.0]])
        .and(&from([10.004, 60.0]))
        .named("Åsen", "asen");
    let published = World {
        routes: vec![route.clone()],
        ..World::default()
    }
    .publish()
    .await;
    let (id, revision) = (published.routes[0], published.sequence);
    let search = found(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;
    let row = &results(&search)[0];
    let query = format!("?revision={revision}&part={}", row["part"]);

    let answer = read(&look(&app, id, &query).await);

    // Registration follows the durable identity's date in Oslo, even at midnight in summer.
    let mut wanted = as_previewed(row);
    wanted["added_on"] = json!("2024-07-01");
    wanted["segment_count"] = json!(2);
    wanted["mapped_m"] = json!(
        route
            .segments
            .iter()
            .flatten()
            .map(|line| length_m(line))
            .sum::<f64>()
            .round() as i64
    );
    assert_eq!(answer["result"], wanted);
    assert_eq!(answer["revision"], revision.to_string());
    assert_eq!(answer["notice"], search["notice"]);
    // All of it lies within the window around the piece: there is no closer stretch.
    let lines: Vec<Vec<Point>> = route.segments.concat();
    assert_eq!(drawn(&answer["preview"]["lines"]), rounded_lines(&lines));
    assert_eq!(answer["preview"]["partial"], false);
    assert!(answer["preview"].get("detail").is_none(), "{answer}");
    assert_eq!(read(&look(&app, id, "").await), answer);

    // A guest and an account get the same, and no token is read.
    let user = create!(User::factory() { username: "mari".to_owned() })
        .await
        .expect("an account");
    let token = ApiToken::issue(&user, Some("phone")).await.expect("a token");
    let guest = look(&app, id, "").await.text();
    for token in [token.as_str(), "tl_dead"] {
        let signed_in = app
            .get(format!("/api/routes/{id}"))
            .with_ip(address())
            .token(token)
            .await;
        assert_eq!(signed_in.text(), guest);
    }
}

#[laravel::test]
async fn an_outings_preview_tells_what_is_needed_before_going_and_nothing_of_the_review(app: Application) {
    let mut world = World {
        routes: vec![
            Route::walking(&[[10.0, 60.0], [10.001, 60.0004], [10.002, 60.0]])
                .and(&[[10.003, 60.0004], [10.002, 60.0]])
                .named("Åsen", "asen"),
        ],
        ..World::default()
    };
    // The second segment is gone against the way it is drawn.
    world.outings = vec![outing_of(&world, 0, &[0, 1], &[1], State::Followable)];
    let way = world.outings[0].way(&world.routes[0]);
    let published = world.publish().await;
    let search = ask(&app, &json!({ "box": around([10.0, 60.0], 0.02) })).await;
    let row = results(&read(&search))[0].clone();

    let answer = read(&look(&app, published.outings[0], "").await);

    let mut wanted = as_previewed(&row);
    wanted["added_on"] = json!("2025-02-01");
    wanted["end"] = json!(way[way.len() - 1]);
    wanted["start_evidence"] = json!("visited");
    wanted["access"] = json!("parking");
    wanted["restrictions"] = json!(["no_dogs", "fee"]);
    wanted["recheck_on"] = json!("2999-01-01");
    assert_eq!(answer["result"], wanted);
    assert_eq!(answer["result"]["route_id"], published.routes[0].to_string());
    // In the direction it is gone.
    assert_eq!(
        drawn(&answer["preview"]["lines"]),
        rounded_lines(std::slice::from_ref(&way))
    );
    assert_eq!(answer["preview"]["partial"], false);
    // The route's own preview, which the outing that covers it stands for in a list.
    let route = read(&look(&app, published.routes[0], "").await);
    assert_eq!(route["result"]["kind"], "route");
    assert_eq!(route["result"]["follow_reason"], "catalogue.follow.sections", "{route}");
    assert!(route["result"].get("start").is_none(), "{route}");
}

#[laravel::test]
async fn a_routes_preview_names_its_outings_that_have_something_to_show(app: Application) {
    let mut world = World {
        routes: vec![
            Route::walking(&from([10.0, 60.0])).and(&from([10.002, 60.0])),
            Route::walking(&from([10.0, 60.001])),
        ],
        ..World::default()
    };
    world.outings = vec![
        // Of a part of it: after those that are all of it, though its review is the oldest.
        outing_of(&world, 0, &[0], &[], State::Followable),
        // One of them goes partly by boat.
        Outing {
            by_boat_m: Some(120.4),
            ..outing_of(&world, 0, &[0, 1], &[], State::Expired)
        },
        Outing {
            finish: "return_same_way",
            ..outing_of(&world, 0, &[0, 1], &[], State::Suspended)
        },
        outing_of(&world, 0, &[0, 1], &[], State::Changed),
        outing_of(&world, 0, &[0, 1], &[], State::NotJudged),
        outing_of(&world, 0, &[0, 1], &[], State::SuspendedAndChanged),
    ];
    let published = world.publish().await;
    let answer = read(&look(&app, published.routes[0], "").await);
    assert_eq!(answer["result"]["outings"][0]["crossing_m"], 120, "{answer}");

    let mut wanted = Vec::new();
    // One that has run out goes over all of it still, and stands for it no more.
    for (at, covers) in [(1, false), (2, true), (0, false)] {
        let id = published.outings[at];
        let own = read(&look(&app, id, "").await)["result"].clone();
        assert!(own.get("outings").is_none(), "{own}");
        assert_eq!(own["covers_route"], covers);
        let mut told = json!({
            "id": id.to_string(),
            "covers_route": covers,
            "finish": own["finish"],
            "total_m": own["total_m"],
        });
        if let Some(crossing_m) = own.get("crossing_m") {
            told["crossing_m"] = crossing_m.clone();
        }
        wanted.push(told);
    }
    assert_eq!(answer["result"]["outings"], json!(wanted));
    // The other route has none, and says nothing of it.
    let other = read(&look(&app, published.routes[1], "").await);
    assert!(other["result"].get("outings").is_none(), "{other}");

    // Never more than eight, however many there are.
    let mut world = World {
        routes: vec![Route::walking(&BENT)],
        ..World::default()
    };
    world.outings = (0..9)
        .map(|_| outing_of(&world, 0, &[0], &[], State::Followable))
        .collect();
    let published = world.publish().await;
    let answer = read(&look(&app, published.routes[0], "").await);
    let told: Vec<&str> = answer["result"]["outings"]
        .as_array()
        .expect("outings")
        .iter()
        .map(|outing| outing["id"].as_str().expect("an id"))
        .collect();
    let first: Vec<String> = published.outings[..8].iter().map(ToString::to_string).collect();
    assert_eq!(told, first);
}

/// An answer without what is new each time (ids, the publication's number, the source's time), its numbers as numbers.
fn lasting(answer: &Value) -> Value {
    match answer {
        Value::Object(fields) => fields
            .iter()
            .filter(|(name, _)| !["id", "route_id", "revision", "source_updated", "added_on"].contains(&name.as_str()))
            .map(|(name, value)| (name.clone(), lasting(value)))
            .collect(),
        Value::Array(items) => items.iter().map(lasting).collect(),
        Value::Number(number) => json!(number.as_f64()),
        other => other.clone(),
    }
}

#[laravel::test]
async fn an_outing_ends_where_it_finishes_or_turns_and_its_line_goes_all_the_way(app: Application) {
    let mut world = World {
        routes: vec![Route::walking(&RING), Route::walking(&BENT)],
        ..World::default()
    };
    world.outings = vec![
        Outing {
            finish: "loop",
            ..outing_of(&world, 0, &[0], &[], State::Followable)
        },
        Outing {
            finish: "return_same_way",
            ..outing_of(&world, 1, &[0], &[], State::Followable)
        },
        outing_of(&world, 1, &[0], &[0], State::Followable),
    ];
    let published = world.publish().await;
    let revision = published.sequence;
    let back = [BENT[0], BENT[1], BENT[2], BENT[1], BENT[0]];
    let turned = [BENT[2], BENT[1], BENT[0]];
    let out_m = length_m(&BENT);
    let mut served = Vec::new();

    for (at, finish, shape, end, total_m, line, turns_at) in [
        (0, "loop", "loop", RING[0], length_m(&RING), &RING[..], Value::Null),
        (1, "return_same_way", "line", BENT[2], 2.0 * out_m, &back[..], json!(2)),
        (2, "one_way", "line", BENT[0], out_m, &turned[..], Value::Null),
    ] {
        let id = published.outings[at];
        let preview = read(&look(&app, id, "").await);
        let result = &preview["result"];
        assert_eq!(
            (&result["finish"], &result["shape"], &result["end"], &result["follow"]),
            (&json!(finish), &json!(shape), &json!(end), &json!(true)),
            "{result}"
        );
        assert_eq!(result["total_m"], total_m.round() as i64);
        assert_eq!(result.get("one_way_m").is_none(), finish == "loop", "{result}");

        let followed = read(&line_of(&app, id, revision).await);
        assert_followed(&followed["line"], line);
        assert_eq!(
            followed.get("turns_at").unwrap_or(&Value::Null),
            &turns_at,
            "{followed}"
        );
        assert_eq!(
            (&followed["id"], &followed["route_id"], &followed["revision"]),
            (
                &json!(id.to_string()),
                &result["route_id"],
                &json!(revision.to_string())
            )
        );
        assert_eq!(
            (&followed["activity"], &followed["finish"], &followed["total_m"]),
            (&json!("walking"), &json!(finish), &result["total_m"])
        );
        assert_eq!(followed.get("one_way_m"), result.get("one_way_m"));
        assert_eq!(followed["notice"], preview["notice"]);
        served.push(json!({ "preview": preview, "line": followed }));
    }

    // What the page's own test follows (`tests/unit/route-follow.test.ts`) is what the server answers.
    let kept: Value = serde_json::from_str(include_str!("fixtures/route-outings.json")).expect("the fixture");
    for (now, kept) in served.iter().zip(kept.as_array().expect("a list")) {
        assert_eq!(lasting(now), lasting(kept));
    }
    assert_eq!(Some(served.len()), kept.as_array().map(Vec::len));
}

#[laravel::test]
async fn a_suspended_outing_tells_neither_where_it_starts_nor_which_way_it_goes(app: Application) {
    let mut ring = Route::walking(&[[10.0, 60.0], [10.002, 60.0], [10.002, 60.001]]).and(&[
        [10.002, 60.001],
        [10.0, 60.001],
        [10.0, 60.0],
    ]);
    // A name to one half.
    ring.names = vec![Name {
        written: "Sør".to_owned(),
        folded: "sor".to_owned(),
        segments: vec![0],
    }];
    let mut world = World {
        routes: vec![ring, Route::walking(&BENT)],
        ..World::default()
    };
    let around_the_ring = |segments: &[usize], backwards| Outing {
        finish: "loop",
        ..outing_of(&world, 0, segments, backwards, State::Suspended)
    };
    let outings = vec![
        around_the_ring(&[0, 1], &[]),
        around_the_ring(&[1, 0], &[0, 1]),
        around_the_ring(&[1, 0], &[]),
        outing_of(&world, 1, &[0], &[], State::Suspended),
        outing_of(&world, 1, &[0], &[0], State::Suspended),
    ];
    world.outings = outings;
    let published = world.publish().await;

    let mut told = Vec::new();
    for &id in &published.outings {
        let answer = read(&look(&app, id, "").await);
        let result = &answer["result"];
        for key in ["start", "end", "start_evidence", "access", "reviewed_on", "recheck_on"] {
            assert!(result.get(key).is_none(), "{key}: {result}");
        }
        assert_eq!(result["follow"], false);
        assert_eq!(result["follow_reason"], "catalogue.follow.suspended");
        assert_eq!(result["restrictions"], json!(["no_dogs", "fee"]));
        assert!(result["finish"].is_string() && result["total_m"].is_u64(), "{result}");
        told.push(answer["preview"].clone());
        refused(
            &line_of(&app, id, published.sequence).await,
            409,
            Some("catalogue.follow.suspended"),
        );
    }

    // Served from what is kept of its segments and not of its way: whichever way round and wherever from.
    let search = found(&app, &json!({ "box": around([10.001, 60.0005], 0.01) })).await;
    let rows: Vec<Value> = published.outings[..3]
        .iter()
        .map(|id| {
            let mut row = results(&search)
                .iter()
                .find(|row| row["id"] == id.to_string())
                .expect("in the list")
                .clone();
            row.as_object_mut().expect("a row").remove("id");
            row
        })
        .collect();
    assert_eq!(rows[0], rows[1]);
    assert_eq!(rows[0], rows[2]);
    assert_eq!(told[0], told[1]);
    assert_eq!(told[0], told[2]);
    assert_eq!(told[3], told[4]);
    assert_eq!(drawn(&told[3]["lines"]), [BENT.to_vec()]);
}

/// An outing all the way round, its segments as listed and these of them backwards.
fn round_of(world: &World, backwards: &'static [usize], state: State) -> Outing {
    let segments: Vec<usize> = (0..world.routes[0].segments.len()).collect();

    Outing {
        finish: "loop",
        ..outing_of(world, 0, &segments, backwards, state)
    }
}

#[laravel::test]
async fn a_suspended_outings_stretch_has_no_point_where_the_way_starts(app: Application) {
    let start = [10.05, 60.0];
    // A way round of some 22 km that starts in the middle of its southern side.
    let mut world = World {
        routes: vec![
            Route::walking(&[start, [10.052, 60.0]])
                .and(&[[10.052, 60.0], [10.1, 60.0], [10.1, 60.05], [10.0, 60.05], [10.0, 60.0]])
                .and(&[[10.0, 60.0], start]),
        ],
        ..World::default()
    };
    world.outings = vec![round_of(&world, &[], State::Suspended)];
    let published = world.publish().await;
    let query = format!("?revision={}&part=0", published.sequence);

    let answer = read(&look(&app, published.outings[0], &query).await);

    let detail = drawn(&answer["preview"]["detail"]);
    assert_eq!(detail.len(), 1, "{detail:?}");
    // The southern side as far as the window goes, and nothing between its two ends.
    assert_eq!(detail[0].len(), 2, "{detail:?}");
    // As the route that the outing is all of shows it.
    let route = read(&look(&app, published.routes[0], &query).await);
    assert_eq!(answer["preview"]["detail"], route["preview"]["detail"]);
}

#[laravel::test]
async fn how_it_is_graded_and_what_it_is_marked_for_are_told_in_the_list_and_the_preview(app: Application) {
    let at = |n: u32| from([10.0 + f64::from(n) * 0.002, 60.0]);
    let given: [(&str, Option<&str>, &[&str]); 6] = [
        ("graded", Some("easy"), &["touring"]),
        ("unknown", None, &[]),
        ("mixed", None, &["historic", "nature"]),
        ("partial", None, &[]),
        ("not_understood", None, &[]),
        ("graded", Some("expert"), &["mobility_impaired", "roller_skiing"]),
    ];
    let mut routes: Vec<Route> = given
        .iter()
        .zip(0..)
        .map(|(&(state, grade, types), n)| Route::walking(&at(n)).graded(state, grade).special(types))
        .collect();
    // And one with a name on a part of it only.
    let mut partly = Route::walking(&at(6)).and(&at(7));
    partly.names.push(Name {
        written: "Åsen".to_owned(),
        folded: "asen".to_owned(),
        segments: vec![0],
    });
    routes.push(partly);
    let mut world = World {
        routes,
        ..World::default()
    };
    // An outing over a graded one, with what its own segments say.
    world.outings = vec![Outing {
        activity: "skiing",
        ..outing_of(&world, 0, &[0], &[], State::Followable)
    }];
    let published = world.publish().await;
    held_as(&published, 1, "unclear", None).await;

    let answer = found(
        &app,
        &json!({ "box": around([10.007, 60.0], 0.02), "activities": ["walking", "skiing"] }),
    )
    .await;

    let told = |id: Uuid| {
        results(&answer)
            .iter()
            .find(|row| row["id"] == id.to_string().as_str())
            .unwrap_or_else(|| panic!("{answer}"))
            .clone()
    };
    let outing = (published.outings[0], given[0]);
    for (id, (state, grade, types)) in published.routes.iter().copied().zip(given).chain([outing]) {
        let row = told(id);
        assert_eq!(row["grade_state"], state, "{row}");
        assert_eq!(row.get("grade").and_then(Value::as_str), grade, "{row}");
        assert_eq!(row["special_types"], json!(types), "{row}");
        // The preview of an outing says more than its row, never something else.
        let result = read(&look(&app, id, "").await)["result"].clone();
        for (key, value) in as_previewed(&row).as_object().expect("a result") {
            assert_eq!(&result[key], value, "{key}: {result}");
        }
    }
    assert_eq!(told(published.routes[1])["shape"], "unclear");
    let partly = told(published.routes[6]);
    // A name on some of its segments is the route's name.
    assert_eq!((&partly["label"], &partly["name"]), (&json!("named"), &json!("Åsen")));
}

#[laravel::test]
async fn an_expired_outing_is_shown_and_not_followed_and_a_lapsed_one_is_not_there(app: Application) {
    let world = |state| {
        let mut world = World {
            routes: vec![Route::walking(&BENT)],
            ..World::default()
        };
        world.outings = vec![outing_of(&world, 0, &[0], &[], state)];
        world
    };

    let expired = world(State::Expired).publish().await;
    let answer = read(&look(&app, expired.outings[0], "").await);
    let result = &answer["result"];
    assert_eq!(result["follow_reason"], "catalogue.follow.expired");
    assert_eq!(
        (&result["start"], &result["end"], &result["recheck_on"]),
        (&json!(BENT[0]), &json!(BENT[2]), &json!("2000-01-01"))
    );
    refused(
        &line_of(&app, expired.outings[0], expired.sequence).await,
        409,
        Some("catalogue.follow.expired"),
    );

    for state in [State::Changed, State::NotJudged, State::SuspendedAndChanged] {
        let lapsed = world(state).publish().await;
        refused(&look(&app, lapsed.outings[0], "").await, 404, None);
        refused(&line_of(&app, lapsed.outings[0], lapsed.sequence).await, 404, None);
        read(&look(&app, lapsed.routes[0], "").await);
    }
}

/// A zigzag eastwards from a point, about a hundred metres a step.
fn zigzag([x, y]: Point, points: u32) -> Vec<Point> {
    (0..points)
        .map(|n| [x + f64::from(n) * 0.0018, y + if n % 2 == 0 { 0.0 } else { 0.0002 }])
        .collect()
}

/// Thirty kilometres in segments of one, a second section 450 m north of all of it and a third 22 km north.
fn a_long_route() -> (Route, Vec<Point>) {
    let line = zigzag([10.0, 60.0], 301);
    let mut segments: Vec<Segment> = (0..30).map(|at| vec![line[10 * at..=10 * at + 10].to_vec()]).collect();
    segments.push(vec![zigzag([10.0, 60.004], 301)]);
    segments.push(vec![zigzag([10.0, 60.2], 301)]);

    (
        Route {
            activity: "walking",
            segments,
            ..Route::walking(&[])
        },
        line,
    )
}

fn is_inside([x, y]: Point, [west, south, east, north]: [f64; 4]) -> bool {
    (west - 1e-6..=east + 1e-6).contains(&x) && (south - 1e-6..=north + 1e-6).contains(&y)
}

/// The window of an answer, and that it is about four kilometres each way.
fn window_of(answer: &Value) -> [f64; 4] {
    let [west, south, east, north]: [f64; 4] =
        serde_json::from_value(answer["preview"]["detail_bounds"].clone()).expect("a window");
    let across = (east - west) * DEGREE_M * south.midpoint(north).to_radians().cos();
    let up = (north - south) * DEGREE_M;
    assert!(
        (across - 4000.0).abs() < 5.0 && (up - 4000.0).abs() < 5.0,
        "{across} {up}"
    );

    [west, south, east, north]
}

#[laravel::test]
async fn the_stretch_around_a_piece_is_the_routes_own_near_it_with_its_breaks(app: Application) {
    let (route, line) = a_long_route();
    let published = World {
        routes: vec![route.clone()],
        ..World::default()
    }
    .publish()
    .await;
    let (id, revision) = (published.routes[0], published.sequence);
    // The number a search gives is the number a preview takes.
    let number_at = async |point: Point| {
        let answer = found(&app, &json!({ "box": around(point, 0.0005) })).await;
        results(&answer)[0]["part"].as_u64().expect("a number")
    };
    assert_eq!(number_at(line[155]).await, 15);
    assert_eq!(number_at([10.0 + 155.0 * 0.0018, 60.004]).await, 30);
    let of = |part: u32| format!("?revision={revision}&part={part}");

    let response = look(&app, id, &of(15)).await;
    let answer = read(&response);

    let window = window_of(&answer);
    let detail = drawn(&answer["preview"]["detail"]);
    // The pieces of one section are one line, and the other section is another.
    assert_eq!(detail.len(), 2, "{detail:?}");
    assert!(detail.iter().flatten().all(|&point| is_inside(point, window)));
    assert!(
        detail.iter().any(|held| holds_piece(held, &line[150..=160])),
        "{detail:?}"
    );
    assert_eq!(answer["preview"]["detail_partial"], false);
    assert_eq!(answer["preview"]["partial"], false);
    // The bounded simplifier keeps different points in this zigzag. Both previews use 512 vertices,
    // but the coordinates of the whole route take 31 more bytes. Measured 9,085 bytes, plus 0.5 %.
    let bytes = response.text().len();
    assert!(bytes <= 9_131, "{bytes}");
    let whole = drawn(&answer["preview"]["lines"]);
    assert!(
        whole.iter().flatten().any(|point| point[1] > 60.1),
        "all of it: {whole:?}"
    );
    assert!(vertices(&answer) <= 512, "{}", vertices(&answer));
    // Another piece, another stretch: never another section in its place.
    let far = read(&look(&app, id, &of(31)).await);
    let detail = drawn(&far["preview"]["detail"]);
    assert_eq!(detail.len(), 1);
    assert!(detail[0].iter().all(|point| point[1] > 60.1), "{detail:?}");
    // And without a piece there is no stretch.
    let plain = read(&look(&app, id, "").await);
    for key in ["detail", "detail_partial", "detail_bounds"] {
        assert!(plain["preview"].get(key).is_none(), "{plain}");
    }
    assert!(vertices(&plain) <= 512);
    refused(&look(&app, id, &of(32)).await, 404, None);
}

#[laravel::test]
async fn an_outings_stretch_is_of_its_own_way_in_the_direction_it_is_gone(app: Application) {
    let (route, line) = a_long_route();
    let mut world = World {
        routes: vec![route],
        ..World::default()
    };
    let forwards: Vec<usize> = (0..30).collect();
    let back: Vec<usize> = (0..30).rev().collect();
    let turned: &'static [usize] = forwards.clone().leak();
    world.outings = [State::Followable, State::Suspended]
        .into_iter()
        .flat_map(|state| {
            [
                outing_of(&world, 0, &forwards, &[], state),
                outing_of(&world, 0, &back, turned, state),
            ]
        })
        .collect();
    let published = world.publish().await;
    let query = format!("?revision={}&part=15", published.sequence);
    let detail = async |at: usize| {
        let answer = read(&look(&app, published.outings[at], &query).await);
        window_of(&answer);
        let mut detail = drawn(&answer["preview"]["detail"]);
        assert_eq!(detail.len(), 1, "only what the outing goes over: {detail:?}");
        assert!(vertices(&answer) <= 512);
        detail.remove(0)
    };

    let (east, west) = (detail(0).await, detail(1).await);

    assert!(holds_piece(&east, &line[150..=160]), "{east:?}");
    assert!(east[0][0] < east[east.len() - 1][0]);
    let mut reversed = west.clone();
    reversed.reverse();
    assert_eq!(reversed, east);
    assert_eq!(detail(2).await, detail(3).await, "suspended: no direction");
    // A piece of the route that the outing does not go over.
    let beside = format!("?revision={}&part=30", published.sequence);
    refused(&look(&app, published.outings[0], &beside).await, 404, None);
    read(&look(&app, published.routes[0], &beside).await);
}

/// Where the 151st of the little paths begins.
const PLACE: Point = [10.01, 60.007];

/// Three hundred little paths in a square kilometre or two: more than a stretch has room for.
fn little_paths() -> Segment {
    (0..300)
        .map(|at| {
            let (x, y) = (10.0 + f64::from(at % 20) * 0.001, 60.0 + f64::from(at / 20) * 0.001);

            vec![[x, y], [x + 0.0003, y + 0.0004], [x + 0.0006, y]]
        })
        .collect()
}

/// A route of these pieces and one far off, so that the whole never lies within a window around one of them.
async fn a_route_of(app: &Application, pieces: Segment, part: u32) -> Value {
    let published = World {
        routes: vec![Route {
            segments: vec![pieces, vec![from([10.0, 60.2]).to_vec()]],
            ..Route::walking(&[])
        }],
        ..World::default()
    }
    .publish()
    .await;
    let query = format!("?revision={}&part={part}", published.sequence);

    read(&look(app, published.routes[0], &query).await)
}

#[laravel::test]
async fn a_piece_that_begins_with_a_place_twice_is_still_in_its_stretch(app: Application) {
    let [x, y] = PLACE;
    let mut pieces = little_paths();
    pieces[150] = vec![PLACE, PLACE, [x + 0.000_05, y]];

    let answer = a_route_of(&app, pieces, 150).await;

    assert_eq!(answer["preview"]["detail_partial"], true);
    let detail = drawn(&answer["preview"]["detail"]);
    assert!(detail.contains(&rounded(&[PLACE, [x + 0.000_05, y]])), "{detail:?}");
}

#[laravel::test]
async fn a_piece_without_length_is_answered_with_what_lies_around_its_place(app: Application) {
    let [x, y] = PLACE;
    let mut pieces = little_paths();
    pieces[150] = vec![PLACE, PLACE];
    // The shortest of the others crosses its place: it is left out unless it goes first.
    let beside = [[x - 0.000_03, y], [x + 0.000_03, y]];
    pieces[149] = beside.to_vec();

    let answer = a_route_of(&app, pieces, 150).await;

    let detail = drawn(&answer["preview"]["detail"]);
    assert!(detail.contains(&rounded(&beside)), "{detail:?}");
    assert!(is_inside(PLACE, window_of(&answer)), "{answer}");
    // A line of no length is no line of a picture.
    assert!(
        detail.iter().all(|line| line.iter().any(|point| *point != line[0])),
        "{detail:?}"
    );
}

#[laravel::test]
async fn a_piece_without_length_and_nothing_near_it_has_an_empty_stretch(app: Application) {
    let published = World {
        routes: vec![Route {
            segments: vec![vec![from([10.0, 60.2]).to_vec()], vec![vec![PLACE, PLACE]]],
            ..Route::walking(&[])
        }],
        ..World::default()
    }
    .publish()
    .await;

    // It can be what a search matched, and is then asked for.
    let search = found(&app, &json!({ "box": around(PLACE, 0.005) })).await;
    let row = &results(&search)[0];
    assert_eq!(row["part"], 1, "{search}");
    let query = format!("?revision={}&part=1", published.sequence);
    let answer = read(&look(&app, published.routes[0], &query).await);

    assert_eq!(answer["preview"]["detail"], json!([]));
    assert!(is_inside(PLACE, window_of(&answer)), "{answer}");
}

#[laravel::test]
async fn an_outings_piece_without_length_is_answered_as_a_routes_is(app: Application) {
    let [x, y] = PLACE;
    let mut world = World {
        // One segment in two parts, the second without length and far from the first.
        routes: vec![Route {
            segments: vec![vec![from([x, y + 0.2]).to_vec(), vec![PLACE, PLACE]]],
            ..Route::walking(&[])
        }],
        ..World::default()
    };
    world.outings = vec![outing_of(&world, 0, &[0], &[], State::Followable)];
    let published = world.publish().await;
    let query = format!("?revision={}&part=1", published.sequence);

    let answer = read(&look(&app, published.outings[0], &query).await);

    assert_eq!(answer["preview"]["detail"], json!([]));
    assert!(is_inside(PLACE, window_of(&answer)), "{answer}");
}

#[laravel::test]
async fn a_stretch_that_holds_too_much_says_so_and_still_holds_the_piece(app: Application) {
    // One of them a few metres long, the shortest: it is left out unless it goes first.
    let mut pieces = little_paths();
    let [x, y] = PLACE;
    pieces[150] = vec![PLACE, [x + 0.000_05, y]];
    let chosen = pieces[150].clone();
    let published = World {
        routes: vec![Route {
            segments: vec![pieces, vec![from([10.0, 60.2]).to_vec()]],
            ..Route::walking(&[])
        }],
        ..World::default()
    }
    .publish()
    .await;
    let query = format!("?revision={}&part=150", published.sequence);

    let answer = read(&look(&app, published.routes[0], &query).await);

    assert_eq!(answer["preview"]["detail_partial"], true);
    assert_eq!(answer["preview"]["partial"], true);
    let detail = drawn(&answer["preview"]["detail"]);
    assert!(detail.contains(&rounded(&chosen)), "{detail:?}");
    assert!(detail.iter().map(Vec::len).sum::<usize>() <= 384);
    // 9,239 bytes including the date and mapped totals even when the picture is partial, plus 0.5 %.
    let bytes = look(&app, published.routes[0], &query).await.text().len();
    assert!(bytes <= 9_286, "{bytes}");
    assert!(!drawn(&answer["preview"]["lines"]).is_empty());
    assert!(vertices(&answer) <= 512, "{}", vertices(&answer));
}

#[laravel::test]
async fn what_is_no_route_is_not_found_and_each_refusal_comes_in_its_turn(app: Application) {
    let nobody = Uuid::new_v4();
    refused(
        &look(&app, nobody, "").await,
        503,
        Some("api.error.catalogue_unavailable"),
    );
    refused(
        &line_of(&app, nobody, 1).await,
        503,
        Some("api.error.catalogue_unavailable"),
    );
    let mut world = World {
        routes: vec![Route::walking(&BENT).and(&from([10.02, 60.0])), Route::walking(&RING)],
        ..World::default()
    };
    world.outings = vec![outing_of(&world, 0, &[0], &[], State::Followable)];
    let published = world.publish().await;
    let (route, outing, revision) = (published.routes[0], published.outings[0], published.sequence);
    // A person's trip and a share of it: ids the catalogue has never heard of.
    let user = create!(User::factory() { username: "mari".to_owned() })
        .await
        .expect("an account");
    let token = ApiToken::issue(&user, Some("phone")).await.expect("a token");
    let trip = create!(Trip {
        user: &user,
        uuid: laravel::str::uuid(),
        started_at: "2026-12-01T10:00:00Z".parse::<Timestamp>().expect("a time"),
        ended_at: Some("2026-12-01T11:00:00Z".parse::<Timestamp>().expect("a time")),
    })
    .await
    .expect("a trip");
    let shared = app
        .post(format!("/api/trips/{}/shares", trip.uuid))
        .token(&token)
        .json(json!({ "kind": "link" }))
        .await;
    shared.assert_status(201);
    let shared: Value = serde_json::from_str(&shared.text()).expect("JSON");
    let code = shared["shares"][0]["code"].as_str().expect("a code").to_owned();

    for id in [nobody.to_string(), trip.uuid.to_string(), code, "abc".to_owned()] {
        refused(&look(&app, &id, "").await, 404, None);
        // Whatever the revision: there is nothing of it.
        refused(&line_of(&app, &id, revision - 1).await, 404, None);
    }

    for id in [route, outing] {
        for stale in [(revision - 1).to_string(), "abc".to_owned()] {
            let response = look(&app, id, &format!("?revision={stale}&part=0")).await;
            refused(&response, 409, Some("api.error.search_stale"));
            let response = look(&app, id, &format!("/geometry?revision={stale}")).await;
            refused(&response, 409, Some("api.error.search_stale"));
        }
        invalid(&look(&app, id, "?part=0").await, "revision", "api.error.required");
        invalid(&look(&app, id, "/geometry").await, "revision", "api.error.required");
        for part in ["abc", "-1", "1.5", "99999999999999999999"] {
            let response = look(&app, id, &format!("?revision={revision}&part={part}")).await;
            invalid(&response, "part", "api.error.invalid");
        }
    }
    let part = |part: u32| format!("?revision={revision}&part={part}");
    read(&look(&app, route, &part(1)).await);
    refused(&look(&app, route, &part(2)).await, 404, None);
    read(&look(&app, outing, &part(0)).await);
    refused(&look(&app, outing, &part(1)).await, 404, None);
    // The marked line has no reviewed start or direction, also where an outing covers it: neither the lines of a route
    // in parts nor the one of a loop.
    let parts = read(&line_of(&app, route, revision).await);
    assert_lines(&parts, &[BENT.to_vec(), from([10.02, 60.0]).to_vec()]);
    let marked = read(&line_of(&app, published.routes[1], revision).await);
    for key in ["start", "finish", "one_way_m", "turns_at"] {
        assert!(marked.get(key).is_none(), "{marked}");
    }
    // The line is the same for everyone too.
    let signed_in = app
        .get(format!("/api/routes/{outing}/geometry?revision={revision}"))
        .with_ip(address())
        .token(&token)
        .await;
    assert_eq!(signed_in.text(), line_of(&app, outing, revision).await.text());
    read(&signed_in);

    // Another publication has none of these.
    let next = World {
        routes: vec![Route::walking(&BENT)],
        ..World::default()
    }
    .publish()
    .await;
    for id in [route, outing] {
        refused(&look(&app, id, "").await, 404, None);
        refused(&line_of(&app, id, next.sequence).await, 404, None);
    }
}

/// What `routes:find` prints for these words, in an area or everywhere. It never fails for what it is asked.
async fn looked_up(app: &Application, words: &str, area: Option<&str>) -> String {
    let mut arguments = vec!["routes:find".to_owned(), words.to_owned()];
    arguments.extend(area.map(|area| format!("--area={area}")));
    let run = app.command_args(arguments).await;
    run.assert_successful();

    run.output().to_owned()
}

/// The results of what `routes:find` printed, each as its first line says it: `route <id>` or `outing <id>`.
fn listed_by_find(printed: &str) -> BTreeSet<String> {
    printed
        .lines()
        .filter(|line| line.starts_with("route ") || line.starts_with("outing "))
        .map(str::to_owned)
        .collect()
}

/// What `routes:find` printed of one result.
fn told_of(printed: &str, id: Uuid) -> &str {
    printed
        .trim_end()
        .split("\n\n")
        .find(|block| block.lines().next().is_some_and(|line| line.ends_with(&id.to_string())))
        .unwrap_or_else(|| panic!("{id} is not in {printed}"))
}

#[laravel::test]
async fn routes_find_lists_what_the_public_search_finds_by_the_same_words(app: Application) {
    // One name twice, far apart: the first with a reviewed way over half of it. A third of it for skis.
    let skiing = Route {
        activity: "skiing",
        ..Route::walking(&from([10.0, 60.002]))
    };
    let mut world = World {
        routes: vec![
            Route::walking(&BENT)
                .and(&from([10.02, 60.0]))
                .named("Nordmarka rundt", "nordmarka rundt"),
            Route::walking(&from([10.2, 60.1])).named("Nordmarka rundt", "nordmarka rundt"),
            skiing.named("Nordmarka skiløype", "nordmarka skiloype"),
            Route::walking(&from([10.0, 60.003])).named("Elvestien", "elvestien"),
        ],
        ..World::default()
    };
    world.outings = vec![outing_of(&world, 0, &[0], &[], State::Followable)];
    let published = world.publish().await;
    let [first, second, ski, other] = published.routes[..] else {
        panic!("four routes");
    };
    let outing = published.outings[0];

    let printed = looked_up(&app, "Nordmarka", None).await;

    let public = found(
        &app,
        &json!({
            "box": [9.9, 59.9, 10.3, 60.2],
            "text": "Nordmarka",
            "activities": Activity::ALL,
        }),
    )
    .await;
    let public: BTreeSet<String> = results(&public)
        .iter()
        .map(|row| {
            format!(
                "{} {}",
                row["kind"].as_str().expect("a kind"),
                row["id"].as_str().expect("an id")
            )
        })
        .collect();
    assert_eq!(listed_by_find(&printed), public, "{printed}");
    assert_eq!(public.len(), 4, "two routes, an outing and the skiing one");
    assert!(printed.starts_with("4 found for \"Nordmarka\"."), "{printed}");
    assert!(!printed.contains(&other.to_string()), "{printed}");

    let way = told_of(&printed, outing);
    assert!(way.starts_with(&format!("outing {outing}\n")), "{way}");
    assert!(way.contains(&format!("of route     {first}\n")), "{way}");
    assert!(way.contains("follow       can be followed\n"), "{way}");
    let route = told_of(&printed, first);
    assert!(route.contains(&format!("outings      {outing}\n")), "{route}");
    assert!(route.contains("name         \"Nordmarka rundt\"\n"), "{route}");
    // Two separate sections have no one length.
    assert!(route.contains("activity     walking, no one length\n"), "{route}");
    assert!(
        route.contains("follow       can be followed as its lines: it is in parts that are not joined\n"),
        "{route}"
    );
    assert!(
        route.ends_with("about        latitude 60.00, longitude 10.02"),
        "{route}"
    );
    let namesake = told_of(&printed, second);
    assert!(namesake.contains("outings      none\n"), "{namesake}");
    assert!(namesake.contains(" m\n  outings"), "one line has a length: {namesake}");
    assert!(
        namesake.ends_with("about        latitude 60.10, longitude 10.20"),
        "{namesake}"
    );
    assert!(told_of(&printed, ski).contains("activity     skiing, "), "{printed}");

    // An area puts the namesake with a line in it first, as the site's search does.
    for (area, order) in [
        ("9.95,59.95,10.05,60.05", [first, second]),
        ("10.15,60.05,10.25,60.15", [second, first]),
    ] {
        let printed = looked_up(&app, "nordmarka rundt", Some(area)).await;
        let at = |id: Uuid| {
            printed
                .find(&format!("route {id}\n"))
                .unwrap_or_else(|| panic!("{id}: {printed}"))
        };
        assert!(at(order[0]) < at(order[1]), "{area}: {printed}");
    }

    // Closed, none of it can be followed now, the lines of a route neither.
    publish::close("call").await.expect("closed");
    let printed = looked_up(&app, "Nordmarka", None).await;
    assert!(
        told_of(&printed, first).contains(
            "follow       can be followed as its lines once the catalogue is reopened: it is in parts that are not \
             joined\n"
        ),
        "{printed}"
    );
}

#[laravel::test]
async fn routes_find_says_in_words_that_nothing_is_found(app: Application) {
    let nothing = looked_up(&app, "Nordmarka", None).await;
    assert!(
        nothing.starts_with("Nothing found: no publication is shown here."),
        "{nothing}"
    );

    let published = World {
        routes: vec![Route::walking(&BENT).named("Runde \"50\" %", "runde 50")],
        ..World::default()
    }
    .publish()
    .await;
    let route = published.routes[0].to_string();

    let missing = looked_up(&app, "Ingen slik tur", None).await;
    assert_eq!(missing.trim_end(), "Nothing found for \"Ingen slik tur\".");
    // Quotes and a percent sign are words like any other: what the name is compared by has none of them.
    for words in ["\"Runde\"", "Runde \"50\" %", "runde 50%", "Run'de"] {
        let printed = looked_up(&app, words, None).await;
        assert!(printed.contains(&route), "{words}: {printed}");
    }
    // Nothing is a wildcard: signs alone are words that no name has, as is what would be SQL.
    for words in ["%", "_", "\"", "'; DROP TABLE route_names; --"] {
        let printed = looked_up(&app, words, None).await;
        assert!(printed.starts_with("Nothing found for "), "{words}: {printed}");
    }
    for (area, said) in [
        ("1,2,3", "four numbers, west,south,east,north"),
        ("Oslo", "four numbers, west,south,east,north"),
        ("10,60,9,61", "four numbers, west,south,east,north"),
        ("0,0,10,10", "no side may be over 200 km"),
    ] {
        app.command_args(["routes:find", "Runde", &format!("--area={area}")])
            .await
            .assert_exit_code(2)
            .assert_error_output_contains(said);
    }
}

#[laravel::test]
async fn routes_find_answers_while_the_catalogue_is_closed_and_follow_is_off(app: Application) {
    let mut world = World {
        routes: vec![Route::walking(&BENT).named("Elvestien", "elvestien")],
        ..World::default()
    };
    world.outings = vec![outing_of(&world, 0, &[0], &[], State::Followable)];
    let published = world.publish().await;
    let outing = published.outings[0];
    let open = looked_up(&app, "Elvestien", None).await;
    assert!(!open.contains("closed"), "{open}");

    switches::turn(Switch::Follow, true, "kept-from-visitors")
        .await
        .expect("switched off");
    publish::close("kept-from-visitors").await.expect("closed");

    ask(&app, &json!({ "box": around([10.0, 60.0], 0.05) }))
        .await
        .assert_status(503);
    let printed = looked_up(&app, "Elvestien", None).await;
    assert!(
        printed.starts_with("The catalogue is closed, so visitors find nothing."),
        "{printed}"
    );
    assert!(
        told_of(&printed, outing).contains("follow       no: Follow is switched off\n"),
        "{printed}"
    );
}

#[laravel::test]
async fn routes_find_shows_fifty_and_says_how_many_there_are(app: Application) {
    World {
        routes: (0..51)
            .map(|at| Route::walking(&from([10.0, 60.0 + f64::from(at) * 0.001])).named("Samme navn", "samme navn"))
            .collect(),
        ..World::default()
    }
    .publish()
    .await;

    let printed = looked_up(&app, "Samme navn", None).await;

    assert!(
        printed.starts_with(
            "51 found for \"Samme navn\", the first 50 shown. Give more of the name; \
             --area=west,south,east,north lists those there first."
        ),
        "{printed}"
    );
    assert_eq!(listed_by_find(&printed).len(), 50);
}

/// The route's preview and its line say why it is not followed, and its row in a search too where `is_listed`: where
/// no outing stands for it.
async fn is_refused(app: &Application, area: &Value, route: Uuid, revision: i64, key: &str, is_listed: bool) {
    let answer = found(app, &json!({ "box": area })).await;
    let row = results(&answer)
        .iter()
        .find(|row| row["id"] == route.to_string())
        .cloned();
    assert_eq!(row.is_some(), is_listed, "{answer}");
    let previewed = read(&look(app, route, &format!("?revision={revision}")).await)["result"].clone();
    for told in row.iter().chain([&previewed]) {
        assert_eq!(told["follow"], false, "{told}");
        assert_eq!(told["follow_reason"], key, "{told}");
        assert!(told.get("follow_lines").is_none(), "{told}");
    }
    refused(&line_of(app, route, revision).await, 409, Some(key));
}

#[laravel::test]
async fn a_marked_route_that_a_suspended_outing_goes_over_part_of_is_not_followed_until_it_is_lifted(app: Application) {
    // One line of two segments, and the outing over the first.
    let piece = |at, from: u32, to: u32| Trail {
        course: vec![[from, 6_650_000], [to, 6_650_000]],
        ..trail(at, "1", "Testløypa")
    };
    let pieces = [piece(1, 262_100, 262_200), piece(2, 262_200, 262_300)];
    let generation = derived_from(&pieces).await;
    let route = db::query!(
        "SELECT DISTINCT i.public_id FROM route_memberships m
           JOIN route_groups g ON g.generation_id = m.generation_id AND g.id = m.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE m.generation_id = {generation} AND m.number = '1'"
    )
    .scalar::<Uuid>()
    .await
    .expect("a query")
    .expect("the route");
    let spot = |east| {
        let [longitude, latitude] = to_longitude_latitude([east, 6_650_000.0]);

        Spot { longitude, latitude }
    };
    let document = Document {
        start: spot(262_100.0),
        end: Some(spot(262_200.0)),
        ..walk(&pieces[0], route, None, None)
    };
    let outing = store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .unwrap_or_else(|unfit| panic!("stored: {unfit}"))
        .outing;
    let revision = shown(generation).await;
    let area = around_the_trails();
    read(&line_of(&app, route, revision).await);

    suspend(outing, "log 2").await.expect("suspended");

    is_refused(&app, &area, route, revision, "catalogue.follow.part_closed", true).await;
    let printed = looked_up(&app, "Testløypa", None).await;
    assert!(
        told_of(&printed, route).contains("follow       no: a suspension closes part of it\n"),
        "{printed}"
    );

    lift(outing, "log 3").await.expect("lifted");

    read(&line_of(&app, route, revision).await);
    assert_eq!(read(&look(&app, route, "").await)["result"]["follow"], true);
}

#[laravel::test]
async fn a_suspended_outing_closes_its_route_also_where_it_was_judged_to_use_no_segments(app: Application) {
    for state in [State::Suspended, State::SuspendedAndChanged] {
        let published = World {
            routes: vec![
                Route::walking(&from([10.0, 60.0])),
                Route::walking(&from([10.0, 60.001])),
            ],
            outings: vec![outing(0, &[0], state)],
        }
        .publish()
        .await;
        let area = around([10.0, 60.0], 0.02);

        // A suspended outing that is shown stands for the route it covers: a lapsed one is not shown.
        let is_listed = state == State::SuspendedAndChanged;
        let (route, revision) = (published.routes[0], published.sequence);
        is_refused(&app, &area, route, revision, "catalogue.follow.part_closed", is_listed).await;
        read(&line_of(&app, published.routes[1], published.sequence).await);
    }
}

// ---------------------------------------------------------------------------------------------
// What a suspension closes
// ---------------------------------------------------------------------------------------------

/// A segment of the ground below, from and to so many metres east, on the route numbered `number`.
fn stretch_of(at: u32, number: &str, from: u32, to: u32) -> Trail {
    Trail {
        course: vec![[from, 6_650_000], [to, 6_650_000]],
        ..trail(at, number, "Testløypa")
    }
}

/// Route 1 goes over `s1` and `s2`, and route 2 over `s2` and `s3`: they share the middle. Route 3 passes 20 m from
/// the middle without sharing anything, and route 4 is far off.
fn shared_ground() -> Vec<Trail> {
    vec![
        stretch_of(1, "1", 262_100, 262_200),
        Trail {
            also: &["2"],
            ..stretch_of(2, "1", 262_200, 262_300)
        },
        stretch_of(3, "2", 262_300, 262_400),
        Trail {
            course: vec![[262_250, 6_650_020], [262_250, 6_650_200]],
            ..trail(4, "3", "Testløypa")
        },
        stretch_of(5, "4", 262_900, 263_000),
    ]
}

/// An outing of route 1 over `s1` and `s2`, stored against `generation`.
fn over_the_middle(route: Uuid, trails: &[Trail]) -> Document {
    let mut document = walk(&trails[0], route, None, None);
    document.segments.push(DirectedSegment {
        local_id: trails[1].id.clone(),
        ..document.segments[0].clone()
    });
    let [longitude, latitude] = to_longitude_latitude([262_300.0, 6_650_000.0]);
    let [west, south] = to_longitude_latitude([262_100.0, 6_650_000.0]);
    document.start = Spot {
        longitude: west,
        latitude: south,
    };
    document.end = Some(Spot { longitude, latitude });

    document
}

async fn numbered(generation: i64, number: &str) -> Uuid {
    db::query!(
        "SELECT DISTINCT i.public_id FROM route_memberships m
           JOIN route_groups g ON g.generation_id = m.generation_id AND g.id = m.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE m.generation_id = {generation} AND m.number = {number}"
    )
    .scalar::<Uuid>()
    .await
    .expect("a query")
    .expect("the route")
}

/// That the preview and the line of a route say that part of it is closed.
async fn is_part_closed(app: &Application, route: Uuid, revision: i64, when: &str) {
    let previewed = read(&look(app, route, &format!("?revision={revision}")).await)["result"].clone();
    assert_eq!(previewed["follow"], false, "{when}: {previewed}");
    assert_eq!(
        previewed["follow_reason"], "catalogue.follow.part_closed",
        "{when}: {previewed}"
    );
    refused(
        &line_of(app, route, revision).await,
        409,
        Some("catalogue.follow.part_closed"),
    );
}

async fn is_open(app: &Application, route: Uuid, revision: i64, when: &str) {
    let previewed = read(&look(app, route, &format!("?revision={revision}")).await)["result"].clone();
    assert_eq!(previewed["follow"], true, "{when}: {previewed}");
    let line = line_of(app, route, revision).await;
    assert_eq!(line.status(), 200, "{when}");
}

/// The first publication of [`shared_ground`] with an outing of route 1, suspended.
struct Closed {
    generation: i64,
    outing: Uuid,
    review: i64,
    routes: [Uuid; 4],
}

async fn suspended_over_the_middle() -> Closed {
    suspended_over(&shared_ground()).await
}

/// The same, of [`shared_ground`] with whatever else these trails have.
async fn suspended_over(trails: &[Trail]) -> Closed {
    let generation = derived_from(trails).await;
    let mut routes = [Uuid::nil(); 4];
    for (route, number) in routes.iter_mut().zip(["1", "2", "3", "4"]) {
        *route = numbered(generation, number).await;
    }
    let document = over_the_middle(routes[0], trails);
    let stored = store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .unwrap_or_else(|unfit| panic!("stored: {unfit}"));
    shown(generation).await;
    suspend(stored.outing, "log 2").await.expect("suspended");

    Closed {
        generation,
        outing: stored.outing,
        review: stored.review_id,
        routes,
    }
}

/// A later publication of these trails that serves these reviews.
async fn published_again(closed: &Closed, trails: &[Trail], reviews: &[i64]) -> (i64, i64) {
    let generation = derived_against(trails, Some(closed.generation)).await;
    settle(generation, &Ceilings::default()).await.expect("judged");

    (generation, publish_reviews(generation, reviews).await)
}

#[laravel::test]
async fn what_a_suspension_closes_is_closed_for_every_route_that_shares_it(app: Application) {
    let closed = suspended_over_the_middle().await;
    let [own, neighbour, near, far] = closed.routes;
    let revision = publish_reviews(closed.generation, &[closed.review]).await;

    is_part_closed(&app, own, revision, "its own").await;
    is_part_closed(&app, neighbour, revision, "the neighbour").await;
    let row = found(&app, &json!({ "box": around_the_trails() })).await;
    let row = results(&row)
        .iter()
        .find(|row| row["id"] == neighbour.to_string())
        .expect("listed");
    assert_eq!(row["follow_reason"], "catalogue.follow.part_closed");
    is_open(&app, near, revision, "20 m away, while nothing is missing").await;
    is_open(&app, far, revision, "far off").await;

    lift(closed.outing, "log 3").await.expect("lifted");

    is_open(&app, own, revision, "lifted").await;
    is_open(&app, neighbour, revision, "lifted").await;
}

#[laravel::test]
async fn a_suspension_holds_when_the_review_no_longer_matches(app: Application) {
    let closed = suspended_over_the_middle().await;
    let [_, neighbour, _, far] = closed.routes;
    // Route 1 is renamed on its first segment: the review lapses as `changed`.
    let mut trails = shared_ground();
    trails[0].name = "Annet navn";
    let (generation, revision) = published_again(&closed, &trails, &[closed.review]).await;

    assert_eq!(numbered(generation, "2").await, neighbour, "the same route");
    is_part_closed(&app, neighbour, revision, "changed").await;
    is_open(&app, far, revision, "far off").await;
}

#[laravel::test]
async fn a_suspension_holds_when_the_outings_route_is_gone(app: Application) {
    let closed = suspended_over_the_middle().await;
    let [_, neighbour, _, far] = closed.routes;
    let mut trails = shared_ground();
    trails.remove(0);
    trails[0] = stretch_of(2, "2", 262_200, 262_300);
    let (_, revision) = published_again(&closed, &trails, &[closed.review]).await;

    is_part_closed(&app, neighbour, revision, "withdrawn").await;
    is_open(&app, far, revision, "far off").await;
}

#[laravel::test]
async fn a_suspension_holds_when_the_publication_serves_no_version_of_the_review(app: Application) {
    let closed = suspended_over_the_middle().await;
    let [own, neighbour, ..] = closed.routes;
    // As a rollback leaves a review that has been replaced.
    let revision = publish_reviews(closed.generation, &[]).await;

    is_part_closed(&app, own, revision, "not listed").await;
    is_part_closed(&app, neighbour, revision, "not listed").await;
}

#[laravel::test]
async fn a_suspension_holds_when_a_new_version_goes_another_way(app: Application) {
    let closed = suspended_over_the_middle().await;
    let [own, neighbour, ..] = closed.routes;
    let trails = shared_ground();
    // The correction stops short of the middle.
    let around = walk(&stretch_of(1, "1", 262_100, 262_150), own, Some(closed.outing), Some(1));
    let around = Document {
        end: Some(over_the_middle(own, &trails).start),
        ..around
    };
    let [longitude, latitude] = to_longitude_latitude([262_200.0, 6_650_000.0]);
    let around = Document {
        end: Some(Spot { longitude, latitude }),
        ..around
    };
    let second = store(
        &around,
        closed.generation,
        &Ceilings::default(),
        laravel::now().timestamp(),
    )
    .await
    .unwrap_or_else(|unfit| panic!("stored: {unfit}"));
    let revision = publish_reviews(closed.generation, &[second.review_id]).await;

    is_part_closed(&app, neighbour, revision, "replaced").await;
}

#[laravel::test]
async fn a_suspension_closes_what_is_near_a_segment_that_cannot_be_found(app: Application) {
    let closed = suspended_over_the_middle().await;
    let [own, neighbour, near, far] = closed.routes;
    // The middle is there as before, under another id of the source.
    let mut trails = shared_ground();
    trails[1].id = "s20".to_owned();
    let (_, revision) = published_again(&closed, &trails, &[closed.review]).await;

    is_part_closed(&app, own, revision, "its own").await;
    is_part_closed(&app, neighbour, revision, "over the same ground").await;
    is_part_closed(&app, near, revision, "20 m from what is missing").await;
    is_open(&app, far, revision, "far off").await;
}

#[laravel::test]
async fn a_segment_drawn_elsewhere_under_its_old_id_leaves_its_old_ground_closed(app: Application) {
    let closed = suspended_over_the_middle().await;
    let [_, neighbour, near, far] = closed.routes;
    // `s2` now lies far to the north, and a segment of another id lies where it was, on route 2 alone.
    let mut trails = shared_ground();
    trails[1].course = vec![[262_200, 6_660_000], [262_300, 6_660_000]];
    trails[1].also = &[];
    trails.push(stretch_of(6, "2", 262_200, 262_300));
    let (_, revision) = published_again(&closed, &trails, &[closed.review]).await;

    is_part_closed(&app, neighbour, revision, "the old ground").await;
    is_part_closed(&app, near, revision, "20 m from the old ground").await;
    is_open(&app, far, revision, "far off").await;
}

#[laravel::test]
async fn the_operator_is_told_which_routes_a_suspension_closes(app: Application) {
    let closed = suspended_over_the_middle().await;
    let [own, neighbour, near, far] = closed.routes;
    let outing = closed.outing;

    let report = app
        .command_args(["routes:report", &closed.generation.to_string()])
        .await;
    report.assert_exit_code(0);
    let report = report.output();
    let told = report
        .split_once("closed by a suspension")
        .unwrap_or_else(|| panic!("a part for it: {report}"))
        .1;
    assert!(told.contains(&format!("outing {outing}: 2 routes")), "{told}");
    for route in [own, neighbour] {
        assert!(told.contains(&format!("route {route}")), "{told}");
    }
    for route in [near, far] {
        assert!(!told.contains(&route.to_string()), "{told}");
    }

    let printed = looked_up(&app, "Testløypa", None).await;
    let shared = told_of(&printed, neighbour);
    assert!(shared.contains(&format!("closed by    outing {outing}\n")), "{shared}");
    let suspended = told_of(&printed, outing);
    let closes = suspended
        .lines()
        .find(|line| line.starts_with("  closes "))
        .unwrap_or_else(|| panic!("what it closes: {suspended}"));
    assert!(
        closes.contains(&own.to_string()) && closes.contains(&neighbour.to_string()),
        "{closes}"
    );
    assert!(!told_of(&printed, far).contains("closed by"), "{printed}");
}

/// [`shared_ground`] with route 5 on a segment of its own, on exactly the line of `s2` and drawn the other way.
fn with_a_twin() -> Vec<Trail> {
    let mut trails = shared_ground();
    trails.push(stretch_of(6, "5", 262_300, 262_200));
    trails
}

#[laravel::test]
async fn a_segment_on_the_same_line_as_closed_ground_is_closed_too(app: Application) {
    let closed = suspended_over(&with_a_twin()).await;
    let twin = numbered(closed.generation, "5").await;
    let revision = publish_reviews(closed.generation, &[closed.review]).await;

    is_part_closed(&app, twin, revision, "the same line, another id").await;
    is_open(&app, closed.routes[2], revision, "20 m away").await;

    // The found segment bends a little between the same ends, and the other stays where it was judged.
    let mut trails = with_a_twin();
    trails[1].course = vec![[262_200, 6_650_000], [262_250, 6_650_010], [262_300, 6_650_000]];
    let (_, revision) = published_again(&closed, &trails, &[closed.review]).await;
    is_part_closed(&app, twin, revision, "still on the old line").await;
}

#[laravel::test]
async fn what_is_beside_an_end_cut_off_a_found_segment_is_closed(app: Application) {
    // Route 6 leaves from where `s2` ends, 10 m beside it: it shares nothing with the outing.
    let mut trails = shared_ground();
    trails.push(Trail {
        course: vec![[262_300, 6_650_010], [262_300, 6_650_200]],
        ..trail(7, "6", "Testløypa")
    });
    let closed = suspended_over(&trails).await;
    let beside = numbered(closed.generation, "6").await;
    let revision = publish_reviews(closed.generation, &[closed.review]).await;
    is_open(&app, beside, revision, "while the segment reaches its end").await;

    // 20 m are cut off `s2`, which still covers where it was to within 30 m.
    trails[1] = Trail {
        also: &["2"],
        ..stretch_of(2, "1", 262_200, 262_280)
    };
    let (_, revision) = published_again(&closed, &trails, &[closed.review]).await;

    is_part_closed(&app, beside, revision, "by the cut end").await;
    is_open(&app, closed.routes[2], revision, "beside what is still there").await;
}

#[laravel::test]
async fn a_segment_cut_in_two_leaves_both_halves_closed(app: Application) {
    let closed = suspended_over_the_middle().await;
    // The second half of `s2` is a segment of its own, on route 5 alone.
    let mut trails = shared_ground();
    trails[1] = Trail {
        also: &["2"],
        ..stretch_of(2, "1", 262_200, 262_240)
    };
    trails.push(stretch_of(6, "5", 262_240, 262_300));
    let (generation, revision) = published_again(&closed, &trails, &[closed.review]).await;

    is_part_closed(
        &app,
        numbered(generation, "5").await,
        revision,
        "the half with a new id",
    )
    .await;
}

/// The first publication of these trails, with its routes of these numbers.
async fn staged_and_shown<const N: usize>(trails: &[Trail], numbers: [&str; N]) -> (i64, i64, [Uuid; N]) {
    let generation = derived_from(trails).await;
    let mut routes = [Uuid::nil(); N];
    for (route, number) in routes.iter_mut().zip(numbers) {
        *route = numbered(generation, number).await;
    }
    let revision = shown(generation).await;

    (generation, revision, routes)
}

/// `routes:suspend --route` or `routes:lift --route`, which succeeds, and what it printed.
async fn stop_or_lift(app: &Application, command: &str, route: Uuid) -> String {
    let run = app
        .command(&format!("{command} --route={route} --reference=call"))
        .await;
    run.assert_successful();

    run.output().to_owned()
}

/// A later publication of these trails.
async fn shown_again(baseline: i64, trails: &[Trail]) -> (i64, i64) {
    let generation = derived_against(trails, Some(baseline)).await;
    settle(generation, &Ceilings::default()).await.expect("judged");

    (generation, publish_reviews(generation, &[]).await)
}

/// [`shared_ground`] with route 5 on the line of `s2`, and route 6 on `s3` alone beside route 2.
fn with_neighbours() -> Vec<Trail> {
    let mut trails = with_a_twin();
    trails[2].also = &["6"];
    trails
}

#[laravel::test]
async fn a_stopped_route_closes_what_shares_its_ground_until_it_is_lifted(app: Application) {
    let (_, revision, [own, neighbour, near, far, twin]) =
        staged_and_shown(&with_a_twin(), ["1", "2", "3", "4", "5"]).await;
    is_open(&app, own, revision, "before").await;

    let told = stop_or_lift(&app, "routes:suspend", own).await;

    assert!(told.contains(&format!("Route {own} is suspended.")), "{told}");
    is_part_closed(&app, own, revision, "itself").await;
    is_part_closed(&app, neighbour, revision, "the neighbour").await;
    is_part_closed(&app, twin, revision, "the same line, another id").await;
    is_open(&app, near, revision, "20 m away, while nothing is missing").await;
    is_open(&app, far, revision, "far off").await;
    let row = found(&app, &json!({ "box": around_the_trails() })).await;
    let row = results(&row)
        .iter()
        .find(|row| row["id"] == neighbour.to_string())
        .expect("listed");
    assert_eq!(row["follow_reason"], "catalogue.follow.part_closed");

    let told = stop_or_lift(&app, "routes:lift", own).await;

    assert!(told.contains(&format!("Route {own} is no longer suspended.")), "{told}");
    for route in [own, neighbour, twin, near, far] {
        is_open(&app, route, revision, "lifted").await;
    }
}

#[laravel::test]
async fn a_stopped_route_keeps_its_ground_closed_under_other_ids_and_split(app: Application) {
    let (generation, _, [own]) = staged_and_shown(&shared_ground(), ["1"]).await;
    stop_or_lift(&app, "routes:suspend", own).await;

    // Route 1 is split in two under other numbers, and the source gives the shared segment another id.
    let mut trails = shared_ground();
    trails[0] = stretch_of(1, "8", 262_100, 262_200);
    trails[1] = Trail {
        id: "s20".to_owned(),
        also: &["2"],
        ..stretch_of(2, "9", 262_200, 262_300)
    };
    let (next, revision) = shown_again(generation, &trails).await;

    let halves = [numbered(next, "8").await, numbered(next, "9").await];
    assert!(halves.iter().any(|&half| half != own), "{halves:?}");
    is_part_closed(&app, halves[0], revision, "one half").await;
    is_part_closed(&app, halves[1], revision, "the other, under another id of the segment").await;
    is_part_closed(&app, numbered(next, "2").await, revision, "the neighbour").await;
    is_part_closed(&app, numbered(next, "3").await, revision, "20 m from what is missing").await;
    is_open(&app, numbered(next, "4").await, revision, "far off").await;
    let kept = db::query!("SELECT count(*) FROM route_suspension_closures WHERE generation_id = {next}")
        .scalar::<i64>()
        .await
        .expect("a query");
    assert_eq!(kept, Some(1), "no read has to work it out");
}

#[laravel::test]
async fn a_route_and_an_outing_suspended_at_once_each_lift_only_their_own(app: Application) {
    let closed = suspended_over(&with_neighbours()).await;
    let [own, neighbour, ..] = closed.routes;
    let beside = numbered(closed.generation, "6").await;
    let revision = publish_reviews(closed.generation, &[closed.review]).await;
    is_open(&app, beside, revision, "the outing does not go there").await;

    let told = stop_or_lift(&app, "routes:suspend", neighbour).await;

    // The outing is suspended already: nothing to name.
    assert!(!told.contains(&closed.outing.to_string()), "{told}");
    for route in [own, neighbour, beside] {
        is_part_closed(&app, route, revision, "both").await;
    }

    let told = stop_or_lift(&app, "routes:lift", neighbour).await;

    assert!(told.contains(&format!("  outing {} ", closed.outing)), "{told}");
    is_open(&app, beside, revision, "only the stop closed it").await;
    is_part_closed(&app, own, revision, "the outing still").await;
    is_part_closed(&app, neighbour, revision, "the outing still").await;

    stop_or_lift(&app, "routes:suspend", neighbour).await;
    lift(closed.outing, "log 3").await.expect("lifted");

    for route in [own, neighbour, beside] {
        is_part_closed(&app, route, revision, "the stop still").await;
    }

    // Lifted, the outing is named as what the stop goes over too, for a person to decide about.
    stop_or_lift(&app, "routes:lift", neighbour).await;
    let told = stop_or_lift(&app, "routes:suspend", neighbour).await;
    assert!(
        told.contains("Not suspended, and over some of the same segments."),
        "{told}"
    );
    assert!(told.contains(&format!("  outing {} ", closed.outing)), "{told}");
}

#[laravel::test]
async fn a_route_that_cannot_be_suspended_or_lifted_is_told_why(app: Application) {
    let (generation, _, [own, other, far]) = staged_and_shown(&shared_ground(), ["1", "2", "4"]).await;
    let nobody = Uuid::new_v4();
    let events = async || {
        db::query!("SELECT count(*) FROM route_suspension_events")
            .scalar::<i64>()
            .await
            .expect("a query")
    };

    for (command, refusal) in [
        (
            format!("routes:suspend --route={nobody} --reference=call"),
            "route_missing",
        ),
        (
            format!("routes:lift --route={nobody} --reference=call"),
            "route_missing",
        ),
        (format!("routes:lift --route={own} --reference=call"), "not_suspended"),
    ] {
        let run = app.command(&command).await;
        run.assert_exit_code(1);
        assert!(
            run.error_output().contains(refusal),
            "{command}: {}",
            run.error_output()
        );
    }
    app.command_args(["routes:suspend", &format!("--route={own}"), "--reference= "])
        .await
        .assert_exit_code(1);
    // Exactly one of an outing and a route.
    app.command(&format!("routes:suspend {other} --route={own} --reference=call"))
        .await
        .assert_exit_code(2);
    app.command("routes:suspend --reference=call").await.assert_exit_code(2);
    app.command("routes:lift --reference=call").await.assert_exit_code(2);
    assert_eq!(events().await, Some(0));

    app.command(&format!("routes:suspend --route={own} --reason=call"))
        .await
        .assert_successful();
    let told = stop_or_lift(&app, "routes:suspend", own).await;
    assert!(told.contains(&format!("Route {own} is already suspended")), "{told}");
    assert_eq!(events().await, Some(1), "nothing is added to it");

    // Route 4 is gone from the file. Its ground is closed all the same, should it be shown again.
    let trails: Vec<Trail> = shared_ground().into_iter().take(4).collect();
    shown_again(generation, &trails).await;
    let told = stop_or_lift(&app, "routes:suspend", far).await;
    assert!(told.contains(&format!("Route {far} is suspended.")), "{told}");
    assert!(told.contains("withdrawn"), "{told}");
    let revision = publish_reviews(generation, &[]).await;
    is_part_closed(&app, far, revision, "shown again").await;

    // A route that was published and that no generation has any more: only its id can be closed, and that is said.
    let gone = Uuid::new_v4();
    db::query!(
        "INSERT INTO route_identities (public_id, source, family, key_hash, maintainer_key, number_key, content_hash)
         SELECT {gone}, source, family, key_hash, maintainer_key, number_key, content_hash
           FROM route_identities WHERE public_id = {own}"
    )
    .insert()
    .await
    .expect("an identity");
    db::query!(
        "INSERT INTO route_published_identities (identity_id, generation_id, family, maintainer_key, number_key,
                name_key, is_stretch, content_hash, segments)
         SELECT i.id, p.generation_id, p.family, p.maintainer_key, p.number_key, p.name_key, p.is_stretch,
                p.content_hash, p.segments
           FROM route_published_identities p
           JOIN route_identities was ON was.id = p.identity_id AND was.public_id = {own}
          CROSS JOIN route_identities i
          WHERE i.public_id = {gone}"
    )
    .insert()
    .await
    .expect("published once");
    let told = stop_or_lift(&app, "routes:suspend", gone).await;
    assert!(told.contains("No generation holds its line any more"), "{told}");
    app.command("routes:status")
        .await
        .assert_output_contains(&format!("Route {gone} is suspended since "))
        .assert_output_contains("No ground is kept of it, so only a route with this id is closed.");

    // What a person said is only added to.
    for statement in [
        "UPDATE route_suspension_events SET kind = 'lifted'",
        "DELETE FROM route_suspension_events",
        "DELETE FROM route_suspension_ground",
    ] {
        let refused = db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement)).statement().await).await;
        assert!(refused.is_err(), "{statement}");
    }
}

#[laravel::test]
async fn the_operator_is_told_of_a_suspended_route(app: Application) {
    let (generation, _, [own, neighbour, far]) = staged_and_shown(&shared_ground(), ["1", "2", "4"]).await;
    stop_or_lift(&app, "routes:suspend", own).await;

    let report = app.command(&format!("routes:report {generation}")).await;
    report.assert_successful();
    let told = report
        .output()
        .split_once("closed by a suspension")
        .unwrap_or_else(|| panic!("a part for it: {}", report.output()))
        .1;
    assert!(told.contains(&format!("route {own}: 2 routes\n")), "{told}");
    assert!(
        told.contains(&format!("    route {neighbour} \"Testløypa\"\n")),
        "{told}"
    );
    assert!(!told.contains(&far.to_string()), "{told}");

    let printed = looked_up(&app, "Testløypa", None).await;
    let shared = told_of(&printed, neighbour);
    assert!(shared.contains(&format!("closed by    route {own}\n")), "{shared}");
    assert!(!shared.contains("  closes "), "{shared}");
    let stopped = told_of(&printed, own);
    assert!(stopped.contains(&format!("closed by    route {own}\n")), "{stopped}");
    let closes = stopped
        .lines()
        .find(|line| line.starts_with("  closes "))
        .unwrap_or_else(|| panic!("what it closes: {stopped}"));
    assert!(closes.contains(&neighbour.to_string()), "{closes}");
    assert!(!told_of(&printed, far).contains("closed by"), "{printed}");

    let status = app.command("routes:status").await;
    status.assert_successful();
    let status = status.output();
    let line = status
        .lines()
        .find(|line| line.contains(&own.to_string()))
        .unwrap_or_else(|| panic!("told: {status}"));
    assert!(
        line.contains(&format!("Route {own} \"Testløypa\" is suspended since ")),
        "{line}"
    );
    assert!(line.contains(": call."), "{line}");
    assert!(line.contains(&format!("routes:lift --route={own}")), "{line}");

    stop_or_lift(&app, "routes:lift", own).await;

    let status = app.command("routes:status").await;
    status.assert_output_missing(&own.to_string());
}

async fn kept_closures(generation: i64) -> Option<i64> {
    db::query!("SELECT count(*) FROM route_review_closures WHERE generation_id = {generation}")
        .scalar::<i64>()
        .await
        .expect("a query")
}

/// A suspension recorded while a generation is on its way in has nothing kept of that generation.
#[laravel::test]
async fn what_nothing_is_kept_of_is_worked_out_as_it_is_read(app: Application) {
    let closed = suspended_over_the_middle().await;
    let generation = derived_against(&shared_ground(), Some(closed.generation)).await;
    let revision = publish_reviews(generation, &[closed.review]).await;

    assert_eq!(kept_closures(generation).await, Some(0));
    is_part_closed(&app, closed.routes[1], revision, "the neighbour").await;
}

#[laravel::test]
async fn what_could_not_be_kept_of_a_suspension_stops_nothing_around_it(app: Application) {
    let closed = suspended_over_the_middle().await;
    db::query!("ALTER TABLE route_review_closures ADD CONSTRAINT nothing_is_kept CHECK (false) NOT VALID")
        .statement()
        .await
        .expect("every insert fails from here");
    let generation = derived_against(&shared_ground(), Some(closed.generation)).await;

    // As a publication does it: in a transaction that has more to do afterwards.
    let judged = db::transaction(async |_| {
        settle(generation, &Ceilings::default()).await.expect("judged");
        db::query!("SELECT count(*) FROM route_outing_outcomes WHERE generation_id = {generation}")
            .scalar::<i64>()
            .await
    })
    .await
    .expect("the transaction goes on");

    assert_eq!(judged, Some(1));
    let revision = publish_reviews(generation, &[closed.review]).await;
    is_part_closed(&app, closed.routes[1], revision, "worked out as it is read").await;
}

#[laravel::test]
async fn the_migrations_keep_the_ground_of_the_reviews_that_are_there(app: Application) {
    let closed = suspended_over(&with_a_twin()).await;
    let twin = numbered(closed.generation, "5").await;
    // As the database was before them.
    for statement in [
        "DROP TABLE route_review_closures, route_review_ground",
        "DROP FUNCTION route_review_closes(bigint, bigint)",
        "DROP FUNCTION route_review_closures_are_forgotten()",
        "DROP INDEX route_features_coincident",
    ] {
        db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement)).statement().await)
            .await
            .expect("dropped");
    }

    db::transaction(async |tx| closed_ground::migrate(tx).await)
        .await
        .expect("migrated");
    // Where the first has run alone, a suspension has been worked out by its rule, which leaves the twin open.
    let (generation, review) = (closed.generation, closed.review);
    db::query!(
        "INSERT INTO route_review_closures (generation_id, review_id, group_ids)
         SELECT {generation}, {review}, route_review_closes({generation}, {review})"
    )
    .insert()
    .await
    .expect("worked out");
    db::transaction(async |tx| same_line::migrate(tx).await)
        .await
        .expect("migrated");

    let ground = db::query!("SELECT count(*) FROM route_review_ground WHERE review_id = {review}")
        .scalar::<i64>()
        .await
        .expect("a query");
    assert_eq!(ground, Some(2), "both segments of the outing");
    // The second of the two has worked out what the suspension closes, so that no read has to.
    assert_eq!(kept_closures(closed.generation).await, Some(1));
    let revision = publish_reviews(closed.generation, &[closed.review]).await;
    is_part_closed(&app, closed.routes[1], revision, "the neighbour").await;
    is_part_closed(&app, twin, revision, "worked out again by the new rule").await;
}

#[laravel::test]
async fn a_suspended_outing_with_no_ground_kept_of_it_is_named(app: Application) {
    let closed = suspended_over_the_middle().await;
    let (outing, generation) = (closed.outing, closed.generation);
    let names_it = async |when: &str, is_named: bool| {
        for command in [
            vec!["routes:status".to_owned()],
            vec!["routes:report".to_owned(), generation.to_string()],
        ] {
            let printed = app.command_args(command.clone()).await;
            printed.assert_exit_code(0);
            let printed = printed.output();
            let named = printed
                .lines()
                .any(|line| line.contains(&outing.to_string()) && line.contains("no ground is kept"));
            assert_eq!(named, is_named, "{when}, {command:?}: {printed}");
            // Nobody can end it but by opening the ground, so it is held by a person and no watcher is told of it.
            if is_named && command[0] == "routes:status" {
                let (_, held) = printed.split_once("held back by a person\n").expect("what is held");
                assert!(
                    held.lines()
                        .take_while(|line| line.starts_with("  * "))
                        .any(|line| line.contains(&outing.to_string())),
                    "{printed}"
                );
                app.command("routes:status --check").await.assert_exit_code(0);
            }
        }
    };
    names_it("with its ground", false).await;

    // As a review stored before the ground was kept, of which no generation told any more.
    let review = closed.review;
    for statement in [
        "CREATE TABLE was AS TABLE route_review_ground",
        "ALTER TABLE route_review_ground DISABLE TRIGGER kept",
        "DELETE FROM route_review_ground",
        "ALTER TABLE route_review_ground ENABLE TRIGGER kept",
        "DELETE FROM route_review_closures",
    ] {
        db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement)).statement().await)
            .await
            .expect("taken away");
    }
    // What is then worked out for it, and kept, is nothing.
    suspend(outing, "log 3").await.expect("suspended");
    assert_eq!(kept_closures(generation).await, Some(1));
    names_it("without", true).await;
    let revision = publish_reviews(generation, &[review]).await;
    is_open(&app, closed.routes[1], revision, "nothing is kept of where it went").await;

    // When its ground comes to be kept, what was worked out without it does not stay.
    db::query!("INSERT INTO route_review_ground SELECT * FROM was")
        .insert()
        .await
        .expect("kept again");
    is_part_closed(&app, closed.routes[1], revision, "with its ground again").await;
}

#[laravel::test]
async fn a_marked_route_too_short_to_walk_is_not_followed(app: Application) {
    let short = Route::walking(&[[10.0, 60.0], [10.000_002, 60.000_001]]);
    let published = World {
        routes: vec![short.clone(), short],
        ..World::default()
    }
    .publish()
    .await;
    without_a_way(&published, 1, "network").await;
    let area = around([10.0, 60.0], 0.02);

    for route in &published.routes {
        is_refused(
            &app,
            &area,
            *route,
            published.sequence,
            "catalogue.follow.too_short",
            true,
        )
        .await;
    }
}

/// Changes what is stored of every route of a generation, by a statement with `$1` for the generation.
async fn stored_as(generation: i64, statement: &str) {
    let statement = statement.replace("$1", &generation.to_string());
    db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement.clone())).statement().await)
        .await
        .unwrap_or_else(|error| panic!("{statement}: {error}"));
}

/// Stores the numbers of the lines of every route as derivation does, with one of them as `key` and `value` say.
async fn measured_as(generation: i64, key: &str, value: f64) {
    stored_as(
        generation,
        &format!(
            "UPDATE route_previews p
                SET measurements = coalesce(p.measurements,
                                            route_mapped_facts(s.generation_id, s.group_id, s.activity, s.shape))
                                   || jsonb_build_object('{key}', {value})
               FROM route_summaries s
              WHERE p.generation_id = $1 AND s.generation_id = p.generation_id AND s.group_id = p.group_id"
        ),
    )
    .await;
}

#[laravel::test]
async fn every_shape_is_refused_for_the_same_reasons_in_the_same_order(app: Application) {
    let piece = |north: f64| from([10.0, north]);
    let published = World {
        routes: vec![
            Route::walking(&piece(60.0)).named("Linjen", "linjen"),
            Route::walking(&piece(60.001)).named("Grenene", "grenene"),
            Route::walking(&piece(60.002))
                .and(&piece(60.003))
                .named("Delene", "delene"),
            Route::walking(&piece(60.004)).named("Floken", "floken"),
        ],
        ..World::default()
    }
    .publish()
    .await;
    without_a_way(&published, 1, "network").await;
    without_a_way(&published, 3, "unclear").await;
    let (generation, revision) = (published.generation, published.sequence);
    let area = around([10.0, 60.0], 0.02);
    let refused_all = async |reason: &str, is_listed: bool| {
        for &route in &published.routes {
            is_refused(&app, &area, route, revision, reason, is_listed).await;
        }
    };

    // As many points as may be followed, and then one more. What is stored is what both the list and the geometry go
    // by: nobody presses Follow and is refused.
    measured_as(generation, "line_points", 20_000.0).await;
    for route in &published.routes {
        read(&line_of(&app, route, revision).await);
    }
    measured_as(generation, "line_points", 20_001.0).await;
    stored_as(
        generation,
        "UPDATE route_traversals SET within_limits = false WHERE generation_id = $1",
    )
    .await;
    // One that is no one line goes on saying what it is, as it did before it could be followed as its lines: the apps
    // from then show that sentence over no part that can be followed, and would show "too long".
    let told = [
        ("Linjen", "too_long", "it"),
        ("Grenene", "network", "it has several branches, and"),
        ("Delene", "sections", "it is in parts that are not joined, and"),
        ("Floken", "unclear", "it is not clear how it hangs together, and"),
    ];
    for (&route, (name, reason, why)) in published.routes.iter().zip(told) {
        let key = format!("catalogue.follow.{reason}");
        is_refused(&app, &area, route, revision, &key, true).await;
        // The operator is told that it is the points.
        let printed = looked_up(&app, name, None).await;
        let line = format!("follow       no: {why} is over the limits\n");
        assert!(told_of(&printed, route).contains(&line), "{printed}");
    }
    let counted = |label: &str, count: u32| format!("  {label:<24}{count:>12}");
    app.command_args(["routes:report", &generation.to_string()])
        .await
        .assert_successful()
        .assert_output_contains(&counted("followable as lines", 0))
        .assert_output_contains(&counted("preview only", 4))
        .assert_output_contains(&counted("  over limit", 4))
        .assert_output_contains(&counted("  suspended or too short", 0));

    // Each of the next goes before those above it.
    measured_as(generation, "line_m", 0.4).await;
    stored_as(
        generation,
        "UPDATE route_summaries SET line_length_m = 0.4 WHERE generation_id = $1 AND line_length_m IS NOT NULL",
    )
    .await;
    refused_all("catalogue.follow.too_short", true).await;

    for &route in &published.routes {
        stop_or_lift(&app, "routes:suspend", route).await;
    }
    refused_all("catalogue.follow.part_closed", true).await;

    stored_as(
        generation,
        "UPDATE route_summaries SET crossing = 'all' WHERE generation_id = $1",
    )
    .await;
    refused_all("catalogue.follow.boat", false).await;

    switches::turn(Switch::Follow, true, "log 1").await.expect("off");
    refused_all("catalogue.follow.off", false).await;
    stored_as(
        generation,
        "UPDATE route_summaries SET crossing = NULL WHERE generation_id = $1",
    )
    .await;
    refused_all("catalogue.follow.off", true).await;
}

#[laravel::test]
async fn a_route_over_water_or_ice_says_so_in_its_preview(app: Application) {
    // On foot or on wheels it is a boat, on skis water or ice, and a paddler is there to be on it.
    for (activity, restriction, crossing) in [
        ("walking", Value::Null, json!("part")),
        ("cycling", Value::Null, json!("part")),
        ("skiing", json!(["over_water"]), Value::Null),
        ("paddling", Value::Null, Value::Null),
    ] {
        let published = World {
            routes: vec![Route {
                activity,
                ..Route::walking(&from([10.0, 60.0]))
            }],
            ..World::default()
        }
        .publish()
        .await;
        let generation = published.generation;
        let told = async || {
            let result = read(&look(&app, published.routes[0], "").await)["result"].clone();
            (result["restrictions"].clone(), result["crossing"].clone())
        };
        assert_eq!(told().await, (Value::Null, Value::Null), "{activity}");

        db::query!("UPDATE route_features SET follows = 'VV' WHERE generation_id = {generation}")
            .statement()
            .await
            .expect("over water");

        assert_eq!(told().await, (restriction, crossing), "{activity}");
    }
}

#[laravel::test]
async fn a_loop_that_does_not_come_home_is_not_served_to_be_followed(app: Application) {
    let published = World {
        routes: vec![Route::walking(&from([10.0, 60.0]))],
        ..World::default()
    }
    .publish()
    .await;
    let generation = published.generation;
    read(&line_of(&app, published.routes[0], published.sequence).await);

    db::query!("UPDATE route_traversals SET closed = true WHERE generation_id = {generation}")
        .statement()
        .await
        .expect("marked closed");

    refused(
        &line_of(&app, published.routes[0], published.sequence).await,
        503,
        Some("api.error.catalogue_unavailable"),
    );
}

#[laravel::test]
async fn with_follow_switched_off_no_outing_can_be_started_until_it_is_on_again(app: Application) {
    let mut world = World {
        routes: vec![Route::walking(&BENT), Route::walking(&from([10.0, 60.001]))],
        ..World::default()
    };
    world.outings = vec![
        outing_of(&world, 0, &[0], &[], State::Followable),
        outing_of(&world, 0, &[0], &[0], State::Suspended),
    ];
    let published = world.publish().await;
    let (holds, suspended, route) = (published.outings[0], published.outings[1], published.routes[1]);
    let revision = published.sequence;
    let body = json!({ "box": around([10.0, 60.0], 0.05) });
    let rows = async || -> BTreeMap<String, Value> {
        let answer = found(&app, &body).await;

        results(&answer)
            .iter()
            .map(|row| (row["id"].as_str().expect("an id").to_owned(), row.clone()))
            .collect()
    };
    let previewed = async |id: Uuid| read(&look(&app, id, &format!("?revision={revision}")).await)["result"].clone();
    let before = rows().await;
    assert_eq!(before[&holds.to_string()]["follow"], true);
    let line = line_of(&app, holds, revision).await.text();
    let named = previewed(published.routes[0]).await["outings"].clone();
    assert_eq!(named.as_array().expect("outings").len(), 2, "{named}");

    switches::turn(Switch::Follow, true, "kept-from-visitors")
        .await
        .expect("switched off");

    // Nothing is published for it: the revision a person looked at is still the one.
    let after = rows().await;
    assert_eq!(after.len(), before.len(), "nothing leaves the list");
    for outing in [holds, suspended] {
        for told in [&after[&outing.to_string()], &previewed(outing).await] {
            assert_eq!(told["follow"], false, "{told}");
            assert_eq!(told["follow_reason"], "catalogue.follow.off", "{told}");
        }
        refused(
            &line_of(&app, outing, revision).await,
            409,
            Some("catalogue.follow.off"),
        );
    }
    // What else is true of them stays: a suspended one shows no start. The stop holds for a marked route too.
    assert!(after[&suspended.to_string()].get("start").is_none());
    assert!(previewed(suspended).await.get("start").is_none());
    assert!(previewed(holds).await.get("start").is_some());
    assert_eq!(before[&route.to_string()]["follow"], true);
    for told in [&after[&route.to_string()], &previewed(route).await] {
        assert_eq!(told["follow"], false, "{told}");
        assert_eq!(told["follow_reason"], "catalogue.follow.off", "{told}");
    }
    refused(&line_of(&app, route, revision).await, 409, Some("catalogue.follow.off"));
    // A route still leads to its outings, which say why.
    assert_eq!(previewed(published.routes[0]).await["outings"], named);
    // Neither reference nor time is anybody's to see.
    assert!(!found(&app, &body).await.to_string().contains("kept-from-visitors"));

    switches::turn(Switch::Follow, false, "call").await.expect("on again");

    assert_eq!(rows().await, before);
    assert_eq!(line_of(&app, holds, revision).await.text(), line);
    read(&line_of(&app, route, revision).await);
    refused(
        &line_of(&app, suspended, revision).await,
        409,
        Some("catalogue.follow.suspended"),
    );
}

#[laravel::test]
async fn what_changes_after_it_was_looked_at_shows_in_the_preview_and_stops_the_line(app: Application) {
    let mut world = World {
        routes: vec![Route::walking(&BENT)],
        ..World::default()
    };
    world.outings = vec![
        outing_of(&world, 0, &[0], &[], State::Followable),
        outing_of(&world, 0, &[0], &[0], State::Followable),
    ];
    let published = world.publish().await;
    let (first, second) = (published.outings[0], published.outings[1]);
    let tomorrow = app::support::route_catalogue::review::day(laravel::now().timestamp())
        .checked_add(1.days())
        .expect("a day")
        .to_string();
    let revision = reviewed_again(&published, 1, &tomorrow, 0.0).await;
    let previewed = async |id| {
        let response = look(&app, id, &format!("?revision={revision}")).await;
        read(&response)["result"].clone()
    };
    for id in [first, second] {
        assert_eq!(previewed(id).await["follow"], true);
        read(&line_of(&app, id, revision).await);
    }

    // Suspended after it was looked at: the publication is the same, and no line is handed out.
    suspend(first, "hemmelig-sak").await.expect("a suspension");
    assert_eq!(previewed(first).await["follow_reason"], "catalogue.follow.suspended");
    refused(
        &line_of(&app, first, revision).await,
        409,
        Some("catalogue.follow.suspended"),
    );

    // Its day passes.
    app.travel(2.days());
    assert_eq!(previewed(second).await["follow_reason"], "catalogue.follow.expired");
    refused(
        &line_of(&app, second, revision).await,
        409,
        Some("catalogue.follow.expired"),
    );

    // A new publication: what was looked at is of the last one.
    let next = publish_reviews(published.generation, &published.reviews).await;
    for response in [
        look(&app, second, &format!("?revision={revision}")).await,
        line_of(&app, second, revision).await,
    ] {
        refused(&response, 409, Some("api.error.search_stale"));
    }
    read(&line_of(&app, second, next).await);
}

#[laravel::test]
async fn a_line_that_is_not_what_was_approved_is_not_served(app: Application) {
    let mut world = World {
        routes: vec![Route::walking(&BENT)],
        ..World::default()
    };
    world.outings = vec![outing_of(&world, 0, &[0], &[], State::Followable)];
    let published = world.publish().await;
    read(&line_of(&app, published.outings[0], published.sequence).await);

    let revision = reviewed_again(&published, 0, "2999-01-01", 100.0).await;

    refused(
        &line_of(&app, published.outings[0], revision).await,
        503,
        Some("api.error.catalogue_unavailable"),
    );
}

#[laravel::test]
async fn a_preview_larger_than_it_may_be_is_not_sent(app: Application) {
    let published = World {
        routes: vec![Route::walking(&BENT).named("Åsen", "asen")],
        ..World::default()
    }
    .publish()
    .await;
    read(&look(&app, published.routes[0], "").await);
    let generation = published.generation;
    db::query!("UPDATE route_summaries SET name = repeat('a', 70000) WHERE generation_id = {generation}")
        .statement()
        .await
        .expect("a long name");

    refused(
        &look(&app, published.routes[0], "").await,
        503,
        Some("api.error.catalogue_unavailable"),
    );
}

/// Makes every read of a table take three seconds, for the rest of the test.
async fn slowed(table: &str) {
    for statement in [
        format!("ALTER TABLE {table} RENAME TO {table}_held"),
        format!("CREATE VIEW {table} AS SELECT * FROM {table}_held WHERE pg_sleep(3)::text IS NOT NULL"),
    ] {
        db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement.clone())).statement().await)
            .await
            .expect("slowed");
    }
}

#[laravel::test]
async fn a_statement_that_runs_too_long_ends_a_preview_and_a_line_as_unavailable(app: Application) {
    let mut world = World {
        routes: vec![Route::walking(&BENT)],
        ..World::default()
    };
    world.outings = vec![outing_of(&world, 0, &[0], &[], State::Followable)];
    let published = world.publish().await;
    let id = published.outings[0];
    slowed("route_previews").await;

    let response = look(&app, published.routes[0], "").await;
    refused(&response, 503, Some("api.error.catalogue_unavailable"));

    slowed("route_features").await;
    let response = line_of(&app, id, published.sequence).await;
    refused(&response, 503, Some("api.error.catalogue_unavailable"));

    // The whole line, a route's and an outing's.
    slowed("route_parts").await;
    for id in [published.routes[0], id] {
        let response = look(&app, id, "/line").await;
        refused(&response, 503, Some("api.error.catalogue_unavailable"));
    }
}

#[laravel::test]
async fn the_statement_that_reads_what_is_published_is_under_the_time_limit_too(app: Application) {
    let mut world = World {
        routes: vec![Route::walking(&BENT)],
        ..World::default()
    };
    world.outings = vec![outing_of(&world, 0, &[0], &[], State::Followable)];
    let published = world.publish().await;
    let id = published.outings[0];
    slowed("route_publication_pointer").await;

    for response in [
        look(&app, id, "").await,
        line_of(&app, id, published.sequence).await,
        look(&app, id, "/line").await,
    ] {
        refused(&response, 503, Some("api.error.catalogue_unavailable"));
    }
    let response = ask(&app, &json!({ "box": around([10.01, 60.0], 0.02) })).await;
    refused(&response, 409, Some("api.error.search_too_broad"));
}

#[laravel::test]
async fn one_address_may_look_at_so_many_a_minute(app: Application) {
    let mut world = World {
        routes: vec![Route::walking(&BENT)],
        ..World::default()
    };
    world.outings = vec![outing_of(&world, 0, &[0], &[], State::Followable)];
    let published = world.publish().await;
    app.freeze_time();
    let id = published.outings[0];

    for (uri, (wrong, told), times) in [
        (
            format!("/api/routes/{id}"),
            (format!("/api/routes/{id}?part=abc"), 422),
            120,
        ),
        (
            format!("/api/routes/{id}/geometry?revision={}", published.sequence),
            (format!("/api/routes/{id}/geometry"), 422),
            30,
        ),
        (
            format!("/api/routes/{id}/line"),
            (format!("/api/routes/{id}/line?revision=999999"), 409),
            60,
        ),
    ] {
        for _ in 0..times {
            app.get(uri.clone()).with_ip([192, 0, 2, 7]).await.assert_status(200);
        }
        let response = app.get(uri.clone()).with_ip([192, 0, 2, 7]).await;
        refused(&response, 429, Some("account.error.throttled"));
        response.assert_header_present("retry-after");
        // The limit is looked at before what is wrong with a request.
        let response = app.get(wrong.clone()).with_ip([192, 0, 2, 7]).await;
        refused(&response, 429, Some("account.error.throttled"));
        app.get(wrong).with_ip([192, 0, 2, 8]).await.assert_status(told);
        app.get(uri).with_ip([192, 0, 2, 8]).await.assert_status(200);
    }
}

#[laravel::test]
async fn the_line_to_follow_is_the_sources_own_points(app: Application) {
    let walked_trail = trail(1, "1", "Testløypa");
    let generation = derived_from(std::slice::from_ref(&walked_trail)).await;
    let route = db::query!(
        "SELECT DISTINCT i.public_id FROM route_memberships m
           JOIN route_groups g ON g.generation_id = m.generation_id AND g.id = m.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE m.generation_id = {generation} AND m.number = '1'"
    )
    .scalar::<Uuid>()
    .await
    .expect("a query")
    .expect("the route");
    let document = walk(&walked_trail, route, None, None);
    let outing = store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .unwrap_or_else(|unfit| panic!("stored: {unfit}"))
        .outing;
    let revision = shown(generation).await;
    // The trail's three points, as the source has them.
    let source = [
        [262_100.0, 6_650_000.0],
        [262_125.0, 6_650_010.0],
        [262_150.0, 6_650_020.0],
    ]
    .map(app::support::route_catalogue::projection::to_longitude_latitude);

    let preview = read(&look(&app, outing, "").await);
    let followed = read(&line_of(&app, outing, revision).await);

    assert_followed(&followed["line"], &source);
    // The picture leaves out a point that lies on the way between its neighbours; the line followed does not.
    assert_eq!(drawn(&preview["preview"]["lines"]), [rounded(&[source[0], source[2]])]);
    assert_eq!(preview["result"]["start"], json!(rounded(&source)[0]));
    assert_eq!(preview["result"]["route_id"], route.to_string());
}

#[laravel::test]
async fn a_marked_route_that_is_one_line_or_a_loop_is_followed_as_the_source_has_it(app: Application) {
    // Three points of a line, and a ring that ends where it begins, both in the source's metres.
    let course = |at: u32, number: &str, places: &[[u32; 2]]| Trail {
        course: places.to_vec(),
        ..trail(at, number, "Testløypa")
    };
    let line = [[262_000, 6_660_000], [262_400, 6_660_000], [262_400, 6_660_300]];
    let ring = [
        [270_000, 6_660_000],
        [270_400, 6_660_000],
        [270_400, 6_660_300],
        [270_000, 6_660_000],
    ];
    let generation = derived_from(&[course(1, "1", &line), course(2, "2", &ring)]).await;
    let revision = shown(generation).await;

    for (number, source, shape) in [("1", &line[..], "line"), ("2", &ring[..], "loop")] {
        let route = db::query!(
            "SELECT DISTINCT i.public_id FROM route_memberships m
               JOIN route_groups g ON g.generation_id = m.generation_id AND g.id = m.group_id
               JOIN route_identities i ON i.id = g.identity_id
              WHERE m.generation_id = {generation} AND m.number = {number}"
        )
        .scalar::<Uuid>()
        .await
        .expect("a query")
        .expect("the route");
        let source: Vec<Point> = source
            .iter()
            .map(|place| to_longitude_latitude(place.map(f64::from)))
            .collect();

        let preview = read(&look(&app, route, "").await);
        let followed = read(&line_of(&app, route, revision).await);

        assert_eq!(preview["result"]["shape"], shape);
        assert_eq!(preview["result"]["follow"], true, "{preview}");
        for key in ["follow_reason", "start", "end", "finish", "access", "reviewed_on"] {
            assert!(preview["result"].get(key).is_none(), "{key}: {preview}");
        }
        assert_followed(&followed["line"], &source);
        // The picture goes the same way, so that the page can say which end is which before it follows.
        assert_eq!(drawn(&preview["preview"]["lines"]), [rounded(&source)]);
        let told = followed.as_object().expect("an object");
        let keys: BTreeSet<&str> = told.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            BTreeSet::from(["activity", "id", "line", "notice", "revision", "route_id", "total_m"]),
        );
        assert_eq!(followed["id"], route.to_string());
        assert_eq!(followed["route_id"], route.to_string());
        assert_eq!(followed["activity"], "walking");
        assert_eq!(followed["total_m"], preview["result"]["length_m"]);
    }
}

/// Holds a published route as one of this shape, with no way through it, as derivation leaves it.
async fn without_a_way(published: &Published, at: usize, shape: &str) {
    held_as(published, at, shape, None).await;
    let (generation, id) = (published.generation, published.routes[at]);
    db::query!(
        "DELETE FROM route_traversals t USING route_groups g JOIN route_identities i ON i.id = g.identity_id
          WHERE i.public_id = {id}::uuid AND g.generation_id = {generation}
            AND t.generation_id = g.generation_id AND t.group_id = g.id"
    )
    .statement()
    .await
    .expect("no way");
}

/// That a route is followed as these lines, to about a centimetre, whichever comes first and whichever way each goes:
/// their order means nothing. Nothing beside them says an end, a direction or one line.
fn assert_lines(answer: &Value, wanted: &[Vec<Point>]) {
    let told = answer.as_object().expect("an object");
    let keys: BTreeSet<&str> = told.keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        BTreeSet::from(["activity", "id", "lines", "notice", "revision", "route_id", "total_m"]),
    );
    let lines = drawn(&answer["lines"]);
    let metres: f64 = lines.iter().map(|line| length_m(line)).sum();
    assert_eq!(answer["total_m"], json!(metres.round() as i64), "{answer}");

    assert_eq!(lines.len(), wanted.len(), "{answer}");
    for (line, wanted) in in_order(&lines).iter().zip(in_order(wanted)) {
        assert_followed(&json!(line), &wanted);
    }
}

/// The same lines from their western ends, the westernmost first.
fn in_order(lines: &[Vec<Point>]) -> Vec<Vec<Point>> {
    let mut lines = lines.to_vec();
    for line in &mut lines {
        if line.last() < line.first() {
            line.reverse();
        }
    }
    lines.sort_by(|a, b| a.partial_cmp(b).expect("numbers"));

    lines
}

#[laravel::test]
async fn a_route_that_is_not_one_line_says_what_it_is_and_is_followed_as_its_lines(app: Application) {
    let line = |x: f64| Route::walking(&from([x, 60.0]));
    let world = World {
        routes: vec![
            line(10.0),
            line(10.002).and(&from([10.002, 60.001])),
            line(10.004),
            line(10.006),
        ],
        ..World::default()
    };
    let published = world.publish().await;
    let revision = published.sequence;
    without_a_way(&published, 0, "network").await;
    without_a_way(&published, 2, "unclear").await;
    // One too long to send, which is one line and nothing else.
    stored_as(
        published.generation,
        "UPDATE route_traversals SET within_limits = false WHERE generation_id = $1 AND group_id = 4",
    )
    .await;
    let area = around([10.0, 60.0], 0.02);
    let search = found(&app, &json!({ "box": area })).await;

    for (at, reason) in [
        (0, "catalogue.follow.network"),
        (1, "catalogue.follow.sections"),
        (2, "catalogue.follow.unclear"),
    ] {
        let id = published.routes[at];
        let row = results(&search)
            .iter()
            .find(|row| row["id"] == id.to_string())
            .expect("in the list");
        let preview = read(&look(&app, id, "").await);
        for told in [row, &preview["result"]] {
            // What an app that follows one line goes by is as it was.
            assert_eq!(told["follow"], false, "{told}");
            assert_eq!(told["follow_reason"], reason, "{told}");
            assert_eq!(told["follow_lines"], true, "{told}");
        }
        let followed = read(&line_of(&app, id, revision).await);
        let source: Vec<Vec<Point>> = world.routes[at].segments.iter().flatten().cloned().collect();
        assert_lines(&followed, &source);
        assert_eq!(
            (&followed["id"], &followed["route_id"], &followed["activity"]),
            (&json!(id.to_string()), &json!(id.to_string()), &json!("walking"))
        );
    }
    let long = published.routes[3];
    is_refused(&app, &area, long, revision, "catalogue.follow.too_long", true).await;
}

/// A way of three points over a place where it is met by another, and on over water from there.
fn met_on_the_way_to_a_boat() -> [Trail; 3] {
    [
        course(
            1,
            "1",
            &[[262_000, 6_650_000], [262_200, 6_650_000], [262_400, 6_650_000]],
        ),
        Trail {
            says: WET,
            ..course(2, "1", &[[262_400, 6_650_000], [262_700, 6_650_000]])
        },
        course(3, "1", &[[262_400, 6_650_200], [262_400, 6_650_000]]),
    ]
}

#[laravel::test]
async fn the_lines_of_a_network_have_every_point_and_the_boat_and_the_same_ground_once(app: Application) {
    let trails = met_on_the_way_to_a_boat();
    // The first again, from its other end and under another id.
    let mut back = trails[0].course.clone();
    back.reverse();
    let every: Vec<Trail> = trails.iter().cloned().chain([course(4, "1", &back)]).collect();
    let generation = derived_from(&every).await;
    let revision = shown(generation).await;
    let route = route_numbered(generation, "1").await;

    let preview = read(&look(&app, route, "").await)["result"].clone();
    let followed = read(&line_of(&app, route, revision).await);

    assert_eq!(preview["shape"], "network", "{preview}");
    assert_eq!(preview["follow_lines"], true, "{preview}");
    let source: Vec<Vec<Point>> = trails.iter().map(|trail| told_places(&trail.course)).collect();
    assert_lines(&followed, &source);
    // What is told of its length leaves the boat out: the sum of the lines is for a client to check alone.
    assert!(is_about(&followed["total_m"], 900.0), "{followed}");
    assert!(is_about(&preview["mapped_m"], 600.0), "{preview}");
}

#[laravel::test]
async fn lines_that_are_not_what_the_publication_told_are_not_served(app: Application) {
    let mut trails = met_on_the_way_to_a_boat().to_vec();
    trails.push(course(5, "1", &[[265_000, 6_650_000], [265_100, 6_650_000]]));
    let generation = derived_from(&trails).await;
    let revision = shown(generation).await;
    let route = route_numbered(generation, "1").await;
    let whole = format!("/geometry?revision={revision}");
    let branching = format!("{whole}&section=0");
    let line_m = db::query!(
        "SELECT (p.measurements ->> 'line_m')::float8 FROM route_previews p
           JOIN route_groups g ON g.generation_id = p.generation_id AND g.id = p.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE p.generation_id = {generation} AND i.public_id = {route}::uuid"
    )
    .scalar::<f64>()
    .await
    .expect("a query")
    .expect("stored");
    assert!((line_m - 1_000.0).abs() < 10.0, "{line_m}");

    // A metre and a thousandth of it is what rounding may come to, as for one line.
    for (off, is_served) in [(1.9, true), (-1.9, true), (3.0, false), (-3.0, false)] {
        measured_as(generation, "line_m", line_m + off).await;
        for query in [&whole, &branching] {
            let answer = look(&app, route, query).await;
            match is_served {
                true => {
                    read(&answer);
                }
                false => refused(&answer, 503, Some("api.error.catalogue_unavailable")),
            }
        }
    }

    // Some of them gone, and then all.
    measured_as(generation, "line_m", line_m).await;
    for gone in ["feature_id = 1", "true"] {
        stored_as(
            generation,
            &format!("DELETE FROM route_parts WHERE generation_id = $1 AND {gone}"),
        )
        .await;
        for query in [&whole, &branching] {
            let answer = look(&app, route, query).await;
            refused(&answer, 503, Some("api.error.catalogue_unavailable"));
        }
    }
}

#[laravel::test]
async fn a_line_with_no_length_as_it_is_sent_is_left_out(app: Application) {
    // Half a millimetre, whose ends are one place to seven decimals.
    let dot = [[10.002, 60.0], [10.002_000_01, 60.0]];
    let published = World {
        routes: vec![Route::walking(&dot).and(&BENT)],
        ..World::default()
    }
    .publish()
    .await;

    let followed = read(&line_of(&app, published.routes[0], published.sequence).await);

    assert_lines(&followed, &[BENT.to_vec()]);
}

/// The names of what is stored of the lines of a route, which a catalogue measured before them lacks.
const WITHOUT_LINES: &str = "measurements - 'line_points' - 'line_m'";

#[laravel::test]
async fn a_catalogue_measured_before_the_lines_were_tells_the_same(app: Application) {
    let mut trails = met_on_the_way_to_a_boat().to_vec();
    trails.push(course(5, "2", &[[262_000, 6_651_000], [262_100, 6_651_000]]));
    trails.push(course(6, "2", &[[263_000, 6_651_000], [263_100, 6_651_000]]));
    trails.push(course(7, "3", &[[262_000, 6_652_000], [262_100, 6_652_000]]));
    let generation = derived_from(&trails).await;
    let revision = shown(generation).await;
    let mut routes = Vec::new();
    for number in ["1", "2", "3"] {
        routes.push(route_numbered(generation, number).await);
    }
    let told = async || {
        let mut told = vec![found(&app, &json!({ "box": around_the_trails() })).await];
        for &route in &routes {
            told.push(read(&look(&app, route, "").await));
            told.push(read(&line_of(&app, route, revision).await));
        }

        told
    };
    let stored = told().await;
    assert_eq!(results(&stored[0]).len(), 3, "{}", stored[0]);

    for measurements in [WITHOUT_LINES, "NULL"] {
        stored_as(
            generation,
            &format!("UPDATE route_previews SET measurements = {measurements} WHERE generation_id = $1"),
        )
        .await;

        assert_eq!(told().await, stored, "{measurements}");
    }
}

#[laravel::test]
async fn a_marked_line_that_is_not_as_long_as_the_publication_told_is_not_served(app: Application) {
    let published = World {
        routes: vec![Route::walking(&BENT)],
        ..World::default()
    }
    .publish()
    .await;
    read(&line_of(&app, published.routes[0], published.sequence).await);
    held_as(&published, 0, "line", Some(length_m(&BENT) + 100.0)).await;

    refused(
        &line_of(&app, published.routes[0], published.sequence).await,
        503,
        Some("api.error.catalogue_unavailable"),
    );
}

#[laravel::test]
async fn a_suspended_way_round_has_no_break_where_it_starts(app: Application) {
    // Round a strip eight kilometres long and two hundred metres wide, from the middle of its southern side.
    let at = |step: u32, y: f64| [10.0 + f64::from(step) * 0.0018, y];
    let start = at(40, 60.0);
    let east: Vec<Point> = (40..=80).map(|step| at(step, 60.0)).collect();
    let back: Vec<Point> = (0..=80).rev().map(|step| at(step, 60.002)).collect();
    let mut north = vec![at(80, 60.0)];
    north.extend(back);
    let west: Vec<Point> = std::iter::once(at(0, 60.002))
        .chain((0..=40).map(|step| at(step, 60.0)))
        .collect();
    let mut world = World {
        routes: vec![Route::walking(&east).and(&north).and(&west)],
        ..World::default()
    };
    world.outings = [State::Followable, State::Suspended]
        .into_iter()
        .map(|state| Outing {
            finish: "loop",
            ..outing_of(&world, 0, &[0, 1, 2], &[], state)
        })
        .collect();
    assert_eq!(world.outings[0].start, start);
    let published = world.publish().await;
    // The first piece, which begins at the start.
    let query = format!("?revision={}&part=0", published.sequence);
    let detail = async |at: usize| {
        let answer = read(&look(&app, published.outings[at], &query).await);
        drawn(&answer["preview"]["detail"])
    };
    let begins_or_ends_there = |lines: &[Vec<Point>]| {
        lines
            .iter()
            .filter(|line| [line[0], line[line.len() - 1]].contains(&rounded(&[start])[0]))
            .count()
    };

    let followable = detail(0).await;
    let suspended = detail(1).await;

    assert_eq!(begins_or_ends_there(&followable), 2, "{followable:?}");
    assert_eq!(begins_or_ends_there(&suspended), 0, "{suspended:?}");
    assert!(suspended.len() < followable.len(), "{suspended:?}");
}

#[laravel::test]
async fn a_stretch_of_a_network_keeps_its_branches(app: Application) {
    // Three arms of eight kilometres that meet in one place.
    let junction = [10.0, 60.0];
    let arm = |east: f64, north: f64| -> Vec<Point> {
        (0..=80)
            .map(|step| {
                let step = f64::from(step);
                let aside = if step % 2.0 == 0.0 { 0.0 } else { 0.0002 };
                [
                    junction[0] + step * east + aside * north.signum().abs(),
                    junction[1] + step * north + aside * east.signum().abs(),
                ]
            })
            .collect()
    };
    let arms = [arm(0.0018, 0.0), arm(-0.0018, 0.0), arm(0.0, 0.0009)];
    // The piece asked for is the first kilometre of one arm.
    let mut route = Route::walking(&arms[0]).and(&arms[1]).and(&arms[2]);
    route.segments[0] = vec![arms[0][..=10].to_vec(), arms[0][10..].to_vec()];
    let published = World {
        routes: vec![route],
        ..World::default()
    }
    .publish()
    .await;
    let query = format!("?revision={}&part=0", published.sequence);

    let answer = read(&look(&app, published.routes[0], &query).await);

    let window = window_of(&answer);
    let detail = drawn(&answer["preview"]["detail"]);
    // Where three meet no two are made into one, and none is closed into another.
    assert_eq!(detail.len(), 3, "{detail:?}");
    let meet = rounded(&[junction])[0];
    for line in &detail {
        assert!([line[0], line[line.len() - 1]].contains(&meet), "{line:?}");
        assert!(line.iter().all(|&point| is_inside(point, window)));
    }
    assert_eq!(answer["preview"]["detail_partial"], false);
}

// ---------------------------------------------------------------------------------------------
// The contract's codes, one by one
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn every_activity_and_every_code_of_a_review_is_told_as_it_is(app: Application) {
    let activities = [
        "walking",
        "skiing",
        "cycling",
        "other",
        "paddling",
        "riding",
        "snowshoeing",
        "climbing",
    ];
    // What the outings' reviews say, with the parking and the visit that the others say between them.
    let said = [
        r#"{"start_evidence": {"code": "maintainer"}, "access": {"code": "public_road"},
            "restrictions": ["summer_only", "winter_only"]}"#,
        r#"{"start_evidence": {"code": "authority"}, "access": {"code": "public_transport"},
            "restrictions": ["closed_in_periods", "one_way"]}"#,
        r#"{"access": {"code": "boat"}, "restrictions": ["dogs_on_leash", "no_dogs", "fee"]}"#,
        r#"{"access": {"code": "another_trail"}, "restrictions": []}"#,
    ];
    let mut world = World {
        routes: activities
            .iter()
            .zip(0..)
            .map(|(&activity, n)| Route {
                activity,
                ..Route::walking(&from([10.0 + f64::from(n) * 0.002, 60.0]))
            })
            .collect(),
        ..World::default()
    };
    world.routes[1].grade = ("graded", Some("medium"));
    // One outing on each of the last four routes.
    world.outings = said
        .iter()
        .zip(4..)
        .map(|(&says, route)| Outing {
            activity: activities[route],
            says,
            ..outing_of(&world, route, &[0], &[], State::Followable)
        })
        .collect();
    let published = world.publish().await;
    held_as(&published, 0, "loop", Some(70.0)).await;
    let area = around([10.007, 60.0], 0.02);
    let id_of = |at: usize| match at.checked_sub(4) {
        Some(outing) => published.outings[outing].to_string(),
        None => published.routes[at].to_string(),
    };

    let answer = found(&app, &json!({ "box": area, "activities": activities })).await;

    assert_eq!(results(&answer).len(), activities.len(), "{answer}");
    for (at, activity) in activities.into_iter().enumerate() {
        let row = results(&answer)
            .iter()
            .find(|row| row["id"] == id_of(at).as_str())
            .unwrap_or_else(|| panic!("{activity}: {answer}"));
        assert_eq!(row["activity"], activity, "{row}");
        assert_eq!(row["label"], "numbered", "{row}");
        assert!(row.get("name").is_none(), "{row}");
        let alone = found(&app, &json!({ "box": area, "activities": [activity] })).await;
        assert_eq!(ids(&alone), [id_of(at)], "{activity}");
        let preview = read(&look(&app, id_of(at), "").await);
        assert_eq!(preview["result"]["activity"], activity);
        assert_eq!(preview["result"]["grade"], row["grade"]);
    }
    let medium = read(&look(&app, id_of(1), "").await);
    assert_eq!(medium["result"]["grade"], "medium");
    let ring = read(&look(&app, id_of(0), "").await);
    assert_eq!(
        (&ring["result"]["shape"], &ring["result"]["length_m"]),
        (&json!("loop"), &json!(70))
    );
    for (says, (at, activity)) in said.into_iter().zip(activities.into_iter().enumerate().skip(4)) {
        let says: Value = serde_json::from_str(says).expect("JSON");
        let result = read(&look(&app, id_of(at), "").await)["result"].clone();
        let evidence = says["start_evidence"]["code"].as_str().unwrap_or("visited");
        assert_eq!(result["start_evidence"], evidence, "{result}");
        assert_eq!(result["access"], says["access"]["code"], "{result}");
        assert_eq!(result["restrictions"], says["restrictions"], "{result}");
        let followed = read(&line_of(&app, id_of(at), published.sequence).await);
        assert_eq!(followed["activity"], activity);
    }
}

#[laravel::test]
async fn a_source_that_did_not_say_when_it_changed_has_no_key_for_it(app: Application) {
    let mut world = World {
        routes: vec![Route::walking(&BENT)],
        ..World::default()
    };
    world.outings = vec![outing_of(&world, 0, &[0], &[], State::Followable)];
    let published = world.publish().await;
    let (dated, source) = (published.sequence, SOURCE);
    let revision = db::query!(
        "INSERT INTO route_publications
                (source, kind, generation_id, review_ids, pinned, reference, overridden, sha256, parser_version,
                 derivation_version, attribution, licence_url, source_url)
         SELECT source, kind, generation_id, review_ids, pinned, reference, overridden, sha256, parser_version,
                derivation_version, attribution, licence_url, source_url
           FROM route_publications WHERE id = {dated}
         RETURNING id"
    )
    .scalar::<i64>()
    .await
    .expect("a query")
    .expect("a publication");
    db::query!("UPDATE route_publication_pointer SET publication_id = {revision} WHERE source = {source}")
        .statement()
        .await
        .expect("a pointer");
    let id = published.outings[0];

    for answer in [
        found(&app, &json!({ "box": around([10.01, 60.0], 0.02) })).await,
        read(&look(&app, id, "").await),
        read(&line_of(&app, id, revision).await),
    ] {
        assert_eq!(
            answer["notice"],
            json!({
                "attribution": "© Kartverket",
                "licence_url": "https://example.test/licence",
                "source_url": "https://example.test/source",
            }),
            "{answer}"
        );
    }
}

// ---------------------------------------------------------------------------------------------
// A suspended outing's pictures: of the segments it uses, and of nothing about how it goes over them
// ---------------------------------------------------------------------------------------------

/// Marked segments in the source's metres from a corner of their own, and ways that each go over the same of them.
struct Shape {
    name: &'static str,
    segments: Vec<Vec<[u32; 2]>>,
    /// The segments of each way by their place, and whether one is gone against the way it is drawn. A segment that no
    /// way uses is the route's alone.
    ways: Vec<Vec<(usize, bool)>>,
    finish: Finish,
    repeats: bool,
}

impl Shape {
    /// The trails of the route numbered `number`, on ground far from every other shape's.
    fn trails(&self, number: u32) -> Vec<Trail> {
        let corner = [262_000 + 30_000 * number, 6_700_000];

        self.segments
            .iter()
            .enumerate()
            .map(|(at, segment)| Trail {
                id: format!("{}-{at}", self.name),
                number: number.to_string(),
                course: segment
                    .iter()
                    .map(|[east, north]| [corner[0] + east, corner[1] + north])
                    .collect(),
                ..on(FOOT, number)
            })
            .collect()
    }

    /// A review of one of its ways, as a new outing.
    fn review(&self, trails: &[Trail], route: Uuid, way: &[(usize, bool)]) -> Document {
        let spot = |&(at, is_back): &(usize, bool), is_last: bool| {
            let course = &trails[at].course;
            let [east, north] = course[if is_back == is_last { 0 } else { course.len() - 1 }];
            let [longitude, latitude] = to_longitude_latitude([f64::from(east), f64::from(north)]);

            Spot { longitude, latitude }
        };
        let mut document = walk(&trails[way[0].0], route, None, None);
        document.segments = way
            .iter()
            .map(|&(at, is_back)| DirectedSegment {
                namespace: NAMESPACE.to_owned(),
                local_id: trails[at].id.clone(),
                direction: if is_back {
                    Direction::Backward
                } else {
                    Direction::Forward
                },
            })
            .collect();
        document.finish = self.finish;
        document.start = spot(&way[0], false);
        document.end = (self.finish == Finish::OneWay).then(|| spot(&way[way.len() - 1], true));
        document.repeats_ground = self.repeats;

        document
    }
}

/// `count` steps round a circle in whole metres, every other one `dent` inside it: every place is off the straight.
fn ring([east, north]: [f64; 2], radius: f64, dent: f64, count: u32) -> Vec<[u32; 2]> {
    (0..=count)
        .map(|step| {
            let turn = std::f64::consts::TAU * f64::from(step % count) / f64::from(count);
            let radius = radius - dent * f64::from(step % 2);

            [east + radius * turn.cos(), north + radius * turn.sin()].map(|metres| metres.round() as u32)
        })
        .collect()
}

fn shapes() -> Vec<Shape> {
    const ON: bool = false;
    const BACK: bool = true;
    let shape = |name, segments, ways: &[&[(usize, bool)]], finish, repeats| Shape {
        name,
        segments,
        ways: ways.iter().map(|way| way.to_vec()).collect(),
        finish,
        repeats,
    };
    let (comb, comb_ways) = a_comb(140);
    let bends = ring([1000.0, 1000.0], 1000.0, 100.0, 80);
    let long = ring([3100.0, 3100.0], 3000.0, 30.0, 1200);

    vec![
        // A ring at the end of a stem, walked both ways, and begun on the ring.
        shape(
            "stem",
            vec![
                vec![[0, 1000], [500, 1000]],
                vec![[500, 1000], [1000, 2000], [1500, 1000]],
                vec![[1500, 1000], [1000, 0], [500, 1000]],
            ],
            &[
                &[(0, ON), (1, ON), (2, ON), (0, BACK)],
                &[(0, ON), (2, BACK), (1, BACK), (0, BACK)],
                &[(2, ON), (0, BACK), (0, ON), (1, ON)],
            ],
            Finish::Loop,
            true,
        ),
        // More bends than a drawing has places, begun at two joints that are off the straight.
        shape(
            "bends",
            vec![bends[..=37].to_vec(), bends[37..].to_vec()],
            &[&[(0, ON), (1, ON)], &[(1, ON), (0, ON)], &[(1, BACK), (0, BACK)]],
            Finish::Loop,
            false,
        ),
        shape(
            "narrow",
            vec![
                vec![[0, 0], [500, 0], [1000, 0], [1000, 40]],
                vec![[1000, 40], [500, 40], [0, 40], [0, 0]],
            ],
            &[&[(0, ON), (1, ON)], &[(1, ON), (0, ON)], &[(1, BACK), (0, BACK)]],
            Finish::Loop,
            false,
        ),
        shape(
            "eight",
            vec![
                vec![[1000, 500], [1500, 1000], [2000, 500]],
                vec![[2000, 500], [1500, 0], [1000, 500]],
                vec![[1000, 500], [500, 1000], [0, 500]],
                vec![[0, 500], [500, 0], [1000, 500]],
            ],
            &[
                &[(0, ON), (1, ON), (2, ON), (3, ON)],
                &[(2, ON), (3, ON), (0, ON), (1, ON)],
                &[(1, BACK), (0, BACK), (3, BACK), (2, BACK)],
                &[(1, ON), (2, ON), (3, ON), (0, ON)],
            ],
            Finish::Loop,
            false,
        ),
        // There and the same way back, begun at either end.
        shape(
            "return",
            vec![vec![[0, 0], [200, 80], [400, 0]], vec![[400, 0], [600, 80], [800, 0]]],
            &[&[(0, ON), (1, ON)], &[(1, BACK), (0, BACK)]],
            Finish::ReturnSameWay,
            false,
        ),
        // Nineteen kilometres round: the whole is cut to make room for the stretch around a piece.
        shape(
            "long",
            vec![long[..=600].to_vec(), long[600..].to_vec()],
            &[&[(0, ON), (1, ON)], &[(1, ON), (0, ON)], &[(1, BACK), (0, BACK)]],
            Finish::Loop,
            false,
        ),
        // Out both ways from the middle of a straight, begun there and at one end.
        shape(
            "middle",
            vec![vec![[500, 0], [1000, 0]], vec![[0, 0], [500, 0]]],
            &[
                &[(0, ON), (0, BACK), (1, BACK), (1, ON)],
                &[(0, BACK), (1, BACK), (1, ON), (0, ON)],
            ],
            Finish::Loop,
            true,
        ),
        // Over two of three segments: the third leads off to the side, and none of them goes there.
        shape(
            "spur",
            vec![
                vec![[0, 0], [500, 0]],
                vec![[500, 0], [5000, 100], [10_000, 0]],
                vec![[500, 0], [500, 400]],
            ],
            &[&[(0, ON), (1, ON)], &[(1, BACK), (0, BACK)]],
            Finish::OneWay,
            false,
        ),
        // More lines than a preview has room for.
        Shape {
            name: "comb",
            segments: comb,
            ways: comb_ways,
            finish: Finish::Loop,
            repeats: true,
        },
    ]
}

/// A straight with `teeth` side tracks, a segment between each and the next, and two ways over all of it: from one end
/// and from the other, out and back on each tooth.
#[allow(clippy::type_complexity)]
fn a_comb(teeth: u32) -> (Vec<Vec<[u32; 2]>>, Vec<Vec<(usize, bool)>>) {
    let at = |step: u32| 30 * step;
    // The pieces of the straight first, one more than there are teeth, and then the teeth.
    let straight = (0..=teeth).map(|n| vec![[at(n), 0], [at(n + 1), 0]]);
    let aside = (0..teeth).map(|n| vec![[at(n + 1), 0], [at(n + 1), 40]]);
    let teeth = teeth as usize;
    let tooth = move |n: usize| [(teeth + 1 + n, false), (teeth + 1 + n, true)];
    let out = (0..teeth)
        .flat_map(|n| std::iter::once((n, false)).chain(tooth(n)))
        .chain([(teeth, false)])
        .chain((0..=teeth).rev().map(|n| (n, true)));
    let back = std::iter::once((teeth, true))
        .chain((0..teeth).rev().flat_map(|n| tooth(n).into_iter().chain([(n, true)])))
        .chain((0..=teeth).map(|n| (n, false)));

    (straight.chain(aside).collect(), vec![out.collect(), back.collect()])
}

/// The `result` of the preview of `id` without that id, and its `preview`, both byte for byte.
fn previewed(response: &TestResponse, id: Uuid) -> (String, String) {
    #[derive(Deserialize)]
    struct Previewed {
        result: Box<RawValue>,
        preview: Box<RawValue>,
    }
    response.assert_status(200);
    let previewed: Previewed = serde_json::from_str(&response.text()).expect("a preview");

    (
        previewed.result.get().replace(&id.to_string(), ""),
        previewed.preview.get().to_owned(),
    )
}

/// The `preview` of a preview, byte for byte.
fn pictured(response: &TestResponse) -> String {
    previewed(response, Uuid::nil()).1
}

/// The row of `id` in a search around `point` without that id, and its drawing when it has one, both byte for byte.
async fn row_of(app: &Application, point: Point, id: Uuid) -> (String, Option<String>) {
    #[derive(Deserialize)]
    struct Row {
        id: Uuid,
        drawing: Option<Box<RawValue>>,
    }
    #[derive(Deserialize)]
    struct Rows {
        results: Vec<Box<RawValue>>,
    }
    let response = ask(app, &json!({ "box": around(point, 0.05) })).await;
    response.assert_status(200);
    let rows: Rows = serde_json::from_str(&response.text()).expect("results");

    rows.results
        .iter()
        .find_map(|text| {
            let row: Row = serde_json::from_str(text.get()).expect("a row");
            let drawing = row.drawing.map(|drawing| drawing.get().to_owned());

            (row.id == id).then(|| (text.get().replace(&id.to_string(), ""), drawing))
        })
        .unwrap_or_else(|| panic!("{}", response.text()))
}

#[laravel::test]
async fn suspended_outings_over_the_same_segments_are_pictured_alike_to_the_byte(app: Application) {
    let shapes = shapes();
    let trails: Vec<Vec<Trail>> = shapes
        .iter()
        .zip(1..)
        .map(|(shape, number)| shape.trails(number))
        .collect();
    let generation = derived_from(&trails.concat()).await;
    let mut stored = Vec::new();
    for ((shape, trails), number) in shapes.iter().zip(&trails).zip(1..) {
        let number = i32::to_string(&number);
        let route = db::query!(
            "SELECT DISTINCT i.public_id FROM route_memberships m
               JOIN route_groups g ON g.generation_id = m.generation_id AND g.id = m.group_id
               JOIN route_identities i ON i.id = g.identity_id
              WHERE m.generation_id = {generation} AND m.number = {number}"
        )
        .scalar::<Uuid>()
        .await
        .expect("a query")
        .expect("the route");
        let mut outings = Vec::new();
        for way in &shape.ways {
            let document = shape.review(trails, route, way);
            let outing = store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
                .await
                .unwrap_or_else(|unfit| panic!("{}: {unfit}", shape.name))
                .outing;
            outings.push(outing);
        }
        stored.push((route, outings));
    }
    let revision = shown(generation).await;
    let centre = |trails: &[Trail]| to_longitude_latitude(trails[0].course[0].map(f64::from));

    // While it may be followed, each is pictured as it is gone: from its own start, and like no other.
    for ((shape, trails), (_, outings)) in shapes.iter().zip(&trails).zip(&stored) {
        let (mut lines, mut drawings) = (BTreeSet::new(), BTreeSet::new());
        for &outing in outings {
            let answer = read(&look(&app, outing, "").await);
            let line = drawn(&answer["preview"]["lines"]);
            assert_eq!(line.len(), 1, "{}: {answer}", shape.name);
            assert_eq!(json!(line[0][0]), answer["result"]["start"], "{}", shape.name);
            lines.insert(answer["preview"]["lines"].to_string());
            drawings.insert(row_of(&app, centre(trails), outing).await.1);
        }
        assert_eq!(
            (lines.len(), drawings.len()),
            (shape.ways.len(), shape.ways.len()),
            "{}",
            shape.name
        );
    }

    for (_, outings) in &stored {
        for &outing in outings {
            suspend(outing, "log 2").await.expect("suspended");
        }
    }

    // Suspended, they are all told and pictured alike, and over all of a route pictured as the marked route is. Only
    // the id is left out of what is compared: the ways of one shape go as far and finish alike.
    for ((shape, trails), (route, outings)) in shapes.iter().zip(&trails).zip(&stored) {
        let (route, first) = (*route, outings[0]);
        // The pieces the ways go over: every one of the small shapes', and the first of those that have more.
        let parts = db::query!(
            "SELECT n.number FROM route_outings o
               JOIN route_reviews r ON r.outing_id = o.id
               JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id
               JOIN route_groups g ON g.generation_id = c.generation_id AND g.identity_id = o.identity_id
              CROSS JOIN LATERAL route_parts_in_order(g.generation_id, g.id) n
              WHERE o.public_id = {first} AND n.feature_id = ANY (c.feature_ids)
              ORDER BY n.number LIMIT 12"
        )
        .select_as::<(i64,)>()
        .await
        .expect("a query");
        let queries: Vec<String> = std::iter::once(String::new())
            .chain(parts.iter().map(|(part,)| format!("?revision={revision}&part={part}")))
            .collect();
        let used: BTreeSet<usize> = shape.ways.iter().flatten().map(|&(at, _)| at).collect();
        let is_all = used.len() == shape.segments.len();
        for query in &queries {
            let alike = previewed(&look(&app, first, query).await, first);
            for &outing in &outings[1..] {
                let told = previewed(&look(&app, outing, query).await, outing);
                assert_eq!(told, alike, "{} {query}", shape.name);
            }
            if is_all {
                assert_eq!(
                    alike.1,
                    previewed(&look(&app, route, query).await, route).1,
                    "{} {query}",
                    shape.name
                );
            }
        }
        let drawing = db::query!(
            "SELECT s.drawing::text FROM route_summaries s
               JOIN route_groups g ON g.generation_id = s.generation_id AND g.id = s.group_id
               JOIN route_identities i ON i.id = g.identity_id
              WHERE s.generation_id = {generation} AND i.public_id = {route}"
        )
        .select_as::<(Option<String>,)>()
        .await
        .expect("a query")
        .pop()
        .expect("a summary")
        .0;
        let (row, alike) = row_of(&app, centre(trails), first).await;
        for &outing in &outings[1..] {
            assert_eq!(row_of(&app, centre(trails), outing).await.0, row, "{}", shape.name);
        }
        if is_all {
            assert_eq!(alike, drawing, "{}", shape.name);
        }
        if shape.name == "spur" {
            let tip = to_longitude_latitude(trails[2].course[1].map(f64::from));
            let tip = json!(rounded(&[tip])[0]).to_string();
            let [whole, around_a_piece] = [&queries[0], &queries[1]];
            assert!(pictured(&look(&app, route, around_a_piece).await).contains(&tip));
            for query in [whole, around_a_piece] {
                let told = pictured(&look(&app, first, query).await);
                assert!(!told.contains(&tip), "{told}");
            }
            assert!(pictured(&look(&app, first, around_a_piece).await).contains("\"detail\""));
            assert_ne!(alike, drawing);
        }
        if shape.name == "long" {
            // Enough of it for the two cuts to be seen: a stretch beside a whole that made room for it.
            let [whole, around_a_piece] = [&queries[0], &queries[1]].map(async |query| {
                serde_json::from_str::<Value>(&pictured(&look(&app, first, query).await)).expect("JSON")
            });
            let (whole, around_a_piece) = (whole.await, around_a_piece.await);
            assert!(around_a_piece.get("detail").is_some(), "{around_a_piece}");
            assert_ne!(around_a_piece["lines"], whole["lines"]);
        }
        if shape.name == "comb" {
            let answer = read(&look(&app, first, "").await);
            assert_eq!(answer["preview"]["partial"], true, "{answer}");
            assert_eq!(alike, None);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// What is said of a route is true: boats, marking, grade and ice
// ---------------------------------------------------------------------------------------------

const WET: &str = "<app:ruteFølger>VV</app:ruteFølger>";
const ROAD: &str = "<app:ruteFølger>BV</app:ruteFølger>";
const MARKED: &str = "<app:merking>JA</app:merking>";
const UNMARKED: &str = "<app:merking>NEI</app:merking>";

/// A straight stretch on a row of the made-up ground, between two places in metres east: all of one number make one
/// route where they meet.
fn piece(at: u32, number: &str, name: &'static str, [from, to]: [u32; 2], row: u32, says: &'static str) -> Trail {
    Trail {
        course: vec![[262_000 + from, 6_650_000 + row], [262_000 + to, 6_650_000 + row]],
        says,
        ..trail(at, number, name)
    }
}

/// The source can correct a marking on a segment without moving the bridge that a walker reported.
#[laravel::test]
async fn a_warning_survives_new_marking_but_not_a_reroute(app: Application) -> laravel::Result<()> {
    let mut trails = [
        piece(1, "1", "Testløypa", [100, 200], 200, MARKED),
        piece(2, "1", "Testløypa", [200, 300], 200, MARKED),
        piece(3, "1", "Testløypa", [300, 400], 200, MARKED),
    ];
    let (first, revision, [route]) = staged_and_shown(&trails, ["1"]).await;
    let user = create!(User::factory() { username: "walker".to_owned() }).await?;
    let token = ApiToken::issue(&user, Some("phone")).await?;
    app.post("/api/route-reports")
        .token(&token)
        .json(
            json!({"route_id":route, "revision":revision.to_string(), "category":"danger",
            "message":"Bridge gone", "observed_on":"2025-01-01", "locale":"en"}),
        )
        .await
        .assert_status(201);
    db::query!("UPDATE route_reports SET status='accepted' WHERE route_id={route}::uuid")
        .statement()
        .await?;
    let warnings = async |revision: i64| {
        let reply = app
            .get(format!("/api/routes/{route}/reports?revision={revision}"))
            .await;
        reply.assert_ok();
        reply.json()["reports"].clone()
    };
    let original = warnings(revision).await;
    assert_eq!(original[0]["message"], "Bridge gone");

    trails[1].says = UNMARKED;
    let (second, revision) = shown_again(first, &trails).await;
    assert_eq!(numbered(second, "1").await, route);
    assert_eq!(
        warnings(revision).await,
        original,
        "same bridge after a change of marking"
    );

    trails[1].course.insert(1, [262_250, 6_650_350]);
    let (third, revision) = shown_again(second, &trails).await;
    assert_eq!(numbered(third, "1").await, route);
    assert_eq!(warnings(revision).await, json!([]), "the route now bypasses the bridge");
    Ok(())
}

/// A moderator can still accept a report made before the change, if the old edition tells us where it was.
#[laravel::test]
async fn a_warning_waiting_for_review_needs_the_old_edition_only_once(_app: Application) -> laravel::Result<()> {
    use app::support::community::{has_line, report_target};

    let mut trails = [piece(1, "1", "Testløypa", [100, 200], 200, MARKED)];
    let (first, _, [route]) = staged_and_shown(&trails, ["1"]).await;
    let owner = create!(User::factory() { username: "walker".to_owned() }).await?.id;
    let seen = report_target(route, "").await?;
    let gone = format!("route:{}", "a".repeat(64));
    db::query!(
        "INSERT INTO route_reports(id,owner_id,route_id,target,category,message,observed_on,locale)
         VALUES(gen_random_uuid(),{owner},{route},{seen},'danger','Bridge gone',CURRENT_DATE,'en'),
               (gen_random_uuid(),{owner},{route},{gone},'danger','Rockfall',CURRENT_DATE,'en')"
    )
    .statement()
    .await?;
    db::query!("UPDATE route_reports SET line = target").statement().await?;

    trails[0].says = UNMARKED;
    let (second, _) = shown_again(first, &trails).await;
    assert_ne!(report_target(route, "").await?, seen);
    let line = async |target: &str| {
        db::query!("SELECT line FROM route_reports WHERE target = {target}")
            .scalar::<String>()
            .await
            .unwrap()
            .unwrap()
    };
    assert!(!has_line(route, &line(&seen).await).await?);
    db::transaction(async |tx| backfill_marked_routes::migrate(tx).await).await?;
    assert!(has_line(route, &line(&seen).await).await?);

    db::query!("DELETE FROM route_generations WHERE id = {first}")
        .delete()
        .await?;
    db::transaction(async |tx| backfill_marked_routes::migrate(tx).await).await?;
    assert!(has_line(route, &line(&seen).await).await?);
    assert_eq!(line(&gone).await, gone, "never guess the line of an unknown edition");

    trails[0].course.insert(1, [262_150, 6_650_350]);
    shown_again(second, &trails).await;
    assert!(!has_line(route, &line(&seen).await).await?);
    Ok(())
}

fn graded(grade: &'static str, trail: Trail) -> Trail {
    Trail { grade, ..trail }
}

/// The row of a search and the preview's result of one route.
async fn told_twice(app: &Application, route: Uuid, activities: &[&str]) -> [Value; 2] {
    let answer = found(app, &json!({ "box": around_the_trails(), "activities": activities })).await;
    let row = results(&answer)
        .iter()
        .find(|row| row["id"] == route.to_string())
        .cloned()
        .unwrap_or_else(|| panic!("{route} is not listed in {answer}"));

    [row, read(&look(app, route, "").await)["result"].clone()]
}

/// Whether a length is that of so many of the source's metres, which are within 1 % of those on the ground here.
fn is_about(told: &Value, metres: f64) -> bool {
    told.as_f64()
        .is_some_and(|told| (told - metres).abs() <= metres / 100.0)
}

#[laravel::test]
async fn the_preview_measures_a_network_once_without_boats_and_only_reports_roads_for_walks(app: Application) {
    let generation = from_the_source(&[
        piece(1, "1", "Testneset", [0, 400], 0, ROAD),
        piece(2, "1", "Testneset", [400, 700], 0, WET),
        Trail {
            course: vec![[262_400, 6_650_000], [262_400, 6_650_200]],
            ..piece(3, "1", "Testneset", [0, 200], 0, "")
        },
        piece(4, "2", "Testrunden", [0, 600], 500, ROAD),
        piece(5, "2", "Testrunden", [600, 0], 500, ROAD),
        Trail {
            family: CYCLE,
            ..piece(6, "3", "Testvegen", [0, 300], 700, ROAD)
        },
    ])
    .await;
    let [row, network] = told_twice(&app, numbered(generation, "1").await, &["walking"]).await;
    assert_eq!(row["mapped_m"], network["mapped_m"]);
    for key in ["added_on", "segment_count", "road_m"] {
        assert!(row.get(key).is_none(), "{row}");
    }
    assert_eq!(network["shape"], "network");
    assert!(network.get("length_m").is_none());
    assert_eq!(network["segment_count"], 3);
    assert!(is_about(&network["mapped_m"], 600.0), "{network}");
    assert!(is_about(&network["road_m"], 400.0), "{network}");
    // All of its lines, the boat too: two points each, and one of the source's in none of them twice.
    let lines = db::query!(
        "SELECT p.measurements ->> 'line_points' || ' of ' || round((p.measurements ->> 'line_m')::numeric, -1)::text
           FROM route_previews p JOIN route_summaries s USING (generation_id, group_id)
          WHERE p.generation_id = {generation} AND s.shape = 'network'"
    )
    .scalar::<String>()
    .await
    .expect("a query");
    assert_eq!(lines.as_deref(), Some("6 of 900"));
    // A publication made before the measurements were stored gives exactly the same answer.
    let route = numbered(generation, "1").await;
    let saved = db::query!(
        "UPDATE route_previews p SET measurements = NULL
           FROM route_groups g JOIN route_identities i ON i.id = g.identity_id
          WHERE p.generation_id = {generation} AND p.group_id = g.id AND g.generation_id = p.generation_id
            AND i.public_id = {route}::uuid AND p.measurements IS NOT NULL
        RETURNING p.group_id"
    )
    .scalar::<i32>()
    .await
    .expect("stored measurements");
    assert!(saved.is_some());
    assert_eq!(read(&look(&app, route, "").await)["result"], network);
    let repeated = read(&look(&app, numbered(generation, "2").await, "").await);
    assert_eq!(repeated["result"]["segment_count"], 1);
    assert!(is_about(&repeated["result"]["road_m"], 600.0), "{repeated}");
    let pedal = read(&look(&app, numbered(generation, "3").await, "").await);
    assert_eq!(pedal["result"]["segment_count"], 1);
    for key in ["road_m", "mapped_m"] {
        assert!(pedal["result"].get(key).is_none(), "{pedal}");
    }
}

#[laravel::test]
async fn the_backfill_measures_only_missing_previews_of_published_generations(_app: Application) {
    let previous = from_the_source(&[trail(1, "1", "Testneset")]).await;
    let (current, _) = shown_again(previous, &[trail(2, "1", "Testneset")]).await;
    let staged = derived_against(&[trail(3, "1", "Testneset")], Some(current)).await;
    // Keep one existing measurement recognisable and leave the staged generation out of the expected result.
    db::query!(
        "UPDATE route_previews
            SET measurements = CASE WHEN generation_id = {staged} THEN NULL
                                    WHEN generation_id = {current} AND group_id = 1
                                        THEN measurements || jsonb_build_object('kept', true)
                                    ELSE measurements END"
    )
    .statement()
    .await
    .expect("a mix of previews");
    async fn measurements() -> String {
        db::query!("SELECT jsonb_agg(measurements ORDER BY generation_id, group_id)::text FROM route_previews")
            .scalar::<String>()
            .await
            .expect("measurements")
            .expect("previews")
    }
    let expected = measurements().await;
    db::query!("UPDATE route_previews SET measurements = NULL WHERE measurements -> 'kept' IS NULL")
        .statement()
        .await
        .expect("old previews");

    db::transaction(async |tx| backfill_measurements::migrate(tx).await)
        .await
        .expect("backfilled");
    assert_eq!(measurements().await, expected);
}

#[laravel::test]
async fn the_lines_are_measured_of_every_generation_that_has_measurements(_app: Application) {
    let mut trails = met_on_the_way_to_a_boat().to_vec();
    trails.push(course(5, "2", &[[262_000, 6_651_000], [262_100, 6_651_000]]));
    let published = from_the_source(&trails).await;
    // One that waits to be published was measured when it was derived, and is as old.
    let staged = derived_against(&trails, Some(published)).await;
    let measurements = async || {
        db::query!("SELECT jsonb_agg(measurements ORDER BY generation_id, group_id)::text FROM route_previews")
            .scalar::<String>()
            .await
            .expect("measurements")
            .expect("previews")
    };
    let backfilled = async || {
        db::transaction(async |tx| backfill_lines::migrate(tx).await)
            .await
            .expect("backfilled");

        measurements().await
    };
    let expected = measurements().await;
    assert_eq!(expected.matches("\"line_points\": 7").count(), 2, "{expected}");

    for generation in [published, staged] {
        stored_as(
            generation,
            &format!("UPDATE route_previews SET measurements = {WITHOUT_LINES} WHERE generation_id = $1"),
        )
        .await;
    }
    assert_eq!(backfilled().await, expected);

    // What is there already is left alone, and so is a generation without measurements: they are measured as it is read.
    stored_as(
        published,
        "UPDATE route_previews SET measurements = measurements || '{\"kept\": true}' WHERE generation_id = $1",
    )
    .await;
    stored_as(
        staged,
        "UPDATE route_previews SET measurements = NULL WHERE generation_id = $1",
    )
    .await;
    let before = measurements().await;
    assert_eq!(backfilled().await, before);
}

#[laravel::test]
async fn a_walk_that_is_a_boat_crossing_from_end_to_end_is_no_walk(app: Application) {
    let generation = derived_from(&[
        piece(1, "1", "Testsundet", [0, 300], 0, WET),
        piece(2, "1", "Testsundet", [300, 500], 0, WET),
        piece(3, "2", "Testneset", [0, 400], 100, ""),
    ])
    .await;
    let (boat, walk) = (numbered(generation, "1").await, numbered(generation, "2").await);
    let revision = shown(generation).await;
    let area = around_the_trails();

    let answer = found(&app, &json!({ "box": area })).await;
    assert_eq!(ids(&answer), [walk.to_string()]);
    assert_eq!(answer["total"], 1);
    let by_name = found(&app, &json!({ "box": area, "text": "Testsundet" })).await;
    assert_eq!(by_name["total"], 0, "{by_name}");

    // It opens from the map, says what it is and is not followed.
    let told = read(&look(&app, boat, "").await)["result"].clone();
    assert_eq!(told["crossing"], "all", "{told}");
    assert_eq!(told["name"], "Testsundet");
    for key in ["segment_count", "mapped_m", "road_m"] {
        assert!(told.get(key).is_none(), "{told}");
    }
    assert_eq!(told["restrictions"], Value::Null);
    is_refused(&app, &area, boat, revision, "catalogue.follow.boat", false).await;
    app.command_args(["routes:report", &generation.to_string()])
        .await
        .assert_successful()
        .assert_output_contains(&format!("  {:<24}{:>12}", "  by boat", 1));
}

#[laravel::test]
async fn a_walk_with_a_crossing_says_so_and_tells_its_length_apart_from_it(app: Application) {
    let generation = derived_from(&[
        piece(1, "1", "Testneset", [0, 400], 0, ""),
        piece(2, "1", "Testneset", [400, 700], 0, WET),
        Trail {
            family: SKI,
            ..piece(3, "2", "Testisen", [0, 300], 200, WET)
        },
        Trail {
            family: CYCLE,
            ..piece(4, "3", "Testvegen", [0, 300], 300, "")
        },
    ])
    .await;
    let [walk, ice, cycle] = [
        numbered(generation, "1").await,
        numbered(generation, "2").await,
        numbered(generation, "3").await,
    ];
    let revision = shown(generation).await;

    for told in told_twice(&app, walk, &["walking"]).await {
        assert_eq!(told["crossing"], "part", "{told}");
        assert!(is_about(&told["length_m"], 700.0), "{told}");
        assert!(is_about(&told["crossing_m"], 300.0), "{told}");
        assert_eq!(told["restrictions"], Value::Null, "{told}");
        assert_eq!(told["follow"], true, "{told}");
    }
    // The line to follow is all of it, the crossing too.
    let line = read(&line_of(&app, walk, revision).await);
    assert!(is_about(&line["total_m"], 700.0), "{line}");

    let [row, told] = told_twice(&app, ice, &["skiing"]).await;
    assert_eq!(told["restrictions"], json!(["over_water"]), "{told}");
    for told in [row, told] {
        assert_eq!(told["crossing"], Value::Null, "ice is skied: {told}");
        assert_eq!(told["crossing_m"], Value::Null, "{told}");
    }
    for told in told_twice(&app, cycle, &["cycling"]).await {
        assert_eq!(told["crossing"], Value::Null, "{told}");
        assert_eq!(told["crossing_m"], Value::Null, "{told}");
    }
}

#[laravel::test]
async fn a_route_that_is_not_marked_says_so_and_one_of_which_it_is_not_known_does_not(app: Application) {
    let generation = derived_from(&[
        piece(1, "1", "Testløypa", [0, 300], 0, UNMARKED),
        piece(2, "1", "Testløypa", [300, 600], 0, UNMARKED),
        piece(3, "2", "Testløypa", [0, 300], 100, UNMARKED),
        piece(4, "2", "Testløypa", [300, 600], 100, MARKED),
        piece(5, "3", "Testløypa", [0, 300], 200, MARKED),
        piece(6, "3", "Testløypa", [300, 600], 200, "<app:merking>SM</app:merking>"),
        piece(7, "4", "Testløypa", [0, 300], 300, ""),
    ])
    .await;
    let mut routes = Vec::new();
    for number in ["1", "2", "3", "4"] {
        routes.push(numbered(generation, number).await);
    }
    shown(generation).await;

    for (route, wanted) in routes
        .into_iter()
        .zip([json!("unmarked"), json!("partly"), Value::Null, Value::Null])
    {
        for told in told_twice(&app, route, &["walking"]).await {
            assert_eq!(told["marking"], wanted, "{told}");
        }
    }
}

#[laravel::test]
async fn a_route_of_several_grades_is_told_by_its_hardest(app: Application) {
    let on_row =
        |at, number, from, row, grade| graded(grade, piece(at, number, "Testløypa", [from, from + 300], row, ""));
    let generation = derived_from(&[
        on_row(1, "1", 0, 0, "G"),
        on_row(2, "1", 300, 0, "R"),
        on_row(3, "2", 0, 100, "G"),
        on_row(4, "2", 300, 100, ""),
        on_row(5, "3", 0, 200, "B"),
        on_row(6, "3", 300, 200, "I"),
        on_row(7, "4", 0, 300, ""),
    ])
    .await;
    let mut routes = Vec::new();
    for number in ["1", "2", "3", "4"] {
        routes.push(numbered(generation, number).await);
    }
    shown(generation).await;

    let wanted = [
        ("mixed", json!("demanding")),
        ("partial", json!("easy")),
        ("partial", json!("medium")),
        ("unknown", Value::Null),
    ];
    for (route, (state, grade)) in routes.into_iter().zip(wanted) {
        for told in told_twice(&app, route, &["walking"]).await {
            assert_eq!(
                (&told["grade_state"], &told["grade"]),
                (&json!(state), &grade),
                "{told}"
            );
        }
    }
}

#[laravel::test]
async fn a_reviewer_is_told_marking_crossings_grade_and_ice_of_the_way(app: Application) {
    let trails = [
        graded("G", piece(1, "1", "Testneset", [0, 400], 0, MARKED)),
        graded(
            "R",
            piece(
                2,
                "1",
                "Testneset",
                [400, 700],
                0,
                "<app:merking>NEI</app:merking><app:ruteFølger>VV</app:ruteFølger>",
            ),
        ),
        Trail {
            family: SKI,
            ..piece(3, "2", "Testisen", [0, 300], 200, WET)
        },
    ];
    let generation = derived_from(&trails).await;
    let (walked, ice) = (numbered(generation, "1").await, numbered(generation, "2").await);
    let mut document = walk(&trails[0], walked, None, None);
    document.segments.push(DirectedSegment {
        local_id: trails[1].id.clone(),
        ..document.segments[0].clone()
    });
    let spot = |east| {
        let [longitude, latitude] = to_longitude_latitude([east, 6_650_000.0]);

        Spot { longitude, latitude }
    };
    (document.start, document.end) = (spot(262_000.0), Some(spot(262_700.0)));
    let now = laravel::now().timestamp();
    let ceilings = Ceilings::default();
    // What the way has to accept is what the route itself is told to have.
    let listed = app
        .command_args([
            "routes:report".to_owned(),
            generation.to_string(),
            format!("--route={walked}"),
        ])
        .await;
    listed.assert_exit_code(0);
    let listed = listed.output().to_owned();
    for part in ["398 m, marked, easy, to", "299 m, not marked, demanding, by boat, to"] {
        assert!(listed.contains(part), "{part} in {listed}");
    }
    document.accepted_remarks = ["grade_mixed", "over_water"].map(str::to_owned).into();

    let checked = check(&document, generation, &ceilings, now)
        .await
        .unwrap_or_else(|unfit| panic!("holds: {unfit}"))
        .to_string();
    for line in [
        "  along        398 m: marked, easy\n",
        "  along        299 m: not marked, demanding, by boat\n",
    ] {
        assert!(checked.contains(line), "{line} in {checked}");
    }

    let [west, south] = to_longitude_latitude([261_900.0, 6_649_900.0]);
    let [east, north] = to_longitude_latitude([262_800.0, 6_650_300.0]);
    let area = app
        .command_args([
            "routes:report".to_owned(),
            generation.to_string(),
            format!("--area={west},{south},{east},{north}"),
        ])
        .await;
    area.assert_exit_code(0);
    let area = area.output().to_owned();
    for said in [
        "grade demanding, the hardest of several",
        "partly marked",
        "by boat in part",
        "over water or ice",
    ] {
        assert!(area.contains(said), "{said} in {area}");
    }

    // And what the page is told of the outing.
    let stored = store(&document, generation, &ceilings, now)
        .await
        .unwrap_or_else(|unfit| panic!("stored: {unfit}"));
    shown(generation).await;
    publish_reviews(generation, &[stored.review_id]).await;
    let told = read(&look(&app, stored.outing, "").await)["result"].clone();
    assert_eq!(told["marking"], "partly", "{told}");
    assert_eq!(told["crossing"], "part", "{told}");
    assert!(is_about(&told["total_m"], 700.0), "{told}");
    assert!(is_about(&told["crossing_m"], 300.0), "{told}");
    assert_eq!(
        (&told["grade_state"], &told["grade"]),
        (&json!("mixed"), &json!("demanding"))
    );
    let [row, told] = told_twice(&app, ice, &["skiing"]).await;
    assert_eq!(told["restrictions"], json!(["over_water"]), "{row} {told}");
}

// ---------------------------------------------------------------------------------------------
// The parts of a route that is in parts
// ---------------------------------------------------------------------------------------------

/// The public id of the route numbered `number` in a generation.
async fn route_numbered(generation: i64, number: &str) -> Uuid {
    db::query!(
        "SELECT DISTINCT i.public_id FROM route_memberships m
           JOIN route_groups g ON g.generation_id = m.generation_id AND g.id = m.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE m.generation_id = {generation} AND m.number = {number}"
    )
    .scalar::<Uuid>()
    .await
    .expect("a query")
    .expect("the route")
}

/// A segment of the route numbered `number` with these places in the source's metres.
fn course(at: u32, number: &str, places: &[[u32; 2]]) -> Trail {
    Trail {
        course: places.to_vec(),
        ..trail(at, number, "Testløypa")
    }
}

fn told_places(source: &[[u32; 2]]) -> Vec<Point> {
    let places: Vec<Point> = source
        .iter()
        .map(|place| to_longitude_latitude(place.map(f64::from)))
        .collect();

    places
}

/// The whole line of one, which unlike a preview may be kept.
async fn drawn_whole(app: &Application, id: Uuid, revision: i64) -> Value {
    let response = look(app, id, &format!("/line?revision={revision}")).await;
    response.assert_status(200);

    serde_json::from_str(&response.text()).expect("JSON")
}

/// A line as it is handed out to be followed, to six decimals to be held against the source's places.
fn followed_line(answer: &Value) -> Vec<Point> {
    let line: Vec<Point> = serde_json::from_value(answer["line"].clone()).expect("a line");

    rounded(&line)
}

#[laravel::test]
async fn a_route_in_parts_tells_them_and_a_line_or_a_loop_of_them_is_followed(app: Application) {
    // A line over a small gap, a longer loop, three ways from one place, and a route that is one line.
    let west = [[262_000, 6_660_000], [262_400, 6_660_000]];
    let east = [[262_420, 6_660_000], [262_820, 6_660_000]];
    let ring = [
        [270_000, 6_660_000],
        [270_400, 6_660_000],
        [270_400, 6_660_300],
        [270_000, 6_660_000],
    ];
    let hub = [265_000, 6_660_000];
    let generation = derived_from(&[
        course(1, "1", &west),
        course(2, "1", &east),
        course(3, "1", &ring),
        course(4, "1", &[hub, [265_100, 6_660_000]]),
        course(5, "1", &[hub, [264_900, 6_660_000]]),
        course(6, "1", &[hub, [265_000, 6_660_100]]),
        course(7, "2", &[[280_000, 6_660_000], [280_400, 6_660_000]]),
    ])
    .await;
    let revision = shown(generation).await;
    let (route, whole) = (
        route_numbered(generation, "1").await,
        route_numbered(generation, "2").await,
    );
    let section = |id: Uuid, asked: &str| {
        let query = format!("/geometry?revision={revision}&section={asked}");
        let app = &app;
        async move { look(app, id, &query).await }
    };

    let preview = read(&look(&app, route, "").await);
    assert_eq!(preview["result"]["shape"], "sections");
    assert_eq!(preview["result"]["sections"], 3);
    assert_eq!(preview["result"]["follow_reason"], "catalogue.follow.sections");
    let parts = preview["sections"].as_array().expect("the parts").clone();
    let lengths: Vec<i64> = parts
        .iter()
        .map(|part| part["length_m"].as_i64().expect("metres"))
        .collect();
    assert!(lengths.is_sorted_by(|a, b| a >= b), "longest first: {lengths:?}");
    for (at, (shape, follow)) in [("loop", true), ("line", true), ("network", false)].iter().enumerate() {
        let part = &parts[at];
        assert_eq!(
            (&part["section"], &part["shape"], &part["follow"]),
            (&json!(at), &json!(shape), &json!(follow))
        );
        // One that is no one line is followed as its lines, and says so beside the reason it always had.
        assert_eq!(part.get("follow_lines").is_some(), !follow, "{part}");
    }
    assert_eq!(parts[2]["follow_lines"], true);
    // Each has its own picture, a line or a loop as one line: the way it is followed.
    assert_eq!(drawn(&parts[1]["lines"]).len(), 1);
    let ends = rounded(&told_places(&[west[0], east[1]]));
    assert_eq!(
        [
            drawn(&parts[1]["lines"])[0][0],
            *drawn(&parts[1]["lines"])[0].last().expect("an end")
        ],
        ends[..]
    );
    assert_eq!(drawn(&parts[2]["lines"]).len(), 3);
    assert_eq!(parts[2]["follow_reason"], "catalogue.follow.network");
    assert!(parts[0].get("follow_reason").is_none(), "{preview}");

    let round = read(&section(route, "0").await);
    let line = followed_line(&round);
    assert_eq!(line.len(), 4);
    assert_eq!(line.first(), line.last());
    assert_eq!(round["total_m"], parts[0]["length_m"]);

    let along = read(&section(route, "1").await);
    assert_eq!(
        followed_line(&along),
        rounded(&told_places(&[west[0], west[1], east[0], east[1]]))
    );
    assert_eq!(along["total_m"], parts[1]["length_m"]);
    assert!(
        along["total_m"].as_i64().expect("metres") > 810,
        "the leg is in the length"
    );
    assert_eq!(
        (&along["id"], &along["route_id"]),
        (&json!(route.to_string()), &json!(route.to_string()))
    );
    assert!(along.get("finish").is_none(), "{along}");

    let arms = read(&section(route, "2").await);
    let hub = [[265_100, 6_660_000], [264_900, 6_660_000], [265_000, 6_660_100]].map(|end| told_places(&[hub, end]));
    assert_lines(&arms, &hub);
    assert_eq!(arms["total_m"], parts[2]["length_m"]);
    assert_eq!(arms["id"], route.to_string());
    section(route, "3").await.assert_status(404);
    section(whole, "0").await.assert_status(404);
    section(route, "one").await.assert_status(422);
    // The whole is the lines of all its parts. The gap that the line of its part goes over stays a gap here.
    let every = read(&line_of(&app, route, revision).await);
    let source = [&west[..], &east, &ring].map(told_places);
    assert_lines(&every, &[&source[..], &hub].concat());

    // The whole line says which of its lines are of which part, in their order: what the source does not join stays
    // apart.
    let lines = drawn_whole(&app, route, revision).await;
    assert_eq!(lines["section_lines"], json!([1, 2, 3]), "{lines}");
    assert_eq!(drawn(&lines["lines"]).len(), 6);
    assert_eq!(drawn(&lines["lines"])[0].len(), 4, "the loop first");

    let one = read(&look(&app, whole, "").await);
    assert!(one.get("sections").is_none(), "{one}");
    let lines = drawn_whole(&app, whole, revision).await;
    assert!(lines.get("section_lines").is_none(), "{lines}");

    switches::turn(Switch::Follow, true, "log 1").await.expect("off");
    let preview = read(&look(&app, route, "").await);
    for (at, part) in preview["sections"].as_array().expect("the parts").iter().enumerate() {
        assert_eq!(part["follow_reason"], "catalogue.follow.off", "{part}");
        assert!(part.get("follow_lines").is_none(), "{part}");
        refused(
            &section(route, &at.to_string()).await,
            409,
            Some("catalogue.follow.off"),
        );
    }
}

#[laravel::test]
async fn a_part_that_branches_is_refused_by_boat_and_where_the_whole_route_is_too_long(app: Application) {
    // Three ways from one place on land and three on water, and a line apart from both.
    let star = |first: u32, middle: u32, says: &'static str| {
        [[middle + 200, 0], [middle - 200, 0], [middle, 200]]
            .into_iter()
            .zip(first..)
            .map(move |([east, north], at)| Trail {
                says,
                ..course(at, "1", &[[middle, 6_660_000], [east, 6_660_000 + north]])
            })
    };
    let mut trails: Vec<Trail> = star(1, 265_000, "").chain(star(4, 268_000, WET)).collect();
    trails.push(course(7, "1", &[[262_000, 6_660_000], [262_400, 6_660_000]]));
    let generation = derived_from(&trails).await;
    let revision = shown(generation).await;
    let route = route_numbered(generation, "1").await;
    let whole = format!("/geometry?revision={revision}");
    // Every part, as the preview tells it and as it is handed out.
    let hold = async |wanted: [Option<&str>; 3]| {
        let preview = read(&look(&app, route, "").await);
        let parts = preview["sections"].as_array().expect("the parts");
        assert_eq!(parts.len(), 3, "{preview}");
        for (at, part) in parts.iter().enumerate() {
            let kind = match (part["shape"].as_str(), part["crossing"].as_str()) {
                (Some("line"), _) => 0,
                (_, None) => 1,
                (_, Some(_)) => 2,
            };
            let is_offered = part["follow"] == true || part["follow_lines"] == true;
            let answer = look(&app, route, &format!("{whole}&section={at}")).await;
            match wanted[kind] {
                None => {
                    assert!(is_offered, "{part}");
                    let told = read(&answer);
                    assert_eq!(told.get("lines").is_some(), kind == 1, "{told}");
                }
                Some(reason) => {
                    assert!(!is_offered, "{part}");
                    assert_eq!(part["follow_reason"], reason, "{part}");
                    refused(&answer, 409, Some(reason));
                }
            }
        }
    };

    let boat = Some("catalogue.follow.boat");
    hold([None, None, boat]).await;
    // The boats are among the lines of the whole.
    let every: Vec<Vec<Point>> = trails.iter().map(|trail| told_places(&trail.course)).collect();
    assert_lines(&read(&look(&app, route, &whole).await), &every);

    // Only the whole route's points are counted. A part that is a line has its own, and can be followed under a route
    // that says it is in parts, and not that it is too long.
    measured_as(generation, "line_points", 20_001.0).await;
    hold([None, Some("catalogue.follow.too_long"), boat]).await;
    let told = read(&look(&app, route, "").await)["result"].clone();
    assert_eq!(told["follow_reason"], "catalogue.follow.sections", "{told}");
    assert!(told.get("follow_lines").is_none(), "{told}");
    refused(&look(&app, route, &whole).await, 409, Some("catalogue.follow.sections"));
}

#[laravel::test]
async fn at_most_fifty_parts_are_told_with_the_count_of_all(app: Application) {
    // Fifty-two lines, each a little longer than the one before and far from it.
    let trails: Vec<Trail> = (0..52)
        .map(|at| {
            let from = 262_000 + at * 300;

            course(at + 1, "1", &[[from, 6_660_000], [from + 100 + at, 6_660_000]])
        })
        .collect();
    let generation = derived_from(&trails).await;
    let revision = shown(generation).await;
    let route = route_numbered(generation, "1").await;

    let preview = read(&look(&app, route, "").await);
    let parts = preview["sections"].as_array().expect("the parts");

    assert_eq!((parts.len(), &preview["result"]["sections"]), (50, &json!(52)));
    // The total uses every source segment, including the two missing from the list, without the gaps.
    assert_eq!(preview["result"]["segment_count"], 52);
    assert!(is_about(&preview["result"]["mapped_m"], 6_526.0), "{preview}");
    assert!(
        parts[0]["length_m"].as_i64() > parts[49]["length_m"].as_i64(),
        "{preview}"
    );
    let lines = drawn_whole(&app, route, revision).await;
    assert_eq!(lines["section_lines"], json!(vec![1; 50]));
    assert_eq!(
        drawn(&lines["lines"]).len(),
        52,
        "those that are not told are there too"
    );
    let followed = read(&line_of(&app, route, revision).await);
    let every: Vec<Vec<Point>> = trails.iter().map(|trail| told_places(&trail.course)).collect();
    assert_lines(&followed, &every);
}

#[laravel::test]
async fn a_suspension_closes_every_part_of_its_route(app: Application) {
    let pieces = [
        course(1, "1", &[[262_100, 6_650_000], [262_200, 6_650_000]]),
        course(2, "1", &[[264_000, 6_650_000], [264_100, 6_650_000]]),
        // Three ways from one place, which no one line goes through.
        course(3, "1", &[[266_000, 6_650_000], [266_100, 6_650_000]]),
        course(4, "1", &[[266_000, 6_650_000], [265_900, 6_650_000]]),
        course(5, "1", &[[266_000, 6_650_000], [266_000, 6_650_100]]),
    ];
    let generation = derived_from(&pieces).await;
    let route = route_numbered(generation, "1").await;
    let spot = |east| {
        let [longitude, latitude] = to_longitude_latitude([east, 6_650_000.0]);

        Spot { longitude, latitude }
    };
    let document = Document {
        start: spot(262_100.0),
        end: Some(spot(262_200.0)),
        ..walk(&pieces[0], route, None, None)
    };
    let outing = store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .unwrap_or_else(|unfit| panic!("stored: {unfit}"))
        .outing;
    let revision = shown(generation).await;

    suspend(outing, "log 2").await.expect("suspended");

    let preview = read(&look(&app, route, "").await);
    let parts = preview["sections"].as_array().expect("the parts");
    assert_eq!((parts.len(), &parts[0]["shape"]), (3, &json!("network")), "{preview}");
    for (at, part) in parts.iter().enumerate() {
        assert_eq!(part["follow_reason"], "catalogue.follow.part_closed", "{preview}");
        assert!(part.get("follow_lines").is_none(), "{preview}");
        let answer = look(&app, route, &format!("/geometry?revision={revision}&section={at}")).await;
        refused(&answer, 409, Some("catalogue.follow.part_closed"));
    }
}
