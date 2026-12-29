//! Passkeys: the credentials an account can log in with instead of the password (`docs/passkeys.md`).
//!
//! One row per credential. `credential_id` is unique across the whole table, because a login by passkey
//! starts from that id alone (the unique index serves the lookup) and an id that two accounts held would
//! log in to either. `user_handle` is the opaque id the authenticator keeps for the account: the same on
//! every row of one account, never the account's own id. The stored `credential` is the public key and
//! the signature counter (the `webauthn-rs` `Passkey`); no private key ever reaches the server. The rows
//! go with the account (`ON DELETE CASCADE`).

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("passkeys", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.uuid("user_handle");
            table.binary("credential_id").unique();
            table.jsonb("credential");
            table.string("name").length(60);
            table.timestamp("last_used_at").nullable();
            table.timestamps();

            // The profile lists an account's passkeys, and a registration excludes them.
            table.index(["user_id"]);
        })
        .await
}
