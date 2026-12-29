//! Give each walker an opaque avatar address. No Gravatar lookup runs during registration or migration.

use laravel::db::Transaction;

/// A missing row is an opt-out. Changes of email reset only the addresses that are still enabled.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        "CREATE FUNCTION enable_gravatar() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             INSERT INTO user_gravatars (user_id) VALUES (NEW.id);
             RETURN NULL;
         END $$",
        "CREATE TRIGGER enable_gravatar AFTER INSERT ON users
         FOR EACH ROW EXECUTE FUNCTION enable_gravatar()",
        "ALTER TABLE user_gravatars ADD COLUMN retry_at timestamptz",
        "CREATE OR REPLACE FUNCTION forget_previous_gravatar() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             UPDATE user_gravatars SET image_id=DEFAULT, import_id=DEFAULT, png=NULL, retry_at=NULL
              WHERE user_id=OLD.id;
             RETURN NULL;
         END $$",
        // Preserve an existing import and its public address, including links already in use.
        "INSERT INTO user_gravatars (user_id) SELECT id FROM users ON CONFLICT (user_id) DO NOTHING",
        "CREATE OR REPLACE VIEW public_contributed_routes AS
            SELECT v.id,v.route_id,v.revision,v.snapshot - 'checks' AS snapshot,v.metadata,v.title,v.folded,v.activity,
                   v.geom,v.preview,v.follow_line,v.updated_at,
                   coalesce(v.metadata->>'author'=u.username,false) AS can_contact,
                   CASE WHEN v.metadata->>'author'=u.username THEN
                       (SELECT image_id FROM user_gravatars WHERE user_id=u.id) END AS gravatar
              FROM contributed_routes r JOIN contributed_route_versions v ON v.id=r.published_version
              LEFT JOIN users u ON u.id=r.owner_id
             WHERE v.status='accepted' AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL AND u.banned_at IS NULL",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
