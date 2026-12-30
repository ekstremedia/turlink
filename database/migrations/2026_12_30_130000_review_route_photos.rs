//! Moderate direct contributions separately from photos already reviewed with a submitted route.
use laravel::db::Transaction;

/// Preserve existing publications. Only direct uploads enter the photo queue.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "ALTER TABLE route_photos ADD COLUMN review text CHECK (
            review IS NULL OR (review IN ('pending','accepted','rejected') AND kind='route' AND source_photo IS NULL))",
        "CREATE INDEX route_photos_pending ON route_photos(created_at,id) WHERE review='pending'",
        "ALTER VIEW published_route_photos RENAME TO eligible_route_photos",
        "CREATE VIEW pending_route_photos AS
         SELECT p.id,p.subject,p.owner_id,p.created_at FROM route_photos p
         JOIN eligible_route_photos v ON v.id=p.id WHERE p.review='pending'",
        "CREATE VIEW published_route_photos AS
         SELECT v.* FROM eligible_route_photos v JOIN route_photos p ON p.id=v.id
         WHERE p.review IS NULL OR p.review='accepted'",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
