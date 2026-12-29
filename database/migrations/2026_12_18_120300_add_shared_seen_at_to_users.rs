//! When the account last called `POST trips/shared/seen` (`docs/app-api.md`, "Trips shared with me"): the
//! `shared_trips` badge counts what was shared after it, and `new` marks the same trips in the list. `NULL` is
//! "never": everything shared with the account is new.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("users", |table| {
            table.timestamp("shared_seen_at").precision(3).nullable();
        })
        .await
}
