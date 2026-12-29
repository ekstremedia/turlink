//! A revision names the exact point order inspected by the owner. Neither a retry nor an old tab can cut a different
//! line.
use super::{
    is_on, private_json,
    trip_places::{self, PlaceInput},
    trip_points::parse_ranges,
    trips::trip_uuid,
};
use crate::models::{Correction, Trip, TripPlace, TripPoint, TripPolicy, User};
use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::{Sometimes, invalid};
use serde_json::json;
use turlink_core::{Fix, find_spikes, trip_from_fixes};

/// Request the original line for export or privacy cleanup, or the current line for the editor.
#[laravel::query]
pub struct LineQuery {
    original: Option<String>,
    editor: Option<String>,
    cleanup: Option<String>,
}

/// The full, unthinned line is fetched only when a person opens the editor. Indices are never inferred from a thinned map.
pub async fn index(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Query(query): Query<LineQuery>,
) -> laravel::Result<Response> {
    let uuid = trip_uuid(&uuid)?;
    if is_on(query.cleanup.as_deref()) {
        // A single statement sees each live and historical position in one snapshot.
        let trip = Trip::with_uuid(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::view, &trip).await?;
        let positions = trip.cleanup_positions().await?;
        let body = laravel::task::spawn_blocking(move || {
            json!({"track": {
                "seq": positions.iter().map(|p|p.seq).collect::<Vec<_>>(),
                "lat": positions.iter().map(|p|p.lat).collect::<Vec<_>>(),
                "lon": positions.iter().map(|p|p.lon).collect::<Vec<_>>(),
            }})
        })
        .await?;
        return Ok(private_json(StatusCode::OK, body));
    }
    let original = is_on(query.original.as_deref());
    let editor = !original && is_on(query.editor.as_deref());
    let (trip, points, undo, places) = db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::view, &trip).await?;
        let points = if original {
            trip.original_fixes().await?
        } else {
            TripPoint::fixes_of(trip.id).await?
        };
        let undo = trip.last_correction().await?.is_some();
        let places = if editor { TripPlace::of(&trip).await? } else { vec![] };
        Ok((trip, points, undo, places))
    })
    .await?;
    let answer = laravel::task::spawn_blocking(move || {
        let mut body = json!({
            "revision": trip.revision(), "undo": undo, "trip": trip.summary(),
            "track": {
                "count":points.len(),
                "lat":points.iter().map(|p|p.lat).collect::<Vec<_>>(),
                "lon":points.iter().map(|p|p.lon).collect::<Vec<_>>(),
                "t":points.iter().map(|p|p.t).collect::<Vec<_>>(),
                "ele":points.iter().map(|p|p.ele).collect::<Vec<_>>(),
                "starts":points.iter().enumerate().filter_map(|(i,p)| (i>0 && p.new_segment).then_some(i)).collect::<Vec<_>>(),
            }
        });
        // The editor works by index and runs the same spike detector in its worker.
        if editor {
            TripPlace::attach(&trip, &places, true, &mut body);
            return body;
        }
        body["track"]["seq"] = json!(points.iter().map(|p| p.seq).collect::<Vec<_>>());
        if !original {
            let fixes = points.iter().map(Fix::from).collect::<Vec<_>>();
            body["spikes"] = json!(find_spikes(&trip_from_fixes(&fixes)));
        }
        body
    }).await?;
    Ok(private_json(StatusCode::OK, answer))
}

