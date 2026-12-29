//! Trips friends shared with the account (`docs/app-api.md`, "Trips shared with me"): the list, newest share
//! first, a page at a time (or, for the web, one page with the unseen first). Every number in the list is the cut's
//! (`models::shared_with`); the call that clears the badge is `shared_trips_seen`.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::InvalidInput;
use serde_json::json;

use crate::http::handlers::api::{is_on, limit, private_json, server_time};
use crate::models::{SharedCursor, User, shared_with};

/// How many trips the list holds when the request says nothing, and the most it may ask for.
const DEFAULT_LIMIT: u64 = 50;
const MAX_LIMIT: u64 = 100;

/// The query of `GET trips/shared`, read as text so that a bad value is a `422` with a key.
#[laravel::query]
pub struct SharedQuery {
    limit: Option<String>,
    cursor: Option<String>,
}

/// What `/account` alone reads besides: the web finder shows one page, and an unseen trip has to be on it.
#[laravel::query]
pub struct WebQuery {
    unseen_first: Option<String>,
}

/// `GET trips/shared`: a page of what friends shared, newest share first, and `next_cursor` while there is more.
/// On `/account`, `unseen_first=1` answers one page with the unseen ahead of the rest.
pub async fn index(
    Authenticated(user): Authenticated<User>,
    Query(query): Query<SharedQuery>,
    request: Request,
) -> laravel::Result<Response> {
    let mut errors = InvalidInput::new();
    let limit = limit(query.limit.as_deref(), DEFAULT_LIMIT, MAX_LIMIT, &mut errors);
    let after = match query.cursor.as_deref().map(SharedCursor::parse) {
        None => None,
        Some(Some(cursor)) => Some(cursor),
        Some(None) => {
            errors.add("cursor", "api.error.invalid");
            None
        }
    };
    // `/api` does not read the parameter at all, and so ignores it as it does any it does not know.
    let web = request.path().starts_with("/account/");
    let order = if web {
        request.query::<WebQuery>().await?.unseen_first
    } else {
        None
    };
    let unseen_first = is_on(order.as_deref());
    if order.is_some() && !unseen_first {
        errors.add("unseen_first", "api.error.invalid");
    } else if unseen_first && query.cursor.is_some() {
        errors.add("cursor", "api.error.invalid");
    }
    if !errors.is_empty() {
        return Err(errors.into());
    }

    // Acknowledging this list must not consume a grant made while the response was in flight.
    let receipt = web.then(|| laravel::now().timestamp());
    let page = shared_with(user.id, receipt, limit, after, unseen_first).await?;
    let mut body = json!({ "trips": page.trips, "server_time": server_time() });
    if receipt.is_some() {
        body["seen_through"] = json!(page.through_at.map(|t| t.as_microsecond()));
        let now = laravel::now().timestamp().as_millisecond();
        for item in &page.trips {
            if let Some(end) = item.expires_at {
                body["expires_in_ms"][&item.summary.uuid] = json!((end.as_millisecond() - now).max(0));
            }
        }
    }
    if let Some(next_cursor) = page.next_cursor {
        body["next_cursor"] = json!(next_cursor);
    }

    let response = private_json(StatusCode::OK, body);
    Ok(match page.shared_revision {
        Some(revision) => response.with_header("X-Shared-Revision", revision),
        None => response,
    })
}
