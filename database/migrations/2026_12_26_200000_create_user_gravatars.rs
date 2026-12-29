//! Opt-in profile images. The public address is independent of the account's email, ID and handle.

use laravel::db::Transaction;

/// Keep photo bytes out of account reads. Changing an address anywhere, including in admin, revokes its photo.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "CREATE TABLE user_gravatars (
            user_id bigint PRIMARY KEY REFERENCES users ON DELETE CASCADE,
            image_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
            import_id uuid NOT NULL DEFAULT gen_random_uuid(),
            png bytea CHECK (octet_length(png) BETWEEN 1 AND 262144))",
        "CREATE FUNCTION forget_previous_gravatar() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             DELETE FROM user_gravatars WHERE user_id=OLD.id;
             RETURN NULL;
         END $$",
        "CREATE TRIGGER forget_previous_gravatar AFTER UPDATE OF email ON users
         FOR EACH ROW WHEN (NEW.email IS DISTINCT FROM OLD.email) EXECUTE FUNCTION forget_previous_gravatar()",
        // A scalar subquery lets Postgres drop the lookup entirely for lists and geometry reads.
        "CREATE OR REPLACE VIEW public_contributed_routes AS
            SELECT v.id,v.route_id,v.revision,v.snapshot - 'checks' AS snapshot,v.metadata,v.title,v.folded,v.activity,
                   v.geom,v.preview,v.follow_line,v.updated_at,
                   coalesce(v.metadata->>'author'=u.username,false) AS can_contact,
                   CASE WHEN v.metadata->>'author'=u.username THEN
                       (SELECT image_id FROM user_gravatars WHERE user_id=u.id AND png IS NOT NULL) END AS gravatar
              FROM contributed_routes r JOIN contributed_route_versions v ON v.id=r.published_version
              LEFT JOIN users u ON u.id=r.owner_id
             WHERE v.status='accepted' AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL AND u.banned_at IS NULL",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
