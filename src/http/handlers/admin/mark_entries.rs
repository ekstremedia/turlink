//! Where the one-use link is used, DEV only: a browser on `127.0.0.1` with no session of any administrator posts
//! the link's secret and is signed in as simulated Mark. Nothing but that secret opens it, so it takes no CSRF
//! token (`routes::mark`), and everything wrong with it is the same `404`.

use laravel::OrAbort;
use laravel::auth::Auth;
use laravel::axum::Extension;
use laravel::db;
use laravel::prelude::*;
use laravel::validation::ValidRequest;

use crate::http::handlers::profile;
use crate::http::middleware::browser::{COOKIE, ThisBrowser};
use crate::models::{Action, AdminAction, User};
use crate::support::Locale;
use crate::support::dev_site;
use crate::support::mark_browser::{MarkLinks, SESSION_MARK};

#[laravel::input]
#[validate(anyone)]
pub struct Entry {
    token: Option<String>,
}

/// Signs this browser in as Mark, with a sign-in of its own but **no cookie**, and goes to his profile in
/// `locale`, which tells the map that the device is signed in. A cookie the browser already has is removed, sent
/// with this cross-site post or not: it would sign the browser back in once "Sign Mark out" had ended the
/// session.
pub async fn store(
    locale: Locale,
    auth: Auth<User>,
    session: Session,
    Extension(browser): ThisBrowser,
    links: Inject<MarkLinks>,
    entry: ValidRequest<Entry>,
) -> laravel::Result<Redirect> {
    let host = entry.request().header("host");
    // Never on `localhost`: there it would replace the administrator's own session.
    laravel::abort_if(dev_site::mark_host(host).as_deref() != host, 404)?;
    let link = entry
        .token
        .as_deref()
        .and_then(|token| links.redeem(token))
        .or_abort(404)?;

    db::transaction(async |_| {
        // Banned, or given another password, since the tools verified it: no sign-in. The session is stored after
        // this request; a ban that comes later removes it, and the guard refuses a banned account anyway.
        laravel::abort_if(browser.sign_in(&auth, &session, &link.mark).await?.is_err(), 404)?;
        session.put(SESSION_MARK, true);
        AdminAction::record(link.admin_id, Action::MarkOpenBrowser, Some(link.mark.id), &[]).await
    })
    .await?;

    Ok(Redirect::to(locale.path(profile::PATH)).without_cookie(COOKIE))
}
