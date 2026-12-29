//! A live link belongs to one verified source, never to a finished trip.
use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "ALTER TABLE live_sources ADD COLUMN public_digest text,
          ADD COLUMN public_mask integer NOT NULL DEFAULT 0 CHECK(public_mask BETWEEN 0 AND 31),
          ADD COLUMN public_nonce text,
          ADD CHECK ((public_digest IS NULL) = (public_mask=0))",
        "CREATE UNIQUE INDEX public_walk_lookup ON live_sources(public_digest) WHERE public_digest IS NOT NULL",
        "ALTER TABLE live_chunks ADD COLUMN measures jsonb, ADD COLUMN graphs jsonb",
        // Includes the sign-out trigger, suspension on an unverified upload and expiry cleanup.
        "CREATE FUNCTION clear_public_walk() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
            IF NEW.source_until IS NULL OR (OLD.verified_next_seq IS NOT NULL AND NEW.verified_next_seq IS NULL) OR (OLD.eligible IS NOT NULL AND NEW.eligible IS NULL) THEN
                NEW.public_mask=0; NEW.public_digest=NULL; NEW.public_nonce=NULL;
            END IF;
            RETURN NEW;
         END $$",
        "CREATE TRIGGER clear_public_walk BEFORE UPDATE OF eligible,verified_next_seq,source_until
           ON live_sources FOR EACH ROW EXECUTE FUNCTION clear_public_walk()",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
