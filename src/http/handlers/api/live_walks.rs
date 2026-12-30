//! The controls of one running recording and the narrow live read for its viewers, under `/account` (the web's
//! recorder) and `/api` (the app's): `docs/app-api.md`, "Live consent for one walk".

use laravel::hash::{self, Password};
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::validation::{ValidRequest, invalid};
use serde_json::json;

use super::{
    friends::{Username, friendship_id},
    no_content, private_json,
    trips::trip_uuid,
};
use crate::models::{TripPolicy, User, live_walk};

/// Owner state has no recording secret. A second browser can withdraw, never claim the walk.
pub async fn audience(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
) -> laravel::Result<Response> {
    Ok(private_json(
        StatusCode::OK,
        live_walk::audience(&user, trip_uuid(&uuid)?).await?,
    ))
}

/// Discover at most 100 authorized walks.
pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    let walks = TripPolicy::live(&user, None, None, None, None).await?;
    live_walk::map_checked(user.id).await;
    Ok(private_json(StatusCode::OK, json!({"walks": walks})))
}

/// Optional cursor from the last authorized display. A missing or stale cursor means full resync.
#[laravel::query]
pub struct Cursor {
    source: Option<String>,
    epoch: Option<i64>,
    since: Option<i64>,
}

/// Both initial and changed reads reauthorize the display in one statement.
pub async fn show(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Query(cursor): Query<Cursor>,
) -> laravel::Result<Response> {
    let walk = TripPolicy::live(
        &user,
        Some(trip_uuid(&uuid)?),
        cursor.source,
        cursor.epoch,
        cursor.since,
    )
    .await?
    .pop()
    .or_abort(404)?;
    Ok(private_json(StatusCode::OK, walk))
}

