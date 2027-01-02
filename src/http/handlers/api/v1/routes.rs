//! `GET /v1/routes` and `GET /v1/routes/{id}`: public read-only route listing and detail endpoints.

use std::collections::HashMap;

use laravel::db::{self, FromRow, Json as DbJson};
use laravel::http::header::{CACHE_CONTROL, ETAG, HeaderValue, LINK};
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::credit::{Credit, RouteLinks, WalkerMeta, walker_metas};
use super::{CACHE_CATALOGUE, CACHE_SHORT, DISCLAIMER, json_response};
use crate::config::public_api::PublicApi;
use crate::http::handlers::api::community_routes;
use crate::http::handlers::api::route_cursor::{self, Binding};
use crate::http::handlers::route_pages;
use crate::http::problem::{FieldError, Problem};
use crate::support::route_catalogue::closing::closed_in_part;
use crate::support::route_catalogue::describe::Activity;
use crate::support::route_catalogue::fold::fold;
use crate::support::route_catalogue::preview::preview;
use crate::support::route_catalogue::publish::{self, Publication};
use crate::support::route_catalogue::review::Lapse;
use crate::support::route_catalogue::search::{
    Area, Bounds, Found, Hit, NotAnArea, Outcome, Search, ran_out_of_time, search,
};
use crate::support::route_catalogue::selection::{self, Selected};
use crate::support::route_catalogue::switches::{self, Switch};
use crate::support::time::iso;

/// Maximum query text length in Unicode characters.
const MAX_QUERY_CHARS: usize = 80;

/// Minimum non-whitespace characters for a nationwide search without a `bbox`.
const MIN_NATIONWIDE_CHARS: usize = 3;

/// Default and maximum number of items per page.
const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 100;

/// Valid difficulty grade codes.
const GRADES: [&str; 4] = ["easy", "medium", "demanding", "expert"];

/// Valid route source filters.
const SOURCES: [&str; 3] = ["all", "catalogue", "walkers"];

/// Allowed query parameters on `GET /v1/routes`.
const ALLOWED_PARAMS: [&str; 7] = ["bbox", "q", "activity", "grade", "source", "limit", "cursor"];

/// Encoding set for query parameter values in generated pagination URLs.
const QUERY_VALUE: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b',');

/// Validated query for `GET /v1/routes`.
struct Asked {
    bbox_raw: Option<String>,
    q_raw: Option<String>,
    activity_raw: Option<String>,
    grade_raw: Option<String>,
    source: String,
    search: Search,
    limit: usize,
    cursor: Option<String>,
}

/// One route item in `GET /v1/routes`.
#[derive(Serialize)]
struct RouteSummary {
    id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    number: Option<String>,
    source: &'static str,
    activity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    grade: Option<String>,
    grade_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    length_m: Option<i64>,
    shape: String,
    bounds: [f64; 4],
    #[serde(skip_serializing_if = "Option::is_none")]
    start: Option<[f64; 2]>,
    suspended: bool,
    updated_at: String,
    credit: Credit,
    links: RouteLinks,
}

/// Pagination links on `GET /v1/routes`.
#[derive(Serialize)]
struct ListLinks {
    #[serde(rename = "self")]
    own: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    next: Option<String>,
}

/// Response body of `GET /v1/routes`.
#[derive(Serialize)]
struct RouteList {
    routes: Vec<RouteSummary>,
    total: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
    links: ListLinks,
    disclaimer: &'static str,
}

/// A named public waypoint on a walker's route.
#[derive(Debug, Clone, Serialize)]
pub(super) struct RoutePlace {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub lon: f64,
    pub lat: f64,
}

