//! Submission receipts, administrator alerts and decisions. Jobs carry identifiers only. Re-read the item, account, ban
//! and administrator status at delivery so old jobs cannot disclose a withdrawn submission.

mod changes;
mod preview;

use laravel::db::{self, Json};
use laravel::mail::{self, Attachment, Mailable, Message};
use laravel::queue::{Queueable, job};
use laravel::str::Uuid;
use laravel::view::{data, view};

use crate::http::handlers::admin::reviews;
use crate::models::User;
use crate::support::public_pages::PublicPage;
use crate::support::{Locale, community, map_link};

/// A new or revised route gets a submitter receipt and independent administrator alerts after commit.
pub async fn submitted(version_id: i64) -> laravel::Result<()> {
    schedule(Some(version_id), None, "pending").await
}

/// Queue an alert for a new report. Its text and location never appear in the email.
pub async fn reported(id: Uuid) -> laravel::Result<()> {
    schedule(None, Some(id), "pending").await
}

/// Notify the submitter of the decision, and the owner once an edit is public.
pub(crate) async fn decided(version: i64, status: &'static str) -> laravel::Result<()> {
    schedule(Some(version), None, status).await
}

/// Notify the reporter of a decision on their observation.
pub(crate) async fn moderated(id: Uuid, status: &'static str) -> laravel::Result<()> {
    schedule(None, Some(id), status).await
}

async fn schedule(version: Option<i64>, report: Option<Uuid>, status: &'static str) -> laravel::Result<()> {
    if laravel::config().mail.default.eq_ignore_ascii_case("log") {
        return Ok(());
    }
    db::after_commit(async move || {
        if let Err(error) = enqueue(version, report, status).await {
            laravel::report(error);
        }
        Ok(())
    })
    .await
}

/// Fan out once. Each mailbox has its own retries and never sees another recipient.
async fn enqueue(version: Option<i64>, report: Option<Uuid>, status: &'static str) -> laravel::Result<()> {
    let recipients = if status == "pending" {
        // UNION ALL keeps both messages when the person submitting a route also reviews routes.
        db::query!(
            "SELECT id, 'pending' FROM users WHERE is_admin AND banned_at IS NULL
             UNION ALL
             SELECT u.id, 'received' FROM contributed_routes r
               JOIN contributed_route_versions v ON v.id = r.latest_version
               JOIN users u ON u.id = CASE WHEN v.base_revision IS NULL THEN r.owner_id ELSE v.submitted_by END
              WHERE v.id = {version} AND u.banned_at IS NULL"
        )
        .select_as::<(i64, String)>()
        .await?
    } else if let Some(version) = version {
        // The owner's own edits have a single recipient. A refusal belongs to the editor alone.
        db::query!(
            "SELECT r.owner_id, {status}::text FROM contributed_routes r
               JOIN contributed_route_versions v ON v.route_id = r.id
              WHERE v.id = {version} AND r.owner_id IS NOT NULL
                AND (v.base_revision IS NULL OR {status} IN ('accepted', 'removed'))
             UNION
             SELECT submitted_by, {status}::text FROM contributed_route_versions
              WHERE id = {version} AND base_revision IS NOT NULL AND submitted_by IS NOT NULL AND {status} <> 'removed'"
        )
        .select_as::<(i64, String)>()
        .await?
    } else {
        db::query!("SELECT owner_id, {status}::text FROM route_reports WHERE id = {report}::uuid")
            .select_as::<(i64, String)>()
            .await?
    };
    for (recipient, status) in recipients {
        let job = SendReviewNotice {
            recipient,
            version,
            report,
            status,
        };
        if let Err(error) = job.dispatch().await {
            laravel::report(error);
        }
    }
    Ok(())
}

/// A queued notification. The stored event contains no addresses, notes, places or title.
#[derive(Clone, Queueable)]
pub struct SendReviewNotice {
    recipient: i64,
    version: Option<i64>,
    report: Option<Uuid>,
    status: String,
}

#[derive(db::FromRow)]
struct Event {
    locale: String,
    status: String,
    route_id: Uuid,
    title: Option<String>,
    reason: Option<String>,
    sender: Option<String>,
    distance_m: Option<f64>,
    preview: Option<Json<Vec<(f64, f64)>>>,
    amendment: bool,
    changes: Option<Json<changes::Revision>>,
}

