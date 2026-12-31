//! What a route or an outing is told as, from what a statement reads of it (`docs/app-api.md`, "The route
//! catalogue"): a search's results, and the rows of a list of ids that a person keeps ("Favourite routes").
//!
//! **A list of ids is shown as a search would show it now**: an outing that is all of its route stands for the route,
//! and the two are one thing, kept under the route's id. What has nothing to show is left out, as in
//! [`selection::find`](super::selection::find). **And as there, what that finds is here although no search lists it**:
//! a path with neither name nor number (`unnamed`), and a walking or cycling route that is over water from end to end.
//! Each opens from the map, so it can be kept. Like the search this reads the catalogue's tables and nothing else: no
//! account, and not who keeps the ids.

use std::collections::HashMap;

use laravel::db::{self, FromRow, Json};
use laravel::str::Uuid;
use serde::Serialize;
use serde_json::value::RawValue;

use super::closing::closed_in_part;
use super::publish::Publication;
use super::search::{Follow, LineFacts, Marked, NoFollow, Summary, listed, six_decimals, whole_metres};
use super::stage::failure;
use super::{Failure, Reason};

/// The columns a result is told from, by these names in the statement that reads them. Every one is empty in a row
/// that holds no result.
#[derive(FromRow)]
pub(super) struct Facts {
    pub id: Option<Uuid>,
    route_id: Option<Uuid>,
    covers_route: Option<bool>,
    followable: Option<bool>,
    shows_start: Option<bool>,
    within_limits: Option<bool>,
    /// Only of a route with no one way through it.
    line_facts: Option<Json<LineFacts>>,
    label: Option<String>,
    name: Option<String>,
    place: Option<String>,
    number: Option<String>,
    activity: Option<String>,
    special_types: Option<Json<Vec<String>>>,
    grade_state: Option<String>,
    grade: Option<String>,
    shape: Option<String>,
    sections: Option<i32>,
    length_m: Option<f64>,
    marking: Option<String>,
    crossing: Option<String>,
    crossing_m: Option<f64>,
    finish: Option<String>,
    one_way_m: Option<f64>,
    total_m: Option<f64>,
    west: Option<f64>,
    south: Option<f64>,
    east: Option<f64>,
    north: Option<f64>,
    start_x: Option<f64>,
    start_y: Option<f64>,
    reviewed_on: Option<String>,
    drawing: Option<String>,
}

/// What is told of one result wherever it is listed: what it is, and a small picture of it.
#[derive(Debug, Clone, Serialize)]
pub struct Told {
    #[serde(flatten)]
    pub summary: Summary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drawing: Option<Box<RawValue>>,
}

impl Facts {
    /// What these columns say. `is_closed` is whether the route is among those [`closed_in_part`]. `None` for a row
    /// that lacks what every result has.
    pub(super) fn told(self, follow_off: bool, is_closed: bool) -> Option<Told> {
        // Only an outing has a route to name and a review to speak of.
        let is_outing = self.covers_route.is_some();
        let shows_start = self.shows_start == Some(true);
        let lines = self.line_facts.map(|facts| facts.0).unwrap_or_default();
        let follow = match is_outing {
            true => NoFollow::of_outing(follow_off, self.followable == Some(true), shows_start)
                .map_or(Follow::Line, Follow::No),
            false => Follow::of_route(
                follow_off,
                &Marked {
                    crossing: self.crossing.as_deref(),
                    shape: self.shape.as_deref()?,
                    within_limits: self.within_limits,
                    length_m: self.length_m,
                    lines,
                    is_closed,
                },
            ),
        };
        let drawing = match self.drawing {
            Some(drawing) => Some(RawValue::from_string(drawing).ok()?),
            None => None,
        };
        let summary = Summary {
            community_revision: None,
            kind: if is_outing { "outing" } else { "route" },
            id: self.id?,
            route_id: self.route_id,
            covers_route: self.covers_route,
            label: self.label?,
            name: self.name,
            place: self.place,
            mapped_m: lines.mapped_m.map(whole_metres).filter(|&m| m > 0),
            number: self.number,
            activity: self.activity?,
            special_types: self.special_types?.0,
            grade_state: self.grade_state?,
            grade: self.grade,
            shape: self.shape?,
            sections: self.sections?,
            length_m: self.length_m.map(whole_metres),
            marking: self.marking,
            crossing: self.crossing,
            crossing_m: self.crossing_m.map(whole_metres),
            finish: self.finish,
            one_way_m: self.one_way_m.map(whole_metres),
            total_m: self.total_m.map(whole_metres),
            bounds: [self.west?, self.south?, self.east?, self.north?].map(six_decimals),
            start: self
                .start_x
                .zip(self.start_y)
                .filter(|_| shows_start)
                .map(|(x, y)| [x, y].map(six_decimals)),
            reviewed_on: self.reviewed_on.filter(|_| shows_start),
            follow: follow.is_line(),
            follow_reason: follow.reason(),
            follow_lines: follow.is_lines(),
        };

        Some(Told { summary, drawing })
    }
}

