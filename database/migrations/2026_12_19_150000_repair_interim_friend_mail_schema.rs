//! Bring the interim DEV mail schema onto the same path as a fresh install.

use laravel::db::Transaction;

/// Replace the interim inline queue trigger without changing delivery state or flagging old activity.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "DO $repair$
         BEGIN
             IF to_regprocedure('queue_friend_mail()') IS NULL THEN
                 RETURN;
             END IF;

             IF NOT EXISTS (
                 SELECT 1 FROM pg_trigger
                 WHERE tgrelid='social_activity'::regclass AND tgname='queue_friend_mail'
                   AND tgfoid=to_regprocedure('queue_friend_mail()') AND tgtype=5 AND NOT tgisinternal
             ) OR to_regprocedure('mark_friend_mail_pending()') IS NOT NULL
               OR to_regclass('activity_mail_pending') IS NOT NULL
               OR EXISTS (
                 SELECT 1 FROM pg_attribute WHERE NOT attisdropped AND (
                     (attrelid='friend_mail_deliveries'::regclass
                         AND attname IN ('completed_at','message_id','claim'))
                     OR (attrelid='social_activity'::regclass AND attname='mail_pending')
                 )
             ) THEN
                 RAISE EXCEPTION 'Unexpected interim friend mail schema';
             END IF;

             DROP TRIGGER queue_friend_mail ON social_activity;
             DROP FUNCTION queue_friend_mail();
             ALTER TABLE friend_mail_deliveries
                 ADD COLUMN completed_at timestamptz,
                 ADD COLUMN message_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
                 ADD COLUMN claim uuid;
             ALTER TABLE social_activity ADD COLUMN mail_pending boolean NOT NULL DEFAULT false;
             CREATE INDEX activity_mail_pending ON social_activity(id) WHERE mail_pending;
             CREATE FUNCTION mark_friend_mail_pending() RETURNS trigger LANGUAGE plpgsql AS $trigger$
             BEGIN
                 NEW.mail_pending := NEW.kind IN ('request','accepted')
                     AND current_setting('turlink.friend_mail',true) IS NOT DISTINCT FROM 'on';
                 RETURN NEW;
             END $trigger$;
             CREATE TRIGGER mark_friend_mail_pending BEFORE INSERT ON social_activity
             FOR EACH ROW EXECUTE FUNCTION mark_friend_mail_pending();
         END $repair$",
    )
    .statement()
    .await?;
    Ok(())
}
