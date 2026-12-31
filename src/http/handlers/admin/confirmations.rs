//! The door of `/admin`: the page that asks an administrator to confirm who they are, and the password
//! as one way to do it. A passkey is the other (`passkey_confirmations`).

use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use laravel::validation::ValidRequest;

use crate::http::handlers::confirmations::{ConfirmPassword, verify_password};
use crate::http::middleware::{admin, reset_by_email_offered};
use crate::models::{Passkey, User};
use crate::support::Locale;

/// The confirm page. Its forms post to `/admin/confirm` and under it (`routes::admin`).
pub const PATH: &str = "/admin/bekreft";

/// An administrator can have both approved passkeys and others still to approve.
pub async fn create(locale: Locale, Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    super::title(locale, "admin.confirm.title");
    let own = Passkey::of(user.id).await?;
    let passkeys = own.iter().any(|passkey| passkey.opens_admin);
    let can_approve = own.iter().any(|passkey| !passkey.opens_admin);

    Ok(inertia::render(
        "admin/Confirm",
        props! {
            // What the door and its frame show, and nothing of the panel behind it.
            messages => locale.messages(&[
                "admin.confirm.",
                "account.field.email",
                "account.field.password",
                "account.placeholder.password",
                "account.password.",
                "account.forgot.title",
                "account.forgot.sent_own",
                "account.error.",
                "error.generic",
                "nav.",
                "common.",
            ]),
            languages => Locale::switcher(PATH),
            passkeys,
            canApprove => can_approve,
            canReset => reset_by_email_offered(),
        },
    ))
}

/// Opens the door with the password and goes to the page that asked for it.
///
/// A wrong password is counted with the login's (`handlers::confirmations::verify_password`), so the door is
/// not a second place to guess from.
pub async fn store(
    locale: Locale,
    session: Session,
    Authenticated(user): Authenticated<User>,
    form: ValidRequest<ConfirmPassword>,
) -> laravel::Result<Redirect> {
    verify_password(&user, form.request().ip_network(), &form.password).await?;
    admin::confirm(&session, user.id, admin::Proof::Password)?;

    let destination = admin::return_to(&session, locale);
    if form.offer_passkey == Some(true) {
        // An optional stop on the way. Only the session and a fresh assertion can approve anything.
        inertia::flash("admin_continue", destination)?;
        return Ok(Redirect::to(locale.path(PATH)));
    }

    Ok(Redirect::to(destination))
}
