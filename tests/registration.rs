//! Closing and opening registration from `/admin` (`src/features.rs`, `src/http/handlers/admin/settings.rs`):
//! who is refused while it is closed, what goes on working, and what the log keeps. Who reaches the route at
//! all is `tests/admin.rs`. Every person, address and password here is made up.

use app::mail::AccountNotice;
use app::models::{AdminAction, User};
use app::support::Locale;
use laravel::db;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Value, json};

const PASSWORD: &str = "correct-horse";
const CLOSED: &str = "account.error.registration_closed";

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
    session.assert_redirect_to("/profile");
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
    app.post(path).from(path).form(mari()).await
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

        let page = app.get(path.as_str()).await;
        page.assert_ok().assert_see(CLOSED);
        page.assert_inertia()
            .component("account/Register")
            .equals("open", false);
        // The login page does not lead there either.
        app.get(locale.path("/login"))
            .await
            .assert_inertia()
            .component("account/Login")
            .equals("canRegister", false);
        // Back to the page, which says why.
        register(&app, &path).await.assert_redirect_to(&path);
    }
    assert!(!exists("mari").await?);

    Ok(())
}

/// Refused before the rules run: they would tell whether an address or a username has an account.
#[laravel::test(app = app_with_the_sites_stores)]
async fn closed_registration_refuses_the_apps_and_tells_nothing_else(app: Application) -> laravel::Result<()> {
    let door = door(&app).await?;
    switch(&app, &door, false).await.assert_ok();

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

    app.get("/login").await.assert_ok();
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
    app.get("/register").await.assert_inertia().equals("open", true);
    app.get("/login").await.assert_inertia().equals("canRegister", true);
    let registered = register(&app, "/register").await;
    registered.assert_redirect_to("/profile");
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
    register(&app, "/register").await.assert_redirect_to("/profile");

    Ok(())
}

/// The setting and its row in the log are one change: when the log cannot be written, nothing is closed.
#[laravel::test(app = app_with_the_sites_stores)]
async fn a_change_that_cannot_be_logged_is_not_made(app: Application) -> laravel::Result<()> {
    let door = door(&app).await?;
    app.get("/register").await.assert_inertia().equals("open", true);
    db::query!("ALTER TABLE admin_actions ADD CONSTRAINT nothing_more CHECK (false) NOT VALID")
        .statement()
        .await?;

    switch(&app, &door, false).await.assert_status(500);

    app.get("/register").await.assert_inertia().equals("open", true);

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
    app.get("/nn/register")
        .await
        .assert_inertia()
        .equals("termsVersion", version);
    assert_eq!(app.get("/api/auth/terms").await.json(), json!({"version": version}));

    register(&app, "/nn/register").await.assert_redirect_to("/nn/register");
    assert!(!exists("mari").await?);
    mail.assert_sent_times::<AccountNotice>(0);
    let mut form = mari().to_vec();
    form.extend([("terms_version", version), ("terms_locale", "es")]);
    app.post("/nn/register")
        .form(form)
        .await
        .assert_redirect_to("/nn/profile");

    let mut body = json!({"name":"Ola", "email":"ola@example.com", "username":"ola", "password":PASSWORD});
    for (v, language) in [(None, "en"), (Some("outdated"), "en"), (Some(version), "other")] {
        body["terms_version"] = json!(v);
        body["terms_locale"] = json!(language);
        let refused = register_in_the_app(&app, body.clone()).await;
        refused.assert_status(422);
        assert_eq!(refused.json()["errors"]["terms_version"][0], "account.error.terms");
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
    assert_eq!(app.get("/api/auth/terms").await.json(), json!({"version": null}));
    let mut form = mari().to_vec();
    form.push(("terms_version", app::config::legal::VERSION));
    app.post("/register").form(form).await.assert_redirect_to("/profile");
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
