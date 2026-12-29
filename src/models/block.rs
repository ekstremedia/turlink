//! Blocks (`docs/app-api.md`, "Blocks"): an account that will not be asked, and whose shares end.
//!
//! Blocking ends the friendship between the two with every `friend` share on it (the cascade of
//! `friendships`), deletes any request between them in either direction, and keeps the blocked account from
//! asking or from reading anything as a friend (`friends_of`). It is silent: nothing tells the blocked account.
//! It does **not** stop a link in their hands.

use laravel::OrAbort;
use laravel::db::{self, FromRow};
use laravel::time::Timestamp;
use serde::Serialize;

use crate::models::Friendship;
use crate::models::friendship::{Existing, Person, lock_named_pair, lock_pair};
use crate::models::trip_cut;
use crate::support::time::iso;

/// A block as the blocker sees it.
#[derive(Debug, FromRow)]
pub struct Block {
    /// The block's number, which unblocking names.
    pub id: i64,
    /// When the block was made.
    pub created_at: Timestamp,
    /// The blocked account's name.
    pub other_name: String,
    /// The blocked account's username.
    pub other_username: String,
}

/// A block as the contract writes it.
#[derive(Debug, Serialize)]
pub struct BlockJson {
    /// The block's number.
    pub id: i64,
    /// The blocked account.
    pub user: Person,
    /// When the block was made, as ISO 8601.
    pub created_at: String,
}

/// The exact relationship the blocker intends to end.
pub(crate) enum BlockExpectation<'a> {
    /// Block a peer with no relationship.
    Absent,
    /// Block a peer with the observed relationship only.
    Present {
        /// The observed friendship's ID.
        id: i64,
        /// Its pending or accepted state.
        state: &'a str,
        /// Which account asked first, from the blocker's side.
        direction: &'a str,
    },
}

impl Block {
    /// The block as the contract writes it.
    pub fn json(&self) -> BlockJson {
        BlockJson {
            id: self.id,
            user: Person {
                name: self.other_name.clone(),
                username: self.other_username.clone(),
            },
            created_at: iso(self.created_at),
        }
    }

    /// Who `blocker` has blocked, newest first.
    pub async fn of(blocker: u64) -> laravel::Result<Vec<Block>> {
        db::query!(
            "SELECT b.id, b.created_at, u.name AS other_name, u.username AS other_username
               FROM blocks b JOIN users u ON u.id = b.blocked_id
              WHERE b.blocker_id = {blocker}
              ORDER BY b.created_at DESC, b.id DESC"
        )
        .select_as::<Block>()
        .await
    }

    /// `blocker` blocks the account `username` (lower-cased, well formed). `None` for the one refusal: no such
    /// account, or their own. Otherwise the block and whether it is new (a repeat is the same block).
    pub async fn make(blocker: u64, username: &str) -> laravel::Result<Option<(Block, bool)>> {
        Self::make_matching(blocker, username, None).await
    }

    /// Make a block with the same locks as requests and require any supplied relationship to match.
    pub(crate) async fn make_matching(
        blocker: u64,
        username: &str,
        expected: Option<BlockExpectation<'_>>,
    ) -> laravel::Result<Option<(Block, bool)>> {
        db::transaction(async |_| {
            // The same lock a request takes (`friendship::lock_pair`): a request made at this moment is either
            // refused by the block or deleted by it, never left pending beside it.
            let blocked = if let Some(BlockExpectation::Present { id, .. }) = expected {
                Friendship::lock_users_for(blocker, id, username).await?.or_abort(412)?
            } else {
                let Some(blocked) = lock_named_pair(blocker, username).await? else {
                    return Ok(None);
                };
                blocked
            };
            let current = Existing::lock(blocker, blocked).await?;
            if let Some(expected) = expected {
                let matches = match (expected, current) {
                    (BlockExpectation::Absent, None) => true,
                    (BlockExpectation::Present { id, state, direction }, Some(row)) => {
                        row.matches(blocker, id, state, direction)
                    }
                    _ => false,
                };
                laravel::abort_if(!matches, 412)?;
            }
            // The trips that had a `friend` share on the friendship this ends: the cuts they kept go with it.
            let trips = db::query!(
                "SELECT DISTINCT s.trip_id FROM trip_shares s JOIN friendships f ON f.id = s.friendship_id
                  WHERE (f.requester_id = {blocker} AND f.addressee_id = {blocked})
                     OR (f.requester_id = {blocked} AND f.addressee_id = {blocker})"
            )
            .select_as::<i64>()
            .await?;
            let now = laravel::now().timestamp();

            let inserted = db::query!(
                "INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ({blocker}, {blocked}, {now})
                 ON CONFLICT (blocker_id, blocked_id) DO NOTHING"
            )
            .insert()
            .await?
            .rows_affected();
            // Whatever there was between the two ends here, in the same transaction as the block: the friendship
            // (and its shares with it) and a request either way.
            db::query!(
                "DELETE FROM friendships
                  WHERE (requester_id = {blocker} AND addressee_id = {blocked})
                     OR (requester_id = {blocked} AND addressee_id = {blocker})"
            )
            .delete()
            .await?;
            trip_cut::prune(&trips).await?;

            let block = db::query!(
                "SELECT b.id, b.created_at, u.name AS other_name, u.username AS other_username
                   FROM blocks b JOIN users u ON u.id = b.blocked_id
                  WHERE b.blocker_id = {blocker} AND b.blocked_id = {blocked}"
            )
            .select_one_as::<Block>()
            .await?;

            Ok(block.map(|row| (row, inserted > 0)))
        })
        .await
    }

    /// Removes the block `id` if it is `blocker`'s. Nothing else is restored.
    pub async fn remove(blocker: u64, id: i64) -> laravel::Result<bool> {
        Self::remove_observed(blocker, id, None).await
    }

    /// Unblock only the exact account bound to the observed block ID and peer name.
    pub async fn remove_matching(blocker: u64, id: i64, username: &str) -> laravel::Result<bool> {
        Self::remove_observed(blocker, id, Some(username)).await
    }

    // Both routes use the pair lock so a repeated block can read its result before an unblock removes it.
    async fn remove_observed(blocker: u64, id: i64, username: Option<&str>) -> laravel::Result<bool> {
        db::transaction(async |_| {
            let blocked = db::query!(
                "SELECT b.blocked_id FROM blocks b JOIN users u ON u.id = b.blocked_id
                  WHERE b.id = {id} AND b.blocker_id = {blocker} AND u.username = COALESCE({username}, u.username)"
            )
            .select_one_as::<i64>()
            .await?;
            let Some(blocked) = blocked else {
                return Ok(false);
            };
            if !lock_pair(blocker, blocked).await? {
                return Ok(false);
            }
            let removed = db::query!(
                "DELETE FROM blocks b USING users u
                  WHERE b.id = {id} AND b.blocker_id = {blocker} AND b.blocked_id = {blocked}
                    AND u.id = {blocked} AND u.username = COALESCE({username}, u.username)"
            )
            .delete()
            .await?;
            Ok(removed > 0)
        })
        .await
    }
}