/// Full public metadata for one route (`GET /v1/routes/{id}`).
#[derive(Serialize)]
struct RouteDetail {
    id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    number: Option<String>,
    source: &'static str,
    activity: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    special_types: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    grade: Option<String>,
    grade_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    length_m: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    one_way_m: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ascent_m: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_s: Option<i64>,
    shape: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    finish: Option<String>,
    sections: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    marking: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    crossing: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    crossing_m: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    bounds: [f64; 4],
    #[serde(skip_serializing_if = "Option::is_none")]
    start: Option<[f64; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    end: Option<[f64; 2]>,
    suspended: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    places: Vec<RoutePlace>,
    updated_at: String,
    credit: Credit,
    links: RouteLinks,
    disclaimer: &'static str,
}

/// `GET /v1/routes`: lists published routes with filtering and cursor pagination.
pub async fn index(request: Request) -> laravel::Result<Response> {
    let asked = match parse_query(request.uri().query()) {
        Ok(asked) => asked,
        Err(errors) => return Ok(Problem::invalid_parameters(errors).into_response()),
    };
    let if_none_match = request.header("if-none-match").map(str::to_owned);

    let answered = publish::read(laravel::now().timestamp(), async |publication| {
        answer_list(publication, &asked, if_none_match.as_deref()).await
    })
    .await;

    match answered {
        Err(error) if ran_out_of_time(&error) => Ok(Problem::too_broad().into_response()),
        other => other,
    }
}

/// `GET /v1/routes/{id}`: returns one published route with its metadata, credit and links.
pub async fn show(Params(id): Params<String>) -> laravel::Result<Response> {
    let Ok(uuid) = Uuid::parse_str(&id) else {
        return Ok(Problem::not_found("No route exists with that id.").into_response());
    };

    if let Some(detail) = walker_detail(uuid).await? {
        return json_response(StatusCode::OK, CACHE_SHORT, &detail);
    }

    let answered = publish::read(laravel::now().timestamp(), async |publication| {
        catalogue_detail(publication, uuid).await
    })
    .await;

    match answered {
        Err(error) if ran_out_of_time(&error) => Ok(Problem::unavailable().into_response()),
        other => other,
    }
}

async fn answer_list(
    publication: Option<Publication>,
    asked: &Asked,
    if_none_match: Option<&str>,
) -> laravel::Result<Response> {
    let publication = publication.filter(|_| asked.source != "walkers");
    if publication.is_none() && asked.source == "catalogue" {
        return Ok(Problem::unavailable().into_response());
    }

    let walks = if asked.source == "catalogue" {
        Vec::new()
    } else {
        community_routes::matches(&asked.search).await?
    };
    if walks.len() > 5_000 {
        return Ok(Problem::too_broad().into_response());
    }

    let versions: Vec<_> = walks.iter().map(community_routes::Match::version).collect();
    let binding = Binding::of(publication.as_ref(), &asked.search, &asked.source, &versions);
    let after = match asked.cursor.as_deref().map(route_cursor::open) {
        None => None,
        Some(None) => {
            return Ok(Problem::invalid_parameters(vec![FieldError {
                field: "cursor".to_owned(),
                message: "Cursor is malformed or invalid.".to_owned(),
            }])
            .into_response());
        }
        Some(Some((bound, _))) if bound != binding => return Ok(Problem::stale_cursor().into_response()),
        Some(Some((_, position))) => Some(position),
    };

    if publication.is_none() && asked.source == "all" && walks.is_empty() {
        return Ok(Problem::unavailable().into_response());
    }

    let mut found = match &publication {
        Some(publication) => match search(
            publication,
            &asked.search,
            after.filter(|p| p.rank >= 0),
            asked.limit + 1,
            Bounds::default(),
        )
        .await?
        {
            Outcome::TooBroad => return Ok(Problem::too_broad().into_response()),
            Outcome::Found(found) => found,
        },
        None => Found::default(),
    };

    if !walks.is_empty() {
        let off = match publication.as_ref() {
            Some(p) => p.follow_off,
            None => switches::off(Switch::Follow).await?.is_some(),
        };
        community_routes::merge(&mut found, &walks, after, asked.limit + 1, off).await?;
    }

    let has_more = found.results.len() > asked.limit;
    let page_hits: Vec<_> = found.results.into_iter().take(asked.limit).collect();

    let walker_ids: Vec<Uuid> = page_hits
        .iter()
        .filter(|(_, hit)| hit.summary.community_revision.is_some())
        .map(|(_, hit)| hit.summary.id)
        .collect();
    let metas = walker_metas(&walker_ids).await?;

    let mut last_position = None;
    let mut routes = Vec::with_capacity(page_hits.len());
    for (position, hit) in page_hits {
        if let Some(summary) = summarise_hit(hit, publication.as_ref(), &metas) {
            routes.push(summary);
            last_position = Some(position);
        }
    }

    // Hash the deterministic page contents (excluding the randomly-IV-encrypted cursor bytes) so identical
    // pages always produce the same ETag and answer `304 Not Modified`.
    let etag = {
        let fingerprint = serde_json::to_vec(&(&routes, found.total, has_more))?;
        let digest = Sha256::digest(&fingerprint);
        format!("W/\"{}\"", crate::support::hex::encode(&digest[..16]))
    };
    if if_none_match.is_some_and(|header| etag_matches(header, &etag)) {
        let mut response = Response::new(()).with_status(StatusCode::NOT_MODIFIED);
        let headers = response.headers_mut();
        headers.insert(CACHE_CONTROL, HeaderValue::from_static(CACHE_SHORT));
        if let Ok(value) = HeaderValue::from_str(&etag) {
            headers.insert(ETAG, value);
        }
        return Ok(response);
    }

    let next_cursor = if has_more {
        last_position
            .map(|position| route_cursor::seal(&binding, position))
            .transpose()?
    } else {
        None
    };

    let own_url = build_list_url(asked, asked.cursor.as_deref());
    let next_url = next_cursor.as_deref().map(|cursor| build_list_url(asked, Some(cursor)));

    let body = RouteList {
        routes,
        total: found.total,
        next_cursor,
        links: ListLinks {
            own: own_url,
            next: next_url.clone(),
        },
        disclaimer: DISCLAIMER,
    };

    let mut response = json_response(StatusCode::OK, CACHE_SHORT, &body)?;
    if let Ok(value) = HeaderValue::from_str(&etag) {
        response.headers_mut().insert(ETAG, value);
    }
    if let Some(next_url) = next_url
        && let Ok(value) = HeaderValue::from_str(&format!("<{next_url}>; rel=\"next\""))
    {
        response.headers_mut().insert(LINK, value);
    }
    Ok(response)
}

/// Weak ETag comparison per RFC 9110 §8.8.3.2.
fn etag_matches(if_none_match: &str, current: &str) -> bool {
    fn strip_weak(tag: &str) -> &str {
        let trimmed = tag.trim();
        trimmed.strip_prefix("W/").unwrap_or(trimmed)
    }
    let target = strip_weak(current);
    if_none_match
        .split(',')
        .any(|candidate| candidate.trim() == "*" || strip_weak(candidate) == target)
}

fn summarise_hit(
    hit: Hit,
    publication: Option<&Publication>,
    metas: &HashMap<Uuid, WalkerMeta>,
) -> Option<RouteSummary> {
    let s = hit.summary;
    let is_walker = s.community_revision.is_some();
    if is_walker {
        let meta = metas.get(&s.id)?;
        return Some(RouteSummary {
            id: s.id,
            name: s.name,
            number: None,
            source: "walkers",
            activity: s.activity,
            grade: s.grade,
            grade_state: s.grade_state,
            length_m: s.total_m.or(s.length_m),
            shape: s.shape,
            bounds: s.bounds,
            start: s.start,
            suspended: false,
            updated_at: iso(meta.updated_at),
            credit: meta.to_credit(),
            links: RouteLinks::for_route(s.id, meta.page_path().as_deref()),
        });
    }

    let publication = publication?;
    let suspended = matches!(
        s.follow_reason,
        Some("catalogue.follow.suspended" | "catalogue.follow.part_closed")
    );
    Some(RouteSummary {
        id: s.id,
        name: s.name,
        number: s.number,
        source: "catalogue",
        activity: s.activity,
        grade: s.grade,
        grade_state: s.grade_state,
        length_m: s.total_m.or(s.length_m).or(s.mapped_m),
        shape: s.shape,
        bounds: s.bounds,
        start: (!suspended).then_some(s.start).flatten(),
        suspended,
        updated_at: iso(publication.activated_at),
        credit: Credit::catalogue(publication, false),
        links: RouteLinks::for_route(s.id, None),
    })
}

async fn walker_detail(id: Uuid) -> laravel::Result<Option<RouteDetail>> {
    #[derive(FromRow)]
    struct Row {
        title: String,
        activity: String,
        grade: String,
        finish: String,
        distance: f64,
        ascent_m: Option<f64>,
        duration_s: Option<i64>,
        description: Option<String>,
        places: DbJson<Vec<Value>>,
        bounds: DbJson<[f64; 4]>,
        preview: DbJson<Vec<[f64; 2]>>,
        updated_at: Timestamp,
        author: Option<String>,
        licence: Option<String>,
        credit: Option<DbJson<Value>>,
        exact: bool,
        has_page: bool,
    }

    let Some(row) = db::query!(
        "SELECT p.title, p.activity,
                p.metadata->>'grade' AS grade,
                p.metadata->>'finish' AS finish,
                (p.metadata->>'distance_m')::float8 AS distance,
                (p.metadata->>'ascent_m')::float8 AS ascent_m,
                (p.metadata->>'duration_s')::bigint AS duration_s,
                NULLIF(btrim(coalesce(p.metadata->>'description', '')), '') AS description,
                coalesce(p.metadata->'places', '[]'::jsonb) AS places,
                jsonb_build_array(ST_XMin(p.geom), ST_YMin(p.geom), ST_XMax(p.geom), ST_YMax(p.geom)) AS bounds,
                p.preview,
                p.updated_at,
                CASE WHEN p.can_contact THEN p.metadata->>'author' END AS author,
                p.metadata->>'licence' AS licence,
                route_credit(p.metadata->'credit', true) AS credit,
                ST_NPoints(p.geom) = jsonb_array_length(p.follow_line) AS exact,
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

    let length_m = row.distance.round() as i64;
    let one_way_m = (row.finish == "return_same_way").then_some(length_m / 2);
    let shape = if row.finish == "loop" { "loop" } else { "line" }.to_owned();
    let page_path = row.has_page.then(|| route_pages::path(id, &row.title));
    let credit = Credit::walker(
        row.author.as_deref(),
        row.licence.as_deref(),
        !row.exact,
        row.credit.as_ref().map(|c| &c.0),
    );
    let places = parse_places(&row.places.0);

    Ok(Some(RouteDetail {
        id,
        name: Some(row.title),
        number: None,
        source: "walkers",
        activity: row.activity,
        special_types: Vec::new(),
        grade: Some(row.grade),
        grade_state: "graded".to_owned(),
        length_m: Some(length_m),
        one_way_m,
        ascent_m: row.ascent_m.map(|v| v.round() as i64),
        duration_s: row.duration_s,
        shape,
        finish: Some(row.finish),
        sections: 1,
        marking: None,
        crossing: None,
        crossing_m: None,
        description: row.description,
        bounds: row.bounds.0,
        start: row.preview.0.first().copied(),
        end: row.preview.0.last().copied(),
        suspended: false,
        places,
        updated_at: iso(row.updated_at),
        credit,
        links: RouteLinks::for_route(id, page_path.as_deref()),
        disclaimer: DISCLAIMER,
    }))
}

async fn catalogue_detail(publication: Option<Publication>, id: Uuid) -> laravel::Result<Response> {
    let Some(publication) = publication else {
        let was_contributed = db::query!("SELECT EXISTS(SELECT 1 FROM contributed_routes WHERE id = {id}::uuid)")
            .scalar::<bool>()
            .await?
            .unwrap_or(false);
        if was_contributed {
            return Ok(Problem::not_found("No route exists with that id.").into_response());
        }
        return Ok(Problem::unavailable().into_response());
    };

    let Some(selected) = selection::find(&publication, id).await? else {
        return Ok(Problem::not_found("No route exists with that id.").into_response());
    };

    let suspended = match selected {
        Selected::Outing {
            state: Err(Lapse::Suspended),
            ..
        } => true,
        Selected::Route { group } => closed_in_part(publication.generation_id).await?.contains_key(&group),
        Selected::Outing { .. } => false,
    };

    let Some(shown) = preview(&publication, id, selected, None).await? else {
        return Ok(Problem::not_found("No route exists with that id.").into_response());
    };

    let described = shown.result;
    let s = described.summary;
    // Never expose `place` (derived from OSM basemap under ODbL) or internal map fields.
    let detail = RouteDetail {
        id: s.id,
        name: s.name,
        number: s.number,
        source: "catalogue",
        activity: s.activity,
        special_types: s.special_types,
        grade: s.grade,
        grade_state: s.grade_state,
        length_m: s.total_m.or(s.length_m).or(s.mapped_m),
        one_way_m: s.one_way_m,
        ascent_m: None,
        duration_s: None,
        shape: s.shape,
        finish: s.finish,
        sections: s.sections,
        marking: s.marking,
        crossing: s.crossing,
        crossing_m: s.crossing_m,
        description: None,
        bounds: s.bounds,
        start: (!suspended).then_some(s.start).flatten(),
        end: (!suspended).then_some(described.end).flatten(),
        suspended,
        places: Vec::new(),
        updated_at: iso(publication.activated_at),
        credit: Credit::catalogue(&publication, false),
        links: RouteLinks::for_route(s.id, None),
        disclaimer: DISCLAIMER,
    };

    json_response(StatusCode::OK, CACHE_CATALOGUE, &detail)
}

/// Extracts public named waypoints from `public_contributed_routes.metadata->'places'`.
pub(super) fn parse_places(values: &[Value]) -> Vec<RoutePlace> {
    values
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let kind = obj.get("kind")?.as_str()?.to_owned();
            let lon = obj.get("lon")?.as_f64()?;
            let lat = obj.get("lat")?.as_f64()?;
            if !(lon.is_finite() && lat.is_finite()) {
                return None;
            }
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let note = obj
                .get("note")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            Some(RoutePlace {
                kind,
                name,
                note,
                lon,
                lat,
            })
        })
        .collect()
}

