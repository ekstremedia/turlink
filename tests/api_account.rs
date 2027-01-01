//! The account over JSON: what the site's account pages do, for the app under `/api` (a bearer token) and for
//! the web map under `/account` (the site's session) (`docs/app-api.md`, "The account"; the handlers are
//! `src/http/handlers/api/{me,registrations,passkeys}.rs`, the input is the site's own
//! `handlers::profile::UpdateProfile`).
//!
//! A route that exists on both mounts is **one table of cases run against both** (`Mount`); the ones that
//! are the app's only (register, delete, rename a passkey) run against `/api`, and a test says that the
//! other mount has no such route. Every person, token and credential is made up.

#[path = "support/later_read.rs"]
mod later_read;
mod support;

use app::models::{ApiToken, DeletedCredential, Passkey, User};
use app::testing::ANDROID_ORIGIN;
use laravel::db;
use laravel::model::create;
use laravel::testing::prelude::*;
use laravel::testing::{TestRequest, TestResponse};
use later_read::change_after_the_first_read;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use support::accounts::{app_with_database_sessions, kari, mari, test_password};
use support::people::Mount;
use support::{Authenticator, rival};

const RP_ID: &str = "turlink.no";
const UNAUTHENTICATED: &str = "api.error.unauthenticated";
const DELETED: &str = "api.error.account_deleted";
const OUT_OF_RANGE: &str = "api.error.out_of_range";

// ---------------------------------------------------------------------------------------------
// People, mounts and credentials
// ---------------------------------------------------------------------------------------------

/// What a device holds to prove who it is on a mount.
enum Credential {
    Token(String),
    Session(Box<TestResponse>),
}

impl Credential {
    /// `request` as this device makes it, saying that it wants JSON as the web map's `fetch` does.
    fn on(&self, request: TestRequest) -> TestRequest {
        let request = request.header("accept", "application/json");

        match self {
            Credential::Token(token) => request.token(token),
            Credential::Session(login) => request.with_cookies_from(login),
        }
    }
}

/// Logs `email` in the way `mount` does: the app's password login (a token) or the site's form (a session).
async fn sign_in(app: &Application, mount: Mount, email: &str) -> Credential {
    match mount {
        Mount::Api => Credential::Token(token_of(&api_login(app, email).await)),
        Mount::Account => {
            let login = app
                .post("/login")
                .form([("email", email), ("password", test_password())])
                .await;
            login.assert_redirect_to("/profil");

            Credential::Session(Box::new(login))
        }
    }
}

async fn api_login(app: &Application, email: &str) -> TestResponse {
    let response = app
        .post("/api/auth/login")
        .json(json!({ "email": email, "password": test_password(), "device": "Pixel 9" }))
        .await;
    response.assert_ok();

    response
}

fn token_of(response: &TestResponse) -> String {
    response.json()["token"]
        .as_str()
        .expect("the answer holds a token")
        .to_owned()
}

async fn get(app: &Application, mount: Mount, who: &Credential, route: &str) -> TestResponse {
    who.on(app.get(mount.path(route))).await
}

async fn patch(app: &Application, mount: Mount, who: &Credential, route: &str, body: Value) -> TestResponse {
    who.on(app.patch(mount.path(route))).json(body).await
}

async fn reload(user: &User) -> User {
    User::find(user.id)
        .await
        .expect("the account can be read")
        .expect("the account is there")
}

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `private, no-store`: no cache between the client and the server may keep the answer.
fn assert_private(response: &TestResponse) {
    response.assert_header_contains("cache-control", "private");
    response.assert_header_contains("cache-control", "no-store");
}

/// What `/api` never does: set a cookie.
fn stateless(response: &TestResponse) {
    response.assert_header_missing("set-cookie");
}

/// The 422 of one refused field: its key as `message`, and as the field's only error.
fn assert_refused(response: &TestResponse, field: &str, key: &str) {
    response.assert_status(422);
    // A refusal is no cache's to keep either: it can carry back what the account just typed.
    assert_private(response);
    assert_eq!(
        response.json(),
        json!({ "message": key, "errors": { field: [key] } }),
        "{}",
        response.text()
    );
}

/// `2026-12-18T10:15:00.123Z`: UTC, milliseconds and a `Z`, as every server-stamped time is.
fn is_server_time(text: &str) -> bool {
    let shape = b"dddd-dd-ddTdd:dd:dd.dddZ";

    text.len() == shape.len()
        && text.bytes().zip(shape).all(|(byte, shape)| match shape {
            b'd' => byte.is_ascii_digit(),
            other => byte == *other,
        })
}

fn defaults() -> Value {
    json!({ "share_hide_ends_m": 200, "share_gpx": false, "share_link_days": 30, "accept_friend_requests": true })
}

fn app_user(user: &User) -> Value {
    json!({ "id": user.id, "name": user.name, "username": user.username, "email": user.email })
}

// ---------------------------------------------------------------------------------------------
// GET me: the user, the settings and the badges (both mounts)
// ---------------------------------------------------------------------------------------------

async fn me_answers_the_user_the_settings_and_the_badges(app: Application, mount: Mount) -> laravel::Result<()> {
    let mari = mari().await?;
    kari().await?;
    let who = sign_in(&app, mount, "mari@example.com").await;

    let me = get(&app, mount, &who, "/me").await;

    me.assert_ok();
    assert_private(&me);
    let body = me.json();
    assert_eq!(body["user"], app_user(&mari));
    assert_eq!(body["settings"], defaults());
    // No friend request and no shared trip yet: both counts are there, at zero.
    assert_eq!(body["badges"], json!({ "friend_requests": 0, "shared_trips": 0 }));
    assert!(is_server_time(body["server_time"].as_str().expect("a time")), "{body}");
    assert_eq!(body.as_object().expect("an object").len(), 4, "{body}");

    Ok(())
}

#[laravel::test]
async fn api_me_answers_the_user_the_settings_and_the_badges(app: Application) -> laravel::Result<()> {
    me_answers_the_user_the_settings_and_the_badges(app, Mount::Api).await
}

#[laravel::test]
async fn account_me_answers_the_user_the_settings_and_the_badges(app: Application) -> laravel::Result<()> {
    me_answers_the_user_the_settings_and_the_badges(app, Mount::Account).await
}

#[laravel::test]
async fn only_the_administrators_own_web_session_gets_the_panel_hint(app: Application) -> laravel::Result<()> {
    let admin = support::accounts::administrator("moderator").await?;
    for mount in [Mount::Api, Mount::Account] {
        let who = sign_in(&app, mount, &admin.email).await;
        let response = get(&app, mount, &who, "/me").await;
        response.assert_ok();
        assert_private(&response);
        let body = response.json();
        assert_eq!(body["user"], app_user(&admin));
        match mount {
            Mount::Account => {
                assert_eq!(body["admin"], true);
                assert_eq!(body["badges"]["pending_reviews"], 0);
            }
            Mount::Api => {
                assert!(body.get("admin").is_none());
                assert!(body["badges"].get("pending_reviews").is_none());
            }
        }
    }
    Ok(())
}

#[laravel::test]
async fn body_measurements_are_optional_private_and_independently_cleared(app: Application) -> laravel::Result<()> {
    let owner = mari().await?;
    kari().await?;
    for mount in [Mount::Api, Mount::Account] {
        let who = sign_in(&app, mount, "mari@example.com").await;
        let before = get(&app, mount, &who, "/me").await.json();
        for field in ["height_cm", "weight_kg"] {
            assert!(before["settings"].get(field).is_none());
        }

        let set = patch(
            &app,
            mount,
            &who,
            "/me",
            json!({ "settings": { "weight_kg": 75.3, "height_cm": 180 } }),
        )
        .await;
        set.assert_ok();
        let saved = get(&app, mount, &who, "/me").await.json();
        assert_eq!(saved["settings"]["weight_kg"], 75.3);
        assert_eq!(saved["settings"]["height_cm"], 180);
        assert_eq!(saved["user"], before["user"]);
        let other = sign_in(&app, mount, "kari@example.com").await;
        assert_eq!(
            get(&app, mount, &other, "/me").await.json()["settings"],
            before["settings"]
        );
        let model = json!(reload(&owner).await);
        assert!(model.get("weight_kg").is_none());
        assert!(model.get("height_cm").is_none());

        let clear = patch(&app, mount, &who, "/me", json!({ "settings": { "weight_kg": null } })).await;
        clear.assert_ok();
        assert!(clear.json()["settings"].get("weight_kg").is_none());
        assert_eq!(clear.json()["settings"]["height_cm"], 180);
        let clear = patch(&app, mount, &who, "/me", json!({ "settings": { "height_cm": null } })).await;
        clear.assert_ok();
        assert_eq!(clear.json()["settings"], before["settings"]);
    }
    Ok(())
}

#[laravel::test]
async fn body_measurements_refuse_invalid_edits_together(app: Application) -> laravel::Result<()> {
    mari().await?;
    for mount in [Mount::Api, Mount::Account] {
        let who = sign_in(&app, mount, "mari@example.com").await;
        for (kg, cm) in [(10, 50), (500, 280)] {
            let set = patch(
                &app,
                mount,
                &who,
                "/me",
                json!({ "settings": { "weight_kg": kg, "height_cm": cm } }),
            )
            .await;
            set.assert_ok();
            assert_eq!(set.json()["settings"]["height_cm"], cm);
            assert_eq!(set.json()["settings"]["weight_kg"].as_f64(), Some(f64::from(kg)));
        }
        let before = get(&app, mount, &who, "/me").await.json();
        for (field, value, refusal) in [
            ("weight_kg", json!(9.9), OUT_OF_RANGE),
            ("weight_kg", json!(500.1), OUT_OF_RANGE),
            ("weight_kg", json!(70.13), "api.error.invalid"),
            ("weight_kg", json!("heavy"), "api.error.invalid"),
            ("height_cm", json!(49), OUT_OF_RANGE),
            ("height_cm", json!(281), OUT_OF_RANGE),
            ("height_cm", json!(175.7), "api.error.invalid"),
        ] {
            let mut settings = json!({ "weight_kg": 75, "height_cm": 177, "share_gpx": true });
            settings[field] = value;
            let answer = patch(&app, mount, &who, "/me", json!({ "settings": settings })).await;
            assert_refused(&answer, &format!("settings.{field}"), refusal);
            assert_eq!(
                get(&app, mount, &who, "/me").await.json()["settings"],
                before["settings"]
            );
        }
    }
    Ok(())
}

