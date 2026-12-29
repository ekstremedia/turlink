//! Trips: create one, list the account's, read one with its track, rename and end it, delete it
//! (`docs/app-api.md`, "Trips"). Sending points and deleting stretches, cutting the ends off, the GPX file and
//! the view code are the sub-resources `trip_points`, `trip_trims`, `trip_gpx` and `trip_views`.
//!
//! Every handler here answers both `/api` (a bearer token) and `/account` (the site's session): one set,
//! mounted twice (`routes::api`, `routes::web`). A trip of another account is a `404` on every one of them, by
//! `TripPolicy`.

use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::task;
use laravel::time::{Timestamp, ToSpan};
use laravel::validation::{InvalidInput, Sometimes, ValidRequest, invalid};
use serde::Serialize;
use serde_json::{Value, json};
use turlink_core::{Fix, importance, keep_most_important};

use crate::http::handlers::api::{
    is_on, limit, mark_preview, no_content, private_json, server_time, shared, trip_deletion,
};
use crate::models::{
    DeletedTrip, NamingTrack, Reading, Sharing, TrackRow, Trip, TripPlace, TripPoint, TripPolicy, User, live_walk,
    statistics,
};
use crate::support::cursor;
use crate::support::time::{iso, parse_iso, timestamp};

/// How far past the server's clock a time may be (the contract's choice: one day, for a phone whose clock is
/// ahead and a walk that crosses midnight in a far zone).
pub const FUTURE_MS: i64 = 86_400_000;

/// The latest time a device may claim right now.
pub fn latest_time_ms() -> i64 {
    laravel::now().timestamp().as_millisecond() + FUTURE_MS
}

/// The `uuid` of a path: a version 4 UUID, lower case, with hyphens. Anything else is not a trip, and the
/// route answers `404` as it does for a path that is not a route.
pub fn trip_uuid(text: &str) -> laravel::Result<Uuid> {
    Uuid::parse_str(text)
        .ok()
        .filter(|uuid| uuid.get_version_num() == 4 && uuid.hyphenated().to_string() == text)
        .or_abort(404)
}

/// How many trips a page holds when the request says nothing.
const DEFAULT_LIMIT: u64 = 50;

/// The most trips a page may be asked for.
const MAX_LIMIT: u64 = 100;

/// The window `GET trips?since=` looks back past `since`, so that a write that committed just before the
/// last answer's `server_time` but became visible after it is not missed.
const SYNC_OVERLAP_SECONDS: i64 = 60;

/// What `PUT trips/{uuid}` says. Only the first time counts: a repeat is answered with the trip as it is.
#[laravel::input]
#[validate(authenticated)]
pub struct CreateTrip {
    #[validate(
        required.message("api.error.required"),
        // The earliest time a device may claim, 2020-01-01. The attribute macro takes a numeric literal only, so it
        // is written here and in the two other rules that use it; `tests/api_trips.rs` pins it at the edge.
        min_value(1_577_836_800_000_i64).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    started_at_ms: i64,
    #[validate(one_of(["walking"]).message("api.error.invalid"), invalid = "api.error.invalid")]
    activity: Option<String>,
    #[validate(
        min_value(-50_400).message("api.error.out_of_range"),
        max_value(50_400).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    utc_offset_s: Option<i64>,
}

/// The recorder chooses a fresh secret before creating a trip that it may want to share live.
#[laravel::input]
#[validate(authenticated)]
struct Recorder {
    #[validate(regex(r"\A[a-zA-Z0-9_-]{43}\z").message("api.error.invalid"), invalid = "api.error.invalid")]
    live_secret: Option<String>,
    #[validate(invalid = "api.error.invalid")]
    fence_upload: Option<bool>,
}

