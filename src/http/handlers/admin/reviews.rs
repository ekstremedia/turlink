//! Review the separate copies people sent, never their source trips. The list is small and paged.
//! The full line and notes go only to the open review and stay out of Inertia history.

use std::collections::{BTreeMap, BTreeSet};

use laravel::config::Section;
use laravel::db;
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::civil::Date;
use serde::Serialize;
use serde_json::{Value, json};

use crate::community_mail;
use crate::config::tiles::Tiles;
use crate::http::handlers::api::community_routes::in_review;
use crate::http::handlers::api::contributed_routes::suggestions;
use crate::models::{Action, AdminAction, User};
use crate::support::{
    Locale, community,
    route_catalogue::{SOURCE, preview, publish, selection},
    route_changes::{As, Stand, Take, take_all},
    route_suggestions::{self, Read},
    time::iso,
};

/// The queue's page. Its forms post under `/admin/reviews` (`routes::admin`).
pub const PATH: &str = "/admin/turforslag";

/// The queue and the action log open the same comparison of submitted versions.
pub(super) const SNAPSHOT_PREFIXES: &[&str] = &[
    "admin.reviews.",
    "map.profile.",
    "trip.story.",
    "community.editor.activity",
    "community.editor.grade",
    "community.editor.finish",
    "community.editor.amend_",
    "community.editor.months",
    "community.editor.access",
    "community.editor.suitable.",
    "community.editor.preview",
    "community.editor.places",
    "community.editor.title",
    "community.editor.description",
    "community.editor.date",
    "community.editor.time",
];

/// Independent of email delivery. Only current submissions that can still be reviewed count.
pub async fn pending() -> laravel::Result<i64> {
    let publication = publish::photo_publication().await?;
    Ok(db::query!(
        "SELECT (SELECT count(*) FROM contributed_route_versions v
                   JOIN contributed_routes r ON r.latest_version = v.id
                   LEFT JOIN users u ON u.id = r.owner_id
                   LEFT JOIN users e ON e.id = v.submitted_by
                  WHERE v.status = 'pending' AND e.banned_at IS NULL
                    AND (r.owner_id IS NOT NULL OR r.published_version IS NOT NULL)
                    AND (v.base_revision IS NULL OR v.submitted_by IS NOT NULL) AND NOT r.removed AND NOT r.withdrawn
                    AND r.deleted_at IS NULL AND u.banned_at IS NULL)
              + (SELECT count(*) FROM route_suggestions s JOIN users e ON e.id = s.submitted_by
                   JOIN public_contributed_routes p ON p.route_id = s.route_id
                  WHERE s.status = 'pending' AND e.banned_at IS NULL)
              + (SELECT count(*) FROM reviewable_photos({publication}))
              + (SELECT count(*) FROM route_reports p JOIN users u ON u.id = p.owner_id
                  WHERE p.status = 'pending' AND u.banned_at IS NULL)"
    )
    .scalar::<i64>()
    .await?
    .unwrap_or_default())
}

/// Ordering and filters for the shared review queue.
#[laravel::query]
pub struct Listing {
    route: Option<String>,
    q: Option<String>,
    status: Option<String>,
    sort: Option<String>,
    dir: Option<String>,
    page: Option<u64>,
}

/// A row of the current page. Reports and photos have a page-local negative table key and their own stable UUID.
#[derive(Serialize, db::FromRow)]
struct Row {
    id: i64,
    report: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    photo: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    place_kind: Option<String>,
    /// What the sender says the photo shows. The decision sends it back, so that nobody publishes words they never saw.
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    /// A reviewer must open this version to read the descriptions that would be published with it.
    #[serde(skip_serializing_if = "Option::is_none")]
    has_photo_texts: Option<bool>,
    route_id: Uuid,
    title: String,
    username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile: Option<String>,
    status: String,
    revision: Option<i64>,
    created_at: laravel::time::Timestamp,
    reviewed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    approved_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    approved_at: Option<laravel::time::Timestamp>,
    /// How many published reports leave the route if this version of it is approved, for it has another line.
    #[serde(skip_serializing_if = "Option::is_none")]
    reports_lost: Option<i64>,
    /// This row is a suggestion for a published route. Its `id` is one of `route_suggestions`.
    #[serde(skip_serializing_if = "Option::is_none")]
    suggestion: Option<bool>,
    /// How each change of a waiting suggestion stands, in order. What they are about is read when it is opened.
    #[serde(skip_serializing_if = "Option::is_none")]
    stands: Option<laravel::db::Json<Vec<String>>>,
    #[serde(skip)]
    total: i64,
}

