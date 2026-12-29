//! A batch number carries no identity, so which route of the baseline a route with a name under one is compared with
//! is found by its ground (`docs/route-catalogue.md`, "Identities"), ties and all. A correction goes to that route,
//! and the person who looks at it is told by the same: **the pairing is kept as staging made it**, so that nothing
//! works it out a second time.
//!
//! `compared_identity_id` is the identity of that route. `NULL` for every other route, and for one that none is
//! compared with.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE route_groups ADD COLUMN compared_identity_id bigint")
        .statement()
        .await?;

    Ok(())
}
