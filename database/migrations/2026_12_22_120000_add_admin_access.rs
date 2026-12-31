//! The administrators' area (`/admin`): who may enter it, whether an account is banned, and the log of
//! what an administrator changed.
//!
//! `is_admin` is set only by `admin:grant` on the server. `banned_at` and `ban_note` are written by the
//! ban (`User::ban`). `admin_actions` has no foreign keys on purpose: a row must outlive both the account it
//! is about (that is what a delete leaves behind) and the administrator who made it. It holds no value a person typed, only ids, a word and field names (`models::AdminAction`).
//!
//! `passkeys.opens_admin` starts false for every existing row. A passkey can gain it at web registration
//! while the panel is confirmed or by answering a separate challenge after the administrator password check.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("users", |table| {
            table.boolean("is_admin").default(false);
            table.timestamp("banned_at").nullable();
            table.text("ban_note").nullable();
        })
        .await?;

    tx.schema()
        .alter("passkeys", |table| {
            table.boolean("opens_admin").default(false);
        })
        .await?;

    tx.schema()
        .create("admin_actions", |table| {
            table.id();
            table.big_integer("admin_id");
            table.string("action").length(32);
            table.big_integer("user_id").nullable();
            table.jsonb("fields");
            // The twelve months' clean-up is a range on this column.
            table.timestamp("created_at").index();
        })
        .await
}
