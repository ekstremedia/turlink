//! Passkeys on the site: adding one from the profile, logging in with one, listing, renaming and
//! removing them (`src/http/handlers/{passkeys,passkey_sessions}.rs`, `src/support/passkeys.rs`).
//!
//! The ceremonies run end to end against the software authenticator in `tests/support`: a P-256 key that
//! builds and signs real attestation and assertion objects, so the server's checks (challenge, origin,
//! relying party, signature, counter, user verification) are the library's own and not a stub's. Every
//! person and credential is made up.

mod support;

use app::mail::{Change, SecurityMail};
use app::models::{Passkey, User};
use app::support::Locale;
use app::support::passkeys;
use laravel::db;
use laravel::mail;
use laravel::model::create;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use support::accounts::{kari, mari, other_password, test_password};
use support::{Authenticator, b64, rival, unb64};

const RP_ID: &str = "turlink.no";
const ORIGIN: &str = "https://turlink.no";
const KEY_ERROR: &str = "account.error.passkey";

// ---------------------------------------------------------------------------------------------
// The two ceremonies, as a browser runs them
// ---------------------------------------------------------------------------------------------

/// Logs in with the password (the first login on a device) and returns the response that holds the session.
async fn password_login(app: &Application, email: &str) -> TestResponse {
    app.post("/login")
        .form([("email", email), ("password", test_password())])
        .await
}

/// A signed-in session adds `device` as a passkey; returns the answer of the second request.
async fn add(app: &Application, session: &TestResponse, device: &mut Authenticator) -> TestResponse {
    add_in(app, "", session, device).await
}

/// The same under a language prefix (`""` or `"/en"`).
async fn add_in(app: &Application, prefix: &str, session: &TestResponse, device: &mut Authenticator) -> TestResponse {
    let started = app
        .post(format!("{prefix}/profile/passkeys/options"))
        .with_cookies_from(session)
        .await;
    started.assert_ok();
    let options = started.json()["publicKey"].clone();
    let credential = device.create(&options, ORIGIN, RP_ID);

    app.post(format!("{prefix}/profile/passkeys"))
        .with_cookies_from(session)
        .json(json!({ "credential": credential }))
        .await
}

/// A guest asks for login options: the response holds the session the ceremony lives in.
async fn start_login(app: &Application, prefix: &str) -> TestResponse {
    app.post(format!("{prefix}/login/passkey/options")).await
}

/// A guest logs in with `device`, answering `started`; `counter` is what the device's counter says.
async fn log_in(app: &Application, started: &TestResponse, device: &Authenticator, counter: u32) -> TestResponse {
    let options = started.json()["publicKey"].clone();
    finish_login(
        app,
        started,
        json!({ "credential": device.get(&options, ORIGIN, RP_ID, counter) }),
    )
    .await
}

async fn finish_login(app: &Application, started: &TestResponse, body: Value) -> TestResponse {
    app.post("/login/passkey").with_cookies_from(started).json(body).await
}

async fn passkeys_of(user: &User) -> Vec<Passkey> {
    Passkey::of(user.id).await.expect("the passkeys can be listed")
}

fn refused(response: &TestResponse) {
    response.assert_invalid_messages(&[("credential", KEY_ERROR)]);
    response.assert_status(422);
}

// ---------------------------------------------------------------------------------------------
// Adding a passkey
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_options_ask_for_a_discoverable_credential_with_user_verification_and_no_attestation(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let session = password_login(&app, "mari@example.com").await;

    let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
    started.assert_ok();
    let options = &started.json()["publicKey"];

    assert_eq!(options["rp"], json!({ "name": "TurLink", "id": RP_ID }));
    assert_eq!(options["user"]["name"], "mari@example.com");
    assert_eq!(options["user"]["displayName"], "Mari Eksempel");
    assert_eq!(options["attestation"], "none");
    assert_eq!(options["authenticatorSelection"]["residentKey"], "required");
    assert_eq!(options["authenticatorSelection"]["requireResidentKey"], true);
    assert_eq!(options["authenticatorSelection"]["userVerification"], "required");
    assert_eq!(options["timeout"], 300_000);
    // No passkey yet, so nothing to exclude; the user handle is opaque bytes and not the account's id.
    assert!(options.get("excludeCredentials").is_none());
    assert_eq!(unb64(options["user"]["id"].as_str().unwrap()).len(), 16);

    Ok(())
}

#[laravel::test]
async fn adding_a_passkey_keeps_the_public_key_and_lists_it(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    let mut phone = Authenticator::new(1);

    let stored = add(&app, &session, &mut phone).await;

    stored.assert_status(201);
    let summary = &stored.json()["passkey"];
    // Only what the profile shows: no key, no ids but its own.
    let mut keys: Vec<_> = summary.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["created_at", "id", "last_used_at", "name"]);
    assert_eq!(summary["name"], "Passnøkkel 1");
    assert_eq!(summary["last_used_at"], Value::Null);

    let rows = passkeys_of(&user).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].credential_id, phone.id);
    assert_eq!(rows[0].user_handle.as_bytes().as_slice(), phone.handle.as_slice());
    assert_eq!(rows[0].user_id, user.id);

    // The profile lists it, with a notice the next page shows once.
    let profile = app.get("/profil").with_cookies_from(&session).await;
    profile
        .assert_inertia()
        .component("account/Profile")
        .satisfies("passkeys", |list: Vec<Value>| {
            list.len() == 1 && list[0]["name"] == "Passnøkkel 1" && list[0].get("credential").is_none()
        });

    Ok(())
}

#[laravel::test]
async fn the_default_name_is_in_the_language_of_the_page_it_was_made_on(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;

    add_in(&app, "/en", &session, &mut Authenticator::new(1))
        .await
        .assert_status(201);
    add_in(&app, "/es", &session, &mut Authenticator::new(2))
        .await
        .assert_status(201);

    let names: Vec<_> = passkeys_of(&user)
        .await
        .into_iter()
        .map(|passkey| passkey.name)
        .collect();
    assert_eq!(names, ["Passkey 1", "Llave de acceso 2"]);

    Ok(())
}

#[laravel::test]
async fn a_second_passkey_excludes_the_first_and_shares_the_users_handle(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    let mut phone = Authenticator::new(1);
    let mut laptop = Authenticator::new(2);
    add(&app, &session, &mut phone).await.assert_status(201);

    let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
    let options = started.json()["publicKey"].clone();
    assert_eq!(options["excludeCredentials"][0]["id"], b64(&phone.id));
    let credential = laptop.create(&options, ORIGIN, RP_ID);
    app.post("/profile/passkeys")
        .with_cookies_from(&session)
        .json(json!({ "credential": credential }))
        .await
        .assert_status(201);

    // An authenticator replaces a credential that has the same relying party and handle: all of an account's carry one.
    assert_eq!(phone.handle, laptop.handle);
    let names: Vec<_> = passkeys_of(&user)
        .await
        .iter()
        .map(|passkey| passkey.name.clone())
        .collect();
    assert_eq!(names, ["Passnøkkel 1", "Passnøkkel 2"]);

    Ok(())
}

#[laravel::test]
async fn a_name_given_with_the_credential_is_kept_and_a_long_one_is_refused(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    let named = async |device: &mut Authenticator, name: String| {
        let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
        let credential = device.create(&started.json()["publicKey"], ORIGIN, RP_ID);
        app.post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(json!({ "credential": credential, "name": name }))
            .await
    };

    named(&mut Authenticator::new(1), "  Pixel 9  ".to_owned())
        .await
        .assert_status(201);
    let too_long = named(&mut Authenticator::new(2), "x".repeat(61)).await;
    too_long.assert_status(422);
    too_long.assert_invalid_messages(&[("name", "account.error.passkey_name")]);
    named(&mut Authenticator::new(3), "x".repeat(60))
        .await
        .assert_status(201);

    let names: Vec<_> = passkeys_of(&user)
        .await
        .into_iter()
        .map(|passkey| passkey.name.len())
        .collect();
    assert_eq!(names, [7, 60]);

    Ok(())
}

