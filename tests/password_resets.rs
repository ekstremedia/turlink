//! A forgotten password (`src/http/handlers/password_resets.rs`): the link asked for by email, in each of the
//! four languages, and the new password chosen from it. A closed account's cases are in `tests/bans.rs`. Every
//! person, address and password here is made up.

#[path = "support/accounts.rs"]
mod accounts;
#[path = "support/later_read.rs"]
mod later_read;
#[path = "support/mail_layout.rs"]
mod mail_layout;

use accounts::{account, other_password, test_password};
use app::mail::{Change, ResetPasswordMail, SecurityMail};
use app::models::{ApiToken, User};
use app::support::Locale;
use laravel::config::database::Source as ConnectionSource;
use laravel::db;
use laravel::mail;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use later_read::change_after_the_first_read;
use serde_json::{Value, json};

/// `APP_URL` of these tests: a site that is neither the machine's own nor turlink.no, so that a link says where
/// its address came from.
const SITE: &str = "http://turlink.test";
const SENT: &str = "account.forgot.sent";
const DEAD: &str = "account.error.reset_link";

/// Sessions and reset tokens in the database, as on the site: ending a session is removing a row, and the reset's
/// transaction holds the token.
fn site_app() -> Application {
    app::testing::configure()
        .with_envs([
            ("APP_URL", SITE),
            ("SESSION_DRIVER", "database"),
            ("CACHE_STORE", "database"),
        ])
        .create()
}

/// A deployed site with these mail settings. It has no throwaway database (`refresh_database` refuses in
/// production), so its tests ask only for what is answered without one.
fn deployed(environment: &str, mail: [(&'static str, &'static str); 2]) -> Application {
    app::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", environment),
            ("APP_URL", SITE),
            ("CACHE_STORE", "memory"),
            ("FEATURE_STORE", "memory"),
            ("INERTIA_SSR", "false"),
            ("SESSION_DRIVER", "memory"),
        ])
        .with_envs(mail)
        .create()
}

/// Before anyone has set a mailer: mail goes to the log.
fn production_without_a_mailer() -> Application {
    deployed("production", [("MAIL_MAILER", "log"), ("MAIL_HOST", "")])
}

fn staging_without_a_mailer() -> Application {
    deployed("staging", [("MAIL_MAILER", "log"), ("MAIL_HOST", "")])
}

fn production_with_a_mailer() -> Application {
    deployed("production", [("MAIL_MAILER", "smtp"), ("MAIL_HOST", "mail.invalid")])
}

async fn stored_password(user: &User) -> laravel::Result<String> {
    let found = User::find(user.id).await?.expect("the account is there");

    Ok(found.password.as_str().to_owned())
}

async fn login_status(app: &Application, email: &str, password: &str) -> u16 {
    app.post("/api/auth/login")
        .json(json!({ "email": email, "password": password }))
        .await
        .status()
        .as_u16()
}

/// The browser's form on the page that asks for a link.
async fn ask(app: &Application, locale: Locale, email: &str) -> TestResponse {
    app.post(locale.path("/forgot-password"))
        .from(&locale.path("/glemt-passord"))
        .form([("email", email)])
        .await
}

/// The one answer to the form: back to the page, which says that a link is on its way if the address has an
/// account.
async fn assert_the_usual_answer(app: &Application, email: &str) {
    let asked = app
        .post("/forgot-password")
        .from("/glemt-passord")
        .form([("email", email)])
        .follow_redirects()
        .await;

    asked.assert_ok();
    asked
        .assert_inertia()
        .component("account/ForgotPassword")
        .flash("notice", SENT)
        .missing("errors.email");
}

/// The reset page's path and query of each link mailed so far, oldest first.
fn links(mail: &mail::MailFake) -> Vec<String> {
    mail.queued::<ResetPasswordMail>()
        .iter()
        .map(|sent| {
            sent.mailable()
                .url
                .strip_prefix(SITE)
                .unwrap_or_else(|| panic!("a link to another site: {}", sent.mailable().url))
                .to_owned()
        })
        .collect()
}

fn token(link: &str) -> &str {
    link.split_once('?')
        .and_then(|(path, _)| path.rsplit_once('/'))
        .map(|(_, token)| token)
        .expect("a link with a token")
}

/// Asks for a link and gives back the one that was mailed.
async fn link_for(app: &Application, mail: &mail::MailFake, user: &User) -> String {
    ask(app, Locale::Nb, &user.email).await.assert_redirect();

    links(mail).pop().expect("a link was mailed")
}

/// The reset page's form, as a guest posts it.
async fn choose(app: &Application, email: &str, token: &str, password: &str) -> TestResponse {
    choose_in(app, Locale::Nb, email, token, password).await
}

async fn choose_in(app: &Application, locale: Locale, email: &str, token: &str, password: &str) -> TestResponse {
    app.post(locale.path("/reset-password"))
        .form([("token", token), ("email", email), ("password", password)])
        .await
}

/// Posts the reset form and reads the page it comes back to. With no `Referer`: the reset page's
/// `Referrer-Policy` keeps the browser from sending one.
async fn refused(app: &Application, link: &str, email: &str, password: &str, key: &str) {
    let response = app
        .post("/reset-password")
        .form([("token", token(link)), ("email", email), ("password", password)])
        .follow_redirects()
        .await;

    let page = response.assert_inertia();
    page.component("account/ResetPassword")
        .satisfies("errors", |errors: Value| {
            errors.as_object().is_some_and(|errors| {
                errors
                    .values()
                    .any(|error| error == key || error.get(0).is_some_and(|first| first == key))
            })
        });
}

/// Whether the reset page behind `link` has a form (`account` is whose password it changes) or says it is dead.
async fn assert_page(app: &Application, link: &str, account: Option<&str>) {
    let page = app.get(link).await;

    page.assert_ok();
    page.assert_inertia()
        .component("account/ResetPassword")
        .equals("account", json!(account));
}

