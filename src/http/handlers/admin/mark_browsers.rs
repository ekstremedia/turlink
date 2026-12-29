//! Opening a browser as simulated Mark, and signing it out again, DEV only (`support::mark_browser`). The
//! administrator stays on `localhost`; Mark's browser is on `127.0.0.1`, so the two keep separate cookies.

use laravel::db;
use laravel::prelude::*;
use serde_json::{Value, json};

use super::mark;
use crate::models::{Action, AdminAction, User};
use crate::support::Locale;
use crate::support::dev_site;
use crate::support::locale::text_key;
use crate::support::mark::{MarkDriver, Tool, Verified};
use crate::support::mark_browser::{self, MarkLinks};

/// Makes a one-use link for a browser to sign in as Mark with. JSON: `{url, token}`, and the token goes in the
/// body of a form posted to `url` (`handlers::admin::mark_entries`). It is answered once, as JSON, so that it is
/// in no page's props, history or flash. A refusal is `409` with `{message}`, a text key, or `{failure}`.
pub async fn store(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
    links: Inject<MarkLinks>,
    request: Request,
) -> laravel::Result<Response> {
    let host = request.header("host");
    let Some(mark_host) = dev_site::mark_host(host) else {
        laravel::abort!(404);
    };
    // A sign-in on the administrator's own host would take their place.
    if host == Some(mark_host.as_str()) {
        return Ok(refused(json!({ "message": text_key("admin.mark.browser_here") })));
    }
    if !mark_browser::supported() {
        return Ok(refused(json!({ "message": text_key("admin.mark.browser_store") })));
    }

    let url = format!("http://{mark_host}{}", locale.path("/mark-browser"));

    // Kept as a press is: a tab closed now must not leave the tool's lock behind it, nor free the turn early.
    mark::kept(async move {
        let _turn = driver.turn().await;
        // Mark's tools sign in with his own credentials and say which account answered: a name alone proves nothing.
        let verified = match Tool::Account.run::<Verified>().await {
            Ok(verified) => verified,
            Err(failure) => return Ok(refused(json!({ "failure": failure }))),
        };
        let Some(account) = User::find(verified.account_id)
            .await?
            .filter(|user| user.username == mark::MARK && !user.is_banned() && !user.is_admin)
        else {
            return Ok(refused(json!({ "message": text_key("admin.mark.browser_refused") })));
        };
        let token = links.issue(admin.id, account);

        Ok(Json(json!({ "url": url, "token": token })).into_response())
    })
    .await
}

/// Ends the browser sessions opened from the panel, and a link that still waits. The driver, a terminal and the
/// administrator stay signed in.
pub async fn destroy(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    driver: Inject<MarkDriver>,
    links: Inject<MarkLinks>,
) -> laravel::Result<Redirect> {
    mark::press(locale, async move {
        let _turn = driver.turn().await;
        // A browser that is entering right now is waited for, so that its session is among those ended.
        let _entered = links.entered().await;
        links.forget();
        let Some(account) = mark::account().await? else {
            return mark::done(text_key("admin.notice.mark_not_signed_in"));
        };
        let ended = db::transaction(async |_| {
            let ended = mark_browser::sign_out(account.id).await?;
            if ended > 0 {
                AdminAction::record(admin.id, Action::MarkSignOut, Some(account.id), &[]).await?;
            }
            Ok(ended)
        })
        .await?;

        mark::done(if ended > 0 {
            text_key("admin.notice.mark_signed_out")
        } else {
            text_key("admin.notice.mark_not_signed_in")
        })
    })
    .await
}

fn refused(body: Value) -> Response {
    (StatusCode::CONFLICT, Json(body)).into_response()
}
