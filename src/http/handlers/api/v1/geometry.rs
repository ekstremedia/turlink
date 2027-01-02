//! `GET /v1/routes/{id}/geometry`: RFC 7946 GeoJSON Feature (`application/geo+json`) for one route.
//!
//! Coordinates are always WGS 84 with longitude first (`[lon, lat]`, or `[lon, lat, ele]` where elevation is
//! stored). Suspended routes and outings are refused with `409 Conflict` (`application/problem+json`).

use laravel::db::{self, FromRow, Json as DbJson};
use laravel::http::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue};
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

use super::credit::{Credit, RouteLinks};
use super::{CACHE_CATALOGUE, CACHE_SHORT, DISCLAIMER};
use crate::http::handlers::api::community_routes::FollowLine;
use crate::http::handlers::route_pages;
use crate::http::problem::Problem;
use crate::support::route_catalogue::closing::closed_in_part;
use crate::support::route_catalogue::full_line::{MAX_BYTES, full_line};
use crate::support::route_catalogue::preview::preview;
use crate::support::route_catalogue::publish::{self, Publication};
use crate::support::route_catalogue::review::Lapse;
use crate::support::route_catalogue::search::ran_out_of_time;
use crate::support::route_catalogue::selection::{self, Selected};
use crate::support::time::iso;

/// RFC 7946 GeoJSON media type.
const GEO_JSON: &str = "application/geo+json; charset=utf-8";

/// One route line loaded for either GeoJSON or GPX export.
pub(super) struct ExportableRoute {
    pub id: Uuid,
    pub name: Option<String>,
    pub number: Option<String>,
    pub description: Option<String>,
    pub source: &'static str,
    pub activity: String,
    pub grade: Option<String>,
    pub length_m: Option<i64>,
    pub bounds: [f64; 4],
    pub exact: bool,
    pub updated_at: Timestamp,
    pub credit: Credit,
    pub links: RouteLinks,
    /// Segments of `[lon, lat, Option<ele>]` coordinates in WGS 84.
    pub segments: Vec<Vec<(f64, f64, Option<f64>)>>,
    /// Public waypoints (for walkers' routes).
    pub places: Vec<super::routes::RoutePlace>,
    pub cache: &'static str,
}

#[derive(Serialize)]
#[serde(tag = "type")]
enum Geometry {
    LineString { coordinates: Vec<Vec<f64>> },
    MultiLineString { coordinates: Vec<Vec<Vec<f64>>> },
}

#[derive(Serialize)]
struct Properties {
    id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    number: Option<String>,
    source: &'static str,
    activity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    grade: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    length_m: Option<i64>,
    exact: bool,
    updated_at: String,
    credit: Credit,
    links: RouteLinks,
    disclaimer: &'static str,
}

#[derive(Serialize)]
struct Feature {
    #[serde(rename = "type")]
    kind: &'static str,
    id: Uuid,
    bbox: [f64; 4],
    geometry: Geometry,
    properties: Properties,
}

/// `GET /v1/routes/{id}/geometry`.
pub async fn show(Params(id): Params<String>) -> laravel::Result<Response> {
    let route = match load_exportable(&id).await? {
        Ok(route) => route,
        Err(problem) => return Ok(problem.into_response()),
    };

    let geometry = if route.segments.len() == 1 {
        Geometry::LineString {
            coordinates: encode_coords(&route.segments[0]),
        }
    } else {
        Geometry::MultiLineString {
            coordinates: route.segments.iter().map(|seg| encode_coords(seg)).collect(),
        }
    };

    let feature = Feature {
        kind: "Feature",
        id: route.id,
        bbox: route.bounds,
        geometry,
        properties: Properties {
            id: route.id,
            name: route.name,
            number: route.number,
            source: route.source,
            activity: route.activity,
            grade: route.grade,
            length_m: route.length_m,
            exact: route.exact,
            updated_at: iso(route.updated_at),
            credit: route.credit,
            links: route.links,
            disclaimer: DISCLAIMER,
        },
    };

    let bytes = serde_json::to_vec(&feature)?;
    let mut response = Response::new(bytes).with_status(StatusCode::OK);
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(GEO_JSON));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static(route.cache));
    Ok(response)
}

fn encode_coords(segment: &[(f64, f64, Option<f64>)]) -> Vec<Vec<f64>> {
    segment
        .iter()
        .map(|&(lon, lat, ele)| match ele {
            Some(ele) if ele.is_finite() => vec![lon, lat, ele],
            _ => vec![lon, lat],
        })
        .collect()
}

/// Loads a published route's line, metadata and credit, or returns an RFC 9457 [`Problem`].
pub(super) async fn load_exportable(id: &str) -> laravel::Result<Result<ExportableRoute, Problem>> {
    let Ok(uuid) = Uuid::parse_str(id) else {
        return Ok(Err(Problem::not_found("No route exists with that id.")));
    };

    if let Some(walker) = load_walker(uuid).await? {
        return Ok(Ok(walker));
    }

    let answered = publish::read(laravel::now().timestamp(), async |publication| {
        load_catalogue(publication, uuid).await
    })
    .await;

    match answered {
        Err(error) if ran_out_of_time(&error) => Ok(Err(Problem::unavailable())),
        other => other,
    }
}