#[laravel::test]
async fn a_link_that_never_expires_is_left_out_of_the_answer_and_back_in_when_it_has_days_again(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    for mount in [Mount::Api, Mount::Account] {
        let who = sign_in(&app, mount, "mari@example.com").await;

        let never = patch(
            &app,
            mount,
            &who,
            "/me",
            json!({ "settings": { "share_link_days": null } }),
        )
        .await;
        never.assert_ok();
        assert!(never.json()["settings"].get("share_link_days").is_none(), "{mount:?}");
        let read = get(&app, mount, &who, "/me").await;
        assert_eq!(
            read.json()["settings"],
            json!({ "share_hide_ends_m": 200, "share_gpx": false, "accept_friend_requests": true })
        );

        let week = patch(
            &app,
            mount,
            &who,
            "/me",
            json!({ "settings": { "share_link_days": 7 } }),
        )
        .await;
        assert_eq!(week.json()["settings"]["share_link_days"], 7, "{mount:?}");
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// PATCH me: what changes, what does not, what is refused (both mounts)
// ---------------------------------------------------------------------------------------------

async fn a_patch_changes_what_it_sends_and_nothing_else(app: Application, mount: Mount) -> laravel::Result<()> {
    let mari = mari().await?;
    let who = sign_in(&app, mount, "mari@example.com").await;

    // The name alone.
    let renamed = patch(&app, mount, &who, "/me", json!({ "name": "Mari B. Berg" })).await;
    renamed.assert_ok();
    assert_private(&renamed);
    assert_eq!(renamed.json()["user"]["name"], "Mari B. Berg");
    assert_eq!(renamed.json()["user"]["username"], "mari");
    assert_eq!(renamed.json()["settings"], defaults());

    // One setting: the others keep what they have, inside `settings` too.
    let hidden = patch(
        &app,
        mount,
        &who,
        "/me",
        json!({ "settings": { "share_hide_ends_m": 500 } }),
    )
    .await;
    hidden.assert_ok();
    assert_eq!(
        hidden.json()["settings"],
        json!({ "share_hide_ends_m": 500, "share_gpx": false, "share_link_days": 30, "accept_friend_requests": true })
    );

    // Every key at once, with a username and an address in capitals: stored lower-case, as on the site's form.
    let all = patch(
        &app,
        mount,
        &who,
        "/me",
        json!({
            "name": "Mari Berg", "username": "MariBerg", "email": "Mari.Berg@Example.com",
            "current_password": test_password(),
            "settings": {
                "share_hide_ends_m": 0, "share_gpx": true, "share_link_days": 365, "accept_friend_requests": false
            }
        }),
    )
    .await;
    all.assert_ok();
    assert_eq!(
        all.json()["user"],
        json!({ "id": mari.id, "name": "Mari Berg", "username": "mariberg", "email": "mari.berg@example.com" })
    );
    assert_eq!(
        all.json()["settings"],
        json!({ "share_hide_ends_m": 0, "share_gpx": true, "share_link_days": 365, "accept_friend_requests": false })
    );

    // What the answer says is what the database holds, and what `GET me` says afterwards.
    let stored = reload(&mari).await;
    assert_eq!(
        (
            stored.share_hide_ends_m,
            stored.share_gpx,
            stored.share_link_days,
            stored.accept_friend_requests
        ),
        (0, true, Some(365), false)
    );
    assert_eq!(get(&app, mount, &who, "/me").await.json()["user"], all.json()["user"]);

    Ok(())
}

#[laravel::test]
async fn api_a_patch_changes_what_it_sends_and_nothing_else(app: Application) -> laravel::Result<()> {
    a_patch_changes_what_it_sends_and_nothing_else(app, Mount::Api).await
}

#[laravel::test]
async fn account_a_patch_changes_what_it_sends_and_nothing_else(app: Application) -> laravel::Result<()> {
    a_patch_changes_what_it_sends_and_nothing_else(app, Mount::Account).await
}

async fn an_empty_body_or_keys_it_does_not_know_change_nothing(app: Application, mount: Mount) -> laravel::Result<()> {
    let mari = mari().await?;
    let who = sign_in(&app, mount, "mari@example.com").await;
    let before = get(&app, mount, &who, "/me").await.json();

    for body in [
        json!({}),
        json!({ "nothing": 1, "password": "new-password", "id": 999, "email_verified_at": null }),
        json!({ "settings": {} }),
        json!({ "settings": { "unknown": true } }),
    ] {
        let answer = patch(&app, mount, &who, "/me", body.clone()).await;

        answer.assert_ok();
        assert_eq!(answer.json()["user"], before["user"], "{body}");
        assert_eq!(answer.json()["settings"], before["settings"], "{body}");
    }
    // The password is not changed here, and the account is still the same row.
    assert!(laravel::hash::check(test_password(), &reload(&mari).await.password).await);
    assert_eq!(reload(&mari).await.id, mari.id);

    Ok(())
}

#[laravel::test]
async fn api_an_empty_body_or_keys_it_does_not_know_change_nothing(app: Application) -> laravel::Result<()> {
    an_empty_body_or_keys_it_does_not_know_change_nothing(app, Mount::Api).await
}

#[laravel::test]
async fn account_an_empty_body_or_keys_it_does_not_know_change_nothing(app: Application) -> laravel::Result<()> {
    an_empty_body_or_keys_it_does_not_know_change_nothing(app, Mount::Account).await
}

async fn a_new_address_clears_the_verified_mark_and_a_new_name_does_not(
    app: Application,
    mount: Mount,
) -> laravel::Result<()> {
    let mari = mari().await?;
    assert!(mari.email_verified_at.is_some(), "the factory verifies its accounts");
    let who = sign_in(&app, mount, "mari@example.com").await;

    patch(&app, mount, &who, "/me", json!({ "name": "Mari B." }))
        .await
        .assert_ok();
    patch(&app, mount, &who, "/me", json!({ "email": "mari@example.com" }))
        .await
        .assert_ok();
    assert!(reload(&mari).await.email_verified_at.is_some());

    patch(
        &app,
        mount,
        &who,
        "/me",
        json!({ "email": "mari@example.org", "current_password": test_password() }),
    )
    .await
    .assert_ok();
    assert!(reload(&mari).await.email_verified_at.is_none());

    Ok(())
}

#[laravel::test]
async fn api_a_new_address_clears_the_verified_mark_and_a_new_name_does_not(app: Application) -> laravel::Result<()> {
    a_new_address_clears_the_verified_mark_and_a_new_name_does_not(app, Mount::Api).await
}

#[laravel::test]
async fn account_a_new_address_clears_the_verified_mark_and_a_new_name_does_not(
    app: Application,
) -> laravel::Result<()> {
    a_new_address_clears_the_verified_mark_and_a_new_name_does_not(app, Mount::Account).await
}

/// A stolen token or session must not move the account to another mailbox, from where the password could be reset.
async fn a_new_address_needs_the_password(app: Application, mount: Mount) -> laravel::Result<()> {
    let mari = mari().await?;
    let who = sign_in(&app, mount, "mari@example.com").await;
    let new_address = json!({ "name": "Mari Ny", "email": "elsewhere@example.com" });

    for (password, key) in [
        (None, "account.error.password_required"),
        (Some(Value::Null), "account.error.password_required"),
        (Some(json!("")), "account.error.password_required"),
        (Some(json!("wrong-horse")), "account.error.password_wrong"),
        (Some(json!("x".repeat(73))), "account.error.password_long"),
    ] {
        let mut body = new_address.clone();
        if let Some(password) = password {
            body["current_password"] = password;
        }
        let answer = patch(&app, mount, &who, "/me", body).await;

        assert_private(&answer);
        assert_refused(&answer, "current_password", key);
    }
    let stored = reload(&mari).await;
    assert_eq!(
        (stored.name.as_str(), stored.email.as_str()),
        ("Mari Eksempel", "mari@example.com")
    );

    // One's own address needs none, and a password sent with it is not looked at.
    patch(
        &app,
        mount,
        &who,
        "/me",
        json!({ "email": "Mari@example.com", "current_password": "wrong-horse" }),
    )
    .await
    .assert_ok();
    // Not looked at is not unread: what cannot be a password is refused whatever else the request holds.
    for unreadable in [json!("x".repeat(73)), json!(7)] {
        let answer = patch(&app, mount, &who, "/me", json!({ "current_password": unreadable })).await;
        assert_refused(&answer, "current_password", "account.error.password_long");
    }
    let mut body = new_address;
    body["current_password"] = json!(test_password());
    let changed = patch(&app, mount, &who, "/me", body).await;
    changed.assert_ok();
    assert_eq!(changed.json()["user"]["email"], "elsewhere@example.com");
    assert_eq!(reload(&mari).await.email, "elsewhere@example.com");

    Ok(())
}

#[laravel::test]
async fn api_a_new_address_needs_the_password(app: Application) -> laravel::Result<()> {
    a_new_address_needs_the_password(app, Mount::Api).await
}

#[laravel::test]
async fn account_a_new_address_needs_the_password(app: Application) -> laravel::Result<()> {
    a_new_address_needs_the_password(app, Mount::Account).await
}

/// The password is another one by the time the row is locked: what let the change in no longer holds.
async fn a_password_changed_while_the_address_is_saved_keeps_the_old_address(
    app: Application,
    mount: Mount,
) -> laravel::Result<()> {
    mari().await?;
    let who = sign_in(&app, mount, "mari@example.com").await;
    change_after_the_first_read("password", "'x'").await?;

    let answer = patch(
        &app,
        mount,
        &who,
        "/me",
        json!({ "email": "elsewhere@example.com", "current_password": test_password() }),
    )
    .await;

    assert_refused(&answer, "current_password", "account.error.password_wrong");
    let kept = db::query!("SELECT email FROM accounts_behind")
        .scalar::<String>()
        .await?;
    assert_eq!(kept.as_deref(), Some("mari@example.com"));

    Ok(())
}

#[laravel::test]
async fn api_a_password_changed_while_the_address_is_saved_keeps_the_old_address(
    app: Application,
) -> laravel::Result<()> {
    a_password_changed_while_the_address_is_saved_keeps_the_old_address(app, Mount::Api).await
}

#[laravel::test]
async fn account_a_password_changed_while_the_address_is_saved_keeps_the_old_address(
    app: Application,
) -> laravel::Result<()> {
    a_password_changed_while_the_address_is_saved_keeps_the_old_address(app, Mount::Account).await
}

fn app_in_english() -> Application {
    app::testing::configure()
        .with_envs([("APP_LOCALE", "en"), ("APP_FALLBACK_LOCALE", "nb")])
        .create()
}

/// A refusal leaves the server as a key, which the app and the pages have the text for. The framework looks every
/// message up in `lang/*.json`, where our keys are, and would send the text itself (`src/config/app.rs`).
#[laravel::test(app = app_in_english)]
async fn a_refusal_is_a_key_whatever_language_the_server_is_told_to_speak(app: Application) -> laravel::Result<()> {
    for prefix in ["", "/nn", "/en", "/es"] {
        app.post(format!("{prefix}/login"))
            .from(&format!("{prefix}/logg-inn"))
            .form([("email", ""), ("password", "")])
            .await
            .assert_invalid_messages(&[
                ("email", "account.error.email_required"),
                ("password", "account.error.password_required"),
            ]);
    }
    let answer = app.post("/api/auth/login").json(json!({})).await;
    answer.assert_status(422);
    let errors = answer.json()["errors"].clone();
    for (field, messages) in errors.as_object().expect("the refused fields") {
        let key = messages[0].as_str().expect("a message");
        assert!(
            key.contains(".error.") && !key.contains(' '),
            "{field}: {key:?} is a text, not a key"
        );
    }

    Ok(())
}

/// The password on a new address cannot be guessed faster than addresses can be looked up: twenty an hour.
#[laravel::test]
async fn wrong_passwords_for_a_new_address_count_in_the_identity_limit(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let mari = mari().await?;
    let who = sign_in(&app, Mount::Api, "mari@example.com").await;
    let change = |password: &str| json!({ "email": "elsewhere@example.com", "current_password": password });

    for _ in 0..20 {
        let answer = patch(&app, Mount::Api, &who, "/me", change("wrong-horse")).await;
        assert_refused(&answer, "current_password", "account.error.password_wrong");
    }

    patch(&app, Mount::Api, &who, "/me", change(test_password()))
        .await
        .assert_status(429);
    app.put("/profile")
        .acting_as(&mari)
        .from("/profil/rediger")
        .form([
            ("email", "elsewhere@example.com"),
            ("current_password", test_password()),
        ])
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);
    assert_eq!(reload(&mari).await.email, "mari@example.com");

    Ok(())
}

/// Every rule of the site's edit form, and the ranges of the settings: the status, the key, the field it is on,
/// and nothing stored.
async fn each_rule_refuses_with_its_key_and_stores_nothing(app: Application, mount: Mount) -> laravel::Result<()> {
    let mari = mari().await?;
    kari().await?;
    let who = sign_in(&app, mount, "mari@example.com").await;
    let before = get(&app, mount, &who, "/me").await.json();

    let long_name = "n".repeat(96);
    let cases = [
        (json!({ "name": "" }), "name", "account.error.name_required"),
        (json!({ "name": null }), "name", "account.error.name_required"),
        (json!({ "name": long_name }), "name", "account.error.name_long"),
        (json!({ "name": "Mari\nBerg" }), "name", "account.error.name_chars"),
        (json!({ "name": "Mari\u{0}Berg" }), "name", "account.error.name_chars"),
        (json!({ "username": "" }), "username", "account.error.username_required"),
        (json!({ "username": "ab" }), "username", "account.error.username_format"),
        (
            json!({ "username": "a".repeat(25) }),
            "username",
            "account.error.username_format",
        ),
        (
            json!({ "username": "mari berg" }),
            "username",
            "account.error.username_format",
        ),
        (
            json!({ "username": "mari-berg" }),
            "username",
            "account.error.username_format",
        ),
        (
            json!({ "username": "blåbær" }),
            "username",
            "account.error.username_format",
        ),
        (
            json!({ "username": "Kari" }),
            "username",
            "account.error.username_taken",
        ),
        (json!({ "email": "" }), "email", "account.error.email_required"),
        (
            json!({ "email": "not-an-email" }),
            "email",
            "account.error.email_format",
        ),
        (
            json!({ "email": format!("{}@example.com", "e".repeat(250)) }),
            "email",
            "account.error.email_format",
        ),
        (
            json!({ "email": "KARI@example.com" }),
            "email",
            "account.error.email_taken",
        ),
        (
            json!({ "settings": { "share_hide_ends_m": -1 } }),
            "settings.share_hide_ends_m",
            OUT_OF_RANGE,
        ),
        (
            json!({ "settings": { "share_hide_ends_m": 2001 } }),
            "settings.share_hide_ends_m",
            OUT_OF_RANGE,
        ),
        (
            json!({ "settings": { "share_hide_ends_m": 99_999_999_999_i64 } }),
            "settings.share_hide_ends_m",
            OUT_OF_RANGE,
        ),
        (
            json!({ "settings": { "share_link_days": 0 } }),
            "settings.share_link_days",
            OUT_OF_RANGE,
        ),
        (
            json!({ "settings": { "share_link_days": 366 } }),
            "settings.share_link_days",
            OUT_OF_RANGE,
        ),
        (
            json!({ "settings": { "share_link_days": -5 } }),
            "settings.share_link_days",
            OUT_OF_RANGE,
        ),
    ];
    for (mut body, field, key) in cases {
        // A new address also needs the password; here it is the address's own rule that refuses.
        if body.get("email").is_some() {
            body["current_password"] = json!(test_password());
        }
        let answer = patch(&app, mount, &who, "/me", body.clone()).await;

        assert_refused(&answer, field, key);
        assert_eq!(
            get(&app, mount, &who, "/me").await.json()["user"],
            before["user"],
            "{body}"
        );
    }

    // A value of the wrong type is the framework's sentence, still a 422, still nothing stored. (The one the
    // app's rules cannot key: a correct app never sends it.)
    for body in [
        json!({ "settings": { "share_gpx": "banana" } }),
        json!({ "settings": { "accept_friend_requests": 2 } }),
        json!({ "settings": { "share_hide_ends_m": 1.5 } }),
        json!({ "settings": { "share_hide_ends_m": "much" } }),
        json!({ "settings": { "share_link_days": [30] } }),
        json!({ "settings": "all" }),
        json!({ "settings": null }),
        json!({ "name": ["Mari"] }),
        json!({ "name": 5 }),
    ] {
        let answer = patch(&app, mount, &who, "/me", body.clone()).await;

        answer.assert_status(422);
        assert!(answer.json()["message"].is_string(), "{body}");
    }
    let stored = reload(&mari).await;
    assert_eq!(
        (stored.name.as_str(), stored.username.as_str(), stored.email.as_str()),
        ("Mari Eksempel", "mari", "mari@example.com")
    );
    assert_eq!(get(&app, mount, &who, "/me").await.json()["settings"], defaults());

    Ok(())
}

#[laravel::test]
async fn api_each_rule_refuses_with_its_key_and_stores_nothing(app: Application) -> laravel::Result<()> {
    each_rule_refuses_with_its_key_and_stores_nothing(app, Mount::Api).await
}

#[laravel::test]
async fn account_each_rule_refuses_with_its_key_and_stores_nothing(app: Application) -> laravel::Result<()> {
    each_rule_refuses_with_its_key_and_stores_nothing(app, Mount::Account).await
}

/// The framework decodes a JSON body as it does a form, so a number written as text and a boolean written as
/// `"yes"`, `"true"`, `0` or `1` are read as what they say. A client sends the right types (`docs/app-api.md`,
/// "Conventions"), and the server does not turn away one that does not.
#[laravel::test]
async fn text_and_one_or_zero_are_read_as_numbers_and_booleans_as_on_the_sites_forms(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let who = sign_in(&app, Mount::Api, "mari@example.com").await;

    let answer = patch(
        &app,
        Mount::Api,
        &who,
        "/me",
        json!({ "settings": {
            "share_gpx": "yes", "accept_friend_requests": 0, "share_hide_ends_m": "500", "share_link_days": "7"
        } }),
    )
    .await;

    answer.assert_ok();
    assert_eq!(
        answer.json()["settings"],
        json!({ "share_hide_ends_m": 500, "share_gpx": true, "share_link_days": 7, "accept_friend_requests": false })
    );

    Ok(())
}

#[laravel::test]
async fn the_ends_of_every_range_are_accepted(app: Application) -> laravel::Result<()> {
    mari().await?;
    let who = sign_in(&app, Mount::Api, "mari@example.com").await;

    for (hide, days) in [(0, 1), (2000, 365), (2000, 1), (0, 365)] {
        let answer = patch(
            &app,
            Mount::Api,
            &who,
            "/me",
            json!({ "settings": { "share_hide_ends_m": hide, "share_link_days": days } }),
        )
        .await;

        answer.assert_ok();
        assert_eq!(answer.json()["settings"]["share_hide_ends_m"], hide);
        assert_eq!(answer.json()["settings"]["share_link_days"], days);
    }

    Ok(())
}

#[laravel::test]
async fn the_database_holds_the_ranges_too(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let id = mari.id;
    let _ = app;

    // A client that skipped the rules would still not store these.
    let metres = db::query!("UPDATE users SET share_hide_ends_m = 2001 WHERE id = {id}")
        .update()
        .await;
    assert!(metres.is_err_and(|error| db::is_check_violation(&error)));
    let days = db::query!("UPDATE users SET share_link_days = 0 WHERE id = {id}")
        .update()
        .await;
    assert!(days.is_err_and(|error| db::is_check_violation(&error)));
    // `NULL` is "never": allowed.
    db::query!("UPDATE users SET share_link_days = NULL WHERE id = {id}")
        .update()
        .await?;

    Ok(())
}

/// A request that does not name a username or an address of its own changes only the account that asks.
async fn one_account_cannot_change_another(app: Application, mount: Mount) -> laravel::Result<()> {
    mari().await?;
    let kari = kari().await?;
    let maris = sign_in(&app, mount, "mari@example.com").await;

    patch(&app, mount, &maris, "/me", json!({ "id": kari.id, "name": "Hijacked" }))
        .await
        .assert_ok();

    assert_eq!(reload(&kari).await.name, "Kari Eksempel");

    Ok(())
}

#[laravel::test]
async fn api_one_account_cannot_change_another(app: Application) -> laravel::Result<()> {
    one_account_cannot_change_another(app, Mount::Api).await
}

#[laravel::test]
async fn account_one_account_cannot_change_another(app: Application) -> laravel::Result<()> {
    one_account_cannot_change_another(app, Mount::Account).await
}

// ---------------------------------------------------------------------------------------------
// The limit on trying other people's names (bucket `profile-identity`)
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn twenty_changes_of_username_or_address_an_hour_per_account_and_the_twenty_first_is_a_429(
    app: Application,
) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let mari = mari().await?;
    let kari = kari().await?;
    let who = sign_in(&app, Mount::Api, "mari@example.com").await;
    let karis = sign_in(&app, Mount::Api, "kari@example.com").await;

    // Only the requests that change identity count: the name and the settings are free.
    for index in 0..30 {
        patch(
            &app,
            Mount::Api,
            &who,
            "/me",
            json!({ "name": format!("Mari {index}") }),
        )
        .await
        .assert_ok();
        patch(
            &app,
            Mount::Api,
            &who,
            "/me",
            json!({ "settings": { "share_gpx": index % 2 == 0 } }),
        )
        .await
        .assert_ok();
        // Sending her own username and address again is not a lookup of anyone's.
        patch(
            &app,
            Mount::Api,
            &who,
            "/me",
            json!({ "username": "mari", "email": "mari@example.com" }),
        )
        .await
        .assert_ok();
    }

    // Twenty tries, taken and free, valid and not: each is a lookup, whatever the answer.
    for index in 0..20 {
        let body = match index % 3 {
            0 => json!({ "username": "kari" }),
            1 => json!({ "email": format!("mari{index}@example.com") }),
            _ => json!({ "username": "x" }),
        };
        let answer = patch(&app, Mount::Api, &who, "/me", body).await;
        assert_ne!(answer.status(), 429, "try {index}");
    }
    let throttled = patch(&app, Mount::Api, &who, "/me", json!({ "username": "mari_again" })).await;
    throttled.assert_status(429);
    assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
    assert!(
        throttled.header("retry-after").is_some(),
        "the answer says when to come back"
    );
    // Nothing was stored by the refused one.
    assert_eq!(reload(&mari).await.username, "mari");
    assert_eq!(reload(&kari).await.username, "kari");
    // Another account has a counter of its own.
    patch(&app, Mount::Api, &karis, "/me", json!({ "username": "kari2" }))
        .await
        .assert_ok();

    Ok(())
}

