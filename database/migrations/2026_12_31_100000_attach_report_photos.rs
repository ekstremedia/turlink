//! Keep report attachments out of route galleries and tie both renditions to the report's lifetime.
use laravel::db::Transaction;

/// A reservation expires in an hour unless its uploader attaches it to one report.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE route_reports ADD COLUMN private boolean NOT NULL DEFAULT false,
            ADD CONSTRAINT private_report_unpublished CHECK (NOT private OR status <> 'accepted')",
        "ALTER TABLE route_photo_files ADD COLUMN report_uploader bigint REFERENCES users ON DELETE SET NULL",
        "CREATE INDEX report_reservations ON route_photo_files(report_uploader) WHERE report_uploader IS NOT NULL",
        "CREATE TABLE route_report_photos (
            report_id uuid NOT NULL REFERENCES route_reports ON DELETE CASCADE,
            position smallint NOT NULL CHECK (position BETWEEN 1 AND 3),
            file_id uuid NOT NULL UNIQUE REFERENCES route_photo_files,
            created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now(),
            PRIMARY KEY (report_id,position))",
        "CREATE TRIGGER report_photo_file_links AFTER INSERT OR DELETE OR UPDATE OF file_id ON route_report_photos
            FOR EACH ROW EXECUTE FUNCTION link_route_photo_file()",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}
