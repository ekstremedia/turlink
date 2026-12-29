//! A trip: one recorded walk (`docs/app-api.md`, "Trips").
//!
//! The model holds a trip's summary and what the next batch of points starts from; the points are
//! `TripPoint`s and the simplified line is a row of `trip_lines`. Everything that changes a trip goes
//! through here, so that the rules live once:
//!
//! * [`Trip::receive`] stores a numbered batch under the trip's row lock and folds it into the totals
//!   without reading the points already stored;
//! * [`Trip::refold`] computes every number, the box and the line again from the stored points, when a trip
//!   ends and whenever points arrive or are deleted after that;
//! * [`Trip::delete_stretches`] deletes points by their numbers, [`Trip::trim`] cuts the ends off for good, and
//!   [`Trip::erase`] deletes the whole trip;
//! * [`Trip::name_from`] names a trip from the map tiles;
//! * [`Trip::recalculate_heights`] brings the height numbers of a saved trip up to the rule of today (`docs/map-screen.md`,
//!   R48), for the command `trips:recalculate-heights`.
//!
//! Who may change a trip is [`TripPolicy`]: the owner, and for everyone else a `404`. Who may **read** it, and how
//! much of it, is [`TripPolicy::reading`]: the one door every read of a trip goes through.

use std::sync::Arc;

use laravel::auth::{Access, policy};
use laravel::db;
use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::str::Uuid;
use laravel::task;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use turlink_core::hours::{Hour, Sensors, walk_hours};
use turlink_core::{Fix, Fold, Totals as CoreTotals, compute_stats, fold, trip_from_fixes, visible};

use crate::models::trip_share::{Sharing, TripShare};
use crate::models::{DeletedTrip, TripPoint, User, trip_cell, trip_cut};
use crate::support::time::{iso, timestamp};
use crate::support::{Locale, hex, place_names};

/// One recorded walk. See the migration (`create_trips_table`) for what each column is for.
#[model]
pub struct Trip {
    /// The row's own number; the API never shows it (a trip is named by its `uuid`).
    pub id: u64,
    /// Made by the device, a version 4 UUID, so that creating a trip is repeatable.
    pub uuid: Uuid,
    /// The account the trip belongs to.
    pub user_id: u64,
    /// Absent until the trip ends or a person names it.
    pub name: Option<String>,
    /// The owner's own words about the trip, in plain text. Only the full trip sends them.
    pub description: Option<String>,
    /// Whether the trip has marked places (`TripPlace`). A trip without any skips reading and measuring them.
    #[default]
    pub has_places: bool,
    /// A person typed the name: the server never replaces it.
    #[default]
    pub name_typed: bool,
    /// The language of the automatic name: `nb`, `nn`, `en` or `es`.
    #[default]
    pub lang: String,
    /// What was done on the trip; `walking` is the only value there is.
    #[default]
    pub activity: String,
    /// When the device began recording (UTC, to the millisecond).
    pub started_at: Timestamp,
    /// When the person ended it (UTC); absent while the trip is being recorded.
    pub ended_at: Option<Timestamp>,
    /// The device's offset from UTC when the trip began, in seconds: it decides the day in the automatic name.
    #[default]
    pub utc_offset_s: i32,
    /// Whether the owner wants the finished recording counted.
    #[default]
    pub in_stats: bool,
    /// How many points are stored (deleted ones are not counted).
    #[default]
    pub point_count: i32,
    /// The length of the track in metres, each segment on its own: a break adds nothing.
    #[default]
    pub distance_m: f64,
    /// Seconds: from the first to the latest fix while the trip is being recorded; the core's number once it
    /// has ended, the segments added up without the breaks, so it can drop at the end.
    #[default]
    pub duration_s: Option<f64>,
    /// Metres climbed, from the core. Written when the trip ends; absent while it runs.
    pub ascent_m: Option<f64>,
    /// Metres descended, from the core. Written when the trip ends.
    pub descent_m: Option<f64>,
    /// The highest point in metres above sea level, from the core. Written when the trip ends.
    pub highest_m: Option<f64>,
    /// The lowest point in metres above sea level, from the core. Written when the trip ends.
    pub lowest_m: Option<f64>,
    /// Seconds spent moving, from the core. Written when the trip ends.
    pub moving_time_s: Option<f64>,
    /// Seconds spent standing still, from the core. Written when the trip ends.
    pub pause_time_s: Option<f64>,
    /// Metres per second while moving, from the core. Written when the trip ends.
    pub average_moving_speed_mps: Option<f64>,
    /// The western edge of the box around the points, in degrees; the four are absent for a trip with no point.
    pub west: Option<f64>,
    /// The southern edge of the box, in degrees.
    pub south: Option<f64>,
    /// The eastern edge of the box, in degrees.
    pub east: Option<f64>,
    /// The northern edge of the box, in degrees.
    pub north: Option<f64>,
    /// The number the next point must have: one past the highest `seq` taken from an upload, which after a cut end
    /// may be a number that was acknowledged and never stored. It never goes down, not even when points are
    /// deleted.
    #[default]
    pub next_seq: i32,
    /// Batches from before the last fenced checkpoint must not reuse a number after a privacy cut.
    #[default]
    pub upload_epoch: i32,
    /// The highest `seq` the trip may hold once its end was cut (the lowest `to_seq` given to `Trip::trim`): later
    /// points are acknowledged and not stored. Absent while the end was never cut, and it only ever moves down.
    pub cut_after_seq: Option<i32>,
    /// How often the owner has corrected the track. An undo counts too, so the number never goes down.
    #[default]
    pub edit_version: i32,
    /// The highest `seq` kept by a correction that cut the end and can be undone. `cut_after_seq` is the cut that
    /// cannot.
    pub edit_end: Option<i32>,
    /// The earliest fix time of the stored points, in UTC milliseconds: where the fold's duration starts.
    pub first_fix_ms: Option<i64>,
    /// The latest fix time of the stored points, in UTC milliseconds.
    pub last_fix_ms: Option<i64>,
    /// Latitude of the last stored point, in degrees: where the next batch's leg begins.
    pub last_lat: Option<f64>,
    /// Longitude of the last stored point, in degrees.
    pub last_lon: Option<f64>,
    /// When the row was made.
    pub created_at: Timestamp,
    /// When anything about the trip last changed: what `GET trips?since=` looks at.
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
}