/// A field that cannot be read makes the framework drop what `rules` refuses, the limit's refusal included, so
/// the lookups must be rules that only the count adds: past the limit such a request says nothing about a name.
#[laravel::test]
async fn past_the_limit_a_request_with_a_field_that_cannot_be_read_says_nothing_about_a_name(
    app: Application,
) -> laravel::Result<()> {
    app.freeze_time();
    let mari = mari().await?;
    kari().await?;
    let who = sign_in(&app, Mount::Api, "mari@example.com").await;
    for _ in 0..20 {
        patch(&app, Mount::Api, &who, "/me", json!({ "username": "x" }))
            .await
            .assert_status(422);
    }
    // A password too long for the hash is one such field.
    let long = "x".repeat(73);
    let body = json!({ "username": "kari", "email": "kari@example.com", "current_password": long });

    let answer = patch(&app, Mount::Api, &who, "/me", body).await;
    answer.assert_status(422);
    assert_eq!(
        answer.json()["errors"],
        json!({ "current_password": ["account.error.password_long"] })
    );

    let form = app
        .put("/profile")
        .acting_as(&mari)
        .from("/profil/rediger")
        .form([
            ("username", "kari"),
            ("email", "kari@example.com"),
            ("current_password", long.as_str()),
        ])
        .await;
    form.assert_invalid_messages(&[("current_password", "account.error.password_long")]);
    form.assert_valid(&["username", "email"]);

    Ok(())
}

