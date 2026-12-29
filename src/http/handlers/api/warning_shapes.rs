//! `GET /api/warnings/shapes/{hash}`: where the warnings are, as GeoJSON (`docs/app-api.md`, "Warnings"). The
//! hash is of the content, so an answer is kept for a year; `GET /api/warnings` names the current one.

use laravel::config::Section;
use laravel::http::Response;
use laravel::prelude::*;
use laravel::task;
use laravel_yr::MetClient;
use serde_json::value::RawValue;

use crate::config::warnings::Warnings;
use crate::support::warnings::areas::{self, Hazard};
use crate::support::warnings::{Language, met, nve};

/// A year, and never asked about again: other shapes have another address.
const KEPT: &str = "public, max-age=31536000, immutable";

/// `GET warnings/shapes/{hash}`.
pub async fn show(
    Params(hash): Params<String>,
    config: Section<Warnings>,
    met: Inject<MetClient>,
) -> laravel::Result<Response> {
    if !config.enabled {
        laravel::abort!(404);
    }
    let Some(shapes) = find(&hash, &met).await? else {
        laravel::abort!(404);
    };

    // `application/json` and not `geo+json`, which the web server in front may leave uncompressed.
    Ok(Response::new(shapes.get().to_owned())
        .with_header("content-type", "application/json")
        .with_header("cache-control", KEPT))
}

/// The shapes whose hash this is: the avalanche regions, or the outlines of one source's warnings. A hash says no
/// source, so NVE's are looked in side by side: one that has to ask its source keeps no other's shapes waiting to be
/// looked in. MET's come after: its hash is of a document made here, so an NVE hash neither waits for MET nor has that
/// document written. The price is that a MET hash waits for NVE's three first, which may have to ask NVE; that is paid
/// once for each set of shapes, which a client keeps for good.
async fn find(hash: &str, met: &MetClient) -> laravel::Result<Option<Box<RawValue>>> {
    let (regions, flood, landslide) = task::try_join!(
        nve::shapes(hash),
        areas::shapes(Hazard::Flood, hash),
        areas::shapes(Hazard::Landslide, hash)
    )?;

    match regions.or(flood).or(landslide) {
        Some(shapes) => Ok(Some(shapes)),
        None => weather(hash, met).await,
    }
}

/// MET's outlines, if `hash` is theirs.
async fn weather(hash: &str, met: &MetClient) -> laravel::Result<Option<Box<RawValue>>> {
    if !met.enabled() {
        return Ok(None);
    }
    let Some(found) = met::alerts(met, Language::Nb).await? else {
        return Ok(None);
    };

    Ok(match met::outlines(&found.head)? {
        Some((current, shapes)) if current == hash => Some(RawValue::from_string(shapes)?),
        _ => None,
    })
}