/// What `PATCH trips/{uuid}` says: every key is optional and only the keys sent change.
#[laravel::input]
#[validate(authenticated)]
pub struct EditTrip {
    #[validate(required.message("api.error.invalid"), invalid = "api.error.invalid")]
    in_stats: Sometimes<bool>,
    #[validate(
        required.message("api.error.invalid"),
        max_length(120).message("api.error.invalid"),
        regex(r"\A[^\p{Cc}]*\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    name: Sometimes<String>,
    #[validate(
        max_length(4000).message("api.error.invalid"),
        regex(r"\A[^\x00]*\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    description: Sometimes<Option<String>>,
    #[validate(
        required.message("api.error.required"),
        // 2020-01-01, as in `CreateTrip`.
        min_value(1_577_836_800_000_i64).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    ended_at_ms: Sometimes<i64>,
    #[validate(
        required.message("api.error.invalid"),
        one_of(["nb", "nn", "en", "es"]).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    lang: Sometimes<String>,
}

/// The query of `GET trips`. Read as text and checked by hand, because a bad value is a `422` with a key and
/// `Query<T>` would quietly use a default instead.
#[laravel::query]
pub struct ListQuery {
    limit: Option<String>,
    since: Option<String>,
    cursor: Option<String>,
}

/// The query of `GET trips/{uuid}`, read the same way.
#[laravel::query]
pub struct ShowQuery {
    max_points: Option<String>,
    fields: Option<String>,
    revision: Option<String>,
    preview_m: Option<String>,
}

/// Opt in to the revision returned by an owner write.
#[laravel::query]
pub struct RevisionQuery {
    revision: Option<String>,
}

/// `PUT trips/{uuid}`: creates the trip, and answers the trip as it is when this account made it before.
/// `404` for the `uuid` of another account's trip and for one this account deleted.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Query(query): Query<RevisionQuery>,
    input: ValidRequest<CreateTrip>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let recorder = request.validate::<Recorder>().await?;
    let fence = recorder.fence_upload.unwrap_or(false);
    // Every rule of the body runs before the path is looked at, so a refused body says nothing about the trip.
    if form.started_at_ms > latest_time_ms() {
        invalid!("started_at_ms" => "api.error.out_of_range");
    }
    let uuid = trip_uuid(&uuid)?;
    // Deleted trips are not brought back by a device that has not heard yet: it keeps its walk as a new trip.
    laravel::abort_if(DeletedTrip::exists_for(user.id, uuid).await?, 404)?;

    let create = Trip::create_once(
        user.id,
        uuid,
        timestamp(form.started_at_ms),
        form.activity.as_deref().unwrap_or("walking"),
        form.utc_offset_s
            .map_or(0, |seconds| i32::try_from(seconds).expect("validated to ±50,400")),
    );
    let (trip, created) = if recorder.live_secret.is_some() || fence {
        db::transaction(async |_| {
            let (mut trip, created) = create.await?;
            if fence {
                trip = Trip::lock(uuid).await?.or_abort(404)?;
                user.authorize(TripPolicy::update, &trip).await?;
                trip.fence_upload().await?;
            }
            if created && let Some(secret) = recorder.live_secret {
                live_walk::bind(&trip, &secret).await?;
            }
            Ok((trip, created))
        })
        .await?
    } else {
        create.await?
    };
    user.authorize(TripPolicy::view, &trip).await?;

    let status = if created { StatusCode::CREATED } else { StatusCode::OK };

    let mut answer = json!({ "trip": trip.summary() });
    if fence {
        answer["upload_epoch"] = json!(trip.upload_epoch);
    }
    if is_on(query.revision.as_deref()) {
        answer["revision"] = json!(trip.revision());
        answer["pristine_upload"] = json!(trip.pristine_upload());
        answer["generation"] = json!(trip.upload_generation());
    }
    Ok(private_json(status, answer))
}

/// `GET trips`: the account's trips, newest first, a page at a time, and what was deleted since a device last
/// asked (`docs/app-api.md`, "My trips").
pub async fn index(
    Authenticated(user): Authenticated<User>,
    Query(query): Query<ListQuery>,
) -> laravel::Result<Response> {
    let mut errors = InvalidInput::new();
    let limit = limit(query.limit.as_deref(), DEFAULT_LIMIT, MAX_LIMIT, &mut errors);
    // Only what `server_time` looks like: a device sends back what it was given.
    let since = match query.since.as_deref().map(parse_iso) {
        None => None,
        Some(Some(since)) => Some(since),
        Some(None) => {
            errors.add("since", "api.error.invalid");
            None
        }
    };
    let after = match query.cursor.as_deref().map(Cursor::parse) {
        None => None,
        Some(Some(cursor)) => Some(cursor),
        Some(None) => {
            errors.add("cursor", "api.error.invalid");
            None
        }
    };
    if !errors.is_empty() {
        return Err(errors.into());
    }

    // No `since`, or one older than the tombstones reach, is a full list: the device pages through all of
    // it, and removes what it holds that is not in it.
    let oldest = DeletedTrip::oldest();
    let since = since.filter(|since| *since > oldest);
    let full = since.is_none();

    let mut trips = Trip::query().filter(Trip::user_id.eq(user.id));
    if let Some(since) = since {
        trips = trips.filter(Trip::updated_at.gt(since - SYNC_OVERLAP_SECONDS.seconds()));
    }
    if let Some(Cursor { started_at, uuid }) = after {
        trips = trips.filter(db::raw!("(started_at, uuid) < ({started_at}, {uuid})"));
    }
    let mut trips = trips
        .order_by(Trip::started_at.desc())
        .order_by(Trip::uuid.desc())
        .limit(limit + 1)
        .get()
        .await?;

    let more = trips.len() as u64 > limit;
    trips.truncate(limit as usize);
    let next_cursor = more
        .then(|| trips.last().map(Cursor::of))
        .flatten()
        .map(|cursor| cursor.encode());

    let mut body = json!({
        "trips": trips.iter().map(Trip::summary).collect::<Vec<_>>(),
        "full": full,
        "server_time": server_time(),
    });
    if let (Some(since), None) = (since, &query.cursor) {
        let deleted = DeletedTrip::since(user.id, since - SYNC_OVERLAP_SECONDS.seconds()).await?;
        body["deleted"] = deleted
            .iter()
            .map(|trip| json!({ "uuid": trip.uuid.to_string(), "deleted_at": iso(trip.deleted_at) }))
            .collect();
    }
    if let Some(next_cursor) = next_cursor {
        body["next_cursor"] = json!(next_cursor);
    }

    Ok(private_json(StatusCode::OK, body))
}

/// `GET trips/{uuid}`: the trip and its track as flat arrays (`docs/app-api.md`, "One trip and its track").
/// The owner reads all of it; a friend it is shared with reads the cut version (`shared::answer`); anyone else
/// gets the `404` of a trip that is not there (`TripPolicy::reading`).
pub async fn show(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Query(query): Query<ShowQuery>,
    request: Request,
) -> laravel::Result<Response> {
    // The query is judged before the trip is looked up, as the body of every other route is.
    let wanted = TrackQuery::parse(&query)?;
    let uuid = trip_uuid(&uuid)?;
    if let Some(metres) = &query.preview_m {
        let trip = Trip::with_uuid(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::view, &trip).await?;
        let Some(hide_ends_m) = metres.parse::<i16>().ok().filter(|m| (0..=2000).contains(m)) else {
            invalid!("preview_m" => "api.error.out_of_range");
        };
        let grant = Sharing {
            hide_ends_m,
            gpx: false,
            access: "link",
            expires_at: None,
            own_view: false,
        };
        if !wanted.fields.is_empty() || query.revision.is_some() || trip.ended_at.is_none() {
            invalid!("preview_m" => "api.error.invalid");
        }
        return shared::answer(&trip, grant, &wanted, false).await;
    }
    if is_on(query.revision.as_deref()) {
        // The version and point prefix must describe the same snapshot for a guarded continuation.
        return db::transaction(async |_| {
            let trip = Trip::lock(uuid).await?.or_abort(404)?;
            user.authorize(TripPolicy::view, &trip).await?;
            // Every guarded read checks all sensors. Refuse oversized tracks before loading any point.
            laravel::abort_if(trip.point_count as usize > wanted.max_points, 412)?;
            let stored = TripPoint::track_of(trip.id, &TripPoint::FIELDS).await?;
            let has_sensors = stored.iter().any(TrackRow::has_sensors);
            Ok(private_json(
                StatusCode::OK,
                json!({
                    "trip": trip.summary(),
                    "track": Track::build(&stored, &wanted),
                    "has_sensors": has_sensors,
                    "revision": trip.revision(),
                    "pristine_upload": trip.pristine_upload(),
                    "generation": trip.upload_generation(),
                }),
            ))
        })
        .await;
    }
    let trip = Trip::with_uuid(uuid).await?.or_abort(404)?;
    let sharing = match TripPolicy::reading(&user, &trip).await?.or_abort(404)? {
        Reading::Owner => None,
        Reading::Shared(sharing) => Some(sharing),
    };
    if let Some(sharing) = sharing {
        // The sensors and the numbers of the points are the owner's: asking for them is refused, not answered.
        if !wanted.fields.is_empty() {
            invalid!("fields" => "api.error.invalid");
        }

        if is_on(request.header("x-mark-preview"))
            && request.path().starts_with("/account/")
            && mark_preview::eligible(&trip, request.header("host")).await
        {
            // Only a verified fixture takes a lock. Recheck its revision and policy under the same
            // lock as the cut, so an intervening upload cannot be labelled as simulated.
            return db::transaction(async |_| {
                let current = Trip::lock(uuid).await?.or_abort(404)?;
                laravel::abort_if(current.revision() != trip.revision(), 404)?;
                let Reading::Shared(access) = TripPolicy::reading(&user, &current).await?.or_abort(404)? else {
                    return Err(laravel::abort(404));
                };
                shared::answer(&current, access, &wanted, true).await
            })
            .await;
        }
        return shared::answer(&trip, sharing, &wanted, false).await;
    }

    let (track, walk) = Track::for_owner(&trip, wanted, user.weight_kg).await?;
    let mut body = json!({ "trip": trip.summary(), "track": track });
    if let Some(walk) = walk {
        body["walk"] = walk;
    }
    TripPlace::attach(&trip, &TripPlace::of(&trip).await?, true, &mut body);
    Ok(private_json(StatusCode::OK, body))
}

impl EditTrip {
    /// Check the clock and trimmed name before looking up the route's UUID.
    fn checked(&self) -> laravel::Result<(Option<String>, Option<i64>)> {
        let ended_at_ms = self.ended_at_ms.present().copied();
        if ended_at_ms.is_some_and(|ended| ended > latest_time_ms()) {
            invalid!("ended_at_ms" => "api.error.out_of_range");
        }
        let name = self.name.present().map(|name| name.trim().to_owned());
        if name.as_deref().is_some_and(str::is_empty) {
            invalid!("name" => "api.error.invalid");
        }
        Ok((name, ended_at_ms))
    }

