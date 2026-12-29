//! The flood and landslide warnings of `GET /api/warnings`, its shapes and its texts (`docs/app-api.md`,
//! "Warnings"; `src/support/warnings/areas.rs`): what is asked of NVE and of its map service, what an empty answer
//! means, and that a warning is never lost with its shape.
//!
//! **No test reaches NVE**: the client is faked with stray requests refused, behind a dead local proxy. The fixtures
//! are NVE's public answers for 8 and 9 August 2023, cut down to short lists of municipalities and thinned outlines.

#[path = "support/outside.rs"]
mod outside;

use laravel::foundation::ApplicationBuilder;
use laravel::http::client::{self, FakeHandler, HttpFake};
use laravel::testing::prelude::*;
use laravel::{cache, task};
use outside::time;
use serde_json::{Value, json};

const LIST: &str = "/api/warnings";

/// Two in the afternoon in Norway on the day of the storm Hans.
const NOON: &str = "2023-08-08T12:00:00Z";

const FLOOD: &str = "https://api01.nve.no/hydrology/forecast/flood/v1.0.10/api";
const LANDSLIDE: &str = "https://api01.nve.no/hydrology/forecast/landslide/v1.0.10/api";
const MAP: &str = "gis3.nve.no/map/rest/services/Mapservices/VARSEL_PUBLISERT/MapServer";

const FLOOD_NB: &str = include_str!("fixtures/warnings/flood-nb.json");
const FLOOD_EN: &str = include_str!("fixtures/warnings/flood-en.json");
const FLOOD_SHAPES: &str = include_str!("fixtures/warnings/flood-shapes.json");
const LANDSLIDE_NB: &str = include_str!("fixtures/warnings/landslide-nb.json");
const LANDSLIDE_EN: &str = include_str!("fixtures/warnings/landslide-en.json");
const LANDSLIDE_SHAPES: &str = include_str!("fixtures/warnings/landslide-shapes.json");

fn configure() -> ApplicationBuilder {
    outside::configure([("WARNINGS_ENABLED", "true")])
}

fn on() -> Application {
    configure().create()
}

fn parsed(text: &str) -> Value {
    serde_json::from_str(text).expect("JSON")
}

fn body(text: impl Into<String>) -> FakeHandler {
    client::response().body(text.into()).into()
}

/// What NVE and its map service answer. The avalanche forecast is down throughout: one source says nothing of another.
struct Nve {
    flood: FakeHandler,
    landslide: FakeHandler,
    flood_shapes: FakeHandler,
    landslide_shapes: FakeHandler,
}

impl Default for Nve {
    fn default() -> Self {
        Self {
            flood: body(FLOOD_NB),
            landslide: body(LANDSLIDE_NB),
            flood_shapes: body(FLOOD_SHAPES),
            landslide_shapes: body(LANDSLIDE_SHAPES),
        }
    }
}

impl Nve {
    /// Keep the handle: dropping it ends the fake.
    fn fake(self) -> HttpFake {
        client::fake()
            .with("api01.nve.no/hydrology/forecast/flood/*/Warning/1/*", self.flood)
            .with(
                "api01.nve.no/hydrology/forecast/landslide/*/Warning/1/*",
                self.landslide,
            )
            .with("api01.nve.no/hydrology/forecast/flood/*/Warning/2/*", body(FLOOD_EN))
            .with(
                "api01.nve.no/hydrology/forecast/landslide/*/Warning/2/*",
                body(LANDSLIDE_EN),
            )
            .with("api01.nve.no/hydrology/forecast/avalanche/*", 500)
            .with(&format!("{MAP}/1/query*"), self.flood_shapes)
            .with(&format!("{MAP}/0/query*"), self.landslide_shapes)
            .prevent_stray_requests()
    }
}

fn nve(app: &Application) -> HttpFake {
    app.travel_to(time(NOON));

    Nve::default().fake()
}

fn down() -> HttpFake {
    client::fake()
        .with("api01.nve.no/*", 500)
        .with(&format!("{MAP}/*"), 500)
        .prevent_stray_requests()
}

