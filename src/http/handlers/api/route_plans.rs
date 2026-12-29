//! An account plan is a portable, untimed editing copy. It has no connection to the recording's shares or totals.
use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::validation::invalid;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use turlink_core::Fix;

use super::{no_content, private_json, trips::trip_uuid};
use crate::models::{Standing, User};

/// Decode the JSON document directly. An optional height in a positional triple must stay null, never zero.
pub(super) fn body<T: DeserializeOwned>(request: &Request) -> laravel::Result<T> {
    let bytes = request.content().map_or(&[][..], |b| b);
    if bytes.trim_ascii_start().starts_with(b"{")
        && let Ok(value) = serde_json::from_slice(bytes)
    {
        return Ok(value);
    }
    invalid!("body" => "api.error.invalid");
}

/// A version a client has actually read.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Revision {
    pub revision: i64,
}

/// Only these values can cross the boundary from the editor to a public place.
#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Place {
    pub kind: String,
    pub lon: f64,
    pub lat: f64,
    pub name: Option<String>,
    pub note: Option<String>,
}

/// A source credit is reconstructed from the approved route on copy and inherited on every subsequent write.
#[derive(Deserialize, Serialize)]
pub(super) struct RouteData {
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub segments: Vec<Vec<(f64, f64, Option<f64>)>>,
    #[serde(default)]
    pub places: Vec<Place>,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credit: Option<Value>,
}

/// Coordinates are in geographic degrees.
pub(super) fn position(lon: f64, lat: f64) -> bool {
    (-180.0..=180.0).contains(&lon) && (-90.0..=90.0).contains(&lat)
}

/// Keep text limits identical for public and private copies.
pub(super) fn text(value: &str, max: usize) -> bool {
    !value.contains('\0') && value.chars().count() <= max
}

impl Place {
    /// A file from elsewhere can hold any text. The limits are those of a place on a recorded walk.
    fn is_valid(&self) -> bool {
        position(self.lon, self.lat)
            && matches!(
                self.kind.as_str(),
                "parking"
                    | "bus"
                    | "toilet"
                    | "water"
                    | "shop"
                    | "hut"
                    | "shelter"
                    | "campfire"
                    | "bench"
                    | "fishing"
                    | "swimming"
                    | "view"
                    | "caution"
                    | "danger"
                    | "other"
            )
            && self
                .name
                .as_ref()
                .is_none_or(|s| text(s, 120) && !s.chars().any(char::is_control))
            && self.note.as_ref().is_none_or(|s| text(s, 500))
    }
}

impl RouteData {
    /// Reject invalid geometry and names before any write or expensive simplification. The key names the part to
    /// correct: the form gives other advice for a place than for the line.
    pub fn validate(&mut self) -> laravel::Result<()> {
        self.title = self.title.trim().to_owned();
        if self.title.is_empty() || self.title.chars().any(char::is_control) || !text(&self.title, 120) {
            invalid!("title" => "api.error.invalid");
        }
        if !text(&self.description, 4000) {
            invalid!("description" => "api.error.invalid");
        }
        if self.places.len() > 50 || !self.places.iter().all(Place::is_valid) {
            invalid!("places" => "api.error.invalid");
        }
        if !matches!(self.source.as_str(), "gpx" | "drawing" | "walk" | "copy")
            || self.segments.is_empty()
            || self.segments.iter().any(Vec::is_empty)
            || self.segments.iter().map(Vec::len).sum::<usize>() > 100_000
            || self
                .segments
                .iter()
                .flatten()
                .any(|&(x, y, h)| !position(x, y) || h.is_some_and(|v| !(-12000.0..=12000.0).contains(&v)))
        {
            invalid!("route" => "api.error.invalid");
        }
        Ok(())
    }

    /// Restore segment boundaries for the shared distance and climbing calculations.
    pub fn fixes(&self) -> Vec<Fix> {
        self.segments
            .iter()
            .flat_map(|s| {
                s.iter().enumerate().map(|(i, &(lon, lat, ele))| Fix {
                    lon,
                    lat,
                    ele,
                    new_segment: i == 0,
                    time_ms: 0,
                })
            })
            .collect()
    }

    /// The identity of a copy never changes with its geometry or title.
    pub fn inherit(&mut self, parent: &Self) {
        self.source.clone_from(&parent.source);
        self.credit.clone_from(&parent.credit);
    }
}

