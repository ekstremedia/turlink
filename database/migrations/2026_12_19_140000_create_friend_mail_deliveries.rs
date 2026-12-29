//! Local demo mail has its own delivery state. A broker hint or a read receipt cannot send a message.

use laravel::db::Transaction;

/// Install the local queue without backfilling old friend activity.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "ALTER TABLE users ADD COLUMN friend_mail_locale text
             CHECK (friend_mail_locale IN ('nb','nn','en','es'))",
        "CREATE TABLE friend_mail_deliveries (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            recipient bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            event_id bigint,
            kind text NOT NULL CHECK (kind IN ('invitation','request','accepted')),
            locale text CHECK (locale IN ('nb','nn','en','es')),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            completed_at timestamptz,
            message_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
            due timestamptz NOT NULL DEFAULT clock_timestamp(),
            state text NOT NULL DEFAULT 'queued'
                CHECK (state IN ('queued','sending','sent','failed','uncertain','suppressed')),
            attempts smallint NOT NULL DEFAULT 0,
            claim uuid,
            CHECK ((event_id IS NULL) = (kind='invitation') AND (locale IS NOT NULL) = (kind='invitation')),
            UNIQUE (recipient,event_id)
        )",
        "CREATE UNIQUE INDEX friend_mail_invitation ON friend_mail_deliveries(recipient) WHERE event_id IS NULL",
        "CREATE INDEX friend_mail_due ON friend_mail_deliveries(due,id) WHERE state IN ('queued','sending')",
        "ALTER TABLE social_activity ADD COLUMN mail_pending boolean NOT NULL DEFAULT false",
        "CREATE INDEX activity_mail_pending ON social_activity(id) WHERE mail_pending",
        "CREATE FUNCTION mark_friend_mail_pending() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             NEW.mail_pending := NEW.kind IN ('request','accepted')
                 AND current_setting('turlink.friend_mail',true) IS NOT DISTINCT FROM 'on';
             RETURN NEW;
         END $$",
        "CREATE TRIGGER mark_friend_mail_pending BEFORE INSERT ON social_activity
         FOR EACH ROW EXECUTE FUNCTION mark_friend_mail_pending()",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
