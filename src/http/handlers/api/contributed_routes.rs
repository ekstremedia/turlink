//! Submission is a copy, never a grant on a private trip. Owners can replace, withdraw or erase it.
//! Moderation holds a separate pointer to the last accepted revision until another is approved.
use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::civil::Date;
use laravel::validation::invalid;
use serde::Deserialize;
use serde_json::{Value, json};
use turlink_core::{
    Fix, compute_stats, distance_between, find_spikes, importance, keep_most_important, trip_from_fixes,
};

use super::route_plans::{self, Place, Revision, RouteData, body, lock, text};
use super::{is_on, private_json, trips::trip_uuid};
use crate::models::{StoredFix, Trip, TripPlace, TripPoint, TripPolicy, User};
use crate::support::route_catalogue::{describe::Activity, fold::fold, review::day};

/// Changing the consent text requires a new version. Old tabs must ask again.
const TERMS: &str = "2026-12-26-v2";

/// The submission form needs only the current terms unless it falls back to the owner's list.
#[laravel::query]
pub struct ListQuery {
    for_submission: Option<String>,
}

/// Show the latest revision's stored overview, even while an earlier version is still on the map.
pub async fn index(
    Authenticated(user): Authenticated<User>,
    Query(query): Query<ListQuery>,
) -> laravel::Result<Response> {
    let open = laravel::feature::active(crate::features::contributed_routes_open).await?;
    let rows = if open && is_on(query.for_submission.as_deref()) {
        Vec::new()
    } else {
        let owner = user.id;
        db::query!(
            "SELECT jsonb_build_object('id', r.id, 'title', v.title, 'revision', v.revision, 'reason', v.reason,
            'status', CASE WHEN r.removed THEN 'removed' WHEN r.withdrawn THEN 'withdrawn' ELSE v.status END,
            'published', r.published_version IS NOT NULL AND NOT r.removed AND NOT r.withdrawn,
            'preview', v.preview, 'distance_m', v.metadata->'distance_m', 'updated_at', r.updated_at AT TIME ZONE 'UTC')
            FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
            WHERE r.owner_id = {owner} AND r.deleted_at IS NULL ORDER BY r.updated_at DESC, r.id"
        )
        .select_as::<Value>()
        .await?
    };
    Ok(private_json(
        StatusCode::OK,
        json!({"open":open,"terms":TERMS,"routes":rows}),
    ))
}

/// Return only the submitted line, including for a recording that has since been changed.
pub async fn show(Authenticated(user): Authenticated<User>, Params(id): Params<String>) -> laravel::Result<Response> {
    let (owner, id) = (user.id, trip_uuid(&id)?);
    let route = db::query!(
        "SELECT jsonb_build_object('id', r.id, 'revision', v.revision, 'route',
            CASE WHEN v.metadata->'credit' IS NULL THEN v.snapshot
                 ELSE v.snapshot || jsonb_build_object('credit', route_credit(v.metadata->'credit', true)) END,
            'reason', v.reason,
        'status', CASE WHEN r.removed THEN 'removed' WHEN r.withdrawn THEN 'withdrawn' ELSE v.status END)
        FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
        WHERE r.id = {id} AND r.owner_id = {owner} AND r.deleted_at IS NULL"
    )
    .scalar::<Value>()
    .await?
    .or_abort(404)?;
    Ok(private_json(StatusCode::OK, route))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Submission {
    route: RouteData,
    revision: Option<i64>,
    activity: String,
    grade: String,
    finish: String,
    months: Vec<u8>,
    suitable: Vec<String>,
    access: String,
    changes: String,
    show_author: bool,
    month: Option<String>,
    walked_on: Option<String>,
    duration_s: Option<i64>,
    licence: String,
    terms: String,
    accepted: bool,
    walked: bool,
    locale: String,
    plan_id: Option<Uuid>,
    plan_revision: Option<i64>,
    trip_id: Option<Uuid>,
    trip_revision: Option<String>,
    from_index: Option<usize>,
    to_index: Option<usize>,
    #[serde(default)]
    join_gaps: bool,
}

