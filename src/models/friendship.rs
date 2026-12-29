//! Friendships (`docs/app-api.md`, "Friends and blocks"): asking, accepting, and ending one.
//!
//! Friends are found by **exact username** and being friends shows nothing: no profile, no list of trips, no
//! position; every trip is shared on purpose (`models::trip_share`). A friendship is one row for the pair, whoever
//! asked first. Ending one deletes the row, and with it (`ON DELETE CASCADE`) every `friend` share addressed to it;
//! an `all_friends` share reaches a friend only while the friendship is accepted and not blocked
//! (`friends_of`, in the migration), so it stops with it as well.
//!
//! # The lock order
//!
//! A share ties an account, a trip and a friendship together, and each can be changed or deleted from its own side. So
//! that no two transactions wait on each other, whatever locks more than one of these locks them in this order, and
//! several rows of one table by ascending key:
//!
//! 1. the advisory lock `social_activity`: shared by a grant to every friend, exclusive for the deletion of an account;
//! 2. `users`: a pair ([`lock_pair`]), a trip's owner (`Trip::lock`), the account being deleted (`User::erase`);
//! 3. `api_tokens`: the app sign-in that keeps a live walk shared (`live_walk`), and every sign-in that is being ended
//!    (`ApiToken::lock_all_of`, and a single one's `DELETE`, whose trigger goes on to 4);
//! 4. `trips` (`Trip::lock`);
//! 5. `friendships`: the recipients of a share ([`Friendship::lock_accepted_among`]) or of a live walk, all those of an
//!    account being deleted ([`Friendship::lock_all_of`]);
//! 6. `live_sources`, and the rows of `trip_shares` and `live_grants`, which change under 4 or go with 5. Finishing or
//!    deleting a walk takes its grants under 4 alone: its trigger (`retire_live_walk`) removes the source, and the
//!    grants by cascade, without their friendships locked first, so the order here does not keep a walk's end and a
//!    friendship's removal apart on those rows;
//! 7. `trip_cuts` (`trip_cut::prune`).
//!
//! Leaving a step out is fine (ending a friendship takes 5 to 7, one sign-in's end starts at 3), going back is not.
//! Whatever takes a step for several accounts or sign-ins takes it for all of them before the next step: the panel's
//! deletion of a selection (`User::lock_all_before_erase`), and the end of several sign-ins (`ApiToken::lock_walks_of`).
//! The one that seems to go back is the deletion of an account, whose cascade reaches its own trips after its
//! friendships. Nobody can hold one of those trips then: they would hold the owner first (2), which the deletion has, or
//! be a sign-in ending, whose token (3) the deletion has too.

use laravel::OrAbort;
use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;

use crate::models::{TripPolicy, User, live_walk::LiveOffer, trip_cut};
use crate::support::time::iso;

/// A friendship as its two accounts see it.
#[derive(Debug, FromRow)]
pub struct Friendship {
    /// The number a friend is called by in a share (`friends`) and in the routes.
    pub id: i64,
    /// The account that asked first.
    pub requester_id: i64,
    /// `pending` or `accepted`.
    pub state: String,
    /// When it was accepted; none while it is pending.
    pub accepted_at: Option<Timestamp>,
    /// When the request was made.
    pub created_at: Timestamp,
    /// The other account's name: never the viewer's own.
    pub other_name: String,
    /// The other account's username.
    pub other_username: String,
}

/// The other account of a friendship or a block, as an answer shows it.
#[derive(Debug, Serialize)]
pub struct Person {
    /// The display name.
    pub name: String,
    /// The username, which is what a friend is asked by.
    pub username: String,
}

/// A friendship as the contract writes it.
#[derive(Debug, Serialize)]
pub struct FriendshipJson {
    /// The friendship's number.
    pub id: i64,
    /// `pending` or `accepted`.
    pub state: String,
    /// `outgoing` when the viewer asked first, `incoming` when they were asked.
    pub direction: &'static str,
    /// The other account.
    pub user: Person,
    /// When the request was made, as ISO 8601.
    pub created_at: String,
    /// Only an accepted friendship has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepted_at: Option<String>,
}