async fn load_walker(id: Uuid) -> laravel::Result<Option<ExportableRoute>> {
    #[derive(FromRow)]
    struct Row {
        title: String,
        activity: String,
        grade: String,
        finish: String,
        distance: f64,
        description: Option<String>,
        places: DbJson<Vec<Value>>,
        bounds: DbJson<[f64; 4]>,
        follow_line: FollowLine,
        exact: bool,
        updated_at: Timestamp,
        author: Option<String>,
        licence: Option<String>,
        credit: Option<DbJson<Value>>,
        has_page: bool,
    }

    let Some(row) = db::query!(
        "SELECT p.title, p.activity,
                p.metadata->>'grade' AS grade,
                p.metadata->>'finish' AS finish,
                (p.metadata->>'distance_m')::float8 AS distance,
                NULLIF(btrim(coalesce(p.metadata->>'description', '')), '') AS description,
                coalesce(p.metadata->'places', '[]'::jsonb) AS places,
                jsonb_build_array(ST_XMin(p.geom), ST_YMin(p.geom), ST_XMax(p.geom), ST_YMax(p.geom)) AS bounds,
                p.follow_line,
                ST_NPoints(p.geom) = jsonb_array_length(p.follow_line) AS exact,
                p.updated_at,
                CASE WHEN p.can_contact THEN p.metadata->>'author' END AS author,
                p.metadata->>'licence' AS licence,
                route_credit(p.metadata->'credit', true) AS credit,
                EXISTS (SELECT 1 FROM contributed_routes r WHERE r.id = p.route_id AND NOT r.awaiting_search_notice)
                    AS has_page
           FROM public_contributed_routes p
          WHERE p.route_id = {id}::uuid"
    )
    .select_one_as::<Row>()
    .await?
    else {
        return Ok(None);
    };

    let mut line = row.follow_line.0;
    if row.finish == "return_same_way" && line.len() >= 2 {
        let turn = line.len() - 1;
        line.extend_from_within(..turn);
        line[turn + 1..].reverse();
    } else if row.finish == "loop" && line.len() >= 2 && line.first() != line.last() {
        line.push(line[0]);
    }

    let page_path = row.has_page.then(|| route_pages::path(id, &row.title));
    let credit = Credit::walker(
        row.author.as_deref(),
        row.licence.as_deref(),
        !row.exact,
        row.credit.as_ref().map(|c| &c.0),
    );

    Ok(Some(ExportableRoute {
        id,
        name: Some(row.title),
        number: None,
        description: row.description,
        source: "walkers",
        activity: row.activity,
        grade: Some(row.grade),
        length_m: Some(row.distance.round() as i64),
        bounds: row.bounds.0,
        exact: row.exact,
        updated_at: row.updated_at,
        credit,
        links: RouteLinks::for_route(id, page_path.as_deref()),
        segments: vec![line],
        places: super::routes::parse_places(&row.places.0),
        cache: CACHE_SHORT,
    }))
}

async fn load_catalogue(
    publication: Option<Publication>,
    id: Uuid,
) -> laravel::Result<Result<ExportableRoute, Problem>> {
    let Some(publication) = publication else {
        let was_contributed = db::query!("SELECT EXISTS(SELECT 1 FROM contributed_routes WHERE id = {id}::uuid)")
            .scalar::<bool>()
            .await?
            .unwrap_or(false);
        return Ok(Err(if was_contributed {
            Problem::not_found("No route exists with that id.")
        } else {
            Problem::unavailable()
        }));
    };

    let Some(selected) = selection::find(&publication, id).await? else {
        return Ok(Err(Problem::not_found("No route exists with that id.")));
    };

    // Match the map's Follow refusal: suspended outings and routes with closed ground cannot be exported.
    let is_suspended = match selected {
        Selected::Outing {
            state: Err(Lapse::Suspended),
            ..
        } => true,
        Selected::Route { group } => closed_in_part(publication.generation_id).await?.contains_key(&group),
        Selected::Outing { .. } => false,
    };
    if is_suspended {
        return Ok(Err(Problem::suspended()));
    }

    let Some(shown) = preview(&publication, id, selected, None).await? else {
        return Ok(Err(Problem::not_found("No route exists with that id.")));
    };
    let line = full_line(&publication, selected, MAX_BYTES).await?;
    let raw_lines: Vec<Vec<[f64; 2]>> = serde_json::from_str(line.lines.get())?;
    let segments: Vec<Vec<(f64, f64, Option<f64>)>> = raw_lines
        .into_iter()
        .filter(|seg| !seg.is_empty())
        .map(|seg| seg.into_iter().map(|[lon, lat]| (lon, lat, None)).collect())
        .collect();
    if segments.is_empty() {
        return Ok(Err(Problem::not_found("No geometry is available for this route.")));
    }

    let s = shown.result.summary;
    Ok(Ok(ExportableRoute {
        id: s.id,
        name: s.name,
        number: s.number,
        description: None,
        source: "catalogue",
        activity: s.activity,
        grade: s.grade,
        length_m: s.total_m.or(s.length_m).or(s.mapped_m),
        bounds: s.bounds,
        exact: line.exact,
        updated_at: publication.activated_at,
        credit: Credit::catalogue(&publication, !line.exact),
        links: RouteLinks::for_route(s.id, None),
        segments,
        places: Vec::new(),
        cache: CACHE_CATALOGUE,
    }))
}