/// Rank all review items together. Use version IDs and photo UUIDs for decisions, never the page-local row numbers.
pub async fn index(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    Query(listing): Query<Listing>,
    request: Request,
    tiles: Section<Tiles>,
) -> laravel::Result<Page> {
    super::title(locale, "admin.reviews.title");
    // The query extractor drops empty values. An empty route link must not fall back to the whole queue.
    let linked = listing.route.is_some()
        || request.uri().query().is_some_and(|query| {
            query
                .split('&')
                .any(|pair| pair == "route" || pair.starts_with("route="))
        });
    let route = listing.route.as_deref().and_then(|s| Uuid::parse_str(s).ok());
    let q = listing
        .q
        .filter(|_| !linked)
        .unwrap_or_default()
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(100)
        .collect::<String>();
    // Literal user input for PostgreSQL's trigram indexes, including '%' and '_'.
    let pattern = format!("%{}%", q.replace('!', "!!").replace('%', "!%").replace('_', "!_"));
    let status = match listing.status.as_deref() {
        _ if linked => "accepted",
        Some(known @ ("all" | "accepted" | "rejected")) => known,
        Some("resolved") => "resolved",
        Some("removed") => "removed",
        _ => "pending",
    };
    // A link opens what is published of its route or, for a new one, what was sent in, whatever became of it.
    // A published version stays public during review of a newer draft, even if that draft is rejected.
    let published = status == "accepted";
    let sort = listing
        .sort
        .as_deref()
        .filter(|name| matches!(*name, "title" | "username" | "status"))
        .unwrap_or("created_at");
    let desc = listing.dir.as_deref() == Some("desc");
    let dir = if desc { "desc" } else { "asc" };
    let admin_id = admin.id as i64;
    let limit = super::PER_PAGE as i64;
    let asked = listing.page.unwrap_or(1).clamp(1, i32::MAX as u64) as i64;
    let today = super::calendar::today()?.to_string();
    let publication = publish::photo_publication().await?;
    // One round trip, including the total and the last page when the last item on this one was decided.
    // Only the final page resolves approving usernames, by primary key, and compares the lines of a route that has
    // published reports. No geometry or JSON enters the sort.
    let mut rows = db::query!(
        "WITH items AS (
            SELECT v.id, NULL::uuid AS report, NULL::uuid AS photo, r.id AS route_id, v.title, CASE WHEN u.banned_at IS NULL THEN u.username END AS username,
                   CASE WHEN r.removed THEN 'removed' ELSE v.status END AS status, v.revision, v.created_at,
                   v.reviewed_by, v.reviewed_at, u.id AS sender_id, NULL::boolean AS suggestion
              FROM contributed_routes r JOIN contributed_route_versions v
                ON v.id = CASE WHEN {linked} THEN coalesce(r.published_version, r.latest_version)
                               WHEN {published} THEN r.published_version ELSE r.latest_version END
              LEFT JOIN users uploader ON uploader.id = r.owner_id
              LEFT JOIN users u ON u.id = CASE WHEN v.base_revision IS NULL THEN r.owner_id ELSE v.submitted_by END
             WHERE NOT r.withdrawn AND r.deleted_at IS NULL AND uploader.banned_at IS NULL
               AND (v.status = 'accepted' OR (u.banned_at IS NULL AND (v.base_revision IS NULL OR u.id IS NOT NULL)))
               AND (NOT {linked} OR r.id = {route})
               AND (r.owner_id IS NOT NULL OR r.published_version IS NOT NULL)
               AND ({status} = 'all' OR ({status} = 'removed' AND r.removed)
                    OR (NOT r.removed AND ({linked} OR v.status = {status})))
               AND ({q} = '' OR v.title ILIKE {pattern} ESCAPE '!' OR u.username ILIKE {pattern} ESCAPE '!'
                    OR r.id::text = {q})
            UNION ALL
            SELECT s.id, NULL, NULL, s.route_id, coalesce(s.title, p.title), u.username, s.status, p.revision + 1, s.created_at,
                   s.reviewed_by, s.reviewed_at, u.id, true
              FROM route_suggestions s JOIN public_contributed_routes p ON p.route_id = s.route_id
              JOIN users u ON u.id = s.submitted_by
             WHERE NOT {linked} AND u.banned_at IS NULL
               AND s.status IN ('pending', 'rejected') AND ({status} = 'all' OR s.status = {status})
               AND ({q} = '' OR s.title ILIKE {pattern} ESCAPE '!' OR p.title ILIKE {pattern} ESCAPE '!'
                    OR u.username ILIKE {pattern} ESCAPE '!' OR s.route_id::text = {q})
            UNION ALL
            SELECT NULL, p.id, NULL, p.route_id, p.category, u.username, p.status, NULL, p.created_at, NULL, NULL, u.id, NULL
              FROM route_reports p JOIN users u ON u.id = p.owner_id
             WHERE NOT {linked} AND u.banned_at IS NULL AND ({status} = 'all' OR p.status = {status})
               AND ({q} = '' OR p.message ILIKE {pattern} ESCAPE '!' OR u.username ILIKE {pattern} ESCAPE '!'
                    OR p.category ILIKE {pattern} ESCAPE '!' OR p.route_id::text = {q})
            UNION ALL
            SELECT NULL, NULL, p.id, p.subject, coalesce(r.title, ''), u.username, 'pending', NULL, p.created_at, NULL, NULL, u.id, NULL
              FROM reviewable_photos({publication}) p JOIN users u ON u.id = p.owner_id
              LEFT JOIN public_contributed_routes r ON r.route_id = p.subject
             WHERE NOT {linked} AND {status} IN ('pending', 'all')
               AND ({q} = '' OR r.title ILIKE {pattern} ESCAPE '!' OR u.username ILIKE {pattern} ESCAPE '!'
                    OR p.subject::text = {q})
        ), ranked AS (
            SELECT *, count(*) OVER () AS total, row_number() OVER (ORDER BY
                CASE WHEN NOT {desc} AND {sort} = 'created_at' THEN created_at END ASC,
                CASE WHEN {desc} AND {sort} = 'created_at' THEN created_at END DESC,
                CASE WHEN NOT {desc} THEN CASE {sort} WHEN 'title' THEN lower(title)
                    WHEN 'username' THEN username WHEN 'status' THEN status END END ASC,
                CASE WHEN {desc} THEN CASE {sort} WHEN 'title' THEN lower(title)
                    WHEN 'username' THEN username WHEN 'status' THEN status END END DESC,
                id, report, photo) AS pos FROM items
        )
        SELECT coalesce(i.id, -pos) AS id, report, photo, route_id, title, username, status, revision, i.created_at, total, suggestion,
               NULL::jsonb AS stands,
               (SELECT f.place_kind FROM route_photos f WHERE f.id=i.photo) AS place_kind,
               (SELECT f.description FROM route_photos f WHERE f.id=i.photo) AS description,
               CASE WHEN i.status = 'pending' AND i.id IS NOT NULL AND EXISTS (
                   SELECT FROM route_photos p WHERE p.edition = i.id AND p.review IS NULL AND p.description IS NOT NULL
               ) THEN true END AS has_photo_texts,
               CASE WHEN i.username IS NOT NULL THEN coalesce(
                   photo_sender_profile(i.sender_id,i.username,{publication}),
                   '/admin/brukere/' || i.sender_id
               ) END AS profile,
               CASE WHEN i.status = 'accepted'
                    THEN (SELECT username FROM users WHERE id = i.reviewed_by) END AS approved_by,
               CASE WHEN i.status = 'accepted' THEN i.reviewed_at END AS approved_at,
               CASE WHEN i.status = 'pending' AND i.id IS NOT NULL THEN (
                   SELECT nullif(count(*), 0) FROM route_reports p JOIN users u ON u.id = p.owner_id
                    WHERE p.route_id = i.route_id AND p.status = 'accepted' AND NOT p.private AND p.category <> 'privacy'
                      AND u.banned_at IS NULL AND (p.expires_on IS NULL OR p.expires_on >= {today}::date)
                      AND p.line = (SELECT reported_line('community:' || r.published_version)
                                      FROM contributed_routes r WHERE r.id = i.route_id)
                      AND CASE WHEN i.suggestion THEN (SELECT s.outline @> '[{{\"line\":{{}}}}]' FROM route_suggestions s WHERE s.id = i.id)
                               ELSE p.line <> (SELECT reported_line('community:' || i.id)) END) END AS reports_lost,
               EXISTS(SELECT 1 FROM route_review_receipts
                       WHERE admin_id = {admin_id} AND (version_id = i.id OR suggestion_id = i.id) AND reviewed) AS reviewed
          FROM ranked i WHERE (pos - 1) / {limit} = least({asked} - 1, (total - 1) / {limit}) ORDER BY pos"
    )
    .select_as::<Row>()
    .await?;
    let waiting: Vec<_> = rows
        .iter()
        .filter(|row| row.suggestion.is_some() && row.status == "pending")
        .map(|row| row.id)
        .collect();
    if !waiting.is_empty() {
        for held in route_suggestions::read(&waiting, Read::Outline).await? {
            if let Some(row) = rows.iter_mut().find(|row| row.id == held.id) {
                let words = held
                    .stands
                    .iter()
                    .map(|stand| route_suggestions::word(stand).to_owned());
                row.stands = Some(db::Json(words.collect()));
            }
        }
    }
    let total = rows.first().map_or(0, |r| r.total as u64);
    let (page, pages) = super::page_within(total, listing.page);
    let address = request
        .uri()
        .query()
        .map_or_else(|| PATH.to_owned(), |query| format!("{PATH}?{query}"));
    let mut prefixes = vec![
        "admin.nav.",
        "admin.table.",
        "nav.",
        "common.",
        "community.photos.photo",
        "community.photos.relief",
        "community.photos.distance",
        "community.photos.place_map",
    ];
    prefixes.extend_from_slice(SNAPSHOT_PREFIXES);
    Ok(inertia::render(
        "admin/Reviews",
        props! {
            messages => locale.messages(&prefixes),
            languages => Locale::switcher(&address),
            tilesUrl => tiles.url.as_str(),
            rows, total, page, pages,
            reviewViewer => admin_id,
            if linked {
                linkedRoute => true,
            }
            filters => json!({ "status":status, "q":q, "sort":sort, "dir":dir }),
        },
    ))
}

