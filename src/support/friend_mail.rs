//! The durable DEV mail queue. Only identifiers and delivery state are stored.

use laravel::db::{self, FromRow};
use laravel::mail::{self, Message, TransportOption};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::config::friend_mail::FriendMail;
use crate::http::handlers::friends;
use crate::support::locale::{Locale, text_key};
use crate::support::smtp::CatcherError;

const INVITATION_TO: &str = "invitation@turlink.invalid";
const REQUEST_TO: &str = "request@turlink.invalid";
const ACCEPTANCE_TO: &str = "acceptance@turlink.invalid";
/// The synthetic sender for every demo message.
pub(crate) const DEMO_FROM: &str = "demo@turlink.invalid";

/// Resolve the three fixed recipients before the transport starts its envelope.
pub(crate) fn recipient_kind(address: &str) -> Option<&'static str> {
    match address {
        INVITATION_TO => Some("invitation"),
        REQUEST_TO => Some("request"),
        ACCEPTANCE_TO => Some("accepted"),
        _ => None,
    }
}

/// Private transport metadata rechecks the queue claim and event immediately before the SMTP body.
#[derive(Serialize, Deserialize)]
pub(crate) struct DeliveryGuard {
    id: i64,
    recipient: i64,
    event: Option<i64>,
    claim: Uuid,
}

impl TransportOption for DeliveryGuard {
    const NAME: &'static str = "friend-demo.delivery";
}

impl DeliveryGuard {
    /// A deleted or banned account, retired event or expired claim cannot send to the catcher.
    pub(crate) async fn eligible(&self, to: &str) -> laravel::Result<bool> {
        let Self {
            id,
            recipient,
            event,
            claim,
        } = *self;
        let Some(kind) = recipient_kind(to) else {
            return Ok(false);
        };
        db::query!(
            "SELECT EXISTS(
                SELECT 1 FROM friend_mail_deliveries WHERE id = {id} AND recipient = {recipient}
                   AND kind = {kind} AND event_id IS NOT DISTINCT FROM {event} AND claim = {claim}
                   AND state = 'sending' AND due > statement_timestamp()
                   AND EXISTS(SELECT 1 FROM users WHERE id = {recipient} AND banned_at IS NULL)
                   AND (event_id IS NULL OR EXISTS(
                       SELECT 1 FROM activity_for({recipient}, 9223372036854775807, {event})
                   ))
             )"
        )
        .select_one_as::<bool>()
        .await
        .map(|allowed| allowed.unwrap_or(false))
    }
}

/// The rendered preview and the state of this account's recent send.
#[derive(Serialize)]
pub(crate) struct Invitation {
    to: &'static str,
    subject: &'static str,
    body: String,
    status: String,
}

#[derive(FromRow)]
struct InvitationState {
    locale: String,
    state: String,
}

impl Invitation {
    /// Use the sent language when checking a previous submission from another tab.
    pub(crate) async fn preview(viewer: u64, locale: Locale) -> laravel::Result<Self> {
        Self::as_of(cutoff().await?, viewer, locale).await
    }

    /// What `viewer` is told when results that ended at `cutoff` or before are forgotten.
    async fn as_of(cutoff: Timestamp, viewer: u64, locale: Locale) -> laravel::Result<Self> {
        let state = db::query!(
            "SELECT locale, state FROM friend_mail_deliveries
              WHERE recipient = {viewer} AND event_id IS NULL
                AND (state IN ('queued', 'sending', 'uncertain') OR COALESCE(completed_at, created_at) > {cutoff})"
        )
        .select_one_as::<InvitationState>()
        .await?;
        let locale = state
            .as_ref()
            .and_then(|s| Locale::from_code(&s.locale))
            .unwrap_or(locale);
        let (subject, body) = invitation_words(locale);
        Ok(Self {
            to: INVITATION_TO,
            subject,
            body,
            status: state.map_or_else(|| "ready".into(), |s| s.state),
        })
    }

