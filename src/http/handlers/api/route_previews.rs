//! `GET routes/{id}`: one marked route or reviewed outing, to look at before choosing it (`docs/app-api.md`, "The
//! route catalogue"; what it holds is `support::route_catalogue::preview`). It reads no account: a guest and a signed-in
//! person get the same.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::InvalidInput;
use serde::Serialize;

use super::community_routes::{self, Read};
use super::route_answers::{Notice, or_unavailable, public_id, stale};
use crate::http::handlers::api::private_json;
use crate::support::route_catalogue::preview::{Preview, preview};
use crate::support::route_catalogue::publish::{self, Publication};
use crate::support::route_catalogue::selection;

/// The most bytes of an answer. The lines are bounded in vertices and the words by what the import reads, so this
/// holds unless what is stored is not what was derived.
const MAX_ANSWER_BYTES: usize = 64 << 10;

/// The query of `GET routes/{id}`.
#[laravel::query]
pub struct PreviewQuery {
    /// The publication a search answered from.
    revision: Option<String>,
    /// The piece of line a search matched, by its number.
    part: Option<String>,
}

#[derive(Serialize)]
struct Answer<'a> {
    revision: String,
    #[serde(flatten)]
    preview: Preview,
    notice: Notice<'a>,
}

/// `GET routes/{id}`.
pub async fn show(Params(id): Params<String>, Query(query): Query<PreviewQuery>) -> laravel::Result<Response> {
    let part = part(&query)?;

    if let Some(response) = community_routes::read(&id, query.revision.as_deref(), Read::Preview).await? {
        return Ok(response);
    }
    let answered = publish::read(laravel::now().timestamp(), async |publication| {
        answer(publication, &id, query.revision.as_deref(), part).await
    })
    .await;

    or_unavailable(answered)
}

/// The piece asked for. A number holds only within the publication it came from, so it comes with its revision.
fn part(query: &PreviewQuery) -> Result<Option<u64>, InvalidInput> {
    let Some(part) = &query.part else {
        return Ok(None);
    };
    let mut errors = InvalidInput::new();
    let part = part.parse::<u64>().ok();
    if part.is_none() {
        errors.add("part", "api.error.invalid");
    }
    if query.revision.is_none() {
        errors.add("revision", "api.error.required");
    }

    if errors.is_empty() { Ok(part) } else { Err(errors) }
}

async fn answer(
    publication: Option<Publication>,
    id: &str,
    revision: Option<&str>,
    part: Option<u64>,
) -> laravel::Result<Response> {
    let Some(publication) = publication else {
        return community_routes::unavailable_or_hidden(id).await;
    };
    let id = public_id(id)?;
    let selected = selection::find(&publication, id).await?.or_abort(404)?;
    let sequence = publication.sequence.to_string();
    if revision.is_some_and(|revision| revision != sequence) {
        return Ok(stale());
    }
    let preview = preview(&publication, id, selected, part).await?.or_abort(404)?;
    let answer = serde_json::value::to_raw_value(&Answer {
        revision: sequence,
        preview,
        notice: Notice::of(&publication),
    })?;
    if answer.get().len() > MAX_ANSWER_BYTES {
        tracing::error!("a preview of the route catalogue was larger than it may be");

        return Ok(super::route_answers::unavailable());
    }

    Ok(private_json(StatusCode::OK, answer))
}
