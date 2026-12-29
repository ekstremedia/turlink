//! What stands around the reset of a forgotten password: whether this site offers it, the guard of its
//! routes, and keeping the reset page's address out of the session.

use laravel::http::{HeaderValue, Next, Request, Response, middleware};

/// Keeps the reset page's address, which holds the token, out of the session: as `_previous.url` it would lie
/// readable in the `sessions` table for as long as the link works. `StartSession` remembers every page but an
/// XHR and a prefetch, after the handler has run, and can be told nothing else; so the request is marked as a
/// prefetch before it gets there. Global middleware: a route's own runs after the session has started.
#[middleware]
pub async fn unremembered_reset_page(mut request: Request, next: Next) -> Response {
    if request.path().contains("/reset-password/") {
        request
            .headers_mut()
            .insert("sec-purpose", HeaderValue::from_static("prefetch"));
    }

    next.run(request).await
}

/// Not on a production site whose mail goes to the log (the default until a mailer is set): the page would say
/// that a mail was sent while a working link lay in the log file. A developer's site offers it either way.
pub fn reset_by_email_offered() -> bool {
    let config = laravel::config();

    !(config.app.env.is_production() && config.mail.default.eq_ignore_ascii_case("log"))
}

/// Answers `404` on the reset's pages and forms while it is not offered.
#[middleware]
pub async fn while_reset_by_email_is_offered(request: Request, next: Next) -> laravel::Result<Response> {
    if !reset_by_email_offered() {
        laravel::abort!(404);
    }

    Ok(next.run(request).await)
}
