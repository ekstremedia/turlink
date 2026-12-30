//! The server side of the mobile app (`/api`, `.well-known`): logging in with a passkey or a password,
//! the bearer token that follows, and the account's passkeys from the app
//! (`src/http/handlers/api/`, `src/http/guards.rs`, `src/models/api_token.rs`, `docs/passkeys.md`).
//!
//! The ceremonies run end to end against the software authenticator in `tests/support`, with the origin an
//! Android app reports (`android:apk-key-hash:…`), so the server's checks are the library's own and not a
//! stub's. Every person, token and credential is made up.

mod support;

use app::mail::{Change, SecurityMail};
use app::models::{ApiToken, Passkey, User};
use app::support::Locale;
use app::support::passkeys;
use app::testing::ANDROID_ORIGIN;
use laravel::db;
use laravel::mail;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use support::accounts::{kari, mari, test_password};
use support::{Authenticator, b64, rival};

const RP_ID: &str = "turlink.no";
/// The origin of the site itself: one relying party serves the browser and the app.
const SITE_ORIGIN: &str = "https://turlink.no";
const KEY_ERROR: &str = "account.error.passkey";
const UNAUTHENTICATED: &str = "api.error.unauthenticated";

// ---------------------------------------------------------------------------------------------
// People, tokens and the two ceremonies as the app runs them
// ---------------------------------------------------------------------------------------------

/// The token an answer to a login holds.
fn token_of(response: &TestResponse) -> String {
    response.json()["token"]
        .as_str()
        .expect("the answer holds a token")
        .to_owned()
}

/// The first login on a device: email and password, answered with a token.
async fn login_token(app: &Application, email: &str) -> String {
    let response = app
        .post("/api/auth/login")
        .json(json!({ "email": email, "password": test_password(), "device": "Pixel 9" }))
        .await;
    response.assert_ok();

    token_of(&response)
}

/// The app adds `device` as a passkey with the origin it reports; returns the answer of the second request.
async fn add(app: &Application, token: &str, device: &mut Authenticator, origin: &str) -> TestResponse {
    let started = app.post("/api/passkeys/options").token(token).await;
    started.assert_ok();
    let options = started.json()["publicKey"].clone();
    let credential = device.create(&options, origin, RP_ID);

    app.post("/api/passkeys")
        .token(token)
        .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential, "name": "Pixel 9" }))
        .await
}

/// The app asks for login options: no account is known yet.
async fn start_login(app: &Application) -> TestResponse {
    app.post("/api/auth/passkey/options").await
}

/// What the app sends to finish `started` as `device`, which says `origin` and `counter`.
fn login_body(started: &TestResponse, device: &Authenticator, origin: &str, counter: u32) -> Value {
    let options = started.json()["publicKey"].clone();

    json!({
        "ceremony": started.json()["ceremony"],
        "credential": device.get(&options, origin, RP_ID, counter),
        "device": "Pixel 9",
    })
}

async fn log_in(
    app: &Application,
    started: &TestResponse,
    device: &Authenticator,
    origin: &str,
    counter: u32,
) -> TestResponse {
    app.post("/api/auth/passkey")
        .json(login_body(started, device, origin, counter))
        .await
}

/// Mari with one passkey, made in the app, and the token she made it with.
async fn mari_with_a_passkey(app: &Application, device: &mut Authenticator) -> laravel::Result<(User, String)> {
    let user = mari().await?;
    let token = login_token(app, "mari@example.com").await;
    add(app, &token, device, ANDROID_ORIGIN).await.assert_status(201);

    Ok((user, token))
}

fn refused(response: &TestResponse) {
    response.assert_invalid_messages(&[("credential", KEY_ERROR)]);
    response.assert_status(422);
}

/// The answer sets no cookie: `/api` has no session.
fn stateless(response: &TestResponse) {
    response.assert_header_missing("set-cookie");
}

async fn tokens() -> Vec<ApiToken> {
    ApiToken::query().get().await.expect("the tokens can be listed")
}

async fn passkeys_of(user: &User) -> Vec<Passkey> {
    Passkey::of(user.id).await.expect("the passkeys can be listed")
}

/// The account as every answer under `/api` shows it: its number and the three things the person typed.
fn app_user(user: &User) -> Value {
    json!({ "id": user.id, "name": user.name, "username": user.username, "email": user.email })
}

fn sha256_hex(text: &str) -> String {
    Sha256::digest(text).iter().map(|byte| format!("{byte:02x}")).collect()
}

// ---------------------------------------------------------------------------------------------
// /.well-known: which apps may use the site's passkeys
// ---------------------------------------------------------------------------------------------

/// An application whose Android and iOS apps are configured, as `.env` does in production.
fn app_with_mobile_apps() -> Application {
    app::testing::configure()
        .with_envs([
            ("PASSKEY_ANDROID_PACKAGE", "no.turlink.app"),
            (
                "PASSKEY_ANDROID_FINGERPRINTS",
                "14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:16:A0:83:42:E6:1D:BE:A8:8A:04:96:B2:3F:CF:44:E5,\
                 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
            ),
            ("PASSKEY_APPLE_APP_IDS", "ABCDE12345.no.turlink.app"),
        ])
        .create()
}

#[laravel::test]
async fn the_well_known_files_answer_404_until_they_are_configured(app: Application) {
    for path in [
        "/.well-known/assetlinks.json",
        "/.well-known/apple-app-site-association",
    ] {
        let response = app.get(path).await;

        response.assert_status(404);
        stateless(&response);
    }
}

#[laravel::test(app = app_with_mobile_apps)]
async fn the_asset_links_name_the_android_app_and_its_certificates(app: Application) {
    let response = app.get("/.well-known/assetlinks.json").await;

    response.assert_ok();
    response.assert_header_contains("content-type", "application/json");
    assert_eq!(
        response.json(),
        json!([{
            "relation": [
                "delegate_permission/common.get_login_creds",
                "delegate_permission/common.handle_all_urls",
            ],
            "target": {
                "namespace": "android_app",
                "package_name": "no.turlink.app",
                "sha256_cert_fingerprints": [
                    "14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:16:A0:83:42:E6:1D:BE:A8:8A:04:96:B2:3F:CF:44:E5",
                    "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
                ],
            },
        }])
    );
}

#[laravel::test(app = app_with_mobile_apps)]
async fn the_association_file_names_the_ios_app_for_web_credentials_and_for_shared_trips(app: Application) {
    let response = app.get("/.well-known/apple-app-site-association").await;

    response.assert_ok();
    response.assert_header_contains("content-type", "application/json");
    // Only the page of a share opens the app, in each language: every other address stays in the browser.
    assert_eq!(
        response.json(),
        json!({
            "applinks": {
                "details": [{
                    "appIDs": ["ABCDE12345.no.turlink.app"],
                    "components": [{ "/": "/t/*" }, { "/": "/nn/t/*" }, { "/": "/en/t/*" }, { "/": "/es/t/*" }],
                }],
            },
            "webcredentials": { "apps": ["ABCDE12345.no.turlink.app"] },
        })
    );
}

#[laravel::test(app = app_with_mobile_apps)]
async fn the_well_known_files_are_cacheable_public_pages_with_no_cookie(app: Application) {
    for path in [
        "/.well-known/assetlinks.json",
        "/.well-known/apple-app-site-association",
    ] {
        let response = app.get(path).await;

        response.assert_ok();
        stateless(&response);
        response.assert_header_contains("cache-control", "public");
        response.assert_header_contains("cache-control", "max-age=3600");
        let etag = response.header("etag").expect("an ETag").to_owned();

        // A revalidation is an empty 304.
        let again = app.get(path).header("if-none-match", etag.as_str()).await;
        again.assert_status(304);
        assert!(again.text().is_empty());
    }
}

#[laravel::test]
async fn a_package_without_a_certificate_is_not_enough_for_the_asset_links() {
    use app::config::passkeys::Passkeys;
    let config = |package: Option<&str>, fingerprints: &[&str], apple: &[&str]| Passkeys {
        rp_id: RP_ID.to_owned(),
        origin: SITE_ORIGIN.to_owned(),
        rp_name: "TurLink".to_owned(),
        extra_origins: Vec::new(),
        android_package: package.map(str::to_owned),
        android_fingerprints: fingerprints.iter().map(|text| (*text).to_owned()).collect(),
        apple_app_ids: apple.iter().map(|text| (*text).to_owned()).collect(),
    };

    assert!(config(Some("no.turlink.app"), &[], &[]).asset_links().is_none());
    assert!(config(None, &["AA:BB"], &[]).asset_links().is_none());
    assert!(config(Some(""), &["AA:BB"], &[]).asset_links().is_none());
    assert!(config(Some("no.turlink.app"), &["AA:BB"], &[]).asset_links().is_some());
    assert!(config(None, &[], &[]).app_site_association().is_none());
    assert!(
        config(None, &[], &["ABCDE12345.no.turlink.app"])
            .app_site_association()
            .is_some()
    );
}

// ---------------------------------------------------------------------------------------------
// The app's origin
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_relying_party_takes_the_android_origin_beside_the_sites(app: Application) -> laravel::Result<()> {
    let origins: Vec<_> = passkeys::relying_party()?
        .get_allowed_origins()
        .iter()
        .map(|origin| origin.as_str().to_owned())
        .collect();

    // The hash is case sensitive base64url, and the library keeps it exactly as `.env` has it.
    assert_eq!(origins, [format!("{SITE_ORIGIN}/"), ANDROID_ORIGIN.to_owned()]);
    let _ = app;

    Ok(())
}

