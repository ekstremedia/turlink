//! The owner shortcut is a local browser sign-in. A client cannot pick an account or gain permissions.

mod support;

use app::config::developer::Developer;
use app::support::Locale;
use laravel::db;
use laravel::testing::TestRequest;
use laravel::testing::prelude::*;
use support::accounts::{account, administrator, test_password};

const HOST: &str = "localhost:8150";
const ORIGIN: &str = "http://localhost:8150";
const LOCAL: [u8; 4] = [127, 0, 0, 1];
const BRIDGE: [u8; 4] = [172, 19, 0, 1];

fn site(environment: &'static str, owner: &'static str) -> Application {
    app::testing::configure()
        .with_envs([("DEV_LOGIN_USER", owner), ("DEV_LOGIN_DOCKER", "false")])
        .with_config(move |config, _| {
            config.section_mut::<Developer>().environment = environment.into();
            config.app.url = ORIGIN.into();
        })
        .create()
}

fn local() -> Application {
    site("local", "mari")
}

fn production() -> Application {
    site("production", "mari")
}

fn unconfigured() -> Application {
    site("local", "")
}

fn press(app: &Application, path: &str) -> TestRequest {
    app.post(path)
        .with_ip(LOCAL)
        .header("host", HOST)
        .header("origin", ORIGIN)
}

#[laravel::test(app = local)]
async fn only_the_configured_account_can_sign_in_in_each_language(app: Application) -> laravel::Result<()> {
    let owner = account("mari").await?;
    let other = administrator("kari").await?;
    for locale in Locale::ALL {
        let page = app
            .get(locale.path("/logg-inn"))
            .with_ip(LOCAL)
            .header("host", HOST)
            .await;
        page.assert_ok().assert_dont_see("mari@example.com");
        page.assert_inertia()
            .equals("localLogin.profile", locale.t("dev_login.profile"))
            .equals("localLogin.panel", serde_json::Value::Null);
        press(&app, &locale.path("/login/local-panel"))
            .await
            .assert_status(404)
            .assert_guest();
        let entered = press(&app, &locale.path("/login/local"))
            .form([("username", "kari"), ("next", "//example.org")])
            .await;
        entered
            .assert_redirect_to(locale.path("/profil"))
            .assert_authenticated_as(&owner);
        app.get("/admin").with_cookies_from(&entered).await.assert_status(404);
        app.post("/profile/passkeys/options")
            .with_cookies_from(&entered)
            .await
            .assert_status(423);
    }
    let signed_in = app
        .post("/login")
        .form([("email", other.email.as_str()), ("password", test_password())])
        .await;
    signed_in.assert_authenticated_as(&other);
    press(&app, "/login/local")
        .with_cookies_from(&signed_in)
        .await
        .assert_redirect_to("/profil")
        .assert_authenticated_as(&other);
    Ok(())
}

#[laravel::test(app = local)]
async fn admin_returns_to_the_requested_panel_without_storing_confirmation(app: Application) -> laravel::Result<()> {
    let owner = administrator("mari").await?;
    let path = "/nn/admin/brukere?page=2";
    let guest = app.get(path).with_ip(LOCAL).header("host", HOST).await;
    guest.assert_redirect_to("/nn/logg-inn");
    let page = app
        .get("/nn/logg-inn")
        .with_cookies_from(&guest)
        .with_ip(LOCAL)
        .header("host", HOST)
        .await;
    page.assert_inertia()
        .equals("localLogin.panel", Locale::Nn.t("dev_login.panel"));
    let entered = press(&app, "/nn/login/local-panel").with_cookies_from(&page).await;
    entered.assert_redirect_to(path).assert_authenticated_as(&owner);
    app.get("/nn/admin")
        .with_cookies_from(&entered)
        .with_ip(LOCAL)
        .header("host", HOST)
        .await
        .assert_ok();
    app.get("/nn/admin")
        .with_cookies_from(&entered)
        .with_ip([203, 0, 113, 9])
        .header("host", HOST)
        .await
        .assert_redirect_to("/nn/admin/bekreft");
    app.post("/profile/passkeys/options")
        .with_cookies_from(&entered)
        .await
        .assert_status(423);
    press(&app, "/login/local-panel").await.assert_redirect_to("/admin");
    let guest = app.get("/es/admin/logg").with_ip(LOCAL).header("host", HOST).await;
    press(&app, "/en/login/local-panel")
        .with_cookies_from(&guest)
        .await
        .assert_redirect_to("/en/admin");
    Ok(())
}

