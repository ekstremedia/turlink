//! The handlers of the administrators' area (`routes::admin`), one module per resource. Who may reach
//! them is decided by the route group's middleware, never here.

pub mod actions;
pub mod calendar;
pub mod confirmations;
pub mod dashboard;
pub mod mark;
pub mod mark_accounts;
pub mod mark_browsers;
pub mod mark_drivers;
pub mod mark_entries;
pub mod mark_friends;
pub mod mark_locks;
pub mod mark_setups;
pub mod mark_sharing;
pub mod mark_walks;
pub mod passkey_confirmations;
pub mod reviews;
pub mod settings;
pub mod user_bans;
pub mod user_passwords;
pub mod user_selections;
pub mod user_sessions;
pub mod users;

use laravel::head::{self, Head};

use crate::support::Locale;

/// How many rows a page of the panel's tables holds.
const PER_PAGE: u64 = 25;

/// The page to show of a table of `total` rows, and how many pages it has: at least one, and never a page
/// outside them, whatever the address asks for.
fn page_within(total: u64, asked: Option<u64>) -> (u64, u64) {
    let pages = total.div_ceil(PER_PAGE).max(1);

    (asked.unwrap_or(1).clamp(1, pages), pages)
}

/// The head of a page of the panel, which every page handler sets: its title, and `noindex`. The tag is
/// set here and not on the route group, where it would reach the `404` of someone who is no administrator
/// and tell it from an address that does not exist.
fn title(locale: Locale, key: &str) {
    titled(locale.t(key));
}

/// [`title`] for a page whose title is not one text, such as an account's own page.
fn titled(title: &str) {
    head::merge(Head::new().title(title).hidden_from_robots());
}
