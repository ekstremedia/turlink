//! One route or outing, to look at before choosing it (`docs/app-api.md`, "The route catalogue", "Preview").
//!
//! It is what the search says of it, what an outing's review says that a person needs before going, and pictures of
//! its line: **the whole, as derived, and on request the stretch around one piece** of it. No picture is a line to
//! navigate by ([`super::itinerary`] is). Of a review only codes and facts are read: its reviewer, references and
//! note are never loaded.
//!
//! **A suspended outing is pictured by the marked segments it uses** and not by the way it is gone, the whole and the
//! stretch alike, so that the pictures do not depend on where it starts.
//!
//! The whole picture was drawn when the generation was derived. A stretch reads only pieces crossing its window.
//! The marked route's lengths use complete source segments, never the picture. They are stored with the preview
//! at derivation. What is chosen among a stretch's points is chosen away from the request's thread.

use laravel::db::{self, FromRow, Json};
use laravel::str::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::closing::closed_in_part;
use super::derive::StoredPart;
use super::draw::{self, Place};
use super::publish::Publication;
use super::review::{Finish, Lapse};
use super::search::{
    DEGREE_M, Follow, LineFacts, Marked, NoFollow, Summary, listed, may_stand_for_route, six_decimals, whole_metres,
};
use super::selection::Selected;
use super::stage::failure;
use super::{Failure, Reason, blocking};

/// Metres across the window around a chosen piece: about what a phone's map shows at the zoom where paths and the
/// names of places are read (13, about 10 m a pixel at 60 degrees north).
pub const WINDOW_M: f64 = 4_000.0;

/// What is left around a piece that is longer than that.
const MARGIN_M: f64 = 250.0;

/// The most places of all the lines of a preview, the whole and the stretch together.
pub const VERTICES: usize = 512;

/// The most of them that the stretch takes: the whole always has a quarter left, enough to show where the stretch
/// lies.
const DETAIL_VERTICES: usize = 384;

/// The most outings a route's preview names.
const OUTINGS: i64 = 8;

/// What is shown of one route or outing.
#[derive(Debug, Serialize)]
pub struct Preview {
    pub result: Described,
    #[serde(rename = "preview")]
    pub picture: Picture,
    /// The parts of a route that is in parts, the longest first: at most 50 of the `sections` it says it has.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sections: Vec<Section>,
}

/// One part of a route that is in parts. Its number is its place in the list, and holds within one publication: the
/// line to follow is asked for by it.
#[derive(Debug, Serialize)]
pub struct Section {
    pub section: usize,
    /// One-based display number along the route. Never sent to the geometry endpoint.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<usize>,
    pub shape: String,
    pub length_m: i64,
    /// As a route's: `part` or `all` of it is by boat, and how many metres of `length_m` are.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crossing: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crossing_m: Option<i64>,
    /// These three as a route's.
    pub follow: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub follow_reason: Option<&'static str>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub follow_lines: bool,
    /// Its own picture, as `preview.lines` has the whole route's.
    pub lines: Box<RawValue>,
}

/// What a result list says of it, with the selected route's measurements or an outing's review.
#[derive(Debug, Serialize)]
pub struct Described {
    #[serde(flatten)]
    pub summary: Summary,
    /// Day the route identity or outing was first registered in TurLink, in Norway.
    pub added_on: String,
    /// Distinct mapped segments, including any boat crossings on a mixed route.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_count: Option<i32>,
    /// Direction of the part strip, south to north (`ns`) or west to east (`we`). Absent when it would mislead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub axis: Option<String>,
    /// How much of a walking route its source says runs along a car road.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub road_m: Option<i64>,
    /// Where an outing finishes, or turns. `[longitude, latitude]`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<[f64; 2]>,
    /// What the start rests on, as a code.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_evidence: Option<String>,
    /// How one gets to the start, as a code.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restrictions: Option<Vec<String>>,
    /// The day the review has to be looked at again, from which it no longer holds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recheck_on: Option<String>,
    /// A route's reviewed outings that have something to show, those that are all of it first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub outings: Vec<OutingOf>,
}

/// An outing of a route, as the route's own preview names it: a map draws only routes, and leads to their outings by
/// this. What an outing's own preview says of it, and nothing more.
#[derive(Debug, Serialize, FromRow)]
pub struct OutingOf {
    pub id: Uuid,
    pub covers_route: bool,
    pub finish: String,
    pub total_m: i64,
    /// How much of `total_m` is by boat, where some of it is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crossing_m: Option<i64>,
}

