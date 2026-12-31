//! What the application's own log holds of the route catalogue's search, preview, lines and map tiles, and of an account's
//! favourite routes (`docs/route-catalogue.md`, "What each place sees and keeps"). The logger is the application's,
//! writing to a directory of the test's with everything said (`trace`), so that what is written at the deployed `info`
//! is among its lines; it installs once for a process, so this is a binary of its own. Everything is made up.
//!
//! The environment stays `testing` (a database is only refreshed there), which logs a request as production does: at
//! `debug`, where `local` says it at `info`. The requests are made in the process, so what a socket's layer would say
//! at `trace` is not covered.

mod support;
#[path = "support/trails.rs"]
#[allow(dead_code)]
mod trails;

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use app::support::route_catalogue::derive::derive;
use app::support::route_catalogue::draw::Ceilings;
use app::support::route_catalogue::gates::Gates;
use app::support::route_catalogue::outings;
use app::support::route_catalogue::projection::to_longitude_latitude;
use app::support::route_catalogue::publish::{self, Verdict};
use app::support::route_catalogue::stage::stage;
use app::support::route_catalogue::{Limits, Source};
use laravel::Application;
use laravel::db;
use laravel::str::Uuid;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use support::people::{Method, Mount, Site};
use trails::{CYCLE, FOOT, OTHER, SKI, Trail, on, zipped};

/// A name, and a part of it that is searched: in no table name, path or message of the program.
const NAME: &str = "Zzkvennstien";
const TERM: &str = "zzkvenn";

