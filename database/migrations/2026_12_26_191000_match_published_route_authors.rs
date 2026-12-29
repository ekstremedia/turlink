//! A published byline is a snapshot. A reused username must never point to a different walker.

use laravel::db::Transaction;

/// Reuse the visibility check's owner join. The public view still exposes no account key or current username.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE OR REPLACE VIEW public_contributed_routes AS
            SELECT v.id,v.route_id,v.revision,v.snapshot - 'checks' AS snapshot,v.metadata,v.title,v.folded,v.activity,
                   v.geom,v.preview,v.follow_line,v.updated_at,
                   coalesce(v.metadata->>'author'=u.username,false) AS can_contact
              FROM contributed_routes r JOIN contributed_route_versions v ON v.id=r.published_version
              LEFT JOIN users u ON u.id=r.owner_id
             WHERE v.status='accepted' AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL AND u.banned_at IS NULL",
    )
    .statement()
    .await?;
    Ok(())
}
