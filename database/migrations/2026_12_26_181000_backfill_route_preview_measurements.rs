//! Fill existing previews in a separate transaction so the column's exclusive lock has already been released.

use laravel::db::Transaction;

/// Include older publications kept for rollback and leave staged generations and stored measurements alone.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "UPDATE route_previews p
            SET measurements = route_mapped_facts(s.generation_id, s.group_id, s.activity, s.shape)
           FROM route_summaries s
          WHERE p.generation_id = s.generation_id AND p.group_id = s.group_id
            AND p.measurements IS NULL
            AND EXISTS (SELECT 1 FROM route_publications r WHERE r.generation_id = p.generation_id)",
    )
    .statement()
    .await?;

    Ok(())
}