/// Fetch one queue item or a submitted version from a log entry only when opened.
#[laravel::input]
#[validate(authenticated)]
pub struct Inspect {
    version: Option<i64>,
    photo: Option<String>,
    report: Option<String>,
    action: Option<i64>,
    published: Option<i64>,
}

/// Validation of a public-facing UUID supplied by the panel.
fn parse_id(id: &str) -> laravel::Result<Uuid> {
    id.parse().ok().or_abort(422)
}

async fn photo_location(id: Uuid, publication: Option<i64>) -> laravel::Result<Value> {
    let (mut point, subject, target) = db::query!(
        "SELECT jsonb_build_object('lon',p.lon,'lat',p.lat,'title',r.title,'revision',r.id::text,
                     'place',CASE WHEN p.place_kind IS NOT NULL THEN
                         (SELECT place->>'name' FROM jsonb_array_elements(r.metadata->'places') place
                          WHERE place->>'kind'=p.place_kind AND (place->>'lon')::float8=p.lon AND (place->>'lat')::float8=p.lat LIMIT 1) END,
                     'lines',ST_AsGeoJSON(ST_Multi(ST_Force2D(r.geom)), 6)::jsonb->'coordinates'),p.subject,p.target
             FROM reviewable_photos({publication}) v JOIN route_photos p ON p.id=v.id
             LEFT JOIN public_contributed_routes r ON p.target='community' AND r.route_id=p.subject WHERE v.id={id}"
    )
    .select_one_as::<(Value, Uuid, String)>()
    .await?
    .or_abort(404)?;
    if target != "community" {
        let active = publish::active(laravel::now().timestamp()).await?.or_abort(409)?;
        laravel::abort_if(Some(active.sequence) != publication, 409)?;
        let selected = selection::find(&active, subject).await?.or_abort(404)?;
        let route = preview::preview(&active, subject, selected, None)
            .await?
            .or_abort(404)?;
        point["revision"] = json!(active.sequence.to_string());
        point["lines"] = json!(route.picture.lines);
        point["title"] = json!(route.result.summary.name);
    }

    Ok(point)
}

// Only accept a distance. Derive the public pin from the same segmented route as the preview.
async fn corrected_pin(id: Uuid, metres: f64, revision: &str, publication: Option<i64>) -> laravel::Result<(f64, f64)> {
    let mut location = photo_location(id, publication).await?;
    laravel::abort_if(location["revision"] != revision, 409)?;
    let lines: Vec<Vec<[f64; 2]>> = serde_json::from_value(location["lines"].take()).ok().or_abort(409)?;
    let guide = community::photo_guide(&lines).or_abort(409)?;
    laravel::abort_if(
        !metres.is_finite() || metres < 0.0 || metres > guide.length_m() + 0.001,
        422,
    )?;
    Ok(guide.place(metres))
}

