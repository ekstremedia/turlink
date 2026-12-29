//! The account's settings (decision 26, `docs/app-api.md` "The user, settings and badges"): the defaults
//! of a new share and whether friend requests are accepted at all. One column each, so that nothing
//! about the account is a document the server has to parse, and the defaults are the ones a new account
//! has (existing accounts get them too).
//!
//! The ranges are the contract's, held by the database as well as by the request's rules
//! (`handlers::profile::UpdateSettings`): a client that skips the rules still cannot store `-1` metres.
//! `share_link_days` is nullable on purpose: `NULL` is "a new link never expires".

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("users", |table| {
            // How much of a trip's start and end a new share hides, in metres along the track.
            table.small_integer("share_hide_ends_m").default(200);
            table.boolean("share_gpx").default(false);
            // How many days a new link lives; `NULL` is for ever.
            table.small_integer("share_link_days").nullable().default(30);
            table.boolean("accept_friend_requests").default(true);
        })
        .await?;

    tx.query(
        "ALTER TABLE users ADD CONSTRAINT users_share_hide_ends_m_range CHECK (share_hide_ends_m BETWEEN 0 AND 2000)",
    )
    .statement()
    .await?;
    tx.query("ALTER TABLE users ADD CONSTRAINT users_share_link_days_range CHECK (share_link_days BETWEEN 1 AND 365)")
        .statement()
        .await?;

    Ok(())
}
