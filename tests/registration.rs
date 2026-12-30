//! Closing and opening registration from `/admin` (`src/features.rs`, `src/http/handlers/admin/settings.rs`):
//! who is refused while it is closed, what goes on working, and what the log keeps. Who reaches the route at
//! all is `tests/admin.rs`. Every person, address and password here is made up.

#[path = "support/answers.rs"]
mod answers;

use app::mail::AccountNotice;
use app::models::{AdminAction, User};
use app::support::Locale;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::{db, task};
use serde_json::{Value, json};

const PASSWORD: &str = "correct-horse";
const CLOSED: &str = "account.error.registration_closed";
const NEED_PROOF: &str = "account.error.altcha";

/// Use the same cache as a default install to exercise the atomic claim across requests.
fn protected() -> Application {
    let key = laravel::str::random(32);
    app::testing::configure_with_altcha()
        .with_envs([
            ("APP_KEY", key.as_str()),
            ("CACHE_STORE", "database"),
            ("MAIL_MAILER", "smtp"),
            ("MAIL_HOST", "127.0.0.1"),
            ("MAIL_PORT", "1"),
        ])
        .create()
}

fn missing_key() -> Application {
    app::testing::configure_with_altcha()
        .with_config(|config, _| {
            config.app.key = None;
        })
        .create()
}

#[laravel::test(app = missing_key)]
async fn no_challenge_is_issued_without_the_signing_key(app: Application) {
    app.get("/api/auth/altcha").await.assert_status(503);
}

async fn proof(app: &Application) -> Value {
    let challenge = app.get("/api/auth/altcha").await;
    challenge.assert_ok();
    let challenge: altcha::Challenge = serde_json::from_value(challenge.json()).unwrap();
    let solution = altcha::solve_challenge(altcha::SolveChallengeOptions::new(&challenge))
        .unwrap()
        .expect("the official client solves a fresh signup challenge");
    json!({"challenge": challenge, "solution": { "derivedKey": solution.derived_key, "counter": solution.counter }})
}

fn encoded(payload: &Value) -> String {
    STANDARD.encode(serde_json::to_vec(payload).unwrap())
}

fn assert_needs_proof(answer: &TestResponse) {
    answer.assert_status(422);
    assert_eq!(
        answer.json(),
        json!({"message": NEED_PROOF, "errors":{"altcha":[NEED_PROOF]}})
    );
}

#[laravel::test(app = protected)]
async fn registrations_negotiate_a_fresh_private_challenge(app: Application) {
    app.get("/en/opprett-konto")
        .await
        .assert_inertia()
        .equals("altchaRequired", true);
    let terms = app.get("/api/auth/terms").await;
    terms.assert_header("cache-control", "no-store");
    assert_eq!(
        terms.json(),
        json!({"version": null, "altcha_required": true, "username_suggestions":true})
    );
    let mut previous = Value::Null;
    for _ in 0..10 {
        let challenge = app.get("/api/auth/altcha").await;
        challenge
            .assert_ok()
            .assert_header("cache-control", "no-store")
            .assert_header_missing("set-cookie");
        let body = challenge.json();
        let params = &body["parameters"];
        assert_eq!(params["algorithm"], "PBKDF2/SHA-256");
        assert_eq!(params["cost"], 2000);
        assert_eq!(params["keyLength"], 32);
        assert!(params.get("data").is_none());
        assert_ne!(params["nonce"], previous);
        previous = params["nonce"].clone();
    }
    app.get("/api/auth/altcha").await.assert_status(429);
}

