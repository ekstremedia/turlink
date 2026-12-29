//! The shares of one trip, for its owner: make them, list them, change one, withdraw one
//! (`docs/app-api.md`, "Make, list, change and withdraw").
//!
//! Answered under `/api` and `/account` by the same handlers (`routes::trips`). A share is made **on purpose** and
//! only for a trip that has ended; every one **cuts** the first and last `hide_ends_m` metres (default the
//! account's setting), and what a reader is shown of it is decided by `TripPolicy::reading`, never here.
//!
//! Making, changing or withdrawing a share of a trip happens under the trip's row lock together with the cuts the
//! friends' lists read (`models::follow_shares`), in one transaction: no reader sees a share without the cut it
//! needs, or a cut that outlives the share it was made for. Every rule of the body is judged before the trip is
//! looked up, so that a body that is wrong says nothing about whether the trip exists.

use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::{Timestamp, ToSpan};
use laravel::validation::{InvalidInput, Sometimes, ValidRequest, invalid};
use serde_json::json;

use crate::http::handlers::api::trips::trip_uuid;
use crate::http::handlers::api::{no_content, private_json};
use crate::models::{Friendship, ShareRow, Trip, TripPolicy, TripShare, User, follow_shares};

/// What `POST trips/{uuid}/shares` says. Only `kind` is required; the rest default from the account's settings.
/// (At most 50 friends at once: the contract's choice, written as a number in the rule below.)
#[laravel::input]
#[validate(authenticated)]
pub struct CreateShare {
    #[validate(
        required.message("api.error.required"),
        one_of(["link", "friend", "all_friends"]).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    kind: String,
    #[validate(
        min_value(0).message("api.error.out_of_range"),
        max_value(2000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    hide_ends_m: Option<i64>,
    #[validate(invalid = "api.error.invalid")]
    gpx: Option<bool>,
    // `null` is "never expires": `Present(None)`. Only a link has an expiry.
    #[validate(
        min_value(1).message("api.error.out_of_range"),
        max_value(365).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    expires_in_days: Sometimes<Option<i64>>,
    // Friendship ids. A list that is too long is refused here; one that is missing or empty for `friend` below.
    #[validate(
        max_items(50).message("api.error.out_of_range"),
        each(min_value(1).message("api.error.invalid")).invalid("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    friends: Option<Vec<i64>>,
}

/// Web-only preconditions. Keep extra JSON keys inert on the existing bearer mount.
#[laravel::input]
#[validate(authenticated)]
struct WebReplacement {
    #[validate(invalid = "api.error.invalid")]
    expected_grants: Option<String>,
}

/// What the web page saw in the share it changes. The app sends neither.
#[laravel::input]
#[validate(authenticated)]
struct WebEdit {
    #[validate(invalid = "api.error.invalid")]
    expected_hide_ends_m: Option<i64>,
    #[validate(invalid = "api.error.invalid")]
    expected_gpx: Option<bool>,
}

/// What `PATCH trips/{uuid}/shares/{id}` says: every key is optional and only the keys sent change.
#[laravel::input]
#[validate(authenticated)]
pub struct EditShare {
    #[validate(
        required.message("api.error.required"),
        min_value(0).message("api.error.out_of_range"),
        max_value(2000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    hide_ends_m: Sometimes<i64>,
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    gpx: Sometimes<bool>,
    #[validate(
        min_value(1).message("api.error.out_of_range"),
        max_value(365).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    expires_in_days: Sometimes<Option<i64>>,
}

/// `days` days from now. A timestamp is an instant and takes no calendar units, so a day is 24 hours.
fn in_days(days: i64) -> Timestamp {
    laravel::now().timestamp() + (days * 24).hours()
}

/// A validated number of metres, which fits a `smallint`.
fn metres(number: i64) -> i16 {
    i16::try_from(number).expect("a validated number of metres fits a smallint")
}

/// A later recipient or cut rebuild may have outlived an earlier, time-limited grant.
/// Compare once at the end of a conditional write, using the same clock as the grant policy.
pub(super) async fn check_deadline(deadline: Option<Timestamp>) -> laravel::Result<()> {
    if let Some(until) = deadline {
        // Wakeups may have to wait on the outbox. Include that time before accepting the edit.
        db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
        let active = db::query!("SELECT {until}::timestamp > clock_timestamp()")
            .scalar::<bool>()
            .await?;
        laravel::abort_if(active != Some(true), 412)?;
    }
    Ok(())
}

/// `GET trips/{uuid}/shares`: the shares in force, newest first. Only the owner; a friend gets the `404`.
pub async fn index(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
) -> laravel::Result<Response> {
    let uuid = trip_uuid(&uuid)?;
    let trip = Trip::with_uuid(uuid).await?.or_abort(404)?;
    user.authorize(TripPolicy::update, &trip).await?;

    let shares: Vec<_> = TripShare::in_force(&trip).await?.iter().map(ShareRow::json).collect();

    Ok(private_json(StatusCode::OK, json!({ "shares": shares })))
}

/// `POST trips/{uuid}/shares`: a link, a share for chosen friends, or one for every friend.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    input: ValidRequest<CreateShare>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let expected_grants = if request.path().starts_with("/account/") {
        request.validate::<WebReplacement>().await?.expected_grants
    } else {
        None
    };
    let friends = form.friends.clone().unwrap_or_default();
    if form.kind == "friend" && friends.is_empty() {
        invalid!("friends" => "api.error.required");
    }
    let hide_ends_m = form.hide_ends_m.map_or(user.share_hide_ends_m, metres);
    let gpx = form.gpx.unwrap_or(user.share_gpx);
    // A new link lives as long as asked, `null` for ever, and the account's setting when the request says nothing.
    let expires_at = match form.expires_in_days.present() {
        Some(days) => days.map(in_days),
        None => user.share_link_days.map(|days| in_days(i64::from(days))),
    };
    let uuid = trip_uuid(&uuid)?;

    let shares = db::transaction(async |_| {
        // Group grants snapshot their audience without locking individual friendships. Coordinate
        // only this write with User::erase, before taking any user or trip lock.
        if form.kind == "all_friends" {
            db::query!("SELECT pg_advisory_xact_lock_shared('social_activity'::regclass::int, 1)")
                .statement()
                .await?;
        }
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        if trip.ended_at.is_none() {
            invalid!("trip" => "api.error.trip_running");
        }

        if form.kind != "link"
            && let Some(expected) = &expected_grants
        {
            let targets = if form.kind == "friend" { friends.as_slice() } else { &[] };
            laravel::abort_if(TripShare::observed_grants(&trip, targets).await? != *expected, 412)?;
        }
        let mut made: Vec<Uuid> = Vec::new();
        match form.kind.as_str() {
            "link" => made.push(TripShare::make_link(&trip, hide_ends_m, gpx, expires_at).await?),
            "all_friends" => made.push(TripShare::make_all_friends(&trip, hide_ends_m, gpx).await?),
            _ => {
                // A friendship id of someone who is not an accepted friend of this account is a refusal on the
                // item, never a `404`: the owner is asking about their own friends.
                let accepted = Friendship::lock_accepted_among(user.id, &friends).await?;
                let mut errors = InvalidInput::new();
                for (position, id) in friends.iter().enumerate() {
                    if !accepted.contains(id) {
                        errors.add(format!("friends.{position}"), "api.error.not_friends");
                    }
                }
                if !errors.is_empty() {
                    return Err(errors.into());
                }
                // A friend named twice has one share, in the first place.
                let mut chosen: Vec<i64> = Vec::with_capacity(friends.len());
                for id in &friends {
                    if !chosen.contains(id) {
                        chosen.push(*id);
                    }
                }
                made = TripShare::make_friends(&trip, &chosen, hide_ends_m, gpx).await?;
            }
        }
        if form.kind != "link" {
            // Every observed grant must keep its id. An expiry during a lock wait starts a new
            // interval, so roll back the whole group in that case.
            if let Some(expected) = &expected_grants {
                let kept = expected
                    .split(',')
                    .filter_map(|row| row.split_once(':'))
                    .all(|(id, _)| Uuid::parse_str(id).is_ok_and(|id| made.contains(&id)));
                laravel::abort_if(!kept, 412)?;
            }
            follow_shares(&trip).await?;
        }

        let shares = TripShare::among(&trip, &made).await?;
        assert_eq!(shares.len(), made.len(), "the shares were just made");
        if form.kind != "link" && expected_grants.is_some() {
            check_deadline(shares.iter().filter_map(|share| share.expires_at).min()).await?;
        }
        Ok(shares.iter().map(ShareRow::json).collect::<Vec<_>>())
    })
    .await?;

    Ok(private_json(StatusCode::CREATED, json!({ "shares": shares })))
}

/// `PATCH trips/{uuid}/shares/{id}`: new settings for a share; the code of a link stays, and `expires_in_days`
/// counts from now. A share that is not this trip's, a view code and an id that is not one are a `404`.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Params((uuid, id)): Params<(String, String)>,
    input: ValidRequest<EditShare>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let observed = if request.path().starts_with("/account/") {
        Some(request.validate::<WebEdit>().await?)
    } else {
        None
    };
    let uuid = trip_uuid(&uuid)?;
    let id = Uuid::parse_str(&id).ok().or_abort(404)?;

