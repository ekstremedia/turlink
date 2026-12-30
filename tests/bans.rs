//! Banning and unbanning an account (`src/http/handlers/admin/user_bans.rs`, `User::ban`): every way in, the
//! live walks, the public links, friend requests and what an administrator sees. Who reaches the two routes at
//! all is `tests/admin.rs`. Every person, address, walk and passkey here is made up.

mod support;

#[path = "support/review_mail.rs"]
mod review_mail;

use app::account_mail::SendAccountNotice;
use app::community_mail::SendReviewNotice;
use app::mail::ResetPasswordMail;
use app::models::{Action, AdminAction, User};
use app::testing::ANDROID_ORIGIN;
use laravel::db;
use laravel::mail;
use laravel::prelude::*;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use review_mail::{mail_app, submit};
use serde_json::{Value, json};
use support::Authenticator;
use support::accounts::{account, administrator};
use support::people::*;

const RP_ID: &str = "turlink.no";
const ORIGIN: &str = "https://turlink.no";
const BANNED: &str = "account.error.banned";
const UNAUTHENTICATED: &str = "api.error.unauthenticated";

/// A site with rows for its sessions, so that ending them shows, and no address to write to.
fn site_app() -> Application {
    app::testing::configure()
        .with_envs([("SESSION_DRIVER", "database"), ("CONTACT_EMAIL", "")])
        .create()
}

fn with_contact() -> Application {
    app::testing::configure()
        .with_envs([("SESSION_DRIVER", "database"), ("CONTACT_EMAIL", "kontakt@example.com")])
        .create()
}

async fn reload(id: u64) -> User {
    User::find(id)
        .await
        .expect("the account can be read")
        .expect("the account is there")
}

/// Marks the account banned and nothing else: its sessions and tokens stay, so only the guards can refuse them.
/// Written in SQL: a model update skips a column that the loaded copy already holds.
async fn set_flag(user: &User, banned: bool) -> laravel::Result<()> {
    let id = user.id;
    db::query!("UPDATE users SET banned_at = CASE WHEN {banned} THEN now() END WHERE id = {id}")
        .update()
        .await?;

    Ok(())
}

async fn log_in(app: &Application, user: &User) -> TestResponse {
    app.post("/login")
        .json(json!({ "email": user.email, "password": test_password() }))
        .await
}

/// The `name=value` of the session cookie the login set, or of the browser's own cookie.
fn cookie(response: &TestResponse, browser: bool) -> String {
    response
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter(|cookie| !cookie.starts_with("XSRF-TOKEN="))
        .find(|cookie| cookie.starts_with("turlink_browser=") == browser)
        .and_then(|cookie| cookie.split(';').next())
        .expect("the cookie")
        .to_owned()
}

/// An administrator signed in, with the door of `/admin` open.
async fn door(app: &Application, admin: &User) -> TestResponse {
    let session = log_in(app, admin).await;
    let opened = app
        .post("/admin/confirm")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await;
    opened.assert_redirect_to("/admin");

    opened
}

async fn ban(app: &Application, door: &TestResponse, id: u64, note: &str) -> TestResponse {
    app.post(format!("/admin/users/{id}/ban").as_str())
        .with_cookies_from(door)
        .from(format!("/admin/brukere/{id}").as_str())
        .json(json!({ "note": note }))
        .await
}

async fn unban(app: &Application, door: &TestResponse, id: u64) -> TestResponse {
    app.delete(format!("/admin/users/{id}/ban").as_str())
        .with_cookies_from(door)
        .from(format!("/admin/brukere/{id}").as_str())
        .await
}

async fn count(table: &'static str, user_id: u64) -> i64 {
    db::table(table)
        .filter(db::col("user_id").eq(user_id as i64))
        .count()
        .await
        .expect("the rows can be counted") as i64
}

async fn log() -> Vec<(String, Option<u64>, Vec<String>)> {
    AdminAction::query()
        .order_by(AdminAction::id.asc())
        .get()
        .await
        .expect("the log can be read")
        .into_iter()
        .map(|row| (row.action, row.user_id, row.fields.0))
        .collect()
}

fn entry(action: Action, user_id: u64) -> (String, Option<u64>, Vec<String>) {
    (action.as_str().to_owned(), Some(user_id), Vec::new())
}

// ---------------------------------------------------------------------------------------------
// Every way in
// ---------------------------------------------------------------------------------------------

/// One account with every way in already in hand.
struct Ways {
    user: User,
    device: Authenticator,
    session: String,
    browser: String,
    token: String,
    counter: u32,
}

impl Ways {
    /// Signs in on the site and in the app, and adds a passkey. The account must be open.
    async fn of(app: &Application, user: User) -> Ways {
        let session = log_in(app, &user).await;
        let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
        started.assert_ok();
        let mut device = Authenticator::new(7);
        let credential = device.create(&started.json()["publicKey"], ORIGIN, RP_ID);
        app.post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(json!({ "credential": credential }))
            .await
            .assert_status(201);
        let token = app
            .post("/api/auth/login")
            .json(json!({ "email": user.email, "password": test_password() }))
            .await
            .json()["token"]
            .as_str()
            .expect("a token")
            .to_owned();

        Ways {
            session: cookie(&session, false),
            browser: cookie(&session, true),
            user,
            device,
            token,
            counter: 0,
        }
    }

