//! The ways someone other than the owner may read a trip (`docs/app-api.md`, "Sharing").
//!
//! A share is a row of `trip_shares`: a `link` (a random code that works without an account), a `friend` share
//! (one friendship), an `all_friends` share (every friend, now and later) or a `view` code (the ten-minute code
//! that opens the trip page in the app, the owner's whole trip, never listed). **Who may read what** is decided in
//! two places that mean the same thing and are tested against each other: the friends' side by the SQL functions
//! `friends_of` and `trip_shares_readable_by` and by [`TripShare::friend_reading`], the codes' side by
//! [`TripShare::code_reading`]. `TripPolicy::reading` (`models::trip`) is the one door every read of a trip uses.
//!
//! The partial unique indexes and `ON CONFLICT` keep a current grant's ID and creation time when its
//! settings change. Replacing an expired finite grant gives it a fresh ID and creation time. If the
//! viewer kept access through an overlapping grant, the existing activity remains. Grant mutations and
//! `models::trip_cut::follow_shares` run in one transaction under the trip's lock.

use laravel::db::{self, FromRow};
use laravel::model::{BelongsTo, create, model};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::{Timestamp, ToSpan};
use serde::{Deserialize, Serialize};

use crate::models::Trip;
use crate::support::time::iso;

/// What kind of share a row is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum ShareKind {
    /// A random address that works without an account, and can expire.
    Link,
    /// One friend, by the friendship.
    Friend,
    /// Every friend, now and later.
    AllFriends,
    /// The ten-minute code of `POST trips/{uuid}/view`: the owner's whole trip, no GPX, never listed.
    View,
}

/// One share of one trip. A row is in force until its `expires_at` (none: for ever), or until it is
/// withdrawn, which deletes it; a trip's rows go with the trip.
#[model]
pub struct TripShare {
    /// The share's own identifier.
    pub id: Uuid,
    /// The trip it is on.
    pub trip_id: u64,
    /// The trip's owner, kept here so that the shares an account may read are found from its friendships.
    pub owner_id: u64,
    pub kind: ShareKind,
    /// 22 letters and digits from the operating system's random source: what a `link` or a `view` is opened
    /// by. Unique, so that the lookup by code is one index probe. `None` for the kinds that have none.
    pub code: Option<String>,
    /// The friendship a `friend` share is addressed to; the share ends with it.
    pub friendship_id: Option<u64>,
    /// How much of each end the share cuts, in metres along the track.
    #[default]
    pub hide_ends_m: i16,
    /// Whether the share allows the GPX download.
    #[default]
    pub gpx: bool,
    /// When it stops working; none for ever.
    pub expires_at: Option<Timestamp>,
    /// When it was made: "shared at" of the friends' list.
    pub created_at: Timestamp,
    /// When it was last changed.
    pub updated_at: Timestamp,

    #[belongs_to]
    pub trip: BelongsTo<Trip>,
}

/// How a reader other than the owner may read a trip.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sharing {
    /// Metres hidden at each end.
    pub hide_ends_m: i16,
    /// Whether the GPX download is allowed.
    pub gpx: bool,
    /// What `access` says in the answer: `friend` or `link`.
    pub access: &'static str,
    /// An open viewer must retire its authorized geometry even if the socket goes away.
    pub expires_at: Option<Timestamp>,
    /// It was read by a `view` code, which an app opens its owner's own trip with. The code stops opening the page after
    /// ten minutes, and a page that is open by then keeps the trip: nobody has withdrawn it.
    pub own_view: bool,
}

/// An observed direct grant, without any share links or unrelated recipients.
#[derive(Debug, FromRow, Serialize)]
pub(crate) struct DirectGrant {
    /// The share's identifier.
    pub id: Uuid,
    /// Metres hidden at each end.
    pub hide_ends_m: i16,
    /// Whether the recipient may download GPX.
    pub gpx: bool,
    /// The PostgreSQL row version identifies replacements even within one timestamp tick.
    pub version: String,
    /// Conditional changes must still belong to this interval after deferred wakeups.
    #[serde(skip)]
    pub expires_at: Option<Timestamp>,
}