/// What asking someone did.
pub enum Asked {
    /// A new request was made, or a request the other account made earlier was accepted by asking: `201`.
    Made(Friendship),
    /// They are friends already, or the request is there already: `200`, with what exists.
    Existing(Friendship),
    /// The one refusal: unknown, one's own, blocked either way, or not accepting requests.
    Unavailable,
}

/// What an explicit request expects before the server may make or accept it.
pub enum RequestExpectation {
    /// No friendship or pending request exists.
    Absent,
    /// No relationship exists and this public route still credits the account being asked.
    Byline(Uuid),
    /// Only this pending request made to the viewer may be accepted by asking back.
    Incoming(i64),
}

/// A change that only applies to the given direction and state.
pub enum FriendshipChange {
    /// Accept an incoming request.
    Accept,
    /// Decline an incoming request.
    Decline,
    /// Cancel an outgoing request.
    Cancel,
    /// Remove an accepted friendship.
    Remove,
}

impl Friendship {
    /// The friendship as the contract writes it, for `viewer`.
    pub fn json(&self, viewer: u64) -> FriendshipJson {
        let asked_first = u64::try_from(self.requester_id).is_ok_and(|requester| requester == viewer);

        FriendshipJson {
            id: self.id,
            state: self.state.clone(),
            direction: if asked_first { "outgoing" } else { "incoming" },
            user: Person {
                name: self.other_name.clone(),
                username: self.other_username.clone(),
            },
            created_at: iso(self.created_at),
            accepted_at: self.accepted_at.map(iso),
        }
    }

    /// The profile needs just the number of incoming requests, covered by the addressee and state index.
    pub async fn incoming_count(viewer: u64) -> laravel::Result<i64> {
        Ok(
            db::query!("SELECT count(*) FROM friendships WHERE addressee_id = {viewer} AND state = 'pending'")
                .scalar::<i64>()
                .await?
                .unwrap_or(0),
        )
    }

    /// Every friendship of `viewer`, pending and accepted, newest first.
    pub async fn of(viewer: u64) -> laravel::Result<Vec<Friendship>> {
        db::query!(
            "SELECT f.id, f.requester_id, f.state, f.accepted_at, f.created_at, u.name AS other_name,
                    u.username AS other_username
               FROM friendships f
               JOIN users u ON u.id = CASE WHEN f.requester_id = {viewer} THEN f.addressee_id ELSE f.requester_id END
              WHERE f.requester_id = {viewer} OR f.addressee_id = {viewer}
              ORDER BY f.created_at DESC, f.id DESC"
        )
        .select_as::<Friendship>()
        .await
    }

    /// The friendship `id`, if `viewer` is one of its two accounts.
    pub async fn find_for(viewer: u64, id: i64) -> laravel::Result<Option<Friendship>> {
        db::query!(
            "SELECT f.id, f.requester_id, f.state, f.accepted_at, f.created_at, u.name AS other_name,
                    u.username AS other_username
               FROM friendships f
               JOIN users u ON u.id = CASE WHEN f.requester_id = {viewer} THEN f.addressee_id ELSE f.requester_id END
              WHERE f.id = {id} AND (f.requester_id = {viewer} OR f.addressee_id = {viewer})"
        )
        .select_one_as::<Friendship>()
        .await
    }

    /// `viewer` asks the account with this `username` (already lower-cased and well formed).
    ///
    /// **A block always refuses; then what exists between the two comes first.** A request from the account asked,
    /// waiting, is **accepted** by asking back (the two requests are one), and a friendship or a request of the
    /// viewer's own is answered with itself; none of these is refused for what the other account's settings say
    /// *now*, or for a ban (a friend sees no sign of one, and requests that wait stay). Only when there is no row
    /// does the account's `accept_friend_requests` apply, and a banned account accepts none. The name must exist
    /// and not be the viewer's own. Every refusal is [`Asked::Unavailable`].
    ///
    /// The two accounts are locked first ([`lock_pair`]), so that a block made at the same moment is either
    /// before this (and the ask is refused) or after it (and deletes the request this made).
    pub async fn ask(viewer: &User, username: &str) -> laravel::Result<Asked> {
        Self::ask_matching(viewer, username, None).await
    }

