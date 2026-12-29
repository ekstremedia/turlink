//! What a deleted account leaves behind so that its other devices learn that it is gone
//! (`docs/app-api.md`, "Delete the account (app only)").

use laravel::db;
use laravel::model::model;
use laravel::time::{Timestamp, ToSpan};

use crate::models::{ApiToken, SignIn};

/// The SHA-256 of a bearer token or of a browser's token that belonged to an account which has been deleted,
/// and the moment of the delete. A device whose credential is here is told `401 api.error.account_deleted` and
/// removes what it holds for the account; any other refused credential is the plain `401` of a logout.
///
/// Hashes only: a row says nothing about who the account was, and a copy of the table logs no one in.
/// A row counts for [`WINDOW`](Self::WINDOW) days. The reading honours that by itself, and the queue worker's
/// hourly tick removes the old ones ([`forget_old`](Self::forget_old)).
#[model]
pub struct DeletedCredential {
    pub id: u64,
    /// 64 hex characters, unique: the index a refused credential is looked up by.
    pub credential_hash: String,
    pub deleted_at: Timestamp,
}

impl DeletedCredential {
    /// How long a device may come back and still be told (the contract's choice, as long as the trips'
    /// tombstones live).
    pub const WINDOW: i64 = 90;

    /// Keeps the hash of every app token and every browser's token the account has, with `now` as the moment of
    /// the delete. In one statement and in the database, so that no secret passes through the server: both are
    /// stored as hashes already.
    ///
    /// A sign-in unused too long, or ended before, is left out: it had stopped working already, and its device
    /// gets the plain `401`, whether or not the hourly prune had reached its row.
    ///
    /// Call it **before** the account's rows are removed (both go with them by cascade).
    pub async fn keep_of(user_id: u64) -> laravel::Result<()> {
        let now = laravel::now().timestamp();
        let oldest_use = SignIn::oldest_use();

        db::query!(
            "INSERT INTO deleted_credentials (credential_hash, deleted_at)
             SELECT token_hash, {now} FROM api_tokens
              WHERE user_id = {user_id} AND COALESCE(last_used_at, created_at) > {oldest_use}
             UNION ALL
             SELECT token_hash, {now} FROM browser_sign_ins
              WHERE user_id = {user_id} AND last_used_at > {oldest_use}
             ON CONFLICT (credential_hash) DO NOTHING"
        )
        .insert()
        .await?;

        Ok(())
    }

    /// Whether `credential` (a bearer token or a browser's token, as the client sent it) belonged to an account
    /// that was deleted less than [`WINDOW`](Self::WINDOW) days ago.
    pub async fn knows(credential: &str) -> laravel::Result<bool> {
        DeletedCredential::query()
            .filter(DeletedCredential::credential_hash.eq(ApiToken::hash(credential)))
            .filter(DeletedCredential::deleted_at.gt(Self::oldest()))
            .exists()
            .await
    }

    /// Removes the rows that are older than the window (`support::retention`). The index on `deleted_at` serves it.
    pub async fn forget_old() -> laravel::Result<()> {
        DeletedCredential::query()
            .filter(DeletedCredential::deleted_at.le(Self::oldest()))
            .delete()
            .await?;

        Ok(())
    }

    /// The moment before which a row no longer counts. A `Timestamp` takes hours and no calendar units.
    fn oldest() -> Timestamp {
        laravel::now().timestamp() - (Self::WINDOW * 24).hours()
    }
}
