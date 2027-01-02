//! The account of a person who uses TurLink.

use laravel::auth::{Authenticatable, RememberToken};
use laravel::db;
use laravel::hash::PasswordHash;
use laravel::mail::Address;
use laravel::model::{Faker, IntoCreate, create, factory, model, update};
use laravel::prelude::Enum;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::models::{ApiToken, DeletedCredential, Friendship, Kept, live_walk, trip_cut};

/// How many letters and digits a generated password has: 62 to the 16th is about 95 bits.
const NEW_PASSWORD_LENGTH: usize = 16;

/// What [`User::standing`] finds under the lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    /// Open, with the password it was checked against.
    AsChecked,
    /// The password is another one now, or the account is gone.
    PasswordChanged,
    /// An administrator has closed it.
    Banned,
}

/// The two maps of the layers panel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum MapLayer {
    /// Our own map.
    Outdoor,
    /// Esri's photographs under our trails and names.
    Satellite,
}

/// An account. A person logs in with the email address and the password (`src/http/handlers/sessions.rs`).
/// The password hash and the remember token are skipped when the model is serialised, and pages
/// are given a [`Profile`] and never the model itself.
#[model]
#[derive(Authenticatable)]
pub struct User {
    pub id: u64,
    pub name: String,
    /// The handle shown as `@username`: 3–24 of `a–z`, `0–9` and `_`, stored lower-case, unique.
    pub username: String,
    /// Stored lower-case, unique: the address the account logs in with.
    pub email: String,
    pub email_verified_at: Option<Timestamp>,
    #[serde(skip)]
    pub password: PasswordHash,
    #[serde(skip)]
    pub remember_token: Option<RememberToken>,
    /// How much of a trip's start and end a new share hides, in metres along the track (0 to 2000).
    #[default]
    pub share_hide_ends_m: i16,
    /// Whether a new share allows the GPX download.
    #[default]
    pub share_gpx: bool,
    /// How many days a new link lives (1 to 365); `None` is "never expires".
    #[default]
    pub share_link_days: Option<i16>,
    /// `false`: nobody can ask this account to be friends.
    #[default]
    pub accept_friend_requests: bool,
    /// Optional weight in kilograms, to one decimal place, for active calorie estimates.
    #[serde(skip)]
    pub weight_kg: Option<f64>,
    /// Optional height in whole centimetres.
    #[serde(skip)]
    pub height_cm: Option<i32>,
    /// When the account last called `POST trips/shared/seen`; trips shared after it are `new`. `None`: never.
    pub shared_seen_at: Option<Timestamp>,
    /// What the person chose in the map's layers panel ([`MapChoices`]), each `None` until it is chosen.
    pub map_layer: Option<MapLayer>,
    /// Catalogue and walker routes, independent of the base map's paths.
    pub map_routes: Option<bool>,
    pub map_tracks: Option<bool>,
    pub map_heat: Option<bool>,
    pub map_heat_friends: Option<bool>,
    pub map_paths: Option<bool>,
    pub map_contours: Option<bool>,
    pub map_huts: Option<bool>,
    pub map_peaks: Option<bool>,
    pub map_avalanche: Option<bool>,
    pub map_flood: Option<bool>,
    pub map_landslide: Option<bool>,
    /// Whether the account may enter `/admin`. Only `admin:grant` and `admin:revoke` change it, and on a developer's
    /// own site `dev:accounts`: no form and no API input names it.
    #[default]
    #[serde(skip)]
    pub is_admin: bool,
    /// When an administrator closed the account ([`ban`](Self::ban)); `None`: it is open. A closed account is
    /// found by neither guard (`http::guards`) and its public links read nothing (`TripShare::code_reading`).
    #[serde(skip)]
    pub banned_at: Option<Timestamp>,
    /// Why, for the administrator alone: shown in `/admin`, never logged, erased when the account is opened.
    #[serde(skip)]
    pub ban_note: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// What a page shows of the account it belongs to: the three things the person typed, and
/// nothing the server keeps about them (no id, no dates, nothing of the password).
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Profile<'a> {
    pub name: &'a str,
    pub username: &'a str,
    pub email: &'a str,
}

/// The account as the mobile app is told about it: a [`Profile`] and the account's number, which the
/// app keys what it stores by (`docs/app-api.md`, "The user, settings and badges"). Nothing else the server keeps.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct AppUser<'a> {
    pub id: u64,
    #[serde(flatten)]
    pub profile: Profile<'a>,
}

