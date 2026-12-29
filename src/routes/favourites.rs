//! The routes of favourite routes, written once and mounted twice as the trip routes are (`routes::trips`): under
//! `/api` with the app's token and under `/account` with the site's session. `docs/app-api.md`, "Favourite routes".

use laravel::http::middleware::Throttle;
use laravel::prelude::*;

use crate::http::handlers::api::favourites;

/// Registers them. `mount` is the prefix of the throttle buckets: `"api"` or `"account"`.
pub fn routes(route: &mut Router, mount: &str) {
    let bucket = |name: &str| format!("{mount}-{name}");

    route.get("/favourites", favourites::index);
    // Once when a guest signs in; a few more for a try that failed.
    route
        .post("/favourites", favourites::store)
        .middleware(Throttle::per_minute(10).bucket(bucket("favourite-move")));
    route
        .put("/favourites/{id}", favourites::update)
        .middleware(Throttle::per_minute(60).bucket(bucket("favourite-put")));
    route
        .delete("/favourites/{id}", favourites::destroy)
        .middleware(Throttle::per_minute(60).bucket(bucket("favourite-delete")));
}