impl Submission {
    fn validate(&mut self) -> laravel::Result<()> {
        // Only a published route gives a credit, and `resolve` finds it.
        self.route.credit = None;
        self.route.validate()?;
        let today = day(laravel::now().timestamp());
        let valid_day = |s: &str| {
            s.parse::<Date>()
                .is_ok_and(|d| d.year() >= 1900 && d <= today && d.to_string() == s)
        };
        // Earlier revisions can carry a month. Never invent a precise day for them.
        if self.month.is_some() && self.walked_on.is_some()
            || self.month.as_ref().is_some_and(|m| !valid_day(&format!("{m}-01")))
            || self.walked_on.as_ref().is_some_and(|date| !valid_day(date))
        {
            invalid!("walked_on" => "api.error.invalid");
        }
        if self.duration_s.is_some_and(|s| !(1..=31_536_000).contains(&s)) {
            invalid!("duration_s" => "api.error.invalid");
        }
        if !self.walked
            || !self.accepted
            || self.terms != TERMS
            || !matches!(self.locale.as_str(), "nb" | "nn" | "en" | "es")
            || Activity::from_code(&self.activity).is_none()
            || !matches!(self.grade.as_str(), "easy" | "medium" | "demanding" | "expert")
            || !matches!(self.finish.as_str(), "loop" | "one_way" | "return_same_way")
            || !matches!(self.licence.as_str(), "CC-BY-4.0" | "CC0")
            || self.months.len() > 12
            || self
                .months
                .iter()
                .enumerate()
                .any(|(i, m)| !(1..=12).contains(m) || self.months[..i].contains(m))
            || self.suitable.len() > 3
            || self.suitable.iter().enumerate().any(|(i, s)| {
                !matches!(s.as_str(), "children" | "stroller" | "wheelchair") || self.suitable[..i].contains(s)
            })
            || !text(&self.access, 1000)
            || !text(&self.changes, 1000)
            || self.route.segments.len() != 1
            || !(2..=100_000).contains(&self.route.segments[0].len())
            || self.trip_id.is_some() && self.plan_id.is_some()
            || self.join_gaps && self.trip_id.is_none()
        {
            invalid!("submission" => "api.error.invalid");
        }
        // Following a loop closes the line. Never send walkers across an arbitrary gap.
        let points = &self.route.segments[0];
        let (x, y, _) = points[0];
        let (end_x, end_y, _) = points[points.len() - 1];
        if self.finish == "loop" && distance_between((y, x), (end_y, end_x)) > 50.0 {
            invalid!("finish" => "api.error.invalid");
        }
        Ok(())
    }

    /// What the walker sends in, which is all of the public snapshot but the credit and what is worked out from the line.
    /// The snapshot uses an allowlist. References to private records and consent stay out.
    fn content(&self, user: &User) -> laravel::Result<Value> {
        let author = self.show_author.then_some(&user.username);
        let mut content = serde_json::to_value(&self.route)?;
        let info = json!({
            "activity":self.activity, "grade":self.grade, "finish":self.finish, "months":self.months,
            "suitable":self.suitable, "author":author, "month":self.month, "walked_on":self.walked_on, "duration_s":self.duration_s,
            "access":self.access, "changes":self.changes, "licence":self.licence
        });
        if let (Value::Object(route), Value::Object(fields)) = (&mut content, info) {
            route.extend(fields);
        }
        Ok(content)
    }

    /// On a mountain it is the answer that gets lost, and the walker presses Send again. The same content from the same
    /// person is then the submission that is already here, as long as nobody has taken it back or refused it. For a new
    /// version it is the one that came right after the revision the client names.
    ///
    /// The source is left out: a plan or an earlier version decides it, whatever the request says. The owner's own
    /// submissions are few and have an index, and only those with the same title are compared in full.
    async fn repeated(&self, owner: u64, existing: Option<Uuid>, content: &Value) -> laravel::Result<Option<Value>> {
        let (title, terms, plan) = (&self.route.title, &self.terms, self.plan_id);
        let seen = existing.map_or(Some(0), |_| self.revision);
        db::query!(
            "SELECT jsonb_build_object('id', r.id, 'revision', v.revision)
               FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
              WHERE r.owner_id = {owner} AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL
                AND v.status <> 'rejected' AND v.terms = {terms} AND v.title = {title} AND v.revision - 1 = {seen}
                AND CASE WHEN {existing}::uuid IS NULL
                         THEN v.metadata->'credit' IS NOT DISTINCT FROM
                              (SELECT route->'credit' FROM route_plans WHERE id = {plan} AND owner_id = {owner})
                         ELSE r.id = {existing}::uuid END
                AND v.snapshot - 'source' - 'credit' - 'checks' - 'distance_m' - 'ascent_m'
                    = {content}::jsonb - 'source'
              LIMIT 1"
        )
        .scalar::<Value>()
        .await
    }

