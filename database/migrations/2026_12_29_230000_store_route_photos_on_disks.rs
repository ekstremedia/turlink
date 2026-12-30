//! Keep each immutable JPEG pair on its original disk, including when its draft is published.
use laravel::db::Transaction;

/// Previously uploaded pairs stay readable in PostgreSQL. New rows point at private storage.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        // Reserve the key before either write. A crash between the writes or before the final
        // transaction leaves a timed reservation the same worker can clean up.
        "CREATE TABLE route_photo_files (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            disk text NOT NULL CHECK (disk IN ('local','s3','r2')),
            links integer NOT NULL DEFAULT 0 CHECK (links >= 0),
            purge_at timestamp DEFAULT now() + interval '1 hour',
            CHECK ((links=0) = (purge_at IS NOT NULL)),
            created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())",
        "CREATE INDEX route_photo_files_due ON route_photo_files(purge_at,id) WHERE purge_at IS NOT NULL",
        "ALTER TABLE route_photos
            ADD COLUMN file_id uuid REFERENCES route_photo_files,
            ALTER COLUMN image DROP NOT NULL, ALTER COLUMN thumbnail DROP NOT NULL,
            ADD CONSTRAINT route_photos_one_pair CHECK (
                (file_id IS NULL AND image IS NOT NULL AND thumbnail IS NOT NULL) OR
                (file_id IS NOT NULL AND image IS NULL AND thumbnail IS NULL))",
        "CREATE INDEX route_photos_file ON route_photos(file_id) WHERE file_id IS NOT NULL",
        // Route, walk and account deletions all cascade. Count the links under the file's row lock
        // so two deletions cannot each miss the other and leave an unreferenced file behind.
        "CREATE FUNCTION link_route_photo_file() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
            IF TG_OP <> 'DELETE' AND NEW.file_id IS NOT NULL THEN
                UPDATE route_photo_files SET links=links+1, purge_at=NULL, updated_at=now()
                 WHERE id=NEW.file_id AND (links>0 OR created_at > now() - interval '1 hour');
                IF NOT FOUND THEN RAISE EXCEPTION 'Photo reservation expired'; END IF;
            END IF;
            IF TG_OP <> 'INSERT' AND OLD.file_id IS NOT NULL THEN
                UPDATE route_photo_files SET links=links-1,
                    purge_at=CASE WHEN links=1 THEN now() END, updated_at=now() WHERE id=OLD.file_id;
            END IF;
            RETURN NULL;
         END $$",
        "CREATE TRIGGER route_photo_file_links AFTER INSERT OR DELETE OR UPDATE OF file_id ON route_photos
            FOR EACH ROW EXECUTE FUNCTION link_route_photo_file()",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}
