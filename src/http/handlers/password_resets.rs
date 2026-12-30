//! A forgotten password: the page that asks for a link by email (`create`, `store`) and the page the link
//! opens, where the new password is chosen (`edit`, `update`). A signed-in person asks for the same link
//! through `password_links`. The token is the framework's (`Passwords`):
//! single-use, good for 60 minutes, only the newest one works, kept hashed in the cache.
//!
//! Whoever asks gets one answer, whether the address has an account, has none, is closed or has asked too
//! often, so the form cannot be used to find out who has an account.
//!
//! The reset page's address holds the token, so it is served with `Referrer-Policy: no-referrer`
//! (`keep_private`) and kept out of the session (`unremembered_reset_page`). Both bear on what comes after it:
//! a refused form is sent back to the link by name, and every way out of the page is a full page load.

use laravel::auth::{Auth, Passwords};
use laravel::axum::Extension;
use laravel::db;
use laravel::hash::Password;
use laravel::head::{self, Head};
use laravel::inertia::{self, Inertia, Page, props};
use laravel::mail;
use laravel::prelude::*;
use laravel::rate_limit::{self, Limit};
use laravel::validation::{InvalidInput, Validate, ValidationError, invalid};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::json;

use crate::http::handlers::password::sign_in_again;
use crate::http::handlers::profile;
use crate::http::handlers::sessions::{self, say_where_to_write};
use crate::http::middleware::browser::ThisBrowser;
use crate::http::middleware::recent_sign_in;
use crate::mail::ResetPasswordMail;
use crate::models::{Standing, User};
use crate::support::Locale;
use crate::support::locale::text_key;
use crate::support::security_mail::{self, Change};

/// The address of the page that asks for a link, without the language's prefix. Its form posts to
/// `/forgot-password`, which stays.
pub const PATH: &str = "/glemt-passord";

/// Where the page that a link opens is, without the language's prefix: the token follows. Its form posts to
/// `/reset-password`, which stays.
pub const RESET_PATH: &str = "/nytt-passord";

/// How many links may be asked for one email address: beside the route's limit for the network address, so
/// that nobody's mailbox can be filled from many of them.
const LINKS: Limit = Limit::per_hour(5);

/// What a link that no longer works is answered with: used, replaced by a newer one, too old, or never one.
const DEAD_LINK: &str = text_key("account.error.reset_link");

/// Stands in the reset page's path when what was posted has no token to put there. It is no link's token.
const NO_TOKEN: &str = "invalid";

/// The address a link is asked for.
#[laravel::input]
#[validate(anyone)]
pub struct ForgotPassword {
    #[transform(lowercase)]
    #[validate(
        bail,
        required.message("account.error.email_required"),
        email.message("account.error.email_format"),
        max_length(255).message("account.error.email_format")
    )]
    email: String,
}

/// The page that asks for a link, in `locale`.
pub async fn create(locale: Locale) -> laravel::Result<Page> {
    head::merge(
        locale
            .head(PATH, locale.t("meta.forgot.description"))
            .title(locale.t("account.forgot.title")),
    );

    Ok(inertia::render(
        "account/ForgotPassword",
        props! {
            messages => locale.messages(&[
                "account.forgot.",
                "account.field.",
                "account.password.",
                "account.error.",
                "error.generic",
                "nav.",
                "common.",
            ]),
            languages => Locale::switcher(PATH),
        },
    ))
}

/// Emails a link to the address's account, if it has one that is open, and says the same whatever it did.
pub async fn store(
    locale: Locale,
    passwords: Passwords<User>,
    Valid(form): Valid<ForgotPassword>,
) -> laravel::Result<Redirect> {
    send_link(locale, &passwords, &form.email).await?;
    inertia::flash("notice", "account.forgot.sent")?;

    Ok(Redirect::to(locale.path(PATH)))
}

/// Queues the mail with a link for `email`'s account, in `locale`: to an open account, and [`LINKS`] times an
/// hour. It tells the caller nothing of which it was.
pub(crate) async fn send_link(locale: Locale, passwords: &Passwords<User>, email: &str) -> laravel::Result<()> {
    if rate_limit::attempt(&format!("password-link:{email}"), LINKS)
        .await?
        .is_ok()
    {
        let sent = passwords
            .send_reset_link_with(email, async |user: User, token| {
                if user.is_banned() {
                    return Ok(());
                }
                let link = ResetPasswordMail {
                    locale,
                    url: reset_url(locale, &token, email),
                    username: user.username.clone(),
                };

                mail::to(&user).queue(link).await
            })
            .await;
        // Only an address with an account has a mail that can fail, so a failure must not change the answer.
        // The framework has dropped the unsent token by now.
        if let Err(error) = sent {
            laravel::report(error);
        }
    }

    Ok(())
}