    let share = db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        let share = TripShare::of_trip(&trip, id).await?.or_abort(404)?;

        let conditional = observed.filter(|edit| edit.expected_hide_ends_m.is_some() || edit.expected_gpx.is_some());
        if let Some(expected) = &conditional {
            laravel::abort_if(
                expected.expected_hide_ends_m != Some(i64::from(share.hide_ends_m))
                    || expected.expected_gpx != Some(share.gpx),
                412,
            )?;
        }

        // Take the recipient lock after the trip, as on creation. A concurrent cascade may have removed the share.
        if let Some(friendship) = share.friendship_id {
            laravel::abort_if(
                Friendship::lock_accepted_among(user.id, &[friendship])
                    .await?
                    .is_empty(),
                404,
            )?;
        }

        // An expiry is only for a link: the other kinds end with the friendship or the withdrawal.
        let expires_at = form
            .expires_in_days
            .present()
            .filter(|_| share.kind == "link")
            .map(|days| days.map(in_days));
        TripShare::change(
            id,
            form.hide_ends_m.present().copied().map(metres),
            form.gpx.present().copied(),
            expires_at,
        )
        .await?;
        if share.kind != "link" {
            follow_shares(&trip).await?;
        }

        let result = TripShare::of_trip(&trip, id).await?.or_abort(404)?;
        if conditional.is_some() && share.kind != "link" {
            check_deadline(result.expires_at).await?;
        }
        Ok(result.json())
    })
    .await?;

    Ok(private_json(StatusCode::OK, json!({ "share": share })))
}

/// `DELETE trips/{uuid}/shares/{id}`: withdrawn at once, and the cuts only it needed go with it.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params((uuid, id)): Params<(String, String)>,
) -> laravel::Result<Response> {
    let uuid = trip_uuid(&uuid)?;
    let id = Uuid::parse_str(&id).ok().or_abort(404)?;

    db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        let share = TripShare::of_trip(&trip, id).await?.or_abort(404)?;

        TripShare::withdraw(id).await?;
        if share.kind != "link" {
            follow_shares(&trip).await?;
        }

        Ok(())
    })
    .await?;

    Ok(no_content())
}
