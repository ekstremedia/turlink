//! The door of `/admin` with a passkey: the two requests of a login's ceremony, answered by a person
//! who is signed in already. The passkey must be that account's own and one that may open the door
//! (`Passkey::opens_admin`). Both speak JSON, and every
//! refusal is `account.error.passkey` on the field `credential`, as at the login.

use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::json;
use webauthn_rs::prelude::PasskeyAuthentication;

use crate::http::handlers::passkey_sessions::Assertion;
use crate::http::middleware::admin;
use crate::models::User;
use crate::support::Locale;
use crate::support::passkeys::{self, Ceremony, Confirming};

/// Starts a confirmation: the options for `navigator.credentials.get`, naming the passkeys that qualify.
pub async fn options(
    session: Session,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Json<serde_json::Value>> {
    let Some((public_key, state)) = passkeys::start_confirmation(&user, Confirming::AdminDoor).await? else {
        invalid!(credential => "account.error.passkey");
    };

    passkeys::begin(&session, Ceremony::Confirmation, state)?;

    Ok(Json(json!({ "publicKey": public_key })))
}

/// Checks the signed answer against the state `options` left, opens the door and says where to go.
pub async fn store(
    locale: Locale,
    session: Session,
    Authenticated(user): Authenticated<User>,
    request: Request,
) -> laravel::Result<Json<serde_json::Value>> {
    let state = passkeys::finish::<PasskeyAuthentication>(&session, Ceremony::Confirmation);
    let body = request
        .content()
        .and_then(|bytes| serde_json::from_slice::<Assertion>(bytes).ok());

    let (Some(state), Some(Assertion { credential })) = (state, body) else {
        invalid!(credential => "account.error.passkey");
    };
    if passkeys::finish_confirmation(&user, Confirming::AdminDoor, &credential, state)
        .await?
        .is_none()
    {
        invalid!(credential => "account.error.passkey");
    }
    admin::confirm(&session, user.id)?;

    Ok(Json(json!({ "redirect": admin::return_to(&session, locale) })))
}
