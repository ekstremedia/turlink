//! `GET /v1/openapi.json`: serves the embedded OpenAPI 3.2.1 specification.

use laravel::http::header::{CONTENT_TYPE, HeaderValue};
use laravel::http::{Response, StatusCode};

/// The checked-in OpenAPI 3.2.1 specification, linted in CI and validated against live responses.
pub const OPENAPI_JSON: &str = include_str!("../../../../../resources/openapi/v1.json");

/// `GET /v1/openapi.json`.
pub async fn show() -> Response {
    let mut response = Response::new(OPENAPI_JSON).with_status(StatusCode::OK);
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}