    /// Resolve ancestry from stored versions, so renaming a copy cannot drop its licence or attribution.
    async fn resolve(&mut self, owner: u64, existing: Option<Uuid>) -> laravel::Result<i64> {
        let mut revision = 1;
        if let Some(id) = existing {
            laravel::abort_if(self.trip_id.is_some() || self.plan_id.is_some(), 422)?;
            let current = previous(owner, id, self.revision.or_abort(422)?).await?.or_abort(404)?;
            laravel::abort_if(current.removed, 409)?;
            let parent: RouteData = serde_json::from_value(current.snapshot)?;
            let cut = parent.segments[0].get(self.cut()?).or_abort(422)?;
            laravel::abort_if(
                cut != self.route.segments[0] || self.route.places.iter().any(|p| !parent.places.contains(p)),
                422,
            )?;
            self.route.inherit(&parent);
            revision = current.revision + 1;
        } else if let Some(plan) = self.plan_id {
            let seen = self.plan_revision.or_abort(422)?;
            match route_plans::find(owner, plan).await? {
                Some((revision, parent)) => {
                    laravel::abort_if(revision != seen, 412)?;
                    self.route.inherit(&parent);
                }
                // The route itself came along. Only a copy cannot do without its plan, which knew whom to credit.
                None => laravel::abort_if(self.route.source == "copy", 404)?,
            }
        } else if self.trip_id.is_none() && !matches!(self.route.source.as_str(), "gpx" | "drawing") {
            invalid!("source" => "api.error.invalid");
        }
        if let Some(credit) = &self.route.credit
            && (self.changes.trim().is_empty() || credit["licence"] != "CC0" && self.licence == "CC0")
        {
            invalid!("changes" => "api.error.invalid");
        }
        Ok(revision)
    }

    /// Add the credit and what the line gives to the content.
    async fn prepare_snapshot(&self, user: &User, mut snapshot: Value) -> laravel::Result<Prepared> {
        let fixes = if let Some(trip) = self.trip_id {
            self.recording(user, trip).await?
        } else {
            self.route.fixes()
        };
        // A copy keeps the source and the credit of its parent, whatever the request called it.
        snapshot["source"] = json!(self.route.source);
        if let Some(credit) = &self.route.credit {
            snapshot["credit"] = credit.clone();
        }
        let returning = self.finish == "return_same_way";
        laravel::task::spawn_blocking(move || prepare(fixes, snapshot, returning))
            .await?
            .or_abort(422)
    }

    fn cut(&self) -> laravel::Result<std::ops::RangeInclusive<usize>> {
        let (first, last) = (self.from_index.or_abort(422)?, self.to_index.or_abort(422)?);
        laravel::abort_if(first >= last, 422)?;
        Ok(first..=last)
    }

    /// Use the current recording, with the same boundaries, heights and selected public places as the preview.
    async fn recording(&self, user: &User, id: Uuid) -> laravel::Result<Vec<Fix>> {
        let trip = Trip::lock(id).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        laravel::abort_if(trip.ended_at.is_none() || self.route.source != "walk", 422)?;
        laravel::abort_if(self.trip_revision.as_deref() != Some(trip.revision().as_str()), 412)?;
        let stored = TripPoint::fixes_of(trip.id).await?;
        let cut = self.cut()?;
        let mut fixes: Vec<_> = stored.get(cut.clone()).or_abort(422)?.iter().map(Fix::from).collect();
        if !self.join_gaps && fixes[1..].iter().any(|f| f.new_segment) {
            invalid!("join_gaps" => "api.error.invalid");
        }
        if fixes.len() != self.route.segments[0].len()
            || fixes
                .iter()
                .zip(&self.route.segments[0])
                .any(|(f, &(lon, lat, h))| (f.lon - lon).abs() > 1e-7 || (f.lat - lat).abs() > 1e-7 || f.ele != h)
        {
            invalid!("recording" => "api.error.invalid");
        }
        if !self.route.places.is_empty() {
            let in_cut = place_filter(&stored, *cut.start(), *cut.end());
            let allowed: Vec<_> = TripPlace::of(&trip)
                .await?
                .into_iter()
                .filter(|p| p.visible_at(user.share_hide_ends_m) && in_cut(p.along_m))
                .map(|p| Place {
                    kind: p.kind,
                    name: p.name,
                    note: p.note,
                    lat: p.lat,
                    lon: p.lon,
                })
                .collect();
            if self.route.places.iter().any(|p| !allowed.contains(p)) {
                invalid!("places" => "api.error.invalid");
            }
        }
        if self.join_gaps {
            for fix in &mut fixes {
                fix.new_segment = false;
            }
        }
        Ok(fixes)
    }
}