#[laravel::test(app = protected)]
async fn suggestions_spend_a_proof_before_looking_for_a_username(app: Application) -> laravel::Result<()> {
    let mail = laravel::mail::fake();
    let _admin = door(&app).await?;
    for username in ["sjef", "aasenord", ""] {
        let refused = app.post("/api/auth/username").json(json!({"username":username})).await;
        assert_needs_proof(&refused);
        refused.assert_header("cache-control", "private, no-store");
    }
    let payload = json!({"username":"sjef","altcha":encoded(&proof(&app).await)});
    let reply = app.post("/api/auth/username").json(payload.clone()).await;
    reply
        .assert_ok()
        .assert_header_missing("set-cookie")
        .assert_header("cache-control", "private, no-store");
    let answer = reply.json();
    let username = answer["username"].as_str().unwrap();
    assert_eq!(answer, json!({"username": username}));
    assert!(username.starts_with("sjef") && username.len() == 8 && username[4..].bytes().all(|b| b.is_ascii_digit()));
    assert!(!exists(username).await?);
    assert_needs_proof(&register_in_the_app(&app, payload).await);
    mail.assert_sent_times::<AccountNotice>(0);
    Ok(())
}

#[laravel::test]
async fn suggestions_are_checked_without_reserving_a_name_and_fit_the_form(app: Application) -> laravel::Result<()> {
    let name = "abcdefghijklmnopqrstuvwx";
    let body = json!({"username": name});
    let first = app.post("/api/auth/username").json(body.clone()).await;
    first.assert_ok();
    assert_eq!(first.json(), body);
    assert!(!exists(name).await?);
    create!(User::factory() {username: name, email: "owner@example.com", password: PASSWORD}).await?;
    let next = app.post("/api/auth/username").json(body).await;
    next.assert_ok();
    let data = next.json();
    let alternate = data["username"].as_str().unwrap();
    assert!(alternate.starts_with(&name[..20]) && alternate.len() == 24);
    assert!(alternate[20..].bytes().all(|b| b.is_ascii_digit()));
    assert!(!exists(alternate).await?);
    for bad in [
        "AB",
        "name with spaces",
        "name@example.com",
        "abc_def",
        "abcdefghijklmnopqrstuvwxy",
    ] {
        app.post("/api/auth/username")
            .json(json!({"username": bad}))
            .await
            .assert_status(422);
    }
    app.post("/api/auth/username")
        .form([("username", "free")])
        .await
        .assert_status(422);
    Ok(())
}

#[laravel::test]
async fn suggestions_share_the_registration_budget(app: Application) {
    for _ in 0..20 {
        app.post("/api/auth/username")
            .json(json!({"username":"walker"}))
            .await
            .assert_ok();
    }
    register_in_the_app(&app, json!({})).await.assert_status(429);
    app.post("/api/auth/username")
        .json(json!({"username":"walker"}))
        .await
        .assert_status(429);
}

#[laravel::test(app = protected)]
async fn a_check_precedes_validation_and_reveals_no_account_fields(app: Application) -> laravel::Result<()> {
    let mail = laravel::mail::fake();
    let _admin = door(&app).await?;
    for body in [
        json!({}),
        json!({"email":"sjef@example.com","username":"sjef"}),
        json!({"altcha": "!"}),
        json!({"altcha": {}}),
        json!({"altcha": encoded(&json!({}))}),
        json!({"altcha": "A".repeat(4097)}),
    ] {
        assert_needs_proof(&register_in_the_app(&app, body).await);
    }
    for locale in Locale::ALL {
        let path = locale.path("/register");
        register(&app, &path).await.assert_redirect_to(page_of(&path));
    }
    let mut form = mari().to_vec();
    form.push(("altcha", "invalid"));
    app.post("/register")
        .from("/opprett-konto")
        .form(form)
        .await
        .assert_redirect_to("/opprett-konto")
        .assert_session_missing_input("altcha")
        .assert_session_missing_input("password");
    assert!(!exists("mari").await?);
    mail.assert_sent_times::<AccountNotice>(0);
    Ok(())
}

