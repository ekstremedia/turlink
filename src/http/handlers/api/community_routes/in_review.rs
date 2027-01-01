//! New routes that wait for a reviewer, for the person who sent them in and, behind the review door, for administrators.
//! The public list, tiles and previews know nothing of them. They have the shapes of public routes, so that a client lists,
//! draws and opens them in the same way. A change to a public route is no route of its own: `community::suggested_places`.

use laravel::db::{self, Json as DbJson};
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::{Value, json};

use super::{FollowLine, Walk, height_profile, private_json};
use crate::http::handlers::api::route_answers::Notice;
use crate::http::handlers::api::trips::trip_uuid;
use crate::models::User;
use crate::support::community::present_changes;
use crate::support::route_catalogue::{rows::Told, search::NoFollow};

/// The most that are listed, newest first. More than this wait in the review queue.
const MOST: i64 = 100;

/// The person's own.
pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    Ok(private_json(StatusCode::OK, list(Some(user.id as i64)).await?))
}

/// One of the person's own, with all that a preview shows and its line.
pub async fn show(Authenticated(user): Authenticated<User>, Params(id): Params<String>) -> laravel::Result<Response> {
    let id = trip_uuid(&id)?;
    Ok(private_json(StatusCode::OK, one(id, Some(user.id as i64)).await?))
}

/// With an account, only what that person sent in.
async fn waiting(id: Option<Uuid>, sender: Option<i64>) -> laravel::Result<Vec<Walk>> {
    db::query!(
        "SELECT v.id, v.route_id, v.title, v.activity, v.metadata->>'grade' grade, v.metadata->>'finish' finish,
                (v.metadata->>'distance_m')::float8 distance, v.preview,
                jsonb_build_array(ST_XMin(v.geom), ST_YMin(v.geom), ST_XMax(v.geom), ST_YMax(v.geom)) bounds
           FROM contributed_route_versions v JOIN contributed_routes r ON r.latest_version = v.id
           JOIN users u ON u.id = r.owner_id
          WHERE v.status = 'pending' AND r.published_version IS NULL AND NOT r.removed AND NOT r.withdrawn
            AND r.deleted_at IS NULL AND u.banned_at IS NULL
            AND ({sender}::bigint IS NULL OR r.owner_id = {sender}) AND ({id}::uuid IS NULL OR r.id = {id})
          ORDER BY v.created_at DESC, v.id LIMIT {MOST}"
    )
    .select_as::<Walk>()
    .await
}

/// A row says that it waits, and why it cannot be followed yet.
fn told(walk: &Walk) -> laravel::Result<Told> {
    let mut told = walk.told(true)?;
    told.summary.follow_reason = Some(NoFollow::InReview.key());
    Ok(told)
}

/// As the results of a search, without a cursor.
pub(crate) async fn list(sender: Option<i64>) -> laravel::Result<Value> {
    let rows = waiting(None, sender)
        .await?
        .into_iter()
        .map(|walk| {
            let Told { summary, drawing } = told(&walk)?;
            let mut row = json!(summary);
            row["drawing"] = json!(drawing);
            row["marker"] = json!(walk.preview.0.first());
            row["starts_inside"] = json!(true);
            row["part"] = json!(0);
            row["walker_path"] = json!(walk.preview.0);
            Ok(row)
        })
        .collect::<laravel::Result<Vec<_>>>()?;
    Ok(json!({"routes": rows}))
}

/// As the preview of a public route, and its line in the same answer.
pub(crate) async fn one(id: Uuid, sender: Option<i64>) -> laravel::Result<Value> {
    let walk = waiting(Some(id), sender).await?.pop().or_abort(404)?;
    let version = walk.id;
    let (DbJson(mut details), DbJson(line), has_photo_texts) = db::query!(
        "SELECT jsonb_build_object('author', metadata->'author', 'licence', metadata->'licence',
                'description', metadata->'description', 'places', metadata->'places', 'duration_s', metadata->'duration_s',
                'ascent_m', metadata->'ascent_m', 'month', metadata->'month', 'walked_on', metadata->'walked_on',
                'months', metadata->'months', 'revision', revision, 'suitable', metadata->'suitable',
                'access', metadata->'access', 'changes', metadata->'changes', 'locale', locale,
                'credit', route_credit(metadata->'credit', true)), follow_line,
                {sender}::bigint IS NULL AND EXISTS (
                    SELECT FROM route_photos p WHERE p.edition = {version} AND p.review IS NULL AND p.description IS NOT NULL
                )
           FROM contributed_route_versions WHERE id = {version}"
    )
    .select_one_as::<(DbJson<Value>, FollowLine, bool)>()
    .await?
    .or_abort(404)?;
    present_changes(&mut details);
    if !details["ascent_m"].is_null() {
        height_profile(&mut details, &line, &walk);
    }
    let mut result = json!(told(&walk)?.summary);
    result["end"] = json!(walk.preview.0.last());
    result["covers_route"] = json!(true);
    let mut preview = json!({
        "id": id,
        "revision": version.to_string(),
        "waiting": true,
        "notice": Notice::community(details["author"].as_str(), details["licence"].as_str()),
        "result": result,
        "preview": {"lines": [walk.preview.0], "partial": false},
        "community": details,
        "lines": [line.into_iter().map(|(lon, lat, _)| [lon, lat]).collect::<Vec<_>>()],
    });
    if has_photo_texts {
        preview["has_photo_texts"] = json!(true);
    }
    Ok(preview)
}
