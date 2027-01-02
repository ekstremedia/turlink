use laravel::config;
use laravel::config::cors::{Allowed, Cors};
use laravel::http::header::HeaderName;
use laravel::time::ToSpan;

/// Only the public read-only REST API (`/v1/*`, served exclusively on `api.turlink.no`) answers cross-origin
/// browser requests: `GET` only, without credentials, exposing pagination, caching and rate-limit headers.
///
/// The mobile apps' `/api/*` and the web map's `/account/*` stay closed to other origins: a token in an
/// `Authorization` header that another site could use is an invitation we never make
/// (`tests/api_passkeys.rs`, `the_api_answers_no_cross_origin_requests`).
#[config::section]
fn cors() -> Cors {
    Cors {
        paths: vec!["v1/*".to_owned()],
        methods: Allowed::only(["GET"]),
        origins: Allowed::Any,
        origin_patterns: Vec::new(),
        headers: Allowed::only(["accept", "if-none-match"]),
        exposed_headers: vec![
            HeaderName::from_static("etag"),
            HeaderName::from_static("link"),
            HeaderName::from_static("retry-after"),
        ],
        max_age: Some(86_400.seconds().into()),
        credentials: false,
    }
}
