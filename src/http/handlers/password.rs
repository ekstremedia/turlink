//! The signed-in person changes their own password, on the page that edits the profile. Every other sign-in
//! of the account ends with it (`User::end_sign_ins`); this browser stays signed in and the passkeys stay.

use laravel::auth::Auth;
use laravel::axum::Extension;
use laravel::cookie::Cookie;
use laravel::db;
use laravel::hash::{self, Password, PasswordHash};
use laravel::inertia;
use laravel::model::update;
use laravel::prelude::*;
use laravel::validation::invalid;

use crate::http::handlers::{profile, sessions};
use crate::http::middleware::browser::{Browser, ThisBrowser};
use crate::http::middleware::recent_sign_in;
use crate::models::{Standing, User};
use crate::support::Locale;
use crate::support::security_mail::{self, Change};

/// The password of today, and the new one with the rules of a new account (`registrations::Register`).
#[laravel::input]
#[validate(authenticated)]
pub struct ChangePassword {
    #[validate(
        required.message("account.error.password_required"),
        current_password.message("account.error.password_wrong"),
        invalid = "account.error.password_long"
    )]
    current_password: Password,
    #[validate(
        required.message("account.error.password_required"),
        password.message("account.error.password_short"),
        invalid = "account.error.password_long"
    )]
    password: Password,
}

/// Saves the new password, ends every other sign-in and goes back to the profile in `locale`.
pub async fn update(
    locale: Locale,
    auth: Auth<User>,
    session: Session,
    Extension(browser): ThisBrowser,
    Authenticated(mut user): Authenticated<User>,
    Valid(form): Valid<ChangePassword>,
) -> laravel::Result<Redirect> {
    // Hashed before the row is locked: it is slow on purpose.
    let password = hash::make(form.password.as_str()).await?;
    let id = user.id;

    // The new password and the end of every sign-in are one transaction.
    let written = db::transaction(async |_| match user.standing_with_address(true).await? {
        // An administrator may have set a new password since the old one was checked: theirs stands.
        (Standing::PasswordChanged, _) => invalid!(current_password => "account.error.password_wrong"),
        // Closed since this request was let in: nothing changes, and there is no browser to keep.
        (Standing::Banned, _) => Ok(None),
        (Standing::AsChecked, address) => {
            update!(user { password }).await?;
            User::end_sign_ins(id).await?;
            Ok(Some((user.password.clone(), address)))
        }
    })
    .await?;

    let cookie = match written {
        Some((written, address)) => {
            if let Some(address) = address {
                security_mail::notify_address(id, &address, locale, Change::PasswordChanged).await;
            }
            sign_in_again(&browser, &auth, &session, id, &written).await?
        }
        None => None,
    };
    let Some(cookie) = cookie else {
        return Ok(Redirect::to(locale.path(sessions::PATH)));
    };
    // The password of today was just checked.
    recent_sign_in::record(&session, id);
    inertia::flash("notice", "account.notice.password_changed")?;

    Ok(Redirect::to(locale.path(profile::PATH)).with_cookie(cookie))
}

/// Signs this browser in to account `id` after [`User::end_sign_ins`], with a new session and a new sign-in,
/// and answers its cookie. Only while the password is still the one just `written`: an administrator's,
/// committed since, must not be handed to whoever holds the old session or link. A banned account is not signed
/// in either. Another tab's request in the same instant finds its sign-in gone and may drop these cookies, which
/// leaves the browser signed out (it fails closed).
pub(crate) async fn sign_in_again(
    browser: &Browser,
    auth: &Auth<User>,
    session: &Session,
    id: u64,
    written: &PasswordHash,
) -> laravel::Result<Option<Cookie>> {
    let Some(fresh) = User::find(id)
        .await?
        .filter(|fresh| fresh.password.as_str() == written.as_str())
    else {
        return Ok(None);
    };

    Ok(browser.sign_in(auth, session, &fresh).await?.ok())
}
