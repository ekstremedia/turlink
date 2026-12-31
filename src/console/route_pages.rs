//! One-time rollout of searchable route pages, resumable after a failed send.

use laravel::console::{Console, command};
use laravel::{db, mail};

use crate::mail::RouteSearchNotice;
use crate::support::Locale;

/// Notify each current uploader once. Logging a message or queueing a job is insufficient to open a page.
#[command("routes:notify-search", isolated)]
pub async fn notify(console: &mut Console) -> laravel::Result<u8> {
    if matches!(
        laravel::config().mail.default.to_ascii_lowercase().as_str(),
        "log" | "friend-demo"
    ) {
        console.error("Configure a delivery mailer before notifying route uploaders.");
        return Ok(1);
    }
    let mut sent = 0;
    let mut failed = 0;
    let owners = db::query!(
        "SELECT DISTINCT r.owner_id FROM contributed_routes r
           JOIN public_contributed_routes p ON p.route_id=r.id
          WHERE r.awaiting_search_notice AND r.owner_id IS NOT NULL"
    )
    .select_as::<i64>()
    .await?;
    for owner in owners {
        // Fetch only the current recipient, after any intervening withdrawal or ban.
        let Some((email, language)) = db::query!(
            "SELECT u.email, coalesce(u.friend_mail_locale, v.locale)
               FROM users u JOIN contributed_routes r ON r.owner_id=u.id
               JOIN public_contributed_routes p ON p.route_id=r.id JOIN contributed_route_versions v ON v.id=p.id
              WHERE u.id={owner} AND u.banned_at IS NULL AND r.awaiting_search_notice
              ORDER BY p.id DESC LIMIT 1"
        )
        .select_one_as::<(String, String)>()
        .await?
        else {
            continue;
        };
        let locale = Locale::from_code(&language).unwrap_or(Locale::Nb);
        if mail::to(&email).send(RouteSearchNotice { locale }).await.is_err() {
            failed += 1;
            continue;
        }
        let released = db::query!(
            "UPDATE contributed_routes SET awaiting_search_notice=false
              WHERE owner_id={owner} AND awaiting_search_notice
                AND EXISTS (SELECT 1 FROM users WHERE id={owner} AND email={email} AND banned_at IS NULL)"
        )
        .update()
        .await?;
        if released > 0 {
            sent += 1;
        } else {
            // An intervening change of address needs another run before these pages can open.
            failed += 1;
        }
    }
    console.line(format!("Uploaders notified: {sent}. Still pending: {failed}."));
    Ok(u8::from(failed != 0))
}
