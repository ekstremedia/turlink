//! Who may reach the account pages: the login and register pages are for guests, the profile
//! for the person it belongs to. Both send the other kind of visitor on within the language of
//! the address.
//!
//! The framework has `RedirectIfAuthenticated` and `Authenticate` for this, but they send
//! everybody to the one handler marked `#[laravel::auth::page(..)]`, and TurLink has a login page
//! and a profile per language (`/logg-inn`, `/en/logg-inn`, ...): a visitor at `/en/profil` must land
//! on `/en/logg-inn`, not on the Bokmål page.

use laravel::auth::Auth;
use laravel::http::header::{self, HeaderValue};
use laravel::http::{Next, Request, Response, StatusCode, middleware};
use laravel::inertia;
use laravel::prelude::*;

use crate::config::updates::broker;
use crate::http::handlers::{profile, sessions};
use crate::http::middleware::browser;
use crate::models::User;
use crate::support::Locale;
use crate::support::updates::scope;

/// Lets guests through, and sends a visitor who is already logged in to their profile.
#[middleware]
pub async fn guests_only(auth: Auth<User>, request: Request, next: Next, locale: Locale) -> laravel::Result<Response> {
    if auth.check().await? {
        return Ok(Redirect::to(locale.path(profile::PATH)).into_response());
    }

    Ok(next.run(request).await)
}

/// Lets a logged-in visitor through, and sends a guest to the login page. A client that asked
/// for JSON gets a 401 instead: it cannot do anything with a login form.
#[middleware]
pub async fn account_only(auth: Auth<User>, request: Request, next: Next, locale: Locale) -> laravel::Result<Response> {
    if auth.check().await? {
        return Ok(next.run(request).await);
    }

    if request.expects_json() {
        laravel::abort!(401);
    }

    Ok(to_login(&request, locale)?.into_response())
}

/// Sends a guest to the login page. Someone whose sign-in has ended since the last visit, here or from another device,
/// is told so there: their browser still has the cookie of it, which this answer takes away (`middleware::browser`).
pub(super) fn to_login(request: &Request, locale: Locale) -> laravel::Result<Redirect> {
    if request.cookie(browser::COOKIE).is_some() {
        inertia::flash("notice", "account.login.ended")?;
    }

    Ok(Redirect::to(locale.path(sessions::PATH)))
}

/// Makes every request to `/account` ask for JSON, whatever its `Accept` says (`fetch` sends `*/*`, a browser
/// `text/html`). The framework answers a refused form with a redirect back unless the request "expects JSON",
/// and `/account` is in the `web` group, not `api`, so it would redirect a refused `PATCH me` to `/`
/// (`docs/app-api.md`: "`/account` answers JSON, never a redirect"). Global, so that a path that matches no
/// route answers a JSON `404` and not the site's error page; it takes no part otherwise.
#[middleware]
pub async fn account_speaks_json(request: Request, next: Next) -> laravel::Result<Response> {
    let path = request.path();
    if path != "/account" && !path.starts_with("/account/") {
        return Ok(next.run(request).await);
    }

    // The request's headers are not open to change, so it goes out and back in as the `http` request it
    // wraps (what `into_http` is for): its input and its extensions come along.
    let mut request = request.into_http();
    request
        .headers_mut()
        .insert(header::ACCEPT, HeaderValue::from_static("application/json"));

    Ok(next.run(Request::from_http(request)).await)
}

/// The guard of `/account`, the JSON the site's own pages ask for (`docs/app-api.md`, "Two mounts, one set of
/// handlers"): the session, and **never a redirect**. A guest is a `401` whatever `Accept` says; `http::errors` turns it
/// into the key `api.error.unauthenticated`.
#[middleware]
pub async fn account_session(auth: Auth<User>, request: Request, next: Next) -> laravel::Result<Response> {
    let Some(user) = auth.user().await? else {
        laravel::abort!(401);
    };

    // A different tab may replace the cookie before this tab hears about the login.
    let mut expected = request.headers().get_all("x-expected-account").iter();
    if let Some(id) = expected.next()
        && (expected.next().is_some() || id.as_bytes() != user.id.to_string().as_bytes())
    {
        // A relationship 412 asks for a list read. A session 412 must retire all private content immediately.
        let mut response = Response::new((StatusCode::PRECONDITION_FAILED, Json(serde_json::json!({}))));
        response
            .headers_mut()
            .insert("x-account-mismatch", HeaderValue::from_static("1"));
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        return Ok(response);
    }

    // The browser's cookie can restore the same owner under a new session during any account request.
    let scope = if broker().is_some() {
        Some(scope(user.id as i64, &request.session()?.id()))
    } else {
        None
    };
    // An authenticated validation or rate-limit refusal can set the renewed cookie too.
    let ordinary = request.path() != "/account/updates/auth";
    let mut response = next.run(request).await;
    if let Some(scope) = scope
        && (response.status().is_success()
            || (ordinary
                && (response.status().is_client_error() || response.status().is_server_error())
                && response.status() != StatusCode::UNAUTHORIZED))
    {
        response
            .headers_mut()
            .insert("x-update-scope", HeaderValue::from_str(&scope[40..])?);
    }
    Ok(response)
}