fn directory() -> PathBuf {
    std::env::temp_dir().join(format!("route-catalogue-logs-{}", std::process::id()))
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

/// The log's entries: one starts with its moment, and a statement's further lines go with it.
fn entries(log: &str) -> Vec<String> {
    let mut entries: Vec<String> = Vec::new();
    for line in log.lines() {
        let moment = line.split(' ').next().unwrap_or_default();
        match entries.last_mut() {
            Some(last) if !(moment.starts_with("20") && moment.ends_with('Z')) => {
                last.push('\n');
                last.push_str(line);
            }
            _ => entries.push(line.to_owned()),
        }
    }
    entries
}

/// Whether an entry says this, apart from its moment: ten seconds past a minute, 10.6921 is a time and not a longitude.
fn says(entries: &[String], text: &str) -> bool {
    entries
        .iter()
        .filter_map(|entry| entry.split_once(' '))
        .any(|(_moment, said)| said.contains(text))
}

#[test]
fn a_moment_is_not_taken_for_a_coordinate() {
    let log = |said: &str| entries(&format!("2026-12-31T10:27:10.692134Z DEBUG {said}"));
    assert!(!says(&log("a search"), "10.6921"));
    assert!(says(&log("a search from 10.692134"), "10.6921"));
    assert!(says(&log("a statement\nWHERE x > 10.692134"), "10.6921"));
}

/// Stages, derives and publishes one trail under [`NAME`].
async fn published() {
    let path = directory().join("trails.zip");
    let trail = Trail {
        name: NAME,
        ..on(FOOT, 1)
    };
    // One of each other family, far from it: a file without one is refused.
    let every = [trail, on(SKI, 901), on(CYCLE, 902), on(OTHER, 903)];
    fs::write(&path, zipped(&every)).expect("an archive");
    let limits = Limits {
        retry_delay: Duration::ZERO,
        ..Limits::default()
    };
    let staged = stage(Source::File(path), &std::env::temp_dir(), limits, None).await;
    let generation = staged.expect("staged").generation_id;
    derive(generation, Ceilings::default()).await.expect("derived");
    let overridden = ["first_publication".to_owned()];
    let moment = laravel::now().timestamp();
    let verdict = publish::publish(generation, &overridden, "ticket 1", &Gates::default(), moment).await;
    assert!(matches!(verdict, Ok(Verdict::Published(_))), "{verdict:?}");
}

#[laravel::test(app = saying_everything)]
async fn neither_the_text_nor_the_area_is_logged_and_an_id_only_where_a_request_fails(app: Application) {
    fs::create_dir_all(directory()).expect("a directory");
    let logger = app.init_logging().expect("the only logger of this process");
    published().await;

    // Numbers that are nowhere else, around the trail.
    let [longitude, latitude] = to_longitude_latitude([262_100.0, 6_650_000.0]);
    let area = [
        longitude - 0.051_234_567,
        latitude - 0.047_654_321,
        longitude + 0.052_345_678,
        latitude + 0.046_543_219,
    ];
    let search = async |body: Value| {
        app.post("/api/routes/search")
            // A browser sends this with a `POST` that may tell no referrer.
            .header("origin", "null")
            .json(body)
            .await
    };

    // What holds, and every kind of refusal that asked for something.
    let found = search(json!({ "box": area, "text": TERM })).await;
    found.assert_status(200);
    let found: Value = serde_json::from_str(&found.text()).expect("JSON");
    let id = found["results"][0]["id"].as_str().expect("an id").to_owned();
    let revision = found["revision"].as_str().expect("a revision").to_owned();
    search(json!({ "box": area, "text": TERM, "limit": 1_001 }))
        .await
        .assert_status(422);
    search(json!({ "box": [area[0], area[1], area[0] + 9.0, area[3]], "text": TERM }))
        .await
        .assert_status(422);
    search(json!({ "box": area, "text": TERM, "cursor": "x" }))
        .await
        .assert_status(422);
    search(json!({ "box": area, "text": TERM.repeat(900) }))
        .await
        .assert_status(413);
    let preview = format!("/api/routes/{id}?revision={revision}");
    let line = format!("/api/routes/{id}/geometry?revision={revision}");
    let whole = format!("/api/routes/{id}/line?revision={revision}");
    app.get(&preview).await.assert_status(200);
    app.get(&whole).await.assert_status(200);
    app.get(format!("/api/routes/{id}/line?revision=999999"))
        .await
        .assert_status(409);
    app.get(format!("/api/routes/{id}?revision=999999"))
        .await
        .assert_status(409);
    app.get(format!("{preview}&part=999999")).await.assert_status(404);
    // The one-line route's line to follow, and a refusal of it.
    app.get(&line).await.assert_status(200);
    app.get(format!("/api/routes/{id}/geometry?revision=999999"))
        .await
        .assert_status(409);

    // A tile's address says where somebody looks.
    let tiles = app.get("/api/routes/map").await.json();
    let token = tiles["tiles"]
        .as_str()
        .and_then(|tiles| tiles.split('/').nth(4))
        .expect("a token")
        .to_owned();
    let tile = format!("/api/routes/map/{token}/12/2171/1189");
    app.get(&tile).await.assert_status(204);

    // Favourites are tied to an account. Each of their requests answered, and two refused.
    let site = Site::on(&app, Mount::Account);
    let who = site.person("logg").await.expect("an account");
    let favourite = format!("/favourites/{id}");
    let saved = site.send(Some(&who), Method::Put, &favourite, None).await;
    saved.assert_status(201);
    // What a sign-in moves is in the body: another route's id and one of nothing, which no address here names.
    let own = Uuid::parse_str(&id).expect("an id");
    let moved = db::query!("SELECT public_id FROM route_identities WHERE public_id <> {own} ORDER BY id LIMIT 1")
        .scalar::<Uuid>()
        .await
        .expect("a query")
        .expect("another route");
    let nothing = Uuid::new_v4();
    let ids = json!({ "ids": [moved, nothing] });
    let answer = site.post(&who, "/favourites", ids.clone()).await;
    answer.assert_status(200);
    assert_eq!(answer.json()["gone"], json!([nothing]));
    site.post(&who, "/favourites", json!({ "ids": [moved, "x"] }))
        .await
        .assert_status(422);
    site.get(&who, "/favourites").await.assert_status(200);
    site.delete(&who, &favourite).await.assert_status(204);
    site.send(
        Some(&who),
        Method::Put,
        &format!("/favourites/{}", Uuid::new_v4()),
        None,
    )
    .await
    .assert_status(404);

    // And a fault of the database, which is written down.
    db::query!("ALTER TABLE route_groups RENAME TO route_groups_gone")
        .statement()
        .await
        .expect("renamed");
    search(json!({ "box": area, "text": TERM })).await.assert_status(500);
    app.get(&preview).await.assert_status(500);
    app.get(&line).await.assert_status(500);
    app.get(&whole).await.assert_status(500);
    site.send(Some(&who), Method::Put, &favourite, None)
        .await
        .assert_status(500);
    site.delete(&who, &favourite).await.assert_status(500);
    site.get(&who, "/favourites").await.assert_status(500);
    site.post(&who, "/favourites", ids).await.assert_status(500);
    db::query!("ALTER TABLE route_tiles RENAME TO route_tiles_gone")
        .statement()
        .await
        .expect("renamed");
    app.get(&tile).await.assert_status(503);
    // Its line is written by a task of its own, which gets its turn here.
    tokio::task::yield_now().await;

    // A step that cannot keep what the suspensions close stands all the same, and the log says why.
    let generation = db::query!("SELECT max(generation_id) FROM route_derivations")
        .scalar::<i64>()
        .await
        .expect("a query")
        .expect("a generation");
    db::transaction(async |tx| tx.query("DROP TABLE route_review_closures").statement().await)
        .await
        .expect("dropped");
    outings::settle(generation, &Ceilings::default())
        .await
        .expect("the step stands");

    // Dropping the logger writes what it still holds.
    drop(logger);
    let log: String = fs::read_dir(directory())
        .expect("the directory")
        .map(|entry| entry.expect("an entry").path())
        .filter(|path| path.to_string_lossy().ends_with(".log"))
        .map(|path| fs::read_to_string(path).expect("a log"))
        .collect();
    fs::remove_dir_all(directory()).expect("the directory goes");
    let warned = entries(&log)
        .into_iter()
        .find(|entry| entry.contains("what the suspensions close was not kept"))
        .expect("the warning");
    assert!(warned.contains("database (42P01)"));

    // What a deployment at `info` writes is every entry but these.
    let deployed: Vec<String> = entries(&log)
        .into_iter()
        .filter(|entry| !matches!(entry.split_whitespace().nth(1), Some("DEBUG" | "TRACE")))
        .collect();
    // The nine faults are there and the step's warning, so this reads what was written: each as its SQLSTATE and the
    // line of the code, with no statement and no message of the database.
    let faults = deployed.iter().filter(|line| line.contains("database (42P01)")).count();
    assert_eq!(faults, 10);
    // The tile's among them, and its line says neither the tiles' address nor which tile.
    assert!(
        deployed
            .iter()
            .any(|line| line.contains("a tile of the route catalogue could not be read"))
    );
    assert!(
        !deployed
            .iter()
            .any(|line| line.contains("routes/map") || line.contains("2171/1189") || line.contains(&token))
    );
    assert!(!deployed.iter().any(|line| line.contains("SELECT")));
    // At the level where statements are written, the search's own is there, run with what was asked, every bound value
    // covered. So the text and the area are not absent below for want of the statement in the log.
    let said = entries(&log);
    let prepared = said
        .iter()
        .find(|entry| {
            entry.contains("route=\"/api/routes/search\"")
                && entry.contains("preparing query ")
                && entry.contains("FROM candidates")
        })
        .expect("the search's statement, as it was prepared");
    let name = prepared
        .split("preparing query ")
        .nth(1)
        .and_then(|rest| rest.split(' ').next())
        .expect("its name");
    let run = format!("executing statement {name} with parameters: ");
    let values: Vec<&str> = said
        .iter()
        .find_map(|entry| entry.split_once(&run))
        .and_then(|(_, rest)| rest.trim().strip_prefix('[')?.strip_suffix(']'))
        .expect("the search's statement, as it was run")
        .split(", ")
        .collect();
    // The area's corners and the text among them.
    assert!(values.len() > 4);
    assert!(values.iter().all(|value| *value == "[REDACTED]"));
    // Whatever is said: not the text, however it is written, and no corner of the area or of one rounded from it.
    let lower = log.to_lowercase();
    assert!(!lower.contains(TERM));
    for corner in area {
        let written = format!("{corner}");
        assert!(
            !says(&said, &written[..written.len().min(7)]),
            "search coordinates appeared in the log"
        );
    }
    // An id is in the address of three of the catalogue's routes and of a favourite's save and removal. At `info` no line
    // is written for a request that was answered, but a line written while one is served says its path: **a fault puts
    // the route's id in the application's log**.
    let naming: Vec<&String> = deployed.iter().filter(|entry| entry.contains(&id)).collect();
    assert_eq!(naming.len(), 5);
    assert!(
        deployed
            .iter()
            .filter(|entry| entry.contains("favourites"))
            .all(|entry| entry.contains(" ERROR "))
    );
    // The ids a sign-in moves are in a body: at no level is one in the log, answered or failed.
    for sent in [moved, nothing] {
        assert!(!log.contains(&sent.to_string()), "a submitted id appeared in the log");
    }
    // With more said, every saved and removed favourite's id is in its request's line.
    let pressed = |status: &str| {
        let address = format!("/account/favourites/{id}");
        log.lines()
            .any(|line| line.contains("laravel::request:") && line.contains(&address) && line.contains(status))
    };
    assert!(pressed(" 201 ") && pressed(" 204 "));
    assert!(naming.iter().all(|entry| entry.contains(" ERROR ")));
    // With more said, each request has its line, and the path is in it (never the query).
    let answered = |line: &str| line.contains("laravel::request:") && line.contains(&id) && line.contains(" 200 ");
    // The preview's, the whole line's and the line to follow's.
    assert_eq!(log.lines().filter(|line| answered(line)).count(), 3);
    assert!(!log.contains("revision="));
}