/// Details are a JSON response, never a page prop, URL parameter with private text or flash.
/// Opening the preview alone does not mark the route as reviewed.
pub async fn details(
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<Inspect>,
) -> laravel::Result<Json<Value>> {
    if let Some(photo) = form.photo {
        laravel::abort_if(
            form.version.is_some() || form.report.is_some() || form.action.is_some() || form.published.is_some(),
            422,
        )?;
        let id = parse_id(&photo)?;
        return Ok(Json(photo_location(id, publish::photo_publication().await?).await?));
    }
    let admin = user.id as i64;
    let detail = match (form.version, form.report, form.action, form.published) {
        (None, None, None, Some(version)) => {
            let (mut body, current_owner) = db::query!(
                "SELECT jsonb_build_object('route', v.snapshot, 'owner', r.owner_id, 'previous', previous.snapshot, 'reason', NULL,
                          'submitter', v.submitted_by, 'base_revision', v.base_revision,
                          'published', v.id, 'hasNewer', r.latest_version <> v.id OR EXISTS (
                              SELECT FROM route_suggestions s JOIN users e ON e.id = s.submitted_by
                               WHERE s.route_id = r.id AND s.status = 'pending' AND e.banned_at IS NULL), 'terms', v.terms,
                          'agreed', v.accepted_at AT TIME ZONE 'UTC',
                          'reviewed_at', v.reviewed_at AT TIME ZONE 'UTC'),
                        coalesce(r.owner_id = {admin}, false)
                   FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.published_version
                   LEFT JOIN users u ON u.id = r.owner_id
                   LEFT JOIN contributed_route_versions previous ON previous.route_id = r.id
                        AND previous.revision = v.base_revision AND previous.status = 'accepted'
                  WHERE v.id = {version} AND v.status = 'accepted' AND NOT r.withdrawn AND NOT r.removed
                    AND r.deleted_at IS NULL AND u.banned_at IS NULL"
            )
            .select_one_as::<(Value, bool)>()
            .await?
            .or_abort(409)?;
            body["adminId"] = json!(admin);
            body["canEdit"] =
                json!(current_owner && laravel::feature::active(crate::features::contributed_routes_open).await?);
            Some(body)
        }
        // Inspecting history must neither create a review receipt nor show a subsequent decision's reason.
        (None, None, Some(id), None) => {
            let (body, suggestion) = db::query!(
                "SELECT jsonb_build_object('route', v.snapshot, 'owner', v.owner_id, 'previous', previous.snapshot,
                          'submitter', v.submitted_by, 'base_revision', v.base_revision,
                          'reason', CASE WHEN a.action = 'reject_route' THEN v.reason END,
                          'terms', v.terms, 'agreed', v.accepted_at AT TIME ZONE 'UTC'),
                        CASE WHEN v.snapshot IS NULL THEN v.suggestion_id END
                   FROM visible_route_review_actions v JOIN admin_actions a ON a.id = v.action_id
                   LEFT JOIN contributed_route_versions previous ON previous.route_id = v.route_id
                        AND previous.revision = v.base_revision AND previous.status = 'accepted'
                  WHERE v.action_id = {id}"
            )
            .select_one_as::<(Value, Option<i64>)>()
            .await?
            .or_abort(409)?;
            Some(match suggestion {
                Some(suggestion) => logged(body, suggestion).await?,
                None => body,
            })
        }
        (Some(id), None, None, None) => {
            let version = db::query!(
                "WITH candidate AS (
                SELECT v.id, v.status, jsonb_build_object('route', v.snapshot, 'reason', v.reason, 'owner', r.owner_id,
                       'terms', v.terms, 'agreed', v.accepted_at AT TIME ZONE 'UTC',
                       'reviewed_at', v.reviewed_at AT TIME ZONE 'UTC',
                       'submitter', v.submitted_by, 'base_revision', v.base_revision,
                       'published', r.published_version, 'previous', previous.snapshot,
                       'photo_texts', (SELECT jsonb_agg(p.description ORDER BY p.created_at, p.id) FROM route_photos p
                                        WHERE p.edition = v.id AND p.review IS NULL AND p.description IS NOT NULL)) AS detail
               FROM contributed_route_versions v JOIN contributed_routes r ON r.latest_version = v.id
               LEFT JOIN users u ON u.id = r.owner_id
               LEFT JOIN users e ON e.id = v.submitted_by
               LEFT JOIN contributed_route_versions previous ON previous.route_id = r.id AND previous.status = 'accepted'
                AND CASE WHEN v.base_revision IS NULL THEN previous.id = r.published_version AND previous.id <> v.id
                         ELSE previous.revision = v.base_revision END
              WHERE v.id = {id} AND r.deleted_at IS NULL AND NOT r.withdrawn AND u.banned_at IS NULL
                AND (v.status = 'accepted' OR (e.banned_at IS NULL AND (v.base_revision IS NULL OR e.id IS NOT NULL)))
                FOR SHARE OF r, v
             ), opened AS (
                INSERT INTO route_review_receipts(admin_id, version_id)
                SELECT {admin}, id FROM candidate WHERE status = 'pending'
                ON CONFLICT DO NOTHING
             )
             SELECT detail FROM candidate"
            )
            .scalar::<Value>()
            .await?;
            match version {
                Some(version) => Some(version),
                None => suggested(admin, id).await?,
            }
        }
        (None, Some(id), None, None) => Some(report(parse_id(&id)?).await?),
        _ => laravel::abort!(422),
    };
    let mut detail = detail.or_abort(409)?;
    for key in ["route", "previous"] {
        if let Some(route) = detail.get_mut(key) {
            community::present_changes(route);
        }
    }
    Ok(Json(detail))
}

/// A suggestion as the route it would give beside the one that is published, also where the two collide. `changes` and
/// `stands` say what was sent and how it stands now, in the same order.
async fn suggested(admin: i64, id: i64) -> laravel::Result<Option<Value>> {
    let Some(held) = route_suggestions::find(id, Read::Whole).await? else {
        return Ok(None);
    };
    if !matches!(held.status.as_str(), "pending" | "rejected") {
        return Ok(None);
    }
    db::query!(
        "INSERT INTO route_review_receipts(admin_id, suggestion_id)
         SELECT {admin}, id FROM route_suggestions WHERE id = {id} AND status = 'pending' ON CONFLICT DO NOTHING"
    )
    .statement()
    .await?;
    Ok(Some(json!({
        "route": held.as_suggested()?, "previous": held.now, "reason": held.reason, "owner": held.owner,
        "submitter": held.sender, "terms": held.terms, "agreed": iso(held.accepted_at),
        "reviewed_at": held.reviewed_at.map(iso), "base_revision": held.revision, "published": held.version,
        "photo_texts": null, "suggestion": held.id, "made_from": held.base_revision,
        "changes": held.outline, "stands": held.stands,
    })))
}

/// A log entry about a suggestion shows what was suggested, beside the revision it was made from. What was published since
/// has nothing to do with that decision.
async fn logged(mut body: Value, id: i64) -> laravel::Result<Value> {
    let held = route_suggestions::find(id, Read::Whole).await?.or_abort(409)?;
    let held = held.on_base().await?;
    body["route"] = held.as_suggested()?;
    body["base_revision"] = json!(held.revision);
    body["changes"] = json!(held.outline);
    body["previous"] = held.now;
    Ok(body)
}

