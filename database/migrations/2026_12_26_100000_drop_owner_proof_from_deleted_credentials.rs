//! `owner_proof` was how a deleted browser session was recognised before each browser got a row of its own. Nothing has
//! written or read it since.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("deleted_credentials", |table| {
            table.drop_column("owner_proof");
        })
        .await
}
