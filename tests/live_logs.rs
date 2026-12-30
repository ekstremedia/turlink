//! What the application's own log holds of a live share and of the app's uploads (`docs/app-api.md`, "Live sharing
//! and activity from the app"): no position, no recording secret and no token, at any level, also when the database
//! fails. The logger is the application's, writing to a directory of the test's with everything said (`trace`); it
//! installs once for a process, so this is a binary of its own. Every person and position is made up.

mod support;

use std::fs;
use std::path::PathBuf;

use laravel::Application;
use laravel::db;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use support::people::{Method, Mount, Site, T0, test_password};

fn directory() -> PathBuf {
    std::env::temp_dir().join(format!("live-logs-{}", std::process::id()))
}

fn saying_everything() -> Application {
    app::testing::configure()
        .with_envs([
            ("APP_DEBUG", "false"),
            ("LOG_CHANNEL", "daily"),
            ("LOG_LEVEL", "trace"),
            ("RUST_LOG", "trace"),
        ])
        .with_config(|config, _| config.logging.path = directory())
        .create()
}

/// Coordinates that are nowhere else: their first digits are searched for.
const LATITUDE: f64 = 61.737_373_1;
const LONGITUDE: f64 = 8.919_191_7;

fn points(from: usize, count: usize) -> Vec<Value> {
    (from..from + count)
        .map(|seq| json!({ "seq": seq, "t": T0 + 5_000 * seq as i64, "lat": LATITUDE, "lon": LONGITUDE }))
        .collect()
}