/// What somebody reported. While it waits or is published, `line` says that the route no longer has the line it was
/// made for, and so does not show the report: the version of a walker's route that was `seen` and the one that is `shown`,
/// or that the route is `gone`.
async fn report(id: Uuid) -> laravel::Result<Value> {
    let (mut body, line, route_id, reported, open) = db::query!(
        "SELECT jsonb_build_object('report', jsonb_build_object('message', p.message,
                  'private', p.private OR p.category='privacy',
                  'photo_ids', coalesce((SELECT jsonb_agg(file_id ORDER BY position) FROM route_report_photos
                                          WHERE report_id=p.id), '[]'::jsonb),
                  'observed_on', p.observed_on, 'lon', p.lon, 'lat', p.lat, 'expires_on', p.expires_on),
                  'owner', p.owner_id, 'reason', p.reason, 'reviewed_at', p.reviewed_at AT TIME ZONE 'UTC'),
                jsonb_build_object(
                  'seen', (SELECT revision FROM contributed_route_versions v
                            WHERE v.route_id = p.route_id AND 'community:' || v.id = p.target),
                  'shown', (SELECT revision FROM public_contributed_routes v WHERE v.route_id = p.route_id)),
                p.route_id, p.line, p.status IN ('pending', 'accepted')
           FROM route_reports p JOIN users u ON u.id = p.owner_id WHERE p.id = {id} AND u.banned_at IS NULL"
    )
    .select_one_as::<(Value, Value, Uuid, String, bool)>()
    .await?
    .or_abort(409)?;
    if open {
        let gone = match community::has_line(route_id, &reported).await {
            Ok(true) => return Ok(body),
            Ok(false) => false,
            Err(error) if error.status().as_u16() == 404 => true,
            Err(error) => return Err(error),
        };
        body["line"] = line;
        body["line"]["gone"] = json!(gone);
    }
    Ok(body)
}

/// Approve a selection from the queue or act on an individually inspected version.
#[laravel::input]
#[validate(authenticated)]
pub struct Decision {
    #[validate(
        bail,
        max_items(25).message("api.error.out_of_range"),
        each(min_value(1).message("api.error.invalid")).invalid("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    ids: Vec<i64>,
    photos: Option<Vec<String>>,
    // What each of the photos was said to show when it was picked, in the same order. Nothing for one without words.
    descriptions: Option<Vec<Option<String>>>,
    // Which public version was shown, when a route is taken down or a suggestion for it is approved.
    published: Option<i64>,
    // Which changes of the one suggestion to make, and how. Without it, all of them.
    take: Option<Vec<Answer>>,
    #[validate(required.message("api.error.required"))]
    action: String,
    #[validate(
        max_length(1000).message("api.error.out_of_range"),
        regex(r"\A(?:[^\p{Cc}]|[\r\n\t])*\z").message("api.error.invalid")
    )]
    reason: Option<String>,
}

/// An administrator's answer to one change of a suggestion, by its number in `changes`.
#[laravel::input]
#[validate(authenticated)]
pub struct Answer {
    #[validate(min_value(0).message("api.error.invalid"), invalid = "api.error.invalid")]
    change: i64,
    /// `theirs`, or `both` to keep what others changed about the same place.
    #[serde(rename = "as")]
    #[validate(required.message("api.error.required"))]
    how: String,
}

impl Answer {
    fn read(&self) -> laravel::Result<Take> {
        let how = match self.how.as_str() {
            "theirs" => As::Theirs,
            "both" => As::Both,
            _ => laravel::abort!(422),
        };
        let change = usize::try_from(self.change).ok().or_abort(422)?;
        Ok(Take { change, how })
    }
}

/// What the administrator decided about one thing.
#[derive(Clone, Copy)]
struct Verdict<'a> {
    admin: i64,
    action: Action,
    reason: Option<&'a str>,
    published: Option<i64>,
    take: Option<&'a [Take]>,
    from_queue: bool,
}

#[derive(db::FromRow)]
struct Locked {
    route: Uuid,
    owner_id: Option<i64>,
    submitter: Option<i64>,
    current_base: bool,
    status: String,
    published_version: Option<i64>,
    latest_version: i64,
}

/// Lock in a stable order. One stale item rolls the whole selection back.
pub async fn decide(
    Authenticated(admin): Authenticated<User>,
    Valid(form): Valid<Decision>,
) -> laravel::Result<Json<Value>> {
    let photos = form.photos.unwrap_or_default();
    laravel::abort_if(form.ids.len() + photos.len() > 25, 422)?;
    let seen = form.descriptions.unwrap_or_else(|| vec![None; photos.len()]);
    laravel::abort_if(seen.len() != photos.len(), 422)?;
    let photos = photos
        .iter()
        .zip(seen)
        .map(|(id, text)| Ok((parse_id(id)?, text.unwrap_or_default())))
        .collect::<laravel::Result<BTreeMap<_, _>>>()?;
    let ids: BTreeSet<_> = form.ids.into_iter().collect();
    let count = ids.len() + photos.len();
    laravel::abort_if(count == 0, 422)?;
    let reason = form.reason.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let from_queue = form.action == "approve_selected";
    let decline = form.action == "reject_selected" && ids.is_empty();
    laravel::abort_if(!photos.is_empty() && !from_queue && !decline, 422)?;
    let action = match form.action.as_str() {
        "reject_selected" if decline && reason.is_some() && form.published.is_none() => Action::RejectPhoto,
        "approve" if !ids.is_empty() => Action::ApproveRoute,
        "approve_selected" if reason.is_none() && form.published.is_none() => Action::ApproveRoute,
        "review" if ids.len() == 1 => Action::ReviewRoute,
        "reject" if ids.len() == 1 && reason.is_some() => Action::RejectRoute,
        "remove" if ids.len() == 1 && reason.is_some() => Action::RemoveRoute,
        _ => laravel::abort!(422),
    };
    let take = form
        .take
        .map(|answers| answers.iter().map(Answer::read).collect::<laravel::Result<Vec<_>>>())
        .transpose()?;
    // The numbers mean something only beside what the page showed of one suggestion.
    laravel::abort_if(
        take.is_some() && (form.action != "approve" || ids.len() != 1 || form.published.is_none()),
        422,
    )?;
    let verdict = Verdict {
        admin: admin.id as i64,
        action,
        reason,
        published: form.published,
        take: take.as_deref(),
        from_queue,
    };
    db::transaction(async |_| {
        let suggestions = lock_routes(verdict.admin, &ids).await?;
        // Both kinds take their numbers from one sequence, so this is the order they came in.
        for &id in &ids {
            if suggestions.contains(&id) {
                decide_suggestion(id, verdict).await?;
            } else {
                laravel::abort_if(verdict.take.is_some(), 422)?;
                decide_version(id, verdict).await?;
            }
        }
        if !photos.is_empty() {
            let publication = lock_catalogue().await?;
            decide_photos(admin.id, &photos, !decline, reason, publication).await?;
        }
        Ok(())
    })
    .await?;
    Ok(Json(json!({ "count": count })))
}

