//! Accounts get a username: the handle shown as `@username` (3–24 of `a–z`, `0–9` and `_`,
//! lower-case), unique, with the index that serves the "is it taken" lookup of every registration.
//! Both the username and the email address are held lower-case by the database itself, because
//! two unique indexes on different casings would let one person hold two accounts.

use laravel::db::{self, Transaction};

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("users", |table| {
            table.string("username").length(24).nullable().unique();
        })
        .await?;

    // A row from before usernames existed (a seeded development user) gets `user_<id>`: a valid
    // username that no one else can hold, so the column can be required from here on.
    db::query!("UPDATE users SET username = 'user_' || id WHERE username IS NULL")
        .update()
        .await?;

    // Addresses from before the forms lower-cased them. Two that differ only in case would now
    // collide on the unique index, and the migration stops there rather than choose between them.
    db::query!("UPDATE users SET email = lower(email) WHERE email <> lower(email)")
        .update()
        .await?;

    tx.schema()
        .alter("users", |table| {
            table.string("username").length(24).change();
        })
        .await?;

    tx.query("ALTER TABLE users ADD CONSTRAINT users_username_lowercase CHECK (username = lower(username))")
        .statement()
        .await?;
    tx.query("ALTER TABLE users ADD CONSTRAINT users_email_lowercase CHECK (email = lower(email))")
        .statement()
        .await?;

    Ok(())
}