#[laravel::test]
async fn the_apps_origin_and_the_sites_both_finish_a_ceremony_of_the_one_relying_party(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let token = login_token(&app, "mari@example.com").await;

    // A passkey made in the app logs in from the browser's origin, and one made in the browser, in the app.
    let mut phone = Authenticator::new(1);
    add(&app, &token, &mut phone, ANDROID_ORIGIN).await.assert_status(201);
    let mut laptop = Authenticator::new(2);
    add(&app, &token, &mut laptop, SITE_ORIGIN).await.assert_status(201);

    log_in(&app, &start_login(&app).await, &phone, SITE_ORIGIN, 1)
        .await
        .assert_ok();
    log_in(&app, &start_login(&app).await, &laptop, ANDROID_ORIGIN, 1)
        .await
        .assert_ok();

    Ok(())
}

#[laravel::test]
async fn an_answer_for_another_origin_or_relying_party_is_refused(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let before = tokens().await.len();

    // Another app's hash, the same hash in another case, one more character, another site, and a lie about the relying party.
    let altered = ANDROID_ORIGIN.to_lowercase();
    let longer = format!("{ANDROID_ORIGIN}A");
    for origin in [
        "android:apk-key-hash:b3RoZXItYXBwLWNlcnRpZmljYXRlLWhhc2gtMDAwMDAwMDA",
        altered.as_str(),
        longer.as_str(),
        "https://evil.example",
        "https://turlink.no.evil.example",
        "http://turlink.no",
    ] {
        let started = start_login(&app).await;
        refused(&log_in(&app, &started, &phone, origin, 1).await);
    }
    let started = start_login(&app).await;
    let options = started.json()["publicKey"].clone();
    let lying = json!({
        "ceremony": started.json()["ceremony"],
        "credential": phone.get(&options, ANDROID_ORIGIN, "evil.example", 1),
    });
    refused(&app.post("/api/auth/passkey").json(lying).await);

    // Nor may a passkey be made for another origin.
    let token = login_token(&app, "mari@example.com").await;
    let before_passkeys = passkeys_of(&mari_row().await?).await.len();
    refused(&add(&app, &token, &mut Authenticator::new(2), "https://evil.example").await);
    refused(&add(&app, &token, &mut Authenticator::new(2), &altered).await);
    assert_eq!(passkeys_of(&mari_row().await?).await.len(), before_passkeys);

    // No token was made by any of them (the one more is the password login just above).
    assert_eq!(tokens().await.len(), before + 1);

    Ok(())
}

/// Mari as the database has her now.
async fn mari_row() -> laravel::Result<User> {
    User::first_where(User::email.eq("mari@example.com"))
        .await?
        .ok_or_else(|| laravel::Error::msg("Mari is not there"))
}

// ---------------------------------------------------------------------------------------------
// Logging in with a passkey
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_login_options_carry_a_ceremony_id_and_name_no_account(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;

    let started = start_login(&app).await;
    started.assert_ok();
    stateless(&started);
    let options = &started.json()["publicKey"];

    let ceremony = started.json()["ceremony"].as_str().expect("a ceremony id").to_owned();
    assert_eq!(ceremony.len(), 40);
    assert!(ceremony.bytes().all(|byte| byte.is_ascii_alphanumeric()));
    assert_ne!(
        started.json()["ceremony"],
        start_login(&app).await.json()["ceremony"],
        "every start has its own id"
    );
    assert_eq!(options["rpId"], RP_ID);
    assert_eq!(options["userVerification"], "required");
    assert_eq!(options["timeout"], 300_000);
    // No email was asked for, so no credential is named and nothing says who has an account.
    assert!(options["allowCredentials"].as_array().is_none_or(Vec::is_empty));

    Ok(())
}

#[laravel::test]
async fn security_mail_marks_each_new_app_passkey_and_successful_login_once(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let mut device = Authenticator::new(1);
    let (user, _) = mari_with_a_passkey(&app, &mut device).await?;
    let started = start_login(&app).await;
    started.assert_ok();
    mail.assert_queued_times::<SecurityMail>(2);
    mail.assert_queued_where::<SecurityMail>(|m| {
        m.has_to(&user.email) && m.mailable().change == Change::PasskeyAdded && m.mailable().locale == Locale::Nb
    });

    log_in(&app, &started, &device, ANDROID_ORIGIN, 1).await.assert_ok();
    let messages = mail.queued::<SecurityMail>();
    assert_eq!(messages.len(), 3);
    assert_eq!(messages[2].mailable().change, Change::SignIn);
    assert_eq!(messages[2].mailable().locale, Locale::Nb);
    assert!(messages[2].has_to(&user.email));

    Ok(())
}

#[laravel::test]
async fn a_passkey_logs_in_to_a_token_and_the_token_to_the_account(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let (mari, _) = mari_with_a_passkey(&app, &mut phone).await?;
    kari().await?;

    let started = start_login(&app).await;
    let answer = log_in(&app, &started, &phone, ANDROID_ORIGIN, 1).await;

    answer.assert_ok();
    stateless(&answer);
    answer.assert_header_contains("cache-control", "no-store");
    assert_eq!(answer.json()["user"], app_user(&mari));
    let token = token_of(&answer);
    app.get("/api/me")
        .token(&token)
        .await
        .assert_json_path("user.username", "mari");

    // The login wrote down the counter and the use, and named the token by the device.
    let rows = passkeys_of(&mari).await;
    assert!(rows[0].last_used_at.is_some());
    assert!(tokens().await.iter().any(|row| row.name.as_deref() == Some("Pixel 9")));

    Ok(())
}

#[laravel::test]
async fn a_counter_that_does_not_go_up_refuses_the_login_and_one_that_is_always_zero_does_not(
    app: Application,
) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let mut synced = Authenticator::new(2);
    add(
        &app,
        &login_token(&app, "mari@example.com").await,
        &mut synced,
        ANDROID_ORIGIN,
    )
    .await
    .assert_status(201);

    log_in(&app, &start_login(&app).await, &phone, ANDROID_ORIGIN, 5)
        .await
        .assert_ok();
    // A copied key shows as a counter that did not go up.
    refused(&log_in(&app, &start_login(&app).await, &phone, ANDROID_ORIGIN, 5).await);
    refused(&log_in(&app, &start_login(&app).await, &phone, ANDROID_ORIGIN, 3).await);
    // Synced passkeys keep no counter: zero every time is allowed.
    for _ in 0..2 {
        log_in(&app, &start_login(&app).await, &synced, ANDROID_ORIGIN, 0)
            .await
            .assert_ok();
    }

    Ok(())
}

#[laravel::test]
async fn a_ceremony_id_is_used_once_even_by_a_failed_answer(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;

    // A right answer, then the same answer again.
    let started = start_login(&app).await;
    log_in(&app, &started, &phone, ANDROID_ORIGIN, 1).await.assert_ok();
    refused(&log_in(&app, &started, &phone, ANDROID_ORIGIN, 2).await);

    // A wrong answer spends the id too, so the right one after it is too late.
    let started = start_login(&app).await;
    refused(&log_in(&app, &started, &phone, "https://evil.example", 3).await);
    refused(&log_in(&app, &started, &phone, ANDROID_ORIGIN, 3).await);

    Ok(())
}

#[laravel::test]
async fn a_ceremony_id_runs_out_after_five_minutes(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let (_, token) = mari_with_a_passkey(&app, &mut phone).await?;

    // Two ceremonies begun together, one of them answered five seconds before its five minutes are up and the
    // other five seconds after: the line is where the lifetime is, not near it. (One second each side was
    // tried, and a busy machine running the whole suite took longer than that between the two requests.)
    let in_time = start_login(&app).await;
    let too_late = start_login(&app).await;
    app.travel(295.seconds());
    log_in(&app, &in_time, &phone, ANDROID_ORIGIN, 1).await.assert_ok();
    app.travel(10.seconds());
    refused(&log_in(&app, &too_late, &phone, ANDROID_ORIGIN, 2).await);

    // The same for adding a passkey.
    let in_time = app.post("/api/passkeys/options").token(&token).await;
    let too_late = app.post("/api/passkeys/options").token(&token).await;
    app.travel(295.seconds());
    let answer = |options: &TestResponse, seed| {
        let credential = Authenticator::new(seed).create(&options.json()["publicKey"], ANDROID_ORIGIN, RP_ID);
        app.post("/api/passkeys")
            .token(&token)
            .json(json!({ "ceremony": options.json()["ceremony"], "credential": credential }))
    };
    answer(&in_time, 2).await.assert_status(201);
    app.travel(10.seconds());
    refused(&answer(&too_late, 3).await);

    Ok(())
}

#[laravel::test]
async fn an_unknown_or_misshapen_ceremony_id_is_refused_and_neither_kind_of_id_finishes_the_other(
    app: Application,
) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let (_, token) = mari_with_a_passkey(&app, &mut phone).await?;
    let started = start_login(&app).await;
    let credential = phone.get(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID, 1);

    for ceremony in [
        json!("x".repeat(40)),
        json!(""),
        json!("short"),
        json!("a".repeat(5_000)),
        json!(" ../../etc"),
        json!(null),
        json!(7),
    ] {
        refused(
            &app.post("/api/auth/passkey")
                .json(json!({ "ceremony": ceremony, "credential": credential }))
                .await,
        );
    }

    // The id of a login ceremony finds nothing in the registrations, and is not spent by trying.
    let new_device_options = app.post("/api/passkeys/options").token(&token).await;
    let mut laptop = Authenticator::new(2);
    let attestation = laptop.create(&new_device_options.json()["publicKey"], ANDROID_ORIGIN, RP_ID);
    refused(
        &app.post("/api/passkeys")
            .token(&token)
            .json(json!({ "ceremony": started.json()["ceremony"], "credential": attestation }))
            .await,
    );
    log_in(&app, &started, &phone, ANDROID_ORIGIN, 1).await.assert_ok();

    // And the other way: the id of a registration finds nothing in the logins, even with an assertion that
    // is right in every other way, and is not spent by trying.
    let login_options = start_login(&app).await;
    let assertion = phone.get(&login_options.json()["publicKey"], ANDROID_ORIGIN, RP_ID, 2);
    let before = tokens().await.len();
    refused(
        &app.post("/api/auth/passkey")
            .json(json!({ "ceremony": new_device_options.json()["ceremony"], "credential": assertion }))
            .await,
    );
    assert_eq!(tokens().await.len(), before, "no token came of it");
    app.post("/api/passkeys")
        .token(&token)
        .json(json!({ "ceremony": new_device_options.json()["ceremony"], "credential": attestation }))
        .await
        .assert_status(201);

    Ok(())
}

