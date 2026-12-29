//! Public reports, approved editions and credited authors, opened from the route finder.
use laravel::http::middleware::{CacheHeaders, Throttle};
use laravel::prelude::*;

use crate::http::handlers::api::{community_routes, contributed_routes};

/// The public part of the API, read without an account or session.
pub fn routes(route: &mut Router) {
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