/// An address with its query as it was meant.
fn decoded(url: &str) -> String {
    let mut bytes = url.bytes();
    let mut plain = Vec::new();
    while let Some(byte) = bytes.next() {
        match byte {
            b'+' => plain.push(b' '),
            b'%' => {
                let code = [bytes.next().expect("a digit"), bytes.next().expect("a digit")];
                let code = std::str::from_utf8(&code).expect("ASCII");
                plain.push(u8::from_str_radix(code, 16).expect("a byte"));
            }
            byte => plain.push(byte),
        }
    }

    String::from_utf8(plain).expect("UTF-8")
}

/// What was asked of the map service.
fn queries(http: &HttpFake) -> Vec<String> {
    let mut urls: Vec<String> = http
        .sent()
        .iter()
        .filter(|request| request.url().contains(MAP))
        .map(|request| decoded(request.url()))
        .collect();
    urls.sort();

    urls
}

fn query(layer: u8, ids: &str) -> String {
    format!(
        "https://{MAP}/{layer}/query?where=varselID IN ({ids})&outFields=varselID&outSR=4326\
         &maxAllowableOffset=0.002&geometryPrecision=4&f=geojson"
    )
}

fn ids(list: &Value, source: &str) -> Vec<u64> {
    list[source]
        .as_array()
        .unwrap_or_else(|| panic!("no list of {source}: {list}"))
        .iter()
        .map(|warning| warning["id"].as_u64().expect("an id"))
        .collect()
}

#[laravel::test(app = on)]
async fn the_list_has_each_warning_with_its_level_time_and_area_and_the_hash_of_its_outlines(app: Application) {
    let http = nve(&app);

    let answer = app.get(LIST).await;

    answer.assert_ok().assert_header("cache-control", "public, max-age=60");
    let list = answer.json();
    // The avalanche forecast is down, and that says nothing of these.
    assert_eq!(list["sources"]["avalanche"], json!({ "state": "unavailable" }));
    for source in ["flood", "landslide"] {
        assert_eq!(list["sources"][source]["state"], "ok");
        assert_eq!(list["sources"][source]["fetched"], "2023-08-08T12:00:00.000Z");
        assert_eq!(list["sources"][source]["shapes"].as_str().map(str::len), Some(16));
    }
    // The first day first, the most serious of a day first. NVE's 07:00 to 06:59 are Norway's, two hours ahead in August.
    let warning = |id: u32, level: u8, area: &str| {
        json!({
            "id": id,
            "level": level,
            "from": "2023-08-08T05:00:00.000Z",
            "to": "2023-08-09T04:59:00.000Z",
            "area": area,
        })
    };
    // The area as NVE wrote it, capital or not.
    assert_eq!(
        list["flood"],
        json!([
            warning(525_543, 4, "Deler av Sør-Norge"),
            warning(525_537, 3, "deler av Sør-Norge"),
            warning(525_535, 2, "deler av Sør-Norge")
        ])
    );
    assert_eq!(ids(&list, "landslide"), [525_520, 525_514, 525_515, 525_914]);
    // Only the warnings that hold are asked for, each hazard's in its own layer, simplified by the query.
    assert_eq!(
        queries(&http),
        [
            query(0, "525514,525515,525520,525914"),
            query(1, "525535,525537,525543")
        ]
    );
    http.assert_sent(|request| request.url() == format!("{FLOOD}/Warning/1/2023-08-05/2023-08-10"));
    http.assert_sent(|request| request.url() == format!("{LANDSLIDE}/Warning/1/2023-08-05/2023-08-10"));
}

