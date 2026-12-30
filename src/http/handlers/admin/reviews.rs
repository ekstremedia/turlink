//! Review the separate copies people sent, never their source trips. The list is small and paged.
//! The full line and notes go only to the open review and stay out of Inertia history.

use std::collections::BTreeSet;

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
use crate::models::{Action, AdminAction, User};
use crate::support::{Locale, community};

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
    Ok(db::query!(
        "SELECT (SELECT count(*) FROM contributed_route_versions v
                   JOIN contributed_routes r ON r.latest_version = v.id
                   JOIN users u ON u.id = r.owner_id
                   LEFT JOIN users e ON e.id = v.submitted_by
                  WHERE v.status = 'pending' AND e.banned_at IS NULL
                    AND (v.base_revision IS NULL OR v.submitted_by IS NOT NULL) AND NOT r.removed AND NOT r.withdrawn
                    AND r.deleted_at IS NULL AND u.banned_at IS NULL)
              + (SELECT count(*) FROM route_reports p JOIN users u ON u.id = p.owner_id
                  WHERE p.status = 'pending' AND u.banned_at IS NULL)"
    )
    .scalar::<i64>()
    .await?
    .unwrap_or_default())
}

/// One of the separate queues, and the ordering and filters kept in its URL.
#[laravel::query]
pub struct Listing {
    route: Option<String>,
    q: Option<String>,
    kind: Option<String>,
    status: Option<String>,
    sort: Option<String>,
    dir: Option<String>,
    page: Option<u64>,
}

/// A row of the current page. Reports have a page-local negative table key and their own stable UUID.
#[derive(Serialize, db::FromRow)]
struct Row {
    id: i64,
    report: Option<Uuid>,
    route_id: Uuid,
    title: String,
    username: Option<String>,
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
    #[serde(skip)]
    total: i64,
}

