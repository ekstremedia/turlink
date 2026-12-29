//! The trip routes, written once and mounted twice: under `/api` (the app's bearer token, `routes::api`) and
//! under `/account` (the site's session, `routes::web`). `docs/app-api.md`, "Two mounts, one set of handlers".
//!
//! Each mount calls [`routes`] inside its own guarded group, so the same handlers answer both, with the same
//! numbers. A throttle has a counter of its own per mount (`api-trip-put`, `account-trip-put`), except the
//! [`FRIEND_LOOKUP`] one, which is one for both; the routes with no throttle named here have only the mount's
//! ceiling of 120 a minute.

use laravel::http::middleware::Throttle;
use laravel::prelude::*;

use crate::http::handlers::api::{
    blocks, friend_acceptances, friends, shared_trips, shared_trips_seen, stats, trip_corrections, trip_deletion,
    trip_friend_share, trip_gpx, trip_heat, trip_lines, trip_places, trip_points, trip_shares, trip_trims, trip_views,
    trips,
};

/// The bucket of everything that looks a username up. One for both mounts, unlike the others: 20 an hour
/// is how many accounts one account may try, and a second way in must not be twice as many.
pub const FRIEND_LOOKUP: &str = "friend-lookup";

/// Registers the trip routes, and with them the friends, blocks and shares that belong to a trip. `mount` is the
/// prefix of the throttle buckets: `"api"` or `"account"`.
pub fn routes(route: &mut Router, mount: &str) {
    let bucket = |name: &str| format!("{mount}-{name}");

    route.get("/stats", stats::index);
    route.get("/stats/months/{month}", stats::show);
    route.get("/trips", trips::index);
    // The static segments of `trips/…` are never a `uuid`, so they cannot collide with `trips/{uuid}`.
    route.get("/trips/lines", trip_lines::index);
    route.get("/trips/heat", trip_heat::index);
    route.get("/trips/shared", shared_trips::index);
    // The site's finder says which list the person has seen (`X-Seen-Through`), so that a trip shared since then
    // stays new. An app gets no such time with its list, and marks everything shared until now.
    if mount == "account" {
        route.post("/trips/shared/seen", shared_trips_seen::acknowledge);
    } else {
        route.post("/trips/shared/seen", shared_trips_seen::store);
    }
    route
        .put("/trips/{uuid}", trips::store)
        .middleware(Throttle::per_minute(60).bucket(bucket("trip-put")));
    route.get("/trips/{uuid}", trips::show);
    route.patch("/trips/{uuid}", trips::update);
    route.delete("/trips/{uuid}", trips::destroy);
    route
        .get("/trips/{uuid}/corrections", trip_corrections::index)
        .middleware(Throttle::per_minute(60).bucket(bucket("trip-corrections")));
    route
        .post("/trips/{uuid}/corrections", trip_corrections::store)
        .middleware(Throttle::per_minute(90).bucket(bucket("trip-correct")));
    route
        .put("/trips/{uuid}/places/{place}", trip_places::update)
        .middleware(Throttle::per_minute(90).bucket(bucket("trip-place")));
    route.delete("/trips/{uuid}/places/{place}", trip_places::destroy);
    route.get("/trips/{uuid}/unshared", trip_deletion::show);
    route.patch("/trips/{uuid}/unshared", trips::finish_unshared);
    route
        .post("/trips/{uuid}/unshared/points", trip_points::store_unshared)
        .middleware(Throttle::per_minute(60).bucket(bucket("trip-points")));
    route.delete("/trips/{uuid}/unshared", trip_deletion::destroy);

    route
        .post("/trips/{uuid}/points", trip_points::store)
        .middleware(Throttle::per_minute(60).bucket(bucket("trip-points")));
    route
        .delete("/trips/{uuid}/points", trip_points::destroy)
        .middleware(Throttle::per_minute(30).bucket(bucket("trip-points-delete")));
    route
        .post("/trips/{uuid}/trim", trip_trims::store)
        .middleware(Throttle::per_minute(30).bucket(bucket("trip-trim")));

    route
        .get("/trips/{uuid}/gpx", trip_gpx::show)
        .middleware(Throttle::per_minute(30).bucket(bucket("trip-gpx")));
    route
        .post("/trips/{uuid}/view", trip_views::store)
        .middleware(Throttle::per_minute(30).bucket(bucket("trip-view")));

    route.get("/trips/{uuid}/shares", trip_shares::index);
    route
        .post("/trips/{uuid}/shares", trip_shares::store)
        .middleware(Throttle::per_minute(30).bucket(bucket("trip-share")));
    route.patch("/trips/{uuid}/shares/{id}", trip_shares::update);
    route.delete("/trips/{uuid}/shares/{id}", trip_shares::destroy);
    route.get("/trips/{uuid}/friend-share/{id}", trip_friend_share::show);
    route
        .put("/trips/{uuid}/friend-share/{id}", trip_friend_share::store)
        .middleware(Throttle::per_minute(30).bucket(bucket("trip-share")));
    route.delete("/trips/{uuid}/friend-share/{id}", trip_friend_share::destroy);

    route.get("/friends", friends::index);
    // Asking for a username, and blocking one, are the same lookup: one count of twenty an hour for both and for
    // both mounts, made whatever the answer, so that the lookup cannot be used to list the accounts.
    route
        .post("/friends", friends::store)
        .middleware(Throttle::per_hour(20).bucket(FRIEND_LOOKUP));
    route.post("/friends/{id}/accept", friend_acceptances::store);
    route.delete("/friends/{id}", friends::destroy);
    route
        .post("/friends/conditional", friends::store_conditional)
        .middleware(Throttle::per_hour(20).bucket(FRIEND_LOOKUP));
    route.post(
        "/friends/{id}/conditional/accept",
        friend_acceptances::store_conditional,
    );
    route.delete("/friends/{id}/conditional", friends::destroy_conditional);

    route.get("/blocks", blocks::index);
    route
        .post("/blocks", blocks::store)
        .middleware(Throttle::per_hour(20).bucket(FRIEND_LOOKUP));
    route.delete("/blocks/{id}", blocks::destroy);
    route
        .post("/blocks/conditional", blocks::store_conditional)
        .middleware(Throttle::per_hour(20).bucket(FRIEND_LOOKUP));
    route.delete("/blocks/{id}/conditional", blocks::destroy_conditional);
}