#[laravel::test(app = on)]
async fn the_outlines_are_multipolygons_by_the_warnings_number(app: Application) {
    let _http = nve(&app);
    let list = app.get(LIST).await.json();

    for (source, fixture) in [("flood", FLOOD_SHAPES), ("landslide", LANDSLIDE_SHAPES)] {
        let hash = list["sources"][source]["shapes"].as_str().expect("a hash");

        let answer = app.get(format!("/api/warnings/shapes/{hash}")).await;

        answer
            .assert_ok()
            .assert_header("content-type", "application/json")
            .assert_header("cache-control", "public, max-age=31536000, immutable");
        let shapes = answer.json();
        assert_eq!(shapes["type"], "FeatureCollection");
        let sent = parsed(fixture);
        let sent = sent["features"].as_array().expect("features");
        let features = shapes["features"].as_array().expect("features");
        assert_eq!(features.len(), sent.len());
        for feature in features {
            assert_eq!(feature["properties"], json!({}));
            assert_eq!(feature["geometry"]["type"], "MultiPolygon");
            let sent = sent
                .iter()
                .find(|sent| sent["properties"]["varselID"] == feature["id"])
                .expect("the warning NVE sent");
            let outline = &sent["geometry"]["coordinates"];
            let polygons = match sent["geometry"]["type"].as_str() {
                Some("Polygon") => json!([outline]),
                _ => outline.clone(),
            };
            assert_eq!(feature["geometry"]["coordinates"], polygons);
        }
    }
    app.get("/api/warnings/shapes/0123456789abcdef")
        .await
        .assert_not_found();
}

