//! A route whose body is JSON or nothing: a search of the route catalogue (`docs/app-api.md`, "The route
//! catalogue").
//!
//! The framework reads a body before a handler that takes the request runs, reads a form as well as JSON, and
//! answers a body it cannot read with an English sentence. This answers both with the contract's `422`, and reads
//! no form at all, so that another site's page cannot post one here.

use laravel::http::{Next, Request, Response, StatusCode, middleware};
use laravel::validation::InvalidInput;

/// Lets in a request that says it carries JSON and does. A body over the route's limit keeps its `413`.
#[middleware]
pub async fn json_body_only(mut request: Request, next: Next) -> laravel::Result<Response> {
    if !says_json(&request) {
        return Err(unreadable().into());
    }
    if let Err(error) = request.load_input().await {
        return Err(match error.status() {
            StatusCode::BAD_REQUEST => unreadable().into(),
            _ => error,
        });
    }

    Ok(next.run(request).await)
}

fn says_json(request: &Request) -> bool {
    request
        .header("content-type")
        .and_then(|kind| kind.split(';').next())
        .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/json"))
}

fn unreadable() -> InvalidInput {
    let mut errors = InvalidInput::new();
    errors.add("body", "api.error.invalid");

    errors
}
