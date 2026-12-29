//! Simulated Mark's panel (`/admin/mark`, DEV only): where it exists, what it runs and what it lets through from
//! the runs (`src/http/handlers/admin/mark*.rs`, `src/support/{dev_site,mark}.rs`). The tools are faked, except
//! where stopping a real process is the point; their own behaviour is `tests/mark_panel.test.mjs`.

use std::future::IntoFuture;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

use app::config::developer::Developer;
use app::features;
use app::models::{Action, AdminAction, BrowserSignIn, Trip, User};
use app::support::mark::{Failure, MarkDriver, Reason, WalkState};
use app::support::mark_browser::MarkLinks;
use laravel::config::session::Driver;
use laravel::db;
use laravel::feature;
use laravel::http::{Next, middleware};
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::process::{self, Process, ProcessFake};
use laravel::task;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use tokio::sync::Notify;

const PASSWORD: &str = "correct-horse";
const TRIP: &str = "7f0c1f3a-6a52-4c55-9d3b-2f1f0c6d9e11";
const STATUS: &str = "node bin/agent/mark-panel.mjs status *";
const DRIVER_LINE: &str = "node bin/agent/mark-walk-cli.mjs run ";
const DRIVER: &str = "node bin/agent/mark-walk-cli.mjs run *";
const CLAIM: &str = "node bin/agent/mark-panel.mjs claim *";

/// An app that takes `environment` for its `APP_ENV` where Mark's panel asks, at `url`.
fn site(environment: &'static str, url: &'static str) -> Application {
    app::testing::configure()
        .with_config(move |config, _| {
            config.section_mut::<Developer>().environment = environment.into();
            config.app.url = url.into();
            // As `.env` has it: the browser sessions the panel ends are rows of the `sessions` table.
            config.session.driver = Driver::Database;
        })
        .create()
}

/// A developer's own site: the only kind of place where Mark's panel is.
fn developer_site() -> Application {
    site("local", "http://localhost:8140")
}

/// A developer's site whose stored sessions cannot be read, so that the panel could not end one.
fn encrypted_sessions() -> Application {
    app::testing::configure()
        .with_config(|config, _| {
            config.section_mut::<Developer>().environment = "local".into();
            config.app.url = "http://localhost:8140".into();
            config.session.driver = Driver::Database;
            config.session.encrypt = true;
        })
        .create()
}

/// Production's environment, whatever address it claims.
fn production() -> Application {
    site("production", "http://localhost:8140")
}

/// A developer's environment behind a public address, as a development copy on a server is served.
fn public_address() -> Application {
    site("local", "https://turlink.no")
}

async fn administrator() -> laravel::Result<User> {
    let mut user = create!(User::factory() {
        username: "mari",
        email: "mari@example.com",
        password: PASSWORD,
    })
    .await?;
    update!(user { is_admin: true }).await?;

    Ok(user)
}

async fn mark() -> laravel::Result<User> {
    create!(User::factory() { username: "mark_skog", email: "mark_skog@example.com" }).await
}

/// A session of a new administrator whose door is open.
async fn open_door(app: &Application) -> laravel::Result<TestResponse> {
    let admin = administrator().await?;
    let session = app
        .post("/login")
        .form([("email", admin.email.as_str()), ("password", PASSWORD)])
        .await;
    let opened = app
        .post("/admin/confirm")
        .with_cookies_from(&session)
        .form([("password", PASSWORD)])
        .await;
    opened.assert_redirect_to("/admin");

    Ok(opened)
}

async fn page(app: &Application, session: &TestResponse) -> TestResponse {
    let response = app.get("/admin/mark").with_cookies_from(session).await;
    response.assert_ok();

    response
}

fn walk(status: &str) -> Value {
    json!({
        "status": status,
        "route": "trollstien",
        "tripId": TRIP,
        "progressPercent": 25.5,
        "acknowledgedFixes": 40,
        "liveSharing": "resolved",
        "conflict": "route",
    })
}

/// What `status` answers, with fields no page may get.
fn status(walk: Value, driver: &str) -> String {
    json!({
        "setup": true,
        "walk": walk,
        "routes": ["trollstien", "keiservarden"],
        "locks": { "driver": driver, "state": "free" },
        "password": "never-shown",
    })
    .to_string()
}

/// `status` when Mark has no walk.
fn idle(driver: &str) -> String {
    status(json!({ "status": "idle" }), driver)
}

/// `status` when something was done that the log does not have yet.
fn owing(status: String) -> String {
    let mut status: Value = serde_json::from_str(&status).expect("JSON");
    status["unlogged"] = json!(true);

    status.to_string()
}

/// What `claim` answers: what the log is still owed, and who pressed for each.
fn owed(done: &[(&str, i64)]) -> String {
    let owed: Vec<_> = done
        .iter()
        .map(|(action, by)| json!({ "action": action, "by": by }))
        .collect();

    json!({ "owed": owed }).to_string()
}

/// `claim` when the log is owed live offers alone.
fn offers(admins: &[i64]) -> String {
    let done: Vec<_> = admins.iter().map(|&admin| ("request-live", admin)).collect();

    owed(&done)
}

/// The log as action and administrator.
async fn pressed() -> laravel::Result<Vec<(String, i64)>> {
    Ok(AdminAction::query()
        .order_by(AdminAction::id.asc())
        .get()
        .await?
        .into_iter()
        .map(|row| (row.action.clone(), row.admin_id as i64))
        .collect())
}

/// The number of the administrator [`open_door`] made.
async fn admin_id() -> laravel::Result<i64> {
    let admin = User::query().filter(User::username.eq("mari")).first().await?;

    Ok(admin.expect("the administrator").id as i64)
}

/// The live offers in the log, as who pressed and whose account.
async fn offers_logged() -> laravel::Result<Vec<(i64, Option<i64>)>> {
    Ok(AdminAction::query()
        .order_by(AdminAction::id.asc())
        .get()
        .await?
        .into_iter()
        .filter(|row| row.action == "mark_request_live")
        .map(|row| (row.admin_id as i64, row.user_id.map(|id| id as i64)))
        .collect())
}

/// How many of the commands run so far begin with `line`. The fake's own assertions want the whole command.
fn runs(processes: &ProcessFake, line: &str) -> usize {
    processes
        .ran()
        .iter()
        .filter(|process| process.command().starts_with(line))
        .count()
}

/// The log as action and account.
async fn logged() -> laravel::Result<Vec<(String, Option<i64>)>> {
    Ok(AdminAction::query()
        .order_by(AdminAction::id.asc())
        .get()
        .await?
        .into_iter()
        .map(|row| (row.action.clone(), row.user_id.map(|id| id as i64)))
        .collect())
}

/// Every route of the panel, with what a well-formed press sends.
fn routes() -> Vec<(&'static str, &'static str)> {
    vec![
        ("GET", "/admin/mark"),
        ("POST", "/admin/mark/setup"),
        ("POST", "/admin/mark/driver"),
        ("DELETE", "/admin/mark/driver"),
        ("DELETE", "/admin/mark/walk"),
        ("DELETE", "/admin/mark/sharing"),
        ("DELETE", "/admin/mark/locks"),
        ("GET", "/admin/mark/accounts?q=kari"),
        ("POST", "/admin/mark/friends"),
        ("PUT", "/admin/mark/friends/1"),
        ("DELETE", "/admin/mark/friends/1"),
        ("POST", "/admin/mark/browser"),
        ("DELETE", "/admin/mark/browser"),
    ]
}

