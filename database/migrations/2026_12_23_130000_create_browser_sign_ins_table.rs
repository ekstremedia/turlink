//! Browser sign-ins: one row for each browser that is signed in, so that one can be ended without the others
//! (`src/models/browser_sign_in.rs`). It takes the place of the framework's remember cookie, which held one token
//! for the whole account.
//!
//! The browser's token is never stored, only its SHA-256 as 64 hex characters (`token_hash`): a copy of the table
//! does not log anyone in. A table of its own beside `api_tokens`, so that a browser's cookie can never pass as a
//! bearer token. It only adds, so the release before keeps working while a deploy runs and after a rollback. That
//! release ends no row, though: after a rollback the table is emptied before this one starts again, or browsers
//! signed out meanwhile come back (README.md, "Administration"). The rows go with the account (`ON DELETE
//! CASCADE`).

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("browser_sign_ins", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.string("token_hash").length(64).unique();
            // The two words of the browser's name ("Firefox", "Windows"); never its user agent or an address.
            table.string("browser").length(20).nullable();
            table.string("system").length(20).nullable();
            table.timestamp("last_used_at");
            // Required, as the model reads them.
            table.timestamp("created_at");
            table.timestamp("updated_at");

            // The list and the account's delete find an account's rows by this.
            table.index(["user_id"]);
            // The hourly prune of rows nobody has used for 400 days.
            table.index(["last_used_at"]);
        })
        .await
}
