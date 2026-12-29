//! The one count of share codes that read nothing, for the routes of `/api/shared/{code}` that say whether a code
//! reads (`docs/app-api.md`, "Whether a code still reads").

use laravel::http::{Next, Request, Response, StatusCode, middleware};
use laravel::rate_limit::{self, Limit};

/// How many dead codes one address may try, on all the routes that carry the middleware together: what
/// `GET shared/{code}` alone has always allowed.
const DEAD_CODES: Limit = Limit::per_minute(60);

/// Counts the `404`s of a code, and refuses with a `429` once they are used up. The status is asked by every open
/// page and so has a generous limit of its own; without this a guesser would have that limit on top of the read's.
/// A live code is refused too by then, unread: were it answered, the refusal would say which codes are dead. Codes
/// tried at the same moment can pass the check together, but each is counted, and the wait grows by as much.
#[middleware]
pub async fn count_dead_codes(request: Request, next: Next) -> laravel::Result<Response> {
    let key = format!("dead-codes:{}", request.ip_network());
    rate_limit::check(&key, DEAD_CODES).await??;
    let response = next.run(request).await;
    if response.status() == StatusCode::NOT_FOUND {
        rate_limit::hit(&key, DEAD_CODES).await?;
    }

    Ok(response)
}