#[derive(FromRow)]
struct SharingRow {
    expires_at: Option<Timestamp>,
    hide_ends_m: i16,
    gpx: bool,
}

/// A share as `GET trips/{uuid}/shares` lists it, with the friend it is addressed to.
#[derive(Debug, FromRow)]
pub struct ShareRow {
    /// The share's own identifier, what `PATCH` and `DELETE trips/{uuid}/shares/{id}` name.
    pub id: Uuid,
    /// `link`, `friend`, `all_friends` or `view`, as stored.
    pub kind: String,
    /// The code of a `link` or a `view`; none for the other kinds.
    pub code: Option<String>,
    /// Metres hidden at each end.
    pub hide_ends_m: i16,
    /// Whether the GPX download is allowed.
    pub gpx: bool,
    /// When the share was made.
    pub created_at: Timestamp,
    /// When the share stops working; none for ever.
    pub expires_at: Option<Timestamp>,
    /// The friendship a `friend` share is addressed to.
    pub friendship_id: Option<i64>,
    /// The friend's display name, from the user row of the friendship's other end.
    pub friend_name: Option<String>,
    /// The friend's username.
    pub friend_username: Option<String>,
}

/// The friend a `friend` share is addressed to, as the contract writes it: `id` is the friendship's.
#[derive(Debug, Serialize)]
pub struct FriendJson {
    /// The friendship's number.
    pub id: i64,
    /// The friend's display name.
    pub name: String,
    /// The friend's username.
    pub username: String,
}

/// A share as an answer shows it (`docs/app-api.md`, "A share"). A key with no value is left out.
#[derive(Debug, Serialize)]
pub struct ShareJson {
    /// The share's identifier.
    pub id: String,
    /// `link`, `friend`, `all_friends` or `view`.
    pub kind: String,
    /// The code of a link or a view.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// A link's address (`APP_URL` and `/t/{code}`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Who a `friend` share is addressed to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub friend: Option<FriendJson>,
    /// Metres hidden at each end.
    pub hide_ends_m: i16,
    /// Whether the GPX download is allowed.
    pub gpx: bool,
    /// When the share was made, as the contract writes a time.
    pub created_at: String,
    /// When it stops working; left out for ever.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

impl ShareRow {
    /// The share as the contract writes it. `url` is a link's address, from `APP_URL`.
    pub fn json(&self) -> ShareJson {
        let config = laravel::config();
        let base = config.app.url.trim_end_matches('/');
        let friend = match (self.friendship_id, &self.friend_name, &self.friend_username) {
            (Some(id), Some(name), Some(username)) => Some(FriendJson {
                id,
                name: name.clone(),
                username: username.clone(),
            }),
            _ => None,
        };

        ShareJson {
            id: self.id.to_string(),
            kind: self.kind.clone(),
            url: self.code.as_ref().map(|code| format!("{base}/t/{code}")),
            code: self.code.clone(),
            friend,
            hide_ends_m: self.hide_ends_m,
            gpx: self.gpx,
            created_at: iso(self.created_at),
            expires_at: self.expires_at.map(iso),
        }
    }
}

impl TripShare {
    /// The length of a code: 22 of 62 letters and digits is about 131 bits (the contract's choice).
    pub const CODE_LENGTH: usize = 22;

    /// How long a `view` code works, from the request.
    pub const VIEW_MINUTES: i64 = 10;

    /// Makes the code that opens the trip page of `trip` for its owner: valid for [`VIEW_MINUTES`](Self::VIEW_MINUTES),
    /// the whole trip (nothing hidden) and no GPX. The trip's earlier view codes that have run out are removed
    /// on the way, so that a person who presses the button all day leaves no rows behind.
    pub async fn issue_view(trip: &Trip) -> laravel::Result<TripShare> {
        let trip_id = trip.id;
        let now = laravel::now().timestamp();
        let kind = ShareKind::View;

        db::query!("DELETE FROM trip_shares WHERE trip_id = {trip_id} AND kind = {kind} AND expires_at <= {now}")
            .delete()
            .await?;

        create!(TripShare {
            trip: trip,
            owner_id: trip.user_id,
            kind: ShareKind::View,
            code: Some(laravel::str::random(Self::CODE_LENGTH)),
            hide_ends_m: 0,
            gpx: false,
            expires_at: Some(now + Self::VIEW_MINUTES.minutes()),
        })
        .await
    }