/// What an asked id is shown as.
#[derive(Debug, Clone)]
pub struct Shown {
    /// The id it is kept under: the route's where the asked one is an outing that is all of it, else the asked one.
    pub kept: Uuid,
    /// Every id that is this same thing now: `kept` first, and the outings that are all of it where it is a route. An
    /// id that was kept before an outing covered its route again is among them.
    pub ids: Vec<Uuid>,
    pub told: Told,
}

/// One row of the statement below.
struct Row {
    asked: Uuid,
    kept: Uuid,
    group_id: i32,
    outings: Json<Vec<Uuid>>,
    facts: Facts,
}

impl FromRow for Row {
    fn from_row(row: &db::Row) -> laravel::Result<Self> {
        Ok(Self {
            asked: row.try_get("asked")?,
            kept: row.try_get("kept")?,
            group_id: row.try_get("group_id")?,
            outings: row.try_get("outings")?,
            facts: Facts::from_row(row)?,
        })
    }
}

/// What each of `ids` is shown as in the publication, by the asked id; one with nothing to show is not there. **One
/// statement for the rows however many there are, and one for what is closed** where a row is a route. Call it
/// inside the [`publish::read`](super::publish::read) that gave the publication.
///
/// An error carries the database's code and never its message.
pub async fn of(publication: &Publication, ids: &[Uuid]) -> laravel::Result<HashMap<Uuid, Shown>> {
    let rows = rows(publication, ids).await.map_err(failure)?;
    // Only a route that is not stood for by an outing is followed or not by what is closed.
    let closed = match rows.iter().any(|row| row.facts.covers_route.is_none()) {
        true => closed_in_part(publication.generation_id).await.map_err(failure)?,
        false => Default::default(),
    };

    rows.into_iter()
        .map(|row| {
            let (asked, kept) = (row.asked, row.kept);
            let ids = std::iter::once(kept).chain(row.outings.0).collect();
            let told = row
                .facts
                .told(publication.follow_off, closed.contains_key(&row.group_id));
            let told = told.ok_or_else(|| Failure::from(Reason::Database))?;

            Ok((asked, Shown { kept, ids, told }))
        })
        .collect()
}

