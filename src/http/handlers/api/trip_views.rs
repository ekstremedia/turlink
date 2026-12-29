//! `POST trips/{uuid}/view`: the ten-minute code that opens the trip page in the app
//! (`docs/app-api.md`, "The trip page for the app: a ten-minute code").
//!
//! The code is a `view` row of the share table. This handler only makes it; the page (`/t/{code}`) and
//! `GET /api/shared/{code}` read it as they read a link's.

use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::json;

use crate::http::handlers::api::private_json;
use crate::http::handlers::api::trips::trip_uuid;
use crate::models::{Trip, TripPolicy, TripShare, User};
use crate::support::time::iso;

/// `POST trips/{uuid}/view`: owner only, and not for a trip that is still being recorded.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
) -> laravel::Result<Response> {
    let uuid = trip_uuid(&uuid)?;
    let share = db::transaction(async |_| {
        // Conditional deletion uses the same lock as every operation that creates a share.
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        if trip.ended_at.is_none() {
            invalid!("trip" => "api.error.trip_running");
        }
        TripShare::issue_view(&trip).await
    })
    .await?;
    let code = share.code.expect("a view share has a code");
    let config = laravel::config();
    let base = config.app.url.trim_end_matches('/');

    Ok(private_json(
        StatusCode::CREATED,
        json!({
            "code": code,
            "url": format!("{base}/t/{code}"),
            "expires_at": share.expires_at.map(iso),
        }),
    ))
}
