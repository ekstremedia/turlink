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
    } = body(&request)?;
    let message = message.trim();
    if !matches!(
        category.as_str(),
        "info" | "obstruction" | "correction" | "danger" | "privacy"
    ) || !matches!(locale.as_str(), "nb" | "nn" | "en" | "es")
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
    db::transaction(async |_| {
        lock(&user).await?;
        // On a mountain it is the answer that gets lost, and the walker presses Send again. One that nobody has looked
        // at yet is the same report. The lock above makes the second request wait for the first.
        if let Some(id) = db::query!(
            "SELECT id FROM route_reports
              WHERE owner_id = {owner} AND route_id = {route_id} AND status = 'pending' AND target = {target}
                AND category = {category} AND message = {message} AND observed_on = {observed_on}::date
                AND lon IS NOT DISTINCT FROM {lon} AND lat IS NOT DISTINCT FROM {lat} LIMIT 1"
        )
        .scalar::<Uuid>()
        .await?
        {
            return Ok(private_json(StatusCode::OK, json!({"id":id})));
        }
        let id = laravel::str::uuid();
        db::query!(
            "INSERT INTO route_reports(id, owner_id, route_id, target, category, message, observed_on, lon, lat, locale)
            VALUES({id}, {owner}, {route_id}, {target}, {category}, {message}, {observed_on}::date, {lon}, {lat},
                   {locale})"
        )
        .statement()
        .await?;
        crate::community_mail::reported(id).await?;
        Ok(private_json(StatusCode::CREATED, json!({"id":id})))
    })
    .await
}