#[laravel::test(app = site_app)]
async fn the_whole_way_in_every_language(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();

    for (sent, locale) in Locale::ALL.into_iter().enumerate() {
        let handle = format!("mari_{}", locale.code());
        let user = account(&handle).await?;

        app.get(locale.path("/logg-inn"))
            .await
            .assert_inertia()
            .equals("canReset", true);
        let form = app.get(locale.path("/glemt-passord")).await;
        form.assert_ok()
            .assert_see_html(&format!(r#"<html lang="{}""#, locale.code()));
        form.assert_inertia()
            .component("account/ForgotPassword")
            .satisfies("messages", |messages: Value| {
                messages["account.forgot.title"] == locale.t("account.forgot.title")
            });

        ask(&app, locale, &user.email)
            .await
            .assert_redirect_to(locale.path("/glemt-passord"));

        let emails = mail.queued::<ResetPasswordMail>();
        assert_eq!(emails.len(), sent + 1);
        let email = emails.last().expect("an email");
        assert!(email.has_to(user.email.as_str()));
        assert_eq!(email.subject(), locale.t("mail.reset.subject"));
        let html = email.html().expect("an HTML body");
        assert!(html.contains(&format!(r#"<html lang="{}""#, locale.code())), "{html}");
        assert!(html.contains(locale.t("mail.reset.fallback")));
        assert!(mail_layout::pictures(email, "trailhead.jpg").is_empty());
        assert!(html.contains("TurLink"), "{html}");
        assert!(!html.contains("All rights reserved"), "{html}");
        let text = email.text().expect("a plain-text body");
        let link = links(&mail).pop().expect("a link");
        // A copyable URL backs up the button in HTML. In plain text, one link is enough.
        assert_eq!(html.matches(&format!(r#"href="{SITE}{link}""#)).count(), 2);
        assert_eq!(text.matches(&format!("{SITE}{link}")).count(), 1);
        for part in [
            &format!("@{handle}"),
            locale.t("mail.reset.button"),
            locale.t("mail.reset.note"),
            &format!("{SITE}{link}"),
        ] {
            assert!(text.contains(part), "{part:?} is missing from:\n{text}");
        }
        let page = locale.path("/nytt-passord/");
        assert!(link.starts_with(&page), "{link} is not under {page}");

        let opened = app.get(link.as_str()).await;
        opened
            .assert_ok()
            .assert_header("cache-control", "private, no-store")
            .assert_header("x-robots-tag", "noindex")
            .assert_header("referrer-policy", "no-referrer");
        opened
            .assert_inertia()
            .component("account/ResetPassword")
            .equals("account", handle.as_str())
            .equals("signedInAs", Value::Null)
            .equals("email", user.email.as_str())
            .equals("token", token(&link));

        let done = app
            .post(locale.path("/reset-password"))
            .from(&link)
            .form([
                ("token", token(&link)),
                ("email", user.email.as_str()),
                ("password", other_password()),
            ])
            .await;
        done.assert_redirect_to(locale.path("/profil"))
            .assert_header("cache-control", "private, no-store");
        mail.assert_queued_where::<SecurityMail>(|notice| {
            notice.has_to(user.email.as_str())
                && notice.mailable().change == Change::PasswordReset
                && notice.mailable().locale == locale
                && notice.subject() == locale.t("mail.security.subject")
                && [notice.html(), notice.text()].into_iter().all(|body| {
                    body.is_some_and(|body| {
                        body.contains(locale.t("mail.security.password_reset"))
                            && body.contains(&format!("{SITE}{}", locale.path("/profil")))
                            && !body.contains(&handle)
                            && !body.contains(&user.email)
                            && !body.contains(token(&link))
                            && !body.contains(other_password())
                    })
                })
        });
        let profile = app.get(locale.path("/profil")).with_cookies_from(&done).await;
        profile.assert_ok();
        profile
            .assert_inertia()
            .flash("notice", "account.notice.password_reset")
            .equals("auth.user.username", handle.as_str());
        assert_eq!(login_status(&app, &user.email, test_password()).await, 422);
        assert_eq!(login_status(&app, &user.email, other_password()).await, 200);
    }

    Ok(())
}

#[laravel::test(app = site_app)]
async fn the_link_is_built_from_the_sites_own_address_whatever_the_request_says(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    // An address and a name that have to be encoded, and quoted, to arrive as they are.
    let user = create!(User::factory() {
        name: "Mari \"M\", <Eksempel>",
        username: "mari",
        email: "mari+tur&kart@example.com",
        password: test_password(),
    })
    .await?;

    app.post("/en/forgot-password")
        .header("host", "evil.test")
        .header("x-forwarded-host", "evil.test")
        .form([("email", "Mari+Tur&Kart@Example.COM")])
        .await
        .assert_redirect();

    let link = links(&mail).pop().expect("a link");
    assert!(link.ends_with("?email=mari%2Btur%26kart%40example%2Ecom"), "{link}");
    assert_page(&app, &link, Some("mari")).await;
    choose(&app, &user.email, token(&link), other_password())
        .await
        .assert_redirect_to("/profil");

    Ok(())
}

#[laravel::test(app = site_app)]
async fn an_unknown_address_a_closed_account_and_too_many_requests_get_the_same_answer(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    app.freeze_time();
    let user = account("mari").await?;
    account("ola").await?.ban(None).await?;

    assert_the_usual_answer(&app, "nobody@example.com").await;
    assert_the_usual_answer(&app, "ola@example.com").await;
    mail.assert_nothing_sent();

    // Five in an hour for one address. A minute apart, past the framework's own wait between two links.
    for asked in 1..=5 {
        assert_the_usual_answer(&app, &user.email).await;
        assert_eq!(links(&mail).len(), asked);
        app.travel(61.seconds());
    }
    assert_the_usual_answer(&app, &user.email).await;
    assert_the_usual_answer(&app, "MARI@example.com").await;
    assert_eq!(links(&mail).len(), 5);

    // Another address is not held back by it, and the hour passes.
    account("kari").await?;
    assert_the_usual_answer(&app, "kari@example.com").await;
    assert_eq!(links(&mail).len(), 6);
    app.travel(1.hour());
    assert_the_usual_answer(&app, &user.email).await;
    assert_eq!(links(&mail).len(), 7);

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_link_works_once_and_only_the_newest_one_for_an_hour(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    app.freeze_time();
    let user = account("mari").await?;
    let before = stored_password(&user).await?;

    let first = link_for(&app, &mail, &user).await;
    app.travel(61.seconds());
    let second = link_for(&app, &mail, &user).await;
    assert_ne!(token(&first), token(&second));

    // Replaced.
    assert_page(&app, &first, None).await;
    refused(&app, &first, &user.email, other_password(), DEAD).await;
    assert_eq!(stored_password(&user).await?, before);

    // Used.
    assert_page(&app, &second, Some("mari")).await;
    choose(&app, &user.email, token(&second), other_password())
        .await
        .assert_redirect_to("/profil");
    assert_page(&app, &second, None).await;
    let changed = stored_password(&user).await?;
    refused(&app, &second, &user.email, &User::new_password(), DEAD).await;
    assert_eq!(stored_password(&user).await?, changed);

    // Too old: alive at 59 minutes, dead at 61.
    app.travel(61.seconds());
    let third = link_for(&app, &mail, &user).await;
    app.travel(59.minutes());
    assert_page(&app, &third, Some("mari")).await;
    app.travel(2.minutes());
    assert_page(&app, &third, None).await;
    refused(&app, &third, &user.email, &User::new_password(), DEAD).await;
    assert_eq!(stored_password(&user).await?, changed);

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_link_is_for_one_address_and_dies_when_the_account_changes_it(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let mut mari = account("mari").await?;
    let kari = account("kari").await?;
    let before = stored_password(&kari).await?;
    let link = link_for(&app, &mail, &mari).await;

    let karis = link.replace("mari%40", "kari%40");
    assert_page(&app, &karis, None).await;
    refused(&app, &link, &kari.email, other_password(), DEAD).await;
    refused(&app, &link, "nobody@example.com", other_password(), DEAD).await;
    assert_page(&app, &format!("/nytt-passord/{}", token(&link)), None).await;
    assert_page(&app, "/nytt-passord/not-a-token?email=mari%40example.com", None).await;
    assert_eq!(stored_password(&kari).await?, before);
    assert_page(&app, &link, Some("mari")).await;

    update!(mari {
        email: "new@example.com"
    })
    .await?;
    assert_page(&app, &link, None).await;
    refused(&app, &link, "mari@example.com", other_password(), DEAD).await;

    Ok(())
}

#[laravel::test(app = site_app)]
async fn the_new_password_follows_the_rules_of_a_new_account_and_a_refusal_keeps_the_link(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let before = stored_password(&user).await?;
    let link = link_for(&app, &mail, &user).await;

    for (length, error) in [
        (0, "account.error.password_required"),
        (7, "account.error.password_short"),
    ] {
        refused(&app, &link, &user.email, &other_password()[..length], error).await;
    }
    refused(&app, &link, &user.email, &"ø".repeat(37), "account.error.password_long").await;
    assert_eq!(stored_password(&user).await?, before);
    assert!(mail.queued::<SecurityMail>().is_empty());

    choose(&app, &user.email, token(&link), &other_password()[..8])
        .await
        .assert_redirect_to("/profil");

    Ok(())
}

#[laravel::test(app = site_app)]
async fn the_form_refuses_what_is_not_an_email_address(app: Application) {
    let mail = mail::fake();

    for (email, key) in [
        ("", "account.error.email_required"),
        ("mari", "account.error.email_format"),
    ] {
        let response = app
            .post("/forgot-password")
            .from("/glemt-passord")
            .form([("email", email)])
            .follow_redirects()
            .await;
        response.assert_inertia().satisfies("errors", |errors: Value| {
            errors["email"] == key || errors["email"][0] == key
        });
    }
    mail.assert_nothing_sent();
}

#[laravel::test(app = site_app)]
async fn every_sign_in_ends_but_the_passkeys_and_other_accounts(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    let id = mari.id as i64;
    db::query!(
        "INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, created_at, updated_at)
         VALUES ({id}, gen_random_uuid(), decode('01', 'hex'), '{{}}', 'Nøkkel', now(), now())"
    )
    .statement()
    .await?;
    let sign_in = async |user: &User| {
        let response = app
            .post("/login")
            .form([("email", user.email.as_str()), ("password", test_password())])
            .await;
        response.assert_redirect_to("/profil");
        response
    };
    let old_browser = sign_in(&mari).await;
    let karis = sign_in(&kari).await;
    let phone = app
        .post("/api/auth/login")
        .json(json!({ "email": mari.email, "password": test_password() }))
        .await
        .json()["token"]
        .as_str()
        .expect("a token")
        .to_owned();

    let link = link_for(&app, &mail, &mari).await;
    choose(&app, &mari.email, token(&link), other_password())
        .await
        .assert_redirect_to("/profil");

    app.get("/api/me")
        .header("authorization", format!("Bearer {phone}").as_str())
        .await
        .assert_status(401)
        .assert_see("api.error.unauthenticated");
    assert_eq!(
        ApiToken::query().filter(ApiToken::user_id.eq(mari.id)).count().await?,
        0
    );
    // The session and the cookie of the browser that was signed in.
    app.get("/profil/rediger")
        .with_cookies_from(&old_browser)
        .await
        .assert_redirect_to("/logg-inn");
    let passkeys = db::query!("SELECT count(*) FROM passkeys WHERE user_id = {id}")
        .scalar::<i64>()
        .await?;
    assert_eq!(passkeys, Some(1));
    app.get("/profil/rediger").with_cookies_from(&karis).await.assert_ok();

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_reset_that_cannot_end_the_sign_ins_changes_nothing_and_keeps_the_link(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let before = stored_password(&user).await?;
    let link = link_for(&app, &mail, &user).await;
    db::query!("CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$")
        .statement()
        .await?;
    db::query!("CREATE TRIGGER fail BEFORE DELETE ON api_tokens FOR EACH STATEMENT EXECUTE FUNCTION fail()")
        .statement()
        .await?;

    choose(&app, &user.email, token(&link), other_password())
        .await
        .assert_status(500);

    assert_eq!(stored_password(&user).await?, before);
    db::query!("DROP TRIGGER fail ON api_tokens").statement().await?;
    choose(&app, &user.email, token(&link), other_password())
        .await
        .assert_redirect_to("/profil");

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_browser_signed_in_to_the_account_stays_signed_in(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let here = app
        .post("/login")
        .form([("email", user.email.as_str()), ("password", test_password())])
        .await;
    let there = app
        .post("/login")
        .form([("email", user.email.as_str()), ("password", test_password())])
        .await;
    let link = link_for(&app, &mail, &user).await;

    app.get(link.as_str())
        .with_cookies_from(&here)
        .await
        .assert_ok()
        .assert_inertia()
        .equals("account", "mari")
        .equals("signedInAs", Value::Null);
    let done = app
        .post("/reset-password")
        .with_cookies_from(&here)
        .form([
            ("token", token(&link)),
            ("email", user.email.as_str()),
            ("password", other_password()),
        ])
        .await;

    done.assert_redirect_to("/profil");
    let profile = app.get("/profil").with_cookies_from(&done).await;
    profile.assert_ok();
    profile
        .assert_inertia()
        .flash("notice", "account.notice.password_reset");
    // The new cookie keeps it signed in once the session has run out.
    db::query!("DELETE FROM sessions").delete().await?;
    app.get("/profil/rediger").with_cookies_from(&done).await.assert_ok();
    // The other browser is out, its cookie included, and this one has one row.
    app.get("/profil/rediger")
        .with_cookies_from(&there)
        .await
        .assert_redirect_to("/logg-inn");
    let id = user.id;
    let rows = db::query!("SELECT count(*) FROM browser_sign_ins WHERE user_id = {id}")
        .scalar::<i64>()
        .await?;
    assert_eq!(rows, Some(1));

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_browser_signed_in_to_another_account_is_told_so_and_stays_on_its_own(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    let karis = app
        .post("/login")
        .form([("email", kari.email.as_str()), ("password", test_password())])
        .await;
    let link = link_for(&app, &mail, &mari).await;

    app.get(link.as_str())
        .with_cookies_from(&karis)
        .await
        .assert_ok()
        .assert_inertia()
        .equals("account", "mari")
        .equals("signedInAs", "kari");
    let done = app
        .post("/reset-password")
        .with_cookies_from(&karis)
        .form([
            ("token", token(&link)),
            ("email", mari.email.as_str()),
            ("password", other_password()),
        ])
        .await;

    done.assert_redirect_to("/profil");
    let profile = app.get("/profil").with_cookies_from(&done).await;
    profile.assert_ok();
    profile
        .assert_inertia()
        .flash("notice", "account.notice.password_reset_other")
        .equals("auth.user.username", "kari");
    assert_eq!(login_status(&app, &mari.email, other_password()).await, 200);
    assert_eq!(login_status(&app, &kari.email, test_password()).await, 200);

    Ok(())
}

#[laravel::test(app = site_app)]
async fn twenty_requests_an_hour_and_ten_tries_a_minute_are_allowed_from_one_address(
    app: Application,
) -> laravel::Result<()> {
    app.freeze_time();
    let mail = mail::fake();

    for number in 0..20 {
        ask(&app, Locale::Nb, &format!("nobody{number}@example.com"))
            .await
            .assert_redirect();
    }
    ask(&app, Locale::Nb, "one-more@example.com").await.assert_status(429);

    for _ in 0..10 {
        choose(&app, "nobody@example.com", "guess", other_password())
            .await
            .assert_redirect();
    }
    choose(&app, "nobody@example.com", "guess", other_password())
        .await
        .assert_status(429)
        .assert_header("cache-control", "private, no-store")
        .assert_header("referrer-policy", "no-referrer");
    mail.assert_nothing_sent();

    Ok(())
}

#[laravel::test(app = site_app)]
async fn the_forms_are_refused_from_another_site_without_a_token(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let link = link_for(&app, &mail, &user).await;
    let before = stored_password(&user).await?;

    for response in [
        app.post("/forgot-password")
            .header("sec-fetch-site", "cross-site")
            .form([("email", user.email.as_str())])
            .await,
        app.post("/profile/password-link")
            .acting_as(&user)
            .header("sec-fetch-site", "cross-site")
            .await,
        app.post("/reset-password")
            .header("sec-fetch-site", "cross-site")
            .form([
                ("token", token(&link)),
                ("email", user.email.as_str()),
                ("password", other_password()),
            ])
            .await,
    ] {
        response.assert_status(403);
        assert_eq!(response.header("x-csrf-error"), Some("token-mismatch"));
    }
    assert_eq!(links(&mail).len(), 1);
    assert_eq!(stored_password(&user).await?, before);

    Ok(())
}

/// "Forgot your password?" where a signed-in person is asked for it: from the profile's edit page.
async fn ask_signed_in(app: &Application, locale: Locale, user: &User) -> TestResponse {
    app.post(locale.path("/profile/password-link"))
        .acting_as(user)
        .from(&locale.path("/profil/rediger"))
        // The address is the account's own, whatever is posted.
        .form([("email", "someone.else@example.com")])
        .await
}

#[laravel::test(app = site_app)]
async fn a_signed_in_person_is_sent_the_link_at_their_own_address_in_every_language(
    app: Application,
) -> laravel::Result<()> {
    app.freeze_time();
    let mail = mail::fake();
    let user = account("mari").await?;
    account("someone.else").await?;

    for (index, locale) in Locale::ALL.into_iter().enumerate() {
        // A second link in a minute is not sent (`Passwords`).
        app.travel(61.seconds());

        let asked = ask_signed_in(&app, locale, &user).await;

        asked.assert_redirect_to(locale.path("/profil/rediger"));
        app.get(locale.path("/profil/rediger"))
            .acting_as(&user)
            .with_cookies_from(&asked)
            .await
            .assert_inertia()
            .flash("password_link", &user.email);
        let sent = mail.queued::<ResetPasswordMail>();
        assert_eq!(sent.len(), index + 1);
        let sent = sent.last().expect("a mail");
        assert!(sent.has_to(&user.email));
        assert_eq!(sent.mailable().locale, locale);
        let link = links(&mail).pop().expect("a link");
        assert!(link.starts_with(&locale.path("/nytt-passord/")), "{link}");
        assert_page(&app, &link, Some("mari")).await;
    }

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_guest_cannot_ask_for_a_signed_in_persons_link(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    account("mari").await?;

    for locale in Locale::ALL {
        app.post(locale.path("/profile/password-link"))
            .await
            .assert_redirect_to(locale.path("/logg-inn"));
    }
    app.post("/profile/password-link")
        .header("accept", "application/json")
        .await
        .assert_status(401);
    mail.assert_nothing_sent();

    Ok(())
}

#[laravel::test(app = site_app)]
async fn the_signed_in_link_counts_in_the_five_an_hour_of_the_address(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let mail = mail::fake();
    let user = account("mari").await?;

    for _ in 0..5 {
        ask(&app, Locale::Nb, &user.email).await.assert_redirect();
        app.travel(61.seconds());
    }
    let asked = ask_signed_in(&app, Locale::Nb, &user).await;

    // The usual answer and no mail.
    asked.assert_redirect_to("/profil/rediger");
    assert_eq!(links(&mail).len(), 5);

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_signed_in_person_may_ask_twenty_times_an_hour(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let mail = mail::fake();
    let user = account("mari").await?;
    let kari = account("kari").await?;

    for _ in 0..20 {
        ask_signed_in(&app, Locale::Nb, &user).await.assert_redirect();
    }
    ask_signed_in(&app, Locale::En, &user).await.assert_status(429);

    // Counted by account.
    ask_signed_in(&app, Locale::Nb, &kari).await.assert_redirect();
    assert_eq!(links(&mail).len(), 2);

    Ok(())
}

#[laravel::test(app = site_app)]
async fn the_link_is_offered_wherever_a_signed_in_person_is_asked_for_the_password(
    app: Application,
) -> laravel::Result<()> {
    let mut user = account("mari").await?;
    update!(user { is_admin: true }).await?;

    for locale in Locale::ALL {
        for page in ["/profil", "/profil/rediger", "/admin/bekreft"] {
            app.get(locale.path(page))
                .acting_as(&user)
                .await
                .assert_ok()
                .assert_inertia()
                .equals("canReset", true)
                .satisfies("messages", |messages: Value| {
                    // What a press can end in, sent or failed.
                    [
                        "account.forgot.title",
                        "account.forgot.sent_own",
                        "account.error.throttled",
                        "error.generic",
                    ]
                    .into_iter()
                    .all(|key| messages[key] == json!(locale.t(key)))
                });
        }
    }

    Ok(())
}

/// A signed-in person's pages read their passkeys, and a site made for production is given no test database
/// (`refresh_database` refuses there). So one is pointed at the database this test has migrated. No row of the
/// test's own shows there, and none has to: the account comes with the request.
#[laravel::test]
async fn a_signed_in_person_is_offered_no_link_that_production_cannot_send(_app: Application) -> laravel::Result<()> {
    let mut user = account("mari").await?;
    update!(user { is_admin: true }).await?;
    let this = db::query!("SELECT current_database()::text")
        .scalar::<String>()
        .await?
        .expect("a database");
    let ConnectionSource::Url(configured) = &laravel::config().database.connections["postgres"].source else {
        panic!("the database is named by a URL");
    };
    let (server, _) = configured.rsplit_once('/').expect("a URL with a database");
    let url = format!("{server}/{this}");
    let production = app::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", "production"),
            ("CACHE_STORE", "memory"),
            ("FEATURE_STORE", "memory"),
            ("INERTIA_SSR", "false"),
            ("SESSION_DRIVER", "memory"),
            ("MAIL_MAILER", "log"),
            ("MAIL_HOST", ""),
        ])
        .with_config(move |config, _| {
            let connection = config.database.connections.get_mut("postgres").expect("configured");
            connection.source = ConnectionSource::Url(url);
        })
        .create();

    production
        .get("/profil")
        .acting_as(&user)
        .await
        .assert_inertia()
        .equals("verificationOffered", false);
    for path in ["/profile/email-code", "/profile/email-verification"] {
        production.post(path).acting_as(&user).await.assert_status(404);
    }

    for locale in Locale::ALL {
        for page in ["/profil", "/profil/rediger", "/admin/bekreft"] {
            production
                .get(locale.path(page))
                .acting_as(&user)
                .await
                .assert_ok()
                .assert_inertia()
                .equals("canReset", false);
        }
    }

    Ok(())
}

/// Only a hand-made request posts these. Refused by the framework, what was posted would be flashed to the
/// session, the token with it; and `..` in the way back would be read as a step up the path.
#[laravel::test(app = site_app)]
async fn a_post_no_reset_page_would_send_is_a_dead_link_and_leaves_nothing_in_the_session(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let before = stored_password(&user).await?;
    let link = link_for(&app, &mail, &user).await;
    let real = token(&link);
    let email = user.email.as_str();
    let opened = app.get(link.as_str()).await;

    for (token_field, posted, email_field, address) in [
        ("token", real, "email[]", email),
        ("token", real, "email", ""),
        ("token[]", real, "email", email),
        ("token", "", "email", email),
        ("token", "..", "email", email),
        ("token", ".", "email", email),
        ("token", "../../login", "email", email),
    ] {
        app.post("/en/reset-password")
            .with_cookies_from(&opened)
            .form([
                (token_field, posted),
                (email_field, address),
                ("password", other_password()),
            ])
            .await
            .assert_redirect_to("/en/nytt-passord/invalid?email=")
            .assert_invalid_messages(&[("email", DEAD)]);
        let kept = db::query!("SELECT string_agg(payload, ' ') FROM sessions")
            .scalar::<String>()
            .await?
            .expect("a session");
        assert!(!kept.contains(real), "{token_field}={posted} {email_field}: {kept}");
        assert!(!kept.contains("_old_input"), "{kept}");
    }
    assert_page(&app, "/en/nytt-passord/invalid?email=", None).await;
    assert_eq!(stored_password(&user).await?, before);
    // The link itself still works.
    choose(&app, email, real, other_password())
        .await
        .assert_redirect_to("/profil");

    Ok(())
}

/// The reset page's form as the site's script posts it, from the browser that holds `cookies`.
async fn choose_from(
    app: &Application,
    cookies: &TestResponse,
    link: &str,
    email: &str,
    password: &str,
) -> TestResponse {
    app.post(Locale::of_path(link).path("/reset-password"))
        .header("x-inertia", "true")
        .with_cookies_from(cookies)
        .form([("token", token(link)), ("email", email), ("password", password)])
        .await
}

#[laravel::test(app = site_app)]
async fn a_refusal_goes_back_to_the_link_whatever_page_was_loaded_since(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let link = link_for(&app, &mail, &user).await;
    let opened = app.get(link.as_str()).await;
    // Another tab, in the same browser: it is now the last page the session saw.
    let elsewhere = app.get("/en/logg-inn").with_cookies_from(&opened).await;

    for (email, password, key) in [
        (
            user.email.as_str(),
            &other_password()[..5],
            "account.error.password_short",
        ),
        ("nobody@example.com", other_password(), DEAD),
    ] {
        let response = choose_from(&app, &elsewhere, &link, email, password).await;
        let back = if email == user.email {
            link.clone()
        } else {
            link.replace("mari%40", "nobody%40")
        };
        response
            .assert_redirect_to(back)
            .assert_invalid_messages(&[(if key == DEAD { "email" } else { "password" }, key)]);
    }

    Ok(())
}

#[laravel::test(app = site_app)]
async fn the_way_out_after_a_reset_is_a_full_page_load(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let mari = account("mari").await?;
    account("kari").await?;
    let guest = app.get("/logg-inn").await;
    let link = link_for(&app, &mail, &mari).await;

    let done = choose_from(&app, &guest, &link, &mari.email, other_password()).await;

    // A new document, without the reset page's referrer policy. The notice is still there when it is read.
    done.assert_status(409).assert_header("x-inertia-location", "/profil");
    app.get("/profil")
        .with_cookies_from(&done)
        .await
        .assert_ok()
        .assert_inertia()
        .flash("notice", "account.notice.password_reset");

    // Signed in to another account: the same, with the other notice.
    let karis = app
        .post("/login")
        .form([("email", "kari@example.com"), ("password", test_password())])
        .await;
    app.freeze_time();
    app.travel(61.seconds());
    let link = link_for(&app, &mail, &mari).await;
    let done = choose_from(&app, &karis, &link, &mari.email, &User::new_password()).await;
    done.assert_status(409).assert_header("x-inertia-location", "/profil");
    app.get("/profil")
        .with_cookies_from(&done)
        .await
        .assert_inertia()
        .flash("notice", "account.notice.password_reset_other");

    Ok(())
}

/// Someone else's new password lands after the reset is committed and before this browser is signed in: a
/// trigger on the transaction's last statement stands in for the second session (as in `tests/password.rs`).
#[laravel::test(app = site_app)]
async fn a_password_set_right_after_the_reset_leaves_the_browser_signed_out(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let link = link_for(&app, &mail, &user).await;
    let opened = app.get(link.as_str()).await;
    db::query!(
        "CREATE FUNCTION overtake() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
             UPDATE users SET password = 'x' WHERE username = 'mari';
             RETURN NULL;
         END $$"
    )
    .statement()
    .await?;
    db::query!("CREATE TRIGGER overtake AFTER DELETE ON api_tokens FOR EACH STATEMENT EXECUTE FUNCTION overtake()")
        .statement()
        .await?;

    let done = choose_from(&app, &opened, &link, &user.email, other_password()).await;

    done.assert_status(409).assert_header("x-inertia-location", "/logg-inn");
    app.get("/profil/rediger")
        .with_cookies_from(&done)
        .await
        .assert_redirect_to("/logg-inn");

    Ok(())
}

/// The link passes the check, and the framework refuses it when it comes to using it: it does so in English, on
/// `email`. A trigger that closes the account under the framework's own write makes it refuse.
#[laravel::test(app = site_app)]
async fn a_link_that_stops_working_during_the_reset_is_refused_in_our_words(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let before = stored_password(&user).await?;
    let link = link_for(&app, &mail, &user).await;
    db::query!(
        "CREATE FUNCTION overtake() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
             NEW.banned_at := now(); RETURN NEW;
         END $$"
    )
    .statement()
    .await?;
    db::query!("CREATE TRIGGER overtake BEFORE UPDATE OF password ON users FOR EACH ROW EXECUTE FUNCTION overtake()")
        .statement()
        .await?;

    choose(&app, &user.email, token(&link), other_password())
        .await
        .assert_redirect_to(link.as_str())
        .assert_invalid_messages(&[("email", DEAD)]);

    assert_eq!(stored_password(&user).await?, before);

    Ok(())
}

/// The account is open when the link is checked, and closed by the time the row is locked.
#[laravel::test(app = site_app)]
async fn a_ban_that_lands_during_the_reset_keeps_the_password(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let (id, before) = (user.id, stored_password(&user).await?);
    let link = link_for(&app, &mail, &user).await;
    // Of the column's own type: Postgres refuses a statement it has already planned whose columns change type.
    change_after_the_first_read("banned_at", "localtimestamp(6)").await?;

    choose(&app, &user.email, token(&link), other_password())
        .await
        .assert_redirect_to(link.as_str())
        .assert_invalid_messages(&[("email", "account.error.banned")]);

    let after = db::query!("SELECT password FROM accounts_behind WHERE id = {id}")
        .scalar::<String>()
        .await?;
    assert_eq!(after, Some(before));

    Ok(())
}

#[laravel::test(app = site_app)]
async fn what_is_no_email_address_is_a_dead_link(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let link = link_for(&app, &mail, &user).await;
    let token = token(&link);

    for query in ["email=a%00b", "email=mari%00%40example.com", "email=%00", "email=mari"] {
        assert_page(&app, &format!("/nytt-passord/{token}?{query}"), None).await;
    }
    assert_page(&app, "/nytt-passord/a%00b?email=mari%40example.com", None).await;
    for email in ["a\0b", "mari\0@example.com"] {
        choose(&app, email, token, other_password())
            .await
            .assert_invalid_messages(&[("email", DEAD)]);
    }
    // The form that asks for a link refuses it by its own rule.
    ask(&app, Locale::Nb, "mari\0@example.com")
        .await
        .assert_invalid_messages(&[("email", "account.error.email_format")]);
    assert_eq!(links(&mail).len(), 1);

    Ok(())
}

/// A link in a mail that was sent before the page moved names the old address. It leads to the form with the token
/// and the email address as they were written, and the new password can be chosen there.
#[laravel::test(app = site_app)]
async fn a_link_mailed_before_the_page_moved_still_works(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();

    for locale in Locale::ALL {
        let user = account(&format!("mari_{}", locale.code())).await?;
        ask(&app, locale, &user.email).await.assert_redirect();
        let link = links(&mail).pop().expect("a link");
        let sent_before = link.replacen("/nytt-passord/", "/reset-password/", 1);
        assert_ne!(sent_before, link);

        app.get(sent_before.as_str())
            .await
            .assert_status(301)
            .assert_header("location", &link);
        assert_page(&app, &link, Some(&user.username)).await;
        choose_in(&app, locale, &user.email, token(&link), other_password())
            .await
            .assert_redirect_to(locale.path("/profil"));
        assert_eq!(login_status(&app, &user.email, other_password()).await, 200);
    }

    Ok(())
}

/// Sessions are rows that can be read, so the reset page's address is kept out of them: `StartSession` would
/// keep it as the previous page, and a refused form's input with it. The address a link was mailed with before the
/// page moved holds the token too.
#[laravel::test(app = site_app)]
async fn the_token_is_never_written_to_the_session(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let link = link_for(&app, &mail, &user).await;
    let token = token(&link);
    let (_, query) = link.split_once('?').expect("the email address");
    let stored = async || {
        db::query!("SELECT string_agg(payload, ' ') FROM sessions")
            .scalar::<String>()
            .await
    };

    for locale in Locale::ALL {
        let page = locale.path(&format!("/nytt-passord/{token}?{query}"));
        // A link mailed before the page moved names the old address.
        let sent_before = locale.path(&format!("/reset-password/{token}?{query}"));
        let before = app.get(locale.path("/logg-inn")).await;

        let moved = app.get(sent_before.as_str()).with_cookies_from(&before).await;
        moved
            .assert_status(301)
            .assert_header("location", &page)
            .assert_header("cache-control", "private, no-store")
            .assert_header("x-robots-tag", "noindex")
            .assert_header("referrer-policy", "no-referrer")
            .assert_header_missing("set-cookie");
        let opened = app.get(page.as_str()).with_cookies_from(&before).await;
        opened
            .assert_ok()
            .assert_header("cache-control", "private, no-store")
            .assert_header("x-robots-tag", "noindex")
            .assert_header("referrer-policy", "no-referrer");
        let kept = stored().await?.expect("a session");
        // The payload can be read, and it still holds the page before.
        assert!(kept.contains("logg-inn"), "{kept}");
        assert!(!kept.contains(token), "{kept}");

        let refused = choose_from(&app, &opened, &page, &user.email, &other_password()[..5]).await;
        refused.assert_redirect_to(page.as_str());
        let kept = stored().await?.expect("a session");
        assert!(!kept.contains(token), "{kept}");
        assert!(!kept.contains("_old_input"), "{kept}");
    }

    Ok(())
}

/// The queue's table is not there, so queueing the mail fails.
fn site_without_a_queue() -> Application {
    app::testing::configure()
        .with_envs([
            ("APP_URL", SITE),
            ("CACHE_STORE", "database"),
            ("QUEUE_CONNECTION", "database"),
            ("DB_QUEUE_TABLE", "unavailable_jobs"),
        ])
        .create()
}

#[laravel::test(app = site_app)]
async fn changing_the_email_alerts_only_the_old_verified_address_on_each_mount(
    app: Application,
) -> laravel::Result<()> {
    for (index, path) in ["/nn/profile", "/account/me", "/api/me"].into_iter().enumerate() {
        let user = account(&format!("owner{index}")).await?;
        let mail = mail::fake();
        let new = format!("changed{index}@example.com");
        let edit = async |email: &str, password: &str| {
            if index == 0 {
                return app
                    .put(path)
                    .acting_as(&user)
                    .form([("email", email), ("current_password", password)])
                    .await;
            }
            let request = app
                .patch(path)
                .json(json!({ "email": email, "current_password": password }));
            if index == 1 {
                request.acting_as(&user).await
            } else {
                let token = ApiToken::issue(&user, None).await.expect("a synthetic sign-in");
                request.token(&token).await
            }
        };
        edit(&user.email, test_password())
            .await
            .assert_status(if index == 0 { 302 } else { 200 });
        edit(&new, "wrong")
            .await
            .assert_status(if index == 0 { 302 } else { 422 });
        assert!(mail.queued::<SecurityMail>().is_empty());
        edit(&new, test_password())
            .await
            .assert_status(if index == 0 { 302 } else { 200 });
        mail.assert_queued_times::<SecurityMail>(1);
        mail.assert_queued_where::<SecurityMail>(|notice| {
            notice.mailable().change == Change::EmailChanged
                && notice.mailable().locale == if index == 0 { Locale::Nn } else { Locale::Nb }
                && notice.has_to(&user.email)
                && !notice.has_to(&new)
                && [notice.html(), notice.text()].into_iter().all(|body| {
                    body.is_some_and(|body| {
                        !body.contains(&new) && !body.contains(&user.email) && !body.contains(test_password())
                    })
                })
        });
        // The new mailbox has never been verified, even if a stale authenticated model still says otherwise.
        edit(&format!("later{index}@example.com"), test_password())
            .await
            .assert_status(if index == 0 { 302 } else { 200 });
        mail.assert_queued_times::<SecurityMail>(1);
    }
    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_burst_of_sign_ins_cannot_silence_a_password_change(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("walker").await?;
    for _ in 0..4 {
        assert_eq!(login_status(&app, &user.email, test_password()).await, 200);
    }
    mail.assert_queued_times::<SecurityMail>(3);
    let change = async |current: &str| {
        app.put("/es/profile/password")
            .acting_as(&user)
            .from("/es/profil/rediger")
            .form([("current_password", current), ("password", other_password())])
            .await
    };
    change("wrong")
        .await
        .assert_redirect_back_with_errors(&["current_password"]);
    mail.assert_queued_times::<SecurityMail>(3);
    change(test_password()).await.assert_redirect_to("/es/profil");
    mail.assert_queued_times::<SecurityMail>(4);
    mail.assert_queued_where::<SecurityMail>(|notice| {
        notice.has_to(&user.email)
            && notice.mailable().change == Change::PasswordChanged
            && notice.mailable().locale == Locale::Es
    });
    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_reset_on_an_unverified_address_sends_no_follow_up(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let mut user = account("walker").await?;
    update!(user {
        email_verified_at: None::<laravel::time::Timestamp>
    })
    .await?;
    let link = link_for(&app, &mail, &user).await;
    choose(&app, &user.email, token(&link), other_password())
        .await
        .assert_redirect_to("/profil");
    assert!(mail.queued::<SecurityMail>().is_empty());
    Ok(())
}

#[laravel::test(app = site_without_a_queue)]
async fn a_failed_security_notice_does_not_undo_an_address_change(app: Application) -> laravel::Result<()> {
    let user = account("walker").await?;
    app.put("/profile")
        .acting_as(&user)
        .form([("current_password", test_password()), ("email", "new@example.com")])
        .await
        .assert_redirect_to("/profil");
    assert_eq!(User::find(user.id).await?.unwrap().email, "new@example.com");
    Ok(())
}

/// Only a known address has a mail to fail, so the failure must not change the answer.
#[laravel::test(app = site_without_a_queue)]
async fn a_mail_that_cannot_be_queued_is_reported_and_answered_as_usual(app: Application) -> laravel::Result<()> {
    let user = account("mari").await?;

    ask(&app, Locale::Nb, &user.email)
        .await
        .assert_redirect_to("/glemt-passord")
        .assert_reported::<db::DatabaseError>();

    assert_the_usual_answer(&app, &user.email).await;
    assert_the_usual_answer(&app, "nobody@example.com").await;

    Ok(())
}

#[laravel::test(app = production_without_a_mailer)]
async fn production_offers_nothing_while_its_mail_only_goes_to_the_log(app: Application) {
    let mail = mail::fake();

    for locale in Locale::ALL {
        app.get(locale.path("/logg-inn"))
            .await
            .assert_ok()
            .assert_inertia()
            .equals("canReset", false);
        app.get(locale.path("/glemt-passord")).await.assert_not_found();
        app.post(locale.path("/profile/password-link")).await.assert_not_found();
        ask(&app, locale, "mari@example.com").await.assert_not_found();
        app.get(locale.path("/nytt-passord/token?email=mari%40example.com"))
            .await
            .assert_not_found();
        choose_in(&app, locale, "mari@example.com", "token", other_password())
            .await
            .assert_not_found();
    }
    mail.assert_nothing_sent();
}

#[laravel::test(app = staging_without_a_mailer)]
async fn staging_also_keeps_reset_links_out_of_logs(app: Application) {
    app.get("/logg-inn").await.assert_inertia().equals("canReset", false);
    app.get("/glemt-passord").await.assert_not_found();
}

#[laravel::test(app = production_with_a_mailer)]
async fn production_offers_it_once_a_mailer_is_set(app: Application) {
    app.get("/logg-inn").await.assert_inertia().equals("canReset", true);
    app.get("/glemt-passord").await.assert_ok();
}

/// The person has just chosen the password, so the browser the reset signs in may add a passkey at once.
#[laravel::test(app = site_app)]
async fn a_reset_is_a_recent_sign_in(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let link = link_for(&app, &mail, &user).await;

    let done = choose(&app, &user.email, token(&link), other_password()).await;

    done.assert_redirect_to("/profil");
    app.post("/profile/passkeys/options")
        .with_cookies_from(&done)
        .await
        .assert_ok();

    Ok(())
}
