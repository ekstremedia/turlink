//! Public reports, approved editions and credited authors, opened from the route finder.
use laravel::http::middleware::{CacheHeaders, Throttle};
use laravel::prelude::*;

use crate::http::handlers::api::{community_routes, contributed_routes, report_photos, route_photos};

/// The public part of the API, read without an account or session.
pub fn routes(route: &mut Router) {
    route.get("/routes/walkers", community_routes::index).middleware((
        Throttle::per_minute(120).bucket("api-route-walkers"),
        CacheHeaders::new().private().no_store(),
    ));
    let photos = || {
        (
            Throttle::per_minute(240).bucket("api-route-photos"),
            CacheHeaders::new().private().no_store(),
        )
    };
    route
        .get("/routes/report-photos/{photo}/{size}", report_photos::show)
        .middleware(photos());
    route
        .get("/routes/{id}/photos", route_photos::published::index)
        .middleware(photos());
    route
        .get("/routes/photos/{id}/{size}", route_photos::published::show)
        .middleware(photos());
    route
        .get("/routes/{id}/author", community_routes::author::index)
        .middleware((
            Throttle::per_minute(120).bucket("api-route-author"),
            CacheHeaders::new().private().no_store(),
        ));
    route
        .get("/routes/{id}/history", contributed_routes::revisions::index)
        .middleware((
            Throttle::per_minute(120).bucket("api-route-history"),
            CacheHeaders::new().private().no_store(),
        ));
    route
        .get("/routes/{id}/reports", community_routes::reports)
        .middleware((
            Throttle::per_minute(120).bucket("api-route-reports"),
            CacheHeaders::new().private().no_store(),
        ));
}