/// An application whose cache is the database, where `get` and `forget` are two round trips: the gap two
/// requests with one ceremony id can both read the state in. (The in-memory cache of the other tests answers
/// each without yielding, so two requests there never interleave between the two, and a test of "taken twice
/// at once" on it could not fail: there is none.)
fn app_with_database_cache() -> Application {
    app::testing::configure().with_env("CACHE_STORE", "database").create()
}

/// Twenty times, two takes of one ceremony id at once: exactly one gets the state.
async fn assert_one_of_two_concurrent_takes_wins() -> laravel::Result<()> {
    use app::support::passkeys::{Ceremony, begin_for_app, finish_for_app};

    for _ in 0..20 {
        let id = begin_for_app(Ceremony::Login, "state".to_owned()).await?;

        let (first, second) = tokio::join!(
            finish_for_app::<String>(Ceremony::Login, &id),
            finish_for_app::<String>(Ceremony::Login, &id)
        );

        let taken = [first?, second?];
        assert_eq!(taken.iter().flatten().count(), 1, "{taken:?}");
        assert!(finish_for_app::<String>(Ceremony::Login, &id).await?.is_none());
    }

    Ok(())
}

#[laravel::test(app = app_with_database_cache)]
async fn a_ceremony_taken_twice_at_once_from_the_database_cache_is_given_once(app: Application) -> laravel::Result<()> {
    let _ = app;

    assert_one_of_two_concurrent_takes_wins().await
}

#[laravel::test(app = app_with_database_cache)]
async fn two_concurrent_logins_with_one_ceremony_id_let_only_one_in(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;

    for _ in 0..5 {
        let before = tokens().await.len();
        let started = start_login(&app).await;
        // A passkey that keeps no counter (a synced one) is the case where nothing but the ceremony's
        // single use stops a second answer: a counter that must go up would refuse it anyway.
        let body = login_body(&started, &phone, ANDROID_ORIGIN, 0);

        // From two addresses, so that the two requests share no counter of the limiter to queue on.
        let finish = async |last: u8| {
            app.post("/api/auth/passkey")
                .with_ip([203, 0, 113, last])
                .json(body.clone())
                .await
        };
        let (first, second) = tokio::join!(finish(1), finish(2));

        let statuses = [first.status().as_u16(), second.status().as_u16()];
        assert_eq!(
            statuses.iter().filter(|status| **status == 200).count(),
            1,
            "{statuses:?}"
        );
        assert_eq!(
            statuses.iter().filter(|status| **status == 422).count(),
            1,
            "{statuses:?}"
        );
        assert_eq!(tokens().await.len(), before + 1, "one token, however many answers");
    }

    Ok(())
}

/// Not a detector by itself: both requests are the same account's, so the per-account limiter's one row queues
/// them and they hardly ever interleave between the cache's `get` and `forget` (a mutation that ignores the
/// delete's answer leaves it green). The function-level test and the login test above, whose requests
/// come from two addresses, are what catch that; this one pins the outcome a registration is promised.
#[laravel::test(app = app_with_database_cache)]
async fn two_concurrent_registrations_with_one_ceremony_id_add_one_passkey(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let token = login_token(&app, "mari@example.com").await;
    // The first use of a token writes its date: do it now, so that the two requests below do the same work.
    app.get("/api/me").token(&token).await.assert_ok();

    // Four rounds of two: the route's limit is ten additions a minute.
    for seed in 1..=4 {
        let started = app.post("/api/passkeys/options").token(&token).await;
        let credential = Authenticator::new(seed).create(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID);
        let body = json!({ "ceremony": started.json()["ceremony"], "credential": credential });

        let finish = async |last: u8| {
            app.post("/api/passkeys")
                .token(&token)
                .with_ip([203, 0, 113, last])
                .json(body.clone())
                .await
        };
        let (first, second) = tokio::join!(finish(1), finish(2));

        let statuses = [first.status().as_u16(), second.status().as_u16()];
        assert_eq!(
            statuses.iter().filter(|status| **status == 201).count(),
            1,
            "{statuses:?}"
        );
        assert_eq!(
            statuses.iter().filter(|status| **status == 422).count(),
            1,
            "{statuses:?}"
        );
        assert_eq!(passkeys_of(&user).await.len(), usize::from(seed));
    }

    Ok(())
}

#[laravel::test]
async fn every_way_of_failing_is_the_same_answer(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let stranger = Authenticator::new(9);
    let mut answers = Vec::new();

    // A passkey the server never saw, one that carries no user handle, and one for another handle.
    let mut unknown = Authenticator::new(9);
    unknown.handle = vec![7; 16];
    answers.push(log_in(&app, &start_login(&app).await, &unknown, ANDROID_ORIGIN, 1).await);
    let mut no_handle = Authenticator::new(1);
    no_handle.handle = phone.handle.clone();
    no_handle.sends_handle = false;
    answers.push(log_in(&app, &start_login(&app).await, &no_handle, ANDROID_ORIGIN, 1).await);
    let mut wrong_handle = Authenticator::new(1);
    wrong_handle.handle = vec![7; 16];
    answers.push(log_in(&app, &start_login(&app).await, &wrong_handle, ANDROID_ORIGIN, 1).await);
    // Someone else's key under this credential id and handle.
    let forger = Authenticator {
        id: phone.id.clone(),
        handle: phone.handle.clone(),
        ..stranger
    };
    answers.push(log_in(&app, &start_login(&app).await, &forger, ANDROID_ORIGIN, 1).await);
    // A device that never checks the person.
    let mut careless = Authenticator::new(1).without_user_verification();
    careless.handle = phone.handle.clone();
    answers.push(log_in(&app, &start_login(&app).await, &careless, ANDROID_ORIGIN, 1).await);
    // Nothing to answer with at all, and bodies that are not a login.
    let started = start_login(&app).await;
    answers.push(
        app.post("/api/auth/passkey")
            .json(json!({ "ceremony": started.json()["ceremony"] }))
            .await,
    );
    answers.push(app.post("/api/auth/passkey").json(json!({})).await);
    answers.push(app.post("/api/auth/passkey").json(json!("text")).await);

    for answer in &answers {
        refused(answer);
        assert_eq!(answer.json(), answers[0].json(), "no answer tells another apart");
        assert!(!answer.text().contains("token"));
        stateless(answer);
    }

    Ok(())
}

/// The password is changed between a passkey login's read of the account and its token. No token follows, and the
/// refusal is still the passkey login's own, which is what the app reads (`docs/passkeys.md`).
///
/// A test has one connection, so no second session can change the row in that gap. Instead `users` becomes a view
/// whose password reads differently each time, which is what the gap looks like from the server.
#[laravel::test]
async fn a_password_changed_during_a_passkey_login_refuses_it_as_a_passkey_login(
    app: Application,
) -> laravel::Result<()> {
    let mut device = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut device).await?;
    let started = start_login(&app).await;
    db::query!(
        "DO $$ BEGIN
             CREATE SEQUENCE reads;
             ALTER TABLE users RENAME TO accounts_behind;
             EXECUTE (SELECT format('CREATE VIEW users AS SELECT %s FROM accounts_behind', string_agg(
                 CASE WHEN column_name = 'password'
                      THEN '(password || nextval(''reads''))::varchar(255) AS password'
                      ELSE quote_ident(column_name) END, ', ' ORDER BY ordinal_position))
               FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'accounts_behind');
         END $$"
    )
    .statement()
    .await?;

    let response = log_in(&app, &started, &device, ANDROID_ORIGIN, 1).await;

    refused(&response);
    // The one the passkey was added with.
    assert_eq!(tokens().await.len(), 1);

    Ok(())
}

