//! Logging in and out: the login page, the form it posts, and the logout button.

use laravel::auth::{Auth, UserProvider};
use laravel::axum::Extension;
use laravel::db;
use laravel::hash::{self, Password, PasswordHash};
use laravel::head;
use laravel::inertia::{self, Inertia, Page, props};
use laravel::model::update;
use laravel::prelude::*;
use laravel::rate_limit::{self, Limit};
use laravel::validation::{ValidRequest, invalid};
use serde_json::{Value, json};

use crate::config::contact::Contact;
use crate::features;
use crate::http::guards::Accounts;
use crate::http::handlers::profile;
use crate::http::middleware::browser::{COOKIE, ThisBrowser};
use crate::http::middleware::{recent_sign_in, reset_by_email_offered};
use crate::models::{Standing, User};
use crate::support::Locale;
use crate::support::security_mail::{self, Change};

/// The login page's address, without the language's prefix. The form posts to `/login`, which stays.
pub const PATH: &str = "/logg-inn";

/// How many wrong passwords one address may try for one email address: a burst of five, then
/// one more every twelve seconds. A try is counted before the password is looked at, so that many sent at once
/// cannot all pass the count, and a right one clears it. The app's login
/// (`handlers::api::sessions`) counts with the same limit and the same key, so the two share one count.
pub(crate) const FAILURES: Limit = Limit::per_minute(5);

/// What the count of wrong passwords is kept under: the email address and where it was tried from, a
/// `Request::ip_network` (an IPv6 subscriber has a whole /64 to guess from).
pub(crate) fn failures_key(email: &str, network: impl std::fmt::Display) -> String {
    format!("login:{email}|{network}")
}

/// An email address and a password. The address is lower-cased like the one that was stored. The app's
/// login (`handlers::api::sessions`) takes the same input, one definition for both, and adds `device`.
#[laravel::input]
#[validate(anyone)]
pub struct Login {
    #[transform(lowercase)]
    #[validate(
        required.message("account.error.email_required"),
        email.message("account.error.email_format")
    )]
    email: String,
    // A password the hash cannot take (over 72 bytes) cannot be the right one: the same answer as any wrong one.
    #[validate(
        required.message("account.error.password_required"),
        invalid = "account.error.credentials"
    )]
    password: Password,
    /// What the app calls the phone, to name its token. Only the app sends it; the site's form has no such field.
    pub(crate) device: Option<String>,
}

/// The site and app share a limit with password confirmations. `Auth::validate` would also keep
/// a separate count for the site that a successful app login could never clear.
/// Return a replacement hash when the site needs to renew it.
pub(super) async fn check_login(login: &ValidRequest<Login>) -> laravel::Result<(User, Option<PasswordHash>)> {
    let key = failures_key(&login.email, login.request().ip_network());
    if rate_limit::attempt(&key, FAILURES).await?.is_err() {
        invalid!(email => "account.error.throttled");
    }

    let password = login.password.as_str();
    let Some(user) = Accounts.find_for_login(&login.email).await? else {
        // An unknown email must take as long as a wrong password.
        hash::make(password).await?;
        invalid!(email => "account.error.credentials");
    };
    // Even an older, cheaper hash must take at least the time of today's work factor.
    let check = hash::check(password, &user.password);
    let (right, renewal) = if hash::needs_rehash(&user.password) {
        let (right, renewed) = tokio::join!(check, hash::make(password));
        (right, Some(renewed?))
    } else {
        (check.await, None)
    };
    if !right {
        invalid!(email => "account.error.credentials");
    }
    rate_limit::clear(&key).await?;
    Ok((user, renewal))
}

/// The login page in `locale`. It leads to a new account only while the site takes them.
pub async fn create(locale: Locale, request: Request) -> laravel::Result<Page> {
    head::merge(
        locale
            .head(PATH, locale.t("meta.login.description"))
            .title(locale.t("account.login.title")),
    );

    let mut messages = json!(locale.messages(&[
        "account.login.",
        "account.field.",
        "account.password.",
        "account.error.",
        "error.generic",
        "nav.",
        "common.",
    ]));
    say_where_to_write(&mut messages, locale);
    super::local_sessions::offer(locale, &request).await?;

    Ok(inertia::render(
        "account/Login",
        props! {
            canRegister => features::can_register().await?,
            canReset => reset_by_email_offered(),
            messages => messages,
            languages => Locale::switcher(PATH),
        },
    ))
}

/// A closed account is told where to write, when the site has an address for it. The sentence is put together
/// here, so the page only ever translates one key.
pub(crate) fn say_where_to_write(messages: &mut Value, locale: Locale) {
    if let Some(email) = Contact::address() {
        messages["account.error.banned"] = json!(locale.t("account.closed_contact").replace("{email}", &email));
    }
}

/// Logs in and keeps this browser logged in (`middleware::browser`, 400 days): the form has no
/// checkbox, and a trip app is used from one's own phone.
///
/// An unknown email address and a wrong password get the same answer, so the form cannot be
/// used to find out who has an account.
pub async fn store(
    locale: Locale,
    auth: Auth<User>,
    session: Session,
    Extension(browser): ThisBrowser,
    login: ValidRequest<Login>,
) -> laravel::Result<Redirect> {
    let (mut user, renewal) = check_login(&login).await?;
    // Said only after the right password: a stranger learns nothing from it.
    if user.is_banned() {
        invalid!(email => "account.error.banned");
    }
    if let Some(password) = renewal {
        // The hash was made outside the lock. A concurrent password change or ban still wins.
        db::transaction(async |_| {
            match user.standing().await? {
                Standing::AsChecked => update!(user { password }).await?,
                Standing::Banned => invalid!(email => "account.error.banned"),
                Standing::PasswordChanged => invalid!(email => "account.error.credentials"),
            }
            Ok(())
        })
        .await?;
    }
    let cookie = match browser.sign_in(&auth, &session, &user).await? {
        Ok(cookie) => cookie,
        // Closed, or given another password, while this one was being checked.
        Err(Standing::Banned) => invalid!(email => "account.error.banned"),
        Err(_) => invalid!(email => "account.error.credentials"),
    };
    recent_sign_in::record(&session, user.id);
    crate::support::friend_mail::remember_language(user.id, locale).await;
    security_mail::notify(&user, locale, Change::SignIn).await;

    Ok(Redirect::to(locale.path(profile::PATH)).with_cookie(cookie))
}

/// Logs this browser out, and no other, and goes to the landing page with a full page load: it is
/// a plain view, not an Inertia page. The key of the encrypted history is thrown away, so the back
/// button cannot show the profile again.
pub async fn destroy(
    locale: Locale,
    auth: Auth<User>,
    session: Session,
    Extension(browser): ThisBrowser,
    inertia: Inertia,
) -> laravel::Result<Response> {
    browser.sign_out(&auth, &session).await?;
    inertia.clear_history();

    Ok(inertia
        .location(locale.path("/"))
        .into_response()
        .without_cookie(COOKIE))
}
