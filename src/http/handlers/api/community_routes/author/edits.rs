//! The approved edits a contributor has explicitly signed under the same public name.

use laravel::db;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde_json::{Value, json};

use super::PAGE;
use crate::support::{community::present_changes, time::iso};

/// A page of edit summaries and the count across all visible history.
pub(crate) struct Edits {
    /// The number of edits, excluding original uploads.
    pub(crate) total: i64,
    /// Public changes, with a link back to the current route.
    pub(crate) edits: Vec<Value>,
}

/// Anchor identity in a live byline. Require both the submitter and the public editor credit,
/// so neither a rename nor reuse of a previous username can connect two different identities.
pub(crate) async fn index(id: Uuid, page: i64) -> laravel::Result<Edits> {
    let offset = (page.max(1) - 1).saturating_mul(PAGE);
    let take = PAGE;
    let rows = db::query!(
        "WITH author AS (
            SELECT r.owner_id, byline.metadata->>'author' AS name
              FROM contributed_routes r JOIN public_contributed_routes byline ON byline.id = r.published_version
             WHERE r.id = {id} AND byline.can_contact
         ), visible AS MATERIALIZED (
            SELECT v.id, p.id AS current_version, coalesce(v.reviewed_at, v.updated_at) AS published_at
              FROM author JOIN contributed_route_versions v ON v.submitted_by = author.owner_id
              JOIN contributed_routes r ON r.id = v.route_id
              JOIN public_contributed_routes p ON p.id = r.published_version
             WHERE v.status = 'accepted' AND v.base_revision IS NOT NULL AND v.metadata->>'editor' = author.name
               AND v.revision BETWEEN r.history_from AND p.revision
         ), stats AS (
            SELECT count(*) AS total FROM visible
         ), page AS (
            SELECT * FROM visible ORDER BY published_at DESC, id DESC LIMIT {take}
             OFFSET (SELECT least({offset}, (total - 1) / {take} * {take}) FROM stats)
         )
         SELECT stats.total, page.published_at,
                jsonb_build_object('id', v.route_id, 'title', current.title, 'revision', v.revision,
                                   'changes', coalesce(v.metadata->>'changes', ''))
           FROM author CROSS JOIN stats LEFT JOIN page ON true
           LEFT JOIN contributed_route_versions v ON v.id = page.id
           LEFT JOIN contributed_route_versions current ON current.id = page.current_version
          ORDER BY page.published_at DESC, page.id DESC"
    )
    .select_as::<(i64, Option<Timestamp>, Value)>()
    .await?;
    // An empty page still has a count, but an unavailable byline does not return a row.
    let total = rows.first().or_abort(404)?.0;
    let mut edits = Vec::with_capacity(rows.len());
    for (_, published_at, mut edit) in rows {
        if let Some(at) = published_at {
            edit["published_at"] = json!(iso(at));
            present_changes(&mut edit);
            edits.push(edit);
        }
    }
    Ok(Edits { total, edits })
}