#[laravel::test(app = saying_everything)]
async fn no_position_secret_or_token_is_logged(app: Application) {
    fs::create_dir_all(directory()).expect("a directory");
    let logger = app.init_logging().expect("the only logger of this process");
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await.expect("an account");
    let friend = site.person("friend").await.expect("an account");
    let pair = site.befriend(&owner, &friend).await;
    let token = app
        .post("/api/auth/login")
        .json(json!({ "email": owner.user.email, "password": test_password() }))
        .await
        .json()["token"]
        .as_str()
        .expect("a token")
        .to_owned();

    let uuid = laravel::str::uuid().to_string();
    let secret = laravel::str::random(43);
    let trip = format!("/trips/{uuid}");
    let started = site
        .put(
            &owner,
            &format!("{trip}?revision=1"),
            json!({ "started_at_ms": T0, "live_secret": secret }),
        )
        .await
        .json();
    let state = site.get(&owner, &format!("{trip}/live")).await.json();
    let proof = json!({
        "live_secret": secret, "generation": started["generation"], "revision": started["revision"],
        "next_seq": 0, "epoch": state["epoch"], "version": state["version"], "share_from_start": true,
    });
    let mut choice = proof.clone();
    choice["friends"] = json!([pair]);
    choice["mode"] = json!("selected");
    site.put(&owner, &format!("{trip}/live"), choice.clone())
        .await
        .assert_status(200);
    let consent = site.get(&owner, &format!("{trip}/live")).await.json();
    let mut public = proof.clone();
    public["epoch"] = consent["epoch"].clone();
    public["version"] = consent["version"].clone();
    public["public_mask"] = json!(15);
    public["confirmation"] = json!(laravel::str::uuid());
    let published = site.put(&owner, &format!("{trip}/live/public"), public).await.json();
    let code = published["public_code"].as_str().expect("public walk");
    let short = published["public_short_code"].as_str().expect("compact link");
    let viewer = laravel::str::uuid().to_string();
    let batch = |from: usize, revision: &Value| json!({ "points": points(from, 2), "live_secret": secret, "live_revision": revision, "live_epoch": 2 });
    let sent = site
        .post(&owner, &format!("{trip}/points"), batch(0, &started["revision"]))
        .await;
    sent.assert_status(200);
    app.get("/api/public-walk").token(code).await.assert_ok();
    app.get("/api/public-walk")
        .token(short)
        .header("x-live-viewer", &viewer)
        .await
        .assert_ok();
    let revision = sent.json()["revision"].clone();
    site.get(&friend, "/live").await.assert_status(200);
    let seen = site.get(&friend, &format!("/live/{uuid}")).await;
    seen.assert_status(200);
    site.get(&friend, &format!("/live/{uuid}/changes?source=x&epoch=1&since=0"))
        .await
        .assert_status(200);
    // Refusals that carry the secret and positions.
    site.put(&owner, &format!("{trip}/live"), choice)
        .await
        .assert_status(412);
    site.send(None, Method::Post, &format!("{trip}/points"), Some(batch(2, &revision)))
        .await
        .assert_status(401);

    // A second recording, with a password checked once and a separate credential for subsequent polls.
    let other = format!("/trips/{}", laravel::str::uuid());
    let start = site
        .put(
            &owner,
            &format!("{other}?revision=1"),
            json!({ "started_at_ms": T0, "live_secret": secret }),
        )
        .await
        .json();
    let idle = site.get(&owner, &format!("{other}/live")).await.json();
    let password = laravel::str::random(21);
    let locked = site
        .put(
            &owner,
            &format!("{other}/live/public/protected"),
            json!({
                "live_secret": secret, "generation": start["generation"], "revision": start["revision"],
                "next_seq": 0, "epoch": idle["epoch"], "version": idle["version"], "share_from_start": true,
                "public_mask": 3, "confirmation": laravel::str::uuid(), "password": password,
            }),
        )
        .await
        .json();
    let link = locked["public_short_code"].as_str().expect("a locked link");
    let opened = app
        .post("/api/public-walk/unlock")
        .token(link)
        .json(json!({"password": password}))
        .await
        .json();
    let access = opened["access_token"].as_str().expect("a viewer credential");
    app.get("/api/public-walk")
        .token(link)
        .header("X-Live-Access", access)
        .await
        .assert_ok();

    // And faults of the database, which are written down.
    db::query!("ALTER TABLE live_chunks RENAME TO live_chunks_gone")
        .statement()
        .await
        .expect("renamed");
    site.post(&owner, &format!("{trip}/points"), batch(2, &revision))
        .await
        .assert_status(500);
    site.get(&friend, &format!("/live/{uuid}")).await.assert_status(500);

    // Dropping the logger writes what it still holds.
    drop(logger);
    let log: String = fs::read_dir(directory())
        .expect("the directory")
        .map(|entry| entry.expect("an entry").path())
        .filter(|path| path.to_string_lossy().ends_with(".log"))
        .map(|path| fs::read_to_string(path).expect("a log"))
        .collect();
    fs::remove_dir_all(directory()).expect("the directory goes");

    // The requests and the faults are in it, so what follows is not absent for want of a log.
    assert!(
        log.contains("laravel::request:") && log.contains(&uuid),
        "no request lines"
    );
    let errors: Vec<&str> = log.lines().filter(|line| line.contains(" ERROR ")).collect();
    // Each fault says its statement, so the checks below also cover what a statement carries.
    assert_eq!(
        errors
            .iter()
            .filter(|line| line.contains("\"live_chunks\" does not exist"))
            .count(),
        2,
        "the faults"
    );
    for (what, wanted) in [
        ("a latitude", "61.7373"),
        ("a longitude", "8.91919"),
        ("the recording secret", secret.as_str()),
        ("the public link credential", code),
        ("the compact public link credential", short),
        ("the visitor's one-tab id", viewer.as_str()),
        ("the app's token", token.as_str()),
        ("the protected link", link),
        ("the link password", password.as_str()),
        ("the viewer credential", access),
        ("a query", "source=x"),
    ] {
        let lines: Vec<&str> = log.lines().filter(|line| line.contains(wanted)).collect();
        assert!(lines.is_empty(), "{what} is logged on {} lines", lines.len());
    }
}
