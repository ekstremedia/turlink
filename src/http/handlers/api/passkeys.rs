//! The passkeys of the account the token belongs to: list them, add one from the app (a two-request
//! ceremony) and remove one.
//!
//! The same ceremony and checks as the site's (`handlers::passkeys`, `support::passkeys`), with the state
//! in the cache under a ceremony id and not in a session. A failure of the ceremony is the one key
//! `account.error.passkey` on the field `credential`; a name that is too long is `account.error.passkey_name`
//! on `name`, and does not spend the ceremony. Another account's passkey is a 404.

use laravel::hash::Password;
use laravel::http::StatusCode;
use laravel::model::update;
use laravel::prelude::*;
use laravel::validation::{ValidRequest, invalid};
use serde::Deserialize;
use serde_json::json;
use webauthn_rs::prelude::RegisterPublicKeyCredential;

use crate::http::handlers::api::{no_content, private_json};
use crate::http::handlers::confirmations::verify_password;
use crate::http::handlers::passkeys::Rename;
use crate::http::middleware::recent_sign_in;
use crate::models::{ApiToken, Passkey, User};
use crate::support::Locale;
use crate::support::passkeys::{self, Ceremony, Registering};

/// What the app sends back: the ceremony id, the device's answer as `registrationResponseJson` gives it,
/// and the name if the person gave one.
#[derive(Deserialize)]
struct NewPasskey {
    ceremony: String,
    credential: RegisterPublicKeyCredential,
    name: Option<String>,
}

/// The account's passkeys, oldest first: id, name and two dates, never the key.
pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Json<serde_json::Value>> {
    let passkeys = Passkey::of(user.id).await?;

    Ok(Json(
        json!({ "passkeys": passkeys.iter().map(Passkey::summary).collect::<Vec<_>>() }),
    ))
}

/// What the app may send to start adding a passkey: the password, asked for once the token is not new.
#[laravel::input]
#[validate(authenticated)]
pub struct StartPasskey {
    #[validate(invalid = "account.error.password_wrong")]
    password: Option<Password>,
}

/// Starts adding a passkey: the ceremony id and the options for `CreatePublicKeyCredentialRequest`
/// (`support::passkeys::start_registration` says what they ask for).
///
/// A token made in the last ten minutes is its own proof. An older one needs `password` in the request,
/// wrong ones counted with the login's; a passkey cannot stand in for it, as there is no session to keep a
/// second ceremony's result in. Only this first request is guarded: [`store`] needs the ceremony it left.
pub async fn options(
    Authenticated(user): Authenticated<User>,
    form: ValidRequest<StartPasskey>,
) -> laravel::Result<Response> {
    let signed_in = match form.request().bearer_token() {
        Some(token) => ApiToken::with_token(token).await?,
        None => None,
    };
    if !signed_in.is_some_and(|token| recent_sign_in::is_recent(token.created_at.as_second())) {
        let Some(password) = &form.password else {
            invalid!(password => "account.error.password_required");
        };
        verify_password(&user, form.request().ip_network(), password).await?;
    }

    let (public_key, state) = passkeys::start_registration(&user).await?;
    let ceremony = passkeys::begin_for_app(Ceremony::Registration, state).await?;

    Ok(private_json(
        StatusCode::OK,
        json!({ "ceremony": ceremony, "publicKey": public_key }),
    ))
}

/// Finishes adding a passkey and keeps its public key. `201` with the passkey as the list shows it. A
/// passkey the app does not name is called "Passnøkkel 3" (Bokmål, the site's default language: the
/// request carries no language), so the app should send a name.
pub async fn store(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Response> {
    let body = request
        .content()
        .and_then(|bytes| serde_json::from_slice::<NewPasskey>(bytes).ok());

    // Before the ceremony is spent, so a name that is too long is corrected without the device again.
    let Ok(name) = passkeys::given_name(body.as_ref().and_then(|body| body.name.as_deref())) else {
        invalid!(name => "account.error.passkey_name");
    };

    let Some(body) = body else {
        invalid!(credential => "account.error.passkey");
    };
    let Some(state) = passkeys::finish_for_app::<Registering>(Ceremony::Registration, &body.ceremony).await? else {
        invalid!(credential => "account.error.passkey");
    };
    let Some(new) = passkeys::finish_registration(&user, state, &body.credential).await? else {
        invalid!(credential => "account.error.passkey");
    };

    // Never one for `/admin`: a token holds no confirmation.
    let stored = passkeys::keep(&user, new, name, Locale::Nb, false).await?;

    Ok(private_json(
        StatusCode::CREATED,
        json!({ "passkey": stored.summary() }),
    ))
}

/// Renames one of the account's passkeys, by the site's rule (`handlers::passkeys::Rename`, one definition
/// for both): the name is required, at most 60 characters and has no control character, and is not changed
/// silently. Answers the passkey as the list shows it. Another account's passkey is a 404.
pub async fn update(
    Params(id): Params<u64>,
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<Rename>,
) -> laravel::Result<Response> {
    let mut passkey = Passkey::owned_by(user.id, id).await?;

    update!(passkey { name: form.name.trim() }).await?;

    Ok(private_json(StatusCode::OK, json!({ "passkey": passkey.summary() })))
}

/// Removes one of the account's passkeys. Tokens already issued stay good: a passkey is a way of getting
/// one, not the reason the app holds it. The last passkey may go, the password is still there.
pub async fn destroy(Params(id): Params<u64>, Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    Passkey::owned_by(user.id, id).await?.delete().await?;

    Ok(no_content())
}