/// Lock the routes of everything chosen by the routes' ids, so that two administrators with overlapping selections never
/// wait for each other. Before them the accounts that a new revision refers to, as when one is deleted. Answers which of
/// the numbers are suggestions.
async fn lock_routes(admin: i64, ids: &BTreeSet<i64>) -> laravel::Result<BTreeSet<i64>> {
    let chosen = json!(ids);
    db::query!(
        "SELECT id FROM users WHERE id = ANY(ARRAY(
             SELECT {admin}::bigint UNION SELECT submitted_by FROM route_suggestions
              WHERE id = ANY(ARRAY(SELECT value::bigint FROM jsonb_array_elements_text({chosen}::jsonb)))))
          ORDER BY id FOR KEY SHARE"
    )
    .select_as::<i64>()
    .await?;
    db::query!(
        "WITH chosen AS (SELECT ARRAY(SELECT value::bigint FROM jsonb_array_elements_text({chosen}::jsonb)) AS ids)
         SELECT id FROM contributed_routes WHERE id = ANY(ARRAY(
             SELECT route_id FROM contributed_route_versions WHERE id = ANY((SELECT ids FROM chosen)::bigint[])
             UNION SELECT route_id FROM route_suggestions WHERE id = ANY((SELECT ids FROM chosen)::bigint[])))
          ORDER BY id FOR UPDATE"
    )
    .select_as::<Uuid>()
    .await?;
    let suggestions = db::query!(
        "SELECT id FROM route_suggestions
          WHERE id = ANY(ARRAY(SELECT value::bigint FROM jsonb_array_elements_text({chosen}::jsonb))) ORDER BY id FOR UPDATE"
    )
    .select_as::<i64>()
    .await?;
    Ok(suggestions.into_iter().collect())
}

/// Opening an item creates the receipt. Older clients can mark it as read separately, so log a review just once, in the
/// same transaction as the decision. Exactly one of the two numbers is given.
async fn mark_reviewed(
    admin: i64,
    version: Option<i64>,
    suggestion: Option<i64>,
    sender: Option<u64>,
) -> laravel::Result<()> {
    let marked = db::query!(
        "WITH marked AS (
            UPDATE route_review_receipts SET reviewed = true, updated_at = now()
             WHERE admin_id = {admin} AND (version_id = {version} OR suggestion_id = {suggestion}) AND NOT reviewed
            RETURNING admin_id
         )
         SELECT EXISTS(SELECT 1 FROM marked) FROM route_review_receipts
          WHERE admin_id = {admin} AND (version_id = {version} OR suggestion_id = {suggestion})"
    )
    .scalar::<bool>()
    .await?
    .or_abort(409)?;
    if marked {
        AdminAction::record_route(admin as u64, Action::ReviewRoute, sender, version, suggestion).await?;
    }
    Ok(())
}

/// Hold a suggestion against what is published once its route is locked, and publish, decline or finish it. The caller has
/// both locks.
async fn decide_suggestion(id: i64, verdict: Verdict<'_>) -> laravel::Result<()> {
    let Verdict {
        admin,
        action,
        reason,
        published,
        ..
    } = verdict;
    let held = route_suggestions::find(id, Read::Whole).await?.or_abort(409)?;
    if action == Action::RemoveRoute {
        // It is the published route that is taken down, whichever row it was done from.
        laravel::abort_if(published != Some(held.version), 409)?;
        return decide_version(held.version, verdict).await;
    }
    laravel::abort_if(held.status != "pending", 409)?;
    let sender = held.sender.or_abort(409)?;
    let who = Some(sender as u64);
    if action == Action::ReviewRoute || (action == Action::ApproveRoute && !verdict.from_queue) {
        mark_reviewed(admin, None, Some(id), who).await?;
        if action == Action::ReviewRoute {
            return Ok(());
        }
    }
    let (status, version) = if action == Action::ApproveRoute {
        laravel::abort_if(published.is_some_and(|shown| shown != held.version), 409)?;
        if held.stands.iter().all(|stand| *stand == Stand::Done) {
            ("done", None)
        } else {
            let take = match verdict.take {
                Some(take) => {
                    let unknown = |i: usize| {
                        take[i].change >= held.stands.len() || take[..i].iter().any(|t| t.change == take[i].change)
                    };
                    laravel::abort_if((0..take.len()).any(unknown), 422)?;
                    take.to_vec()
                }
                None => take_all(&held.stands).or_abort(409)?,
            };
            (
                "accepted",
                Some(suggestions::publish(&held, &take, admin, reason).await?),
            )
        }
    } else {
        ("rejected", None)
    };
    if version.is_none() {
        db::query!(
            "UPDATE route_suggestions SET status = {status}, reason = {reason}, reviewed_by = {admin}, reviewed_at = now(),
                    updated_at = now() WHERE id = {id}"
        )
        .statement()
        .await?;
    }
    AdminAction::record_route(admin as u64, action, who, version, Some(id)).await?;
    crate::jobs::route_decided([held.route]).await?;
    // An open list of the sender's own suggestions shows the decision too.
    db::query!("SELECT wake_accounts(ARRAY[{sender}::bigint])")
        .statement()
        .await?;
    // Nobody is told that what they wanted was there already: nothing was published or declined.
    if status != "done" {
        community_mail::decided(version.unwrap_or(id), status).await?;
    }
    Ok(())
}

