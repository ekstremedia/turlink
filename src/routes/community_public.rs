//! Public, version-checked trail reports. The route finder reads them only while its preview is open.
use laravel::http::middleware::{CacheHeaders, Throttle};
use laravel::prelude::*;

use crate::http::handlers::api::community_routes;

/// The public part of the API, read without an account or session.
pub fn routes(route: &mut Router) {
    route
        .get("/routes/{id}/reports", community_routes::reports)
        .middleware((
            Throttle::per_minute(120).bucket("api-route-reports"),
            CacheHeaders::new().private().no_store(),
        ));
}
