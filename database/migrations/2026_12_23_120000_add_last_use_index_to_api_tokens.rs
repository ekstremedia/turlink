//! The index of the hourly prune of app tokens nobody has used for 400 days (`ApiToken::prune_unused`): a
//! token's age is counted from its last use, or from its making when it has never been used. Without it the
//! prune reads the whole table. A plain `CREATE INDEX`, which holds writes to `api_tokens` while it builds:
//! accepted at today's size.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("CREATE INDEX api_tokens_last_use ON api_tokens ((COALESCE(last_used_at, created_at)))")
        .statement()
        .await?;

    Ok(())
}
