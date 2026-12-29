//! `GET /api/warnings`, its shapes and its texts (`docs/app-api.md`, "Warnings"; `src/support/warnings/`): what
//! is asked of NVE and MET, what is answered, what a cache may do with it, and what a failing source says.
//!
//! **No test reaches NVE or MET.** Every test that switches the warnings on fakes the client with stray requests
//! refused, and behind the fake every connection goes to a dead local proxy, so that a test that forgets to
//! fake fails instead. The fixtures (`tests/fixtures/warnings/`) are NVE's public answers of 24 December 2026,
//! cut down to three regions with thinned outlines and short lists of municipalities, and `met-*.json` MET's of
//! the next day: one warning over land, one for boats, and MET's example of forest fire danger, thinned and given
//! days of these tests.

#[path = "support/outside.rs"]
mod outside;

use laravel::foundation::ApplicationBuilder;
use laravel::http::client::{self, FakeHandler, HttpFake};
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::time::SignedDuration;
use laravel::{cache, task};
use outside::time;
use serde_json::{Value, json};

const LIST: &str = "/api/warnings";
const TEXTS_NB: &str = "/api/warnings/texts/avalanche/nb";
const TEXTS_EN: &str = "/api/warnings/texts/avalanche/en";

/// The application's time in these tests: the day the fixtures were read.
const NOON: &str = "2026-12-24T12:00:00Z";

const API: &str = "https://api01.nve.no/hydrology/forecast/avalanche/v6.3.2/api";

const NB: &str = include_str!("fixtures/warnings/forecast-nb.json");
const EN: &str = include_str!("fixtures/warnings/forecast-en.json");
const REGIONS: &str = include_str!("fixtures/warnings/regions.json");

fn configure() -> ApplicationBuilder {
    outside::configure([("WARNINGS_ENABLED", "true")])
}

fn on() -> Application {
    configure().create()
}

fn on_with_the_database_cache() -> Application {
    configure().with_env("CACHE_STORE", "database").create()
}

fn parsed(text: &str) -> Value {
    serde_json::from_str(text).expect("JSON")
}

fn body(text: impl Into<String>) -> FakeHandler {
    client::response().body(text.into()).into()
}

/// NVE answering these. Keep the handle: dropping it ends the fake.
fn answering(nb: impl Into<FakeHandler>, en: impl Into<FakeHandler>, regions: impl Into<FakeHandler>) -> HttpFake {
    client::fake()
        .with("api01.nve.no/*/Warning/All/1/*", nb.into())
        .with("api01.nve.no/*/Warning/All/2/*", en.into())
        .with("api01.nve.no/*/Region", regions.into())
        // Nothing is warned of flood or landslide in these: `tests/warning_areas.rs` has those.
        .with("api01.nve.no/hydrology/forecast/flood/*", body("[]"))
        .with("api01.nve.no/hydrology/forecast/landslide/*", body("[]"))
        .prevent_stray_requests()
}

/// NVE as the fixtures have it, at noon.
fn nve(app: &Application) -> HttpFake {
    app.travel_to(time(NOON));

    answering(body(NB), body(EN), body(REGIONS))
}

/// NVE answering every request with a server error.
fn down() -> HttpFake {
    client::fake().with("api01.nve.no/*", 500).prevent_stray_requests()
}

/// What was asked of the avalanche forecast: every request of the list asks the other sources too.
fn urls(http: &HttpFake) -> Vec<String> {
    let mut urls: Vec<String> = http
        .sent()
        .iter()
        .map(|request| request.url().to_owned())
        .filter(|url| url.starts_with(API))
        .collect();
    urls.sort();

    urls
}

fn assert_asked(http: &HttpFake, times: usize) {
    assert_eq!(urls(http).len(), times, "{:?}", urls(http));
}

/// What every refusal has to have, and no answer has a cookie.
fn refused(answer: &TestResponse, status: u16) {
    answer
        .assert_status(status)
        .assert_header("cache-control", "private, no-store")
        .assert_header_missing("set-cookie")
        .assert_header_missing("etag");
}

/// What a shared cache may keep: nothing about the one who asked is on it, the throttle's count included.
fn shared(answer: &TestResponse, cache_control: &str) {
    answer
        .assert_ok()
        .assert_header("cache-control", cache_control)
        .assert_header_present("etag")
        .assert_header_missing("set-cookie")
        .assert_header_missing("x-ratelimit-limit")
        .assert_header_missing("x-ratelimit-remaining");
}

async fn shapes_address(app: &Application) -> String {
    let list = app.get(LIST).await.json();
    let hash = list["sources"]["avalanche"]["shapes"].as_str().expect("a hash");

    format!("/api/warnings/shapes/{hash}")
}

fn dates(list: &Value) -> Vec<&str> {
    list["avalanche"]
        .as_array()
        .expect("days")
        .iter()
        .map(|day| day["date"].as_str().expect("a date"))
        .collect()
}

#[laravel::test(app = on)]
async fn the_list_has_each_days_levels_by_region_and_names_no_place(app: Application) {
    let http = nve(&app);

    let answer = app.get(LIST).await;

    shared(&answer, "public, max-age=300");
    let list = answer.json();
    let hash = list["sources"]["avalanche"]["shapes"].as_str().expect("a hash");
    assert_eq!(hash.len(), 16, "{hash}");
    let day = |date: &str, before: &str, levels: Value| {
        json!({
            "date": date,
            "from": format!("{before}T23:00:00.000Z"),
            "to": format!("{date}T22:59:59.000Z"),
            "levels": levels,
        })
    };
    assert_eq!(
        list,
        json!({
            "sources": {
                "avalanche": { "state": "ok", "fetched": "2026-12-24T12:00:00.000Z", "shapes": hash },
                "flood": { "state": "ok", "fetched": "2026-12-24T12:00:00.000Z" },
                "landslide": { "state": "ok", "fetched": "2026-12-24T12:00:00.000Z" },
            },
            "flood": [],
            "landslide": [],
            "avalanche": [
                day("2026-12-24", "2026-12-23", json!({ "3001": 0, "3003": 3, "3028": 2 })),
                day("2026-12-25", "2026-12-24", json!({ "3001": 0, "3003": 2, "3028": 2 })),
                day("2026-12-26", "2026-12-25", json!({ "3001": 0, "3003": 2, "3028": 2 })),
            ],
        })
    );
    // The whole country, and nothing that says where anyone looks.
    assert_eq!(
        urls(&http),
        [
            format!("{API}/Region"),
            format!("{API}/Warning/All/1/2026-12-24/2026-12-26"),
        ]
    );
}

#[laravel::test(app = on)]
async fn the_shapes_are_geojson_with_longitude_first_and_four_decimals(app: Application) {
    let _http = nve(&app);
    let address = shapes_address(&app).await;

    let answer = app.get(&address).await;

    shared(&answer, "public, max-age=31536000, immutable");
    answer.assert_header("content-type", "application/json");
    let shapes = answer.json();
    assert_eq!(shapes["type"], "FeatureCollection");
    let features = shapes["features"].as_array().expect("features");
    let regions = parsed(REGIONS);
    let regions = regions.as_array().expect("regions");
    assert_eq!(features.len(), regions.len());
    for (feature, region) in features.iter().zip(regions) {
        assert_eq!(feature["type"], "Feature");
        assert_eq!(feature["id"], region["Id"]);
        assert_eq!(
            feature["properties"],
            json!({ "name": region["Name"], "type": region["TypeName"] })
        );
        assert_eq!(feature["geometry"]["type"], "MultiPolygon");
        let ring = feature["geometry"]["coordinates"][0][0].as_array().expect("a ring");
        assert_eq!(ring.first(), ring.last(), "a closed ring");

        // NVE writes "lat,lon".
        let sent = region["Polygon"][0].as_str().expect("a ring");
        let (lat, lon) = sent
            .split(' ')
            .next()
            .expect("a point")
            .split_once(',')
            .expect("two numbers");
        let rounded = |text: &str| {
            format!("{:.4}", text.parse::<f64>().expect("a number"))
                .parse::<f64>()
                .expect("a number")
        };
        assert_eq!(ring[0], json!([rounded(lon), rounded(lat)]), "{}", region["Name"]);
    }
}

