//! A new password for an account, from the server's shell.
//!
//! ```shell
//! turlink-web account:password <username>
//! ```
//!
//! `/admin` changes no administrator, so for one who has lost the password this is the only way back in. It
//! also works when no mail can be sent.

use laravel::console::{Console, command};
use laravel::db;
use laravel::hash;
use laravel::model::update;

use crate::models::User;

/// Give an account a new password, shown once, and sign it out everywhere.
///
/// The password is made here and never taken as an argument, which the shell would keep in its history. It is
/// the only thing on stdout. Passkeys stay, and a banned account stays closed.
#[command("account:password")]
pub async fn set_password(
    /// The account's username, without the `@`.
    username: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    // Usernames are stored lower-case.
    let username = username.to_lowercase();
    let password = User::new_password();
    // Hashed before the row is locked: it is slow on purpose.
    let hashed = hash::make(&password).await?;

    let changed = db::transaction(async |_| {
        let found = User::query()
            .filter(User::username.eq(&username))
            .lock_for_update()
            .first()
            .await?;
        let Some(mut user) = found else {
            return Ok(None);
        };
        update!(user { password: hashed }).await?;
        User::end_sign_ins(user.id).await?;

        laravel::Result::Ok(Some(user))
    })
    .await?;

    let Some(user) = changed else {
        console.error(format!("No account has the username `{username}`."));

        return Ok(1);
    };
    if user.is_banned() {
        console.warn(format!("`{username}` is banned and stays closed."));
    }
    console.success(format!(
        "`{username}` is signed out everywhere and has a new password, shown only now:"
    ));
    console.line(password);

    Ok(0)
}