    /// Tries all of them, and says for each whether it lets the person in: the status, and the text key of a
    /// refusal. Each cookie is sent alone, so that the session and the browser's cookie are two rows.
    async fn answers(&mut self, app: &Application) -> Vec<(&'static str, u16, Value)> {
        let mut rows = Vec::new();
        let mut row = |name, response: TestResponse, key: &str| {
            let status = response.status().as_u16();
            let refusal = if status < 400 {
                Value::Null
            } else {
                response.json().pointer(key).cloned().unwrap_or(Value::Null)
            };
            rows.push((name, status, refusal));
        };

        row("web password", log_in(app, &self.user).await, "/errors/email/0");

        let started = app.post("/login/passkey/options").await;
        self.counter += 1;
        let credential = self
            .device
            .get(&started.json()["publicKey"], ORIGIN, RP_ID, self.counter);
        let answer = app
            .post("/login/passkey")
            .with_cookies_from(&started)
            .json(json!({ "credential": credential }))
            .await;
        row("web passkey", answer, "/errors/credential/0");

        let answer = app
            .post("/api/auth/login")
            .json(json!({ "email": self.user.email, "password": test_password() }))
            .await;
        row("app password", answer, "/errors/email/0");

        let started = app.post("/api/auth/passkey/options").await;
        self.counter += 1;
        let credential = self
            .device
            .get(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID, self.counter);
        let answer = app
            .post("/api/auth/passkey")
            .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential }))
            .await;
        row("app passkey", answer, "/errors/credential/0");

        for (name, cookie) in [("open session", &self.session), ("browser cookie", &self.browser)] {
            let answer = app
                .get("/account/me")
                .header("accept", "application/json")
                .header("cookie", cookie.as_str())
                .await;
            row(name, answer, "/message");
        }
        // The channel a session's browser asks for before it listens (`routes/channels.rs`).
        let answer = app
            .get("/account/updates")
            .header("accept", "application/json")
            .header("cookie", self.session.as_str())
            .await;
        row("update channel", answer, "/message");
        let answer = app.get("/api/me").token(&self.token).await;
        row("app token", answer, "/message");

        rows
    }
}

fn let_in() -> Vec<(&'static str, u16, Value)> {
    [
        ("web password", 302),
        ("web passkey", 200),
        ("app password", 200),
        ("app passkey", 200),
        ("open session", 200),
        ("browser cookie", 200),
        ("update channel", 204),
        ("app token", 200),
    ]
    .into_iter()
    .map(|(name, status)| (name, status, Value::Null))
    .collect()
}

fn refused() -> Vec<(&'static str, u16, Value)> {
    vec![
        ("web password", 422, json!(BANNED)),
        ("web passkey", 422, json!(BANNED)),
        ("app password", 422, json!(BANNED)),
        ("app passkey", 422, json!(BANNED)),
        ("open session", 401, json!(UNAUTHENTICATED)),
        ("browser cookie", 401, json!(UNAUTHENTICATED)),
        ("update channel", 401, json!(UNAUTHENTICATED)),
        ("app token", 401, json!(UNAUTHENTICATED)),
    ]
}

/// The guards' own test: the flag alone, with every session, cookie and token still stored.
#[laravel::test(app = site_app)]
async fn every_way_in_refuses_a_banned_account(app: Application) -> laravel::Result<()> {
    let user = account("ola").await?;
    let mut ways = Ways::of(&app, user.clone()).await;
    assert_eq!(ways.answers(&app).await, let_in(), "before");

    set_flag(&user, true).await?;
    assert_eq!(ways.answers(&app).await, refused(), "banned");

    // A wrong password says what it says for any account: nothing about the ban.
    for (path, key) in [("/login", "/errors/email/0"), ("/api/auth/login", "/errors/email/0")] {
        let answer = app
            .post(path)
            .json(json!({ "email": user.email, "password": "not-the-password" }))
            .await;
        assert_eq!(
            answer.json().pointer(key),
            Some(&json!("account.error.credentials")),
            "{path}"
        );
    }

    set_flag(&user, false).await?;
    let mut ways = Ways {
        device: ways.device,
        counter: ways.counter,
        ..Ways::signed_in_again(&app, user).await
    };
    assert_eq!(ways.answers(&app).await, let_in(), "after");

    Ok(())
}

impl Ways {
    /// The cookies and the token anew, for an account whose earlier ones were refused (and so forgotten).
    async fn signed_in_again(app: &Application, user: User) -> Ways {
        let session = log_in(app, &user).await;
        let token = app
            .post("/api/auth/login")
            .json(json!({ "email": user.email, "password": test_password() }))
            .await
            .json()["token"]
            .as_str()
            .expect("a token")
            .to_owned();

        Ways {
            session: cookie(&session, false),
            browser: cookie(&session, true),
            user,
            device: Authenticator::new(7),
            token,
            counter: 0,
        }
    }
}