/// A region's `Polygon` may hold several rings, each its own area, and NVE's ring need not be closed. The hash
/// does not depend on the order NVE lists the regions in.
#[laravel::test(app = on)]
async fn every_ring_is_an_area_and_the_hash_is_of_the_shapes_alone(app: Application) {
    app.travel_to(time(NOON));
    let region = |id: u32, rings: &[&str]| json!({ "Id": id, "Name": "Region", "TypeName": "A", "Polygon": rings });
    let one = region(3001, &["60.1,10.1 60.2,10.1 60.2,10.2"]);
    let two = region(3002, &["61.1,11.1 61.2,11.1 61.2,11.2 61.1,11.1", "62,12 63,12 63,13"]);

    let http = answering(body(NB), body(EN), body(json!([two, one]).to_string()));
    let address = shapes_address(&app).await;
    let shapes = app.get(&address).await.json();
    assert_eq!(
        shapes["features"][0]["geometry"]["coordinates"],
        json!([[[[10.1, 60.1], [10.1, 60.2], [10.2, 60.2], [10.1, 60.1]]]])
    );
    assert_eq!(
        shapes["features"][1]["geometry"]["coordinates"]
            .as_array()
            .expect("areas")
            .len(),
        2
    );
    drop(http);

    cache::flush().await.expect("an empty cache");
    let _http = answering(body(NB), body(EN), body(json!([one, two]).to_string()));
    assert_eq!(shapes_address(&app).await, address);
}

/// Every key and value NVE sent is in the answer. Only the times are written again, with their zone.
fn assert_whole(sent: &Value, answered: &Value, key: &str) {
    const TIMES: [&str; 7] = [
        "ValidFrom",
        "ValidTo",
        "NextWarningTime",
        "PublishTime",
        "DangerIncreaseTime",
        "DangerDecreaseTime",
        "LastSavedTime",
    ];
    match (sent, answered) {
        (Value::Object(sent), Value::Object(answered)) => {
            assert_eq!(
                sent.keys().collect::<Vec<_>>(),
                answered.keys().collect::<Vec<_>>(),
                "{key}"
            );
            for (key, value) in sent {
                assert_whole(value, &answered[key], key);
            }
        }
        (Value::Array(sent), Value::Array(answered)) => {
            assert_eq!(sent.len(), answered.len(), "{key}");
            for (sent, answered) in sent.iter().zip(answered) {
                assert_whole(sent, answered, key);
            }
        }
        (Value::String(sent), Value::String(answered)) if TIMES.contains(&key) => {
            // December in Norway is an hour ahead of UTC.
            let moment = time(&format!("{sent}+01:00"));
            assert_eq!(
                answered,
                &moment.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
                "{key}"
            );
        }
        _ => assert_eq!(sent, answered, "{key}"),
    }
}

#[laravel::test(app = on)]
async fn the_texts_hold_every_field_nve_sent_in_both_languages(app: Application) {
    let http = nve(&app);

    for (address, sent) in [(TEXTS_NB, NB), (TEXTS_EN, EN)] {
        let answer = app.get(address).await;

        shared(&answer, "public, max-age=300");
        let texts = answer.json();
        assert_eq!(texts["state"], "ok");
        assert_eq!(texts["fetched"], "2026-12-24T12:00:00.000Z");
        assert_whole(&parsed(sent), &texts["warnings"], address);
    }

    // The times said outright, so that the comparison above cannot agree with a mistake of its own.
    let texts = app.get(TEXTS_NB).await.json();
    let warning = &texts["warnings"][3];
    assert_eq!(warning["RegionId"], 3003);
    assert_eq!(warning["ValidFrom"], "2026-12-23T23:00:00.000Z");
    assert_eq!(warning["ValidTo"], "2026-12-24T22:59:59.000Z");
    assert_eq!(warning["PublishTime"], "2026-12-23T14:36:34.120Z");
    assert_eq!(warning["MountainWeather"]["LastSavedTime"], "2026-12-23T14:36:34.213Z");
    assert!(
        warning["AvalancheAdvices"][0]["ImageUrl"]
            .as_str()
            .is_some_and(|url| url.starts_with("https://api01.nve.no/"))
    );
    assert_eq!(
        urls(&http),
        [
            format!("{API}/Warning/All/1/2026-12-24/2026-12-26"),
            format!("{API}/Warning/All/2/2026-12-24/2026-12-26"),
        ]
    );
}

#[laravel::test(app = on)]
async fn what_the_browser_has_already_is_answered_with_an_empty_304(app: Application) {
    let _http = nve(&app);
    let shapes = shapes_address(&app).await;

    for address in [LIST, TEXTS_NB, shapes.as_str()] {
        let first = app.get(address).await;
        let etag = first.header("etag").expect("an ETag").to_owned();

        let again = app.get(address).header("if-none-match", &etag).await;

        again
            .assert_status(304)
            .assert_header("etag", &etag)
            .assert_header_missing("set-cookie")
            .assert_header_missing("x-ratelimit-limit")
            .assert_header_missing("x-ratelimit-remaining");
        assert!(again.bytes().is_empty(), "{address}");
    }
}

#[laravel::test(app = on)]
async fn an_unknown_hash_source_or_language_is_a_404(app: Application) {
    let http = nve(&app);

    for address in [
        "/api/warnings/texts/avalanche/nn",
        "/api/warnings/texts/avalanche/NB",
        "/api/warnings/texts/avalanche/1",
        "/api/warnings/texts/flood/nn",
        "/api/warnings/texts/met/en",
    ] {
        refused(&app.get(address).await, 404);
    }
    http.assert_nothing_sent();

    refused(&app.get("/api/warnings/shapes/0123456789abcdef").await, 404);
    refused(&app.get("/api/warnings/shapes/regions").await, 404);
}

/// Production's cache is the `database` store. The first callers all wait for the one that asks.
#[laravel::test(app = on_with_the_database_cache)]
async fn callers_at_the_same_time_share_one_request_to_nve(app: Application) {
    let http = nve(&app);

    let (first, second, third, fourth) = task::join!(app.get(LIST), app.get(LIST), app.get(LIST), app.get(LIST));

    for answer in [&first, &second, &third, &fourth] {
        answer.assert_ok();
        assert_eq!(answer.json()["sources"]["avalanche"]["state"], "ok");
        assert_eq!(answer.text(), first.text());
    }
    assert_asked(&http, 2);
    // The Norwegian texts are what the list was made from: nothing more is asked.
    app.get(TEXTS_NB).await.assert_ok();
    let shapes = shapes_address(&app).await;
    app.get(&shapes).await.assert_ok();
    assert_asked(&http, 2);
}