    /// Apply the checked edit and return the persisted trip and any work for automatic naming.
    async fn apply_locked(
        &self,
        trip: Trip,
        name: Option<&str>,
        ended_at_ms: Option<i64>,
        hide_ends_m: f64,
    ) -> laravel::Result<(Trip, Option<NamingTrack>)> {
        // A trip whose end was cut keeps the end the cut gave it: a phone that sends its own end again (a lost
        // reply) is answered with the trip, not refused and not obeyed.
        let ended_at_ms = ended_at_ms.filter(|_| trip.cut_after_seq.is_none());
        if ended_at_ms.is_some_and(|ended| ended < trip.started_at.as_millisecond()) {
            invalid!("ended_at_ms" => "api.error.out_of_range");
        }
        let (id, now) = (trip.id, laravel::now().timestamp());
        let mut naming = None;

        if let Some(name) = name {
            db::query!("UPDATE trips SET name = {name}, name_typed = true, updated_at = {now} WHERE id = {id}")
                .update()
                .await?;
        }
        if let Some(&included) = self.in_stats.present()
            && included != trip.in_stats
        {
            db::query!("UPDATE trips SET in_stats = {included}, updated_at = {now} WHERE id = {id}")
                .update()
                .await?;
        }
        if let Some(description) = self.description.present() {
            let text = description.as_deref().unwrap_or_default().trim();
            db::query!("UPDATE trips SET description = NULLIF({text}, ''), updated_at = {now} WHERE id = {id}")
                .update()
                .await?;
        }
        if let Some(lang) = self.lang.present() {
            db::query!("UPDATE trips SET lang = {lang}, updated_at = {now} WHERE id = {id}")
                .update()
                .await?;
        }
        if let Some(ended_at_ms) = ended_at_ms {
            let ended_at = timestamp(ended_at_ms);
            db::query!("UPDATE trips SET ended_at = {ended_at}, updated_at = {now} WHERE id = {id}")
                .update()
                .await?;
            naming = trip.refold(true, hide_ends_m).await?;
        }

        Ok((Trip::find(id).await?.or_abort(404)?, naming))
    }
}

/// `PATCH trips/{uuid}`: a name a person typed, and the end of the trip (which computes every number and
/// names the trip from the tiles, in `lang`).
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Valid(form): Valid<EditTrip>,
) -> laravel::Result<Response> {
    let (name, ended_at_ms) = form.checked()?;
    let uuid = trip_uuid(&uuid)?;
    let hide_ends_m = f64::from(user.share_hide_ends_m);
    let (trip, naming) = db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        form.apply_locked(trip, name.as_deref(), ended_at_ms, hide_ends_m).await
    })
    .await?;

    // The lookup reads tiles after committing so it does not hold the trip lock. The write only renames
    // a trip nobody has named since (see `Trip::name_from`).
    let trip = match naming {
        Some(track) => {
            trip.name_from(track).await?;
            Trip::find(trip.id).await?.or_abort(404)?
        }
        None => trip,
    };

    let mut body = json!({ "trip": trip.summary() });
    if ended_at_ms.is_some()
        && let Some(walk) = statistics::walk(trip.id, user.weight_kg).await?
    {
        body["walk"] = walk;
    }
    Ok(private_json(StatusCode::OK, body))
}

