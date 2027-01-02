//! How errors read under `/api` and `/account`: the apps and the web map get a text key, never a sentence,
//! and no cache keeps an answer. A page gets the error in the language of its address ([`page_in_its_language`]).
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
use laravel::inertia::Inertia;
use laravel::prelude::*;
use laravel::validation::InvalidInput;
use serde_json::{Value, json};

use crate::config::public_api::PublicApi;
use crate::http::middleware::languages_of;
use crate::http::problem::{PROBLEM_JSON, Problem};
use crate::support::Locale;
use crate::support::design::{CONTOUR_HEART, ICONS, UNAVAILABLE_CSS};
use crate::support::locale::text_key;

/// Rewrites a refusal of `/api` or `/account` into the contract's shape, and any error under `/v1/` on the
/// public API host into RFC 9457 `application/problem+json`. Any other response is returned as it is.
///
/// Under `/api` and `/account`, `401` and `429` get a text key as `message`, a `422` the first of its keys;
/// and every refusal, whatever its status, is `private, no-store`, as the successful answers of these mounts
/// are. (A `401` for a credential of a deleted account is keyed again, by `middleware::tell_deleted_accounts`,
/// which knows the database.) The route catalogue (`/api/routes/`) also keys its `413`.
pub fn api_error_keys(response: Response, error: &laravel::Error, request: &Request) -> Response {
    if request.path().starts_with("/v1/") && laravel::config().section::<PublicApi>().matches_host(&request.host()) {
        return public_api_problem(response);
    }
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

/// Converts framework-generated errors on `/v1/*` (such as `404`, `405`, `429`, `500`) into RFC 9457
/// `application/problem+json`, keeping status and headers such as `Retry-After` and `Allow`.
fn public_api_problem(response: Response) -> Response {
    if response
        .headers()
        .get(CONTENT_TYPE)
        .is_some_and(|ct| ct.as_bytes().starts_with(PROBLEM_JSON.as_bytes()))
    {
        return response;
    }
    let problem = match response.status() {
        StatusCode::NOT_FOUND => Problem::not_found("The requested endpoint or route was not found."),
        StatusCode::METHOD_NOT_ALLOWED => Problem::method_not_allowed(),
        StatusCode::TOO_MANY_REQUESTS => Problem::too_many_requests(),
        StatusCode::SERVICE_UNAVAILABLE => Problem::unavailable(),
        status => Problem::new(
            "error",
            status,
            status.canonical_reason().unwrap_or("Error"),
            "The request could not be completed.",
        ),
    };
    let mut out = problem.into_response();
    keep_headers(&response, &mut out);
    out.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    out
}

/// An error page in the language of the address, for a request that failed before the pages' own middleware ran: a form
/// sent too late (`403`), an address that only takes a form (`405`) or a session that cannot be read (`500`). The
/// framework's page for them is in English. Every other error has the Inertia page `Error`, which looks the same.
pub fn page_in_its_language(response: Response, _error: &laravel::Error, request: &Request) -> Response {
    let status = response.status();
    let is_page = response
        .headers()
        .get(CONTENT_TYPE)
        .is_some_and(|kind| kind.as_bytes().starts_with(b"text/html"));
    // With debugging on, a developer needs the framework's page for a fault of ours.
    let for_a_developer = status.is_server_error() && laravel::config().app.debug;
    if !is_page || for_a_developer || request.extension::<Inertia>().is_some() {
        return response;
    }

    let locale = Locale::of_path(request.path());
    // A form sent too late is a `403` to the framework. To the person it is not about what they may see.
    let late = response.headers().contains_key("x-csrf-error");
    let key = format!("error.{}", if late { 419 } else { status.as_u16() });
    let text = match locale.t(&key) {
        unknown if unknown == key => locale.t("error.generic"),
        text => text,
    };
    // The first sentence, as the Inertia page's title (`app.html`, `Error.vue`).
    let title = text.split('.').next().unwrap_or(text);
    let drawn = view(
        "shared_trip",
        data! {
            locale => locale.code(),
            t => locale.messages(&["nav.home", "nav.theme_", "common."]),
            languages => languages_of(request.path(), locale),
            css => UNAVAILABLE_CSS.as_str(),
            contours => CONTOUR_HEART,
            icons => &*ICONS,
            home_href => locale.path("/"),
            failed => json!({ "status": status.as_u16(), "text": text, "title": format!("{title} · TurLink") }),
        },
    )
    .render();
    // A fault in this page must not hide the one it is about.
    let Ok(html) = drawn else {
        return response;
    };
    let mut page = html.into_response().with_status(status);
    keep_headers(&response, &mut page);

    page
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
    keep_headers(&response, &mut with_body);

    with_body
}

/// Gives `to` every header of `from` but the length and the type of its body.
fn keep_headers(from: &Response, to: &mut Response) {
    for (name, value) in from.headers() {
        if name != CONTENT_LENGTH && name != CONTENT_TYPE {
            to.headers_mut().append(name.clone(), value.clone());
        }
    }
}

/// `Cache-Control: private, no-store`, the one value every answer of these mounts has. It replaces what the
/// framework may have put there, and keeps nothing: a refusal can carry the account's own words back.
fn private_no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));

    response
}