/// Strictly parses and validates query parameters on `GET /v1/routes`.
fn parse_query(raw: Option<&str>) -> Result<Asked, Vec<FieldError>> {
    let mut params: HashMap<String, String> = HashMap::new();
    let mut errors: Vec<FieldError> = Vec::new();

    if let Some(raw) = raw {
        for pair in raw.split('&').filter(|part| !part.is_empty()) {
            let (raw_key, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
            let key = decode_component(raw_key);
            let value = decode_component(raw_value);
            if !ALLOWED_PARAMS.contains(&key.as_str()) {
                errors.push(FieldError {
                    field: key,
                    message: "Unknown query parameter.".to_owned(),
                });
                continue;
            }
            if params.insert(key.clone(), value).is_some() {
                errors.push(FieldError {
                    field: key,
                    message: "Parameter must not be repeated.".to_owned(),
                });
            }
        }
    }

    let source = match params.get("source").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => "all".to_owned(),
        Some(value) if SOURCES.contains(&value) => value.to_owned(),
        Some(_) => {
            errors.push(FieldError {
                field: "source".to_owned(),
                message: "Must be one of: all, catalogue, walkers.".to_owned(),
            });
            "all".to_owned()
        }
    };

    let q_raw = params.get("q").map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    let text = match &q_raw {
        None => None,
        Some(q) if q.chars().count() > MAX_QUERY_CHARS => {
            errors.push(FieldError {
                field: "q".to_owned(),
                message: format!("Must be at most {MAX_QUERY_CHARS} characters."),
            });
            None
        }
        Some(q) => Some(fold(q)),
    };

    let bbox_raw = params
        .get("bbox")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let area = match &bbox_raw {
        Some(raw) => match parse_bbox(raw) {
            Ok(area) => Some(area),
            Err(message) => {
                errors.push(FieldError {
                    field: "bbox".to_owned(),
                    message: message.to_owned(),
                });
                None
            }
        },
        None => {
            let has_nationwide_query = text
                .as_deref()
                .is_some_and(|folded| folded.chars().filter(|&c| c != ' ').count() >= MIN_NATIONWIDE_CHARS);
            if source == "walkers" || has_nationwide_query {
                Some(Area::EVERYWHERE)
            } else {
                errors.push(FieldError {
                    field: "bbox".to_owned(),
                    message: "Required unless `source=walkers` or `q` has at least 3 characters.".to_owned(),
                });
                None
            }
        }
    };

    let activity_raw = params
        .get("activity")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let activities = match &activity_raw {
        None => Activity::ALL.to_vec(),
        Some(raw) => match parse_activities(raw) {
            Ok(list) => list,
            Err(message) => {
                errors.push(FieldError {
                    field: "activity".to_owned(),
                    message: message.to_owned(),
                });
                Vec::new()
            }
        },
    };

    let grade_raw = params
        .get("grade")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let grades = match &grade_raw {
        None => Vec::new(),
        Some(raw) => match parse_grades(raw) {
            Ok(list) => list,
            Err(message) => {
                errors.push(FieldError {
                    field: "grade".to_owned(),
                    message: message.to_owned(),
                });
                Vec::new()
            }
        },
    };

    let limit = match params.get("limit").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => DEFAULT_LIMIT,
        Some(raw) => match raw.parse::<usize>() {
            Ok(n) if (1..=MAX_LIMIT).contains(&n) => n,
            _ => {
                errors.push(FieldError {
                    field: "limit".to_owned(),
                    message: format!("Must be an integer between 1 and {MAX_LIMIT}."),
                });
                DEFAULT_LIMIT
            }
        },
    };

    let cursor = match params.get("cursor").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => None,
        Some(value) if value.len() <= route_cursor::MAX_LENGTH => Some(value.to_owned()),
        Some(_) => {
            errors.push(FieldError {
                field: "cursor".to_owned(),
                message: "Cursor exceeds maximum allowed length.".to_owned(),
            });
            None
        }
    };

    if !errors.is_empty() {
        return Err(errors);
    }

    Ok(Asked {
        bbox_raw,
        q_raw,
        activity_raw,
        grade_raw,
        source,
        search: Search {
            area: area.unwrap_or(Area::EVERYWHERE),
            text,
            activities,
            grades,
            paths: false,
        },
        limit,
        cursor,
    })
}