async fn decide_version(version: i64, verdict: Verdict<'_>) -> laravel::Result<()> {
    let Verdict {
        admin,
        action,
        reason,
        published,
        from_queue,
        ..
    } = verdict;
    // The published tab may show a different version from the queue. A removal closes the whole
    // submission, including its latest draft, and the owner's notification belongs to that draft.
    let from_publication = action == Action::RemoveRoute && published == Some(version);
    let row = db::query!(
        "SELECT r.id AS route, r.owner_id, v.status, r.published_version, v.id AS latest_version, v.submitted_by AS submitter,
                (v.base_revision IS NULL AND r.owner_id IS NOT NULL) OR (e.id IS NOT NULL AND e.banned_at IS NULL AND EXISTS(
                   SELECT 1 FROM contributed_route_versions p WHERE p.id = r.published_version
                      AND p.revision = v.base_revision AND p.status = 'accepted')) AS current_base
           FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
           LEFT JOIN users u ON u.id = r.owner_id
           LEFT JOIN users e ON e.id = v.submitted_by
          WHERE (CASE WHEN {from_publication} THEN r.published_version ELSE v.id END) = {version}
            AND (NOT {from_queue} OR NOT EXISTS (
                SELECT FROM route_photos p WHERE p.edition = v.id AND p.review IS NULL AND p.description IS NOT NULL
            ))
            AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL
            AND u.banned_at IS NULL FOR UPDATE OF r, v"
    )
    .select_one_as::<Locked>()
    .await?
    .or_abort(409)?;
    let subject = if action == Action::RemoveRoute {
        row.owner_id
    } else {
        row.submitter.or(row.owner_id)
    }
    .map(|id| id as u64);
    if action == Action::RemoveRoute {
        if row.published_version.is_none() || row.published_version != published {
            laravel::abort!(409);
        }
        let latest = row.latest_version;
        db::query!("UPDATE contributed_routes SET removed = true, updated_at = now() WHERE latest_version = {latest}")
            .statement()
            .await?;
        route_suggestions::close(row.route).await?;
        db::query!(
            "UPDATE contributed_route_versions SET reviewed_by = {admin}, reviewed_at = now(), reason = {reason},
                    updated_at = now()
              WHERE id = {latest}"
        )
        .statement()
        .await?;
    } else {
        // A retained public route can have an editor even after the original owner leaves.
        if row.status != "pending" || subject.is_none() || !row.current_base {
            laravel::abort!(409);
        }
        if action == Action::ReviewRoute || (action == Action::ApproveRoute && !from_queue) {
            mark_reviewed(admin, Some(version), None, subject).await?;
            if action == Action::ReviewRoute {
                return Ok(());
            }
        }
        let status = if action == Action::ApproveRoute {
            "accepted"
        } else {
            "rejected"
        };
        db::query!(
            "UPDATE contributed_route_versions SET status = {status}, reviewed_by = {admin}, reviewed_at = now(),
                     reason = {reason}, updated_at = now() WHERE id = {version}"
        )
        .statement()
        .await?;
        db::query!(
            "UPDATE contributed_routes SET published_version = CASE WHEN {status} = 'accepted' THEN {version}
                    ELSE published_version END, updated_at = now() WHERE latest_version = {version}"
        )
        .statement()
        .await?;
    }
    AdminAction::record_route(admin as u64, action, subject, Some(version), None).await?;
    crate::jobs::route_decided([row.route]).await?;
    if let Some(sender) = subject {
        // An open list of the sender's own suggestions shows the decision too.
        let sender = sender as i64;
        db::query!("SELECT wake_accounts(ARRAY[{sender}::bigint])")
            .statement()
            .await?;
        let status = match action {
            Action::ApproveRoute => "accepted",
            Action::RejectRoute => "rejected",
            _ => "removed",
        };
        community_mail::decided(row.latest_version, status).await?;
    }
    Ok(())
}

/// A report may be published until an optional inclusive Norwegian date, dismissed with a reason,
/// or closed. Privacy complaints can only be dismissed or closed.
#[laravel::input]
#[validate(authenticated)]
pub struct Moderation {
    #[validate(required.message("api.error.required"))]
    id: String,
    #[validate(required.message("api.error.required"))]
    action: String,
    #[validate(
        max_length(1000).message("api.error.out_of_range"),
        regex(r"\A(?:[^\p{Cc}]|[\r\n\t])*\z").message("api.error.invalid")
    )]
    reason: Option<String>,
    expires_on: Option<String>,
    along_m: Option<f64>,
    revision: Option<String>,
    // What the photo was said to show when it was inspected.
    description: Option<String>,
}

/// Recheck the public identity before deciding. Catalogue reads use their own read-only transaction.
/// A report is always served against its stored line, even if the route changes during approval.
pub async fn moderate(
    Authenticated(admin): Authenticated<User>,
    Valid(form): Valid<Moderation>,
) -> laravel::Result<Json<Value>> {
    let id = parse_id(&form.id)?;
    let admin = admin.id as i64;
    let reason = form.reason.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let (action, status) = match form.action.as_str() {
        "approve" => (Action::ApproveReport, "accepted"),
        "reject" if reason.is_some() => (Action::RejectReport, "rejected"),
        "resolve" => (Action::ResolveReport, "resolved"),
        _ => laravel::abort!(422),
    };
    let mut expires = None;
    if action == Action::ApproveReport {
        if let Some(value) = form.expires_on.filter(|v| !v.is_empty()) {
            let date = value.parse::<Date>().ok().or_abort(422)?;
            if date.to_string() != value || date < super::calendar::today()? {
                laravel::abort!(422);
            }
            expires = Some(value);
        }
        let (route_id, line, private) =
            db::query!("SELECT route_id, line, private OR category='privacy' FROM route_reports WHERE id = {id} AND status = 'pending'")
                .select_one_as::<(Uuid, String, bool)>()
                .await?
                .or_abort(409)?;
        if private {
            laravel::abort!(422);
        }
        if !community::has_line(route_id, &line).await? {
            laravel::abort!(409);
        }
    }
    db::transaction(async |_| {
        let (owner, route) = db::query!(
            "UPDATE route_reports p SET status = {status}, reason = {reason}, expires_on = {expires}::date,
                    reviewed_by = {admin}, reviewed_at = now(), updated_at = now()
              FROM users u WHERE p.id = {id} AND u.id = p.owner_id AND u.banned_at IS NULL
                AND (p.status = 'pending' OR (p.status = 'accepted' AND {status} = 'resolved'))
                AND NOT ((p.private OR p.category = 'privacy') AND {status} = 'accepted')
              RETURNING p.owner_id, p.route_id"
        )
        .select_one_as::<(i64, Uuid)>()
        .await?
        .or_abort(409)?;
        crate::jobs::route_decided([route]).await?;
        AdminAction::record(admin as u64, action, Some(owner as u64), &[]).await?;
        community_mail::moderated(id, status).await
    })
    .await?;
    Ok(Json(json!({ "status": status })))
}

