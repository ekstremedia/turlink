//! Simulated Mark's browser, DEV only: the one-use link that signs a browser in as him, and the sessions made
//! with it, which the panel can end.
//!
//! The link is a secret in this server's memory. It works once, for a minute, and reaches the browser in the body
//! of a form, never in an address: not in the history, not in a log. The session it makes is marked
//! ([`SESSION_MARK`]), and its sign-in has no cookie, so that "Sign Mark out" ends it and no other sign-in of his:
//! not the driver's, not a terminal's, and never an administrator's.
//!
//! A browser's session is stored only when the request that signed it in ends. So that "Sign Mark out" cannot miss
//! one that is entering at that very instant, the entry is held ([`MarkLinks::entering`], by middleware outside the
//! session's) until then, and signing out waits for it ([`MarkLinks::entered`]).

use std::sync::{Mutex, PoisonError};

use laravel::config::session::Driver;
use laravel::db;
use laravel::time::{Timestamp, ToSpan};
use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

use crate::http::middleware::browser;
use crate::models::{ApiToken, User};

/// The session key that says this session was opened from the panel.
pub const SESSION_MARK: &str = "mark_browser";

/// How that key reads in a stored session: the `database` driver keeps a session as JSON.
const STORED: &str = "\"mark_browser\":true";

/// How long a link can be used, in seconds.
const LIFETIME: i64 = 60;

/// How many letters and digits a link's secret has: about 256 bits.
const SECRET_LENGTH: usize = 43;

/// A link that waits to be used.
pub struct MarkLink {
    /// Who asked for it: the log names them when it is used.
    pub admin_id: u64,
    /// Mark's account as it was when the tools verified it.
    pub mark: User,
    hash: String,
    expires: Timestamp,
}

/// The link of this server, a service of the application. There is one at a time: a new one replaces it.
#[derive(Default)]
pub struct MarkLinks {
    pending: Mutex<Option<MarkLink>>,
    /// Read by each entry until its session is stored.
    entry: RwLock<()>,
}

impl MarkLinks {
    /// Makes a link for `mark` and answers its secret, which is kept here only as a hash.
    pub fn issue(&self, admin_id: u64, mark: User) -> String {
        let secret = laravel::str::random(SECRET_LENGTH);
        *self.lock() = Some(MarkLink {
            admin_id,
            mark,
            hash: ApiToken::hash(&secret),
            expires: laravel::now().timestamp() + LIFETIME.seconds(),
        });

        secret
    }

    /// Takes the link that `secret` opens. A wrong secret leaves the waiting link where it is.
    pub fn redeem(&self, secret: &str) -> Option<MarkLink> {
        let mut pending = self.lock();
        let hash = ApiToken::hash(secret);

        pending
            .take_if(|link| link.hash == hash)
            .filter(|link| laravel::now().timestamp() < link.expires)
    }

    /// Held by a browser that is entering, until its session is stored.
    pub async fn entering(&self) -> RwLockReadGuard<'_, ()> {
        self.entry.read().await
    }

    /// Waits until every browser that was entering has its session stored, and holds off the next while held.
    pub async fn entered(&self) -> RwLockWriteGuard<'_, ()> {
        self.entry.write().await
    }

    /// Drops a link that has not been used.
    pub fn forget(&self) {
        *self.lock() = None;
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<MarkLink>> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Whether the sessions of this app can be told apart and ended: rows of the `sessions` table, readable.
pub fn supported() -> bool {
    let session = &laravel::config().session;

    matches!(session.driver, Driver::Database) && !session.encrypt
}

/// Whether a browser session opened from the panel is still alive.
pub async fn is_open(mark_id: u64) -> laravel::Result<bool> {
    let idle = i64::try_from(laravel::config().session.lifetime.as_secs()).unwrap_or(i64::MAX);
    let since = laravel::now().timestamp() - idle.seconds();

    Ok(db::query!(
        "SELECT EXISTS(SELECT 1 FROM sessions
                        WHERE user_id = {mark_id} AND strpos(payload, {STORED}) > 0 AND last_activity >= {since})"
    )
    .scalar::<bool>()
    .await?
    .unwrap_or(false))
}

/// Ends the browser sessions opened from the panel, with their sign-ins, and says how many sessions there were.
/// A request of one that is being answered cannot store it again: the framework only updates a session it has
/// read.
pub async fn sign_out(mark_id: u64) -> laravel::Result<u64> {
    // Their rows in the list of sign-ins: each session holds the number of its own.
    let row = browser::ROW;
    db::query!(
        "DELETE FROM browser_sign_ins WHERE user_id = {mark_id} AND id IN
         (SELECT (payload::jsonb ->> {row})::bigint FROM sessions
           WHERE user_id = {mark_id} AND strpos(payload, {STORED}) > 0)"
    )
    .delete()
    .await?;

    db::query!("DELETE FROM sessions WHERE user_id = {mark_id} AND strpos(payload, {STORED}) > 0")
        .delete()
        .await
}
