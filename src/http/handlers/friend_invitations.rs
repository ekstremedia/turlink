//! Private invitation preview, submission and delivery status for the local mail demo.

use laravel::http::{Response, StatusCode, header};
use laravel::prelude::*;
use laravel::validation::invalid;

use crate::config::friend_mail::FriendMail;
use crate::http::handlers::api::private_json;
use crate::models::User;
use crate::support::Locale;
use crate::support::friend_mail::Invitation;

/// Render the exact localized subject, body and synthetic destination, with any recent delivery.
pub async fn show(
    Authenticated(user): Authenticated<User>,
    Params(language): Params<String>,
) -> laravel::Result<Response> {
    let locale = active_language(&language)?;
    Ok(private_json(
        StatusCode::OK,
        serde_json::to_value(Invitation::preview(user.id, locale).await?)?,
    ))
}

/// Queue the fixed invitation after a CSRF-protected, viewer-bound Send.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params(language): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    let locale = active_language(&language)?;
    if !request.headers().contains_key("x-expected-account") {
        laravel::abort!(412);
    }
    // The route takes only a language. Addresses, message content and URLs all come from the server.
    if request.uri().query().is_some() {
        invalid!("query" => "api.error.invalid");
    }
    // Multipart bodies store their parts separately, so content() cannot detect them.
    let multipart = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|header| header.to_str().ok())
        .is_some_and(|mime| mime.trim_start().to_ascii_lowercase().starts_with("multipart/"));
    if multipart || request.content().is_some_and(|body| !body.is_empty()) {
        invalid!("body" => "api.error.invalid");
    }
    Ok(private_json(
        StatusCode::ACCEPTED,
        serde_json::to_value(Invitation::enqueue(user.id, locale).await?)?,
    ))
}

fn active_language(language: &str) -> laravel::Result<Locale> {
    if !laravel::config().section::<FriendMail>().enabled() {
        laravel::abort!(404);
    }
    Locale::from_code(language).or_abort(404)
}
