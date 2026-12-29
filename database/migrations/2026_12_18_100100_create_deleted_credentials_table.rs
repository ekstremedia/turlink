//! What a deleted account leaves behind so that its other devices learn it is gone (`docs/app-api.md`,
//! "Delete the account"): the SHA-256 of each bearer token and of each session id it had, and the
//! moment of the delete.
//!
//! A token that simply stopped working looks like one a logout revoked, and the device would keep the
//! person's trips locked in its store; with this row the guard answers `401 api.error.account_deleted`
//! and the device removes everything it holds for the account. Hashes only, never an address or a name:
//! the row says nothing about who the account was. A row is read for 90 days (`DeletedCredential::WINDOW`);
//! the unique index is the lookup of every refused request that carries a credential, and the index on
//! `deleted_at` serves the removal of the old rows.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("deleted_credentials", |table| {
            table.id();
            table.string("credential_hash").length(64).unique();
            table.timestamp("deleted_at").index();
        })
        .await
}
