//! Submission receipts, administrator alerts and decisions. Jobs carry identifiers only. Re-read the item, account, ban
//! and administrator status at delivery so old jobs cannot disclose a withdrawn submission.

mod changes;
mod photos;
pub(crate) mod preview;

use laravel::db::{self, Json};
use laravel::mail::{self, Address, Attachment, Mailable, Message};
use laravel::queue::{Queueable, job};
use laravel::str::Uuid;
use laravel::view::data;

use crate::http::handlers::admin::reviews;
use crate::mail::Header;
use crate::support::public_pages::PublicPage;
use crate::support::route_changes::{self, Place};
use crate::support::route_suggestions::{self, Read};
use crate::support::{Locale, community, map_link};

/// A new route, or a suggestion for a published one, gets a submitter receipt and independent administrator alerts after
/// commit. The two kinds share their numbers, so a job needs to name only one.
pub async fn submitted(version_id: i64) -> laravel::Result<()> {
    schedule(Some(version_id), None, "pending").await
}

/// Queue a receipt and administrator alerts for a new report. Its text and location never appear in the email.
pub async fn reported(id: Uuid) -> laravel::Result<()> {
    schedule(None, Some(id), "pending").await
}

/// Notify the submitter of the decision, and the owner once an edit is public. The number is that of the new version when
/// something was published, and otherwise of what was sent.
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
              WHERE v.id = {version} AND u.banned_at IS NULL
             UNION ALL
             SELECT u.id, 'received' FROM route_suggestions s JOIN users u ON u.id = s.submitted_by
              WHERE s.id = {version} AND u.banned_at IS NULL
             UNION ALL
             SELECT u.id, 'received' FROM route_reports p JOIN users u ON u.id=p.owner_id
              WHERE p.id={report}::uuid AND u.banned_at IS NULL"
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
              WHERE id = {version} AND base_revision IS NOT NULL AND submitted_by IS NOT NULL AND {status} <> 'removed'
             UNION
             SELECT submitted_by, {status}::text FROM route_suggestions
              WHERE id = {version} AND submitted_by IS NOT NULL AND {status} = 'rejected'"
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
            photos: None,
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

/// Send one private explanation per uploader and route after a successful batch.
pub(crate) async fn photos_decided(recipient: i64, photos: Vec<Uuid>, approved: bool) -> laravel::Result<()> {
    if laravel::config().mail.default.eq_ignore_ascii_case("log") {
        return Ok(());
    }
    db::after_commit(async move || {
        let job = SendReviewNotice {
            recipient,
            photos: Some(photos),
            version: None,
            report: None,
            status: if approved { "photo_approved" } else { "photo_declined" }.into(),
        };
        if let Err(error) = job.dispatch().await {
            laravel::report(error);
        }
        Ok(())
    })
    .await
}

/// A queued notification. The stored event contains no addresses, notes, places or title.
#[derive(Clone, Queueable)]
pub struct SendReviewNotice {
    recipient: i64,
    photos: Option<Vec<Uuid>>,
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
    preview: Option<Json<preview::Preview>>,
    places_before: Option<Json<Vec<Place>>>,
    places: Option<Json<Vec<Place>>>,
    line_changed: bool,
    amendment: bool,
    changes: Option<Json<changes::Revision>>,
}

