//! Routes attributed to the original uploader, reached through a currently public byline.

pub(crate) mod edits;

use laravel::db::{self, FromRow, Json as DbJson};
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde_json::{Value, json};

use super::{drawing, private_json, public_id};
use crate::support::route_catalogue::fold::fold;
use crate::support::time::iso;

/// A cursor names the final public route on the preceding page.
#[laravel::query]
pub struct PageQuery {
    before: Option<String>,
    limit: Option<String>,
}

#[derive(FromRow)]
struct Publication {
    author: String,
    published_at: Timestamp,
    route: DbJson<Value>,
    preview: DbJson<Vec<[f64; 2]>>,
}

/// The latest approved details, ordered by the first approval since any withdrawal. A missing
/// anchor and a cursor outside this author's public list both give the same refusal.
pub async fn index(Params(id): Params<String>, Query(query): Query<PageQuery>) -> laravel::Result<Response> {
    let id = public_id(&id)?;
    let before = query.before.as_deref().map(public_id).transpose()?;
    let limit = match query.limit {
        Some(text) => text
            .parse::<i64>()
            .ok()
            .filter(|n| (1..=PAGE).contains(n))
            .or_abort(422)?,
        None => PAGE,
    } as usize;
    // Include the cursor itself to distinguish a valid final page from a withdrawn route.
    let skip = usize::from(before.is_some());
    let take = (limit + skip + 1) as i64;
    let rows = db::query!(
        "WITH visible AS MATERIALIZED (
            SELECT r.id, p.id AS version, first.published_at
              FROM contributed_routes r JOIN public_contributed_routes p ON p.id = r.published_version
              CROSS JOIN LATERAL (
                  SELECT coalesce(v.reviewed_at, v.updated_at) AS published_at
                    FROM contributed_route_versions v
                   WHERE v.route_id = r.id AND v.status = 'accepted'
                     AND v.revision BETWEEN r.history_from AND p.revision
                   ORDER BY v.revision LIMIT 1
              ) first
             WHERE p.can_contact AND r.owner_id = (
                 SELECT source.owner_id FROM contributed_routes source
                   JOIN public_contributed_routes byline ON byline.id = source.published_version
                  WHERE source.id = {id} AND byline.can_contact
             )
         ), page AS (
            SELECT * FROM visible
             WHERE {before}::uuid IS NULL OR (published_at, id) <= (SELECT published_at, id FROM visible WHERE id = {before})
             ORDER BY published_at DESC, id DESC LIMIT {take}
         )
         SELECT v.metadata->>'author' AS author, page.published_at, v.preview,
                jsonb_build_object('id', page.id, 'title', v.title, 'activity', v.activity,
                    'grade', v.metadata->'grade', 'licence', v.metadata->'licence',
                    'distance_m', v.metadata->'distance_m', 'ascent_m', v.metadata->'ascent_m') AS route
           FROM page JOIN contributed_route_versions v ON v.id = page.version
          ORDER BY page.published_at DESC, page.id DESC"
    )
    .select_as::<Publication>()
    .await?;
    let author = rows.first().or_abort(404)?.author.clone();
    let more = rows.len() > limit + skip;
    let mut routes = Vec::with_capacity(limit);
    for row in rows.into_iter().skip(skip).take(limit) {
        routes.push(publication(row.route.0, row.published_at, &row.preview.0)?);
    }
    Ok(private_json(
        StatusCode::OK,
        json!({"author":author, "routes":routes, "more":more}),
    ))
}

/// Number of results on each page of the public route table.
pub(crate) const PAGE: i64 = 20;

/// Public numbers are for all of this author's named publications, independent of the table filter.
pub(crate) struct Overview {
    /// Resolve the visitor's relationship on the server. Never expose this as a page prop.
    pub(crate) owner_id: i64,
    /// The current username, verified against the byline.
    pub(crate) author: String,
    /// Public avatar only when the author opted in.
    pub(crate) gravatar: Option<Uuid>,
    /// Matching route summaries on the requested page.
    pub(crate) routes: Vec<Value>,
    /// Number of public routes credited to this author.
    pub(crate) total: i64,
    /// Total published distance, rounded once after summing.
    pub(crate) distance_m: i64,
    /// Total known climb, absent if none of the routes has heights.
    pub(crate) ascent_m: Option<i64>,
    /// Number of titles matching the search across every page.
    pub(crate) matched: i64,
}

#[derive(FromRow)]
struct TableRow {
    owner_id: i64,
    author: String,
    gravatar: Option<Uuid>,
    total: i64,
    distance_m: i64,
    ascent_m: Option<i64>,
    matched: i64,
    published_at: Option<Timestamp>,
    route: DbJson<Value>,
    preview: Option<DbJson<Vec<[f64; 2]>>>,
}