/// One owner's lock serializes creation limits and saves across devices.
pub(super) async fn lock(user: &User) -> laravel::Result<()> {
    laravel::abort_if(user.standing().await? != Standing::AsChecked, 401)?;
    Ok(())
}

/// Only the small list fields travel up front.
pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    let owner = user.id;
    let plans = db::query!(
        "SELECT jsonb_build_object('id', id, 'revision', revision, 'title', title, 'source', source,
        'updated_at', updated_at AT TIME ZONE 'UTC', 'distance_m', distance_m)
        FROM route_plans WHERE owner_id = {owner} ORDER BY updated_at DESC, id"
    )
    .select_as::<Value>()
    .await?;
    Ok(private_json(StatusCode::OK, json!({"plans":plans})))
}

#[derive(db::FromRow)]
struct Stored {
    revision: i64,
    route: Value,
}

/// The complete document is never looked up by id alone, including when a submission names a parent. A plan that was
/// deleted and one of another account are both missing, and nothing tells them apart.
pub(super) async fn find(owner: u64, id: Uuid) -> laravel::Result<Option<(i64, RouteData)>> {
    let row = db::query!("SELECT revision, route FROM route_plans WHERE id = {id} AND owner_id = {owner}")
        .select_one_as::<Stored>()
        .await?;
    Ok(match row {
        Some(row) => Some((row.revision, serde_json::from_value(row.route)?)),
        None => None,
    })
}

/// A plan the request cannot do without, at the revision the client has seen.
async fn read(owner: u64, id: Uuid, expected: Option<i64>) -> laravel::Result<(i64, RouteData)> {
    let (revision, route) = find(owner, id).await?.or_abort(404)?;
    laravel::abort_if(expected.is_some_and(|r| r != revision), 412)?;
    Ok((revision, route))
}

/// Source names belong to the version that published them. Resolve them only for a response.
async fn answer(id: Uuid, revision: i64, mut route: RouteData) -> laravel::Result<Response> {
    if let Some(credit) = route.credit.take() {
        route.credit = db::query!("SELECT route_credit({credit}::jsonb, true)")
            .scalar::<Value>()
            .await?;
    }
    Ok(private_json(
        StatusCode::OK,
        json!({"id":id,"revision":revision,"route":route}),
    ))
}

/// Open one document with the revision needed for a safe update.
pub async fn show(Authenticated(user): Authenticated<User>, Params(id): Params<String>) -> laravel::Result<Response> {
    let id = trip_uuid(&id)?;
    let (revision, route) = read(user.id, id, None).await?;
    answer(id, revision, route).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Write {
    route: Option<RouteData>,
    revision: Option<i64>,
    title: Option<String>,
    plan_id: Option<Uuid>,
    plan_revision: Option<i64>,
    copy_id: Option<Uuid>,
    copy_revision: Option<String>,
}

async fn public_copy(id: Uuid, expected: &str) -> laravel::Result<RouteData> {
    let snapshot = db::query!(
        "SELECT snapshot || jsonb_build_object('source', 'copy', 'credit',
        jsonb_build_object('id', route_id, 'revision', id::text, 'title', title,
        'licence', snapshot->'licence', 'original', snapshot->'credit'))
        FROM public_contributed_routes WHERE route_id = {id}"
    )
    .scalar::<Value>()
    .await?
    .or_abort(404)?;
    laravel::abort_if(snapshot["credit"]["revision"] != expected, 409)?;
    Ok(serde_json::from_value(snapshot)?)
}

/// Save a new project, a duplicate of an owned plan or a credited copy of an approved route.
pub async fn store(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Response> {
    write(user, None, body(&request)?).await
}

/// Rename or replace a plan. A stale tab can still save its work as another plan.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    write(user, Some(trip_uuid(&id)?), body(&request)?).await
}

