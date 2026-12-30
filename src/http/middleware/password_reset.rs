//! What stands around the reset of a forgotten password: whether this site offers it, the guard of its
//! routes, and keeping the reset page's address out of the session.

use laravel::http::{HeaderValue, Next, Request, Response, middleware};

use crate::config::developer::is_deployed;

/// What a reset page's address holds before the token: where the page is, and where the links sent before it
/// moved still point (`support::moved`).
const RESET_PAGES: [&str; 2] = ["/nytt-passord/", "/reset-password/"];

/// Keeps the reset page's address, which holds the token, out of the session: as `_previous.url` it would lie
/// readable in the `sessions` table for as long as the link works. `StartSession` remembers every page but an
/// XHR and a prefetch, after the handler has run, and can be told nothing else; so the request is marked as a
/// prefetch before it gets there. Global middleware: a route's own runs after the session has started.
#[middleware]
pub async fn unremembered_reset_page(mut request: Request, next: Next) -> Response {
    if RESET_PAGES.iter().any(|page| request.path().contains(page)) {
        request
            .headers_mut()
            .insert("sec-purpose", HeaderValue::from_static("prefetch"));
    }

    next.run(request).await
}

/// On a deployed site, never offer to send a working reset link to the log.
pub fn reset_by_email_offered() -> bool {
    let config = laravel::config();

    !is_deployed(&config.app.env) || !config.mail.default.eq_ignore_ascii_case("log")
}

/// Answers `404` on the reset's pages and forms while it is not offered.
#[middleware]
pub async fn while_reset_by_email_is_offered(request: Request, next: Next) -> laravel::Result<Response> {
    if !reset_by_email_offered() {
        laravel::abort!(404);
    }

    Ok(next.run(request).await)
}