#[laravel::test(app = on)]
async fn the_forecast_is_asked_again_after_15_minutes_and_the_regions_after_a_day(app: Application) {
    let http = nve(&app);
    app.get(LIST).await.assert_ok();

    app.travel_to(time("2026-12-24T12:14:59Z"));
    app.get(LIST).await.assert_ok();
    assert_asked(&http, 2);

    app.travel_to(time("2026-12-24T12:15:00Z"));
    let answer = app.get(LIST).await;

    assert_eq!(
        answer.json()["sources"]["avalanche"]["fetched"],
        "2026-12-24T12:15:00.000Z"
    );
    assert_asked(&http, 3);

    app.travel_to(time("2026-12-25T12:00:00Z"));
    app.get(LIST).await.assert_ok();
    assert_asked(&http, 5);
}

#[laravel::test(app = on)]
async fn while_another_request_asks_the_copy_is_answered_as_old(app: Application) {
    let http = nve(&app);
    app.get(LIST).await.assert_ok();
    app.travel_to(time("2026-12-24T12:16:00Z"));
    let lock = cache::lock("warnings:avalanche:1:lock", SignedDuration::from_secs(30)).expect("a lock");
    assert!(lock.acquire().await.expect("the cache"));

    let answer = app.get(LIST).await;

    shared(&answer, "public, max-age=60");
    assert_eq!(answer.json()["sources"]["avalanche"]["state"], "old");
    assert_eq!(dates(&answer.json()).len(), 3);
    assert_asked(&http, 2);
    lock.release().await.expect("the cache");
}

#[laravel::test(app = on)]
async fn when_nve_fails_the_copy_is_old_and_nve_is_left_alone_for_a_minute(app: Application) {
    let http = nve(&app);
    let first = app.get(LIST).await.json();
    app.get(TEXTS_NB).await.assert_ok();
    drop(http);
    let http = down();
    app.travel_to(time("2026-12-24T12:16:00Z"));

    let old = app.get(LIST).await;

    shared(&old, "public, max-age=60");
    let body = old.json();
    assert_eq!(body["sources"]["avalanche"]["state"], "old");
    assert_eq!(body["sources"]["avalanche"]["fetched"], "2026-12-24T12:00:00.000Z");
    assert_eq!(body["avalanche"], first["avalanche"]);
    assert_asked(&http, 1);

    let texts = app.get(TEXTS_NB).await;
    shared(&texts, "public, max-age=60");
    assert_eq!(texts.json()["state"], "old");
    assert_eq!(texts.json()["warnings"].as_array().expect("warnings").len(), 9);
    app.travel_to(time("2026-12-24T12:16:59Z"));
    app.get(LIST).await.assert_ok();
    assert_asked(&http, 1);

    app.travel_to(time("2026-12-24T12:17:00Z"));
    app.get(LIST).await.assert_ok();
    assert_asked(&http, 2);
}

#[laravel::test(app = on)]
async fn when_every_warning_of_the_copy_has_run_out_the_source_is_unavailable(app: Application) {
    let http = nve(&app);
    app.get(LIST).await.assert_ok();
    drop(http);
    let _http = down();

    // The last second of the third day in Norway, and the one after.
    app.travel_to(time("2026-12-26T22:59:59Z"));
    let last = app.get(LIST).await.json();
    assert_eq!(last["sources"]["avalanche"]["state"], "old");
    assert_eq!(dates(&last), ["2026-12-26"]);

    app.travel_to(time("2026-12-26T23:01:00Z"));
    let gone = app.get(LIST).await;

    shared(&gone, "public, max-age=60");
    let gone = gone.json();
    assert_eq!(gone["sources"]["avalanche"]["state"], "unavailable");
    assert_eq!(gone["sources"]["avalanche"].get("fetched"), None);
    assert_eq!(gone.get("avalanche"), None);
    assert_eq!(app.get(TEXTS_NB).await.json(), json!({ "state": "unavailable" }));
}

#[laravel::test(app = on)]
async fn every_way_the_forecast_fails_without_a_copy_is_unavailable_and_never_no_warnings(app: Application) {
    let warning = parsed(NB)[0].clone();
    let without = |field: &str| {
        let mut warning = warning.clone();
        warning.as_object_mut().expect("an object").remove(field);
        body(json!([warning]).to_string())
    };
    let with = |field: &str, value: Value| {
        let mut warning = warning.clone();
        warning[field] = value;
        body(json!([warning]).to_string())
    };
    app.travel_to(time(NOON));

    for (case, forecast) in [
        ("a server error", 500.into()),
        ("an address taken away", 404.into()),
        ("no connection", client::failed_connection()),
        ("not JSON", body("<html>")),
        ("not a list", body("{}")),
        ("no region", without("RegionId")),
        ("no level", without("DangerLevel")),
        ("a level there is not", with("DangerLevel", json!("6"))),
        ("no start", without("ValidFrom")),
        ("no end", with("ValidTo", Value::Null)),
        ("an end that is no time", with("ValidTo", json!("tomorrow"))),
    ] {
        cache::flush().await.expect("an empty cache");
        let _http = answering(forecast, 500, body(REGIONS));

        let list = app.get(LIST).await;

        list.assert_ok().assert_header("cache-control", "public, max-age=60");
        let list = list.json();
        assert_eq!(list["sources"]["avalanche"]["state"], "unavailable", "{case}");
        assert_eq!(list.get("avalanche"), None, "{case}");
        assert_eq!(
            app.get(TEXTS_NB).await.json(),
            json!({ "state": "unavailable" }),
            "{case}"
        );
    }
}

/// NVE sends every region all year, at level 0 out of season: a forecast with nothing that holds is not NVE
/// saying that nothing is warned.
#[laravel::test(app = on)]
async fn a_forecast_with_no_warning_that_holds_is_never_read_as_nothing_warned(app: Application) {
    // The fixtures' days ten days earlier: all run out.
    let run_out = NB.replace("2026-12-2", "2026-12-1");

    for (case, forecast) in [("empty", "[]"), ("only run-out days", run_out.as_str())] {
        cache::flush().await.expect("an empty cache");
        app.travel_to(time(NOON));
        let http = answering(body(forecast), body(forecast), body(REGIONS));

        let list = app.get(LIST).await;

        list.assert_ok().assert_header("cache-control", "public, max-age=60");
        let list = list.json();
        assert_eq!(list["sources"]["avalanche"]["state"], "unavailable", "{case}");
        assert_eq!(list.get("avalanche"), None, "{case}");
        for address in [TEXTS_NB, TEXTS_EN] {
            let texts = app.get(address).await.json();
            assert_eq!(texts, json!({ "state": "unavailable" }), "{case}");
        }
        drop(http);

        // With a good copy, that one is answered.
        cache::flush().await.expect("an empty cache");
        let http = nve(&app);
        let good = app.get(LIST).await.json();
        drop(http);
        let http = answering(body(forecast), body(forecast), body(REGIONS));
        app.travel_to(time("2026-12-24T12:16:00Z"));

        let list = app.get(LIST).await.json();

        assert_eq!(list["sources"]["avalanche"]["state"], "old", "{case}");
        assert_eq!(list["sources"]["avalanche"]["fetched"], "2026-12-24T12:00:00.000Z");
        assert_eq!(list["avalanche"], good["avalanche"], "{case}");
        let texts = app.get(TEXTS_NB).await.json();
        assert_eq!(texts["state"], "old", "{case}");
        assert_eq!(texts["warnings"].as_array().expect("warnings").len(), 9);
        // Left alone for a minute, as after any failure.
        assert_asked(&http, 1);
    }
}

