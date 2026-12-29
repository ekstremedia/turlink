//! `GET /api/weather` (`docs/app-api.md`, "Weather"; the handler is `src/http/handlers/api/weather.rs`): what is
//! asked of MET, what is answered, what a cache may do with it, and what is refused.
//!
//! **No test reaches MET.** Every test that switches the weather on fakes the client with stray requests
//! refused, and behind the fake every connection goes to a dead local proxy, so that a test that forgets to
//! fake fails instead. The forecasts are made up, and the only real place is the fixture tile
//! (`tests/fixtures/tiles`, around Gjendesheim); the contact in the `User-Agent` cannot exist (`.invalid`).

#[path = "support/outside.rs"]
mod outside;

use std::path::{Path, PathBuf};

use app::support::ground;
use laravel::foundation::ApplicationBuilder;
use laravel::http::client::{self, FakeHandler, FakeResponse, HttpFake};
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::time::{SignedDuration, Timestamp};
use laravel::{cache, db};
use outside::time;
use serde_json::{Value, json};

/// Besseggen's cell, inside the fixture's tiles, asked for with more decimals than are used.
const PEAK: &str = "/api/weather?lat=61.50423&lon=8.73161";

/// A cell far outside the fixture's tiles: no height, and nothing near.
const NO_TILES: &str = "/api/weather?lat=59.91&lon=10.75";

/// The application's time in these tests.
const NOON: &str = "2026-03-10T12:00:00Z";

const MET: &str = "api.met.no/*";

fn configure() -> ApplicationBuilder {
    outside::configure([
        ("YR_ENABLED", "true"),
        ("YR_USER_AGENT", "turlink-tests/1.0 (tests@turlink.invalid)"),
    ])
}

fn on() -> Application {
    configure().create()
}

fn on_with_the_database_cache() -> Application {
    configure().with_envs([("CACHE_STORE", "database")]).create()
}

fn hours(count: i64) -> SignedDuration {
    SignedDuration::from_hours(count)
}

