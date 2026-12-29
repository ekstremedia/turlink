//! `GET routes/{id}/line`: the whole marked line of one route or outing, once it has been chosen (`docs/app-api.md`,
//! "The route catalogue", "The whole line"; how it is made is `support::route_catalogue::full_line`). It reads no
//! account.

use std::io::Write;

use flate2::Compression;
use flate2::write::GzEncoder;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use serde::Serialize;
use serde_json::value::RawValue;

use super::community_routes::{self, Read as CommunityRead};
use super::compressed::takes_gzip;
use super::route_answers::{Notice, or_unavailable, public_id, stale};
use crate::support::route_catalogue::full_line::{MAX_BYTES, full_line};
use crate::support::route_catalogue::publish::{self, Publication};
use crate::support::route_catalogue::selection;

/// Asked with the publication it is of, a line is the same as long as that address is used: the browser may keep it
/// a day.
const KEPT: &str = "private, max-age=86400";

/// The query of `GET routes/{id}/line`.
#[laravel::query]
pub struct LineQuery {
    /// The publication a search or preview answered from. Without it, the current one is answered.
    revision: Option<String>,
}

#[derive(Serialize)]
struct Answer<'a> {
    revision: String,
    id: String,
    /// Whether every point of the source is there.
    exact: bool,
    /// The coordinates of a GeoJSON `MultiLineString`.
    lines: Box<RawValue>,
    /// Of a route that is in parts: how many of `lines` each part of the preview's `sections` has, in their order.
    #[serde(skip_serializing_if = "Option::is_none")]
    section_lines: Option<Vec<usize>>,
    notice: Notice<'a>,
}

/// What a request came to inside the publication's read.
enum Answered {
    /// The answer, not yet compressed.
    Line(Vec<u8>),
    Refused(Response),
}

impl From<Response> for Answered {
    fn from(response: Response) -> Self {
        Self::Refused(response)
    }
}

/// `GET routes/{id}/line`.
pub async fn show(
    Params(id): Params<String>,
    Query(query): Query<LineQuery>,
    request: Request,
) -> laravel::Result<Response> {
    if let Some(response) = community_routes::read(&id, query.revision.as_deref(), CommunityRead::Line).await? {
        return Ok(response);
    }
    let answered = publish::read(laravel::now().timestamp(), async |publication| {
        answer(publication, &id, query.revision.as_deref()).await
    })
    .await;

    match or_unavailable(answered)? {
        Answered::Refused(response) => Ok(response),
        Answered::Line(json) => {
            let gzip = takes_gzip(request.header("accept-encoding"));
            sent(json, gzip, query.revision.is_some()).await
        }
    }
}

async fn answer(publication: Option<Publication>, id: &str, revision: Option<&str>) -> laravel::Result<Answered> {
    let Some(publication) = publication else {
        return Ok(community_routes::unavailable_or_hidden(id).await?.into());
    };
    let public = public_id(id)?;
    let selected = selection::find(&publication, public).await?.or_abort(404)?;
    let sequence = publication.sequence.to_string();
    if revision.is_some_and(|revision| revision != sequence) {
        return Ok(stale().into());
    }
    let line = full_line(&publication, selected, MAX_BYTES).await?;

    Ok(Answered::Line(serde_json::to_vec(&Answer {
        revision: sequence,
        id: public.to_string(),
        exact: line.exact,
        lines: line.lines,
        section_lines: line.section_lines,
        notice: Notice::of(&publication),
    })?))
}

/// The answer as the client takes it. One that named its publication may be kept.
async fn sent(json: Vec<u8>, gzip: bool, named: bool) -> laravel::Result<Response> {
    let body = match gzip {
        // A long line takes a while to compress, which would hold up every other request of the thread.
        true => {
            laravel::task::spawn_blocking(move || {
                let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
                encoder.write_all(&json)?;

                encoder.finish()
            })
            .await??
        }
        false => json,
    };
    let mut response = Response::new(body)
        .with_status(StatusCode::OK)
        .with_header("content-type", "application/json")
        .with_header("vary", "accept-encoding");
    if named {
        response = response.with_header("cache-control", KEPT);
    }

    Ok(match gzip {
        true => response.with_header("content-encoding", "gzip"),
        false => response,
    })
}