/// Who may do what with a trip. Another account's trip is a `404`, never a `403`: an account does not learn
/// that a trip exists (`docs/app-api.md`, "Refusals").
///
/// The rules for a whole trip are here. Three other files add the rules for what they hold: `trip_place.rs` for marked
/// places, `live_walk.rs` for a walk friends follow live, and `public_walk.rs` for one behind a public link.
pub struct TripPolicy;

/// How an account may read a trip.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reading {
    /// The owner: everything, the whole trip, with its sensors.
    Owner,
    /// A friend it is shared with, or a code: the cut version, nothing more.
    Shared(Sharing),
}

#[policy]
impl TripPolicy {
    /// Whether `user` owns the trip, which a request that creates it again must. A friend it is shared with does not:
    /// reading a trip is [`TripPolicy::reading`].
    pub fn view(user: &User, trip: &Trip) -> Access {
        Self::owned_by(user, trip)
    }

    /// Whether `user` may send points, delete some, cut the ends off, rename, end or ask for a view code.
    pub fn update(user: &User, trip: &Trip) -> Access {
        Self::owned_by(user, trip)
    }

    /// Whether `user` may delete the trip.
    pub fn delete(user: &User, trip: &Trip) -> Access {
        Self::owned_by(user, trip)
    }
}

impl TripPolicy {
    /// How `user` may read `trip`, or `None`: the answer is then a `404`, the same one a trip that was never
    /// there gets. The owner reads all of it. Anyone else reads it **as a friend** when a `friend` share of the
    /// trip is addressed to their accepted friendship with the owner or the owner has an `all_friends` share, and
    /// neither has blocked the other, and only once the trip has ended; they read the cut version.
    /// (`docs/app-api.md`, "Reading a trip that someone else owns".)
    pub async fn reading(user: &User, trip: &Trip) -> laravel::Result<Option<Reading>> {
        if user.id == trip.user_id {
            return Ok(Some(Reading::Owner));
        }

        Ok(TripShare::friend_reading(user.id, trip.id).await?.map(Reading::Shared))
    }

    /// How a `link` or `view` code reads: the trip it opens and how much of it. No account is asked for, and none is
    /// excluded; a withdrawn or expired code, an unknown one and one of a trip that is running again are all `None`.
    pub async fn reading_by_code(code: &str) -> laravel::Result<Option<(Trip, Sharing)>> {
        TripShare::code_reading(code).await
    }

    fn owned_by(user: &User, trip: &Trip) -> Access {
        if user.id == trip.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }
}

/// The trip as every answer that holds one shows it (`docs/app-api.md`, "The trip"). A key that has no value
/// is left out, never `null` and never `0`.
#[derive(Debug, Serialize)]
pub struct Summary<'a> {
    /// The trip's `uuid`, lower case with hyphens.
    pub uuid: String,
    /// The name, typed or automatic; left out until there is one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<&'a str>,
    /// What was done: `walking`.
    pub activity: &'a str,
    /// When recording began, in UTC milliseconds since 1970.
    pub started_at_ms: i64,
    /// When it ended, in UTC milliseconds; left out while the trip runs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,
    /// The device's offset from UTC when it began, in seconds.
    pub utc_offset_s: i32,
    /// Whether the owner counts the trip in the statistics. A shared summary never says.
    pub in_stats: bool,
    /// The numbers of the trip.
    pub totals: Totals,
    /// `[west, south, east, north]` in degrees.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bbox: Option<[f64; 4]>,
    /// The number the next point must have (`docs/app-api.md`, "Send points: the numbering").
    pub next_seq: i32,
    /// See [`Trip::edit_version`]; left out while it is 0. When it changes, the browser that records brings its own
    /// line in step with the server's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit_version: Option<i32>,
    /// What the reader may do: `owner`. A share's own summary (`trip_cut::SharedSummary`) says `friend` or `link`.
    pub access: &'static str,
    /// When anything about the trip last changed, as `server_time` is written (UTC, milliseconds, `Z`).
    pub updated_at: String,
}

/// The numbers of `turlink_core::Totals`, as the API names them (`snake_case`; `average_moving_speed_mps` where
/// the core says `_ms`, so that a key ending `_ms` is always milliseconds). While a trip runs only the first
/// three are there.
#[derive(Debug, Serialize)]
pub struct Totals {
    /// How many points are stored.
    pub point_count: i32,
    /// Metres along the track, each segment alone.
    pub distance_m: f64,
    /// Seconds (see [`Trip::duration_s`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_s: Option<f64>,
    /// Metres climbed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ascent_m: Option<f64>,
    /// Metres descended.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub descent_m: Option<f64>,
    /// Metres above sea level.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub highest_m: Option<f64>,
    /// Metres above sea level.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lowest_m: Option<f64>,
    /// Seconds spent moving.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moving_time_s: Option<f64>,
    /// Seconds spent standing still.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pause_time_s: Option<f64>,
    /// Metres per second while moving.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub average_moving_speed_mps: Option<f64>,
}

impl Totals {
    /// The numbers of a stretch of points the core has measured (`totals` is `None` when it has no segment, which a
    /// cut that leaves nothing has), with its `point_count`.
    pub fn from_core(totals: Option<&turlink_core::Totals>, point_count: usize) -> Totals {
        Totals {
            point_count: i32::try_from(point_count).expect("fewer than 2^31 points"),
            distance_m: totals.map_or(0.0, |totals| totals.distance_m),
            duration_s: totals.and_then(|totals| totals.duration_s),
            ascent_m: totals.and_then(|totals| totals.ascent_m),
            descent_m: totals.and_then(|totals| totals.descent_m),
            highest_m: totals.and_then(|totals| totals.highest_m),
            lowest_m: totals.and_then(|totals| totals.lowest_m),
            moving_time_s: totals.and_then(|totals| totals.moving_time_s),
            pause_time_s: totals.and_then(|totals| totals.pause_time_s),
            average_moving_speed_mps: totals.and_then(|totals| totals.average_moving_speed_ms),
        }
    }
}

