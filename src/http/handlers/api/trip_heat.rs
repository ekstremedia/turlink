//! `GET trips/heat`: the heat cells of the old trips inside the map's view (`docs/app-api.md`, "The heatmap").
//! The view is `bbox=west,south,east,north` as for `trip_lines`, with the map's zoom `z`, and `friends=1` adds
//! what friends shared, cut as their shares say.
//!
//! **A view is refused when it is wider or taller than a map can be at that zoom** (`cells::MAX_VIEW_TILES`),
//! before anything is read: the read costs by the cells the box holds, and a box of the whole world at zoom 22
//! would ask for every level of every trip in it, many times over, for an answer no screen could draw.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::InvalidInput;
use serde_json::json;
use turlink_core::cells::{MAX_VIEW_TILES, view_tiles};

use super::trip_lines::{bbox, friends};
use crate::http::handlers::api::{private_json, server_time};
use crate::models::{User, heat};

/// The query of `GET trips/heat`.
#[laravel::query]
pub struct HeatQuery {
    bbox: Option<String>,
    friends: Option<String>,
    z: Option<String>,
}

/// `GET trips/heat`.
pub async fn index(
    Authenticated(user): Authenticated<User>,
    Query(query): Query<HeatQuery>,
) -> laravel::Result<Response> {
    let mut errors = InvalidInput::new();
    let bbox = bbox(query.bbox.as_deref(), &mut errors);
    let friends = friends(query.friends.as_deref(), &mut errors);
    let zoom = match query.z.as_deref().map(str::parse::<i64>) {
        None => {
            errors.add("z", "api.error.required");
            0
        }
        Some(Ok(zoom)) if (0..=22).contains(&zoom) => u32::try_from(zoom).expect("0 to 22"),
        Some(Ok(_)) => {
            errors.add("z", "api.error.out_of_range");
            0
        }
        Some(Err(_)) => {
            errors.add("z", "api.error.invalid");
            0
        }
    };
    // Only a view that is well formed, and a zoom that is, can be too big for that zoom.
    if let (Some(bbox), true) = (bbox, errors.is_empty()) {
        let (width, height) = view_tiles(bbox, zoom);
        if width > MAX_VIEW_TILES || height > MAX_VIEW_TILES {
            errors.add("bbox", "api.error.out_of_range");
        }
    }
    let Some(bbox) = bbox.filter(|_| errors.is_empty()) else {
        return Err(errors.into());
    };

    let found = heat(user.id, bbox, zoom, friends).await?;

    Ok(private_json(
        StatusCode::OK,
        json!({
            "cell_m": found.cell_m,
            "cells": { "lon": found.lon, "lat": found.lat, "n": found.n },
            "server_time": server_time(),
        }),
    ))
}
