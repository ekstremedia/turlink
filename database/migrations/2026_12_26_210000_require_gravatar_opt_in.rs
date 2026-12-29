//! Only a successful owner-initiated import can make an avatar visible.

use laravel::db::Transaction;

/// Older images carry no evidence of consent. Keep them private until removed or replaced.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "DROP TRIGGER enable_gravatar ON users",
        "DROP FUNCTION enable_gravatar()",
        "ALTER TABLE user_gravatars ADD COLUMN opted_in_at timestamptz, DROP COLUMN retry_at",
        "DELETE FROM user_gravatars WHERE png IS NULL",
        "DROP TRIGGER forget_previous_gravatar ON users",
        "CREATE OR REPLACE FUNCTION forget_previous_gravatar() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             DELETE FROM user_gravatars WHERE user_id=OLD.id;
             RETURN NULL;
         END $$",
        "CREATE TRIGGER forget_previous_gravatar AFTER UPDATE OF email, email_verified_at ON users
         FOR EACH ROW WHEN (NEW.email IS DISTINCT FROM OLD.email
                     OR (OLD.email_verified_at IS NOT NULL AND NEW.email_verified_at IS NULL))
         EXECUTE FUNCTION forget_previous_gravatar()",
        "CREATE OR REPLACE VIEW public_contributed_routes AS
            SELECT v.id,v.route_id,v.revision,v.snapshot - 'checks' AS snapshot,v.metadata,v.title,v.folded,v.activity,
                   v.geom,v.preview,v.follow_line,v.updated_at,
                   coalesce(v.metadata->>'author'=u.username,false) AS can_contact,
                   CASE WHEN v.metadata->>'author'=u.username AND u.email_verified_at IS NOT NULL THEN
                       (SELECT image_id FROM user_gravatars
                         WHERE user_id=u.id AND opted_in_at IS NOT NULL AND png IS NOT NULL) END AS gravatar
              FROM contributed_routes r JOIN contributed_route_versions v ON v.id=r.published_version
              LEFT JOIN users u ON u.id=r.owner_id
             WHERE v.status='accepted' AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL AND u.banned_at IS NULL",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