/// What [`Trip::receive`] did with a batch.
#[derive(Debug, PartialEq)]
pub enum Received {
    /// The batch was stored, or ignored as already stored: `accepted` counts the points newly stored.
    Stored {
        accepted: usize,
        next_seq: i32,
        /// For a trip that had ended: its track, to name it again once the batch is committed.
        naming: Option<NamingTrack>,
    },
    /// The batch begins after the number the server wants. Nothing was stored.
    Gap { next_seq: i32 },
}

/// The four numbers of a trip, or of a cut of one, that are counted on its heights: those R48's smoothing changed.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Heights {
    /// Metres climbed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ascent_m: Option<f64>,
    /// Metres descended.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub descent_m: Option<f64>,
    /// The highest point, metres above sea level.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub highest_m: Option<f64>,
    /// The lowest point, metres above sea level.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lowest_m: Option<f64>,
}

impl Heights {
    /// The core's numbers for some points; none where the core has none.
    pub(crate) fn of(totals: Option<&turlink_core::Totals>) -> Heights {
        Heights {
            ascent_m: totals.and_then(|totals| totals.ascent_m),
            descent_m: totals.and_then(|totals| totals.descent_m),
            highest_m: totals.and_then(|totals| totals.highest_m),
            lowest_m: totals.and_then(|totals| totals.lowest_m),
        }
    }

    /// The same numbers, to a micrometre: one read back from a cut's JSON may differ in its last digit, and that is
    /// not a change.
    pub(crate) fn same(self, other: Heights) -> bool {
        let same = |a: Option<f64>, b: Option<f64>| match (a, b) {
            (Some(a), Some(b)) => (a - b).abs() < 1e-6,
            (a, b) => a.is_none() && b.is_none(),
        };

        same(self.ascent_m, other.ascent_m)
            && same(self.descent_m, other.descent_m)
            && same(self.highest_m, other.highest_m)
            && same(self.lowest_m, other.lowest_m)
    }
}

/// What [`Trip::recalculate_heights`] found of one trip.
#[derive(Debug)]
pub enum Recalculated {
    /// It was deleted, or is being recorded: there is no saved trip to bring up to date.
    Gone,
    /// No point is stored, so there is nothing to compute from: what the row says stays.
    NoPoints,
    /// Computed again: the trip's numbers before and now, and how many of its cuts had other numbers.
    Checked {
        before: Heights,
        after: Heights,
        cuts: usize,
    },
}

impl Recalculated {
    /// Something of the trip is not what its points give today.
    pub fn differs(&self) -> bool {
        matches!(self, Recalculated::Checked { before, after, cuts } if *cuts > 0 || !before.same(*after))
    }
}

/// The part of a trip that may name it, and which points it was made from, so that a lookup that finishes late
/// writes no name from points the trip no longer has.
#[derive(Debug, Clone, PartialEq)]
pub struct NamingTrack {
    /// The simplified line of the visible part, one `Vec` of `(lat, lon)` for each segment
    /// (`place_names::nearest`).
    pub line: Vec<Vec<(f64, f64)>>,
    /// How many points the trip had.
    pub point_count: i32,
    /// The highest `seq` among them. A number is never stored twice, so no other set of points has this one and
    /// that count.
    pub last_seq: Option<i32>,
    /// No point went since the trip was last named (a repeated cut): a lookup that fails then leaves a name that
    /// is there.
    pub unchanged: bool,
}

impl NamingTrack {
    /// The track of `fixes`, all the points of a trip in order, without `hide_ends_m` metres of each end.
    fn of(fixes: &[Fix], last_seq: Option<i32>, hide_ends_m: f64) -> NamingTrack {
        let shown = visible(fixes, hide_ends_m, hide_ends_m);
        let line = fold(None, &fixes[shown])
            .map(|part| {
                part.line
                    .into_iter()
                    .map(|segment| segment.into_iter().map(|(lon, lat)| (lat, lon)).collect())
                    .collect()
            })
            .unwrap_or_default();

        NamingTrack {
            line,
            point_count: i32::try_from(fixes.len()).expect("fewer than 2^31 points"),
            last_seq,
            unchanged: false,
        }
    }
}

/// A trip's line as the text PostGIS reads: `MULTILINESTRING((lon lat, lon lat), …)`. Six decimals are about
/// 0.1 m, finer than the fixes.
pub(crate) fn line_text(line: &[Vec<(f64, f64)>]) -> String {
    let parts: Vec<String> = line
        .iter()
        .map(|part| {
            let vertices: Vec<String> = part.iter().map(|(lon, lat)| format!("{lon:.6} {lat:.6}")).collect();
            format!("({})", vertices.join(", "))
        })
        .collect();

    format!("MULTILINESTRING({})", parts.join(", "))
}

impl Trip {
    /// The trip with this `uuid`, whoever's it is: the caller authorizes it (`TripPolicy`).
    pub async fn with_uuid(uuid: Uuid) -> laravel::Result<Option<Trip>> {
        Trip::query().filter(Trip::uuid.eq(uuid)).first().await
    }

    /// The same, with its row locked until the transaction ends: what a batch of points, a delete of
    /// stretches and the end of a trip hold, so that two of them for one trip never interleave. Must be called
    /// inside `db::transaction`.
    pub async fn lock(uuid: Uuid) -> laravel::Result<Option<Trip>> {
        if !Self::lock_owner(uuid).await? {
            return Ok(None);
        }
        Trip::query()
            .filter(Trip::uuid.eq(uuid))
            .lock_for_update()
            .first()
            .await
    }

    /// Locks the account that owns the trip and says whether there is one. Every writer locks the owner first, then the
    /// trip, then friendships, so that no two of them wait for each other. The lock is shared: two trips of one account
    /// can be written at once, but a friendship being accepted or an account being deleted is waited for before the
    /// friends to tell of a change are read.
    async fn lock_owner(uuid: Uuid) -> laravel::Result<bool> {
        Ok(db::query!(
            "SELECT u.id FROM users u JOIN trips t ON t.user_id = u.id
              WHERE t.uuid = {uuid} FOR SHARE OF u"
        )
        .select_one_as::<i64>()
        .await?
        .is_some())
    }

