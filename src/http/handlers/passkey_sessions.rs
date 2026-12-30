//! Logging in with a passkey instead of the password: a two-request ceremony, then the same login as the
//! password's (a new session, and the browser stays signed in).
//!
//! The visitor types no email: the authenticator offers the passkeys it holds for this site (in the
//! browser's autofill on the email field, or from a button) and says which account it is for. Both
//! requests speak JSON and sit under each language prefix (`/en/login/passkey/options`), like the page they
//! belong to. Every refusal is the one text key `account.error.passkey` on the field `credential` (the API
//! answers the same, `docs/passkeys.md`), so the answer never says whether an account exists, whether the
//! passkey was removed, or what exactly was wrong. The one other answer is `account.error.banned`, to an
//! assertion that did verify, for an account an administrator closed. The checks themselves are
//! `support::passkeys::finish_login`.

use laravel::auth::Auth;
use laravel::axum::Extension;
use laravel::prelude::*;
use laravel::validation::invalid;
use serde::Deserialize;
use serde_json::json;
use webauthn_rs::prelude::{DiscoverableAuthentication, PublicKeyCredential};

use crate::http::handlers::profile;
use crate::http::middleware::browser::ThisBrowser;
use crate::http::middleware::recent_sign_in;
use crate::models::{Standing, User};
use crate::support::Locale;
use crate::support::passkeys::{self, Ceremony};
use crate::support::security_mail::{self, Change};

/// The browser's answer, as `PublicKeyCredential.toJSON()` gives it. The door of `/admin` reads the same
/// (`handlers::admin::passkey_confirmations`).
#[derive(Deserialize)]
pub(crate) struct Assertion {
    pub(crate) credential: PublicKeyCredential,
}

/// Starts a login: the options for `navigator.credentials.get`, as the WebAuthn JSON form.
///
/// The browser can use them at once with `mediation: "conditional"` (the passkeys appear in the
/// email field's autofill) or behind a button; the state is the same.
pub async fn options(session: Session) -> laravel::Result<Json<serde_json::Value>> {
    let (public_key, state) = passkeys::start_login()?;

    passkeys::begin(&session, Ceremony::Login, state)?;

    Ok(Json(json!({ "publicKey": public_key })))
}

/// Finishes a login: checks the signed answer against the state `options` left and logs the passkey's
/// account in.
pub async fn store(
    locale: Locale,
    auth: Auth<User>,
    session: Session,
    Extension(browser): ThisBrowser,
    request: Request,
) -> laravel::Result<Response> {
    let state = passkeys::finish::<DiscoverableAuthentication>(&session, Ceremony::Login);
    let body = request
        .content()
        .and_then(|bytes| serde_json::from_slice::<Assertion>(bytes).ok());

    let (Some(state), Some(Assertion { credential })) = (state, body) else {
        invalid!(credential => "account.error.passkey");
    };
    let Some(passkey) = passkeys::finish_login(&credential, state).await? else {
        invalid!(credential => "account.error.passkey");
    };
    let Some(user) = User::find(passkey.user_id).await? else {
        invalid!(credential => "account.error.passkey");
    };
    // Said only after the passkey's own signature: nobody else learns it.
    if user.is_banned() {
        invalid!(credential => "account.error.banned");
    }
    let cookie = match browser.sign_in(&auth, &session, &user).await? {
        Ok(cookie) => cookie,
        // Closed, or given a new password, since the passkey was checked.
        Err(Standing::Banned) => invalid!(credential => "account.error.banned"),
        Err(_) => invalid!(credential => "account.error.passkey"),
    };
    recent_sign_in::record(&session, user.id);
    crate::support::friend_mail::remember_language(user.id, locale).await;
    security_mail::notify(&user, locale, Change::SignIn).await;

    let answer = Json(json!({ "redirect": locale.path(profile::PATH) }));
    Ok(answer.into_response().with_cookie(cookie))
}
