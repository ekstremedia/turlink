//! `GET /api/radar/{time}.png`: one picture of the radar's rain (`docs/app-api.md`, "The radar"). It never changes at its
//! address. **Only a time that is held is answered**: any other is a `404`, never a question to MET, so nobody can make this
//! server ask for files by making up addresses.

use laravel::config::Section;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel_yr::YrConfig;

use super::radar::{asks, time_in};
use crate::config::radar::Radar;
use crate::support::radar::kept;

/// A day: the hour has long gone by then.
const KEPT: &str = "public, max-age=86400, immutable";

/// `GET radar/{picture}`.
pub async fn show(
    Params(picture): Params<String>,
    config: Section<Radar>,
    yr: Section<YrConfig>,
) -> laravel::Result<Response> {
    let held = match (asks(&config, &yr), time_in(&picture)) {
        (Some(_), Some(time)) => kept::picture(time).await?,
        _ => None,
    };

    Ok(match held {
        Some(picture) => Response::new(picture)
            .with_header("content-type", "image/png")
            .with_header("cache-control", KEPT),
        None => Response::new(())
            .with_status(StatusCode::NOT_FOUND)
            .with_header("cache-control", "no-store"),
    })
}
