//! The friends page, `/venner` (and `/nn/…`, `/en/…`, `/es/…`): who the account is friends with, who has asked it and
//! whom it has asked, and whom it has blocked (`docs/app-api.md`, "Friends and blocks").
//!
//! The page only **starts** from the two lists, read here once so that it needs no request to draw. Every action it
//! offers (ask, accept, decline, cancel, remove, block, unblock) is a request to the JSON routes under `/account`, the
//! very handlers of `/api` (`handlers::api::{friends, friend_acceptances, blocks}`) with their one refusal and their one
//! hourly count of lookups: this file has no rule of its own, and **no way to look a username up**. A username in the
//! address is not read.
//!
//! It is in the `web` group behind `account_only`, so a guest goes to the login page of the language, and the group's
//! `CacheHeaders` make every answer `private, no-store`. A page of two lists of other people's names is nothing a cache may keep.

use laravel::head::{self, Head};
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;

use crate::config::friend_mail::FriendMail;
use crate::models::{Block, Friendship, User};
use crate::support::Locale;

/// The page's address, without the language's prefix.
pub const PATH: &str = "/venner";

/// Shows the friends page in `locale` to the account.
pub async fn show(locale: Locale, Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    head::merge(Head::new().title(locale.t("friends.title")).hidden_from_robots());

    let friendships: Vec<_> = Friendship::of(user.id)
        .await?
        .iter()
        .map(|friendship| friendship.json(user.id))
        .collect();
    let blocks: Vec<_> = Block::of(user.id).await?.iter().map(Block::json).collect();

    Ok(inertia::render(
        "account/Friends",
        props! {
            // The page's own words, and exactly the refusals a request of its can come back with: the one of a lookup
            // (`api.error.friend_unavailable`, shown as it is written, never reworded), the username's shape and the
            // hourly count. `nav.` and `common.` are the header's and the language links'.
            messages => locale.messages(&[
                "friends.",
                if laravel::config().section::<FriendMail>().enabled() {"friends_invite."} else {"friends."},
                "api.error.friend_unavailable",
                "api.error.unauthenticated",
                "api.error.account_deleted",
                "account.error.username_",
                "account.error.throttled",
                "nav.",
                "common.",
            ]),
            languages => Locale::switcher(PATH),
            viewerId => user.id,
            friendships => friendships,
            blocks => blocks,
        },
    ))
}