/// Check places against the original recording. The submitted copy's bridges add unrecorded metres.
fn place_filter(points: &[StoredFix], first: usize, last: usize) -> impl Fn(f64) -> bool {
    const TOLERANCE_M: f64 = 0.01;
    let leg = |i: usize| {
        let (a, b) = (&points[i - 1], &points[i]);
        if b.new_segment {
            0.0
        } else {
            distance_between((a.lat, a.lon), (b.lat, b.lon))
        }
    };
    let start = (1..=first).map(leg).sum::<f64>();
    let end = (first + 1..=last).fold(start, |m, i| m + leg(i));
    // Across a break, points far apart can share a distance. Withhold a tied marker at either cut.
    let tied_start = first > 0 && leg(first) <= TOLERANCE_M;
    let tied_end = last + 1 < points.len() && leg(last + 1) <= TOLERANCE_M;
    move |along| {
        along >= start - TOLERANCE_M
            && along <= end + TOLERANCE_M
            && (!tied_start || along > start + TOLERANCE_M)
            && (!tied_end || along < end - TOLERANCE_M)
    }
}

#[derive(db::FromRow)]
struct Previous {
    revision: i64,
    snapshot: Value,
    removed: bool,
}

async fn previous(owner: u64, id: Uuid, revision: i64) -> laravel::Result<Option<Previous>> {
    let previous = db::query!(
        "SELECT v.revision, v.snapshot, r.removed FROM contributed_routes r
        JOIN contributed_route_versions v ON v.id = r.latest_version
        WHERE r.owner_id = {owner} AND r.id = {id} AND r.deleted_at IS NULL FOR UPDATE OF r"
    )
    .select_one_as::<Previous>()
    .await?;
    laravel::abort_if(previous.as_ref().is_some_and(|v| v.revision != revision), 412)?;
    Ok(previous)
}

/// Start a new, private review.
pub async fn store(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Response> {
    submit(user, None, body(&request)?).await
}

/// A resubmission can shorten the public copy. It can never reveal a previously hidden end.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    submit(user, Some(trip_uuid(&id)?), body(&request)?).await
}

async fn submit(user: User, existing: Option<Uuid>, mut input: Submission) -> laravel::Result<Response> {
    laravel::abort_if(
        !laravel::feature::active(crate::features::contributed_routes_open).await?,
        403,
    )?;
    input.validate()?;
    let owner = user.id;
    db::transaction(async |_| {
        lock(&user).await?;
        // Before anything that a repeat could fail on: the daily limit, a plan or a walk that has changed since.
        let content = input.content(&user)?;
        if let Some(sent) = input.repeated(owner, existing, &content).await? {
            return Ok(private_json(StatusCode::OK, sent));
        }
        let revision = input.resolve(owner, existing).await?;
        // The tenth newest version must age out before another can be submitted. Round up to a whole second.
        let wait = db::query!(
            "SELECT ceil(extract(epoch FROM v.created_at + interval '24 hours' - now()))::bigint
             FROM contributed_routes r JOIN contributed_route_versions v ON v.route_id = r.id
             WHERE r.owner_id = {owner} AND v.created_at > now() - interval '24 hours'
             ORDER BY v.created_at DESC OFFSET 9 LIMIT 1"
        )
        .scalar::<i64>()
        .await?;
        if let Some(seconds) = wait {
            return Err(laravel::abort(429).with_header("retry-after", seconds.to_string()));
        }
        let Prepared {
            snapshot,
            geom,
            preview,
            follow,
        } = input.prepare_snapshot(&user, content).await?;
        let id = existing.unwrap_or_else(laravel::str::uuid);
        let title = &input.route.title;
        let folded = fold(title);
        let (activity, locale, terms) = (&input.activity, &input.locale, &input.terms);
        if existing.is_none() {
            db::query!("INSERT INTO contributed_routes(id, owner_id) VALUES({id}, {owner})")
                .statement()
                .await?;
        }
        let version = db::query!(
            "INSERT INTO contributed_route_versions
             (route_id, revision, snapshot, title, folded, activity, geom, preview, follow_line, locale, terms)
             VALUES({id}, {revision}, {snapshot}::jsonb, {title}, {folded}, {activity},
             ST_SetSRID(ST_GeomFromGeoJSON({geom}::text), 4326),
             {preview}::jsonb, {follow}::jsonb, {locale}, {terms}) RETURNING id"
        )
        .scalar::<i64>()
        .await?
        .or_abort(500)?;
        db::query!(
            "UPDATE contributed_routes SET latest_version = {version}, withdrawn = false, updated_at = now()
              WHERE id = {id}"
        )
        .statement()
        .await?;
        crate::community_mail::submitted(version).await?;
        Ok(private_json(StatusCode::OK, json!({"id":id,"revision":revision})))
    })
    .await
}

