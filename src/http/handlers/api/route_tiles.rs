//! `GET routes/map/{version}/{z}/{x}/{y}`: one vector tile of the routes' paths (`docs/app-api.md`, "The route
//! catalogue"; how it is made is `support::route_catalogue::tiles`).
//!
//! The same for everyone and never changing at its address, so it is kept for a year. It is stored compressed and sent
//! as it is. **Which tile somebody asks for says where they look**: nothing here writes it down, a fault included.

use std::io::Read;

use flate2::read::GzDecoder;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;

use super::compressed::takes_gzip;
use super::route_answers::unavailable;
use crate::support::route_catalogue::tiles::{self, MAX_ZOOM, MIN_ZOOM, Stored};

/// A year, and never asked about again: another content has another address.
const KEPT: &str = "public, max-age=31536000, immutable";

/// `GET routes/map/{version}/{z}/{x}/{y}`.
pub async fn show(
    Params((version, z, x, y)): Params<(String, String, String, String)>,
    request: Request,
) -> laravel::Result<Response> {
    let Some((z, x, y)) = address(&z, &x, &y) else {
        return Ok(not_there());
    };

    let response = match tiles::tile(&version, z, x, y).await {
        Ok(Stored::Gone) => not_there(),
        Ok(Stored::Empty) => Response::new(())
            .with_status(StatusCode::NO_CONTENT)
            .with_header("cache-control", KEPT),
        Ok(Stored::Tile(tile)) => sent(tile, takes_gzip(request.header("accept-encoding")))?,
        Err(failure) => {
            // A line written while a request is served carries its path, which here says where somebody looks. A
            // task of its own has no request. `failure` is a code, never the database's words.
            tokio::spawn(async move {
                tracing::error!(%failure, "a tile of the route catalogue could not be read");
            });

            unavailable()
        }
    };

    Ok(response)
}

/// `z`, `x` and `y` of a tile there can be.
fn address(z: &str, x: &str, y: &str) -> Option<(u8, u32, u32)> {
    let z = z.parse().ok().filter(|z| (MIN_ZOOM..=MAX_ZOOM).contains(z))?;
    let along = |text: &str| text.parse::<u32>().ok().filter(|&at| at < 1 << z);

    Some((z, along(x)?, along(y)?))
}

/// An address with nothing at it, which may get something later.
fn not_there() -> Response {
    Response::new(())
        .with_status(StatusCode::NOT_FOUND)
        .with_header("cache-control", "no-store")
}

/// The stored gzip as it is, or unpacked for a client that does not take it.
fn sent(tile: Vec<u8>, gzip: bool) -> laravel::Result<Response> {
    let body = match gzip {
        true => tile,
        false => {
            let mut plain = Vec::new();
            GzDecoder::new(tile.as_slice()).read_to_end(&mut plain)?;

            plain
        }
    };
    let response = Response::new(body)
        .with_header("content-type", "application/vnd.mapbox-vector-tile")
        .with_header("cache-control", KEPT)
        .with_header("vary", "accept-encoding");

    Ok(match gzip {
        true => response.with_header("content-encoding", "gzip"),
        false => response,
    })
}
