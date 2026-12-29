//! Creating an account from the app: the site's rules (`handlers::registrations::Register`, one definition
//! for both) and a token for the new account, as a login would give it (`tokens::issue`).

use laravel::db;
use laravel::http::StatusCode;
use laravel::prelude::*;
use serde_json::json;

use crate::config::legal;
use crate::http::handlers::api::tokens::{self, Proof};
use crate::http::handlers::registrations::Register;
use crate::support::registration_proof;

/// What an app should offer before registration. Never reuse an older release's answer.
pub async fn terms() -> Response {
    let version = legal::published().then_some(legal::VERSION);
    Response::new(Json(
        json!({ "version": version, "altcha_required": registration_proof::required(), "username_suggestions": true }),
    ))
    .with_header("cache-control", "no-store")
}

/// Makes the account and answers `201 { token, user }`. Email verification is requested separately.
///
/// The account and its token are one transaction: a failure between them would leave an account the app
/// holds no token for, which it could only reach by logging in, and a registration it was told had failed.
pub async fn store(Valid(form): Valid<Register>) -> laravel::Result<Response> {
    let response = db::transaction(async |_| {
        let user = form.register(None).await?;
        crate::account_mail::SendAccountNotice::welcome(user.id).await?;

        tokens::issue(&user, form.device.as_deref(), Proof::Password).await
    })
    .await?;

    Ok(response.with_status(StatusCode::CREATED))
}
