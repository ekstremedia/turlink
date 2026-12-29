//! Owner edits to an ended walk. Both mounts use the same limits and the same trip lock.
use super::{no_content, private_json, trips::trip_uuid};
use crate::models::{Trip, TripPlace, TripPolicy, User};
use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::validation::{Sometimes, invalid};
use serde_json::json;
use std::collections::{HashMap, HashSet};

/// Coordinates and kind identify the new spot. Omitted optional fields keep their previous values.
#[laravel::input]
#[validate(authenticated)]
pub struct PlaceInput {
    // A single PUT uses its route parameter. In the editor each row needs its own key.
    #[validate(invalid = "api.error.invalid")]
    uuid: Option<String>,
    #[validate(
        required.message("api.error.required"),
        one_of([
            "parking", "bus", "toilet", "water", "shop", "hut", "shelter", "campfire", "bench", "fishing", "swimming",
            "view", "caution", "danger", "other",
        ])
        .message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    kind: String,
    #[validate(
        required.message("api.error.required"),
        min_value(-90.0).message("api.error.out_of_range"),
        max_value(90.0).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    lat: f64,
    #[validate(
        required.message("api.error.required"),
        min_value(-180.0).message("api.error.out_of_range"),
        max_value(180.0).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    lon: f64,
    #[validate(
        max_length(120).message("api.error.invalid"),
        regex(r"\A[^\p{Cc}]*\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    name: Sometimes<Option<String>>,
    #[validate(
        max_length(500).message("api.error.invalid"),
        regex(r"\A[^\x00]*\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    note: Sometimes<Option<String>>,
    #[validate(invalid = "api.error.invalid")]
    only_for_me: Sometimes<bool>,
    #[validate(invalid = "api.error.invalid")]
    show_near_ends: Sometimes<bool>,
}

fn optional(value: &Sometimes<Option<String>>, old: Option<&String>) -> Option<String> {
    value
        .present()
        .map_or(old, |v| v.as_ref())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

impl PlaceInput {
    /// Omitted privacy flags keep their previous meaning. Moving a marker drops its exception at the ends.
    fn place(&self, key: Uuid, old: Option<&TripPlace>) -> TripPlace {
        let mut place = TripPlace {
            uuid: key,
            kind: self.kind.clone(),
            lat: self.lat,
            lon: self.lon,
            name: optional(&self.name, old.and_then(|p| p.name.as_ref())),
            note: optional(&self.note, old.and_then(|p| p.note.as_ref())),
            only_for_me: self
                .only_for_me
                .present()
                .copied()
                .unwrap_or_else(|| old.is_some_and(|p| p.only_for_me)),
            show_near_ends: self
                .show_near_ends
                .present()
                .copied()
                .unwrap_or_else(|| old.is_some_and(|p| p.show_near_ends && p.lat == self.lat && p.lon == self.lon)),
            along_m: 0.0,
            edge_m: 0.0,
            offset_m: 0.0,
        };
        if let Some(old) = old {
            place.along_m = old.along_m;
            place.edge_m = old.edge_m;
            place.offset_m = old.offset_m;
        }
        place
    }
}

/// Replace the owner's set, measuring and writing only changed rows. Never trust distances supplied by a client.
pub(super) async fn replace(trip: &mut Trip, inputs: &[PlaceInput]) -> laravel::Result<()> {
    if trip.point_count < 2 {
        invalid!("trip" => "api.error.invalid");
    }
    let mut old: HashMap<_, _> = TripPlace::of(trip).await?.into_iter().map(|p| (p.uuid, p)).collect();
    let mut keys = HashSet::new();
    let mut changed = Vec::new();
    let mut moved = false;
    for (i, input) in inputs.iter().enumerate() {
        let Some(key) = input
            .uuid
            .as_deref()
            .and_then(|key| trip_uuid(key).ok())
            .filter(|key| keys.insert(*key))
        else {
            invalid!(format!("places.{i}.uuid") => "api.error.invalid");
        };
        let previous = old.remove(&key);
        let place = input.place(key, previous.as_ref());
        if previous.as_ref() != Some(&place) {
            moved |= previous.is_none_or(|p| p.lat != place.lat || p.lon != place.lon);
            changed.push(place);
        }
    }
    TripPlace::apply(trip, changed, moved, old.into_keys().collect()).await?;
    // A simultaneous correction's refold must see the new set, even when the trip previously had none.
    trip.has_places = !inputs.is_empty();
    Ok(())
}

/// A repeat at the limit still updates its own marker.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Params((uuid, place)): Params<(String, String)>,
    Valid(input): Valid<PlaceInput>,
) -> laravel::Result<Response> {
    let (uuid, key) = (trip_uuid(&uuid)?, trip_uuid(&place)?);
    db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        if trip.ended_at.is_none() || trip.point_count < 2 {
            invalid!("trip" => "api.error.invalid");
        }
        let places = TripPlace::of(&trip).await?;
        let old = places.iter().find(|p| p.uuid == key);
        if old.is_none() && places.len() >= 50 {
            invalid!("places" => "api.error.out_of_range");
        }
        let mut place = input.place(key, old);
        if old != Some(&place) {
            let moved = old.is_none_or(|p| p.lat != place.lat || p.lon != place.lon);
            place = TripPlace::apply(&trip, vec![place], moved, vec![])
                .await?
                .pop()
                .expect("one place");
        }
        Ok(private_json(StatusCode::OK, json!({"place":place})))
    })
    .await
}

/// Deletion is repeatable on a trip the caller owns.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params((uuid, place)): Params<(String, String)>,
) -> laravel::Result<Response> {
    let (uuid, key) = (trip_uuid(&uuid)?, trip_uuid(&place)?);
    db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        TripPlace::remove(trip.id, key).await?;
        Ok(no_content())
    })
    .await
}
