//! Simulated Mark's browser entering, held until its session is stored (`support::mark_browser`), DEV only.

use laravel::http::{Method, Next, Request, Response, middleware};

use crate::support::mark_browser::MarkLinks;

/// Holds a request that signs a browser in as Mark (`routes::mark`) until it is answered, session and all, so that
/// "Sign Mark out" waits for it. It is in the `web` group, outside the session's middleware: a route's own runs
/// before the session is stored.
#[middleware]
pub async fn hold_marks_entry(request: Request, next: Next) -> laravel::Result<Response> {
    if request.method() != Method::POST || !request.path().ends_with("/mark-browser") {
        return Ok(next.run(request).await);
    }
    let links = laravel::resolve::<MarkLinks>().await?;
    let _entering = links.entering().await;

    Ok(next.run(request).await)
}
