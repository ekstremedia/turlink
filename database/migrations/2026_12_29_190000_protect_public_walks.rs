//! A link password belongs to exactly one publication and goes away with its display.
use laravel::db::Transaction;

/// Protected digests have a prefix that an older server cannot match, even during a rolling update.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE live_sources ADD COLUMN public_password_hash text,
        ADD CHECK (public_password_hash IS NULL OR
            (public_mask <> 0 AND (public_mask & 64) = 0 AND public_preview IS NULL
             AND public_digest LIKE 'locked:%' AND public_short_digest LIKE 'locked:%'))")
        .statement().await?;
    tx.query("CREATE OR REPLACE FUNCTION clear_public_walk() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
            IF NEW.source_until IS NULL OR (OLD.verified_next_seq IS NOT NULL AND NEW.verified_next_seq IS NULL) OR (OLD.eligible IS NOT NULL AND NEW.eligible IS NULL) THEN
                NEW.public_mask=0; NEW.public_digest=NULL; NEW.public_short_digest=NULL;
                NEW.public_nonce=NULL; NEW.public_route=NULL; NEW.public_preview=NULL;
                NEW.public_password_hash=NULL;
            END IF;
            RETURN NEW;
         END $$").statement().await?;
    Ok(())
}