#[laravel::test]
async fn removing_a_passkey_stops_it_logging_in_but_not_the_tokens_already_issued(
    app: Application,
) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let (mari, token) = mari_with_a_passkey(&app, &mut phone).await?;
    let issued = token_of(&log_in(&app, &start_login(&app).await, &phone, ANDROID_ORIGIN, 1).await);
    let id = passkeys_of(&mari).await[0].id;

    app.delete(format!("/api/passkeys/{id}"))
        .token(&token)
        .await
        .assert_status(204);

    refused(&log_in(&app, &start_login(&app).await, &phone, ANDROID_ORIGIN, 2).await);
    for token in [&token, &issued] {
        app.get("/api/me").token(token).await.assert_ok();
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Adding a passkey from the app, and the account's list
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_registration_options_ask_for_a_discoverable_credential_with_user_verification_and_no_attestation(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let token = login_token(&app, "mari@example.com").await;

    let started = app.post("/api/passkeys/options").token(&token).await;
    started.assert_ok();
    stateless(&started);
    let options = &started.json()["publicKey"];

    assert_eq!(started.json()["ceremony"].as_str().map(str::len), Some(40));
    assert_eq!(options["rp"], json!({ "name": "TurLink", "id": RP_ID }));
    assert_eq!(options["user"]["name"], "mari@example.com");
    assert_eq!(options["user"]["displayName"], "Mari Eksempel");
    assert_eq!(options["attestation"], "none");
    assert_eq!(options["authenticatorSelection"]["residentKey"], "required");
    assert_eq!(options["authenticatorSelection"]["userVerification"], "required");
    assert_eq!(options["timeout"], 300_000);
    assert!(options.get("excludeCredentials").is_none());

    // After one passkey the next ceremony names it, so the same device is not offered twice.
    let mut phone = Authenticator::new(1);
    add(&app, &token, &mut phone, ANDROID_ORIGIN).await.assert_status(201);
    let second = app.post("/api/passkeys/options").token(&token).await;
    assert_eq!(
        second.json()["publicKey"]["excludeCredentials"][0]["id"],
        support::b64(&phone.id)
    );
    // And it carries the one handle the account's passkeys have.
    assert_eq!(second.json()["publicKey"]["user"]["id"], support::b64(&phone.handle));

    Ok(())
}

#[laravel::test]
async fn adding_a_passkey_keeps_the_key_and_the_list_shows_it_without_any(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let token = login_token(&app, "mari@example.com").await;
    let mut phone = Authenticator::new(1);

    let added = add(&app, &token, &mut phone, ANDROID_ORIGIN).await;
    added.assert_status(201);
    stateless(&added);
    let passkey = &added.json()["passkey"];
    assert_eq!(passkey["name"], "Pixel 9");
    assert_eq!(passkey["last_used_at"], Value::Null);

    let rows = passkeys_of(&user).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].credential_id, phone.id);
    assert_eq!(rows[0].user_handle.as_bytes().as_slice(), phone.handle.as_slice());

    let list = app.get("/api/passkeys").token(&token).await;
    list.assert_ok();
    let entry = &list.json()["passkeys"][0];
    let mut keys: Vec<_> = entry.as_object().expect("an object").keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["created_at", "id", "last_used_at", "name"]);
    assert_eq!(entry["id"], passkey["id"]);
    assert!(!list.text().contains(&support::b64(&phone.id)), "no credential id");

    Ok(())
}

#[laravel::test]
async fn a_name_is_trimmed_a_missing_one_is_numbered_and_a_long_one_does_not_spend_the_ceremony(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    let token = login_token(&app, "mari@example.com").await;

    // Sixty characters are allowed, with the spaces around them gone.
    let started = app.post("/api/passkeys/options").token(&token).await;
    let credential = Authenticator::new(1).create(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID);
    let sixty = "n".repeat(60);
    let ceremony = started.json()["ceremony"].clone();
    let too_long = app
        .post("/api/passkeys")
        .token(&token)
        .json(json!({ "ceremony": ceremony, "credential": credential, "name": "n".repeat(61) }))
        .await;
    too_long.assert_invalid_messages(&[("name", "account.error.passkey_name")]);
    too_long.assert_status(422);
    assert!(passkeys_of(&user).await.is_empty());

    // The same ceremony still finishes: the refusal did not spend it.
    let kept = app
        .post("/api/passkeys")
        .token(&token)
        .json(
            json!({ "ceremony": started.json()["ceremony"], "credential": credential, "name": format!("  {sixty} ") }),
        )
        .await;
    kept.assert_status(201);
    assert_eq!(kept.json()["passkey"]["name"], sixty.as_str());

    // Control characters (a NUL would be a 500 from the database) are dropped before the name is counted
    // or kept, and a name of nothing else is no name.
    let started = app.post("/api/passkeys/options").token(&token).await;
    let credential = Authenticator::new(4).create(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID);
    let tidy = app
        .post("/api/passkeys")
        .token(&token)
        .json(
            json!({ "ceremony": started.json()["ceremony"], "credential": credential, "name": "Pi\u{0}xel\n 9\u{7}" }),
        )
        .await;
    tidy.assert_status(201);
    assert_eq!(tidy.json()["passkey"]["name"], "Pixel 9");

    // No name, a blank one and one of control characters only are numbered after the ones the account has.
    for (seed, name) in [(2, Value::Null), (3, json!("   ")), (5, json!("\u{0}\u{1b}"))] {
        let started = app.post("/api/passkeys/options").token(&token).await;
        let credential = Authenticator::new(seed).create(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID);
        let answer = app
            .post("/api/passkeys")
            .token(&token)
            .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential, "name": name }))
            .await;
        answer.assert_status(201);
    }
    let names: Vec<_> = passkeys_of(&user).await.into_iter().map(|row| row.name).collect();
    assert_eq!(
        names,
        [
            sixty.as_str(),
            "Pixel 9",
            "Passnøkkel 3",
            "Passnøkkel 4",
            "Passnøkkel 5"
        ]
    );

    Ok(())
}

#[laravel::test]
async fn a_credential_that_another_account_holds_cannot_be_added_to_a_second_account(
    app: Application,
) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let (mari, _) = mari_with_a_passkey(&app, &mut phone).await?;
    let kari = kari().await?;
    let karis = login_token(&app, "kari@example.com").await;

    // The same device (same credential id) is offered to Kari: refused, and Mari keeps hers.
    refused(&add(&app, &karis, &mut Authenticator::new(1), ANDROID_ORIGIN).await);
    assert!(passkeys_of(&kari).await.is_empty());
    assert_eq!(passkeys_of(&mari).await.len(), 1);
    log_in(&app, &start_login(&app).await, &phone, ANDROID_ORIGIN, 1)
        .await
        .assert_json_path("user.username", "mari");

    Ok(())
}