/// Resolve a live byline and read a page and its totals from the same snapshot. Sorting never
/// requires loading the drawings of the author's other routes.
pub(crate) async fn overview(
    id: Uuid,
    photo: Option<Uuid>,
    q: &str,
    sort: &str,
    dir: &str,
    page: i64,
) -> laravel::Result<Overview> {
    let text = fold(q);
    let descending = dir != "asc";
    let offset = (page.max(1) - 1).saturating_mul(PAGE);
    let take = PAGE;
    let rows = db::query!(
        "WITH byline AS MATERIALIZED (
            SELECT source.owner_id, p.metadata->>'author' AS author, p.gravatar
              FROM contributed_routes source JOIN public_contributed_routes p ON p.id = source.published_version
             WHERE source.id = {id} AND p.can_contact AND {photo}::uuid IS NULL
            UNION ALL
            SELECT f.owner_id, u.username, NULL::uuid
              FROM published_route_photos v JOIN route_photos f ON f.id=v.id
              JOIN users u ON u.id=f.owner_id AND u.username=f.photographer
             WHERE v.id={photo} AND v.subject={id}
         ), visible AS MATERIALIZED (
            SELECT r.id, p.id AS version, p.folded, p.activity,
                   (p.metadata->>'distance_m')::float8 AS distance,
                   (p.metadata->>'ascent_m')::float8 AS ascent,
                   array_position(ARRAY['easy','medium','demanding','expert'], p.metadata->>'grade') AS grade,
                   first.published_at, strpos(p.folded, {text}) > 0 AS matches
              FROM contributed_routes r JOIN public_contributed_routes p ON p.id = r.published_version
              CROSS JOIN LATERAL (
                  SELECT coalesce(v.reviewed_at, v.updated_at) AS published_at
                    FROM contributed_route_versions v
                   WHERE v.route_id = r.id AND v.status = 'accepted'
                     AND v.revision BETWEEN r.history_from AND p.revision
                   ORDER BY v.revision LIMIT 1
              ) first
             WHERE p.can_contact AND r.owner_id = (SELECT owner_id FROM byline)
         ), stats AS (
            SELECT count(*) AS total, coalesce(sum(distance)::bigint,0) AS distance_m, sum(ascent)::bigint AS ascent_m,
                   count(*) FILTER (WHERE matches) AS matched
              FROM visible
         ), matches AS (
            SELECT id, version, published_at,
                   CASE {sort} WHEN 'title' THEN folded WHEN 'activity' THEN activity END AS label,
                   CASE {sort} WHEN 'distance' THEN distance WHEN 'ascent' THEN ascent WHEN 'grade' THEN grade
                               WHEN 'date' THEN extract(epoch FROM published_at) END AS value
              FROM visible WHERE matches
         ), page AS (
            SELECT id, version, published_at, row_number() OVER (
                ORDER BY CASE WHEN {descending} THEN label END DESC,
                         CASE WHEN NOT {descending} THEN label END,
                         CASE WHEN {descending} THEN -value ELSE value END NULLS LAST, id DESC
            ) AS position FROM matches ORDER BY position LIMIT {take}
              OFFSET (SELECT least({offset}, (matched - 1) / {take} * {take}) FROM stats)
         )
         SELECT byline.*, stats.*, page.published_at, v.preview,
                jsonb_build_object('id', page.id, 'title', v.title, 'activity', v.activity,
                    'grade', v.metadata->'grade', 'licence', v.metadata->'licence',
                    'distance_m', v.metadata->'distance_m', 'ascent_m', v.metadata->'ascent_m') AS route
           FROM byline CROSS JOIN stats LEFT JOIN page ON true
           LEFT JOIN contributed_route_versions v ON v.id = page.version
          ORDER BY page.position"
    )
    .select_as::<TableRow>()
    .await?;
    let stats = rows.first().or_abort(404)?;
    let mut overview = Overview {
        owner_id: stats.owner_id,
        author: stats.author.clone(),
        gravatar: stats.gravatar,
        total: stats.total,
        matched: stats.matched,
        distance_m: stats.distance_m,
        ascent_m: stats.ascent_m,
        routes: Vec::with_capacity(rows.len()),
    };
    for row in rows {
        if let (Some(stamp), Some(preview)) = (row.published_at, row.preview) {
            overview.routes.push(publication(row.route.0, stamp, &preview.0)?);
        }
    }
    Ok(overview)
}

/// Identical route summaries in the map dialog and in the full table.
fn publication(mut route: Value, stamp: Timestamp, preview: &[[f64; 2]]) -> laravel::Result<Value> {
    route["published_at"] = json!(iso(stamp));
    route["drawing"] = serde_json::from_str(drawing(preview).as_deref().unwrap_or("[]"))?;
    Ok(route)
}
