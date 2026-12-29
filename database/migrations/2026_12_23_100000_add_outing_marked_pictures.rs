//! What a reviewed outing is pictured by while it is suspended (`docs/route-catalogue.md`, "Reviewed outings"): the
//! drawing and preview **of the marked segments it uses**, made as those of a route are, from the lines as the source
//! has them. The way it is gone is no input to them, so they tell nothing of a start or a direction.
//!
//! Kept beside the outing's own pictures when the outcome is kept, and held to the same rules: all of them with a
//! review that holds (the drawing may be missing, as any drawing), and none with one that does not. No outcome had
//! been stored anywhere when they were added, so none is without them.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE route_outing_outcomes
            ADD COLUMN marked_drawing json,
            ADD COLUMN marked_preview json,
            ADD COLUMN marked_partial boolean",
        "ALTER TABLE route_outing_outcomes
            ADD CONSTRAINT route_outing_outcomes_lapsed_without_marked
                CHECK (lapse IS NULL OR num_nonnulls(marked_drawing, marked_preview, marked_partial) = 0),
            ADD CONSTRAINT route_outing_outcomes_held_with_marked
                CHECK (lapse IS NOT NULL OR num_nulls(marked_preview, marked_partial) = 0)",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
