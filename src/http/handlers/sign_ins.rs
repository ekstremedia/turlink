//! "Logg ut" on the profile's list of sign-ins: one of them, or every other one. Neither asks for the
//! password: they only take access away, and someone who has lost a phone is in a hurry. Both are form visits
//! that go back to the profile, which lists what is left (`profile::show`).

use laravel::inertia;
use laravel::prelude::*;

use crate::http::handlers::{profile, sessions};
use crate::http::middleware::browser::Browser;
use crate::models::{Passkey, SignIn, User};
use crate::support::Locale;

/// Ends one of the account's sign-ins, an app's or a browser's. Another account's, or one that has ended, is a
/// 404.
pub async fn destroy(
    locale: Locale,
    Params(id): Params<String>,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Redirect> {
    if !SignIn::end(user.id, &id).await? {
        laravel::abort!(404);
    }

    if has_a_passkey(user.id).await? {
        inertia::flash("notice", "account.notice.signed_out_passkey")?;
    } else {
        inertia::flash("notice", "account.notice.signed_out")?;
    }

    Ok(Redirect::to(locale.path(profile::PATH)))
}

/// Ends every other way the account is signed in and keeps this browser. A browser that has itself been
/// ended since the request was let in ends nothing and goes to the login page.
pub async fn destroy_others(
    locale: Locale,
    session: Session,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Redirect> {
    if !SignIn::end_others_of_browser(&user, Browser::row(&session), &session.id()).await? {
        return Ok(Redirect::to(locale.path(sessions::PATH)));
    }

    if has_a_passkey(user.id).await? {
        inertia::flash("notice", "account.notice.signed_out_others_passkey")?;
    } else {
        inertia::flash("notice", "account.notice.signed_out_others")?;
    }

    Ok(Redirect::to(locale.path(profile::PATH)))
}

/// Whether the notice should also say to remove a passkey: one on a lost device still signs in, and we do not
/// know which device holds which.
async fn has_a_passkey(user_id: u64) -> laravel::Result<bool> {
    Passkey::query().filter(Passkey::user_id.eq(user_id)).exists().await
}
