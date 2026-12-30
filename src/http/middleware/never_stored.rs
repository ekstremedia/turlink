//! The headers of an answer that must never be kept or indexed: the page of a share code (`/t/{code}`), whether the
//! code still reads (`/api/shared/{code}/status`) and the owner's page of a trip (`/turer/{uuid}`).

use laravel::http::{Next, Request, Response, middleware};

/// Marks every answer of the route `private, no-store` and `noindex`, whatever its status: a withdrawn share must
/// die at once, and a code is never indexed. `no-referrer` keeps the code or the trip's id, which is in the address,
/// out of the `Referer` of everything the page asks for (the satellite tiles' host, the site's own logs). It is
/// middleware, outside the route's throttle, so that the throttle's `429` carries the headers too; a handler cannot
/// set them on an answer it never makes.
#[middleware]
pub async fn keep_private(request: Request, next: Next) -> Response {
    next.run(request)
        .await
        .with_header("cache-control", "private, no-store")
        .with_header("x-robots-tag", "noindex")
        .with_header("referrer-policy", "no-referrer")
}
