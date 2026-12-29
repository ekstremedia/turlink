//! Prove which viewer a deleted session belonged to without keeping the account id. Existing rows remain anonymous.

use laravel::db::Transaction;

/// Only newly deleted database sessions can supply this evidence.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("deleted_credentials", |table| {
            table.string("owner_proof").length(64).nullable();
        })
        .await
}