/// The pictures, as the coordinates of GeoJSON `MultiLineString`s.
#[derive(Debug, Serialize)]
pub struct Picture {
    /// The whole. **An outing's is in the direction it is gone**, unless it is suspended: then, as a route's, its lines
    /// have no order.
    pub lines: Box<RawValue>,
    /// Whether some of the line did not fit.
    pub partial: bool,
    /// The stretch around the piece asked for, when the whole does not lie within its window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<Box<RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail_partial: Option<bool>,
    /// `[west, south, east, north]` of the window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail_bounds: Option<[f64; 4]>,
}

/// The whole of one, as read.
struct Whole {
    described: Described,
    bounds: [f64; 4],
    lines: String,
    partial: bool,
    sections: Vec<Section>,
}

/// The piece asked for.
#[derive(FromRow)]
struct Chosen {
    line: Json<Vec<Place>>,
    west: f64,
    south: f64,
    east: f64,
    north: f64,
}

/// The preview of what was selected, with the stretch around the piece numbered `part` if one is asked for. `None`
/// when the route has no piece of that number, or an outing does not go over it. Call it inside the
/// [`publish::read`](super::publish::read) that gave the publication.
pub async fn preview(
    publication: &Publication,
    id: Uuid,
    selected: Selected,
    part: Option<u64>,
) -> laravel::Result<Option<Preview>> {
    let generation = publication.generation_id;
    let (group, review, whole) = match selected {
        Selected::Route { group } => {
            let is_closed = closed_in_part(generation).await?.contains_key(&group);
            let route = route(generation, group, id, publication.follow_off, is_closed).await?;

            (group, None, route)
        }
        Selected::Outing { review, group, state } => {
            let outing = outing(generation, group, review, state, publication.follow_off).await?;

            (group, Some(review), outing)
        }
    };
    // A suspended outing's start and direction are withheld: it is pictured by its segments.
    let is_suspended = matches!(
        selected,
        Selected::Outing {
            state: Err(Lapse::Suspended),
            ..
        }
    );

    let around = match part {
        None => None,
        Some(part) => {
            let Some(chosen) = chosen(generation, group, review, part).await? else {
                return Ok(None);
            };
            let window = window(&chosen);
            if is_within(whole.bounds, window) {
                None
            } else {
                let lines = match review {
                    Some(review) if !is_suspended => outing_stretch(generation, review, window).await?,
                    // A route's, and for a suspended outing as much of its route's as its segments are.
                    _ => route_stretch(generation, group, review, window).await?,
                };
                Some(Around {
                    lines,
                    piece: chosen.line.0,
                    window,
                })
            }
        }
    };

    let (stored, partial) = (whole.lines, whole.partial);
    // Choosing among the points of a long line would hold up every other request of the thread.
    let picture = blocking(move || picture(stored, partial, around)).await?;
    let outings = match selected {
        Selected::Route { group } => outings_of(publication, group).await?,
        Selected::Outing { .. } => Vec::new(),
    };

    Ok(Some(Preview {
        result: Described {
            outings,
            ..whole.described
        },
        picture,
        sections: whole.sections,
    }))
}

/// The outings of a route that a search would show: one that is followable, expired or suspended. Any other has lapsed,
/// and so has nothing to show. Those that go over all of it come first, and one of them stands for it in a list unless
/// its review has run out.
async fn outings_of(publication: &Publication, group: i32) -> laravel::Result<Vec<OutingOf>> {
    if publication.reviews.is_empty() {
        return Ok(Vec::new());
    }
    let generation = publication.generation_id;
    let reviews = serde_json::to_string(&listed(publication))?;

    let outings = db::query!(
        "SELECT id, covers AND stands AS covers_route, finish, total_m, crossing_m
           FROM (SELECT o.public_id AS id, r.id AS review, v.stands, round(c.crossing_m)::bigint AS crossing_m,
                        coalesce(route_outing_covers({generation}, g.id, c.feature_ids, r.document ->> 'activity'),
                                 false) AS covers,
                        r.document ->> 'finish' AS finish, round(c.total_m)::bigint AS total_m
                   FROM route_groups g
                   JOIN route_outings o ON o.identity_id = g.identity_id
                   JOIN route_reviews r ON r.outing_id = o.id
                   JOIN jsonb_to_recordset({reviews}::jsonb) AS v (review bigint, stands boolean) ON v.review = r.id
                   JOIN route_outing_outcomes c
                     ON c.generation_id = {generation} AND c.review_id = r.id AND c.lapse IS NULL
                  WHERE g.generation_id = {generation} AND g.id = {group}) held
          ORDER BY covers DESC, review
          LIMIT {OUTINGS}"
    )
    .select_as::<OutingOf>()
    .await
    .map_err(failure)?;

    Ok(outings)
}

