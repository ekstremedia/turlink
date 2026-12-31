//! A trail report is private until a moderator accepts it for the exact route that was shown.
use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::civil::Date;
use laravel::validation::invalid;
use serde::Deserialize;
use serde_json::json;

use super::private_json;
use super::route_plans::{body, lock, position, text};
use crate::models::User;
use crate::support::{community::report_target, route_catalogue::review::day};

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Audience {
    #[default]
    Walkers,
    Turlink,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    route_id: Uuid,
    revision: String,
    category: String,
    message: String,
    observed_on: String,
    lon: Option<f64>,
    lat: Option<f64>,
    locale: String,
    #[serde(default)]
    audience: Audience,
    #[serde(default)]
    photo_ids: Vec<Uuid>,
}

/// Both sources accept a dated observation with a complete optional pin.
pub async fn store(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Response> {
    let Report {
        route_id,
        revision,
        category,
        message,
        observed_on,
        lon,
        lat,
        locale,
        audience,
        photo_ids,
    } = body(&request)?;
    let message = message.trim();
    // Older clients omit the audience. Privacy complaints are restricted independently of this choice.
    let private = matches!(audience, Audience::Turlink);
    if !matches!(
        category.as_str(),
        "info" | "obstruction" | "correction" | "danger" | "privacy"
    ) || !matches!(locale.as_str(), "nb" | "nn" | "en" | "es")
        || photo_ids.len() > 3
        || photo_ids.iter().enumerate().any(|(i, id)| photo_ids[..i].contains(id))
        || revision.is_empty()
        || revision.len() > 64
        || message.is_empty()
        || !text(message, 2000)
        || observed_on
            .parse::<Date>()
            .ok()
            .is_none_or(|d| d.to_string() != observed_on || d > day(laravel::now().timestamp()) || d.year() < 1900)
        || !matches!((lon, lat), (None, None)) && !lon.zip(lat).is_some_and(|(x, y)| position(x, y))
    {
        invalid!("report" => "api.error.invalid");
    }
    let target = report_target(route_id, &revision).await?;
    let owner = user.id;
    let photos = json!(photo_ids);
    db::transaction(async |_| {
        lock(&user).await?;
        // On a mountain it is the answer that gets lost, and the walker presses Send again. One that nobody has looked
        // at yet is the same report. The lock above makes the second request wait for the first.
        if let Some(id) = db::query!(
            "SELECT id FROM route_reports r
              WHERE owner_id = {owner} AND route_id = {route_id} AND status = 'pending' AND target = {target}
                AND category = {category} AND message = {message} AND observed_on = {observed_on}::date
                AND lon IS NOT DISTINCT FROM {lon} AND lat IS NOT DISTINCT FROM {lat}
                AND private={private}
                AND coalesce((SELECT jsonb_agg(file_id ORDER BY position) FROM route_report_photos
                               WHERE report_id=r.id), '[]'::jsonb) = {photos}::jsonb LIMIT 1"
        )
        .scalar::<Uuid>()
        .await?
        {
            return Ok(private_json(StatusCode::OK, json!({"id":id})));
        }
        let id = laravel::str::uuid();
        db::query!(
            "INSERT INTO route_reports(id, owner_id, route_id, target, category, message, observed_on, lon, lat, locale, private)
            VALUES({id}, {owner}, {route_id}, {target}, {category}, {message}, {observed_on}::date, {lon}, {lat},
                   {locale}, {private})"
        )
        .statement()
        .await?;
        if !photo_ids.is_empty() {
            // All reservations must still belong to this sender. A partial claim rolls back with the report.
            let attached = db::query!(
                "WITH selected AS (
                    SELECT value::uuid AS file_id, ordinality AS position
                      FROM jsonb_array_elements_text({photos}::jsonb) WITH ORDINALITY
                 ), claimed AS (
                    UPDATE route_photo_files f SET report_uploader=NULL, updated_at=now()
                      FROM selected s WHERE f.id=s.file_id AND f.report_uploader={owner}
                        AND f.links=0 AND f.created_at > now() - interval '1 hour'
                    RETURNING f.id, s.position
                 ), attached AS (
                    INSERT INTO route_report_photos(report_id, file_id, position)
                    SELECT {id}, id, position FROM claimed RETURNING file_id
                 ) SELECT count(*) FROM attached"
            ).scalar::<i64>().await?;
            laravel::abort_if(attached != Some(photo_ids.len() as i64),422)?;
        }
        crate::community_mail::reported(id).await?;
        Ok(private_json(StatusCode::CREATED, json!({"id":id})))
    })
    .await
}
