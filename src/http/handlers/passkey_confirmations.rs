//! "Is it still you?", answered with any of the account's passkeys before another is added: the two requests
//! of a login's ceremony, by a person who is signed in already. It records a recent sign-in and nothing more.
//!
//! The door of `/admin` has a ceremony of its own (`handlers::admin::passkey_confirmations`), with its own state
//! and only the passkeys that may open it. An answer to the one does not finish the other. Every refusal is
//! `account.error.passkey` on the field `credential`, as at the login.

use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::json;
use webauthn_rs::prelude::PasskeyAuthentication;

use crate::http::handlers::passkey_sessions::Assertion;
use crate::http::middleware::recent_sign_in;
use crate::models::User;
use crate::support::passkeys::{self, Ceremony, Confirming};

/// Starts a confirmation: the options for `navigator.credentials.get`, naming the account's passkeys.
pub async fn options(
    session: Session,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Json<serde_json::Value>> {
    let Some((public_key, state)) = passkeys::start_confirmation(&user, Confirming::RecentSignIn).await? else {
        invalid!(credential => "account.error.passkey");
    };

    passkeys::begin(&session, Ceremony::RecentSignIn, state)?;

    Ok(Json(json!({ "publicKey": public_key })))
}

/// Checks the signed answer against the state `options` left and records the recent sign-in.
pub async fn store(
    session: Session,
    Authenticated(user): Authenticated<User>,
    request: Request,
) -> laravel::Result<Json<serde_json::Value>> {
    let state = passkeys::finish::<PasskeyAuthentication>(&session, Ceremony::RecentSignIn);
    let body = request
        .content()
        .and_then(|bytes| serde_json::from_slice::<Assertion>(bytes).ok());

    let (Some(state), Some(Assertion { credential })) = (state, body) else {
        invalid!(credential => "account.error.passkey");
    };
    if passkeys::finish_confirmation(&user, Confirming::RecentSignIn, &credential, state)
        .await?
        .is_none()
    {
        invalid!(credential => "account.error.passkey");
    }

    session.regenerate()?;
    recent_sign_in::record(&session, user.id);

    Ok(Json(json!({})))
}
