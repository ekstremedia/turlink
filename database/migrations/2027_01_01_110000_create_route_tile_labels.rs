//! Map labels belong to a tile set, so redrawing a published edition can add them without deriving it again.

use laravel::db::Transaction;

/// Per-route display order and the nearest place for a path with no name of its own.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE TABLE route_tile_labels (
            generation_id bigint NOT NULL REFERENCES route_tile_sets (generation_id) ON DELETE CASCADE,
            group_id integer NOT NULL,
            place text,
            folded text,
            feature_count integer,
            positions integer[],
            axis text CHECK (axis IN ('ns', 'we')),
            created_at timestamp(3) with time zone NOT NULL DEFAULT now(),
            updated_at timestamp(3) with time zone NOT NULL DEFAULT now(),
            PRIMARY KEY (generation_id, group_id),
            FOREIGN KEY (generation_id, group_id) REFERENCES route_summaries (generation_id, group_id) ON DELETE CASCADE
        )",
    )
    .statement()
    .await?;

    Ok(())
}
