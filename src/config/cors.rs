use laravel::config;
use laravel::config::cors::{Allowed, Cors};
use laravel::time::ToSpan;

/// No path answers cross-origin requests. The framework's default lets any website call `api/*`; the
/// only clients of `/api` are the mobile apps, which are not browsers and send no `Origin`, and a token
/// in an `Authorization` header that a page on another site could use is an invitation we do not make.
/// (`tests/api_passkeys.rs`, `the_api_answers_no_cross_origin_requests`.) A web client of the API would
/// list its own origin here.
#[config::section]
fn cors() -> Cors {
    Cors {
        paths: Vec::new(),
        methods: Allowed::Any,
        origins: Allowed::Any,
        origin_patterns: Vec::new(),
        headers: Allowed::Any,
        exposed_headers: Vec::new(),
        max_age: Some(0.seconds().into()),
        credentials: false,
    }
}
