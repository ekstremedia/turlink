//! Let reports come in again while we find the ground of warnings made before this change.

use laravel::db::Transaction;

/// Resolve each old edition once. Where every copy was pruned, keep its old key rather than assume the line.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "WITH seen AS MATERIALIZED (
             SELECT target, reported_line(target) AS line
               FROM (SELECT DISTINCT target FROM route_reports WHERE target LIKE 'route:%' AND line = target) t)
         UPDATE route_reports r SET line = seen.line
           FROM seen WHERE r.target = seen.target AND r.line = r.target AND r.line <> seen.line",
    )
    .statement()
    .await?;

    Ok(())
}