    /// When `expected` is set, a stale pair answers `412` without sending or accepting a different request.
    pub async fn ask_matching(
        viewer: &User,
        username: &str,
        expected: Option<RequestExpectation>,
    ) -> laravel::Result<Asked> {
        Ok(Self::ask_with_receipt(viewer, username, expected, false).await?.0)
    }

    /// For a web request, capture a crossed offer before the transaction releases the pair.
    pub(crate) async fn ask_with_receipt(
        viewer: &User,
        username: &str,
        expected: Option<RequestExpectation>,
        web: bool,
    ) -> laravel::Result<(Asked, Option<LiveOffer>)> {
        db::transaction(async |_| {
            let asker = viewer.id;
            let asked = if let Some(RequestExpectation::Incoming(id)) = expected {
                Self::lock_users_for(asker, id, username).await?.or_abort(412)?
            } else {
                let Some(asked) = lock_named_pair(asker, username).await? else {
                    return Ok((Asked::Unavailable, None));
                };
                asked
            };
            let outcome = Self::ask_locked(viewer, asked, expected).await?;
            let offer = match &outcome {
                Asked::Made(pair) if web && pair.state == "accepted" => {
                    TripPolicy::accepted_offer(asker, pair.id).await?
                }
                _ => None,
            };
            Ok((outcome, offer))
        })
        .await
    }

    /// Continue an exact-name request after the pair lock, allowing a live offer to lock its trip first.
    pub(crate) async fn ask_locked(
        viewer: &User,
        asked: i64,
        expected: Option<RequestExpectation>,
    ) -> laravel::Result<Asked> {
        let asker = viewer.id;
        let now = laravel::now().timestamp();
        // The pair lock pins the exact username. Keep the publication until commit too, including when
        // a moderator removes it without clearing the published version while we wait for the route lock.
        if let Some(RequestExpectation::Byline(route)) = expected {
            let credited = db::query!(
                "SELECT true FROM contributed_routes r JOIN public_contributed_routes p ON p.id = r.published_version
                  WHERE r.id = {route} AND r.owner_id = {asked} AND NOT r.removed AND p.can_contact FOR SHARE OF r"
            )
            .scalar::<bool>()
            .await?;
            if credited != Some(true) {
                return Ok(Asked::Unavailable);
            }
        }
        let existing = Existing::lock(asker, asked).await?;
        if let Some(RequestExpectation::Incoming(id)) = expected {
            laravel::abort_if(
                !existing
                    .as_ref()
                    .is_some_and(|row| row.id == id && row.state == "pending" && row.requester_id == asked),
                412,
            )?;
        }
        // A block always wins, even when a known request still exists.
        let blocked = db::query!(
            "SELECT count(*) FROM blocks
              WHERE (blocker_id = {asked} AND blocked_id = {asker}) OR (blocker_id = {asker} AND blocked_id = {asked})"
        )
        .scalar::<i64>()
        .await?
        .unwrap_or(0);
        if blocked > 0 {
            return Ok(Asked::Unavailable);
        }
        if let Some(existing) = existing {
            let waiting_for_viewer = existing.state == "pending" && existing.requester_id == asked;
            laravel::abort_if(
                matches!(
                    expected,
                    Some(RequestExpectation::Absent | RequestExpectation::Byline(_))
                ),
                412,
            )?;
            if waiting_for_viewer {
                let id = existing.id;
                db::query!(
                    "UPDATE friendships SET state = 'accepted', accepted_at = {now}, updated_at = {now} WHERE id = {id}"
                )
                .update()
                .await?;
                return Ok(Asked::Made(Self::read(viewer.id, id).await?));
            }
            return Ok(Asked::Existing(Self::read(viewer.id, existing.id).await?));
        }
        // Read after the lock: the setting is the one of this moment, not of the lookup. A closed account takes
        // none, and is refused like a name nobody has.
        let takes_requests =
            db::query!("SELECT accept_friend_requests AND banned_at IS NULL FROM users WHERE id = {asked}")
                .scalar::<bool>()
                .await?
                .unwrap_or(false);
        if !takes_requests {
            return Ok(Asked::Unavailable);
        }
        let id = db::query!(
            "INSERT INTO friendships (requester_id, addressee_id, state, created_at, updated_at)
             VALUES ({asker}, {asked}, 'pending', {now}, {now}) RETURNING id"
        )
        .select_one_as::<i64>()
        .await?
        .expect("an insert returns its row");
        crate::account_mail::SendAccountNotice::request(asked, id).await?;
        if crate::config::updates::broker().is_some() {
            crate::jobs::notify_after_commit(asked).await?;
        }
        Ok(Asked::Made(Self::read(viewer.id, id).await?))
    }

