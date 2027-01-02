//! Public read-only REST API v1, served under `/v1/*` on `api.turlink.no`.
//!
//! Every route response carries explicit licence and attribution metadata (`credit`), uses ISO 8601 UTC
//! timestamps, supports `ETag`/`304`, and reports errors as RFC 9457 `application/problem+json`.

pub mod credit;
pub mod geometry;
pub mod gpx;
pub mod openapi;
pub mod routes;

use laravel::http::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue};
use laravel::http::{Response, StatusCode};
use serde::Serialize;

/// Safety disclaimer included on route responses and exported GPX files.
pub const DISCLAIMER: &str =
    "Route data may be incomplete or out of date and is not sufficient for navigation on its own.";

/// Short cache for lists and walkers' routes so withdrawn contributions disappear promptly.
pub const CACHE_SHORT: &str = "public, max-age=60";

/// Cache for national catalogue single-route answers.
pub const CACHE_CATALOGUE: &str = "public, max-age=300";

/// Serializes `body` as UTF-8 JSON with the given `Cache-Control` policy.
pub(super) fn json_response(
    status: StatusCode,
    cache: &'static str,
    body: &impl Serialize,
) -> laravel::Result<Response> {
    let bytes = serde_json::to_vec(body)?;
    let mut response = Response::new(bytes).with_status(status);
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static(cache));
    Ok(response)
}
