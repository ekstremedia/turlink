//! Submission is a copy, never a grant on a private trip. Owners can replace, withdraw or erase it.
//! Moderation holds a separate pointer to the last accepted revision until another is approved.
pub mod revisions;

use std::collections::BTreeMap;

use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::civil::Date;
use laravel::validation::invalid;
use serde::Deserialize;
use serde_json::{Value, json};
use turlink_core::{
    Fix, Point, compute_stats, distance_between, find_spikes, importance_of_run, keep_most_important, trip_from_fixes,
};

use super::route_plans::{self, Place, Revision, RouteData, body, lock, text};
use super::{is_on, private_json, trips::trip_uuid};
use crate::models::{StoredFix, Trip, TripPlace, TripPoint, TripPolicy, User};
use crate::support::community::{climb, untimed};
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
            FROM owner_route_submissions r JOIN contributed_route_versions v ON v.id = r.visible_version
            WHERE r.owner_id = {owner} ORDER BY r.updated_at DESC, r.id"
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
        FROM owner_route_submissions r JOIN contributed_route_versions v ON v.id = r.visible_version
        WHERE r.id = {id} AND r.owner_id = {owner}"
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
    #[serde(default)]
    photo_ids: Vec<Uuid>,
    /// Only words sent here can go public. An omitted entry and `null` both mean no caption.
    #[serde(default)]
    photo_descriptions: BTreeMap<Uuid, Option<String>>,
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
    fn validate(&mut self, target: &Target) -> laravel::Result<()> {
        // An amendment inherits the published source before validation in Base::resolve.
        if !matches!(target, Target::Amend(_)) {
            self.route.credit = None;
            self.route.validate()?;
        }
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
        // Only an edit of the published version can qualify for the places-only exception in Base::apply.
        if (!self.walked && !matches!(target, Target::Amend(_)))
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
            || self.photo_ids.len() > 30
            || (!self.photo_ids.is_empty() && self.trip_id.is_none() && self.plan_id.is_none())
            || self.join_gaps && self.trip_id.is_none()
            || self.photo_descriptions.keys().any(|id| !self.photo_ids.contains(id))
        {
            invalid!("submission" => "api.error.invalid");
        }
        for text in self.photo_descriptions.values_mut() {
            *text = super::route_photos::described(text.take())?;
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
    /// version, compare the revision the owner could see just before it, as in owner_route_submissions. A rejected
    /// edit by another walker has its own number but leaves only its approved base visible to the owner.
    ///
    /// The source is left out: a plan or an earlier version decides it, whatever the request says. The owner's own
    /// submissions are few and have an index, and only those with the same title are compared in full.
    async fn repeated(&self, owner: u64, existing: Option<Uuid>, content: &Value) -> laravel::Result<Option<Value>> {
        let (title, terms, plan) = (&self.route.title, &self.terms, self.plan_id);
        let seen = self.revision;
        // Selecting other photos, or saying something else about one, changes the submission. Keep their ids out of the public snapshot.
        let mut selection = self.photo_ids.clone();
        selection.sort_unstable();
        let photos = json!(selection);
        let words = json!(self.photo_descriptions);
        db::query!(
            "SELECT jsonb_build_object('id', r.id, 'revision', v.revision)
               FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
              WHERE r.owner_id = {owner} AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL
                AND v.submitted_by = {owner} AND v.base_revision IS NULL
                AND v.status <> 'rejected' AND v.terms = {terms} AND v.title = {title}
                AND CASE WHEN {existing}::uuid IS NULL
                         THEN v.revision = 1 AND v.metadata->'credit' IS NOT DISTINCT FROM
                              (SELECT route->'credit' FROM route_plans WHERE id = {plan} AND owner_id = {owner})
                         ELSE r.id = {existing}::uuid AND {seen} = (
                              SELECT CASE WHEN p.submitted_by IS DISTINCT FROM {owner} AND p.status <> 'accepted'
                                          THEN coalesce(p.base_revision, p.revision) ELSE p.revision END
                                FROM contributed_route_versions p
                               WHERE p.route_id = r.id AND p.revision < v.revision
                               ORDER BY p.revision DESC LIMIT 1)
                    END
                AND v.snapshot - 'source' - 'credit' - 'checks' - 'distance_m' - 'ascent_m'
                    = {content}::jsonb - 'source'
                AND (SELECT coalesce(jsonb_agg(p.source_photo ORDER BY p.source_photo), '[]'::jsonb)
                       FROM route_photos p WHERE p.edition = v.id AND p.source_photo IS NOT NULL) = {photos}::jsonb
                AND NOT EXISTS (SELECT FROM route_photos p WHERE p.edition = v.id AND p.source_photo IS NOT NULL
                                  AND p.description IS DISTINCT FROM ({words}::jsonb->>p.source_photo::text))
              LIMIT 1"
        )
        .scalar::<Value>()
        .await
    }

    /// Resolve ancestry from stored versions, so renaming a copy cannot drop its licence or attribution. Returns the
    /// number of the new version and, for a new version of a route, what was stored of the one it was made from.
    async fn resolve(&mut self, owner: u64, existing: Option<Uuid>) -> laravel::Result<(i64, Option<Value>)> {
        let (mut revision, mut previous_snapshot) = (1, None);
        if let Some(id) = existing {
            laravel::abort_if(self.trip_id.is_some() || self.plan_id.is_some(), 422)?;
            let current = previous(owner, id, self.revision.or_abort(422)?).await?.or_abort(404)?;
            laravel::abort_if(current.removed || current.pending_edit, 409)?;
            let parent = RouteData::deserialize(&current.snapshot)?;
            let cut = parent.segments[0].get(self.cut()?).or_abort(422)?;
            laravel::abort_if(
                cut != self.route.segments[0] || self.route.places.iter().any(|p| !parent.places.contains(p)),
                422,
            )?;
            self.route.inherit(&parent);
            revision = next_revision(id).await?;
            previous_snapshot = Some(current.snapshot);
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
        Ok((revision, previous_snapshot))
    }

    /// Add the credit, any original byline and what the line gives to the content.
    async fn prepare_snapshot(
        &self,
        user: &User,
        mut snapshot: Value,
        base: Option<&revisions::Base>,
        previous: Option<Value>,
    ) -> laravel::Result<(Prepared, Vec<Uuid>)> {
        // Only a recording has times.
        let (trip, places) = if let Some(trip) = self.trip_id {
            let (fixes, places) = self.recording(user, trip).await?;
            (trip_from_fixes(&fixes), places)
        } else {
            (untimed(&self.route.segments), vec![])
        };
        // A copy keeps the source and the credit of its parent, whatever the request called it.
        snapshot["source"] = json!(self.route.source);
        if let Some(credit) = &self.route.credit {
            snapshot["credit"] = credit.clone();
        }
        if let Some(base) = base {
            base.apply(&mut snapshot, &user.username, self.walked)?;
        }
        let previous = base.map(|base| base.snapshot.clone()).or(previous);
        let prepared = laravel::task::spawn_blocking(move || prepare(trip, snapshot, previous))
            .await?
            .or_abort(422)?;
        Ok((prepared, places))
    }

    fn cut(&self) -> laravel::Result<std::ops::RangeInclusive<usize>> {
        let (first, last) = (self.from_index.or_abort(422)?, self.to_index.or_abort(422)?);
        laravel::abort_if(first >= last, 422)?;
        Ok(first..=last)
    }

    /// Use the current recording, with the same boundaries, heights and selected public places as the preview.
    async fn recording(&self, user: &User, id: Uuid) -> laravel::Result<(Vec<Fix>, Vec<Uuid>)> {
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
        // Match the private id as well as the submitted fields. Adjacent markers can share a position
        // and a kind but have different visibility, names or notes. The ids never enter the snapshot.
        let mut selected = Vec::new();
        if !self.route.places.is_empty() {
            let in_cut = place_filter(&stored, *cut.start(), *cut.end());
            let allowed: Vec<_> = TripPlace::of(&trip)
                .await?
                .into_iter()
                .filter(|p| p.visible_at(user.share_hide_ends_m) && in_cut(p.along_m))
                .map(|p| {
                    let place = Place {
                        kind: p.kind,
                        name: p.name,
                        note: p.note,
                        lat: p.lat,
                        lon: p.lon,
                    };
                    if self.route.places.contains(&place) {
                        selected.push(p.uuid);
                    }
                    place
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
        Ok((fixes, selected))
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
    pending_edit: bool,
    visible_version: i64,
}

async fn next_revision(id: Uuid) -> laravel::Result<i64> {
    // Erasing a former editor can remove declined drafts. Never reuse a number below the withdrawal boundary.
    db::query!(
        "SELECT greatest(history_from, (SELECT max(revision) + 1 FROM contributed_route_versions WHERE route_id = {id}))
           FROM contributed_routes WHERE id = {id}"
    )
    .scalar::<i64>()
    .await?
    .or_abort(409)
}

async fn previous(owner: u64, id: Uuid, revision: i64) -> laravel::Result<Option<Previous>> {
    // Wait for a competing review or submission before reading the owner's projection in a fresh snapshot.
    let locked = db::query!(
        "SELECT id FROM contributed_routes WHERE owner_id = {owner} AND id = {id} AND deleted_at IS NULL FOR UPDATE"
    )
    .scalar::<Uuid>()
    .await?;
    if locked.is_none() {
        return Ok(None);
    }
    let previous = db::query!(
        "SELECT v.revision, v.snapshot, r.removed, v.id AS visible_version,
                latest.status = 'pending' AND latest.base_revision IS NOT NULL AS pending_edit
           FROM contributed_routes r JOIN owner_route_submissions o ON o.id = r.id
           JOIN contributed_route_versions v ON v.id = o.visible_version
           JOIN contributed_route_versions latest ON latest.id = r.latest_version
        WHERE r.owner_id = {owner} AND r.id = {id} AND r.deleted_at IS NULL"
    )
    .select_one_as::<Previous>()
    .await?;
    laravel::abort_if(previous.as_ref().is_some_and(|v| v.revision != revision), 412)?;
    Ok(previous)
}

/// Start a new, private review.
pub async fn store(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Response> {
    submit(user, Target::New, body(&request)?).await
}

/// A resubmission can shorten the public copy. It can never reveal a previously hidden end.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    submit(user, Target::Owner(trip_uuid(&id)?), body(&request)?).await
}

enum Target {
    New,
    Owner(Uuid),
    Amend(Uuid),
}

async fn submit(user: User, target: Target, mut input: Submission) -> laravel::Result<Response> {
    laravel::abort_if(
        !laravel::feature::active(crate::features::contributed_routes_open).await?,
        403,
    )?;
    input.validate(&target)?;
    let owner = user.id;
    db::transaction(async |_| {
        lock(&user).await?;
        // An amendment normalizes its public places and change summary before we build the snapshot.
        let (existing, base) = match target {
            Target::New => (None, None),
            Target::Owner(id) => (Some(id), None),
            Target::Amend(id) => (Some(id), Some(revisions::Base::resolve(&mut input, id).await?)),
        };
        let content = input.content(&user)?;
        let (revision, previous) = if let Target::Amend(id) = target {
            (next_revision(id).await?, None)
        } else {
            // Before the daily limit or a check of a plan or walk that may have changed since.
            if let Some(sent) = input.repeated(owner, existing, &content).await? {
                return Ok(private_json(StatusCode::OK, sent));
            }
            input.resolve(owner, existing).await?
        };
        let base_revision = base.as_ref().map(|b| b.revision);
        // Count the submitter's own proposals, including edits to another walker's route.
        // Round up the time until the tenth newest submission leaves the rolling window.
        let wait = db::query!(
            "SELECT ceil(extract(epoch FROM created_at + interval '24 hours' - now()))::bigint
             FROM contributed_route_versions
             WHERE submitted_by = {owner} AND created_at > now() - interval '24 hours'
             ORDER BY created_at DESC OFFSET 9 LIMIT 1"
        )
        .scalar::<i64>()
        .await?;
        if let Some(seconds) = wait {
            return Err(laravel::abort(429).with_header("retry-after", seconds.to_string()));
        }
        let (Prepared {
            snapshot,
            geom,
            preview,
            follow,
        }, places) = input.prepare_snapshot(&user, content, base.as_ref(), previous).await?;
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
             (route_id, revision, snapshot, title, folded, activity, geom, preview, follow_line, locale, terms, submitted_by, base_revision)
             VALUES({id}, {revision}, {snapshot}::jsonb, {title}, {folded}, {activity},
             ST_SetSRID(ST_GeomFromGeoJSON({geom}::text), 4326),
             {preview}::jsonb, {follow}::jsonb, {locale}, {terms}, {owner}, {base_revision}) RETURNING id"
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
        if !input.photo_ids.is_empty() {
            let (kind, subject) = match (input.plan_id, input.trip_id) {
                (Some(plan), None) => ("plan", plan),
                (None, Some(trip)) => ("trip", trip),
                _ => laravel::abort!(422),
            };
            let words = json!(input.photo_descriptions);
            let chosen = super::route_photos::Chosen { photos: &input.photo_ids, descriptions: &words, places: &places };
            super::route_photos::submit(owner, kind, subject, id, version, chosen).await?;
        }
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

/// Only the submission pays for selecting the overview and follow vertices. No timestamp survives. `previous` is what
/// was stored of the version this one was made from, if it was made from one.
fn prepare(trip: turlink_core::Trip, mut snapshot: Value, previous: Option<Value>) -> Option<Prepared> {
    let returning = snapshot["finish"] == "return_same_way";
    let points: Vec<&Point> = trip.segments.iter().flat_map(|segment| &segment.points).collect();
    let totals = compute_stats(&trip).totals?;
    if totals.distance_m <= 0.0 {
        return None;
    }
    let mut checks = Vec::new();
    let legs = || {
        points.windows(2).map(|p| {
            (
                distance_between((p[0].lat, p[0].lon), (p[1].lat, p[1].lon)),
                p[0].time_ms.zip(p[1].time_ms).map(|(from, to)| to - from),
            )
        })
    };
    if legs().any(|(m, _)| m > 500.0) {
        checks.push("long_leg");
    }
    if legs().any(|(m, ms)| ms.is_some_and(|ms| ms > 0 && m * 1000.0 > 15.0 * ms as f64)) {
        checks.push("speed");
    }
    if !find_spikes(&trip).is_empty() {
        checks.push("spikes");
    }
    let ascent = climb(&trip, snapshot["finish"].as_str().unwrap_or_default());
    if ascent.is_none() {
        checks.push("no_height");
    }
    snapshot["checks"] = json!(checks);
    snapshot["distance_m"] = json!(totals.distance_m * if returning { 2.0 } else { 1.0 });
    snapshot["ascent_m"] = json!(ascent);
    // A recording's times are not stored with the route, so a version that goes the same way keeps its numbers.
    if let Some(previous) = previous.filter(|p| ["segments", "finish"].iter().all(|key| p[*key] == snapshot[*key])) {
        for key in ["distance_m", "ascent_m"] {
            snapshot[key] = previous[key].clone();
        }
    }
    let weights: Vec<f64> = trip
        .segments
        .iter()
        .flat_map(|segment| importance_of_run(&segment.points.iter().map(|p| (p.lat, p.lon)).collect::<Vec<_>>()))
        .collect();
    let preview: Vec<_> = keep_most_important(&weights, 64)
        .iter()
        .map(|&i| (points[i].lon, points[i].lat))
        .collect();
    let follow: Vec<_> = keep_most_important(&weights, 9999)
        .iter()
        .map(|&i| (points[i].lon, points[i].lat, points[i].ele))
        .collect();
    let line: Vec<_> = points.iter().map(|p| (p.lon, p.lat)).collect();
    Some(Prepared {
        snapshot: snapshot.to_string(),
        geom: json!({"type":"LineString","coordinates":line}).to_string(),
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
        let Some(current) = previous(user.id, id, revision).await? else {
            // A repeated erase and an id outside this account give the same receipt, made only from the request.
            laravel::abort_if(!erase, 404)?;
            return Ok(answer());
        };
        let visible = current.visible_version;
        let next = next_revision(id).await?;
        db::query!(
            "UPDATE contributed_routes SET withdrawn = true, published_version = NULL, updated_at = now(),
                    latest_version = {visible}, history_from = {next}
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