fn decode_component(raw: &str) -> String {
    let plus_as_space = raw.replace('+', " ");
    percent_decode_str(&plus_as_space).decode_utf8_lossy().into_owned()
}

fn parse_bbox(raw: &str) -> Result<Area, &'static str> {
    let parts: Vec<&str> = raw.split(',').collect();
    if parts.len() != 4 {
        return Err("Expected four comma-separated numbers: west,south,east,north.");
    }
    let mut corners = [0.0_f64; 4];
    for (slot, part) in corners.iter_mut().zip(parts) {
        *slot = part
            .trim()
            .parse::<f64>()
            .map_err(|_| "Expected four finite numbers: west,south,east,north.")?;
    }
    Area::new(corners).map_err(|err| match err {
        NotAnArea::Invalid => "Bounding box must satisfy -180 <= west < east <= 180 and -90 <= south < north <= 90.",
        NotAnArea::TooLarge => "Bounding box side must be at most 200 km.",
    })
}

fn parse_activities(raw: &str) -> Result<Vec<Activity>, &'static str> {
    let mut activities = Vec::new();
    for item in raw.split(',') {
        let code = item.trim();
        let Some(activity) = Activity::from_code(code) else {
            return Err(
                "Must be a comma-separated list of: walking, skiing, cycling, paddling, riding, snowshoeing, climbing, other.",
            );
        };
        activities.push(activity);
    }
    activities.sort_unstable();
    activities.dedup();
    Ok(activities)
}