#[laravel::test]
async fn adding_is_for_a_signed_in_account_and_answers_json_with_a_401(app: Application) {
    for path in [
        "/profile/passkeys/options",
        "/profile/passkeys",
        "/en/profile/passkeys/options",
    ] {
        app.post(path)
            .header("accept", "application/json")
            .await
            .assert_status(401);
        // A form post is sent to the login page of the same language.
        let login = if path.starts_with("/en") {
            "/en/logg-inn"
        } else {
            "/logg-inn"
        };
        app.post(path).await.assert_redirect_to(login);
    }
}

#[laravel::test]
async fn a_challenge_that_was_never_asked_for_is_refused(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    let mut phone = Authenticator::new(1);
    // The options of one ceremony, answered by a session that never started it.
    let other = password_login(&app, "mari@example.com").await;
    let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
    let credential = phone.create(&started.json()["publicKey"], ORIGIN, RP_ID);

    let response = app
        .post("/profile/passkeys")
        .with_cookies_from(&other)
        .json(json!({ "credential": credential }))
        .await;

    refused(&response);
    assert!(passkeys_of(&user).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn a_challenge_is_used_once(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    let mut phone = Authenticator::new(1);
    let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
    let credential = phone.create(&started.json()["publicKey"], ORIGIN, RP_ID);
    let body = json!({ "credential": credential });

    app.post("/profile/passkeys")
        .with_cookies_from(&session)
        .json(&body)
        .await
        .assert_status(201);
    // The passkey goes again, so that the credential is free: the only thing left to refuse a replay of
    // the same answer is that its challenge is spent (a duplicate credential would refuse it otherwise).
    let id = passkeys_of(&user).await[0].id;
    app.delete(format!("/profile/passkeys/{id}"))
        .with_cookies_from(&session)
        .await
        .assert_redirect_to("/profil");
    refused(
        &app.post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(&body)
            .await,
    );

    assert!(passkeys_of(&user).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn a_second_start_replaces_the_first_challenge(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    let ask = async || {
        let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
        started.json()["publicKey"].clone()
    };
    let (first, second) = (ask().await, ask().await);
    assert_ne!(first["challenge"], second["challenge"]);

    // The answer to the first is not what the session waits for ...
    let old = Authenticator::new(1).create(&first, ORIGIN, RP_ID);
    refused(
        &app.post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(json!({ "credential": old }))
            .await,
    );
    assert!(passkeys_of(&user).await.is_empty());

    // ... and the answer to the second is, when the first was never answered.
    ask().await;
    let second = ask().await;
    let new = Authenticator::new(1).create(&second, ORIGIN, RP_ID);
    app.post("/profile/passkeys")
        .with_cookies_from(&session)
        .json(json!({ "credential": new }))
        .await
        .assert_status(201);

    Ok(())
}

#[laravel::test]
async fn an_answer_is_refused_without_user_verification(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    // A device that never checks the person: user verification is required.
    let mut key = Authenticator::new(1).without_user_verification();

    refused(&add(&app, &session, &mut key).await);
    assert!(passkeys_of(&user).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn a_state_made_for_one_account_does_not_finish_for_another(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let mut phone = Authenticator::new(1);
    // One session that is Mari's when the ceremony starts and Kari's when it ends.
    let session = password_login(&app, "mari@example.com").await;
    let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
    started.assert_ok();
    let credential = phone.create(&started.json()["publicKey"], ORIGIN, RP_ID);

    let response = app
        .post("/profile/passkeys")
        .with_cookies_from(&started)
        .acting_as(&kari)
        .json(json!({ "credential": credential }))
        .await;

    refused(&response);
    assert!(passkeys_of(&mari).await.is_empty());
    assert!(passkeys_of(&kari).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn a_name_that_is_too_long_does_not_spend_the_challenge(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    let mut phone = Authenticator::new(1);
    let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
    let credential = phone.create(&started.json()["publicKey"], ORIGIN, RP_ID);
    let send = async |name: String| {
        app.post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(json!({ "credential": credential, "name": name }))
            .await
    };

    let too_long = send("x".repeat(61)).await;
    too_long.assert_status(422);
    too_long.assert_invalid_messages(&[("name", "account.error.passkey_name")]);
    assert!(passkeys_of(&user).await.is_empty());

    // The same answer to the same challenge, with a name that fits: no new ceremony was needed.
    send("Pixel 9".to_owned()).await.assert_status(201);
    assert_eq!(passkeys_of(&user).await[0].name, "Pixel 9");

    Ok(())
}

#[laravel::test]
async fn a_default_name_is_never_one_the_account_has_already(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    for seed in 1..=3 {
        add(&app, &session, &mut Authenticator::new(seed))
            .await
            .assert_status(201);
    }
    // The first goes: two are left, and counting them alone would call the next one "Passnøkkel 3" again.
    let first = passkeys_of(&user).await[0].id;
    app.delete(format!("/profile/passkeys/{first}"))
        .with_cookies_from(&session)
        .await
        .assert_redirect_to("/profil");
    add(&app, &session, &mut Authenticator::new(4)).await.assert_status(201);
    // One the person named like a default is skipped too.
    let second = passkeys_of(&user).await[0].id;
    app.put(format!("/profile/passkeys/{second}"))
        .with_cookies_from(&session)
        .form([("name", "Passnøkkel 5")])
        .await
        .assert_redirect_to("/profil");
    add(&app, &session, &mut Authenticator::new(5)).await.assert_status(201);

    let names: Vec<_> = passkeys_of(&user)
        .await
        .into_iter()
        .map(|passkey| passkey.name)
        .collect();
    assert_eq!(names, ["Passnøkkel 5", "Passnøkkel 3", "Passnøkkel 4", "Passnøkkel 6"]);

    Ok(())
}

#[laravel::test]
async fn a_failed_answer_spends_the_challenge_too(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    let mut phone = Authenticator::new(1);
    let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
    let options = started.json()["publicKey"].clone();

    let wrong = phone.create(&options, "https://evil.example", RP_ID);
    refused(
        &app.post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(json!({ "credential": wrong }))
            .await,
    );
    // The right answer to the same challenge comes too late: a new ceremony is needed.
    let right = phone.create(&options, ORIGIN, RP_ID);
    refused(
        &app.post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(json!({ "credential": right }))
            .await,
    );

    assert!(passkeys_of(&user).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn an_answer_for_the_wrong_origin_or_the_wrong_relying_party_is_refused(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;

    for (origin, rp_id) in [
        ("https://evil.example", RP_ID),
        ("http://turlink.no", RP_ID),
        ("https://turlink.no:8443", RP_ID),
        (ORIGIN, "evil.example"),
        (ORIGIN, "www.turlink.no"),
    ] {
        let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
        let credential = Authenticator::new(1).create(&started.json()["publicKey"], origin, rp_id);
        let response = app
            .post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(json!({ "credential": credential }))
            .await;
        refused(&response);
    }
    assert!(passkeys_of(&user).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn an_answer_that_is_not_a_credential_is_refused_with_the_same_key(app: Application) -> laravel::Result<()> {
    mari().await?;
    let session = password_login(&app, "mari@example.com").await;

    for body in [
        json!({}),
        json!({ "credential": "nope" }),
        json!({ "credential": { "id": "x" } }),
    ] {
        app.post("/profile/passkeys/options")
            .with_cookies_from(&session)
            .await
            .assert_ok();
        refused(
            &app.post("/profile/passkeys")
                .with_cookies_from(&session)
                .json(body)
                .await,
        );
    }
    // And an answer with no ceremony under way at all.
    refused(
        &app.post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(json!({}))
            .await,
    );

    Ok(())
}

#[laravel::test]
async fn a_challenge_runs_out_after_five_minutes(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    let mut phone = Authenticator::new(1);
    let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
    let credential = phone.create(&started.json()["publicKey"], ORIGIN, RP_ID);

    app.travel(5.minutes().seconds(1));
    refused(
        &app.post("/profile/passkeys")
            .with_cookies_from(&session)
            .json(json!({ "credential": credential }))
            .await,
    );
    assert!(passkeys_of(&user).await.is_empty());

    // Just inside the five minutes is still fine.
    let started = app.post("/profile/passkeys/options").with_cookies_from(&session).await;
    let credential = phone.create(&started.json()["publicKey"], ORIGIN, RP_ID);
    app.travel(4.minutes().seconds(59));
    app.post("/profile/passkeys")
        .with_cookies_from(&session)
        .json(json!({ "credential": credential }))
        .await
        .assert_status(201);

    Ok(())
}

#[laravel::test]
async fn a_credential_belongs_to_one_account_only(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let maris = password_login(&app, "mari@example.com").await;
    let karis = password_login(&app, "kari@example.com").await;
    let mut device = Authenticator::new(1);

    add(&app, &maris, &mut device).await.assert_status(201);
    // The same device offers the same credential to a second account, and to the same account again.
    refused(&add(&app, &karis, &mut device).await);
    refused(&add(&app, &maris, &mut device).await);

    assert_eq!(passkeys_of(&mari).await.len(), 1);
    assert!(passkeys_of(&kari).await.is_empty());
    let rows = db::query!("SELECT COUNT(*) FROM passkeys")
        .scalar::<i64>()
        .await?
        .unwrap_or(0);
    assert_eq!(rows, 1);

    Ok(())
}

#[laravel::test]
async fn the_database_refuses_a_second_row_for_one_credential_id(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let session = password_login(&app, "mari@example.com").await;
    add(&app, &session, &mut Authenticator::new(1)).await.assert_status(201);
    let row = passkeys_of(&mari).await.remove(0);

    let copy = create!(Passkey {
        user: &kari,
        user_handle: row.user_handle,
        credential_id: row.credential_id.clone(),
        credential: row.credential.clone(),
        name: "A copy",
    })
    .await;

    assert!(copy.is_err(), "the unique index holds when two requests race");

    Ok(())
}

/// Two finishes of one registration can both find the credential id free. The one that loses at the unique
/// index is refused like any other failed ceremony.
#[laravel::test]
async fn a_credential_kept_by_another_request_meanwhile_is_refused(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let session = password_login(&app, "mari@example.com").await;
    rival::takes_the_credential().await?;

    refused(&add(&app, &session, &mut Authenticator::new(1)).await);

    assert!(passkeys_of(&mari).await.is_empty(), "the write that lost left nothing");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A recent sign-in before adding a passkey
// ---------------------------------------------------------------------------------------------

const CONFIRM_AGAIN: &str = "account.error.confirm_again";

/// Asks to start adding a passkey in the session of `session`.
async fn start_adding(app: &Application, session: &TestResponse) -> TestResponse {
    app.post("/profile/passkeys/options").with_cookies_from(session).await
}

/// The refusal of a step that needs a recent sign-in: `423` with a text key and nothing to answer.
fn unconfirmed(response: &TestResponse) {
    response.assert_status(423);
    assert_eq!(response.json(), json!({ "message": CONFIRM_AGAIN }));
}

/// Gives the password in the profile's dialog.
async fn confirm(app: &Application, session: &TestResponse, password: &str) -> TestResponse {
    app.post("/profile/confirm")
        .with_cookies_from(session)
        .json(json!({ "password": password }))
        .await
}

/// The dialog's two passkey requests with `device`, whose counter says `counter`: the second one's answer.
async fn confirm_with(app: &Application, session: &TestResponse, device: &Authenticator, counter: u32) -> TestResponse {
    let started = app
        .post("/profile/confirm/passkey/options")
        .with_cookies_from(session)
        .await;
    started.assert_ok();
    let credential = device.get(&started.json()["publicKey"], ORIGIN, RP_ID, counter);

    app.post("/profile/confirm/passkey")
        .with_cookies_from(&started)
        .json(json!({ "credential": credential }))
        .await
}

/// A session of Mari's whose sign-in is eleven minutes old. The clock stands still from here.
async fn an_old_sign_in(app: &Application) -> TestResponse {
    app.freeze_time();
    let session = password_login(app, "mari@example.com").await;
    app.travel(11.minutes());
    unconfirmed(&start_adding(app, &session).await);

    session
}

#[laravel::test]
async fn a_sign_in_is_recent_for_ten_minutes(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    mari().await?;
    let session = password_login(&app, "mari@example.com").await;

    app.travel(9.minutes());
    start_adding(&app, &session).await.assert_ok();
    app.travel(59.seconds());
    app.post("/en/profile/passkeys/options")
        .with_cookies_from(&session)
        .await
        .assert_ok();
    app.travel(1.seconds());
    unconfirmed(&start_adding(&app, &session).await);
    app.travel(1.minutes());
    unconfirmed(
        &app.post("/nn/profile/passkeys/options")
            .with_cookies_from(&session)
            .await,
    );
    // Nothing else about the session changed: it is signed in as before.
    app.get("/profil").with_cookies_from(&session).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn a_passkey_cannot_be_stored_without_the_ceremony_the_guarded_request_leaves(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    let session = an_old_sign_in(&app).await;
    let mut phone = Authenticator::new(1);
    let made_up = json!({ "user": { "id": b64([7; 16]) }, "challenge": b64([9; 32]) });
    let credential = phone.create(&made_up, ORIGIN, RP_ID);

    let stored = app
        .post("/profile/passkeys")
        .with_cookies_from(&session)
        .json(json!({ "credential": credential }))
        .await;

    refused(&stored);
    assert!(passkeys_of(&user).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn a_browser_brought_back_by_its_cookie_has_no_recent_sign_in(app: Application) -> laravel::Result<()> {
    mari().await?;
    let login = password_login(&app, "mari@example.com").await;
    let kept = login
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find(|cookie| cookie.starts_with("turlink_browser="))
        .and_then(|cookie| cookie.split(';').next())
        .expect("the browser's cookie")
        .to_owned();

    // The cookie alone, with no session, seconds after the login: the browser is signed in and proves nothing.
    let back = app
        .post("/profile/passkeys/options")
        .header("cookie", kept.as_str())
        .await;

    unconfirmed(&back);
    app.get("/profil").with_cookies_from(&back).await.assert_ok();
    unconfirmed(&start_adding(&app, &back).await);

    Ok(())
}

#[laravel::test]
async fn another_accounts_sign_in_in_the_same_browser_does_not_count(app: Application) -> laravel::Result<()> {
    mari().await?;
    let kari = kari().await?;
    let maris = password_login(&app, "mari@example.com").await;
    start_adding(&app, &maris).await.assert_ok();

    // The same session, now Kari's: Mari's sign-in says nothing about her.
    let response = app
        .post("/profile/passkeys/options")
        .with_cookies_from(&maris)
        .acting_as(&kari)
        .await;

    unconfirmed(&response);

    Ok(())
}

#[laravel::test]
async fn registering_and_logging_in_with_a_passkey_are_recent_sign_ins(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let registered = app
        .post("/register")
        .form([
            ("name", "Per Eksempel"),
            ("username", "per"),
            ("email", "per@example.com"),
            ("password", test_password()),
        ])
        .await;
    registered.assert_redirect_to("/profil");
    start_adding(&app, &registered).await.assert_ok();
    app.travel(11.minutes());
    unconfirmed(&start_adding(&app, &registered).await);

    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    app.travel(11.minutes());
    let started = start_login(&app, "").await;
    let by_passkey = log_in(&app, &started, &phone, 1).await;
    by_passkey.assert_ok();
    start_adding(&app, &by_passkey).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn changing_the_password_is_a_recent_sign_in_and_logging_out_elsewhere_is_not(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let session = an_old_sign_in(&app).await;

    // "Log out everywhere else" asks for no password, so it proves nothing about who pressed it.
    let elsewhere = app.delete("/profile/sign-ins").with_cookies_from(&session).await;
    elsewhere.assert_redirect_to("/profil");
    unconfirmed(&start_adding(&app, &elsewhere).await);

    let changed = app
        .put("/profile/password")
        .with_cookies_from(&elsewhere)
        .form([("current_password", test_password()), ("password", "battery-staple")])
        .await;
    changed.assert_redirect_to("/profil");
    start_adding(&app, &changed).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn the_password_gives_a_recent_sign_in_and_a_new_session_id(app: Application) -> laravel::Result<()> {
    mari().await?;
    let session = an_old_sign_in(&app).await;

    let confirmed = confirm(&app, &session, test_password()).await;

    confirmed.assert_status(204);
    start_adding(&app, &confirmed).await.assert_ok();
    // The session from before the confirmation is gone: a copy of its cookie gains nothing.
    assert_ne!(start_adding(&app, &session).await.status(), 200);

    Ok(())
}

#[laravel::test]
async fn a_wrong_or_missing_password_confirms_nothing(app: Application) -> laravel::Result<()> {
    mari().await?;
    let mut session = an_old_sign_in(&app).await;

    for (password, key) in [
        (other_password().to_owned(), "account.error.password_wrong"),
        (String::new(), "account.error.password_required"),
        ("x".repeat(73), "account.error.password_long"),
    ] {
        session = confirm(&app, &session, &password).await;
        session.assert_status(422);
        session.assert_invalid_messages(&[("password", key)]);
        unconfirmed(&start_adding(&app, &session).await);
    }

    Ok(())
}

#[laravel::test]
async fn wrong_passwords_in_the_dialog_count_with_the_logins(app: Application) -> laravel::Result<()> {
    mari().await?;
    kari().await?;
    let mut session = an_old_sign_in(&app).await;

    // Five wrong ones here, then even the right one is refused, here and on the login form.
    for _ in 0..5 {
        session = confirm(&app, &session, other_password()).await;
        session.assert_invalid_messages(&[("password", "account.error.password_wrong")]);
    }
    let throttled = confirm(&app, &session, test_password()).await;
    throttled.assert_invalid_messages(&[("password", "account.error.throttled")]);
    unconfirmed(&start_adding(&app, &throttled).await);
    app.post("/login")
        .json(json!({ "email": "mari@example.com", "password": test_password() }))
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);

    // And the other way round.
    let karis = password_login(&app, "kari@example.com").await;
    for _ in 0..5 {
        app.post("/login")
            .form([("email", "kari@example.com"), ("password", other_password())])
            .await;
    }
    confirm(&app, &karis, test_password())
        .await
        .assert_invalid_messages(&[("password", "account.error.throttled")]);

    Ok(())
}

#[laravel::test]
async fn a_right_password_clears_the_count_of_wrong_ones(app: Application) -> laravel::Result<()> {
    mari().await?;
    let mut session = an_old_sign_in(&app).await;

    for round in 0..2 {
        for _ in 0..4 {
            session = confirm(&app, &session, other_password()).await;
        }
        session = confirm(&app, &session, test_password()).await;
        assert_eq!(session.status(), 204, "round {round}");
    }

    Ok(())
}

/// Many at once must not all pass a count that is only written after each has been checked.
#[laravel::test]
async fn passwords_tried_at_once_are_counted_before_they_are_checked(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    // `test_password()` at bcrypt cost 9, where the tests hash at 4: looking takes so long that every one of the eight
    // is at the count before the first has been answered.
    let (id, slow) = (user.id, support::accounts::test_hash(9));
    db::query!("UPDATE users SET password = {slow} WHERE id = {id}")
        .update()
        .await?;

    let wrong = || {
        app.post("/profile/confirm")
            .acting_as(&user)
            .json(json!({ "password": other_password() }))
    };
    let (a, b, c, d, e, f, g, h) = tokio::join!(wrong(), wrong(), wrong(), wrong(), wrong(), wrong(), wrong(), wrong());

    let checked = [a, b, c, d, e, f, g, h]
        .iter()
        .filter(|response| response.json()["errors"]["password"][0] == "account.error.password_wrong")
        .count();
    assert_eq!(checked, 5);

    Ok(())
}

#[laravel::test]
async fn any_of_the_accounts_passkeys_gives_a_recent_sign_in(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    assert!(!passkeys_of(&user).await[0].opens_admin);
    let session = password_login(&app, "mari@example.com").await;
    app.travel(11.minutes());

    let started = app
        .post("/profile/confirm/passkey/options")
        .with_cookies_from(&session)
        .await;
    assert_eq!(started.json()["publicKey"]["allowCredentials"][0]["id"], b64(&phone.id));
    assert_eq!(started.json()["publicKey"]["userVerification"], "required");
    let confirmed = confirm_with(&app, &session, &phone, 1).await;

    confirmed.assert_ok();
    start_adding(&app, &confirmed).await.assert_ok();
    // And it was written down as a use of the passkey.
    assert!(passkeys_of(&user).await[0].last_used_at.is_some());

    Ok(())
}

#[laravel::test]
async fn a_passkey_confirmation_is_refused_for_what_is_not_the_accounts_own(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    kari().await?;
    let karis = password_login(&app, "kari@example.com").await;
    let mut karis_phone = Authenticator::new(2);
    add(&app, &karis, &mut karis_phone).await.assert_status(201);
    let session = an_old_sign_in(&app).await;

    // Another account's passkey, though it answers the challenge.
    let other = confirm_with(&app, &session, &karis_phone, 1).await;
    refused(&other);
    unconfirmed(&start_adding(&app, &other).await);

    // A challenge is answered once.
    let started = app
        .post("/profile/confirm/passkey/options")
        .with_cookies_from(&session)
        .await;
    let body = json!({ "credential": phone.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1) });
    let first = app
        .post("/profile/confirm/passkey")
        .with_cookies_from(&started)
        .json(body.clone())
        .await;
    first.assert_ok();
    refused(
        &app.post("/profile/confirm/passkey")
            .with_cookies_from(&first)
            .json(body)
            .await,
    );

    // A passkey removed while the device was asking.
    let started = app
        .post("/profile/confirm/passkey/options")
        .with_cookies_from(&first)
        .await;
    let credential = phone.get(&started.json()["publicKey"], ORIGIN, RP_ID, 2);
    passkeys_of(&user).await.remove(0).delete().await?;
    refused(
        &app.post("/profile/confirm/passkey")
            .with_cookies_from(&started)
            .json(json!({ "credential": credential }))
            .await,
    );
    // Without a passkey there is nothing to ask with.
    refused(
        &app.post("/profile/confirm/passkey/options")
            .with_cookies_from(&first)
            .json(json!({}))
            .await,
    );

    Ok(())
}

#[laravel::test]
async fn confirming_is_for_a_signed_in_account(app: Application) {
    for path in [
        "/profile/confirm",
        "/en/profile/confirm",
        "/profile/confirm/passkey/options",
        "/profile/confirm/passkey",
    ] {
        app.post(path)
            .json(json!({ "password": test_password() }))
            .await
            .assert_status(401);
    }
}

#[laravel::test]
async fn the_confirmations_are_limited_per_account(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let mari = mari().await?;
    let kari = kari().await?;
    for (path, limit) in [
        ("/profile/confirm", 10),
        ("/profile/confirm/passkey/options", 20),
        ("/profile/confirm/passkey", 10),
    ] {
        // Addresses differ, so that only the account is counted.
        let ask = async |user: &User, last: u8| {
            app.post(path)
                .acting_as(user)
                .with_ip([203, 0, 113, last])
                .json(json!({}))
                .await
        };
        for attempt in 0..limit {
            assert_ne!(ask(&mari, attempt).await.status(), 429, "{path}");
        }
        let throttled = ask(&mari, 200).await;
        throttled.assert_status(429);
        assert!(throttled.header("retry-after").is_some(), "{path}");
        assert_ne!(ask(&kari, 201).await.status(), 429, "{path}");
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Logging in with a passkey
// ---------------------------------------------------------------------------------------------

/// `mari` with one passkey on `device`, as a session that has since ended: what a login by passkey starts from.
async fn mari_with_a_passkey(app: &Application, device: &mut Authenticator) -> laravel::Result<User> {
    let user = mari().await?;
    let session = password_login(app, "mari@example.com").await;
    add(app, &session, device).await.assert_status(201);
    app.post("/logout").with_cookies_from(&session).await;

    Ok(user)
}

#[laravel::test]
async fn the_login_options_name_no_credential_and_no_account(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;

    let started = start_login(&app, "").await;

    started.assert_ok();
    let options = &started.json()["publicKey"];
    assert_eq!(options["rpId"], RP_ID);
    assert_eq!(options["userVerification"], "required");
    assert_eq!(options["allowCredentials"], json!([]));
    assert_eq!(options["timeout"], 300_000);
    // The answer is the same for every visitor: nothing about who might log in.
    let again = start_login(&app, "").await;
    assert_ne!(
        again.json()["publicKey"]["challenge"],
        options["challenge"],
        "each ceremony has its own challenge"
    );
    assert_eq!(
        again.json()["publicKey"].as_object().unwrap().keys().count(),
        options.as_object().unwrap().keys().count()
    );

    Ok(())
}

#[laravel::test]
async fn a_passkey_logs_in_like_a_password_does(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;

    let started = start_login(&app, "").await;
    let response = log_in(&app, &started, &phone, 1).await;

    response.assert_ok();
    assert_eq!(response.json(), json!({ "redirect": "/profil" }));
    response.assert_authenticated_as(&user);
    // The device is remembered, as after a password login.
    let kept = response
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find(|cookie| cookie.starts_with("turlink_browser="))
        .expect("the browser's cookie")
        .to_owned();
    assert!(kept.contains("Max-Age=34560000"), "400 days: {kept}");
    assert_eq!(response.cookie("remember_web"), None);
    app.get("/profil").with_cookies_from(&response).await.assert_ok();
    let id = user.id;
    let rows = db::query!("SELECT count(*) FROM browser_sign_ins WHERE user_id = {id}")
        .scalar::<i64>()
        .await?;
    assert_eq!(rows, Some(1), "one row, so it can be ended");

    Ok(())
}

#[laravel::test]
async fn a_login_writes_down_the_counter_and_the_last_use(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    assert!(passkeys_of(&user).await[0].last_used_at.is_none());

    let started = start_login(&app, "").await;
    log_in(&app, &started, &phone, 7).await.assert_ok();

    let row = passkeys_of(&user).await.remove(0);
    assert!(row.last_used_at.is_some(), "the last use is written down");
    let stored = serde_json::to_value(&row.credential.0)?;
    assert_eq!(stored["cred"]["counter"], 7, "the counter is the device's: {stored}");

    Ok(())
}

#[laravel::test]
async fn security_mail_uses_the_language_of_each_completed_passkey_action(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = mari().await?;
    let session = password_login(&app, &user.email).await;
    let mut device = Authenticator::new(1);
    add_in(&app, "/en", &session, &mut device).await.assert_status(201);
    mail.assert_queued_where::<SecurityMail>(|m| {
        m.has_to(&user.email) && m.mailable().change == Change::PasskeyAdded && m.mailable().locale == Locale::En
    });

    let started = start_login(&app, "/nn").await;
    started.assert_ok();
    mail.assert_queued_times::<SecurityMail>(2);
    let credential = device.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
    app.post("/nn/login/passkey")
        .with_cookies_from(&started)
        .json(json!({ "credential": credential }))
        .await
        .assert_ok();
    mail.assert_queued_times::<SecurityMail>(3);
    mail.assert_queued_where::<SecurityMail>(|m| {
        m.has_to(&user.email) && m.mailable().change == Change::SignIn && m.mailable().locale == Locale::Nn
    });

    Ok(())
}

#[laravel::test]
async fn the_login_goes_to_the_profile_of_the_pages_language(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;

    // Each login of the device counts one more, as a real authenticator's counter does.
    for (counter, locale) in (1..).zip(Locale::ALL) {
        let started = app.post(locale.path("/login/passkey/options")).await;
        started.assert_ok();
        let options = started.json()["publicKey"].clone();
        let credential = phone.get(&options, ORIGIN, RP_ID, counter);
        let response = app
            .post(locale.path("/login/passkey"))
            .with_cookies_from(&started)
            .json(json!({ "credential": credential }))
            .await;

        response.assert_ok();
        assert_eq!(response.json(), json!({ "redirect": locale.path("/profil") }));
    }

    Ok(())
}

#[laravel::test]
async fn the_session_is_new_after_a_passkey_login(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;

    // The visitor had a session before, and the ceremony lives in it (an attacker could have handed it over) ...
    let planted = start_login(&app, "").await;
    let login = log_in(&app, &planted, &phone, 1).await;
    login.assert_ok();

    // ... and the logged-in session has another id: the planted one is a guest's, and stays one.
    app.get("/profil")
        .with_cookies_from(&planted)
        .await
        .assert_redirect_to("/logg-inn");
    app.get("/profil").with_cookies_from(&login).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn a_replayed_answer_is_refused(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let started = start_login(&app, "").await;
    let options = started.json()["publicKey"].clone();
    // A counter of zero is allowed every time (synced passkeys keep none), so the counter check cannot be what
    // refuses the replay. What does is that the login renews the session, and the ceremony went with the old one;
    // that a challenge is spent by a failed answer too is `a_failed_login_answer_spends_the_challenge_too`.
    let body = json!({ "credential": phone.get(&options, ORIGIN, RP_ID, 0) });

    finish_login(&app, &started, body.clone()).await.assert_ok();
    // A thief with the recorded request, and the session cookie of the ceremony.
    let replay = finish_login(&app, &started, body).await;

    refused(&replay);
    replay.assert_guest();

    Ok(())
}

#[laravel::test]
async fn a_failed_login_answer_spends_the_challenge_too(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let started = start_login(&app, "").await;
    let options = started.json()["publicKey"].clone();

    let wrong = phone.get(&options, "https://evil.example", RP_ID, 0);
    refused(&finish_login(&app, &started, json!({ "credential": wrong })).await);
    // The right answer to the same challenge comes too late: a new ceremony is needed.
    let right = phone.get(&options, ORIGIN, RP_ID, 0);
    let late = finish_login(&app, &started, json!({ "credential": right })).await;

    refused(&late);
    late.assert_guest();

    Ok(())
}

#[laravel::test]
async fn a_second_login_start_replaces_the_first_challenge(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let first = start_login(&app, "").await;
    // The same visitor asks again, in the same session.
    let second = app.post("/login/passkey/options").with_cookies_from(&first).await;
    let old = first.json()["publicKey"].clone();
    let new = second.json()["publicKey"].clone();
    assert_ne!(old["challenge"], new["challenge"]);

    refused(&finish_login(&app, &first, json!({ "credential": phone.get(&old, ORIGIN, RP_ID, 0) })).await);

    let again = app.post("/login/passkey/options").with_cookies_from(&first).await;
    let newest = again.json()["publicKey"].clone();
    finish_login(
        &app,
        &first,
        json!({ "credential": phone.get(&newest, ORIGIN, RP_ID, 0) }),
    )
    .await
    .assert_ok();

    Ok(())
}

#[laravel::test]
async fn an_assertion_without_user_verification_is_refused(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    // The same key and credential, on a device that signs without having checked the person.
    let mut careless = Authenticator::new(1).without_user_verification();
    careless.handle = phone.handle.clone();

    let started = start_login(&app, "").await;
    let response = log_in(&app, &started, &careless, 0).await;

    refused(&response);
    response.assert_guest();

    Ok(())
}

#[laravel::test]
async fn an_assertion_without_a_user_handle_is_refused(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    // Everything else is right: the device is the one, the signature is good.
    phone.sends_handle = false;

    let started = start_login(&app, "").await;
    let response = log_in(&app, &started, &phone, 0).await;

    refused(&response);
    response.assert_guest();

    Ok(())
}

#[laravel::test]
async fn an_answer_for_a_challenge_of_another_visitor_is_refused(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let started = start_login(&app, "").await;
    let someone_else = start_login(&app, "").await;
    let options = started.json()["publicKey"].clone();

    // The right signature over the challenge of `started`, sent in the session of `someone_else`.
    let response = finish_login(
        &app,
        &someone_else,
        json!({ "credential": phone.get(&options, ORIGIN, RP_ID, 1) }),
    )
    .await;

    refused(&response);

    Ok(())
}

#[laravel::test]
async fn a_challenge_runs_out_after_five_minutes_on_login_too(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let started = start_login(&app, "").await;
    let late = log_in(&app, &started, &phone, 1);

    app.travel(5.minutes().seconds(1));

    let response = late.await;
    refused(&response);
    response.assert_guest();

    Ok(())
}

#[laravel::test]
async fn every_way_of_failing_is_the_same_answer(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    let stranger = Authenticator::new(9);
    let mut answers = Vec::new();

    // A device the server never heard of, with a handle that is not any account's.
    let mut unknown = Authenticator::new(9);
    unknown.handle = vec![7; 16];
    let started = start_login(&app, "").await;
    answers.push(log_in(&app, &started, &unknown, 1).await);

    // The right device, signing for another origin, and for another relying party.
    for (origin, rp_id) in [("https://evil.example", RP_ID), (ORIGIN, "evil.example")] {
        let started = start_login(&app, "").await;
        let options = started.json()["publicKey"].clone();
        let credential = phone.get(&options, origin, rp_id, 1);
        answers.push(finish_login(&app, &started, json!({ "credential": credential })).await);
    }

    // The right device with the handle of another passkey: a credential id alone does not name an account.
    let mut wrong_handle = Authenticator::new(1);
    wrong_handle.handle = vec![7; 16];
    let started = start_login(&app, "").await;
    answers.push(log_in(&app, &started, &wrong_handle, 1).await);

    // A signature that is not the device's.
    let forger = Authenticator {
        id: phone.id.clone(),
        handle: phone.handle.clone(),
        ..stranger
    };
    let started = start_login(&app, "").await;
    answers.push(log_in(&app, &started, &forger, 1).await);

    // Nothing to answer at all, and a body that is not a credential.
    let started = start_login(&app, "").await;
    answers.push(finish_login(&app, &started, json!({})).await);
    answers.push(app.post("/login/passkey").json(json!({ "credential": {} })).await);

    // The account is gone, the passkey with it: the same answer as for one that never was.
    let session = password_login(&app, "mari@example.com").await;
    app.delete("/profile")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await;
    let started = start_login(&app, "").await;
    answers.push(log_in(&app, &started, &phone, 1).await);
    let _ = user;

    let first = answers[0].json();
    for answer in &answers {
        refused(answer);
        assert_eq!(answer.json(), first, "one answer for every refusal");
        answer.assert_guest();
    }
    // The shape the API contract promises (`docs/passkeys.md`): the key as the message and under the field.
    assert_eq!(
        first,
        json!({ "message": KEY_ERROR, "errors": { "credential": [KEY_ERROR] } })
    );

    Ok(())
}

#[laravel::test]
async fn a_counter_that_does_not_go_up_refuses_the_login(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    let try_with = async |counter: u32| {
        let started = start_login(&app, "").await;
        log_in(&app, &started, &phone, counter).await
    };

    try_with(5).await.assert_ok();
    let used_at = passkeys_of(&user).await[0].last_used_at;

    // A copy of the key, or a replay of an old assertion: the counter went back, or stood still.
    for counter in [3, 5] {
        let response = try_with(counter).await;
        refused(&response);
        response.assert_guest();
    }
    // Nothing was written down by the refusals, and the real device goes on.
    assert_eq!(passkeys_of(&user).await[0].last_used_at, used_at);
    try_with(6).await.assert_ok();

    Ok(())
}

/// A copy of the key used at the same moment as the real one: the second to come must read the counter the first
/// wrote. A test has one connection, so this shows that the two take turns, not the row lock itself.
#[laravel::test]
async fn two_logins_at_once_with_one_counter_let_one_in(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let first = start_login(&app, "").await;
    let second = start_login(&app, "").await;

    let (a, b) = tokio::join!(log_in(&app, &first, &phone, 1), log_in(&app, &second, &phone, 1));

    let mut statuses = [a.status().as_u16(), b.status().as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 422]);

    Ok(())
}

/// A confirmation's ceremony holds the credential as it was when it started. The counter is compared with the one
/// stored when the answer arrives, so that a copy of the key cannot answer with a number used meanwhile.
#[laravel::test]
async fn a_confirmation_is_refused_when_its_counter_was_used_while_it_waited(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let mut sessions = Vec::new();
    for _ in 0..3 {
        sessions.push(password_login(&app, "mari@example.com").await);
    }
    app.travel(11.minutes());
    let mut waiting = Vec::new();
    for session in &sessions {
        let started = app
            .post("/profile/confirm/passkey/options")
            .with_cookies_from(session)
            .await;
        started.assert_ok();
        waiting.push(started);
    }
    let answer = async |started: &TestResponse, counter: u32| {
        let credential = phone.get(&started.json()["publicKey"], ORIGIN, RP_ID, counter);
        app.post("/profile/confirm/passkey")
            .with_cookies_from(started)
            .json(json!({ "credential": credential }))
            .await
    };

    // A login uses 5 while the three confirmations wait.
    let login = start_login(&app, "").await;
    log_in(&app, &login, &phone, 5).await.assert_ok();
    for counter in [5, 4] {
        let response = answer(&waiting[usize::from(counter == 4)], counter).await;
        refused(&response);
        unconfirmed(&start_adding(&app, &response).await);
    }
    // The next number confirms.
    answer(&waiting[2], 6).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn two_confirmations_with_one_counter_let_one_in(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let mut sessions = Vec::new();
    for _ in 0..2 {
        sessions.push(password_login(&app, "mari@example.com").await);
    }
    app.travel(11.minutes());
    let mut answers = Vec::new();
    for session in &sessions {
        let started = app
            .post("/profile/confirm/passkey/options")
            .with_cookies_from(session)
            .await;
        let credential = phone.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
        answers.push((started, json!({ "credential": credential })));
    }

    let mut statuses = Vec::new();
    for (started, body) in answers {
        let response = app
            .post("/profile/confirm/passkey")
            .with_cookies_from(&started)
            .json(body)
            .await;
        statuses.push(response.status().as_u16());
    }
    assert_eq!(statuses, [200, 422]);

    Ok(())
}

#[laravel::test]
async fn a_passkey_that_always_says_zero_keeps_logging_in_and_confirming(app: Application) -> laravel::Result<()> {
    // A synced passkey has no counter of its own: zero every time, and not a sign of a copied key.
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;

    for _ in 0..3 {
        let started = start_login(&app, "").await;
        log_in(&app, &started, &phone, 0).await.assert_ok();
    }
    let mut session = an_old_sign_in(&app).await;
    for _ in 0..2 {
        session = confirm_with(&app, &session, &phone, 0).await;
        session.assert_ok();
    }

    Ok(())
}

#[laravel::test]
async fn a_removed_passkey_no_longer_logs_in(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    let session = password_login(&app, "mari@example.com").await;
    let id = passkeys_of(&user).await[0].id;
    app.delete(format!("/profile/passkeys/{id}"))
        .with_cookies_from(&session)
        .await
        .assert_redirect_to("/profil");
    app.post("/logout").with_cookies_from(&session).await;

    let started = start_login(&app, "").await;
    refused(&log_in(&app, &started, &phone, 1).await);

    Ok(())
}

#[laravel::test]
async fn the_login_ceremony_is_for_guests(app: Application) -> laravel::Result<()> {
    let user = mari().await?;

    for locale in Locale::ALL {
        for path in ["/login/passkey/options", "/login/passkey"] {
            app.post(locale.path(path))
                .acting_as(&user)
                .await
                .assert_redirect_to(locale.path("/profil"));
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Renaming and removing
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_passkey_can_be_renamed_and_the_page_says_so_once(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    let session = password_login(&app, "mari@example.com").await;
    let id = passkeys_of(&user).await[0].id;

    let page = app
        .put(format!("/en/profile/passkeys/{id}"))
        .with_cookies_from(&session)
        .form([("name", "  Mari's phone ")])
        .follow_redirects()
        .await;

    page.assert_inertia()
        .component("account/Profile")
        .flash("notice", "account.notice.passkey_renamed")
        .satisfies("passkeys", |list: Vec<Value>| list[0]["name"] == "Mari's phone");
    assert_eq!(passkeys_of(&user).await[0].name, "Mari's phone");

    Ok(())
}

#[laravel::test]
async fn each_rule_of_the_rename_is_enforced_and_a_refusal_changes_nothing(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    let session = password_login(&app, "mari@example.com").await;
    let id = passkeys_of(&user).await[0].id;

    // A NUL cannot be stored in a Postgres text column (it would answer 500); a newline breaks the list.
    // The API strips such characters from a name (`tidy`); the form refuses them, as a person typed them
    // by mistake or on purpose and should see the name they would have got.
    // (The framework already trims a NUL from the ends of a value; one inside is what reached Postgres.)
    for name in [
        "",
        "   ",
        &"x".repeat(61),
        "Pho\0ne",
        "\0",
        "Mari's\nphone",
        "Mari's\tphone",
    ] {
        let response = app
            .put(format!("/profile/passkeys/{id}"))
            .with_cookies_from(&session)
            .from("/profil")
            .form([("name", name)])
            .await;
        response.assert_redirect_back_with_errors(&["name"]);
        response.assert_invalid_messages(&[("name", "account.error.passkey_name")]);
    }
    assert_eq!(passkeys_of(&user).await[0].name, "Passnøkkel 1");
    // The longest name that is allowed.
    app.put(format!("/profile/passkeys/{id}"))
        .with_cookies_from(&session)
        .form([("name", "x".repeat(60))])
        .await
        .assert_redirect_to("/profil");

    Ok(())
}

#[laravel::test]
async fn removing_the_last_passkey_is_allowed_and_the_password_still_logs_in(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    let session = password_login(&app, "mari@example.com").await;
    let id = passkeys_of(&user).await[0].id;

    let page = app
        .delete(format!("/es/profile/passkeys/{id}"))
        .with_cookies_from(&session)
        .follow_redirects()
        .await;

    page.assert_inertia()
        .component("account/Profile")
        .flash("notice", "account.notice.passkey_removed")
        .satisfies("passkeys", |list: Vec<Value>| list.is_empty());
    assert!(passkeys_of(&user).await.is_empty());
    password_login(&app, "mari@example.com")
        .await
        .assert_redirect_to("/profil");

    Ok(())
}

#[laravel::test]
async fn another_accounts_passkey_is_a_404_to_rename_and_to_remove(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let mari = mari_with_a_passkey(&app, &mut phone).await?;
    kari().await?;
    let karis = password_login(&app, "kari@example.com").await;
    let id = passkeys_of(&mari).await[0].id;

    app.delete(format!("/profile/passkeys/{id}"))
        .with_cookies_from(&karis)
        .await
        .assert_status(404);
    app.put(format!("/profile/passkeys/{id}"))
        .with_cookies_from(&karis)
        .form([("name", "Mine now")])
        .await
        .assert_status(404);
    // One that is not there at all looks the same.
    app.delete("/profile/passkeys/99999")
        .with_cookies_from(&karis)
        .await
        .assert_status(404);

    let rows = passkeys_of(&mari).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].name, "Passnøkkel 1");

    Ok(())
}

#[laravel::test]
async fn the_profile_lists_only_its_own_passkeys(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    kari().await?;
    let karis = password_login(&app, "kari@example.com").await;

    app.get("/profil")
        .with_cookies_from(&karis)
        .await
        .assert_inertia()
        .satisfies("passkeys", |list: Vec<Value>| list.is_empty());

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Forged requests, floods and the account's end
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_ceremony_request_from_another_site_is_refused_without_a_token(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let user = mari_with_a_passkey(&app, &mut phone).await?;
    let session = password_login(&app, "mari@example.com").await;
    let id = passkeys_of(&user).await[0].id;
    let elsewhere = "cross-site";

    for response in [
        app.post("/login/passkey/options")
            .header("sec-fetch-site", elsewhere)
            .await,
        app.post("/login/passkey")
            .header("sec-fetch-site", elsewhere)
            .json(json!({}))
            .await,
        app.post("/profile/passkeys/options")
            .header("sec-fetch-site", elsewhere)
            .with_cookies_from(&session)
            .await,
        app.post("/profile/passkeys")
            .header("sec-fetch-site", elsewhere)
            .with_cookies_from(&session)
            .json(json!({}))
            .await,
        app.post("/profile/confirm")
            .header("sec-fetch-site", elsewhere)
            .with_cookies_from(&session)
            .json(json!({ "password": test_password() }))
            .await,
        app.post("/profile/confirm/passkey/options")
            .header("sec-fetch-site", elsewhere)
            .with_cookies_from(&session)
            .await,
        app.post("/profile/confirm/passkey")
            .header("sec-fetch-site", elsewhere)
            .with_cookies_from(&session)
            .json(json!({}))
            .await,
        app.put(format!("/profile/passkeys/{id}"))
            .header("sec-fetch-site", elsewhere)
            .with_cookies_from(&session)
            .form([("name", "Hacked")])
            .await,
        app.delete(format!("/profile/passkeys/{id}"))
            .header("sec-fetch-site", elsewhere)
            .with_cookies_from(&session)
            .await,
    ] {
        response.assert_status(403);
        assert_eq!(response.header("x-csrf-error"), Some("token-mismatch"));
    }
    assert_eq!(passkeys_of(&user).await[0].name, "Passnøkkel 1");

    Ok(())
}

#[laravel::test]
async fn the_two_login_requests_are_limited_per_address(app: Application) {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let options = async |last: u8| app.post("/login/passkey/options").with_ip([203, 0, 113, last]).await;
    // The page asks once on every visit (the autofill), so the limit is generous: twice the password form's.
    for _ in 0..60 {
        options(1).await.assert_ok();
    }
    options(1).await.assert_status(429);
    // Another address has its own count.
    options(2).await.assert_ok();

    let finish = async |last: u8| {
        app.post("/login/passkey")
            .with_ip([203, 0, 113, last])
            .json(json!({}))
            .await
    };
    for _ in 0..10 {
        refused(&finish(3).await);
    }
    let throttled = finish(3).await;
    throttled.assert_status(429);
    assert!(
        throttled.header("retry-after").is_some(),
        "the answer says when to come back"
    );
    refused(&finish(4).await);
}

#[laravel::test]
async fn the_two_requests_of_adding_a_passkey_are_limited_per_account(app: Application) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let mari = mari().await?;
    let kari = kari().await?;
    // The same address for everyone: what is counted is the signed-in account. Each has just logged in.
    let maris = password_login(&app, "mari@example.com").await;
    let karis = password_login(&app, "kari@example.com").await;
    let options = async |session: &TestResponse| {
        app.post("/profile/passkeys/options")
            .with_cookies_from(session)
            .with_ip([203, 0, 113, 5])
            .await
    };
    for _ in 0..20 {
        options(&maris).await.assert_ok();
    }
    let throttled = options(&maris).await;
    throttled.assert_status(429);
    assert!(throttled.header("retry-after").is_some());
    // Another account has its own count, from the same address.
    options(&karis).await.assert_ok();

    let finish = async |user: &User| {
        app.post("/profile/passkeys")
            .acting_as(user)
            .with_ip([203, 0, 113, 5])
            .json(json!({}))
            .await
    };
    for _ in 0..10 {
        refused(&finish(&mari).await);
    }
    finish(&mari).await.assert_status(429);
    refused(&finish(&kari).await);

    Ok(())
}

/// An application whose sessions live in the cookie, which is the framework's default driver.
fn app_with_cookie_sessions() -> Application {
    app::testing::configure().with_env("SESSION_DRIVER", "cookie").create()
}

#[laravel::test(app = app_with_cookie_sessions)]
async fn a_session_in_the_cookie_cannot_hold_a_ceremony(app: Application) -> laravel::Result<()> {
    let user = mari().await?;

    // The challenge would sit in the browser, where a copy of the cookie brings it back: both starts say no
    // (a server error that names the setting) and none is ever kept.
    let session = password_login(&app, &user.email).await;
    for path in ["/profile/passkeys/options", "/login/passkey/options"] {
        let response = if path.starts_with("/profile") {
            app.post(path).with_cookies_from(&session).await
        } else {
            app.post(path).await
        };
        response.assert_status(500);
    }

    Ok(())
}

#[laravel::test]
async fn deleting_the_account_deletes_its_passkeys_and_no_one_elses(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let mari = mari_with_a_passkey(&app, &mut phone).await?;
    let kari = kari().await?;
    let karis = password_login(&app, "kari@example.com").await;
    add(&app, &karis, &mut Authenticator::new(2)).await.assert_status(201);
    let session = password_login(&app, "mari@example.com").await;

    app.delete("/profile")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await;

    assert!(passkeys_of(&mari).await.is_empty());
    assert_eq!(passkeys_of(&kari).await.len(), 1);
    // And the database itself does it, whatever deleted the row.
    let id = kari.id as i64;
    db::query!("DELETE FROM users WHERE id = {id}").delete().await?;
    let left = db::query!("SELECT COUNT(*) FROM passkeys")
        .scalar::<i64>()
        .await?
        .unwrap_or(0);
    assert_eq!(left, 0);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The relying party, and the index the login lookup uses
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_relying_party_is_the_sites_host_and_origin_and_takes_extra_origins(
    app: Application,
) -> laravel::Result<()> {
    use app::config::passkeys::Passkeys;
    let config = |rp_id: &str, origin: &str, extra: &[&str]| Passkeys {
        rp_id: rp_id.to_owned(),
        origin: origin.to_owned(),
        rp_name: "TurLink".to_owned(),
        extra_origins: extra.iter().map(|origin| (*origin).to_owned()).collect(),
        android_package: None,
        android_fingerprints: Vec::new(),
        apple_app_ids: Vec::new(),
    };

    let site = passkeys::build(&config("turlink.no", "https://turlink.no", &[]))?;
    assert_eq!(site.get_allowed_origins().len(), 1);
    // The Android app's origin joins the site's.
    let with_app = passkeys::build(&config(
        "turlink.no",
        "https://turlink.no",
        &["android:apk-key-hash:abc-DEF_123"],
    ))?;
    let origins: Vec<_> = with_app.get_allowed_origins().iter().map(|url| url.as_str()).collect();
    assert_eq!(origins, ["https://turlink.no/", "android:apk-key-hash:abc-DEF_123"]);
    // The Docker copy: `localhost`, with a port in the origin and none in the ID.
    passkeys::build(&config("localhost", "http://localhost:8140", &[]))?;

    // An ID that is not a domain of the origin, and an origin that is not an address, are the server's own mistake.
    assert!(passkeys::build(&config("evil.example", "https://turlink.no", &[])).is_err());
    assert!(passkeys::build(&config("turlink.no", "not an origin", &[])).is_err());
    assert!(passkeys::build(&config("turlink.no", "https://turlink.no", &["no origin"])).is_err());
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
async fn the_lookups_of_passkeys_are_served_by_their_indexes(app: Application) -> laravel::Result<()> {
    mari().await?;
    // Enough rows that a scan of the table would cost more than the index: 2,000 accounts with ten passkeys each.
    db::query!(
        "INSERT INTO users (name, username, email, password, created_at, updated_at) \
         SELECT 'Person ' || n, 'p' || n, 'p' || n || '@example.com', 'x', now(), now() FROM generate_series(1, 2000) n"
    )
    .insert()
    .await?;
    db::query!(
        "INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, created_at, updated_at) \
         SELECT u.id, gen_random_uuid(), convert_to('credential-' || u.id || '-' || k, 'UTF8'), '{{}}'::jsonb, 'Key', now(), now() \
         FROM users u, generate_series(1, 10) k"
    )
    .insert()
    .await?;
    db::query!("ANALYZE passkeys").statement().await?;

    for (what, plan, index) in [
        (
            "which passkey a login answers with",
            plan!(
                "EXPLAIN SELECT * FROM passkeys WHERE credential_id = convert_to('credential-1500-7', 'UTF8') LIMIT 1"
            ),
            "passkeys_credential_id_unique",
        ),
        (
            "is the credential taken",
            plan!("EXPLAIN SELECT 1 FROM passkeys WHERE credential_id = convert_to('credential-1500-7', 'UTF8')"),
            "passkeys_credential_id_unique",
        ),
        (
            "an account's passkeys, for the profile and for the exclusions",
            plan!("EXPLAIN SELECT * FROM passkeys WHERE user_id = 1500 ORDER BY id"),
            "passkeys_user_id_index",
        ),
    ] {
        assert!(plan.contains(index), "{what}: expected {index}, got\n{plan}");
        assert!(!plan.contains("Seq Scan"), "{what} scans the table:\n{plan}");
    }
    let _ = app;

    Ok(())
}
