//! The handlers of `/api`, the JSON the mobile apps speak (`docs/app-api.md` is the contract with them, and
//! `docs/passkeys.md` for the passkeys).
//!
//! No session and no cookie: a request that needs an account carries `Authorization: Bearer <token>`
//! (`http::guards::ApiTokens`), and the ways of getting a token (`registrations`, `sessions`,
//! `passkey_sessions`) are open to guests under a limit per address. Refusals are text keys from
//! `lang/*.json`, the same `account.error.*` keys the site shows.
//!
//! A handler that answers both `/api` (token) and `/account` (the site's session) is written once and
//! mounted twice (`routes::api`, `routes::web`): it takes `Authenticated<User>`, which either guard fills.
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::InvalidInput;
use serde::Serialize;

use crate::support::time::iso;

pub mod blocks;
pub mod community_routes;
mod compressed;
pub mod contributed_routes;
pub mod favourites;
pub mod friend_acceptances;
pub mod friends;
pub mod live_walks;
mod mark_preview;
pub mod me;
pub mod passkey_sessions;
pub mod passkeys;
pub mod radar;
pub mod radar_pictures;
pub mod registration_challenges;
pub mod registration_usernames;
pub mod registrations;
pub mod report_photos;
mod route_answers;
mod route_cursor;
pub mod route_geometry;
pub mod route_lines;
pub mod route_maps;
pub mod route_photos;
pub mod route_plans;
pub mod route_previews;
pub mod route_reports;
pub mod route_searches;
pub mod route_tiles;
pub mod sessions;
pub mod shared;
pub mod shared_gpx;
pub mod shared_status;
pub mod shared_trips;
pub mod shared_trips_seen;
pub mod sign_ins;
pub mod stats;
pub mod tokens;
pub mod trip_corrections;
pub mod trip_deletion;
pub mod trip_friend_share;
pub mod trip_gpx;
pub mod trip_heat;
pub mod trip_lines;
pub mod trip_places;
pub mod trip_points;
pub mod trip_shares;
pub mod trip_trims;
pub mod trip_views;
pub mod trips;
pub mod v1;
pub mod warning_shapes;
pub mod warning_texts;
pub mod warnings;
pub mod weather;
pub mod weather_rain;

/// `limit` in a query: how many items, 1 to `max`, and `default` when it is not given.
fn limit(text: Option<&str>, default: u64, max: u64, errors: &mut InvalidInput) -> u64 {
    let refusal = match text.map(str::parse::<u64>) {
        None => return default,
        Some(Ok(limit)) if (1..=max).contains(&limit) => return limit,
        Some(Ok(_)) => "api.error.out_of_range",
        Some(Err(_)) => "api.error.invalid",
    };
    errors.add("limit", refusal);

    default
}

/// Whether a flag that a request may send is on. The contract writes it `1`, and anything else is off.
fn is_on(flag: Option<&str>) -> bool {
    flag == Some("1")
}

/// A JSON answer that no cache may keep. `CacheHeaders` (`routes::api`) sets `private, no-store` only on a
/// successful `GET`, so a handler that answers a `POST`, `PUT`, `PATCH` or `DELETE` with a body says it
/// itself (`docs/app-api.md`, "Conventions").
pub fn private_json(status: StatusCode, body: impl Serialize) -> Response {
    Response::new(Json(body))
        .with_status(status)
        .with_header("cache-control", "private, no-store")
}

/// The `204` of a delete: no body, and `private, no-store` like every other answer of these mounts.
pub fn no_content() -> Response {
    Response::new(())
        .with_status(StatusCode::NO_CONTENT)
        .with_header("cache-control", "private, no-store")
}

/// The moment the server answers, as a device reads it from `server_time`: UTC, ISO 8601, milliseconds
/// and a `Z` (`2026-12-18T10:15:00.123Z`).
pub fn server_time() -> String {
    iso(laravel::now().timestamp())
}
