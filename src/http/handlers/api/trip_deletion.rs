//! Owner-only preconditions for writing or deleting a trip without stored shares.

use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use serde_json::json;

use crate::http::handlers::api::{no_content, private_json, trips::trip_uuid};
use crate::models::{Trip, TripPolicy, TripShare, User, live_walk};

/// The owner revision from an unshared summary, a guarded snapshot or a guarded create, append or finish.
#[laravel::input]
#[validate(authenticated)]
pub struct ExpectedTrip {
    #[validate(
        required.message("api.error.required"),
        regex(r"\A[0-9a-f]{64}\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    revision: String,
}

/// Inspect the owner's trip revision and whether deletion would remove any stored shares.
pub async fn show(Authenticated(user): Authenticated<User>, Params(uuid): Params<String>) -> laravel::Result<Response> {
    let trip = Trip::with_uuid(trip_uuid(&uuid)?).await?.or_abort(404)?;
    user.authorize(TripPolicy::delete, &trip).await?;
    Ok(private_json(
        StatusCode::OK,
        json!({
            "trip": trip.summary(),
            "revision": trip.revision(),
            "has_shares": TripShare::any_for(&trip).await?,
        }),
    ))
}

/// Check the revision and upload invariants under the caller's trip lock.
pub(super) async fn require_upload(trip: &Trip, revision: &str) -> laravel::Result<()> {
    laravel::abort_if(
        !trip.pristine_upload() || trip.revision() != revision || TripShare::any_for(trip).await?,
        412,
    )
}

/// Delete only the expected version while it has no shares. Sharing and editing use the same trip lock.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Valid(expected): Valid<ExpectedTrip>,
) -> laravel::Result<Response> {
    let uuid = trip_uuid(&uuid)?;
    db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::delete, &trip).await?;
        laravel::abort_if(
            trip.revision() != expected.revision
                || TripShare::any_for(&trip).await?
                || live_walk::outstanding(&trip).await?,
            412,
        )?;
        trip.erase().await
    })
    .await?;

    Ok(no_content())
}