struct Prepared {
    snapshot: String,
    geom: String,
    preview: String,
    follow: String,
}

/// Only the submission pays for selecting the overview and follow vertices. No timestamp survives.
fn prepare(fixes: Vec<Fix>, mut snapshot: Value, returning: bool) -> Option<Prepared> {
    let trip = trip_from_fixes(&fixes);
    let totals = compute_stats(&trip).totals?;
    if totals.distance_m <= 0.0 {
        return None;
    }
    let mut checks = Vec::new();
    let legs = || {
        fixes.windows(2).map(|f| {
            (
                distance_between((f[0].lat, f[0].lon), (f[1].lat, f[1].lon)),
                f[1].time_ms - f[0].time_ms,
            )
        })
    };
    if legs().any(|(m, _)| m > 500.0) {
        checks.push("long_leg");
    }
    if legs().any(|(m, ms)| ms > 0 && m * 1000.0 > 15.0 * ms as f64) {
        checks.push("speed");
    }
    if !find_spikes(&trip).is_empty() {
        checks.push("spikes");
    }
    if totals.ascent_m.is_none() {
        checks.push("no_height");
    }
    snapshot["checks"] = json!(checks);
    snapshot["distance_m"] = json!(totals.distance_m * if returning { 2.0 } else { 1.0 });
    snapshot["ascent_m"] = json!(if returning {
        totals.ascent_m.zip(totals.descent_m).map(|(a, b)| a + b)
    } else {
        totals.ascent_m
    });
    let weights = importance(&fixes);
    let preview: Vec<_> = keep_most_important(&weights, 64)
        .iter()
        .map(|&i| (fixes[i].lon, fixes[i].lat))
        .collect();
    let follow: Vec<_> = keep_most_important(&weights, 9999)
        .iter()
        .map(|&i| (fixes[i].lon, fixes[i].lat, fixes[i].ele))
        .collect();
    let points: Vec<_> = fixes.iter().map(|f| (f.lon, f.lat)).collect();
    Some(Prepared {
        snapshot: snapshot.to_string(),
        geom: json!({"type":"LineString","coordinates":points}).to_string(),
        preview: serde_json::to_string(&preview).ok()?,
        follow: serde_json::to_string(&follow).ok()?,
    })
}

/// Hide the current public version immediately while retaining the owner's draft.
pub async fn withdraw(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    hide(user, trip_uuid(&id)?, body(&request)?, false).await
}

/// Erase private and reviewed copies, including review receipts. Keep only an opaque tombstone.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    hide(user, trip_uuid(&id)?, body(&request)?, true).await
}

async fn hide(user: User, id: Uuid, Revision { revision }: Revision, erase: bool) -> laravel::Result<Response> {
    db::transaction(async |_| {
        lock(&user).await?;
        let answer = || private_json(StatusCode::OK, json!({"id":id,"revision":revision}));
        if previous(user.id, id, revision).await?.is_none() {
            // A repeated erase and an id outside this account give the same receipt, made only from the request.
            laravel::abort_if(!erase, 404)?;
            return Ok(answer());
        }
        db::query!(
            "UPDATE contributed_routes SET withdrawn = true, published_version = NULL, updated_at = now()
              WHERE id = {id}"
        )
        .statement()
        .await?;
        if erase {
            db::query!(
                "UPDATE contributed_routes SET latest_version = NULL, deleted_at = now(), owner_id = NULL
                  WHERE id = {id}"
            )
            .statement()
            .await?;
            db::query!("DELETE FROM contributed_route_versions WHERE route_id = {id}")
                .delete()
                .await?;
        } else {
            // A later resubmission clears withdrawn. It must not reopen earlier versions through the log.
            db::query!(
                "DELETE FROM route_review_actions x USING contributed_route_versions v
                         WHERE x.version_id = v.id AND v.route_id = {id}"
            )
            .delete()
            .await?;
        }
        Ok(answer())
    })
    .await
}
