//! Host isolation for the public REST API host (`api.turlink.no`, or `api.localhost` in development).
//!
//! Laravel for Rust's domain dispatcher falls back from a domain-scoped router to the generic (`domain: None`)
//! router whenever a path does not match the domain router. Without this middleware, a request to
//! `https://api.turlink.no/logg-inn` or `https://api.turlink.no/api/me` would reach the main website's routes.
//! This middleware keeps the two hosts strictly apart: only the public API, its documentation pages, its
//! discovery files and the static assets those pages need may answer on the API host.

use laravel::http::header::{ALLOW, HeaderValue};
use laravel::http::{Method, Next, Request, Response, StatusCode, middleware};

use crate::config::public_api::PublicApi;
use crate::http::problem::Problem;

/// Exact paths served on the public API host outside `/v1/` and static asset prefixes.
const ALLOWED_EXACT: [&str; 14] = [
    "/",
    "/nn",
    "/en",
    "/es",
    "/referanse",
    "/nn/referanse",
    "/en/referanse",
    "/es/referanse",
    "/robots.txt",
    "/sitemap.xml",
    "/llms.txt",
    "/.well-known/security.txt",
    "/favicon.ico",
    "/favicon.svg",
];

/// Path prefixes served on the public API host: the versioned API and the static assets used by the docs pages.
const ALLOWED_PREFIXES: [&str; 10] = [
    "/v1/",
    "/fonts/",
    "/build/api-intro.js",
    "/build/api-reference.js",
    "/build/scalar-standalone.js",
    "/build/assets/",
    "/images/share.jpg",
    "/map/outdoor.json",
    "/map/glyphs/",
    "/map/sprites/",
];

/// Rejects main-site paths on the public API host before they can fall through to generic routes, and rejects
/// non-read methods under `/v1/` with an RFC 9457 `405 Method Not Allowed`.
#[middleware]
pub async fn isolate_api_host(request: Request, next: Next) -> Response {
    let config = laravel::config();
    let api = config.section::<PublicApi>();
    if !api.matches_host(&request.host()) {
        return next.run(request).await;
    }

    let path = request.path();
    let method = request.method().clone();

    if path.starts_with("/v1/") {
        if !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS) {
            let mut response = Problem::method_not_allowed().into_response();
            response
                .headers_mut()
                .insert(ALLOW, HeaderValue::from_static("GET, HEAD"));
            return response;
        }
        return next.run(request).await;
    }

    if is_allowed_on_api_host(path) {
        return next.run(request).await;
    }

    Response::new("Not found")
        .with_status(StatusCode::NOT_FOUND)
        .with_header("content-type", "text/plain; charset=utf-8")
        .with_header("cache-control", "no-store")
}

/// Whether `path` belongs on the public API host.
fn is_allowed_on_api_host(path: &str) -> bool {
    ALLOWED_EXACT.contains(&path)
        || path.starts_with("/tiles/")
        || ALLOWED_PREFIXES.iter().any(|prefix| {
            if prefix.ends_with('/') {
                path.starts_with(prefix)
            } else {
                path == *prefix
            }
        })
}

#[cfg(test)]
mod tests {
    use super::is_allowed_on_api_host;

    #[test]
    fn allows_api_docs_discovery_and_assets_only() {
        for allowed in [
            "/",
            "/en",
            "/nn/referanse",
            "/es/referanse",
            "/robots.txt",
            "/sitemap.xml",
            "/llms.txt",
            "/fonts/dm-sans-400.woff2",
            "/build/api-intro.js",
            "/build/api-reference.js",
            "/map/outdoor.json",
            "/tiles/basemap.pmtiles",
        ] {
            assert!(is_allowed_on_api_host(allowed), "expected allowed: {allowed}");
        }
        for blocked in [
            "/api/me",
            "/account/me",
            "/logg-inn",
            "/opprett-konto",
            "/admin",
            "/kart",
            "/ruter",
            "/om",
            "/build/manifest.json",
            "/examples/trollstien.gpx",
        ] {
            assert!(!is_allowed_on_api_host(blocked), "expected blocked: {blocked}");
        }
    }
}