async fn rows(publication: &Publication, ids: &[Uuid]) -> laravel::Result<Vec<Row>> {
    let generation = publication.generation_id;
    let ids = serde_json::to_string(ids)?;
    let reviews = serde_json::to_string(&listed(publication))?;

    db::query!(
        "WITH asked AS MATERIALIZED (
             SELECT DISTINCT a.id::uuid AS id FROM jsonb_array_elements_text({ids}::jsonb) AS a (id)
         ),
         -- The routes that are asked for, and those of the outings that are.
         wanted AS MATERIALIZED (
             SELECT o.identity_id FROM asked a JOIN route_outings o ON o.public_id = a.id
              UNION
             SELECT i.id FROM asked a JOIN route_identities i ON i.public_id = a.id
         ),
         -- Their outings with something to show, as the search has them.
         listed AS MATERIALIZED (
             SELECT o.public_id AS id, o.id AS outing_id, v.review, v.followable, v.shows_start, g.id AS group_id,
                    i.public_id AS route_id,
                    coalesce(route_outing_covers({generation}, g.id, c.feature_ids, r.document ->> 'activity'),
                             false) AND v.stands AS covers_route
               FROM jsonb_to_recordset({reviews}::jsonb) AS v (review bigint, followable boolean, shows_start boolean,
                                                              stands boolean)
               JOIN route_reviews r ON r.id = v.review
               JOIN route_outings o ON o.id = r.outing_id
               JOIN wanted w ON w.identity_id = o.identity_id
               JOIN route_identities i ON i.id = o.identity_id
               JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id AND c.lapse IS NULL
               JOIN route_groups g ON g.generation_id = {generation} AND g.identity_id = o.identity_id
         ),
         -- An outing that is all of its route is the route.
         kept AS (
             SELECT a.id AS asked, coalesce(l.route_id, a.id) AS id
               FROM asked a LEFT JOIN listed l ON l.id = a.id AND l.covers_route
         ),
         -- The outings that are all of a route, by the route: the one that stands for it, one that can be followed
         -- first, and all of their ids. Gathered once: looked for route by route, the cost grew with routes by reviews.
         wholes AS (
             SELECT route_id, (array_agg(review ORDER BY followable DESC, outing_id))[1] AS review,
                    jsonb_agg(id) AS ids
               FROM listed WHERE covers_route GROUP BY route_id
         ),
         -- What each is shown as: an outing that is not all of its route as itself, and a route as the outing that is
         -- all of it where there is one, one that can be followed first, else as itself.
         shown AS (
             SELECT k.asked, k.id AS kept, l.group_id, l.review
               FROM kept k JOIN listed l ON l.id = k.id
              UNION ALL
             SELECT k.asked, k.id, g.id, n.review
               FROM kept k
               JOIN route_identities i ON i.public_id = k.id
               JOIN route_groups g ON g.generation_id = {generation} AND g.identity_id = i.id
               JOIN route_summaries s ON s.generation_id = g.generation_id AND s.group_id = g.id
               LEFT JOIN wholes n ON n.route_id = k.id
         )
         SELECT p.asked, p.kept, p.group_id, coalesce(n.ids, '[]') AS outings, coalesce(l.id, p.kept) AS id, l.route_id,
                l.covers_route, l.followable, l.shows_start,
                -- Looked up row by row: the planner takes a list of ids for a hundred, and joined the whole table.
                (SELECT w.within_limits FROM route_traversals w
                  WHERE p.review IS NULL AND w.generation_id = {generation} AND w.group_id = p.group_id) AS within_limits,
                -- As in the search.
                (SELECT CASE WHEN v.measurements -> 'line_m' IS NOT NULL THEN v.measurements
                             ELSE route_mapped_facts({generation}, p.group_id, s.activity, s.shape) END
                   FROM route_previews v
                  WHERE s.shape NOT IN ('line', 'loop')
                    AND v.generation_id = {generation} AND v.group_id = p.group_id) AS line_facts,
                -- An outing is called what its route is called.
                called.label, called.name, called.number, labels.place,
                coalesce(s.activity, r.document ->> 'activity') AS activity,
                to_jsonb(coalesce(s.special_types, c.special_types)) AS special_types,
                coalesce(s.grade_state, c.grade_state) AS grade_state, coalesce(s.grade, c.grade) AS grade,
                coalesce(s.shape, CASE WHEN r.document ->> 'finish' = 'loop' THEN 'loop' ELSE 'line' END) AS shape,
                coalesce(s.section_count, 1) AS sections, s.line_length_m AS length_m,
                coalesce(s.marking, c.marking) AS marking, coalesce(s.crossing, c.crossing) AS crossing,
                coalesce(s.crossing_m, c.crossing_m) AS crossing_m,
                r.document ->> 'finish' AS finish, c.one_way_m, c.total_m,
                coalesce(s.west, c.west) AS west, coalesce(s.south, c.south) AS south,
                coalesce(s.east, c.east) AS east, coalesce(s.north, c.north) AS north,
                (r.document -> 'start' ->> 'longitude')::float8 AS start_x,
                (r.document -> 'start' ->> 'latitude')::float8 AS start_y,
                r.document ->> 'reviewed_on' AS reviewed_on,
                -- A suspended outing's is of its segments, never of the way it is gone.
                coalesce(s.drawing, CASE WHEN l.shows_start THEN c.drawing ELSE c.marked_drawing END)::text AS drawing
           FROM shown p
           LEFT JOIN wholes n ON n.route_id = p.kept
           LEFT JOIN listed l ON l.review = p.review
           LEFT JOIN route_summaries called ON called.generation_id = {generation} AND called.group_id = p.group_id
           LEFT JOIN route_tile_labels labels ON labels.generation_id = {generation} AND labels.group_id = p.group_id
           LEFT JOIN route_summaries s
             ON p.review IS NULL AND s.generation_id = {generation} AND s.group_id = p.group_id
           LEFT JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = p.review
           LEFT JOIN route_reviews r ON r.id = p.review"
    )
    .select_as::<Row>()
    .await
}