/// The owner's sharing defaults, friend preference and body measurements. Unset values are omitted.
#[derive(Debug, Serialize, PartialEq)]
pub struct Settings {
    pub share_hide_ends_m: i16,
    pub share_gpx: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub share_link_days: Option<i16>,
    pub accept_friend_requests: bool,
    /// Kilograms entered on My profile.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weight_kg: Option<f64>,
    /// Centimetres entered on My profile.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height_cm: Option<i32>,
}

/// What the person chose in the map's layers panel, on whichever device: **only** what was chosen, so that a
/// device keeps its own default for the rest (`docs/app-api.md`, "The map's choices").
#[derive(Debug, Default, Serialize, PartialEq, Eq)]
pub struct MapChoices {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layer: Option<MapLayer>,
    /// Whether to draw public routes. Omitted until the first choice.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routes: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tracks: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heat: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heat_friends: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contours: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub huts: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peaks: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avalanche: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flood: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub landslide: Option<bool>,
}

/// The settings as `GET me` answers them: [`Settings`], and under `map` what was chosen on the map. The profile
/// page shows no map, so it is given the first alone.
#[derive(Debug, Serialize, PartialEq)]
pub struct AllSettings {
    #[serde(flatten)]
    pub sharing: Settings,
    /// Left out while nothing has been chosen.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub map: Option<MapChoices>,
}

/// What waits for the account at the next start: two counts, each read from an
/// index (`friendships (addressee_id, state)`, and the share tables through `trip_shares_readable_by`).
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Badges {
    /// Friend requests made to this account that wait for an answer.
    pub friend_requests: u32,
    /// Trips a friend shared with this account since it last called `POST trips/shared/seen`.
    pub shared_trips: u32,
    /// Web-only comparison with the authorized finder list, never serialized as a badge.
    #[serde(skip)]
    pub shared_revision: Option<String>,
}