/// A closed account gets the ban message before any hash renewal. Only a successful login renews it.
#[laravel::test(app = site_app)]
async fn a_banned_account_with_an_old_hash_is_told_it_is_closed(app: Application) -> laravel::Result<()> {
    let user = account("ola").await?;
    // `test_password()` at bcrypt cost 5; the tests hash at 4.
    let (id, old) = (user.id, support::accounts::test_hash(5));
    db::query!("UPDATE users SET password = {old} WHERE id = {id}")
        .update()
        .await?;
    set_flag(&user, true).await?;

    let answer = log_in(&app, &user).await;

    answer.assert_status(422);
    assert_eq!(answer.json()["errors"]["email"][0], BANNED);
    assert_eq!(reload(id).await.password.as_str(), old);
    set_flag(&user, false).await?;
    log_in(&app, &user).await.assert_redirect_to("/profil");
    assert!(!laravel::hash::needs_rehash(&reload(id).await.password));

    Ok(())
}

/// With `CONTACT_EMAIL` the refusal names it: in the site's sentence and beside the app's text key.
#[laravel::test(app = with_contact)]
async fn a_closed_account_is_told_where_to_write(app: Application) -> laravel::Result<()> {
    let user = account("ola").await?;
    let device = Ways::of(&app, user.clone()).await.device;
    set_flag(&user, true).await?;

    let page = app.get("/logg-inn").await;
    assert_eq!(
        page.assert_inertia().page().props["messages"][BANNED],
        "Kontoen er stengt. Kontakt oss hvis du mener det er feil: kontakt@example.com"
    );
    let answer = app
        .post("/api/auth/login")
        .json(json!({ "email": user.email, "password": test_password() }))
        .await;
    answer
        .assert_status(422)
        .assert_header("cache-control", "private, no-store");
    assert_eq!(
        answer.json(),
        json!({ "message": BANNED, "errors": { "email": [BANNED] }, "contact_email": "kontakt@example.com" })
    );

    // The app's passkey login says it under its own field.
    let started = app.post("/api/auth/passkey/options").await;
    let credential = device.get(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID, 1);
    let answer = app
        .post("/api/auth/passkey")
        .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential }))
        .await;
    answer.assert_status(422);
    assert_eq!(
        answer.json(),
        json!({ "message": BANNED, "errors": { "credential": [BANNED] }, "contact_email": "kontakt@example.com" })
    );

    Ok(())
}

#[laravel::test(app = site_app)]
async fn without_an_address_a_closed_account_is_only_told_that_it_is_closed(app: Application) -> laravel::Result<()> {
    let user = account("ola").await?;
    set_flag(&user, true).await?;

    let page = app.get("/en/logg-inn").await;
    assert_eq!(
        page.assert_inertia().page().props["messages"][BANNED],
        "The account is closed."
    );
    let answer = app
        .post("/api/auth/login")
        .json(json!({ "email": user.email, "password": test_password() }))
        .await;
    answer.assert_status(422);
    assert_eq!(
        answer.json(),
        json!({ "message": BANNED, "errors": { "email": [BANNED] } })
    );

    Ok(())
}

/// The reset by email (`tests/password_resets.rs`): a closed account is sent nothing, and a link sent before the
/// ban changes nothing. Whoever holds that link is told why, and where to write.
#[laravel::test(app = with_contact)]
async fn a_closed_account_gets_no_reset_link_and_an_earlier_one_changes_nothing(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    let mut user = account("ola").await?;
    app.freeze_time();
    app.post("/forgot-password")
        .form([("email", user.email.as_str())])
        .await
        .assert_redirect_to("/glemt-passord");
    let url = mail.queued::<ResetPasswordMail>()[0].mailable().url.clone();
    let (_, rest) = url.split_once("/nytt-passord/").expect("a reset link");
    let token = rest.split_once('?').expect("a query").0.to_owned();
    let password = reload(user.id).await.password.as_str().to_owned();
    user.ban(None).await?;

    let told = app
        .post("/reset-password")
        .form([
            ("token", token.as_str()),
            ("email", user.email.as_str()),
            ("password", "battery-staple"),
        ])
        .follow_redirects()
        .await;
    let props = told.assert_inertia().page().props.clone();
    assert_eq!(props["errors"]["email"], BANNED);
    assert_eq!(reload(user.id).await.password.as_str(), password);
    told.assert_guest();
    // The link's path, after `APP_URL`'s scheme and host.
    let path = url.splitn(4, '/').nth(3).expect("a path");
    let page = app.get(format!("/{path}")).await;
    let message = page.assert_inertia().page().props["messages"][BANNED].clone();
    assert!(
        message
            .as_str()
            .is_some_and(|text| text.ends_with("kontakt@example.com")),
        "{message}"
    );

    // Past the framework's own minute between two links, so that only the ban keeps a second one back.
    app.travel(2.minutes());
    app.post("/forgot-password")
        .form([("email", user.email.as_str())])
        .await
        .assert_redirect_to("/glemt-passord");
    mail.assert_queued_times::<ResetPasswordMail>(1);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = site_app)]
