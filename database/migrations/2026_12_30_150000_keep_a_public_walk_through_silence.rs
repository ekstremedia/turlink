//! A public link can outlive a lost connection, if the recorder asked for it when the person made the link.
use laravel::db::Transaction;

/// The wish belongs to one link and goes away with it, like the rest of what `clear_public_walk` clears.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "ALTER TABLE live_sources ADD COLUMN public_waits boolean NOT NULL DEFAULT false,
        ADD CHECK (NOT public_waits OR public_mask <> 0)",
    )
    .statement()
    .await?;
    tx.query("CREATE OR REPLACE FUNCTION clear_public_walk() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
            IF NEW.source_until IS NULL OR (OLD.verified_next_seq IS NOT NULL AND NEW.verified_next_seq IS NULL) OR (OLD.eligible IS NOT NULL AND NEW.eligible IS NULL) THEN
                NEW.public_mask=0; NEW.public_digest=NULL; NEW.public_short_digest=NULL;
                NEW.public_nonce=NULL; NEW.public_route=NULL; NEW.public_preview=NULL;
                NEW.public_password_hash=NULL; NEW.public_waits=false;
            END IF;
            RETURN NEW;
         END $$").statement().await?;
    Ok(())
}