/// Every route is the ordinary `404` for a confirmed administrator, asked at `host`, and nothing is run. A link
/// that waits is refused too, asked at each of `link_hosts`.
async fn assert_not_there(app: &Application, host: &str, link_hosts: &[&str]) -> laravel::Result<()> {
    let processes = process::fake().prevent_stray_processes();
    let session = open_door(app).await?;
    // A link that would work where the panel is: it is the place that refuses it, not its secret.
    let token = app.resolve::<MarkLinks>().await.issue(1, mark().await?);

    for (method, path) in routes() {
        let request = match method {
            "GET" => app.get(path),
            "POST" => app.post(path),
            "PUT" => app.put(path),
            _ => app.delete(path),
        };
        let request = request.with_cookies_from(&session).header("host", host);
        let response = if method == "GET" {
            request.await
        } else {
            request.json(json!({})).await
        };
        response.assert_status(404);
    }
    // Nor is the place where a link is used.
    for host in link_hosts {
        app.post("/mark-browser")
            .header("host", *host)
            .form([("token", token.as_str())])
            .await
            .assert_status(404);
    }
    app.get("/admin")
        .with_cookies_from(&session)
        .header("host", host)
        .await
        .assert_ok()
        .assert_inertia()
        .missing("mark_menu");
    processes.assert_nothing_ran();

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Where it is
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_panel_is_not_there_in_the_testing_environment(app: Application) -> laravel::Result<()> {
    assert_not_there(&app, "localhost:8140", &["localhost:8140", "127.0.0.1:8140"]).await
}

#[laravel::test(app = public_address)]
async fn the_panel_is_not_there_behind_a_public_address(app: Application) -> laravel::Result<()> {
    assert_not_there(&app, "turlink.no", &["turlink.no", "127.0.0.1:8140"]).await
}

#[laravel::test(app = production)]
async fn the_panel_is_not_there_in_production(app: Application) -> laravel::Result<()> {
    assert_not_there(&app, "localhost:8140", &["localhost:8140", "127.0.0.1:8140"]).await
}

#[laravel::test(app = developer_site)]
async fn the_panel_is_not_there_under_another_host_name(app: Application) -> laravel::Result<()> {
    // At `127.0.0.1` this site is where a link works.
    assert_not_there(&app, "turlink.no", &["turlink.no"]).await
}

/// Whether the log page is sent the text for one of Mark's actions, and the one for an ordinary action.
async fn log_texts(app: &Application, session: &TestResponse) -> laravel::Result<(bool, bool)> {
    let response = app.get("/admin/actions").with_cookies_from(session).await;
    response.assert_ok();
    let page = response.assert_inertia();
    let messages = page.prop("messages").expect("the page has texts");

    Ok((
        messages.get("admin.action.mark_start").is_some(),
        messages.get("admin.action.ban").is_some(),
    ))
}

/// A developer's database keeps its rows of Mark when the site is served under another name or environment.
#[laravel::test(app = production)]
async fn the_log_names_a_row_of_marks_wherever_it_is_read(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    AdminAction::record(1, Action::MarkStart, None, &[]).await?;

    assert_eq!(log_texts(&app, &session).await?, (true, true));

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_log_with_no_row_of_marks_is_sent_no_text_of_marks(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    AdminAction::record(1, Action::Ban, None, &[]).await?;

    assert_eq!(log_texts(&app, &session).await?, (false, true));

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn only_a_local_admin_on_the_configured_listener_skips_the_extra_prompt(app: Application) -> laravel::Result<()> {
    let admin = administrator().await?;
    let other = account("kari").await?;
    for path in ["/admin", "/nn/admin/actions", "/es/admin/reviews"] {
        app.get(path)
            .acting_as(&admin)
            .with_ip([127, 0, 0, 1])
            .header("host", "localhost:8140")
            .await
            .assert_ok();
    }
    app.get("/admin/confirm")
        .acting_as(&admin)
        .with_ip([127, 0, 0, 1])
        .header("host", "127.0.0.1:8140")
        .await
        .assert_redirect_to("/admin");
    app.get("/admin")
        .acting_as(&other)
        .with_ip([127, 0, 0, 1])
        .header("host", "localhost:8140")
        .await
        .assert_status(404);
    for (ip, host) in [([203, 0, 113, 1], "localhost:8140"), ([127, 0, 0, 1], "localhost:8141")] {
        app.get("/admin")
            .acting_as(&admin)
            .with_ip(ip)
            .header("host", host)
            .await
            .assert_redirect_to("/admin/confirm");
    }
    Ok(())
}

#[laravel::test(app = production)]
async fn production_on_loopback_still_needs_confirmation(app: Application) -> laravel::Result<()> {
    let admin = administrator().await?;
    app.get("/admin")
        .acting_as(&admin)
        .with_ip([127, 0, 0, 1])
        .header("host", "localhost:8140")
        .await
        .assert_redirect_to("/admin/confirm");
    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_developers_site_has_the_menu_entry_and_the_page(app: Application) -> laravel::Result<()> {
    let _processes = process::fake()
        .with(STATUS, status(walk("paused"), "free"))
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    app.get("/admin")
        .with_cookies_from(&session)
        .await
        .assert_inertia()
        .equals("mark_menu", "Mark");
    // The other loopback name of the same listener is the same site.
    app.get("/en/admin/mark")
        .with_cookies_from(&session)
        .header("host", "127.0.0.1:8140")
        .await
        .assert_ok()
        .assert_header("cache-control", "private, no-store")
        .assert_header("x-robots-tag", "noindex")
        .assert_inertia()
        .component("admin/Mark")
        .equals("mark_menu", "Mark");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// What the page shows
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = developer_site)]
async fn the_page_shows_known_fields_of_the_tool_and_nothing_else(app: Application) -> laravel::Result<()> {
    let processes = process::fake()
        .with(STATUS, status(walk("paused"), "free"))
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    let response = page(&app, &session).await;

    response
        .assert_inertia()
        .equals("mark.setup", true)
        .equals("mark.mover", "nobody")
        .equals("mark.walk.status", "paused")
        .equals("mark.walk.progress_percent", 25.5)
        .equals("mark.routes", ["trollstien", "keiservarden"])
        .equals("mark.lock", Value::Null)
        .equals("mark.failure", Value::Null)
        // His own trip's name: the page unticks a choice to share when it changes.
        .equals("mark.walk.trip_id", TRIP)
        .missing("mark.walk.acknowledged_fixes")
        .missing("mark.walk.live_sharing")
        .missing("mark.walk.conflict");
    response.assert_dont_see("never-shown");
    processes.assert_ran_where(|process| {
        process.program() == "node"
            && process.arguments() == ["bin/agent/mark-panel.mjs", "status", "--origin=http://localhost:8140"]
    });

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn the_page_says_who_moves_mark_and_what_a_lock_is_worth(app: Application) -> laravel::Result<()> {
    let _processes = process::fake()
        .with(
            STATUS,
            process::sequence(["running", "unproven", "stale"].map(|driver| status(walk("walking"), driver))),
        )
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    for (mover, lock) in [
        ("terminal", Value::Null),
        ("terminal", json!("unproven")),
        ("nobody", json!("stale")),
    ] {
        page(&app, &session)
            .await
            .assert_inertia()
            .equals("mark.mover", mover)
            .equals("mark.lock", lock);
    }

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn the_page_shows_what_the_server_holds_of_marks_walk_alone(app: Application) -> laravel::Result<()> {
    let _processes = process::fake()
        .with(STATUS, status(walk("walking"), "running"))
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    let mark = mark().await?;
    let kari = create!(User::factory() { username: "kari", email: "kari@example.com" }).await?;
    let mut trip = create!(Trip {
        user: &kari,
        uuid: laravel::str::Uuid::parse_str(TRIP)?,
        started_at: laravel::now(),
    })
    .await?;

    // Another account's trip under the same id is not Mark's, and nothing of it is shown.
    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.stored", Value::Null)
        .equals("mark.audience", Vec::<Value>::new());

    let owner = mark.id as i64;
    update!(trip {
        user_id: mark.id,
        point_count: 40,
        distance_m: 1234.5,
    })
    .await?;
    let (id, peer) = (trip.id as i64, kari.id as i64);
    db::query!(
        "INSERT INTO friendships (requester_id, addressee_id, state, accepted_at, created_at, updated_at)
         VALUES ({owner}, {peer}, 'accepted', statement_timestamp(), statement_timestamp(), statement_timestamp())"
    )
    .insert()
    .await?;
    db::query!(
        "INSERT INTO live_sources (trip_id, credential_hash, verified_next_seq, source_until, grant_until)
         VALUES ({id}, 'synthetic', 0, statement_timestamp() + interval '1 hour',
                 statement_timestamp() + interval '1 hour')"
    )
    .insert()
    .await?;
    db::query!(
        "INSERT INTO live_grants (trip_id, friendship_id, viewer_id, epoch)
         SELECT {id}, f.id, {peer}, 0 FROM friendships f WHERE f.requester_id={owner}"
    )
    .insert()
    .await?;

    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.stored", json!({ "fixes": 40, "distance_m": 1234.5 }))
        .equals("mark.audience", json!([{ "username": "kari", "now": true }]));

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A tool that fails
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = developer_site)]
async fn an_old_failure_of_the_panels_driver_is_not_shown_while_another_moves_mark(
    app: Application,
) -> laravel::Result<()> {
    let _processes = process::fake()
        .with(DRIVER, process::result().error_output("secret").exit_code(1))
        .with(
            STATUS,
            process::sequence(
                [idle("free")]
                    .into_iter()
                    .chain(["free", "stale", "running", "unproven"].map(|driver| status(walk("paused"), driver))),
            ),
        )
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    let start = json!({ "route": "keiservarden", "at_percent": 10 });
    press(&app, &session, "POST", "/admin/mark/driver", start).await;

    let crashed = json!({ "reason": "crashed", "detail": null });
    // Nobody moves him: the failure says why. A terminal does, or may: it is old news beside that.
    for failure in [crashed.clone(), crashed, Value::Null, Value::Null] {
        page(&app, &session)
            .await
            .assert_inertia()
            .equals("mark.failure", failure);
    }

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_tool_that_fails_is_reduced_to_a_reason(app: Application) -> laravel::Result<()> {
    let failed = |output: &str| {
        process::result()
            .output(output)
            .error_output("postgres://secret")
            .exit_code(1)
    };
    let long = json!({ "error": "x".repeat(301) }).to_string();
    let _processes = process::fake()
        .with(
            STATUS,
            process::sequence([
                process::result().timed_out(),
                process::result().failed_to_start(std::io::ErrorKind::NotFound),
                failed("TypeError: secret-token at /Users/someone"),
                failed(r#"{"error":"Requires a DEV checkout."}"#),
                process::result().output("secret-token"),
                process::result().output(r#"{"setup":true,"walk":{"status":"flying"}}"#),
                failed(&long),
                failed("{\"error\":\"two\\nlines\"}"),
            ]),
        )
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    for (reason, detail) in [
        ("timed_out", None),
        ("unavailable", None),
        ("crashed", None),
        ("refused", Some("Requires a DEV checkout.")),
        ("bad_output", None),
        ("bad_output", None),
        ("bad_output", None),
        ("bad_output", None),
    ] {
        let response = page(&app, &session).await;
        response
            .assert_inertia()
            .equals("mark.failure", json!({ "reason": reason, "detail": detail }))
            .equals("mark.setup", false)
            .equals("mark.mover", "nobody");
        response.assert_dont_see("secret");
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The actions
// ---------------------------------------------------------------------------------------------

/// Presses a button and answers with the response, which goes back to the page.
async fn press(app: &Application, session: &TestResponse, method: &str, path: &str, body: Value) -> TestResponse {
    let request = match method {
        "POST" => app.post(path),
        "PUT" => app.put(path),
        _ => app.delete(path),
    };
    let response = request.with_cookies_from(session).json(body).await;
    response.assert_redirect_to("/admin/mark");

    response
}

/// The flash the page after `response` shows. A notice is a text key, and the page must be sent its text.
async fn flashed(app: &Application, response: &TestResponse, key: &str, expected: Value) {
    let _processes = process::fake()
        .with(STATUS, status(walk("paused"), "free"))
        .prevent_stray_processes();
    let page = page(app, response).await.assert_inertia();
    page.flash(key, &expected);
    if key == "notice" {
        let notice = expected.as_str().expect("a text key");
        let messages = page.prop("messages").expect("the page has texts");
        assert!(
            messages.get(notice).is_some(),
            "{notice} is flashed to a page that lacks its text"
        );
    }
}

#[laravel::test(app = developer_site)]
async fn setting_mark_up_runs_the_tool_and_logs_it(app: Application) -> laravel::Result<()> {
    let processes = process::fake()
        .with("node bin/agent/mark-panel.mjs setup *", "{}")
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    let mark = mark().await?;

    let response = press(&app, &session, "POST", "/admin/mark/setup", json!({})).await;

    processes.assert_ran_where(|process| {
        process.arguments() == ["bin/agent/mark-panel.mjs", "setup", "--origin=http://localhost:8140"]
            && process.timeout() == Some(180.seconds().into())
            // The tools read `.env` themselves: the server's secrets are not handed down.
            && !process.inherits_env()
            && process.env("PATH").is_some()
            && process.env("APP_KEY").is_none()
    });
    assert_eq!(logged().await?, [("mark_setup".to_owned(), Some(mark.id as i64))]);
    flashed(&app, &response, "notice", json!("admin.notice.mark_setup")).await;

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_setup_that_fails_is_shown_and_not_logged(app: Application) -> laravel::Result<()> {
    let _processes = process::fake()
        .with(
            "node bin/agent/mark-panel.mjs setup *",
            process::result()
                .output(r#"{"error":"Start the app first."}"#)
                .exit_code(1),
        )
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    let response = press(&app, &session, "POST", "/admin/mark/setup", json!({})).await;

    assert!(logged().await?.is_empty());
    flashed(
        &app,
        &response,
        "mark_failure",
        json!({ "reason": "refused", "detail": "Start the app first." }),
    )
    .await;

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn ending_the_walk_is_logged_only_when_it_finished(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let admin = admin_id().await?;
    let _processes = process::fake()
        .with(
            CLAIM,
            process::sequence([owed(&[]), owed(&[("finish", admin)]), owed(&[])]),
        )
        .with(
            "node bin/agent/mark-panel.mjs finish *",
            process::sequence([
                json!({ "walk": walk("conflict"), "ended": true }).to_string(),
                json!({ "walk": walk("finished"), "ended": true }).to_string(),
                json!({ "walk": walk("finished"), "ended": false }).to_string(),
            ]),
        )
        .prevent_stray_processes();

    press(&app, &session, "DELETE", "/admin/mark/walk", json!({})).await;
    assert!(logged().await?.is_empty());

    let response = press(&app, &session, "DELETE", "/admin/mark/walk", json!({})).await;
    assert_eq!(logged().await?, [("mark_end".to_owned(), None)]);
    flashed(&app, &response, "notice", json!("admin.notice.mark_ended")).await;

    // A tab left open on the walk still has the button: it ends nothing now.
    let response = press(&app, &session, "DELETE", "/admin/mark/walk", json!({})).await;
    assert_eq!(logged().await?.len(), 1);
    flashed(&app, &response, "notice", json!("admin.notice.mark_already_ended")).await;

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn stopping_the_sharing_names_marks_own_trip(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let admin = admin_id().await?;
    let processes = process::fake()
        .with(
            CLAIM,
            process::sequence([owed(&[]), owed(&[("stop-sharing", admin)]), owed(&[])]),
        )
        .with(
            STATUS,
            process::sequence([
                status(json!({ "status": "idle" }), "free"),
                status(walk("paused"), "free"),
                status(walk("paused"), "free"),
                status(walk("paused"), "free"),
            ]),
        )
        .with(
            "node bin/agent/mark-panel.mjs stop-sharing *",
            process::sequence([
                process::result()
                    .output(r#"{"error":"Could not verify the withdrawal."}"#)
                    .exit_code(1),
                process::result().output(json!({ "walk": walk("paused"), "stopped": true }).to_string()),
                process::result().output(json!({ "walk": walk("paused"), "stopped": false }).to_string()),
            ]),
        )
        .prevent_stray_processes();

    press(&app, &session, "DELETE", "/admin/mark/sharing", json!({})).await;
    assert_eq!(runs(&processes, "node bin/agent/mark-panel.mjs stop-sharing "), 0);
    assert!(logged().await?.is_empty());

    // A withdrawal the tool could not confirm is not one.
    press(&app, &session, "DELETE", "/admin/mark/sharing", json!({})).await;
    assert!(logged().await?.is_empty());

    press(&app, &session, "DELETE", "/admin/mark/sharing", json!({})).await;
    processes.assert_ran_where(|process| {
        process.arguments()
            == [
                "bin/agent/mark-panel.mjs",
                "stop-sharing",
                "--origin=http://localhost:8140",
                &format!("--trip-id={TRIP}"),
                &format!("--by={admin}"),
            ]
    });
    assert_eq!(logged().await?, [("mark_stop_sharing".to_owned(), None)]);

    // Nothing was shared any more: nothing is stopped, and nothing logged.
    let response = press(&app, &session, "DELETE", "/admin/mark/sharing", json!({})).await;
    assert_eq!(logged().await?.len(), 1);
    flashed(&app, &response, "notice", json!("admin.notice.mark_not_shared")).await;

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn clearing_a_lock_is_logged_only_when_one_was_cleared(app: Application) -> laravel::Result<()> {
    let _processes = process::fake()
        .with(
            "node bin/agent/mark-panel.mjs unlock *",
            process::sequence([r#"{"cleared":0}"#, r#"{"cleared":1}"#]),
        )
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    press(&app, &session, "DELETE", "/admin/mark/locks", json!({})).await;
    assert!(logged().await?.is_empty());

    press(&app, &session, "DELETE", "/admin/mark/locks", json!({})).await;
    assert_eq!(logged().await?, [("mark_unlock".to_owned(), None)]);

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_new_walk_takes_one_of_the_routes_and_one_starting_point(app: Application) -> laravel::Result<()> {
    let processes = process::fake().prevent_stray_processes();
    let session = open_door(&app).await?;

    for (body, field, message) in [
        (json!({ "route": "trollstien" }), "at_percent", "admin.mark.start_point"),
        (json!({ "at_percent": 10 }), "at_percent", "admin.mark.start_point"),
        (
            json!({ "route": "trollstien", "at_percent": 10, "minutes": 5 }),
            "at_percent",
            "admin.mark.start_point",
        ),
        (
            json!({ "route": "--help", "at_percent": 10 }),
            "route",
            "admin.mark.start_route",
        ),
        (
            json!({ "route": "../etc", "minutes": 1 }),
            "route",
            "admin.mark.start_route",
        ),
        (
            json!({ "route": "keiservarden", "at_percent": 100 }),
            "at_percent",
            "admin.mark.start_percent",
        ),
        (
            json!({ "route": "keiservarden", "minutes": -1 }),
            "minutes",
            "admin.mark.start_minutes",
        ),
    ] {
        app.post("/admin/mark/driver")
            .with_cookies_from(&session)
            .json(body)
            .await
            .assert_invalid_messages(&[(field, message)]);
    }
    processes.assert_nothing_ran();

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn starting_runs_the_drivers_foreground_loop_and_logs_it(app: Application) -> laravel::Result<()> {
    let processes = process::fake()
        .with(STATUS, idle("free"))
        .with(
            DRIVER,
            json!({ "simulated": true, "status": "walking", "route": "keiservarden" }).to_string(),
        )
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    let body = json!({ "route": "keiservarden", "at_percent": null, "minutes": 12.5 });
    let response = press(&app, &session, "POST", "/admin/mark/driver", body).await;

    let parent = format!("--parent={}", std::process::id());
    processes.assert_ran_where(|process| {
        process.arguments()
            == [
                "bin/agent/mark-walk-cli.mjs",
                "run",
                &parent,
                "--origin=http://localhost:8140",
                "--route=keiservarden",
                "--minutes=12.5",
            ]
    });
    assert_eq!(logged().await?, [("mark_start".to_owned(), None)]);
    flashed(&app, &response, "notice", json!("admin.notice.mark_moving")).await;

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn resuming_needs_a_walk_that_is_not_finished(app: Application) -> laravel::Result<()> {
    let processes = process::fake()
        .with(
            STATUS,
            process::sequence([status(walk("finished"), "free"), status(walk("paused"), "free")]),
        )
        .with(DRIVER, walk("walking").to_string())
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    press(&app, &session, "POST", "/admin/mark/driver", json!({})).await;
    assert_eq!(runs(&processes, DRIVER_LINE), 0);
    assert!(logged().await?.is_empty());

    press(&app, &session, "POST", "/admin/mark/driver", json!({})).await;
    assert_eq!(runs(&processes, DRIVER_LINE), 1);
    assert_eq!(logged().await?, [("mark_resume".to_owned(), None)]);

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_driver_that_does_not_start_walking_is_not_logged(app: Application) -> laravel::Result<()> {
    // A driver that fails after saving the walk pauses it first: that report is not a start.
    let paused_then_refused = format!(
        "{}\n{}",
        walk("paused"),
        r#"{"simulated":true,"error":"The server refused the fixes."}"#
    );
    let processes = process::fake()
        .with(
            DRIVER,
            process::sequence([
                process::result()
                    .output(r#"{"simulated":true,"error":"Finish the walk first."}"#)
                    .exit_code(1),
                process::result().output(walk("conflict").to_string()).exit_code(1),
                process::result().error_output("secret-token").exit_code(1),
                process::result().output(paused_then_refused).exit_code(1),
            ]),
        )
        .with(STATUS, idle("free"))
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    let start = json!({ "route": "keiservarden", "at_percent": 10 });

    for failure in [
        json!({ "reason": "refused", "detail": "Finish the walk first." }),
        Value::Null,
        json!({ "reason": "crashed", "detail": null }),
        json!({ "reason": "refused", "detail": "The server refused the fixes." }),
    ] {
        let response = press(&app, &session, "POST", "/admin/mark/driver", start.clone()).await;
        page(&app, &response).await.assert_inertia().missing_flash("notice");
        // Kept for the page until another driver is started.
        page(&app, &session)
            .await
            .assert_inertia()
            .equals("mark.failure", failure);
    }
    assert_eq!(runs(&processes, DRIVER_LINE), 4);
    assert!(logged().await?.is_empty());

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_resume_that_only_finishes_the_walk_is_not_announced_or_logged(app: Application) -> laravel::Result<()> {
    let processes = process::fake()
        .with(STATUS, status(walk("finishing"), "free"))
        .with(DRIVER, walk("finished").to_string())
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    let response = press(&app, &session, "POST", "/admin/mark/driver", json!({})).await;

    assert_eq!(runs(&processes, DRIVER_LINE), 1);
    page(&app, &response)
        .await
        .assert_inertia()
        .missing_flash("notice")
        .equals("mark.failure", Value::Null);
    assert!(logged().await?.is_empty());

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_driver_that_dies_while_walking_leaves_its_reason(app: Application) -> laravel::Result<()> {
    let _processes = process::fake()
        .with(
            DRIVER,
            process::result().output(walk("walking").to_string()).exit_code(1),
        )
        .with(
            STATUS,
            process::sequence([idle("free"), status(walk("walking"), "stale")]),
        )
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    press(
        &app,
        &session,
        "POST",
        "/admin/mark/driver",
        json!({ "route": "keiservarden", "at_percent": 0 }),
    )
    .await;

    let driver = app.resolve::<MarkDriver>().await;
    until(|| driver.running().is_none()).await;
    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.mover", "nobody")
        .equals("mark.lock", "stale")
        .equals("mark.failure", json!({ "reason": "crashed", "detail": null }));

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn an_old_drivers_failure_goes_when_a_later_action_succeeds(app: Application) -> laravel::Result<()> {
    let _processes = process::fake()
        .with(DRIVER, process::result().error_output("secret").exit_code(1))
        .with(
            STATUS,
            process::sequence([
                idle("free"),
                status(walk("paused"), "free"),
                status(walk("paused"), "free"),
            ]),
        )
        .with("node bin/agent/mark-panel.mjs setup *", "{}")
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    let start = json!({ "route": "keiservarden", "at_percent": 10 });
    press(&app, &session, "POST", "/admin/mark/driver", start).await;
    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.failure", json!({ "reason": "crashed", "detail": null }));

    press(&app, &session, "POST", "/admin/mark/setup", json!({})).await;

    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.failure", Value::Null);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// One press at a time, to its end
// ---------------------------------------------------------------------------------------------

/// A press as its request, which can be awaited in parts or dropped.
fn pending<'a>(
    app: &'a Application,
    session: &'a TestResponse,
    method: &str,
    path: &str,
    body: Value,
) -> Pin<Box<dyn Future<Output = TestResponse> + 'a>> {
    let request = match method {
        "POST" => app.post(path),
        "PUT" => app.put(path),
        _ => app.delete(path),
    };

    Box::pin(request.with_cookies_from(session).json(body).into_future())
}

#[laravel::test(app = developer_site)]
async fn every_press_waits_for_the_one_before_it(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let driver = app.resolve::<MarkDriver>().await;

    for (method, path) in routes().into_iter().filter(|(method, _)| *method != "GET") {
        let processes = process::fake()
            .with(STATUS, status(walk("paused"), "free"))
            .with(DRIVER, walk("walking").to_string());
        let turn = driver.turn().await;
        let body = match path {
            "/admin/mark/friends" => json!({ "user_id": 1 }),
            _ => json!({}),
        };
        let mut press = pending(&app, &session, method, path, body);

        assert!(
            task::timeout(200.milliseconds(), &mut press).await.is_err(),
            "{method} {path} did not wait"
        );
        processes.assert_nothing_ran();

        drop(turn);
        if (method, path) == ("POST", "/admin/mark/browser") {
            // It answers JSON: here a refusal, for the faked tool says nothing.
            press.await.assert_status(409);
        } else {
            press.await.assert_redirect_to("/admin/mark");
        }
    }

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_second_start_waits_for_the_first_and_makes_no_second_driver(app: Application) -> laravel::Result<()> {
    let scratch = Scratch::new()?;
    let session = open_door(&app).await?;
    let driver = app.resolve::<MarkDriver>().await;

    // The first start holds the turn while its driver comes up, and the second is pressed meanwhile.
    let turn = driver.turn().await;
    let processes = process::fake().prevent_stray_processes();
    let body = json!({ "route": "keiservarden", "at_percent": 10 });
    let mut second = pending(&app, &session, "POST", "/admin/mark/driver", body);
    assert!(task::timeout(200.milliseconds(), &mut second).await.is_err());
    drop(processes);
    driver.follow(stand_in(&scratch.0)).await.map_err(started)?;
    let processes = process::fake().prevent_stray_processes();
    drop(turn);

    let response = second.await;

    response.assert_redirect_to("/admin/mark");
    processes.assert_nothing_ran();
    page(&app, &response)
        .await
        .assert_inertia()
        .flash("notice", "admin.notice.mark_moving");
    assert!(logged().await?.is_empty());
    driver.halt().await;

    Ok(())
}

/// Close the tab once the handler has taken its own handle to the locked driver. On a busy database
/// a fixed delay can drop the request during authentication, before there is a press to keep running.
async fn close_tab(driver: &Arc<MarkDriver>, request: impl Future<Output = TestResponse>) {
    let before = Arc::strong_count(driver);
    tokio::select! {
        _ = request => panic!("the press did not wait for its turn"),
        () = until(|| Arc::strong_count(driver) > before) => {}
    }
}

#[laravel::test(app = developer_site)]
async fn a_press_whose_request_is_dropped_still_writes_its_log_row(app: Application) -> laravel::Result<()> {
    let _processes = process::fake()
        .with("node bin/agent/mark-panel.mjs setup *", "{}")
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    // Dropped while the press waits for its turn: what it does, and its row, come after the request is gone.
    let driver: Arc<MarkDriver> = app.resolve::<MarkDriver>().await.into();
    let turn = driver.turn().await;
    let press = pending(&app, &session, "POST", "/admin/mark/setup", json!({}));
    close_tab(&driver, press).await;
    assert!(logged().await?.is_empty());
    drop(turn);

    for _ in 0..200 {
        if !logged().await?.is_empty() {
            break;
        }
        task::sleep(10.milliseconds()).await;
    }
    assert_eq!(logged().await?, [("mark_setup".to_owned(), None)]);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A real process
// ---------------------------------------------------------------------------------------------

/// A directory for the marks a script leaves, removed when the test ends.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(format!("turlink-mark-{}", laravel::str::uuid()));
        std::fs::create_dir(&path)?;

        Ok(Self(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A stand-in for the driver: it reports a walk, goes on, and pauses it on `SIGTERM`.
fn stand_in(marks: &Path) -> Process {
    let script = r#"trap 'echo "{\"status\":\"paused\"}"; : > "$1/paused"; exit 0' TERM
echo '{"status":"walking","route":"keiservarden"}'
while :; do sleep 0.05; done"#;

    sh(script, marks)
}

/// A shell script which leaves its marks in `marks`.
fn sh(script: &str, marks: &Path) -> Process {
    Process::new([
        "sh",
        "-c",
        script,
        "sh",
        marks.to_str().expect("a UTF-8 temporary directory"),
    ])
}

fn started(failure: Failure) -> laravel::Error {
    laravel::Error::msg(format!("{failure:?}"))
}

/// Waits a few seconds at most for `done`.
async fn until(done: impl Fn() -> bool) {
    for _ in 0..500 {
        if done() {
            return;
        }
        task::sleep(10.milliseconds()).await;
    }
    panic!("it never happened");
}

#[laravel::test(app = developer_site)]
async fn a_stopping_driver_is_the_panels_until_it_is_over(app: Application) -> laravel::Result<()> {
    let scratch = Scratch::new()?;
    let driver = app.resolve::<MarkDriver>().await;
    // Pausing takes a while.
    let slow = r#"trap ': > "$1/stopping"; sleep 1; : > "$1/paused"; exit 0' TERM
echo '{"status":"walking"}'
while :; do sleep 0.05; done"#;
    driver.follow(sh(slow, &scratch.0)).await.map_err(started)?;
    let first = task::spawn({
        let driver = driver.clone();
        async move { driver.halt().await }
    });
    until(|| scratch.0.join("stopping").exists()).await;

    // Another tab, and the server's shutdown.
    let processes = process::fake().prevent_stray_processes();
    let session = open_door(&app).await?;
    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.mover", "panel");
    processes.assert_nothing_ran();
    driver.halt().await;
    assert!(
        scratch.0.join("paused").exists(),
        "a second stop returned before the driver was over"
    );
    assert!(first.await?.is_some());

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_driver_that_reports_nothing_in_time_is_stopped(_app: Application) -> laravel::Result<()> {
    let scratch = Scratch::new()?;
    let driver = MarkDriver::with_limits(200.milliseconds().into(), 5.seconds().into());
    let silent = r#"trap ': > "$1/stopped"; exit 0' TERM
while :; do sleep 0.05; done"#;

    let failure = driver
        .follow(sh(silent, &scratch.0))
        .await
        .expect_err("it said nothing");

    assert_eq!(failure.reason, Reason::TimedOut);
    assert!(scratch.0.join("stopped").exists());
    assert!(driver.running().is_none());

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_driver_that_will_not_stop_is_killed_after_the_grace(_app: Application) -> laravel::Result<()> {
    let scratch = Scratch::new()?;
    let driver = MarkDriver::with_limits(10.seconds().into(), 200.milliseconds().into());
    let deaf = r#"trap '' TERM
echo $$ > "$1/pid"
echo '{"status":"walking"}'
while :; do sleep 0.05; done"#;
    driver.follow(sh(deaf, &scratch.0)).await.map_err(started)?;
    let pid = std::fs::read_to_string(scratch.0.join("pid"))?;

    assert!(
        task::timeout(5.seconds(), driver.halt()).await?.is_some(),
        "the driver was running"
    );

    let alive = std::process::Command::new("kill")
        .args(["-0", pid.trim()])
        .stderr(std::process::Stdio::null())
        .status()?;
    assert!(!alive.success(), "the driver is still alive");
    assert_eq!(driver.failure().map(|failure| failure.reason), Some(Reason::Crashed));

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn stopping_the_driver_lets_it_pause_the_walk(app: Application) -> laravel::Result<()> {
    let scratch = Scratch::new()?;
    let driver = app.resolve::<MarkDriver>().await;

    let walk = driver
        .follow(stand_in(&scratch.0))
        .await
        .map_err(|failure| laravel::Error::msg(format!("{failure:?}")))?;
    assert_eq!(walk.status, WalkState::Walking);
    assert!(driver.running().is_some());

    // While it runs the page needs no command of its own, and a second press starts nothing.
    let processes = process::fake().prevent_stray_processes();
    let session = open_door(&app).await?;
    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.mover", "panel")
        .equals("mark.walk.status", "walking");
    press(&app, &session, "POST", "/admin/mark/driver", json!({})).await;
    processes.assert_nothing_ran();
    assert!(!scratch.0.join("paused").exists());

    press(&app, &session, "DELETE", "/admin/mark/driver", json!({})).await;

    assert!(
        scratch.0.join("paused").exists(),
        "the driver was told to stop and did so itself"
    );
    assert!(driver.running().is_none());
    assert!(driver.failure().is_none());
    assert_eq!(logged().await?, [("mark_pause".to_owned(), None)]);
    // With nothing to stop, nothing is logged.
    press(&app, &session, "DELETE", "/admin/mark/driver", json!({})).await;
    assert_eq!(logged().await?.len(), 1);

    Ok(())
}

/// A stand-in that reports a walking walk and, told to stop, does `on_stop` and nothing else.
fn walking_until_stopped(on_stop: &str, marks: &Path) -> Process {
    let script = format!(
        "stop() {{ {on_stop}; }}
trap stop TERM
echo '{{\"status\":\"walking\"}}'
while :; do sleep 0.05; done"
    );

    sh(&script, marks)
}

#[laravel::test(app = developer_site)]
async fn only_a_walk_the_driver_reports_paused_is_a_pause(app: Application) -> laravel::Result<()> {
    let scratch = Scratch::new()?;
    let session = open_door(&app).await?;
    let driver = app.resolve::<MarkDriver>().await;
    let crashed = json!({ "reason": "crashed", "detail": null });

    for (on_stop, failure) in [
        // It could not pause: the state is locked, say.
        (
            r#"echo '{"error":"The state is locked."}'; exit 1"#,
            Some(json!({ "reason": "refused", "detail": "The state is locked." })),
        ),
        ("exit 1", Some(crashed.clone())),
        // Killed before it could say anything.
        ("kill -KILL $$", Some(crashed)),
        // The walk ended as the press came.
        (r#"echo '{"status":"finished"}'; exit 0"#, None),
    ] {
        driver
            .follow(walking_until_stopped(on_stop, &scratch.0))
            .await
            .map_err(started)?;
        let _processes = process::fake()
            .with(STATUS, status(walk("walking"), "free"))
            .prevent_stray_processes();

        let response = press(&app, &session, "DELETE", "/admin/mark/driver", json!({})).await;

        let after = page(&app, &response).await.assert_inertia();
        after.missing_flash("notice");
        match failure {
            Some(failure) => after.flash("mark_failure", &failure),
            None => after.missing_flash("mark_failure"),
        };
        assert!(logged().await?.is_empty(), "{on_stop}");
    }

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn mark_is_not_set_up_while_the_panels_driver_moves_him(app: Application) -> laravel::Result<()> {
    let scratch = Scratch::new()?;
    let session = open_door(&app).await?;
    let driver = app.resolve::<MarkDriver>().await;
    driver.follow(stand_in(&scratch.0)).await.map_err(started)?;
    let processes = process::fake().prevent_stray_processes();

    // A tab that was opened before the walk started still has the button.
    let response = press(&app, &session, "POST", "/admin/mark/setup", json!({})).await;

    processes.assert_nothing_ran();
    assert!(logged().await?.is_empty());
    page(&app, &response)
        .await
        .assert_inertia()
        .flash("notice", "admin.notice.mark_setup_moving");
    driver.halt().await;

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn ending_a_walk_the_panel_moves_stops_the_driver_first(app: Application) -> laravel::Result<()> {
    let scratch = Scratch::new()?;
    let session = open_door(&app).await?;
    let driver = app.resolve::<MarkDriver>().await;
    driver.follow(stand_in(&scratch.0)).await.map_err(started)?;
    let _processes = process::fake()
        .with(
            "node bin/agent/mark-panel.mjs finish *",
            json!({ "walk": walk("finished"), "ended": true }).to_string(),
        )
        .with(CLAIM, owed(&[("finish", admin_id().await?)]))
        .prevent_stray_processes();

    press(&app, &session, "DELETE", "/admin/mark/walk", json!({})).await;

    assert!(scratch.0.join("paused").exists());
    assert!(driver.running().is_none());
    assert_eq!(logged().await?, [("mark_end".to_owned(), None)]);

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn the_servers_shutdown_stops_the_driver_and_waits_for_it(app: Application) -> laravel::Result<()> {
    let scratch = Scratch::new()?;
    let driver = app.resolve::<MarkDriver>().await;
    driver
        .follow(stand_in(&scratch.0))
        .await
        .map_err(|failure| laravel::Error::msg(format!("{failure:?}")))?;

    app.tick("mark-driver").await?;

    assert!(scratch.0.join("paused").exists());
    assert!(driver.running().is_none());

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_driver_that_cannot_be_started_is_unavailable(app: Application) -> laravel::Result<()> {
    let driver = app.resolve::<MarkDriver>().await;

    let failure = driver
        .follow(Process::new(["turlink-no-such-program"]))
        .await
        .expect_err("nothing to run");

    assert_eq!(failure.reason, Reason::Unavailable);
    assert!(driver.running().is_none());

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Friends
// ---------------------------------------------------------------------------------------------

const FRIEND: &str = "node bin/agent/mark-panel.mjs request *";

async fn account(handle: &str) -> laravel::Result<User> {
    create!(User::factory() {
        username: handle,
        email: format!("{handle}@example.com"),
        password: PASSWORD,
    })
    .await
}

/// A friendship row, and its number.
async fn friendship(from: &User, to: &User, accepted: bool) -> laravel::Result<i64> {
    let (from, to) = (from.id as i64, to.id as i64);
    let state = if accepted { "accepted" } else { "pending" };
    let id = db::query!(
        "INSERT INTO friendships (requester_id, addressee_id, state, accepted_at, created_at, updated_at)
         VALUES ({from}, {to}, {state}, CASE WHEN {accepted} THEN statement_timestamp() END,
                 clock_timestamp(), clock_timestamp())
         RETURNING id"
    )
    .scalar::<i64>()
    .await?;

    Ok(id.expect("the new row's number"))
}

/// The arguments of a friend command for the account named by `peer`, a whole `--peer=` argument.
fn friend_command<'a>(name: &'a str, peer: &'a str) -> [&'a str; 4] {
    ["bin/agent/mark-panel.mjs", name, "--origin=http://localhost:8140", peer]
}

fn said(outcome: &str) -> String {
    json!({ "outcome": outcome }).to_string()
}

#[laravel::test(app = developer_site)]
async fn the_page_lists_marks_friends_and_requests_without_running_a_tool_for_it(
    app: Application,
) -> laravel::Result<()> {
    let processes = process::fake()
        .with(STATUS, status(walk("paused"), "free"))
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    let mark = mark().await?;
    let (kari, ola, per) = (account("kari").await?, account("ola").await?, account("per").await?);
    let accepted = friendship(&mark, &kari, true).await?;
    let asked = friendship(&mark, &ola, false).await?;
    let asking = friendship(&per, &mark, false).await?;
    // Nobody else's friendship is Mark's.
    friendship(&kari, &ola, false).await?;

    let response = page(&app, &session).await;

    response.assert_inertia().equals(
        "mark.friends",
        json!([
            { "id": asking, "username": "per", "state": "incoming" },
            { "id": asked, "username": "ola", "state": "outgoing" },
            { "id": accepted, "username": "kari", "state": "accepted" },
        ]),
    );
    response.assert_dont_see("kari@example.com");
    assert_eq!(processes.ran().len(), 1, "only the status was asked for");

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn mark_is_not_set_up_while_a_terminal_moves_him(app: Application) -> laravel::Result<()> {
    let _processes = process::fake()
        .with("node bin/agent/mark-panel.mjs setup *", r#"{"moving":true}"#)
        .prevent_stray_processes();
    let session = open_door(&app).await?;

    let response = press(&app, &session, "POST", "/admin/mark/setup", json!({})).await;

    assert!(logged().await?.is_empty());
    flashed(&app, &response, "notice", json!("admin.notice.mark_terminal")).await;

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_stale_tab_starts_no_driver_where_one_cannot_start(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let new_walk = json!({ "route": "keiservarden", "at_percent": 10 });
    let resume = json!({});

    for (state, body, notice) in [
        (
            status(walk("paused"), "running"),
            &new_walk,
            "admin.notice.mark_terminal",
        ),
        (
            status(walk("paused"), "unproven"),
            &resume,
            "admin.notice.mark_terminal",
        ),
        (status(walk("paused"), "stale"), &resume, "admin.notice.mark_stale_lock"),
        (idle("stale"), &new_walk, "admin.notice.mark_stale_lock"),
        (status(walk("paused"), "free"), &new_walk, "admin.notice.mark_has_walk"),
    ] {
        let processes = process::fake().with(STATUS, state).prevent_stray_processes();

        let response = press(&app, &session, "POST", "/admin/mark/driver", body.clone()).await;

        assert_eq!(runs(&processes, DRIVER_LINE), 0, "{notice}");
        flashed(&app, &response, "notice", json!(notice)).await;
    }
    assert!(logged().await?.is_empty());

    Ok(())
}

/// A press can take as long as Mark's setup, or wait for one: far longer than an ordinary request has.
#[laravel::test(app = developer_site)]
async fn a_press_outlasts_the_time_an_ordinary_request_has(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let driver = app.resolve::<MarkDriver>().await;
    let turn = driver.turn().await;

    let pressed = press(&app, &session, "DELETE", "/admin/mark/driver", json!({}));
    let clock = async {
        // It waits for its turn, as it does behind a setup.
        task::sleep(200.milliseconds()).await;
        tokio::time::pause();
        tokio::time::advance(std::time::Duration::from_secs(45)).await;
        tokio::time::resume();
        drop(turn);
    };

    tokio::join!(pressed, clock);

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_request_goes_to_the_account_picked_and_is_logged_when_the_tool_confirms(
    app: Application,
) -> laravel::Result<()> {
    let processes = process::fake()
        .with(
            FRIEND,
            process::sequence([said("requested"), said("unchanged"), said("befriended")]),
        )
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    let mark = mark().await?;
    let kari = account("kari").await?;
    let body = json!({ "user_id": kari.id });

    let response = press(&app, &session, "POST", "/admin/mark/friends", body.clone()).await;

    processes.assert_ran_where(|process| {
        process.arguments() == friend_command("request", "--peer=kari")
            // Well within what the panel's driver waits for Mark's state.
            && process.timeout() == Some(60.seconds().into())
    });
    assert_eq!(logged().await?, [("mark_request".to_owned(), Some(mark.id as i64))]);
    flashed(&app, &response, "notice", json!("admin.notice.mark_requested")).await;

    let response = press(&app, &session, "POST", "/admin/mark/friends", body.clone()).await;
    flashed(&app, &response, "notice", json!("admin.notice.mark_request_unchanged")).await;
    // Something the tool never says is not an end state.
    let response = press(&app, &session, "POST", "/admin/mark/friends", body).await;
    flashed(
        &app,
        &response,
        "mark_failure",
        json!({ "reason": "bad_output", "detail": null }),
    )
    .await;
    assert_eq!(logged().await?.len(), 1);

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn no_request_is_sent_to_an_account_that_is_not_there_or_to_mark(app: Application) -> laravel::Result<()> {
    let processes = process::fake().prevent_stray_processes();
    let session = open_door(&app).await?;
    let mark = mark().await?;

    for id in [mark.id as i64, 9999, -1, 0] {
        let response = press(&app, &session, "POST", "/admin/mark/friends", json!({ "user_id": id })).await;
        response.assert_redirect_to("/admin/mark");
    }
    app.post("/admin/mark/friends")
        .with_cookies_from(&session)
        .json(json!({}))
        .await
        .assert_invalid_messages(&[("user_id", "admin.mark.choose_account")]);
    processes.assert_nothing_ran();
    assert!(logged().await?.is_empty());

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn sharing_the_walk_live_is_its_own_choice_and_needs_a_walk(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let admin = admin_id().await?;
    let processes = process::fake()
        .with(CLAIM, process::sequence([offers(&[admin]), offers(&[])]))
        .with(
            STATUS,
            process::sequence([
                status(json!({ "status": "idle" }), "free"),
                status(walk("paused"), "free"),
                status(walk("paused"), "free"),
                status(walk("paused"), "free"),
            ]),
        )
        .with(
            "node bin/agent/mark-panel.mjs request-live *",
            process::sequence([said("requested"), said("withdrawn")]),
        )
        .with(FRIEND, said("requested"))
        .prevent_stray_processes();
    let mark = mark().await?;
    let kari = account("kari").await?;
    let live = json!({ "user_id": kari.id, "share_live": true });

    // With no walk to offer, not even a plain request is sent.
    press(&app, &session, "POST", "/admin/mark/friends", live.clone()).await;
    assert_eq!(runs(&processes, "node bin/agent/mark-panel.mjs request"), 0);

    press(&app, &session, "POST", "/admin/mark/friends", live.clone()).await;
    processes.assert_ran_where(|process| {
        process.arguments()
            == [
                "bin/agent/mark-panel.mjs",
                "request-live",
                "--origin=http://localhost:8140",
                "--peer=kari",
                &format!("--trip-id={TRIP}"),
                &format!("--by={admin}"),
            ]
    });
    assert_eq!(offers_logged().await?, [(admin, Some(mark.id as i64))]);

    // An offer the tool took back is not announced as made, and there is none to log.
    press(&app, &session, "POST", "/admin/mark/friends", live).await;
    assert_eq!(logged().await?.len(), 1);

    // Unticked, the request is plain.
    let plain = json!({ "user_id": kari.id, "share_live": false });
    press(&app, &session, "POST", "/admin/mark/friends", plain).await;
    assert_eq!(runs(&processes, "node bin/agent/mark-panel.mjs request "), 1);
    assert_eq!(runs(&processes, "node bin/agent/mark-panel.mjs request-live "), 2);

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_live_offer_that_was_made_is_logged_though_the_press_failed(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let admin = admin_id().await?;
    let mark = mark().await?;
    let kari = account("kari").await?;
    let lost = process::result()
        .output(r#"{"error":"Local TurLink did not finish the request."}"#)
        .exit_code(1);
    let _processes = process::fake()
        .with(STATUS, status(walk("paused"), "free"))
        .with(
            "node bin/agent/mark-panel.mjs request-live *",
            process::sequence([lost, process::result().timed_out()]),
        )
        .with("node bin/agent/mark-panel.mjs unlock *", r#"{"cleared":1}"#)
        .with(CLAIM, offers(&[admin]))
        .prevent_stray_processes();
    let live = json!({ "user_id": kari.id, "share_live": true });

    // The reply was lost, and then the tool was killed after it had saved the offer: both are in the log.
    for made in 1..=2 {
        press(&app, &session, "POST", "/admin/mark/friends", live.clone()).await;
        assert_eq!(offers_logged().await?.len(), made);
    }
    assert_eq!(offers_logged().await?[0], (admin, Some(mark.id as i64)));

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn an_end_and_a_stop_that_happened_are_logged_though_the_press_failed(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let admin = admin_id().await?;
    let processes = process::fake()
        .with(STATUS, status(walk("paused"), "free"))
        .with("node bin/agent/mark-panel.mjs finish *", process::result().timed_out())
        .with(
            "node bin/agent/mark-panel.mjs stop-sharing *",
            process::result()
                .output(r#"{"error":"Local TurLink did not finish the request."}"#)
                .exit_code(1),
        )
        .with("node bin/agent/mark-panel.mjs unlock *", r#"{"cleared":1}"#)
        .with(
            CLAIM,
            process::sequence([owed(&[("finish", admin)]), owed(&[("stop-sharing", admin)])]),
        )
        .prevent_stray_processes();

    // Each tool saved that it was done and never said so.
    press(&app, &session, "DELETE", "/admin/mark/walk", json!({})).await;
    press(&app, &session, "DELETE", "/admin/mark/sharing", json!({})).await;

    assert_eq!(
        pressed().await?,
        [("mark_end".to_owned(), admin), ("mark_stop_sharing".to_owned(), admin)]
    );
    processes.assert_ran_where(|process| {
        process.arguments()
            == [
                "bin/agent/mark-panel.mjs",
                "finish",
                "--origin=http://localhost:8140",
                &format!("--by={admin}"),
            ]
    });

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn an_offer_proven_later_is_logged_for_whoever_pressed(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mark = mark().await?;
    let processes = process::fake()
        .with(
            STATUS,
            process::sequence([
                owing(status(walk("paused"), "free")),
                status(walk("paused"), "free"),
                owing(status(walk("paused"), "free")),
            ]),
        )
        .with(
            CLAIM,
            process::sequence([
                process::result().output(offers(&[4242, 4243])),
                process::result()
                    .output(r#"{"error":"Mark's state is locked."}"#)
                    .exit_code(1),
            ]),
        )
        .prevent_stray_processes();
    let logged = [(4242, Some(mark.id as i64)), (4243, Some(mark.id as i64))];

    page(&app, &session).await;
    assert_eq!(offers_logged().await?, logged);
    page(&app, &session).await;
    assert_eq!(runs(&processes, "node bin/agent/mark-panel.mjs claim "), 1);
    // A claim that fails leaves the offer for a later load, and the page as it is.
    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.walk.status", "paused");
    assert_eq!(offers_logged().await?, logged);

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn an_offer_the_running_driver_proved_is_logged(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let driver = app.resolve::<MarkDriver>().await;
    let script = r#"echo '{"status":"walking","unlogged":true}'; while :; do sleep 0.05; done"#;
    let scratch = Scratch::new()?;
    driver.follow(sh(script, &scratch.0)).await.map_err(started)?;
    let _processes = process::fake().with(CLAIM, offers(&[4242])).prevent_stray_processes();

    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.walk.status", "walking")
        .missing("mark.walk.unlogged");

    assert_eq!(offers_logged().await?, [(4242, None)]);
    driver.halt().await;

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_lost_reply_shows_the_tools_next_step_and_sends_nothing_again(app: Application) -> laravel::Result<()> {
    let lost = json!({
        "error": "Local TurLink did not finish the request within the connection limits.",
        "next": "Check the friendship in TurLink before retrying. The write may have succeeded.",
    })
    .to_string();
    let processes = process::fake()
        .with(FRIEND, process::result().output(lost).exit_code(1))
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    mark().await?;
    let kari = account("kari").await?;

    let response = press(
        &app,
        &session,
        "POST",
        "/admin/mark/friends",
        json!({ "user_id": kari.id }),
    )
    .await;

    assert_eq!(processes.ran().len(), 1);
    assert!(logged().await?.is_empty());
    flashed(
        &app,
        &response,
        "mark_failure",
        json!({
            "reason": "refused",
            "detail": "Local TurLink did not finish the request within the connection limits.",
            "next": "Check the friendship in TurLink before retrying. The write may have succeeded.",
        }),
    )
    .await;

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_killed_friend_command_does_not_leave_its_lock_for_the_driver(app: Application) -> laravel::Result<()> {
    let processes = process::fake()
        .with(FRIEND, process::result().timed_out())
        .with("node bin/agent/mark-panel.mjs unlock *", r#"{"cleared":1}"#)
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    mark().await?;
    let kari = account("kari").await?;

    press(
        &app,
        &session,
        "POST",
        "/admin/mark/friends",
        json!({ "user_id": kari.id }),
    )
    .await;

    assert_eq!(runs(&processes, "node bin/agent/mark-panel.mjs unlock "), 1);
    assert!(logged().await?.is_empty());

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_waiting_request_is_accepted_declined_or_cancelled_by_its_direction(app: Application) -> laravel::Result<()> {
    let processes = process::fake()
        .with("node bin/agent/mark-panel.mjs accept *", said("accepted"))
        .with("node bin/agent/mark-panel.mjs decline *", said("declined"))
        .with("node bin/agent/mark-panel.mjs cancel *", said("cancelled"))
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    let mark = mark().await?;
    let (kari, ola, per) = (account("kari").await?, account("ola").await?, account("per").await?);
    let asking = friendship(&per, &mark, false).await?;
    let asked = friendship(&mark, &ola, false).await?;
    let friends = friendship(&mark, &kari, true).await?;
    let strangers = friendship(&kari, &ola, false).await?;

    // Nothing to do: Mark's own request, a friendship, another account's request, a number nobody has.
    for (method, id) in [
        ("PUT", asked),
        ("PUT", friends),
        ("PUT", strangers),
        ("DELETE", friends),
        ("DELETE", strangers),
        ("DELETE", 9999),
    ] {
        press(&app, &session, method, &format!("/admin/mark/friends/{id}"), json!({})).await;
    }
    processes.assert_nothing_ran();
    assert!(logged().await?.is_empty());

    for (method, id, name, peer, notice) in [
        ("PUT", asking, "accept", "--peer=per", "admin.notice.mark_accepted"),
        ("DELETE", asking, "decline", "--peer=per", "admin.notice.mark_declined"),
        ("DELETE", asked, "cancel", "--peer=ola", "admin.notice.mark_cancelled"),
    ] {
        let response = press(&app, &session, method, &format!("/admin/mark/friends/{id}"), json!({})).await;
        processes.assert_ran_where(|process| process.arguments() == friend_command(name, peer));
        flashed(&app, &response, "notice", json!(notice)).await;
    }
    let mark = Some(mark.id as i64);
    assert_eq!(
        logged().await?,
        [
            ("mark_accept".to_owned(), mark),
            ("mark_decline".to_owned(), mark),
            ("mark_cancel".to_owned(), mark),
        ]
    );

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn the_search_lists_accounts_by_the_users_search_without_mark(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    mark().await?;
    let kari = account("kari").await?;
    let search = async |q: &str| {
        app.get(format!("/admin/mark/accounts?q={q}"))
            .with_cookies_from(&session)
            .header("accept", "application/json")
            .await
    };

    search("kari")
        .await
        .assert_ok()
        .assert_exact_json(json!({ "rows": [{ "id": kari.id, "username": "kari", "name": kari.name }] }));
    search("mark_skog")
        .await
        .assert_ok()
        .assert_exact_json(json!({ "rows": [] }));
    search("").await.assert_ok().assert_exact_json(json!({ "rows": [] }));

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A browser as Mark
// ---------------------------------------------------------------------------------------------

const ACCOUNT: &str = "node bin/agent/mark-panel.mjs account *";
/// The name of the developer site's listener that Mark's browser is on.
const MARKS_HOST: &str = "127.0.0.1:8140";

/// Fakes the tool that signs in as Mark and verifies which account that is.
fn verified_as(account: &User) -> ProcessFake {
    process::fake()
        .with(ACCOUNT, json!({ "accountId": account.id }).to_string())
        .with(STATUS, status(walk("paused"), "free"))
        .prevent_stray_processes()
}

async fn ask_for_a_link(app: &Application, session: &TestResponse) -> TestResponse {
    app.post("/admin/mark/browser")
        .with_cookies_from(session)
        .json(json!({}))
        .await
}

/// A link's secret, asked for as the page asks for it.
async fn link(app: &Application, session: &TestResponse) -> String {
    let response = ask_for_a_link(app, session).await;
    response.assert_ok();

    response.json()["token"].as_str().expect("a secret").to_owned()
}

/// A browser on `host`, with no cookie of its own, posts the link's secret.
async fn enter(app: &Application, host: &str, token: &str) -> TestResponse {
    app.post("/mark-browser")
        .header("host", host)
        .form([("token", token)])
        .await
}

/// How many browsers are listed for `account`.
async fn sign_ins_of(account: &User) -> laravel::Result<u64> {
    BrowserSignIn::query()
        .filter(BrowserSignIn::user_id.eq(account.id))
        .count()
        .await
}

/// Whether the session of `response` is signed in, as its profile page answers.
async fn signed_in(app: &Application, response: &TestResponse) -> bool {
    app.get("/profile")
        .with_cookies_from(response)
        .await
        .status()
        .is_success()
}

#[laravel::test(app = developer_site)]
async fn a_link_signs_a_browser_in_as_mark_once_and_without_being_remembered(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mark = mark().await?;
    let processes = verified_as(&mark);

    let asked = ask_for_a_link(&app, &session).await;

    asked
        .assert_ok()
        .assert_header("cache-control", "private, no-store")
        .assert_json_path("url", "http://127.0.0.1:8140/mark-browser");
    let token = asked.json()["token"].as_str().expect("a secret").to_owned();
    assert!(token.len() >= 43);
    processes.assert_ran_where(|process| {
        process.arguments() == ["bin/agent/mark-panel.mjs", "account", "--origin=http://localhost:8140"]
    });
    // Nothing is logged until the link is used, and no page holds its secret.
    assert!(logged().await?.is_empty());
    page(&app, &session)
        .await
        .assert_dont_see(&token)
        .assert_inertia()
        .equals("mark.browser", false);

    let entered = enter(&app, MARKS_HOST, &token).await;

    entered
        .assert_redirect_to("/profile")
        .assert_header("cache-control", "private, no-store")
        .assert_header("referrer-policy", "no-referrer");
    // No cookie is handed out: the one this names is only ever removed. The sign-in is listed all the same.
    entered.assert_cookie_expired("turlink_browser");
    assert_eq!(sign_ins_of(&mark).await?, 1);
    app.get("/profile")
        .with_cookies_from(&entered)
        .await
        .assert_ok()
        .assert_inertia()
        .equals("auth.user.username", "mark_skog");
    // No password was typed, so this browser has no recent sign-in and adds no passkey.
    app.post("/profile/passkeys/options")
        .with_cookies_from(&entered)
        .header("host", MARKS_HOST)
        .await
        .assert_status(423);
    assert_eq!(
        logged().await?,
        [("mark_open_browser".to_owned(), Some(mark.id as i64))]
    );
    page(&app, &session).await.assert_inertia().equals("mark.browser", true);
    // The administrator is who they were.
    page(&app, &session).await;

    enter(&app, MARKS_HOST, &token).await.assert_status(404);
    assert_eq!(logged().await?.len(), 1);

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_link_is_refused_late_on_another_host_and_with_another_secret(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mark = mark().await?;
    let _processes = verified_as(&mark);

    let token = link(&app, &session).await;
    // On `localhost` it would take the administrator's place; elsewhere it is not there at all.
    for host in ["localhost:8140", "turlink.no", "127.0.0.1:9999"] {
        enter(&app, host, &token).await.assert_status(404);
    }
    enter(&app, MARKS_HOST, "not-the-secret").await.assert_status(404);
    app.get("/mark-browser")
        .header("host", MARKS_HOST)
        .await
        .assert_status(405);
    // None of those spent it.
    enter(&app, MARKS_HOST, &token).await.assert_redirect_to("/profile");

    let replaced = link(&app, &session).await;
    let token = link(&app, &session).await;
    enter(&app, MARKS_HOST, &replaced).await.assert_status(404);
    app.travel(61.seconds());
    enter(&app, MARKS_HOST, &token).await.assert_status(404);
    app.travel_back();
    // Gone once it was late.
    enter(&app, MARKS_HOST, &token).await.assert_status(404);
    assert_eq!(logged().await?.len(), 1);

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn only_a_confirmed_administrator_on_localhost_gets_a_link(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let processes = process::fake().prevent_stray_processes();

    let kari = account("kari").await?;
    let stranger = app
        .post("/login")
        .form([("email", kari.email.as_str()), ("password", PASSWORD)])
        .await;
    ask_for_a_link(&app, &stranger).await.assert_status(404);
    app.post("/admin/mark/browser").json(json!({})).await.assert_status(401);
    app.post("/admin/mark/browser")
        .with_cookies_from(&session)
        .header("host", MARKS_HOST)
        .json(json!({}))
        .await
        .assert_status(409)
        .assert_json_path("message", "admin.mark.browser_here");
    processes.assert_nothing_ran();

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn a_link_is_bound_to_the_account_marks_own_tools_verified(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mut mark = mark().await?;
    let kari = account("kari").await?;

    // The tools answer for an account that is not Mark's by name: no link.
    {
        let _processes = verified_as(&kari);
        ask_for_a_link(&app, &session)
            .await
            .assert_status(409)
            .assert_json_path("message", "admin.mark.browser_refused");
    }
    // They fail: their reason is passed on.
    {
        let _processes = process::fake()
            .with(
                ACCOUNT,
                process::result()
                    .output(r#"{"error":"Run make mark to set up the synthetic account."}"#)
                    .exit_code(1),
            )
            .prevent_stray_processes();
        ask_for_a_link(&app, &session)
            .await
            .assert_status(409)
            .assert_json_path("failure.detail", "Run make mark to set up the synthetic account.");
    }

    let _processes = verified_as(&mark);
    // Banned, at the press and between the press and the use.
    update!(mark {
        banned_at: laravel::now().timestamp()
    })
    .await?;
    ask_for_a_link(&app, &session)
        .await
        .assert_status(409)
        .assert_json_path("message", "admin.mark.browser_refused");
    update!(mark {
        banned_at: None::<laravel::time::Timestamp>
    })
    .await?;
    let token = link(&app, &session).await;
    update!(mark {
        banned_at: laravel::now().timestamp()
    })
    .await?;
    enter(&app, MARKS_HOST, &token).await.assert_status(404);
    update!(mark {
        banned_at: None::<laravel::time::Timestamp>
    })
    .await?;

    // Another password since it was verified.
    let token = link(&app, &session).await;
    update!(mark {
        password: "another-password"
    })
    .await?;
    enter(&app, MARKS_HOST, &token).await.assert_status(404);
    assert!(logged().await?.is_empty());

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn signing_mark_out_ends_the_browser_sessions_of_the_panel_and_no_other(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mut mark = mark().await?;
    update!(mark { password: PASSWORD }).await?;
    let _processes = verified_as(&mark);
    // As the driver and a terminal sign in: through the ordinary form.
    let driver = app
        .post("/login")
        .form([("email", mark.email.as_str()), ("password", PASSWORD)])
        .await;

    let token = link(&app, &session).await;
    let first = enter(&app, MARKS_HOST, &token).await;
    let token = link(&app, &session).await;
    let second = enter(&app, MARKS_HOST, &token).await;
    let waiting = link(&app, &session).await;
    assert!(signed_in(&app, &first).await && signed_in(&app, &second).await);
    assert_eq!(sign_ins_of(&mark).await?, 3);

    let response = press(&app, &session, "DELETE", "/admin/mark/browser", json!({})).await;

    assert!(!signed_in(&app, &first).await, "the first browser is still signed in");
    assert!(!signed_in(&app, &second).await, "the second browser is still signed in");
    assert!(signed_in(&app, &driver).await, "the driver was signed out");
    // The panel's two rows went with their sessions; the driver's is left.
    assert_eq!(sign_ins_of(&mark).await?, 1);
    enter(&app, MARKS_HOST, &waiting).await.assert_status(404);
    flashed(&app, &response, "notice", json!("admin.notice.mark_signed_out")).await;
    page(&app, &session)
        .await
        .assert_inertia()
        .equals("mark.browser", false);
    let ended = logged().await?;
    assert_eq!(ended.last(), Some(&("mark_sign_out".to_owned(), Some(mark.id as i64))));

    let response = press(&app, &session, "DELETE", "/admin/mark/browser", json!({})).await;
    flashed(&app, &response, "notice", json!("admin.notice.mark_not_signed_in")).await;
    assert_eq!(logged().await?.len(), ended.len());

    Ok(())
}

/// The browser that is entering, once it is signed in and its session not yet stored, and the word to go on.
static ENTERING: Notify = Notify::const_new();
static STORE_IT: Notify = Notify::const_new();

#[middleware]
async fn hold_entry(request: Request, next: Next) -> Response {
    let entering = request.path() == "/mark-browser";
    let response = next.run(request).await;
    if entering {
        ENTERING.notify_one();
        STORE_IT.notified().await;
    }

    response
}

/// A developer's site where a browser entering as Mark stops inside the session's middleware.
fn slow_entry() -> Application {
    app::testing::configure()
        .with_config(|config, _| {
            config.section_mut::<Developer>().environment = "local".into();
            config.app.url = "http://localhost:8140".into();
            config.session.driver = Driver::Database;
        })
        .with_middleware(|middleware, _| {
            middleware.web(|web| {
                web.append(hold_entry);
            });
        })
        .create()
}

#[laravel::test(app = slow_entry)]
async fn signing_mark_out_also_ends_a_browser_that_is_entering(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mark = mark().await?;
    let _processes = verified_as(&mark);
    let token = link(&app, &session).await;
    let mut entering = Box::pin(enter(&app, MARKS_HOST, &token));
    tokio::select! {
        _ = &mut entering => panic!("the browser was not held"),
        () = ENTERING.notified() => {}
    }

    let mut signing_out = pending(&app, &session, "DELETE", "/admin/mark/browser", json!({}));
    let early = task::timeout(500.milliseconds(), &mut signing_out).await;
    assert!(early.is_err(), "it signed out past a browser that was entering");
    STORE_IT.notify_one();
    let (entered, response) = tokio::join!(entering, signing_out);

    assert!(!signed_in(&app, &entered).await, "the browser is still signed in");
    flashed(&app, &response, "notice", json!("admin.notice.mark_signed_out")).await;

    Ok(())
}

#[laravel::test(app = encrypted_sessions)]
async fn no_link_is_made_where_the_panel_could_not_end_the_session(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mark = mark().await?;
    let processes = verified_as(&mark);

    ask_for_a_link(&app, &session)
        .await
        .assert_status(409)
        .assert_json_path("message", "admin.mark.browser_store");
    processes.assert_nothing_ran();

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn no_link_is_made_for_a_mark_who_is_an_administrator(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mut mark = mark().await?;
    update!(mark { is_admin: true }).await?;
    let _processes = verified_as(&mark);

    ask_for_a_link(&app, &session)
        .await
        .assert_status(409)
        .assert_json_path("message", "admin.mark.browser_refused");

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn entering_as_mark_ends_the_sign_in_the_browser_had(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mut mark = mark().await?;
    update!(mark { password: PASSWORD }).await?;
    let kari = account("kari").await?;
    let _processes = verified_as(&mark);

    // Someone else's, then Mark's own from the site's form: neither may stay in the list, as nothing can use it again.
    for (earlier, left) in [(&kari, 1), (&mark, 1)] {
        let before = app
            .post("/login")
            .form([("email", earlier.email.as_str()), ("password", PASSWORD)])
            .await;
        assert_eq!(sign_ins_of(earlier).await?, 1);
        let token = link(&app, &session).await;

        app.post("/mark-browser")
            .header("host", MARKS_HOST)
            .with_cookies_from(&before)
            .form([("token", token.as_str())])
            .await
            .assert_redirect_to("/profile");

        assert_eq!(
            sign_ins_of(&mark).await?,
            left,
            "the earlier sign-in of {} is listed",
            earlier.username
        );
        assert_eq!(sign_ins_of(&kari).await?, 0);
        press(&app, &session, "DELETE", "/admin/mark/browser", json!({})).await;
    }

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn entering_as_mark_removes_whoever_the_browser_remembered(app: Application) -> laravel::Result<()> {
    let session = open_door(&app).await?;
    let mut mark = mark().await?;
    update!(mark { password: PASSWORD }).await?;
    let kari = account("kari").await?;
    let _processes = verified_as(&mark);

    for remembered in [&kari, &mark] {
        // The browser was signed in before, and kept: the site's own form hands out the browser's cookie.
        let before = app
            .post("/login")
            .form([("email", remembered.email.as_str()), ("password", PASSWORD)])
            .await;
        before.assert_cookie_present("turlink_browser");
        let token = link(&app, &session).await;
        let entered = enter(&app, MARKS_HOST, &token).await;
        entered.assert_cookie_expired("turlink_browser");

        press(&app, &session, "DELETE", "/admin/mark/browser", json!({})).await;

        // The browser's cookies: what the earlier sign-in left, as the entry changed them.
        app.get("/profile")
            .with_cookies_from(&before)
            .with_cookies_from(&entered)
            .await
            .assert_redirect_to("/login");
    }

    Ok(())
}

#[laravel::test(app = developer_site)]
async fn opening_a_browser_runs_to_its_end_when_the_tab_that_asked_is_closed(app: Application) -> laravel::Result<()> {
    let processes = process::fake()
        .with(ACCOUNT, process::result().timed_out())
        .with("node bin/agent/mark-panel.mjs unlock *", r#"{"cleared":1}"#)
        .prevent_stray_processes();
    let session = open_door(&app).await?;
    mark().await?;
    let driver: Arc<MarkDriver> = app.resolve::<MarkDriver>().await.into();
    let turn = driver.turn().await;
    let asked = pending(&app, &session, "POST", "/admin/mark/browser", json!({}));
    close_tab(&driver, asked).await;
    drop(turn);

    // The tool runs all the same, and the lock a killed one leaves is cleared.
    until(|| runs(&processes, "node bin/agent/mark-panel.mjs unlock ") == 1).await;
    assert_eq!(runs(&processes, "node bin/agent/mark-panel.mjs account "), 1);

    Ok(())
}

/// The address Mark's tools derive for him (`identity` in `bin/agent/session.mjs`).
const MARKS_ADDRESS: &str = "mark_0123456789abcdef0123456789abcdef@example.com";

/// Signs up through the ordinary form, or the apps' route, as Mark's tools do: asking for JSON.
async fn sign_up(app: &Application, host: &str, path: &str, username: &str, email: &str) -> TestResponse {
    app.post(path)
        .header("host", host)
        .header("accept", "application/json")
        .form([
            ("name", "Mark Skog"),
            ("username", username),
            ("email", email),
            ("password", PASSWORD),
        ])
        .await
}

async fn refuses_sign_up(
    app: &Application,
    host: &str,
    path: &str,
    username: &str,
    email: &str,
) -> laravel::Result<()> {
    let refused = sign_up(app, host, path, username, email).await;
    refused.assert_status(422);
    assert_eq!(refused.json()["message"], "account.error.registration_closed");
    assert!(
        User::first_where(User::username.eq(username)).await?.is_none(),
        "{username} {email} at {host}{path}"
    );

    Ok(())
}

/// Where [`developer_site`] is served.
const DEVELOPER_HOST: &str = "localhost:8140";

/// A closed switch must not stop "Set up Mark" on a developer's own site, where `APP_ENV=development` begins
/// closed, and it stays closed for everyone else there.
#[laravel::test(app = developer_site)]
async fn closed_registration_lets_marks_tools_create_him_and_nobody_else(app: Application) -> laravel::Result<()> {
    feature::deactivate(features::registration_open).await?;

    for (username, email) in [
        ("mari", "mari@example.com"),
        ("mari", MARKS_ADDRESS),
        ("mark_skog", "mari@example.com"),
        ("mark_skog", "mark_mari@example.com"),
        (
            "mark_skog",
            "mark_0123456789abcdef0123456789abcdef@example.com.example.org",
        ),
    ] {
        refuses_sign_up(&app, DEVELOPER_HOST, "/register", username, email).await?;
    }
    // Nor under another host name. And the tools use one address, the site's form in Bokmål.
    for (host, path) in [
        ("turlink.no", "/register"),
        (DEVELOPER_HOST, "/en/register"),
        (DEVELOPER_HOST, "/api/auth/register"),
    ] {
        refuses_sign_up(&app, host, path, "mark_skog", MARKS_ADDRESS).await?;
    }

    sign_up(&app, DEVELOPER_HOST, "/register", "mark_skog", MARKS_ADDRESS)
        .await
        .assert_redirect_to("/profile");
    assert!(User::first_where(User::username.eq("mark_skog")).await?.is_some());

    Ok(())
}

#[laravel::test(app = production)]
async fn closed_registration_has_no_exception_in_production(app: Application) -> laravel::Result<()> {
    feature::deactivate(features::registration_open).await?;

    refuses_sign_up(&app, DEVELOPER_HOST, "/register", "mark_skog", MARKS_ADDRESS).await
}

#[laravel::test(app = public_address)]
async fn closed_registration_has_no_exception_behind_a_public_address(app: Application) -> laravel::Result<()> {
    feature::deactivate(features::registration_open).await?;

    refuses_sign_up(&app, "turlink.no", "/register", "mark_skog", MARKS_ADDRESS).await
}