    /// Creates the trip `uuid` for `user_id` and returns it with whether it is new. Repeating the request
    /// changes nothing and returns the trip as it is now; that is decided by the unique index on `uuid` and not
    /// by a look first, so that two requests of one device at once cannot both create it. A trip of another
    /// account, which the caller finds out from the returned row, is not changed either.
    pub async fn create_once(
        user_id: u64,
        uuid: Uuid,
        started_at: Timestamp,
        activity: &str,
        utc_offset_s: i32,
    ) -> laravel::Result<(Trip, bool)> {
        let now = laravel::now().timestamp();
        let inserted = db::query!(
            "INSERT INTO trips (uuid, user_id, started_at, activity, utc_offset_s, created_at, updated_at)
             VALUES ({uuid}, {user_id}, {started_at}, {activity}, {utc_offset_s}, {now}, {now})
             ON CONFLICT (uuid) DO NOTHING"
        )
        .insert()
        .await?
        .rows_affected();
        let trip = Trip::with_uuid(uuid)
            .await?
            .expect("the trip was inserted, or was there already");

        Ok((trip, inserted > 0))
    }

    /// Under the same row lock as a batch, invalidate outstanding writes before reporting the next number.
    pub async fn fence_upload(&mut self) -> laravel::Result<()> {
        let id = self.id;
        db::query!("UPDATE trips SET upload_epoch = upload_epoch + 1 WHERE id = {id}")
            .update()
            .await?;
        self.upload_epoch += 1;
        Ok(())
    }

    /// The trip's stored points as the core reads them, in the order of their numbers.
    pub async fn fixes(&self) -> laravel::Result<Vec<Fix>> {
        let stored = TripPoint::fixes_of(self.id).await?;

        Ok(stored.iter().map(Fix::from).collect())
    }

    /// Whether the trip is still as it was recorded: not ended, not named, and with no point deleted. A guarded upload
    /// only continues such a trip.
    pub fn pristine_upload(&self) -> bool {
        self.ended_at.is_none()
            && self.name.is_none()
            && !self.name_typed
            && self.lang == "nb"
            && self.point_count == self.next_seq
    }

    /// A hash that names this stored trip: the same after every edit, and another one if the trip is deleted and
    /// created again. It gives no database id away.
    pub fn upload_generation(&self) -> String {
        Self::version_hash(serde_json::json!([
            self.id,
            self.user_id,
            self.uuid.to_string(),
            self.created_at.as_microsecond(),
        ]))
    }

    /// A hash of the trip as it is now. A client sends it back to say which version it saw, and a request that must not
    /// touch a trip changed since is refused (`412`). Its times are in microseconds, finer than those of the summary.
    pub fn revision(&self) -> String {
        Self::version_hash(serde_json::json!([
            self.id,
            self.user_id,
            self.uuid.to_string(),
            self.created_at.as_microsecond(),
            self.updated_at.as_microsecond(),
            self.started_at.as_microsecond(),
            self.ended_at.map(|ended| ended.as_microsecond()),
            self.name,
            self.description,
            self.has_places,
            self.edit_version,
            self.name_typed,
            self.lang,
            self.activity,
            self.utc_offset_s,
            self.next_seq,
            self.point_count
        ]))
    }

    /// A hash of `values` in their order, for clients to compare and not to read.
    pub(crate) fn version_hash(values: serde_json::Value) -> String {
        hex::encode(&Sha256::digest(values.to_string()))
    }

    /// The trip as the contract's summary.
    pub fn summary(&self) -> Summary<'_> {
        let bbox = match (self.west, self.south, self.east, self.north) {
            (Some(west), Some(south), Some(east), Some(north)) => Some([west, south, east, north]),
            _ => None,
        };

