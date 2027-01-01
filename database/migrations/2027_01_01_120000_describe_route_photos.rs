//! A walker can say what a photo shows. The words wait for a reviewer as the picture does.
use laravel::db::Transaction;

/// Photos sent in with a route were reviewed with it and could not wait again. A new text on one of them must.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "ALTER TABLE route_photos
           ADD COLUMN description text CHECK (char_length(description) BETWEEN 1 AND 300),
           DROP CONSTRAINT route_photos_check5,
           ADD CONSTRAINT route_photos_review_check
               CHECK (review IS NULL OR (review IN ('pending','accepted','rejected') AND kind='route'))",
        // Their decision is told in the language the route was sent in with.
        "UPDATE route_photos p SET review_locale=v.locale FROM contributed_route_versions v
          WHERE v.id=p.edition AND p.source_photo IS NOT NULL",
        "CREATE TRIGGER review_photo_again AFTER UPDATE OF review ON route_photos
            FOR EACH ROW WHEN (NEW.review='pending' AND OLD.review IS DISTINCT FROM 'pending')
            EXECUTE FUNCTION wake_reviewers()",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
