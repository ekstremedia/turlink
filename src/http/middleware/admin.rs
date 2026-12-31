//! The two guards of `/admin` (`routes::admin`) and the confirmation that opens its door.
//!
//! [`admins_only`] sits on every admin route and decides who the area exists for. [`confirmed_only`]
//! sits on every route but the door's own. Away from local development it asks for a password or passkey. A device
//! stays signed in for up to 400 days, which is too long to hand out the panel with it. A confirmation
//! lives in the session on the server, holds for [`CONFIRMATION`] and only for the account that made it.

use hyper::Uri;
use laravel::auth::Auth;
use laravel::http::{Next, Request, Response, StatusCode, middleware};
use laravel::inertia;
use laravel::prelude::*;
use laravel::rate_limit::{self, Limit};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::http::handlers::admin::confirmations;
use crate::http::handlers::sessions;
use crate::http::middleware::recent_sign_in;
use crate::models::User;
use crate::support::Locale;
use crate::support::dev_site;
use crate::support::locale::text_key;
use crate::support::passkeys::Ceremony;

/// How long a confirmation holds on a device, in seconds: two hours, however busy.
pub const CONFIRMATION: i64 = 2 * 60 * 60;

/// How many requests that change something one administrator may send, the door's included. The
/// panel saves one field a request, so this is far above a person's pace.
const WRITES: Limit = Limit::per_minute(60);

/// The session key of the confirmation.
const CONFIRMED: &str = "admin_confirmed";

/// The session key of the page the door sends the administrator back to.
const RETURN_TO: &str = "admin_return_to";

/// Only a password given at the door can authorise an existing passkey.
#[derive(Serialize, Deserialize, PartialEq)]
pub enum Proof {
    /// The account's password was verified here.
    Password,
    /// An already approved passkey opened the door.
    Passkey,
}

/// Who confirmed, when and how. Older sessions have no proof of a password.
#[derive(Serialize, Deserialize)]
struct Confirmation {
    user_id: u64,
    at: i64,
    proof: Option<Proof>,
}

/// The guard of every admin route. A guest is sent to log in (a JSON client gets a `401`), and anyone
/// who is not an administrator gets the ordinary `404`, so the area does not exist for them. Writes are
/// counted per administrator here and not per route, so that a new module is limited without asking.
/// Every answer to an administrator is kept out of caches and search engines.
#[middleware]
pub async fn admins_only(auth: Auth<User>, request: Request, next: Next, locale: Locale) -> laravel::Result<Response> {
    let Some(user) = auth.user().await? else {
        if request.expects_json() {
            laravel::abort!(401);
        }
        if request.method().is_safe()
            && dev_site::login_user(&request).is_some()
            && let Some(page) = within_panel(locale, request.uri())
        {
            request.session()?.put(RETURN_TO, page);
        }
        return Ok(Redirect::to(locale.path(sessions::PATH)).into_response());
    };
    if !user.is_admin {
        laravel::abort!(404);
    }
    if !request.method().is_safe()
        && let Err(throttled) = rate_limit::attempt(&format!("admin-writes:{}", user.id), WRITES).await?
    {
        // The refusal is an administrator's answer too, and never reaches the headers below.
        return Err(laravel::Error::from(throttled)
            .with_header("cache-control", "private, no-store")
            .with_header("x-robots-tag", "noindex"));
    }
    // Mark's menu entry, on a developer's own site alone. Its label goes with it, so that no other site sends it.
    if dev_site::serves(request.header("host")) {
        inertia::share("mark_menu", locale.t("admin.mark.nav"))?;
    }

    let response = if request.method().is_safe()
        && request.path() == locale.path(confirmations::PATH)
        && local_panel(&request, &user)
    {
        Redirect::to(locale.path("/admin")).into_response()
    } else {
        next.run(request).await
    };
    Ok(response
        .with_header("cache-control", "private, no-store")
        .with_header("x-robots-tag", "noindex"))
}

/// Local development skips the prompt for this request alone. Do not grant recent sign-in or passkey enrolment.
fn local_panel(request: &Request, user: &User) -> bool {
    (request.ip().is_loopback() && dev_site::serves(request.header("host")))
        || dev_site::login_user(request).as_deref() == Some(user.username.as_str())
}