/// A copy that is current by its age says nothing once its last warning has run out.
#[laravel::test(app = on)]
async fn a_young_copy_with_nothing_left_in_it_is_not_answered(app: Application) {
    let today: Vec<Value> = parsed(NB)
        .as_array()
        .expect("warnings")
        .iter()
        .filter(|warning| {
            warning["ValidFrom"]
                .as_str()
                .is_some_and(|from| from.starts_with("2026-12-24"))
        })
        .cloned()
        .collect();
    let today = json!(today).to_string();
    app.travel_to(time("2026-12-24T22:50:00Z"));
    let http = answering(body(today.as_str()), 500, body(REGIONS));
    assert_eq!(dates(&app.get(LIST).await.json()), ["2026-12-24"]);

    app.travel_to(time("2026-12-24T23:00:00Z"));
    let list = app.get(LIST).await.json();

    assert_eq!(list["sources"]["avalanche"]["state"], "unavailable");
    assert_eq!(list.get("avalanche"), None);
    // The forecast for the new day was asked for.
    http.assert_sent(|request| request.url() == format!("{API}/Warning/All/1/2026-12-25/2026-12-27"));
    assert_asked(&http, 3);
}

/// The warnings of `forecast` for 24 December alone, which run out at 22:59:59 UTC.
fn for_today(forecast: &str) -> String {
    let today: Vec<Value> = parsed(forecast)
        .as_array()
        .expect("warnings")
        .iter()
        .filter(|warning| {
            warning["ValidFrom"]
                .as_str()
                .is_some_and(|from| from.starts_with("2026-12-24"))
        })
        .cloned()
        .collect();

    json!(today).to_string()
}

#[laravel::test(app = on)]
async fn a_copy_whose_last_warning_runs_out_while_nve_is_asked_is_not_answered(app: Application) {
    let before = time("2026-12-24T22:59:55Z");
    app.travel_to(time("2026-12-24T22:30:00Z"));
    let http = answering(body(for_today(NB)), body(for_today(EN)), body(REGIONS));
    assert_eq!(dates(&app.get(LIST).await.json()), ["2026-12-24"]);
    assert_eq!(app.get(TEXTS_EN).await.json()["state"], "ok");
    drop(http);
    // NVE fails only after Norway's midnight has passed.
    let clock = app.clone();
    let _http = client::fake()
        .with("api01.nve.no/*", move |_: &client::Request| {
            clock.travel_to(time("2026-12-24T23:00:05Z"));
            500
        })
        .prevent_stray_requests();

    app.travel_to(before);
    let list = app.get(LIST).await;

    shared(&list, "public, max-age=60");
    let list = list.json();
    assert_eq!(list["sources"]["avalanche"]["state"], "unavailable");
    assert_eq!(list["sources"]["avalanche"].get("fetched"), None);
    assert_eq!(list.get("avalanche"), None);

    app.travel_to(before);
    assert_eq!(app.get(TEXTS_EN).await.json(), json!({ "state": "unavailable" }));
}

#[laravel::test(app = on)]
async fn a_region_and_period_sent_twice_keeps_the_higher_level(app: Application) {
    app.travel_to(time(NOON));
    let mut sent = parsed(NB).as_array().expect("warnings").clone();
    let again = |region: u32, level: &str| {
        let mut one = sent
            .iter()
            .find(|warning| {
                warning["RegionId"] == region
                    && warning["ValidFrom"]
                        .as_str()
                        .is_some_and(|from| from.starts_with("2026-12-24"))
            })
            .expect("a warning of the 24th")
            .clone();
        one["DangerLevel"] = json!(level);

        one
    };
    // Today 3003 has level 3 and 3028 level 2: a lower one comes after the first, a higher one after the second.
    let repeats = [again(3003, "1"), again(3028, "4")];
    sent.extend(repeats);
    let _http = answering(body(json!(sent).to_string()), body(EN), body(REGIONS));

    let list = app.get(LIST).await.json();
    let texts = app.get(TEXTS_NB).await.json();

    assert_eq!(
        list["avalanche"][0]["levels"],
        json!({ "3001": 0, "3003": 3, "3028": 4 })
    );
    // The sheet reads the same warning as the map draws.
    for (region, level) in [(3003, "3"), (3028, "4")] {
        let today: Vec<&Value> = texts["warnings"]
            .as_array()
            .expect("warnings")
            .iter()
            .filter(|warning| warning["RegionId"] == region && warning["ValidFrom"] == "2026-12-23T23:00:00.000Z")
            .map(|warning| &warning["DangerLevel"])
            .collect();
        assert_eq!(today, [&json!(level)], "{region}");
    }
}

#[laravel::test(app = on)]
async fn a_body_far_above_what_nve_sends_is_not_read(app: Application) {
    const LIMIT: usize = 4 * 1024 * 1024;
    // Still the same JSON.
    let padded = |text: &str, length: usize| format!("{text}{}", " ".repeat(length - text.len()));
    app.travel_to(time(NOON));
    let _http = answering(
        body(padded(NB, LIMIT)),
        body(padded(EN, LIMIT + 1)),
        body(padded(REGIONS, LIMIT + 1)),
    );

    let list = app.get(LIST).await.json();

    assert_eq!(list["sources"]["avalanche"]["state"], "ok");
    assert_eq!(list["sources"]["avalanche"].get("shapes"), None);
    assert_eq!(app.get(TEXTS_EN).await.json(), json!({ "state": "unavailable" }));
}

/// What can happen to the part of a copy that only some requests read.
#[derive(Debug, Clone, Copy)]
enum Damage {
    Gone,
    /// Another writing's, as a refresh between the two reads leaves it.
    Replaced,
}

/// Damage the rest of the copy under `key`; a replaced one holds `other`, which no answer may show.
async fn damage(key: &str, how: Damage, other: Value) {
    let rest = format!("{key}:rest");
    let kept: Option<Value> = cache::get(&rest).await.expect("the cache");
    assert!(kept.is_some(), "{rest}");
    match how {
        Damage::Gone => {
            cache::forget(&rest).await.expect("the cache");
        }
        Damage::Replaced => {
            let another = json!({ "stamp": laravel::str::uuid(), "rest": other });
            cache::put(&rest, &another, SignedDuration::from_hours(1))
                .await
                .expect("the cache");
        }
    }
}

#[laravel::test(app = on)]
async fn texts_are_only_answered_from_the_same_writing_as_their_head(app: Application) {
    let other = || json!([{ "to": "2027-01-01T00:00:00Z", "text": { "MainText": "another's" } }]);

    for how in [Damage::Gone, Damage::Replaced] {
        cache::flush().await.expect("an empty cache");
        let http = nve(&app);
        app.get(TEXTS_NB).await.assert_ok();
        damage("warnings:avalanche:1", how, other()).await;

        // The list reads the head alone, and asks nothing.
        assert_eq!(app.get(LIST).await.json()["sources"]["avalanche"]["state"], "ok");
        let texts = app.get(TEXTS_NB).await.json();

        assert_eq!(texts["state"], "ok", "{how:?}");
        assert_whole(&parsed(NB), &texts["warnings"], "warnings");
        // The forecast twice, and the regions for the list.
        assert_asked(&http, 3);
        drop(http);

        // With NVE down there is nothing to answer with, and it is asked once.
        damage("warnings:avalanche:1", how, other()).await;
        let http = down();
        for _ in 0..2 {
            let texts = app.get(TEXTS_NB).await.json();
            assert_eq!(texts, json!({ "state": "unavailable" }), "{how:?}");
        }
        assert_asked(&http, 1);
        assert_eq!(dates(&app.get(LIST).await.json()).len(), 3, "{how:?}");
    }
}

