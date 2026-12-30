//! Resolve catalogue photos and contributor links against one readable publication.
use laravel::db::Transaction;

/// Expiry and suspension still allow previews. A missing review or lapsed outcome does not.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "CREATE FUNCTION catalogue_photo_live(subject_id uuid, photo_target text, publication bigint)
         RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
         SELECT EXISTS (
             SELECT 1 FROM route_publications p
             JOIN route_identities i ON i.public_id=subject_id
             JOIN route_groups g ON g.generation_id=p.generation_id AND g.identity_id=i.id
             JOIN route_summaries s ON s.generation_id=g.generation_id AND s.group_id=g.id
             WHERE p.id=publication AND photo_target='route:'||encode(g.content_hash,'hex')
             UNION ALL
             SELECT 1 FROM route_publications p
             JOIN route_outings o ON o.public_id=subject_id
             JOIN route_reviews r ON r.outing_id=o.id AND r.id=ANY(p.review_ids)
             JOIN route_outing_outcomes c ON c.review_id=r.id AND c.generation_id=p.generation_id AND c.lapse IS NULL
             JOIN route_groups g ON g.generation_id=p.generation_id AND g.identity_id=o.identity_id
             WHERE p.id=publication AND photo_target='outing:'||r.id::text)
         $$",
        "CREATE OR REPLACE VIEW pending_route_photos AS
         SELECT p.id,p.subject,p.owner_id,p.created_at,p.target FROM route_photos p
         JOIN eligible_route_photos v ON v.id=p.id WHERE p.review='pending'",
        "CREATE FUNCTION reviewable_photos(publication bigint) RETURNS SETOF pending_route_photos
         LANGUAGE sql STABLE AS $$
         SELECT * FROM pending_route_photos p
         WHERE p.target='community' OR catalogue_photo_live(p.subject,p.target,publication)
         $$",
        "CREATE FUNCTION photo_sender_profile(sender bigint, byline text, publication bigint)
         RETURNS text LANGUAGE sql STABLE AS $$
         SELECT coalesce(
             (SELECT '/routes/' || c.id || '/author'
              FROM contributed_routes c JOIN public_contributed_routes b ON b.id=c.published_version
              WHERE c.owner_id=sender AND b.can_contact ORDER BY c.updated_at DESC,c.id LIMIT 1),
             (SELECT '/routes/' || f.subject || '/author?photo=' || f.id
              FROM route_photos f JOIN published_route_photos v ON v.id=f.id
              WHERE f.owner_id=sender AND f.photographer=byline AND f.kind='route'
                AND (f.target='community' OR catalogue_photo_live(f.subject,f.target,publication))
              ORDER BY f.created_at DESC,f.id LIMIT 1))
         $$",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