#[job(tries = 4, backoff = [10.seconds(), 60.seconds(), 300.seconds()])]
impl SendReviewNotice {
    /// Stale alerts are harmlessly dropped. The administrator still has a live count in the panel.
    pub async fn handle(self) -> laravel::Result<()> {
        if laravel::config().mail.default.eq_ignore_ascii_case("log") {
            return Ok(());
        }
        let alert = self.status == "pending";
        let expected = if self.status == "received" {
            "pending"
        } else {
            &self.status
        };
        let recipient = self.recipient;
        let event = if let Some(version) = self.version {
            let approved = expected == "accepted";
            let removed = expected == "removed";
            // A new pending edit does not invalidate an approval notice for the published version.
            // On removal only the owner hears about the decision, with the last public preview.
            db::query!(
                "SELECT CASE WHEN {recipient} = r.owner_id AND v.submitted_by IS DISTINCT FROM r.owner_id
                            THEN coalesce((SELECT x.locale FROM contributed_route_versions x
                                            WHERE x.route_id = r.id AND x.status = 'accepted'
                                              AND (x.base_revision IS NULL OR x.submitted_by = r.owner_id)
                                            ORDER BY x.revision DESC LIMIT 1), v.locale)
                            ELSE v.locale END AS locale,
                        CASE WHEN r.removed THEN 'removed' ELSE v.status END AS status,
                        r.id AS route_id, shown.title, v.reason,
                        CASE WHEN {alert} THEN u.username
                             WHEN {approved} AND v.base_revision IS NOT NULL THEN v.metadata->>'editor' END AS sender,
                        (shown.metadata->>'distance_m')::float8 AS distance_m, shown.preview,
                        v.base_revision IS NOT NULL AND NOT r.removed AS amendment,
                        CASE WHEN base.id IS NOT NULL THEN jsonb_build_object(
                            'before',base.metadata, 'after',v.metadata,
                            'previous',base.revision, 'revision',v.revision,
                            'old_points',ST_NPoints(base.geom), 'points',ST_NPoints(v.geom),
                            'line_changed',base.snapshot->'segments' IS DISTINCT FROM v.snapshot->'segments'
                        ) END AS changes
                   FROM contributed_routes r JOIN contributed_route_versions v ON v.route_id = r.id
                   JOIN contributed_route_versions shown ON shown.id = CASE WHEN {removed} THEN r.published_version ELSE v.id END
                   JOIN users owner ON owner.id = r.owner_id AND owner.banned_at IS NULL
                   JOIN users u ON u.id = CASE WHEN {removed} OR v.base_revision IS NULL THEN r.owner_id ELSE v.submitted_by END
                   LEFT JOIN contributed_route_versions base ON {approved} AND base.route_id = r.id
                         AND base.revision = v.base_revision AND base.status = 'accepted'
                  WHERE v.id = {version} AND NOT r.withdrawn AND r.deleted_at IS NULL AND u.banned_at IS NULL
                    AND v.id = CASE WHEN {approved} THEN r.published_version ELSE r.latest_version END
                    AND ({alert} OR u.id = {recipient} OR ({approved} AND r.owner_id = {recipient}))"
            )
            .select_one_as::<Event>()
            .await?
        } else {
            let report = self.report;
            db::query!(
                "SELECT p.locale, p.status, p.route_id, NULL::text AS title, p.reason,
                        NULL::text AS sender, NULL::float8 AS distance_m, NULL::jsonb AS preview,
                        false AS amendment, NULL::jsonb AS changes
                   FROM route_reports p JOIN users u ON u.id = p.owner_id
                  WHERE p.id = {report}::uuid AND u.banned_at IS NULL AND ({alert} OR p.owner_id = {recipient})"
            )
            .select_one_as::<Event>()
            .await?
        };
        let Some(mut event) = event else {
            return Ok(());
        };
        let Some(user) = User::find(self.recipient as u64).await? else {
            return Ok(());
        };
        if user.is_banned() || expected != event.status || (alert && !user.is_admin) {
            return Ok(());
        }
        // Only the precomputed, at-most-64-point submitted line is ever drawn. No trip read or public image URL.
        let image = if let Some(Json(points)) = event.preview.take() {
            let bytes = laravel::task::spawn_blocking(move || preview::render(&points)).await??;
            Some(Attachment::from_bytes(bytes, "turlink.png"))
        } else {
            None
        };
        // Where the button to the map goes. Without a place the address still opens the route on the website.
        let bounds = if !alert && (self.report.is_some() || event.status == "accepted") {
            community::bounds(event.route_id).await.unwrap_or_else(|error| {
                laravel::report(error);
                None
            })
        } else {
            None
        };
        mail::to(&user)
            .send(ReviewNotice {
                event,
                alert,
                image,
                bounds,
            })
            .await?;
        Ok(())
    }
}

/// Branded, localized notification with a plain-text alternative generated from the same template.
pub struct ReviewNotice {
    event: Event,
    alert: bool,
    image: Option<Attachment>,
    bounds: Option<[f64; 4]>,
}

