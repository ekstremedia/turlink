//! `GET /api/radar` and its pictures (`docs/app-api.md`, "The radar"): what is asked of MET and when, what is
//! answered while the hour is being fetched, by the clock and when MET fails, and what is refused. How a file becomes a
//! picture is `tests/radar_picture.rs`.
//!
//! **No test reaches MET.** The client is faked with stray requests refused, and behind the fake every connection goes to a
//! dead local proxy. MET's file is made up, and written for each time.

#[path = "support/outside.rs"]
mod outside;

use std::collections::BTreeSet;
use std::time::Duration;

use laravel::foundation::ApplicationBuilder;
use laravel::http::client::{self, FakeHandler, HttpFake, Request};
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::{Application, task};
use outside::time;
use serde_json::Value;

const LIST: &str = "/api/radar";
/// The newest file is then the one of 23:40, which the made-up file is.
const NOW: &str = "2026-12-25T23:46:00Z";
const FILE: &[u8] = include_bytes!("fixtures/radar/made-up.nc");
const FILE_TIME: i32 = 1_798_242_000;
const AGENT: &str = "turlink-tests/1.0 (tests@turlink.invalid)";

fn configure() -> ApplicationBuilder {
    outside::configure([("RADAR_ENABLED", "true"), ("YR_USER_AGENT", AGENT)])
}

fn on() -> Application {
    configure().create()
}

fn on_with_the_database_cache() -> Application {
    configure().with_envs([("CACHE_STORE", "database")]).create()
}

fn off() -> Application {
    configure().with_envs([("RADAR_ENABLED", "false")]).create()
}

fn with_nobody_who_asks() -> Application {
    configure().with_envs([("YR_USER_AGENT", " ")]).create()
}

/// `2340` of a file's address.
fn clock(url: &str) -> &str {
    let at = url.rfind('T').expect("a time");

    &url[at + 1..at + 5]
}

/// The made-up file as MET would have it for the time in `url`.
fn file(url: &str) -> FakeHandler {
    let from = url.rfind('.').and_then(|end| url[..end].rfind('.')).expect("a time") + 1;
    let at = time(&format!(
        "{}-{}-{}T{}:{}:00Z",
        &url[from..from + 4],
        &url[from + 4..from + 6],
        &url[from + 6..from + 8],
        &url[from + 9..from + 11],
        &url[from + 11..from + 13]
    ));
    let mut file = FILE.to_vec();
    let place = FILE
        .windows(4)
        .position(|bytes| bytes == FILE_TIME.to_le_bytes())
        .expect("its time");
    file[place..place + 4].copy_from_slice(&i32::try_from(at.as_second()).expect("this century").to_le_bytes());

    client::response()
        .status(206)
        .header("Content-Range", &format!("bytes 0-{}/{}", file.len() - 1, file.len()))
        .body(file)
        .into()
}

/// MET with files for these times of day alone.
fn met(there: &'static [&'static str]) -> HttpFake {
    let answer = move |request: &Request| match there.contains(&clock(request.url())) {
        true => file(request.url()),
        false => 404.into(),
    };

    client::fake().with("thredds.met.no/*", answer).prevent_stray_requests()
}

fn down() -> HttpFake {
    client::fake().with("thredds.met.no/*", 500).prevent_stray_requests()
}

/// The times of day that were asked for, in order. The made-up file is so short that one request brings it whole.
fn asked(http: &HttpFake) -> Vec<String> {
    http.sent()
        .iter()
        .map(|request| clock(request.url()).to_owned())
        .collect()
}

/// The times of day in an answer.
fn times(answer: &Value) -> Vec<String> {
    let pictures = answer["pictures"].as_array().map(Vec::as_slice).unwrap_or_default();

    pictures
        .iter()
        .map(|picture| {
            let time = picture["time"].as_str().expect("a time");
            format!("{}{}", &time[11..13], &time[14..16])
        })
        .collect()
}

/// The answer once MET has been asked for `files` in all, and the last of them is kept.
async fn settled(app: &Application, http: &HttpFake, files: usize) -> Value {
    let mut tries = 0..600;
    while tries.next().is_some() {
        tokio::time::sleep(Duration::from_millis(100)).await;
        // The limit on requests counts by the application's clock, which stands still here: it is asked when it can be done.
        if http.sent().len() < files {
            continue;
        }
        let answer = app.get(LIST).await.assert_ok().json();
        // Two seconds is what it says while it is fetching.
        if answer["next"] != "2026-12-25T23:46:02.000Z" {
            return answer;
        }
    }
    panic!("MET was asked for {:?}", asked(http));
}

fn refused(answer: &TestResponse) {
    answer
        .assert_status(404)
        .assert_header_missing("set-cookie")
        .assert_header_missing("etag");
    let kept = answer.header("cache-control").unwrap_or_default();
    assert!(kept.contains("no-store"), "{kept}");
}

