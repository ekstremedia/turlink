//! Separate challenges for opening the panel with an approved passkey and approving an existing
//! one after a password check. Every refusal gives the same answer as a failed passkey login.

use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::json;
use webauthn_rs::prelude::PasskeyAuthentication;

use crate::http::handlers::passkey_sessions::Assertion;
use crate::http::middleware::admin;
use crate::models::User;
use crate::support::Locale;
use crate::support::passkeys::{self, Ceremony, Confirming};

/// The route chooses which passkeys may answer and where their challenge is kept.
#[derive(Clone, Copy)]
pub enum Purpose {
    /// Use a passkey that can already open the panel.
    Open,
    /// Approve the one passkey that answers, without extending the confirmation.
    Approve,
}

impl Purpose {
    fn ceremony(self) -> Ceremony {
        match self {
            Self::Open => Ceremony::Confirmation,
            Self::Approve => Ceremony::AdminApproval,
        }
    }

    // Check both requests. The password confirmation can expire while the device is asking.
    fn check(self, session: &Session, user: &User) -> laravel::Result<Confirming> {
        match self {
            Self::Open => Ok(Confirming::AdminDoor),
            Self::Approve if admin::confirmed_by_password(session, user.id) => Ok(Confirming::AdminApproval),
            Self::Approve => invalid!(credential => "account.error.passkey"),
        }
    }
}

/// Starts a confirmation: the options for `navigator.credentials.get`, naming the passkeys that qualify.
pub async fn options(
    purpose: Purpose,
    session: Session,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Json<serde_json::Value>> {
    let confirming = purpose.check(&session, &user)?;
    let Some((public_key, state)) = passkeys::start_confirmation(&user, confirming).await? else {
        invalid!(credential => "account.error.passkey");
    };

    passkeys::begin(&session, purpose.ceremony(), state)?;

    Ok(Json(json!({ "publicKey": public_key })))
}

/// Spend this challenge even on refusal. Only opening the panel renews the session.
pub async fn store(
    purpose: Purpose,
    locale: Locale,
    session: Session,
    Authenticated(user): Authenticated<User>,
    request: Request,
) -> laravel::Result<Json<serde_json::Value>> {
    let state = passkeys::finish::<PasskeyAuthentication>(&session, purpose.ceremony());
    let confirming = purpose.check(&session, &user)?;
    let body = request
        .content()
        .and_then(|bytes| serde_json::from_slice::<Assertion>(bytes).ok());

    let (Some(state), Some(Assertion { credential })) = (state, body) else {
        invalid!(credential => "account.error.passkey");
    };
    if passkeys::finish_confirmation(&user, confirming, &credential, state)
        .await?
        .is_none()
    {
        invalid!(credential => "account.error.passkey");
    }
    if matches!(purpose, Purpose::Approve) {
        return Ok(Json(json!({})));
    }
    admin::confirm(&session, user.id, admin::Proof::Passkey)?;

    Ok(Json(json!({ "redirect": admin::return_to(&session, locale) })))
}