    /// Whether deleting this trip would remove any stored grant, including hidden or expired codes.
    pub async fn any_for(trip: &Trip) -> laravel::Result<bool> {
        Self::query().filter(Self::trip_id.eq(trip.id)).exists().await
    }

    /// Read the accepted recipient and their optional grant in one snapshot. A missing recipient is a stale request.
    pub(crate) async fn direct_grant_for(
        trip: &Trip,
        friendship_id: i64,
        username: &str,
    ) -> laravel::Result<Option<serde_json::Value>> {
        #[derive(FromRow)]
        struct Snapshot {
            share: Option<serde_json::Value>,
        }

        let (owner, trip_id) = (trip.user_id, trip.id);
        let snapshot = db::query!(
            "SELECT CASE WHEN s.id IS NOT NULL THEN jsonb_build_object(
                        'id', s.id, 'hide_ends_m', s.hide_ends_m, 'gpx', s.gpx, 'version', s.xmin::text)
                    END AS share
               FROM friends_of({owner}) f
               JOIN users u ON u.id = f.friend_id AND u.username = {username}
               JOIN trips t ON t.id = {trip_id} AND t.user_id = {owner}
               LEFT JOIN trip_shares s ON s.trip_id = t.id AND s.friendship_id = f.friendship_id AND s.kind = 'friend'
                  AND (s.expires_at IS NULL OR s.expires_at > statement_timestamp())
              WHERE f.friendship_id = {friendship_id}"
        )
        .select_one_as::<Snapshot>()
        .await?
        .or_abort(412)?;
        Ok(snapshot.share)
    }

    /// The active grant for precisely this trip and friendship, using the direct share's unique index.
    pub(crate) async fn direct_grant(trip_id: u64, friendship_id: i64) -> laravel::Result<Option<DirectGrant>> {
        db::query!(
            "SELECT id, hide_ends_m, gpx, xmin::text AS version, expires_at FROM trip_shares
              WHERE trip_id = {trip_id} AND friendship_id = {friendship_id} AND kind = 'friend'
                AND (expires_at IS NULL OR expires_at > statement_timestamp())"
        )
        .select_one_as::<DirectGrant>()
        .await
    }