/// Everybody's new routes in review, for the map and the route finder.
pub async fn routes() -> laravel::Result<Json<Value>> {
    Ok(Json(in_review::list(None).await?))
}

/// One of them, opened on the map. It is no reading of the submission: only the review dialog leaves a receipt.
pub async fn route(Params(route): Params<String>) -> laravel::Result<Json<Value>> {
    Ok(Json(in_review::one(parse_id(&route)?, None).await?))
}

/// Pending map thumbnails and suggested places for one public route, behind the same guards as individual reviews.
pub async fn route_photos(Params(route): Params<String>) -> laravel::Result<Json<Value>> {
    let route = parse_id(&route)?;
    let publication = publish::photo_publication().await?;
    let photos = db::query!(
        "SELECT jsonb_strip_nulls(jsonb_build_object('id',p.id,'lon',p.lon,'lat',p.lat,'method',p.method,
                'place_kind',p.place_kind,'review','pending','description',p.description,'photographer',u.username,
                'profile',photo_sender_profile(u.id,u.username,{publication})))
         FROM route_photos p JOIN reviewable_photos({publication}) v ON v.id=p.id JOIN users u ON u.id=p.owner_id
         WHERE p.kind='route' AND p.subject={route} AND p.review='pending'
         ORDER BY p.created_at,p.id LIMIT 100"
    )
    .select_as::<Value>()
    .await?;
    let places = community::suggested_places(route, None).await?;
    Ok(Json(json!({"photos":photos, "places":places})))
}

/// Request a small rendition for a queue row and the full image for inspection.
#[laravel::query]
pub struct Preview {
    size: Option<String>,
}

/// Only a pending public contribution may be inspected behind the review door.
pub async fn photo(
    Params(id): Params<String>,
    Query(preview): Query<Preview>,
) -> laravel::Result<laravel::http::Response> {
    let id = parse_id(&id)?;
    let publication = publish::photo_publication().await?;
    let thumb = preview.size.as_deref() == Some("thumbnail");
    let photo = db::query!(
        "SELECT p.file_id,f.disk,CASE WHEN {thumb} THEN p.thumbnail ELSE p.image END AS inline_bytes FROM reviewable_photos({publication}) v
         JOIN route_photos p ON p.id=v.id LEFT JOIN route_photo_files f ON f.id=p.file_id WHERE v.id={id}"
    )
    .select_one_as::<crate::support::route_photo_storage::Rendition>()
    .await?
    .or_abort(404)?;
    crate::http::handlers::api::route_photos::picture(photo, thumb).await
}

/// A second decision, withdrawal or deletion cannot publish a stale review.
pub async fn moderate_photo(
    Authenticated(admin): Authenticated<User>,
    Valid(form): Valid<Moderation>,
) -> laravel::Result<Json<Value>> {
    let id = parse_id(&form.id)?;
    let reason = form.reason.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let approve = match form.action.as_str() {
        "approve" if reason.is_none() => true,
        "reject" if reason.is_some() && form.along_m.is_none() => false,
        _ => laravel::abort!(422),
    };
    db::transaction(async |_| {
        let publication = lock_catalogue().await?;
        if let Some(metres) = form.along_m {
            let revision = form.revision.as_deref().or_abort(422)?;
            // A publication change must wait until the corrected point and decision commit together.
            db::query!(
                "SELECT c.id FROM contributed_routes c JOIN route_photos p ON p.subject=c.id
                        WHERE p.id={id} AND p.target='community' FOR SHARE OF c"
            )
            .scalar::<Uuid>()
            .await?;
            let (lat, lon) = corrected_pin(id, metres, revision, publication).await?;
            db::query!(
                "UPDATE route_photos SET lat={lat},lon={lon},method='manual'
                 WHERE id={id} AND review='pending' AND place_kind IS NULL RETURNING id"
            )
            .scalar::<Uuid>()
            .await?
            .or_abort(422)?;
        }
        let seen = BTreeMap::from([(id, form.description.unwrap_or_default())]);
        let status = decide_photos(admin.id, &seen, approve, reason, publication).await?;
        Ok(Json(json!({"status":status})))
    })
    .await
}

// Publication switches take an exclusive lock on this pointer.
async fn lock_catalogue() -> laravel::Result<Option<i64>> {
    db::query!("SELECT source FROM route_publication_pointer WHERE source={SOURCE} FOR SHARE")
        .scalar::<String>()
        .await?;
    publish::photo_publication().await
}

// Lock in UUID order after the route versions. A missing or already decided photo rolls back the batch, and so does one
// to be published whose text is no longer the one the reviewer saw.
async fn decide_photos(
    admin: u64,
    photos: &BTreeMap<Uuid, String>,
    approve: bool,
    reason: Option<&str>,
    publication: Option<i64>,
) -> laravel::Result<&'static str> {
    let status = if approve { "accepted" } else { "rejected" };
    let seen = json!(photos).to_string();
    let owners = db::query!(
        "WITH chosen AS (
          SELECT p.id FROM route_photos p JOIN reviewable_photos({publication}) v ON v.id=p.id
          WHERE p.id IN (SELECT key::uuid FROM jsonb_each({seen}::jsonb))
          ORDER BY p.id FOR UPDATE OF p)
         UPDATE route_photos p SET review={status}, review_reason={reason}, updated_at=now()
         FROM chosen c WHERE p.id=c.id AND p.review='pending'
           AND (NOT {approve} OR coalesce(p.description,'')={seen}::jsonb->>p.id::text)
         RETURNING p.owner_id,p.subject,p.id"
    )
    .select_as::<(i64, Uuid, Uuid)>()
    .await?;
    laravel::abort_if(owners.len() != photos.len(), 409)?;
    let action = if approve {
        Action::ApprovePhoto
    } else {
        Action::RejectPhoto
    };
    AdminAction::record_photos(admin, action, owners.iter().map(|row| row.0)).await?;
    crate::jobs::route_decided(owners.iter().map(|row| row.1)).await?;
    let mut feedback = BTreeMap::new();
    for (owner, route, id) in owners {
        feedback.entry((owner, route)).or_insert_with(Vec::new).push(id);
    }
    for ((owner, _), photos) in feedback {
        community_mail::photos_decided(owner, photos, approve).await?;
    }
    Ok(status)
}