#[laravel::test]
async fn the_identity_limit_is_one_counter_for_the_app_the_web_map_and_the_site_and_is_per_account(
    app: Application,
) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let mari = mari().await?;
    let kari = kari().await?;
    let api = sign_in(&app, Mount::Api, "mari@example.com").await;
    let web = sign_in(&app, Mount::Account, "mari@example.com").await;
    let karis = sign_in(&app, Mount::Api, "kari@example.com").await;

    // Seven in the app, seven on the web map and six on the site's own form: twenty in all.
    let mut tries = 0;
    for _ in 0..7 {
        tries += 1;
        patch(
            &app,
            Mount::Api,
            &api,
            "/me",
            json!({ "username": format!("name{tries}") }),
        )
        .await
        .assert_ok();
    }
    for _ in 0..7 {
        tries += 1;
        patch(
            &app,
            Mount::Account,
            &web,
            "/me",
            json!({ "username": format!("name{tries}") }),
        )
        .await
        .assert_ok();
    }
    for _ in 0..6 {
        tries += 1;
        let form = app
            .put("/profile")
            .acting_as(&mari)
            .form([
                ("name", "Mari Eksempel"),
                ("username", format!("name{tries}").as_str()),
                ("email", "mari@example.com"),
            ])
            .await;
        form.assert_redirect_to("/profil");
    }
    assert_eq!(tries, 20);

    // The twenty-first is refused wherever it is made...
    patch(&app, Mount::Api, &api, "/me", json!({ "username": "late1" }))
        .await
        .assert_status(429);
    let on_web = patch(
        &app,
        Mount::Account,
        &web,
        "/me",
        json!({ "email": "late@example.com" }),
    )
    .await;
    on_web.assert_status(429);
    assert_eq!(on_web.json(), json!({ "message": "account.error.throttled" }));
    // ...and the site's own form is told in words on the field it asked about (Inertia shows a 429 as a bare
    // error page): a redirect back with the key, for the username and for the email.
    // (The account as it is now: the request's user is the one the test hands it.)
    let mari_now = reload(&mari).await;
    for (field, fields) in [
        (
            "username",
            [
                ("name", "Mari Eksempel"),
                ("username", "late3"),
                ("email", "mari@example.com"),
            ],
        ),
        (
            "email",
            [
                ("name", "Mari Eksempel"),
                ("username", "name20"),
                ("email", "late4@example.com"),
            ],
        ),
    ] {
        let form = app
            .put("/profile")
            .acting_as(&mari_now)
            .from("/profil/rediger")
            .header("x-inertia", "true")
            .header("accept", "text/html, application/xhtml+xml")
            .form(fields)
            .await;
        form.assert_redirect_back_with_errors(&[field]);
        form.assert_invalid_messages(&[(field, "account.error.throttled")]);
    }
    assert_eq!(reload(&mari).await.username, "name20");
    // ...while the name and the settings are still free of it...
    patch(&app, Mount::Api, &api, "/me", json!({ "name": "Still free" }))
        .await
        .assert_ok();
    patch(
        &app,
        Mount::Account,
        &web,
        "/me",
        json!({ "settings": { "share_gpx": true } }),
    )
    .await
    .assert_ok();
    // ...and another account has a counter of its own.
    patch(&app, Mount::Api, &karis, "/me", json!({ "username": "kari2" }))
        .await
        .assert_ok();
    assert_eq!(reload(&kari).await.username, "kari2");

    // The hour gives the tries back, one at a time.
    app.travel(1.hours());
    patch(&app, Mount::Api, &api, "/me", json!({ "username": "again" }))
        .await
        .assert_ok();

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Register (the app's only)
// ---------------------------------------------------------------------------------------------

fn registration() -> Value {
    json!({
        "name": "Ola Eksempel", "username": "ola_e", "email": "ola@example.com",
        "password": test_password(), "device": "Pixel 9",
    })
}

#[laravel::test]
async fn registering_makes_the_account_and_answers_a_token_that_works(app: Application) -> laravel::Result<()> {
    let answer = app.post("/api/auth/register").json(registration()).await;

    answer.assert_status(201);
    // A credential: no cache may keep it, and the answer is stateless like the rest of `/api`.
    answer.assert_header("cache-control", "no-store");
    stateless(&answer);
    let token = token_of(&answer);
    assert!(token.starts_with("tl_") && token.len() == 46);
    let created = User::first_where(User::username.eq("ola_e"))
        .await?
        .expect("the account was made");
    assert_eq!(answer.json()["user"], app_user(&created));
    assert_eq!(answer.json().as_object().expect("an object").len(), 2);
    // The password is hashed, the settings are the defaults, the address is not verified (nothing was sent).
    assert!(laravel::hash::check(test_password(), &created.password).await);
    assert_eq!(
        (
            created.share_hide_ends_m,
            created.share_gpx,
            created.share_link_days,
            created.accept_friend_requests
        ),
        (200, false, Some(30), true)
    );
    assert!(created.email_verified_at.is_none());

    // The token is the one a login would give: it opens the account, the device is its name, only its hash is kept.
    let me = app.get("/api/me").token(&token).await;
    me.assert_ok();
    assert_eq!(me.json()["user"], app_user(&created));
    let rows = ApiToken::query().get().await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].token_hash, sha256_hex(&token));
    assert_eq!(rows[0].name.as_deref(), Some("Pixel 9"));
    assert_eq!(rows[0].user_id, created.id);
    // The new account can log in with the password it chose.
    app.post("/api/auth/login")
        .json(json!({ "email": "ola@example.com", "password": test_password() }))
        .await
        .assert_ok();

    Ok(())
}

#[laravel::test]
async fn a_registration_lower_cases_the_username_and_the_address_and_needs_no_device(
    app: Application,
) -> laravel::Result<()> {
    let answer = app
        .post("/api/auth/register")
        .json(json!({ "name": "Ola", "username": "Ola_E", "email": "Ola@Example.COM", "password": test_password() }))
        .await;

    answer.assert_status(201);
    assert_eq!(answer.json()["user"]["username"], "ola_e");
    assert_eq!(answer.json()["user"]["email"], "ola@example.com");
    assert_eq!(ApiToken::query().get().await?[0].name, None);

    Ok(())
}

#[laravel::test]
async fn each_rule_of_the_register_form_is_enforced_for_the_app_with_the_same_keys(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let with = |field: &str, value: Value| {
        let mut body = registration();
        body[field] = value;
        body
    };
    let without = |field: &str| {
        let mut body = registration();
        body.as_object_mut().expect("an object").remove(field);
        body
    };

    for (body, field, key) in [
        (with("name", json!("")), "name", "account.error.name_required"),
        (without("name"), "name", "account.error.name_required"),
        (with("name", json!("n".repeat(96))), "name", "account.error.name_long"),
        (with("name", json!("Ola\nE")), "name", "account.error.name_chars"),
        (
            with("username", json!("")),
            "username",
            "account.error.username_required",
        ),
        (
            with("username", json!("ab")),
            "username",
            "account.error.username_format",
        ),
        (
            with("username", json!("ola e")),
            "username",
            "account.error.username_format",
        ),
        (
            with("username", json!("Mari")),
            "username",
            "account.error.username_taken",
        ),
        (with("email", json!("")), "email", "account.error.email_required"),
        (with("email", json!("nope")), "email", "account.error.email_format"),
        (
            with("email", json!("MARI@example.com")),
            "email",
            "account.error.email_taken",
        ),
        (
            with("password", json!("")),
            "password",
            "account.error.password_required",
        ),
        (without("password"), "password", "account.error.password_required"),
        (
            with("password", json!("short")),
            "password",
            "account.error.password_short",
        ),
        (
            with("password", json!("p".repeat(73))),
            "password",
            "account.error.password_long",
        ),
    ] {
        let answer = app.post("/api/auth/register").json(body.clone()).await;

        assert_refused(&answer, field, key);
        stateless(&answer);
    }
    // Nothing was made, and no token was given.
    assert!(User::first_where(User::username.eq("ola_e")).await?.is_none());
    assert_eq!(User::query().get().await?.len(), 1);
    assert!(ApiToken::query().get().await?.is_empty());

    Ok(())
}

