//! For an answer that a cache keeps for everyone, on a route that counts requests: the count is the one who
//! asked first's, and the next reader is someone else.

use laravel::http::{Next, Request, Response, StatusCode, middleware};

/// Takes the throttle's `X-RateLimit-*` headers off a `200` and a `304`. A refusal is left as it is, so a `429`
/// keeps its `Retry-After`. Stands before the throttle among a route's middleware, so that it runs outside it.
#[middleware]
pub async fn drop_the_count(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    if response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED {
        let headers = response.headers_mut();
        headers.remove("x-ratelimit-limit");
        headers.remove("x-ratelimit-remaining");
    }

    response
}