    async fn read(viewer: u64, id: i64) -> laravel::Result<Friendship> {
        Ok(Self::find_for(viewer, id)
            .await?
            .expect("the friendship was just made or found"))
    }

    /// Accepts the request `id` that was made **to** `viewer`, and answers with the friendship. One that `viewer` has
    /// accepted already is answered as it is: the first answer may have been lost on the way. `None` for any other.
    pub async fn accept(viewer: u64, id: i64) -> laravel::Result<Option<Friendship>> {
        db::transaction(async |_| {
            let requester =
                db::query!("SELECT requester_id FROM friendships WHERE id = {id} AND addressee_id = {viewer}")
                    .select_one_as::<i64>()
                    .await?;
            let Some(requester) = requester else { return Ok(None) };
            if !lock_pair(viewer, requester).await? {
                return Ok(None);
            }
            if let Some(accepted) = Self::accept_locked(viewer, id).await? {
                return Ok(Some(accepted));
            }
            // Nothing was waiting: they are friends, or one of them ended it before the lock was given.
            Self::find_for(viewer, id).await
        })
        .await
    }

    async fn accept_locked(viewer: u64, id: i64) -> laravel::Result<Option<Friendship>> {
        let now = laravel::now().timestamp();
        let accepted = db::query!(
            "UPDATE friendships SET state = 'accepted', accepted_at = {now}, updated_at = {now}
              WHERE id = {id} AND addressee_id = {viewer} AND state = 'pending'"
        )
        .update()
        .await?;
        if accepted == 0 {
            return Ok(None);
        }

        Self::find_for(viewer, id).await
    }

    /// Ends the friendship or request `id`: the asked **declines**, the asker **cancels**, either side **removes**
    /// an accepted friend. `false` when `viewer` is not one of its accounts, or there is none.
    ///
    /// Every `friend` share addressed to it goes with it (the cascade), and so do the cuts those shares alone kept
    /// (`trip_cut::prune`), in the same transaction.
    pub async fn end(viewer: u64, id: i64) -> laravel::Result<bool> {
        db::transaction(async |_| {
            // Wait for in-flight grants before taking the snapshot that enumerates their cuts.
            let locked = db::query!(
                "SELECT id FROM friendships WHERE id = {id} AND (requester_id = {viewer} OR addressee_id = {viewer})
                  FOR UPDATE"
            )
            .select_one_as::<i64>()
            .await?;
            if locked.is_none() {
                return Ok(false);
            }
            Self::end_locked(viewer, id).await
        })
        .await
    }

    async fn end_locked(viewer: u64, id: i64) -> laravel::Result<bool> {
        let trips = shared_trips_of(viewer, id).await?;
        let ended = db::query!(
            "DELETE FROM friendships WHERE id = {id} AND (requester_id = {viewer} OR addressee_id = {viewer})"
        )
        .delete()
        .await?;
        trip_cut::prune(&trips).await?;
        Ok(ended > 0)
    }

    /// Accept or delete only the row and state the viewer observed for the named peer.
    pub async fn change_matching(
        viewer: u64,
        id: i64,
        username: &str,
        action: FriendshipChange,
    ) -> laravel::Result<Option<Friendship>> {
        Ok(Self::change_with_receipt(viewer, id, username, action, false).await?.0)
    }