/// What a window around a piece holds, as read.
struct Around {
    lines: Vec<Vec<Place>>,
    piece: Vec<Place>,
    window: [f64; 4],
}

/// The pictures of one preview: the stretch around a piece first, and the whole in what room that leaves.
fn picture(stored: String, partial: bool, around: Option<Around>) -> Result<Picture, Failure> {
    let stretch = around.map(|around| {
        let first = holding(&around.lines, &around.piece);
        let (lines, partial) = draw::within(&around.lines, first, DETAIL_VERTICES);

        (lines, partial, around.window.map(six_decimals))
    });
    let taken = stretch
        .as_ref()
        .map_or(0, |(lines, ..)| lines.iter().map(Vec::len).sum());
    let (lines, partial) = fitted(stored, partial, VERTICES - taken)?;
    let (detail, detail_partial, detail_bounds) = match stretch {
        None => (None, None, None),
        Some((lines, partial, window)) => (Some(raw(draw::encode(&lines))?), Some(partial), Some(window)),
    };

    Ok(Picture {
        lines,
        partial,
        detail,
        detail_partial,
        detail_bounds,
    })
}

/// The stored picture of the whole, thinned again when the stretch leaves it less room.
fn fitted(stored: String, partial: bool, room: usize) -> Result<(Box<RawValue>, bool), Failure> {
    let lines: Vec<Vec<Place>> = serde_json::from_str(&stored).map_err(|_| broken())?;
    if lines.iter().map(Vec::len).sum::<usize>() <= room {
        return Ok((raw(stored)?, partial));
    }
    let (lines, left_out) = draw::within(&lines, None, room);

    Ok((raw(draw::encode(&lines))?, partial || left_out))
}

fn raw(json: String) -> Result<Box<RawValue>, Failure> {
    RawValue::from_string(json).map_err(|_| broken())
}

/// Stored rows that are not what derivation writes.
fn broken() -> Failure {
    Reason::Database.into()
}

