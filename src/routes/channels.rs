//! The session chooses the private scope. Reverb signs only that scope and the supplied socket ID. A page can also listen
//! to the public route it shows.

use laravel::broadcast::Channels;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::json;

use crate::config::updates::broker;
use crate::http::handlers::api::{no_content, private_json};
use crate::http::middleware::keep_private;
use crate::models::User;
use crate::support::updates::scope;

/// Both endpoints inherit the account guard, CSRF, viewer precondition and account throttle.
pub fn routes(route: &mut Router) {
    let mut channels = Channels::default();
    channels.private("updates.{scope}", authorize);
    channels.private("routes.{route}", authorize_route);
    route.get("/updates", show);
    route.post("/updates/auth", channels).middleware(keep_private);
}

async fn show(user: Authenticated<User>, session: Session) -> Response {
    if broker().is_none() {
        return no_content();
    }
    let scope = scope(user.id as i64, &session.id());
    private_json(StatusCode::OK, json!({"channel": format!("private-updates.{scope}")}))
}

async fn authorize(Params(requested): Params<String>, user: Authenticated<User>, session: Session) -> bool {
    broker().is_some() && requested == scope(user.id as i64, &session.id())
}

/// Open to every account: the channel only says that something about the route was decided (`jobs::RouteDecided`), and
/// what a page then reads is checked as always.
async fn authorize_route(Params(route): Params<String>, _user: Authenticated<User>) -> bool {
    broker().is_some() && route.parse::<Uuid>().is_ok_and(|id| id.to_string() == route)
}