/// The selected queue, oldest first by default. Reports are separate so that no bulk operation
/// intended for route versions can include a report. Filters and sorting never enter SQL as text.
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
    let reports = !linked && listing.kind.as_deref() == Some("reports");
    let kind = if reports { "reports" } else { "routes" };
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
        Some("resolved") if reports => "resolved",
        Some("removed") if !reports => "removed",
        _ => "pending",
    };
    // A published version stays public during review of a newer draft, even if that draft is rejected.
    let published = !reports && status == "accepted";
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
    // One round trip, including the total and the last page when the last item on this one was decided.
    // Only the final page resolves approving usernames, by primary key, and compares the lines of a route that has
    // published reports. No geometry or JSON enters the sort.
    let rows = db::query!(
        "WITH items AS (
            SELECT v.id, NULL::uuid AS report, r.id AS route_id, v.title, CASE WHEN u.banned_at IS NULL THEN u.username END AS username,
                   CASE WHEN r.removed THEN 'removed' ELSE v.status END AS status, v.revision, v.created_at,
                   v.reviewed_by, v.reviewed_at
              FROM contributed_routes r JOIN contributed_route_versions v
                ON v.id = CASE WHEN {published} THEN r.published_version ELSE r.latest_version END
              LEFT JOIN users uploader ON uploader.id = r.owner_id
              LEFT JOIN users u ON u.id = CASE WHEN v.base_revision IS NULL THEN r.owner_id ELSE v.submitted_by END
             WHERE NOT {reports} AND NOT r.withdrawn AND r.deleted_at IS NULL AND uploader.banned_at IS NULL
               AND (v.status = 'accepted' OR (u.banned_at IS NULL AND (v.base_revision IS NULL OR u.id IS NOT NULL)))
               AND (NOT {linked} OR r.id = {route})
               AND (r.owner_id IS NOT NULL OR r.published_version IS NOT NULL)
               AND ({status} = 'all' OR ({status} = 'removed' AND r.removed) OR (NOT r.removed AND v.status = {status}))
               AND ({q} = '' OR v.title ILIKE {pattern} ESCAPE '!' OR u.username ILIKE {pattern} ESCAPE '!'
                    OR r.id::text = {q})
            UNION ALL
            SELECT NULL, p.id, p.route_id, p.category, u.username, p.status, NULL, p.created_at, NULL, NULL
              FROM route_reports p JOIN users u ON u.id = p.owner_id
             WHERE {reports} AND u.banned_at IS NULL AND ({status} = 'all' OR p.status = {status})
               AND ({q} = '' OR p.message ILIKE {pattern} ESCAPE '!' OR u.username ILIKE {pattern} ESCAPE '!'
                    OR p.category ILIKE {pattern} ESCAPE '!' OR p.route_id::text = {q})
        ), ranked AS (
            SELECT *, count(*) OVER () AS total, row_number() OVER (ORDER BY
                CASE WHEN NOT {desc} AND {sort} = 'created_at' THEN created_at END ASC,
                CASE WHEN {desc} AND {sort} = 'created_at' THEN created_at END DESC,
                CASE WHEN NOT {desc} THEN CASE {sort} WHEN 'title' THEN lower(title)
                    WHEN 'username' THEN username WHEN 'status' THEN status END END ASC,
                CASE WHEN {desc} THEN CASE {sort} WHEN 'title' THEN lower(title)
                    WHEN 'username' THEN username WHEN 'status' THEN status END END DESC,
                id, report) AS pos FROM items
        )
        SELECT coalesce(i.id, -pos) AS id, report, route_id, title, username, status, revision, i.created_at, total,
               CASE WHEN i.status = 'accepted'
                    THEN (SELECT username FROM users WHERE id = i.reviewed_by) END AS approved_by,
               CASE WHEN i.status = 'accepted' THEN i.reviewed_at END AS approved_at,
               CASE WHEN i.status = 'pending' AND i.report IS NULL THEN (
                   SELECT nullif(count(*), 0) FROM route_reports p JOIN users u ON u.id = p.owner_id
                    WHERE p.route_id = i.route_id AND p.status = 'accepted' AND p.category <> 'privacy'
                      AND u.banned_at IS NULL AND (p.expires_on IS NULL OR p.expires_on >= {today}::date)
                      AND p.line = (SELECT reported_line('community:' || r.published_version)
                                      FROM contributed_routes r WHERE r.id = i.route_id)
                      AND p.line <> (SELECT reported_line('community:' || i.id))) END AS reports_lost,
               EXISTS(SELECT 1 FROM route_review_receipts
                       WHERE admin_id = {admin_id} AND version_id = i.id AND reviewed) AS reviewed
          FROM ranked i WHERE (pos - 1) / {limit} = least({asked} - 1, (total - 1) / {limit}) ORDER BY pos"
    )
    .select_as::<Row>()
    .await?;
    let total = rows.first().map_or(0, |r| r.total as u64);
    let (page, pages) = super::page_within(total, listing.page);
    let address = request
        .uri()
        .query()
        .map_or_else(|| PATH.to_owned(), |query| format!("{PATH}?{query}"));
    let mut prefixes = vec!["admin.nav.", "admin.table.", "nav.", "common."];
    prefixes.extend_from_slice(SNAPSHOT_PREFIXES);
    Ok(inertia::render(
        "admin/Reviews",
        props! {
            messages => locale.messages(&prefixes),
            languages => Locale::switcher(&address),
            tilesUrl => tiles.url.as_str(),
            rows, total, page, pages,
            if linked {
                linkedRoute => true,
            }
            filters => json!({ "kind":kind, "status":status, "q":q, "sort":sort, "dir":dir }),
        },
    ))
}

/// Fetch one queue item or a submitted version from a log entry only when opened.
#[laravel::input]
#[validate(authenticated)]
pub struct Inspect {
    version: Option<i64>,
    report: Option<String>,
    action: Option<i64>,
    published: Option<i64>,
}

/// Validation of a public-facing UUID supplied by the panel.
fn parse_id(id: &str) -> laravel::Result<Uuid> {
    id.parse().ok().or_abort(422)
}