    /// For web acceptance, return the exact offer authorized inside the same transaction.
    pub(crate) async fn change_with_receipt(
        viewer: u64,
        id: i64,
        username: &str,
        action: FriendshipChange,
        web: bool,
    ) -> laravel::Result<(Option<Friendship>, Option<LiveOffer>)> {
        db::transaction(async |_| {
            let peer = Self::lock_users_for(viewer, id, username).await?.or_abort(412)?;
            let pair = Self::lock_for_pair(viewer, peer, id, username).await?.or_abort(412)?;
            let outgoing = u64::try_from(pair.requester_id) == Ok(viewer);
            let valid = match action {
                FriendshipChange::Accept | FriendshipChange::Decline => pair.state == "pending" && !outgoing,
                FriendshipChange::Cancel => pair.state == "pending" && outgoing,
                FriendshipChange::Remove => pair.state == "accepted",
            };
            laravel::abort_if(!valid, 412)?;
            if matches!(action, FriendshipChange::Accept) {
                let accepted = Self::accept_locked(viewer, id).await?;
                let offer = if web && accepted.is_some() {
                    TripPolicy::accepted_offer(viewer, id).await?
                } else {
                    None
                };
                return Ok((accepted, offer));
            }
            Self::end_locked(viewer, id).await?;
            Ok((None, None))
        })
        .await
    }

    /// Lock the users of an observed friendship. The named peer must be on the other end of the actual ID.
    pub(crate) async fn lock_users_for(viewer: u64, id: i64, username: &str) -> laravel::Result<Option<i64>> {
        let peer = db::query!(
            "SELECT u.id FROM friendships f
               JOIN users u ON u.id = CASE WHEN f.requester_id = {viewer} THEN f.addressee_id ELSE f.requester_id END
              WHERE f.id = {id} AND (f.requester_id = {viewer} OR f.addressee_id = {viewer})
                AND u.username = {username}"
        )
        .select_one_as::<i64>()
        .await?;
        let Some(peer) = peer else { return Ok(None) };
        Ok(lock_pair_as(viewer, peer, username).await?.then_some(peer))
    }

    /// Lock the friendship row and rebind the username after the caller has locked the two users.
    pub(crate) async fn lock_for_pair(
        viewer: u64,
        peer: i64,
        id: i64,
        username: &str,
    ) -> laravel::Result<Option<Friendship>> {
        db::query!(
            "SELECT f.id, f.requester_id, f.state, f.accepted_at, f.created_at, u.name AS other_name,
                    u.username AS other_username
               FROM friendships f JOIN users u ON u.id = {peer}
              WHERE f.id = {id} AND u.username = {username}
                AND ((f.requester_id = {viewer} AND f.addressee_id = {peer})
                                  OR (f.requester_id = {peer} AND f.addressee_id = {viewer}))
              FOR UPDATE OF f"
        )
        .select_one_as::<Friendship>()
        .await
    }

    /// Lock every friendship and request of `account`, which is being deleted. A grant that is being written to it
    /// commits first, and no new one can be. The account itself is already locked.
    pub(crate) async fn lock_all_of(account: u64) -> laravel::Result<()> {
        db::query!(
            "SELECT id FROM friendships WHERE requester_id = {account} OR addressee_id = {account}
              ORDER BY id FOR UPDATE"
        )
        .select_as::<i64>()
        .await?;

        Ok(())
    }

    /// [`lock_all_of`](Self::lock_all_of) for several accounts that are deleted together, in one statement: a
    /// sign-out takes a walk's friendships by their own numbers, whichever account each one leads to.
    pub(crate) async fn lock_all_of_each(accounts: &[i64]) -> laravel::Result<()> {
        let accounts = serde_json::to_string(accounts)?;
        db::query!(
            "SELECT id FROM friendships
              WHERE requester_id IN (SELECT jsonb_array_elements_text({accounts}::jsonb)::bigint)
                 OR addressee_id IN (SELECT jsonb_array_elements_text({accounts}::jsonb)::bigint)
              ORDER BY id FOR UPDATE"
        )
        .select_as::<i64>()
        .await?;

        Ok(())
    }

    /// Pin every accepted recipient until the ordinary share write commits. The trip is already locked.
    pub(crate) async fn lock_accepted_among(viewer: u64, ids: &[i64]) -> laravel::Result<Vec<i64>> {
        // The foreign key would take this lock too late if a removal won between validation and insertion.
        db::query!(
            "SELECT f.id FROM friendships f JOIN friends_of({viewer}) a ON a.friendship_id = f.id
              WHERE f.id IN ({...ids}) ORDER BY f.id FOR KEY SHARE OF f"
        )
        .select_as::<i64>()
        .await
    }

