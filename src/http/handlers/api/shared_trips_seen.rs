//! `POST trips/shared/seen` (`docs/app-api.md`, "Trips shared with me"): the account has looked at the list, so
//! what was shared until now is no longer `new` and the badge clears.

use laravel::http::Response;
use laravel::prelude::*;

use crate::http::handlers::api::no_content;
use crate::models::{User, mark_seen, mark_seen_through};

/// `POST trips/shared/seen`. The trips of the list are untouched: only the badge and `new` change.
pub async fn store(Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    mark_seen(user.id).await?;

    Ok(no_content())
}

/// Older browsers retain the unbounded acknowledgement. A new finder sends its list snapshot.
pub async fn acknowledge(user: Authenticated<User>, request: Request) -> laravel::Result<Response> {
    let Some(value) = request.headers().get("x-seen-through") else {
        return store(user).await;
    };
    let through = value
        .to_str()
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .and_then(|v| laravel::time::Timestamp::from_microsecond(v).ok())
        .or_abort(422)?;
    mark_seen_through(user.0.id, through).await?;
    Ok(no_content())
}
