//! Where an account is signed in: the list the person sees, and ending one sign-in or every other one. The site
//! (`handlers::sign_ins`) and the app (`handlers::api::sign_ins`) both go through here. It reads the apps' tokens
//! and the browsers' rows; an id carries its kind, as each table numbers its own.

use std::cmp::Reverse;

use laravel::db;
use laravel::time::{Timestamp, ToSpan};
use serde::Serialize;

use crate::models::{ApiToken, BrowserSignIn, Standing, User};
use crate::support::Locale;
use crate::support::browser_names::described;
use crate::support::time::iso;

/// What the id of an app's sign-in starts with, before its token's number.
const APP: &str = "app-";

/// The same for a browser's, before its row's number.
const BROWSER: &str = "browser-";

/// How many days a sign-in nobody uses stays good: as long as a browser keeps a cookie, which leaves room for
/// someone who only uses TurLink one season a year.
const UNUSED_DAYS: i64 = 400;

/// How often a sign-in's last use is written, in seconds: a request is a read, and a write on every one would
/// cost more than the date is worth. The date is "within a minute".
const TOUCH_EVERY: i64 = 60;

/// What a sign-in is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignInKind {
    /// A mobile app, which holds a bearer token.
    App,
    /// A browser, which holds a cookie.
    Browser,
}

/// The sign-in an end of all the others leaves alone: the one that asks.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Kept<'a> {
    None,
    /// An app, by its token's number.
    App(u64),
    /// A browser, by its row's number, and the session it asks in.
    Browser {
        row: u64,
        session: &'a str,
    },
}

/// One sign-in as a page or an app is told about it: never a token or its hash.
#[derive(Debug, Serialize)]
pub struct SignIn {
    /// `app-7` or `browser-7`: the kind and the number.
    pub id: String,
    pub kind: SignInKind,
    /// What the app called the device, if it said. A browser's kind and system: in the page's language on the
    /// site, and as "Firefox, Windows" for the app, whose request carries none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<String>,
    /// Whether this is the sign-in the request was made with.
    pub current: bool,
}

/// A sign-in and what it is ordered by.
struct Listed {
    used: Timestamp,
    number: u64,
    sign_in: SignIn,
}

impl SignIn {
    /// Everywhere the account is signed in, as an app is told: `bearer` is its token, whose row is marked. A
    /// request of the app carries no language, so a browser is named by its two words alone.
    pub async fn of_app(user_id: u64, bearer: Option<&str>) -> laravel::Result<Vec<SignIn>> {
        let asking = bearer.map(ApiToken::hash);
        let apps = ApiToken::of(user_id).await?.into_iter().map(|token| {
            let current = Some(&token.token_hash) == asking.as_ref();
            Self::app(token, current)
        });
        let browsers = BrowserSignIn::of(user_id).await?.into_iter().map(|row| {
            let words: Vec<&str> = [row.browser.as_deref(), row.system.as_deref()]
                .into_iter()
                .flatten()
                .collect();
            let name = (!words.is_empty()).then(|| words.join(", "));
            Self::browser(row, name, false)
        });

        Ok(Self::ordered(apps.chain(browsers).collect()))
    }

    /// The same list for the profile page in `locale`: `row` is the sign-in of the browser that shows it.
    pub async fn of_browser(user_id: u64, row: Option<u64>, locale: Locale) -> laravel::Result<Vec<SignIn>> {
        let apps = ApiToken::of(user_id)
            .await?
            .into_iter()
            .map(|token| Self::app(token, false));
        let browsers = BrowserSignIn::of(user_id).await?.into_iter().map(|browser| {
            let current = Some(browser.id) == row;
            let name = described(browser.browser.as_deref(), browser.system.as_deref(), locale);
            Self::browser(browser, Some(name), current)
        });

        Ok(Self::ordered(apps.chain(browsers).collect()))
    }

    fn app(token: ApiToken, current: bool) -> Listed {
        Listed {
            used: token.last_used_at.unwrap_or(token.created_at),
            number: token.id,
            sign_in: SignIn {
                id: format!("{APP}{}", token.id),
                kind: SignInKind::App,
                name: token.name,
                created_at: iso(token.created_at),
                last_used_at: token.last_used_at.map(iso),
                current,
            },
        }
    }

