//! Owner-only direct grants with preconditions for clients preserving existing settings.

use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::validation::{Sometimes, ValidRequest, invalid};
use serde_json::json;

use crate::http::handlers::api::{
    friends::friendship_id, no_content, private_json, trip_shares::check_deadline, trips::trip_uuid,
};
use crate::models::{DirectGrant, Friendship, Trip, TripPolicy, TripShare, User, follow_shares};
use crate::rules::{UsernameFormat, is_username};

/// The exact username the friendship must still represent.
#[laravel::query]
pub struct DirectRecipient {
    username: Option<String>,
}

/// The grant and settings the owner already observed.
#[laravel::input]
pub struct ExpectedGrant {
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    id: Uuid,
    #[validate(
        required.message("api.error.required"),
        min_value(0).message("api.error.out_of_range"),
        max_value(2000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    hide_ends_m: i64,
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    gpx: bool,
    #[validate(
        required.message("api.error.required"),
        regex(r"\A[0-9]{1,20}\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    version: String,
}

impl ExpectedGrant {
    fn matches(&self, grant: &DirectGrant) -> bool {
        self.id == grant.id
            && self.hide_ends_m == i64::from(grant.hide_ends_m)
            && self.gpx == grant.gpx
            && self.version == grant.version
    }
}

/// Settings for one direct grant, conditional on the observed grant or its absence.
#[laravel::input]
#[validate(authenticated)]
pub struct SetGrant {
    #[validate(
        required.message("api.error.required"),
        UsernameFormat.message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    username: String,
    #[validate(invalid = "api.error.invalid")]
    expected: Sometimes<Option<ExpectedGrant>>,
    #[validate(
        required.message("api.error.required"),
        min_value(0).message("api.error.out_of_range"),
        max_value(2000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    hide_ends_m: i64,
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    gpx: bool,
    #[validate(regex(r"\A[0-9a-f]{64}\z").message("api.error.invalid"), invalid = "api.error.invalid")]
    revision: Option<String>,
}

/// Withdraw a single observed direct grant for this exact peer.
#[laravel::input]
#[validate(authenticated)]
pub struct WithdrawGrant {
    #[validate(
        required.message("api.error.required"),
        UsernameFormat.message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    username: String,
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    expected: ExpectedGrant,
}

/// Read just the matching direct grant and its version. The owner's other shares are outside this response.
pub async fn show(
    Authenticated(user): Authenticated<User>,
    Params((uuid, id)): Params<(String, String)>,
    Query(peer): Query<DirectRecipient>,
) -> laravel::Result<Response> {
    let Some(username) = peer.username else {
        invalid!("username" => "api.error.required");
    };
    if !is_username(&username) {
        invalid!("username" => "api.error.invalid");
    }
    let trip = Trip::with_uuid(trip_uuid(&uuid)?).await?.or_abort(404)?;
    user.authorize(TripPolicy::update, &trip).await?;
    let id = friendship_id(&id)?;
    let share = TripShare::direct_grant_for(&trip, id, &username).await?;
    Ok(private_json(StatusCode::OK, json!({ "share": share })))
}

async fn lock_grant(user: &User, uuid: Uuid, id: i64, username: &str) -> laravel::Result<Trip> {
    // A preliminary owner check keeps an unrelated caller from locking users or the trip.
    let observed = Trip::with_uuid(uuid).await?.or_abort(404)?;
    user.authorize(TripPolicy::update, &observed).await?;
    // Blocking and guarded relationship changes take the same user locks. Take the trip before the friendship
    // row because ordinary share writes also lock the trip before their recipients.
    let peer = Friendship::lock_users_for(user.id, id, username).await?.or_abort(412)?;
    let trip = Trip::lock(uuid).await?.or_abort(404)?;
    user.authorize(TripPolicy::update, &trip).await?;
    let pair = Friendship::lock_for_pair(user.id, peer, id, username)
        .await?
        .or_abort(412)?;
    laravel::abort_if(
        pair.state != "accepted" || !Friendship::accepted_among(user.id, &[id]).await?.contains(&id),
        412,
    )?;
    Ok(trip)
}

/// Create a missing grant or edit exactly the observed one. Giving more access also requires the trip revision.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params((uuid, id)): Params<(String, String)>,
    input: ValidRequest<SetGrant>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let web = request.path().starts_with("/account/");
    let uuid = trip_uuid(&uuid)?;
    let id = friendship_id(&id)?;
    let Some(expected) = form.expected.present() else {
        invalid!("expected" => "api.error.required");
    };
    let metres = i16::try_from(form.hide_ends_m).expect("a validated cut fits a smallint");
    let (status, share) = db::transaction(async |_| {
        let trip = lock_grant(&user, uuid, id, &form.username).await?;
        if trip.ended_at.is_none() {
            invalid!("trip" => "api.error.trip_running");
        }
        let current = TripShare::direct_grant(trip.id, id).await?;
        let widens = match (&current, expected) {
            (None, None) => true,
            (Some(grant), Some(expected)) if expected.matches(grant) => {
                metres < grant.hide_ends_m || (form.gpx && !grant.gpx)
            }
            _ => return Err(laravel::abort(412)),
        };
        laravel::abort_if(widens && form.revision.as_deref() != Some(&trip.revision()), 412)?;

        let deadline = current.as_ref().and_then(|grant| grant.expires_at);
        let refresh = current.as_ref().is_none_or(|grant| metres != grant.hide_ends_m);
        let status = if let Some(grant) = current {
            if metres == grant.hide_ends_m && form.gpx == grant.gpx {
                return Ok((StatusCode::OK, grant));
            }
            TripShare::change(
                grant.id,
                (metres != grant.hide_ends_m).then_some(metres),
                (form.gpx != grant.gpx).then_some(form.gpx),
                None,
            )
            .await?;
            StatusCode::OK
        } else {
            TripShare::make_friends(&trip, &[id], metres, form.gpx).await?;
            StatusCode::CREATED
        };
        // GPX rights are read from the grant. The same cut keeps its stored line and cells.
        if refresh {
            follow_shares(&trip).await?;
        }
        if web {
            check_deadline(deadline).await?;
        }
        let grant = TripShare::direct_grant(trip.id, id).await?.or_abort(412)?;
        Ok((status, grant))
    })
    .await?;
    Ok(private_json(status, json!({ "share": share })))
}

/// Withdraw only the observed grant, even if the owner later edited the trip.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params((uuid, id)): Params<(String, String)>,
    Valid(form): Valid<WithdrawGrant>,
) -> laravel::Result<Response> {
    let uuid = trip_uuid(&uuid)?;
    let id = friendship_id(&id)?;
    db::transaction(async |_| {
        let trip = lock_grant(&user, uuid, id, &form.username).await?;
        let grant = TripShare::direct_grant(trip.id, id).await?.or_abort(412)?;
        laravel::abort_if(!form.expected.matches(&grant), 412)?;
        TripShare::withdraw(grant.id).await?;
        follow_shares(&trip).await
    })
    .await?;
    Ok(no_content())
}
