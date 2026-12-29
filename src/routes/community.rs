//! The owner's account library, publication requests and reports, on both authenticated mounts.
use laravel::http::middleware::{LimitBody, Throttle};
use laravel::prelude::*;

use crate::http::handlers::api::{contributed_routes, route_plans, route_reports};

/// An account's two clients share the limits on submissions and notifications.
pub fn routes(route: &mut Router, mount: &str) {
    let edit = || {
        (
            LimitBody::bytes(8 << 20),
            Throttle::per_minute(30).bucket(format!("{mount}-plan-write")),
        )
    };
    let submit = || {
        (
            LimitBody::bytes(8 << 20),
            Throttle::per_hour(20).bucket("contributions"),
        )
    };
    route.get("/route-plans", route_plans::index);
    route.get("/route-plans/{id}", route_plans::show);
    route.post("/route-plans", route_plans::store).middleware(edit());
    route.put("/route-plans/{id}", route_plans::update).middleware(edit());
    route.delete("/route-plans/{id}", route_plans::destroy);
    route.get("/contributed-routes", contributed_routes::index);
    route.get("/contributed-routes/{id}", contributed_routes::show);
    route
        .post("/contributed-routes", contributed_routes::store)
        .middleware(submit());
    route
        .put("/contributed-routes/{id}", contributed_routes::update)
        .middleware(submit());
    route.get("/contributed-routes/{id}/edit", contributed_routes::revisions::edit);
    route
        .post(
            "/contributed-routes/{id}/revisions",
            contributed_routes::revisions::store,
        )
        .middleware(submit());
    route.post("/contributed-routes/{id}/withdraw", contributed_routes::withdraw);
    route.delete("/contributed-routes/{id}", contributed_routes::destroy);
    route.post("/route-reports", route_reports::store).middleware((
        LimitBody::bytes(16 << 10),
        Throttle::per_hour(20).bucket("route-reports"),
    ));
}
