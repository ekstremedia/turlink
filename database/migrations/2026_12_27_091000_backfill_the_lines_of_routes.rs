//! Measure the lines of the routes that were measured without them. In a transaction of its own, so that the function is
//! there for everybody while this reads every route.

use laravel::db::Transaction;

/// Every generation that has measurements, one that waits to be published too. One that has none is measured as it is
/// read, as before.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "UPDATE route_previews p
            SET measurements = route_mapped_facts(s.generation_id, s.group_id, s.activity, s.shape)
           FROM route_summaries s
          WHERE p.generation_id = s.generation_id AND p.group_id = s.group_id
            AND p.measurements IS NOT NULL AND p.measurements -> 'line_m' IS NULL",
    )
    .statement()
    .await?;

    Ok(())
}