        Summary {
            uuid: self.uuid.to_string(),
            name: self.name.as_deref(),
            activity: &self.activity,
            started_at_ms: self.started_at.as_millisecond(),
            ended_at_ms: self.ended_at.map(|ended| ended.as_millisecond()),
            utc_offset_s: self.utc_offset_s,
            in_stats: self.in_stats,
            totals: Totals {
                point_count: self.point_count,
                distance_m: self.distance_m,
                duration_s: self.duration_s,
                ascent_m: self.ascent_m,
                descent_m: self.descent_m,
                highest_m: self.highest_m,
                lowest_m: self.lowest_m,
                moving_time_s: self.moving_time_s,
                pause_time_s: self.pause_time_s,
                average_moving_speed_mps: self.average_moving_speed_mps,
            },
            bbox,
            next_seq: self.next_seq,
            edit_version: (self.edit_version > 0).then_some(self.edit_version),
            access: "owner",
            updated_at: iso(self.updated_at),
        }
    }

    /// Stores a batch of points under the lock this trip's row is held with (`Trip::lock`), and folds it in.
    ///
    /// The numbers decide, never a key conflict (`docs/app-api.md`, "Send points: the numbering"): a point
    /// whose `seq` is below `next_seq` is ignored, stored or deleted, so a stretch that was deleted never
    /// comes back; the rest must begin exactly at `next_seq`, else nothing is stored and the answer is the gap.
    /// A point after a cut end (`cut_after_seq`) is taken off the uploader's queue the same way: `next_seq`
    /// passes it, and it is not stored.
    /// For a trip being recorded the fold reads nothing but this row: the distance from the last stored
    /// point, the span of time, the box, the line. For a trip that has ended the numbers, box and line are
    /// computed again from every point (the caller names it again after the commit).
    ///
    /// `points` are in ascending order, each one more than the one before (the request's rules and the
    /// handler have checked), and belong to this trip.
    pub async fn receive(&self, points: Vec<TripPoint>, hide_ends_m: f64) -> laravel::Result<Received> {
        self.receive_from(points, hide_ends_m, &super::live_projection::Upload::default())
            .await
    }

    /// [`receive`](Self::receive), with what the recorder sent to prove that the batch is its own. That decides whether
    /// a walk that is shared live shows the points.
    pub(crate) async fn receive_from(
        &self,
        mut points: Vec<TripPoint>,
        hide_ends_m: f64,
        upload: &super::live_projection::Upload,
    ) -> laravel::Result<Received> {
        let next_seq = self.next_seq;
        if points.first().is_some_and(|first| first.seq > next_seq) {
            return Ok(Received::Gap { next_seq });
        }
        points.retain(|point| point.seq >= next_seq);
        let Some(last) = points.last() else {
            return Ok(Received::Stored {
                accepted: 0,
                next_seq,
                naming: None,
            });
        };
        let new_next_seq = last.seq + 1;
        // Points after a cut end are acknowledged and not stored, so that the device's queue empties without a `409`
        // and the end stays cut.
        if let Some(cut_after_seq) = self.cut_after_seq.into_iter().chain(self.edit_end).min() {
            points.retain(|point| point.seq <= cut_after_seq);
            if points.is_empty() {
                self.set_next_seq(new_next_seq).await?;
                return Ok(Received::Stored {
                    accepted: 0,
                    next_seq: new_next_seq,
                    naming: None,
                });
            }
        }

        // The batch begins at `next_seq`, so the point before it is `next_seq - 1`, which was stored once (a gap
        // is refused). If it is not there now, a stretch at the end of the trip was deleted, and this point is
        // the first after that stretch: it starts a segment, so that neither the fold (which would join it to
        // the last point left) nor the stored flags (which a later `refold` reads) bridge the hole. One probe
        // of the primary key, under the lock already held; the trip is not scanned.
        if next_seq > 0 && !TripPoint::is_stored(self.id, next_seq - 1).await? {
            points[0].new_segment = true;
        }

        TripPoint::insert(&points).await?;

        let naming = if self.ended_at.is_some() {
            self.set_next_seq(new_next_seq).await?;
            if self.cut_after_seq.is_some() {
                self.end_no_earlier_than(&points).await?;
            }
            self.refold(true, hide_ends_m).await?
        } else {
            self.fold_in(&points, new_next_seq, upload.start_at_first_point).await?;
            super::live_projection::appended(self, new_next_seq, upload).await?;
            None
        };

        Ok(Received::Stored {
            accepted: points.len(),
            next_seq: new_next_seq,
            naming,
        })
    }

    /// Adds a batch to the running totals and the box of a trip being recorded, from the batch and this row alone. Its
    /// line is made when it ends ([`refold`](Self::refold)): nobody reads one before.
    async fn fold_in(&self, points: &[TripPoint], next_seq: i32, start_at_first_point: bool) -> laravel::Result<()> {
        let fixes: Vec<Fix> = points.iter().map(Fix::from).collect();
        let last = self.last_lat.zip(self.last_lon);
        let Some(batch) = fold(last, &fixes) else {
            return Ok(());
        };

        // A walk opened for sharing before the device had a position began at a provisional time. The point numbered 0
        // sets the real one, even if a later point carries an earlier time.
        // After a lost reply, the device can remove an entire accepted prefix without reusing its numbers.
        let started_at =
            if (start_at_first_point && self.next_seq == 0) || (self.upload_epoch > 0 && self.point_count == 0) {
                points[0].recorded_at
            } else {
                self.started_at
            };
        let first_fix_ms = self
            .first_fix_ms
            .map_or(batch.earliest_ms, |first| first.min(batch.earliest_ms));
        let last_fix_ms = self
            .last_fix_ms
            .map_or(batch.latest_ms, |last| last.max(batch.latest_ms));
        let extent = self.extent().map_or(batch.extent, |so_far| {
            [
                so_far[0].min(batch.extent[0]),
                so_far[1].min(batch.extent[1]),
                so_far[2].max(batch.extent[2]),
                so_far[3].max(batch.extent[3]),
            ]
        });
        let [west, south, east, north] = extent;
        let newest = fixes.last().expect("a batch with a fold has a fix");
        let (last_lat, last_lon) = (newest.lat, newest.lon);
        let id = self.id;
        let point_count = self.point_count + i32::try_from(points.len()).expect("at most 500 points");
        let distance_m = self.distance_m + batch.distance_m;
        let duration_s = (last_fix_ms - first_fix_ms) as f64 / 1000.0;
        let now = laravel::now().timestamp();

        db::query!(
            "UPDATE trips SET next_seq = {next_seq}, started_at = {started_at}, point_count = {point_count},
                 distance_m = {distance_m}, duration_s = {duration_s}, first_fix_ms = {first_fix_ms},
                 last_fix_ms = {last_fix_ms}, last_lat = {last_lat}, last_lon = {last_lon}, west = {west},
                 south = {south}, east = {east}, north = {north}, updated_at = {now}
             WHERE id = {id}"
        )
        .update()
        .await?;

        Ok(())
    }

    /// Moves `next_seq` up: the number is never lowered.
    async fn set_next_seq(&self, next_seq: i32) -> laravel::Result<()> {
        let id = self.id;
        let now = laravel::now().timestamp();
        db::query!("UPDATE trips SET next_seq = GREATEST(next_seq, {next_seq}), updated_at = {now} WHERE id = {id}")
            .update()
            .await?;

        Ok(())
    }

    /// Moves the end of a trip with a cut end up to `points`, stored after the cut was made: they are inside what
    /// the person kept (the device had not sent them yet), and the trip ends at the latest kept fix.
    async fn end_no_earlier_than(&self, points: &[TripPoint]) -> laravel::Result<()> {
        let Some(latest) = points.iter().map(|point| point.recorded_at).max() else {
            return Ok(());
        };
        let id = self.id;
        db::query!("UPDATE trips SET ended_at = GREATEST(ended_at, {latest}) WHERE id = {id}")
            .update()
            .await?;

        Ok(())
    }

    /// `[west, south, east, north]` of the points stored so far, or `None` for a trip with none.
    fn extent(&self) -> Option<[f64; 4]> {
        Some([self.west?, self.south?, self.east?, self.north?])
    }

    /// Computes the numbers, the box, the line and the fold's start again from every stored point, and writes
    /// them: what a trip needs when it ends, and when points arrive or are deleted after that (or, for a
    /// trip still being recorded, when a stretch is deleted).
    ///
    /// `ended` says which numbers: all of the core's for a trip that has ended, and for one being recorded only
    /// the three of its running totals (the others are cleared, so that no number of a trip that was ended
    /// outlives it). Returns, for an ended trip, the part of its track that may name it
    /// (`hide_ends_m` of each end left out); the name is made after the transaction, by [`name_from`](Self::name_from),
    /// so that reading tiles does not hold the trip's lock.
    pub async fn refold(&self, ended: bool, hide_ends_m: f64) -> laravel::Result<Option<NamingTrack>> {
        let (fixes, sensors, last_seq) = TripPoint::recording(self.id).await?;
        let id = self.id;

        super::TripPlace::refresh(self, fixes.clone()).await?;
        let Measured {
            totals,
            whole,
            track,
            hours,
        } = Measured::of(
            fixes.clone(),
            last_seq,
            sensors,
            self.utc_offset_s,
            ended.then_some(hide_ends_m),
        )
        .await?;
        let distance_m = totals.as_ref().map_or(0.0, |totals| totals.distance_m);
        let first_fix_ms = fixes.iter().map(|fix| fix.time_ms).min();
        let last_fix_ms = fixes.iter().map(|fix| fix.time_ms).max();
        // A trip being recorded has the span of its fixes as its duration (0 for none or one), the core's
        // `duration_s` only when it has ended: the same number for a track in order, and a time that is
        // unknown (fewer than two times) is absent there, as it is for every trip the core measures.
        let running_duration = first_fix_ms
            .zip(last_fix_ms)
            .map_or(0.0, |(first, last)| (last - first) as f64 / 1000.0);
        // A trip being recorded keeps only its count, distance and duration, so it passes no totals here: every other
        // number is then absent, and is cleared in the row. Its distance is the one read above.
        let Totals {
            point_count,
            duration_s,
            ascent_m,
            descent_m,
            highest_m,
            lowest_m,
            moving_time_s,
            pause_time_s,
            average_moving_speed_mps,
            ..
        } = Totals::from_core(totals.as_ref().filter(|_| ended), fixes.len());
        let duration_s = if ended { duration_s } else { Some(running_duration) };
        let [west, south, east, north] = whole.as_ref().map_or([None; 4], |whole| whole.extent.map(Some));
        let newest = fixes.last();
        let (last_lat, last_lon) = (newest.map(|fix| fix.lat), newest.map(|fix| fix.lon));
        let now = laravel::now().timestamp();

        // A privacy cut may have removed the provisional start. Sequence order decides, as for a fresh upload.
        let started_at = if !ended && self.upload_epoch > 0 {
            fixes.first().map_or(self.started_at, |fix| timestamp(fix.time_ms))
        } else {
            self.started_at
        };
        // Retire a place from the old line in this transaction. A tile lookup after commit may never finish.
        let fallback = self.automatic_name(None, Locale::from_code(&self.lang).unwrap_or(Locale::Nb));
        db::query!(
            "UPDATE trips SET started_at = {started_at}, name = CASE WHEN NOT name_typed AND name IS NOT NULL AND point_count <> {point_count}
                      THEN {fallback} ELSE name END,
                 point_count = {point_count}, distance_m = {distance_m}, duration_s = {duration_s},
                 ascent_m = {ascent_m}, descent_m = {descent_m}, highest_m = {highest_m}, lowest_m = {lowest_m},
                 moving_time_s = {moving_time_s}, pause_time_s = {pause_time_s},
                 average_moving_speed_mps = {average_moving_speed_mps}, west = {west}, south = {south}, east = {east},
                 north = {north}, first_fix_ms = {first_fix_ms}, last_fix_ms = {last_fix_ms},
                 last_lat = {last_lat}, last_lon = {last_lon}, updated_at = {now}
             WHERE id = {id}"
        )
        .update()
        .await?;

        // As the cells and the cuts below: a trip being recorded has no line, and `ghost_lines` asks for none.
        match whole.as_ref().filter(|whole| ended && !whole.line.is_empty()) {
            Some(whole) => {
                let line = line_text(&whole.line);
                db::query!(
                    "INSERT INTO trip_lines (trip_id, line) VALUES ({id}, ST_GeomFromText({line}, 4326))
                     ON CONFLICT (trip_id) DO UPDATE SET line = EXCLUDED.line"
                )
                .insert()
                .await?;
            }
            None => {
                db::query!("DELETE FROM trip_lines WHERE trip_id = {id}")
                    .delete()
                    .await?;
            }
        }

        // What the map and the friends read follows the points, in this transaction and under this lock: a trip
        // being recorded is in no heat cell and in no friend's list, and one that has ended is in the cells and
        // the cuts its points give now (`docs/app-api.md`, "The heatmap").
        super::trip_hour::replace(self, hours).await?;
        if ended {
            trip_cell::replace_cells(id, self.user_id, &fixes).await?;
            trip_cut::refresh(id, &fixes).await?;
        } else {
            trip_cell::remove_cells(id).await?;
            trip_cut::remove(id).await?;
        }

        Ok(track)
    }

    /// Computes the height numbers of the saved trip `uuid` and of its cuts again from the stored points, and with `write`
    /// stores those that differ. Only the four numbers of [`Heights`] are written: distance, times, name, line, cells and
    /// points are as they were. A trip of which something differed gets a new `updated_at`, so that the apps fetch it
    /// again; one of which nothing did is not written at all, so that running it again changes nothing.
    ///
    /// One transaction for one trip. When writing it holds the trip's lock, as every writer of points does, so that an
    /// upload or a delete of a stretch at the same moment waits, or is waited for, and neither writes over the other.
    pub async fn recalculate_heights(uuid: Uuid, write: bool) -> laravel::Result<Recalculated> {
        db::transaction(async |_| {
            let found = if write {
                Trip::lock(uuid).await?
            } else {
                Trip::with_uuid(uuid).await?
            };
            let Some(trip) = found.filter(|trip| trip.ended_at.is_some()) else {
                return Ok(Recalculated::Gone);
            };
            let fixes = trip.fixes().await?;
            if fixes.is_empty() {
                return Ok(Recalculated::NoPoints);
            }

            let before = Heights {
                ascent_m: trip.ascent_m,
                descent_m: trip.descent_m,
                highest_m: trip.highest_m,
                lowest_m: trip.lowest_m,
            };
            let after = Heights::of(compute_stats(&trip_from_fixes(&fixes)).totals.as_ref());
            let cuts = trip_cut::recalculate_heights(trip.id, &fixes, write).await?;
            let found = Recalculated::Checked { before, after, cuts };
            if write && found.differs() {
                let Heights {
                    ascent_m,
                    descent_m,
                    highest_m,
                    lowest_m,
                } = after;
                let (id, now) = (trip.id, laravel::now().timestamp());
                db::query!(
                    "UPDATE trips SET ascent_m = {ascent_m}, descent_m = {descent_m}, highest_m = {highest_m},
                         lowest_m = {lowest_m}, updated_at = {now}
                     WHERE id = {id}"
                )
                .update()
                .await?;
            }

            Ok(found)
        })
        .await
    }

    /// Names the trip from the map tiles, unless a person has named it: the nearest named peak or place of
    /// `track` and the date (`docs/app-api.md`, "The trip"), or the date alone. Never fails because of the tiles.
    ///
    /// **Runs after the transaction that stored the end, the batch, the delete or the cut has committed**
    /// (reading tiles must not hold the trip's lock), which is why four things are true of it:
    ///
    /// * Lookups for one trip can overlap (a late batch and a cut, say) and finish out of order. The name is
    ///   made from the trip as it is under its lock at the write. When its points are no longer the ones `track`
    ///   was made from, or its language is another, the place is not used: an old lookup never puts back a name
    ///   from a part that is gone, and writes the date alone on a trip that has no name yet.
    /// * A failed lookup writes the date alone, except over a name when no point went
    ///   ([`NamingTrack::unchanged`]).
    /// * The `UPDATE` can fail after the commit. The request is then a `500` for a change that **is** stored, and
    ///   a retry cannot restore deleted points. A changed point count already replaced an automatic place
    ///   with the date in `refold`. A repeated end or [`trim`](Self::trim) can add a new place.
    /// * `AND NOT name_typed` in the statement is what keeps a name a person typed, even one typed between
    ///   this trip being read and the write; the `name_typed` of `self` only saves the lookup.
    ///
    /// A name that is already there is not written again, so `updated_at` stays.
    pub async fn name_from(&self, track: NamingTrack) -> laravel::Result<()> {
        if self.name_typed {
            return Ok(());
        }
        let locale = Locale::from_code(&self.lang).unwrap_or(Locale::Nb);
        let found = place_names::nearest(track.line, locale).await;
        let id = self.id;
        let now = laravel::now().timestamp();

        db::transaction(async |_| {
            // The trip is locked, so that no change lands between this look and the write.
            let Some(trip) = Self::lock(self.uuid).await? else {
                return Ok(());
            };
            let outdated = trip.lang != self.lang
                || trip.point_count != track.point_count
                || TripPoint::last_seq(id).await? != track.last_seq;
            let place = match &found {
                Ok(place) if !outdated => place.as_deref(),
                _ => None,
            };
            // Such a lookup, or a failed one with no point gone, only names a trip that has no name.
            let only_unnamed = outdated || (found.is_err() && track.unchanged);
            let locale = Locale::from_code(&trip.lang).unwrap_or(Locale::Nb);
            let name = trip.automatic_name(place, locale);
            db::query!(
                "UPDATE trips SET name = {name}, updated_at = {now}
                 WHERE id = {id} AND NOT name_typed AND name IS DISTINCT FROM {name}
                   AND (name IS NULL OR NOT {only_unnamed})"
            )
            .update()
            .await?;
            Ok(())
        })
        .await
    }

    /// `Storetoppen 18. des.`: the place, if there is one, and the day the trip began (in the device's own
    /// time zone) in `locale`, at most 120 characters.
    pub fn automatic_name(&self, place: Option<&str>, locale: Locale) -> String {
        let local = timestamp(self.started_at.as_millisecond() + i64::from(self.utc_offset_s) * 1000);
        let day = local.in_tz("UTC").expect("UTC is a time zone").date();
        let months: Vec<&str> = locale.t("trip.name.months").split('|').collect();
        let month = months
            .get(usize::try_from(day.month() - 1).unwrap_or(0))
            .copied()
            .unwrap_or_default();
        let date = locale
            .t("trip.name.day_month")
            .replace("{day}", &day.day().to_string())
            .replace("{month}", month);

        let name = match place {
            Some(place) => format!("{place} {date}"),
            None => date,
        };
        // The longest name a person may type is 120 characters; a place is far shorter than that.
        name.chars().take(120).collect()
    }

    /// Deletes the stretches `ranges` (from-to pairs of `seq`, both included) and returns how many points went.
    /// Under the trip's lock. Each stretch that had points makes the first point after it start a new segment,
    /// and the numbers, the box and the line are computed again. `next_seq` does not change. Returns the track
    /// to name the trip again from, when it had ended and something was deleted.
    pub async fn delete_stretches(
        &self,
        ranges: &[(i32, i32)],
        hide_ends_m: f64,
    ) -> laravel::Result<(u64, Option<NamingTrack>)> {
        let trip_id = self.id;
        let mut deleted = 0;
        let rebuild_live = super::live_projection::deleting(self, ranges).await?;

        for (from, to) in ranges {
            let forgotten = if self.edit_version > 0 {
                self.forget_archived(*from, *to).await?
            } else {
                0
            };
            let removed =
                db::query!("DELETE FROM trip_points WHERE trip_id = {trip_id} AND seq BETWEEN {from} AND {to}")
                    .delete()
                    .await?;
            if removed + forgotten > 0 {
                if self.edit_version > 0 {
                    self.break_archived(*to).await?;
                }
                // The line is not joined across what was deleted.
                db::query!(
                    "UPDATE trip_points SET new_segment = true, correction_gap = NULL
                     WHERE trip_id = {trip_id}
                       AND seq = (SELECT min(seq) FROM trip_points WHERE trip_id = {trip_id} AND seq > {to})"
                )
                .update()
                .await?;
            }
            deleted += removed + forgotten;
        }
        if deleted == 0 {
            return Ok((0, None));
        }

        let naming = self.refold(self.ended_at.is_some(), hide_ends_m).await?;
        if rebuild_live {
            super::live_projection::deleted(self).await?;
        }

        Ok((deleted, naming))
    }

    /// Cuts the ends off an ended trip, for good: keeps the points `from_seq..=to_seq` (both included; `None`
    /// leaves that end) and moves a cut start to the earliest time among the kept fixes, a cut end to the latest.
    /// Under the trip's lock.
    ///
    /// The points go as a deleted stretch does ([`delete_stretches`](Self::delete_stretches)), so the numbers, the
    /// line, the heat cells and the shares' cuts follow. A cut end is remembered (`cut_after_seq`), so that a later
    /// upload cannot bring it back; a cut start needs no memory, its numbers are all below `next_seq`. Repeating a
    /// trim changes nothing.
    ///
    /// Returns the trip as it is now, with the track to name it again from unless a person typed the name, also
    /// when no point went: the call that cut may have failed to write the name. `None`, with nothing changed,
    /// when fewer than two stored points would be left.
    pub async fn trim(
        &self,
        from_seq: Option<i32>,
        to_seq: Option<i32>,
        hide_ends_m: f64,
    ) -> laravel::Result<Option<(Trip, Option<NamingTrack>)>> {
        let id = self.id;
        let (from, to) = (from_seq.unwrap_or(0), to_seq.unwrap_or(i32::MAX));
        if !TripPoint::has_two_between(id, from, to).await? {
            return Ok(None);
        }

        let mut outside = Vec::new();
        if from > 0 {
            outside.push((0, from - 1));
        }
        if to < i32::MAX {
            outside.push((to + 1, i32::MAX));
        }
        let (_, naming) = self.delete_stretches(&outside, hide_ends_m).await?;

        let kept = Trip::find_or_fail(id).await?;
        let (first, last) = kept.first_fix_ms.zip(kept.last_fix_ms).expect("two points are kept");
        let started_at = if from_seq.is_some() {
            timestamp(first)
        } else {
            self.started_at
        };
        // An end that was left keeps its time, unless the new start has passed it.
        let ended_at = match self.ended_at {
            Some(ended_at) if to_seq.is_none() && ended_at >= started_at => ended_at,
            _ => timestamp(last).max(started_at),
        };
        let now = laravel::now().timestamp();
        // `LEAST` passes over a `NULL`: an end that is left keeps its cut, and no call moves one up.
        db::query!(
            "UPDATE trips SET started_at = {started_at}, ended_at = {ended_at},
                 cut_after_seq = LEAST(cut_after_seq, {to_seq}), updated_at = {now}
             WHERE id = {id} AND (started_at, ended_at, cut_after_seq)
                   IS DISTINCT FROM ({started_at}, {ended_at}, LEAST(cut_after_seq, {to_seq}))"
        )
        .update()
        .await?;

        let naming = match naming {
            None if !self.name_typed => {
                let stored = TripPoint::fixes_of(id).await?;
                let fixes: Vec<Fix> = stored.iter().map(Fix::from).collect();
                let last_seq = stored.last().map(|fix| fix.seq);
                // Away from the threads that serve requests, as in `Measured::of`.
                let track = task::spawn_blocking(move || NamingTrack::of(&fixes, last_seq, hide_ends_m)).await?;
                Some(NamingTrack {
                    unchanged: true,
                    ..track
                })
            }
            naming => naming,
        };

        Ok(Some((Trip::find_or_fail(id).await?, naming)))
    }

    /// Deletes the trip with its points, its line and its shares (they go with the row), and writes the
    /// tombstone that tells the account's other devices, in one transaction.
    pub async fn erase(self) -> laravel::Result<()> {
        let (user_id, uuid) = (self.user_id, self.uuid);

        db::transaction(async |_| {
            if !Self::lock_owner(uuid).await? {
                return Ok(());
            }
            self.delete().await?;
            DeletedTrip::keep(user_id, uuid).await?;

            Ok(())
        })
        .await
    }
}

