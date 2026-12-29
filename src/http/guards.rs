//! Who a request is: the account behind a browser's session ([`Accounts`], with `middleware::browser`) and the one
//! behind a mobile app's bearer token ([`ApiTokens`], `docs/app-api.md`, "Two mounts, one set of handlers").
//!
//! **Both refuse a banned account**, on every request and from the row they load anyway. A ban also removes the
//! account's sessions and tokens, so this is what keeps a way in that was forgotten, or that raced the ban, shut.

use laravel::auth::{RequestGuard, UserProvider};
use laravel::container::singleton;
use laravel::hash::PasswordHash;
use laravel::model::update;
use laravel::prelude::*;

use crate::models::{ApiToken, User};

/// The session guard's users (`src/app.rs`): `model::Users<User>`, except that a banned account is nobody to a
/// session, and that the guard is never given a remember token. A browser stays signed in by a row and a cookie
/// of its own (`middleware::browser`); without a token the framework's remember cookie, one for the whole
/// account, signs nobody in, one issued before that change included. The account is found by email address at the
/// login all the same, so that the login can say the account is closed once the password has proved whose it is.
#[singleton]
pub struct Accounts;

impl UserProvider for Accounts {
    type User = User;

    async fn find(&self, id: &u64) -> laravel::Result<Option<User>> {
        let account = User::find(*id).await?.filter(|user| !user.is_banned());

        Ok(account.map(|mut user| {
            user.remember_token = None;
            user
        }))
    }

    async fn find_for_login(&self, email: &str) -> laravel::Result<Option<User>> {
        User::first_where(User::email.eq(email)).await
    }

    async fn update_password(&self, user: &User, password: &PasswordHash) -> laravel::Result<()> {
        let mut user = user.clone();
        update!(user {
            password: password.clone()
        })
        .await?;

        Ok(())
    }

    /// Writes nothing: the framework asks for a new token at every logout, and no token is read any more.
    async fn update_remember_token(&self, _user: &User, _token: &str) -> laravel::Result<()> {
        Ok(())
    }
}

/// Logs in a request that carries `Authorization: Bearer <token>`, for the routes under `/api` that
/// `Authenticate::via::<ApiTokens>()` protects (`routes::api`).
///
/// The token is looked up by its hash in the unique index and nowhere else (`ApiToken::with_token`). A request
/// with no token, a token of the wrong shape, one never issued or one that was revoked is a guest, as is one
/// of a banned account, and the middleware answers the guest with a 401. The token's last use is written at
/// most once a minute.
#[singleton]
pub struct ApiTokens;

impl RequestGuard for ApiTokens {
    type User = User;

    async fn user(&self, request: &mut Request) -> laravel::Result<Option<User>> {
        let Some(token) = request.bearer_token() else {
            return Ok(None);
        };
        let Some(mut token) = ApiToken::with_token(token).await? else {
            return Ok(None);
        };
        token.touch().await?;

        Ok(User::find(token.user_id).await?.filter(|user| !user.is_banned()))
    }
}
