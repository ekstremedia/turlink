//! Live sharing of a walk, and the activity list: written once and mounted twice, under `/api` (the app's bearer
//! token, `routes::api`) and under `/account` (the site's session, `routes::web`). `docs/app-api.md`, "Live consent
//! for one walk" and "Live sharing and activity from the app".
//!
//! Each mount calls [`routes`] inside its own guarded group, so the same handlers answer both. The mount's ceiling
//! of 120 a minute holds for all of them.

use laravel::http::middleware::Throttle;
use laravel::prelude::*;

use super::trips::FRIEND_LOOKUP;
use crate::http::handlers::activity;
use crate::http::handlers::api::live_walks;

/// Registers the live and activity routes. `mount` is the prefix of the throttle bucket: `"api"` or `"account"`.
pub fn routes(route: &mut Router, mount: &str) {
    route.get("/live", live_walks::index);
    route.get("/live/{uuid}", live_walks::show);
    route.get("/live/{uuid}/changes", live_walks::show);
    route.get("/trips/{uuid}/live", live_walks::audience);
    // A confirmation reads and simplifies the whole walk so far. Stop has no count of its own: it must not wait.
    route
        .put("/trips/{uuid}/live", live_walks::replace)
        .middleware(Throttle::per_minute(30).bucket(format!("{mount}-live-share")));
    route
        .put("/trips/{uuid}/live/public", live_walks::publish)
        .middleware(Throttle::per_minute(30).bucket(format!("{mount}-live-share")));
    // A separate route makes an older server reject a protected share instead of ignoring its password.
    route
        .put("/trips/{uuid}/live/public/protected", live_walks::protect)
        .middleware(Throttle::per_minute(30).bucket(format!("{mount}-live-share")));
    route.delete("/trips/{uuid}/live", live_walks::stop);
    route.delete("/trips/{uuid}/live/{id}", live_walks::withdraw);
    route.post("/trips/{uuid}/live/lease", live_walks::renew);
    // Asking a friend with an offer looks a username up, so it counts with every other lookup.
    route
        .post("/trips/{uuid}/live/requests", live_walks::request)
        .middleware(Throttle::per_hour(20).bucket(FRIEND_LOOKUP));

    route.get("/activity", activity::index);
    route.post("/activity/{id}/read", activity::store);
}