/// Details are a JSON response, never a page prop, URL parameter with private text or flash.
/// Opening the preview alone does not mark the route as reviewed.
pub async fn details(
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<Inspect>,
) -> laravel::Result<Json<Value>> {
    let admin = user.id as i64;
    let detail = match (form.version, form.report, form.action, form.published) {
        (None, None, None, Some(version)) => {
            let (mut body, current_owner) = db::query!(
                "SELECT jsonb_build_object('route', v.snapshot, 'owner', r.owner_id, 'previous', previous.snapshot, 'reason', NULL,
                          'submitter', v.submitted_by, 'base_revision', v.base_revision,
                          'published', v.id, 'hasNewer', r.latest_version <> v.id, 'terms', v.terms,
                          'agreed', v.accepted_at AT TIME ZONE 'UTC',
                          'reviewed_at', v.reviewed_at AT TIME ZONE 'UTC'),
                        coalesce(r.owner_id = {admin} AND r.latest_version = v.id, false)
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
            db::query!(
                "SELECT jsonb_build_object('route', v.snapshot, 'owner', v.owner_id, 'previous', previous.snapshot,
                          'submitter', v.submitted_by, 'base_revision', v.base_revision,
                          'reason', CASE WHEN a.action = 'reject_route' THEN v.reason END,
                          'terms', v.terms, 'agreed', v.accepted_at AT TIME ZONE 'UTC')
                   FROM visible_route_review_actions v JOIN admin_actions a ON a.id = v.action_id
                   LEFT JOIN contributed_route_versions previous ON previous.route_id = v.route_id
                        AND previous.revision = v.base_revision AND previous.status = 'accepted'
                  WHERE v.action_id = {id}"
            )
            .scalar::<Value>()
            .await?
        }
        (Some(id), None, None, None) => {
            db::query!(
                "WITH candidate AS (
                SELECT v.id, v.status, jsonb_build_object('route', v.snapshot, 'reason', v.reason, 'owner', r.owner_id,
                       'terms', v.terms, 'agreed', v.accepted_at AT TIME ZONE 'UTC',
                       'reviewed_at', v.reviewed_at AT TIME ZONE 'UTC',
                       'submitter', v.submitted_by, 'base_revision', v.base_revision,
                       'published', r.published_version, 'previous', previous.snapshot) AS detail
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
            .await?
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

/// What somebody reported. While it waits or is published, `line` says that the route no longer has the line it was
/// made for, and so does not show the report: the version of a walker's route that was `seen` and the one that is `shown`,
/// or that the route is `gone`.
async fn report(id: Uuid) -> laravel::Result<Value> {
    let (mut body, line, route_id, reported, open) = db::query!(
        "SELECT jsonb_build_object('report', jsonb_build_object('message', p.message,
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
        min_items(1).message("api.error.invalid"),
        max_items(25).message("api.error.out_of_range"),
        each(min_value(1).message("api.error.invalid")).invalid("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    ids: Vec<i64>,
    // Which public version was shown when asking to take a route down.
    published: Option<i64>,
    #[validate(required.message("api.error.required"))]
    action: String,
    #[validate(
        max_length(1000).message("api.error.out_of_range"),
        regex(r"\A(?:[^\p{Cc}]|[\r\n\t])*\z").message("api.error.invalid")
    )]
    reason: Option<String>,
}

#[derive(db::FromRow)]
struct Locked {
    owner_id: Option<i64>,
    submitter: Option<i64>,
    current_base: bool,
    status: String,
    published_version: Option<i64>,
    latest_version: i64,
}

/// Lock in a stable order. One stale version rolls the whole selection back.
pub async fn decide(
    Authenticated(admin): Authenticated<User>,
    Valid(form): Valid<Decision>,
) -> laravel::Result<Json<Value>> {
    let ids: BTreeSet<_> = form.ids.into_iter().collect();
    let reason = form.reason.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let from_queue = form.action == "approve_selected";
    let action = match form.action.as_str() {
        "approve" if !ids.is_empty() => Action::ApproveRoute,
        "approve_selected" if !ids.is_empty() && reason.is_none() && form.published.is_none() => Action::ApproveRoute,
        "review" if ids.len() == 1 => Action::ReviewRoute,
        "reject" if ids.len() == 1 && reason.is_some() => Action::RejectRoute,
        "remove" if ids.len() == 1 && reason.is_some() => Action::RemoveRoute,
        _ => laravel::abort!(422),
    };
    db::transaction(async |_| {
        for &version in &ids {
            decide_one(admin.id as i64, version, action, reason, form.published, from_queue).await?;
        }
        Ok(())
    })
    .await?;
    Ok(Json(json!({ "count": ids.len() })))
}

async fn decide_one(
    admin: i64,
    version: i64,
    action: Action,
    reason: Option<&str>,
    published: Option<i64>,
    from_queue: bool,
) -> laravel::Result<()> {
    // The published tab may show a different version from the queue. A removal closes the whole
    // submission, including its latest draft, and the owner's notification belongs to that draft.
    let from_publication = action == Action::RemoveRoute && published == Some(version);
    let row = db::query!(
        "SELECT r.owner_id, v.status, r.published_version, v.id AS latest_version, v.submitted_by AS submitter,
                v.base_revision IS NULL OR (e.id IS NOT NULL AND e.banned_at IS NULL AND EXISTS(
                   SELECT 1 FROM contributed_route_versions p WHERE p.id = r.published_version
                      AND p.revision = v.base_revision AND p.status = 'accepted')) AS current_base
           FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
           LEFT JOIN users u ON u.id = r.owner_id
           LEFT JOIN users e ON e.id = v.submitted_by
          WHERE (CASE WHEN {from_publication} THEN r.published_version ELSE v.id END) = {version}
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
        db::query!(
            "UPDATE contributed_route_versions SET reviewed_by = {admin}, reviewed_at = now(), reason = {reason},
                    updated_at = now()
              WHERE id = {latest}"
        )
        .statement()
        .await?;
    } else {
        if row.status != "pending" || row.owner_id.is_none() || !row.current_base {
            laravel::abort!(409);
        }
        if action == Action::ReviewRoute || (action == Action::ApproveRoute && !from_queue) {
            // Only opening this version creates the receipt. Older clients can mark it separately,
            // so log a review just once, in the same transaction as the decision.
            let marked = db::query!(
                "WITH marked AS (
                    UPDATE route_review_receipts SET reviewed = true, updated_at = now()
                     WHERE admin_id = {admin} AND version_id = {version} AND NOT reviewed RETURNING version_id
                 )
                 SELECT EXISTS(SELECT 1 FROM marked) FROM route_review_receipts
                  WHERE admin_id = {admin} AND version_id = {version}"
            )
            .scalar::<bool>()
            .await?
            .or_abort(409)?;
            if marked {
                AdminAction::record_route(admin as u64, Action::ReviewRoute, subject, version).await?;
            }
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
    AdminAction::record_route(admin as u64, action, subject, version).await?;
    if row.owner_id.is_some() {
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
        let (route_id, line, category) =
            db::query!("SELECT route_id, line, category FROM route_reports WHERE id = {id} AND status = 'pending'")
                .select_one_as::<(Uuid, String, String)>()
                .await?
                .or_abort(409)?;
        if category == "privacy" {
            laravel::abort!(422);
        }
        if !community::has_line(route_id, &line).await? {
            laravel::abort!(409);
        }
    }
    db::transaction(async |_| {
        let owner = db::query!(
            "UPDATE route_reports p SET status = {status}, reason = {reason}, expires_on = {expires}::date,
                    reviewed_by = {admin}, reviewed_at = now(), updated_at = now()
              FROM users u WHERE p.id = {id} AND u.id = p.owner_id AND u.banned_at IS NULL
                AND (p.status = 'pending' OR (p.status = 'accepted' AND {status} = 'resolved'))
                AND NOT (p.category = 'privacy' AND {status} = 'accepted')
              RETURNING p.owner_id"
        )
        .scalar::<i64>()
        .await?
        .or_abort(409)?;
        AdminAction::record(admin as u64, action, Some(owner as u64), &[]).await?;
        community_mail::moderated(id, status).await
    })
    .await?;
    Ok(Json(json!({ "status": status })))
}