impl User {
    /// The account as its own pages may show it.
    pub fn profile(&self) -> Profile<'_> {
        Profile {
            name: &self.name,
            username: &self.username,
            email: &self.email,
        }
    }

    /// The account as an answer under `/api` shows it: `id`, `name`, `username`, `email`.
    pub fn for_app(&self) -> AppUser<'_> {
        AppUser {
            id: self.id,
            profile: self.profile(),
        }
    }

    /// Settings shown on the account's own profile page.
    pub fn settings(&self) -> Settings {
        Settings {
            share_hide_ends_m: self.share_hide_ends_m,
            share_gpx: self.share_gpx,
            share_link_days: self.share_link_days,
            accept_friend_requests: self.accept_friend_requests,
            weight_kg: self.weight_kg,
            height_cm: self.height_cm,
        }
    }

    /// Every setting of the account, as `GET me` answers them.
    pub fn all_settings(&self) -> AllSettings {
        let map = MapChoices {
            layer: self.map_layer,
            routes: self.map_routes,
            tracks: self.map_tracks,
            heat: self.map_heat,
            heat_friends: self.map_heat_friends,
            paths: self.map_paths,
            contours: self.map_contours,
            huts: self.map_huts,
            peaks: self.map_peaks,
            avalanche: self.map_avalanche,
            flood: self.map_flood,
            landslide: self.map_landslide,
        };

        AllSettings {
            sharing: self.settings(),
            map: (map != MapChoices::default()).then_some(map),
        }
    }

    /// What waits for the account: the requests made to it that it has not answered, and the trips shared with it
    /// since it last looked (the same trips, counted the same way, as `trips/shared` lists as `new`). One statement,
    /// two counts, neither of which reads a trip's points or its line.
    pub async fn badges(&self, check_shared: bool) -> laravel::Result<Badges> {
        #[derive(db::FromRow)]
        struct Counts {
            friend_requests: i64,
            shared_trips: i64,
            shared_revision: Option<String>,
        }

        let id = self.id;
        // Only a recording map needs this comparison. Match shared_with on the same badge query snapshot.
        let counts = if check_shared {
            db::query!(
                "SELECT (SELECT count(*) FROM friendships
                          WHERE addressee_id = {id} AND state = 'pending') AS friend_requests,
                        count(*) FILTER (WHERE r.unseen) AS shared_trips,
                        encode(sha256(convert_to({id}::text || ':' ||
                            string_agg(ROW(r.trip_id, r.share_id, r.hide_ends_m, r.gpx, s.expires_at, t.updated_at,
                                           t.next_seq, t.point_count)::text,
                                       ';' ORDER BY r.trip_id), 'UTF8')), 'hex') AS shared_revision
                   FROM trip_shares_with_seen({id}) r
                   JOIN trip_shares s ON s.id = r.share_id
                   JOIN trips t ON t.id = r.trip_id"
            )
            .select_one_as::<Counts>()
            .await?
        } else {
            db::query!(
                "SELECT (SELECT count(*) FROM friendships
                          WHERE addressee_id = {id} AND state = 'pending') AS friend_requests,
                        (SELECT count(*) FROM trip_shares_with_seen({id}) WHERE unseen) AS shared_trips,
                        NULL::text AS shared_revision"
            )
            .select_one_as::<Counts>()
            .await?
        }
        .expect("a count is a row");

        Ok(Badges {
            shared_revision: counts.shared_revision,
            friend_requests: u32::try_from(counts.friend_requests).unwrap_or(u32::MAX),
            shared_trips: u32::try_from(counts.shared_trips).unwrap_or(u32::MAX),
        })
    }

    /// Ends every way the account is signed in: its browsers, their sessions and its app tokens. Passkeys stay,
    /// and nothing is kept in [`DeletedCredential`], so the devices get the plain `401` and keep what they hold.
    /// The caller's own browser is signed out too, and logs in again if it is to stay.
    ///
    /// The account's row is written first: a sign-in being made at the same moment waits for it
    /// ([`standing`](Self::standing)) and is then removed or refused. A browser coming back on its cookie at that
    /// moment may still start a session, which names a row that is gone and ends at its next request.
    pub async fn end_sign_ins(user_id: u64) -> laravel::Result<()> {
        Self::end_sign_ins_but(user_id, Kept::None).await
    }

    /// [`end_sign_ins`](Self::end_sign_ins) that leaves alone the sign-in that asks for every other one to end
    /// (`SignIn::end_others_of_app`, `SignIn::end_others_of_browser`).
    pub(crate) async fn end_sign_ins_but(user_id: u64, kept: Kept<'_>) -> laravel::Result<()> {
        let (token, row, session) = match kept {
            Kept::None => (None, None, None),
            Kept::App(token) => (Some(token), None, None),
            Kept::Browser { row, session } => (None, Some(row), Some(session)),
        };

        db::transaction(async |_| {
            // Nothing reads the token any more. Writing it takes the lock, and ends the remember cookies of the
            // release before this one, should it run again.
            db::query!("UPDATE users SET remember_token = NULL WHERE id = {user_id}")
                .update()
                .await?;
            let mut ending = ApiToken::lock_all_of(user_id).await?;
            ending.retain(|id| u64::try_from(*id).ok() != token);
            ApiToken::lock_walks_of(&ending).await?;
            db::query!("DELETE FROM sessions WHERE user_id = {user_id} AND id IS DISTINCT FROM {session}")
                .delete()
                .await?;
            db::query!("DELETE FROM browser_sign_ins WHERE user_id = {user_id} AND id IS DISTINCT FROM {row}")
                .delete()
                .await?;
            db::query!("DELETE FROM api_tokens WHERE user_id = {user_id} AND id IS DISTINCT FROM {token}")
                .delete()
                .await?;

            Ok(())
        })
        .await
    }

    /// A password nobody has chosen, to be handed to the person once: by an administrator in `/admin`, or by
    /// `account:password` on the server.
    pub fn new_password() -> String {
        laravel::str::random(NEW_PASSWORD_LENGTH)
    }

    /// Whether an administrator has closed the account.
    pub fn is_banned(&self) -> bool {
        self.banned_at.is_some()
    }

    /// Locks the account's row until the transaction ends, and says what it is now. What was checked against the
    /// loaded `User` (a new password, a new token) goes on only when it is [`Standing::AsChecked`]: a password
    /// changed meanwhile must not be written over, nor be followed by a token for the old one, and a ban
    /// committed meanwhile must not be followed by a token at all.
    pub async fn standing(&self) -> laravel::Result<Standing> {
        Ok(self.standing_with_address(false).await?.0)
    }

    /// A security notice needs the verified address at the moment of the change. A concurrent
    /// profile update may have changed it since authentication. Read it under the same row lock.
    pub(crate) async fn standing_with_address(&self, for_notice: bool) -> laravel::Result<(Standing, Option<String>)> {
        #[derive(db::FromRow)]
        struct Row {
            unchanged: bool,
            banned: bool,
            verified_address: Option<String>,
        }

        let (id, password) = (self.id, self.password.as_str());
        let row = db::query!(
            "SELECT password = {password} AS unchanged, banned_at IS NOT NULL AS banned,
                    CASE WHEN {for_notice} AND email_verified_at IS NOT NULL THEN email END AS verified_address
               FROM users WHERE id = {id} FOR NO KEY UPDATE"
        )
        .select_one_as::<Row>()
        .await?;

        Ok(match row {
            Some(Row { banned: true, .. }) => (Standing::Banned, None),
            Some(row) if row.unchanged => (Standing::AsChecked, row.verified_address),
            // A deleted account reads like a changed password: what was checked no longer holds.
            _ => (Standing::PasswordChanged, None),
        })
    }

    /// Closes the account: marks it, stops the live walks it shares and ends every sign-in, in one transaction.
    /// Trips, friendships and shares stay; its public links read nothing while it is closed.
    ///
    /// The caller holds the account's row (`users::editable`), so the locks are taken in the order of
    /// `models::friendship`: the account, its apps' tokens, its trips, their friendships, their sources.
    pub async fn ban(&mut self, note: Option<String>) -> laravel::Result<()> {
        db::transaction(async |_| {
            let id = self.id;
            let now = Some(laravel::now().timestamp());
            update!(self {
                banned_at: now,
                ban_note: note
            })
            .await?;
            // Before any walk: a logout holds its token while it waits for the walk that token keeps shared.
            ApiToken::lock_all_of(id).await?;
            live_walk::stop_all(id).await?;
            Self::end_sign_ins(id).await
        })
        .await
    }

    /// Opens a closed account again and erases the note. Sign-ins end once more: a request that was being
    /// let in as the ban committed may have saved a session since, which must not come alive now.
    pub async fn unban(&mut self) -> laravel::Result<()> {
        db::transaction(async |_| {
            let id = self.id;
            update!(self {
                banned_at: None::<Timestamp>,
                ban_note: None::<String>
            })
            .await?;
            Self::end_sign_ins(id).await
        })
        .await
    }

    /// The first lock of [`erase`](Self::erase), held until the transaction ends. Group grants take the shared
    /// side before the owner lock, so whoever locks an account's row and then erases it takes this one first.
    pub async fn lock_before_erase() -> laravel::Result<()> {
        db::query!("SELECT pg_advisory_xact_lock('social_activity'::regclass::int, 1)")
            .statement()
            .await?;

        Ok(())
    }

    /// What erasing several accounts in one transaction takes before the first [`erase`](Self::erase), after
    /// [`lock_before_erase`](Self::lock_before_erase): every account's row, then all their tokens, then all their
    /// friendships, each by its own number. One account at a time would come to the next one's row and tokens with
    /// the first one's trips already locked, going back in the order of `models::friendship`.
    pub async fn lock_all_before_erase(ids: &[i64]) -> laravel::Result<()> {
        let accounts = serde_json::to_string(ids)?;
        db::query!(
            "SELECT id FROM users WHERE id IN (SELECT jsonb_array_elements_text({accounts}::jsonb)::bigint)
              ORDER BY id FOR UPDATE"
        )
        .select_as::<i64>()
        .await?;
        ApiToken::lock_all_of_each(ids).await?;
        Friendship::lock_all_of_each(ids).await
    }

    /// Deletes the account for good, in one transaction: the hashes of its apps' and browsers' tokens are kept
    /// for 90 days ([`DeletedCredential`]) so that its other devices are told (none for a banned account), then
    /// its sessions (which hold an address and a browser name) and the account go, and whatever has a foreign
    /// key to it with it (tokens, browsers' sign-ins, passkeys, trips, shares, friendships and blocks).
    pub async fn erase(self) -> laravel::Result<()> {
        self.erase_with_routes(false).await
    }

    /// A published suggestion can stand on its own without the account. Never retain an unpublished submission.
    pub async fn erase_with_routes(self, remove_routes: bool) -> laravel::Result<()> {
        let id = self.id;

        db::transaction(async |_| {
            // Group grants take the shared side before the owner lock. Direct writes pin the friendship instead.
            Self::lock_before_erase().await?;
            // Serialize the peer snapshot and its cascade with pending requests and blocks.
            // Read under the lock: `self` may be older than a ban.
            let banned = db::query!("SELECT banned_at IS NOT NULL FROM users WHERE id = {id} FOR UPDATE")
                .scalar::<bool>()
                .await?
                .unwrap_or(false);
            // Before the friendships and the cascade, which takes tokens and trips in the order the tables were made.
            ApiToken::lock_all_of(id).await?;
            // A banned account keeps none. The ban ended its sign-ins, and one stored since by a request that
            // was inside at that moment must not be told `account_deleted`, which makes a browser erase the
            // walks it has not sent.
            if !banned {
                DeletedCredential::keep_of(id).await?;
            }
            db::query!("DELETE FROM sessions WHERE user_id = {id}").delete().await?;
            // Wait for the grants on their way to this account before listing their trips, as `Friendship::end` does.
            // One that committed only while the cascade waited would leave its cut behind.
            Friendship::lock_all_of(id).await?;
            // The friends' trips this account was shared with lose that share with the friendship (the cascade),
            // and the cuts only that share kept go the same way.
            let shared_with_them = db::query!(
                "SELECT DISTINCT s.trip_id FROM trip_shares s JOIN friendships f ON f.id = s.friendship_id
                  WHERE f.requester_id = {id} OR f.addressee_id = {id}"
            )
            .select_as::<i64>()
            .await?;
            // Removing a banned account must never bring its routes back into public view.
            let remove = remove_routes || banned;
            // What waits or was declined goes. What was published stays, without the name and the dates of the walk.
            db::query!("DELETE FROM route_suggestions WHERE submitted_by = {id} AND status <> 'accepted'")
                .delete()
                .await?;
            db::query!(
                "UPDATE route_suggestions SET editor = NULL, reason = NULL, changes = (
                     SELECT coalesce(jsonb_agg(CASE WHEN change->>'field' IN ('author', 'month', 'walked_on', 'duration_s')
                                THEN change || '{{\"before\":null,\"after\":null}}' ELSE change END ORDER BY n), '[]')
                       FROM jsonb_array_elements(changes) WITH ORDINALITY list(change, n))
                  WHERE submitted_by = {id}"
            )
            .statement()
            .await?;
            // Edits from before there were suggestions, on a route that has been removed since.
            db::query!(
                "UPDATE contributed_routes r SET latest_version = r.published_version
                   FROM contributed_route_versions v
                  WHERE v.id = r.latest_version AND v.submitted_by = {id} AND r.owner_id IS DISTINCT FROM {id}
                    AND v.base_revision IS NOT NULL AND v.status <> 'accepted' AND r.published_version IS NOT NULL"
            )
            .statement()
            .await?;
            db::query!(
                "DELETE FROM contributed_route_versions v USING contributed_routes r
                  WHERE r.id = v.route_id AND r.owner_id IS DISTINCT FROM {id} AND v.submitted_by = {id}
                    AND v.base_revision IS NOT NULL AND v.status <> 'accepted'"
            )
            .delete()
            .await?;
            db::query!(
                "UPDATE contributed_route_versions SET snapshot = snapshot - 'editor'
                  WHERE submitted_by = {id} AND base_revision IS NOT NULL AND status = 'accepted'"
            )
            .statement()
            .await?;
            db::query!(
                "UPDATE contributed_routes SET latest_version = published_version
                   WHERE owner_id = {id} AND published_version IS NOT NULL"
            )
            .statement()
            .await?;
            db::query!(
                "DELETE FROM contributed_routes WHERE owner_id = {id}
                   AND ({remove} OR withdrawn OR removed OR published_version IS NULL)"
            )
            .delete()
            .await?;
            db::query!(
                "DELETE FROM contributed_route_versions v USING contributed_routes r
                   WHERE r.owner_id = {id} AND r.id = v.route_id AND r.published_version <> v.id"
            )
            .delete()
            .await?;
            db::query!(
                "UPDATE contributed_route_versions v
                    SET snapshot = v.snapshot - 'author' - 'month' - 'walked_on' - 'duration_s'
                   FROM contributed_routes r WHERE r.owner_id = {id} AND r.published_version = v.id"
            )
            .statement()
            .await?;
            self.delete().await?;
            // A fresh statement after the cascade sees a direct grant committed while deletion waited.
            // Audience and pair arrays have the same order. Keep the other recipients' read marks.
            db::query!(
                "DELETE FROM social_activity WHERE recipients @> ARRAY[{id}]::bigint[] AND cardinality(recipients) = 1"
            )
            .delete()
            .await?;
            db::query!(
                "UPDATE social_activity SET recipients = array_remove(recipients, {id}),
                    pairs = array_remove(pairs, pairs[array_position(recipients, {id})])
                WHERE recipients @> ARRAY[{id}]::bigint[]"
            )
            .update()
            .await?;
            trip_cut::prune(&shared_with_them).await?;

            Ok(())
        })
        .await
    }
}

/// How an email to an account is addressed (`mail::to(&user)`).
impl From<&User> for Address {
    fn from(user: &User) -> Self {
        Address::new(&user.email).with_name(&user.name)
    }
}

#[factory(User)]
pub struct UserFactory;

impl UserFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<User> {
        create!(User {
            name: fake.name(),
            // A letter and twelve of `a–z0–9`: always a valid username.
            username: format!("u{}", fake.unique().alphanumeric(12).to_lowercase()),
            email: fake.unique().email(),
            email_verified_at: laravel::now(),
            password: "password",
        })
    }
}
