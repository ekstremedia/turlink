//! A browser that is signed in: what its cookie names, so that it can be ended without the others.
//! `http::middleware::browser` holds the cookie and the session's side of it.

use laravel::db::{self, Builder};
use laravel::model::{create, model, update};
use laravel::time::Timestamp;

use crate::models::{ApiToken, SignIn, Standing, User};
use crate::support::browser_names::BrowserName;

/// Random letters and digits of a browser's token: 43 of 62 is 256 bits, as much as a SHA-256 can hold.
const TOKEN_LENGTH: usize = 43;

/// One browser signed in to an account. The row holds the SHA-256 of the browser's token and never the token,
/// which only its cookie has. It ends when the browser logs out or signs in again, when the person ends it from
/// the list (`SignIn`) or every sign-in at once (`User::end_sign_ins`), when the account is deleted (the rows go
/// with it), or when nobody has used it for 400 days. Every read here leaves such a row out, so it is dead
/// before `prune_unused` removes it.
#[model]
pub struct BrowserSignIn {
    pub id: u64,
    pub user_id: u64,
    /// 64 hex characters, unique: the index a returning browser's cookie is looked up by.
    #[serde(skip)]
    pub token_hash: String,
    /// The browser's kind and system (`support::browser_names`), if its `User-Agent` told.
    pub browser: Option<String>,
    pub system: Option<String>,
    /// Written at the sign-in and then at most once a minute (`SignIn::is_fresh`).
    pub last_used_at: Timestamp,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// A browser just signed in: the row, and the token for its cookie. This is the only time the token exists in
/// the clear on the server.
pub struct Started {
    pub row: u64,
    pub token: String,
}

impl BrowserSignIn {
    /// Signs a browser in to `user`'s account. What it had before, under `replaces` (the row its session holds and
    /// the token its cookie holds, of this account or another), goes: a browser has one cookie.
    ///
    /// Written under the account's lock ([`User::standing`]), as an app's token is: a ban or a new password
    /// committed since `user` was read refuses it, and one that comes after removes it.
    pub async fn start(
        user: &User,
        name: BrowserName,
        replaces: (Option<u64>, Option<&str>),
    ) -> laravel::Result<Result<Started, Standing>> {
        let token = laravel::str::random(TOKEN_LENGTH);

        db::transaction(async |_| {
            let standing = user.standing().await?;
            if standing != Standing::AsChecked {
                return Ok(Err(standing));
            }
            Self::forget(replaces.0, replaces.1).await?;
            let row = create!(BrowserSignIn {
                user_id: user.id,
                token_hash: ApiToken::hash(&token),
                browser: name.browser.map(str::to_owned),
                system: name.system.map(str::to_owned),
                last_used_at: laravel::now().timestamp(),
            })
            .await?;

            Ok(Ok(Started {
                row: row.id,
                token: token.clone(),
            }))
        })
        .await
    }

    /// The account's row with this number, while it works: the one read every signed-in request makes, by the
    /// primary key.
    pub async fn find_live(user_id: u64, id: u64) -> laravel::Result<Option<BrowserSignIn>> {
        Self::live()
            .filter(BrowserSignIn::id.eq(id) & BrowserSignIn::user_id.eq(user_id))
            .first()
            .await
    }

    /// The account's row that the token of a browser's cookie names, while it works. By the hash's unique index,
    /// so no comparison of secrets happens in this code.
    pub async fn with_token(user_id: u64, token: &str) -> laravel::Result<Option<BrowserSignIn>> {
        Self::live()
            .filter(BrowserSignIn::token_hash.eq(ApiToken::hash(token)) & BrowserSignIn::user_id.eq(user_id))
            .first()
            .await
    }

    /// The account's rows that work, in no particular order. The index on `user_id` serves it.
    pub async fn of(user_id: u64) -> laravel::Result<Vec<BrowserSignIn>> {
        Ok(Self::live()
            .filter(BrowserSignIn::user_id.eq(user_id))
            .get()
            .await?
            .into_iter()
            .collect())
    }

    /// Writes down that the browser was used, at most once a minute. An update of the row that is there: one
    /// ended meanwhile is not brought back.
    pub async fn touch(&mut self) -> laravel::Result<()> {
        if SignIn::is_fresh(self.last_used_at) {
            return Ok(());
        }
        let now = laravel::now().timestamp();
        update!(self { last_used_at: now }).await?;

        Ok(())
    }

    /// Ends the row with this number, if it is one of the account's and still works. `false` when not.
    pub async fn end(user_id: u64, id: u64) -> laravel::Result<bool> {
        let removed = Self::live()
            .filter(BrowserSignIn::id.eq(id) & BrowserSignIn::user_id.eq(user_id))
            .delete()
            .await?;

        Ok(removed > 0)
    }

    /// Removes what one browser holds: the row of its session and the row of its cookie's token. A `NULL`
    /// matches nothing.
    pub async fn forget(row: Option<u64>, token: Option<&str>) -> laravel::Result<()> {
        if row.is_none() && token.is_none() {
            return Ok(());
        }
        let row = row.map(|row| row as i64);
        let hash = token.map(ApiToken::hash);
        db::query!("DELETE FROM browser_sign_ins WHERE id = {row} OR token_hash = {hash}")
            .delete()
            .await?;

        Ok(())
    }

    /// Removes every account's rows that nobody has used for 400 days: the queue worker's hourly tick
    /// (`src/app.rs`). The index on `last_used_at` serves it.
    pub async fn prune_unused() -> laravel::Result<()> {
        BrowserSignIn::query()
            .filter(BrowserSignIn::last_used_at.le(SignIn::oldest_use()))
            .delete()
            .await?;

        Ok(())
    }

    /// The rows that still work.
    fn live() -> Builder<BrowserSignIn> {
        BrowserSignIn::query().filter(BrowserSignIn::last_used_at.gt(SignIn::oldest_use()))
    }
}
