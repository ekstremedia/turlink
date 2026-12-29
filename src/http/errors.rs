//! How errors read under `/api` and `/account`: the apps and the web map get a text key, never a sentence,
//! and no cache keeps an answer.
//!
//! The framework answers a request with no (or a revoked) token or session with
//! `401 {"message": "Unauthenticated."}` and an exhausted `Throttle` with `429 {"message": "Too Many Attempts."}`:
//! English for a person, which an app in four languages must not show. Every other refusal of these mounts is
//! already a key (`invalid!` on the field it belongs to), so these two are rewritten to match, and so is the
//! `message` of a `422`, which the framework writes as "the first message (and 3 more errors)"
//! (`docs/app-api.md`, "Refusals"). The status and every header stay, `Retry-After` and the
//! rate-limit headers included.

use laravel::http::header::{CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, HeaderValue};
use laravel::http::{Request, Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::InvalidInput;
use serde_json::{Value, json};

use crate::support::locale::text_key;

/// Rewrites a refusal of `/api` or `/account` into the contract's shape; any other response is returned as it
/// is. `401` and `429` get a text key as `message`, a `422` the first of its keys; and every refusal, whatever
/// its status, is `private, no-store`, as the successful answers of these mounts are. (A `401` for a credential
/// of a deleted account is keyed again, by `middleware::tell_deleted_accounts`, which knows the database.)
///
/// The route catalogue (`/api/routes/`) also keys its `413`: a client of it shows every refusal.
pub fn api_error_keys(response: Response, error: &laravel::Error, request: &Request) -> Response {
    if !(request.path().starts_with("/api/") || request.path().starts_with("/account/")) {
        return response;
    }
    let response = match response.status() {
        StatusCode::UNAUTHORIZED => keyed(response, text_key("api.error.unauthenticated")),
        StatusCode::TOO_MANY_REQUESTS => keyed(response, text_key("account.error.throttled")),
        StatusCode::UNPROCESSABLE_ENTITY => first_key_as_message(response, error),
        StatusCode::PAYLOAD_TOO_LARGE if request.path().starts_with("/api/routes/") => {
            keyed(response, text_key("api.error.too_large"))
        }
        _ => response,
    };

    private_no_store(response)
}

/// `response` with the body `{ "message": key }`: the status and every header stay.
pub fn keyed(response: Response, key: &'static str) -> Response {
    with_body(response, json!({ "message": key }))
}

/// A `422` whose `message` is the first key of its `errors`, as `{ "message": "account.error.name_required",
/// "errors": { "name": ["account.error.name_required"], "email": [...] } }`. The framework's own `message`
/// counts the others ("… (and 1 more error)"), which no app can show; the `errors` are as they were.
fn first_key_as_message(response: Response, error: &laravel::Error) -> Response {
    let Some(invalid) = error.downcast_ref::<InvalidInput>() else {
        return response;
    };
    let Ok(errors) = serde_json::to_value(invalid) else {
        return response;
    };
    let first = errors
        .as_object()
        .and_then(|fields| fields.values().next())
        .and_then(|messages| messages.get(0))
        .and_then(Value::as_str);
    let Some(first) = first else {
        return response;
    };

    with_body(response, json!({ "message": first, "errors": errors }))
}

/// `response` with `body` as its JSON: the status and every header but the length and the type stay.
fn with_body(response: Response, body: Value) -> Response {
    let mut with_body = Response::new((response.status(), Json(body)));
    for (name, value) in response.headers() {
        if name != CONTENT_LENGTH && name != CONTENT_TYPE {
            with_body.headers_mut().append(name.clone(), value.clone());
        }
    }

    with_body
}

/// `Cache-Control: private, no-store`, the one value every answer of these mounts has. It replaces what the
/// framework may have put there, and keeps nothing: a refusal can carry the account's own words back.
fn private_no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));

    response
}
