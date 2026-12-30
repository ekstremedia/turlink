//! Keep private review feedback and the uploader's language out of public photo views.
use laravel::db::Transaction;

/// Existing uploads use the site's default language.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE route_photos ADD COLUMN review_reason text, ADD COLUMN review_locale text NOT NULL DEFAULT 'nb'")
        .statement().await?;
    Ok(())
}
