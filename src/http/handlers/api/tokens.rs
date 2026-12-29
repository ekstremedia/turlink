//! The app's token: handed out once by either login, ended by the app's logout.

use laravel::db;
use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::json;

use crate::config::contact::Contact;
use crate::http::handlers::api::{no_content, private_json};
use crate::models::{ApiToken, Standing, User};
use crate::support::Locale;
use crate::support::locale::text_key;
use crate::support::passkeys::{self, NAME_MAX};
use crate::support::security_mail::{self, Change};

/// What a login was proved with. It decides how the one refusal of [`issue`] reads: a password changed while the
/// login was being checked is answered as that login's own failure, which is what the app knows how to show
/// (`docs/passkeys.md`, `docs/app-api.md`).
#[derive(Clone, Copy)]
pub enum Proof {
    Password,
    Passkey,
}

/// Makes a token for `user` and answers with it, once, beside who it is for. The token is not stored in
/// the clear and cannot be shown again; an app that loses it logs in again.
///
/// `device` is what the app calls the phone: tidied (control characters dropped, ends trimmed), and cut to
/// [`NAME_MAX`] characters, because a label the person cannot see is not worth refusing a login over. The
/// answer is `no-store`: a cache between the app and the server must not keep a credential.
pub async fn issue(user: &User, device: Option<&str>, proof: Proof) -> laravel::Result<Response> {
    let device = device
        .map(passkeys::tidy)
        .filter(|device| !device.is_empty())
        .map(|device| device.chars().take(NAME_MAX).collect::<String>());
    // A password changed while this one was being checked ends the app's sign-ins, and so does a ban: no token
    // may follow either.
    let token = db::transaction(async |_| {
        match user.standing().await? {
            Standing::AsChecked => {}
            Standing::Banned => return Ok(None),
            Standing::PasswordChanged => match proof {
                Proof::Password => invalid!(email => "account.error.credentials"),
                Proof::Passkey => invalid!(credential => "account.error.passkey"),
            },
        }
        ApiToken::issue(user, device.as_deref()).await.map(Some)
    })
    .await?;
    let Some(token) = token else {
        return Ok(closed(proof));
    };
    // The app sends no language with a login. A newly registered account has no verified address yet.
    security_mail::notify(user, Locale::Nb, Change::SignIn).await;

    Ok(Response::new(Json(json!({ "token": token, "user": user.for_app() }))).with_header("cache-control", "no-store"))
}

/// The app's refusal of a closed account, only ever after it has proved who it is: the text key, as every
/// `422` has it, and the address to write to when the site has one (`contact_email`).
pub fn closed(proof: Proof) -> Response {
    let key = text_key("account.error.banned");
    let field = match proof {
        Proof::Password => "email",
        Proof::Passkey => "credential",
    };
    let mut body = json!({ "message": key, "errors": { field: [key] } });
    if let Some(email) = Contact::address() {
        body["contact_email"] = json!(email);
    }

    private_json(StatusCode::UNPROCESSABLE_ENTITY, body)
}

/// Logs the app out: the token it sent stops working. The answer is the same `204` whether or not
/// a row was removed, since a guard that let the request in has just found it.
pub async fn destroy(request: Request) -> laravel::Result<Response> {
    if let Some(token) = request.bearer_token() {
        ApiToken::revoke(token).await?;
    }

    Ok(no_content())
}
