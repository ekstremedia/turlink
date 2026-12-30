//! Who may use `/admin`. Only these two commands change it (and `dev:accounts`, on a developer's own site): the
//! panel has no way to make an administrator, and administrators cannot be edited or removed there.
//!
//! ```shell
//! turlink-web admin:grant <username>
//! turlink-web admin:revoke <username>
//! ```
//!
//! A change counts from the account's next request, since every request reads the account again.
//! A revoke also ends what the account's passkeys could open (`Passkey::opens_admin`): granting again
//! does not bring that back.

use laravel::console::{Console, command};
use laravel::db;
use laravel::model::update;

use crate::models::{Passkey, User};

/// Let an account into the administrators' area.
#[command("admin:grant")]
pub async fn grant(
    /// The account's username, without the `@`.
    username: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    set_admin(&username, true, console).await
}

/// Take an account's way into the administrators' area away.
#[command("admin:revoke")]
pub async fn revoke(
    /// The account's username, without the `@`.
    username: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    set_admin(&username, false, console).await
}

/// Makes the [`change`] and says what became of it. Exit status 1 when it was not made.
async fn set_admin(username: &str, is_admin: bool, console: &mut Console) -> laravel::Result<u8> {
    // Usernames are stored lower-case.
    let username = username.to_lowercase();

    match change(&username, is_admin).await? {
        Change::Made => {
            let now = if is_admin { "is" } else { "is not" };
            console.success(format!("`{username}` {now} an administrator."));

            return Ok(0);
        }
        Change::Banned => console.error(format!("`{username}` is banned. Unban the account first.")),
        Change::NoAccount => console.error(format!("No account has the username `{username}`.")),
    }

    Ok(1)
}

/// Sets the flag, and on a revoke takes the door away from the account's passkeys, both or neither. Not for a grant to
/// a banned account: the panel changes no administrator, so nobody could lift that ban again. Setting what is already
/// set is not an error.
pub(super) async fn change(username: &str, is_admin: bool) -> laravel::Result<Change> {
    let Some(found) = User::query().filter(User::username.eq(username)).first().await? else {
        return Ok(Change::NoAccount);
    };

    db::transaction(async |_| {
        // Read again with the row locked, the lock the panel's ban takes: a ban committed since the lookup is
        // seen here, and one that starts now waits and then finds an administrator.
        let locked = User::query()
            .filter(User::id.eq(found.id))
            .lock_for_update()
            .first()
            .await?;
        let Some(mut user) = locked else {
            return Ok(Change::NoAccount);
        };
        if is_admin && user.is_banned() {
            return Ok(Change::Banned);
        }
        update!(user { is_admin }).await?;
        if !is_admin {
            Passkey::query()
                .filter(Passkey::user_id.eq(user.id))
                .update()
                .opens_admin(false)
                .await?;
        }
        laravel::Result::Ok(Change::Made)
    })
    .await
}

/// What became of a grant or a revoke once the account's row was locked.
pub(super) enum Change {
    Made,
    Banned,
    NoAccount,
}
