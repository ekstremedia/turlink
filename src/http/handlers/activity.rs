//! The activity list, under `/api` and `/account`. Both listing and acknowledging use the same current-rights check.
use laravel::db::{self, FromRow};
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::invalid;
use serde::Serialize;
use serde_json::json;

use crate::http::handlers::api::{no_content, private_json};
use crate::models::User;

/// The last event id on the previous page, exclusive.
#[laravel::query]
pub struct Page {
    before: Option<String>,
}

#[derive(FromRow, Serialize)]
struct Item {
    id: i64,
    kind: String,
    name: String,
    username: String,
    read: bool,
}

/// The latest twenty events still visible to this account, with a stable keyset cursor.
pub async fn index(Authenticated(user): Authenticated<User>, Query(page): Query<Page>) -> laravel::Result<Response> {
    let viewer = user.id;
    let before = match page.before {
        Some(id) => match id.parse::<i64>().ok().filter(|n| *n > 0) {
            Some(before) => before,
            None => invalid!("before" => "api.error.invalid"),
        },
        None => i64::MAX,
    };
    let mut items = db::query!(
        "SELECT id, kind, name, username, is_read AS read FROM activity_for({viewer}, {before})
         ORDER BY id DESC LIMIT 21"
    )
    .select_as::<Item>()
    .await?;
    let more = items.len() > 20;
    items.truncate(20);
    let next = items.last().filter(|_| more).map(|row| row.id);
    Ok(private_json(StatusCode::OK, json!({"items":items,"next":next})))
}

/// Duplicate acknowledgements are harmless. A retired or someone else's item looks absent.
pub async fn store(Authenticated(user): Authenticated<User>, Params(id): Params<i64>) -> laravel::Result<Response> {
    let viewer = user.id;
    db::query!(
        "WITH owner AS MATERIALIZED (SELECT id FROM users WHERE id = {viewer} FOR KEY SHARE),
         visible AS MATERIALIZED (
             SELECT a.id FROM owner JOIN social_activity a ON a.id = {id}
             WHERE EXISTS(SELECT 1 FROM activity_for(owner.id, 9223372036854775807, a.id))
             FOR KEY SHARE OF a
         ),
         marked AS (
           INSERT INTO activity_reads(recipient, activity) SELECT {viewer}, id FROM visible ON CONFLICT DO NOTHING
         ) SELECT id FROM visible"
    )
    .select_one_as::<i64>()
    .await?
    .or_abort(404)?;
    Ok(no_content())
}