/// A drag names an index in the full, unmodified revision. The server resolves its sequence number.
#[laravel::input]
#[validate(authenticated)]
pub struct MoveInput {
    #[validate(
        required.message("api.error.required"),
        between(0, 2_000_000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    index: i64,
    #[validate(
        required.message("api.error.required"),
        between(-90.0, 90.0).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    lat: f64,
    #[validate(
        required.message("api.error.required"),
        between(-180.0, 180.0).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    lon: f64,
}

/// The same operation is measured first, then saved after the owner has seen the result.
#[laravel::input]
#[validate(authenticated)]
pub struct Change {
    #[validate(
        required.message("api.error.required"),
        max_length(64).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    revision: String,
    #[validate(
        required.message("api.error.required"),
        one_of(["remove", "trim", "spike", "spikes", "selection", "undo", "details"]).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    action: String,
    // At most 100 pairs of seven-digit point indices, a hyphen and a comma.
    #[validate(max_length(1600).message("api.error.invalid"), invalid = "api.error.invalid")]
    ranges: Option<String>,
    #[validate(
        min_items(1).message("api.error.invalid"),
        max_items(100).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    moves: Sometimes<Vec<MoveInput>>,
    #[validate(
        min_value(0).message("api.error.out_of_range"),
        max_value(2_000_000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    first: Option<i64>,
    #[validate(
        min_value(0).message("api.error.out_of_range"),
        max_value(2_000_000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    last: Option<i64>,
    #[validate(invalid = "api.error.invalid")]
    preview: Option<bool>,
    #[validate(
        required.message("api.error.invalid"),
        max_length(120).message("api.error.invalid"),
        regex(r"\A[^\p{Cc}]*\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    name: Sometimes<String>,
    #[validate(
        max_length(4000).message("api.error.invalid"),
        regex(r"\A[^\x00]*\z").message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    description: Sometimes<Option<String>>,
    #[validate(max_items(50).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    places: Sometimes<Vec<PlaceInput>>,
}

impl Change {
    fn has_details(&self) -> bool {
        !self.name.is_missing() || !self.description.is_missing() || !self.places.is_missing()
    }

    /// Project new markers before cutting, so the refold also protects a marker left behind by this edit.
    async fn save_details(&self, trip: &mut Trip) -> laravel::Result<()> {
        if let Some(places) = self.places.present() {
            trip_places::replace(trip, places).await?;
        }
        if !self.name.is_missing() || !self.description.is_missing() {
            let name = self.name.present().map(|s| s.trim());
            if name == Some("") {
                invalid!("name" => "api.error.invalid");
            }
            let typed = trip.name_typed || name.is_some();
            let name = name.or(trip.name.as_deref());
            let description = self.description.present().map_or(trip.description.as_deref(), |text| {
                text.as_deref().map(str::trim).filter(|s| !s.is_empty())
            });
            let (id, now) = (trip.id, laravel::now().timestamp());
            db::query!(
                "UPDATE trips SET name = {name}, name_typed = {typed}, description = {description}, updated_at = {now}
                  WHERE id = {id}"
            )
            .update()
            .await?;
        }
        Ok(())
    }
}

/// Correct or restore under the trip lock, and replace every derived line and share in that transaction.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Valid(input): Valid<Change>,
) -> laravel::Result<Response> {
    let uuid = trip_uuid(&uuid)?;
    db::transaction(async |_| {
        let mut trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        laravel::abort_if(trip.revision() != input.revision, 412)?;
        if trip.ended_at.is_none() {
            invalid!("trip" => "api.error.trip_running");
        }
        if !input.moves.is_missing() && input.action != "selection" {
            invalid!("moves" => "api.error.invalid");
        }
        if input.has_details()
            && (input.preview == Some(true) || !matches!(input.action.as_str(), "selection" | "details"))
        {
            invalid!("action" => "api.error.invalid");
        }
        if input.action == "details" {
            if !input.has_details() || input.first.is_some() || input.last.is_some() || input.ranges.is_some() {
                invalid!("action" => "api.error.invalid");
            }
            input.save_details(&mut trip).await?;
        } else if input.action == "undo" {
            if input.preview == Some(true) {
                invalid!("preview" => "api.error.invalid");
            }
            let Some(step) = trip.last_correction().await? else {
                invalid!("action" => "api.error.invalid");
            };
            trip.undo_correction(step).await?;
        } else {
            if !matches!(input.action.as_str(), "spikes" | "selection")
                && (input.first.is_none() || input.last.is_none())
            {
                invalid!("first" => "api.error.required");
            }
            let moves = input
                .moves
                .present()
                .into_iter()
                .flatten()
                .map(|point| (point.index as usize, point.lat, point.lon))
                .collect::<Vec<_>>();
            let selection = if input.action == "selection" && (input.ranges.is_some() || moves.is_empty()) {
                let Some(ranges) = input.ranges.as_deref().and_then(parse_ranges) else {
                    invalid!("ranges" => "api.error.invalid");
                };
                ranges.into_iter().map(|(a, b)| (a as usize, b as usize)).collect()
            } else {
                Vec::new()
            };
            let Some(plan) = Correction::preview(
                trip.id,
                input.action.clone(),
                input.first.unwrap_or(0) as usize,
                input.last.unwrap_or(0) as usize,
                selection,
                moves,
            )
            .await?
            else {
                if !input.moves.is_missing() {
                    invalid!("moves" => "api.error.invalid");
                }
                if input.action == "selection" {
                    invalid!("ranges" => "api.error.invalid");
                }
                invalid!("first" => "api.error.invalid");
            };
            if input.preview == Some(true) {
                return Ok(private_json(StatusCode::OK, json!({"preview":plan})));
            }
            if input.has_details() {
                input.save_details(&mut trip).await?;
            }
            plan.save(&trip).await?;
        }
        if input.action != "details" {
            trip.refold(true, f64::from(user.share_hide_ends_m)).await?;
        }
        let saved = Trip::find_or_fail(trip.id).await?;
        Ok(private_json(
            StatusCode::OK,
            json!({"trip":saved.summary(),"revision":saved.revision(),"undo":saved.last_correction().await?.is_some()}),
        ))
    })
    .await
}
