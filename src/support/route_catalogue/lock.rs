//! The one writer of the catalogue at a time (`docs/route-catalogue.md`, "A sync"): a PostgreSQL **session**
//! advisory lock on a connection of its own, held from before the download until the run has ended.
//!
//! It is apart from the lock that each writing transaction takes (`stage::hold_alone`), under another key: the run
//! holds this one while its transactions, on other connections, take that one. No transaction is open on this
//! connection, so a long download holds nothing back. The database releases the lock when the connection closes, which
//! a process that dies also does, and every release of the program asks for the same key.
//!
//! **A lock can be lost**: the server or an operator may end its session while the run goes on. So nothing is activated
//! without [`RunLock::verify`] in the activating transaction.

use laravel::db::{self, Connection};

use super::stage::failure;
use super::{Failure, Reason, SOURCE};

/// The lock of one run. It is let go of by [`alone`], when the value is dropped (a run that is cancelled: the
/// framework closes the pool of a connection nobody holds any more), and by the database when the process ends.
pub struct RunLock {
    /// A pool of one connection that is never replaced for being old or idle.
    session: Connection,
    /// The server process that holds the lock.
    holder: i32,
    key: i64,
}

/// Runs `work` as the only writer of the catalogue, or answers [`Reason::Busy`] at once.
pub async fn alone<T>(work: impl AsyncFnOnce(&RunLock) -> Result<T, Failure>) -> Result<T, Failure> {
    let lock = RunLock::take().await?;
    let outcome = work(&lock).await;
    lock.release().await;

    outcome
}

impl RunLock {
    /// Takes the lock, without waiting for it.
    pub async fn take() -> Result<Self, Failure> {
        let default = db::default_connection().map_err(failure)?;
        // The database that is written is part of the name, so that the key is its own wherever it is asked from.
        let key = db::query!("SELECT hashtextextended(current_database() || ':' || {SOURCE} || ':run', 0)")
            .scalar::<i64>()
            .await
            .map_err(failure)?
            .ok_or(Reason::Database)?;
        let mut config = default.configuration().clone();
        config.max_connections = 1;
        // Closing an idle connection would release the lock in the middle of a download.
        config.idle_timeout = None;
        config.max_lifetime = None;
        let session = db::manager().connect(config).map_err(failure)?;
        let taken = db::query!(session, "SELECT pg_try_advisory_lock({key}), pg_backend_pid()")
            .use_write_connection()
            .select_one()
            .await
            .map_err(failure)?
            .ok_or(Reason::Database)?;
        if !taken.try_get::<bool>(0).map_err(failure)? {
            // Closed before this answers, so that a long-lived process does not gather them.
            session.close().await;

            return Err(Reason::Busy.into());
        }
        let holder = taken.try_get::<i32>(1).map_err(failure)?;

        Ok(Self { session, holder, key })
    }

    /// Fails with [`Reason::LockLost`] unless the session that took the lock still holds it. Asked on the caller's
    /// connection, so that a dead session is not quietly replaced by a new one without the lock.
    pub async fn verify(&self) -> laravel::Result<()> {
        let (holder, key) = (self.holder, self.key);
        let held = db::query!(
            "SELECT count(*) FROM pg_locks
              WHERE locktype = 'advisory' AND granted AND objsubid = 1 AND pid = {holder}
                AND ((classid::bigint << 32) | objid::bigint) = {key}"
        )
        .use_write_connection()
        .scalar::<i64>()
        .await?;

        match held {
            Some(1) => Ok(()),
            _ => Err(Failure::from(Reason::LockLost).into()),
        }
    }

    /// Lets go of the lock before this returns, so that the next run finds it free.
    pub async fn release(self) {
        let key = self.key;
        // A session that is gone has released it already.
        let _ = db::query!(self.session, "SELECT pg_advisory_unlock({key})")
            .use_write_connection()
            .scalar::<bool>()
            .await;
        self.session.close().await;
    }
}
