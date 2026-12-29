//! Logging in from the app with an email address and a password: the first login on a device, before
//! the account has a passkey. The answer is a token (`tokens::issue`), not a session.

use laravel::prelude::*;
use laravel::validation::ValidRequest;

use crate::http::handlers::api::tokens::{self, Proof};
use crate::http::handlers::sessions::{Login, check_login};

/// Logs in with email and password (the site's [`Login`] input, and `device` to name the token) and
/// answers `{ token, user }`.
pub async fn store(login: ValidRequest<Login>) -> laravel::Result<Response> {
    let (user, _) = check_login(&login).await?;
    // Said only after the right password: a stranger learns nothing from it.
    if user.is_banned() {
        return Ok(tokens::closed(Proof::Password));
    }

    tokens::issue(&user, login.device.as_deref(), Proof::Password).await
}