#[laravel::test]
async fn a_registration_started_by_one_account_does_not_finish_for_another(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let maris = login_token(&app, "mari@example.com").await;
    let karis = login_token(&app, "kari@example.com").await;

    let started = app.post("/api/passkeys/options").token(&maris).await;
    let credential = Authenticator::new(1).create(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID);
    // Kari's token with Mari's ceremony: the state names Mari.
    let stolen = app
        .post("/api/passkeys")
        .token(&karis)
        .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential }))
        .await;

    refused(&stolen);
    assert!(passkeys_of(&kari).await.is_empty());
    assert!(passkeys_of(&mari).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn an_answer_without_user_verification_is_not_a_passkey(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let token = login_token(&app, "mari@example.com").await;

    refused(
        &add(
            &app,
            &token,
            &mut Authenticator::new(1).without_user_verification(),
            ANDROID_ORIGIN,
        )
        .await,
    );
    assert!(passkeys_of(&user).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn each_account_lists_and_removes_only_its_own_passkeys(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let (mari, maris) = mari_with_a_passkey(&app, &mut phone).await?;
    let kari = kari().await?;
    let karis = login_token(&app, "kari@example.com").await;
    add(&app, &karis, &mut Authenticator::new(2), ANDROID_ORIGIN)
        .await
        .assert_status(201);
    let maris_id = passkeys_of(&mari).await[0].id;
    let karis_id = passkeys_of(&kari).await[0].id;

    let list = app.get("/api/passkeys").token(&maris).await;
    assert_eq!(list.json()["passkeys"].as_array().map(Vec::len), Some(1));
    assert_eq!(list.json()["passkeys"][0]["id"], maris_id);

    // Another account's passkey, and one that is not there, look the same: a 404 that changes nothing.
    for id in [karis_id, 999_999] {
        app.delete(format!("/api/passkeys/{id}"))
            .token(&maris)
            .await
            .assert_status(404);
    }
    assert_eq!(passkeys_of(&kari).await.len(), 1);

    app.delete(format!("/api/passkeys/{maris_id}"))
        .token(&maris)
        .await
        .assert_status(204);
    assert!(passkeys_of(&mari).await.is_empty());
    // The last one may go: the password still logs in.
    login_token(&app, "mari@example.com").await;

    Ok(())
}

#[laravel::test]
async fn the_passkey_routes_need_a_token(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let (mari, _) = mari_with_a_passkey(&app, &mut phone).await?;
    let id = passkeys_of(&mari).await[0].id;

    for response in [
        app.get("/api/passkeys").await,
        app.post("/api/passkeys/options").await,
        app.post("/api/passkeys").json(json!({})).await,
        app.delete(format!("/api/passkeys/{id}")).await,
    ] {
        response.assert_status(401);
    }
    assert_eq!(passkeys_of(&mari).await.len(), 1);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A recent sign-in before adding a passkey: the token's age, or the password
// ---------------------------------------------------------------------------------------------

/// Asks to start adding a passkey with `token`, sending `body`.
async fn start_adding(app: &Application, token: &str, body: Value) -> TestResponse {
    app.post("/api/passkeys/options").token(token).json(body).await
}

/// The refusal of a password, or of its absence, and no ceremony to finish.
fn unconfirmed(response: &TestResponse, key: &str) {
    response.assert_status(422);
    response.assert_invalid_messages(&[("password", key)]);
    assert!(response.json().get("ceremony").is_none());
}

/// Mari's token, eleven minutes old. The clock stands still from here.
async fn an_old_token(app: &Application) -> laravel::Result<String> {
    app.freeze_time();
    mari().await?;
    let token = login_token(app, "mari@example.com").await;
    app.travel(11.minutes());

    Ok(token)
}

#[laravel::test]
async fn a_token_needs_no_password_for_ten_minutes_after_its_sign_in(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    mari().await?;
    let token = login_token(&app, "mari@example.com").await;

    app.travel(9.minutes());
    app.post("/api/passkeys/options").token(&token).await.assert_ok();
    // A new token needs none, so one that is sent is not looked at.
    start_adding(&app, &token, json!({ "password": "wrong-password" }))
        .await
        .assert_ok();
    app.travel(59.seconds());
    app.post("/api/passkeys/options").token(&token).await.assert_ok();
    app.travel(1.seconds());
    unconfirmed(
        &app.post("/api/passkeys/options").token(&token).await,
        "account.error.password_required",
    );
    // Using the token did not renew it: it is the sign-in's age that counts.
    app.get("/api/me").token(&token).await.assert_ok();
    unconfirmed(
        &start_adding(&app, &token, json!({})).await,
        "account.error.password_required",
    );

    Ok(())
}

#[laravel::test]
async fn an_old_token_adds_a_passkey_with_the_password(app: Application) -> laravel::Result<()> {
    let token = an_old_token(&app).await?;
    let mut phone = Authenticator::new(1);

    let started = start_adding(&app, &token, json!({ "password": test_password() })).await;
    started.assert_ok();
    let credential = phone.create(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID);
    // Only the first request asks: the second has the ceremony the first one left.
    app.post("/api/passkeys")
        .token(&token)
        .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential }))
        .await
        .assert_status(201);

    Ok(())
}

#[laravel::test]
async fn what_is_not_the_password_adds_nothing(app: Application) -> laravel::Result<()> {
    let token = an_old_token(&app).await?;

    // An app from before this rule sends an empty body labelled as a form.
    let older = app
        .post("/api/passkeys/options")
        .token(&token)
        .header("content-type", "application/x-www-form-urlencoded")
        .await;
    unconfirmed(&older, "account.error.password_required");
    for (body, key) in [
        (json!({ "password": "" }), "account.error.password_required"),
        (json!({ "password": "wrong-password" }), "account.error.password_wrong"),
        (json!({ "password": "x".repeat(73) }), "account.error.password_wrong"),
    ] {
        unconfirmed(&start_adding(&app, &token, body).await, key);
    }
    // A made-up ceremony finishes nothing.
    let made_up = json!({ "user": { "id": b64([7; 16]) }, "challenge": b64([9; 32]) });
    let credential = Authenticator::new(1).create(&made_up, ANDROID_ORIGIN, RP_ID);
    refused(
        &app.post("/api/passkeys")
            .token(&token)
            .json(json!({ "ceremony": "a".repeat(40), "credential": credential }))
            .await,
    );

    Ok(())
}

#[laravel::test]
async fn a_passkey_login_is_recent_like_a_password_login_and_no_longer(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let mut phone = Authenticator::new(1);
    mari_with_a_passkey(&app, &mut phone).await?;
    let started = start_login(&app).await;
    let token = token_of(&log_in(&app, &started, &phone, ANDROID_ORIGIN, 1).await);

    app.travel(9.minutes());
    app.post("/api/passkeys/options").token(&token).await.assert_ok();
    app.travel(2.minutes());
    unconfirmed(
        &app.post("/api/passkeys/options").token(&token).await,
        "account.error.password_required",
    );

    Ok(())
}

#[laravel::test]
async fn wrong_passwords_for_a_passkey_count_with_the_logins(app: Application) -> laravel::Result<()> {
    let token = an_old_token(&app).await?;

    for _ in 0..5 {
        unconfirmed(
            &start_adding(&app, &token, json!({ "password": "wrong-password" })).await,
            "account.error.password_wrong",
        );
    }
    unconfirmed(
        &start_adding(&app, &token, json!({ "password": test_password() })).await,
        "account.error.throttled",
    );
    app.post("/api/auth/login")
        .json(json!({ "email": "mari@example.com", "password": test_password() }))
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The token
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_token_is_random_prefixed_stored_as_its_hash_and_shown_once(app: Application) -> laravel::Result<()> {
    mari().await?;

    let first = login_token(&app, "mari@example.com").await;
    let second = login_token(&app, "mari@example.com").await;

    assert_ne!(first, second);
    for token in [&first, &second] {
        assert!(token.starts_with("tl_"));
        assert_eq!(token.len(), 46);
        assert!(token[3..].bytes().all(|byte| byte.is_ascii_alphanumeric()));
    }

    // The table holds the SHA-256 of each and nothing that could log anyone in.
    let mut hashes: Vec<_> = tokens().await.into_iter().map(|row| row.token_hash).collect();
    hashes.sort();
    let mut expected = vec![sha256_hex(&first), sha256_hex(&second)];
    expected.sort();
    assert_eq!(hashes, expected);
    let dump = db::query!("SELECT row_to_json(api_tokens)::text FROM api_tokens")
        .select_as::<String>()
        .await?
        .join("\n");
    for token in [&first, &second] {
        assert!(!dump.contains(token.as_str()), "the token is in the table");
    }

    // Nothing the app asks for afterwards hands it back.
    let me = app.get("/api/me").token(&first).await;
    let list = app.get("/api/passkeys").token(&first).await;
    for response in [me, list] {
        assert!(!response.text().contains(&first));
        assert!(!response.text().contains("token"));
    }
    // The row's JSON form (used in logs and errors) has no hash either.
    assert!(!json!(tokens().await[0]).to_string().contains("token_hash"));

    Ok(())
}

#[laravel::test]
async fn a_token_logs_in_and_me_carries_exactly_the_id_and_the_three_public_fields(
    app: Application,
) -> laravel::Result<()> {
    let mari = mari().await?;
    kari().await?;
    let token = login_token(&app, "mari@example.com").await;

    let me = app.get("/api/me").token(&token).await;

    me.assert_ok();
    stateless(&me);
    // The Android client reads `user.id` as a number (`json.getLong("id")`); nothing else the server keeps.
    // (`settings`, `badges` and `server_time` come beside it, `docs/app-api.md`: `tests/api_account.rs`.)
    assert_eq!(me.json()["user"], app_user(&mari));
    assert!(me.json()["user"]["id"].is_u64());

    Ok(())
}

/// What the token's owner reads (the email, the passkey list) is for the app only: no cache between
/// the app and the server may keep it. A refusal is `private, no-store` as well (`docs/app-api.md`, "Conventions"),
/// set in one place, `http::errors::api_error_keys`.
#[laravel::test]
async fn what_the_app_reads_is_private_and_never_stored(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let (_, token) = mari_with_a_passkey(&app, &mut phone).await?;

    for path in ["/api/me", "/api/passkeys"] {
        let answer = app.get(path).token(&token).await;

        answer.assert_ok();
        answer.assert_header_contains("cache-control", "private");
        answer.assert_header_contains("cache-control", "no-store");
    }

    let refused = app.get("/api/me").await;
    refused.assert_status(401);
    refused.assert_header_contains("cache-control", "private");
    refused.assert_header_contains("cache-control", "no-store");

    Ok(())
}

#[laravel::test]
async fn a_missing_wrong_or_misshapen_token_is_a_401_with_a_key_and_nothing_else(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let token = login_token(&app, "mari@example.com").await;
    // The right token in the wrong place, or cut, or changed by one character.
    let cut = &token[..token.len() - 1];
    let changed = format!(
        "{}{}",
        &token[..token.len() - 1],
        if token.ends_with('a') { 'b' } else { 'a' }
    );
    let other_case = token.to_uppercase();
    let basic = format!("Basic {token}");

    let responses = [
        app.get("/api/me").await,
        app.get("/api/me").token("").await,
        app.get("/api/me").token("tl_nothing").await,
        app.get("/api/me").token(cut).await,
        app.get("/api/me").token(&changed).await,
        app.get("/api/me").token(&other_case).await,
        app.get("/api/me").token(format!("{token} ")).await,
        app.get("/api/me").header("authorization", basic.as_str()).await,
        app.get("/api/me").header("authorization", token.as_str()).await,
        app.get("/api/me").header("x-api-token", token.as_str()).await,
        app.get(format!("/api/me?token={token}")).await,
        app.get("/api/me").header("accept", "text/html").await,
        app.delete("/api/auth/token").await,
    ];
    for response in &responses {
        response.assert_status(401);
        assert_eq!(response.json(), json!({ "message": UNAUTHENTICATED }));
        response.assert_header_missing("www-authenticate");
        response.assert_header_contains("content-type", "application/json");
        stateless(response);
        assert!(!response.text().contains("tl_"), "an answer never echoes a token");
    }
    // The real token still works: nothing above revoked it.
    app.get("/api/me").token(&token).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn a_web_session_is_not_a_token(app: Application) -> laravel::Result<()> {
    mari().await?;
    let session = app
        .post("/login")
        .form([("email", "mari@example.com"), ("password", test_password())])
        .await;
    app.get("/profil").with_cookies_from(&session).await.assert_ok();

    let response = app.get("/api/me").with_cookies_from(&session).await;

    response.assert_status(401);
    stateless(&response);

    Ok(())
}

#[laravel::test]
async fn logging_out_revokes_the_token_in_use_and_no_other(app: Application) -> laravel::Result<()> {
    mari().await?;
    kari().await?;
    let phone = login_token(&app, "mari@example.com").await;
    let tablet = login_token(&app, "mari@example.com").await;
    let karis = login_token(&app, "kari@example.com").await;

    let out = app.delete("/api/auth/token").token(&phone).await;
    out.assert_status(204);
    stateless(&out);

    app.get("/api/me").token(&phone).await.assert_status(401);
    // A second logout with it is a 401, not an error.
    app.delete("/api/auth/token").token(&phone).await.assert_status(401);
    for other in [&tablet, &karis] {
        app.get("/api/me").token(other).await.assert_ok();
    }
    assert_eq!(tokens().await.len(), 2);

    Ok(())
}

#[laravel::test]
async fn deleting_the_account_removes_its_tokens_and_no_ones_else(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let maris = login_token(&app, "mari@example.com").await;
    let karis = login_token(&app, "kari@example.com").await;

    // Through the site's own delete, with the password...
    let session = app
        .post("/login")
        .form([("email", "mari@example.com"), ("password", test_password())])
        .await;
    app.delete("/profile")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await;
    app.get("/api/me").token(&maris).await.assert_status(401);
    app.get("/api/me").token(&karis).await.assert_ok();

    // ...and the database does it whatever deleted the row.
    let id = kari.id as i64;
    db::query!("DELETE FROM users WHERE id = {id}").delete().await?;
    assert!(tokens().await.is_empty());
    app.get("/api/me").token(&karis).await.assert_status(401);
    let _ = mari;

    Ok(())
}

/// The 400 days count from the last use, or from the login while there has been none; `tests/sign_ins.rs` has the
/// rest of the rule.
#[laravel::test]
async fn a_token_nobody_uses_for_400_days_stops_working(app: Application) -> laravel::Result<()> {
    mari().await?;
    app.freeze_time();
    let used = login_token(&app, "mari@example.com").await;
    let never_used = login_token(&app, "mari@example.com").await;
    let days = |count: i64| (count * 24).hours();

    app.travel(days(399));
    app.get("/api/me").token(&used).await.assert_ok();
    app.travel(days(2));

    app.get("/api/me").token(&never_used).await.assert_status(401);
    app.travel(days(397));
    app.get("/api/me").token(&used).await.assert_ok();
    app.travel(days(401));
    let refused = app.get("/api/me").token(&used).await;
    refused.assert_status(401);
    assert_eq!(refused.json(), json!({ "message": UNAUTHENTICATED }));

    Ok(())
}

#[laravel::test]
async fn the_last_use_is_written_down_at_most_once_a_minute(app: Application) -> laravel::Result<()> {
    mari().await?;
    let token = login_token(&app, "mari@example.com").await;
    let used = async || tokens().await[0].last_used_at;
    assert_eq!(used().await, None, "a token is not used by being made");

    app.get("/api/me").token(&token).await.assert_ok();
    let first = used().await.expect("the first use is written down");

    app.travel(30.seconds());
    app.get("/api/me").token(&token).await.assert_ok();
    assert_eq!(used().await, Some(first), "a use within the minute writes nothing");

    app.travel(31.seconds());
    app.get("/api/me").token(&token).await.assert_ok();
    assert!(used().await > Some(first), "a use after it does");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Logging in with a password
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_password_logs_in_to_a_token_and_the_device_names_it(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;

    let login = async |body: Value| app.post("/api/auth/login").json(body).await;
    // The address is lower-cased as the site's form does, the name trimmed, and a long one cut to 60 characters.
    let first =
        login(json!({ "email": "Mari@Example.com", "password": test_password(), "device": "  Pixel 9 " })).await;
    let long =
        login(json!({ "email": "mari@example.com", "password": test_password(), "device": "d".repeat(80) })).await;
    let blank = login(json!({ "email": "mari@example.com", "password": test_password(), "device": "   " })).await;
    let none = login(json!({ "email": "mari@example.com", "password": test_password() })).await;
    // Control characters are dropped (a NUL would otherwise be refused by the database as a 500, and a
    // newline would break a line of a log or a list); a name of nothing else is no name.
    let control =
        login(json!({ "email": "mari@example.com", "password": test_password(), "device": "Pi\u{0}xel\n 9\u{7}" }))
            .await;
    let only_control =
        login(json!({ "email": "mari@example.com", "password": test_password(), "device": "\u{0}\u{1b}\t" })).await;

    for answer in [&first, &long, &blank, &none, &control, &only_control] {
        answer.assert_ok();
        stateless(answer);
        answer.assert_header_contains("cache-control", "no-store");
        assert_eq!(answer.json()["user"], app_user(&mari));
    }
    let names: Vec<_> = tokens().await.into_iter().map(|row| row.name).collect();
    assert_eq!(
        names,
        [
            Some("Pixel 9".to_owned()),
            Some("d".repeat(60)),
            None,
            None,
            Some("Pixel 9".to_owned()),
            None,
        ]
    );

    Ok(())
}

#[laravel::test]
async fn a_wrong_email_and_a_wrong_password_get_the_same_answer(app: Application) -> laravel::Result<()> {
    mari().await?;

    let unknown = app
        .post("/api/auth/login")
        .json(json!({ "email": "nobody@example.com", "password": test_password() }))
        .await;
    let wrong = app
        .post("/api/auth/login")
        .json(json!({ "email": "mari@example.com", "password": "wrong-horse" }))
        .await;

    for response in [&unknown, &wrong] {
        response.assert_invalid_messages(&[("email", "account.error.credentials")]);
        response.assert_status(422);
        stateless(response);
    }
    assert_eq!(unknown.json(), wrong.json());
    assert!(tokens().await.is_empty());

    Ok(())
}

/// Bcrypt at 10 rounds (about 50 ms a hash), so that hashing is nearly all of a failed login's time and
/// a login that skipped it would be many times quicker. The tests' usual 4 rounds are a millisecond or two,
/// which a database read and the JSON round trip drown.
fn app_hashing_for_real() -> Application {
    app::testing::configure().with_envs([("BCRYPT_ROUNDS", "10")]).create()
}

#[laravel::test(app = app_hashing_for_real)]
async fn an_unknown_email_costs_the_same_hashing_as_a_wrong_password(app: Application) -> laravel::Result<()> {
    mari().await?;
    let time = async |email: &str| {
        let started = std::time::Instant::now();
        app.post("/api/auth/login")
            .with_ip([203, 0, 113, 40])
            .json(json!({ "email": email, "password": "wrong-horse" }))
            .await;
        started.elapsed()
    };
    // The fastest of three tries each, so that a busy machine does not decide it. Both do one hash, so the
    // two are about equal; without the hash for an unknown address it is a few milliseconds against about 50.
    let mut known = std::time::Duration::MAX;
    let mut unknown = std::time::Duration::MAX;
    for _ in 0..3 {
        known = known.min(time("mari@example.com").await);
        unknown = unknown.min(time("nobody@example.com").await);
    }

    assert!(
        known > std::time::Duration::from_millis(10),
        "the hash is at real cost: {known:?}"
    );
    assert!(unknown * 2 > known, "unknown {unknown:?}, known {known:?}");

    Ok(())
}

#[laravel::test]
async fn five_wrong_passwords_for_one_email_and_address_close_the_login_for_a_while(
    app: Application,
) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    mari().await?;
    let try_with = async |email: &str, password: &str, last: u8| {
        app.post("/api/auth/login")
            .with_ip([203, 0, 113, last])
            .json(json!({ "email": email, "password": password }))
            .await
    };

    for _ in 0..5 {
        try_with("mari@example.com", "wrong-horse", 7)
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }
    // The sixth is a throttle, and so is the right password: a guesser learns nothing.
    try_with("mari@example.com", "wrong-horse", 7)
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);
    let right = try_with("mari@example.com", test_password(), 7).await;
    right.assert_invalid_messages(&[("email", "account.error.throttled")]);
    assert!(tokens().await.is_empty());

    // The count is that email from that address: another email, or another address, is not held up.
    try_with("nobody@example.com", "wrong-horse", 7)
        .await
        .assert_invalid_messages(&[("email", "account.error.credentials")]);
    try_with("mari@example.com", test_password(), 8).await.assert_ok();

    // A token comes back every twelve seconds: the limit is a bucket, not a ban.
    app.travel(13.seconds());
    try_with("mari@example.com", test_password(), 7).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn the_app_and_the_site_share_one_count_of_wrong_passwords(app: Application) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    mari().await?;

    // Three tries on the site's form and two in the app are five.
    for _ in 0..3 {
        app.post("/login")
            .from("/logg-inn")
            .form([("email", "mari@example.com"), ("password", "wrong-horse")])
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }
    for _ in 0..2 {
        app.post("/api/auth/login")
            .json(json!({ "email": "mari@example.com", "password": "wrong-horse" }))
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }
    app.post("/api/auth/login")
        .json(json!({ "email": "mari@example.com", "password": test_password() }))
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);

    Ok(())
}

/// A second count on the site alone would survive the app's successful login.
#[laravel::test]
async fn signing_in_on_the_app_clears_every_wrong_password_on_the_site(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let user = mari().await?;
    let wrong = async || {
        app.post("/login")
            .from("/logg-inn")
            .form([("email", user.email.as_str()), ("password", "wrong-horse")])
            .await
    };

    for _ in 0..4 {
        wrong()
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }
    login_token(&app, &user.email).await;
    for _ in 0..5 {
        wrong()
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }
    wrong()
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);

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
        app.post("/api/auth/login")
            .json(json!({ "email": "mari@example.com", "password": "wrong-horse" }))
    };
    let (a, b, c, d, e, f, g, h) = tokio::join!(wrong(), wrong(), wrong(), wrong(), wrong(), wrong(), wrong(), wrong());

    let checked = [a, b, c, d, e, f, g, h]
        .iter()
        .filter(|response| response.json()["errors"]["email"][0] == "account.error.credentials")
        .count();
    assert_eq!(checked, 5);
    assert!(tokens().await.is_empty());

    Ok(())
}

