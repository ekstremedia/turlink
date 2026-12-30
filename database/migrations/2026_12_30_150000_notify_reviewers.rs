//! Wake reviewers through the session outbox. Only the guarded HTTP page can read queue contents.
use laravel::db::Transaction;

/// Include submissions, decisions and withdrawals even when they come from another session or a cascade.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "CREATE FUNCTION wake_reviewers() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             IF current_setting('turlink.updates',true)='on' THEN
                 INSERT INTO update_outbox(recipients)
                 SELECT array_agg(id) FROM (
                    SELECT id,(row_number() OVER (ORDER BY id)-1)/128 AS bucket
                    FROM users WHERE is_admin AND banned_at IS NULL
                 ) admins GROUP BY bucket;
             END IF;
             RETURN NULL;
         END $$",
        "CREATE TRIGGER review_routes AFTER UPDATE OF latest_version,published_version,withdrawn,removed,deleted_at OR DELETE
            ON contributed_routes FOR EACH ROW EXECUTE FUNCTION wake_reviewers()",
        "CREATE TRIGGER review_versions AFTER UPDATE OF status ON contributed_route_versions
            FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION wake_reviewers()",
        "CREATE TRIGGER review_reports AFTER INSERT OR UPDATE OF status OR DELETE ON route_reports
            FOR EACH ROW EXECUTE FUNCTION wake_reviewers()",
        "CREATE TRIGGER review_photo_added AFTER INSERT ON route_photos
            FOR EACH ROW WHEN (NEW.review='pending') EXECUTE FUNCTION wake_reviewers()",
        "CREATE TRIGGER review_photo_changed AFTER UPDATE OF review OR DELETE ON route_photos
            FOR EACH ROW WHEN (OLD.review='pending') EXECUTE FUNCTION wake_reviewers()",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
