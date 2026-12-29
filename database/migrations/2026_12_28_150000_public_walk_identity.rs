//! Existing grants keep exactly their approved fields. Username and preview each need a separate choice.
use laravel::db::Transaction;

/// Require a walk field for every link and the public trail for any preview.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "ALTER TABLE live_sources ADD COLUMN public_preview text, DROP CONSTRAINT live_sources_public_mask_check,
            ADD CONSTRAINT live_sources_public_mask_check CHECK (
                public_mask BETWEEN 0 AND 127
                AND (public_mask=0 OR (public_mask & 15)<>0)
                AND ((public_mask & 64)=0 OR (public_mask & 1)<>0)
            )",
    )
    .statement()
    .await?;
    tx.query(
        "CREATE UNIQUE INDEX live_public_preview ON live_sources(public_preview) WHERE public_preview IS NOT NULL",
    )
    .statement()
    .await?;
    // Suspension, deletion and lease cleanup retire the image together with both viewer codes.
    tx.query("CREATE OR REPLACE FUNCTION clear_public_walk() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
            IF NEW.source_until IS NULL OR (OLD.verified_next_seq IS NOT NULL AND NEW.verified_next_seq IS NULL) OR (OLD.eligible IS NOT NULL AND NEW.eligible IS NULL) THEN
                NEW.public_mask=0; NEW.public_digest=NULL; NEW.public_short_digest=NULL;
                NEW.public_nonce=NULL; NEW.public_route=NULL; NEW.public_preview=NULL;
            END IF;
            RETURN NEW;
         END $$").statement().await?;
    Ok(())
}
