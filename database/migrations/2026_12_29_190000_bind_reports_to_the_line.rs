//! A report is about the ground that the walker saw, and a new title or a new review of the same way does not move a
//! bridge. `route_reports.target` names one version, so a report left the route with the next one. `line` says which
//! ground it was, and is the same for every version that goes there.

use laravel::db::Transaction;

/// `target` stays as it is: the program that runs until the restart reads it, and it says which version was seen.
/// The database fills `line` for both programs, and once more for the reports that are here already in
/// `backfill_the_lines_of_reports`.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        // The segments as they were sent and not `geom`: a walk is stored with the recorder's decimals, and a new
        // version of it with those of the copy. An outing's way is what `outings::goes_there_already` holds it by: when
        // the source draws a segment anew, a warning too many is better than one that is lost. A marked route's target
        // is the hash of its content already.
        "CREATE FUNCTION reported_line(target text) RETURNS text LANGUAGE plpgsql STABLE AS $$
         DECLARE
             found text;
         BEGIN
             IF target ~ '^community:[0-9]+$' THEN
                 SELECT 'walk:' || md5((snapshot->'segments')::text) INTO found
                   FROM contributed_route_versions WHERE id = split_part(target, ':', 2)::bigint;
             ELSIF target ~ '^outing:[0-9]+$' THEN
                 SELECT 'way:' || md5((document->'segments')::text || (document->>'finish')) INTO found
                   FROM route_reviews WHERE id = split_part(target, ':', 2)::bigint;
             END IF;
             RETURN coalesce(found, target);
         END $$",
        "ALTER TABLE route_reports ADD COLUMN line text",
        "CREATE FUNCTION keep_reported_line() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             NEW.line := reported_line(NEW.target);
             RETURN NEW;
         END $$",
        "CREATE TRIGGER keep_reported_line BEFORE INSERT OR UPDATE OF target ON route_reports
         FOR EACH ROW EXECUTE FUNCTION keep_reported_line()",
    ] {
        tx.query(sql).statement().await?;
    }

    Ok(())
}