#[laravel::test(app = on)]
async fn the_first_request_brings_the_newest_picture_and_the_hour_follows(app: Application) {
    app.travel_to(time(NOW));
    let http = met(&[
        "2340", "2335", "2330", "2320", "2315", "2310", "2305", "2300", "2255", "2250", "2245", "2240",
    ]);

    let first = app.get(LIST).await;
    first
        .assert_ok()
        .assert_header("cache-control", "public, max-age=2")
        .assert_header_missing("set-cookie")
        .assert_header_missing("x-ratelimit-remaining");
    let answer: Value = first.json();
    assert_eq!(answer["state"], "ok");
    assert_eq!(times(&answer).last().map(String::as_str), Some("2340"));
    assert_eq!(answer["next"], "2026-12-25T23:46:02.000Z");

    let answer = settled(&app, &http, 13).await;
    // The newest first, then backwards, each once.
    let newest_first = [
        "2340", "2335", "2330", "2325", "2320", "2315", "2310", "2305", "2300", "2255", "2250", "2245", "2240",
    ];
    assert_eq!(asked(&http), newest_first);
    // MET had none for 23:25: it is left out, and nothing says that it was there.
    assert_eq!(
        times(&answer),
        [
            "2240", "2245", "2250", "2255", "2300", "2305", "2310", "2315", "2320", "2330", "2335", "2340"
        ]
    );
    assert_eq!(answer["pictures"][11]["url"], "/api/radar/20261225T234000Z.png");
    assert_eq!(answer["pictures"][11]["time"], "2026-12-25T23:40:00.000Z");
    // Stad is out in the made-up file, and a Finnish one that nobody here is told of.
    assert_eq!(
        answer["out"],
        serde_json::json!([{ "name": "Stad", "at": [5.1275, 62.1871] }])
    );
    let bounds: Vec<f64> = serde_json::from_value(answer["bounds"].clone()).expect("four numbers");
    assert!(
        bounds[0] == 4.1 && bounds[3] == 71.6 && bounds[1] < 57.5 && bounds[2] > 31.5,
        "{bounds:?}"
    );
    // The next file is the one of 23:45, six minutes after its time.
    assert_eq!(answer["next"], "2026-12-25T23:51:00.000Z");
    // Measured with 12 of the 13 pictures: 1,049 bytes, and one is 77.
    let bytes = answer.to_string().len();
    assert!(bytes < 1_200, "{bytes} bytes");

    let again = app.get(LIST).await;
    let etag = again.header("etag").expect("an ETag").to_owned();
    let same = app.get(LIST).header("if-none-match", &etag).await;
    same.assert_status(304);

    // Five minutes later one file is new, and nothing else is asked for.
    app.travel_to(time("2026-12-25T23:51:00Z"));
    drop(http);
    let http = met(&["2345"]);
    // The hour that is held is answered at once, and the new picture is there when the client asks again.
    let held = app.get(LIST).await;
    held.assert_header("cache-control", "public, max-age=2");
    assert_eq!(times(&held.json()).last().map(String::as_str), Some("2340"));
    let mut later = held.json();
    for _ in 0..50 {
        if times(&later).last().map(String::as_str) == Some("2345") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        later = app.get(LIST).await.json();
    }
    assert_eq!(asked(&http), ["2345"]);
    assert_eq!(
        times(&later).first().map(String::as_str),
        Some("2245"),
        "an hour, no more"
    );
    assert_eq!(times(&later).last().map(String::as_str), Some("2345"));
}

#[laravel::test(app = on_with_the_database_cache)]
async fn requests_at_the_same_time_share_one_file(app: Application) {
    app.travel_to(time(NOW));
    let http = met(&["2340"]);

    let (first, second, third) = task::join!(app.get(LIST), app.get(LIST), app.get(LIST));

    for answer in [first, second, third] {
        assert_eq!(times(&answer.assert_ok().json()), ["2340"]);
    }
    settled(&app, &http, 13).await;
    assert_eq!(
        asked(&http).iter().collect::<BTreeSet<_>>().len(),
        13,
        "each time was asked for once"
    );
}

#[laravel::test(app = on)]
async fn a_picture_is_answered_only_if_it_is_held(app: Application) {
    app.travel_to(time(NOW));
    let http = met(&["2340"]);
    app.get(LIST).await.assert_ok();
    settled(&app, &http, 13).await;

    let picture = app.get("/api/radar/20261225T234000Z.png").await;
    picture
        .assert_ok()
        .assert_header("content-type", "image/png")
        .assert_header("cache-control", "public, max-age=86400, immutable")
        .assert_header_missing("set-cookie");
    assert!(picture.bytes().starts_with(b"\x89PNG"));

    for address in [
        "20261225T233500Z.png",
        "20261225T234100Z.png",
        "20201225T234000Z.png",
        "20261225T234000Z",
        "20261325T234000Z.png",
        "20261225T234060Z.png",
        "20261225t234000z.png",
        "2026-12-25T23:40:00Z.png",
        "asked.png",
        "..png",
    ] {
        refused(&app.get(format!("/api/radar/{address}")).await);
    }
    assert_eq!(http.sent().len(), 13, "an address asked MET");
}