#[laravel::test]
async fn a_success_clears_the_count_of_wrong_passwords(app: Application) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    mari().await?;
    let try_with = async |password: &str| {
        app.post("/api/auth/login")
            .json(json!({ "email": "mari@example.com", "password": password }))
            .await
    };

    for _ in 0..4 {
        try_with("wrong-horse").await.assert_status(422);
    }
    try_with(test_password()).await.assert_ok();
    for _ in 0..5 {
        try_with("wrong-horse")
            .await
            .assert_invalid_messages(&[("email", "account.error.credentials")]);
    }
    try_with("wrong-horse")
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);

    Ok(())
}

#[laravel::test]
async fn a_password_over_72_bytes_is_refused_as_a_text_key_and_logs_no_one_in(app: Application) -> laravel::Result<()> {
    mari().await?;
    let too_long = "x".repeat(73);

    let response = app
        .post("/api/auth/login")
        .json(json!({ "email": "mari@example.com", "password": too_long }))
        .await;

    response.assert_invalid_messages(&[("password", "account.error.credentials")]);
    response.assert_status(422);
    // 72 bytes are the most the hash takes, and are the wrong password here, with the usual answer.
    app.post("/api/auth/login")
        .json(json!({ "email": "mari@example.com", "password": "x".repeat(72) }))
        .await
        .assert_invalid_messages(&[("email", "account.error.credentials")]);
    assert!(tokens().await.is_empty());

    Ok(())
}

