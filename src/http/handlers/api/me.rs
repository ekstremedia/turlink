//! The account the token (or the site's session) belongs to: read it, edit it, delete it.
//!
//! `show` and `update` are mounted under `/api` and under `/account` (`routes::api`, `routes::web`) and
//! only the web map gets a hint to show its admin link. Only the app uses `destroy`.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use serde_json::json;

use crate::http::handlers::api::{is_on, no_content, private_json, server_time};
use crate::http::handlers::profile::{DeleteProfile, UpdateProfile};
use crate::models::{Badges, User};
use crate::support::Locale;

/// The account, its settings and its badges: the answer of `GET me` and of `PATCH me`.
pub async fn show(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Response> {
    let web = request.path().starts_with("/account/");
    let badges = user.badges(web && is_on(request.header("x-shared-revision"))).await?;
    let mut body = account(&user, &badges);
    if web && user.is_admin {
        body["admin"] = json!(true);
        body["badges"]["pending_reviews"] = json!(crate::http::handlers::admin::reviews::pending().await?);
    }
    let response = private_json(StatusCode::OK, body);
    Ok(match badges.shared_revision {
        Some(revision) => response.with_header("X-Shared-Revision", revision),
        None => response,
    })
}

/// Edits the profile and the settings: only what the request sends changes, by the rules of the site's
/// `PUT /profile` (`profile::UpdateProfile`). Answers what `GET me` would.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<UpdateProfile>,
) -> laravel::Result<Response> {
    let user = form.save(user, Locale::Nb).await?;

    Ok(private_json(StatusCode::OK, account(&user, &user.badges(false).await?)))
}

/// Deletes the account, after the password was checked, and ends every token and session it had. Its
/// other devices are told by the next request they make (`DeletedCredential`).
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<DeleteProfile>,
) -> laravel::Result<Response> {
    user.erase_with_routes(form.remove_routes.unwrap_or(false)).await?;

    Ok(no_content())
}

/// The answer of `GET me`: `user` is exactly the user a login answers with.
fn account(user: &User, badges: &Badges) -> serde_json::Value {
    json!({
        "user": user.for_app(),
        "settings": user.all_settings(),
        "badges": badges,
        "server_time": server_time(),
    })
}
