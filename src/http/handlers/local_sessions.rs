//! One click into the administrator of a local developer site, or the account copied to it. The launcher picks the account,
//! the server decides access, and the browser chooses only between profile and panel.

use laravel::OrAbort;
use laravel::auth::Auth;
use laravel::axum::Extension;
use laravel::db;
use laravel::inertia;
use laravel::prelude::*;
use serde_json::json;

use crate::http::handlers::profile;
use crate::http::middleware::admin;
use crate::http::middleware::browser::{COOKIE, ThisBrowser};
use crate::models::User;
use crate::support::{Locale, dev_site};

/// Only an eligible local login page gets the translated buttons. No public lookup or extra props.
pub(super) async fn offer(locale: Locale, request: &Request) -> laravel::Result<()> {
    let Some(username) = dev_site::login_user(request) else {
        return Ok(());
    };
    if let Some(admin) = db::query!("SELECT is_admin FROM users WHERE username = {username} AND banned_at IS NULL")
        .scalar::<bool>()
        .await?
    {
        inertia::share(
            "localLogin",
            json!({
                "profile": locale.t("dev_login.profile"),
                "panel": admin.then(|| locale.t("dev_login.panel")),
            }),
        )?;
    }
    Ok(())
}

/// Recheck the owner and the requested permission on every press, including one from a stale tab.
/// This signs in the session alone. It proves no password or passkey and stores no admin confirmation.
pub async fn store(
    locale: Locale,
    panel: bool,
    auth: Auth<User>,
    session: Session,
    Extension(browser): ThisBrowser,
    request: Request,
) -> laravel::Result<Redirect> {
    let username = dev_site::login_user(&request).or_abort(404)?;
    let config = laravel::config();
    let origin = config.app.url.trim_end_matches('/');
    let origins = request.headers().get_all("origin");
    laravel::abort_if(
        !origins.iter().map(|value| value.as_bytes()).eq([origin.as_bytes()]),
        404,
    )?;
    let user = User::query()
        .filter(User::username.eq(&username))
        .first()
        .await?
        .or_abort(404)?;
    laravel::abort_if(user.is_banned() || (panel && !user.is_admin), 404)?;
    laravel::abort_if(browser.sign_in(&auth, &session, &user).await?.is_err(), 404)?;

    let destination = if panel {
        admin::return_to(&session, locale)
    } else {
        locale.path(profile::PATH)
    };
    Ok(Redirect::to(destination).without_cookie(COOKIE))
}
