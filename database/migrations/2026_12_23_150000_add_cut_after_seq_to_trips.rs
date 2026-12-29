//! Where a trip's end was cut (`docs/app-api.md`, "Cut the ends off a trip"): the highest `seq` it may hold.
//!
//! A cut of the end deletes points, but the device may still hold, or re-send, points after them. This number is
//! what an upload is held against, so that they never come back. `NULL` is "the end was never cut", which every
//! trip there is says already: adding the column rewrites no row. A cut of the start needs no column, because a
//! number below `next_seq` is ignored anyway.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("trips", |table| {
            table.integer("cut_after_seq").nullable();
        })
        .await
}