#[laravel::test]
async fn each_rule_of_the_login_is_enforced(app: Application) {
    for (body, field, message) in [
        (
            json!({ "email": "", "password": test_password() }),
            "email",
            "account.error.email_required",
        ),
        (
            json!({ "password": test_password() }),
            "email",
            "account.error.email_required",
        ),
        (
            json!({ "email": "not-an-email", "password": test_password() }),
            "email",
            "account.error.email_format",
        ),
        (
            json!({ "email": "mari@example.com", "password": "" }),
            "password",
            "account.error.password_required",
        ),
        (
            json!({ "email": "mari@example.com" }),
            "password",
            "account.error.password_required",
        ),
    ] {
        let response = app.post("/api/auth/login").json(body).await;

        response.assert_invalid_messages(&[(field, message)]);
        response.assert_status(422);
        stateless(&response);
    }
    assert!(ApiToken::query().get().await.expect("a list").is_empty());
}

// ---------------------------------------------------------------------------------------------
// Limits, and what `/api` does not do
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_guest_routes_are_limited_per_address(app: Application) {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let options = async |last: u8| app.post("/api/auth/passkey/options").with_ip([203, 0, 113, last]).await;
    for _ in 0..60 {
        options(1).await.assert_ok();
    }
    let throttled = options(1).await;
    throttled.assert_status(429);
    assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
    assert!(
        throttled.header("retry-after").is_some(),
        "the answer says when to come back"
    );
    options(2).await.assert_ok();

    let finish = async |last: u8| {
        app.post("/api/auth/passkey")
            .with_ip([203, 0, 113, last])
            .json(json!({}))
            .await
    };
    for _ in 0..10 {
        refused(&finish(3).await);
    }
    finish(3).await.assert_status(429);
    refused(&finish(4).await);

    // The password login has a ceiling per address whatever the email, beside its count per email.
    for index in 0..30 {
        app.post("/api/auth/login")
            .with_ip([203, 0, 113, 9])
            .json(json!({ "email": format!("nobody{index}@example.com"), "password": "wrong-horse" }))
            .await
            .assert_status(422);
    }
    let throttled = app
        .post("/api/auth/login")
        .with_ip([203, 0, 113, 9])
        .json(json!({ "email": "nobody@example.com", "password": "wrong-horse" }))
        .await;
    throttled.assert_status(429);
    assert!(throttled.header("retry-after").is_some());
}

#[laravel::test]
async fn the_token_routes_are_limited_per_account_and_not_per_address(app: Application) -> laravel::Result<()> {
    mari().await?;
    kari().await?;
    let maris = login_token(&app, "mari@example.com").await;
    let karis = login_token(&app, "kari@example.com").await;
    // Hold the clock still so the buckets cannot refill during the bursts.
    app.freeze_time();
    // One address for both: what is counted is the account the token belongs to.
    let from_one_address = [203, 0, 113, 5];

    let options = async |token: &str| {
        app.post("/api/passkeys/options")
            .token(token)
            .with_ip(from_one_address)
            .await
    };
    for _ in 0..20 {
        options(&maris).await.assert_ok();
    }
    let throttled = options(&maris).await;
    throttled.assert_status(429);
    assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
    assert!(throttled.header("retry-after").is_some());
    options(&karis).await.assert_ok();

    let add = async |token: &str| {
        app.post("/api/passkeys")
            .token(token)
            .with_ip(from_one_address)
            .json(json!({}))
            .await
    };
    for _ in 0..10 {
        refused(&add(&maris).await);
    }
    add(&maris).await.assert_status(429);
    refused(&add(&karis).await);

    // And the whole API has a ceiling per account: a hundred and twenty a minute.
    let me = async |token: &str| app.get("/api/me").token(token).with_ip(from_one_address).await;
    // Kari already made two requests on the same mount.
    for _ in 0..118 {
        me(&karis).await.assert_ok();
    }
    me(&karis).await.assert_status(429);

    Ok(())
}

#[laravel::test]
async fn the_api_needs_no_csrf_token_and_never_sets_a_cookie(app: Application) -> laravel::Result<()> {
    let mut phone = Authenticator::new(1);
    let (mari, token) = mari_with_a_passkey(&app, &mut phone).await?;
    let id = passkeys_of(&mari).await[0].id;
    let elsewhere = "cross-site";

    // A request that says it comes from another site is not refused as the site's own would be (403): the
    // credential is in a header the browser does not add by itself, so there is nothing to forge.
    let started = app
        .post("/api/auth/passkey/options")
        .header("sec-fetch-site", elsewhere)
        .await;
    started.assert_ok();
    let finish = app
        .post("/api/auth/passkey")
        .header("sec-fetch-site", elsewhere)
        .json(login_body(&started, &phone, ANDROID_ORIGIN, 1))
        .await;
    finish.assert_ok();
    let responses = [
        started,
        finish,
        app.post("/api/auth/login")
            .header("sec-fetch-site", elsewhere)
            .json(json!({ "email": "mari@example.com", "password": test_password() }))
            .await,
        app.get("/api/me")
            .token(&token)
            .header("sec-fetch-site", elsewhere)
            .await,
        app.get("/api/passkeys").token(&token).await,
        app.post("/api/passkeys/options").token(&token).await,
        app.delete(format!("/api/passkeys/{id}")).token(&token).await,
        app.delete("/api/auth/token")
            .token(&token)
            .header("sec-fetch-site", elsewhere)
            .await,
        // And the failures: a 401, a 404, a refusal.
        app.get("/api/me").await,
        app.get("/api/nothing").await,
        app.post("/api/auth/passkey").json(json!({})).await,
    ];
    for response in &responses {
        assert_ne!(response.header("x-csrf-error"), Some("token-mismatch"));
        assert_ne!(response.status(), 403);
        stateless(response);
        response.assert_header_missing("x-xsrf-token");
    }

    Ok(())
}

#[laravel::test]
async fn the_api_answers_no_cross_origin_requests(app: Application) -> laravel::Result<()> {
    use laravel::http::Method;

    let mut phone = Authenticator::new(1);
    let (_, token) = mari_with_a_passkey(&app, &mut phone).await?;
    let page = "https://evil.example";

    // A page on another site calling the API, with a token it should not have, and with none; and the
    // preflight a browser sends first. The framework's default is "any origin may call `api/*`".
    let responses = [
        app.get("/api/me").token(&token).header("origin", page).await,
        app.get("/api/me").header("origin", page).await,
        app.post("/api/auth/passkey/options").header("origin", page).await,
        app.post("/api/auth/login")
            .header("origin", page)
            .json(json!({ "email": "mari@example.com", "password": test_password() }))
            .await,
        app.request(Method::OPTIONS, "/api/me")
            .header("origin", page)
            .header("access-control-request-method", "GET")
            .header("access-control-request-headers", "authorization")
            .await,
        app.request(Method::OPTIONS, "/api/auth/login")
            .header("origin", page)
            .header("access-control-request-method", "POST")
            .await,
    ];
    for response in &responses {
        for header in [
            "access-control-allow-origin",
            "access-control-allow-methods",
            "access-control-allow-headers",
            "access-control-allow-credentials",
        ] {
            response.assert_header_missing(header);
        }
    }
    // The first still answers as it always did: it is the browser that refuses, and only if told to.
    responses[0].assert_ok();

    Ok(())
}

#[laravel::test]
async fn the_bearer_scheme_is_matched_in_any_case_and_the_token_in_one(app: Application) -> laravel::Result<()> {
    mari().await?;
    let token = login_token(&app, "mari@example.com").await;

    for scheme in ["Bearer", "bearer", "BEARER", "bEaReR"] {
        app.get("/api/me")
            .header("authorization", format!("{scheme} {token}"))
            .await
            .assert_ok();
    }
    // The token is not: the same letters in another case are another string.
    for other in [token.to_uppercase(), token.to_lowercase()] {
        app.get("/api/me")
            .header("authorization", format!("bearer {other}"))
            .await
            .assert_status(401);
    }

    Ok(())
}

