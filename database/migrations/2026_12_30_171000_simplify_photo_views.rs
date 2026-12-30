//! The place migration exposed review status on eligible photos, so both views can filter it directly.
use laravel::db::Transaction;

/// Avoid repeating the geographic eligibility check across joins when resolving sender credits.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("CREATE OR REPLACE VIEW pending_route_photos AS
              SELECT id,subject,owner_id,created_at,target FROM eligible_route_photos WHERE review='pending'")
        .statement()
        .await?;
    tx.query("CREATE OR REPLACE VIEW published_route_photos AS
              SELECT id,owner_id,kind,subject,target,edition,plan_id,trip_uuid,lon,lat,method,source_photo,
                     camera,image,thumbnail,created_at,updated_at
              FROM eligible_route_photos WHERE review IS NULL OR review='accepted'")
        .statement()
        .await?;
    Ok(())
}