#[laravel::test]
async fn twenty_registrations_an_hour_per_address_counted_with_the_sites_own_form(
    app: Application,
) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let address = [203, 0, 113, 7];
    let form = |number: u32| {
        [
            ("name", "Ola".to_owned()),
            ("username", format!("ola{number}")),
            ("email", format!("ola{number}@example.com")),
            ("password", test_password().to_owned()),
        ]
    };

    // Ten on the site's form and ten in the app are twenty from one address.
    for number in 0..10 {
        app.post("/register")
            .with_ip(address)
            .form(form(number))
            .await
            .assert_redirect_to("/profil");
    }
    for number in 10..20 {
        let mut body = registration();
        body["username"] = json!(format!("ola{number}"));
        body["email"] = json!(format!("ola{number}@example.com"));
        app.post("/api/auth/register")
            .with_ip(address)
            .json(body)
            .await
            .assert_status(201);
    }
    let throttled = app
        .post("/api/auth/register")
        .with_ip(address)
        .json(registration())
        .await;
    throttled.assert_status(429);
    assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
    assert!(throttled.header("retry-after").is_some());
    stateless(&throttled);
    // The form is refused by the same count, and another address is not.
    app.post("/register")
        .with_ip(address)
        .form(form(99))
        .await
        .assert_status(429);
    app.post("/api/auth/register")
        .with_ip([203, 0, 113, 8])
        .json(registration())
        .await
        .assert_status(201);

    Ok(())
}

#[laravel::test]
async fn registering_over_a_session_or_a_token_still_makes_an_account_and_no_cookie(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let token = token_of(&api_login(&app, "mari@example.com").await);

    // The route is for guests of the app; a token in the header changes nothing about who is made.
    let answer = app.post("/api/auth/register").token(&token).json(registration()).await;

    answer.assert_status(201);
    stateless(&answer);
    assert_ne!(token_of(&answer), token);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Delete the account (the app's only) and what its other devices are told
// ---------------------------------------------------------------------------------------------

async fn delete(app: &Application, token: &str, body: Value) -> TestResponse {
    app.delete("/api/me").token(token).json(body).await
}

#[laravel::test]
async fn deleting_asks_the_password_and_removes_the_account_with_everything_that_hangs_on_it(
    app: Application,
) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let phone = token_of(&api_login(&app, "mari@example.com").await);
    let tablet = token_of(&api_login(&app, "mari@example.com").await);
    let karis = token_of(&api_login(&app, "kari@example.com").await);
    let mut device = Authenticator::new(1);
    add_passkey(&app, &phone, &mut device).await.assert_status(201);

    // A wrong, a missing and an over-long password delete nothing, and say why by key.
    assert_refused(
        &delete(&app, &phone, json!({ "password": "wrong-horse" })).await,
        "password",
        "account.error.password_wrong",
    );
    assert_refused(
        &delete(&app, &phone, json!({ "password": "" })).await,
        "password",
        "account.error.password_required",
    );
    assert_refused(
        &delete(&app, &phone, json!({})).await,
        "password",
        "account.error.password_required",
    );
    assert_refused(
        &delete(&app, &phone, json!({ "password": "p".repeat(73) })).await,
        "password",
        "account.error.password_long",
    );
    assert_eq!(reload(&mari).await.id, mari.id);
    app.get("/api/me").token(&phone).await.assert_ok();

    let gone = delete(&app, &phone, json!({ "password": test_password() })).await;

    gone.assert_status(204);
    stateless(&gone);
    // The account, its tokens and its passkeys are gone in that request; the other account is as it was.
    assert!(User::find(mari.id).await?.is_none());
    assert!(Passkey::of(mari.id).await?.is_empty());
    assert_eq!(ApiToken::query().get().await?.len(), 1);
    app.assert_database_count("users", 1).await;
    for token in [&phone, &tablet] {
        app.get("/api/me").token(token).await.assert_status(401);
    }
    app.get("/api/me").token(&karis).await.assert_ok();
    assert_eq!(reload(&kari).await.id, kari.id);

    Ok(())
}

#[laravel::test]
async fn another_accounts_password_does_not_delete_this_one(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    create!(User::factory() {
        name: "Kari",
        username: "kari",
        email: "kari@example.com",
        password: "other-password",
    })
    .await?;
    let token = token_of(&api_login(&app, "mari@example.com").await);

    assert_refused(
        &delete(&app, &token, json!({ "password": "other-password" })).await,
        "password",
        "account.error.password_wrong",
    );
    assert_eq!(reload(&mari).await.id, mari.id);

    Ok(())
}

#[laravel::test]
async fn ten_deletes_a_minute_per_account_counted_with_the_sites_own_delete(app: Application) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let mari = mari().await?;
    let kari = kari().await?;
    let token = token_of(&api_login(&app, "mari@example.com").await);
    let karis = token_of(&api_login(&app, "kari@example.com").await);

    // Five wrong passwords in the app and five on the site's form are ten.
    for _ in 0..5 {
        delete(&app, &token, json!({ "password": "wrong-horse" }))
            .await
            .assert_status(422);
        app.delete("/profile")
            .acting_as(&mari)
            .form([("password", "wrong-horse")])
            .await
            .assert_status(302);
    }
    let throttled = delete(&app, &token, json!({ "password": test_password() })).await;
    throttled.assert_status(429);
    assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
    assert!(throttled.header("retry-after").is_some());
    app.delete("/profile")
        .acting_as(&mari)
        .form([("password", test_password())])
        .await
        .assert_status(429);
    assert_eq!(reload(&mari).await.id, mari.id, "even the right password is not tried");

    // Another account has its own count.
    delete(&app, &karis, json!({ "password": "wrong-horse" }))
        .await
        .assert_status(422);
    assert_eq!(reload(&kari).await.id, kari.id);

    Ok(())
}

#[laravel::test]
async fn the_other_devices_of_a_deleted_account_are_told_it_is_gone_for_ninety_days(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    kari().await?;
    let phone = token_of(&api_login(&app, "mari@example.com").await);
    let tablet = token_of(&api_login(&app, "mari@example.com").await);
    let logged_out = token_of(&api_login(&app, "mari@example.com").await);
    let karis = token_of(&api_login(&app, "kari@example.com").await);
    app.delete("/api/auth/token")
        .token(&logged_out)
        .await
        .assert_status(204);

    delete(&app, &phone, json!({ "password": test_password() }))
        .await
        .assert_status(204);

    // The device that deleted and the other one both get the key, on every route that needs a token, and
    // the answer is a 401 with that one key and nothing else.
    for token in [&phone, &tablet] {
        for answer in [
            app.get("/api/me").token(token).await,
            app.patch("/api/me").token(token).json(json!({ "name": "x" })).await,
            app.get("/api/passkeys").token(token).await,
            app.delete("/api/auth/token").token(token).await,
        ] {
            answer.assert_status(401);
            assert_eq!(answer.json(), json!({ "message": DELETED }));
            stateless(&answer);
        }
    }
    // A token a logout revoked before the delete, one never issued and a malformed one are the plain 401: that
    // device keeps its data and asks for a sign-in. So is a request with no token at all.
    for answer in [
        app.get("/api/me").token(&logged_out).await,
        app.get("/api/me").token(format!("tl_{}", "a".repeat(43))).await,
        app.get("/api/me").token("not-a-token").await,
        app.get("/api/me").await,
    ] {
        answer.assert_status(401);
        assert_eq!(answer.json(), json!({ "message": UNAUTHENTICATED }));
    }
    app.get("/api/me").token(&karis).await.assert_ok();

    // The table holds hashes and a date: never a token, an address or a name.
    let rows = DeletedCredential::query().get().await?;
    let mut hashes: Vec<_> = rows.iter().map(|row| row.credential_hash.clone()).collect();
    hashes.sort();
    let mut expected = vec![sha256_hex(&phone), sha256_hex(&tablet)];
    expected.sort();
    assert_eq!(hashes, expected);
    let dump = db::query!("SELECT row_to_json(deleted_credentials)::text FROM deleted_credentials")
        .select_as::<String>()
        .await?
        .join("\n");
    for secret in [phone.as_str(), tablet.as_str(), "mari", "Mari", "example.com"] {
        assert!(
            !dump.contains(secret),
            "deleted credentials contain a plaintext token or personal data"
        );
    }

    // Ninety days on, a device that comes back gets the plain 401 and keeps its data locked.
    app.travel(89.days());
    assert_eq!(
        app.get("/api/me").token(&tablet).await.json(),
        json!({ "message": DELETED })
    );
    app.travel(2.days());
    assert_eq!(
        app.get("/api/me").token(&tablet).await.json(),
        json!({ "message": UNAUTHENTICATED })
    );
    assert_eq!(
        app.get("/api/me").token(&phone).await.json(),
        json!({ "message": UNAUTHENTICATED })
    );

    Ok(())
}

#[laravel::test]
async fn the_sites_own_delete_tells_the_apps_devices_too(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let phone = token_of(&api_login(&app, "mari@example.com").await);

    app.delete("/profile")
        .acting_as(&mari)
        .form([("password", test_password())])
        .await
        .assert_status(302);
    assert!(User::find(mari.id).await?.is_none());

    let answer = app.get("/api/me").token(&phone).await;
    answer.assert_status(401);
    assert_eq!(answer.json(), json!({ "message": DELETED }));

    Ok(())
}