async fn a_ban_ends_every_sign_in_and_unbanning_opens_the_account(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;
    let user = account("ola").await?;
    let ways = Ways::of(&app, user.clone()).await;
    let url = format!("/admin/brukere/{}", user.id);

    let response = ban(&app, &door, user.id, "Spam.\nTwice.").await;

    response.assert_redirect_to(url.as_str());
    let page = app.get(url.as_str()).with_cookies_from(&response).await;
    page.assert_ok().assert_see("admin.notice.banned");
    let props = page.assert_inertia().page().props.clone();
    assert_eq!(props["account"]["status"], "banned");
    assert_eq!(props["ban_note"], "Spam.\nTwice.");
    let banned = reload(user.id).await;
    assert!(banned.is_banned());
    assert_eq!(count("browser_sign_ins", user.id).await, 0);
    assert_eq!(
        (count("sessions", user.id).await, count("api_tokens", user.id).await),
        (0, 0)
    );
    // The plain 401, never `account_deleted`: what the phone has not sent yet stays on it.
    let answer = app.get("/api/me").token(&ways.token).await;
    answer.assert_status(401);
    assert_eq!(answer.json()["message"], UNAUTHENTICATED);
    assert_eq!(log().await, [entry(Action::Ban, user.id)]);

    let response = unban(&app, &door, user.id).await;

    response.assert_redirect_to(url.as_str());
    app.get(url.as_str())
        .with_cookies_from(&response)
        .await
        .assert_see("admin.notice.unbanned")
        .assert_dont_see("Spam.");
    let open = reload(user.id).await;
    assert_eq!((open.banned_at, open.ban_note), (None, None));
    assert_eq!(
        log().await,
        [entry(Action::Ban, user.id), entry(Action::Unban, user.id)]
    );
    // The ended sign-ins stay ended; the person signs in again.
    app.get("/api/me").token(&ways.token).await.assert_status(401);
    log_in(&app, &user).await.assert_redirect_to("/profil");

    // Unbanning an open account changes nothing and ends nobody's sign-in.
    unban(&app, &door, user.id).await.assert_redirect_to(url.as_str());
    assert_eq!(log().await.len(), 2);
    assert_eq!(count("sessions", user.id).await, 1);

    Ok(())
}

/// Both actions end sign-ins, which a ban has done already. Neither may open the account on the way.
#[laravel::test(app = site_app)]
async fn a_new_password_and_signing_out_everywhere_leave_a_banned_account_banned(
    app: Application,
) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;
    let user = account("ola").await?;
    ban(&app, &door, user.id, "Kept.").await;
    let banned = reload(user.id).await;

    let response = app
        .post(format!("/admin/users/{}/password", user.id).as_str())
        .with_cookies_from(&door)
        .json(json!({}))
        .await;
    response.assert_ok();
    let password = response.json()["password"].as_str().expect("a password").to_owned();
    app.delete(format!("/admin/users/{}/sessions", user.id).as_str())
        .with_cookies_from(&door)
        .from(format!("/admin/brukere/{}", user.id).as_str())
        .await
        .assert_redirect_to(format!("/admin/brukere/{}", user.id).as_str());

    let now = reload(user.id).await;
    assert_ne!(now.password.as_str(), banned.password.as_str());
    assert_eq!((now.banned_at, now.ban_note), (banned.banned_at, banned.ban_note));
    // The new password is the right one, and is told that the account is closed.
    let answer = app
        .post("/api/auth/login")
        .json(json!({ "email": user.email, "password": password }))
        .await;
    answer.assert_status(422);
    assert_eq!(answer.json()["errors"]["email"][0], BANNED);
    assert_eq!(
        (count("sessions", user.id).await, count("api_tokens", user.id).await),
        (0, 0)
    );

    Ok(())
}

/// What was saved while the ban was committing must not come alive with the unban.
#[laravel::test(app = site_app)]
async fn unbanning_ends_a_sign_in_that_slipped_past_the_ban(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;
    let user = account("ola").await?;
    // A session, a browser's sign-in and a token as a request that was already inside would leave them.
    let ways = Ways::signed_in_again(&app, user.clone()).await;
    set_flag(&user, true).await?;

    unban(&app, &door, user.id).await;

    app.get("/api/me").token(&ways.token).await.assert_status(401);
    for cookie in [&ways.session, &ways.browser] {
        app.get("/account/me")
            .header("accept", "application/json")
            .header("cookie", cookie.as_str())
            .await
            .assert_status(401);
    }

    Ok(())
}

/// A sign-in saved by a request that was inside when the ban committed is still there when the account is
/// deleted. Its device must not be told `account_deleted`, which makes a browser erase its unsent walks.
#[laravel::test(app = site_app)]
async fn deleting_a_banned_account_tells_no_device_that_it_is_gone(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;
    let user = account("ola").await?;
    // A session, a browser's sign-in and a token, with the account banned around them.
    let ways = Ways::signed_in_again(&app, user.clone()).await;
    set_flag(&user, true).await?;

    app.delete(format!("/admin/users/{}", user.id).as_str())
        .with_cookies_from(&door)
        .form([("username", "ola")])
        .await
        .assert_redirect_to("/admin/brukere");

    assert!(User::find(user.id).await?.is_none());
    let token = app.get("/api/me").token(&ways.token).await;
    token.assert_status(401);
    assert_eq!(token.json()["message"], UNAUTHENTICATED);
    for cookie in [&ways.session, &ways.browser] {
        let answer = app
            .get("/account/me")
            .header("accept", "application/json")
            .header("cookie", cookie.as_str())
            .await;
        answer.assert_status(401);
        assert_eq!(answer.json()["message"], UNAUTHENTICATED);
    }

    Ok(())
}