async fn route(generation: i64, group: i32, id: Uuid, follow_off: bool, is_closed: bool) -> laravel::Result<Whole> {
    #[derive(Deserialize)]
    struct Measurements {
        segment_count: Option<i32>,
        road_m: Option<f64>,
        over_water: bool,
        #[serde(flatten)]
        lines: LineFacts,
    }

    #[derive(FromRow)]
    struct Row {
        label: String,
        added_on: String,
        measurements: Json<Measurements>,
        name: Option<String>,
        number: Option<String>,
        activity: String,
        special_types: Json<Vec<String>>,
        grade_state: String,
        grade: Option<String>,
        shape: String,
        sections: i32,
        length_m: Option<f64>,
        marking: Option<String>,
        crossing: Option<String>,
        crossing_m: Option<f64>,
        west: f64,
        south: f64,
        east: f64,
        north: f64,
        lines: Option<String>,
        partial: Option<bool>,
        within_limits: Option<bool>,
        parts: Option<Json<Vec<StoredPart>>>,
        place: Option<String>,
        positions: Option<Json<Vec<usize>>>,
        axis: Option<String>,
    }

    // Only a publication made before all of the measurements were stored has to read any source segments here.
    let row = db::query!(
        "SELECT s.label, s.name, s.number, s.activity, to_jsonb(s.special_types) AS special_types, s.grade_state, s.grade, s.shape,
                s.section_count AS sections, s.line_length_m AS length_m, s.marking, s.crossing, s.crossing_m,
                s.west, s.south, s.east, s.north, a.place, a.axis, to_jsonb(a.positions) AS positions,
                p.lines::text AS lines, p.shown_runs < p.run_count AS partial, t.within_limits, p.sections AS parts,
                (i.created_at AT TIME ZONE 'Europe/Oslo')::date::text AS added_on,
                CASE WHEN p.measurements -> 'line_m' IS NOT NULL THEN p.measurements
                     ELSE route_mapped_facts({generation}, {group}, s.activity, s.shape) END AS measurements
           FROM route_summaries s
           JOIN route_identities i ON i.public_id = {id}::uuid
           LEFT JOIN route_traversals t ON t.generation_id = s.generation_id AND t.group_id = s.group_id
           LEFT JOIN route_previews p ON p.generation_id = s.generation_id AND p.group_id = s.group_id
           LEFT JOIN route_tile_labels a ON a.generation_id = s.generation_id AND a.group_id = s.group_id
          WHERE s.generation_id = {generation} AND s.group_id = {group}"
    )
    .select_as::<Row>()
    .await
    .map_err(failure)?
    .pop()
    .ok_or_else(broken)?;

    let bounds = [row.west, row.south, row.east, row.north];
    // On foot and on wheels water is a boat, on skis it is water or ice, and a paddler is there to be on it.
    let measured = row.measurements.0;
    let is_on_foot = matches!(row.activity.as_str(), "walking" | "cycling");
    let crossing = row
        .crossing
        .or_else(|| (measured.over_water && is_on_foot).then(|| "part".to_owned()));
    let is_on_ice = measured.over_water && row.activity == "skiing";
    let follow = Follow::of_route(
        follow_off,
        &Marked {
            crossing: crossing.as_deref(),
            shape: &row.shape,
            within_limits: row.within_limits,
            length_m: row.length_m,
            lines: measured.lines,
            is_closed,
        },
    );
    let sections = row.parts.map_or_else(Vec::new, |parts| {
        parts
            .0
            .into_iter()
            .enumerate()
            .map(|(section, part)| {
                let follow = part.follow(follow_off, measured.lines, is_closed);

                Section {
                    section,
                    position: row.positions.as_ref().and_then(|values| values.0.get(section).copied()),
                    length_m: whole_metres(part.length_m),
                    crossing_m: part.crossing_m.map(whole_metres),
                    shape: part.shape,
                    crossing: part.crossing,
                    follow: follow.is_line(),
                    follow_reason: follow.reason(),
                    follow_lines: follow.is_lines(),
                    lines: part.lines,
                }
            })
            .collect()
    });

    Ok(Whole {
        sections,
        described: Described {
            summary: Summary {
                community_revision: None,
                kind: "route",
                place: row.place,
                mapped_m: measured.lines.mapped_m.map(whole_metres).filter(|&m| m > 0),
                id,
                route_id: None,
                covers_route: None,
                label: row.label,
                name: row.name,
                number: row.number,
                activity: row.activity,
                special_types: row.special_types.0,
                grade_state: row.grade_state,
                grade: row.grade,
                shape: row.shape,
                sections: row.sections,
                length_m: row.length_m.map(whole_metres),
                marking: row.marking,
                crossing,
                crossing_m: row.crossing_m.map(whole_metres),
                finish: None,
                one_way_m: None,
                total_m: None,
                bounds: bounds.map(six_decimals),
                start: None,
                reviewed_on: None,
                follow: follow.is_line(),
                follow_reason: follow.reason(),
                follow_lines: follow.is_lines(),
            },
            added_on: row.added_on,
            segment_count: measured.segment_count,
            axis: row.axis,
            road_m: measured.road_m.map(whole_metres).filter(|&m| m > 0),
            end: None,
            start_evidence: None,
            access: None,
            restrictions: is_on_ice.then(|| vec!["over_water".to_owned()]),
            recheck_on: None,
            outings: Vec::new(),
        },
        bounds,
        partial: row.partial.unwrap_or(true),
        lines: row.lines.unwrap_or_else(|| "[]".to_owned()),
    })
}