/// Explicit confirmation covers this source, this audience and the eligible trail from the start.
#[laravel::input]
#[validate(authenticated)]
pub struct Confirmation {
    #[validate(
        required.message("api.error.required"),
        regex(r"\A[a-zA-Z0-9_-]{43}\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    live_secret: String,
    #[validate(
        required.message("api.error.required"),
        regex(r"\A[0-9a-f]{64}\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    generation: String,
    #[validate(
        required.message("api.error.required"),
        regex(r"\A[0-9a-f]{64}\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    revision: String,
    #[validate(
        required.message("api.error.required"),
        min_value(0).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    next_seq: i32,
    #[validate(
        required.message("api.error.required"),
        min_value(0).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    epoch: i64,
    #[validate(
        required.message("api.error.required"),
        regex(r"\A[0-9a-f]{64}\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    version: String,
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    share_from_start: bool,
    eligible: Option<String>,
    public_mask: Option<i32>,
    #[validate(invalid = "api.error.invalid")]
    password: Option<Password>,
    public_route: Option<String>,
    wait_for_contact: Option<bool>,
    confirmation: Option<Uuid>,
}

impl Confirmation {
    fn proof(self, request: &Request) -> laravel::Result<live_walk::Proof> {
        if self.password.is_some() {
            invalid!(password => "api.error.invalid");
        }
        if !self.share_from_start {
            invalid!("share_from_start" => "api.error.invalid");
        }
        Ok(live_walk::Proof {
            secret: self.live_secret,
            public_mask: self.public_mask,
            public_route: self.public_route,
            waits: self.wait_for_contact == Some(true),
            generation: self.generation,
            revision: self.revision,
            next_seq: self.next_seq,
            epoch: self.epoch,
            version: self.version,
            eligible: self.eligible,
            confirmation: self.confirmation,
            // Only the app's guard reads a token: a header beside a browser's session names no sign-in.
            bearer: request
                .path()
                .starts_with("/api/")
                .then(|| request.bearer_token().map(str::to_owned))
                .flatten(),
        })
    }
}

/// The complete set of accepted friendships that the recorder confirmed.
#[laravel::input]
#[validate(authenticated)]
struct Selection {
    #[validate(
        required.message("api.error.required"),
        one_of(["selected", "all", "online"]).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    mode: String,
    #[validate(
        required.message("api.error.required"),
        min_items(1).message("api.error.invalid"),
        each(min_value(1).message("api.error.invalid")).invalid("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    friends: Vec<i64>,
}

/// Replace the entire audience, including any pending offers.
pub async fn replace(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    input: ValidRequest<Confirmation>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let selected = request.validate::<Selection>().await?;
    Ok(private_json(
        StatusCode::OK,
        live_walk::replace(
            &user,
            trip_uuid(&uuid)?,
            form.proof(&request)?,
            selected.friends,
            match selected.mode.as_str() {
                "all" => live_walk::Audience::All,
                "online" => live_walk::Audience::Online,
                _ => live_walk::Audience::Selected,
            },
        )
        .await?,
    ))
}

/// A new outgoing request, identified across lost replies.
#[laravel::input]
#[validate(authenticated)]
struct Offer {
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    operation: Uuid,
}

/// Only a newly created pending request may carry an offer.
pub async fn request(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    input: ValidRequest<Confirmation>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let offer = request.validate::<Offer>().await?;
    let username = request.validate::<Username>().await?.username;
    let id = live_walk::request(
        &user,
        trip_uuid(&uuid)?,
        form.proof(&request)?,
        username,
        offer.operation,
    )
    .await?;
    Ok(private_json(StatusCode::CREATED, json!({"friendship_id": id})))
}

/// Compare the last acknowledged renewal to reject late duplicate pulses.
#[laravel::input]
#[validate(authenticated)]
struct Lease {
    #[validate(
        required.message("api.error.required"),
        min_value(0).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    pulse: i64,
}

/// Renew the source only with fresh affirmative verification.
pub async fn renew(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    input: ValidRequest<Confirmation>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let lease = request.validate::<Lease>().await?;
    Ok(private_json(
        StatusCode::OK,
        live_walk::renew(&user, trip_uuid(&uuid)?, form.proof(&request)?, lease.pulse).await?,
    ))
}

/// Any owner device can stop the observed publication without a source credential.
#[laravel::input]
#[validate(authenticated)]
pub struct Withdrawal {
    #[validate(
        required.message("api.error.required"),
        regex(r"\A[0-9a-f]{64}\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    generation: String,
    #[validate(
        required.message("api.error.required"),
        min_value(0).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    epoch: i64,
    #[validate(regex(r"\A[0-9a-f]{64}\z").message("api.error.invalid"), invalid = "api.error.invalid")]
    version: Option<String>,
    confirmation: Option<Uuid>,
}

/// Idempotently end all grants of this epoch.
pub async fn stop(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Valid(form): Valid<Withdrawal>,
) -> laravel::Result<Response> {
    live_walk::withdraw(
        &user,
        trip_uuid(&uuid)?,
        form.generation,
        form.epoch,
        form.confirmation,
        None,
    )
    .await?;
    Ok(no_content())
}

/// Withdraw just this offer or grant. Never end the friendship.
pub async fn withdraw(
    Authenticated(user): Authenticated<User>,
    Params((uuid, id)): Params<(String, String)>,
    Valid(form): Valid<Withdrawal>,
) -> laravel::Result<Response> {
    let Some(version) = form.version else {
        invalid!("version" => "api.error.required");
    };
    live_walk::withdraw(
        &user,
        trip_uuid(&uuid)?,
        form.generation,
        form.epoch,
        None,
        Some((friendship_id(&id)?, version)),
    )
    .await?;
    Ok(no_content())
}

/// Make, change or remove the walk's public link. Who among the friends sees the walk stays as it is.
pub async fn publish(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    input: ValidRequest<Confirmation>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    Ok(private_json(
        StatusCode::OK,
        live_walk::public(&user, trip_uuid(&uuid)?, form.proof(&request)?, None).await?,
    ))
}

/// Match the limits of the phone and of the framework's bcrypt password field.
fn link_password(password: &Password) -> laravel::Result<&str> {
    let value = password.as_str();
    if value.trim() != value || value.chars().count() < 8 || value.chars().any(char::is_control) {
        invalid!(password => "api.error.invalid");
    }
    Ok(value)
}

/// Publish a password-protected link. Hash before taking any database locks.
pub async fn protect(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    input: ValidRequest<Confirmation>,
) -> laravel::Result<Response> {
    let (mut form, request) = input.into_parts();
    let Some(password) = form.password.take() else {
        invalid!(password => "api.error.required");
    };
    let uuid = trip_uuid(&uuid)?;
    let proof = form.proof(&request)?;
    let hash = hash::make(link_password(&password)?).await?;
    Ok(private_json(
        StatusCode::OK,
        live_walk::public(&user, uuid, proof, Some(hash)).await?,
    ))
}

/// A viewer supplies the password once, separately from the secret in the link.
#[laravel::input]
#[validate(anyone)]
pub struct Unlock {
    #[validate(required.message("api.error.required"), invalid = "api.error.invalid")]
    password: Password,
}

/// Issue a credential for this publication only. A fresh read still checks the lease, grant and account.
pub async fn unlock(input: ValidRequest<Unlock>) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let code = request.bearer_token().or_abort(404)?;
    let token = TripPolicy::unlock_walk(code, link_password(&form.password)?).await?;
    Ok(private_json(StatusCode::OK, json!({"access_token": token})))
}

/// The credential travels only as a bearer header, never in an HTTP address.
pub async fn watch(Query(cursor): Query<Cursor>, request: Request) -> laravel::Result<Response> {
    let code = request.bearer_token().or_abort(404)?;
    // A missing or malformed tab id can never change the right to view a walk.
    let viewer = request.header("x-live-viewer").and_then(|id| trip_uuid(id).ok());
    Ok(private_json(
        StatusCode::OK,
        TripPolicy::public_walk(code, request.header("x-live-access"), cursor.since, viewer).await?,
    ))
}