/// What [`Trip::refold`] works out from the points alone, before it writes anything.
struct Measured {
    hours: Vec<Hour>,
    /// The core's numbers of the whole trip.
    totals: Option<CoreTotals>,
    /// The fold of the whole trip: its box and its simplified line.
    whole: Option<Fold>,
    /// For an ended trip, what may name it: the line with the hidden ends left out.
    track: Option<NamingTrack>,
}

impl Measured {
    /// Measures `fixes`, all the points of a trip; `hide_ends_m` is given for one that has ended.
    ///
    /// Keep work on the whole track off the thread that serves requests, even with the limit on line thinning.
    async fn of(
        fixes: Arc<[Fix]>,
        last_seq: Option<i32>,
        sensors: Vec<Sensors>,
        offset: i32,
        hide_ends_m: Option<f64>,
    ) -> laravel::Result<Measured> {
        Ok(task::spawn_blocking(move || Measured {
            hours: hide_ends_m
                .map(|_| walk_hours(&fixes, &sensors, offset))
                .unwrap_or_default(),
            totals: compute_stats(&trip_from_fixes(&fixes)).totals,
            whole: fold(None, &fixes),
            track: hide_ends_m.map(|hide| NamingTrack::of(&fixes, last_seq, hide)),
        })
        .await?)
    }
}

/// Makes trips for the tests: one still being recorded, begun 2025-12-18 10:00:00 UTC, with no points.
#[factory(Trip)]
pub struct TripFactory;

impl TripFactory {
    fn definition(_fake: &mut Faker) -> impl IntoCreate<Trip> {
        create!(Trip {
            user: User::factory(),
            uuid: laravel::str::uuid(),
            started_at: timestamp(1_766_052_000_000),
        })
    }

    /// A trip that has ended an hour after it began.
    pub fn ended(self) -> Self {
        self.state(|trip, _| trip.ended_at(Some(timestamp(1_766_055_600_000))))
    }
}
