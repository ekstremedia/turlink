//! Routes served exclusively on the public API host (`api.turlink.no`, or `api.localhost` in development).
//!
//! Stateless: no session, no cookie, no CSRF token. Rate limits use dedicated buckets so external API
//! traffic cannot exhaust the map's own limits.

use laravel::http::middleware::{CacheHeaders, Throttle};
use laravel::prelude::*;

use crate::http::handlers::api::v1;
use crate::http::handlers::{api_docs, tiles, well_known};
use crate::http::middleware::{drop_the_count, keep_tiles};
use crate::http::problem::Problem;
use crate::support::Locale;

/// Registers the public REST API v1, developer pages and discovery endpoints under `domain`.
pub fn routes(route: &mut Router, domain: &str) {
    route.domain(domain).group(|route| {
        // Public REST API v1 — read-only, CORS-enabled (`v1/*`), dedicated throttles, ETag + 304.
        // `/v1/routes` computes its own deterministic ETag (ignoring the cursor's random IV).
        route
            .get("/v1/routes", v1::routes::index)
            .middleware((drop_the_count, Throttle::per_minute(60).bucket("public-v1-routes")));
        route.get("/v1/routes/{id}", v1::routes::show).middleware((
            drop_the_count,
            Throttle::per_minute(120).bucket("public-v1-route"),
            CacheHeaders::new().etag(),
        ));
        route.get("/v1/routes/{id}/geometry", v1::geometry::show).middleware((
            drop_the_count,
            Throttle::per_minute(60).bucket("public-v1-geometry"),
            CacheHeaders::new().etag(),
        ));
        route.get("/v1/routes/{id}/gpx", v1::gpx::show).middleware((
            drop_the_count,
            Throttle::per_minute(30).bucket("public-v1-gpx"),
            CacheHeaders::new().etag(),
        ));
        route.get("/v1/openapi.json", v1::openapi::show).middleware((
            drop_the_count,
            Throttle::per_minute(120).bucket("public-v1-openapi"),
            CacheHeaders::new().public().no_cache().etag(),
        ));

        // Localized developer documentation pages (no session, no cookie, ETag + 304).
        for locale in Locale::ALL {
            route
                .get(&locale.path(api_docs::INTRO_PATH), async move || {
                    api_docs::intro(locale)
                })
                .middleware(CacheHeaders::new().public().no_cache().etag());
            route
                .get(&locale.path(api_docs::REFERENCE_PATH), async move || {
                    api_docs::reference(locale)
                })
                .middleware(CacheHeaders::new().public().no_cache().etag());
        }

        // Host-specific discovery files and self-hosted map tiles for the introduction mini-map.
        route
            .get("/robots.txt", api_docs::robots)
            .middleware(CacheHeaders::new().public().max_age(1.hour()).etag());
        route
            .get("/sitemap.xml", api_docs::sitemap)
            .middleware(CacheHeaders::new().public().max_age(1.hour()).etag());
        route
            .get("/llms.txt", api_docs::llms)
            .middleware(CacheHeaders::new().public().max_age(1.hour()).etag());
        route
            .get("/.well-known/security.txt", well_known::security)
            .middleware(CacheHeaders::new().public().max_age(1.hour()).etag());
        route.get("/tiles/{name}", tiles::show).middleware(keep_tiles);

        // Any unmatched `/v1/*` path on the API host answers RFC 9457 `404` without loading Inertia.
        route.fallback(async |request: Request| {
            if request.path().starts_with("/v1/") {
                Problem::not_found("The requested endpoint was not found.").into_response()
            } else {
                Response::new("Not found")
                    .with_status(laravel::http::StatusCode::NOT_FOUND)
                    .with_header("content-type", "text/plain; charset=utf-8")
                    .with_header("cache-control", "no-store")
            }
        });
    });
}
