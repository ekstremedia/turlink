//! `POST routes/search`: the marked routes and reviewed outings in an area, or of a name (`docs/app-api.md`, "The route
//! catalogue"; how they are found is `support::route_catalogue::search`).
//!
//! It is a `POST` so that an area and a text stay out of addresses and their logs. It reads no account, keeps
//! nothing, and **no refusal and no error says back what was asked**. The body is read by hand, because it is
//! refused for anything it does not know and for a type that is not the one asked for, which the framework's form
//! reading lets through.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::InvalidInput;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::value::{RawValue, to_raw_value};

use super::community_routes;
use super::route_answers::{Notice, refusal, stale, unavailable};
use super::route_cursor::{self, Binding};
use crate::http::handlers::api::private_json;
use crate::support::locale::text_key;
use crate::support::route_catalogue::describe::Activity;
use crate::support::route_catalogue::fold::fold;
use crate::support::route_catalogue::publish::{self, Publication};
use crate::support::route_catalogue::search::{
    Area, Bounds, Found, NotAnArea, Outcome, Search, ran_out_of_time, search,
};

/// The most bytes a body may have.
pub const MAX_BODY_BYTES: usize = 4 << 10;

/// The longest text, in characters, as it was typed.
const MAX_TEXT: usize = 80;

/// How many results a page holds when the request says nothing.
const DEFAULT_ROWS: u64 = 20;

/// The most it may ask for. Every answer does the whole search again, so whoever wants every result is better served
/// by few large ones.
const MAX_ROWS: u64 = 1_000;

/// The most bytes of an answer. A page that would be larger is cut, and the next begins after its last result.
const MAX_ANSWER_BYTES: usize = 1 << 20;

/// What is left of that for the cursor, which is not made until the page is cut.
const CURSOR_BYTES: usize = route_cursor::MAX_LENGTH;

/// A request that holds.
struct Asked {
    source: String,
    search: Search,
    rows: usize,
    cursor: Option<String>,
}

/// The fields a body may have, as they came. A key that is not here, or is there twice, refuses the body.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fields {
    #[serde(rename = "box")]
    area: Option<Value>,
    source: Option<String>,
    text: Option<Value>,
    activities: Option<Value>,
    paths: Option<bool>,
    limit: Option<Value>,
    cursor: Option<Value>,
}

#[derive(Serialize)]
struct Answer<'a> {
    /// The publication's sequence, which a client only compares.
    revision: String,
    /// How many match in all, whatever the page.
    total: i64,
    /// How many of them have a line in the area, said where the whole catalogue was looked in.
    #[serde(skip_serializing_if = "Option::is_none")]
    in_area: Option<i64>,
    results: Vec<Box<RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
    notice: Notice<'a>,
}

/// `POST routes/search`.
pub async fn store(request: Request) -> laravel::Result<Response> {
    let asked = asked(request.content().map_or(&[], |body| body))?;

    let answered = publish::read(laravel::now().timestamp(), async |publication| {
        answer(publication, &asked).await
    })
    .await;

    or_too_broad(answered)
}

/// The answer, or "too broad" for a search whose statement was stopped for running too long. Any other fault stays
/// a fault.
pub fn or_too_broad(answered: laravel::Result<Response>) -> laravel::Result<Response> {
    match answered {
        Err(error) if ran_out_of_time(&error) => Ok(too_broad()),
        answered => answered,
    }
}

async fn answer(publication: Option<Publication>, asked: &Asked) -> laravel::Result<Response> {
    let publication = publication.filter(|_| asked.source != "walkers");
    if publication.is_none() && asked.source == "catalogue" {
        return Ok(unavailable());
    }
    let walks = if asked.source == "catalogue" {
        vec![]
    } else {
        community_routes::matches(&asked.search).await?
    };
    if walks.len() > 5000 {
        return Ok(too_broad());
    }
    let versions: Vec<_> = walks.iter().map(community_routes::Match::version).collect();
    let binding = Binding::of(publication.as_ref(), &asked.search, &asked.source, &versions);
    let after = match asked.cursor.as_deref().map(route_cursor::open) {
        None => None,
        Some(None) => {
            let mut errors = InvalidInput::new();
            errors.add("cursor", "api.error.invalid");

            return Err(errors.into());
        }
        Some(Some((bound, _))) if bound != binding => return Ok(stale()),
        Some(Some((_, position))) => Some(position),
    };

    // A walker can still offer a route during an outage. Without a match, only a working
    // catalogue can tell someone searching both sources that there is nothing here.
    if publication.is_none() && asked.source == "all" && walks.is_empty() {
        return Ok(unavailable());
    }

    // One more than the page, to know whether there is another.
    let mut found = match &publication {
        Some(publication) => match search(
            publication,
            &asked.search,
            after.filter(|p| p.rank >= 0),
            asked.rows + 1,
            Bounds::default(),
        )
        .await?
        {
            Outcome::TooBroad => return Ok(too_broad()),
            Outcome::Found(found) => found,
        },
        None => Found::default(),
    };
    if !walks.is_empty() {
        use crate::support::route_catalogue::switches::{self, Switch};
        let off = match publication.as_ref() {
            Some(p) => p.follow_off,
            None => switches::off(Switch::Follow).await?.is_some(),
        };
        community_routes::merge(&mut found, &walks, after, asked.rows + 1, off).await?;
    }
    page(publication.as_ref(), &binding, &found, asked.rows)
}