/// Preconditions for finishing an unshared upload.
#[laravel::query]
pub struct FinishQuery {
    revision: Option<String>,
    next_seq: Option<i32>,
}

/// Finish exactly the upload confirmed by the client and capture the revision under the same lock.
pub async fn finish_unshared(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Query(query): Query<FinishQuery>,
    Valid(form): Valid<EditTrip>,
) -> laravel::Result<Response> {
    let (name, ended_at_ms) = form.checked()?;
    if name.is_none() {
        invalid!("name" => "api.error.required");
    }
    if ended_at_ms.is_none() {
        invalid!("ended_at_ms" => "api.error.required");
    }
    let uuid = trip_uuid(&uuid)?;
    db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        laravel::abort_if(query.next_seq != Some(trip.next_seq), 412)?;
        trip_deletion::require_upload(&trip, query.revision.as_deref().unwrap_or("")).await?;
        let (finished, _) = form
            .apply_locked(trip, name.as_deref(), ended_at_ms, f64::from(user.share_hide_ends_m))
            .await?;
        // A typed name is already persisted. No post-commit name lookup or refetch is needed.
        Ok(private_json(
            StatusCode::OK,
            json!({ "trip": finished.summary(), "revision": finished.revision() }),
        ))
    })
    .await
}

/// `DELETE trips/{uuid}`: the trip, its points, line and shares go, and its other devices are told at their
/// next sync.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
) -> laravel::Result<Response> {
    let uuid = trip_uuid(&uuid)?;
    let trip = Trip::with_uuid(uuid).await?.or_abort(404)?;
    user.authorize(TripPolicy::delete, &trip).await?;
    trip.erase().await?;

    Ok(no_content())
}

