//! Say which line the reports were made for that were here before `route_reports.line`. In a transaction of its own, so
//! that nobody waits for the table while this reads the routes.

use laravel::db::Transaction;

/// Each version is read once, however many reports it has. A report that comes in meanwhile has its line already, and
/// doing this again changes nothing.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "WITH seen AS MATERIALIZED (
             SELECT target, reported_line(target) AS line
               FROM (SELECT DISTINCT target FROM route_reports WHERE line IS NULL) t)
         UPDATE route_reports r SET line = seen.line FROM seen WHERE r.target = seen.target AND r.line IS NULL",
    )
    .statement()
    .await?;

    Ok(())
}