    /// Concurrent clicks and retries observe the existing delivery. Uncertain deliveries stay visible
    /// until an operator inspects the catcher and resolves the outcome.
    pub(crate) async fn enqueue(viewer: u64, locale: Locale) -> laravel::Result<Self> {
        let language = locale.code();
        // One moment for both statements: a result whose hour ends between them would be kept by the first and
        // forgotten by the second, which would answer `ready` for an invitation that was not sent.
        let cutoff = cutoff().await?;
        db::query!(
            "INSERT INTO friend_mail_deliveries (recipient, kind, locale)
             VALUES ({viewer},'invitation',{language})
             ON CONFLICT (recipient) WHERE event_id IS NULL DO UPDATE
             SET locale = EXCLUDED.locale, created_at = clock_timestamp(), completed_at = NULL,
                 message_id = EXCLUDED.message_id, due = clock_timestamp(), state = 'queued', attempts = 0
             WHERE friend_mail_deliveries.state NOT IN ('queued', 'sending', 'uncertain')
               AND COALESCE(friend_mail_deliveries.completed_at, friend_mail_deliveries.created_at) <= {cutoff}"
        )
        .statement()
        .await?;
        Self::as_of(cutoff, viewer, locale).await
    }
}

/// The end of the hour an invitation's result is kept, by the clock that wrote it: the database's.
async fn cutoff() -> laravel::Result<Timestamp> {
    let cutoff = db::query!("SELECT statement_timestamp() - interval '1 hour'")
        .select_one_as::<Timestamp>()
        .await?;

    Ok(cutoff.expect("a row without a table"))
}

fn invitation_words(locale: Locale) -> (&'static str, String) {
    (
        locale.t("mail.demo.invitation_subject"),
        format!("{}\n\n{}", locale.t("mail.demo.invitation_body"), locale.url("/")),
    )
}

/// Successful localized web sign-in is the only persisted language signal. API sign-in has no locale.
pub(crate) async fn remember_language(viewer: u64, locale: Locale) {
    if laravel::config().mail.default.eq_ignore_ascii_case("log") {
        return;
    }
    let code = locale.code();
    if let Err(error) = db::query!(
        "UPDATE users SET friend_mail_locale = {code} WHERE id = {viewer} AND friend_mail_locale IS DISTINCT FROM {code}"
    )
    .statement()
    .await
    {
        laravel::report(error);
    }
}

#[derive(FromRow)]
struct Delivery {
    id: i64,
    recipient: i64,
    event_id: Option<i64>,
    kind: String,
    locale: Option<String>,
    attempts: i16,
    message_id: Uuid,
}

// Lock the recipient before touching activity so account erasure and its friendship cascade keep one lock order.
async fn stage_events() -> laravel::Result<()> {
    db::query!(
        "WITH recipients AS MATERIALIZED (
            SELECT a.id FROM social_activity a JOIN users u ON u.id = a.recipients[1] WHERE a.mail_pending
            ORDER BY a.id LIMIT 16 FOR KEY SHARE OF u SKIP LOCKED
         ), pending AS (
            SELECT a.id FROM social_activity a JOIN recipients r ON r.id = a.id WHERE a.mail_pending
            ORDER BY a.id FOR UPDATE OF a SKIP LOCKED
         ), staged AS (
            UPDATE social_activity a SET mail_pending = false FROM pending WHERE a.id = pending.id
            RETURNING a.id, a.recipients[1] AS recipient, a.kind
         )
         INSERT INTO friend_mail_deliveries (recipient, event_id, kind)
         SELECT recipient, id, kind FROM staged ON CONFLICT (recipient, event_id) DO NOTHING"
    )
    .statement()
    .await?;
    Ok(())
}

/// Run on a local queue worker. A claim is durable before SMTP begins so a crash cannot resend.
pub(crate) async fn deliver() -> laravel::Result<()> {
    let config = laravel::config();
    let settings = config.section::<FriendMail>();
    let Some((origin, _)) = settings.local() else {
        return Ok(());
    };

    // Staging and delivery are separate so a failed stage leaves existing queued mail runnable.
    let staged = stage_events().await;
    send_due(origin).await?;
    staged
}

