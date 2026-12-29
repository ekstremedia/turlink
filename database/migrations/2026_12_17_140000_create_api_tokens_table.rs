//! API tokens: what a mobile app holds after it logged in (`docs/passkeys.md`, decision 17).
//!
//! The token itself is never stored, only its SHA-256 as 64 hex characters (`token_hash`): a copy of
//! the table does not log anyone in. The hash is unique, and that index is the lookup of every request
//! that carries a bearer token. The rows go with the account (`ON DELETE CASCADE`); removing a passkey
//! leaves them alone.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("api_tokens", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.string("token_hash").length(64).unique();
            // What the app called the device ("Pixel 9"), if it said.
            table.string("name").length(60).nullable();
            table.timestamp("last_used_at").nullable();
            table.timestamps();

            // Deleting an account finds its tokens by this.
            table.index(["user_id"]);
        })
        .await
}
