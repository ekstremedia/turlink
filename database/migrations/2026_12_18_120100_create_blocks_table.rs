//! Blocks (`docs/app-api.md`, "Blocks"): an account that does not want another to ask it, or to read anything of
//! it as a friend. A block is one way, and silent to the blocked account.
//!
//! The unique pair is the lookup of every "has this account blocked that one?" (a request, a friend read) and
//! makes a repeated block the same row; the index on `blocked_id` serves the opposite question ("who blocked
//! me?"), asked of every friend read, and the cascade when an account is deleted. A block is not "undone" by
//! ending a friendship and does not come back with one: it is a row, removed only by unblocking.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("blocks", |table| {
            table.id();
            table.foreign_id("blocker_id").references("users").cascade_on_delete();
            table.foreign_id("blocked_id").references("users").cascade_on_delete();
            table.timestamp("created_at").precision(3);

            table.unique(["blocker_id", "blocked_id"]);
            table.index(["blocked_id"]);
        })
        .await?;

    tx.query("ALTER TABLE blocks ADD CONSTRAINT blocks_not_oneself CHECK (blocker_id <> blocked_id)")
        .statement()
        .await?;

    Ok(())
}