#[laravel::test(app = on)]
async fn nothing_but_a_hashs_own_shapes_is_served_under_it(app: Application) {
    let other = || json!({ "type": "FeatureCollection", "features": [] });

    for how in [Damage::Gone, Damage::Replaced] {
        cache::flush().await.expect("an empty cache");
        let http = nve(&app);
        let address = shapes_address(&app).await;
        let shapes = app.get(&address).await.text();
        damage("warnings:avalanche:regions", how, other()).await;

        let again = app.get(&address).await;

        again.assert_ok();
        assert_eq!(again.text(), shapes, "{how:?}");
        // The regions twice, and the forecast for the list.
        assert_asked(&http, 3);
        drop(http);

        damage("warnings:avalanche:regions", how, other()).await;
        let http = down();
        for _ in 0..2 {
            refused(&app.get(&address).await, 404);
        }
        assert_asked(&http, 1);
    }
}

/// The regions change while somebody holds the old hash: asking by it brings the new ones in, and not under it.
#[laravel::test(app = on)]
async fn a_hash_that_has_been_replaced_is_a_404(app: Application) {
    let http = nve(&app);
    let old = shapes_address(&app).await;
    drop(http);
    let fewer = json!([parsed(REGIONS)[0]]).to_string();
    let _http = answering(body(NB), body(EN), body(fewer));
    app.travel_to(time("2026-12-25T13:00:00Z"));

    refused(&app.get(&old).await, 404);

    let new = shapes_address(&app).await;
    assert_ne!(new, old);
    let shapes = app.get(&new).await.json();
    assert_eq!(shapes["features"].as_array().expect("features").len(), 1);
}