#[laravel::test(app = on)]
async fn an_old_picture_is_called_old_and_then_nothing_is_said(app: Application) {
    app.travel_to(time(NOW));
    let http = met(&["2340"]);
    app.get(LIST).await.assert_ok();
    settled(&app, &http, 13).await;
    drop(http);

    let http = down();
    for (at, state, pictures) in [
        // The picture is of 23:40.
        ("2026-12-26T00:00:00Z", "ok", 1),
        ("2026-12-26T00:01:30Z", "old", 1),
        ("2026-12-26T00:20:00Z", "old", 1),
        ("2026-12-26T00:21:30Z", "unavailable", 0),
    ] {
        app.travel_to(time(at));
        let answer = app.get(LIST).await.assert_ok().json();
        assert_eq!(
            (answer["state"].as_str(), times(&answer).len()),
            (Some(state), pictures),
            "{at}"
        );
        assert_eq!(
            answer.get("pictures").is_none() && answer.get("out").is_none(),
            state == "unavailable",
            "{at}"
        );
    }
    assert!(!http.sent().is_empty());
}

#[laravel::test(app = on)]
async fn met_is_left_alone_for_a_minute_after_a_failure(app: Application) {
    app.travel_to(time(NOW));
    let http = down();
    let answer = app.get(LIST).await;

    answer.assert_ok().assert_header("cache-control", "public, max-age=60");
    assert_eq!(answer.json()["state"], "unavailable");
    app.travel_to(time("2026-12-25T23:46:59Z"));
    let answer = app.get(LIST).await.assert_ok().json();
    assert_eq!(answer["next"], "2026-12-25T23:47:01.000Z");
    assert_eq!(http.sent().len(), 1);

    drop(http);
    let _http = met(&["2340"]);
    app.travel_to(time("2026-12-25T23:47:01Z"));
    assert_eq!(times(&app.get(LIST).await.json()), ["2340"]);
}

#[laravel::test(app = on)]
async fn a_file_that_cannot_be_read_does_not_stand_in_the_way_of_the_older_ones(app: Application) {
    app.travel_to(time(NOW));
    let broken = |request: &Request| match clock(request.url()) {
        "2340" => client::response()
            .status(206)
            .header("Content-Range", "bytes 0-20/21")
            .body("not a radar file, no!".to_owned())
            .into(),
        "2335" => file(request.url()),
        _ => 404.into(),
    };
    let http = client::fake().with("thredds.met.no/*", broken).prevent_stray_requests();

    // It is a failure like any other for a minute.
    assert_eq!(app.get(LIST).await.assert_ok().json()["state"], "unavailable");
    assert_eq!(asked(&http), ["2340"]);
    app.travel_to(time("2026-12-25T23:47:03Z"));
    let answer = app.get(LIST).await.assert_ok().json();
    assert_eq!(
        (answer["state"].as_str(), times(&answer)),
        (Some("ok"), vec!["2335".to_owned()])
    );
    assert_eq!(asked(&http)[..2], ["2340", "2335"]);
}

#[laravel::test(app = on)]
async fn a_new_file_that_is_late_is_no_failure_and_is_asked_for_again_soon(app: Application) {
    app.travel_to(time(NOW));
    let http = met(&["2335"]);

    let answer = app.get(LIST).await.assert_ok().json();
    assert_eq!(
        (answer["state"].as_str(), times(&answer)),
        (Some("ok"), vec!["2335".to_owned()])
    );
    let answer = settled(&app, &http, 13).await;
    assert_eq!(answer["next"], "2026-12-25T23:46:30.000Z");

    drop(http);
    let http = met(&["2340"]);
    app.travel_to(time("2026-12-25T23:46:30Z"));
    app.get(LIST).await.assert_ok();
    for _ in 0..100 {
        if times(&app.get(LIST).await.json()).len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // The other holes are left for ten minutes.
    assert_eq!(asked(&http), ["2340"]);
    assert_eq!(times(&app.get(LIST).await.json()), ["2335", "2340"]);
}

#[laravel::test(app = off)]
async fn switched_off_neither_route_is_there(app: Application) {
    let http = met(&["2340"]);
    refused(&app.get(LIST).await);
    refused(&app.get("/api/radar/20261225T234000Z.png").await);
    http.assert_nothing_sent();
}

#[laravel::test(app = with_nobody_who_asks)]
async fn without_a_name_for_who_asks_it_is_off(app: Application) {
    let http = met(&["2340"]);
    refused(&app.get(LIST).await);
    http.assert_nothing_sent();
}

#[laravel::test(app = on)]
async fn each_address_has_its_limits(app: Application) {
    app.travel_to(time(NOW));
    let _http = down();
    for _ in 0..60 {
        app.get(LIST).await.assert_ok();
    }
    app.get(LIST).await.assert_status(429);

    for _ in 0..300 {
        app.get("/api/radar/20261225T234000Z.png").await.assert_status(404);
    }
    app.get("/api/radar/20261225T234000Z.png").await.assert_status(429);
}
