//! One allowance for failed share lookups, including GPX files, status requests and live links.

use laravel::http::{Next, Request, Response, StatusCode, middleware};
use laravel::rate_limit::Limit;
use laravel_cache::rate_limit::Bucket;

/// How many unknown or expired codes one network can try across all public reads.
const DEAD_CODES: Limit = Limit::per_minute(60);

/// Reserve an attempt before looking up the code, so simultaneous requests cannot all spend the last one.
/// An open page can check a working link without spending a guess or clearing earlier failures.
#[middleware]
pub async fn count_dead_codes(request: Request, next: Next) -> laravel::Result<Response> {
    let key = format!("dead-codes:{}", request.ip_network());
    let (_, reservation) = Bucket::new(&key, DEAD_CODES).attempt().await??;
    let response = next.run(request).await;
    if response.status() != StatusCode::NOT_FOUND {
        reservation.give_back().await?;
    }

    Ok(response)
}
