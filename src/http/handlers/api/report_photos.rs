//! Unlisted photo reservations. Only the report's review or its current publication grants a read.
use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::json;

use super::{
    private_json, route_photos,
    route_plans::{body, lock},
    trips::trip_uuid,
};
use crate::models::User;
use crate::support::{community, route_catalogue::review::day, route_photo_storage::Rendition};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Upload {
    image: String,
}

/// Only pixels survive conversion. No camera location, time, name or public gallery entry.
pub async fn store(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Response> {
    let Upload { image } = body(&request)?;
    let file = route_photos::store_pair(image, None).await?;
    let owner = user.id;
    db::transaction(async |_| {
        lock(&user).await?;
        db::query!("UPDATE route_photo_files SET report_uploader={owner}, updated_at=now() WHERE id={file}")
            .update()
            .await?;
        Ok(private_json(StatusCode::CREATED, json!({"id":file})))
    })
    .await
}

/// The administrator group guards this read. A reservation alone grants no access.
pub async fn review(Params((id, size)): Params<(String, String)>) -> laravel::Result<Response> {
    read(trip_uuid(&id)?, &size, true).await
}

/// Recheck even a bookmarked address against the current line, expiry, decision and account.
pub async fn show(Params((id, size)): Params<(String, String)>) -> laravel::Result<Response> {
    read(trip_uuid(&id)?, &size, false).await
}

async fn read(id: Uuid, size: &str, reviewer: bool) -> laravel::Result<Response> {
    laravel::abort_if(!matches!(size, "image" | "thumbnail"), 404)?;
    let today = day(laravel::now().timestamp()).to_string();
    let (disk, route, line) = db::query!(
        "SELECT f.disk, r.route_id, r.line FROM route_report_photos p
           JOIN route_photo_files f ON f.id=p.file_id JOIN route_reports r ON r.id=p.report_id
           JOIN users u ON u.id=r.owner_id
          WHERE p.file_id={id} AND u.banned_at IS NULL AND ({reviewer} OR
            (r.status='accepted' AND NOT r.private AND r.category <> 'privacy'
             AND (r.expires_on IS NULL OR r.expires_on >= {today}::date)))"
    )
    .select_one_as::<(String, Uuid, Option<String>)>()
    .await?
    .or_abort(404)?;
    if !reviewer {
        laravel::abort_if(!community::has_line(route, &line.or_abort(404)?).await?, 404)?;
    }
    route_photos::picture(Rendition::stored(id, disk), size == "thumbnail").await
}
