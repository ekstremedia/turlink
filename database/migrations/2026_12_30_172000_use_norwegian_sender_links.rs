//! Sender links go directly to the Norwegian contributor page.
use laravel::db::Transaction;

/// Keep the credit anchor and avoid redirecting reviewers through an old address.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("CREATE OR REPLACE FUNCTION photo_sender_profile(sender bigint, byline text, publication bigint)
         RETURNS text LANGUAGE sql STABLE AS $$
         SELECT coalesce(
             (SELECT '/ruter/' || c.id || '/forfatter'
              FROM contributed_routes c JOIN public_contributed_routes b ON b.id=c.published_version
              WHERE c.owner_id=sender AND b.can_contact ORDER BY c.updated_at DESC,c.id LIMIT 1),
             (SELECT '/ruter/' || f.subject || '/forfatter?photo=' || f.id
              FROM route_photos f JOIN published_route_photos v ON v.id=f.id
              WHERE f.owner_id=sender AND f.photographer=byline AND f.kind='route'
                AND (f.target='community' OR catalogue_photo_live(f.subject,f.target,publication))
              ORDER BY f.created_at DESC,f.id LIMIT 1))
         $$").statement().await?;
    Ok(())
}
