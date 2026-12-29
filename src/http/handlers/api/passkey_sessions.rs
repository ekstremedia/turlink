//! Logging in from the app with a passkey: a two-request ceremony, then a token (`tokens::issue`).
//!
//! The same ceremony as the site's (`handlers::passkey_sessions`) and the same checks
//! (`support::passkeys::finish_login`), but with no session to keep the state in: it waits in the cache
//! under a ceremony id the app sends back, and is taken out of it once. Every refusal is the one key
//! `account.error.passkey` on the field `credential`, so the answer never says whether an account exists.

use laravel::http::StatusCode;
use laravel::prelude::*;
use laravel::validation::invalid;
use serde::Deserialize;
use serde_json::json;
use webauthn_rs::prelude::{DiscoverableAuthentication, PublicKeyCredential};

use crate::http::handlers::api::private_json;
use crate::http::handlers::api::tokens::{self, Proof};
use crate::models::User;
use crate::support::passkeys::{self, Ceremony};

/// What the app sends back: the ceremony id, the device's answer as `authenticationResponseJson` gives it,
/// and the name of the device for the token.
#[derive(Deserialize)]
struct Assertion {
    ceremony: String,
    credential: PublicKeyCredential,
    device: Option<String>,
}

/// Starts a login: the ceremony id and the options for `GetPublicKeyCredentialOption`.
pub async fn options() -> laravel::Result<Response> {
    let (public_key, state) = passkeys::start_login()?;
    let ceremony = passkeys::begin_for_app(Ceremony::Login, state).await?;

    Ok(private_json(
        StatusCode::OK,
        json!({ "ceremony": ceremony, "publicKey": public_key }),
    ))
}

/// Finishes a login: checks the signed answer against the state `options` left under the ceremony id,
/// and answers `{ token, user }` for the passkey's account.
pub async fn store(request: Request) -> laravel::Result<Response> {
    let Some(Assertion {
        ceremony,
        credential,
        device,
    }) = request
        .content()
        .and_then(|bytes| serde_json::from_slice::<Assertion>(bytes).ok())
    else {
        invalid!(credential => "account.error.passkey");
    };

    let Some(state) = passkeys::finish_for_app::<DiscoverableAuthentication>(Ceremony::Login, &ceremony).await? else {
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
        return Ok(tokens::closed(Proof::Passkey));
    }

    tokens::issue(&user, device.as_deref(), Proof::Passkey).await
}
