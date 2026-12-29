//! A finished recording's local hours, replaced under its lock, even while the owner excludes it.

use super::{Trip, TripPoint};
use crate::support::time::timestamp;
use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::task;
use laravel::time::civil::Date;
use turlink_core::hours::{Hour, walk_hours};

#[derive(FromRow, PartialEq)]
struct Row {
    trip_id: u64,
    user_id: u64,
    day: Date,
    hour: i16,
    distance_m: f64,
    moving_s: f64,
    ascent_m: Option<f64>,
    highest_m: Option<f64>,
    steps: Option<i64>,
}

fn rows(trip: &Trip, hours: Vec<Hour>) -> Vec<Row> {
    hours
        .into_iter()
        .map(|h| Row {
            trip_id: trip.id,
            user_id: trip.user_id,
            day: timestamp(h.local_hour * 3_600_000).in_tz("UTC").expect("UTC").date(),
            hour: h.local_hour.rem_euclid(24) as i16,
            distance_m: h.distance_m,
            moving_s: h.moving_s,
            ascent_m: h.ascent_m,
            highest_m: h.highest_m,
            steps: h.steps,
        })
        .collect()
}

/// A running trip or a recording with no walked legs leaves no rows.
pub(super) async fn replace(trip: &Trip, hours: Vec<Hour>) -> laravel::Result<()> {
    write(trip.id, &rows(trip, hours)).await
}

async fn write(id: u64, rows: &[Row]) -> laravel::Result<()> {
    db::query!("DELETE FROM trip_hours WHERE trip_id = {id}")
        .delete()
        .await?;
    // Nine bind parameters per row, below PostgreSQL's 65,535 even for a malformed recording.
    for batch in rows.chunks(7000) {
        db::query!(
            "INSERT INTO trip_hours (trip_id, user_id, day, hour, distance_m, moving_s, ascent_m, highest_m, steps)
        VALUES {...batch(trip_id, user_id, day, hour, distance_m, moving_s, ascent_m, highest_m, steps)}"
        )
        .insert()
        .await?;
    }
    Ok(())
}

/// Compare one saved walk under its lock. A backfill never changes the app's sync cursor.
pub(crate) async fn backfill(uuid: Uuid, dry_run: bool) -> laravel::Result<bool> {
    db::transaction(async |_| {
        let Some(trip) = Trip::lock(uuid).await?.filter(|t| t.ended_at.is_some()) else {
            return Ok(false);
        };
        let id = trip.id;
        let offset = trip.utc_offset_s;
        let (fixes, sensors, _) = TripPoint::recording(id).await?;
        let hours = task::spawn_blocking(move || walk_hours(&fixes, &sensors, offset)).await?;
        let wanted = rows(&trip, hours);
        let stored = db::query!("SELECT * FROM trip_hours WHERE trip_id = {id} ORDER BY day, hour")
            .select_as::<Row>()
            .await?;
        if wanted == stored {
            return Ok(false);
        }
        if !dry_run {
            write(id, &wanted).await?;
        }
        Ok(true)
    })
    .await
}