/// Where a page of the list ended: the start of the last trip and its `uuid`, which together are unique
/// and are what the list is ordered by. Opaque to a device: hexadecimal of `milliseconds:uuid`.
struct Cursor {
    started_at: Timestamp,
    uuid: Uuid,
}

impl Cursor {
    fn of(trip: &Trip) -> Cursor {
        Cursor {
            started_at: trip.started_at,
            uuid: trip.uuid,
        }
    }

    fn encode(&self) -> String {
        cursor::encode(self.started_at.as_millisecond(), self.uuid)
    }

    fn parse(text: &str) -> Option<Cursor> {
        let (milliseconds, uuid) = cursor::decode(text)?;

        Some(Cursor {
            started_at: Timestamp::from_millisecond(milliseconds).ok()?,
            uuid,
        })
    }
}

/// What a request for a track asked for, checked.
#[derive(Clone)]
pub struct TrackQuery {
    /// The most points the track may hold.
    max_points: usize,
    /// The extra arrays, in the order asked, each once.
    pub fields: Vec<&'static str>,
}

/// The most points a track holds unless it asks for fewer (and the most it may ask for).
const MAX_POINTS: usize = 20_000;

impl TrackQuery {
    pub fn parse(query: &ShowQuery) -> laravel::Result<TrackQuery> {
        let mut errors = InvalidInput::new();

        let max_points = match query.max_points.as_deref().map(str::parse::<usize>) {
            None => MAX_POINTS,
            Some(Ok(points)) if (2..=MAX_POINTS).contains(&points) => points,
            Some(Ok(_)) => {
                errors.add("max_points", "api.error.out_of_range");
                MAX_POINTS
            }
            Some(Err(_)) => {
                errors.add("max_points", "api.error.invalid");
                MAX_POINTS
            }
        };

        let mut fields: Vec<&'static str> = Vec::new();
        for name in query.fields.iter().flat_map(|fields| fields.split(',')) {
            match TripPoint::FIELDS.iter().find(|known| **known == name.trim()) {
                Some(known) if !fields.contains(known) => fields.push(known),
                Some(_) => {}
                None => {
                    errors.add("fields", "api.error.invalid");
                }
            }
        }
        if !errors.is_empty() {
            return Err(errors.into());
        }

        Ok(TrackQuery { max_points, fields })
    }

