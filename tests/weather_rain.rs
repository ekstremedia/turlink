//! `GET /api/weather/rain` (`docs/app-api.md`, "Rain in the next two hours"; the handler is
//! `src/http/handlers/api/weather_rain.rs`): what is asked of MET's Nowcast, what is answered, what a cache may
//! do with it, and what is refused. A place the radar does not see must never read as a dry one.
//!
//! **No test reaches MET**, as in `tests/weather.rs`: the client is faked with stray requests refused, and behind
//! the fake every connection goes to a dead local proxy. The nowcasts are made up.

#[path = "support/outside.rs"]
mod outside;

use laravel::foundation::ApplicationBuilder;
use laravel::http::client::{self, FakeHandler, FakeResponse, HttpFake};
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::time::{SignedDuration, Timestamp};
use laravel::{cache, db};
use outside::time;
use serde_json::{Value, json};

/// A cell on the mainland, asked for with more decimals than are used.
const PEAK: &str = "/api/weather/rain?lat=61.50423&lon=8.73161";

/// The application's time in these tests.
const NOON: &str = "2026-03-10T12:00:00Z";

/// The first step of a nowcast asked for at noon: MET's is a few minutes old.
const FIRST: &str = "2026-03-10T11:55:00Z";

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

fn minutes(count: i64) -> SignedDuration {
    SignedDuration::from_mins(count)
}

