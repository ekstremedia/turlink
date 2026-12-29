//! `GET shared/{code}/status`: whether a code still reads, and for how long (`docs/app-api.md`, "Whether a code still
//! reads"). A page that has the trip open asks it once a minute, so it is the policy's answer and nothing else: no
//! track, no cut, no sharer.

use laravel::http::Response;
use laravel::prelude::*;

use crate::http::handlers::api::{no_content, shared};
use crate::models::TripPolicy;

/// `GET shared/{code}/status`: an empty `204` with the time that is left, or the `404` of every dead code.
pub async fn show(Params(code): Params<String>) -> laravel::Result<Response> {
    let (_, sharing) = TripPolicy::reading_by_code(&code).await?.or_abort(404)?;

    Ok(shared::tell_time_left(no_content(), &sharing))
}
