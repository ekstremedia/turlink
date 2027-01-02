//! Suggested changes to a published route, side by side. Versions are then only new routes and published revisions.

use laravel::db::Transaction;

/// The program that runs until the restart reads everything here as before: it names its columns, and what it does not
/// know may be empty. `move_waiting_suggestions` brings along what waits.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for sql in [
        // What lists, mails and the queue read: a new line can have 100,000 points, and its digest is enough there.
        "CREATE FUNCTION route_changes_outline(changes jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT AS $$
         SELECT coalesce(jsonb_agg(change #- '{line,after}' ORDER BY n), '[]'::jsonb)
           FROM jsonb_array_elements(changes) WITH ORDINALITY list(change, n)
         $$",
        // The numbers are shared with the versions. A mail that was queued, a page that is open and a link in the log name
        // one number, which is then in one of the two tables and never in both.
        "CREATE TABLE route_suggestions (
            id bigint PRIMARY KEY DEFAULT nextval('contributed_route_versions_id_seq'),
            subject uuid NOT NULL, kind text NOT NULL CHECK (kind IN ('walker','marked')),
            route_id uuid GENERATED ALWAYS AS (CASE WHEN kind='walker' THEN subject END) STORED
                REFERENCES contributed_routes ON DELETE CASCADE,
            submitted_by bigint REFERENCES users ON DELETE SET NULL,
            base_revision bigint NOT NULL CHECK (base_revision > 0),
            changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
            outline jsonb NOT NULL GENERATED ALWAYS AS (route_changes_outline(changes)) STORED,
            title text GENERATED ALWAYS AS
                (jsonb_path_query_first(changes, '$[*] ? (@.field == \"title\").after') #>> '{}') STORED,
            overview jsonb, editor text, note text NOT NULL, locale text NOT NULL, terms text NOT NULL,
            accepted_at timestamp NOT NULL DEFAULT now(),
            status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','withdrawn','done')),
            left_out jsonb NOT NULL DEFAULT '[]', reason text,
            reviewed_by bigint REFERENCES users ON DELETE SET NULL, reviewed_at timestamp, result bigint,
            created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now())",
        "CREATE INDEX route_suggestions_queue ON route_suggestions (status, created_at, id)",
        "CREATE INDEX route_suggestions_route ON route_suggestions (route_id, status, id)",
        "CREATE INDEX route_suggestions_sender ON route_suggestions (submitted_by, created_at DESC)",
        "CREATE UNIQUE INDEX route_suggestions_result ON route_suggestions (subject, result) WHERE result IS NOT NULL",
        "CREATE TRIGGER review_suggestion_added AFTER INSERT ON route_suggestions
            FOR EACH ROW WHEN (NEW.status='pending') EXECUTE FUNCTION wake_reviewers()",
        "CREATE TRIGGER review_suggestion_changed AFTER UPDATE OF status ON route_suggestions
            FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION wake_reviewers()",
        "CREATE TRIGGER review_suggestion_gone AFTER DELETE ON route_suggestions
            FOR EACH ROW WHEN (OLD.status='pending') EXECUTE FUNCTION wake_reviewers()",
        // A receipt and a log entry are about a version or a suggestion. An approved suggestion has both.
        "ALTER TABLE route_review_receipts DROP CONSTRAINT route_review_receipts_pkey,
            ALTER COLUMN version_id DROP NOT NULL,
            ADD COLUMN suggestion_id bigint REFERENCES route_suggestions ON DELETE CASCADE,
            ADD CHECK (num_nonnulls(version_id, suggestion_id) = 1),
            ADD UNIQUE (admin_id, version_id), ADD UNIQUE (admin_id, suggestion_id)",
        "CREATE INDEX route_review_suggestion ON route_review_receipts (suggestion_id) WHERE suggestion_id IS NOT NULL",
        "ALTER TABLE route_review_actions ALTER COLUMN version_id DROP NOT NULL,
            ADD COLUMN suggestion_id bigint REFERENCES route_suggestions ON DELETE CASCADE,
            ADD CHECK (num_nonnulls(version_id, suggestion_id) > 0)",
        "CREATE INDEX route_review_actions_suggestion ON route_review_actions (suggestion_id)
            WHERE suggestion_id IS NOT NULL",
        // What its sender took back is not for the log to show.
        "CREATE OR REPLACE VIEW visible_route_review_actions AS
            SELECT x.action_id, v.title, v.revision, v.snapshot, v.reason, v.terms, v.accepted_at, r.owner_id,
                   v.route_id, v.submitted_by, v.base_revision, x.suggestion_id
              FROM route_review_actions x
              JOIN contributed_route_versions v ON v.id=x.version_id
              JOIN contributed_routes r ON r.id=v.route_id
              JOIN users u ON u.id=r.owner_id
              LEFT JOIN users e ON e.id=v.submitted_by
             WHERE r.deleted_at IS NULL AND NOT r.withdrawn AND NOT r.removed AND u.banned_at IS NULL
               AND e.banned_at IS NULL
            UNION ALL
            SELECT x.action_id, coalesce(s.title, p.title), NULL::bigint, NULL::jsonb, s.reason, s.terms, s.accepted_at,
                   r.owner_id, r.id, s.submitted_by, s.base_revision, s.id
              FROM route_review_actions x
              JOIN route_suggestions s ON s.id=x.suggestion_id AND s.status <> 'withdrawn'
              JOIN public_contributed_routes p ON p.route_id=s.route_id
              JOIN contributed_routes r ON r.id=s.route_id
              JOIN users u ON u.id=r.owner_id
              LEFT JOIN users e ON e.id=s.submitted_by
             WHERE x.version_id IS NULL AND e.banned_at IS NULL",
        // The owner's own suggestion that waits, or else the last one when it was declined. Of another walker's the owner
        // hears once it is published.
        "CREATE OR REPLACE VIEW owner_route_submissions AS
            SELECT r.id, r.owner_id, r.withdrawn, r.removed, r.published_version, r.updated_at,
                   CASE WHEN v.base_revision IS NOT NULL AND v.submitted_by IS DISTINCT FROM r.owner_id
                             AND v.status <> 'accepted' THEN r.published_version ELSE r.latest_version END AS visible_version,
                   own.id AS suggestion
              FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
              LEFT JOIN LATERAL (
                  SELECT s.id, s.status FROM route_suggestions s
                   WHERE s.route_id = r.id AND s.submitted_by = r.owner_id AND s.base_revision >= r.history_from
                     AND r.published_version IS NOT NULL AND s.status <> 'withdrawn'
                   ORDER BY s.status = 'pending' DESC, s.id DESC LIMIT 1
              ) own ON own.status IN ('pending', 'rejected')
             WHERE r.deleted_at IS NULL",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}