#[laravel::test(app = protected)]
async fn a_signed_proof_works_once_across_form_and_api(app: Application) -> laravel::Result<()> {
    let mail = laravel::mail::fake();
    let payload = proof(&app).await;
    for field in ["/challenge/signature", "/solution/derivedKey"] {
        let mut changed = payload.clone();
        *changed.pointer_mut(field).unwrap() = json!("0".repeat(64));
        assert_needs_proof(&register_in_the_app(&app, json!({"altcha":encoded(&changed)})).await);
    }
    let answer = encoded(&payload);
    let mut form = mari().to_vec();
    form.push(("altcha", &answer));
    app.post("/nn/register")
        .form(form)
        .await
        .assert_redirect_to("/nn/profil");
    assert!(exists("mari").await?);
    let data = json!({"name":"Ola", "email":"ola@example.com","username":"ola","password":PASSWORD,"altcha":answer});
    assert_needs_proof(&register_in_the_app(&app, data).await);
    assert!(!exists("ola").await?);
    mail.assert_sent_times::<AccountNotice>(1);
    Ok(())
}

#[laravel::test(app = protected)]
async fn only_one_simultaneous_signup_can_spend_a_proof(app: Application) -> laravel::Result<()> {
    let mail = laravel::mail::fake();
    let answer = encoded(&proof(&app).await);
    let signup = |username: &str| {
        let data = json!({"name":"Example","email":format!("{username}@example.com"),"username":username,"password":PASSWORD,"altcha":answer});
        register_in_the_app(&app, data)
    };
    let (first, second) = task::join!(signup("mari"), signup("ola"));
    let (ok, refused) = if exists("mari").await? {
        (first, second)
    } else {
        (second, first)
    };
    ok.assert_status(201);
    assert_needs_proof(&refused);
    mail.assert_sent_times::<AccountNotice>(1);
    Ok(())
}

#[laravel::test(app = protected)]
async fn invalid_forms_spend_the_proof_and_unused_proofs_expire(app: Application) {
    let invalid = json!({"altcha":encoded(&proof(&app).await)});
    let validation = register_in_the_app(&app, invalid.clone()).await;
    validation.assert_status(422);
    assert_eq!(validation.json()["errors"]["name"][0], "account.error.name_required");
    assert_needs_proof(&register_in_the_app(&app, invalid).await);

    let unused = json!({"altcha":encoded(&proof(&app).await)});
    app.travel(301.seconds());
    assert_needs_proof(&register_in_the_app(&app, unused).await);
}

/// The stores of the running site: the setting is a row that every process reads and a restart keeps.
fn app_with_the_sites_stores() -> Application {
    app::testing::configure()
        .with_envs([("SESSION_DRIVER", "database"), ("FEATURE_STORE", "database")])
        .create()
}

/// An administrator signed in, with the door of `/admin` open.
async fn door(app: &Application) -> laravel::Result<TestResponse> {
    let mut admin = create!(User::factory() {
        username: "sjef",
        email: "sjef@example.com",
        password: PASSWORD,
    })
    .await?;
    update!(admin { is_admin: true }).await?;
    let session = app
        .post("/login")
        .form([("email", "sjef@example.com"), ("password", PASSWORD)])
        .await;
    session.assert_redirect_to("/profil");
    let opened = app
        .post("/admin/confirm")
        .with_cookies_from(&session)
        .form([("password", PASSWORD)])
        .await;
    opened.assert_redirect_to("/admin");

    Ok(opened)
}

/// The switch on the panel's front page.
async fn switch(app: &Application, door: &TestResponse, open: bool) -> TestResponse {
    app.patch("/admin/settings")
        .with_cookies_from(door)
        .json(json!({ "registration_open": open, "was": { "registration_open": !open } }))
        .await
}

fn mari() -> [(&'static str, &'static str); 4] {
    [
        ("name", "Mari Eksempel"),
        ("username", "mari"),
        ("email", "mari@example.com"),
        ("password", PASSWORD),
    ]
}

async fn register(app: &Application, path: &str) -> TestResponse {
    app.post(path).from(&page_of(path)).form(mari()).await
}

/// The register page in the language of `path`, where its form posts to.
fn page_of(path: &str) -> String {
    path.replace("/register", "/opprett-konto")
}

