//! The accounts simulated Mark can send a friend request to, DEV only: the users table's search, for the panel
//! to pick from. JSON, so that typing changes nothing else on the page.

use laravel::prelude::*;
use serde_json::{Value, json};

use super::{mark, users};

/// How many accounts a search lists.
const SHOWN: u64 = 8;

#[laravel::query]
pub struct Search {
    q: Option<String>,
}

/// `{"rows": [{id, username, name}]}`; nothing for an empty search, and never Mark himself.
pub async fn index(Query(search): Query<Search>) -> laravel::Result<Json<Value>> {
    let rows = users::find(search.q, mark::MARK, SHOWN).await?;

    Ok(Json(json!({ "rows": rows })))
}