#[laravel::test(app = on)]
async fn without_the_regions_the_levels_are_answered_and_there_is_nothing_to_draw(app: Application) {
    app.travel_to(time(NOON));
    for regions in [
        FakeHandler::from(500),
        body("[]"),
        body(r#"[{"Id":3001,"Name":"Region","TypeName":"A","Polygon":["60.1 10.1"]}]"#),
    ] {
        cache::flush().await.expect("an empty cache");
        let _http = answering(body(NB), body(EN), regions);

        let list = app.get(LIST).await;

        list.assert_ok().assert_header("cache-control", "public, max-age=60");
        let list = list.json();
        assert_eq!(list["sources"]["avalanche"]["state"], "ok");
        assert_eq!(list["sources"]["avalanche"].get("shapes"), None);
        assert_eq!(dates(&list).len(), 3);
    }
}

/// The regions do not run out, so an old copy serves while NVE is down.
#[laravel::test(app = on)]
async fn old_shapes_are_served_while_nve_is_down(app: Application) {
    let http = nve(&app);
    let address = shapes_address(&app).await;
    drop(http);
    let _http = down();

    app.travel_to(time("2026-12-28T12:00:00Z"));

    app.get(&address).await.assert_ok();
}

#[laravel::test(app = on)]
async fn a_warning_that_has_run_out_is_left_out_at_midnight_in_norway(app: Application) {
    let http = nve(&app);
    app.travel_to(time("2026-12-24T22:59:59Z"));
    assert_eq!(
        dates(&app.get(LIST).await.json()),
        ["2026-12-24", "2026-12-25", "2026-12-26"]
    );

    // Midnight in Norway, and the copy is a second old: still current, without the day that has ended.
    app.travel_to(time("2026-12-24T23:00:00Z"));
    let list = app.get(LIST).await.json();

    assert_eq!(list["sources"]["avalanche"]["state"], "ok");
    assert_eq!(dates(&list), ["2026-12-25", "2026-12-26"]);
    let texts = app.get(TEXTS_NB).await.json();
    assert_eq!(texts["warnings"].as_array().expect("warnings").len(), 6);

    // And the next request to NVE is for the new day.
    app.travel_to(time("2026-12-24T23:30:00Z"));
    app.get(LIST).await.assert_ok();
    http.assert_sent(|request| request.url() == format!("{API}/Warning/All/1/2026-12-25/2026-12-27"));
}

/// NVE's times have no zone. They are Norway's, which is one hour ahead of UTC in winter and two in summer.
#[laravel::test(app = on)]
async fn the_times_follow_the_clock_changes(app: Application) {
    for (date, now, from, to) in [
        (
            "2027-03-28",
            "2027-03-27T23:30:00Z",
            "2027-03-27T23:00:00.000Z",
            "2027-03-28T21:59:59.000Z",
        ),
        (
            "2026-10-25",
            "2026-10-24T22:30:00Z",
            "2026-10-24T22:00:00.000Z",
            "2026-10-25T22:59:59.000Z",
        ),
    ] {
        cache::flush().await.expect("an empty cache");
        app.travel_to(time(now));
        let http = answering(body(NB.replace("2026-12-24", date)), 500, body(REGIONS));

        let list = app.get(LIST).await.json();

        let day = list["avalanche"]
            .as_array()
            .expect("days")
            .iter()
            .find(|day| day["date"] == date)
            .expect("the day of the change");
        assert_eq!((&day["from"], &day["to"]), (&json!(from), &json!(to)), "{date}");
        // Half an hour into the day in Norway, the day before in UTC.
        http.assert_sent(|request| request.url().contains(&format!("/Warning/All/1/{date}/")));
    }
}

#[laravel::test(app = on)]
async fn an_address_may_ask_60_times_a_minute_across_the_three_routes(app: Application) {
    let _http = nve(&app);
    let shapes = shapes_address(&app).await;

    for address in [LIST, TEXTS_NB, shapes.as_str()].iter().cycle().take(59) {
        app.get(*address).await.assert_ok();
    }

    for address in [LIST, TEXTS_NB, shapes.as_str()] {
        let refusal = app.get(address).await;

        refused(&refusal, 429);
        refusal.assert_header_present("retry-after");
        assert_eq!(refusal.json(), json!({ "message": "account.error.throttled" }));
    }
}

/// Off is what an application is until it says otherwise.
#[laravel::test]
async fn while_the_warnings_are_off_there_are_no_such_routes_and_nothing_is_sent(app: Application) {
    let http = client::fake().prevent_stray_requests();

    for address in [
        LIST,
        TEXTS_NB,
        "/api/warnings/texts/flood/xx",
        "/api/warnings/shapes/0123456789abcdef",
    ] {
        refused(&app.get(address).await, 404);
    }
    http.assert_nothing_sent();
}

/// The list for the whole country with nothing warned of flood or landslide: 46 regions, three days. It is what was
/// measured (1 808 bytes: 150 for the two further sources, their states and empty lists) plus about 0.5 %, so a bigger
/// number is a decision, with its reason here.
#[laravel::test(app = on)]
async fn the_list_stays_small(app: Application) {
    let not_assessed = parsed(NB)[0].clone();
    let country: Vec<Value> = (3001..=3046)
        .flat_map(|region| {
            ["2026-12-24", "2026-12-25", "2026-12-26"].map(|date| {
                let mut warning = not_assessed.clone();
                warning["RegionId"] = json!(region);
                warning["ValidFrom"] = json!(format!("{date}T00:00:00"));
                warning["ValidTo"] = json!(format!("{date}T23:59:59"));
                warning
            })
        })
        .collect();
    app.travel_to(time(NOON));
    let _http = answering(body(json!(country).to_string()), 500, body(REGIONS));

    let size = app.get(LIST).await.bytes().len();

    assert!(size <= 1_817, "{size} bytes");
}

/// The three regions of the fixtures: the shapes as measured (1 160 bytes) and the whole of their nine warnings
/// (31 433 bytes), plus about 0.5 %. What NVE sends is nearly all of it: this pins what we add.
#[laravel::test(app = on)]
async fn the_shapes_and_the_texts_stay_small(app: Application) {
    let _http = nve(&app);
    let address = shapes_address(&app).await;

    let shapes = app.get(&address).await.bytes().len();
    let texts = app.get(TEXTS_NB).await.bytes().len();

    assert!(shapes <= 1_166, "{shapes} bytes of shapes");
    assert!(texts <= 31_590, "{texts} bytes of texts");
}

const MET_NB: &str = include_str!("fixtures/warnings/met-nb.json");
const MET_EN: &str = include_str!("fixtures/warnings/met-en.json");
const MET_TEXTS_NB: &str = "/api/warnings/texts/weather/nb";
const MET_TEXTS_EN: &str = "/api/warnings/texts/weather/en";
const MET_URL: &str = "https://api.met.no/weatherapi/metalerts/2.0/current.json";

/// The warnings with MET's part on, which also needs the weather package.
fn with_met() -> Application {
    configure()
        .with_env("YR_ENABLED", "true")
        .with_env("YR_USER_AGENT", "turlink-tests/1.0 (tests@turlink.invalid)")
        .create()
}

/// NVE as the fixtures have it, and MET answering these.
fn met_answering(nb: impl Into<FakeHandler>, en: impl Into<FakeHandler>) -> HttpFake {
    answering(body(NB), body(EN), body(REGIONS))
        .with("api.met.no/*lang=no", nb.into())
        .with("api.met.no/*lang=en", en.into())
}

/// NVE and MET as the fixtures have them, at noon.
fn met(app: &Application) -> HttpFake {
    app.travel_to(time(NOON));

    met_answering(body(MET_NB), body(MET_EN))
}

fn met_asked(http: &HttpFake) -> Vec<String> {
    let mut urls: Vec<String> = http
        .sent()
        .iter()
        .map(|request| request.url().to_owned())
        .filter(|url| url.starts_with(MET_URL))
        .collect();
    urls.sort();

    urls
}

/// A list of MET's with these warnings.
fn collection(features: Vec<Value>) -> String {
    json!({ "type": "FeatureCollection", "features": features }).to_string()
}

/// The fixture's warning of ice over land, changed by `change`.
fn ice(change: impl FnOnce(&mut Value)) -> Value {
    let mut warning = parsed(MET_NB)["features"][0].clone();
    change(&mut warning);

    warning
}

fn ids(list: &Value) -> Vec<&str> {
    list["weather"]
        .as_array()
        .expect("warnings")
        .iter()
        .map(|warning| warning["id"].as_str().expect("an id"))
        .collect()
}

async fn weather_shapes(app: &Application) -> String {
    let list = app.get(LIST).await.json();
    let hash = list["sources"]["weather"]["shapes"].as_str().expect("a hash");

    format!("/api/warnings/shapes/{hash}")
}

const ICE: &str = "2.49.0.1.578.0.20261224104629.033";
const FIRE: &str = "2.49.0.1.578.0.20240319110603.082";

#[laravel::test(app = with_met)]
async fn mets_warnings_are_listed_without_those_for_boats_and_name_no_place(app: Application) {
    let http = met(&app);

    let answer = app.get(LIST).await;

    shared(&answer, "public, max-age=300");
    let list = answer.json();
    assert_eq!(list["sources"]["weather"]["state"], "ok");
    assert_eq!(list["sources"]["weather"]["fetched"], "2026-12-24T12:00:00.000Z");
    // The first to begin first.
    assert_eq!(
        list["weather"],
        json!([
            {
                "id": FIRE,
                "event": "forestFire",
                "level": 2,
                "from": "2026-12-24T06:00:00.000Z",
                "to": "2026-12-26T18:00:00.000Z",
                "area": "Trøndelag",
                "area_en": "Trøndelag",
            },
            {
                "id": ICE,
                "event": "ice",
                "level": 2,
                "from": "2026-12-25T06:00:00.000Z",
                "to": "2026-12-25T14:00:00.000Z",
                "area": "Deler av indre Helgeland",
                "area_en": "Parts of Helgeland",
            },
        ])
    );
    // The whole country in both languages, once each, and nothing that says where anyone looks.
    assert_eq!(
        met_asked(&http),
        [format!("{MET_URL}?lang=en"), format!("{MET_URL}?lang=no")]
    );
    app.get(LIST).await.assert_ok();
    assert_eq!(met_asked(&http).len(), 2, "the copies are current");
}

#[laravel::test(app = with_met)]
async fn every_warning_that_may_be_about_land_is_kept_unless_it_is_not_in_force(app: Application) {
    let named = |name: &'static str, change: &dyn Fn(&mut Value)| {
        ice(|warning| {
            warning["properties"]["id"] = json!(name);
            change(warning);
        })
    };
    let features = vec![
        named("new-event", &|w| w["properties"]["event"] = json!("meteorShower")),
        named("new-colour", &|w| {
            w["properties"]["awareness_level"] = json!("5; purple; Cosmic");
            w["properties"]["riskMatrixColor"] = json!("Purple");
        }),
        named("no-domain", &|w| w["properties"]["geographicDomain"] = Value::Null),
        named("new-domain", &|w| w["properties"]["geographicDomain"] = json!("air")),
        named("no-end", &|w| {
            w["when"]["interval"] = json!(["2026-12-24T06:00:00+00:00"])
        }),
        named("no-shape", &|w| w["geometry"] = Value::Null),
        // One id on two areas: both stand.
        named("twice", &|w| w["properties"]["area"] = json!("One")),
        named("twice", &|w| w["properties"]["area"] = json!("Two")),
        named("lifted", &|w| {
            w["properties"]["awareness_level"] = json!("1; green; Minor");
            w["properties"]["riskMatrixColor"] = json!("Green");
        }),
        named("cancelled", &|w| w["properties"]["type"] = json!("Cancel")),
        named("test", &|w| w["properties"]["status"] = json!("Test")),
        named("run-out", &|w| {
            w["when"]["interval"] = json!(["2026-12-24T06:00:00+00:00", "2026-12-24T11:59:59+00:00"]);
        }),
        named("boats", &|w| w["properties"]["geographicDomain"] = json!("marine")),
    ];
    app.travel_to(time(NOON));
    let _http = met_answering(body(collection(features)), body(collection(vec![])));

    let list = app.get(LIST).await.json();

    let mut kept = ids(&list);
    kept.sort_unstable();
    assert_eq!(
        kept,
        [
            "new-colour",
            "new-domain",
            "new-event",
            "no-domain",
            "no-end",
            "no-shape",
            "twice",
            "twice#2"
        ]
    );
    let one = |id: &str| {
        list["weather"]
            .as_array()
            .expect("warnings")
            .iter()
            .find(|warning| warning["id"] == id)
            .expect("the warning")
    };
    assert_eq!(one("new-event")["event"], "meteorShower");
    assert_eq!(one("new-colour")["level"], 0);
    assert_eq!(one("no-end").get("to"), None);
    assert_eq!(
        (&one("twice")["area"], &one("twice#2")["area"]),
        (&json!("One"), &json!("Two"))
    );
    // The English list has none of them.
    assert_eq!(one("new-event").get("area_en"), None);

    // One with no shape has none among the outlines, and is in the list all the same.
    let shapes = app.get(&weather_shapes(&app).await).await.json();
    let drawn: Vec<&Value> = shapes["features"]
        .as_array()
        .expect("features")
        .iter()
        .map(|feature| &feature["id"])
        .collect();
    assert_eq!(
        drawn,
        [
            "new-colour",
            "new-domain",
            "new-event",
            "no-domain",
            "no-end",
            "twice",
            "twice#2"
        ]
    );
}

