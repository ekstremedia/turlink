//! A bearer token: what a mobile app holds after it logged in (`docs/app-api.md`, "Two mounts, one set of handlers").

use laravel::db::{self, Builder};
use laravel::model::{BelongsTo, create, model, update};
use laravel::time::Timestamp;
use sha2::{Digest, Sha256};

use crate::models::{SignIn, User};
use crate::support::hex;

/// What every token starts with, so a secret scanner (and a reader of a log) knows what it found, and
/// so a request with some other bearer value is refused before the database is asked.
const PREFIX: &str = "tl_";

/// Random letters and digits after the prefix: 43 of 62 is 256 bits, as much as a SHA-256 can hold.
const RANDOM_LENGTH: usize = 43;

/// One login of one app on one device. The row holds the SHA-256 of the token and never the token:
/// it is shown once, when it is made, and a copy of the table logs no one in. It ends when the app logs out
/// (`ApiToken::revoke`), when the person ends it from the list (`SignIn`) or every sign-in at once
/// (`User::end_sign_ins`), when the account is deleted (the rows go with it), or when nobody has used it for
/// 400 days (`SignIn::oldest_use`). Every read here leaves such a row out, so it is dead before `prune_unused`
/// removes it.
#[model]
pub struct ApiToken {
    pub id: u64,
    pub user_id: u64,
    /// 64 hex characters, unique: the index every authenticated request looks the token up by.
    #[serde(skip)]
    pub token_hash: String,
    /// What the app called the device, if it said.
    pub name: Option<String>,
    pub last_used_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
}

impl ApiToken {
    /// Makes a token for `user` and returns it. This is the only time it exists in the clear: the
    /// caller hands it to the app and keeps nothing.
    pub async fn issue(user: &User, name: Option<&str>) -> laravel::Result<String> {
        let token = format!("{PREFIX}{}", laravel::str::random(RANDOM_LENGTH));

        create!(ApiToken {
            user: user,
            token_hash: Self::hash(&token),
            name: name.map(str::to_owned),
        })
        .await?;

        Ok(token)
    }

    /// The row of the token the app sent, or `None` for one that was never issued, is revoked or is unused too
    /// long. The
    /// lookup is by the hash's unique index, so no comparison of secrets happens in this code: a wrong
    /// guess is a miss, and a guess that is nearly right looks the same as any other.
    pub async fn with_token(token: &str) -> laravel::Result<Option<ApiToken>> {
        if !Self::looks_like_one(token) {
            return Ok(None);
        }

        Self::live()
            .filter(ApiToken::token_hash.eq(Self::hash(token)))
            .first()
            .await
    }

    /// The account's tokens that still work, in no particular order. The index on `user_id` serves it.
    pub async fn of(user_id: u64) -> laravel::Result<Vec<ApiToken>> {
        Ok(Self::live()
            .filter(ApiToken::user_id.eq(user_id))
            .get()
            .await?
            .into_iter()
            .collect())
    }

    /// Ends the token with this number, if it is one of the account's and still works. `false` when not.
    pub async fn end(user_id: u64, id: u64) -> laravel::Result<bool> {
        let removed = Self::live()
            .filter(ApiToken::id.eq(id) & ApiToken::user_id.eq(user_id))
            .delete()
            .await?;

        Ok(removed > 0)
    }

    /// Locks the account's tokens until the transaction ends, lowest `id` first, and returns them. Whatever ends
    /// several sign-ins, or ends sign-ins and also locks walks, takes this after the account's row and before the
    /// first walk (the order of `models::friendship`): a token that ends by itself holds its own row while it waits
    /// for the walk it keeps shared (`retire_signed_out_walks`, a trigger).
    pub(crate) async fn lock_all_of(user_id: u64) -> laravel::Result<Vec<i64>> {
        db::query!("SELECT id FROM api_tokens WHERE user_id = {user_id} ORDER BY id FOR UPDATE")
            .select_as::<i64>()
            .await
    }

    /// [`lock_all_of`](Self::lock_all_of) for several accounts that are deleted together: their tokens in one
    /// statement, so that they are taken by their own numbers.
    pub(crate) async fn lock_all_of_each(user_ids: &[i64]) -> laravel::Result<()> {
        let users = serde_json::to_string(user_ids)?;
        db::query!(
            "SELECT id FROM api_tokens WHERE user_id IN (SELECT jsonb_array_elements_text({users}::jsonb)::bigint)
              ORDER BY id FOR UPDATE"
        )
        .select_as::<i64>()
        .await?;

        Ok(())
    }

    /// Locks what the walks of these tokens, locked already, will need when the tokens go: all their walks, then
    /// all their friendships, then their sources. A `DELETE` of several tokens takes this first; its trigger would
    /// otherwise take the second token's walk after the first one's friendships.
    pub(crate) async fn lock_walks_of(tokens: &[i64]) -> laravel::Result<()> {
        let tokens = serde_json::to_string(tokens)?;
        db::query!("SELECT lock_signed_out_walks(ARRAY(SELECT jsonb_array_elements_text({tokens}::jsonb)::bigint))")
            .statement()
            .await?;

        Ok(())
    }

    /// Removes every account's tokens that nobody has used for 400 days: the queue worker's hourly tick
    /// (`src/app.rs`). The index on the expression below serves it, so it is written the same way there.
    pub async fn prune_unused() -> laravel::Result<()> {
        let oldest = SignIn::oldest_use();
        db::transaction(async |_| {
            // All of them before the first walk, in the order an account's end takes them.
            let expired = db::query!(
                "SELECT id FROM api_tokens WHERE COALESCE(last_used_at, created_at) <= {oldest} ORDER BY id FOR UPDATE"
            )
            .select_as::<i64>()
            .await?;
            Self::lock_walks_of(&expired).await?;
            db::query!("DELETE FROM api_tokens WHERE COALESCE(last_used_at, created_at) <= {oldest}")
                .delete()
                .await?;

            Ok(())
        })
        .await
    }

    /// The rows that still work.
    fn live() -> Builder<ApiToken> {
        let oldest = SignIn::oldest_use();

        ApiToken::query().filter(
            ApiToken::last_used_at.gt(oldest) | (ApiToken::last_used_at.is_null() & ApiToken::created_at.gt(oldest)),
        )
    }

    /// Ends the login of the token the app sent. `true` when there was one to end.
    pub async fn revoke(token: &str) -> laravel::Result<bool> {
        if !Self::looks_like_one(token) {
            return Ok(false);
        }

        let removed = ApiToken::query()
            .filter(ApiToken::token_hash.eq(Self::hash(token)))
            .delete()
            .await?;

        Ok(removed > 0)
    }

    /// Writes down that the token was used, at most once a minute (`SignIn::is_fresh`).
    pub async fn touch(&mut self) -> laravel::Result<()> {
        if self.last_used_at.is_some_and(SignIn::is_fresh) {
            return Ok(());
        }
        let now = laravel::now().timestamp();
        update!(self { last_used_at: now }).await?;

        Ok(())
    }

    /// The SHA-256 of a token as 64 hex characters: what is stored and what is looked up.
    pub fn hash(token: &str) -> String {
        hex::encode(&Sha256::digest(token))
    }

    /// Whether `token` has the shape of one this server issues. Anything else cannot be in the table.
    fn looks_like_one(token: &str) -> bool {
        token.strip_prefix(PREFIX).is_some_and(|random| {
            random.len() == RANDOM_LENGTH && random.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
    }
}
