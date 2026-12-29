//! Keep the uploader's rights separate from the person proposing each change.
use laravel::db::Transaction;

/// A proposal is based on an approved revision of the same route, never another person's private draft.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "ALTER TABLE contributed_route_versions
            ADD COLUMN submitted_by bigint REFERENCES users ON DELETE SET NULL,
            ADD COLUMN base_revision bigint CHECK (base_revision > 0 AND base_revision < revision)",
        "UPDATE contributed_route_versions v SET submitted_by = r.owner_id
           FROM contributed_routes r WHERE r.id = v.route_id AND r.owner_id IS NOT NULL",
        "CREATE INDEX contributions_sender ON contributed_route_versions (submitted_by, created_at DESC)",
        "ALTER TABLE contributed_routes ADD COLUMN history_from bigint NOT NULL DEFAULT 1",
        // A rejected or pending proposal and its reason belong to the editor, not to the uploader.
        "CREATE VIEW owner_route_submissions AS
            SELECT r.id, r.owner_id, r.withdrawn, r.removed, r.published_version, r.updated_at,
                   CASE WHEN v.base_revision IS NOT NULL AND v.submitted_by IS DISTINCT FROM r.owner_id
                             AND v.status <> 'accepted' THEN r.published_version ELSE r.latest_version END AS visible_version
              FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
             WHERE r.deleted_at IS NULL",
        "CREATE OR REPLACE VIEW visible_route_review_actions AS
            SELECT x.action_id, v.title, v.revision, v.snapshot, v.reason, v.terms, v.accepted_at, r.owner_id,
                   v.route_id, v.submitted_by, v.base_revision
              FROM route_review_actions x
              JOIN contributed_route_versions v ON v.id=x.version_id
              JOIN contributed_routes r ON r.id=v.route_id
              JOIN users u ON u.id=r.owner_id
              LEFT JOIN users e ON e.id=v.submitted_by
             WHERE r.deleted_at IS NULL AND NOT r.withdrawn AND NOT r.removed AND u.banned_at IS NULL
               AND e.banned_at IS NULL",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
