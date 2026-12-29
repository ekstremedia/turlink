//! `GET routes/{id}/geometry`: the line to follow of a reviewed outing or of a marked route, all its lines where it is no
//! one line, and either of one part of a route that is in parts (`docs/app-api.md`, "The route catalogue";
//! `support::route_catalogue::itinerary`). **All of it or nothing**: a line that is not what was told, or too large to
//! hand over whole, is not served. It reads no account and takes no position.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::time::Timestamp;
use laravel::validation::InvalidInput;
use serde::Serialize;
use serde_json::value::{RawValue, to_raw_value};

use super::community_routes::{self, Read};
use super::route_answers::{Notice, not_followable, or_unavailable, public_id, refusal, stale};
use crate::http::handlers::api::private_json;
use crate::support::locale::text_key;
use crate::support::route_catalogue::draw::{Ceilings, encode_followed, encode_followed_lines};
use crate::support::route_catalogue::itinerary::{Course, Itinerary, Looked, itinerary, marked, marked_part};
use crate::support::route_catalogue::publish::{self, Publication};
use crate::support::route_catalogue::review::Finish;
use crate::support::route_catalogue::search::{NoFollow, whole_metres};
use crate::support::route_catalogue::selection::{self, Selected};

/// The query of `GET routes/{id}/geometry`.
#[laravel::query]
pub struct GeometryQuery {
    /// The publication the preview was of. Required: a line is followed only as it was looked at.
    revision: Option<String>,
    /// One part of a route that is in parts, by its number in the preview's `sections`.
    section: Option<String>,
}

#[derive(Serialize)]
struct Answer<'a> {
    revision: String,
    id: String,
    route_id: String,
    activity: String,
    /// What a review says of an outing; a marked route's answer has none of the three.
    #[serde(skip_serializing_if = "Option::is_none")]
    finish: Option<&'static str>,
    total_m: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    one_way_m: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turns_at: Option<usize>,
    /// The coordinates of a GeoJSON `LineString`, or in its place `lines`: never both, and never one line of several.
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<Box<RawValue>>,
    /// The coordinates of a `MultiLineString`.
    #[serde(skip_serializing_if = "Option::is_none")]
    lines: Option<Box<RawValue>>,
    notice: Notice<'a>,
}

/// `GET routes/{id}/geometry`.
pub async fn show(Params(id): Params<String>, Query(query): Query<GeometryQuery>) -> laravel::Result<Response> {
    let mut errors = InvalidInput::new();
    let section = query.section.as_deref().map(str::parse::<u64>);
    if matches!(section, Some(Err(_))) {
        errors.add("section", "api.error.invalid");
    }
    if query.revision.is_none() {
        errors.add("revision", "api.error.required");
    }
    let (Some(revision), true) = (query.revision, errors.is_empty()) else {
        return Err(errors.into());
    };
    let section = section.and_then(Result::ok);
    let moment = laravel::now().timestamp();

    if let Some(response) = community_routes::read(&id, Some(&revision), Read::Follow(section)).await? {
        return Ok(response);
    }
    let answered = publish::read(moment, async |publication| {
        answer(publication, &id, &revision, section, moment).await
    })
    .await;

    or_unavailable(answered)
}

async fn answer(
    publication: Option<Publication>,
    id: &str,
    revision: &str,
    section: Option<u64>,
    moment: Timestamp,
) -> laravel::Result<Response> {
    let Some(publication) = publication else {
        return community_routes::unavailable_or_hidden(id).await;
    };
    let public = public_id(id)?;
    let selected = selection::find(&publication, public).await?.or_abort(404)?;
    let sequence = publication.sequence.to_string();
    if revision != sequence {
        return Ok(stale());
    }
    let looked = match selected {
        // New starts are switched off: nothing is handed out, also not what a review holds for.
        _ if publication.follow_off => {
            return Ok(refusal(StatusCode::CONFLICT, text_key(NoFollow::Off.key())));
        }
        // The source's line, whoever's outing covers it.
        Selected::Route { group } => match section {
            None => marked(&publication, public, group).await?,
            Some(section) => marked_part(&publication, public, group, section).await?,
        },
        // Only a route has parts.
        Selected::Outing { .. } if section.is_some() => Looked::Missing,
        Selected::Outing { state: Err(lapse), .. } => return not_followable(lapse),
        Selected::Outing { review, .. } => itinerary(&publication, review, moment).await?,
    };
    let way = match looked {
        Looked::Follow(way) => way,
        Looked::Missing => return None.or_abort(404),
        Looked::Refused(lapse) => return not_followable(lapse),
        Looked::Unfollowable(reason) => return Ok(refusal(StatusCode::CONFLICT, text_key(reason.key()))),
        Looked::Broken => {
            tracing::error!("a line to follow was not what was told of it, and was not served");

            return Ok(super::route_answers::unavailable());
        }
    };

    let answer = to_raw_value(&told(&publication, public.to_string(), *way)?)?;
    if answer.get().len() > Ceilings::default().line_bytes {
        tracing::error!("a line to follow was larger than may be served");

        return Ok(super::route_answers::unavailable());
    }

    Ok(private_json(StatusCode::OK, answer))
}

fn told(publication: &Publication, id: String, way: Itinerary) -> laravel::Result<Answer<'_>> {
    let (line, lines) = match way.course {
        Course::Line(line) => (Some(encode_followed(&line)), None),
        Course::Lines(lines) => (None, Some(encode_followed_lines(&lines))),
    };

    Ok(Answer {
        revision: publication.sequence.to_string(),
        id,
        route_id: way.route.to_string(),
        activity: way.activity,
        finish: way.finish.map(Finish::code),
        total_m: whole_metres(way.total_m),
        one_way_m: way.one_way_m.map(whole_metres),
        turns_at: way.turns_at,
        line: line.map(RawValue::from_string).transpose()?,
        lines: lines.map(RawValue::from_string).transpose()?,
        notice: Notice::of(publication),
    })
}