async fn unavailable(app: &Application) {
    app.get("/logg-inn")
        .with_ip(LOCAL)
        .header("host", HOST)
        .await
        .assert_ok()
        .assert_dont_see("localLogin");
    for path in ["/login/local", "/login/local-panel"] {
        press(app, path).await.assert_status(404).assert_guest();
    }
}

#[laravel::test(app = production)]
async fn production_has_no_shortcut_even_on_loopback(app: Application) -> laravel::Result<()> {
    administrator("mari").await?;
    unavailable(&app).await;
    Ok(())
}

#[laravel::test(app = unconfigured)]
async fn an_ordinary_local_site_has_no_shortcut(app: Application) -> laravel::Result<()> {
    administrator("mari").await?;
    unavailable(&app).await;
    Ok(())
}

#[laravel::test(app = local)]
async fn the_listener_origin_and_owner_must_all_match(app: Application) -> laravel::Result<()> {
    unavailable(&app).await;
    administrator("mari").await?;
    for (ip, host) in [
        (LOCAL, "localhost:8140"),
        (LOCAL, "127.0.0.1:8150"),
        (LOCAL, "example.org:8150"),
        (BRIDGE, HOST),
        ([203, 0, 113, 1], HOST),
    ] {
        app.get("/logg-inn")
            .with_ip(ip)
            .header("host", host)
            .await
            .assert_dont_see("localLogin");
        app.post("/login/local")
            .with_ip(ip)
            .header("host", host)
            .header("origin", ORIGIN)
            .await
            .assert_status(404)
            .assert_guest();
    }
    for origin in ["null", "http://localhost:8140", "https://example.org"] {
        app.post("/login/local")
            .with_ip(LOCAL)
            .header("host", HOST)
            .header("origin", origin)
            .await
            .assert_status(404)
            .assert_guest();
    }
    app.post("/login/local")
        .with_ip(LOCAL)
        .header("host", HOST)
        .await
        .assert_status(404)
        .assert_guest();
    press(&app, "/login/local")
        .header("x-forwarded-for", "127.0.0.1")
        .await
        .assert_status(404)
        .assert_guest();
    Ok(())
}

#[laravel::test(app = local)]
async fn the_local_login_lookup_uses_the_username_index(_app: Application) -> laravel::Result<()> {
    db::query!(
        "INSERT INTO users (name,username,email,password,created_at,updated_at)
        SELECT 'Person ' || n,'p' || n,'p' || n || '@example.com','x',now(),now() FROM generate_series(1,5000) n"
    )
    .statement()
    .await?;
    db::query!("ANALYZE users").statement().await?;
    let plan = db::query!("EXPLAIN ANALYZE SELECT is_admin FROM users WHERE username = 'p1234' AND banned_at IS NULL")
        .select_as::<String>()
        .await?
        .join("\n");
    assert!(plan.contains("Index Scan") && plan.contains("username"), "{plan}");
    Ok(())
}

fn docker() -> Application {
    app::testing::configure()
        .with_envs([("DEV_LOGIN_USER", "mari")])
        .with_config(|config, _| {
            let developer = config.section_mut::<Developer>();
            developer.environment = "local".into();
            developer.gateway = Some(BRIDGE.into());
            config.app.url = ORIGIN.into();
        })
        .create()
}

#[laravel::test(app = docker)]
async fn only_the_docker_gateway_can_skip_the_prompt_for_the_owner(app: Application) -> laravel::Result<()> {
    let owner = administrator("mari").await?;
    let other = administrator("kari").await?;
    let entered = app
        .post("/login/local-panel")
        .with_ip(BRIDGE)
        .header("host", HOST)
        .header("origin", ORIGIN)
        .await;
    entered.assert_redirect_to("/admin").assert_authenticated_as(&owner);
    app.get("/admin")
        .with_ip(BRIDGE)
        .header("host", HOST)
        .with_cookies_from(&entered)
        .await
        .assert_ok();
    app.get("/admin")
        .with_ip(BRIDGE)
        .header("host", HOST)
        .acting_as(&other)
        .await
        .assert_redirect_to("/admin/bekreft");
    let peer = [172, 19, 0, 2];
    app.post("/login/local-panel")
        .with_ip(peer)
        .header("host", HOST)
        .header("origin", ORIGIN)
        .await
        .assert_status(404)
        .assert_guest();
    app.get("/admin")
        .with_ip(peer)
        .header("host", HOST)
        .with_cookies_from(&entered)
        .await
        .assert_redirect_to("/admin/bekreft");
    Ok(())
}