    /// The ids of `viewer`'s accepted friendships among `ids` (blocks excluded): the ones a trip may be shared with.
    pub async fn accepted_among(viewer: u64, ids: &[i64]) -> laravel::Result<Vec<i64>> {
        db::query!("SELECT friendship_id FROM friends_of({viewer}) WHERE friendship_id IN ({...ids})")
            .select_as::<i64>()
            .await
    }
}

/// Resolve an exact username and recheck it after locking the pair so a rename cannot change the target.
pub(crate) async fn lock_named_pair(viewer: u64, username: &str) -> laravel::Result<Option<i64>> {
    let peer = db::query!("SELECT id FROM users WHERE username = {username} AND id <> {viewer}")
        .select_one_as::<i64>()
        .await?;
    let Some(peer) = peer else { return Ok(None) };
    Ok(lock_pair_as(viewer, peer, username).await?.then_some(peer))
}

async fn lock_pair_as(viewer: u64, peer: i64, username: &str) -> laravel::Result<bool> {
    let locked = locked_pair(viewer, peer).await?;
    Ok(locked.len() == 2 && locked.iter().any(|user| user.id == peer && user.username == username))
}

#[derive(FromRow)]
struct PairUser {
    id: i64,
    username: String,
}

async fn locked_pair(first: u64, second: i64) -> laravel::Result<Vec<PairUser>> {
    db::query!("SELECT id, username FROM users WHERE id IN ({first}, {second}) ORDER BY id FOR NO KEY UPDATE")
        .select_as::<PairUser>()
        .await
}

/// Locks the two accounts of a pair for the rest of the transaction, the lower id first, so that the things that
/// decide what may exist between them (asking, blocking) happen one after the other and never at the same moment:
/// without it a block and a request that meet leave a request **from the blocked account** next to the block.
/// `FOR NO KEY UPDATE` lets inserts that only reference the rows (a trip, a token) go on, but any update of either
/// user row waits for this transaction, which is short; the fixed order keeps two transactions that lock the same
/// pair from waiting on each other for ever.
///
/// `false` when fewer than two rows were locked: one of the accounts was deleted since the caller found it, and
/// the caller answers with its one refusal (inserting a row that names it would be a foreign-key error). The race
/// this closes needs two committed transactions, so it was proved against a real server, not in a test.
pub async fn lock_pair(first: u64, second: i64) -> laravel::Result<bool> {
    Ok(locked_pair(first, second).await?.len() == 2)
}

/// The trips with a `friend` share addressed to friendship `id`, if `viewer` is one of its accounts: what its end
/// leaves cuts behind for.
pub(crate) async fn shared_trips_of(viewer: u64, id: i64) -> laravel::Result<Vec<i64>> {
    db::query!(
        "SELECT DISTINCT s.trip_id FROM trip_shares s JOIN friendships f ON f.id = s.friendship_id
          WHERE f.id = {id} AND (f.requester_id = {viewer} OR f.addressee_id = {viewer})"
    )
    .select_as::<i64>()
    .await
}

/// The locked relationship and its direction for a conditional request or block.
#[derive(FromRow)]
pub(crate) struct Existing {
    id: i64,
    requester_id: i64,
    state: String,
}

impl Existing {
    /// Lock the current friendship for two users who are already locked.
    pub(crate) async fn lock(viewer: u64, peer: i64) -> laravel::Result<Option<Self>> {
        db::query!(
            "SELECT id, requester_id, state FROM friendships
              WHERE (requester_id = {viewer} AND addressee_id = {peer})
                 OR (requester_id = {peer} AND addressee_id = {viewer})
              FOR UPDATE"
        )
        .select_one_as::<Self>()
        .await
    }

    /// Compare the identity, state and direction observed by the viewer.
    pub(crate) fn matches(&self, viewer: u64, id: i64, state: &str, direction: &str) -> bool {
        let observed_direction = if u64::try_from(self.requester_id) == Ok(viewer) {
            "outgoing"
        } else {
            "incoming"
        };
        self.id == id && self.state == state && observed_direction == direction
    }
}
