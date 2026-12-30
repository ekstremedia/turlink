//! Creating an account: the register page and the form it posts.

use laravel::auth::Auth;
use laravel::axum::Extension;
use laravel::db;
use laravel::hash::Password;
use laravel::head;
use laravel::inertia::{self, Page, props};
use laravel::model::create;
use laravel::prelude::*;
use laravel::validation::invalid;

use crate::config::legal;
use crate::features;
use crate::http::handlers::{profile, sessions};
use crate::http::middleware::browser::ThisBrowser;
use crate::http::middleware::recent_sign_in;
use crate::models::User;
use crate::rules::UsernameFormat;
use crate::support::Locale;
use crate::support::clashes::refuse_clash;

/// The register page's address, without the language's prefix. The form posts to `/register`, which stays.
pub const PATH: &str = "/opprett-konto";

/// What a new account is made of. The messages are text keys (`account.error.*` in
/// `lang/*.json`): the page translates them, so the server needs no catalogue of its own for the
/// four languages. The username and the email address are lower-cased before the rules run, so
/// `Mari` and `mari` are the same username and the unique indexes agree with the form. The app's
/// registration (`handlers::api::registrations`) takes the same input, one definition for both, and adds
/// `device`.
#[laravel::input]
#[validate(anyone)]
pub struct Register {
    #[validate(
        required.message("account.error.name_required"),
        max_length(95).message("account.error.name_long"),
        // No control characters: a NUL cannot be stored in a Postgres text column and would answer 500.
        regex(r"\A[^\p{Cc}]*\z").message("account.error.name_chars")
    )]
    name: String,
    #[transform(lowercase)]
    #[validate(
        bail,
        required.message("account.error.username_required"),
        UsernameFormat,
        unique(User::username).message("account.error.username_taken")
    )]
    username: String,
    #[transform(lowercase)]
    #[validate(
        bail,
        required.message("account.error.email_required"),
        email.message("account.error.email_format"),
        max_length(255).message("account.error.email_format"),
        unique(User::email).message("account.error.email_taken")
    )]
    email: String,
    #[validate(
        required.message("account.error.password_required"),
        password.message("account.error.password_short"),
        invalid = "account.error.password_long"
    )]
    password: Password,
    /// What the app calls the phone, to name its token. Only the app sends it; the site's form has no such field.
    pub(crate) device: Option<String>,
    /// Sent only when the person agrees to this particular published version.
    #[validate(invalid = "account.error.terms")]
    terms_version: Option<String>,
    /// The app supplies its document language. On the web the route determines it.
    #[validate(invalid = "account.error.terms")]
    terms_locale: Option<String>,
}

impl Register {
    /// Makes the account the form describes. A username or an address another request took since the rules
    /// ran is refused as the rules would have.
    pub(super) async fn create_user(&self) -> laravel::Result<User> {
        refuse_clash(async || {
            create!(User {
                name: &self.name,
                username: &self.username,
                email: &self.email,
                password: &self.password,
            })
            .await
        })
        .await
    }

    /// Registering for oneself. An administrator creating an account cannot agree for its owner.
    pub async fn register(&self, page: Option<Locale>) -> laravel::Result<User> {
        let terms = if legal::published() {
            let language = page.or_else(|| self.terms_locale.as_deref().and_then(Locale::from_code));
            match (self.terms_version.as_deref(), language) {
                (Some(legal::VERSION), Some(locale)) => Some(locale.code()),
                _ => invalid!(terms_version => "account.error.terms"),
            }
        } else {
            None
        };
        let user = self.create_user().await?;
        // Both callers wrap creation and this receipt in the same transaction.
        if let Some(language) = terms {
            let (id, version) = (user.id, legal::VERSION);
            db::query!(
                "UPDATE users SET terms_version = {version}, terms_locale = {language}, terms_accepted_at = now()
                  WHERE id = {id}"
            )
            .update()
            .await?;
        }
        Ok(user)
    }
}

/// The register page in `locale`. While registration is closed it says so and has no form.
pub async fn create(locale: Locale) -> laravel::Result<Page> {
    head::merge(
        locale
            .head(PATH, locale.t("meta.register.description"))
            .title(locale.t("account.register.title")),
    );

    Ok(inertia::render(
        "account/Register",
        props! {
            open => features::can_register().await?,
            altchaRequired => crate::support::registration_proof::required(),
            termsVersion => legal::published().then_some(legal::VERSION),
            messages => locale.messages(&[
                "legal.accept",
                "account.register.",
                "account.field.",
                "account.placeholder.new_password",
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

/// Creates the account and logs it in on this device: nobody should have to type what they
/// have just chosen once more.
pub async fn store(
    locale: Locale,
    auth: Auth<User>,
    session: Session,
    Extension(browser): ThisBrowser,
    Valid(form): Valid<Register>,
) -> laravel::Result<Redirect> {
    let user = db::transaction(async |_| form.register(Some(locale)).await).await?;

    // Refused only if the account was closed in the instant since it was made.
    let Ok(cookie) = browser.sign_in(&auth, &session, &user).await? else {
        return Ok(Redirect::to(locale.path(sessions::PATH)));
    };
    recent_sign_in::record(&session, user.id);
    crate::support::friend_mail::remember_language(user.id, locale).await;
    crate::account_mail::SendAccountNotice::welcome(user.id).await?;
    inertia::flash("notice", "account.notice.registered")?;
    // Once, right after registering: the profile offers a passkey (a browser that cannot make one hides the offer).
    inertia::flash("passkey_offer", true)?;

    Ok(Redirect::to(locale.path(profile::PATH)).with_cookie(cookie))
}