fn parse_grades(raw: &str) -> Result<Vec<String>, &'static str> {
    let mut grades = Vec::new();
    for item in raw.split(',') {
        let code = item.trim();
        if !GRADES.contains(&code) {
            return Err("Must be a comma-separated list of: easy, medium, demanding, expert.");
        }
        grades.push(code.to_owned());
    }
    grades.sort_unstable();
    grades.dedup();
    Ok(grades)
}

fn build_list_url(asked: &Asked, cursor: Option<&str>) -> String {
    let config = laravel::config();
    let api = config.section::<PublicApi>();
    let mut pairs: Vec<(&str, String)> = Vec::new();
    if let Some(bbox) = &asked.bbox_raw {
        pairs.push(("bbox", bbox.clone()));
    }
    if let Some(q) = &asked.q_raw {
        pairs.push(("q", q.clone()));
    }
    if let Some(activity) = &asked.activity_raw {
        pairs.push(("activity", activity.clone()));
    }
    if let Some(grade) = &asked.grade_raw {
        pairs.push(("grade", grade.clone()));
    }
    if asked.source != "all" {
        pairs.push(("source", asked.source.clone()));
    }
    if asked.limit != DEFAULT_LIMIT {
        pairs.push(("limit", asked.limit.to_string()));
    }
    if let Some(cursor) = cursor {
        pairs.push(("cursor", cursor.to_owned()));
    }
    let query: String = pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={}", utf8_percent_encode(&v, QUERY_VALUE)))
        .collect::<Vec<_>>()
        .join("&");
    if query.is_empty() {
        api.url("/v1/routes")
    } else {
        api.url(&format!("/v1/routes?{query}"))
    }
}