/// A test has one connection and one uncommitted transaction, so the two requests here never hold two database
/// transactions at once: this covers a ban repeated by a second administrator, not concurrency. That the row
/// lock serialises two connections was checked by hand against a real database, not by this suite.
#[laravel::test(app = site_app)]
async fn two_administrators_banning_at_once_make_one_ban(app: Application) -> laravel::Result<()> {
    let (mari, kari) = (administrator("mari").await?, administrator("kari").await?);
    let (first, second) = (door(&app, &mari).await, door(&app, &kari).await);
    let user = account("ola").await?;

    let (one, other) = tokio::join!(
        ban(&app, &first, user.id, "first"),
        ban(&app, &second, user.id, "second")
    );

    one.assert_redirect();
    other.assert_redirect();
    assert_eq!(log().await, [entry(Action::Ban, user.id)]);
    let note = reload(user.id).await.ban_note.expect("a note");

    // The one that comes later is told so, and the first note stands.
    let url = format!("/admin/brukere/{}", user.id);
    let again = ban(&app, &second, user.id, "third").await;
    app.get(url.as_str())
        .with_cookies_from(&again)
        .await
        .assert_see("admin.notice.already_banned");
    assert_eq!(reload(user.id).await.ban_note, Some(note));
    assert_eq!(log().await.len(), 1);

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_ban_is_refused_for_a_protected_account_an_unknown_one_and_a_bad_note(
    app: Application,
) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let other = administrator("kari").await?;
    let door = door(&app, &admin).await;
    let user = account("ola").await?;

    ban(&app, &door, admin.id, "").await.assert_status(403);
    ban(&app, &door, other.id, "").await.assert_status(403);
    unban(&app, &door, other.id).await.assert_status(403);
    ban(&app, &door, 999_999, "").await.assert_status(404);
    for (note, key) in [
        ("x".repeat(501), "admin.user.ban_note_long"),
        ("a\0b".to_owned(), "admin.user.ban_note_chars"),
    ] {
        app.post(format!("/admin/users/{}/ban", user.id).as_str())
            .with_cookies_from(&door)
            .header("accept", "application/json")
            .json(json!({ "note": note }))
            .await
            .assert_invalid_messages(&[("note", key)]);
    }
    assert!(!reload(user.id).await.is_banned());
    assert!(log().await.is_empty());

    // The note is optional.
    ban(&app, &door, user.id, "").await.assert_redirect();
    let banned = reload(user.id).await;
    assert_eq!((banned.is_banned(), banned.ban_note), (true, None));

    Ok(())
}

/// The panel changes no administrator, so a banned account must not become one.
#[laravel::test(app = site_app)]
async fn a_banned_account_cannot_be_made_an_administrator(app: Application) -> laravel::Result<()> {
    let user = account("ola").await?;
    set_flag(&user, true).await?;

    app.command("admin:grant ola")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("`ola` is banned.");

    assert!(!reload(user.id).await.is_admin);

    Ok(())
}