/// Every key and value NVE sent is in the answer, the times written again with their zone.
fn assert_whole(sent: &Value, answered: &Value, key: &str) {
    const TIMES: [&str; 9] = [
        "ValidFrom",
        "ValidTo",
        "NextWarningTime",
        "PublishTime",
        "FirstPublishTime",
        "CreatedTime",
        "DangerIncreaseDateTime",
        "DangerDecreaseDateTime",
        "DateTime",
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
            let moment = time(&format!("{sent}+02:00"));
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
    let _http = nve(&app);

    for (source, language, sent) in [
        ("flood", "nb", FLOOD_NB),
        ("flood", "en", FLOOD_EN),
        ("landslide", "nb", LANDSLIDE_NB),
        ("landslide", "en", LANDSLIDE_EN),
    ] {
        let answer = app.get(format!("/api/warnings/texts/{source}/{language}")).await;

        answer.assert_ok().assert_header("cache-control", "public, max-age=300");
        let texts = answer.json();
        assert_eq!(texts["state"], "ok");
        assert_whole(&parsed(sent), &texts["warnings"], source);
    }
    // Said outright, so that the comparison cannot agree with a mistake of its own.
    let texts = app.get("/api/warnings/texts/landslide/nb").await.json();
    let edited = &texts["warnings"][3];
    assert_eq!(edited["Id"], "525914");
    assert_eq!(edited["MicroBlogPostList"][0]["DateTime"], "2023-08-09T10:18:00.000Z");
    for address in ["/api/warnings/texts/flood/nn", "/api/warnings/texts/snow/nb"] {
        app.get(address).await.assert_not_found();
    }
}

#[laravel::test(app = on)]
async fn an_empty_answer_is_that_nothing_is_warned_and_no_outline_is_asked_for(app: Application) {
    app.travel_to(time(NOON));
    let http = Nve {
        flood: body("[]"),
        landslide: body("[]"),
        ..Nve::default()
    }
    .fake();

    let list = app.get(LIST).await.json();

    for source in ["flood", "landslide"] {
        assert_eq!(
            list["sources"][source],
            json!({ "state": "ok", "fetched": "2023-08-08T12:00:00.000Z" })
        );
        assert_eq!(list[source], json!([]));
    }
    assert_eq!(queries(&http), Vec::<String>::new());
    let texts = app.get("/api/warnings/texts/flood/nb").await.json();
    assert_eq!(
        texts,
        json!({ "state": "ok", "fetched": "2023-08-08T12:00:00.000Z", "warnings": [] })
    );
}

/// Levels 0 and 1 warn of nothing, and are not a warning.
#[laravel::test(app = on)]
async fn only_level_2_and_up_are_warnings(app: Application) {
    app.travel_to(time(NOON));
    let mut sent = parsed(FLOOD_NB);
    sent[0]["ActivityLevel"] = json!("1");
    sent[1]["ActivityLevel"] = json!("0");
    let _http = Nve {
        flood: body(sent.to_string()),
        ..Nve::default()
    }
    .fake();

    let list = app.get(LIST).await.json();

    assert_eq!(ids(&list, "flood"), [525_543]);
}

#[laravel::test(app = on)]
async fn an_answer_that_is_not_nves_is_a_source_that_failed_and_never_no_warnings(app: Application) {
    app.travel_to(time(NOON));
    let changed = |field: &str, value: Value| {
        let mut sent = parsed(FLOOD_NB);
        sent[1][field] = value;
        body(sent.to_string())
    };
    for flood in [
        FakeHandler::from(500),
        FakeHandler::from(404),
        body("null"),
        body("{}"),
        body(r#"{"Message":"No HTTP resource was found"}"#),
        body("<html></html>"),
        changed("ActivityLevel", json!("9")),
        changed("ActivityLevel", Value::Null),
        changed("Id", json!("x")),
        changed("ValidTo", json!("soon")),
        body(format!("[{}]", " ".repeat(4 * 1024 * 1024))),
    ] {
        cache::flush().await.expect("an empty cache");
        let _http = Nve {
            flood,
            ..Nve::default()
        }
        .fake();

        let answer = app.get(LIST).await;

        answer.assert_ok().assert_header("cache-control", "public, max-age=60");
        let list = answer.json();
        assert_eq!(list["sources"]["flood"], json!({ "state": "unavailable" }));
        assert_eq!(list.get("flood"), None);
        // The other source is as it was.
        assert_eq!(list["sources"]["landslide"]["state"], "ok");
        assert_eq!(ids(&list, "landslide").len(), 4);
        assert_eq!(
            app.get("/api/warnings/texts/flood/nb").await.json(),
            json!({ "state": "unavailable" })
        );
    }
}

/// NVE has not been seen to repeat a number: if it does, nothing that holds or is more serious is dropped with the
/// repeat.
#[laravel::test(app = on)]
async fn a_number_sent_twice_keeps_the_more_serious_warning_then_the_longer(app: Application) {
    app.travel_to(time(NOON));
    // The third of the fixture's: level 4, to 06:59 on the 9th.
    let first = parsed(FLOOD_NB)[2].clone();
    let other = |level: &str, to: &str, words: &str| {
        let mut warning = first.clone();
        warning["ActivityLevel"] = json!(level);
        warning["ValidTo"] = json!(to);
        warning["MainText"] = json!(words);
        warning
    };
    let lower = other("2", "2023-08-10T06:59:00", "Lower and longer.");
    let longer = other("4", "2023-08-10T06:59:00", "As serious and longer.");
    let shorter = other("4", "2023-08-08T22:00:00", "As serious and shorter.");
    let mut gone = other("4", "2023-08-08T06:59:00", "As serious and run out.");
    gone["ValidFrom"] = json!("2023-08-07T07:00:00");
    let kept = first["MainText"].as_str().expect("words");
    for (sent, level, words) in [
        (vec![&first, &first], 4, kept),
        (vec![&first, &lower], 4, kept),
        (vec![&lower, &first], 4, kept),
        (vec![&first, &longer], 4, "As serious and longer."),
        (vec![&longer, &first], 4, "As serious and longer."),
        (vec![&first, &shorter], 4, kept),
        (vec![&shorter, &first], 4, kept),
        // One that has run out never takes the place of one that holds, however serious it was.
        (vec![&gone, &lower], 2, "Lower and longer."),
        (vec![&lower, &gone], 2, "Lower and longer."),
    ] {
        cache::flush().await.expect("an empty cache");
        let _http = Nve {
            flood: body(serde_json::to_string(&sent).expect("JSON")),
            ..Nve::default()
        }
        .fake();

        let list = app.get(LIST).await.json();

        assert_eq!(ids(&list, "flood"), [525_543]);
        assert_eq!(list["flood"][0]["level"], level);
        let texts = app.get("/api/warnings/texts/flood/nb").await.json();
        assert_eq!(texts["warnings"].as_array().map(Vec::len), Some(1));
        assert_eq!(texts["warnings"][0]["MainText"], words);
    }
}

/// An outline's hash says no source: each is looked in without waiting for the one before it.
#[laravel::test(app = on)]
async fn the_shapes_of_a_hash_are_looked_up_in_every_source_side_by_side(app: Application) {
    let http = nve(&app);
    let list = app.get(LIST).await.json();
    let hash = list["sources"]["flood"]["shapes"].as_str().expect("a hash").to_owned();
    drop(http);
    cache::flush().await.expect("an empty cache");
    let http = nve(&app);

    app.get(format!("/api/warnings/shapes/{hash}")).await.assert_ok();

    // Found among the flood outlines, and the landslide warnings were not left waiting for that.
    http.assert_sent(|request| request.url().starts_with(LANDSLIDE));
}

/// An old empty answer says nothing about now: a warning may have been issued since.
#[laravel::test(app = on)]
async fn an_old_empty_answer_is_unavailable_and_an_old_warning_is_old_until_it_runs_out(app: Application) {
    app.travel_to(time(NOON));
    let http = Nve {
        flood: body("[]"),
        ..Nve::default()
    }
    .fake();
    app.get(LIST).await.assert_ok();
    drop(http);
    let http = down();

    app.travel_to(time("2023-08-08T12:11:00Z"));
    let list = app.get(LIST).await.json();

    assert_eq!(list["sources"]["flood"], json!({ "state": "unavailable" }));
    assert_eq!(list.get("flood"), None);
    assert_eq!(
        list["sources"]["landslide"],
        json!({ "state": "old", "fetched": "2023-08-08T12:00:00.000Z", "shapes": list["sources"]["landslide"]["shapes"] })
    );
    assert_eq!(ids(&list, "landslide").len(), 4);
    // NVE is left alone for a minute.
    let asked = http.sent().len();
    app.get(LIST).await.assert_ok();
    assert_eq!(http.sent().len(), asked);

    // The last of them runs out: unavailable, never an empty list.
    app.travel_to(time("2023-08-10T05:00:00Z"));
    let list = app.get(LIST).await.json();

    assert_eq!(list["sources"]["landslide"], json!({ "state": "unavailable" }));
    assert_eq!(list.get("landslide"), None);
}

#[laravel::test(app = on)]
async fn a_warning_that_has_run_out_is_left_out_and_yesterdays_holds_in_the_morning(app: Application) {
    let http = nve(&app);

    // Four in the morning on the 9th: yesterday's warnings hold until 06:59, and are asked for.
    app.travel_to(time("2023-08-09T02:00:00Z"));
    let list = app.get(LIST).await.json();
    assert_eq!(ids(&list, "flood").len(), 3);
    http.assert_sent(|request| request.url() == format!("{FLOOD}/Warning/1/2023-08-06/2023-08-11"));

    app.travel_to(time("2023-08-09T05:00:00Z"));
    let list = app.get(LIST).await.json();

    assert_eq!(list["sources"]["flood"]["state"], "ok");
    assert_eq!(list["flood"], json!([]));
    assert_eq!(list["sources"]["flood"].get("shapes"), None);
    assert_eq!(ids(&list, "landslide"), [525_914]);
    assert!(queries(&http).contains(&query(0, "525914")));
}

#[laravel::test(app = on)]
async fn a_warning_is_told_when_the_map_service_is_down_or_changed(app: Application) {
    app.travel_to(time(NOON));
    let one = |change: fn(&mut Value)| {
        let mut shapes = parsed(FLOOD_SHAPES);
        change(&mut shapes);
        body(shapes.to_string())
    };
    for flood_shapes in [
        FakeHandler::from(500),
        FakeHandler::from(404),
        body(r#"{"error":{"code":400,"message":"Unable to complete operation."}}"#),
        body("<html></html>"),
        body(r#"{"type":"FeatureCollection","features":[]}"#),
        one(|shapes| shapes["type"] = json!("Feature")),
        one(|shapes| shapes["features"][0]["properties"] = json!({ "id": 525_535 })),
        // A service that no longer narrows by the query answers with what was not asked for.
        one(|shapes| shapes["features"][0]["properties"] = json!({ "varselID": 1 })),
        one(|shapes| shapes["features"][0]["geometry"] = json!({ "type": "Point", "coordinates": [10.0, 60.0] })),
        one(|shapes| {
            shapes["features"][0]["geometry"] =
                json!({ "type": "Polygon", "coordinates": [[[10.0, 60.0], [11.0, 60.0]]] });
        }),
    ] {
        cache::flush().await.expect("an empty cache");
        let _http = Nve {
            flood_shapes,
            ..Nve::default()
        }
        .fake();

        let answer = app.get(LIST).await;

        answer.assert_ok().assert_header("cache-control", "public, max-age=60");
        let list = answer.json();
        assert_eq!(list["sources"]["flood"]["state"], "ok");
        assert_eq!(list["sources"]["flood"].get("shapes"), None);
        assert_eq!(ids(&list, "flood"), [525_543, 525_537, 525_535]);
        assert_eq!(list["sources"]["landslide"]["shapes"].as_str().map(str::len), Some(16));
    }
}

/// One warning without a shape keeps the others' shapes, and is asked for again.
#[laravel::test(app = on)]
async fn a_warning_with_no_shape_is_still_listed(app: Application) {
    app.travel_to(time(NOON));
    let mut shapes = parsed(FLOOD_SHAPES);
    shapes["features"].as_array_mut().expect("features").remove(0);
    shapes["features"][0]["geometry"] = Value::Null;
    let _http = Nve {
        flood_shapes: body(shapes.to_string()),
        ..Nve::default()
    }
    .fake();

    let answer = app.get(LIST).await;

    answer.assert_header("cache-control", "public, max-age=60");
    let list = answer.json();
    assert_eq!(ids(&list, "flood").len(), 3);
    let hash = list["sources"]["flood"]["shapes"].as_str().expect("a hash");
    let answered = app.get(format!("/api/warnings/shapes/{hash}")).await.json();
    assert_eq!(answered["features"].as_array().expect("features").len(), 1);
    assert_eq!(answered["features"][0]["id"], 525_543);
}

#[laravel::test(app = on)]
async fn many_callers_share_one_request_and_the_outlines_are_asked_again_after_ten_minutes(app: Application) {
    let http = nve(&app);

    let lists = task::join!(app.get(LIST), app.get(LIST), app.get(LIST));
    lists.0.assert_ok();
    lists.1.assert_ok();
    lists.2.assert_ok();

    assert_eq!(queries(&http).len(), 2);
    app.travel_to(time("2023-08-08T12:09:00Z"));
    app.get(LIST).await.assert_ok();
    assert_eq!(queries(&http).len(), 2);

    app.travel_to(time("2023-08-08T12:10:00Z"));
    app.get(LIST).await.assert_ok();
    assert_eq!(queries(&http).len(), 4);
}

/// The outlines of the warnings last seen serve while the map service is down.
#[laravel::test(app = on)]
async fn old_outlines_are_served_while_the_map_service_is_down(app: Application) {
    let http = nve(&app);
    let list = app.get(LIST).await.json();
    let hash = list["sources"]["flood"]["shapes"].as_str().expect("a hash").to_owned();
    drop(http);
    let _http = down();

    app.travel_to(time("2023-08-08T20:00:00Z"));

    let list = app.get(LIST).await.json();
    assert_eq!(list["sources"]["flood"]["state"], "old");
    assert_eq!(list["sources"]["flood"]["shapes"], hash.as_str());
    app.get(format!("/api/warnings/shapes/{hash}")).await.assert_ok();
}

/// What we add to NVE's: the list of the seven warnings of the fixtures (1 086 bytes) and their outlines (4 156 bytes
/// for both), plus about 0.5 %.
#[laravel::test(app = on)]
async fn the_list_and_the_outlines_stay_small(app: Application) {
    let _http = nve(&app);

    let list = app.get(LIST).await;
    let size = list.bytes().len();
    let list = list.json();
    let mut outlines = 0;
    for source in ["flood", "landslide"] {
        let hash = list["sources"][source]["shapes"].as_str().expect("a hash");
        outlines += app.get(format!("/api/warnings/shapes/{hash}")).await.bytes().len();
    }

    assert!(size <= 1_092, "{size} bytes of list");
    assert!(outlines <= 4_177, "{outlines} bytes of outlines");
}
