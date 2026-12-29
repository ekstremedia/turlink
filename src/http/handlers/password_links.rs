//! "Forgot your password?" where a signed-in person is asked for it (Edit profile, the delete dialog, the
//! `/admin` door, the dialog before a new passkey in `resources/js/components/ConfirmSignIn.vue`): the reset's
//! link, sent to the account's own address. A passkey cannot stand in for it.

use laravel::auth::Passwords;
use laravel::inertia;
use laravel::prelude::*;

use crate::http::handlers::password_resets::send_link;
use crate::models::User;
use crate::support::Locale;

/// Emails the link, in `locale`, and goes back to the page that asked, which is told the address it went to.
pub async fn store(
    locale: Locale,
    passwords: Passwords<User>,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Redirect> {
    send_link(locale, &passwords, &user.email).await?;
    inertia::flash("password_link", &user.email)?;

    Ok(Redirect::back())
}
