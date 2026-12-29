//! Tells a device that its account has been deleted, and not merely logged out (`docs/app-api.md`,
//! "Delete the account (app only)").
//!
//! A refused credential gets the plain `401 api.error.unauthenticated` unless it is one of those
//! `DeletedCredential` kept for 90 days: then the answer is `401 api.error.account_deleted`. A device that
//! gets that key removes everything it holds for the account; a device that gets the plain one keeps its
//! data locked and asks for a sign-in.

use laravel::http::{Next, Request, Response, StatusCode, middleware};

use crate::http::errors::keyed;
use crate::http::middleware::browser::Held;
use crate::models::DeletedCredential;
use crate::support::locale::text_key;

/// Wraps the guard of `/api` and of `/account`: it takes no part in the request, and looks a credential up
/// only when the guard has answered `401`, so a signed-in request costs nothing. The guard's answer has been
/// keyed by then (`http::errors`), so this one keys it again.
#[middleware]
pub async fn tell_deleted_accounts(request: Request, next: Next) -> laravel::Result<Response> {
    let credential = credential_of(&request);
    let response = next.run(request).await;

    if response.status() == StatusCode::UNAUTHORIZED
        && let Some(credential) = credential
        && DeletedCredential::knows(&credential).await?
    {
        return Ok(keyed(response, text_key("api.error.account_deleted")));
    }

    Ok(response)
}

/// The one credential a request presents: an app's bearer token under `/api`, the token of the browser's cookie
/// under `/account`.
///
/// A page that says which account it holds data for (`X-Expected-Account`, or `X-Deletion-Owner` on the first
/// read, which must still let a new viewer sign in) is only told about that account: the cookie says whose it
/// is, and another account's deletion must never make the page erase this one's data.
fn credential_of(request: &Request) -> Option<String> {
    if !request.path().starts_with("/account/") {
        return request.bearer_token().map(str::to_owned);
    }

    let held = Held::of(request)?;
    let mut expected = request
        .headers()
        .get_all("x-expected-account")
        .iter()
        .chain(request.headers().get_all("x-deletion-owner").iter());
    if let Some(header) = expected.next()
        && (header.as_bytes() != held.id.to_string().as_bytes() || expected.next().is_some())
    {
        return None;
    }

    Some(held.token)
}