fn http_date(time: Timestamp) -> String {
    time.strftime("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

/// A forecast in MET's `complete` format from `from`, made up: an hour apart for 60 hours, then six hours apart
/// to ten days, with gusts and the next hour only while it is hourly, as MET has them.
fn document(from: Timestamp) -> Value {
    document_of(from, 60, 240)
}

/// The same with `hourly_for` steps an hour apart, and then one every six hours to `last` hours after `from`.
fn document_of(from: Timestamp, hourly_for: i64, last: i64) -> Value {
    let symbols = ["clearsky_day", "partlycloudy_day", "lightrain", "rain", "cloudy"];
    let step = |after: i64, hourly: bool| {
        let at = usize::try_from(after).expect("ahead");
        let mut details = json!({
            // MET sends tenths. Adding 3.4 and 0.3 would put 3.6999999999999997 on the wire five times.
            "air_temperature": (34 + after % 12) as f64 / 10.0,
            "wind_speed": 4.2,
            "wind_from_direction": 212.5,
        });
        let mut data = json!({
            "next_6_hours": {
                "summary": { "symbol_code": symbols[at / 6 % symbols.len()] },
                "details": {
                    "air_temperature_min": 1.9,
                    "air_temperature_max": 6.1,
                    "precipitation_amount": 1.4,
                    "probability_of_precipitation": 72.0,
                },
            },
        });
        if hourly {
            details["apparent_air_temperature"] = json!(-0.6);
            details["wind_speed_of_gust"] = json!(9.1);
            data["next_1_hours"] = json!({
                "summary": { "symbol_code": symbols[at % symbols.len()] },
                "details": { "precipitation_amount": 0.3, "probability_of_precipitation": 61.2 },
            });
        }
        data["instant"] = json!({ "details": details });

        json!({ "time": from + hours(after), "data": data })
    };
    let steps: Vec<Value> = (0..hourly_for)
        .map(|after| step(after, true))
        .chain((hourly_for..=last).step_by(6).map(|after| step(after, false)))
        .collect();

    json!({ "type": "Feature", "properties": { "meta": { "updated_at": from }, "timeseries": steps } })
}

/// A `200` from MET with a forecast from `from`, current for an hour.
fn sent(from: Timestamp) -> FakeResponse {
    sent_with(from, &document(from))
}

fn sent_with(from: Timestamp, document: &Value) -> FakeResponse {
    client::response()
        .header("expires", &http_date(from + hours(1)))
        .header("last-modified", &http_date(from))
        .body(document.to_string())
}

/// MET answering `response` to everything, at noon. Keep the handle: dropping it ends the fake.
fn met(app: &Application, response: impl Into<FakeHandler>) -> HttpFake {
    app.travel_to(time(NOON));

    client::fake().with(MET, response.into()).prevent_stray_requests()
}

/// What every answer of the route that is not a forecast has to have, and no answer has a cookie.
fn refused(answer: &TestResponse, status: u16) {
    answer
        .assert_status(status)
        .assert_header("cache-control", "private, no-store")
        .assert_header_missing("set-cookie")
        .assert_header_missing("etag");
}

fn keys(value: &Value) -> Vec<&str> {
    let mut keys: Vec<&str> = value
        .as_object()
        .expect("an object")
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    keys
}

#[laravel::test(app = on)]
async fn the_answer_is_for_the_cell_of_two_decimals_with_its_height_and_name(app: Application) {
    let http = met(&app, sent(time(NOON)));

    let answer = app.get(PEAK).await;

    // A shared cache keeps this, so nothing about the one who asked is on it, the throttle's count included.
    answer
        .assert_ok()
        .assert_header("cache-control", "public, max-age=3600")
        .assert_header_present("etag")
        .assert_header_missing("set-cookie")
        .assert_header_missing("x-ratelimit-limit")
        .assert_header_missing("x-ratelimit-remaining");
    let body = answer.json();

    // MET is asked about the cell, at the height our own terrain tiles give its corner of the grid.
    let terrain = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tiles/terrain-2026-12.pmtiles");
    let ground = ground::height_in(&terrain, 61.5, 8.73)
        .expect("the fixture reads")
        .expect("the cell is in the fixture");
    let height = ground.round() as i64;
    http.assert_sent_count(1);
    assert_eq!(
        http.sent()[0].url(),
        format!("https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=61.5000&lon=8.7300&altitude={height}")
    );
    assert_eq!(body["height"], json!(height));
    assert_eq!(body["place"], json!({ "name": "Besseggen", "name_en": "Besseggen" }));

    assert_eq!(body["updated"], "2026-03-10T12:00:00.000Z");
    assert_eq!(body["fetched"], "2026-03-10T12:00:00.000Z");
    assert_eq!(body["expires"], "2026-03-10T13:00:00.000Z");
    assert_eq!(body["stale"], false);
    assert_eq!(
        body["now"],
        json!({
            "time": "2026-03-10T12:00:00.000Z", "sym": "clearsky_day", "t": 3.4, "feels": -0.6, "rain": 0.3,
            "chance": 61, "wind": 4.2, "gust": 9.1, "dir": 213,
        })
    );
    // Every step after the current one to the end of 16 March in Oslo and the first from then on (59 hours and 17
    // six-hour steps), and nine days from today.
    let ahead = body["hours"].as_array().expect("hours");
    assert_eq!(ahead.len(), 76);
    assert_eq!(ahead[0]["time"], "2026-03-10T13:00:00.000Z");
    assert_eq!(ahead[58]["time"], "2026-03-12T23:00:00.000Z");
    assert_eq!(ahead[59]["span"], 6);
    assert_eq!(ahead[75]["time"], "2026-03-17T00:00:00.000Z");
    let days = body["days"].as_array().expect("days");
    assert_eq!(days.len(), 9);
    assert_eq!(
        keys(&days[0]),
        [
            "chance", "date", "gust", "partial", "rain", "sym", "tmax", "tmin", "wind"
        ]
    );
    assert_eq!(
        (&days[0]["date"], &days[0]["partial"]),
        (&json!("2026-03-10"), &json!(true))
    );
    assert_eq!(
        (&days[1]["date"], &days[1]["partial"]),
        (&json!("2026-03-11"), &json!(false))
    );
    assert_eq!(days[8]["date"], "2026-03-18");
    // Gusts end with the hours, and what MET leaves out is absent, never 0 or `null`.
    assert!(!keys(&days[8]).contains(&"gust"), "{}", days[8]);
    assert!(!answer.text().contains("null"), "{}", answer.text());

    assert_eq!(body["sun"]["state"], "rises_and_sets");
    assert_eq!(body["sun"]["date"], "2026-03-10");
    let (rise, set) = (body["sun"]["rise"].as_str(), body["sun"]["set"].as_str());
    assert!(rise.is_some_and(|rise| rise.starts_with("2026-03-10T05:")), "{rise:?}");
    assert!(set.is_some_and(|set| set.starts_with("2026-03-10T17:")), "{set:?}");

    assert_eq!(
        keys(&body),
        [
            "days", "expires", "fetched", "height", "hours", "icons", "now", "place", "stale", "sun", "updated"
        ]
    );
}

#[laravel::test(app = on)]
async fn every_symbol_has_an_icon_at_a_path_that_the_app_serves(app: Application) {
    // One symbol is in a late step alone: six hours from 18:00 UTC on 14 March, more than four days ahead and
    // not the middle of any day.
    let mut forecast = document(time(NOON));
    forecast["properties"]["timeseries"][67]["data"]["next_6_hours"]["summary"]["symbol_code"] = json!("fog");
    let _http = met(&app, sent_with(time(NOON), &forecast));

    let body = app.get(PEAK).await.json();

    let days = body["days"].as_array().expect("days");
    assert!(days.iter().all(|day| day["sym"] != "fog"), "{days:?}");
    let icons = body["icons"].as_object().expect("icons");
    assert_eq!(
        keys(&body["icons"]),
        ["clearsky_day", "cloudy", "fog", "lightrain", "partlycloudy_day", "rain"]
    );
    for (code, path) in icons {
        let path = path.as_str().expect("a path");
        assert!(path.starts_with(&format!("/vendor/yr/{code}.svg?id=")), "{path}");
        app.get(path)
            .await
            .assert_ok()
            .assert_header("content-type", "image/svg+xml")
            .assert_header("cache-control", "public, max-age=31536000, immutable")
            .assert_header_missing("set-cookie");
    }
}

/// The answer is cached for everyone, so the address a request came in on leaves no trace in it.
#[laravel::test(app = on)]
async fn the_answer_does_not_depend_on_the_host_that_was_asked(app: Application) {
    let _http = met(&app, sent(time(NOON)));

    let ours = app.get(PEAK).await;
    let other = app.get(PEAK).header("host", "elsewhere.invalid").await;

    assert_eq!(other.text(), ours.text());
    assert_eq!(other.header("etag"), ours.header("etag"));
    assert!(!other.text().contains("elsewhere"), "{}", other.text());
}

#[laravel::test(app = on)]
async fn what_the_browser_has_already_is_answered_with_an_empty_304(app: Application) {
    let http = met(&app, sent(time(NOON)));
    let first = app.get(PEAK).await;
    let etag = first.header("etag").expect("an ETag").to_owned();

    let again = app.get(PEAK).header("if-none-match", &etag).await;

    again
        .assert_status(304)
        .assert_header("etag", &etag)
        .assert_header("cache-control", "public, max-age=3600")
        .assert_header_missing("set-cookie")
        .assert_header_missing("x-ratelimit-limit")
        .assert_header_missing("x-ratelimit-remaining");
    assert!(again.bytes().is_empty());
    http.assert_sent_count(1);
}

/// Every request inside a cell is the same question, and one that has been answered is not asked of MET again.
#[laravel::test(app = on)]
async fn places_in_the_same_cell_share_one_request_to_met(app: Application) {
    let http = met(&app, sent(time(NOON)));

    let first = app.get(PEAK).await.text();
    let second = app.get("/api/weather?lat=61.4981&lon=8.7349").await.text();

    assert_eq!(first, second);
    http.assert_sent_count(1);
    app.get("/api/weather?lat=61.51&lon=8.73").await.assert_ok();
    http.assert_sent_count(2);
}

/// Production's cache is the `database` store: the forecast is asked for from a task of its own, which must be
/// able to reach it, and what it keeps is what the next request reads.
#[laravel::test(app = on_with_the_database_cache)]
async fn with_the_database_cache_a_second_request_sends_nothing_to_met(app: Application) {
    let http = met(&app, sent(time(NOON)));

    let first = app.get(PEAK).await;
    first.assert_ok();
    let second = app.get(PEAK).await;

    second.assert_ok();
    assert_eq!(second.text(), first.text());
    http.assert_sent_count(1);
    // The rows are in the database, under keys that name the cell and the version of the tiles.
    assert!(db::table("cache").count().await.expect("the cache table") >= 3);
    for (key, found) in [
        ("weather:terrain-2026-12:6150:873", true),
        ("weather:basemap-2026-12:6150:873", true),
        ("weather:terrain-2026-12:6150:874", false),
    ] {
        let kept: Option<Value> = cache::get(key).await.expect("the cache");
        assert_eq!(kept.is_some(), found, "{key}");
    }
}

#[laravel::test(app = on)]
async fn a_place_without_tiles_is_forecast_without_a_height_or_a_name(app: Application) {
    let http = met(&app, sent(time(NOON)));

    let answer = app.get(NO_TILES).await;

    answer.assert_ok();
    let body = answer.json();
    assert_eq!(
        http.sent()[0].url(),
        "https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=59.9100&lon=10.7500"
    );
    assert_eq!(
        keys(&body),
        [
            "days", "expires", "fetched", "hours", "icons", "now", "stale", "sun", "updated"
        ]
    );
    // That there is nothing there is an answer too, and is kept.
    for archive in ["terrain-2026-12", "basemap-2026-12"] {
        let kept: Option<Value> = cache::get(&format!("weather:{archive}:5991:1075"))
            .await
            .expect("the cache");
        assert_eq!(kept, Some(json!({ "Found": null })), "{archive}");
    }
}

#[laravel::test(app = on)]
async fn the_forecast_reads_from_the_hour_and_the_day_it_is_now(app: Application) {
    // A forecast from 22:00 in Oslo, read the next morning while it is still current to MET.
    let from = time("2026-03-10T21:00:00Z");
    let _http = met(
        &app,
        client::response()
            .header("expires", &http_date(from + hours(12)))
            .body(document(from).to_string()),
    );
    app.travel_to(from);
    app.get(NO_TILES).await.assert_ok();

    app.travel_to(time("2026-03-11T07:40:00Z"));
    let body = app.get(NO_TILES).await.json();

    assert_eq!(body["now"]["time"], "2026-03-11T07:00:00.000Z");
    assert_eq!(body["hours"][0]["time"], "2026-03-11T08:00:00.000Z");
    assert_eq!(body["days"][0]["date"], "2026-03-11");
    assert_eq!(body["sun"]["date"], "2026-03-11");
}

/// Seven days are Norway's: late in the evening today still counts as the first of them, and half an hour after
/// midnight there, when it is still the day before in UTC, they reach a day further.
#[laravel::test(app = on)]
async fn the_steps_reach_to_the_end_of_the_seventh_day_in_norway(app: Application) {
    let from = time("2026-03-10T00:00:00Z");
    let _http = met(
        &app,
        client::response()
            .header("expires", &http_date(from + hours(36)))
            .body(document(from).to_string()),
    );

    for (now, first, last) in [
        // 23:30 on 10 March: to 17 March, 00:00 in Oslo, and the step that follows it.
        (
            "2026-03-10T22:30:00Z",
            "2026-03-10T23:00:00.000Z",
            "2026-03-17T00:00:00.000Z",
        ),
        // 00:30 on 11 March.
        (
            "2026-03-10T23:30:00Z",
            "2026-03-11T00:00:00.000Z",
            "2026-03-18T00:00:00.000Z",
        ),
    ] {
        app.travel_to(time(now));

        let body = app.get(NO_TILES).await.json();

        let ahead = body["hours"].as_array().expect("hours");
        assert_eq!(ahead[0]["time"], first, "{now}");
        assert_eq!(ahead[ahead.len() - 1]["time"], last, "{now}");
        assert_eq!(ahead[ahead.len() - 2]["span"], 6, "{now}");
    }
}

/// The seventh day ends at its midnight also when the clocks have changed on the way there. The forecasts are
/// hourly all the way, so that an hour wrong would show.
#[laravel::test(app = on)]
async fn a_change_of_the_clocks_does_not_move_the_end_of_the_seventh_day(app: Application) {
    for (now, end, count) in [
        // Forward on 29 March: the seven days are an hour short.
        ("2026-03-25T12:00:00Z", "2026-03-31T22:00:00.000Z", 154),
        // Back on 25 October: an hour long.
        ("2026-10-21T12:00:00Z", "2026-10-27T23:00:00.000Z", 155),
    ] {
        cache::flush().await.expect("an empty cache");
        let http = client::fake()
            .with(MET, sent_with(time(now), &document_of(time(now), 216, 215)))
            .prevent_stray_requests();
        app.travel_to(time(now));

        let body = app.get(NO_TILES).await.json();

        let ahead = body["hours"].as_array().expect("hours");
        assert_eq!(ahead.len(), count, "{now}");
        assert_eq!(ahead[count - 1]["time"], end, "{now}");
        drop(http);
    }
}

/// A forecast that ends before the seventh day does is sent to its end, and nothing is made up after it.
#[laravel::test(app = on)]
async fn a_short_forecast_is_sent_to_its_last_step(app: Application) {
    let _http = met(&app, sent_with(time(NOON), &document_of(time(NOON), 60, 90)));

    let body = app.get(NO_TILES).await.json();

    let ahead = body["hours"].as_array().expect("hours");
    assert_eq!(ahead.len(), 65);
    assert_eq!(ahead[64]["time"], "2026-03-14T06:00:00.000Z");
}

/// Where the hours run out, the six hours say so.
#[laravel::test(app = on)]
async fn a_step_of_six_hours_says_how_long_it_is(app: Application) {
    let mut forecast = document(time(NOON));
    let steps = forecast["properties"]["timeseries"].as_array_mut().expect("steps");
    steps.truncate(2);
    steps[1]["data"].as_object_mut().expect("data").remove("next_1_hours");
    let _http = met(&app, client::response().body(forecast.to_string()));

    let body = app.get(NO_TILES).await.json();

    assert!(!keys(&body["now"]).contains(&"span"));
    assert_eq!(body["hours"][0]["span"], 6);
    assert_eq!(body["hours"][0]["rain"], 1.4);
}

#[laravel::test(app = on)]
async fn far_north_the_sun_may_not_set_or_not_rise(app: Application) {
    for (now, state) in [
        ("2026-06-21T12:00:00Z", "midnight_sun"),
        ("2026-12-21T12:00:00Z", "polar_night"),
    ] {
        let http = client::fake().with(MET, sent(time(now))).prevent_stray_requests();
        app.travel_to(time(now));

        let body = app.get("/api/weather?lat=69.65&lon=18.96").await.json();

        assert_eq!(body["sun"], json!({ "date": &now[..10], "state": state }), "{now}");
        drop(http);
    }
}

/// The copy that has expired is better than nothing while MET cannot be asked, for six hours.
#[laravel::test(app = on)]
async fn when_met_fails_the_last_forecast_is_used_for_six_hours_and_then_there_is_none(app: Application) {
    let http = met(&app, client::sequence().push(sent(time(NOON))).when_empty(500));
    app.get(NO_TILES).await.assert_ok();

    app.travel_to(time("2026-03-10T14:00:00Z"));
    let stale = app.get(NO_TILES).await;

    stale
        .assert_ok()
        .assert_header("cache-control", "public, max-age=60")
        .assert_header_present("etag")
        .assert_header_missing("set-cookie");
    let body = stale.json();
    assert_eq!(body["stale"], true);
    assert_eq!(body["fetched"], "2026-03-10T12:00:00.000Z");
    assert_eq!(body["expires"], "2026-03-10T13:00:00.000Z");
    http.assert_sent_count(2);

    app.travel_to(time("2026-03-10T19:00:01Z"));
    let gone = app.get(NO_TILES).await;

    refused(&gone, 503);
    assert_eq!(gone.json(), json!({ "message": "api.error.weather_unavailable" }));
}

#[laravel::test(app = on)]
async fn max_age_is_what_is_left_of_the_forecast(app: Application) {
    let _http = met(&app, sent(time(NOON)));
    app.get(NO_TILES)
        .await
        .assert_header("cache-control", "public, max-age=3600");

    app.travel_to(time("2026-03-10T12:45:30Z"));

    app.get(NO_TILES)
        .await
        .assert_header("cache-control", "public, max-age=870");
}

#[laravel::test(app = on)]
async fn every_way_met_fails_is_a_503(app: Application) {
    for (place, response) in [
        ("lat=60.00&lon=10.00", client::response().status(429).into()),
        ("lat=60.10&lon=10.00", client::response().status(403).into()),
        ("lat=60.20&lon=10.00", client::response().status(500).into()),
        ("lat=60.30&lon=10.00", client::response().body("not a forecast").into()),
        ("lat=60.40&lon=10.00", client::failed_connection()),
    ] {
        // A `429` and a `403` pause every place: each case starts with nothing remembered.
        cache::flush().await.expect("an empty cache");
        let http = client::fake().with(MET, response).prevent_stray_requests();

        let answer = app.get(format!("/api/weather?{place}")).await;

        refused(&answer, 503);
        assert_eq!(
            answer.json(),
            json!({ "message": "api.error.weather_unavailable" }),
            "{place}"
        );
        http.assert_sent_count(1);
    }
}

#[laravel::test(app = on)]
async fn a_place_that_is_not_one_is_refused_before_anything_is_asked(app: Application) {
    let http = met(&app, sent(time(NOON)));

    for (query, errors) in [
        (
            "",
            json!({ "lat": ["api.error.required"], "lon": ["api.error.required"] }),
        ),
        ("lat=60", json!({ "lon": ["api.error.required"] })),
        ("lat=&lon=10", json!({ "lat": ["api.error.required"] })),
        ("lat=north&lon=10", json!({ "lat": ["api.error.invalid"] })),
        (
            "lat=NaN&lon=inf",
            json!({ "lat": ["api.error.invalid"], "lon": ["api.error.invalid"] }),
        ),
        ("lat=90.01&lon=10", json!({ "lat": ["api.error.out_of_range"] })),
        ("lat=60&lon=-180.5", json!({ "lon": ["api.error.out_of_range"] })),
    ] {
        let answer = app.get(format!("/api/weather?{query}")).await;

        refused(&answer, 422);
        assert_eq!(answer.json()["errors"], errors, "{query}");
    }
    http.assert_sent_count(0);
}

/// The boxes `[west, south, east, north]` that the route answers, in hundredths of a degree, made from the
/// map's own coverage (`resources/js/map/coverage.ts`): the mainland's extent and the two island boxes, each
/// with 0.2 degrees around. A change there that the server does not follow turns the two tests below red.
fn boxes_of_the_map() -> Vec<[i32; 4]> {
    let source = include_str!("../resources/js/map/coverage.ts");
    let rows = |name: &str| -> Vec<Vec<f64>> {
        let (_, after) = source.split_once(&format!("const {name}")).expect("the constant");
        let (_, body) = after.split_once("= [").expect("its list");
        let (body, _) = body.split_once("\n];").expect("the end of the list");
        body.lines()
            .filter_map(|line| line.trim().strip_prefix('[')?.split_once(']'))
            .map(|(row, _)| row.split(',').map(|n| n.trim().parse().expect("a number")).collect())
            .collect()
    };
    let around = |[west, south, east, north]: [f64; 4]| {
        [west - 0.2, south - 0.2, east + 0.2, north + 0.2].map(|degrees| (degrees * 100.0).round() as i32)
    };
    let mainland = rows("MAINLAND").iter().fold(
        [f64::MAX, f64::MAX, f64::MIN, f64::MIN],
        |[west, south, east, north], corner| {
            [
                west.min(corner[0]),
                south.min(corner[1]),
                east.max(corner[0]),
                north.max(corner[1]),
            ]
        },
    );
    let mut boxes = vec![around(mainland)];
    boxes.extend(
        rows("ISLANDS")
            .iter()
            .map(|row| around([row[0], row[1], row[2], row[3]])),
    );
    assert_eq!(boxes.len(), 3, "the mainland and two island boxes");

    boxes
}

fn address(lat: i32, lon: i32) -> String {
    format!(
        "/api/weather?lat={}&lon={}",
        f64::from(lat) / 100.0,
        f64::from(lon) / 100.0
    )
}

/// An open route lets a stranger spend our quota at MET, so only Norway is answered.
#[laravel::test(app = on)]
async fn only_norway_is_answered_and_the_rest_of_the_world_touches_nothing(app: Application) {
    let http = met(&app, sent(time(NOON)));
    // Just past each side of each box, and far away.
    let mut outside = vec![(4042, -370), (-9000, 18000), (0, 0)];
    for [west, south, east, north] in boxes_of_the_map() {
        let (lat, lon) = ((south + north) / 2, (west + east) / 2);
        outside.extend([(south - 1, lon), (north + 1, lon), (lat, west - 1), (lat, east + 1)]);
    }

    for (lat, lon) in outside {
        let answer = app.get(address(lat, lon)).await;

        refused(&answer, 422);
        assert_eq!(
            answer.json()["errors"],
            json!({ "lat": ["api.error.out_of_range"], "lon": ["api.error.out_of_range"] }),
            "{lat}, {lon}"
        );
    }
    http.assert_sent_count(0);
    // Neither the tiles nor what is kept about them was looked at.
    let lat = (boxes_of_the_map()[0][1] - 1).to_string();
    let key = format!("weather:terrain-2026-12:{lat}:1780");
    let kept: Option<Value> = cache::get(&key).await.expect("the cache");
    assert_eq!(kept, None, "{key}");
}

#[laravel::test(app = on)]
async fn the_edges_of_the_boxes_are_in_norway(app: Application) {
    app.travel_to(time(NOON));

    for [west, south, east, north] in boxes_of_the_map() {
        for (lat, lon) in [(south, west), (north, east)] {
            // The package sends five requests a second at most, and the clock stands still.
            cache::flush().await.expect("an empty cache");
            let http = client::fake().with(MET, sent(time(NOON))).prevent_stray_requests();

            app.get(address(lat, lon)).await.assert_ok();

            http.assert_sent_count(1);
        }
    }
}

/// A directory of its own for a test that needs tiles that are not the fixture's.
fn scratch(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!("turlink-weather-{label}-{}", std::process::id()))
}

/// Writes `content` as each of `names` in the scratch directory `label`, and gives an app that reads it.
fn on_with_tiles(label: &str, names: &[&str]) -> Application {
    let directory = scratch(label);
    std::fs::create_dir_all(&directory).expect("a scratch directory");
    for name in names {
        std::fs::write(directory.join(name), b"this is not a map").expect("a file");
    }

    configure()
        .with_env("TILES_PATH", directory.to_str().expect("a path in UTF-8"))
        .create()
}

fn on_without_tiles() -> Application {
    on_with_tiles("none", &[])
}

fn on_with_broken_tiles() -> Application {
    on_with_tiles("broken", &["terrain-2026-12.pmtiles", "basemap-2026-12.pmtiles"])
}

fn on_with_a_broken_basemap() -> Application {
    let app = on_with_tiles("basemap", &["basemap-2026-12.pmtiles"]);
    copy_fixture("terrain-2026-12.pmtiles", "basemap");

    app
}

fn copy_fixture(name: &str, label: &str) {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/tiles")
        .join(name);
    std::fs::copy(fixture, scratch(label).join(name)).expect("the fixture is copied");
}

/// Nothing was kept as if it had been read.
async fn nothing_kept(layers: &[&str]) {
    for layer in layers {
        let key = format!("weather:{layer}-2026-12:6150:873");
        let kept: Option<Value> = cache::get(&key).await.expect("the cache");
        assert_eq!(kept, None, "{key}");
    }
}

/// A machine with no tiles at all has read nothing, which is not the same as finding nothing: the answer is
/// soon asked for again.
#[laravel::test(app = on_without_tiles)]
async fn without_tiles_the_answer_is_kept_for_a_minute_only(app: Application) {
    let http = met(&app, sent(time(NOON)));

    let answer = app.get(PEAK).await;

    answer.assert_ok().assert_header("cache-control", "public, max-age=60");
    assert!(!keys(&answer.json()).contains(&"height"));
    assert!(!keys(&answer.json()).contains(&"place"));
    nothing_kept(&["terrain", "basemap"]).await;
    app.get(PEAK).await.assert_header("cache-control", "public, max-age=60");
    http.assert_sent_count(1);
}

/// A height that could not be read is left alone for an hour, longer than a forecast is normally current, so
/// that MET is not asked a second time about a cell only because the height turned up. A name costs MET nothing
/// and is read again at once.
#[laravel::test(app = on_with_broken_tiles)]
async fn a_tile_that_cannot_be_read_is_not_nothing_there(app: Application) {
    let http = met(&app, sent(time(NOON)));

    let first = app.get(PEAK).await;

    first.assert_ok().assert_header("cache-control", "public, max-age=60");
    assert!(!keys(&first.json()).contains(&"height"));
    assert!(!keys(&first.json()).contains(&"place"));
    nothing_kept(&["basemap"]).await;

    copy_fixture("terrain-2026-12.pmtiles", "broken");
    copy_fixture("basemap-2026-12.pmtiles", "broken");
    app.travel_to(time("2026-03-10T12:59:00Z"));
    let held = app.get(PEAK).await;

    held.assert_ok().assert_header("cache-control", "public, max-age=60");
    assert_eq!(held.json()["place"]["name"], "Besseggen");
    assert!(!keys(&held.json()).contains(&"height"));
    http.assert_sent_count(1);

    // An hour on the forecast has expired anyway, so the height costs no extra request.
    let http = met(&app, sent(time("2026-03-10T13:00:01Z")));
    app.travel_to(time("2026-03-10T13:00:01Z"));
    let read = app.get(PEAK).await;

    read.assert_ok().assert_header("cache-control", "public, max-age=3600");
    assert!(keys(&read.json()).contains(&"height"));
    http.assert_sent_count(1);
    std::fs::remove_dir_all(scratch("broken")).expect("clean up");
}

#[laravel::test(app = on_with_a_broken_basemap)]
async fn a_name_that_cannot_be_read_keeps_the_answer_short_too(app: Application) {
    let _http = met(&app, sent(time(NOON)));

    let answer = app.get(PEAK).await;

    answer.assert_ok().assert_header("cache-control", "public, max-age=60");
    assert!(keys(&answer.json()).contains(&"height"));
    assert!(!keys(&answer.json()).contains(&"place"));
    nothing_kept(&["basemap"]).await;
    // Never longer than the forecast is current.
    app.travel_to(time("2026-03-10T12:59:40Z"));
    app.get(PEAK).await.assert_header("cache-control", "public, max-age=20");
    std::fs::remove_dir_all(scratch("basemap")).expect("clean up");
}

#[laravel::test(app = on)]
async fn an_address_may_ask_60_times_a_minute(app: Application) {
    let http = met(&app, sent(time(NOON)));

    for _ in 0..60 {
        app.get(NO_TILES).await.assert_ok();
    }
    let refusal = app.get(NO_TILES).await;

    refused(&refusal, 429);
    refusal.assert_header_present("retry-after");
    assert_eq!(refusal.json(), json!({ "message": "account.error.throttled" }));
    http.assert_sent_count(1);
}

/// Off is what an application is until it says otherwise: no `YR_ENABLED`, no `YR_USER_AGENT`, and it starts.
#[laravel::test]
async fn while_the_weather_is_off_there_is_no_such_route_and_nothing_is_sent(app: Application) {
    let http = client::fake().prevent_stray_requests();

    for path in [PEAK, "/api/weather", "/api/weather?lat=north"] {
        refused(&app.get(path).await, 404);
    }
    http.assert_sent_count(0);
}

#[laravel::test]
async fn the_weather_does_not_start_without_saying_who_asks() {
    let refusal = app::testing::configure()
        .with_envs([("YR_ENABLED", "true")])
        .create()
        .boot()
        .await
        .expect_err("booting should fail");

    assert!(refusal.to_string().contains("YR_USER_AGENT"), "{refusal}");
}

/// The answer's size before compression, for a full forecast with a height and a name, asked for at noon: the
/// current hour, 76 steps more and nine days. The steps reach the end of the seventh day, so that each of those days
/// has something to draw. It is what was measured (11 498 bytes) plus about 0.5 %, so a bigger number is a decision,
/// with its reason here.
#[laravel::test(app = on)]
async fn the_answer_stays_small(app: Application) {
    let _http = met(&app, sent(time(NOON)));

    let size = app.get(PEAK).await.bytes().len();

    assert!(size <= 11_555, "{size} bytes");
}
