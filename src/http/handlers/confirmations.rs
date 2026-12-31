//! "Is it still you?", answered with the password before a passkey is added. A passkey is the other way
//! (`passkey_confirmations`). Either one records a recent sign-in and nothing more: the door of `/admin` has its
//! own (`handlers::admin::confirmations`), which this never opens. The admin form also uses [`ConfirmPassword`].
//! Both forms and the app's `POST /api/passkeys/options` share the same password check and limit on attempts.

use std::fmt::Display;

use laravel::hash::{self, Password};
use laravel::http::StatusCode;
use laravel::prelude::*;
use laravel::rate_limit;
use laravel::validation::{ValidRequest, invalid};

use crate::http::handlers::sessions::{FAILURES, failures_key};
use crate::http::middleware::recent_sign_in;
use crate::models::User;

/// The password, asked for again.
#[laravel::input]
#[validate(authenticated)]
pub struct ConfirmPassword {
    #[validate(
        required.message("account.error.password_required"),
        invalid = "account.error.password_long"
    )]
    pub(crate) password: Password,
    /// The admin page can show the optional next step. This is a navigation hint only.
    #[validate(invalid = "api.error.invalid")]
    pub(crate) offer_passkey: Option<bool>,
}

/// Refuses unless `password` is `user`'s. A wrong one is counted where the login counts its own
/// (`sessions::FAILURES`, per email address and client address), so this is not a second place to guess from.
///
/// The try is counted before the password is looked at, so that many sent at once cannot all pass the count, and a
/// right one clears it.
pub(crate) async fn verify_password(user: &User, network: impl Display, password: &Password) -> laravel::Result<()> {
    let key = failures_key(&user.email, network);

    if rate_limit::attempt(&key, FAILURES).await?.is_err() {
        invalid!(password => "account.error.throttled");
    }
    if !hash::check(password.as_str(), &user.password).await {
        invalid!(password => "account.error.password_wrong");
    }
    rate_limit::clear(&key).await?;

    Ok(())
}

/// Records a recent sign-in for the profile's dialog, which then goes on to the new passkey. The session gets a
/// new id, as at a login, because it can do more from now on.
pub async fn store(
    session: Session,
    Authenticated(user): Authenticated<User>,
    form: ValidRequest<ConfirmPassword>,
) -> laravel::Result<StatusCode> {
    verify_password(&user, form.request().ip_network(), &form.password).await?;

    session.regenerate()?;
    recent_sign_in::record(&session, user.id);

    Ok(StatusCode::NO_CONTENT)
}