async fn register_in_the_app(app: &Application, body: Value) -> TestResponse {
    app.post("/api/auth/register").json(body).await
}

async fn exists(username: &str) -> laravel::Result<bool> {
    Ok(User::first_where(User::username.eq(username)).await?.is_some())
}

/// The log as `(action, account, fields)`, oldest first.
async fn logged() -> laravel::Result<Vec<(String, Option<u64>, Vec<String>)>> {
    Ok(AdminAction::query()
        .order_by(AdminAction::id.asc())
        .get()
        .await?
        .into_iter()
        .map(|row| (row.action, row.user_id, row.fields.0))
        .collect())
}

#[laravel::test(app = app_with_the_sites_stores)]
async fn closed_registration_refuses_the_site_in_every_language(app: Application) -> laravel::Result<()> {
    let door = door(&app).await?;
    switch(&app, &door, false).await.assert_ok();

    for locale in Locale::ALL {
        let path = locale.path("/register");

        let page = app.get(page_of(&path)).await;
        page.assert_ok().assert_see(CLOSED);
        page.assert_inertia()
            .component("account/Register")
            .equals("open", false);
        // The login page does not lead there either.
        app.get(locale.path("/logg-inn"))
            .await
            .assert_inertia()
            .component("account/Login")
            .equals("canRegister", false);
        // Back to the page, which says why.
        register(&app, &path).await.assert_redirect_to(page_of(&path));
    }
    assert!(!exists("mari").await?);

    Ok(())
}

/// Refused before the rules run: they would tell whether an address or a username has an account.
#[laravel::test(app = app_with_the_sites_stores)]
async fn closed_registration_refuses_the_apps_and_tells_nothing_else(app: Application) -> laravel::Result<()> {
    let door = door(&app).await?;
    switch(&app, &door, false).await.assert_ok();

    app.get("/api/auth/altcha").await.assert_status(404);
    let refused = app.post("/api/auth/username").json(json!({"username":"sjef"})).await;
    refused.assert_status(422);
    assert_eq!(refused.json()["errors"]["email"][0], CLOSED);
    for body in [
        json!({ "name": "Mari", "username": "mari", "email": "mari@example.com", "password": PASSWORD }),
        json!({ "name": "Mari", "username": "sjef", "email": "sjef@example.com", "password": PASSWORD }),
        json!({}),
    ] {
        let refused = register_in_the_app(&app, body).await;
        refused.assert_status(422);
        assert_eq!(
            refused.json(),
            json!({ "message": CLOSED, "errors": { "email": [CLOSED] } })
        );
    }
    assert!(!exists("mari").await?);

    Ok(())
}

#[laravel::test(app = app_with_the_sites_stores)]
async fn signing_in_and_the_panels_own_accounts_go_on_while_it_is_closed(app: Application) -> laravel::Result<()> {
    let door = door(&app).await?;
    switch(&app, &door, false).await.assert_ok();

    app.get("/logg-inn").await.assert_ok();
    app.post("/api/auth/login")
        .json(json!({ "email": "sjef@example.com", "password": PASSWORD }))
        .await
        .assert_ok();
    let made = app
        .post("/admin/users")
        .with_cookies_from(&door)
        .json(json!({ "name": "Kari Eksempel", "username": "kari", "email": "kari@example.com" }))
        .await;
    made.assert_status(201);
    let password = made.json()["password"].as_str().expect("a password").to_owned();
    app.post("/api/auth/login")
        .json(json!({ "email": "kari@example.com", "password": password }))
        .await
        .assert_ok();

    Ok(())
}

