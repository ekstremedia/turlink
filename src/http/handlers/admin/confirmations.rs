//! The door of `/admin`: the page that asks an administrator to confirm who they are, and the password
//! as one way to do it. A passkey is the other (`passkey_confirmations`). A page of the panel that is open when the
//! confirmation runs out asks for the same two in a dialog (`components/admin/DoorDialog.vue`).

use laravel::http::StatusCode;
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use laravel::validation::ValidRequest;
use serde_json::json;

use crate::http::handlers::confirmations::{ConfirmPassword, verify_password};
use crate::http::middleware::{admin, reset_by_email_offered};
use crate::models::{Passkey, User};
use crate::support::Locale;
use crate::support::locale::text_key;

/// The confirm page. Its forms post to `/admin/confirm` and under it (`routes::admin`).
pub const PATH: &str = "/admin/bekreft";

/// The confirm page: passkeys first when the account has one, with the password below it.
pub async fn create(locale: Locale, Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    super::title(locale, "admin.confirm.title");
    let passkeys = has_passkey(&user).await?;

    Ok(inertia::render(
        "admin/Confirm",
        props! {
            // What the door and its frame show, and nothing of the panel behind it.
            messages => locale.messages(&[
                "admin.confirm.",
                "account.field.password",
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
            canReset => reset_by_email_offered(),
        },
    ))
}

/// The `423` of a closed door, to what an open page of the panel sent (`middleware::admin::confirmed_only`): a text
/// key and the confirm page's address for a script without a dialog, and what the dialog shows
/// (`components/admin/DoorDialog.vue`). Its texts come here, since few pages are ever open for that long.
pub async fn locked(locale: Locale, user: &User) -> laravel::Result<Response> {
    let body = json!({
        "message": text_key("admin.confirm.again"),
        "confirm": locale.path(PATH),
        "passkeys": has_passkey(user).await?,
        "messages": locale.messages(&[
            "admin.confirm.",
            "account.field.password",
            "account.password.",
            "account.error.",
            "error.generic",
        ]),
    });

    Ok((StatusCode::LOCKED, Json(body)).into_response())
}

/// Whether `user` can open the door with a passkey.
async fn has_passkey(user: &User) -> laravel::Result<bool> {
    Passkey::query().filter(Passkey::user_id.eq(user.id)).exists().await
}

/// Opens the door with the password and goes to the page that asked for it, or offers to add a
/// passkey when the account has none yet. The dialog over an open page sends JSON and is answered as a passkey is.
///
/// A wrong password is counted with the login's (`handlers::confirmations::verify_password`), so the door is
/// not a second place to guess from.
pub async fn store(
    locale: Locale,
    session: Session,
    Authenticated(user): Authenticated<User>,
    form: ValidRequest<ConfirmPassword>,
) -> laravel::Result<Response> {
    verify_password(&user, form.request().ip_network(), &form.password).await?;
    admin::confirm(&session, user.id)?;

    let destination = admin::return_to(&session, locale);
    if form.request().expects_json() {
        return Ok(Json(json!({ "redirect": destination })).into_response());
    }
    if form.offer_passkey == Some(true) && !has_passkey(&user).await? {
        inertia::flash("admin_continue", destination)?;
        return Ok(Redirect::to(locale.path(PATH)).into_response());
    }

    Ok(Redirect::to(destination).into_response())
}
