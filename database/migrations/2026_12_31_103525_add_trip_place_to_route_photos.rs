//! A private photo follows a walk's place without duplicating its location.
use laravel::db::Transaction;

/// The marker UUID is unique only within one trip. Deleting the marker leaves a photo with no pin.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "ALTER TABLE route_photos
           ADD COLUMN place_trip_id bigint,
           ADD COLUMN place_id uuid,
           ADD FOREIGN KEY (place_trip_id, place_id) REFERENCES trip_places(trip_id, uuid) MATCH FULL ON DELETE SET NULL,
           ADD CHECK (place_id IS NULL OR (kind='trip' AND method IS NULL))",
    )
    .statement()
    .await?;
    tx.query(
        "CREATE INDEX route_photos_trip_place ON route_photos(place_trip_id,place_id) WHERE place_id IS NOT NULL",
    )
    .statement()
    .await?;
    Ok(())
}