/// A ban can commit between the command's lookup and its change. A test has one connection, so `users` becomes a
/// view whose `banned_at` is empty at the first read and set at the next, which is what that gap looks like from
/// the command (as in `tests/api_passkeys.rs`).
#[laravel::test(app = site_app)]
async fn a_ban_committed_during_a_grant_refuses_the_grant(app: Application) -> laravel::Result<()> {
    let user = account("ola").await?;
    db::query!(
        "DO $$ BEGIN
             CREATE SEQUENCE reads;
             ALTER TABLE users RENAME TO accounts_behind;
             EXECUTE (SELECT format('CREATE VIEW users AS SELECT %s FROM accounts_behind', string_agg(
                 CASE WHEN column_name = 'banned_at'
                      THEN '(CASE WHEN nextval(''reads'') > 1 THEN now() END)::' || data_type || ' AS banned_at'
                      ELSE quote_ident(column_name) END, ', ' ORDER BY ordinal_position))
               FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'accounts_behind');
         END $$"
    )
    .statement()
    .await?;

    app.command("admin:grant ola")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("`ola` is banned.");

    assert!(!reload(user.id).await.is_admin);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Walks, live sharing and public links
// ---------------------------------------------------------------------------------------------

/// Starts a walk with a recorder's secret, and answers its id and the proof that choosing an audience takes.
async fn recorder(site: &Site<'_>, owner: &Person) -> (String, Value) {
    let uuid = laravel::str::uuid().to_string();
    let secret = laravel::str::random(43);
    let started = site
        .put(
            owner,
            &format!("/trips/{uuid}?revision=1"),
            json!({ "started_at_ms": T0, "live_secret": secret }),
        )
        .await
        .json();
    let state = site.get(owner, &format!("/trips/{uuid}/live")).await.json();
    let proof = json!({
        "live_secret": secret, "generation": started["generation"], "revision": started["revision"],
        "next_seq": 0, "epoch": 0, "version": state["version"], "share_from_start": true
    });

    (uuid, proof)
}

/// What `reader`'s map and lists show of others' trips: the list, the lines and the heat.
async fn friends_map(site: &Site<'_>, reader: &Person) -> [Value; 3] {
    const VIEW: &str = "bbox=9.9,59.9,10.1,60.1&friends=1";
    let mut answers = [Value::Null, Value::Null, Value::Null];
    for (answer, path) in answers.iter_mut().zip([
        "/trips/shared".to_owned(),
        format!("/trips/lines?{VIEW}"),
        format!("/trips/heat?{VIEW}&z=14"),
    ]) {
        let response = site.get(reader, &path).await;
        response.assert_ok();
        *answer = response.json();
        // When it was answered, which is all that may differ between two readings.
        let fields = answer.as_object_mut().expect("an object");
        fields.remove("server_time");
        fields.remove("seen_through");
    }

    answers
}

#[laravel::test(app = site_app)]
async fn an_upload_waits_for_the_ban_to_be_lifted(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;
    let site = Site::on(&app, Mount::Api);
    let walker = site.person("walker").await?;
    let uuid = site.running_walk(&walker, 3).await;
    let points = format!("/trips/{uuid}/points");

    ban(&app, &door, walker.id(), "").await;

    let answer = site.post(&walker, &points, json!({ "points": walk(3, 3) })).await;
    answer.assert_status(401);
    assert_eq!(answer.json()["message"], UNAUTHENTICATED);

    unban(&app, &door, walker.id()).await;
    let token = app
        .post("/api/auth/login")
        .json(json!({ "email": walker.user.email, "password": test_password() }))
        .await
        .json()["token"]
        .as_str()
        .expect("a token")
        .to_owned();
    app.post(Mount::Api.path(&points))
        .token(&token)
        .json(json!({ "points": walk(3, 3) }))
        .await
        .assert_ok();
    assert_eq!(
        db::query!("SELECT count(*) FROM trip_points").scalar::<i64>().await?,
        Some(6)
    );

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_ban_stops_live_sharing_and_closes_public_links(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let friend = site.person("friend").await?;
    let pair = site.befriend(&owner, &friend).await;

    // A finished walk, shared with friends and by a link and a view code.
    let finished = site.ended_walk(&owner, POINTS).await;
    let shares = format!("/trips/{finished}/shares");
    site.post(&owner, &shares, json!({ "kind": "all_friends" }))
        .await
        .assert_status(201);
    let link = site
        .post(&owner, &shares, json!({ "kind": "link", "gpx": true }))
        .await
        .json();
    let link = link["shares"]
        .as_array()
        .expect("the shares")
        .iter()
        .find_map(|share| share["code"].as_str())
        .expect("a code")
        .to_owned();
    let view = site
        .post(&owner, &format!("/trips/{finished}/view"), json!({}))
        .await
        .json()["code"]
        .as_str()
        .expect("a code")
        .to_owned();

    // And a walk being recorded, followed live.
    let (running, proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{running}");
    let mut choice = proof.clone();
    choice["friends"] = json!([pair]);
    choice["mode"] = json!("selected");
    let grant = site.put(&owner, &format!("{path}/live"), choice).await.json();
    let mut public_choice = proof.clone();
    public_choice["version"] = grant["version"].clone();
    public_choice["epoch"] = grant["epoch"].clone();
    public_choice["public_mask"] = json!(15);
    public_choice["confirmation"] = json!(laravel::str::uuid());
    let published = site
        .put(&owner, &format!("{path}/live/public"), public_choice)
        .await
        .json();
    let code = published["public_code"].as_str().unwrap();
    let short = published["public_short_code"].as_str().unwrap();
    app.get("/api/public-walk").token(code).await.assert_ok();
    app.get("/api/public-walk").token(short).await.assert_ok();
    site.post(
        &owner,
        &format!("{path}/points"),
        json!({ "points": walk(0, 3), "live_secret": proof["live_secret"], "live_revision": proof["revision"],
                "live_epoch": 2 }),
    )
    .await
    .assert_ok();
    let followed = format!("/live/{running}");
    site.get(&friend, &followed).await.assert_ok();

    let public = [
        format!("/t/{link}"),
        format!("/api/shared/{link}"),
        format!("/api/shared/{link}/gpx"),
        format!("/api/shared/{link}/status"),
        format!("/t/{view}"),
        format!("/api/shared/{view}"),
    ];
    for path in &public {
        app.get(path.as_str()).await.assert_successful();
    }
    let drawn = friends_map(&site, &friend).await;
    assert_eq!(drawn[0]["trips"][0]["uuid"], finished.as_str(), "shared");
    assert_eq!(
        drawn[1]["features"][0]["properties"]["uuid"],
        finished.as_str(),
        "lines"
    );
    assert_ne!(drawn[2]["cells"]["n"], json!([]), "heat");

    ban(&app, &door, owner.id(), "").await.assert_redirect();

    // Live: the viewer loses the walk, the grant is gone and the source moved on to a new epoch.
    site.get(&friend, &followed).await.assert_status(404);
    app.get("/api/public-walk").token(code).await.assert_status(404);
    app.get("/api/public-walk").token(short).await.assert_status(404);
    app.assert_database_count("live_grants", 0).await;
    app.assert_database_count("live_chunks", 0).await;
    assert_eq!(
        db::query!(
            "SELECT epoch FROM live_sources WHERE position IS NULL AND grant_until IS NULL
                    AND public_digest IS NULL AND public_short_digest IS NULL AND public_nonce IS NULL"
        )
        .scalar::<i64>()
        .await?,
        Some(3)
    );
    // Public links: the answer of a code that never was.
    let never = "Z".repeat(22);
    for path in &public {
        let answer = app.get(path.as_str()).await;
        answer.assert_status(404);
        let unknown = app
            .get(path.replace(&link, &never).replace(&view, &never).as_str())
            .await;
        assert_eq!(answer.text(), unknown.text(), "{path}");
    }
    // Friends see no sign of it: the person, the friendship and the finished walk are there.
    let friends = site.get(&friend, "/friends").await;
    friends.assert_ok().assert_see("walker");
    assert_eq!(friends.json()["friendships"][0]["state"], "accepted");
    site.get(&friend, &format!("/trips/{finished}")).await.assert_ok();
    assert_eq!(friends_map(&site, &friend).await, drawn);

    unban(&app, &door, owner.id()).await.assert_redirect();

    for path in &public {
        app.get(path.as_str()).await.assert_successful();
    }
    // Live sharing does not come back by itself.
    site.get(&friend, &followed).await.assert_status(404);

    Ok(())
}

#[laravel::test(app = site_app)]
async fn a_ban_stops_a_walk_the_app_shares(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?;
    let friend = site.person("friend").await?;
    let pair = site.befriend(&owner, &friend).await;
    let (running, mut choice) = recorder(&site, &owner).await;
    choice["friends"] = json!([pair]);
    choice["mode"] = json!("selected");
    site.put(&owner, &format!("/trips/{running}/live"), choice)
        .await
        .assert_ok();
    let followed = format!("/live/{running}");
    site.get(&friend, &followed).await.assert_ok();

    ban(&app, &door, owner.id(), "").await;
    site.get(&friend, &followed).await.assert_status(404);
    unban(&app, &door, owner.id()).await.assert_redirect();
    site.get(&friend, &followed).await.assert_status(404);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Friend requests
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = site_app)]
async fn a_request_to_a_banned_account_is_refused_like_an_unknown_name(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let asker = site.person("asker").await?;
    let waiting = site.person("waiting").await?;
    let banned = site.person("banned").await?;
    // Asked before the ban, one each way.
    site.post(&banned, "/friends", json!({ "username": asker.username() }))
        .await
        .assert_status(201);
    site.post(&waiting, "/friends", json!({ "username": banned.username() }))
        .await
        .assert_status(201);
    set_flag(&banned.user, true).await?;

    // Waiting requests stay as they were.
    app.assert_database_count("friendships", 2).await;

    let stranger = site.person("stranger").await?;
    let ask = |name: &'static str| site.post(&stranger, "/friends", json!({ "username": name }));
    let to_banned = ask("banned").await;
    let to_unknown = ask("nobody_here").await;
    to_banned.assert_status(422);
    assert_eq!(
        (to_banned.status(), to_banned.text()),
        (to_unknown.status(), to_unknown.text())
    );
    // And it counts the same: twenty an hour, whichever of the two the names were.
    for _ in 2..20 {
        ask("banned").await.assert_status(422);
    }
    ask("nobody_here").await.assert_status(429);
    app.assert_database_count("friendships", 2).await;

    // Unbanned, the account takes requests again.
    set_flag(&banned.user, false).await?;
    let later = site.person("later").await?;
    site.post(&later, "/friends", json!({ "username": banned.username() }))
        .await
        .assert_status(201);

    Ok(())
}

/// A request that was waiting when the ban came behaves as before: answering it gives no sign of the ban.
#[laravel::test(app = site_app)]
async fn a_waiting_request_from_a_banned_account_can_still_be_answered(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let banned = site.person("banned").await?;
    let accepts = site.person("accepts").await?;
    let asks_back = site.person("asks_back").await?;
    for peer in [&accepts, &asks_back] {
        site.post(&banned, "/friends", json!({ "username": peer.username() }))
            .await
            .assert_status(201);
    }
    set_flag(&banned.user, true).await?;

    let waiting = site.get(&accepts, "/friends").await.json();
    let id = waiting["friendships"][0]["id"].as_i64().expect("an id");
    let accepted = site.post(&accepts, &format!("/friends/{id}/accept"), json!({})).await;
    accepted.assert_ok();
    assert_eq!(accepted.json()["friendship"]["state"], "accepted");
    let crossed = site
        .post(&asks_back, "/friends", json!({ "username": banned.username() }))
        .await;
    crossed.assert_status(201);
    assert_eq!(crossed.json()["friendship"]["state"], "accepted");

    Ok(())
}

/// The request that also offers the walk live refuses a banned name as it refuses an unknown one.
#[laravel::test(app = site_app)]
async fn a_live_offer_to_a_banned_account_is_refused_like_an_unknown_name(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let banned = site.person("banned").await?;
    set_flag(&banned.user, true).await?;
    let (uuid, proof) = recorder(&site, &owner).await;
    let path = format!("/trips/{uuid}/live/requests");

    let mut answers = Vec::new();
    for name in ["banned", "nobody_here"] {
        let mut ask = proof.clone();
        ask["username"] = json!(name);
        ask["operation"] = json!(laravel::str::uuid());
        let answer = site.post(&owner, &path, ask).await;
        answer.assert_status(422);
        answers.push(answer.text());
    }

    assert_eq!(answers[0], answers[1]);
    assert!(answers[0].contains("api.error.friend_unavailable"));
    app.assert_database_count("friendships", 0).await;
    app.assert_database_count("live_grants", 0).await;

    Ok(())
}

#[laravel::test(app=mail_app)]
async fn bans_suppress_queued_welcomes_and_requests_from_either_side(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let queue = laravel::queue::fake();
    let site = Site::on(&app, Mount::Api);
    let sender = site.person("sender").await?;
    let recipient = site.person("recipient").await?;
    app.post("/api/auth/register")
        .json(json!({"username":"walker","name":"New Walker",
        "email":"walker@example.com","password":test_password()}))
        .await
        .assert_status(201);
    let mut walker = User::first_where(User::username.eq("walker")).await?.unwrap();
    site.post(&sender, "/friends", json!({"username":"walker"}))
        .await
        .assert_status(201);
    app.post("/account/friends")
        .acting_as(&walker)
        .json(json!({"username":recipient.username()}))
        .await
        .assert_status(201);
    queue.assert_pushed_times::<SendAccountNotice>(3);
    walker.ban(None).await?;
    for pushed in queue.pushed::<SendAccountNotice>() {
        app.job(pushed.job().clone()).await.assert_succeeded();
    }
    mail.assert_nothing_sent();
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn banning_the_author_suppresses_both_queued_receipt_and_admin_preview(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let queue = laravel::queue::fake();
    let site = Site::on(&app, Mount::Account);
    let mut owner = site.person("owner").await?;
    administrator("reviewer").await?;
    submit(&site, &owner, "West ridge").await?;
    queue.assert_pushed_times::<SendReviewNotice>(2);
    owner.user.ban(None).await?;
    for pushed in queue.pushed::<SendReviewNotice>() {
        app.job(pushed.job().clone()).await.assert_succeeded();
    }
    mail.assert_nothing_sent();
    Ok(())
}

#[laravel::test]
async fn a_banned_accounts_gravatar_cannot_be_read_by_its_old_address(app: Application) -> laravel::Result<()> {
    let http = laravel::http::client::fake().prevent_stray_requests();
    let user = account("walker").await?;
    let id = user.id;
    let key = db::query!(
        "INSERT INTO user_gravatars (user_id,png,opted_in_at) VALUES ({id},'image',now()) RETURNING image_id::text"
    )
    .scalar::<String>()
    .await?
    .unwrap();
    let url = format!("/avatars/{key}");
    app.get(&url).await.assert_ok();
    set_flag(&user, true).await?;
    app.get(&url).await.assert_status(404);
    // An empty cache must not trigger a third-party lookup for a banned account either.
    db::query!("UPDATE user_gravatars SET png=NULL WHERE user_id={id}")
        .statement()
        .await?;
    app.get(&url).await.assert_status(404);
    http.assert_sent_count(0);
    Ok(())
}

/// A ban between seeing the local shortcut and pressing it must still win.
#[laravel::test(app = local_login_site)]
async fn local_sign_in_refuses_a_banned_owner(app: Application) -> laravel::Result<()> {
    let user = account("ola").await?;
    set_flag(&user, true).await?;
    app.get("/logg-inn")
        .with_ip([127, 0, 0, 1])
        .header("host", "localhost:8150")
        .await
        .assert_dont_see("localLogin");
    for path in ["/login/local", "/login/local-panel"] {
        app.post(path)
            .with_ip([127, 0, 0, 1])
            .header("host", "localhost:8150")
            .header("origin", "http://localhost:8150")
            .await
            .assert_status(404)
            .assert_guest();
    }
    Ok(())
}

fn local_login_site() -> Application {
    app::testing::configure()
        .with_envs([("DEV_LOGIN_USER", "ola")])
        .with_config(|config, _| {
            config.section_mut::<app::config::developer::Developer>().environment = "local".into();
            config.app.url = "http://localhost:8150".into();
        })
        .create()
}

#[laravel::test(app = site_app)]
async fn banning_the_recorder_closes_a_password_link_even_for_an_unlocked_tab(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?;
    let (uuid, mut proof) = recorder(&site, &owner).await;
    let password = laravel::str::random(18);
    proof["public_mask"] = json!(3);
    proof["confirmation"] = json!(laravel::str::uuid());
    proof["password"] = json!(password);
    let state = site
        .put(&owner, &format!("/trips/{uuid}/live/public/protected"), proof)
        .await
        .json();
    let code = state["public_short_code"].as_str().unwrap();
    let unlock = || {
        app.post("/api/public-walk/unlock")
            .token(code)
            .json(json!({"password": password}))
    };
    let granted = unlock().await.json();
    let read = || {
        app.get("/api/public-walk")
            .token(code)
            .header("X-Live-Access", granted["access_token"].as_str().unwrap())
    };
    read().await.assert_ok();
    ban(&app, &door, owner.id(), "").await.assert_redirect();
    read().await.assert_status(404);
    unlock().await.assert_status(404);
    assert_eq!(
        db::query!("SELECT count(*) FROM live_sources WHERE public_password_hash IS NOT NULL")
            .scalar::<i64>()
            .await?,
        Some(0)
    );
    unban(&app, &door, owner.id()).await.assert_redirect();
    read().await.assert_status(404);
    Ok(())
}