/// A token is URL-safe Base64 and stays as it is; what else a typed address holds is encoded.
const TOKEN: AsciiSet = NON_ALPHANUMERIC.remove(b'-').remove(b'_');

/// The reset page's path and query, without the language's prefix.
fn reset_page(token: &str, email: &str) -> String {
    format!(
        "{RESET_PATH}/{}?email={}",
        utf8_percent_encode(token, &TOKEN),
        utf8_percent_encode(email, NON_ALPHANUMERIC)
    )
}

/// Whether `token` can be a link's (URL-safe Base64), and so has a place of its own in a path: a browser would
/// read `..` there as a step up.
fn is_token(token: &str) -> bool {
    !token.is_empty()
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// The address of a link, held to the rule of the forms.
#[laravel::input]
struct LinkAddress {
    #[validate(email)]
    email: String,
}

/// The account a link is for, while the link works. What is no email address has none, and is not looked up:
/// the database refuses even to be asked about some of them (a NUL).
async fn account_of(passwords: &Passwords<User>, email: &str, token: &str) -> laravel::Result<Option<User>> {
    let address = LinkAddress {
        email: email.to_owned(),
    };
    if address.validate().await.is_err() {
        return Ok(None);
    }

    passwords.validate(email, token).await
}

/// The link of the email. From `APP_URL` and never from the request, whose host is the sender's to choose;
/// `Locale::url` names turlink.no on every machine, so it would not do either.
fn reset_url(locale: Locale, token: &str, email: &str) -> String {
    let site = laravel::config().app.url.trim_end_matches('/').to_owned();

    format!("{site}{}", locale.path(&reset_page(token, email)))
}

/// The email address in a link's query string.
#[laravel::query]
pub struct ResetLink {
    #[default]
    email: String,
}

/// The page a link opens, in `locale`. A link that no longer works says so before anything is typed. A
/// browser signed in to another account than the link's is told which password it is about to change.
pub async fn edit(
    locale: Locale,
    auth: Auth<User>,
    passwords: Passwords<User>,
    token: String,
    link: ResetLink,
) -> laravel::Result<Page> {
    head::merge(Head::new().title(locale.t("account.reset.title")));

    let email = link.email.to_lowercase();
    let account = account_of(&passwords, &email, &token).await?;
    let signed_in_as = auth
        .user()
        .await?
        .filter(|me| account.as_ref().is_some_and(|account| account.id != me.id))
        .map(|me| me.username.clone());
    let mut messages = json!(locale.messages(&[
        "account.reset.",
        "account.placeholder.new_password",
        "account.field.",
        "account.password.",
        "account.error.",
        "error.generic",
        "nav.",
        "common.",
    ]));
    say_where_to_write(&mut messages, locale);

    Ok(inertia::render(
        "account/ResetPassword",
        props! {
            languages => Locale::switcher(&reset_page(&token, &email)),
            account => account.map(|account| account.username),
            signedInAs => signed_in_as,
            token => token,
            email => email,
            messages => messages,
        },
    ))
}

/// The link as the reset page posted it: what a refusal's way back is built from.
#[laravel::input]
#[validate(anyone)]
pub struct PostedLink {
    #[serde(default)]
    token: String,
    #[serde(default)]
    #[transform(lowercase)]
    email: String,
}

/// What the reset page posts: the link's two halves and the new password, with the rules of a new account
/// (`registrations::Register`).
#[laravel::input]
#[validate(anyone)]
pub struct ResetPassword {
    #[validate(required.message("account.error.reset_link"))]
    token: String,
    #[transform(lowercase)]
    #[validate(required.message("account.error.reset_link"))]
    email: String,
    #[validate(
        required.message("account.error.password_required"),
        password.message("account.error.password_short"),
        invalid = "account.error.password_long"
    )]
    password: Password,
}

