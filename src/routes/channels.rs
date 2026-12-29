//! The session chooses the private scope. Reverb signs only that scope and the supplied socket ID.

use laravel::broadcast::Channels;
use laravel::prelude::*;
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