#[laravel::test(app = with_met)]
async fn mets_shapes_are_its_own_points_as_geojson(app: Application) {
    let _http = met(&app);
    let address = weather_shapes(&app).await;

    let answer = app.get(&address).await;

    shared(&answer, "public, max-age=31536000, immutable");
    answer.assert_header("content-type", "application/json");
    let shapes = answer.json();
    assert_eq!(shapes["type"], "FeatureCollection");
    let features = shapes["features"].as_array().expect("features");
    // By id, and none of the warning for boats.
    assert_eq!(features.iter().map(|f| &f["id"]).collect::<Vec<_>>(), [FIRE, ICE]);
    let sent = parsed(MET_NB);
    assert_eq!(features[1]["geometry"]["type"], "MultiPolygon");
    assert_eq!(
        features[1]["geometry"]["coordinates"],
        json!([sent["features"][0]["geometry"]["coordinates"]])
    );
    refused(&app.get("/api/warnings/shapes/0123456789abcdef").await, 404);
}

#[laravel::test(app = with_met)]
async fn mets_texts_are_whole_and_in_the_language_asked_for(app: Application) {
    let _http = met(&app);

    let answer = app.get(MET_TEXTS_EN).await;

    shared(&answer, "public, max-age=300");
    let texts = answer.json();
    assert_eq!(
        (&texts["state"], &texts["fetched"]),
        (&json!("ok"), &json!("2026-12-24T12:00:00.000Z"))
    );
    let warnings = texts["warnings"].as_array().expect("warnings");
    assert_eq!(warnings.len(), 2, "none for boats");
    let sent = parsed(MET_EN)["features"][0]["properties"].clone();
    let text = &warnings[0];
    for (ours, theirs) in [
        ("id", "id"),
        ("event", "event"),
        ("area", "area"),
        ("name", "eventAwarenessName"),
        ("description", "description"),
        ("instruction", "instruction"),
        ("consequences", "consequences"),
        ("response", "awarenessResponse"),
        ("seriousness", "awarenessSeriousness"),
        ("title", "title"),
        ("trigger_level", "triggerLevel"),
        ("certainty", "certainty"),
        ("web", "web"),
    ] {
        let theirs = sent[theirs].as_str().expect("a text").trim();
        assert_eq!(text[ours], theirs, "{ours}");
    }
    assert_eq!(text["level"], 2);
    assert_eq!(text["to"], "2026-12-25T14:00:00.000Z");
    assert_eq!(text["ending"], "2026-12-25T14:00:00.000Z");
    assert_eq!((&text["altitude"], &text["ceiling"]), (&json!(0.0), &json!(2743.0)));
    assert_eq!(
        app.get(MET_TEXTS_NB).await.json()["warnings"][0]["area"],
        "Deler av indre Helgeland"
    );
}

/// MET's part needs `YR_ENABLED` too. Without it nothing may look as if MET was asked.
#[laravel::test(app = on)]
async fn without_the_weather_package_nothing_is_said_or_asked_of_met(app: Application) {
    let http = nve(&app);

    let list = app.get(LIST).await;

    list.assert_header("cache-control", "public, max-age=300");
    let list = list.json();
    assert_eq!(list["sources"].get("weather"), None);
    assert_eq!(list.get("weather"), None);
    refused(&app.get(MET_TEXTS_NB).await, 404);
    assert_eq!(met_asked(&http), Vec::<String>::new());
}

#[laravel::test(app = with_met)]
async fn met_down_is_unavailable_and_hides_nothing_of_nves(app: Application) {
    app.travel_to(time(NOON));
    let _http = met_answering(500, 500);

    let answer = app.get(LIST).await;

    shared(&answer, "public, max-age=60");
    let list = answer.json();
    assert_eq!(list["sources"]["weather"], json!({ "state": "unavailable" }));
    assert_eq!(list.get("weather"), None);
    assert_eq!(list["sources"]["avalanche"]["state"], "ok");
    assert_eq!(dates(&list).len(), 3);
    assert_eq!(app.get(MET_TEXTS_NB).await.json(), json!({ "state": "unavailable" }));
}

#[laravel::test(app = with_met)]
async fn an_old_list_of_mets_is_old_with_warnings_and_unavailable_without(app: Application) {
    for (sent, warned) in [(MET_NB.to_owned(), true), (collection(vec![]), false)] {
        cache::flush().await.expect("an empty cache");
        app.travel_to(time(NOON));
        let http = met_answering(body(sent.clone()), body(sent));
        let list = app.get(LIST).await.json();
        // A current empty list is an answer: MET has none out.
        assert_eq!(list["sources"]["weather"]["state"], "ok", "{warned}");
        assert_eq!(list["weather"].as_array().expect("warnings").is_empty(), !warned);
        drop(http);
        let _http = met_answering(500, 500);

        app.travel_to(time("2026-12-24T12:30:00Z"));
        let list = app.get(LIST).await.json();

        if warned {
            assert_eq!(list["sources"]["weather"]["state"], "old");
            assert_eq!(list["sources"]["weather"]["fetched"], "2026-12-24T12:00:00.000Z");
            assert_eq!(ids(&list), [FIRE, ICE]);
        } else {
            assert_eq!(list["sources"]["weather"], json!({ "state": "unavailable" }));
            assert_eq!(list.get("weather"), None);
        }

        // Past three hours after it ran out, the package has nothing to give.
        app.travel_to(time("2026-12-24T16:00:00Z"));
        let list = app.get(LIST).await.json();
        assert_eq!(
            list["sources"]["weather"],
            json!({ "state": "unavailable" }),
            "{warned}"
        );
    }
}

/// Each answer of MET's is its whole list: a warning it no longer has, or has called off, is gone.
#[laravel::test(app = with_met)]
async fn each_list_of_mets_takes_the_place_of_the_one_before(app: Application) {
    let http = met(&app);
    let old = weather_shapes(&app).await;
    drop(http);
    let fire = parsed(MET_NB)["features"][2].clone();
    let _http = met_answering(body(collection(vec![fire])), body(collection(vec![])));
    app.travel_to(time("2026-12-24T12:10:00Z"));

    let list = app.get(LIST).await.json();

    assert_eq!(ids(&list), [FIRE]);
    refused(&app.get(&old).await, 404);
    assert_ne!(weather_shapes(&app).await, old);
}