    /// `seq` is asked for to find which points lie in a zone: thinned numbers would name ranges that were not
    /// asked for, so such a track is never thinned.
    fn thins(&self, points: usize) -> bool {
        points > self.max_points && !self.fields.contains(&"seq")
    }
}

/// A track as the contract writes it: flat arrays, one entry per point, in `seq` order.
#[derive(Serialize)]
pub struct Track {
    count: usize,
    t: Vec<i64>,
    lat: Vec<f64>,
    lon: Vec<f64>,
    ele: Vec<Option<f64>>,
    /// The indices (not the numbers) of the points that start a segment, without `0`.
    starts: Vec<usize>,
    #[serde(flatten)]
    fields: serde_json::Map<String, serde_json::Value>,
}

impl Track {
    /// The owner's walk uses every point. Only the track returned to the device may be thinned.
    async fn for_owner(
        trip: &Trip,
        wanted: TrackQuery,
        weight: Option<f64>,
    ) -> laravel::Result<(Track, Option<Value>)> {
        let mut walk = None;
        if trip.ended_at.is_some() && trip.point_count >= 2 {
            walk = statistics::walk(trip.id, weight).await?;
            if walk.is_none() {
                // A trip without hours may predate the backfill or contain only driving.
                // Read the sensors with the track, exposing only the fields actually requested.
                let rows = TripPoint::track_of(trip.id, &["speed", "steps"]).await?;
                let offset = trip.utc_offset_s;
                return Ok(task::spawn_blocking(move || {
                    let walk = statistics::walk_from_track(&rows, offset, weight);
                    (Track::build(&rows, &wanted), walk)
                })
                .await?);
            }
        }
        // Thinning a long track takes tens of milliseconds, a difficult shape can take seconds.
        let rows = TripPoint::track_of(trip.id, &wanted.fields).await?;
        let track = if wanted.thins(rows.len()) {
            task::spawn_blocking(move || Track::build(&rows, &wanted)).await?
        } else {
            Track::build(&rows, &wanted)
        };
        Ok((track, walk))
    }

    pub fn build(stored: &[TrackRow], wanted: &TrackQuery) -> Track {
        let kept: Vec<usize> = if wanted.thins(stored.len()) {
            let fixes: Vec<Fix> = stored.iter().map(Fix::from).collect();
            keep_most_important(&importance(&fixes), wanted.max_points)
        } else {
            (0..stored.len()).collect()
        };

        let mut track = Track {
            count: kept.len(),
            t: Vec::with_capacity(kept.len()),
            lat: Vec::with_capacity(kept.len()),
            lon: Vec::with_capacity(kept.len()),
            ele: Vec::with_capacity(kept.len()),
            starts: Vec::new(),
            fields: serde_json::Map::new(),
        };
        for (at, &index) in kept.iter().enumerate() {
            let row = &stored[index].fix;
            track.t.push(row.t);
            track.lat.push(row.lat);
            track.lon.push(row.lon);
            track.ele.push(row.ele);
            if at > 0 && row.new_segment {
                track.starts.push(at);
            }
        }
        for field in &wanted.fields {
            let values = kept.iter().map(|&index| stored[index].value(field));
            track.fields.insert((*field).to_owned(), values.collect());
        }

        track
    }
}