fn http_date(time: Timestamp) -> String {
    time.strftime("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

/// A nowcast in MET's `complete` format, made up: a step every five minutes from `from`, one for each of `rates`
/// (`None`: MET gives no rate), and on the first step the symbol of the next hour.
fn document(from: Timestamp, coverage: &str, symbol: Option<&str>, rates: &[Option<f64>]) -> Value {
    let steps: Vec<Value> = (0_i64..)
        .zip(rates)
        .map(|(step, rate)| {
            let details = rate.map_or_else(|| json!({}), |rate| json!({ "precipitation_rate": rate }));
            let mut data = json!({ "instant": { "details": details } });
            if let (0, Some(symbol)) = (step, symbol) {
                data["next_1_hours"] = json!({ "summary": { "symbol_code": symbol } });
            }

            json!({ "time": from + minutes(5 * step), "data": data })
        })
        .collect();

    json!({
        "type": "Feature",
        "properties": {
            "meta": { "updated_at": from + minutes(1), "radar_coverage": coverage },
            "timeseries": steps,
        },
    })
}

/// A `200` from MET asked at `now`, current for two minutes, as MET's are for one to three.
fn sent_at(now: Timestamp, document: &Value) -> FakeResponse {
    client::response()
        .header("expires", &http_date(now + minutes(2)))
        .header("last-modified", &http_date(now))
        .body(document.to_string())
}

fn sent(document: &Value) -> FakeResponse {
    sent_at(time(NOON), document)
}

/// Rain with coverage: a dry step, two wet ones, and a symbol that says rain.
fn rain() -> Value {
    document(time(FIRST), "ok", Some("lightrain"), &[Some(0.0), Some(0.3), Some(2.6)])
}

/// MET answering `response` to everything, at noon. Keep the handle: dropping it ends the fake.
fn met(app: &Application, response: impl Into<FakeHandler>) -> HttpFake {
    app.travel_to(time(NOON));

    client::fake().with(MET, response.into()).prevent_stray_requests()
}

/// What every answer of the route that is not a nowcast has to have, and no answer has a cookie.
fn refused(answer: &TestResponse, status: u16) {
    answer
        .assert_status(status)
        .assert_header("cache-control", "private, no-store")
        .assert_header_missing("set-cookie")
        .assert_header_missing("etag");
}

#[laravel::test(app = on)]
async fn the_answer_is_the_steps_of_the_cell_of_two_decimals_asked_without_a_height(app: Application) {
    let http = met(&app, sent(&rain()));

    let answer = app.get(PEAK).await;

    // A shared cache keeps this, so nothing about the one who asked is on it, the throttle's count included.
    answer
        .assert_ok()
        .assert_header("cache-control", "public, max-age=120")
        .assert_header_present("etag")
        .assert_header_missing("set-cookie")
        .assert_header_missing("x-ratelimit-limit")
        .assert_header_missing("x-ratelimit-remaining");
    http.assert_sent_count(1);
    // No altitude, and so no tile is read for it: the cell is in the fixture's terrain tiles.
    assert_eq!(
        http.sent()[0].url(),
        "https://api.met.no/weatherapi/nowcast/2.0/complete?lat=61.5000&lon=8.7300"
    );
    let kept: Option<Value> = cache::get("weather:terrain-2026-12:6150:873").await.expect("the cache");
    assert_eq!(kept, None);
    assert_eq!(
        answer.json(),
        json!({
            "radar": "ok",
            "updated": "2026-03-10T11:56:00.000Z",
            "expires": "2026-03-10T12:02:00.000Z",
            "kind": "rain",
            "from": "2026-03-10T11:55:00.000Z",
            "rates": [[0, 0.0], [5, 0.3], [10, 2.6]],
        })
    );
}

/// A step MET gives no rate for is left out and is never a `0`, and the minutes say where the others are. The
/// first step sent is the first with a rate.
#[laravel::test(app = on)]
async fn a_step_without_a_rate_is_left_out_and_never_read_as_dry(app: Application) {
    let steps = [None, Some(0.0), None, None, Some(1.2), None];
    let _http = met(&app, sent(&document(time(FIRST), "ok", None, &steps)));

    let body = app.get(PEAK).await.json();

    assert_eq!(body["from"], "2026-03-10T12:00:00.000Z");
    assert_eq!(body["rates"], json!([[0, 0.0], [15, 1.2]]));
}

/// Where the radar does not see there is nothing a client could read as dry: no `from` and no `rates`, whatever
/// MET's document holds.
#[laravel::test(app = on)]
async fn without_the_radar_there_are_no_rates(app: Application) {
    for (coverage, rates, radar) in [
        ("temporarily unavailable", [Some(0.0)], "down"),
        // A state MET may add says nothing about rain.
        ("partly", [Some(0.0)], "down"),
        // Coverage without one usable rate is no forecast either.
        ("ok", [None], "down"),
        ("no coverage", [None], "none"),
        ("no coverage", [Some(0.0)], "none"),
    ] {
        cache::flush().await.expect("an empty cache");
        let _http = met(&app, sent(&document(time(FIRST), coverage, None, &rates)));

        let answer = app.get(PEAK).await;

        answer.assert_ok().assert_header("cache-control", "public, max-age=120");
        assert_eq!(
            answer.json(),
            json!({
                "radar": radar,
                "updated": "2026-03-10T11:56:00.000Z",
                "expires": "2026-03-10T12:02:00.000Z",
            }),
            "{coverage}"
        );
    }
}

/// MET covers the Nordics and says so with a `422`, which the package reads as no coverage: MET made nothing, so
/// there is no `updated`, and it is kept for an hour.
#[laravel::test(app = on)]
async fn a_place_met_says_is_outside_its_area_is_not_seen(app: Application) {
    let http = met(
        &app,
        client::response()
            .status(422)
            .header("x-errorclass", "Outsidegeographicarea"),
    );

    let answer = app.get(PEAK).await;

    answer
        .assert_ok()
        .assert_header("cache-control", "public, max-age=3600");
    assert_eq!(
        answer.json(),
        json!({ "radar": "none", "expires": "2026-03-10T13:00:00.000Z" })
    );
    http.assert_sent_count(1);
}

/// The radar covers the mainland alone, of what we answer for: Svalbard and Jan Mayen are told so without MET
/// being asked at all.
#[laravel::test(app = on)]
async fn outside_the_mainland_the_radar_sees_nothing_and_met_is_not_asked(app: Application) {
    let http = met(&app, sent(&rain()));

    for query in ["lat=78.22&lon=15.65", "lat=74.50&lon=19.00", "lat=70.98&lon=-8.50"] {
        let answer = app.get(format!("/api/weather/rain?{query}")).await;

        answer
            .assert_ok()
            .assert_header("cache-control", "public, max-age=3600")
            .assert_header_present("etag")
            .assert_header_missing("set-cookie")
            .assert_header_missing("x-ratelimit-limit");
        assert_eq!(
            answer.json(),
            json!({ "radar": "none", "expires": "2026-03-10T13:00:00.000Z" }),
            "{query}"
        );
    }
    http.assert_sent_count(0);
}

/// The word for what falls follows MET's symbol for the next hour, and is left out where that does not say:
/// a dry symbol, one we do not know (never a guess by its letters), or none.
#[laravel::test(app = on)]
async fn kind_follows_the_symbol_of_the_next_hour(app: Application) {
    for (symbol, kind) in [
        (Some("lightrain"), Some("rain")),
        (Some("heavyrainshowersandthunder_night"), Some("rain")),
        (Some("sleet"), Some("sleet")),
        // MET's own spelling, with an `s` too many.
        (Some("lightssleetshowersandthunder_day"), Some("sleet")),
        (Some("heavysnow"), Some("snow")),
        (Some("lightssnowshowersandthunder_polartwilight"), Some("snow")),
        (Some("clearsky_day"), None),
        (Some("cloudy"), None),
        (Some("fog"), None),
        (Some("blowingsnow"), None),
        (None, None),
    ] {
        cache::flush().await.expect("an empty cache");
        let _http = met(&app, sent(&document(time(FIRST), "ok", symbol, &[Some(0.5)])));

        let body = app.get(PEAK).await.json();

        assert_eq!(body.get("kind"), kind.map(Value::from).as_ref(), "{symbol:?}");
    }
}

#[laravel::test(app = on)]
async fn places_in_the_same_cell_share_one_request_to_met(app: Application) {
    let http = met(&app, sent(&rain()));

    let first = app.get(PEAK).await.text();
    let second = app.get("/api/weather/rain?lat=61.4981&lon=8.7349").await.text();

    assert_eq!(first, second);
    http.assert_sent_count(1);
    app.get("/api/weather/rain?lat=61.51&lon=8.73").await.assert_ok();
    http.assert_sent_count(2);
}

/// Production's cache is the `database` store: what is kept there is what the next request reads.
#[laravel::test(app = on_with_the_database_cache)]
async fn with_the_database_cache_a_second_request_sends_nothing_to_met(app: Application) {
    let http = met(&app, sent(&rain()));

    let first = app.get(PEAK).await;
    first.assert_ok();
    let second = app.get(PEAK).await;

    second.assert_ok();
    assert_eq!(second.text(), first.text());
    assert!(db::table("cache").count().await.expect("the cache table") >= 1);
    http.assert_sent_count(1);
}

#[laravel::test(app = on)]
async fn what_the_browser_has_already_is_answered_with_an_empty_304(app: Application) {
    let http = met(&app, sent(&rain()));
    let first = app.get(PEAK).await;
    let etag = first.header("etag").expect("an ETag").to_owned();

    let again = app.get(PEAK).header("if-none-match", &etag).await;

    again
        .assert_status(304)
        .assert_header("etag", &etag)
        .assert_header("cache-control", "public, max-age=120")
        .assert_header_missing("set-cookie")
        .assert_header_missing("x-ratelimit-limit")
        .assert_header_missing("x-ratelimit-remaining");
    assert!(again.bytes().is_empty());
    http.assert_sent_count(1);
}

/// `max-age` is what is left of MET's copy. A copy that has expired is answered for ten minutes while MET cannot
/// be asked, with the `expires` that has passed, and after that there is none: old rain is worse than no word.
#[laravel::test(app = on)]
async fn an_old_nowcast_is_answered_for_ten_minutes_and_then_there_is_none(app: Application) {
    let http = met(&app, client::sequence().push(sent(&rain())).when_empty(500));
    app.get(PEAK)
        .await
        .assert_header("cache-control", "public, max-age=120");

    app.travel_to(time("2026-03-10T12:01:30Z"));
    app.get(PEAK).await.assert_header("cache-control", "public, max-age=30");
    http.assert_sent_count(1);

    app.travel_to(time("2026-03-10T12:11:59Z"));
    let stale = app.get(PEAK).await;

    stale
        .assert_ok()
        .assert_header("cache-control", "public, max-age=60")
        .assert_header_present("etag")
        .assert_header_missing("set-cookie");
    assert_eq!(stale.json()["expires"], "2026-03-10T12:02:00.000Z");
    http.assert_sent_count(2);

    app.travel_to(time("2026-03-10T12:12:01Z"));
    let gone = app.get(PEAK).await;

    refused(&gone, 503);
    assert_eq!(gone.json(), json!({ "message": "api.error.weather_unavailable" }));
}

#[laravel::test(app = on)]
async fn every_way_met_fails_is_a_503(app: Application) {
    for response in [
        FakeHandler::from(client::response().status(429)),
        client::response().status(403).into(),
        client::response().status(500).into(),
        // A `422` that is not about the area says nothing about the place.
        client::response().status(422).into(),
        client::response().body("not a nowcast").into(),
        client::failed_connection(),
    ] {
        // A `429` and a `403` pause every place: each case starts with nothing remembered.
        cache::flush().await.expect("an empty cache");
        let http = met(&app, response);

        let answer = app.get(PEAK).await;

        refused(&answer, 503);
        assert_eq!(answer.json(), json!({ "message": "api.error.weather_unavailable" }));
        http.assert_sent_count(1);
    }
}

#[laravel::test(app = on)]
async fn a_place_that_is_not_one_is_refused_before_anything_is_asked(app: Application) {
    let http = met(&app, sent(&rain()));
    let outside = json!({ "lat": ["api.error.out_of_range"], "lon": ["api.error.out_of_range"] });

    for (query, errors) in [
        (
            "",
            json!({ "lat": ["api.error.required"], "lon": ["api.error.required"] }),
        ),
        ("lat=north&lon=10", json!({ "lat": ["api.error.invalid"] })),
        ("lat=60&lon=-180.5", json!({ "lon": ["api.error.out_of_range"] })),
        // Outside Norway is refused, not answered as unseen.
        ("lat=55.68&lon=12.57", outside.clone()),
        ("lat=0&lon=0", outside),
    ] {
        let answer = app.get(format!("/api/weather/rain?{query}")).await;

        refused(&answer, 422);
        assert_eq!(answer.json()["errors"], errors, "{query}");
    }
    http.assert_sent_count(0);
}

/// The rain has a count of its own, so that asking for it takes nothing from the forecast, or the other way.
#[laravel::test(app = on)]
async fn an_address_may_ask_60_times_a_minute_apart_from_the_forecast(app: Application) {
    let http = met(&app, sent(&rain()));

    for _ in 0..60 {
        app.get(PEAK).await.assert_ok();
    }
    let refusal = app.get(PEAK).await;

    refused(&refusal, 429);
    refusal.assert_header_present("retry-after");
    assert_eq!(refusal.json(), json!({ "message": "account.error.throttled" }));
    http.assert_sent_count(1);
    // Refused for what is asked, not counted out: the forecast's own bucket is still empty.
    app.get("/api/weather").await.assert_status(422);
}

#[laravel::test]
async fn while_the_weather_is_off_there_is_no_such_route_and_nothing_is_sent(app: Application) {
    let http = client::fake().prevent_stray_requests();

    for path in [
        PEAK,
        "/api/weather/rain",
        "/api/weather/rain?lat=north",
        "/api/weather/rain?lat=78.22&lon=15.65",
    ] {
        refused(&app.get(path).await, 404);
    }
    http.assert_sent_count(0);
}

/// The answer's size before compression, with the 23 steps MET sends, half of them of two digits. It is what was
/// measured (366 bytes) plus about 0.5 %, so a bigger number is a decision, with its reason here.
#[laravel::test(app = on)]
async fn the_answer_stays_small(app: Application) {
    let rates: Vec<Option<f64>> = (0..23)
        .map(|step| Some(if step % 2 == 0 { 0.3 } else { 12.4 }))
        .collect();
    let _http = met(&app, sent(&document(time(FIRST), "ok", Some("heavysleet"), &rates)));

    let answer = app.get(PEAK).await;

    assert_eq!(answer.json()["rates"].as_array().map(Vec::len), Some(23));
    let size = answer.bytes().len();
    assert!(size <= 368, "{size} bytes");
}