#[laravel::test(app = app_with_the_sites_stores)]
async fn opening_it_again_lets_people_in(app: Application) -> laravel::Result<()> {
    let door = door(&app).await?;
    switch(&app, &door, false).await.assert_ok();

    let opened = switch(&app, &door, true).await;

    opened.assert_ok();
    assert_eq!(opened.json(), json!({ "value": true }));
    app.get("/opprett-konto").await.assert_inertia().equals("open", true);
    app.get("/logg-inn").await.assert_inertia().equals("canRegister", true);
    let registered = register(&app, "/register").await;
    registered.assert_redirect_to("/profil");
    // The new browser is kept signed in like one that logged in: a row, and its own cookie.
    assert!(registered.cookie("turlink_browser").is_some());
    let rows = db::query!(
        "SELECT count(*) FROM browser_sign_ins b JOIN users u ON u.id = b.user_id WHERE u.username = 'mari'"
    )
    .scalar::<i64>()
    .await?;
    assert_eq!(rows, Some(1));
    register_in_the_app(
        &app,
        json!({ "name": "Ola", "username": "ola", "email": "ola@example.com", "password": PASSWORD }),
    )
    .await
    .assert_status(201);

    Ok(())
}

#[laravel::test(app = app_with_the_sites_stores)]
async fn the_front_page_shows_the_setting_and_the_log_keeps_each_change(app: Application) -> laravel::Result<()> {
    let door = door(&app).await?;
    let shown = async || {
        let page = app.get("/admin").with_cookies_from(&door).await;
        page.assert_ok();
        page.assert_inertia().prop("settings").cloned()
    };
    // Open in development and in tests; production begins closed (`features`).
    assert_eq!(
        shown().await,
        Some(json!({ "registration_open": true, "notices_pending": false, "contributed_routes_open": true }))
    );

    switch(&app, &door, false).await.assert_ok();
    assert_eq!(
        shown().await,
        Some(json!({ "registration_open": false, "notices_pending": false, "contributed_routes_open": true }))
    );
    // What is already so changes and logs nothing: another tab, or a second press.
    let again = switch(&app, &door, false).await;
    again.assert_ok();
    assert_eq!(again.json(), json!({ "value": false }));
    switch(&app, &door, true).await.assert_ok();

    let expected = ["close_registration", "open_registration"].map(|action| (action.to_owned(), None, Vec::new()));
    assert_eq!(logged().await?, expected);
    app.get("/admin/actions")
        .with_cookies_from(&door)
        .await
        .assert_ok()
        .assert_see("admin.action.close_registration");

    Ok(())
}

#[laravel::test(app = app_with_the_sites_stores)]
async fn a_change_that_says_nothing_is_refused(app: Application) -> laravel::Result<()> {
    let door = door(&app).await?;

    for body in [json!({}), json!({ "registration_open": null })] {
        app.patch("/admin/settings")
            .with_cookies_from(&door)
            .json(body)
            .await
            .assert_status(422);
    }
    assert!(logged().await?.is_empty());
    register(&app, "/register").await.assert_redirect_to("/profil");

    Ok(())
}

/// The setting and its row in the log are one change: when the log cannot be written, nothing is closed.
#[laravel::test(app = app_with_the_sites_stores)]
async fn a_change_that_cannot_be_logged_is_not_made(app: Application) -> laravel::Result<()> {
    let door = door(&app).await?;
    app.get("/opprett-konto").await.assert_inertia().equals("open", true);
    db::query!("ALTER TABLE admin_actions ADD CONSTRAINT nothing_more CHECK (false) NOT VALID")
        .statement()
        .await?;

    switch(&app, &door, false).await.assert_status(500);

    app.get("/opprett-konto").await.assert_inertia().equals("open", true);

    Ok(())
}