async fn outing(
    generation: i64,
    group: i32,
    review: i64,
    state: Result<(), Lapse>,
    follow_off: bool,
) -> laravel::Result<Whole> {
    #[derive(FromRow)]
    struct Row {
        id: Uuid,
        added_on: String,
        route_id: Uuid,
        covers_route: Option<bool>,
        label: String,
        name: Option<String>,
        number: Option<String>,
        place: Option<String>,
        activity: String,
        special_types: Json<Vec<String>>,
        grade_state: String,
        grade: Option<String>,
        finish: String,
        one_way_m: Option<f64>,
        total_m: f64,
        marking: Option<String>,
        crossing: Option<String>,
        crossing_m: Option<f64>,
        over_water: bool,
        west: f64,
        south: f64,
        east: f64,
        north: f64,
        lines: String,
        partial: bool,
        start_x: f64,
        start_y: f64,
        end_x: Option<f64>,
        end_y: Option<f64>,
        start_evidence: Option<String>,
        access: Option<String>,
        restrictions: Json<Vec<String>>,
        reviewed_on: Option<String>,
        recheck_on: String,
    }

    let is_suspended = state == Err(Lapse::Suspended);
    let row = db::query!(
        "SELECT o.public_id AS id, i.public_id AS route_id,
                (o.created_at AT TIME ZONE 'Europe/Oslo')::date::text AS added_on,
                route_outing_covers({generation}, {group}, c.feature_ids, r.document ->> 'activity') AS covers_route,
                -- An outing is called what its route is called.
                t.label, t.name, t.number, a.place, r.document ->> 'activity' AS activity,
                to_jsonb(c.special_types) AS special_types,
                c.grade_state, c.grade, r.document ->> 'finish' AS finish, c.one_way_m, c.total_m,
                c.marking, c.crossing, c.crossing_m,
                EXISTS (SELECT 1 FROM route_features f
                         WHERE f.generation_id = c.generation_id AND f.id = ANY (c.feature_ids)
                           AND btrim(f.follows) = 'VV') AS over_water,
                c.west, c.south, c.east, c.north,
                CASE WHEN {is_suspended} THEN c.marked_preview ELSE c.preview END::text AS lines,
                -- A way that could not be drawn has no line at all.
                CASE WHEN {is_suspended} THEN c.marked_partial ELSE c.preview::text = '[]' END AS partial,
                (r.document -> 'start' ->> 'longitude')::float8 AS start_x,
                (r.document -> 'start' ->> 'latitude')::float8 AS start_y,
                (r.document -> 'end' ->> 'longitude')::float8 AS end_x,
                (r.document -> 'end' ->> 'latitude')::float8 AS end_y,
                r.document -> 'start_evidence' ->> 'code' AS start_evidence,
                r.document -> 'access' ->> 'code' AS access,
                coalesce(r.document -> 'restrictions', '[]') AS restrictions,
                r.document ->> 'reviewed_on' AS reviewed_on, r.recheck_on::text AS recheck_on
           FROM route_reviews r
           JOIN route_outings o ON o.id = r.outing_id
           JOIN route_identities i ON i.id = o.identity_id
           JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id
           JOIN route_summaries t ON t.generation_id = {generation} AND t.group_id = {group}
           LEFT JOIN route_tile_labels a ON a.generation_id = t.generation_id AND a.group_id = t.group_id
          WHERE r.id = {review}"
    )
    .select_as::<Row>()
    .await
    .map_err(failure)?
    .pop()
    .ok_or_else(broken)?;

    let is_loop = row.finish == Finish::Loop.code();
    let start = [row.start_x, row.start_y];
    let end = match row.finish.as_str() {
        finish if finish == Finish::Loop.code() => Some(start),
        finish if finish == Finish::OneWay.code() => row.end_x.zip(row.end_y).map(|(x, y)| [x, y]),
        // Where it turns: the last place of the way out.
        _ => serde_json::from_str::<Vec<Vec<Place>>>(&row.lines)
            .ok()
            .and_then(|lines| lines.last()?.last().copied()),
    };
    let told = |value: Option<[f64; 2]>| value.filter(|_| !is_suspended).map(|place| place.map(six_decimals));
    // Water that is no boat crossing and that no one paddles is ice, or open water on skis.
    let is_on_ice = row.over_water && row.crossing.is_none() && row.activity != "paddling";
    let mut restrictions = row.restrictions.0;
    if is_on_ice {
        restrictions.push("over_water".to_owned());
    }
    let bounds = [row.west, row.south, row.east, row.north];
    let no_follow = NoFollow::of_outing(follow_off, state.is_ok(), !is_suspended);

    Ok(Whole {
        described: Described {
            summary: Summary {
                community_revision: None,
                kind: "outing",
                place: row.place,
                mapped_m: None,
                id: row.id,
                route_id: Some(row.route_id),
                // As in a list: one whose review has run out stands for its route no more.
                covers_route: Some(row.covers_route == Some(true) && may_stand_for_route(state)),
                label: row.label,
                name: row.name,
                number: row.number,
                activity: row.activity,
                special_types: row.special_types.0,
                grade_state: row.grade_state,
                grade: row.grade,
                shape: if is_loop { "loop" } else { "line" }.to_owned(),
                sections: 1,
                length_m: None,
                marking: row.marking,
                crossing: row.crossing,
                crossing_m: row.crossing_m.map(whole_metres),
                finish: Some(row.finish),
                one_way_m: row.one_way_m.map(whole_metres),
                total_m: Some(whole_metres(row.total_m)),
                bounds: bounds.map(six_decimals),
                start: told(Some(start)),
                reviewed_on: row.reviewed_on.filter(|_| !is_suspended),
                follow: no_follow.is_none(),
                follow_reason: no_follow.map(NoFollow::key),
                follow_lines: false,
            },
            added_on: row.added_on,
            segment_count: None,
            axis: None,
            road_m: None,
            end: told(end),
            start_evidence: row.start_evidence.filter(|_| !is_suspended),
            access: row.access.filter(|_| !is_suspended),
            restrictions: Some(restrictions),
            recheck_on: (!is_suspended).then_some(row.recheck_on),
            outings: Vec::new(),
        },
        bounds,
        partial: row.partial,
        lines: row.lines,
        sections: Vec::new(),
    })
}

