//! Accounts: registering, logging in and out, the profile, editing it and deleting it, in each of
//! the four languages (`src/http/handlers/{registrations,sessions,profile}.rs`).
//!
//! The account pages are the first routes of the `web` group, so they set a session cookie; the
//! pages that look the same to everyone (`/`, `/rediger-kart`) must still set none. The server answers
//! validation errors as text keys (`account.error.*`) and the page translates them, so these
//! tests read keys. Every person here is made up.

mod support;

#[path = "support/later_read.rs"]
mod later_read;

use app::models::{Profile, User};
use app::support::Locale;
use laravel::db;
use laravel::http::client;
use laravel::model::create;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use later_read::change_after_the_first_read;
use serde_json::{Map, Value, json};
use support::accounts::{mari, other_password, test_password};
use support::rival;

/// The four fields of the register form, with `changes` replacing the valid values they name.
fn registration(changes: &[(&'static str, &str)]) -> Vec<(&'static str, String)> {
    let mut fields = vec![
        ("name", "Ola Eksempel".to_owned()),
        ("username", "ola_e".to_owned()),
        ("email", "ola@example.com".to_owned()),
        ("password", test_password().to_owned()),
    ];
    for (name, value) in changes {
        fields
            .iter_mut()
            .find(|(field, _)| field == name)
            .expect("a field of the form")
            .1 = (*value).to_owned();
    }
    fields
}

/// The three fields of the edit form, with `changes` replacing the valid values they name.
fn profile_form(changes: &[(&'static str, &str)]) -> Vec<(&'static str, String)> {
    let mut fields = vec![
        ("name", "Mari Eksempel".to_owned()),
        ("username", "mari".to_owned()),
        ("email", "mari@example.com".to_owned()),
    ];
    for (name, value) in changes {
        fields
            .iter_mut()
            .find(|(field, _)| field == name)
            .expect("a field of the form")
            .1 = (*value).to_owned();
    }
    fields
}

/// Every cookie the response sets, as the header says it (name, value and attributes).
fn set_cookies(response: &TestResponse) -> Vec<String> {
    response
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok().map(str::to_owned))
        .collect()
}

/// The cookie that keeps a browser logged in (`middleware::browser`), as it is sent. The framework's own, one
/// for the whole account, must never be set.
fn browser_cookie(response: &TestResponse) -> Option<String> {
    let cookies = set_cookies(response);
    assert!(
        !cookies.iter().any(|cookie| cookie.starts_with("remember_")),
        "the framework's remember cookie is set: {cookies:?}"
    );

    cookies
        .into_iter()
        .find(|cookie| cookie.starts_with("turlink_browser="))
}

fn login_form<'a>(email: &'a str, password: &'a str) -> [(&'static str, &'a str); 2] {
    [("email", email), ("password", password)]
}

async fn users() -> u64 {
    db::query!("SELECT COUNT(*) FROM users")
        .scalar::<i64>()
        .await
        .expect("the users can be counted")
        .unwrap_or(0) as u64
}

// ---------------------------------------------------------------------------------------------
// Who reaches which page, and in which language
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_register_and_login_pages_are_for_guests_in_every_language(app: Application) {
    for locale in Locale::ALL {
        for (page, component, title) in [
            ("/opprett-konto", "account/Register", "account.register.title"),
            ("/logg-inn", "account/Login", "account.login.title"),
        ] {
            let response = app.get(locale.path(page)).await;

            response
                .assert_ok()
                .assert_see_html(&format!(r#"<html lang="{}""#, locale.code()));
            response
                .assert_inertia()
                .component(component)
                .equals("locale", locale.code())
                .equals("auth.user", Value::Null)
                // A key holds dots, so it cannot be a path: read the object.
                .satisfies("messages", |messages: Map<String, Value>| {
                    messages.get(title).and_then(Value::as_str) == Some(locale.t(title))
                })
                .has("languages");
        }
    }
}

#[laravel::test]
async fn a_page_names_itself_and_its_alternates_in_the_head(app: Application) {
    app.get("/en/opprett-konto")
        .await
        .assert_ok()
        .assert_see_html("<title data-inertia=\"title\">Create account")
        .assert_see(r#"href="https://turlink.no/en/opprett-konto""#)
        .assert_see(r#"href="https://turlink.no/opprett-konto" hreflang="nb""#);
}

#[laravel::test]
async fn a_logged_in_visitor_is_sent_from_the_guest_pages_to_the_profile_in_the_same_language(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;

    for locale in Locale::ALL {
        for page in ["/opprett-konto", "/logg-inn"] {
            app.get(locale.path(page))
                .acting_as(&user)
                .await
                .assert_redirect_to(locale.path("/profil"));
        }
        // The forms are as closed as the pages: nothing is created or tried.
        app.post(locale.path("/register"))
            .acting_as(&user)
            .form(registration(&[]))
            .await
            .assert_redirect_to(locale.path("/profil"));
        app.post(locale.path("/login"))
            .acting_as(&user)
            .form(login_form("mari@example.com", test_password()))
            .await
            .assert_redirect_to(locale.path("/profil"));
    }
    assert_eq!(users().await, 1);

    Ok(())
}

#[laravel::test]
async fn a_guest_is_sent_from_the_account_pages_to_the_login_page_in_the_same_language(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;

    for locale in Locale::ALL {
        let login = locale.path("/logg-inn");

        app.get(locale.path("/profil")).await.assert_redirect_to(&login);
        app.get(locale.path("/profil/rediger")).await.assert_redirect_to(&login);
        app.post(locale.path("/profile/gravatar"))
            .await
            .assert_redirect_to(&login);
        app.delete(locale.path("/profile/gravatar"))
            .await
            .assert_redirect_to(&login);
        app.put(locale.path("/profile"))
            .form(profile_form(&[("name", "Hacker")]))
            .await
            .assert_redirect_to(&login);
        app.delete(locale.path("/profile"))
            .form([("password", test_password())])
            .await
            .assert_redirect_to(&login);
        app.post(locale.path("/logout")).await.assert_redirect_to(&login);
    }

    // Nothing of the above reached the account.
    app.assert_database_has("users", json!({ "id": user.id, "name": "Mari Eksempel" }))
        .await;
    assert_eq!(users().await, 1);

    Ok(())
}

#[laravel::test]
async fn a_client_that_wants_json_gets_a_401_from_the_account_pages_not_a_login_form(app: Application) {
    app.get("/profil")
        .header("accept", "application/json")
        .await
        .assert_status(401);
}

#[laravel::test]
async fn the_account_pages_set_a_session_cookie_and_the_public_pages_set_none(app: Application) {
    for path in ["/opprett-konto", "/logg-inn", "/en/opprett-konto"] {
        app.get(path).await.assert_ok().assert_header_present("set-cookie");
    }

    // `/` and `/rediger-kart` stay the same for everyone, so a shared cache may keep them: no session, no cookie.
    for locale in Locale::ALL {
        for page in ["/", "/rediger-kart"] {
            app.get(locale.path(page))
                .await
                .assert_ok()
                .assert_header_missing("set-cookie");
        }
    }
}

#[laravel::test]
async fn the_tool_page_knows_nothing_of_accounts(app: Application) {
    app.get("/rediger-kart")
        .await
        .assert_ok()
        .assert_inertia()
        .component("Gpx")
        .missing("auth")
        .missing("messages.account.register.title");
}

#[laravel::test]
async fn the_error_page_answers_in_the_language_of_the_address(app: Application) {
    for (locale, text) in [
        (Locale::Nb, "Fant ikke siden."),
        (Locale::Nn, Locale::Nn.t("error.404")),
        (Locale::En, "Page not found."),
        (Locale::Es, Locale::Es.t("error.404")),
    ] {
        let response = app.get(locale.path("/no-such-page")).await;

        response
            .assert_not_found()
            .assert_see_html(&format!(r#"<html lang="{}""#, locale.code()));
        let page = response.assert_inertia();
        page.component("Error").equals("locale", locale.code()).satisfies(
            "messages",
            |messages: Map<String, Value>| {
                messages.get("error.404").and_then(Value::as_str) == Some(text)
                    // The header of the error page needs its texts as well.
                    && messages.get("nav.home").and_then(Value::as_str) == Some(locale.t("nav.home"))
            },
        );
    }
}

// ---------------------------------------------------------------------------------------------
// Registering
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn registering_creates_the_account_logs_in_and_goes_to_the_profile_in_the_same_language(
    app: Application,
) -> laravel::Result<()> {
    for (locale, username, email) in [
        (Locale::Nb, "person_nb", "nb@example.com"),
        (Locale::Nn, "person_nn", "nn@example.com"),
        (Locale::En, "person_en", "en@example.com"),
        (Locale::Es, "person_es", "es@example.com"),
    ] {
        let response = app
            .post(locale.path("/register"))
            .form(registration(&[("username", username), ("email", email)]))
            .await;

        response.assert_redirect_to(locale.path("/profil"));
        let user = User::first_where(User::email.eq(email))
            .await?
            .expect("the account exists");
        response.assert_authenticated_as(&user);
        assert_eq!(user.username, username);
    }
    assert_eq!(users().await, 4);
    // Hashed, never kept as typed.
    app.assert_database_missing("users", json!({ "password": test_password() }))
        .await;

    Ok(())
}

#[laravel::test]
async fn registering_keeps_the_browser_logged_in_with_its_own_cookie(app: Application) {
    let response = app.post("/register").form(registration(&[])).await;

    response.assert_redirect();
    let cookie = browser_cookie(&response)
        .unwrap_or_else(|| panic!("the browser's cookie is set: {:?}", set_cookies(&response)));
    // Long-lived (the session cookie itself lasts two hours): a trip app is used from one's own phone.
    assert!(cookie.contains("Max-Age=34560000"), "400 days: {cookie}");
}

#[laravel::test]
async fn the_new_account_is_greeted_once_on_its_profile(app: Application) {
    let profile = app
        .post("/en/register")
        .form(registration(&[]))
        .follow_redirects()
        .await;

    let page = profile.assert_inertia();
    page.component("account/Profile")
        .flash("notice", "account.notice.registered")
        .equals(
            "auth.user",
            json!({ "name": "Ola Eksempel", "username": "ola_e", "email": "ola@example.com" }),
        );
}

#[laravel::test]
async fn the_username_and_the_email_are_stored_in_lower_case(app: Application) {
    app.post("/register")
        .form(registration(&[("username", "Ola_E"), ("email", "Ola@Example.COM")]))
        .await
        .assert_redirect_to("/profil");

    app.assert_database_has("users", json!({ "username": "ola_e", "email": "ola@example.com" }))
        .await;
}

#[laravel::test]
async fn each_rule_of_the_register_form_is_enforced_with_a_message_in_the_pages_language(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let long = |count: usize| "x".repeat(count);

    // What is wrong, the field it is in, the value that field gets, and the text key the page is given.
    let refused = [
        ("no name", "name", String::new(), "account.error.name_required"),
        ("name of 96", "name", long(96), "account.error.name_long"),
        // A NUL cannot be stored in a Postgres text column (it would answer 500); the other control
        // characters break a list or a log line. No one types one into a name field.
        (
            "a NUL in the name",
            "name",
            "Ola\0Nordmann".into(),
            "account.error.name_chars",
        ),
        (
            "a newline in the name",
            "name",
            "Ola\nNordmann".into(),
            "account.error.name_chars",
        ),
        (
            "a tab in the name",
            "name",
            "Ola\tNordmann".into(),
            "account.error.name_chars",
        ),
        (
            "an escape in the name",
            "name",
            "Ola\u{1b}[0m".into(),
            "account.error.name_chars",
        ),
        (
            "no username",
            "username",
            String::new(),
            "account.error.username_required",
        ),
        (
            "username of 2",
            "username",
            "ab".into(),
            "account.error.username_format",
        ),
        ("username of 25", "username", long(25), "account.error.username_format"),
        ("a dash", "username", "ola-e".into(), "account.error.username_format"),
        ("a space", "username", "ola e".into(), "account.error.username_format"),
        ("an ø", "username", "ølaf".into(), "account.error.username_format"),
        ("a newline", "username", "ol\na".into(), "account.error.username_format"),
        ("a NUL", "username", "ol\0a".into(), "account.error.username_format"),
        ("no email", "email", String::new(), "account.error.email_required"),
        (
            "a NUL in the email",
            "email",
            "ola\0@example.com".into(),
            "account.error.email_format",
        ),
        (
            "not an email",
            "email",
            "ola.example.com".into(),
            "account.error.email_format",
        ),
        (
            "no password",
            "password",
            String::new(),
            "account.error.password_required",
        ),
        (
            "password of 7",
            "password",
            "1234567".into(),
            "account.error.password_short",
        ),
        ("password of 73", "password", long(73), "account.error.password_long"),
        (
            "a username that exists",
            "username",
            "mari".into(),
            "account.error.username_taken",
        ),
        (
            "an email that exists",
            "email",
            "mari@example.com".into(),
            "account.error.email_taken",
        ),
    ];

    for (row, (what, field, value, message)) in refused.into_iter().enumerate() {
        let fields = registration(&[(field, &value)]);
        // An address of its own for each row: the form allows twenty tries an hour from one.
        let response = app
            .post("/register")
            .with_ip([203, 0, 113, row as u8 + 1])
            .from("/opprett-konto")
            .form(fields)
            .await;

        response.assert_redirect_back_with_errors(&[field]);
        response.assert_invalid_messages(&[(field, message)]);
        response.assert_guest();
        assert_eq!(users().await, 1, "{what} must not create an account");
    }

    Ok(())
}

#[laravel::test]
async fn the_edges_of_the_register_rules_are_allowed(app: Application) {
    // 1 and 95 for the name, 3 and 24 for the username, 8 and 72 for the password, digits and underscores.
    for (name, username, email, password) in [
        ("N", "abc", "one@example.com", "12345678"),
        (&"n".repeat(95), &"a".repeat(24), "two@example.com", &"p".repeat(72)),
        ("Tre", "0_9", "three@example.com", "password"),
    ] {
        app.post("/register")
            .form([
                ("name", name),
                ("username", username),
                ("email", email),
                ("password", password),
            ])
            .await
            .assert_redirect_to("/profil");
    }
}

/// Two requests with one username or address can both pass the `unique` rule. The one that loses at the unique
/// index gets the form's own refusal, not a server error.
#[laravel::test]
async fn a_username_or_an_email_taken_while_registering_is_the_forms_own_refusal(
    app: Application,
) -> laravel::Result<()> {
    for (field, key) in [
        ("username", "account.error.username_taken"),
        ("email", "account.error.email_taken"),
    ] {
        match field {
            "username" => rival::takes_the_username().await?,
            _ => rival::takes_the_email().await?,
        }

        let response = app
            .post("/register")
            .from("/opprett-konto")
            .form(registration(&[]))
            .await;

        response.assert_redirect_back_with_errors(&[field]);
        response.assert_invalid_messages(&[(field, key)]);
        response.assert_guest();
        assert_eq!(users().await, 0, "the write that lost left nothing: {field}");
        rival::leaves_the_accounts().await?;
    }

    Ok(())
}

#[laravel::test]
async fn a_username_or_an_email_that_exists_in_other_casing_is_taken(app: Application) -> laravel::Result<()> {
    mari().await?;

    let response = app
        .post("/register")
        .from("/opprett-konto")
        .form(registration(&[("username", "MARI"), ("email", "Mari@Example.COM")]))
        .await;

    response.assert_invalid_messages(&[
        ("username", "account.error.username_taken"),
        ("email", "account.error.email_taken"),
    ]);
    assert_eq!(users().await, 1);

    Ok(())
}

#[laravel::test]
async fn a_failed_form_does_not_keep_the_password(app: Application) {
    app.post("/register")
        .from("/opprett-konto")
        .form(registration(&[("username", "x")]))
        .await
        .assert_session_has_input("name", "Ola Eksempel")
        .assert_session_missing_input("password");
}

#[laravel::test]
async fn registering_is_limited_per_address(app: Application) {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    // Twenty tries an hour from one address, valid or not: more is a script.
    for _ in 0..20 {
        app.post("/register")
            .with_ip([203, 0, 113, 7])
            .form(registration(&[("name", "")]))
            .await
            .assert_status(302);
    }

    app.post("/register")
        .with_ip([203, 0, 113, 7])
        .form(registration(&[]))
        .await
        .assert_status(429);
    assert_eq!(users().await, 0, "the refused form created nothing");

    // Another address is another visitor, and the hour passes.
    app.post("/register")
        .with_ip([203, 0, 113, 8])
        .form(registration(&[]))
        .await
        .assert_redirect_to("/profil");
    app.travel(61.minutes());
    app.post("/register")
        .with_ip([203, 0, 113, 7])
        .form(registration(&[("username", "ola_f"), ("email", "ola.f@example.com")]))
        .await
        .assert_redirect_to("/profil");
}

// ---------------------------------------------------------------------------------------------
// Logging in and out
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn logging_in_goes_to_the_profile_in_the_same_language_and_remembers_the_device(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;

    for locale in Locale::ALL {
        let response = app
            .post(locale.path("/login"))
            .form(login_form("mari@example.com", test_password()))
            .await;

        response
            .assert_redirect_to(locale.path("/profil"))
            .assert_authenticated_as(&user);
        assert!(
            browser_cookie(&response).is_some(),
            "{}: a login remembers the browser",
            locale.code()
        );
    }

    Ok(())
}

#[laravel::test]
async fn the_email_may_be_typed_in_any_casing(app: Application) -> laravel::Result<()> {
    let user = mari().await?;

    app.post("/login")
        .form(login_form("Mari@EXAMPLE.com", test_password()))
        .await
        .assert_redirect_to("/profil")
        .assert_authenticated_as(&user);

    Ok(())
}

#[laravel::test]
async fn a_wrong_email_and_a_wrong_password_get_the_same_answer(app: Application) -> laravel::Result<()> {
    mari().await?;

    let unknown_email = app
        .post("/login")
        .from("/logg-inn")
        .form(login_form("nobody@example.com", test_password()))
        .await;
    let wrong_password = app
        .post("/login")
        .from("/logg-inn")
        .form(login_form("mari@example.com", other_password()))
        .await;

    for response in [&unknown_email, &wrong_password] {
        response.assert_redirect_back_with_errors(&["email"]);
        response.assert_invalid_messages(&[("email", "account.error.credentials")]);
        response.assert_guest();
        response.assert_session_missing_input("password");
    }
    // Same status, same place: nothing tells the two apart.
    assert_eq!(unknown_email.status(), wrong_password.status());
    assert_eq!(unknown_email.header("location"), wrong_password.header("location"));

    Ok(())
}

/// A password reset between verification and rehashing must win over the login.
#[laravel::test]
async fn renewing_an_old_hash_cannot_undo_a_password_change(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    // `test_password()` at cost 5, where tests hash at 4.
    let (id, old) = (user.id, support::accounts::test_hash(5));
    db::query!("UPDATE users SET password = {old} WHERE id = {id}")
        .update()
        .await?;
    change_after_the_first_read("password", "'changed'").await?;

    app.post("/login")
        .from("/logg-inn")
        .form(login_form(&user.email, test_password()))
        .await
        .assert_invalid_messages(&[("email", "account.error.credentials")])
        .assert_guest();
    app.assert_database_has("accounts_behind", json!({ "id": id, "password": old }))
        .await;

    Ok(())
}

#[laravel::test]
async fn each_rule_of_the_login_form_is_enforced(app: Application) {
    for (fields, field, message) in [
        (login_form("", test_password()), "email", "account.error.email_required"),
        (
            login_form("not-an-email", test_password()),
            "email",
            "account.error.email_format",
        ),
        (
            [("email", "mari@example.com"), ("password", "")],
            "password",
            "account.error.password_required",
        ),
    ] {
        let response = app.post("/login").from("/logg-inn").form(fields).await;

        response.assert_invalid_messages(&[(field, message)]);
        response.assert_guest();
    }
}

#[laravel::test]
async fn a_password_over_the_limit_is_refused_as_a_text_key_not_in_the_frameworks_english(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    // 73 bytes: one more than the hash can take. The login form says what it says for any wrong password.
    let too_long = "x".repeat(73);

    let login = app
        .post("/login")
        .from("/logg-inn")
        .form(login_form("mari@example.com", &too_long))
        .await;
    login.assert_invalid_messages(&[("password", "account.error.credentials")]);
    login.assert_guest();

    let delete = app
        .delete("/profile")
        .acting_as(&user)
        .from("/profil")
        .form([("password", too_long.as_str())])
        .await;
    delete.assert_invalid_messages(&[("password", "account.error.password_long")]);
    app.assert_database_has("users", json!({ "id": user.id })).await;

    Ok(())
}

#[laravel::test]
async fn five_wrong_passwords_for_one_email_and_address_close_the_form_for_a_while(
    app: Application,
) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let user = mari().await?;
    let try_with = async |password: &str| {
        app.post("/login")
            .from("/logg-inn")
            .with_ip([203, 0, 113, 7])
            .form(login_form("mari@example.com", password))
            .await
    };

    for _ in 0..5 {
        try_with(other_password())
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }

    // The sixth is refused as a throttle, and so is the right password: a guesser learns nothing.
    try_with(other_password())
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);
    let right = try_with(test_password()).await;
    right.assert_invalid_messages(&[("email", "account.error.throttled")]);
    right.assert_guest();

    // The counter is that email and that address: another email, or another address, is not held up.
    app.post("/login")
        .with_ip([203, 0, 113, 7])
        .form(login_form("nobody@example.com", other_password()))
        .await
        .assert_invalid_messages(&[("email", "account.error.credentials")]);
    app.post("/login")
        .with_ip([203, 0, 113, 8])
        .form(login_form("mari@example.com", test_password()))
        .await
        .assert_redirect_to("/profil");

    // A token comes back every twelve seconds, as the limit is a bucket and not a ban.
    app.travel(13.seconds());
    try_with(test_password())
        .await
        .assert_redirect_to("/profil")
        .assert_authenticated_as(&user);

    Ok(())
}

/// Many at once must not all pass a count that is only written after each has been looked at.
#[laravel::test]
async fn guesses_sent_at_once_are_counted_before_the_password_is_looked_at(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let user = mari().await?;
    // `test_password()` at bcrypt cost 9, where the tests hash at 4: looking takes so long that every one of the eight
    // is at the count before the first has been answered.
    let (id, slow) = (user.id, support::accounts::test_hash(9));
    db::query!("UPDATE users SET password = {slow} WHERE id = {id}")
        .update()
        .await?;

    let wrong = || {
        app.post("/login")
            .json(json!({ "email": "mari@example.com", "password": other_password() }))
    };
    let (a, b, c, d, e, f, g, h) = tokio::join!(wrong(), wrong(), wrong(), wrong(), wrong(), wrong(), wrong(), wrong());

    let checked = [a, b, c, d, e, f, g, h]
        .iter()
        .filter(|response| response.json()["errors"]["email"][0] == "account.error.credentials")
        .count();
    assert_eq!(checked, 5);

    Ok(())
}

/// One subscriber has a whole IPv6 /64, so a new address in it is not a new guesser: on the site and in the app alike.
#[laravel::test]
async fn wrong_passwords_from_one_ipv6_network_are_counted_together(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    mari().await?;
    let guess = async |path: &str, ip: [u16; 8]| {
        app.post(path)
            .with_ip(ip)
            .json(json!({ "email": "mari@example.com", "password": other_password() }))
            .await
    };

    for host in 1..=5 {
        guess("/login", [0x2001, 0xdb8, 0, 1, 0, 0, 0, host])
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }
    for path in ["/login", "/api/auth/login"] {
        guess(path, [0x2001, 0xdb8, 0, 1, 9, 9, 9, 9])
            .await
            .assert_invalid_messages(&[("email", "account.error.throttled")]);
        // The network next door is somebody else.
        guess(path, [0x2001, 0xdb8, 0, 2, 0, 0, 0, 1])
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }

    Ok(())
}

#[laravel::test]
async fn a_success_clears_the_count_of_wrong_passwords(app: Application) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    mari().await?;
    let try_with = async |password: &str| {
        app.post("/login")
            .from("/logg-inn")
            .form(login_form("mari@example.com", password))
            .await
    };

    for _ in 0..4 {
        try_with(other_password()).await.assert_invalid(&["email"]);
    }
    try_with(test_password()).await.assert_redirect_to("/profil");

    // Five more are allowed again: the four before the success are forgotten.
    for _ in 0..5 {
        try_with(other_password())
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }
    try_with(other_password())
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);

    Ok(())
}

#[laravel::test]
async fn logging_in_is_limited_per_address_whatever_the_email(app: Application) {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    // A script that tries many emails is slowed by the route's own ceiling of 30 a minute.
    for index in 0..30 {
        app.post("/login")
            .with_ip([203, 0, 113, 9])
            .form(login_form(&format!("nobody{index}@example.com"), other_password()))
            .await
            .assert_status(302);
    }

    app.post("/login")
        .with_ip([203, 0, 113, 9])
        .form(login_form("nobody@example.com", other_password()))
        .await
        .assert_status(429);
}

/// A logout from the map waits for uploads. Another tab can replace the session in that interval.
#[laravel::test]
async fn logging_out_from_a_stale_map_preserves_the_replacement_session_and_sign_in(
    app: Application,
) -> laravel::Result<()> {
    let current = mari().await?;
    let login = app
        .post("/login")
        .form(login_form("mari@example.com", test_password()))
        .await;
    for stale in [
        (current.id + 1).to_string(),
        format!("0{}", current.id),
        "bad".to_string(),
    ] {
        app.post("/logout")
            .with_cookies_from(&login)
            .header("X-Expected-Account", stale.as_str())
            .await
            .assert_status(412)
            .assert_header_contains("x-account-mismatch", "1")
            .assert_header_contains("cache-control", "no-store");
    }
    app.get("/profil").with_cookies_from(&login).await.assert_ok();
    app.travel(3.hours());
    app.get("/profil").with_cookies_from(&login).await.assert_ok();
    app.post("/en/logout")
        .acting_as(&current)
        .header("X-Expected-Account", current.id.to_string().as_str())
        .await
        .assert_redirect_to("/en")
        .assert_guest();
    Ok(())
}

#[laravel::test]
async fn logging_out_ends_the_session_and_loads_the_landing_page_in_the_same_language(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;

    for locale in Locale::ALL {
        // A visit from inside the app is told to load the page afresh (it is not an Inertia page) ...
        let visit = app
            .post(locale.path("/logout"))
            .acting_as(&user)
            .header("x-inertia", "true")
            .await;
        visit.assert_status(409);
        assert_eq!(visit.header("x-inertia-location"), Some(locale.path("/").as_str()));
        visit.assert_guest();

        // ... and a plain form post is redirected there.
        app.post(locale.path("/logout"))
            .acting_as(&user)
            .await
            .assert_redirect_to(locale.path("/"))
            .assert_guest();
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The profile
// ---------------------------------------------------------------------------------------------

/// A solid square, made here so neither a test nor its fixture needs a real Gravatar.
fn portrait() -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, 2, 2);
    encoder.set_color(png::ColorType::Rgb);
    encoder.write_header().unwrap().write_image_data(&[34; 12]).unwrap();
    bytes
}

#[laravel::test]
async fn gravatar_requires_a_deliberate_import_and_only_its_current_opaque_address_reads(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    let other = support::accounts::kari().await?;
    let login = app.post("/login").form(login_form(&user.email, test_password())).await;
    let png = || client::response().header("content-type", "image/png").body(portrait());
    let http = client::fake()
        .with(
            "gravatar.com/avatar/*",
            client::sequence().push(png()).push(404).push(500).push(png()),
        )
        .prevent_stray_requests();

    let id = user.id;
    let photo = async || {
        db::query!("SELECT image_id::text FROM user_gravatars WHERE user_id={id}")
            .scalar::<String>()
            .await
    };
    assert!(photo().await?.is_none());
    app.get("/profil")
        .with_cookies_from(&login)
        .await
        .assert_inertia()
        .missing("gravatar")
        .missing("legacyGravatar");
    app.post("/profile/gravatar")
        .with_cookies_from(&login)
        .header("X-Expected-Account", other.id.to_string())
        .await
        .assert_status(412);
    http.assert_sent_count(0);
    app.post("/profile/gravatar")
        .with_cookies_from(&login)
        .follow_redirects()
        .await
        .assert_inertia()
        .flash("notice", "account.gravatar.saved")
        .equals("gravatar", photo().await?.as_deref().unwrap());
    let first = photo().await?.expect("explicit import");
    http.assert_sent_count(1);
    let url = format!("/avatars/{first}");
    let image = app.get(&url).await;
    image.assert_ok();
    assert!(image.bytes().starts_with(b"\x89PNG"));
    assert_eq!(image.header("content-type"), Some("image/png"));
    assert_eq!(image.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(image.header("cache-control"), Some("private, no-store"));
    assert_eq!(image.header("x-robots-tag"), Some("noindex"));
    assert!(set_cookies(&image).is_empty());
    app.get("/avatars/invalid").await.assert_status(404);
    app.get("/avatars/ffffffff-ffff-4fff-bfff-ffffffffffff")
        .await
        .assert_status(404);
    assert_eq!(app.get(&url).await.bytes(), image.bytes());
    http.assert_sent_count(1);

    for reason in ["account.gravatar.missing", "account.gravatar.unavailable"] {
        app.post("/profile/gravatar")
            .with_cookies_from(&login)
            .follow_redirects()
            .await
            .assert_inertia()
            .flash("notice", reason)
            .equals("gravatar", first.as_str());
    }
    app.post("/es/profile/gravatar")
        .with_cookies_from(&login)
        .await
        .assert_redirect_to("/es/profil");
    let refreshed = photo().await?.unwrap();
    assert_ne!(first, refreshed);
    app.get(&url).await.assert_status(404);
    app.delete("/profile/gravatar")
        .acting_as(&other)
        .await
        .assert_redirect_to("/profil");
    let latest = format!("/avatars/{refreshed}");
    app.get(&latest).await.assert_ok();
    app.delete("/en/profile/gravatar")
        .with_cookies_from(&login)
        .follow_redirects()
        .await
        .assert_inertia()
        .flash("notice", "account.gravatar.removed")
        .missing("gravatar");
    app.get(&latest).await.assert_status(404);
    http.assert_sent_count(4);
    Ok(())
}

#[laravel::test]
async fn legacy_gravatars_need_a_fresh_verified_import_and_never_trigger_public_lookups(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    let id = user.id;
    let http = client::fake()
        .with(
            "gravatar.com/avatar/*",
            client::sequence()
                .push(404)
                .push(503)
                .push(client::response().body(portrait())),
        )
        .prevent_stray_requests();
    let key = db::query!("INSERT INTO user_gravatars(user_id,png) VALUES ({id},'old') RETURNING image_id::text")
        .scalar::<String>()
        .await?
        .unwrap();
    let url = format!("/avatars/{key}");
    for attempt in 0..=2 {
        app.get("/profil")
            .acting_as(&user)
            .await
            .assert_inertia()
            .missing("gravatar")
            .equals("legacyGravatar", true);
        app.get(&url).await.assert_status(404);
        http.assert_sent_count(attempt);
        app.post("/profile/gravatar")
            .acting_as(&user)
            .await
            .assert_redirect_to("/profil");
    }
    let fresh = db::query!("SELECT image_id::text FROM user_gravatars WHERE user_id={id} AND opted_in_at IS NOT NULL")
        .scalar::<String>()
        .await?
        .unwrap();
    assert_ne!(key, fresh);
    app.get(&url).await.assert_status(404);
    let imported = app.get(format!("/avatars/{fresh}")).await;
    imported.assert_ok();
    assert!(imported.bytes().starts_with(b"\x89PNG"));
    app.delete("/profile/gravatar")
        .acting_as(&user)
        .await
        .assert_redirect_to("/profil");
    db::query!("UPDATE users SET email='another@example.com' WHERE id={id}")
        .statement()
        .await?;
    // A request authenticated before the email change must not send the old hash.
    app.post("/profile/gravatar")
        .acting_as(&user)
        .await
        .assert_redirect_to("/profil");
    app.assert_database_count("user_gravatars", 0).await;
    http.assert_sent_count(3);
    Ok(())
}

#[laravel::test]
async fn unverified_accounts_can_delete_but_cannot_import_gravatars(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let id = user.id;
    db::query!("UPDATE users SET email_verified_at=NULL WHERE id={id}")
        .statement()
        .await?;
    db::query!("INSERT INTO user_gravatars(user_id,png) VALUES ({id},'old')")
        .statement()
        .await?;
    let http = client::fake().prevent_stray_requests();
    // Check the current database state even for a request whose guard saw a verified account.
    app.post("/profile/gravatar")
        .acting_as(&user)
        .await
        .assert_redirect_to("/profil");
    let unverified = User::find(id).await?.unwrap();
    let login = app.post("/login").form(login_form(&user.email, test_password())).await;
    app.post("/profile/gravatar")
        .with_cookies_from(&login)
        .follow_redirects()
        .await
        .assert_inertia()
        .flash("notice", "account.gravatar.verify")
        .missing("gravatar")
        .equals("legacyGravatar", true);
    app.delete("/profile/gravatar")
        .acting_as(&unverified)
        .await
        .assert_redirect_to("/profil");
    app.assert_database_count("user_gravatars", 0).await;
    http.assert_sent_count(0);
    Ok(())
}

#[laravel::test]
async fn gravatar_requests_are_limited_across_languages_and_removal_still_works(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    let http = client::fake()
        .with("gravatar.com/avatar/*", 404)
        .prevent_stray_requests();
    for _ in 0..10 {
        app.post("/profile/gravatar")
            .acting_as(&user)
            .await
            .assert_redirect_to("/profil");
    }
    app.assert_database_count("user_gravatars", 0).await;
    app.post("/es/profile/gravatar")
        .acting_as(&user)
        .await
        .assert_status(429);
    app.delete("/profile/gravatar")
        .acting_as(&user)
        .await
        .assert_redirect_to("/profil");
    http.assert_sent_count(10);
    Ok(())
}

#[laravel::test]
async fn a_gravatar_goes_away_on_any_email_change_or_account_deletion(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let id = user.id;
    let seed = async || {
        db::query!(
            "INSERT INTO user_gravatars (user_id,png,opted_in_at) VALUES ({id},'png',now()) RETURNING image_id::text"
        )
        .scalar::<String>()
        .await
    };
    let image = seed().await?.unwrap();
    db::query!("UPDATE users SET name='New name', email=email WHERE id={id}")
        .statement()
        .await?;
    app.get(format!("/avatars/{image}")).await.assert_ok();
    db::query!("UPDATE users SET email='other@example.com' WHERE id={id}")
        .statement()
        .await?;
    app.get(format!("/avatars/{image}")).await.assert_status(404);
    app.assert_database_count("user_gravatars", 0).await;
    let revoked = seed().await?.unwrap();
    db::query!("UPDATE users SET email_verified_at=NULL WHERE id={id}")
        .statement()
        .await?;
    app.get(format!("/avatars/{revoked}")).await.assert_status(404);
    app.assert_database_count("user_gravatars", 0).await;
    db::query!("UPDATE users SET email_verified_at=now() WHERE id={id}")
        .statement()
        .await?;
    let next = seed().await?.unwrap();
    assert_ne!(image, next);
    user.erase().await?;
    app.get(format!("/avatars/{next}")).await.assert_status(404);
    app.assert_database_count("user_gravatars", 0).await;
    Ok(())
}

#[laravel::test]
async fn the_profile_pages_hold_exactly_the_three_things_the_person_typed(app: Application) -> laravel::Result<()> {
    let user = mari().await?;

    for locale in Locale::ALL {
        for (page, component) in [
            ("/profil", "account/Profile"),
            ("/profil/rediger", "account/ProfileEdit"),
        ] {
            let response = app.get(locale.path(page)).acting_as(&user).await;

            response.assert_ok();
            let inertia = response.assert_inertia();
            inertia
                .component(component)
                .equals("locale", locale.code())
                .equals(
                    "auth.user",
                    json!({ "name": "Mari Eksempel", "username": "mari", "email": "mari@example.com" }),
                )
                .satisfies("auth.user", |user: Map<String, Value>| {
                    let mut keys: Vec<_> = user.keys().map(String::as_str).collect();
                    keys.sort_unstable();
                    keys == ["email", "name", "username"]
                });

            // Not in the props, and so not in the document either: no hash, no remember token, no id.
            let document = response.text();
            for secret in [
                "\"password\"",
                "remember_token",
                "\"id\":",
                "$2b$",
                "$2y$",
                "email_verified_at",
            ] {
                assert!(!document.contains(secret), "{page} exposed a private account field");
            }
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_profile_page_is_for_its_owner_only_and_not_for_search_engines(app: Application) -> laravel::Result<()> {
    let user = mari().await?;

    app.get("/en/profil")
        .acting_as(&user)
        .await
        .assert_ok()
        .assert_see(r#"name="robots""#)
        .assert_see("noindex");

    Ok(())
}

/// The profile pages carry the person's email and passkey list, so no cache, a shared one or the
/// browser's own (the back button after a logout), may keep them. The pages that look the same to
/// everyone stay cacheable.
#[laravel::test]
async fn the_profile_pages_are_private_and_never_stored_but_the_public_pages_stay_cacheable(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;

    for locale in Locale::ALL {
        for page in ["/profil", "/profil/rediger"] {
            let path = locale.path(page);
            let response = app.get(&path).acting_as(&user).await;

            response.assert_ok();
            response.assert_header_contains("cache-control", "private");
            response.assert_header_contains("cache-control", "no-store");
        }

        // A guest is redirected: nothing in that answer needs hiding.
        let redirect = app.get(locale.path("/profil")).await;
        redirect.assert_status(302);
        assert!(
            redirect
                .header("cache-control")
                .is_none_or(|value| !value.contains("no-store")),
            "a redirect to the login page is not private"
        );

        for page in ["/", "/rediger-kart"] {
            let response = app.get(locale.path(page)).await;
            response.assert_ok();
            response.assert_header_contains("cache-control", "public");
            assert!(
                !response
                    .header("cache-control")
                    .unwrap_or_default()
                    .contains("no-store"),
                "{page} is the same for everyone"
            );
        }
    }

    Ok(())
}

#[laravel::test]
async fn the_profile_greets_with_the_text_key_of_the_notice(app: Application) -> laravel::Result<()> {
    mari().await?;
    // A real session, so that the page reads the account from the database as it is now.
    let login = app
        .post("/login")
        .form(login_form("mari@example.com", test_password()))
        .await;

    let page = app
        .put("/profile")
        .with_cookies_from(&login)
        .form(profile_form(&[("name", "Mari Ny")]))
        .follow_redirects()
        .await;

    page.assert_inertia()
        .component("account/Profile")
        .flash("notice", "account.notice.saved")
        .equals("auth.user.name", "Mari Ny");

    // The notice is shown once: the next visit has none.
    app.get("/profil")
        .with_cookies_from(&page)
        .await
        .assert_inertia()
        .missing_flash("notice");

    Ok(())
}

#[laravel::test]
async fn updating_changes_the_name_the_username_and_the_email(app: Application) -> laravel::Result<()> {
    let user = mari().await?;

    for locale in Locale::ALL {
        let mut fields = profile_form(&[
            ("name", "Mari Ny"),
            ("username", "Mari_Ny"),
            ("email", "Mari.Ny@Example.com"),
        ]);
        fields.push(("current_password", test_password().to_owned()));
        app.put(locale.path("/profile"))
            .acting_as(&user)
            .form(fields)
            .await
            .assert_redirect_to(locale.path("/profil"));
    }

    app.assert_database_has(
        "users",
        json!({ "id": user.id, "name": "Mari Ny", "username": "mari_ny", "email": "mari.ny@example.com" }),
    )
    .await;

    Ok(())
}

#[laravel::test]
async fn saving_what_is_already_there_is_not_a_clash_with_oneself(app: Application) -> laravel::Result<()> {
    let user = mari().await?;

    // Same username and email, even in other casing: the own row does not count as taken, and one's own address
    // needs no password.
    app.put("/profile")
        .acting_as(&user)
        .form(profile_form(&[("username", "MARI"), ("email", "MARI@example.com")]))
        .await
        .assert_redirect_to("/profil");

    // A password sent with it is not looked at: a try that the hour's limit does not count would be a guess for free.
    let mut fields = profile_form(&[("name", "Mari Ny")]);
    fields.push(("current_password", other_password().to_owned()));
    app.put("/profile")
        .acting_as(&user)
        .form(fields)
        .await
        .assert_redirect_to("/profil");
    app.assert_database_has("users", json!({ "id": user.id, "name": "Mari Ny" }))
        .await;

    Ok(())
}

/// The edit form with a new address, and `password` as the current one (`None`: the form has no such field).
fn new_address(password: Option<&str>) -> Vec<(&'static str, String)> {
    let mut fields = profile_form(&[("name", "Mari Ny"), ("email", "elsewhere@example.com")]);
    fields.extend(password.map(|password| ("current_password", password.to_owned())));
    fields
}

/// A stolen session must not move the account to another mailbox, from where the password could be reset.
#[laravel::test]
async fn a_new_email_address_needs_the_password_and_without_it_nothing_is_saved(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    let long = "x".repeat(73);

    for locale in Locale::ALL {
        for (password, key) in [
            (None, "account.error.password_required"),
            (Some(""), "account.error.password_required"),
            (Some(other_password()), "account.error.password_wrong"),
            (Some(long.as_str()), "account.error.password_long"),
        ] {
            let response = app
                .put(locale.path("/profile"))
                .acting_as(&user)
                .from(&locale.path("/profil/rediger"))
                .form(new_address(password))
                .await;

            response.assert_redirect_back_with_errors(&["current_password"]);
            response.assert_invalid_messages(&[("current_password", key)]);
            // What was typed is kept for the form; a password never is.
            response
                .assert_session_has_input("email", "elsewhere@example.com")
                .assert_session_missing_input("current_password");
        }
    }
    let stored = User::find(user.id).await?.expect("the account");
    assert_eq!(
        (stored.name.as_str(), stored.email.as_str()),
        ("Mari Eksempel", "mari@example.com")
    );
    assert!(stored.email_verified_at.is_some());

    app.put("/profile")
        .acting_as(&user)
        .form(new_address(Some(test_password())))
        .await
        .assert_redirect_to("/profil");
    app.assert_database_has(
        "users",
        json!({ "id": user.id, "name": "Mari Ny", "email": "elsewhere@example.com", "email_verified_at": null }),
    )
    .await;

    Ok(())
}

/// The password is another one by the time the row is locked: what let the change in no longer holds.
#[laravel::test]
async fn a_password_changed_while_the_address_is_saved_keeps_the_old_address(app: Application) -> laravel::Result<()> {
    mari().await?;
    // Signed in for real: the request's own read of the account is then the first one.
    let session = app
        .post("/login")
        .form(login_form("mari@example.com", test_password()))
        .await;
    change_after_the_first_read("password", "'x'").await?;

    let response = app
        .put("/profile")
        .with_cookies_from(&session)
        .from("/profil/rediger")
        .form(new_address(Some(test_password())))
        .await;

    response.assert_invalid_messages(&[("current_password", "account.error.password_wrong")]);
    let kept = db::query!("SELECT email FROM accounts_behind")
        .scalar::<String>()
        .await?;
    assert_eq!(kept.as_deref(), Some("mari@example.com"));

    Ok(())
}

/// The account is open when the request is let in, and closed by the time the row is locked.
#[laravel::test]
async fn a_ban_while_the_profile_is_saved_leaves_it_as_it_was(app: Application) -> laravel::Result<()> {
    mari().await?;
    let session = app
        .post("/login")
        .form(login_form("mari@example.com", test_password()))
        .await;
    change_after_the_first_read("banned_at", "now()").await?;

    app.put("/profile")
        .with_cookies_from(&session)
        .form(new_address(Some(test_password())))
        .await
        .assert_redirect_to("/profil");

    // Nothing of the form: not the address, and not the name it came with.
    let kept = db::query!("SELECT name || ' ' || email FROM accounts_behind")
        .scalar::<String>()
        .await?;
    assert_eq!(kept.as_deref(), Some("Mari Eksempel mari@example.com"));

    Ok(())
}

#[laravel::test]
async fn a_new_email_is_not_confirmed_but_an_old_one_stays_so(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    assert!(user.email_verified_at.is_some(), "the factory confirms the address");

    app.put("/profile")
        .acting_as(&user)
        .form(profile_form(&[("name", "Mari Ny")]))
        .await
        .assert_redirect_to("/profil");
    app.assert_database_missing("users", json!({ "id": user.id, "email_verified_at": null }))
        .await;

    let mut fields = profile_form(&[("email", "mari.ny@example.com")]);
    fields.push(("current_password", test_password().to_owned()));
    app.put("/profile")
        .acting_as(&user)
        .form(fields)
        .await
        .assert_redirect_to("/profil");
    app.assert_database_has("users", json!({ "id": user.id, "email_verified_at": null }))
        .await;

    Ok(())
}

#[laravel::test]
async fn each_rule_of_the_edit_form_is_enforced_and_a_refusal_changes_nothing(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    create!(User::factory() {
        username: "kari",
        email: "kari@example.com",
    })
    .await?;
    let long = |count: usize| "x".repeat(count);

    // The field, the value it gets, and the text key the page is given.
    let refused = [
        ("name", String::new(), "account.error.name_required"),
        ("name", long(96), "account.error.name_long"),
        ("name", "Mari\0Eksempel".into(), "account.error.name_chars"),
        ("name", "Mari\nEksempel".into(), "account.error.name_chars"),
        ("username", "ma\0ri".into(), "account.error.username_format"),
        ("email", "mari\0@example.com".into(), "account.error.email_format"),
        ("username", String::new(), "account.error.username_required"),
        ("username", "ab".into(), "account.error.username_format"),
        ("username", long(25), "account.error.username_format"),
        ("username", "ma ri".into(), "account.error.username_format"),
        ("username", "Kari".into(), "account.error.username_taken"),
        ("email", String::new(), "account.error.email_required"),
        ("email", "mari".into(), "account.error.email_format"),
        ("email", "KARI@example.com".into(), "account.error.email_taken"),
    ];

    for (field, value, message) in refused {
        let mut fields = profile_form(&[(field, &value)]);
        fields.push(("current_password", test_password().to_owned()));
        let response = app
            .put("/profile")
            .acting_as(&user)
            .from("/profil/rediger")
            .form(fields)
            .await;

        response.assert_redirect_back_with_errors(&[field]);
        response.assert_invalid_messages(&[(field, message)]);
    }
    app.assert_database_has(
        "users",
        json!({ "id": user.id, "name": "Mari Eksempel", "username": "mari", "email": "mari@example.com" }),
    )
    .await;

    Ok(())
}

#[laravel::test]
async fn a_username_or_an_email_taken_while_the_profile_is_saved_is_the_forms_own_refusal(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;

    for (field, value, key) in [
        ("username", "kari", "account.error.username_taken"),
        ("email", "kari@example.com", "account.error.email_taken"),
    ] {
        match field {
            "username" => rival::takes_the_username().await?,
            _ => rival::takes_the_email().await?,
        }

        let mut fields = profile_form(&[(field, value)]);
        fields.push(("current_password", test_password().to_owned()));
        let response = app
            .put("/profile")
            .acting_as(&user)
            .from("/profil/rediger")
            .form(fields)
            .await;

        response.assert_redirect_back_with_errors(&[field]);
        response.assert_invalid_messages(&[(field, key)]);
        app.assert_database_has(
            "users",
            json!({ "id": user.id, "username": "mari", "email": "mari@example.com" }),
        )
        .await;
        rival::leaves_the_accounts().await?;
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The account's settings, beside the three fields: the same input as `PATCH /api/me`
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_profile_is_given_the_settings_and_the_words_of_a_refusal_in_every_language(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    let defaults =
        json!({ "share_hide_ends_m": 200, "share_gpx": false, "share_link_days": 30, "accept_friend_requests": true });

    for locale in Locale::ALL {
        app.get(locale.path("/profil"))
            .acting_as(&user)
            .await
            .assert_inertia()
            .component("account/Profile")
            .equals("settings", defaults.clone())
            // Which account a setting is saved for (`X-Expected-Account`), if another signs in meanwhile.
            .equals("viewerId", user.id)
            .satisfies("messages", |messages: Map<String, Value>| {
                [
                    "account.settings.hide_ends",
                    "account.settings.saved",
                    "account.error.throttled",
                    "api.error.out_of_range",
                    "api.error.unauthenticated",
                    "api.error.account_deleted",
                    "error.generic",
                ]
                .iter()
                .all(|key| messages.get(*key).and_then(Value::as_str) == Some(locale.t(key)))
            });
    }
    // They are changed there and nowhere else, so the edit page has neither them nor their words.
    app.get("/profil/rediger")
        .acting_as(&user)
        .await
        .assert_inertia()
        .component("account/ProfileEdit")
        .missing("settings")
        .satisfies("messages", |messages: Map<String, Value>| {
            !messages
                .keys()
                .any(|key| key.starts_with("account.settings.") || key.starts_with("api.error."))
        });

    Ok(())
}

#[laravel::test]
async fn a_link_that_never_expires_is_sent_to_the_page_without_a_number(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let id = user.id as i64;
    db::query!("UPDATE users SET share_link_days = NULL WHERE id = {id}")
        .update()
        .await?;

    let never = User::find(user.id).await?.expect("the account");
    app.get("/profil").acting_as(&never).await.assert_inertia().equals(
        "settings",
        json!({ "share_hide_ends_m": 200, "share_gpx": false, "accept_friend_requests": true }),
    );

    Ok(())
}

#[laravel::test]
async fn the_edit_form_saves_the_settings_with_the_profile_as_the_page_sends_them(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;

    // What `ProfileEdit.vue` sends (Inertia, JSON): the three fields and all four settings, "never" as null.
    let saved = app
        .put("/profile")
        .acting_as(&user)
        .header("x-inertia", "true")
        .json(json!({
            "name": "Mari Ny", "username": "mari", "email": "mari@example.com",
            "settings": {
                "share_hide_ends_m": 1000, "share_gpx": true, "share_link_days": null, "accept_friend_requests": false
            }
        }))
        .await;
    saved.assert_status(303);

    let stored = User::find(user.id).await?.expect("the account");
    assert_eq!(stored.name, "Mari Ny");
    assert_eq!(
        (
            stored.share_hide_ends_m,
            stored.share_gpx,
            stored.share_link_days,
            stored.accept_friend_requests
        ),
        (1000, true, None, false)
    );

    // A plain form names them with brackets, and the page's own three fields alone leave them as they were.
    app.put("/profile")
        .acting_as(&stored)
        .form([
            ("name", "Mari Ny"),
            ("username", "mari"),
            ("email", "mari@example.com"),
            ("settings[share_hide_ends_m]", "0"),
            ("settings[share_link_days]", "7"),
        ])
        .await
        .assert_redirect_to("/profil");
    let stored = User::find(user.id).await?.expect("the account");
    assert_eq!(
        (
            stored.share_hide_ends_m,
            stored.share_gpx,
            stored.share_link_days,
            stored.accept_friend_requests
        ),
        (0, true, Some(7), false)
    );
    app.put("/profile")
        .acting_as(&stored)
        .form(profile_form(&[("name", "Mari Tre")]))
        .await
        .assert_redirect_to("/profil");
    let stored = User::find(user.id).await?.expect("the account");
    assert_eq!(stored.name, "Mari Tre");
    assert_eq!(
        (
            stored.share_hide_ends_m,
            stored.share_gpx,
            stored.share_link_days,
            stored.accept_friend_requests
        ),
        (0, true, Some(7), false)
    );

    Ok(())
}

#[laravel::test]
async fn a_setting_out_of_its_range_is_refused_with_its_key_on_the_form_and_nothing_is_saved(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;

    for (settings, field) in [
        (json!({ "share_hide_ends_m": 2001 }), "settings.share_hide_ends_m"),
        (json!({ "share_hide_ends_m": -1 }), "settings.share_hide_ends_m"),
        (json!({ "share_link_days": 0 }), "settings.share_link_days"),
        (json!({ "share_link_days": 366 }), "settings.share_link_days"),
    ] {
        let response = app
            .put("/profile")
            .acting_as(&user)
            .from("/profil/rediger")
            .header("x-inertia", "true")
            .json(json!({
                "name": "Mari Ny", "username": "mari", "email": "mari@example.com", "settings": settings
            }))
            // Inertia asks for a page, not for JSON: a refusal is a redirect back with the errors.
            .header("accept", "text/html, application/xhtml+xml")
            .await;

        response.assert_redirect_back_with_errors(&[field]);
        response.assert_invalid_messages(&[(field, "api.error.out_of_range")]);
    }
    // The name of the same request was not saved either: a refusal changes nothing.
    app.assert_database_has(
        "users",
        json!({ "id": user.id, "name": "Mari Eksempel", "share_hide_ends_m": 200, "share_link_days": 30 }),
    )
    .await;

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Deleting the account
// ---------------------------------------------------------------------------------------------

/// A row of the `sessions` table for `user_id`, as the database session driver would write it for another device.
async fn session_of(user_id: Option<u64>, id: &str) {
    let user_id = user_id.map(|id| id as i64);
    db::query!(
        "INSERT INTO sessions (id, user_id, ip_address, user_agent, payload, last_activity) \
         VALUES ({id}, {user_id}, '203.0.113.7', 'A browser', 'x', now())"
    )
    .insert()
    .await
    .expect("a session row can be written");
}

#[laravel::test]
async fn deleting_needs_the_password_and_a_wrong_one_deletes_nothing(app: Application) -> laravel::Result<()> {
    let user = mari().await?;

    for (fields, message) in [
        (vec![("password", other_password())], "account.error.password_wrong"),
        (vec![("password", "")], "account.error.password_required"),
        (vec![], "account.error.password_required"),
    ] {
        let response = app
            .delete("/profile")
            .acting_as(&user)
            .from("/profil")
            .form(fields)
            .await;

        response.assert_redirect_back_with_errors(&["password"]);
        response.assert_invalid_messages(&[("password", message)]);
    }

    app.assert_database_has("users", json!({ "id": user.id })).await;

    Ok(())
}

#[laravel::test]
async fn deleting_removes_the_account_and_its_sessions_and_loads_the_landing_page(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    let other = create!(User::factory() { username: "kari", email: "kari@example.com" }).await?;
    session_of(Some(user.id), "phone").await;
    session_of(Some(user.id), "laptop").await;
    session_of(Some(other.id), "someone-elses").await;
    session_of(None, "a-guest").await;

    // The answer to a visit from inside the app is a full page load of the landing page, in its language.
    let response = app
        .delete("/en/profile")
        .acting_as(&user)
        .header("x-inertia", "true")
        .form([("password", test_password())])
        .await;

    response.assert_status(409);
    assert_eq!(response.header("x-inertia-location"), Some("/en"));
    response.assert_guest();

    app.assert_database_missing("users", json!({ "id": user.id })).await;
    app.assert_database_missing("sessions", json!({ "user_id": user.id }))
        .await;
    // Only that person's: another account's and a guest's rows stay.
    app.assert_database_has("sessions", json!({ "id": "someone-elses" }))
        .await;
    app.assert_database_has("sessions", json!({ "id": "a-guest" })).await;
    app.assert_database_has("users", json!({ "id": other.id })).await;

    // The address can be taken again, by anyone.
    app.post("/register")
        .form(registration(&[("username", "mari"), ("email", "mari@example.com")]))
        .await
        .assert_redirect_to("/profil");

    Ok(())
}

#[laravel::test]
async fn a_plain_form_post_of_the_delete_is_redirected_to_the_landing_page(app: Application) -> laravel::Result<()> {
    let user = mari().await?;

    app.delete("/nn/profile")
        .acting_as(&user)
        .form([("password", test_password())])
        .await
        .assert_redirect_to("/nn");

    Ok(())
}

#[laravel::test]
async fn trying_passwords_against_the_delete_form_is_limited(app: Application) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let user = mari().await?;

    for _ in 0..10 {
        app.delete("/profile")
            .acting_as(&user)
            .form([("password", other_password())])
            .await
            .assert_status(302);
    }

    // The eleventh is refused even with the right password, and the account is still there.
    app.delete("/profile")
        .acting_as(&user)
        .form([("password", test_password())])
        .await
        .assert_status(429);
    app.assert_database_has("users", json!({ "id": user.id })).await;

    Ok(())
}

#[laravel::test]
async fn the_delete_form_opens_again_when_time_has_passed(app: Application) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let user = mari().await?;
    for _ in 0..10 {
        app.delete("/profile")
            .acting_as(&user)
            .form([("password", other_password())])
            .await
            .assert_status(302);
    }
    app.delete("/profile")
        .acting_as(&user)
        .form([("password", test_password())])
        .await
        .assert_status(429);

    app.travel(61.seconds());

    app.delete("/profile")
        .acting_as(&user)
        .form([("password", test_password())])
        .await
        .assert_status(302);
    app.assert_database_missing("users", json!({ "id": user.id })).await;

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Sessions, cookies and forged requests
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_session_planted_before_logging_in_is_no_use_afterwards(app: Application) -> laravel::Result<()> {
    mari().await?;

    // The visitor had a session before (an attacker could have handed it to them) ...
    let planted = app.get("/logg-inn").await;
    let login = app
        .post("/login")
        .with_cookies_from(&planted)
        .form(login_form("mari@example.com", test_password()))
        .await;
    login.assert_redirect_to("/profil");

    // ... and the logged-in session has another id: the planted one is a guest's, and stays one.
    app.get("/profil")
        .with_cookies_from(&planted)
        .await
        .assert_redirect_to("/logg-inn");
    app.get("/profil").with_cookies_from(&login).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn a_session_planted_before_registering_is_no_use_afterwards(app: Application) {
    let planted = app.get("/opprett-konto").await;
    let registered = app
        .post("/register")
        .with_cookies_from(&planted)
        .form(registration(&[]))
        .await;
    registered.assert_redirect_to("/profil");

    app.get("/profil")
        .with_cookies_from(&planted)
        .await
        .assert_redirect_to("/logg-inn");
    app.get("/profil").with_cookies_from(&registered).await.assert_ok();
}

#[laravel::test]
async fn a_form_from_another_site_is_refused_without_a_token(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    // The test client marks its requests as from our own origin; these say they are from elsewhere.
    let elsewhere = "cross-site";

    // The framework answers 403 with `X-CSRF-Error: token-mismatch` (not Laravel PHP's 419).
    for response in [
        app.post("/login")
            .header("sec-fetch-site", elsewhere)
            .form(login_form("mari@example.com", test_password()))
            .await,
        app.post("/logout")
            .header("sec-fetch-site", elsewhere)
            .acting_as(&user)
            .await,
        app.delete("/profile")
            .header("sec-fetch-site", elsewhere)
            .acting_as(&user)
            .form([("password", test_password())])
            .await,
        app.post("/register")
            .header("sec-fetch-site", elsewhere)
            .form(registration(&[]))
            .await,
        app.put("/profile")
            .header("sec-fetch-site", elsewhere)
            .acting_as(&user)
            .form(profile_form(&[("name", "Hacked")]))
            .await,
    ] {
        response.assert_status(403);
        assert_eq!(response.header("x-csrf-error"), Some("token-mismatch"));
    }
    // To a person it is a page that has been open too long, whatever the number says.
    let late = app.post("/en/login").header("sec-fetch-site", elsewhere).await;
    late.assert_status(403)
        .assert_see_html("<title>This page has expired · TurLink</title>")
        .assert_see_html("Reload it and try again.");
    // Nothing changed: the account is as it was, and no one new registered.
    app.assert_database_has("users", json!({ "id": user.id, "name": "Mari Eksempel" }))
        .await;
    assert_eq!(users().await, 1);

    Ok(())
}

#[laravel::test]
async fn the_browsers_cookie_keeps_it_in_after_its_session_has_run_out(app: Application) -> laravel::Result<()> {
    mari().await?;
    let laptop = app
        .post("/login")
        .form(login_form("mari@example.com", test_password()))
        .await;

    // The session lasts two hours; the browser's cookie is what is left of the login after that.
    app.get("/profil").with_cookies_from(&laptop).await.assert_ok();
    app.travel(3.hours());
    app.get("/profil").with_cookies_from(&laptop).await.assert_ok();

    Ok(())
}

/// No time limit a walker meets (WCAG 2.2.1): what was typed on a page that was open for longer than the session is saved as it
/// is sent, without a new sign-in. That is why a session needs no longer life than the framework's.
#[laravel::test]
async fn a_form_open_for_longer_than_the_session_is_saved_as_it_was_typed(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let laptop = app
        .post("/login")
        .form(login_form("mari@example.com", test_password()))
        .await;

    app.travel(30.hours());
    app.put("/profile")
        .with_cookies_from(&laptop)
        .header("sec-fetch-site", "same-origin")
        .form(profile_form(&[("name", "Mari Ny")]))
        .await
        .assert_redirect_to("/profil");
    app.assert_database_has("users", json!({ "id": user.id, "name": "Mari Ny" }))
        .await;

    Ok(())
}

#[laravel::test]
async fn logging_out_leaves_another_browser_signed_in_also_after_its_session_has_run_out(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let phone = app
        .post("/login")
        .form(login_form("mari@example.com", test_password()))
        .await;
    let laptop = app
        .post("/login")
        .form(login_form("mari@example.com", test_password()))
        .await;

    app.post("/logout")
        .with_cookies_from(&phone)
        .await
        .assert_redirect_to("/");

    app.get("/profil").with_cookies_from(&laptop).await.assert_ok();
    app.travel(3.hours());
    app.get("/profil").with_cookies_from(&laptop).await.assert_ok();
    // The one that logged out stays out, whatever it kept.
    app.get("/profil")
        .with_cookies_from(&phone)
        .await
        .assert_redirect_to("/logg-inn");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_username_and_the_email_are_unique_in_the_database_itself(app: Application) -> laravel::Result<()> {
    mari().await?;

    // The form checks first; the unique index is what holds when two forms race.
    let same_username = create!(User::factory() { username: "mari" }).await;
    let same_email = create!(User::factory() { email: "mari@example.com" }).await;
    assert!(same_username.is_err(), "a second `mari` is refused by the database");
    assert!(same_email.is_err(), "a second address is refused by the database");

    let indexes =
        db::query!("SELECT indexdef FROM pg_indexes WHERE tablename = 'users' AND indexdef LIKE 'CREATE UNIQUE%'")
            .select_as::<String>()
            .await?;
    for column in ["username", "email"] {
        assert!(
            indexes
                .iter()
                .any(|definition| definition.contains(&format!("({column})"))),
            "a unique index on {column}: {indexes:?}"
        );
    }
    let _ = app;

    Ok(())
}

/// The plan the database chooses for an `EXPLAIN` query, one line per row (`db::query!` takes its SQL as a literal).
macro_rules! plan {
    ($sql:literal) => {
        db::query!($sql).select_as::<String>().await?.join("\n")
    };
}

#[laravel::test]
async fn the_lookups_of_the_forms_are_served_by_the_unique_indexes(app: Application) -> laravel::Result<()> {
    mari().await?;
    // Enough rows that a scan of the table would cost more than the index: 20,000 made-up people.
    db::query!(
        "INSERT INTO users (name, username, email, password, created_at, updated_at) \
         SELECT 'Person ' || n, 'p' || n, 'p' || n || '@example.com', 'x', now(), now() FROM generate_series(1, 20000) n"
    )
    .insert()
    .await?;
    db::query!("ANALYZE users").statement().await?;

    for (what, plan, index) in [
        (
            "is the username taken",
            plan!("EXPLAIN SELECT 1 FROM users WHERE username = 'p123'"),
            "users_username_unique",
        ),
        (
            "is the email taken",
            plan!("EXPLAIN SELECT 1 FROM users WHERE email = 'p123@example.com'"),
            "users_email_unique",
        ),
        (
            "is the username taken by someone else",
            plan!("EXPLAIN SELECT 1 FROM users WHERE username = 'p123' AND id <> 1"),
            "users_username_unique",
        ),
        (
            "who logs in",
            plan!("EXPLAIN SELECT * FROM users WHERE email = 'p123@example.com' LIMIT 1"),
            "users_email_unique",
        ),
    ] {
        assert!(plan.contains(index), "{what}: expected {index}, got\n{plan}");
        assert!(!plan.contains("Seq Scan"), "{what} scans the table:\n{plan}");
    }
    let _ = app;

    Ok(())
}

#[laravel::test]
async fn the_database_refuses_a_username_or_an_email_that_is_not_lower_case(app: Application) -> laravel::Result<()> {
    mari().await?;
    let insert = |username: &'static str, email: &'static str| async move {
        db::query!(
            "INSERT INTO users (name, username, email, password, created_at, updated_at) \
             VALUES ('Someone', {username}, {email}, 'x', now(), now())"
        )
        .insert()
        .await
    };

    // The forms lower-case both, but two uniques on different casings would let one person hold two handles.
    assert!(
        insert("Kari", "kari@example.com").await.is_err(),
        "a capital in the username"
    );
    assert!(
        insert("kari", "Kari@example.com").await.is_err(),
        "a capital in the email"
    );
    assert!(
        insert("kari", "kari@example.com").await.is_ok(),
        "the same row in lower case is fine"
    );
    let _ = app;

    Ok(())
}

#[test]
fn a_profile_serialises_to_the_three_fields_and_nothing_else() {
    let profile = Profile {
        name: "Mari Eksempel",
        username: "mari",
        email: "mari@example.com",
    };

    assert_eq!(
        serde_json::to_value(profile).unwrap(),
        json!({ "name": "Mari Eksempel", "username": "mari", "email": "mari@example.com" })
    );
}

/// The id in the profile and the public image must both be point lookups, independent of the number of walkers.
#[laravel::test]
async fn gravatar_lookups_use_both_unique_indexes(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let owner = user.id;
    let png = portrait();
    db::query!(
        "INSERT INTO users (name,username,email,password,created_at,updated_at)
         SELECT 'Person ' || n,'p' || n,'p' || n || '@example.com','x',now(),now() FROM generate_series(1,5000) n"
    )
    .statement()
    .await?;
    db::query!("INSERT INTO user_gravatars (user_id,png,opted_in_at) SELECT id,{png},now() FROM users")
        .statement()
        .await?;
    db::query!("ANALYZE users").statement().await?;
    db::query!("ANALYZE user_gravatars").statement().await?;
    let id = db::query!("SELECT image_id FROM user_gravatars WHERE user_id={owner}")
        .scalar::<laravel::str::Uuid>()
        .await?
        .unwrap();
    let profile = db::query!(
        "EXPLAIN ANALYZE SELECT CASE WHEN opted_in_at IS NOT NULL THEN image_id END, opted_in_at IS NULL
                              FROM user_gravatars WHERE user_id={owner} AND png IS NOT NULL"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    let image = db::query!(
        "EXPLAIN ANALYZE SELECT g.png
          FROM user_gravatars g JOIN users u ON u.id=g.user_id
          WHERE g.image_id={id} AND g.opted_in_at IS NOT NULL AND g.png IS NOT NULL
            AND u.email_verified_at IS NOT NULL AND u.banned_at IS NULL"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    assert!(profile.contains("user_gravatars_pkey"), "{profile}");
    assert!(
        image.contains("user_gravatars_image_id_key") && !image.contains("Seq Scan"),
        "{image}"
    );
    app.get(format!("/avatars/{id}")).await.assert_ok();
    Ok(())
}