/// As many of the results as were asked for and fit, and the cursor after the last of them when there are more.
fn page(publication: Option<&Publication>, binding: &Binding, found: &Found, rows: usize) -> laravel::Result<Response> {
    let mut answer = Answer {
        revision: publication.map_or(0, |p| p.sequence).to_string(),
        total: found.total,
        in_area: found.in_area,
        results: Vec::new(),
        next_cursor: None,
        notice: publication.map_or_else(|| Notice::community(None, None), Notice::of),
    };
    let mut bytes = serde_json::to_vec(&answer)?.len() + CURSOR_BYTES;
    let mut last = None;
    for (position, hit) in found.results.iter().take(rows) {
        let row = to_raw_value(hit)?;
        // And the comma before it.
        bytes += row.get().len() + 1;
        // A page always holds one, or the next would begin where this one did.
        if bytes > MAX_ANSWER_BYTES && !answer.results.is_empty() {
            break;
        }
        answer.results.push(row);
        last = Some(*position);
    }
    if found.results.len() > answer.results.len() {
        answer.next_cursor = last.map(|position| route_cursor::seal(binding, position)).transpose()?;
    }

    Ok(private_json(StatusCode::OK, answer))
}

/// The search would look at more than it may: a smaller area or a longer text finds less.
fn too_broad() -> Response {
    refusal(StatusCode::CONFLICT, text_key("api.error.search_too_broad"))
}

/// The request in a body, or every field of it that does not hold. A `null` is a field left out.
fn asked(body: &[u8]) -> Result<Asked, InvalidInput> {
    let mut errors = InvalidInput::new();
    // Only an object: the fields would otherwise also be taken from a list, by their places.
    let is_object = body.trim_ascii_start().starts_with(b"{");
    let Some(fields) = serde_json::from_slice::<Fields>(body).ok().filter(|_| is_object) else {
        errors.add("body", "api.error.invalid");
        return Err(errors);
    };

    // Explicit opt-in leaves older apps on their original response and credit.
    let source = fields.source.unwrap_or_else(|| "catalogue".to_owned());
    if !matches!(source.as_str(), "all" | "walkers" | "catalogue") {
        errors.add("source", "api.error.invalid");
    }
    let area = area(fields.area, &mut errors);
    let text = text(fields.text, &mut errors);
    let activities = activities(fields.activities, &mut errors);
    let rows = rows(fields.limit, &mut errors);
    let cursor = match fields.cursor {
        None => None,
        Some(Value::String(cursor)) if cursor.len() <= route_cursor::MAX_LENGTH => Some(cursor),
        Some(_) => {
            errors.add("cursor", "api.error.invalid");
            None
        }
    };

    match area {
        Some(area) if errors.is_empty() => Ok(Asked {
            source,
            search: Search {
                area,
                text,
                activities,
                grades: Vec::new(),
                paths: fields.paths.unwrap_or_default(),
            },
            rows,
            cursor,
        }),
        _ => Err(errors),
    }
}

/// `box`: `[west, south, east, north]` in degrees.
fn area(value: Option<Value>, errors: &mut InvalidInput) -> Option<Area> {
    let Some(value) = value else {
        errors.add("box", "api.error.required");
        return None;
    };
    let corners: Option<[f64; 4]> = serde_json::from_value(value).ok();

    match corners.ok_or(NotAnArea::Invalid).and_then(Area::new) {
        Ok(area) => Some(area),
        Err(NotAnArea::Invalid) => {
            errors.add("box", "api.error.invalid");
            None
        }
        Err(NotAnArea::TooLarge) => {
            errors.add("box", "api.error.out_of_range");
            None
        }
    }
}

/// `text`, folded as the names are. A blank one is no text; one of marks alone is a text that no name has.
fn text(value: Option<Value>, errors: &mut InvalidInput) -> Option<String> {
    match value {
        None => None,
        Some(Value::String(text)) if text.chars().count() > MAX_TEXT => {
            errors.add("text", "api.error.out_of_range");
            None
        }
        Some(Value::String(text)) => Some(text)
            .filter(|text| !text.trim().is_empty())
            .map(|text| fold(&text)),
        Some(_) => {
            errors.add("text", "api.error.invalid");
            None
        }
    }
}

/// `activities`, each once and in one order. Left out it is walking; empty it is none.
fn activities(value: Option<Value>, errors: &mut InvalidInput) -> Vec<Activity> {
    let Some(value) = value else {
        return vec![Activity::Walking];
    };
    let codes: Option<Vec<String>> = serde_json::from_value(value).ok();
    let activities: Option<Vec<Activity>> =
        codes.and_then(|codes| codes.iter().map(|code| Activity::from_code(code)).collect());
    let Some(mut activities) = activities else {
        errors.add("activities", "api.error.invalid");
        return Vec::new();
    };
    activities.sort_unstable();
    activities.dedup();

    activities
}

/// `limit`: how many results, 1 to [`MAX_ROWS`].
fn rows(value: Option<Value>, errors: &mut InvalidInput) -> usize {
    let rows = match value {
        None => Some(DEFAULT_ROWS),
        Some(Value::Number(number)) if number.is_u64() || number.is_i64() => {
            let rows = number.as_u64().filter(|rows| (1..=MAX_ROWS).contains(rows));
            if rows.is_none() {
                errors.add("limit", "api.error.out_of_range");
            }
            rows
        }
        Some(_) => {
            errors.add("limit", "api.error.invalid");
            None
        }
    };

    rows.and_then(|rows| usize::try_from(rows).ok()).unwrap_or_default()
}