async fn send_due(origin: &str) -> laravel::Result<()> {
    let claim = laravel::str::uuid();
    let Some(row) = db::query!(
        "WITH abandoned AS (
            UPDATE friend_mail_deliveries SET state = 'uncertain', claim = NULL, completed_at = clock_timestamp()
            WHERE id IN (
                SELECT id FROM friend_mail_deliveries WHERE state = 'sending' AND due <= statement_timestamp()
                ORDER BY due, id LIMIT 16 FOR UPDATE SKIP LOCKED
            )
         ), next AS (
            SELECT id FROM friend_mail_deliveries WHERE state = 'queued' AND due <= statement_timestamp()
            ORDER BY due, id LIMIT 1 FOR UPDATE SKIP LOCKED
         )
         UPDATE friend_mail_deliveries d SET state = 'sending', attempts = attempts + 1, claim = {claim},
             due = clock_timestamp() + interval '30 seconds'
         FROM next WHERE d.id = next.id
         RETURNING d.id, d.recipient, d.event_id, d.kind, d.locale, d.attempts, d.message_id"
    )
    .select_one_as::<Delivery>()
    .await?
    else {
        return Ok(());
    };

    let id = row.id;
    let message = match row.event_id {
        Some(event) => db::transaction(async |_| event_message(origin, &row, event).await).await,
        None => {
            let locale = row.locale.as_deref().and_then(Locale::from_code).unwrap_or(Locale::Nb);
            let (subject, body) = invitation_words(locale);
            Ok(Some((INVITATION_TO, subject, body)))
        }
    };
    let state = match message {
        Ok(Some((to, subject, body))) => {
            let email = Message::new()
                .from(DEMO_FROM)
                .subject(subject)
                .header("X-TurLink-Delivery", row.message_id.to_string())
                .text(body)
                .with(DeliveryGuard {
                    id,
                    recipient: row.recipient,
                    event: row.event_id,
                    claim,
                });
            match mail::to(to).mailer("friend-demo").send(email).await {
                Ok(_) => "sent",
                Err(error) => match error.downcast_ref::<CatcherError>() {
                    Some(CatcherError::Retry) if row.attempts < 3 => "queued",
                    Some(CatcherError::Uncertain) | None => "uncertain",
                    Some(CatcherError::Suppressed) => "suppressed",
                    _ => "failed",
                },
            }
        }
        Ok(None) => "suppressed",
        Err(_) if row.attempts < 3 => "queued",
        Err(_) => "failed",
    };
    let seconds = 5_i64.pow(u32::try_from(row.attempts).unwrap_or(1));
    db::query!(
        "UPDATE friend_mail_deliveries SET state = {state}, claim = NULL,
             completed_at = CASE WHEN {state} = 'queued' THEN NULL ELSE clock_timestamp() END,
             due = clock_timestamp() + {seconds}::bigint * interval '1 second'
         WHERE id = {id} AND state = 'sending' AND claim = {claim}"
    )
    .statement()
    .await?;
    Ok(())
}

async fn event_message(
    origin: &str,
    row: &Delivery,
    event: i64,
) -> laravel::Result<Option<(&'static str, &'static str, String)>> {
    let viewer = row.recipient;
    let Some(language) = db::query!(
        "SELECT COALESCE(friend_mail_locale, 'nb') FROM users WHERE id = {viewer}
         AND EXISTS (SELECT 1 FROM activity_for({viewer}, 9223372036854775807, {event}))"
    )
    .select_one_as::<String>()
    .await?
    else {
        return Ok(None);
    };
    let locale = Locale::from_code(&language).unwrap_or(Locale::Nb);
    let (to, subject, body) = match row.kind.as_str() {
        "request" => (
            REQUEST_TO,
            text_key("mail.demo.request_subject"),
            text_key("mail.demo.request_body"),
        ),
        "accepted" => (
            ACCEPTANCE_TO,
            text_key("mail.demo.accepted_subject"),
            text_key("mail.demo.accepted_body"),
        ),
        _ => return Ok(None),
    };
    Ok(Some((
        to,
        locale.t(subject),
        format!("{}\n\n{origin}{}", locale.t(body), locale.path(friends::PATH)),
    )))
}
