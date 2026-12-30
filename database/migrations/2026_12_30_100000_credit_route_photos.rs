//! Capture time is optional. Existing uploads never acquire a public byline retroactively.
use laravel::db::Transaction;

/// Record the public username at publication so a rename cannot transfer a credit.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE route_photos ADD COLUMN taken_at_ms bigint, ADD COLUMN photographer text")
        .statement().await?;
    tx.query("CREATE INDEX route_photos_credit ON route_photos(owner_id,created_at DESC,id)
              WHERE kind='route' AND photographer IS NOT NULL").statement().await?;
    Ok(())
}
