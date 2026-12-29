//! Hourly walked values belong to the owner and disappear with the trip.
use laravel::db::Transaction;

/// Preserve fractional measurements until the requested period is added up.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE trips ADD COLUMN in_stats boolean NOT NULL DEFAULT true")
        .statement()
        .await?;
    tx.query(
        "CREATE TABLE trip_hours (
        trip_id bigint NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        user_id bigint NOT NULL,
        day date NOT NULL,
        hour smallint NOT NULL CHECK(hour BETWEEN 0 AND 23),
        distance_m double precision NOT NULL,
        moving_s double precision NOT NULL,
        ascent_m double precision,
        highest_m double precision,
        steps bigint,
        PRIMARY KEY(trip_id,day,hour)
    )",
    )
    .statement()
    .await?;
    tx.query("CREATE INDEX trip_hours_by_owner ON trip_hours(user_id,day,hour)")
        .statement()
        .await?;
    tx.query("CREATE INDEX trips_unfinished_by_owner ON trips(user_id,last_fix_ms DESC) WHERE ended_at IS NULL AND point_count>0").statement().await?;
    Ok(())
}