impl Mailable for ReviewNotice {
    fn build(&self) -> laravel::Result<Message> {
        let event = &self.event;
        let locale = if self.alert {
            Locale::Nb
        } else {
            Locale::from_code(&event.locale).unwrap_or(Locale::Nb)
        };
        let report = event.title.is_none();
        let on_map = || match self.bounds {
            Some(bounds) => map_link::to_route(event.route_id, bounds),
            None => format!("{}?r={}", PublicPage::Map.path(), event.route_id),
        };
        let (title, body, button, path) = if self.alert && report {
            (
                locale.t("mail.reviews.alert"),
                locale.t("mail.reviews.waiting"),
                locale.t("mail.reviews.review"),
                format!("{}?kind=reports", reviews::PATH),
            )
        } else if self.alert {
            (
                locale.t("mail.reviews.route_alert"),
                locale.t("mail.reviews.route_waiting"),
                locale.t("mail.reviews.route_review"),
                format!("{}?q={}", reviews::PATH, event.route_id),
            )
        } else if event.amendment {
            let (title, body) = match event.status.as_str() {
                "pending" => (
                    locale.t("mail.reviews.edit_received"),
                    locale.t("mail.reviews.edit_waiting"),
                ),
                "accepted" => (
                    locale.t("mail.reviews.edit_published"),
                    locale.t("mail.reviews.edit_live"),
                ),
                _ => (
                    locale.t("mail.reviews.edit_reviewed"),
                    locale.t("mail.reviews.edit_declined"),
                ),
            };
            (
                title,
                body,
                locale.t("mail.reviews.view_route"),
                format!("{}?r={}", PublicPage::Map.path(), event.route_id),
            )
        } else if event.status == "pending" {
            (
                locale.t("mail.reviews.received"),
                locale.t("mail.reviews.confirmation"),
                locale.t("mail.reviews.submissions"),
                format!("{}#submissions", PublicPage::Gpx.path()),
            )
        } else if report {
            let body = match event.status.as_str() {
                "accepted" => locale.t("mail.reviews.report_accepted"),
                "resolved" => locale.t("mail.reviews.report_resolved"),
                _ => locale.t("mail.reviews.report_rejected"),
            };
            (
                locale.t("mail.reviews.report"),
                body,
                locale.t("mail.reviews.map"),
                on_map(),
            )
        } else if event.status == "accepted" {
            (
                locale.t("mail.reviews.published"),
                locale.t("mail.reviews.thanks"),
                locale.t("mail.reviews.view"),
                on_map(),
            )
        } else {
            let body = if event.status == "removed" {
                locale.t("mail.reviews.removed")
            } else {
                locale.t("mail.reviews.rejected")
            };
            (
                locale.t("mail.reviews.decision"),
                body,
                locale.t("mail.reviews.library"),
                format!("{}#submissions", PublicPage::Gpx.path()),
            )
        };
        let url = format!(
            "{}{}",
            laravel::config().app.url.trim_end_matches('/'),
            locale.path(&path)
        );
        let subject = match &event.title {
            Some(name) if event.status == "pending" => format!("{title} – {name}"),
            _ => title.to_owned(),
        };
        let mut message = Message::new().subject(subject);
        let mut preview = None;
        if let Some(image) = &self.image {
            let cid = laravel::str::uuid().to_string();
            preview = Some(format!("cid:{cid}"));
            message = message.embed(cid, image.clone());
        }
        let changes = event.changes.as_ref().map(|Json(revision)| revision.summary(locale));
        Ok(message.view(view(
            "mail.route-review",
            data! {
                lang => locale.code(), title, body, button, url,
                name => event.title.as_deref(),
                sender => event.sender.as_deref(),
                sender_label => if event.amendment && !self.alert {
                    locale.t("mail.reviews.editor")
                } else {
                    locale.t("mail.reviews.sender")
                },
                distance => event.distance_m.map(|m| distance(locale, m)),
                changes,
                preview, preview_alt => locale.t("mail.reviews.preview"),
                reason => if self.alert { None } else { event.reason.as_deref() },
                fallback => locale.t("mail.reset.fallback"),
            },
        )))
    }
}

/// Match the editor's decimal separator while keeping short routes legible.
fn distance(locale: Locale, metres: f64) -> String {
    if metres < 1000.0 {
        return locale.t("units.metres").replace("{value}", &format!("{metres:.0}"));
    }
    let mut km = format!("{:.2}", metres / 1000.0);
    if locale != Locale::En {
        km = km.replace('.', ",");
    }
    locale.t("units.kilometres").replace("{value}", &km)
}
