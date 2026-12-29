//! `GET trips/lines`: the ghost lines of old trips inside the map's view (`docs/app-api.md`, "Old trips on the
//! map"). The view is `bbox=west,south,east,north`, and `friends=1` adds what friends shared, cut as their shares
//! say. `trip_heat` is the same view as cells and shares the two readers below.
//!
//! The query is read as text and checked by hand, because a bad value is a `422` with a key and `Query<T>` would
//! quietly use a default instead; a view that is wrong says so before anything is read.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::InvalidInput;
use serde_json::json;

use crate::http::handlers::api::{limit, private_json, server_time};
use crate::models::{User, ghost_lines};

/// How many lines an answer holds when the request says nothing, and the most it may ask for.
const DEFAULT_LIMIT: u64 = 100;
const MAX_LIMIT: u64 = 200;

/// The query of `GET trips/lines`.
#[laravel::query]
pub struct LinesQuery {
    bbox: Option<String>,
    friends: Option<String>,
    limit: Option<String>,
}

/// `bbox` as four numbers `west,south,east,north`, in range, with `west` below `east` and `south` below `north`.
pub(super) fn bbox(text: Option<&str>, errors: &mut InvalidInput) -> Option<[f64; 4]> {
    let Some(text) = text else {
        errors.add("bbox", "api.error.required");
        return None;
    };
    let numbers: Vec<f64> = text
        .split(',')
        .map(|number| number.trim().parse::<f64>().ok().filter(|number| number.is_finite()))
        .collect::<Option<_>>()
        .unwrap_or_default();
    let in_range = |value: f64, limit: f64| (-limit..=limit).contains(&value);
    match numbers[..] {
        [west, south, east, north]
            if in_range(west, 180.0)
                && in_range(east, 180.0)
                && in_range(south, 90.0)
                && in_range(north, 90.0)
                && west < east
                && south < north =>
        {
            Some([west, south, east, north])
        }
        _ => {
            errors.add("bbox", "api.error.invalid");
            None
        }
    }
}

/// `friends`: `1` or `true` asks for the friends' trips, `0` or `false` (and nothing) does not.
pub(super) fn friends(text: Option<&str>, errors: &mut InvalidInput) -> bool {
    match text {
        None | Some("0" | "false") => false,
        Some("1" | "true") => true,
        Some(_) => {
            errors.add("friends", "api.error.invalid");
            false
        }
    }
}

/// `GET trips/lines`: the account's ghost lines (and with `friends=1` its friends') inside the view.
pub async fn index(
    Authenticated(user): Authenticated<User>,
    Query(query): Query<LinesQuery>,
) -> laravel::Result<Response> {
    let mut errors = InvalidInput::new();
    let bbox = bbox(query.bbox.as_deref(), &mut errors);
    let friends = friends(query.friends.as_deref(), &mut errors);
    let limit = limit(query.limit.as_deref(), DEFAULT_LIMIT, MAX_LIMIT, &mut errors);
    let Some(bbox) = bbox.filter(|_| errors.is_empty()) else {
        return Err(errors.into());
    };

    let found = ghost_lines(user.id, bbox, friends, usize::try_from(limit).expect("a small limit")).await?;

    Ok(private_json(
        StatusCode::OK,
        json!({
            "type": "FeatureCollection",
            "features": found.features,
            "truncated": found.truncated,
            "server_time": server_time(),
        }),
    ))
}
