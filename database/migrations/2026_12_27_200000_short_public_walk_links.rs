//! Existing links keep working. The recorder adds the short link on its next explicit save.
use laravel::db::Transaction;

/// Keep both lookup keys on the same live source so every revocation clears both.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "ALTER TABLE live_sources ADD COLUMN public_short_digest text,
            ADD COLUMN public_route jsonb,
            ADD CHECK (public_mask<>0 OR (public_short_digest IS NULL AND public_route IS NULL))",
        "CREATE UNIQUE INDEX public_walk_short_lookup ON live_sources(public_short_digest)
            WHERE public_short_digest IS NOT NULL",
        // This trigger also handles sign-out, loss of a verified display and expiry cleanup.
        "CREATE OR REPLACE FUNCTION clear_public_walk() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
            IF NEW.source_until IS NULL OR (OLD.verified_next_seq IS NOT NULL AND NEW.verified_next_seq IS NULL) OR (OLD.eligible IS NOT NULL AND NEW.eligible IS NULL) THEN
                NEW.public_mask=0; NEW.public_digest=NULL; NEW.public_short_digest=NULL;
                NEW.public_nonce=NULL; NEW.public_route=NULL;
            END IF;
            RETURN NEW;
         END $$",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