/// The piece numbered `part` of the route, for an outing only when it goes over it.
async fn chosen(generation: i64, group: i32, review: Option<i64>, part: u64) -> laravel::Result<Option<Chosen>> {
    let Ok(part) = i64::try_from(part) else {
        return Ok(None);
    };
    let is_route = review.is_none();
    let review = review.unwrap_or_default();

    let chosen = db::query!(
        "SELECT ST_AsGeoJSON(p.line)::jsonb -> 'coordinates' AS line, ST_XMin(p.line) AS west,
                ST_YMin(p.line) AS south, ST_XMax(p.line) AS east, ST_YMax(p.line) AS north
           FROM route_parts_in_order({generation}, {group}) n
           JOIN route_parts p
             ON p.generation_id = {generation} AND p.feature_id = n.feature_id AND p.part = n.part
          WHERE n.number = {part}
            AND ({is_route} OR EXISTS (SELECT 1 FROM route_outing_outcomes c
                                        WHERE c.generation_id = {generation} AND c.review_id = {review}
                                          AND n.feature_id = ANY (c.feature_ids)))"
    )
    .select_as::<Chosen>()
    .await
    .map_err(failure)?
    .pop();

    Ok(chosen)
}

/// `[west, south, east, north]` of the window around a piece: [`WINDOW_M`] across, half of it each way about the
/// piece's middle, and more where the piece itself needs it.
fn window(chosen: &Chosen) -> [f64; 4] {
    let (x, y) = (
        f64::midpoint(chosen.west, chosen.east),
        f64::midpoint(chosen.south, chosen.north),
    );
    let degree_east = DEGREE_M * y.to_radians().cos();
    let half = |side_m: f64| (WINDOW_M / 2.0).max(side_m / 2.0 + MARGIN_M);
    let east = half((chosen.east - chosen.west) * degree_east) / degree_east;
    let north = half((chosen.north - chosen.south) * DEGREE_M) / DEGREE_M;

    [x - east, y - north, x + east, y + north]
}

fn is_within([west, south, east, north]: [f64; 4], window: [f64; 4]) -> bool {
    west >= window[0] && south >= window[1] && east <= window[2] && north <= window[3]
}