/// A suggestion that waits or was declined, for its sender or an administrator, as the route it would give. The picture
/// shows what it changes.
async fn suggestion(id: i64, recipient: i64, alert: bool) -> laravel::Result<Option<Event>> {
    let held = route_suggestions::find(id, Read::Outline).await?;
    let Some(held) = held.filter(|held| alert || held.sender == Some(recipient)) else {
        return Ok(None);
    };
    let wanted = held.as_suggested()?;
    Ok(Some(Event {
        preview: serde_json::from_value(serde_json::json!({"line": held.preview(), "photos": []}))?,
        places_before: Some(Json(route_changes::places(&held.now)?)),
        places: Some(Json(route_changes::places(&wanted)?)),
        line_changed: held.has_line(),
        // The owner's own new version is told of as a submission of theirs.
        amendment: held.editor.is_some(),
        changes: None,
        title: wanted["title"].as_str().map(str::to_owned),
        distance_m: wanted["distance_m"].as_f64(),
        sender: held.username.filter(|_| alert),
        locale: held.locale,
        status: held.status,
        route_id: held.route,
        reason: held.reason,
    }))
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
        let event = if let Some(photos) = &self.photos {
            let ids = serde_json::json!(photos).to_string();
            db::query!("SELECT p.review_locale AS locale,CASE WHEN p.review='accepted' THEN 'photo_approved' ELSE 'photo_declined' END AS status,p.subject AS route_id,r.title,p.review_reason AS reason,
                        NULL::text AS sender,NULL::float8 AS distance_m,NULL::jsonb AS preview,NULL::jsonb AS places_before,NULL::jsonb AS places,true AS line_changed,false AS amendment,NULL::jsonb AS changes
                        FROM route_photos p LEFT JOIN public_contributed_routes r ON p.target='community' AND r.route_id=p.subject
                        WHERE p.owner_id={recipient} AND (
                            (p.review='rejected' AND p.review_reason IS NOT NULL)
                            OR (p.review='accepted' AND EXISTS(SELECT 1 FROM published_route_photos visible WHERE visible.id=p.id)))
                        AND p.id IN (SELECT value::uuid FROM jsonb_array_elements_text({ids}::jsonb))
                        ORDER BY p.created_at DESC LIMIT 1").select_one_as::<Event>().await?
        } else if let Some(version) = self.version {
            let approved = expected == "accepted";
            let removed = expected == "removed";
            // A later revision does not invalidate the notice of an approval: two can be approved together.
            // On removal only the owner hears about the decision, with the last public preview.
            let event = db::query!(
                "SELECT CASE WHEN {recipient} = r.owner_id AND v.submitted_by IS DISTINCT FROM r.owner_id
                            THEN coalesce((SELECT x.locale FROM contributed_route_versions x
                                            WHERE x.route_id = r.id AND x.status = 'accepted'
                                              AND (x.base_revision IS NULL OR x.submitted_by = r.owner_id)
                                            ORDER BY x.revision DESC LIMIT 1), v.locale)
                            ELSE v.locale END AS locale,
                        CASE WHEN r.removed THEN 'removed' ELSE v.status END AS status,
                        r.id AS route_id, shown.title,
                        coalesce(v.reason, CASE WHEN s.submitted_by = {recipient} THEN s.reason END) AS reason,
                        CASE WHEN {alert} THEN u.username
                             WHEN {approved} AND v.base_revision IS NOT NULL THEN v.metadata->>'editor' END AS sender,
                        (shown.metadata->>'distance_m')::float8 AS distance_m,
                        jsonb_build_object(
                            'line', shown.preview,
                            'photos', ARRAY(SELECT jsonb_build_array(f.lon,f.lat,
                                                base.id IS NULL OR f.edition=shown.id OR
                                                (f.updated_at > base.reviewed_at AND f.updated_at <= shown.reviewed_at))
                                            FROM published_route_photos f
                                            WHERE {approved} AND f.subject=r.id AND f.target='community'
                                              AND f.lon IS NOT NULL
                                            ORDER BY f.created_at DESC,f.id LIMIT 100)
                        ) AS preview,
                        base.metadata->'places' AS places_before, shown.metadata->'places' AS places,
                        base.id IS NULL OR base.snapshot->'segments' IS DISTINCT FROM v.snapshot->'segments' AS line_changed,
                        v.base_revision IS NOT NULL AND NOT own_version AND NOT r.removed AS amendment,
                        CASE WHEN base.id IS NOT NULL AND NOT own_version THEN jsonb_build_object(
                            'before',base.metadata, 'after',v.metadata,
                            'previous',base.revision, 'revision',v.revision,
                            'old_points',ST_NPoints(base.geom), 'points',ST_NPoints(v.geom),
                            'line_changed',base.snapshot->'segments' IS DISTINCT FROM v.snapshot->'segments'
                        ) END AS changes
                   FROM contributed_routes r JOIN contributed_route_versions v ON v.route_id = r.id
                   JOIN contributed_route_versions shown ON shown.id = CASE WHEN {removed} THEN r.published_version ELSE v.id END
                   LEFT JOIN users owner ON owner.id = r.owner_id
                   JOIN users u ON u.id = CASE WHEN {removed} OR v.base_revision IS NULL THEN r.owner_id ELSE v.submitted_by END
                   LEFT JOIN route_suggestions s ON s.subject = r.id AND s.result = v.revision
                  CROSS JOIN LATERAL (SELECT v.metadata->'editor' IS NULL AND v.submitted_by IS NOT DISTINCT FROM r.owner_id) o(own_version)
                   LEFT JOIN contributed_route_versions base ON {approved} AND base.route_id = r.id
                         AND base.revision = v.base_revision AND base.status = 'accepted'
                  WHERE v.id = {version} AND NOT r.withdrawn AND r.deleted_at IS NULL AND u.banned_at IS NULL AND owner.banned_at IS NULL
                    AND CASE WHEN {approved} THEN r.published_version IS NOT NULL AND v.revision >= r.history_from
                             ELSE v.id = r.latest_version END
                    AND ({alert} OR u.id = {recipient} OR ({approved} AND r.owner_id = {recipient}))"
            )
            .select_one_as::<Event>()
            .await?;
            match event {
                Some(event) => Some(event),
                None => suggestion(version, recipient, alert).await?,
            }
        } else {
            let report = self.report;
            db::query!(
                "SELECT p.locale, p.status, p.route_id, NULL::text AS title, p.reason,
                        NULL::text AS sender, NULL::float8 AS distance_m, NULL::jsonb AS preview,
                        NULL::jsonb AS places_before, NULL::jsonb AS places, true AS line_changed, false AS amendment, NULL::jsonb AS changes
                   FROM route_reports p JOIN users u ON u.id = p.owner_id
                  WHERE p.id = {report}::uuid AND u.banned_at IS NULL AND ({alert} OR p.owner_id = {recipient})"
            )
            .select_one_as::<Event>()
            .await?
        };
        let Some(mut event) = event else {
            return Ok(());
        };
        if expected != event.status {
            return Ok(());
        }
        // Read the recipient’s language with the delivery check so alerts need no extra query.
        let Some((email, name, language)) = db::query!(
            "SELECT email, name, friend_mail_locale FROM users
              WHERE id = {recipient} AND banned_at IS NULL AND (NOT {alert} OR is_admin)"
        )
        .select_one_as::<(String, String, Option<String>)>()
        .await?
        else {
            return Ok(());
        };
        if alert {
            event.locale = language.unwrap_or_default();
        }
        let cards = if expected == "photo_approved" {
            let cards = photos::cards(&mut event, recipient, self.photos.as_deref().unwrap_or_default()).await?;
            if cards.is_empty() {
                return Ok(());
            }
            cards
        } else {
            vec![]
        };
        // Only the simplified line and visible marker positions enter the PNG. No trip read or photo bytes.
        let image = if let Some(Json(mut preview)) = event.preview.take() {
            let highlight_line = event.line_changed;
            let places = |list: Option<Json<Vec<Place>>>| list.map(|Json(places)| places);
            preview.mark(
                places(event.places_before.take()),
                places(event.places.take()).unwrap_or_default(),
            );
            let bytes = laravel::task::spawn_blocking(move || preview.render(highlight_line)).await??;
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
        mail::to(Address::new(email).with_name(name))
            .send(ReviewNotice {
                event,
                alert,
                image,
                cards,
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
    cards: Vec<photos::Card>,
    bounds: Option<[f64; 4]>,
}

impl Mailable for ReviewNotice {
    fn build(&self) -> laravel::Result<Message> {
        let event = &self.event;
        let locale = Locale::from_code(&event.locale).unwrap_or(Locale::Nb);
        let report = event.title.is_none();
        let on_map = || match self.bounds {
            Some(bounds) => map_link::to_route(event.route_id, bounds),
            None => format!("{}?r={}", PublicPage::Map.path(), event.route_id),
        };
        let (title, body, button, path) = if event.status == "photo_approved" {
            (
                locale.t("mail.reviews.photo_approved"),
                locale.t("mail.reviews.photo_live"),
                locale.t("mail.reviews.map"),
                on_map(),
            )
        } else if event.status == "photo_declined" {
            (
                locale.t("mail.reviews.photo_declined"),
                locale.t("mail.reviews.photo_feedback"),
                locale.t("mail.reviews.map"),
                on_map(),
            )
        } else if self.alert && report {
            (
                locale.t("mail.reviews.alert"),
                locale.t("mail.reviews.waiting"),
                locale.t("mail.reviews.review"),
                reviews::PATH.to_string(),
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
        } else if report && event.status == "pending" {
            (
                locale.t("mail.reviews.report_received"),
                locale.t("mail.reviews.report_waiting"),
                locale.t("mail.reviews.map"),
                on_map(),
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
        let mut cards = Vec::new();
        for (i, card) in self.cards.iter().enumerate() {
            let id = laravel::str::uuid().to_string();
            message = message.embed(id.clone(), card.image.clone());
            let map = if let Some(image) = &card.map {
                let cid = laravel::str::uuid().to_string();
                message = message.embed(cid.clone(), image.clone());
                Some(format!("cid:{cid}"))
            } else {
                None
            };
            let label = locale
                .t("community.photos.photo")
                .replace("{number}", &(i + 1).to_string())
                .replace("{total}", &self.cards.len().to_string());
            let location = card.metres.map_or_else(
                || locale.t("community.photos.unplaced").to_owned(),
                |m| {
                    locale
                        .t("community.photos.distance")
                        .replace("{distance}", &distance(locale, m))
                },
            );
            cards.push(
                serde_json::json!({"image":format!("cid:{id}"),"map":map,"label":label,"location":location,
                "description":card.description}),
            );
        }
        let changes = event.changes.as_ref().map(|Json(revision)| revision.summary(locale));
        let header = if !report && event.status == "accepted" {
            Header::Summit
        } else {
            Header::Trailhead
        };
        Ok(header.render(
            message,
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
                changes, cards,
                preview, preview_alt => locale.t("mail.reviews.preview"),
                photo_alt => locale.t("mail.reviews.photo"), map_alt => locale.t("mail.reviews.photo_map"),
                reason => if self.alert { None } else { event.reason.as_deref() },
                reason_label => locale.t("mail.reviews.feedback"),
                fallback => locale.t("mail.reset.fallback"),
            },
        ))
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