    fn browser(row: BrowserSignIn, name: Option<String>, current: bool) -> Listed {
        Listed {
            used: row.last_used_at,
            number: row.id,
            sign_in: SignIn {
                id: format!("{BROWSER}{}", row.id),
                kind: SignInKind::Browser,
                name,
                created_at: iso(row.created_at),
                last_used_at: Some(iso(row.last_used_at)),
                current,
            },
        }
    }

    /// The asking one first, as it is the one being used right now (its date is only written once a minute). The
    /// rest follow by their last use, or their making when an app has not been used.
    fn ordered(mut listed: Vec<Listed>) -> Vec<SignIn> {
        listed.sort_by_key(|one| Reverse((one.sign_in.current, one.used, one.number)));

        listed.into_iter().map(|one| one.sign_in).collect()
    }

    /// Ends one of the account's sign-ins, the one asking included. `false` when the account has no sign-in
    /// with this id: another account's, one that has ended, or no id at all.
    pub async fn end(user_id: u64, id: &str) -> laravel::Result<bool> {
        // Digits alone, and no more than the column holds.
        let number = |prefix| {
            id.strip_prefix(prefix)
                .filter(|digits| digits.bytes().all(|byte| byte.is_ascii_digit()))
                .and_then(|digits| digits.parse::<i64>().ok())
                .map(i64::unsigned_abs)
        };

        match (number(APP), number(BROWSER)) {
            (Some(token), _) => ApiToken::end(user_id, token).await,
            (_, Some(row)) => BrowserSignIn::end(user_id, row).await,
            _ => Ok(false),
        }
    }

    /// Ends every other way `user` is signed in, browsers included, and keeps the token of the app that asks.
    /// `false`, and nothing ends, when that token has itself been ended since the request was let in: the
    /// account's row is locked first, so of two that ask at once the second finds its own token gone and
    /// cannot take the first one's with it.
    pub async fn end_others_of_app(user: &User, bearer: &str) -> laravel::Result<bool> {
        db::transaction(async |_| {
            if user.standing().await? == Standing::Banned {
                return Ok(false);
            }
            let Some(kept) = ApiToken::with_token(bearer).await? else {
                return Ok(false);
            };
            User::end_sign_ins_but(user.id, Kept::App(kept.id)).await?;

            Ok(true)
        })
        .await
    }

    /// The same for the site: keeps the browser whose sign-in is `row`, with its `session`, and ends every other
    /// way in, apps included. `false`, and nothing ends, when that browser is not signed in any more: its row is
    /// gone, or the account has another password or is closed. Asked under the account's lock, so that a browser
    /// ended a moment ago cannot end the others; another browser that logs out meanwhile is no matter.
    pub async fn end_others_of_browser(user: &User, row: Option<u64>, session: &str) -> laravel::Result<bool> {
        db::transaction(async |_| {
            if user.standing().await? != Standing::AsChecked {
                return Ok(false);
            }
            let Some(row) = row else {
                return Ok(false);
            };
            if BrowserSignIn::find_live(user.id, row).await?.is_none() {
                return Ok(false);
            }
            User::end_sign_ins_but(user.id, Kept::Browser { row, session }).await?;

            Ok(true)
        })
        .await
    }

    /// Removes the rows of sign-ins, apps' and browsers', that nobody has used for 400 days: the queue worker's
    /// hourly tick (`src/app.rs`).
    pub async fn prune_unused() -> laravel::Result<()> {
        ApiToken::prune_unused().await?;
        BrowserSignIn::prune_unused().await
    }

    /// A sign-in whose last use, or making, is not after this moment no longer works. A `Timestamp` takes hours
    /// and no calendar units.
    pub(crate) fn oldest_use() -> Timestamp {
        laravel::now().timestamp() - (UNUSED_DAYS * 24).hours()
    }

    /// Whether a use written at `last` is recent enough not to be written again.
    pub(crate) fn is_fresh(last: Timestamp) -> bool {
        laravel::now().timestamp().as_second() - last.as_second() < TOUCH_EVERY
    }
}
