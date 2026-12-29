//! Cutting the ends off a recorded trip, for good (`docs/app-api.md`, "Cut the ends off a trip"). One handler for
//! `/api` and `/account`, and a trip of another account is a `404`. The rules are `Trip::trim`'s.

use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::{Valid, invalid};
use serde_json::json;

use crate::http::handlers::api::private_json;
use crate::http::handlers::api::trips::trip_uuid;
use crate::models::{Trip, TripPolicy, User};

/// What `POST trips/{uuid}/trim` says: the first and the last `seq` to keep. `null`, or no key, leaves that end.
#[laravel::input]
#[validate(authenticated)]
pub struct Ends {
    #[validate(
        min_value(0).message("api.error.out_of_range"),
        max_value(2_000_000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    from_seq: Option<i64>,
    #[validate(
        min_value(0).message("api.error.out_of_range"),
        max_value(2_000_000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    to_seq: Option<i64>,
}

impl Ends {
    /// The two numbers, once they say something: at least one of them, and the first below the last.
    fn checked(&self) -> laravel::Result<(Option<i32>, Option<i32>)> {
        match (self.from_seq, self.to_seq) {
            (None, None) => invalid!("from_seq" => "api.error.required"),
            (Some(from), Some(to)) if from >= to => invalid!("to_seq" => "api.error.invalid"),
            _ => {}
        }
        let number = |seq: i64| i32::try_from(seq).expect("a validated number fits an integer");

        Ok((self.from_seq.map(number), self.to_seq.map(number)))
    }
}

/// `POST trips/{uuid}/trim`: keeps the points between the two numbers and deletes the rest of an ended trip, and
/// answers the trip as it is then.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Valid(ends): Valid<Ends>,
) -> laravel::Result<Response> {
    // The body is judged before the trip is looked up, so a refusal of it says nothing about the trip.
    let (from_seq, to_seq) = ends.checked()?;
    let uuid = trip_uuid(&uuid)?;
    let hide_ends_m = f64::from(user.share_hide_ends_m);

    let (trip, naming) = db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        if trip.ended_at.is_none() {
            invalid!("trip" => "api.error.trip_running");
        }
        let Some(trimmed) = trip.trim(from_seq, to_seq, hide_ends_m).await? else {
            invalid!("trip" => "api.error.trip_trim_too_short");
        };
        Ok(trimmed)
    })
    .await?;

    // Named again from what is left, after the commit as for a delete (`Trip::name_from`).
    let trip = match naming {
        Some(track) => {
            trip.name_from(track).await?;
            Trip::find_or_fail(trip.id).await?
        }
        None => trip,
    };

    Ok(private_json(StatusCode::OK, json!({ "trip": trip.summary() })))
}