/// Outside local development the request needs a live confirmation of this account. Otherwise nothing is
/// done. A page visit is sent to the confirm page, and so is a write, with a notice that says to confirm
/// again; a JSON client gets `423` with that text key and the confirm page's address. The door remembers
/// the page to come back to.
///
/// It runs behind [`admins_only`], which has already refused everybody else.
#[middleware]
pub async fn confirmed_only(
    auth: Auth<User>,
    session: Session,
    request: Request,
    next: Next,
    locale: Locale,
) -> laravel::Result<Response> {
    let Some(user) = auth.user().await? else {
        laravel::abort!(404);
    };
    if is_confirmed(&session, user.id) || local_panel(&request, &user) {
        if request.method().is_safe() && !request.expects_json() {
            inertia::share(
                "pending_reviews",
                crate::http::handlers::admin::reviews::pending().await?,
            )?;
        }
        return Ok(next.run(request).await);
    }

    let reading = request.method().is_safe();
    let json = request.expects_json();
    // Where the person was: the address of a page visit, and for a write or a fetch the page that sent it.
    let from = if reading && !json {
        Some(request.uri().clone())
    } else {
        request
            .header("referer")
            .and_then(|referer| referer.parse::<Uri>().ok())
    };
    match from.as_ref().and_then(|from| within_panel(locale, from)) {
        Some(page) => session.put(RETURN_TO, page),
        None => session.forget(RETURN_TO),
    }

    let confirm = locale.path(confirmations::PATH);
    // A script goes to the confirm page itself, and finds the same notice there as a form's visit.
    if !reading {
        inertia::flash("notice", "admin.confirm.again")?;
    }
    if json {
        let body = json!({ "message": text_key("admin.confirm.again"), "confirm": confirm });
        return Ok((StatusCode::LOCKED, Json(body)).into_response());
    }

    Ok(Redirect::to(confirm).into_response())
}

/// The guard of Mark's routes, on top of the two above: anywhere but on a developer's own site
/// (`support::dev_site`) they are the ordinary `404`, for an administrator too.
#[middleware]
pub async fn developer_site_only(request: Request, next: Next) -> laravel::Result<Response> {
    if !dev_site::serves(request.header("host")) {
        laravel::abort!(404);
    }

    Ok(next.run(request).await)
}

/// Opens the door for `user_id`, after the password or a passkey was checked. The session gets a new id,
/// as at a login, because it can do more from now on. That check is a recent sign-in too
/// (`recent_sign_in`); the other way round it is not: no sign-in elsewhere opens the door.
pub fn confirm(session: &Session, user_id: u64, proof: Proof) -> laravel::Result<()> {
    session.regenerate()?;
    // A pending approval belongs to the previous confirmation, even for the same account.
    session.forget(Ceremony::AdminApproval.key());
    recent_sign_in::record(session, user_id);
    session.put(
        CONFIRMED,
        Confirmation {
            user_id,
            at: laravel::now().timestamp().as_second(),
            proof: Some(proof),
        },
    );

    Ok(())
}

/// Where to go once the door is open: the page the person was stopped on, or the panel's first one.
pub fn return_to(session: &Session, locale: Locale) -> String {
    session
        .pull::<String>(RETURN_TO)
        .filter(|page| {
            page.parse::<Uri>()
                .is_ok_and(|uri| within_panel(locale, &uri).is_some())
        })
        .unwrap_or_else(|| locale.path("/admin"))
}

/// Whether this session holds a confirmation of `user_id` that has not run out.
pub fn is_confirmed(session: &Session, user_id: u64) -> bool {
    current(session, user_id).is_some()
}

/// Whether the current confirmation came from this administrator's password at the door.
pub fn confirmed_by_password(session: &Session, user_id: u64) -> bool {
    current(session, user_id).is_some_and(|confirmation| confirmation.proof == Some(Proof::Password))
}

fn current(session: &Session, user_id: u64) -> Option<Confirmation> {
    session.get::<Confirmation>(CONFIRMED).filter(|confirmation| {
        confirmation.user_id == user_id && laravel::now().timestamp().as_second() - confirmation.at < CONFIRMATION
    })
}

/// The path and query of `address` when it is a page of the panel in `locale`, and not the door itself: neither its page,
/// which would send the administrator round in a loop, nor where its forms post (`/admin/confirm`).
/// Only these two parts are used, so an address from another host cannot lead anywhere else.
fn within_panel(locale: Locale, address: &Uri) -> Option<String> {
    let panel = locale.path("/admin");
    let rest = address.path().strip_prefix(&panel)?;
    let door = address.path().starts_with(&locale.path(confirmations::PATH)) || rest.starts_with("/confirm");
    if !(rest.is_empty() || rest.starts_with('/')) || door {
        return None;
    }

    address.path_and_query().map(|page| page.as_str().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_page_of_the_panel_is_remembered() {
        let page = |address: &str| within_panel(Locale::En, &address.parse().expect("an address"));

        assert_eq!(page("/en/admin").as_deref(), Some("/en/admin"));
        assert_eq!(
            page("https://turlink.no/en/admin/brukere?page=2").as_deref(),
            Some("/en/admin/brukere?page=2")
        );
        // Another host's path is only ever a path of ours.
        assert_eq!(
            page("https://example.com/en/admin/brukere").as_deref(),
            Some("/en/admin/brukere")
        );

        for elsewhere in [
            "/admin",
            "/en/administrator",
            "/en/profile",
            // The door itself, which would send the administrator round in a loop, and where it is answered. The
            // second is also the door's old address.
            "/en/admin/bekreft",
            "/en/admin/bekreft?page=2",
            "/en/admin/confirm",
            "/en/admin/confirm/passkey",
            "https://example.com/",
        ] {
            assert_eq!(page(elsewhere), None, "{elsewhere}");
        }
    }
}