/// `source`'s warning of ice as one for `area`, from `hour` o'clock on the 25th, its ring moved `east` degrees.
fn iced(source: &str, area: &str, hour: u8, east: f64) -> Value {
    let mut warning = parsed(source)["features"][0].clone();
    warning["properties"]["area"] = json!(area);
    warning["when"]["interval"][0] = json!(format!("2026-12-25T{hour:02}:00:00+00:00"));
    let point = &mut warning["geometry"]["coordinates"][0][1][0];
    *point = json!(point.as_f64().expect("a longitude") + east);

    warning
}

/// What a page is told of these two copies: each listed warning's id, area and English area, and the id and area of
/// each English and each Norwegian text.
async fn told(app: &Application, norwegian: Vec<Value>, english: Vec<Value>) -> [Vec<Value>; 3] {
    cache::flush().await.expect("an empty cache");
    let _http = met_answering(body(collection(norwegian)), body(collection(english)));
    let list = app.get(LIST).await.json();
    let listed = list["weather"].as_array().expect("warnings");
    let listed = listed
        .iter()
        .map(|w| json!([w["id"], w["area"], w["area_en"]]))
        .collect();
    let mut texts = Vec::new();
    for address in [MET_TEXTS_EN, MET_TEXTS_NB] {
        let answer = app.get(address).await.json();
        let warnings = answer["warnings"].as_array().cloned().unwrap_or_default();
        texts.push(warnings.iter().map(|w| json!([w["id"], w["area"]])).collect());
    }
    let norwegian = texts.pop().expect("texts");

    [listed, texts.pop().expect("texts"), norwegian]
}

/// A repeated id goes by its position, which says nothing across two lists asked for apart: an English area or text is
/// paired with the Norwegian one only when both lists have as many of the id, at the same times and places.
#[laravel::test(app = with_met)]
async fn english_of_a_repeated_id_is_left_out_unless_both_lists_are_alike(app: Application) {
    app.travel_to(time(NOON));
    let norwegian = || vec![iced(MET_NB, "Nord", 7, 0.0), iced(MET_NB, "Sør", 7, 0.5)];
    let again = format!("{ICE}#2");
    let nb_texts = vec![json!([ICE, "Nord"]), json!([again, "Sør"])];

    let [listed, english, nb] = told(
        &app,
        norwegian(),
        vec![iced(MET_EN, "North", 7, 0.0), iced(MET_EN, "South", 7, 0.5)],
    )
    .await;

    assert_eq!(listed, [json!([ICE, "Nord", "North"]), json!([again, "Sør", "South"])]);
    assert_eq!(english, [json!([ICE, "North"]), json!([again, "South"])]);
    assert_eq!(nb, nb_texts);

    let unlike = [
        // The other way round, at the same times: only the places tell.
        vec![iced(MET_EN, "South", 7, 0.5), iced(MET_EN, "North", 7, 0.0)],
        // One has begun at another time.
        vec![iced(MET_EN, "North", 7, 0.0), iced(MET_EN, "South", 9, 0.5)],
        // One is missing.
        vec![iced(MET_EN, "South", 7, 0.5)],
    ];
    // Where times and places cannot show the order, the same in both lists tells nothing: two copies with no shape, one
    // of two with none, and two alike.
    let shapeless = |mut warning: Value| {
        warning["geometry"] = Value::Null;
        warning
    };
    let hidden = [
        (
            vec![
                shapeless(iced(MET_NB, "Nord", 7, 0.0)),
                shapeless(iced(MET_NB, "Sør", 7, 0.0)),
            ],
            vec![
                shapeless(iced(MET_EN, "South", 7, 0.0)),
                shapeless(iced(MET_EN, "North", 7, 0.0)),
            ],
        ),
        (
            vec![iced(MET_NB, "Nord", 7, 0.0), shapeless(iced(MET_NB, "Sør", 7, 0.0))],
            vec![iced(MET_EN, "North", 7, 0.0), shapeless(iced(MET_EN, "South", 7, 0.0))],
        ),
        (
            vec![iced(MET_NB, "Nord", 7, 0.0), iced(MET_NB, "Sør", 7, 0.0)],
            vec![iced(MET_EN, "South", 7, 0.0), iced(MET_EN, "North", 7, 0.0)],
        ),
    ];
    let unlike = unlike.map(|english| (norwegian(), english));

    for (norwegian, english) in unlike.into_iter().chain(hidden) {
        let [listed, english, nb] = told(&app, norwegian, english).await;

        assert_eq!(listed, [json!([ICE, "Nord", null]), json!([again, "Sør", null])]);
        assert!(english.is_empty(), "{english:?}");
        assert_eq!(nb, nb_texts);
    }

    // One alone needs no shape to be itself.
    let [listed, english, _] = told(
        &app,
        vec![shapeless(iced(MET_NB, "Nord", 7, 0.0))],
        vec![shapeless(iced(MET_EN, "North", 7, 0.0))],
    )
    .await;

    assert_eq!(listed, [json!([ICE, "Nord", "North"])]);
    assert_eq!(english, [json!([ICE, "North"])]);
}

#[laravel::test(app = with_met)]
async fn without_mets_english_list_the_norwegian_one_stands_alone(app: Application) {
    app.travel_to(time(NOON));
    let _http = met_answering(body(MET_NB), 500);

    let answer = app.get(LIST).await;

    shared(&answer, "public, max-age=300");
    let list = answer.json();
    assert_eq!(list["sources"]["weather"]["state"], "ok");
    assert_eq!(ids(&list), [FIRE, ICE]);
    for warning in list["weather"].as_array().expect("warnings") {
        assert_eq!(warning.get("area_en"), None, "{warning}");
    }
    assert_eq!(app.get(MET_TEXTS_EN).await.json(), json!({ "state": "unavailable" }));
    assert_eq!(app.get(MET_TEXTS_NB).await.json()["state"], "ok");
}

/// MET's outlines are a document made here, and MET may have to be asked for it: neither is done for a hash NVE has.
#[laravel::test(app = with_met)]
async fn an_nve_hash_neither_asks_met_nor_waits_for_it(app: Application) {
    let http = met(&app);
    let list = app.get(LIST).await.json();
    let hash = list["sources"]["avalanche"]["shapes"]
        .as_str()
        .expect("a hash")
        .to_owned();
    drop(http);
    cache::flush().await.expect("an empty cache");
    let http = met_answering(body(MET_NB), body(MET_EN));

    let answer = app.get(format!("/api/warnings/shapes/{hash}")).await;

    shared(&answer, "public, max-age=31536000, immutable");
    assert_eq!(met_asked(&http), Vec::<String>::new());
}

/// The two warnings over land of the fixtures: MET's part of the list (measured 464 bytes), the outlines (803) and the
/// whole warnings (2 262), plus about 0.5 %.
#[laravel::test(app = with_met)]
async fn mets_answers_stay_small(app: Application) {
    let _http = met(&app);
    let list = app.get(LIST).await.json();

    let listed = serde_json::to_string(&json!([list["sources"]["weather"], list["weather"]]))
        .expect("JSON")
        .len();
    let shapes = app.get(&weather_shapes(&app).await).await.bytes().len();
    let texts = app.get(MET_TEXTS_NB).await.bytes().len();

    assert!(listed <= 467, "{listed} bytes of the list");
    assert!(shapes <= 807, "{shapes} bytes of shapes");
    assert!(texts <= 2_274, "{texts} bytes of texts");
}