/// A release approved by the operator for all four languages. No real provider or address.
fn published() -> Application {
    app::testing::configure()
        .with_envs([
            ("MAIL_MAILER", "smtp"),
            ("MAIL_HOST", "127.0.0.1"),
            ("MAIL_PORT", "1"),
            ("CONTACT_EMAIL", "privacy@example.com"),
            ("LEGAL_OPERATOR", "Example Operator"),
            ("LEGAL_PROCESSING_NB", "Eksempel"),
            ("LEGAL_PROCESSING_NN", "Døme"),
            ("LEGAL_PROCESSING_EN", "Example"),
            ("LEGAL_PROCESSING_ES", "Ejemplo"),
            ("LEGAL_TRANSFERS_NB", "Transfer <test> nb"),
            ("LEGAL_TRANSFERS_NN", "Transfer <test> nn"),
            ("LEGAL_TRANSFERS_EN", "Transfer <test> en"),
            ("LEGAL_TRANSFERS_ES", "Transfer <test> es"),
            ("LEGAL_RETENTION_NB", "Removal nb"),
            ("LEGAL_RETENTION_NN", "Removal nn"),
            ("LEGAL_RETENTION_EN", "Removal en"),
            ("LEGAL_RETENTION_ES", "Removal es"),
            ("LEGAL_PUBLISHED_VERSION", app::config::legal::VERSION),
        ])
        .create()
}

#[laravel::test(app = published)]
async fn acceptance_belongs_to_the_published_terms_and_the_language_shown(app: Application) -> laravel::Result<()> {
    let mail = laravel::mail::fake();
    let version = app::config::legal::VERSION;
    app.get("/nn/opprett-konto")
        .await
        .assert_inertia()
        .equals("termsVersion", version);
    assert_eq!(
        app.get("/api/auth/terms").await.json(),
        json!({"version": version, "altcha_required":false, "username_suggestions":true})
    );

    register(&app, "/nn/register")
        .await
        .assert_redirect_to("/nn/opprett-konto");
    assert!(!exists("mari").await?);
    mail.assert_sent_times::<AccountNotice>(0);
    let mut form = mari().to_vec();
    form.extend([("terms_version", version), ("terms_locale", "es")]);
    app.post("/nn/register")
        .form(form)
        .await
        .assert_redirect_to("/nn/profil");

    let mut body = json!({"name":"Ola", "email":"ola@example.com", "username":"ola", "password":PASSWORD});
    for (v, language) in [(None, "en"), (Some("outdated"), "en"), (Some(version), "other")] {
        body["terms_version"] = json!(v);
        body["terms_locale"] = json!(language);
        let refused = register_in_the_app(&app, body.clone()).await;
        refused.assert_status(422);
        assert_eq!(refused.json()["errors"]["terms_version"][0], "account.error.terms");
        if v.is_none() {
            answers::check("register-terms", refused.json());
        }
        assert!(!exists("ola").await?);
    }
    mail.assert_sent_times::<AccountNotice>(1);
    mail.assert_sent_to::<AccountNotice>("mari@example.com");
    body["terms_locale"] = json!("en");
    register_in_the_app(&app, body).await.assert_status(201);
    mail.assert_sent_times::<AccountNotice>(2);
    mail.assert_sent_to::<AccountNotice>("ola@example.com");
    assert_eq!(
        db::query!(
            "SELECT count(*) FROM users WHERE terms_version={version} AND terms_accepted_at IS NOT NULL
                    AND ((username='mari' AND terms_locale='nn') OR (username='ola' AND terms_locale='en'))"
        )
        .scalar::<i64>()
        .await?,
        Some(2)
    );
    Ok(())
}

#[laravel::test]
async fn a_draft_never_records_agreement_even_when_the_client_sends_a_version(app: Application) -> laravel::Result<()> {
    assert_eq!(
        app.get("/api/auth/terms").await.json(),
        json!({"version": null, "altcha_required":false, "username_suggestions":true})
    );
    let mut form = mari().to_vec();
    form.push(("terms_version", app::config::legal::VERSION));
    app.post("/register").form(form).await.assert_redirect_to("/profil");
    assert_eq!(
        db::query!(
            "SELECT terms_version IS NULL AND terms_locale IS NULL AND terms_accepted_at IS NULL
                           FROM users WHERE username='mari'"
        )
        .scalar::<bool>()
        .await?,
        Some(true)
    );
    Ok(())
}