async fn write(user: User, existing: Option<Uuid>, input: Write) -> laravel::Result<Response> {
    let owner = user.id;
    db::transaction(async |_| {
        lock(&user).await?;
        let expected = input.revision.or(input.plan_revision);
        let parent = input.plan_id;
        let mut data = match (existing, input.copy_id, input.plan_id, input.route) {
            (None, Some(id), None, None) => public_copy(id, input.copy_revision.as_deref().or_abort(422)?).await?,
            (None, None, None, Some(mut data)) => {
                // Only a published route, or a copy of one, gives the credit that a copy must have.
                if data.source == "copy" {
                    invalid!("route" => "api.error.invalid");
                }
                data.credit = None;
                data
            }
            // Another device can delete the plan that is open here. The work is all in the request and outlives it, except
            // a copy: only its plan knew whom to credit.
            (None, None, Some(id), Some(mut data)) => {
                match find(owner, id).await? {
                    Some((_, parent)) => data.inherit(&parent),
                    None => {
                        laravel::abort_if(data.source == "copy", 404)?;
                        data.credit = None;
                    }
                }
                data
            }
            (Some(id), None, None, route) | (None, None, Some(id), route) => {
                // An update is held to its revision below, where a repeat can be told from a change by somebody else.
                let seen = expected.or_abort(422)?;
                let (_, parent) = read(owner, id, existing.is_none().then_some(seen)).await?;
                if let Some(mut data) = route {
                    data.inherit(&parent);
                    data
                } else {
                    if input.title.is_none() {
                        invalid!("title" => "api.error.required");
                    }
                    parent
                }
            }
            _ => invalid!("route" => "api.error.invalid"),
        };
        if let Some(title) = input.title {
            data.title = title;
        }
        data.validate()?;
        // The list needs just a distance. Avoid allocating fixes and simplifying the whole line on each save.
        let distance: f64 = data
            .segments
            .iter()
            .flat_map(|s| s.windows(2))
            .map(|p| turlink_core::distance_between((p[0].1, p[0].0), (p[1].1, p[1].0)))
            .sum();
        let title = &data.title;
        let route = serde_json::to_value(&data)?;
        // The answer to a save gets lost as easily as that to a submission, and the walker presses Save again. The same
        // content is the plan that is already here, unless it has changed since. The owner's index serves the search, and
        // the title and the length leave only a true repeat to be compared in full.
        if let Some(id) = existing {
            let saved = db::query!(
                "UPDATE route_plans SET revision = revision + 1, title = {title}, route = {route}::jsonb,
                distance_m = {distance}, updated_at = now()
                WHERE id = {id} AND owner_id = {owner} AND revision = {expected} RETURNING revision"
            )
            .scalar::<i64>()
            .await?;
            let revision = match saved {
                Some(revision) => revision,
                None => db::query!(
                    "SELECT revision FROM route_plans
                    WHERE id = {id} AND owner_id = {owner} AND revision - 1 = {expected} AND route = {route}::jsonb"
                )
                .scalar::<i64>()
                .await?
                .or_abort(412)?,
            };
            return answer(id, revision, data).await;
        }
        // A copy of a plan under the same name is not that plan.
        if let Some(id) = db::query!(
            "SELECT id FROM route_plans
            WHERE owner_id = {owner} AND revision = 1 AND title = {title} AND distance_m = {distance}
              AND id IS DISTINCT FROM {parent}::uuid AND route = {route}::jsonb LIMIT 1"
        )
        .scalar::<Uuid>()
        .await?
        {
            return answer(id, 1, data).await;
        }
        let count = db::query!("SELECT count(*) FROM route_plans WHERE owner_id = {owner}")
            .scalar::<i64>()
            .await?
            .unwrap_or_default();
        laravel::abort_if(count >= 500, 422)?;
        let id = laravel::str::uuid();
        db::query!(
            "INSERT INTO route_plans(id, owner_id, title, route, distance_m)
            VALUES({id}, {owner}, {title}, {route}::jsonb, {distance})"
        )
        .statement()
        .await?;
        answer(id, 1, data).await
    })
    .await
}

/// Removing a plan never removes its independently submitted copies.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    let Revision { revision } = body(&request)?;
    let id = trip_uuid(&id)?;
    db::transaction(async |_| {
        lock(&user).await?;
        let owner = user.id;
        let deleted =
            db::query!("DELETE FROM route_plans WHERE id = {id} AND owner_id = {owner} AND revision = {revision}")
                .delete()
                .await?;
        if deleted == 0 {
            // Missing from this account is success. Only a plan still here can have changed elsewhere.
            let current = db::query!("SELECT revision FROM route_plans WHERE id = {id} AND owner_id = {owner}")
                .scalar::<i64>()
                .await?;
            laravel::abort_if(current.is_some(), 412)?;
        }
        Ok(no_content())
    })
    .await
}
