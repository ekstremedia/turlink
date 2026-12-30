//! The passkeys of the signed-in account: add one (a two-request ceremony), rename it, remove it.
//!
//! `options` and `store` speak JSON, as a browser's `navigator.credentials` does (`resources/js/account/passkeys.ts`),
//! and sit under each language prefix like the pages they belong to (`/en/profile/passkeys/options`), so the page
//! addresses them with the same `path()` as everything else. Renaming and removing are plain form visits that
//! go back to the profile, which lists the passkeys (`profile::show`). A failure of the ceremony is always the
//! one text key `account.error.passkey` on the field `credential`, as in the API contract (`docs/passkeys.md`).

use laravel::inertia;
use laravel::model::update;
use laravel::prelude::*;
use laravel::validation::invalid;
use serde::Deserialize;
use serde_json::json;
use webauthn_rs::prelude::RegisterPublicKeyCredential;

use crate::http::handlers::profile;
use crate::http::middleware::admin;
use crate::models::{Passkey, User};
use crate::support::Locale;
use crate::support::passkeys::{self, Ceremony, Registering};

/// The browser's answer, as `PublicKeyCredential.toJSON()` gives it, and the name if the person gave one.
#[derive(Deserialize)]
struct NewPasskey {
    credential: RegisterPublicKeyCredential,
    name: Option<String>,
}

/// A new name for a passkey.
///
/// `max_length` takes a number written out (the attribute macro cannot read a constant), so the 60 below
/// is [`passkeys::NAME_MAX`] again; `tests/passkeys.rs` pins both at 60 (accepted) and 61 (refused), so they cannot drift.
#[laravel::input]
#[validate(authenticated)]
pub struct Rename {
    #[validate(
        required.message("account.error.passkey_name"),
        max_length(60).message("account.error.passkey_name"),
        // No control characters: a NUL would answer 500 (Postgres text), a newline would break the list.
        regex(r"\A[^\p{Cc}]*\z").message("account.error.passkey_name")
    )]
    pub(crate) name: String,
}

/// Starts adding a passkey: the options for `navigator.credentials.create`, as the WebAuthn JSON form
/// (`support::passkeys::start_registration` says what they ask for).
pub async fn options(
    session: Session,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Json<serde_json::Value>> {
    let (public_key, state) = passkeys::start_registration(&user).await?;

    passkeys::begin(&session, Ceremony::Registration, state)?;

    Ok(Json(json!({ "publicKey": public_key })))
}

/// Finishes adding a passkey: checks the authenticator's answer against the state `options` left, and
/// keeps the public key. `201` with the passkey as the profile lists it.
pub async fn store(
    locale: Locale,
    session: Session,
    Authenticated(user): Authenticated<User>,
    request: Request,
) -> laravel::Result<(StatusCode, Json<serde_json::Value>)> {
    let body = request
        .content()
        .and_then(|bytes| serde_json::from_slice::<NewPasskey>(bytes).ok());

    let Ok(name) = passkeys::given_name(body.as_ref().and_then(|body| body.name.as_deref())) else {
        invalid!(name => "account.error.passkey_name");
    };

    let state = passkeys::finish::<Registering>(&session, Ceremony::Registration);
    let (Some(state), Some(body)) = (state, body) else {
        invalid!(credential => "account.error.passkey");
    };
    let Some(new) = passkeys::finish_registration(&user, state, &body.credential).await? else {
        invalid!(credential => "account.error.passkey");
    };

    // The one place a passkey can be given the run of `/admin`: here, while this session's door is open.
    let opens_admin = user.is_admin && admin::is_confirmed(&session, user.id);
    let stored = passkeys::keep(&user, new, name, locale, opens_admin).await?;
    // Shown by the next page the browser asks for: the profile reloads its list right after this.
    inertia::flash("notice", "account.notice.passkey_added")?;

    Ok((StatusCode::CREATED, Json(json!({ "passkey": stored.summary() }))))
}

/// Renames one of the account's passkeys and goes back to the profile. Another account's passkey is a 404.
pub async fn update(
    locale: Locale,
    Params(id): Params<u64>,
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<Rename>,
) -> laravel::Result<Redirect> {
    let mut passkey = Passkey::owned_by(user.id, id).await?;

    update!(passkey { name: form.name.trim() }).await?;
    inertia::flash("notice", "account.notice.passkey_renamed")?;

    Ok(Redirect::to(locale.path(profile::PATH)))
}

/// Removes one of the account's passkeys and goes back to the profile. Another account's passkey is a
/// 404. The last one may go: the password is still there.
pub async fn destroy(
    locale: Locale,
    Params(id): Params<u64>,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Redirect> {
    Passkey::owned_by(user.id, id).await?.delete().await?;
    inertia::flash("notice", "account.notice.passkey_removed")?;

    Ok(Redirect::to(locale.path(profile::PATH)))
}
