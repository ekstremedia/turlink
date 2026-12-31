//! Keep existing publications off the web directory until their uploader has been told about search.
use laravel::db::Transaction;

/// Only a successful notification opens earlier routes. New submissions explain discovery up front.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "ALTER TABLE contributed_routes ADD COLUMN awaiting_search_notice boolean NOT NULL DEFAULT false",
        "UPDATE contributed_routes SET awaiting_search_notice=true WHERE published_version IS NOT NULL AND owner_id IS NOT NULL",
        // Count once per version, so a sitemap read never unpacks thousands of descriptions.
        "ALTER TABLE contributed_route_versions ADD COLUMN description_chars integer GENERATED ALWAYS AS
           (length(regexp_replace(coalesce(snapshot->>'description',''), '[[:space:]]', '', 'g'))) STORED",
        "CREATE INDEX route_notices_by_owner ON contributed_routes (owner_id) WHERE awaiting_search_notice",
        // One visibility decision for the directory, document, image and sitemap, including changes of owner status.
        "CREATE VIEW public_route_pages AS
           SELECT p.route_id, p.title, p.activity, p.metadata, p.preview, p.follow_line, p.can_contact, v.locale,
                  v.description_chars >= 100 AS indexable
             FROM public_contributed_routes p
             JOIN contributed_route_versions v ON v.id=p.id
            WHERE NOT EXISTS (SELECT 1 FROM contributed_routes r WHERE r.id=p.route_id AND r.awaiting_search_notice)",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
