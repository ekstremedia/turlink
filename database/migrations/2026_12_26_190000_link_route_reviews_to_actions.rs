//! Keep the identity of a submitted version only as long as both the version and its log entry.

use laravel::db::Transaction;

/// The log holds no route content. Both the list and the detailed read check visibility through this view.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "CREATE TABLE route_review_actions (
            action_id bigint PRIMARY KEY REFERENCES admin_actions ON DELETE CASCADE,
            version_id bigint NOT NULL REFERENCES contributed_route_versions ON DELETE CASCADE)",
        "CREATE INDEX route_review_actions_version ON route_review_actions (version_id)",
        "CREATE VIEW visible_route_review_actions AS
            SELECT x.action_id, v.title, v.revision, v.snapshot, v.reason, v.terms, v.accepted_at, r.owner_id
              FROM route_review_actions x
              JOIN contributed_route_versions v ON v.id=x.version_id
              JOIN contributed_routes r ON r.id=v.route_id
              JOIN users u ON u.id=r.owner_id
             WHERE r.deleted_at IS NULL AND NOT r.withdrawn AND NOT r.removed AND u.banned_at IS NULL",
    ] {
        tx.query(sql).statement().await?;
    }

    // Older actions have no version id. Match only a unique write by the same transaction, admin,
    // owner and operation. A repeated owner in a batch is ambiguous even after a version disappears.
    tx.query(
        "WITH actions AS (
            SELECT id, admin_id, user_id, action, created_at, xmin AS writer,
                   count(*) OVER (PARTITION BY xmin::text,admin_id,user_id,action) AS copies
              FROM admin_actions WHERE action IN ('review_route','approve_route','reject_route')
        ), writes AS (
            SELECT v.id, v.route_id, q.admin_id, 'review_route' AS action, q.updated_at AS at, q.xmin AS writer
              FROM route_review_receipts q JOIN contributed_route_versions v ON v.id=q.version_id
             WHERE q.reviewed
            UNION ALL
            SELECT id, route_id, reviewed_by, CASE status WHEN 'accepted' THEN 'approve_route' ELSE 'reject_route' END,
                   reviewed_at, xmin
              FROM contributed_route_versions WHERE status IN ('accepted','rejected')
        )
        INSERT INTO route_review_actions(action_id, version_id)
        SELECT a.id, min(w.id)
          FROM actions a JOIN writes w ON a.writer=w.writer AND a.admin_id=w.admin_id AND a.action=w.action
          JOIN contributed_routes r ON r.id=w.route_id AND r.owner_id=a.user_id
         WHERE a.copies=1 AND a.created_at BETWEEN w.at AND w.at + interval '30 seconds'
           AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL
           AND (w.id=r.latest_version OR w.id=r.published_version)
         GROUP BY a.id HAVING count(*)=1",
    )
    .statement()
    .await?;
    Ok(())
}