    /// The web sheet's selected grants under the trip lock, sorted by UUID. An empty target list
    /// denotes the one group grant. Absence is also a precondition.
    pub(crate) async fn observed_grants(trip: &Trip, friends: &[i64]) -> laravel::Result<String> {
        let id = trip.id;
        let all = friends.is_empty();
        let targets = if all { &[0][..] } else { friends };
        let now = laravel::now().timestamp();
        Ok(db::query!(
            "SELECT COALESCE(
                        string_agg(id::text || ':' || hide_ends_m::text || ':' || gpx::text, ',' ORDER BY id),
                        'none')
             FROM trip_shares WHERE trip_id = {id} AND (expires_at IS NULL OR expires_at > {now})
               AND (({all} AND kind = 'all_friends')
                 OR (NOT {all} AND kind = 'friend' AND friendship_id IN ({...targets})))"
        )
        .scalar::<String>()
        .await?
        .expect("aggregate returns one row"))
    }

    /// The shares of `trip` in force, newest first: every kind but the view code (never listed), and none that
    /// has expired.
    pub async fn in_force(trip: &Trip) -> laravel::Result<Vec<ShareRow>> {
        let (trip_id, owner_id, now) = (trip.id, trip.user_id, laravel::now().timestamp());

        db::query!(
            "SELECT s.id, s.kind, s.code, s.hide_ends_m, s.gpx, s.created_at, s.expires_at, s.friendship_id,
                    u.name AS friend_name, u.username AS friend_username
               FROM trip_shares s
               LEFT JOIN friendships f ON f.id = s.friendship_id
               LEFT JOIN users u
                      ON u.id = CASE WHEN f.requester_id = {owner_id} THEN f.addressee_id ELSE f.requester_id END
              WHERE s.trip_id = {trip_id} AND s.kind <> 'view' AND (s.expires_at IS NULL OR s.expires_at > {now})
              ORDER BY s.created_at DESC, s.id"
        )
        .select_as::<ShareRow>()
        .await
    }

    /// One share of `trip` that its owner may change or withdraw: not a view code, and expired or not (a
    /// link that ran out may be given more days).
    pub async fn of_trip(trip: &Trip, id: Uuid) -> laravel::Result<Option<ShareRow>> {
        Ok(Self::among(trip, &[id]).await?.pop())
    }

    /// The same for each of `ids`, read at once and in their order; one that is not there is left out.
    pub async fn among(trip: &Trip, ids: &[Uuid]) -> laravel::Result<Vec<ShareRow>> {
        let (trip_id, owner_id) = (trip.id, trip.user_id);

        let mut rows = db::query!(
            "SELECT s.id, s.kind, s.code, s.hide_ends_m, s.gpx, s.created_at, s.expires_at, s.friendship_id,
                    u.name AS friend_name, u.username AS friend_username
               FROM trip_shares s
               LEFT JOIN friendships f ON f.id = s.friendship_id
               LEFT JOIN users u
                      ON u.id = CASE WHEN f.requester_id = {owner_id} THEN f.addressee_id ELSE f.requester_id END
              WHERE s.trip_id = {trip_id} AND s.id IN ({...ids}) AND s.kind <> 'view'"
        )
        .select_as::<ShareRow>()
        .await?;
        rows.sort_by_key(|row| ids.iter().position(|id| *id == row.id));

        Ok(rows)
    }

    /// Makes a link: a new code every time.
    pub async fn make_link(
        trip: &Trip,
        hide_ends_m: i16,
        gpx: bool,
        expires_at: Option<Timestamp>,
    ) -> laravel::Result<Uuid> {
        let (id, trip_id, owner_id) = (laravel::str::uuid(), trip.id, trip.user_id);
        let code = laravel::str::random(Self::CODE_LENGTH);
        let now = laravel::now().timestamp();

        db::query!(
            "INSERT INTO trip_shares (id, trip_id, owner_id, kind, code, hide_ends_m, gpx, expires_at,
                                      created_at, updated_at)
             VALUES ({id}, {trip_id}, {owner_id}, 'link', {code}, {hide_ends_m}, {gpx}, {expires_at}, {now}, {now})"
        )
        .insert()
        .await?;

        Ok(id)
    }

    /// Shares with each of `friendships` (none of them twice, at most the 50 of one request) in one statement, and
    /// returns the shares' ids in the same order. Only an unbroken grant keeps its identity, creation time and
    /// visibility transaction.
    pub async fn make_friends(
        trip: &Trip,
        friendships: &[i64],
        hide_ends_m: i16,
        gpx: bool,
    ) -> laravel::Result<Vec<Uuid>> {
        struct Row {
            id: Uuid,
            trip_id: u64,
            owner_id: u64,
            kind: &'static str,
            friendship_id: i64,
            hide_ends_m: i16,
            gpx: bool,
            made_at: Timestamp,
        }
        #[derive(FromRow)]
        struct Made {
            id: Uuid,
            friendship_id: i64,
        }

        let now = laravel::now().timestamp();
        let rows: Vec<Row> = friendships
            .iter()
            .zip((0_i64..friendships.len() as i64).rev())
            .map(|(&friendship_id, later)| Row {
                id: laravel::str::uuid(),
                trip_id: trip.id,
                owner_id: trip.user_id,
                kind: "friend",
                friendship_id,
                hide_ends_m,
                gpx,
                // The owner's list is ordered by age: a microsecond apart, the friend named last is the newest.
                made_at: now - later.microseconds(),
            })
            .collect();
        if rows.is_empty() {
            return Ok(Vec::new());
        }

        let made = db::query!(
            "INSERT INTO trip_shares (id, trip_id, owner_id, kind, friendship_id, hide_ends_m, gpx,
                                      created_at, updated_at)
             VALUES {...rows(id, trip_id, owner_id, kind, friendship_id, hide_ends_m, gpx, made_at, made_at)}
             ON CONFLICT (trip_id, friendship_id) WHERE kind = 'friend'
             DO UPDATE SET hide_ends_m = EXCLUDED.hide_ends_m, gpx = EXCLUDED.gpx, updated_at = EXCLUDED.updated_at,
                id = CASE WHEN trip_shares.expires_at <= statement_timestamp() THEN EXCLUDED.id ELSE trip_shares.id END,
                created_at = CASE WHEN trip_shares.expires_at <= statement_timestamp()
                                  THEN EXCLUDED.created_at ELSE trip_shares.created_at END,
                granted_by = CASE WHEN trip_shares.expires_at <= statement_timestamp()
                                  THEN EXCLUDED.granted_by ELSE trip_shares.granted_by END,
                expires_at = CASE WHEN trip_shares.expires_at > statement_timestamp() THEN trip_shares.expires_at END
             RETURNING id, friendship_id"
        )
        .insert_returning_all_as::<Made>()
        .await?;

        // The database promises no order for the rows it returns.
        Ok(friendships
            .iter()
            .map(|friendship| {
                made.iter()
                    .find(|row| row.friendship_id == *friendship)
                    .expect("the share was inserted or updated")
                    .id
            })
            .collect())
    }

    /// Like a direct share, a group grant starts a new interval if the stored grant has expired.
    pub async fn make_all_friends(trip: &Trip, hide_ends_m: i16, gpx: bool) -> laravel::Result<Uuid> {
        let (id, trip_id, owner_id) = (laravel::str::uuid(), trip.id, trip.user_id);
        let now = laravel::now().timestamp();

        let kept = db::query!(
            "INSERT INTO trip_shares (id, trip_id, owner_id, kind, hide_ends_m, gpx, created_at, updated_at)
             VALUES ({id}, {trip_id}, {owner_id}, 'all_friends', {hide_ends_m}, {gpx}, {now}, {now})
             ON CONFLICT (trip_id) WHERE kind = 'all_friends'
             DO UPDATE SET hide_ends_m = EXCLUDED.hide_ends_m, gpx = EXCLUDED.gpx, updated_at = EXCLUDED.updated_at,
                id = CASE WHEN trip_shares.expires_at <= statement_timestamp() THEN EXCLUDED.id ELSE trip_shares.id END,
                created_at = CASE WHEN trip_shares.expires_at <= statement_timestamp()
                                  THEN EXCLUDED.created_at ELSE trip_shares.created_at END,
                granted_by = CASE WHEN trip_shares.expires_at <= statement_timestamp()
                                  THEN EXCLUDED.granted_by ELSE trip_shares.granted_by END,
                expires_at = CASE WHEN trip_shares.expires_at > statement_timestamp() THEN trip_shares.expires_at END
             RETURNING id"
        )
        .select_one_as::<Uuid>()
        .await?;

        Ok(kept.expect("the share was inserted or updated"))
    }

    /// Changes what the request sent of a share: the settings, and for a link the expiry. `expires_at` is the new
    /// moment (`Some(None)` for "never"), left alone when `None`.
    pub async fn change(
        id: Uuid,
        hide_ends_m: Option<i16>,
        gpx: Option<bool>,
        expires_at: Option<Option<Timestamp>>,
    ) -> laravel::Result<()> {
        if hide_ends_m.is_none() && gpx.is_none() && expires_at.is_none() {
            return Ok(());
        }
        let now = laravel::now().timestamp();
        let (new_expiry, expires_at) = (expires_at.is_some(), expires_at.flatten());
        // One statement, so that the row's deferred trigger is queued once however much changes.
        db::query!(
            "UPDATE trip_shares
                SET hide_ends_m = COALESCE({hide_ends_m}, hide_ends_m),
                    gpx = COALESCE({gpx}, gpx),
                    expires_at = CASE WHEN {new_expiry} THEN {expires_at} ELSE expires_at END,
                    updated_at = {now}
              WHERE id = {id}"
        )
        .update()
        .await?;

        Ok(())
    }

    /// Withdraws a share: the row is deleted, so the next read of it is a `404` with no cache to wait for.
    pub async fn withdraw(id: Uuid) -> laravel::Result<()> {
        db::query!("DELETE FROM trip_shares WHERE id = {id}").delete().await?;

        Ok(())
    }

    /// How `viewer` may read the trip `trip_id` **as a friend**: through a `friend` share addressed to their
    /// friendship with the owner (which wins), or through the owner's `all_friends` share; the friendship must be
    /// accepted and neither may have blocked the other, and the trip must be finished. `None`: not at all. This is
    /// `trip_shares_readable_by` written for one trip (see the migration).
    pub async fn friend_reading(viewer: u64, trip_id: u64) -> laravel::Result<Option<Sharing>> {
        let row = db::query!(
            "SELECT s.hide_ends_m, s.gpx, s.expires_at
               FROM friends_of({viewer}) f
               JOIN trip_shares s ON s.trip_id = {trip_id} AND s.owner_id = f.friend_id
                AND (s.expires_at IS NULL OR s.expires_at > statement_timestamp())
                AND ((s.kind = 'friend' AND s.friendship_id = f.friendship_id) OR s.kind = 'all_friends')
               JOIN trips t ON t.id = s.trip_id AND t.ended_at IS NOT NULL
              ORDER BY (s.kind = 'friend') DESC
              LIMIT 1"
        )
        .select_one_as::<SharingRow>()
        .await?;

        Ok(row.map(|row| Sharing {
            hide_ends_m: row.hide_ends_m,
            gpx: row.gpx,
            access: "friend",
            expires_at: row.expires_at,
            own_view: false,
        }))
    }

    /// The trip a `link` or `view` code opens, and how: the code must be in force (not withdrawn, not expired),
    /// the trip finished and its owner's account open: a ban shuts every code, and lifting it opens them again.
    /// Anyone may hold a code, an account that blocked or was blocked included.
    pub async fn code_reading(code: &str) -> laravel::Result<Option<(Trip, Sharing)>> {
        #[derive(FromRow)]
        struct CodeRow {
            expires_at: Option<Timestamp>,
            trip_id: i64,
            hide_ends_m: i16,
            gpx: bool,
            own_view: bool,
        }

        // A text that cannot be a code opens nothing, and is not asked about: PostgreSQL takes no NUL in a text, which
        // made a code with one in it a 500 and not the 404 of every dead code.
        if code.len() != Self::CODE_LENGTH || !code.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
            return Ok(None);
        }

        let now = laravel::now().timestamp();
        let row = db::query!(
            "SELECT s.trip_id, s.hide_ends_m, s.gpx, s.expires_at, s.kind = 'view' AS own_view
               FROM trip_shares s
               JOIN trips t ON t.id = s.trip_id AND t.ended_at IS NOT NULL
               JOIN users u ON u.id = t.user_id AND u.banned_at IS NULL
              WHERE s.code = {code} AND s.kind IN ('link', 'view') AND (s.expires_at IS NULL OR s.expires_at > {now})"
        )
        .select_one_as::<CodeRow>()
        .await?;
        let Some(row) = row else {
            return Ok(None);
        };
        let id = u64::try_from(row.trip_id).expect("a row number is not negative");

        Ok(Trip::find(id).await?.map(|trip| {
            (
                trip,
                Sharing {
                    hide_ends_m: row.hide_ends_m,
                    gpx: row.gpx,
                    access: "link",
                    expires_at: row.expires_at,
                    own_view: row.own_view,
                },
            )
        }))
    }
}