/// The route's lines within a window: pieces that meet end to end are one line, and a break stays a break. With
/// `review`, only those of the segments its outing uses. **Which they are is all that comes from the review**: not the
/// order or the direction it goes over them.
async fn route_stretch(
    generation: i64,
    group: i32,
    review: Option<i64>,
    [west, south, east, north]: [f64; 4],
) -> laravel::Result<Vec<Vec<Place>>> {
    let is_route = review.is_none();
    let review = review.unwrap_or_default();
    let lines = db::query!(
        "WITH pieces AS (
             SELECT p.feature_id, p.part, d.geom
               FROM route_parts p
               JOIN route_edges e
                 ON e.generation_id = {generation} AND e.group_id = {group} AND e.feature_id = p.feature_id
              CROSS JOIN LATERAL ST_Dump(ST_ClipByBox2D(p.line, ST_MakeEnvelope({west}, {south}, {east}, {north}, 4326))) d
              WHERE p.generation_id = {generation} AND p.line && ST_MakeEnvelope({west}, {south}, {east}, {north}, 4326)
                AND ({is_route} OR EXISTS (SELECT 1 FROM route_outing_outcomes c
                                            WHERE c.generation_id = {generation} AND c.review_id = {review}
                                              AND p.feature_id = ANY (c.feature_ids)))
         )
         SELECT ST_AsGeoJSON(ST_Multi(ST_LineMerge(ST_Collect(geom ORDER BY feature_id, part))))::jsonb -> 'coordinates'
           FROM pieces
          WHERE ST_GeometryType(geom) = 'ST_LineString'"
    )
    .select_as::<(Option<Json<Vec<Vec<Place>>>>,)>()
    .await
    .map_err(failure)?
    .pop();

    Ok(lines
        .and_then(|(lines,)| lines)
        .map(|lines| lines.0)
        .unwrap_or_default())
}

/// An outing's way within a window, in the direction it is gone.
async fn outing_stretch(
    generation: i64,
    review: i64,
    [west, south, east, north]: [f64; 4],
) -> laravel::Result<Vec<Vec<Place>>> {
    let pieces = db::query!(
        "SELECT s.reversed,
                ST_AsGeoJSON(ST_Multi(ST_CollectionExtract(
                    ST_ClipByBox2D(p.line, ST_MakeEnvelope({west}, {south}, {east}, {north}, 4326)), 2
                )))::jsonb -> 'coordinates' AS lines
           FROM route_outing_outcomes c
          CROSS JOIN LATERAL unnest(c.feature_ids, c.reversed) WITH ORDINALITY AS s (feature_id, reversed, ordinal)
           JOIN route_parts p ON p.generation_id = c.generation_id AND p.feature_id = s.feature_id
          WHERE c.generation_id = {generation} AND c.review_id = {review}
            AND p.line && ST_MakeEnvelope({west}, {south}, {east}, {north}, 4326)
          ORDER BY s.ordinal, CASE WHEN s.reversed THEN -p.part ELSE p.part END"
    )
    .select_as::<(bool, Json<Vec<Vec<Place>>>)>()
    .await
    .map_err(failure)?;

    Ok(joined(pieces.into_iter().map(|(reversed, lines)| (reversed, lines.0))))
}

/// The pieces of a way, in its order, as lines: each turned as the way goes it, and joined to the one before when it
/// begins where that one ends.
fn joined(pieces: impl Iterator<Item = (bool, Vec<Vec<Place>>)>) -> Vec<Vec<Place>> {
    let mut joined: Vec<Vec<Place>> = Vec::new();
    for (reversed, mut lines) in pieces {
        if reversed {
            lines.reverse();
            lines.iter_mut().for_each(|line| line.reverse());
        }
        // One without length is no line of a picture, as in a route's stretch.
        for line in lines
            .into_iter()
            .filter(|line| line.windows(2).any(|step| step[0] != step[1]))
        {
            match joined.last_mut() {
                Some(before) if before.last() == line.first() => before.extend_from_slice(&line[1..]),
                _ => joined.push(line),
            }
        }
    }

    joined
}

/// Which of the lines holds the piece: the one with its first step from one place to another, either way round. A
/// piece without length (every point the same: the national file has such) is in no line of a stretch, and the line
/// nearest its place goes first in its stead.
fn holding(lines: &[Vec<Place>], piece: &[Place]) -> Option<usize> {
    let &place = piece.first()?;
    let Some(step) = piece.windows(2).find(|step| step[0] != step[1]) else {
        let apart = lines.iter().map(|line| draw::apart_m(place, line)).enumerate();

        return apart.min_by(|a, b| a.1.total_cmp(&b.1)).map(|(at, _)| at);
    };

    lines.iter().position(|line| {
        line.windows(2)
            .any(|other| other == step || (other[0] == step[1] && other[1] == step[0]))
    })
}