#[laravel::test]
async fn a_body_that_is_not_what_the_route_reads_is_a_4xx_in_json_and_never_a_500(
    app: Application,
) -> laravel::Result<()> {
    mari().await?;
    let token = login_token(&app, "mari@example.com").await;
    let bodies: [(&str, String); 13] = [
        ("application/json", "{".to_owned()),
        ("application/json", "not json".to_owned()),
        ("application/json", "[]".to_owned()),
        ("application/json", r#""text""#.to_owned()),
        ("application/json", "null".to_owned()),
        ("application/json", String::new()),
        (
            "application/json",
            r#"{"credential":"x","ceremony":{"a":1}}"#.to_owned(),
        ),
        (
            "application/json",
            r#"{"email":[1],"password":{},"device":7}"#.to_owned(),
        ),
        (
            "application/json",
            r#"{"credential":{"id":1,"response":[]},"ceremony":null}"#.to_owned(),
        ),
        ("text/plain", "hello".to_owned()),
        ("text/xml", "<a/>".to_owned()),
        ("application/x-www-form-urlencoded", "email=a&credential=b".to_owned()),
        ("application/json", too_big_login()),
    ];

    for path in ["/api/auth/login", "/api/auth/passkey", "/api/passkeys"] {
        for (content_type, body) in &bodies {
            // A minute between requests: this is about the answers, not the limits.
            app.travel(1.minutes());
            let mut request = app
                .post(path)
                .header("content-type", content_type)
                .header("accept", "application/json")
                .body(body.clone());
            if path == "/api/passkeys" {
                request = request.token(&token);
            }
            let response = request.await;
            let shown = format!("{path} {content_type} {:.30}", body);

            assert!(
                matches!(response.status().as_u16(), 400 | 413 | 415 | 422),
                "{shown} answered {}",
                response.status()
            );
            response.assert_header_contains("content-type", "application/json");
            stateless(&response);
            assert!(
                response.json()["message"].is_string(),
                "{shown} has no message: {}",
                response.text()
            );
        }
    }

    // And what the three kinds say, so that an app can map them: a body that is not JSON is 400, one too big
    // is 413 (both in the framework's English), and anything the route reads wrongly is 422 with its key.
    let post = async |content_type: &str, body: &str| {
        app.travel(1.minutes());
        app.post("/api/auth/login")
            .header("content-type", content_type)
            .body(body.to_owned())
            .await
    };
    post("application/json", "{").await.assert_status(400);
    post("application/json", "[]")
        .await
        .assert_invalid_messages(&[("email", "account.error.email_required")]);
    post("application/json", &too_big_login()).await.assert_status(413);

    // Starting a passkey reads one field it may go without, so on a new token a body with no password in it is no
    // harm. What is broken is refused as anywhere else, and so is a password of the wrong kind or too long for
    // one, though the right one would not be looked at.
    let token = login_token(&app, "mari@example.com").await;
    let long = format!(r#"{{"password":"{}"}}"#, "x".repeat(73));
    let statuses: [u16; 13] = [400, 400, 200, 200, 200, 200, 200, 422, 200, 200, 200, 200, 413];
    let table = bodies
        .into_iter()
        .zip(statuses)
        .map(|((content_type, body), status)| (content_type, body, status));
    let more = [
        ("application/json", long, 422),
        ("application/json", r#"{"password":null}"#.to_owned(), 200),
        ("application/json", r#"{"password":7}"#.to_owned(), 422),
        ("application/json", r#"{"password":["a","b"]}"#.to_owned(), 422),
    ];
    for (content_type, body, status) in table.chain(more) {
        let response = app
            .post("/api/passkeys/options")
            .token(&token)
            .header("content-type", content_type)
            .header("accept", "application/json")
            .body(body.clone())
            .await;
        let shown = format!("options {content_type} {:.30}", body);

        assert_eq!(response.status().as_u16(), status, "{shown}: {}", response.text());
        response.assert_header_contains("content-type", "application/json");
        stateless(&response);
        if status == 422 {
            assert_eq!(response.json()["message"], "account.error.password_wrong", "{shown}");
        }
    }

    Ok(())
}

/// A login whose body is over the 2 MB the framework reads into memory.
fn too_big_login() -> String {
    format!(
        r#"{{"email":"a@example.com","password":"x","device":"{}"}}"#,
        "a".repeat(2_200_000)
    )
}

#[laravel::test]
async fn the_json_credential_manager_sends_is_taken_by_both_finish_routes(app: Application) -> laravel::Result<()> {
    mari().await?;
    let token = login_token(&app, "mari@example.com").await;
    let mut phone = Authenticator::new(1);

    // What `registrationResponseJson` holds beside what the server reads: the attachment, transports, the
    // algorithm and key and authenticator data repeated for convenience, and the extension results.
    let started = app.post("/api/passkeys/options").token(&token).await;
    let mut credential = phone.create(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID);
    credential["authenticatorAttachment"] = json!("platform");
    credential["clientExtensionResults"] = json!({ "credProps": { "rk": true } });
    credential["response"]["transports"] = json!(["internal", "hybrid"]);
    credential["response"]["publicKeyAlgorithm"] = json!(-7);
    credential["response"]["publicKey"] = json!("MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE");
    credential["response"]["authenticatorData"] = json!("SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2M");
    app.post("/api/passkeys")
        .token(&token)
        .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential, "name": "Pixel 9" }))
        .await
        .assert_status(201);

    // And `authenticationResponseJson`: the same extras, and an empty extension result.
    let started = start_login(&app).await;
    let mut credential = phone.get(&started.json()["publicKey"], ANDROID_ORIGIN, RP_ID, 1);
    credential["authenticatorAttachment"] = json!("platform");
    credential["clientExtensionResults"] = json!({});
    let answer = app
        .post("/api/auth/passkey")
        .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential, "device": "Pixel 9" }))
        .await;
    answer.assert_ok();
    answer.assert_json_path("user.username", "mari");

    Ok(())
}

#[laravel::test]
async fn the_options_routes_take_the_empty_form_post_the_android_client_sends(app: Application) -> laravel::Result<()> {
    mari().await?;
    let token = login_token(&app, "mari@example.com").await;

    // `HttpURLConnection` writes a body of nothing and labels it a form when a POST has none to send.
    let empty = |path: &str| {
        app.post(path)
            .header("content-type", "application/x-www-form-urlencoded")
            .header("accept", "application/json")
            .body("")
    };
    let login = empty("/api/auth/passkey/options").await;
    let add = empty("/api/passkeys/options").token(&token).await;

    login.assert_ok();
    add.assert_ok();
    assert_eq!(login.json()["ceremony"].as_str().map(str::len), Some(40));
    assert_eq!(add.json()["ceremony"].as_str().map(str::len), Some(40));
    // Nor does the logout mind a form label on a request with no body.
    app.delete("/api/auth/token")
        .header("content-type", "application/x-www-form-urlencoded")
        .token(&token)
        .await
        .assert_status(204);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The lookup of a token is served by its index
// ---------------------------------------------------------------------------------------------

/// The plan the database chooses for an `EXPLAIN` query, one line per row (`db::query!` takes its SQL as a literal).
macro_rules! plan {
    ($sql:literal) => {
        db::query!($sql).select_as::<String>().await?.join("\n")
    };
}

#[laravel::test]
async fn the_lookup_of_a_token_is_served_by_its_unique_index(app: Application) -> laravel::Result<()> {
    mari().await?;
    // Enough rows that a scan of the table would cost more than the index: 2,000 accounts with ten tokens each.
    db::query!(
        "INSERT INTO users (name, username, email, password, created_at, updated_at) \
         SELECT 'Person ' || n, 'p' || n, 'p' || n || '@example.com', 'x', now(), now() FROM generate_series(1, 2000) n"
    )
    .insert()
    .await?;
    db::query!(
        "INSERT INTO api_tokens (user_id, token_hash, created_at, updated_at) \
         SELECT u.id, encode(sha256(convert_to('token-' || u.username || '-' || k, 'UTF8')), 'hex'), now(), now() \
         FROM users u, generate_series(1, 10) k"
    )
    .insert()
    .await?;
    db::query!("ANALYZE api_tokens").statement().await?;

    // Named by the account's username, not its id: the ids of a reused database do not start at 1.
    let hash = sha256_hex("token-p1500-7");
    let found = ApiToken::query()
        .filter(ApiToken::token_hash.eq(hash.clone()))
        .get()
        .await?;
    assert_eq!(found.len(), 1, "the hash names one row");

    for (what, plan, index) in [
        (
            "which token a request carries (the guard)",
            plan!(
                "EXPLAIN SELECT * FROM api_tokens WHERE token_hash = 'a3f1e5c2b7d94a8e6f0b1c3d5e7f9a1b2c4d6e8f0a1b3c5d7e9f1a2b4c6d8e0f' LIMIT 1"
            ),
            "api_tokens_token_hash_unique",
        ),
        (
            "ending a login (the logout)",
            plan!(
                "EXPLAIN DELETE FROM api_tokens WHERE token_hash = 'a3f1e5c2b7d94a8e6f0b1c3d5e7f9a1b2c4d6e8f0a1b3c5d7e9f1a2b4c6d8e0f'"
            ),
            "api_tokens_token_hash_unique",
        ),
        (
            "what an account's deletion removes",
            plan!("EXPLAIN SELECT * FROM api_tokens WHERE user_id = 1500"),
            "api_tokens_user_id_index",
        ),
    ] {
        println!("{what}:\n{plan}\n");
        assert!(plan.contains(index), "{what}: expected {index}, got\n{plan}");
        assert!(!plan.contains("Seq Scan"), "{what} scans the table:\n{plan}");
    }
    let _ = app;

    Ok(())
}

#[laravel::test]
async fn a_credential_kept_by_another_request_meanwhile_is_refused(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let token = login_token(&app, "mari@example.com").await;
    rival::takes_the_credential().await?;

    let answer = add(&app, &token, &mut Authenticator::new(1), ANDROID_ORIGIN).await;

    refused(&answer);
    stateless(&answer);
    assert!(passkeys_of(&mari).await.is_empty(), "the write that lost left nothing");

    Ok(())
}
