//! The owner's account library, publication requests and reports, on both authenticated mounts.
use laravel::http::middleware::{LimitBody, Throttle};
use laravel::prelude::*;

use crate::http::handlers::api::{
    community_routes::in_review, contributed_routes, report_photos, route_photos, route_plans, route_reports,
};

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
    let photos = "/route-photos/for/{kind}/{id}";
    route.get(photos, route_photos::index);
    // Beyond the picture there is room for a description of 300 letters, which can be escaped in JSON.
    route.post(photos, route_photos::store).middleware((
        LimitBody::bytes((16 << 20) + 5120),
        Throttle::per_hour(60).bucket("photo-uploads"),
    ));
    route.get("/route-photos/{id}/{size}", route_photos::show);
    route
        .put("/route-photos/{id}", route_photos::update)
        .middleware(LimitBody::bytes(5120));
    route.delete("/route-photos/{id}", route_photos::destroy);
    route.get("/route-plans", route_plans::index);
    route.get("/route-plans/{id}", route_plans::show);
    route.post("/route-plans", route_plans::store).middleware(edit());
    route.put("/route-plans/{id}", route_plans::update).middleware(edit());
    route.delete("/route-plans/{id}", route_plans::destroy);
    route.get("/routes-in-review", in_review::index);
    route.get("/routes-in-review/{id}", in_review::show);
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
    let suggestion = "/contributed-routes/{id}/suggestions/{suggestion}";
    route.get(suggestion, contributed_routes::suggestions::show);
    route
        .put(suggestion, contributed_routes::suggestions::update)
        .middleware(submit());
    route.post(
        &format!("{suggestion}/withdraw"),
        contributed_routes::suggestions::withdraw,
    );
    route.post("/contributed-routes/{id}/withdraw", contributed_routes::withdraw);
    route.delete("/contributed-routes/{id}", contributed_routes::destroy);
    route.post("/route-reports/photos", report_photos::store).middleware((
        LimitBody::bytes((16 << 20) + 1024),
        Throttle::per_hour(60).bucket("photo-uploads"),
    ));
    route.post("/route-reports", route_reports::store).middleware((
        LimitBody::bytes(16 << 10),
        Throttle::per_hour(20).bucket("route-reports"),
    ));
}