/// Saves the new password, ends every sign-in of the account, app tokens included (passkeys stay), and signs
/// this browser in to it. A browser signed in to another account stays on its own.
///
/// It validates by hand, not with `Valid`: a refusal goes back to the link by name, because `Redirect::back()`
/// would get no `Referer` from this page and go to whatever page the session saw last. Nothing posted is
/// flashed to the session, so the token is not written there. What is not even a link (only a hand-made
/// request) is answered as a dead one.
pub async fn update(
    locale: Locale,
    auth: Auth<User>,
    session: Session,
    passwords: Passwords<User>,
    inertia: Inertia,
    Extension(browser): ThisBrowser,
    request: Request,
) -> laravel::Result<Response> {
    let refused = |back: Redirect, errors: &InvalidInput| Ok(back.with_errors(errors).into_response());
    let link = match request.validate::<PostedLink>().await {
        Ok(link) if is_token(&link.token) => link,
        Ok(_) | Err(ValidationError::Invalid(_)) => {
            let nowhere = Redirect::to(locale.path(&reset_page(NO_TOKEN, "")));
            return refused(nowhere, &InvalidInput::new().with("email", DEAD_LINK));
        }
        Err(ValidationError::Failed(error)) => return Err(error),
    };
    let back = Redirect::to(locale.path(&reset_page(&link.token, &link.email)));

    let form: ResetPassword = match request.validate().await {
        Ok(form) => form,
        Err(ValidationError::Invalid(errors)) => return refused(back, &errors),
        Err(ValidationError::Failed(error)) => return Err(error),
    };
    // Asked before the reset, which ends the account's own sessions.
    let signed_in = auth.user().await?.map(|me| me.id);
    let user = match change(&passwords, &form).await {
        Ok(user) => user,
        Err(error) => {
            return match error.downcast_ref::<InvalidInput>() {
                Some(errors) => refused(back, errors),
                None => Err(error),
            };
        }
    };

    security_mail::notify(&user, locale, Change::PasswordReset).await;
    let mut cookie = None;
    let next = if signed_in.is_some_and(|id| id != user.id) {
        inertia::flash("notice", "account.notice.password_reset_other")?;
        profile::PATH
    } else {
        cookie = sign_in_again(&browser, &auth, &session, user.id, &user.password).await?;
        if cookie.is_some() {
            recent_sign_in::record(&session, user.id);
            crate::support::friend_mail::remember_language(user.id, locale).await;
            inertia::flash("notice", "account.notice.password_reset")?;
            profile::PATH
        } else {
            sessions::PATH
        }
    };

    // A full page load: the reset page's `Referrer-Policy` holds for its whole document, and an Inertia visit
    // would keep that document, so that a form refused later went "back" to a page from before this one.
    let response = inertia.location(locale.path(next)).into_response();
    Ok(match cookie {
        Some(cookie) => response.with_cookie(cookie),
        None => response,
    })
}

/// Writes the new password of the link's account and ends its sign-ins, or says why the link changes nothing.
async fn change(passwords: &Passwords<User>, form: &ResetPassword) -> laravel::Result<User> {
    // One transaction: a password that changed while an app token lived on would leave whoever had the old
    // one signed in. The cache's `database` store is in it too, so a failure leaves the link to be tried again.
    db::transaction(async |_| {
        let Some(user) = account_of(passwords, &form.email, &form.token).await? else {
            invalid!(email => DEAD_LINK);
        };
        // Said only to whoever holds the link. The row stays locked, so a ban cannot slip in behind the check.
        if user.standing().await? == Standing::Banned {
            invalid!(email => "account.error.banned");
        }
        // `reset` hashes here, holding the connection and the row, which `password::update` takes care not
        // to do: the framework hashes between its check of the token and its write, and takes no hash made
        // beforehand. Only the holder of a live link gets this far.
        let user = passwords
            .reset(&form.email, &form.token, &form.password)
            .await
            .map_err(dead_link)?;
        User::end_sign_ins(user.id).await?;

        Ok(user)
    })
    .await
}

/// The framework refuses a link that stopped working since it was checked with an English sentence on
/// `email`; the page is given our own key.
fn dead_link(error: laravel::Error) -> laravel::Error {
    match error.downcast_ref::<InvalidInput>() {
        Some(_) => InvalidInput::new().with("email", DEAD_LINK).into(),
        None => error,
    }
}
