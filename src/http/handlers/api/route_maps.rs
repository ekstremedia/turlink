//! `GET routes/map`: where the tiles of the routes' paths are (`docs/app-api.md`, "The route catalogue"; how they are
//! made is `support::route_catalogue::tiles`). It reads no account: a guest and a signed-in person get the same.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use serde::Serialize;

use super::route_answers::unavailable;
use crate::http::handlers::api::private_json;
use crate::support::route_catalogue::tiles::{self, MAX_ZOOM, MIN_ZOOM};

#[derive(Serialize)]
struct Answer {
    /// The address of a tile, with `{z}`, `{x}` and `{y}` for the client to fill in.
    tiles: String,
    minzoom: u8,
    maxzoom: u8,
}

/// `GET routes/map`.
pub async fn show() -> laravel::Result<Response> {
    let token = match tiles::shown().await {
        Ok(token) => token,
        Err(failure) => {
            tracing::error!(%failure, "where the route catalogue's tiles are could not be read");

            return Ok(unavailable());
        }
    };
    // Nothing is published, or what is has no tiles.
    let token = token.or_abort(404)?;

    Ok(private_json(
        StatusCode::OK,
        Answer {
            tiles: format!("/api/routes/map/{token}/{{z}}/{{x}}/{{y}}"),
            minzoom: MIN_ZOOM,
            maxzoom: MAX_ZOOM,
        },
    ))
}