#[laravel::test]
async fn the_worker_removes_the_tombstones_that_have_run_out(app: Application) -> laravel::Result<()> {
    mari().await?;
    kari().await?;
    let maris = token_of(&api_login(&app, "mari@example.com").await);
    let karis = token_of(&api_login(&app, "kari@example.com").await);
    delete(&app, &maris, json!({ "password": test_password() }))
        .await
        .assert_status(204);
    app.travel(1.days());
    delete(&app, &karis, json!({ "password": test_password() }))
        .await
        .assert_status(204);
    app.tick("old-records").await?;
    assert_eq!(DeletedCredential::query().get().await?.len(), 2);

    // Ninety days after the first and eighty-nine after the second.
    app.travel(89.days());
    app.tick("old-records").await?;

    let rows = DeletedCredential::query().get().await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].credential_hash, sha256_hex(&karis));

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The web map's session: JSON, never a redirect, and told when its account is gone
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = app_with_database_sessions)]
async fn statistics_refuse_existing_sessions_and_tokens_after_a_ban_or_deletion(
    app: Application,
) -> laravel::Result<()> {
    let locked = mari().await?;
    let removed = kari().await?;
    for (user, ban) in [(locked, true), (removed, false)] {
        let session = sign_in(&app, Mount::Account, &user.email).await;
        let token = sign_in(&app, Mount::Api, &user.email).await;
        let id = user.id;
        if ban {
            db::query!("UPDATE users SET banned_at=now() WHERE id={id}")
                .update()
                .await?;
        } else {
            db::query!("DELETE FROM users WHERE id={id}").delete().await?;
        }
        for path in ["/stats", "/stats/months/2025-12"] {
            for (mount, proof) in [(Mount::Api, &token), (Mount::Account, &session)] {
                let result = get(&app, mount, proof, path).await;
                result
                    .assert_status(401)
                    .assert_header_contains("cache-control", "no-store");
                assert!(result.json().get("days").is_none());
            }
        }
    }
    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn the_sessions_of_a_deleted_account_are_told_it_is_gone_and_other_sessions_are_not(
    app: Application,
) -> laravel::Result<()> {
    let mari = mari().await?;
    kari().await?;
    let laptop = sign_in(&app, Mount::Account, "mari@example.com").await;
    let desktop = sign_in(&app, Mount::Account, "mari@example.com").await;
    let logged_out = sign_in(&app, Mount::Account, "mari@example.com").await;
    let karis = sign_in(&app, Mount::Account, "kari@example.com").await;
    let token = token_of(&api_login(&app, "mari@example.com").await);
    // One session ends by a logout before the delete (its row goes with it).
    if let Credential::Session(login) = &logged_out {
        app.post("/logout").with_cookies_from(login).await.assert_redirect();
    }
    for who in [&laptop, &desktop, &karis] {
        get(&app, Mount::Account, who, "/me").await.assert_ok();
    }
    let id = mari.id as i64;
    let rows = db::query!("SELECT COUNT(*) FROM sessions WHERE user_id = {id}")
        .scalar::<i64>()
        .await?;
    assert_eq!(rows, Some(2), "two sessions are open: the logged-out one is gone");

    delete(&app, &token, json!({ "password": test_password() }))
        .await
        .assert_status(204);

    // The account's sessions are gone, and the browsers that hold them are told which kind of gone it is.
    assert_eq!(
        db::query!("SELECT COUNT(*) FROM sessions WHERE user_id = {id}")
            .scalar::<i64>()
            .await?,
        Some(0)
    );
    for who in [&laptop, &desktop] {
        for answer in [
            get(&app, Mount::Account, who, "/me").await,
            patch(&app, Mount::Account, who, "/me", json!({ "name": "x" })).await,
        ] {
            answer.assert_status(401);
            assert_eq!(answer.json(), json!({ "message": DELETED }));
        }
    }
    // A session that ended by a logout, one that never existed and a request with no cookie: the plain 401.
    let nobody = app
        .get("/account/me")
        .header("accept", "application/json")
        .cookie("turlink_session", "x".repeat(40))
        .await;
    let answers = [
        get(&app, Mount::Account, &logged_out, "/me").await,
        nobody,
        app.get("/account/me").header("accept", "application/json").await,
    ];
    for answer in answers {
        answer.assert_status(401);
        assert_eq!(answer.json(), json!({ "message": UNAUTHENTICATED }));
    }
    get(&app, Mount::Account, &karis, "/me").await.assert_ok();

    // The browsers' tokens are kept as hashes, like the app's: two browsers' and one app's.
    assert_eq!(DeletedCredential::query().get().await?.len(), 3);
    app.travel(91.days());
    assert_eq!(
        get(&app, Mount::Account, &laptop, "/me").await.json(),
        json!({ "message": UNAUTHENTICATED })
    );

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn the_sites_own_delete_tells_the_other_sessions_of_the_account(app: Application) -> laravel::Result<()> {
    mari().await?;
    let laptop = sign_in(&app, Mount::Account, "mari@example.com").await;
    let desktop = sign_in(&app, Mount::Account, "mari@example.com").await;
    let Credential::Session(login) = &laptop else {
        unreachable!()
    };

    app.delete("/profile")
        .with_cookies_from(login)
        .form([("password", test_password())])
        .await
        .assert_status(302);

    // The desktop's browser is told; so is the laptop's own old cookie, which the delete ended.
    for who in [&desktop, &laptop] {
        let answer = get(&app, Mount::Account, who, "/me").await;
        answer.assert_status(401);
        assert_eq!(answer.json(), json!({ "message": DELETED }));
    }

    Ok(())
}

/// A browser that sat idle past its session (two hours; the row is collected) and is signed in only by its own
/// 400-day cookie: the state of nearly every browser that has not been used today.
async fn an_idle_browser(app: &Application) -> laravel::Result<Credential> {
    let browser = sign_in(app, Mount::Account, "mari@example.com").await;
    db::query!("DELETE FROM sessions").delete().await?;

    Ok(browser)
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_browser_that_holds_only_its_cookie_is_told_once(app: Application) -> laravel::Result<()> {
    mari().await?;
    let idle = an_idle_browser(&app).await?;
    // A logout elsewhere is that browser's alone: it cuts nothing off here.
    let other = sign_in(&app, Mount::Account, "mari@example.com").await;
    if let Credential::Session(login) = &other {
        app.post("/logout").with_cookies_from(login).await.assert_redirect();
    }
    let token = token_of(&api_login(&app, "mari@example.com").await);
    delete(&app, &token, json!({ "password": test_password() }))
        .await
        .assert_status(204);

    // No live session row, no session in the cookie jar that means anything: the browser's token tells it.
    let told = get(&app, Mount::Account, &idle, "/me").await;
    told.assert_status(401);
    assert_eq!(told.json(), json!({ "message": DELETED }));

    // The first request consumes the signal: the dead cookie is removed in that very answer, which also starts
    // a new guest session, so a browser that follows its cookies is told the plain 401 next. The page has to act
    // on the first answer, whichever route it was (`docs/app-api.md`).
    told.assert_cookie_expired("turlink_browser");
    let after = app
        .get("/account/me")
        .header("accept", "application/json")
        .with_cookies_from(&told)
        .await;
    after.assert_status(401);
    assert_eq!(after.json(), json!({ "message": UNAUTHENTICATED }));

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_browser_ended_before_the_delete_gets_the_plain_401(app: Application) -> laravel::Result<()> {
    mari().await?;
    let idle = an_idle_browser(&app).await?;
    let token = token_of(&api_login(&app, "mari@example.com").await);
    // Ended from the phone: it keeps its unsent walks, as an ended app does.
    let listed = app.get("/api/sign-ins").token(&token).await;
    let browser = listed.json()["sign_ins"]
        .as_array()
        .expect("a list")
        .iter()
        .find(|row| row["kind"] == "browser")
        .and_then(|row| row["id"].as_str())
        .expect("the browser is listed")
        .to_owned();
    app.delete(format!("/api/sign-ins/{browser}"))
        .token(&token)
        .await
        .assert_status(204);
    delete(&app, &token, json!({ "password": test_password() }))
        .await
        .assert_status(204);

    let answer = get(&app, Mount::Account, &idle, "/me").await;
    answer.assert_status(401);
    assert_eq!(answer.json(), json!({ "message": UNAUTHENTICATED }));

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn the_sites_own_delete_tells_a_browser_that_holds_only_its_cookie(app: Application) -> laravel::Result<()> {
    mari().await?;
    let idle = an_idle_browser(&app).await?;
    let laptop = sign_in(&app, Mount::Account, "mari@example.com").await;
    let Credential::Session(login) = &laptop else {
        unreachable!()
    };

    let deleted = app
        .delete("/profile")
        .with_cookies_from(login)
        .form([("password", test_password())])
        .await;
    deleted.assert_status(302);
    deleted.assert_cookie_expired("turlink_browser");

    let answer = get(&app, Mount::Account, &idle, "/me").await;
    answer.assert_status(401);
    assert_eq!(answer.json(), json!({ "message": DELETED }));

    Ok(())
}

#[laravel::test]
async fn account_is_json_and_never_a_redirect_for_a_guest(app: Application) -> laravel::Result<()> {
    mari().await?;

    // With or without `Accept: application/json`, a guest gets the 401 with its key.
    for answer in [
        app.get("/account/me").await,
        app.get("/account/me").header("accept", "text/html").await,
        app.get("/account/me").header("accept", "application/json").await,
        app.patch("/account/me").json(json!({ "name": "x" })).await,
        app.patch("/account/me")
            .header("accept", "text/html")
            .form([("name", "x")])
            .await,
    ] {
        answer.assert_status(401);
        assert_eq!(
            answer.json(),
            json!({ "message": UNAUTHENTICATED }),
            "{}",
            answer.text()
        );
        assert!(answer.header("location").is_none());
        // The 401 is no cache's to keep.
        assert_private(&answer);
    }

    Ok(())
}

/// The session a browser holds, as the cookies its login set.
fn cookies_of(who: &Credential) -> &TestResponse {
    match who {
        Credential::Session(login) => login,
        Credential::Token(_) => panic!("a token is not a session"),
    }
}

#[laravel::test]
async fn account_answers_json_whatever_accept_says(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let laptop = sign_in(&app, Mount::Account, "mari@example.com").await;
    let login = cookies_of(&laptop);

    // `fetch` sends `*/*`, a browser form `text/html`: the refusal is the 422 JSON each time, never the
    // framework's redirect back (which was a 302 to `/` for `*/*`).
    for accept in [
        None,
        Some("*/*"),
        Some("text/html"),
        Some("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
        Some("application/json"),
    ] {
        let mut json_body = app.patch("/account/me").with_cookies_from(login);
        let mut form_body = app.patch("/account/me").with_cookies_from(login);
        if let Some(accept) = accept {
            json_body = json_body.header("accept", accept);
            form_body = form_body.header("accept", accept);
        }

        for answer in [
            json_body.json(json!({ "name": "" })).await,
            form_body.form([("name", "")]).await,
        ] {
            assert_refused(&answer, "name", "account.error.name_required");
            assert!(answer.header("location").is_none(), "{accept:?}");
            answer.assert_header_contains("content-type", "json");
        }
    }
    assert_eq!(reload(&mari).await.name, "Mari Eksempel");

    Ok(())
}

#[laravel::test]
async fn a_path_under_account_that_matches_no_route_is_a_json_404(app: Application) -> laravel::Result<()> {
    mari().await?;
    let laptop = sign_in(&app, Mount::Account, "mari@example.com").await;
    let login = cookies_of(&laptop);

    for answer in [
        app.get("/account/nothing").header("accept", "text/html").await,
        app.get("/account/nothing").await,
        app.get("/account/nothing")
            .with_cookies_from(login)
            .header("accept", "*/*")
            .await,
        app.get("/account/me/nothing")
            .with_cookies_from(login)
            .header("accept", "text/html")
            .await,
    ] {
        answer.assert_status(404);
        answer.assert_header_contains("content-type", "json");
        assert!(!answer.text().contains("<html"), "{}", answer.text());
        assert_private(&answer);
    }
    // The rest of the site keeps its own error page for people.
    let page = app.get("/nothing-here").header("accept", "text/html").await;
    page.assert_status(404);
    assert!(page.text().contains("<html"), "{}", page.text());

    Ok(())
}

#[laravel::test]
async fn account_refuses_a_write_without_a_csrf_token_when_the_browser_does_not_say_where_it_comes_from(
    app: Application,
) -> laravel::Result<()> {
    let mari = mari().await?;
    let laptop = sign_in(&app, Mount::Account, "mari@example.com").await;

    // An older browser, or plain HTTP, sends no `Sec-Fetch-Site` (the test client always sends one, so it is
    // sent empty: not "same-origin" is all the framework looks at), and this request has no token either.
    for request in [
        laptop.on(app.patch("/account/me")).header("sec-fetch-site", ""),
        laptop.on(app.patch("/account/me")).header("sec-fetch-site", "none"),
    ] {
        let refused = request.json(json!({ "name": "Hacked" })).await;

        refused.assert_status(403);
        assert_eq!(refused.header("x-csrf-error"), Some("token-mismatch"));
        assert_private(&refused);
    }
    assert_eq!(reload(&mari).await.name, "Mari Eksempel");

    Ok(())
}

#[laravel::test]
async fn account_refuses_a_write_from_another_site_with_the_frameworks_403(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let laptop = sign_in(&app, Mount::Account, "mari@example.com").await;

    let forged = laptop
        .on(app.patch("/account/me"))
        .header("sec-fetch-site", "cross-site")
        .json(json!({ "name": "Hacked" }))
        .await;

    forged.assert_status(403);
    // The framework's own shape: no text key, and the header that says why.
    assert_eq!(forged.header("x-csrf-error"), Some("token-mismatch"));
    assert_eq!(reload(&mari).await.name, "Mari Eksempel");
    // A read from another site is not a write: the GET has no CSRF check.
    laptop
        .on(app.get("/account/me"))
        .header("sec-fetch-site", "cross-site")
        .await
        .assert_ok();

    Ok(())
}

#[laravel::test]
async fn account_is_limited_per_account_and_not_per_address_and_answers_the_key(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    kari().await?;
    let maris = sign_in(&app, Mount::Account, "mari@example.com").await;
    let karis = sign_in(&app, Mount::Account, "kari@example.com").await;
    let one_address = [203, 0, 113, 5];

    // Hold the clock still so the bucket cannot refill during the burst.
    app.freeze_time();
    let read = async |who: &Credential| who.on(app.get("/account/me")).with_ip(one_address).await;
    for _ in 0..120 {
        read(&maris).await.assert_ok();
    }
    let throttled = read(&maris).await;
    throttled.assert_status(429);
    assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
    assert!(throttled.header("retry-after").is_some());
    // A 429 is private too, like every answer of the mount.
    assert_private(&throttled);
    read(&karis).await.assert_ok();
    // The app's counter is another one: the same account is not throttled there.
    let token = token_of(&api_login(&app, "mari@example.com").await);
    app.get("/api/me").token(&token).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn the_routes_that_are_the_apps_only_are_not_under_account(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let laptop = sign_in(&app, Mount::Account, "mari@example.com").await;
    let mut device = Authenticator::new(1);
    let token = token_of(&api_login(&app, "mari@example.com").await);
    add_passkey(&app, &token, &mut device).await.assert_status(201);
    let id = Passkey::of(mari.id).await?[0].id;

    // `/account/me` exists, for `GET` and `PATCH`: a `DELETE` there is a method the route does not have (405).
    // The other three paths exist only under `/api`.
    for (answer, status) in [
        (
            laptop
                .on(app.delete("/account/me"))
                .json(json!({ "password": test_password() }))
                .await,
            405,
        ),
        (
            laptop
                .on(app.patch(format!("/account/passkeys/{id}")))
                .json(json!({ "name": "x" }))
                .await,
            404,
        ),
        (app.post("/account/auth/register").json(registration()).await, 404),
        (
            app.post("/account/auth/login")
                .json(json!({ "email": "mari@example.com", "password": test_password() }))
                .await,
            404,
        ),
    ] {
        answer.assert_status(status);
    }
    assert_eq!(reload(&mari).await.id, mari.id);
    assert_eq!(Passkey::of(mari.id).await?[0].name, "Pixel 9");
    assert!(User::first_where(User::username.eq("ola_e")).await?.is_none());

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Rename a passkey (the app's only)
// ---------------------------------------------------------------------------------------------

/// The app adds `device` as a passkey with the origin it reports.
async fn add_passkey(app: &Application, token: &str, device: &mut Authenticator) -> TestResponse {
    let started = app.post("/api/passkeys/options").token(token).await;
    started.assert_ok();
    let options = started.json()["publicKey"].clone();
    let credential = device.create(&options, ANDROID_ORIGIN, RP_ID);

    app.post("/api/passkeys")
        .token(token)
        .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential, "name": "Pixel 9" }))
        .await
}

async fn rename(app: &Application, token: &str, id: impl std::fmt::Display, body: Value) -> TestResponse {
    app.patch(format!("/api/passkeys/{id}")).token(token).json(body).await
}

#[laravel::test]
async fn a_passkey_is_renamed_by_the_sites_rule_and_the_answer_is_the_passkey(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let token = token_of(&api_login(&app, "mari@example.com").await);
    let mut device = Authenticator::new(1);
    add_passkey(&app, &token, &mut device).await.assert_status(201);
    let before = Passkey::of(mari.id).await?.remove(0);

    let answer = rename(&app, &token, before.id, json!({ "name": "  Mari's phone  " })).await;

    answer.assert_ok();
    assert_private(&answer);
    stateless(&answer);
    // The name is trimmed (`Rename`, as the site's form); the answer is the list's own shape.
    let after = Passkey::of(mari.id).await?.remove(0);
    assert_eq!(after.name, "Mari's phone");
    assert_eq!(
        answer.json(),
        json!({ "passkey": { "id": before.id, "name": "Mari's phone", "created_at": after.created_at, "last_used_at": null } })
    );
    assert_eq!(
        app.get("/api/passkeys").token(&token).await.json()["passkeys"][0]["name"],
        "Mari's phone"
    );
    // Sixty characters are the most, and nothing else about the passkey changed.
    rename(&app, &token, before.id, json!({ "name": "p".repeat(60) }))
        .await
        .assert_ok();
    assert_eq!(after.credential_id, Passkey::of(mari.id).await?[0].credential_id);

    Ok(())
}

#[laravel::test]
async fn a_name_that_is_empty_too_long_or_has_control_characters_is_refused_and_not_changed(
    app: Application,
) -> laravel::Result<()> {
    let mari = mari().await?;
    let token = token_of(&api_login(&app, "mari@example.com").await);
    let mut device = Authenticator::new(1);
    add_passkey(&app, &token, &mut device).await.assert_status(201);
    let id = Passkey::of(mari.id).await?[0].id;

    for body in [
        json!({ "name": "" }),
        // Only blanks is no name once the ends are trimmed.
        json!({ "name": "   " }),
        json!({ "name": "\t \u{a0}" }),
        json!({ "name": null }),
        json!({}),
        json!({ "name": "p".repeat(61) }),
        json!({ "name": "Mari\nphone" }),
        json!({ "name": "Mari\u{0}phone" }),
    ] {
        let answer = rename(&app, &token, id, body.clone()).await;

        assert_refused(&answer, "name", "account.error.passkey_name");
        stateless(&answer);
    }
    assert_eq!(Passkey::of(mari.id).await?[0].name, "Pixel 9");

    Ok(())
}

#[laravel::test]
async fn another_accounts_or_an_unknown_passkey_is_a_404_and_a_guest_is_a_401(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    kari().await?;
    let maris = token_of(&api_login(&app, "mari@example.com").await);
    let karis = token_of(&api_login(&app, "kari@example.com").await);
    let mut device = Authenticator::new(1);
    add_passkey(&app, &maris, &mut device).await.assert_status(201);
    let id = Passkey::of(mari.id).await?[0].id;

    // Kari cannot rename Mari's passkey, and cannot tell it from one that is not there.
    rename(&app, &karis, id, json!({ "name": "Mine now" }))
        .await
        .assert_status(404);
    rename(&app, &karis, id + 1000, json!({ "name": "Mine now" }))
        .await
        .assert_status(404);
    rename(&app, &maris, "not-a-number", json!({ "name": "x" }))
        .await
        .assert_status(404);
    assert_eq!(Passkey::of(mari.id).await?[0].name, "Pixel 9");

    // No token, and a token that is not one.
    app.patch(format!("/api/passkeys/{id}"))
        .json(json!({ "name": "x" }))
        .await
        .assert_status(401);
    rename(&app, "tl_nope", id, json!({ "name": "x" }))
        .await
        .assert_status(401);
    assert_eq!(Passkey::of(mari.id).await?[0].name, "Pixel 9");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Every answer: private and no cookie under `/api`
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn every_answer_of_the_account_routes_is_private_and_sets_no_cookie_under_api(
    app: Application,
) -> laravel::Result<()> {
    let mari = mari().await?;
    let token = token_of(&api_login(&app, "mari@example.com").await);
    let mut device = Authenticator::new(1);

    // The successful answers that carry a body, whatever the method. (Register and login hand out a token
    // and are `no-store` alone; the passkey login options are the guest's and `private, no-store` as well.)
    let options = app.post("/api/passkeys/options").token(&token).await;
    let added = add_passkey(&app, &token, &mut device).await;
    let id = Passkey::of(mari.id).await?[0].id;
    let answers = [
        app.get("/api/me").token(&token).await,
        patch(
            &app,
            Mount::Api,
            &Credential::Token(token.clone()),
            "/me",
            json!({ "name": "Mari B." }),
        )
        .await,
        app.get("/api/passkeys").token(&token).await,
        options,
        added,
        rename(&app, &token, id, json!({ "name": "Mari's phone" })).await,
        app.post("/api/auth/passkey/options").await,
    ];
    for answer in &answers {
        assert!(answer.status().is_success(), "{}", answer.status());
        assert_private(answer);
        stateless(answer);
    }
    let registered = app.post("/api/auth/register").json(registration()).await;
    let logged_in = app
        .post("/api/auth/login")
        .json(json!({ "email": "mari@example.com", "password": test_password() }))
        .await;
    for answer in [&registered, &logged_in] {
        answer.assert_header("cache-control", "no-store");
        stateless(answer);
    }

    // The refusals and the empty answers carry no cookie either, and a refusal's body is a key.
    let removed = app.delete(format!("/api/passkeys/{id}")).token(&token).await;
    let refusals = [
        app.get("/api/me").await,
        app.get("/api/me").token("tl_nope").await,
        patch(
            &app,
            Mount::Api,
            &Credential::Token(token.clone()),
            "/me",
            json!({ "name": "" }),
        )
        .await,
        rename(&app, &token, id, json!({ "name": "" })).await,
        app.post("/api/auth/register").json(json!({})).await,
        delete(&app, &token, json!({ "password": "wrong-horse" })).await,
        app.patch("/api/nothing").token(&token).await,
        removed,
    ];
    for answer in &refusals {
        stateless(answer);
        // Every answer is private, the refusals and the empty ones too: a 401, a 404, a 422, a 204.
        assert_private(answer);
    }
    let deleted = delete(&app, &token, json!({ "password": test_password() })).await;
    deleted.assert_status(204);
    assert_private(&deleted);
    stateless(&deleted);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The shape of a refusal: the first key as `message`, a key for a setting sent as `null`, and no half account
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_refusal_of_several_fields_has_the_first_key_as_its_message(app: Application) -> laravel::Result<()> {
    mari().await?;
    let mut body = registration();
    body["name"] = json!("");
    body["username"] = json!("ab");
    body["password"] = json!("short");

    // Register: three fields refused. The framework would write "account.error.name_required (and 2 more errors)".
    let registered = app.post("/api/auth/register").json(body).await;
    registered.assert_status(422);
    assert_private(&registered);
    assert_eq!(
        registered.json(),
        json!({
            "message": "account.error.name_required",
            "errors": {
                "name": ["account.error.name_required"],
                "username": ["account.error.username_format"],
                "password": ["account.error.password_short"],
            }
        }),
        "{}",
        registered.text()
    );
    assert_eq!(
        registered.json()["errors"]
            .as_object()
            .expect("the errors")
            .keys()
            .next()
            .map(String::as_str),
        Some("name"),
        "the fields come in the order of the form"
    );

    // Edit: the same on both mounts, and a setting's path is `settings.<key>`.
    for mount in [Mount::Api, Mount::Account] {
        let who = sign_in(&app, mount, "mari@example.com").await;
        let refused = patch(
            &app,
            mount,
            &who,
            "/me",
            json!({
                "name": "", "email": "nope", "current_password": test_password(), "settings": { "share_hide_ends_m": 9999 }
            }),
        )
        .await;

        refused.assert_status(422);
        assert_private(&refused);
        assert_eq!(
            refused.json(),
            json!({
                "message": "account.error.name_required",
                "errors": {
                    "name": ["account.error.name_required"],
                    "email": ["account.error.email_format"],
                    "settings.share_hide_ends_m": ["api.error.out_of_range"],
                }
            }),
            "{mount:?}: {}",
            refused.text()
        );
    }

    Ok(())
}

#[laravel::test]
async fn a_setting_sent_as_null_is_refused_with_a_key_and_only_the_link_days_may_be_never(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    for mount in [Mount::Api, Mount::Account] {
        let who = sign_in(&app, mount, "mari@example.com").await;

        for field in ["share_hide_ends_m", "share_gpx", "accept_friend_requests"] {
            let answer = patch(&app, mount, &who, "/me", json!({ "settings": { field: null } })).await;

            assert_refused(&answer, &format!("settings.{field}"), "api.error.required");
        }
        // `null` is a value for this one: "a new link never expires".
        patch(
            &app,
            mount,
            &who,
            "/me",
            json!({ "settings": { "share_link_days": null } }),
        )
        .await
        .assert_ok();
    }

    Ok(())
}

#[laravel::test]
async fn a_registration_whose_token_cannot_be_made_leaves_no_account(app: Application) -> laravel::Result<()> {
    // Dropping the table is the one clean way to make the second step fail: the account is made first.
    db::query!("DROP TABLE api_tokens").update().await?;

    let answer = app.post("/api/auth/register").json(registration()).await;

    answer.assert_status(500);
    assert!(
        User::first_where(User::username.eq("ola_e")).await?.is_none(),
        "the account made before the token failed is rolled back"
    );

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A delete that fails keeps nothing
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = app_with_database_sessions)]
async fn a_delete_that_is_refused_writes_no_tombstone_and_the_credentials_stay_good(
    app: Application,
) -> laravel::Result<()> {
    let mari = mari().await?;
    let token = token_of(&api_login(&app, "mari@example.com").await);
    let browser = sign_in(&app, Mount::Account, "mari@example.com").await;

    // The wrong password, a missing one and one over the limit of the hasher: on the app and on the site.
    for body in [
        json!({ "password": "wrong-horse" }),
        json!({}),
        json!({ "password": "p".repeat(73) }),
    ] {
        delete(&app, &token, body).await.assert_status(422);
    }
    app.delete("/profile")
        .with_cookies_from(cookies_of(&browser))
        .from("/profil")
        .form([("password", "wrong-horse")])
        .await
        .assert_redirect_back_with_errors(&["password"]);

    assert!(DeletedCredential::query().get().await?.is_empty());
    assert_eq!(reload(&mari).await.id, mari.id);
    app.get("/api/me").token(&token).await.assert_ok();
    get(&app, Mount::Account, &browser, "/me").await.assert_ok();

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A race for a username or an address
// ---------------------------------------------------------------------------------------------

/// A registration or an edit whose username or address was taken after its `unique` rule had passed is the
/// documented `422`, as if the rule had seen it, and leaves nothing behind.
#[laravel::test]
async fn a_username_or_an_email_taken_during_the_write_is_the_documented_422(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let phone = sign_in(&app, Mount::Api, "mari@example.com").await;
    let laptop = sign_in(&app, Mount::Account, "mari@example.com").await;

    for (field, value, key) in [
        ("username", "kari", "account.error.username_taken"),
        ("email", "kari@example.com", "account.error.email_taken"),
    ] {
        match field {
            "username" => rival::takes_the_username().await?,
            _ => rival::takes_the_email().await?,
        }

        let registered = app
            .post("/api/auth/register")
            .json(json!({
                "name": "Ola Eksempel",
                "username": "ola_e",
                "email": "ola@example.com",
                "password": test_password(),
                "device": "Pixel 9",
            }))
            .await;
        assert_refused(&registered, field, key);
        stateless(&registered);
        for (mount, who) in [(Mount::Api, &phone), (Mount::Account, &laptop)] {
            let mut body = json!({ field: value });
            if field == "email" {
                body["current_password"] = json!(test_password());
            }
            let edited = patch(&app, mount, who, "/me", body).await;
            assert_refused(&edited, field, key);
        }

        let now = reload(&user).await;
        assert_eq!(
            (now.username.as_str(), now.email.as_str()),
            ("mari", "mari@example.com")
        );
        app.assert_database_count("users", 1).await;
        rival::leaves_the_accounts().await?;
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The map's choices: what was pressed in the layers panel follows the account (both mounts)
// ---------------------------------------------------------------------------------------------

async fn choose(app: &Application, mount: Mount, who: &Credential, map: Value) -> TestResponse {
    patch(app, mount, who, "/me", json!({ "settings": { "map": map } })).await
}

#[laravel::test]
async fn the_maps_choices_are_only_what_was_chosen_and_each_press_keeps_the_others(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    // The app and the site are two devices of one account: what one chooses, the other reads.
    let phone = sign_in(&app, Mount::Api, "mari@example.com").await;
    let browser = sign_in(&app, Mount::Account, "mari@example.com").await;
    let map = async |mount, who: &Credential| get(&app, mount, who, "/me").await.json()["settings"]["map"].clone();

    // Nothing was chosen: no key at all, so that a device keeps its own defaults.
    assert_eq!(
        get(&app, Mount::Api, &phone, "/me").await.json()["settings"],
        defaults()
    );

    let first = choose(&app, Mount::Account, &browser, json!({ "paths": true })).await;
    first.assert_ok();
    assert_private(&first);
    assert_eq!(first.json()["settings"]["map"], json!({ "paths": true }));
    assert_eq!(map(Mount::Api, &phone).await, json!({ "paths": true }));

    choose(
        &app,
        Mount::Api,
        &phone,
        json!({ "layer": "satellite", "huts": false, "routes": false }),
    )
    .await
    .assert_ok();
    assert_eq!(
        map(Mount::Account, &browser).await,
        json!({ "layer": "satellite", "paths": true, "huts": false, "routes": false })
    );

    // Every key, and then back: a `false` is a choice too and is not left out.
    let all = json!({
        "layer": "outdoor", "tracks": false, "heat": true, "heat_friends": true,
        "paths": false, "contours": false, "huts": true, "peaks": false, "avalanche": true, "flood": false,
        "landslide": true, "routes": true
    });
    choose(&app, Mount::Account, &browser, all.clone()).await.assert_ok();
    assert_eq!(map(Mount::Api, &phone).await, all);

    // Another setting leaves them alone, and so does a key this server does not know.
    patch(
        &app,
        Mount::Api,
        &phone,
        "/me",
        json!({ "settings": { "share_gpx": true } }),
    )
    .await
    .assert_ok();
    choose(&app, Mount::Api, &phone, json!({ "snow": true }))
        .await
        .assert_ok();
    choose(&app, Mount::Api, &phone, json!({})).await.assert_ok();
    let mut settings = defaults();
    settings["share_gpx"] = json!(true);
    settings["map"] = all;
    assert_eq!(get(&app, Mount::Api, &phone, "/me").await.json()["settings"], settings);

    Ok(())
}

#[laravel::test]
async fn a_choice_the_map_does_not_have_is_refused_and_stores_nothing(app: Application) -> laravel::Result<()> {
    mari().await?;
    for mount in [Mount::Api, Mount::Account] {
        let who = sign_in(&app, mount, "mari@example.com").await;

        for (key, value, refusal) in [
            ("layer", json!("topo"), "api.error.invalid"),
            ("layer", json!(null), "api.error.required"),
            ("tracks", json!("banana"), "api.error.invalid"),
            ("heat", json!(2), "api.error.invalid"),
            ("heat_friends", json!(null), "api.error.required"),
            ("paths", json!(null), "api.error.required"),
            ("routes", json!(null), "api.error.required"),
            ("routes", json!("banana"), "api.error.invalid"),
            ("contours", json!([true]), "api.error.invalid"),
            ("huts", json!({}), "api.error.invalid"),
            ("peaks", json!("banana"), "api.error.invalid"),
            ("avalanche", json!("banana"), "api.error.invalid"),
            ("avalanche", json!(null), "api.error.required"),
            ("flood", json!("banana"), "api.error.invalid"),
            ("flood", json!(null), "api.error.required"),
            ("landslide", json!(1.5), "api.error.invalid"),
            ("landslide", json!(null), "api.error.required"),
        ] {
            // With a good one beside it: a refused request stores neither.
            let good = if key == "paths" { "huts" } else { "paths" };
            let answer = choose(&app, mount, &who, json!({ key: value, good: true })).await;

            assert_refused(&answer, &format!("settings.map.{key}"), refusal);
        }
        assert_eq!(get(&app, mount, &who, "/me").await.json()["settings"], defaults());
    }

    Ok(())
}

#[laravel::test]
async fn the_maps_choices_are_one_accounts_own_and_a_guest_has_none(app: Application) -> laravel::Result<()> {
    mari().await?;
    kari().await?;
    for mount in [Mount::Api, Mount::Account] {
        let maris = sign_in(&app, mount, "mari@example.com").await;
        let karis = sign_in(&app, mount, "kari@example.com").await;

        choose(&app, mount, &maris, json!({ "peaks": false })).await.assert_ok();

        assert_eq!(get(&app, mount, &karis, "/me").await.json()["settings"], defaults());
    }
    app.patch("/api/me")
        .json(json!({ "settings": { "map": { "paths": true } } }))
        .await
        .assert_status(401);

    Ok(())
}

#[laravel::test]
async fn the_database_knows_the_two_maps_and_no_other(app: Application) -> laravel::Result<()> {
    let id = mari().await?.id;
    let _ = app;

    let topo = db::query!("UPDATE users SET map_layer = 'topo' WHERE id = {id}")
        .update()
        .await;
    assert!(topo.is_err_and(|error| db::is_check_violation(&error)));

    Ok(())
}
