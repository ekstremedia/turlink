//! Trips over JSON: create one, send its points, end it, list, read, download, delete it and ask for the
//! code that opens its page, for the app under `/api` (a bearer token) and for the web map under `/account`
//! (the site's session) (`docs/app-api.md`, "Trips"; the handlers are
//! `src/http/handlers/api/{trips,trip_points,trip_gpx,trip_views}.rs`, the model `src/models/trip.rs`).
//!
//! Every behaviour is **one test that runs against both mounts** (`MOUNTS`): each mount gets its own
//! accounts (`Scene`), so nothing one mount does is seen by the other. The model's rules are tested
//! without HTTP in `tests/trips.rs`. Every person, track and code is made up; the one real place is the
//! fixture tile of the map (`tests/fixtures/tiles`), which holds the peak Besseggen.
//!
//! Two batches at once cannot be tested here: the test application runs each test in one transaction that is
//! never committed, so a row lock never has anything to wait for. It was checked once by hand against a real
//! database.

mod support;

use std::time::{Duration, Instant};

use app::models::{DeletedTrip, Trip, TripPoint, User};
use laravel::db::{self, FromRow};
use laravel::model::create;
use laravel::testing::prelude::*;
use laravel::testing::{TestRequest, TestResponse};
use laravel::time::ToSpan;
use serde_json::{Value, json};
use support::accounts::{PASSWORD, app_with_database_sessions};
use support::people::{assert_private, assert_refused};

/// 2025-12-18 10:00:00 UTC, the moment the contract's examples start.
const T0: i64 = 1_766_052_000_000;

/// The peak of the fixture tile.
const BESSEGGEN: (f64, f64) = (61.5042, 8.7316);

// ---------------------------------------------------------------------------------------------
// Mounts, people and requests
// ---------------------------------------------------------------------------------------------

/// The two ways in to the routes both mounts have.
#[derive(Clone, Copy, Debug)]
enum Mount {
    /// The app: `Authorization: Bearer`, no session, no cookie.
    Api,
    /// The web map: the site's session cookie, JSON answers.
    Account,
}

const MOUNTS: [Mount; 2] = [Mount::Api, Mount::Account];

impl Mount {
    fn path(self, route: &str) -> String {
        match self {
            Mount::Api => format!("/api{route}"),
            Mount::Account => format!("/account{route}"),
        }
    }

    /// Part of a made-up username: each mount has accounts of its own.
    fn tag(self) -> &'static str {
        match self {
            Mount::Api => "api",
            Mount::Account => "account",
        }
    }
}

/// What a device holds to prove who it is on a mount.
enum Credential {
    Token(String),
    Session(Box<TestResponse>),
}

impl Credential {
    fn on(&self, request: TestRequest) -> TestRequest {
        let request = request.header("accept", "application/json");

        match self {
            Credential::Token(token) => request.token(token),
            Credential::Session(login) => request.with_cookies_from(login),
        }
    }
}

async fn sign_in(app: &Application, mount: Mount, email: &str) -> Credential {
    match mount {
        Mount::Api => {
            let login = app
                .post("/api/auth/login")
                .json(json!({ "email": email, "password": PASSWORD, "device": "Pixel 9" }))
                .await;
            login.assert_ok();

            Credential::Token(login.json()["token"].as_str().expect("a token").to_owned())
        }
        Mount::Account => {
            let login = app
                .post("/login")
                .form([("email", email), ("password", PASSWORD)])
                .await;
            login.assert_redirect_to("/profile");

            Credential::Session(Box::new(login))
        }
    }
}

/// Which request to make.
#[derive(Clone, Copy)]
enum Method {
    Get,
    Put,
    Post,
    Patch,
    Delete,
}

/// A mount with two accounts signed in on it: Mari, who does things, and Kari, who is someone else.
struct Scene<'a> {
    app: &'a Application,
    mount: Mount,
    who: Credential,
    kari: User,
    other: Credential,
}

impl<'a> Scene<'a> {
    async fn on(app: &'a Application, mount: Mount) -> laravel::Result<Scene<'a>> {
        let tag = mount.tag();
        let mari = create!(User::factory() {
            username: format!("mari_{tag}"),
            email: format!("mari_{tag}@example.com"),
            password: PASSWORD,
        })
        .await?;
        let kari = create!(User::factory() {
            username: format!("kari_{tag}"),
            email: format!("kari_{tag}@example.com"),
            password: PASSWORD,
        })
        .await?;
        let who = sign_in(app, mount, &mari.email).await;
        let other = sign_in(app, mount, &kari.email).await;

        Ok(Scene {
            app,
            mount,
            who,
            kari,
            other,
        })
    }

    async fn send(
        &self,
        credential: Option<&Credential>,
        method: Method,
        route: &str,
        body: Option<Value>,
    ) -> TestResponse {
        let path = self.mount.path(route);
        let request = match method {
            Method::Get => self.app.get(path),
            Method::Put => self.app.put(path),
            Method::Post => self.app.post(path),
            Method::Patch => self.app.patch(path),
            Method::Delete => self.app.delete(path),
        };
        let request = match credential {
            Some(credential) => credential.on(request),
            None => request.header("accept", "application/json"),
        };

        match body {
            Some(body) => request.json(body).await,
            None => request.await,
        }
    }

    async fn get(&self, route: &str) -> TestResponse {
        self.send(Some(&self.who), Method::Get, route, None).await
    }

    async fn put(&self, route: &str, body: Value) -> TestResponse {
        self.send(Some(&self.who), Method::Put, route, Some(body)).await
    }

    async fn post(&self, route: &str, body: Value) -> TestResponse {
        self.send(Some(&self.who), Method::Post, route, Some(body)).await
    }

    async fn patch(&self, route: &str, body: Value) -> TestResponse {
        self.send(Some(&self.who), Method::Patch, route, Some(body)).await
    }

    async fn delete(&self, route: &str) -> TestResponse {
        self.send(Some(&self.who), Method::Delete, route, None).await
    }

    /// Creates a trip of Mari's and returns its `uuid`.
    async fn trip(&self) -> String {
        let uuid = laravel::str::uuid().to_string();
        let created = self
            .put(
                &format!("/trips/{uuid}"),
                json!({ "started_at_ms": T0, "utc_offset_s": 3600 }),
            )
            .await;
        created.assert_status(201);

        uuid
    }

    /// Creates a trip of Mari's with `count` points of `walk`.
    async fn trip_with(&self, count: i64) -> String {
        let uuid = self.trip().await;
        self.post(&format!("/trips/{uuid}/points"), json!({ "points": walk(0, count) }))
            .await
            .assert_ok();

        uuid
    }

    /// The same, ended an hour after it began.
    async fn ended_trip(&self, count: i64) -> String {
        let uuid = self.trip_with(count).await;
        self.patch(&format!("/trips/{uuid}"), json!({ "ended_at_ms": T0 + 3_600_000 }))
            .await
            .assert_ok();

        uuid
    }

    async fn summary(&self, uuid: &str) -> Value {
        let answer = self.get(&format!("/trips/{uuid}")).await;
        answer.assert_ok();

        answer.json()["trip"].clone()
    }
}

/// `count` points from number `from`, going north from 60 N, 10 E at about 11 m a step, one every five seconds,
/// climbing 1 m a step.
fn walk(from: i64, count: i64) -> Vec<Value> {
    (from..from + count)
        .map(|seq| {
            json!({ "seq": seq, "t": T0 + seq * 5_000, "lat": 60.0 + seq as f64 * 0.0001, "lon": 10.0, "ele": 800.0 + seq as f64 })
        })
        .collect()
}

/// Where point `seq` of a widening zigzag is, `(lat, lon)`. Splitting only at the farthest point would
/// take off one point at a time, so this reaches the core's depth limit.
fn zigzag(seq: i64) -> (f64, f64) {
    let side = if seq % 2 == 0 { -1.0 } else { 1.0 };

    (
        60.0 + seq as f64 * 0.000_005,
        10.0 + side * (20.0 + seq as f64 * 0.05) / 55_600.0,
    )
}

/// Does `request` with a task beside it on the same thread, and answers how long that task once waited for its turn:
/// what every other request on the thread waits while this one computes.
async fn longest_wait(request: impl Future<Output = TestResponse>) -> (TestResponse, Duration) {
    let done = std::cell::Cell::new(false);
    let beside = async {
        let (mut longest, mut last) = (Duration::ZERO, Instant::now());
        while !done.get() {
            tokio::time::sleep(Duration::from_millis(1)).await;
            longest = longest.max(last.elapsed());
            last = Instant::now();
        }
        longest
    };
    let (response, longest) = tokio::join!(
        async {
            let response = request.await;
            done.set(true);
            response
        },
        beside
    );

    (response, longest)
}

/// The longest waits of up to three goes of `request`, ending with the first below `enough`. A stall of a busy
/// machine can hold one go back; work done on the thread holds back every one.
/// A block on the first go only (an end of a not yet ended trip, or a first share) is not covered: a later quick
/// go passes it.
async fn waits_of<R: Future<Output = TestResponse>>(
    status: u16,
    enough: Duration,
    mut request: impl FnMut(i64) -> R,
) -> Vec<Duration> {
    let mut waits = Vec::new();
    for go in 0..3 {
        let (response, waited) = longest_wait(request(go)).await;
        response.assert_status(status);
        waits.push(waited);
        if waited < enough {
            break;
        }
    }

    waits
}

/// A walk of about a kilometre and a half past the peak of the fixture tile, east to west along its latitude.
fn past_besseggen(count: i64) -> Vec<Value> {
    (0..count)
        .map(|seq| json!({ "seq": seq, "t": T0 + seq * 5_000, "lat": BESSEGGEN.0, "lon": BESSEGGEN.1 - 0.01 + seq as f64 * 0.0005 }))
        .collect()
}

/// The application with no basemap to read: every lookup of a name fails.
fn app_without_a_basemap() -> Application {
    app::testing::configure()
        .with_env("TILES_PATH", "storage/no-such-tiles-directory")
        .create()
}

/// `2026-12-18T10:15:00.123Z`: UTC, milliseconds and a `Z`.
fn is_server_time(text: &str) -> bool {
    let shape = b"dddd-dd-ddTdd:dd:dd.dddZ";

    text.len() == shape.len()
        && text.bytes().zip(shape).all(|(byte, shape)| match shape {
            b'd' => byte.is_ascii_digit(),
            other => byte == *other,
        })
}

async fn count(sql_count: laravel::Result<Option<i64>>) -> i64 {
    sql_count.expect("the rows can be counted").unwrap_or_default()
}

/// Every number of a JSON value as a float, so that `4` from the database and `4.0` written in a test are the
/// same number.
fn numeric(value: &Value) -> Value {
    match value {
        Value::Number(number) => json!(number.as_f64()),
        Value::Array(items) => Value::Array(items.iter().map(numeric).collect()),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, value)| (key.clone(), numeric(value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

async fn points_stored(uuid: &str) -> i64 {
    count(
        db::query!("SELECT count(*) FROM trip_points p JOIN trips t ON t.id = p.trip_id WHERE t.uuid::text = {uuid}")
            .select_one_as::<i64>()
            .await,
    )
    .await
}

// ---------------------------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn creating_a_trip_answers_201_and_a_repeat_200_with_the_current_summary(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = laravel::str::uuid().to_string();

        let created = scene
            .put(
                &format!("/trips/{uuid}"),
                json!({ "started_at_ms": T0, "activity": "walking", "utc_offset_s": 3600 }),
            )
            .await;

        created.assert_status(201);
        assert_private(&created, "created");
        if matches!(mount, Mount::Api) {
            created.assert_header_missing("set-cookie");
        }
        let trip = created.json()["trip"].clone();
        assert!(
            is_server_time(trip["updated_at"].as_str().unwrap_or_default()),
            "{trip}"
        );
        assert_eq!(
            trip,
            json!({
                "uuid": uuid, "activity": "walking", "started_at_ms": T0, "utc_offset_s": 3600,
                "totals": { "point_count": 0, "distance_m": 0.0, "duration_s": 0.0 },
                "next_seq": 0, "in_stats": true, "access": "owner", "updated_at": trip["updated_at"],
            }),
            "{mount:?}: absent, not null: no name, no end, no box"
        );

        // Points move the summary; the repeat answers what it is now, and its body counts for nothing.
        scene
            .post(&format!("/trips/{uuid}/points"), json!({ "points": walk(0, 3) }))
            .await
            .assert_ok();
        let again = scene
            .put(
                &format!("/trips/{uuid}"),
                json!({ "started_at_ms": T0 + 99_000, "utc_offset_s": -3600 }),
            )
            .await;

        again.assert_ok();
        assert_private(&again, "repeated");
        let current = again.json()["trip"].clone();
        assert_eq!(current["next_seq"], 3, "{mount:?}");
        assert_eq!(current["started_at_ms"], T0);
        assert_eq!(current["utc_offset_s"], 3600);
        assert_eq!(current["totals"]["point_count"], 3);
        let trips = scene.get("/trips").await.json()["trips"]
            .as_array()
            .expect("trips")
            .len();
        assert_eq!(trips, 1, "{mount:?}: a repeat makes no second trip");
    }

    Ok(())
}

#[laravel::test]
async fn a_trip_that_is_wrong_is_refused_with_a_key_and_nothing_is_made(app: Application) -> laravel::Result<()> {
    let day = 24 * 3_600_000;
    let tomorrow_and_more = laravel::now().timestamp().as_millisecond() + 2 * day;
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let cases = [
            (json!({}), "started_at_ms", "api.error.required"),
            (json!({ "started_at_ms": null }), "started_at_ms", "api.error.required"),
            (
                json!({ "started_at_ms": 1_577_836_799_999_i64 }),
                "started_at_ms",
                "api.error.out_of_range",
            ),
            (
                json!({ "started_at_ms": tomorrow_and_more }),
                "started_at_ms",
                "api.error.out_of_range",
            ),
            (
                json!({ "started_at_ms": "yesterday" }),
                "started_at_ms",
                "api.error.invalid",
            ),
            (
                json!({ "started_at_ms": T0, "activity": "running" }),
                "activity",
                "api.error.invalid",
            ),
            (
                json!({ "started_at_ms": T0, "utc_offset_s": 50_401 }),
                "utc_offset_s",
                "api.error.out_of_range",
            ),
            (
                json!({ "started_at_ms": T0, "utc_offset_s": -50_401 }),
                "utc_offset_s",
                "api.error.out_of_range",
            ),
        ];

        for (body, field, key) in cases {
            let uuid = laravel::str::uuid();
            let answer = scene.put(&format!("/trips/{uuid}"), body.clone()).await;

            assert_refused(&answer, field, key, &format!("{mount:?} {body}"));
            assert!(
                Trip::with_uuid(uuid).await?.is_none(),
                "{mount:?} {body}: nothing was made"
            );
        }
        // The limits themselves are fine.
        for offset in [-50_400, 50_400] {
            let uuid = laravel::str::uuid();
            scene
                .put(
                    &format!("/trips/{uuid}"),
                    json!({ "started_at_ms": 1_577_836_800_000_i64, "utc_offset_s": offset }),
                )
                .await
                .assert_status(201);
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_path_that_is_not_a_lower_case_version_4_uuid_is_a_404_on_every_route(
    app: Application,
) -> laravel::Result<()> {
    let v7 = laravel::str::uuid7().to_string();
    let upper = laravel::str::uuid().to_string().to_uppercase();
    let no_hyphens = laravel::str::uuid().simple().to_string();
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        for uuid in [
            v7.as_str(),
            upper.as_str(),
            no_hyphens.as_str(),
            "not-a-uuid",
            // Not "lines", "heat" or "shared": those are routes of their own.
            "line",
            "42",
        ] {
            let body = || {
                Some(json!({
                    "started_at_ms": T0, "points": walk(0, 1), "revision": "a".repeat(64),
                    "name": "Fixture", "ended_at_ms": T0 + 180_000, "from_seq": 0
                }))
            };
            for (method, route, with_body) in [
                (Method::Put, format!("/trips/{uuid}"), true),
                (Method::Get, format!("/trips/{uuid}"), false),
                (Method::Get, format!("/trips/{uuid}?revision=1"), false),
                (Method::Get, format!("/trips/{uuid}/unshared"), false),
                (Method::Post, format!("/trips/{uuid}/unshared/points"), true),
                (Method::Patch, format!("/trips/{uuid}/unshared"), true),
                (Method::Delete, format!("/trips/{uuid}/unshared"), true),
                (Method::Patch, format!("/trips/{uuid}"), true),
                (Method::Delete, format!("/trips/{uuid}"), false),
                (Method::Post, format!("/trips/{uuid}/points"), true),
                (Method::Delete, format!("/trips/{uuid}/points?ranges=0-1"), false),
                (Method::Get, format!("/trips/{uuid}/gpx"), false),
                (Method::Post, format!("/trips/{uuid}/view"), false),
                (Method::Post, format!("/trips/{uuid}/trim"), true),
            ] {
                let answer = scene
                    .send(Some(&scene.who), method, &route, if with_body { body() } else { None })
                    .await;

                assert_eq!(answer.status().as_u16(), 404, "{mount:?} {route}: {}", answer.text());
                assert_private(&answer, &route);
            }
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_request_with_no_credential_is_a_401_with_a_key_on_every_route(app: Application) -> laravel::Result<()> {
    let uuid = laravel::str::uuid();
    for mount in MOUNTS {
        for (method, route) in [
            (Method::Get, "/trips".to_owned()),
            (Method::Put, format!("/trips/{uuid}")),
            (Method::Get, format!("/trips/{uuid}")),
            (Method::Patch, format!("/trips/{uuid}")),
            (Method::Delete, format!("/trips/{uuid}")),
            (Method::Post, format!("/trips/{uuid}/points")),
            (Method::Get, format!("/trips/{uuid}?revision=1&fields=seq")),
            (Method::Get, format!("/trips/{uuid}/unshared")),
            (Method::Post, format!("/trips/{uuid}/unshared/points")),
            (Method::Patch, format!("/trips/{uuid}/unshared")),
            (Method::Delete, format!("/trips/{uuid}/unshared")),
            (Method::Delete, format!("/trips/{uuid}/points?ranges=0-1")),
            (Method::Get, format!("/trips/{uuid}/gpx")),
            (Method::Post, format!("/trips/{uuid}/view")),
            (Method::Post, format!("/trips/{uuid}/trim")),
        ] {
            let path = mount.path(&route);
            let request = match method {
                Method::Get => app.get(path),
                Method::Put => app.put(path),
                Method::Post => app.post(path),
                Method::Patch => app.patch(path),
                Method::Delete => app.delete(path),
            };
            let answer = request.header("accept", "application/json").await;

            assert_eq!(answer.status().as_u16(), 401, "{mount:?} {route}");
            assert_eq!(
                answer.json(),
                json!({ "message": "api.error.unauthenticated" }),
                "{mount:?} {route}"
            );
            assert_private(&answer, &route);
            // The site's session mount may hand a guest its XSRF cookie; the app's mount never sets one.
            if matches!(mount, Mount::Api) {
                answer.assert_header_missing("set-cookie");
            }
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Another account's trip
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn another_accounts_trip_is_a_404_on_every_route_and_is_not_changed(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(10).await;
        let before = scene.summary(&uuid).await;
        let kari = Some(&scene.other);

        for (method, route, body) in [
            (
                Method::Put,
                format!("/trips/{uuid}"),
                Some(json!({ "started_at_ms": T0 })),
            ),
            (Method::Get, format!("/trips/{uuid}"), None),
            (
                Method::Patch,
                format!("/trips/{uuid}"),
                Some(json!({ "name": "Min", "ended_at_ms": T0 + 1_000 })),
            ),
            (Method::Delete, format!("/trips/{uuid}"), None),
            (
                Method::Post,
                format!("/trips/{uuid}/points"),
                Some(json!({ "points": walk(10, 2) })),
            ),
            (Method::Delete, format!("/trips/{uuid}/points?ranges=0-5"), None),
            (Method::Get, format!("/trips/{uuid}/gpx"), None),
            (Method::Post, format!("/trips/{uuid}/view"), None),
            (
                Method::Post,
                format!("/trips/{uuid}/trim"),
                Some(json!({ "from_seq": 2, "to_seq": 5 })),
            ),
        ] {
            let answer = scene.send(kari, method, &route, body).await;

            assert_eq!(answer.status().as_u16(), 404, "{mount:?} {route}: {}", answer.text());
            assert_private(&answer, &route);
            assert!(
                !answer.text().contains(&uuid),
                "{mount:?} {route}: the answer does not name the trip"
            );
        }

        let hers = scene.send(kari, Method::Get, "/trips", None).await;
        hers.assert_ok();
        assert_eq!(
            hers.json()["trips"],
            json!([]),
            "{mount:?}: another account's trips are not listed"
        );
        assert_eq!(
            scene.summary(&uuid).await,
            before,
            "{mount:?}: nothing about the trip changed"
        );
        assert_eq!(points_stored(&uuid).await, 10);
        assert!(!DeletedTrip::exists_for(scene.kari.id, laravel::str::Uuid::parse_str(&uuid).expect("a uuid")).await?);
    }

    Ok(())
}

/// What the contract says ("Refusals"): the body's rules run before the trip is looked up, so a body
/// that is wrong is a `422` **even for a trip that is not the account's** (it says nothing about whether the
/// trip exists), and a path that is not a trip's `uuid` is a `404` only when the body is fine. The same for
/// `ranges` of the delete and the query of a read.
#[laravel::test]
async fn a_bad_body_is_a_422_before_the_trip_is_looked_up_and_a_good_one_on_another_trip_is_a_404(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(10).await;
        let before = scene.summary(&uuid).await;
        let kari = Some(&scene.other);
        let not_a_uuid = "not-a-uuid";

        for (target, label) in [
            (uuid.as_str(), "another account's trip"),
            (not_a_uuid, "a path that is no trip"),
        ] {
            for (method, route, body, field, key) in [
                (
                    Method::Put,
                    format!("/trips/{target}"),
                    Some(json!({})),
                    "started_at_ms",
                    "api.error.required",
                ),
                (
                    Method::Patch,
                    format!("/trips/{target}"),
                    Some(json!({ "name": "" })),
                    "name",
                    "api.error.invalid",
                ),
                (
                    Method::Post,
                    format!("/trips/{target}/points"),
                    Some(json!({ "points": [] })),
                    "points",
                    "api.error.required",
                ),
                (
                    Method::Delete,
                    format!("/trips/{target}/points?ranges=5-3"),
                    None,
                    "ranges",
                    "api.error.invalid",
                ),
                (
                    Method::Get,
                    format!("/trips/{target}?fields=password"),
                    None,
                    "fields",
                    "api.error.invalid",
                ),
                (
                    Method::Post,
                    format!("/trips/{target}/trim"),
                    Some(json!({ "from_seq": 5, "to_seq": 5 })),
                    "to_seq",
                    "api.error.invalid",
                ),
            ] {
                let answer = scene.send(kari, method, &route, body).await;

                assert_refused(&answer, field, key, &format!("{mount:?} {label} {route}"));
            }
        }

        // The same requests with nothing wrong in them are the 404s of "Another account's trip".
        for (method, route, body) in [
            (
                Method::Put,
                format!("/trips/{uuid}"),
                Some(json!({ "started_at_ms": T0 })),
            ),
            (Method::Patch, format!("/trips/{uuid}"), Some(json!({ "name": "Min" }))),
            (
                Method::Post,
                format!("/trips/{uuid}/points"),
                Some(json!({ "points": walk(10, 1) })),
            ),
            (Method::Delete, format!("/trips/{uuid}/points?ranges=0-3"), None),
            (Method::Get, format!("/trips/{uuid}?fields=seq"), None),
            (
                Method::Post,
                format!("/trips/{uuid}/trim"),
                Some(json!({ "from_seq": 5 })),
            ),
            (
                Method::Put,
                format!("/trips/{not_a_uuid}"),
                Some(json!({ "started_at_ms": T0 })),
            ),
        ] {
            let answer = scene.send(kari, method, &route, body).await;

            assert_eq!(answer.status().as_u16(), 404, "{mount:?} {route}: {}", answer.text());
        }
        assert_eq!(scene.summary(&uuid).await, before, "{mount:?}: nothing changed");
        assert_eq!(points_stored(&uuid).await, 10);
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Points
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_batch_is_stored_and_folded_into_the_trip_and_a_repeat_changes_nothing(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let route = format!("/trips/{uuid}/points");

        let first = scene.post(&route, json!({ "points": walk(0, 4) })).await;

        first.assert_ok();
        assert_private(&first, "a batch");
        if matches!(mount, Mount::Api) {
            first.assert_header_missing("set-cookie");
        }
        assert_eq!(first.json(), json!({ "accepted": 4, "next_seq": 4 }), "{mount:?}");
        let running = scene.summary(&uuid).await;
        assert_eq!(running["next_seq"], 4);
        assert_eq!(running["totals"]["point_count"], 4);
        assert_eq!(running["totals"]["duration_s"], 15.0);
        let distance = running["totals"]["distance_m"].as_f64().expect("a distance");
        assert!(distance > 33.0 && distance < 34.0, "{distance}");
        let bbox: Vec<f64> = running["bbox"]
            .as_array()
            .expect("a box")
            .iter()
            .map(|edge| edge.as_f64().expect("degrees"))
            .collect();
        assert!(
            bbox[0] == 10.0 && bbox[1] == 60.0 && bbox[2] == 10.0 && (bbox[3] - 60.0003).abs() < 1e-9,
            "{mount:?}: the box of what is there: {bbox:?}"
        );
        // While recording, only the running numbers are there: the rest is unknown, so absent.
        for key in [
            "ascent_m",
            "descent_m",
            "highest_m",
            "lowest_m",
            "moving_time_s",
            "pause_time_s",
            "average_moving_speed_mps",
        ] {
            assert!(running["totals"].get(key).is_none(), "{key}");
        }
        assert!(running.get("name").is_none() && running.get("ended_at_ms").is_none());

        let again = scene.post(&route, json!({ "points": walk(0, 4) })).await;

        again.assert_ok();
        assert_eq!(
            again.json(),
            json!({ "accepted": 0, "next_seq": 4 }),
            "{mount:?}: the same next_seq as the first time"
        );
        assert_eq!(
            scene.summary(&uuid).await,
            running,
            "{mount:?}: a repeat changes nothing"
        );
        assert_eq!(points_stored(&uuid).await, 4);
    }

    Ok(())
}

#[laravel::test]
async fn a_batch_that_overlaps_adds_only_the_new_points_and_one_that_skips_ahead_is_a_409(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip_with(4).await;
        let route = format!("/trips/{uuid}/points");

        let overlap = scene.post(&route, json!({ "points": walk(2, 5) })).await;
        overlap.assert_ok();
        assert_eq!(overlap.json(), json!({ "accepted": 3, "next_seq": 7 }), "{mount:?}");

        let gap = scene.post(&route, json!({ "points": walk(9, 2) })).await;
        gap.assert_status(409);
        assert_private(&gap, "a gap");
        assert_eq!(
            gap.json(),
            json!({ "message": "api.error.trip_seq_gap", "next_seq": 7 }),
            "{mount:?}"
        );
        assert_eq!(points_stored(&uuid).await, 7, "nothing of a batch with a gap is stored");

        // The device starts again from `next_seq`, and goes on.
        scene.post(&route, json!({ "points": walk(7, 2) })).await.assert_ok();
        assert_eq!(scene.summary(&uuid).await["next_seq"], 9);
    }

    Ok(())
}

#[laravel::test]
async fn five_hundred_points_are_one_batch_and_five_hundred_and_one_are_refused(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let route = format!("/trips/{uuid}/points");

        let too_many = scene.post(&route, json!({ "points": walk(0, 501) })).await;
        assert_refused(&too_many, "points", "api.error.out_of_range", &format!("{mount:?} 501"));
        assert_eq!(points_stored(&uuid).await, 0);

        let full = scene.post(&route, json!({ "points": walk(0, 500) })).await;
        full.assert_ok();
        assert_eq!(full.json(), json!({ "accepted": 500, "next_seq": 500 }), "{mount:?}");
        assert_eq!(points_stored(&uuid).await, 500);
        assert_eq!(scene.summary(&uuid).await["totals"]["point_count"], 500);
    }

    Ok(())
}

#[laravel::test]
async fn a_batch_that_is_wrong_in_itself_names_its_key_and_stores_nothing(app: Application) -> laravel::Result<()> {
    let tomorrow_and_more = laravel::now().timestamp().as_millisecond() + 2 * 24 * 3_600_000;
    let with = |key: &str, value: Value| {
        let mut point = walk(0, 1).remove(0);
        point[key] = value;
        json!({ "points": [point] })
    };
    let without = |key: &str| {
        let mut point = walk(0, 1).remove(0);
        point.as_object_mut().expect("an object").remove(key);
        json!({ "points": [point] })
    };
    let cases = [
        // The batch or a number: the device drops nothing and reads `next_seq` again.
        (json!({}), "points", "api.error.required"),
        (json!({ "points": [] }), "points", "api.error.required"),
        (json!({ "points": null }), "points", "api.error.required"),
        (json!({ "points": {} }), "points", "api.error.required"),
        (json!({ "points": 5 }), "points", "api.error.invalid"),
        (json!({ "points": "text" }), "points", "api.error.invalid"),
        (json!({ "points": { "seq": 0 } }), "points", "api.error.invalid"),
        (json!({ "points": walk(0, 501) }), "points", "api.error.out_of_range"),
        (
            json!({ "points": [walk(0, 1)[0].clone(), walk(2, 1)[0].clone()] }),
            "points.1.seq",
            "api.error.invalid",
        ),
        (
            json!({ "points": [walk(1, 1)[0].clone(), walk(0, 1)[0].clone()] }),
            "points.1.seq",
            "api.error.invalid",
        ),
        (
            json!({ "points": [walk(0, 1)[0].clone(), walk(0, 1)[0].clone()] }),
            "points.1.seq",
            "api.error.invalid",
        ),
        (with("seq", json!(-1)), "points.0.seq", "api.error.out_of_range"),
        (with("seq", json!(2_000_001)), "points.0.seq", "api.error.out_of_range"),
        (without("seq"), "points.0.seq", "api.error.required"),
        // A field of one point: that point is bad and stays bad.
        (without("t"), "points.0.t", "api.error.required"),
        (without("lat"), "points.0.lat", "api.error.required"),
        (without("lon"), "points.0.lon", "api.error.required"),
        (with("lat", json!(null)), "points.0.lat", "api.error.required"),
        (
            with("t", json!(1_577_836_799_999_i64)),
            "points.0.t",
            "api.error.out_of_range",
        ),
        (
            with("t", json!(tomorrow_and_more)),
            "points.0.t",
            "api.error.out_of_range",
        ),
        (with("lat", json!(90.000_001)), "points.0.lat", "api.error.out_of_range"),
        (
            with("lat", json!(-90.000_001)),
            "points.0.lat",
            "api.error.out_of_range",
        ),
        (
            with("lon", json!(180.000_001)),
            "points.0.lon",
            "api.error.out_of_range",
        ),
        (with("lon", json!(-181)), "points.0.lon", "api.error.out_of_range"),
        (with("lat", json!("north")), "points.0.lat", "api.error.invalid"),
        (with("t", json!(1.5)), "points.0.t", "api.error.invalid"),
        (with("ele", json!(9000.5)), "points.0.ele", "api.error.out_of_range"),
        (with("ele", json!(-500.5)), "points.0.ele", "api.error.out_of_range"),
        (with("h_acc", json!(-0.1)), "points.0.h_acc", "api.error.out_of_range"),
        (
            with("v_acc", json!(10_000.1)),
            "points.0.v_acc",
            "api.error.out_of_range",
        ),
        (with("speed", json!(350.1)), "points.0.speed", "api.error.out_of_range"),
        (
            with("bearing", json!(360)),
            "points.0.bearing",
            "api.error.out_of_range",
        ),
        (with("compass", json!(-1)), "points.0.compass", "api.error.out_of_range"),
        (
            with("pressure", json!(299.9)),
            "points.0.pressure",
            "api.error.out_of_range",
        ),
        (
            with("pressure", json!(1100.1)),
            "points.0.pressure",
            "api.error.out_of_range",
        ),
        (
            with("steps", json!(10_000_001)),
            "points.0.steps",
            "api.error.out_of_range",
        ),
        (
            with("battery", json!(101)),
            "points.0.battery",
            "api.error.out_of_range",
        ),
        (
            with("battery_temp", json!(100.1)),
            "points.0.battery_temp",
            "api.error.out_of_range",
        ),
        (
            with("charging", json!("maybe")),
            "points.0.charging",
            "api.error.invalid",
        ),
        (
            with("net_transport", json!("satellite")),
            "points.0.net_transport",
            "api.error.invalid",
        ),
        (with("net_type", json!("6g")), "points.0.net_type", "api.error.invalid"),
        (
            with("net_signal_dbm", json!(1)),
            "points.0.net_signal_dbm",
            "api.error.out_of_range",
        ),
        (
            with("net_signal_dbm", json!(-151)),
            "points.0.net_signal_dbm",
            "api.error.out_of_range",
        ),
        (
            with("detected_activity", json!("flying")),
            "points.0.detected_activity",
            "api.error.invalid",
        ),
        (
            with("satellites", json!(101)),
            "points.0.satellites",
            "api.error.out_of_range",
        ),
        (
            with("new_segment", json!(7)),
            "points.0.new_segment",
            "api.error.invalid",
        ),
    ];
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;

        for (body, field, key) in &cases {
            let answer = scene.post(&format!("/trips/{uuid}/points"), body.clone()).await;

            assert_refused(&answer, field, key, &format!("{mount:?} {field}"));
        }
        assert_eq!(
            points_stored(&uuid).await,
            0,
            "{mount:?}: a refused batch stores nothing"
        );
        assert_eq!(scene.summary(&uuid).await["next_seq"], 0);
    }

    Ok(())
}

#[laravel::test]
async fn the_edges_of_every_range_are_accepted(app: Application) -> laravel::Result<()> {
    let now_and_a_day = laravel::now().timestamp().as_millisecond() + 24 * 3_600_000 - 60_000;
    let edges = json!([
        { "seq": 0, "t": 1_577_836_800_000_i64, "lat": -90, "lon": -180, "ele": -500, "h_acc": 0, "v_acc": 10_000, "speed": 350,
          "bearing": 0, "compass": 359.9, "pressure": 300, "steps": 0, "battery": 0, "charging": false, "battery_temp": -50,
          "net_transport": "none", "net_metered": false, "net_roaming": false, "net_validated": false, "net_type": "2g",
          "net_signal_dbm": -150, "detected_activity": "unknown", "satellites": 0, "new_segment": false },
        { "seq": 1, "t": now_and_a_day, "lat": 90, "lon": 180, "ele": 9000, "h_acc": 10_000, "v_acc": 0, "speed": 0,
          "bearing": 359.9, "compass": 0, "pressure": 1100, "steps": 10_000_000, "battery": 100, "charging": true, "battery_temp": 100,
          "net_transport": "cellular", "net_metered": true, "net_roaming": true, "net_validated": true, "net_type": "5g",
          "net_signal_dbm": 0, "detected_activity": "vehicle", "satellites": 100, "new_segment": true },
        { "seq": 2_000_000, "t": now_and_a_day, "lat": 0, "lon": 0 },
    ]);
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;

        let sent = scene
            .post(&format!("/trips/{uuid}/points"), json!({ "points": edges }))
            .await;

        // The last one skips ahead of the numbering, which is the server's to refuse, not the point's.
        assert_eq!(sent.status().as_u16(), 422, "{mount:?}: {}", sent.text());
        assert_eq!(
            sent.json()["errors"],
            json!({ "points.2.seq": ["api.error.invalid"] }),
            "{mount:?}"
        );
        let sent = scene
            .post(
                &format!("/trips/{uuid}/points"),
                json!({ "points": &edges.as_array().expect("a list")[..2] }),
            )
            .await;
        sent.assert_ok();
        assert_eq!(sent.json(), json!({ "accepted": 2, "next_seq": 2 }), "{mount:?}");
    }

    Ok(())
}

#[laravel::test]
async fn every_sensor_is_stored_and_read_back_and_unknown_keys_are_not_kept(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let point = json!({
            "seq": 0, "t": T0, "lat": 60.1, "lon": 10.2, "ele": 803.5, "h_acc": 4.0, "v_acc": 2.5, "speed": 1.3,
            "bearing": 91.5, "compass": 12.0, "pressure": 912.4, "steps": 1234, "battery": 83, "charging": true,
            "battery_temp": 31.5, "net_transport": "cellular", "net_metered": true, "net_roaming": false,
            "net_validated": true, "net_type": "4g", "net_signal_dbm": -97, "detected_activity": "walking",
            "satellites": 14, "new_segment": false,
            // What no one may keep: the contract lists none of these, and the server ignores them.
            "ssid": "HomeNet", "bssid": "aa:bb:cc:dd:ee:ff", "operator": "Telenor", "cell_id": 4711, "mac": "00:11:22:33:44:55",
        });
        let bare = json!({ "seq": 1, "t": T0 + 5_000, "lat": 60.1001, "lon": 10.2 });

        scene
            .post(
                &format!("/trips/{uuid}/points"),
                json!({ "points": [point.clone(), bare] }),
            )
            .await
            .assert_ok();

        let fields = "seq,h_acc,v_acc,speed,bearing,compass,pressure,steps,battery,charging,battery_temp,net_transport,net_metered,net_roaming,net_validated,net_type,net_signal_dbm,detected_activity,satellites";
        let read = scene.get(&format!("/trips/{uuid}?fields={fields}")).await;
        read.assert_ok();
        let track = read.json()["track"].clone();
        for key in fields.split(',') {
            assert_eq!(numeric(&track[key][0]), numeric(&point[key]), "{mount:?} {key}");
            if key != "seq" {
                assert_eq!(
                    track[key][1],
                    Value::Null,
                    "{mount:?} {key}: unknown is null in the array"
                );
            }
        }
        // Nothing of what was not listed has a column, so nothing of it can be read back.
        let columns = db::query!("SELECT column_name FROM information_schema.columns WHERE table_name = 'trip_points'")
            .select_as::<String>()
            .await?;
        for forbidden in ["ssid", "bssid", "operator", "cell_id", "mac", "imei", "phone_number"] {
            assert!(!columns.iter().any(|column| column == forbidden), "{forbidden}");
        }
        assert_refused(
            &scene.get(&format!("/trips/{uuid}?fields=ssid")).await,
            "fields",
            "api.error.invalid",
            "an unknown field",
        );
    }

    Ok(())
}

#[laravel::test]
async fn points_after_the_end_are_stored_and_the_numbers_and_the_name_are_computed_again(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let route = format!("/trips/{uuid}");
        scene
            .post(&format!("{route}/points"), json!({ "points": past_besseggen(20) }))
            .await
            .assert_ok();
        let ended = scene.patch(&route, json!({ "ended_at_ms": T0 + 100_000 })).await;
        ended.assert_ok();
        let before = ended.json()["trip"].clone();
        assert_eq!(before["name"], "Besseggen 18. des.", "{mount:?}");

        // A drain that outlived the stop button: the walk goes on, away from the peak.
        let late: Vec<Value> = (20..40)
            .map(|seq| json!({ "seq": seq, "t": T0 + seq * 5_000, "lat": BESSEGGEN.0, "lon": BESSEGGEN.1 - 0.01 + seq as f64 * 0.0005, "ele": 1000.0 }))
            .collect();
        let sent = scene.post(&format!("{route}/points"), json!({ "points": late })).await;

        sent.assert_ok();
        assert_eq!(sent.json(), json!({ "accepted": 20, "next_seq": 40 }), "{mount:?}");
        let after = scene.summary(&uuid).await;
        assert_eq!(after["totals"]["point_count"], 40);
        assert!(after["totals"]["distance_m"].as_f64() > before["totals"]["distance_m"].as_f64());
        assert_eq!(
            after["totals"]["highest_m"], 1000.0,
            "every number of the core is there, computed again"
        );
        assert_eq!(
            after["ended_at_ms"], before["ended_at_ms"],
            "the end is the person's, points do not move it"
        );
        assert_eq!(after["name"], "Besseggen 18. des.", "the peak is still near");
    }

    Ok(())
}

/// Ending and sharing a trip should leave the request thread responsive while the line is simplified.
#[laravel::test]
async fn simplifying_a_long_line_does_not_hold_up_the_thread_that_serves_requests(
    app: Application,
) -> laravel::Result<()> {
    const COUNT: i64 = 4_000;
    let scene = Scene::on(&app, Mount::Api).await?;
    let uuid = scene.trip().await;
    let points: Vec<Value> = (0..COUNT)
        .map(|seq| {
            let (lat, lon) = zigzag(seq);
            json!({ "seq": seq, "t": T0 + seq * 1_000, "lat": lat, "lon": lon })
        })
        .collect();
    for batch in points.chunks(500) {
        scene
            .post(&format!("/trips/{uuid}/points"), json!({ "points": batch }))
            .await
            .assert_ok();
    }
    // The core bounds the number of distance checks. One simplification can now take less than the
    // timer tick, so measure a noticeable pause on the request thread independently of that work.
    let enough = Duration::from_millis(50);

    let route = format!("/trips/{uuid}");
    let shares = format!("/trips/{uuid}/shares");
    let ended = json!({ "ended_at_ms": T0 + COUNT * 1_000 });
    // Each end computes everything again, also of a trip that had ended.
    let waits = waits_of(200, enough, |_| scene.patch(&route, ended.clone())).await;
    assert!(waits.last() < Some(&enough), "ending: {waits:?} (limit {enough:?})");

    // The cut a share with friends makes, a new one for each length hidden, on its own and at the end.
    let share = |go: i64| scene.post(&shares, json!({ "kind": "all_friends", "hide_ends_m": 300 + 10 * go }));
    let waits = waits_of(201, enough, share).await;
    assert!(waits.last() < Some(&enough), "sharing: {waits:?} (limit {enough:?})");
    let waits = waits_of(200, enough, |_| scene.patch(&route, ended.clone())).await;
    assert!(
        waits.last() < Some(&enough),
        "ending a shared trip: {waits:?} (limit {enough:?})"
    );

    Ok(())
}

/// The lookup really runs again for late points: a trip that was named by its date alone gets the place its
/// late points pass, and the numbers count the late stretch (and not a leg across the far jump to it).
#[laravel::test]
async fn late_points_name_the_trip_again_and_the_numbers_count_only_what_was_walked(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(40).await;
        let route = format!("/trips/{uuid}");
        let before = scene.summary(&uuid).await;
        assert_eq!(
            before["name"], "18. des.",
            "{mount:?}: nothing named is near the first walk"
        );

        // Late: another recording of the same trip, 200 km away through the peak of the fixture tile, which
        // the device marks as a new segment. About a kilometre long (39 steps of 26.5 m).
        let late: Vec<Value> = (0..40)
            .map(|index| {
                json!({
                    "seq": 40 + index,
                    "t": T0 + (40 + index) * 5_000,
                    "lat": BESSEGGEN.0,
                    "lon": BESSEGGEN.1 - 0.01 + index as f64 * 0.0005,
                    "ele": 1_500.0,
                    "new_segment": index == 0,
                })
            })
            .collect();
        scene
            .post(&format!("{route}/points"), json!({ "points": late }))
            .await
            .assert_ok();

        let after = scene.summary(&uuid).await;
        assert_eq!(
            after["name"], "Besseggen 18. des.",
            "{mount:?}: the name is made again from the track as it is now"
        );
        let (distance_before, distance_after) = (
            before["totals"]["distance_m"].as_f64().expect("a distance"),
            after["totals"]["distance_m"].as_f64().expect("a distance"),
        );
        assert!(
            (1_000.0..1_070.0).contains(&(distance_after - distance_before)),
            "{mount:?}: {distance_before} -> {distance_after}: the far jump is not a leg"
        );
        assert_eq!(after["totals"]["point_count"], 80);
        assert_eq!(after["totals"]["highest_m"], 1_500.0);
        assert!(
            after["bbox"][3].as_f64() > Some(61.0),
            "{mount:?}: the box reaches the late stretch: {}",
            after["bbox"]
        );

        // And the other way: take the late stretch away again and the name goes back to the date alone.
        scene.delete(&format!("{route}/points?ranges=40-79")).await.assert_ok();
        let back = scene.summary(&uuid).await;
        assert_eq!(back["name"], "18. des.", "{mount:?}");
        assert_eq!(back["totals"]["highest_m"], 839.0);
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Delete a stretch
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_deleted_stretch_makes_a_break_never_comes_back_and_next_seq_stays(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip_with(10).await;
        let before = scene.summary(&uuid).await;

        let deleted = scene.delete(&format!("/trips/{uuid}/points?ranges=3-5")).await;

        deleted.assert_ok();
        assert_private(&deleted, "a delete of points");
        assert_eq!(deleted.json(), json!({ "deleted": 3, "next_seq": 10 }), "{mount:?}");
        let after = scene.summary(&uuid).await;
        assert_eq!(after["totals"]["point_count"], 7);
        assert_eq!(after["next_seq"], 10);
        assert!(after["totals"]["distance_m"].as_f64() < before["totals"]["distance_m"].as_f64());
        let track = scene.get(&format!("/trips/{uuid}?fields=seq")).await.json()["track"].clone();
        assert_eq!(track["seq"], json!([0, 1, 2, 6, 7, 8, 9]));
        assert_eq!(
            track["starts"],
            json!([3]),
            "{mount:?}: the point after the stretch starts a segment"
        );

        // A late retry of the whole first batch never refills the hole.
        let retry = scene
            .post(&format!("/trips/{uuid}/points"), json!({ "points": walk(0, 10) }))
            .await;
        assert_eq!(retry.json(), json!({ "accepted": 0, "next_seq": 10 }), "{mount:?}");
        assert_eq!(points_stored(&uuid).await, 7);
        // And the same delete again deletes nothing.
        let again = scene.delete(&format!("/trips/{uuid}/points?ranges=3-5")).await;
        assert_eq!(again.json(), json!({ "deleted": 0, "next_seq": 10 }), "{mount:?}");
        assert_eq!(scene.summary(&uuid).await["totals"]["point_count"], 7);
    }

    Ok(())
}

#[laravel::test]
async fn ranges_are_cut_to_what_exists_joined_and_counted_by_the_pair(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip_with(20).await;

        // Overlapping, touching and past the end, in any order.
        let deleted = scene
            .delete(&format!("/trips/{uuid}/points?ranges=15-1000,2-4,5-6,3-3"))
            .await;
        assert_eq!(deleted.json(), json!({ "deleted": 5 + 5, "next_seq": 20 }), "{mount:?}");
        let empty = scene.delete(&format!("/trips/{uuid}/points?ranges=500-600")).await;
        assert_eq!(empty.json(), json!({ "deleted": 0, "next_seq": 20 }));

        let pairs = |count: usize| {
            (0..count)
                .map(|n| format!("{}-{}", n * 2, n * 2))
                .collect::<Vec<_>>()
                .join(",")
        };
        let hundred = scene
            .delete(&format!("/trips/{uuid}/points?ranges={}", pairs(100)))
            .await;
        hundred.assert_ok();
        let too_many = scene
            .delete(&format!("/trips/{uuid}/points?ranges={}", pairs(101)))
            .await;
        assert_refused(
            &too_many,
            "ranges",
            "api.error.invalid",
            &format!("{mount:?} 101 pairs"),
        );
    }

    Ok(())
}

#[laravel::test]
async fn a_bad_range_is_refused_on_ranges_and_deletes_nothing(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip_with(6).await;

        for bad in [
            "5-3", "a-b", "1", "1-", "-4", "1.5-3", "1-2,", "1-2,x", "1--2", "1-2-3", "1+2", "1%202", "0x1-0x2",
        ] {
            let answer = scene.delete(&format!("/trips/{uuid}/points?ranges={bad}")).await;

            assert_refused(&answer, "ranges", "api.error.invalid", &format!("{mount:?} {bad}"));
        }
        let missing = scene.delete(&format!("/trips/{uuid}/points")).await;
        assert_refused(
            &missing,
            "ranges",
            "api.error.required",
            &format!("{mount:?} no ranges"),
        );
        let blank = scene.delete(&format!("/trips/{uuid}/points?ranges=")).await;
        assert_eq!(blank.status().as_u16(), 422, "{mount:?}: {}", blank.text());
        assert_eq!(points_stored(&uuid).await, 6, "{mount:?}");
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Rename and end
// ---------------------------------------------------------------------------------------------

/// Deleting a stretch of a trip that has ended computes every number again and names it again
/// (`Trip::delete_stretches` to `refold(true)` to `name_from`), unless a person typed the name.
#[laravel::test]
async fn deleting_a_stretch_of_an_ended_trip_computes_every_number_and_the_name_again(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let route = format!("/trips/{uuid}");
        // 30 points through the peak of the fixture tile (about 770 m, at 1,500 m), then 40 points far from
        // any name (about 650 m, below 150 m) after a break.
        let mut points: Vec<Value> = (0..30)
            .map(|seq| json!({ "seq": seq, "t": T0 + seq * 5_000, "lat": BESSEGGEN.0, "lon": BESSEGGEN.1 - 0.0075 + seq as f64 * 0.0005, "ele": 1_500.0 }))
            .collect();
        points.extend((30..70).map(|seq| {
            json!({ "seq": seq, "t": T0 + seq * 5_000, "lat": 60.0, "lon": 10.0 + (seq - 30) as f64 * 0.0003, "ele": 100.0 + (seq - 30) as f64, "new_segment": seq == 30 })
        }));
        scene
            .post(&format!("{route}/points"), json!({ "points": points }))
            .await
            .assert_ok();
        let ended = scene
            .patch(&route, json!({ "ended_at_ms": T0 + 400_000, "lang": "nb" }))
            .await;
        ended.assert_ok();
        let before = ended.json()["trip"].clone();
        assert_eq!(before["name"], "Besseggen 18. des.", "{mount:?}");
        assert_eq!(before["totals"]["highest_m"], 1_500.0);
        assert_eq!(before["totals"]["point_count"], 70);

        // The person deletes the stretch at the peak (a hidden zone, say).
        let deleted = scene.delete(&format!("{route}/points?ranges=0-29")).await;
        deleted.assert_ok();
        assert_eq!(deleted.json(), json!({ "deleted": 30, "next_seq": 70 }));

        let after = scene.summary(&uuid).await;
        assert_eq!(
            after["name"], "18. des.",
            "{mount:?}: nothing named is near what is left, so the date alone"
        );
        let totals = &after["totals"];
        assert_eq!(totals["point_count"], 40);
        assert_eq!(
            totals["highest_m"], 139.0,
            "{mount:?}: every number of the core is computed again"
        );
        assert_eq!(totals["lowest_m"], 100.0);
        assert!(
            totals["distance_m"]
                .as_f64()
                .is_some_and(|metres| (600.0..700.0).contains(&metres)),
            "{mount:?}: {totals}"
        );
        assert!(
            totals["ascent_m"]
                .as_f64()
                .is_some_and(|metres| (38.0..40.0).contains(&metres)),
            "{totals}"
        );
        for key in [
            "duration_s",
            "moving_time_s",
            "pause_time_s",
            "average_moving_speed_mps",
            "descent_m",
        ] {
            assert!(
                totals.get(key).is_some(),
                "{mount:?}: {key} is there after the delete: {totals}"
            );
        }
        assert_eq!(after["ended_at_ms"], before["ended_at_ms"], "the end is not touched");
        assert!(
            after["bbox"][3].as_f64() < Some(60.5),
            "{mount:?}: the box left the peak: {}",
            after["bbox"]
        );

        // A name a person typed survives the same delete.
        let typed = scene.trip().await;
        scene
            .post(&format!("/trips/{typed}/points"), json!({ "points": points }))
            .await
            .assert_ok();
        scene
            .patch(
                &format!("/trips/{typed}"),
                json!({ "ended_at_ms": T0 + 400_000, "name": "Min tur" }),
            )
            .await
            .assert_ok();
        scene
            .delete(&format!("/trips/{typed}/points?ranges=0-29"))
            .await
            .assert_ok();
        let kept = scene.summary(&typed).await;
        assert_eq!(kept["name"], "Min tur", "{mount:?}");
        assert_eq!(kept["totals"]["highest_m"], 139.0);
    }

    Ok(())
}

#[laravel::test]
async fn a_trip_is_renamed_at_any_time_and_an_empty_body_changes_nothing(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip_with(3).await;
        let route = format!("/trips/{uuid}");
        let before = scene.summary(&uuid).await;

        let nothing = scene.patch(&route, json!({})).await;
        nothing.assert_ok();
        assert_private(&nothing, "an empty patch");
        assert_eq!(
            nothing.json()["trip"],
            before,
            "{mount:?}: an empty body is a 200 that changes nothing"
        );
        assert_eq!(
            scene
                .patch(&route, json!({ "nothing": 1, "uuid": "x", "user_id": 5 }))
                .await
                .json()["trip"],
            before
        );

        let renamed = scene.patch(&route, json!({ "name": "  Tur til toppen  " })).await;
        renamed.assert_ok();
        assert_eq!(renamed.json()["trip"]["name"], "Tur til toppen", "{mount:?}: trimmed");
        assert!(
            renamed.json()["trip"].get("ended_at_ms").is_none(),
            "a running trip can be renamed and keeps running"
        );
        let long = "x".repeat(120);
        assert_eq!(
            scene.patch(&route, json!({ "name": long })).await.json()["trip"]["name"],
            long.as_str()
        );
        // The length is counted after trimming: 120 characters with spaces around them are 120 characters,
        // and 121 are still too many with or without them.
        let padded = scene.patch(&route, json!({ "name": format!("  {long}\t ") })).await;
        padded.assert_ok();
        assert_eq!(
            padded.json()["trip"]["name"],
            long.as_str(),
            "{mount:?}: trimmed, then counted"
        );
        let too_long = scene
            .patch(&route, json!({ "name": format!(" {}  ", "x".repeat(121)) }))
            .await;
        assert_refused(&too_long, "name", "api.error.invalid", "121 characters and spaces");
        // 120 characters that are not ASCII count as characters, not bytes.
        let norwegian = "å".repeat(120);
        assert_eq!(
            scene.patch(&route, json!({ "name": norwegian })).await.json()["trip"]["name"],
            norwegian.as_str()
        );
    }

    Ok(())
}

/// A name and the end in one request: the name a person typed wins, the end still computes every number, and
/// no later lookup replaces it.
#[laravel::test]
async fn a_name_and_the_end_in_one_request_keep_the_typed_name_for_good(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let route = format!("/trips/{uuid}");
        scene
            .post(&format!("{route}/points"), json!({ "points": past_besseggen(40) }))
            .await
            .assert_ok();

        let both = scene
            .patch(
                &route,
                json!({ "name": "  Tur til toppen ", "ended_at_ms": T0 + 200_000, "lang": "en" }),
            )
            .await;

        both.assert_ok();
        let trip = &both.json()["trip"];
        assert_eq!(
            trip["name"], "Tur til toppen",
            "{mount:?}: the peak is near, and the typed name wins"
        );
        assert_eq!(trip["ended_at_ms"], T0 + 200_000);
        assert!(
            trip["totals"]["moving_time_s"].is_number(),
            "{mount:?}: the end computed the numbers"
        );

        // Ending again, late points and a delete: none of them takes the name back.
        scene
            .patch(&route, json!({ "ended_at_ms": T0 + 300_000 }))
            .await
            .assert_ok();
        scene
            .post(&format!("{route}/points"), json!({ "points": walk(40, 3) }))
            .await
            .assert_ok();
        scene.delete(&format!("{route}/points?ranges=0-4")).await.assert_ok();
        assert_eq!(scene.summary(&uuid).await["name"], "Tur til toppen", "{mount:?}");
    }

    Ok(())
}

#[laravel::test]
async fn a_bad_name_end_or_language_is_refused_and_changes_nothing(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip_with(3).await;
        let route = format!("/trips/{uuid}");
        let before = scene.summary(&uuid).await;
        let cases = [
            (json!({ "name": "" }), "name", "api.error.invalid"),
            (json!({ "name": "   " }), "name", "api.error.invalid"),
            (json!({ "name": null }), "name", "api.error.invalid"),
            (json!({ "name": "x".repeat(121) }), "name", "api.error.invalid"),
            (json!({ "name": "line\nbreak" }), "name", "api.error.invalid"),
            (json!({ "name": "nul\u{0}byte" }), "name", "api.error.invalid"),
            (json!({ "name": 5 }), "name", "api.error.invalid"),
            (json!({ "ended_at_ms": null }), "ended_at_ms", "api.error.required"),
            (
                json!({ "ended_at_ms": T0 - 1 }),
                "ended_at_ms",
                "api.error.out_of_range",
            ),
            (
                json!({ "ended_at_ms": 1_577_836_799_999_i64 }),
                "ended_at_ms",
                "api.error.out_of_range",
            ),
            (
                json!({ "ended_at_ms": laravel::now().timestamp().as_millisecond() + 2 * 24 * 3_600_000 }),
                "ended_at_ms",
                "api.error.out_of_range",
            ),
            (
                json!({ "ended_at_ms": T0 + 1_000, "lang": "fr" }),
                "lang",
                "api.error.invalid",
            ),
        ];

        for (body, field, key) in cases {
            let answer = scene.patch(&route, body.clone()).await;

            assert_refused(&answer, field, key, &format!("{mount:?} {body}"));
        }
        assert_eq!(scene.summary(&uuid).await, before, "{mount:?}: nothing changed");
    }

    Ok(())
}

#[laravel::test]
async fn ending_a_trip_computes_every_number_and_names_it_from_the_tiles(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        scene
            .post(
                &format!("/trips/{uuid}/points"),
                json!({ "points": past_besseggen(40) }),
            )
            .await
            .assert_ok();
        let running = scene.summary(&uuid).await;
        assert!(running.get("name").is_none(), "no name until the trip ends");

        let ended = scene
            .patch(
                &format!("/trips/{uuid}"),
                json!({ "ended_at_ms": T0 + 200_000, "lang": "nb" }),
            )
            .await;

        ended.assert_ok();
        assert_private(&ended, "an end");
        let trip = ended.json()["trip"].clone();
        assert_eq!(
            trip["name"], "Besseggen 18. des.",
            "{mount:?}: the peak, then the date in the device's own zone"
        );
        assert_eq!(trip["ended_at_ms"], T0 + 200_000);
        // This walk has no heights, so no height number is made up (an unknown number is left out); the others are there.
        for key in [
            "point_count",
            "distance_m",
            "duration_s",
            "moving_time_s",
            "pause_time_s",
            "average_moving_speed_mps",
        ] {
            assert!(trip["totals"].get(key).is_some(), "{key}: {}", trip["totals"]);
        }
        for key in ["ascent_m", "descent_m", "highest_m", "lowest_m"] {
            assert!(trip["totals"].get(key).is_none(), "{key}: {}", trip["totals"]);
        }

        // A walk with heights has them all.
        let climbed = scene.ended_trip(30).await;
        let totals = scene.summary(&climbed).await["totals"].clone();
        for key in ["ascent_m", "descent_m", "highest_m", "lowest_m"] {
            assert!(totals.get(key).is_some(), "{key}: {totals}");
        }
        assert_eq!(
            (totals["highest_m"].as_f64(), totals["lowest_m"].as_f64()),
            (Some(829.0), Some(800.0))
        );
        assert_eq!(trip["totals"]["point_count"], 40);
        assert_eq!(trip["bbox"].as_array().map(Vec::len), Some(4));
    }

    Ok(())
}

#[laravel::test]
async fn a_trip_gets_its_name_in_the_language_it_was_ended_in(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        for (lang, name) in [
            ("nb", "Besseggen 18. des."),
            ("nn", "Besseggen 18. des."),
            ("en", "Besseggen 18 Dec"),
            ("es", "Besseggen 18 dic"),
        ] {
            let uuid = scene.trip().await;
            scene
                .post(
                    &format!("/trips/{uuid}/points"),
                    json!({ "points": past_besseggen(40) }),
                )
                .await
                .assert_ok();

            let ended = scene
                .patch(
                    &format!("/trips/{uuid}"),
                    json!({ "ended_at_ms": T0 + 200_000, "lang": lang }),
                )
                .await;

            assert_eq!(ended.json()["trip"]["name"], name, "{mount:?} {lang}");
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_trip_far_from_every_name_gets_the_date_alone_and_a_typed_name_is_never_replaced(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let far = scene.trip_with(40).await;
        let ended = scene
            .patch(&format!("/trips/{far}"), json!({ "ended_at_ms": T0 + 200_000 }))
            .await;
        assert_eq!(
            ended.json()["trip"]["name"],
            "18. des.",
            "{mount:?}: no name near, so the date alone"
        );

        let typed = scene.trip().await;
        scene
            .post(
                &format!("/trips/{typed}/points"),
                json!({ "points": past_besseggen(40) }),
            )
            .await
            .assert_ok();
        scene
            .patch(&format!("/trips/{typed}"), json!({ "name": "Min tur" }))
            .await
            .assert_ok();
        let ended = scene
            .patch(&format!("/trips/{typed}"), json!({ "ended_at_ms": T0 + 200_000 }))
            .await;
        assert_eq!(
            ended.json()["trip"]["name"],
            "Min tur",
            "{mount:?}: the end does not replace a name a person typed"
        );
        // Nor do the points that come later, nor an end sent again.
        scene
            .post(&format!("/trips/{typed}/points"), json!({ "points": walk(40, 3) }))
            .await
            .assert_ok();
        let later = scene
            .patch(
                &format!("/trips/{typed}"),
                json!({ "ended_at_ms": T0 + 300_000, "lang": "en" }),
            )
            .await;
        assert_eq!(later.json()["trip"]["name"], "Min tur");
        assert_eq!(
            later.json()["trip"]["ended_at_ms"],
            T0 + 300_000,
            "{mount:?}: an end can be sent again with another value"
        );
    }

    Ok(())
}

#[laravel::test]
async fn the_name_is_looked_up_without_the_ends_the_account_hides(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        // A walk that starts at the peak and goes about 3 km west.
        let start_at_the_peak: Vec<Value> = (0..60)
            .map(|seq| json!({ "seq": seq, "t": T0 + seq * 5_000, "lat": BESSEGGEN.0, "lon": BESSEGGEN.1 - seq as f64 * 0.0010 }))
            .collect();
        let hidden = scene.trip().await;
        let shown = scene.trip().await;
        for uuid in [&hidden, &shown] {
            scene
                .post(&format!("/trips/{uuid}/points"), json!({ "points": start_at_the_peak }))
                .await
                .assert_ok();
        }

        // The account's setting at the moment of the end: 1,500 m of each end are left out of the lookup, so the
        // peak at the very start is not looked at (the walk goes on away from every other name of the tile).
        scene
            .patch("/me", json!({ "settings": { "share_hide_ends_m": 1_500 } }))
            .await
            .assert_ok();
        let hidden = scene
            .patch(&format!("/trips/{hidden}"), json!({ "ended_at_ms": T0 + 300_000 }))
            .await;
        // With nothing hidden the peak counts.
        scene
            .patch("/me", json!({ "settings": { "share_hide_ends_m": 0 } }))
            .await
            .assert_ok();
        let shown = scene
            .patch(&format!("/trips/{shown}"), json!({ "ended_at_ms": T0 + 300_000 }))
            .await;

        assert_eq!(
            hidden.json()["trip"]["name"],
            "18. des.",
            "{mount:?}: the peak lies inside the hidden start"
        );
        assert_eq!(
            shown.json()["trip"]["name"],
            "Besseggen 18. des.",
            "{mount:?}: nothing hidden, the peak counts"
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// My trips
// ---------------------------------------------------------------------------------------------

async fn trip_at(scene: &Scene<'_>, started_at_ms: i64) -> String {
    let uuid = laravel::str::uuid().to_string();
    scene
        .put(&format!("/trips/{uuid}"), json!({ "started_at_ms": started_at_ms }))
        .await
        .assert_status(201);

    uuid
}

#[laravel::test]
async fn the_list_is_newest_first_paged_and_the_accounts_own(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let mut made = Vec::new();
        for index in 0..5 {
            made.push(trip_at(&scene, T0 + index * 3_600_000).await);
        }
        // Two trips that began at the same moment: then the uuid decides.
        let tie_a = trip_at(&scene, T0 + 10 * 3_600_000).await;
        let tie_b = trip_at(&scene, T0 + 10 * 3_600_000).await;
        let mut tied = [tie_a.clone(), tie_b.clone()];
        tied.sort();
        tied.reverse();

        let all = scene.get("/trips").await;

        all.assert_ok();
        assert_private(&all, "the list");
        let body = all.json();
        let order: Vec<&str> = body["trips"]
            .as_array()
            .expect("trips")
            .iter()
            .map(|trip| trip["uuid"].as_str().expect("uuid"))
            .collect();
        let expected: Vec<&str> = tied
            .iter()
            .map(String::as_str)
            .chain(made.iter().rev().map(String::as_str))
            .collect();
        assert_eq!(order, expected, "{mount:?}: newest first by start, then by uuid");
        assert_eq!(body["full"], true, "no `since`: the whole list");
        assert!(is_server_time(body["server_time"].as_str().unwrap_or_default()));
        assert!(body.get("deleted").is_none(), "no tombstones without a `since`");
        assert!(body.get("next_cursor").is_none());

        // Pages of three, by the cursor, with nothing twice and nothing missed.
        let mut seen: Vec<String> = Vec::new();
        let mut route = "/trips?limit=3".to_owned();
        loop {
            let page = scene.get(&route).await;
            page.assert_ok();
            let page = page.json();
            assert!(page["trips"].as_array().expect("trips").len() <= 3);
            seen.extend(
                page["trips"]
                    .as_array()
                    .expect("trips")
                    .iter()
                    .map(|trip| trip["uuid"].as_str().expect("uuid").to_owned()),
            );
            match page["next_cursor"].as_str() {
                Some(cursor) => route = format!("/trips?limit=3&cursor={cursor}"),
                None => break,
            }
        }
        assert_eq!(seen, expected, "{mount:?}");
    }

    Ok(())
}

#[laravel::test]
async fn a_list_that_is_asked_wrongly_is_refused_on_the_key_it_was_about(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        for (query, field, key) in [
            ("limit=0", "limit", "api.error.out_of_range"),
            ("limit=101", "limit", "api.error.out_of_range"),
            ("limit=many", "limit", "api.error.invalid"),
            ("limit=-1", "limit", "api.error.invalid"),
            ("since=yesterday", "since", "api.error.invalid"),
            ("since=1766052000000", "since", "api.error.invalid"),
            // `since` is the exact form of `server_time`: UTC, milliseconds and a `Z`, nothing else a parser
            // might read (no offset, no missing or longer fraction, no date alone, no space, no lower case).
            ("since=2025-12-18T10:00:00Z", "since", "api.error.invalid"),
            ("since=2025-12-18T10:00:00.1Z", "since", "api.error.invalid"),
            ("since=2025-12-18T10:00:00.123456Z", "since", "api.error.invalid"),
            ("since=2025-12-18T10:00:00.123%2B01:00", "since", "api.error.invalid"),
            ("since=2025-12-18T10:00:00.123%2B00:00", "since", "api.error.invalid"),
            ("since=2025-12-18", "since", "api.error.invalid"),
            ("since=2025-12-18%2010:00:00.123Z", "since", "api.error.invalid"),
            ("since=2025-12-18t10:00:00.123z", "since", "api.error.invalid"),
            ("since=2025-13-18T10:00:00.123Z", "since", "api.error.invalid"),
            ("since=2025-02-30T10:00:00.123Z", "since", "api.error.invalid"),
            ("cursor=zz", "cursor", "api.error.invalid"),
            ("cursor=abc", "cursor", "api.error.invalid"),
            ("cursor=6e6f7420612063757273", "cursor", "api.error.invalid"),
        ] {
            let answer = scene.get(&format!("/trips?{query}")).await;

            assert_refused(&answer, field, key, &format!("{mount:?} {query}"));
        }
        scene.get("/trips?limit=1").await.assert_ok();
        scene.get("/trips?limit=100").await.assert_ok();
        // The form `server_time` has is the form `since` takes.
        let listed = scene.get("/trips").await;
        let server_time = listed.json()["server_time"].as_str().expect("a time").to_owned();
        scene.get(&format!("/trips?since={server_time}")).await.assert_ok();
        scene.get("/trips?since=2025-12-18T10:00:00.123Z").await.assert_ok();
    }

    Ok(())
}

#[laravel::test]
async fn since_answers_the_trips_that_moved_and_the_ones_deleted_with_a_minutes_overlap(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let quiet = trip_at(&scene, T0).await;
        let busy = scene.trip().await;
        let doomed = trip_at(&scene, T0 + 1_000).await;
        // The first sync is five minutes after the writes, so that the minute the server looks back is empty.
        app.travel(5.minutes());
        let first = scene.get("/trips").await.json();
        let since = first["server_time"].as_str().expect("server time").to_owned();

        // Ten minutes on: one trip gets points, one is deleted, one is left alone.
        app.travel(10.minutes());
        scene
            .post(&format!("/trips/{busy}/points"), json!({ "points": walk(0, 2) }))
            .await
            .assert_ok();
        scene.delete(&format!("/trips/{doomed}")).await.assert_status(204);

        let next = scene.get(&format!("/trips?since={since}")).await;

        next.assert_ok();
        let body = next.json();
        let uuids: Vec<&str> = body["trips"]
            .as_array()
            .expect("trips")
            .iter()
            .map(|trip| trip["uuid"].as_str().expect("uuid"))
            .collect();
        assert_eq!(uuids, [busy.as_str()], "{mount:?}: only what moved since");
        assert_eq!(body["full"], false);
        assert_eq!(
            body["trips"][0]["totals"]["point_count"], 2,
            "a running trip moves its totals with every batch"
        );
        assert_eq!(body["deleted"].as_array().map(Vec::len), Some(1));
        assert_eq!(body["deleted"][0]["uuid"], doomed.as_str());
        assert!(is_server_time(
            body["deleted"][0]["deleted_at"].as_str().unwrap_or_default()
        ));
        assert!(!uuids.contains(&quiet.as_str()));

        // The server looks 60 seconds back from `since`: a trip written a few seconds before it is in too.
        let later = body["server_time"].as_str().expect("server time").to_owned();
        app.travel(30.seconds());
        let touched = scene.patch(&format!("/trips/{quiet}"), json!({ "name": "Rørt" })).await;
        touched.assert_ok();
        app.travel(30.seconds());
        let overlap = scene.get(&format!("/trips?since={later}")).await.json();
        let names: Vec<&str> = overlap["trips"]
            .as_array()
            .expect("trips")
            .iter()
            .filter_map(|trip| trip["name"].as_str())
            .collect();
        assert_eq!(names, ["Rørt"], "{mount:?}");
        // Two minutes on, a sync that starts from a time past the write and its minute of overlap has nothing to say.
        app.travel(2.minutes());
        let probe = scene.get("/trips?limit=1").await.json()["server_time"]
            .as_str()
            .expect("time")
            .to_owned();
        let quiet_now = scene.get(&format!("/trips?since={probe}")).await.json();
        assert_eq!(quiet_now["trips"], json!([]), "{mount:?}");
        assert_eq!(quiet_now["deleted"].as_array().map(Vec::len), Some(0));
    }

    Ok(())
}

#[laravel::test]
async fn a_since_older_than_the_tombstones_is_a_full_list_and_deleted_is_on_the_first_page_only(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let gone = trip_at(&scene, T0).await;
        for index in 0..3 {
            trip_at(&scene, T0 + 1_000 * (index + 1)).await;
        }
        let since = scene.get("/trips").await.json()["server_time"]
            .as_str()
            .expect("time")
            .to_owned();
        scene.delete(&format!("/trips/{gone}")).await.assert_status(204);

        // 89 days later the tombstone is still there to be told; 91 days later it cannot be, so the answer is full.
        app.travel(89.days());
        let recent = scene.get(&format!("/trips?since={since}")).await.json();
        assert_eq!(recent["full"], false, "{mount:?}");
        assert_eq!(recent["deleted"].as_array().map(Vec::len), Some(1));
        app.tick("old-records").await?;
        assert_eq!(
            DeletedTrip::query().get().await?.len(),
            1,
            "{mount:?}: kept for its 90 days"
        );
        app.travel(2.days());
        app.tick("old-records").await?;
        assert!(
            DeletedTrip::query().get().await?.is_empty(),
            "{mount:?}: then the worker takes it"
        );
        let stale = scene.get(&format!("/trips?since={since}&limit=2")).await;
        let stale = stale.json();
        assert_eq!(
            stale["full"], true,
            "{mount:?}: a `since` older than the tombstones is answered as for none"
        );
        assert!(stale.get("deleted").is_none());
        assert_eq!(stale["trips"].as_array().map(Vec::len), Some(2));

        // Later pages of a `since` list carry no tombstones.
        let fresh_since = stale["server_time"].as_str().expect("time").to_owned();
        app.travel(1.minutes());
        for index in 0..3 {
            trip_at(&scene, T0 + 5_000 + index).await;
        }
        let first = scene.get(&format!("/trips?since={fresh_since}&limit=2")).await.json();
        assert!(first.get("deleted").is_some(), "{mount:?}: the first page has it");
        let second = scene
            .get(&format!(
                "/trips?since={fresh_since}&limit=2&cursor={}",
                first["next_cursor"].as_str().expect("a second page")
            ))
            .await
            .json();
        assert!(second.get("deleted").is_none(), "{mount:?}: the later pages do not");
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// One trip and its track
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_trip_is_read_with_its_track_as_flat_arrays(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let points = json!([
            { "seq": 0, "t": T0, "lat": 60.1, "lon": 10.2, "ele": 803.5, "speed": 1.3, "h_acc": 4.0 },
            { "seq": 1, "t": T0 + 5_000, "lat": 60.10004, "lon": 10.20003, "h_acc": 4.0 },
            { "seq": 2, "t": T0 + 10_000, "lat": 60.10009, "lon": 10.20007, "ele": 804.0, "speed": 1.4, "h_acc": 5.5 },
            { "seq": 3, "t": T0 + 900_000, "lat": 60.2, "lon": 10.3, "ele": 910.0, "speed": 1.2, "h_acc": 4.2, "new_segment": true },
        ]);
        scene
            .post(&format!("/trips/{uuid}/points"), json!({ "points": points }))
            .await
            .assert_ok();

        let read = scene.get(&format!("/trips/{uuid}?fields=speed,h_acc")).await;

        read.assert_ok();
        assert_private(&read, "a trip");
        let body = read.json();
        assert_eq!(body["trip"]["uuid"], uuid.as_str());
        assert_eq!(
            numeric(&body["track"]),
            numeric(&json!({
                "count": 4,
                "t": [T0, T0 + 5_000, T0 + 10_000, T0 + 900_000],
                "lat": [60.1, 60.10004, 60.10009, 60.2],
                "lon": [10.2, 10.20003, 10.20007, 10.3],
                "ele": [803.5, null, 804.0, 910.0],
                "starts": [3],
                "speed": [1.3, null, 1.4, 1.2],
                "h_acc": [4.0, 4.0, 5.5, 4.2],
            })),
            "{mount:?}"
        );

        // Without `fields`, only what every track has; a trip without a break has `starts: []`.
        let plain = scene.get(&format!("/trips/{uuid}")).await.json()["track"].clone();
        assert!(plain.get("speed").is_none() && plain.get("seq").is_none());
        let flat = scene.trip_with(3).await;
        assert_eq!(
            scene.get(&format!("/trips/{flat}")).await.json()["track"]["starts"],
            json!([])
        );
        // A trip with no point yet has an empty track.
        let empty = scene.trip().await;
        assert_eq!(
            scene.get(&format!("/trips/{empty}")).await.json()["track"],
            json!({ "count": 0, "t": [], "lat": [], "lon": [], "ele": [], "starts": [] }),
            "{mount:?}"
        );
    }

    Ok(())
}

/// `fields=` was once read as `to_jsonb(row)`. The app reads what that wrote, to the byte: `5` and not `5.0`, `0` for a
/// negative zero, no exponent for a large one. This asks the database for the same JSON and compares the text of every
/// column, on values that are hard to write alike, up to the 2^53 no rule of a point comes near.
#[laravel::test]
async fn the_extra_arrays_are_written_as_the_database_writes_json(app: Application) -> laravel::Result<()> {
    const DOUBLES: [&str; 7] = [
        "h_acc",
        "v_acc",
        "speed",
        "bearing",
        "compass",
        "pressure",
        "battery_temp",
    ];
    let mut numbers = vec![
        0.0,
        -0.0,
        1.0,
        5.0,
        -5.0,
        359.999_999_999_999_94,
        0.1 + 0.2,
        f64::from(1.1_f32),
        f64::from(3.9_f32),
        1e-7,
        1.234_567_890_123_456_7e-5,
        1e-300,
        5e-324,
        f64::MIN_POSITIVE,
        1e15,
        9_007_199_254_740_991.0,
        -9_007_199_254_740_991.0,
    ];
    // The same numbers every run: whole bit patterns, and sensor values as a phone's `float` gives them.
    let mut bits = 0x9E37_79B9_7F4A_7C15_u64;
    for at in 0..3_000 {
        bits ^= bits << 13;
        bits ^= bits >> 7;
        bits ^= bits << 17;
        let any = f64::from_bits(bits);
        let sensor = (bits >> 40) as f64 / 40_000.0;
        numbers.push(match at % 3 {
            0 if any.abs() < 9_007_199_254_740_992.0 => any,
            1 => sensor,
            _ => f64::from(sensor as f32),
        });
    }

    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let trip = Trip::with_uuid(uuid.parse().expect("a uuid")).await?.expect("the trip");
        let trip_id = trip.id;
        let written: Vec<String> = numbers.iter().map(|number| format!("{number:e}")).collect();
        let written = written.join(",");
        // Every double column has each number once, and the other columns walk through their edges and `NULL`.
        db::query!(
            "INSERT INTO trip_points (trip_id, seq, recorded_at, lat, lon, h_acc, v_acc, speed, bearing, compass, pressure,
                 battery_temp, steps, battery, charging, net_transport, net_metered, net_roaming, net_validated, net_type,
                 net_signal_dbm, detected_activity, satellites, new_segment)
             SELECT {trip_id}, at - 1, now(), 60, 10, n, n, n, n, n, n, n,
                    (ARRAY[0, 1, -1, 2147483647, -2147483648, NULL])[at % 6 + 1],
                    (ARRAY[0, 100, 32767, -32768, NULL])[at % 5 + 1], (ARRAY[true, false, NULL])[at % 3 + 1],
                    (ARRAY['wifi', 'cellular', '', 'a\"b\\c', 'blåbær/', NULL])[at % 6 + 1], (ARRAY[false, NULL, true])[at % 3 + 1],
                    (ARRAY[NULL, true, false])[at % 3 + 1], (ARRAY[true, NULL, false])[at % 3 + 1],
                    (ARRAY['5g', NULL])[at % 2 + 1], (ARRAY[-97, NULL, -32768])[at % 3 + 1],
                    (ARRAY['walking', NULL, 'unknown'])[at % 3 + 1], (ARRAY[NULL, 14, 0])[at % 3 + 1], false
               FROM unnest(string_to_array({written}, ',')::double precision[]) WITH ORDINALITY AS given(n, at)"
        )
        .insert()
        .await?;
        // A point without any sensor.
        let bare = i32::try_from(numbers.len()).expect("a short list");
        db::query!(
            "INSERT INTO trip_points (trip_id, seq, recorded_at, lat, lon, new_segment)
             VALUES ({trip_id}, {bare}, now(), 60, 10, false)"
        )
        .insert()
        .await?;

        let mut expected = std::collections::BTreeMap::new();
        for field in TripPoint::FIELDS {
            #[derive(FromRow)]
            struct Written {
                #[db(json)]
                value: Option<Value>,
            }
            let rows = db::query!(
                "SELECT to_jsonb(p) -> {field}::text AS value FROM trip_points p WHERE trip_id = {trip_id} ORDER BY seq"
            )
            .select_as::<Written>()
            .await?;
            assert_eq!(rows.len(), numbers.len() + 1);
            let values: Vec<Value> = rows.into_iter().map(|row| row.value.unwrap_or(Value::Null)).collect();
            expected.insert(field, format!("\"{field}\":{}", serde_json::to_string(&values)?));
        }
        assert!(
            expected["speed"].starts_with("\"speed\":[0,0,1,5,-5,"),
            "the database writes no 5.0"
        );

        let all = TripPoint::FIELDS.join(",");
        let sensors = DOUBLES.join(",");
        for asked in [
            all.as_str(),
            sensors.as_str(),
            "seq",
            "speed",
            "charging,speed",
            "satellites,seq",
        ] {
            let read = scene.get(&format!("/trips/{uuid}?fields={asked}")).await;
            read.assert_ok();
            let text = read.text();
            let mut from = text
                .find("\"starts\":[]")
                .expect("the arrays every track has come first");
            for field in asked.split(',') {
                let place = text[from..].find(expected[field].as_str());
                let given: Vec<&str> = text[from..]
                    .split_once(&format!("\"{field}\":["))
                    .map(|(_, rest)| rest.split([',', ']']).collect())
                    .unwrap_or_default();
                let differs = expected[field]
                    .trim_start_matches(&format!("\"{field}\":["))
                    .split([',', ']'])
                    .zip(given)
                    .find(|(written, read)| written != read);
                assert!(
                    place.is_some(),
                    "{mount:?} fields={asked}: {field}, as (database, answer): {differs:?}"
                );
                from += place.unwrap();
            }
            for field in TripPoint::FIELDS {
                let there = text.contains(&format!("\"{field}\":"));
                assert_eq!(
                    there,
                    asked.split(',').any(|name| name == field),
                    "{mount:?} fields={asked}: {field}"
                );
            }
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_long_track_is_thinned_to_about_max_points_and_one_with_seq_is_never_thinned(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        // 600 points of a winding path with a break in the middle.
        let winding: Vec<Value> = (0..600)
            .map(|seq| {
                let wiggle = (seq as f64 * 0.3).sin() * 0.0005;
                let mut point = json!({ "seq": seq, "t": T0 + seq * 5_000, "lat": 60.0 + seq as f64 * 0.0001 + wiggle, "lon": 10.0 + wiggle });
                if seq == 300 {
                    point["new_segment"] = json!(true);
                }
                point
            })
            .collect();
        for chunk in winding.chunks(300) {
            scene
                .post(&format!("/trips/{uuid}/points"), json!({ "points": chunk }))
                .await
                .assert_ok();
        }

        let thinned = scene.get(&format!("/trips/{uuid}?max_points=60")).await.json()["track"].clone();

        let count = thinned["count"].as_u64().expect("a count") as usize;
        assert!((55..=65).contains(&count), "{mount:?}: about 60, got {count}");
        for key in ["t", "lat", "lon", "ele"] {
            assert_eq!(thinned[key].as_array().map(Vec::len), Some(count), "{key}");
        }
        let times: Vec<i64> = thinned["t"]
            .as_array()
            .expect("t")
            .iter()
            .map(|time| time.as_i64().expect("ms"))
            .collect();
        assert_eq!(times.first(), Some(&T0), "the first point is kept");
        assert_eq!(times.last(), Some(&(T0 + 599 * 5_000)), "the last point is kept");
        assert!(
            times.windows(2).all(|pair| pair[0] < pair[1]),
            "in order, and no point twice"
        );
        assert!(times.contains(&(T0 + 300 * 5_000)), "the start of a segment is kept");
        let starts = thinned["starts"].as_array().expect("starts");
        assert_eq!(starts.len(), 1);
        let start = starts[0].as_u64().expect("an index") as usize;
        assert_eq!(
            times[start],
            T0 + 300 * 5_000,
            "`starts` holds indices into the thinned arrays"
        );

        // `seq` is asked for to find a hidden zone: thinned numbers would name ranges nobody asked for.
        let whole = scene
            .get(&format!("/trips/{uuid}?max_points=60&fields=seq"))
            .await
            .json()["track"]
            .clone();
        assert_eq!(whole["count"], 600, "{mount:?}");
        assert_eq!(whole["seq"].as_array().map(Vec::len), Some(600));
        // And a track within the limit is returned whole.
        assert_eq!(
            scene.get(&format!("/trips/{uuid}?max_points=600")).await.json()["track"]["count"],
            600
        );
        assert_eq!(
            scene.get(&format!("/trips/{uuid}?max_points=20000")).await.json()["track"]["count"],
            600
        );
    }

    Ok(())
}

#[laravel::test]
async fn a_track_that_is_asked_for_wrongly_is_refused_on_the_key_it_was_about(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip_with(3).await;
        for (query, field, key) in [
            ("max_points=1", "max_points", "api.error.out_of_range"),
            ("max_points=0", "max_points", "api.error.out_of_range"),
            ("max_points=20001", "max_points", "api.error.out_of_range"),
            ("max_points=lots", "max_points", "api.error.invalid"),
            ("fields=nothing", "fields", "api.error.invalid"),
            ("fields=speed,nothing", "fields", "api.error.invalid"),
            ("fields=lat", "fields", "api.error.invalid"),
            ("fields=trip_id", "fields", "api.error.invalid"),
            ("fields=speed;drop", "fields", "api.error.invalid"),
        ] {
            let answer = scene.get(&format!("/trips/{uuid}?{query}")).await;

            assert_refused(&answer, field, key, &format!("{mount:?} {query}"));
        }
        scene
            .get(&format!("/trips/{uuid}?max_points=2&fields=speed,speed"))
            .await
            .assert_ok();
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The GPX file
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_gpx_file_is_written_from_the_stored_points_with_a_segment_for_each_break(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let mut points = walk(0, 8);
        points[5]["new_segment"] = json!(true);
        scene
            .post(&format!("/trips/{uuid}/points"), json!({ "points": points }))
            .await
            .assert_ok();
        scene
            .patch(&format!("/trips/{uuid}"), json!({ "name": "Storetoppen 18. des." }))
            .await
            .assert_ok();

        let file = scene.get(&format!("/trips/{uuid}/gpx")).await;

        file.assert_ok();
        assert_private(&file, "the gpx file");
        file.assert_header("content-type", "application/gpx+xml");
        file.assert_header("content-disposition", "attachment; filename=\"storetoppen-18-des.gpx\"");
        if matches!(mount, Mount::Api) {
            file.assert_header_missing("set-cookie");
        }
        let trip = turlink_core::parse_gpx(file.text().as_bytes()).expect("the file is GPX");
        assert_eq!(trip.name.as_deref(), Some("Storetoppen 18. des."));
        assert_eq!(trip.segments.len(), 2, "{mount:?}: a segment for each break");
        assert_eq!(trip.segments[0].points.len(), 5);
        assert_eq!(trip.segments[1].points.len(), 3);
        let first = &trip.segments[0].points[0];
        assert_eq!(
            (first.lat, first.lon, first.ele, first.time_ms),
            (60.0, 10.0, Some(800.0), Some(T0))
        );

        // No name, no points: still a file, named `trip`.
        let bare = scene.trip().await;
        let empty = scene.get(&format!("/trips/{bare}/gpx")).await;
        empty.assert_ok();
        empty.assert_header("content-disposition", "attachment; filename=\"trip.gpx\"");
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Delete a trip
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn deleting_a_trip_removes_it_everywhere_and_leaves_a_tombstone_the_uuid_cannot_come_back_from(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let doomed = scene.ended_trip(10).await;
        let kept = scene.trip_with(3).await;
        scene
            .post(&format!("/trips/{doomed}/view"), json!({}))
            .await
            .assert_status(201);

        let deleted = scene.delete(&format!("/trips/{doomed}")).await;

        deleted.assert_status(204);
        assert_private(&deleted, "a delete");
        if matches!(mount, Mount::Api) {
            deleted.assert_header_missing("set-cookie");
        }
        assert_eq!(points_stored(&doomed).await, 0);
        // The line and the codes go with the row (the foreign keys cascade): none is left without its trip.
        let lines =
            db::query!("SELECT count(*) FROM trip_lines l LEFT JOIN trips t ON t.id = l.trip_id WHERE t.id IS NULL")
                .select_one_as::<i64>()
                .await;
        assert_eq!(count(lines).await, 0);
        let shares =
            db::query!("SELECT count(*) FROM trip_shares s LEFT JOIN trips t ON t.id = s.trip_id WHERE t.id IS NULL")
                .select_one_as::<i64>()
                .await;
        assert_eq!(count(shares).await, 0, "no code outlives its trip");
        let codes = db::query!(
            "SELECT count(*) FROM trip_shares s JOIN trips t ON t.id = s.trip_id WHERE t.user_id = {scene.kari.id}"
        )
        .select_one_as::<i64>()
        .await;
        assert_eq!(count(codes).await, 0);
        assert_eq!(
            points_stored(&kept).await,
            3,
            "{mount:?}: another trip of the account is not touched"
        );
        // Every route says the trip is not there. A repeat of the delete is a 404, which the device counts as done.
        for (method, route, body) in [
            (Method::Get, format!("/trips/{doomed}"), None),
            (Method::Delete, format!("/trips/{doomed}"), None),
            (
                Method::Patch,
                format!("/trips/{doomed}"),
                Some(json!({ "name": "Igjen" })),
            ),
            (
                Method::Post,
                format!("/trips/{doomed}/points"),
                Some(json!({ "points": walk(10, 1) })),
            ),
            (Method::Get, format!("/trips/{doomed}/gpx"), None),
            (Method::Post, format!("/trips/{doomed}/view"), None),
            // The tombstone answers a device that is still recording it: it keeps its walk as a new trip.
            (
                Method::Put,
                format!("/trips/{doomed}"),
                Some(json!({ "started_at_ms": T0 })),
            ),
        ] {
            let answer = scene.send(Some(&scene.who), method, &route, body).await;

            assert_eq!(answer.status().as_u16(), 404, "{mount:?} {route}: {}", answer.text());
        }
        let list = scene.get("/trips").await.json();
        assert_eq!(list["trips"].as_array().map(Vec::len), Some(1));
        assert!(
            Trip::with_uuid(laravel::str::Uuid::parse_str(&doomed).expect("a uuid"))
                .await?
                .is_none()
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The view code
// ---------------------------------------------------------------------------------------------

/// What a view code is in the share table.
#[derive(db::FromRow)]
struct ViewRow {
    kind: String,
    hide: i64,
    gpx: bool,
    expires: f64,
}

#[laravel::test]
async fn a_view_code_is_made_for_an_ended_trip_and_refused_for_a_running_one(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let ended = scene.ended_trip(5).await;

        let made = scene.post(&format!("/trips/{ended}/view"), json!({})).await;

        made.assert_status(201);
        assert_private(&made, "a view code");
        if matches!(mount, Mount::Api) {
            made.assert_header_missing("set-cookie");
        }
        let body = made.json();
        let code = body["code"].as_str().expect("a code");
        assert_eq!(code.len(), 22, "{code}");
        assert!(
            code.chars().all(|character| character.is_ascii_alphanumeric()),
            "{code}"
        );
        assert_eq!(
            body["url"],
            format!("{}/t/{code}", laravel::config().app.url.trim_end_matches('/'))
        );
        assert!(
            is_server_time(body["expires_at"].as_str().unwrap_or_default()),
            "{body}"
        );
        assert_eq!(body.as_object().map(|object| object.len()), Some(3));

        // One row of the share table: a view code, the whole trip, no GPX, ten minutes.
        let row = db::query!(
            "SELECT s.kind, s.hide_ends_m::int8 AS hide, s.gpx, extract(epoch FROM s.expires_at)::float8 AS expires
             FROM trip_shares s WHERE s.code = {code}"
        )
        .select_one_as::<ViewRow>()
        .await?
        .expect("the code is a row");
        assert_eq!((row.kind.as_str(), row.hide, row.gpx), ("view", 0, false));
        // Ten minutes from the application's clock (which a test can move), not the database's.
        let lives = row.expires - laravel::now().timestamp().as_millisecond() as f64 / 1000.0;
        assert!(lives > 590.0 && lives <= 600.0, "{lives}");

        let again = scene.post(&format!("/trips/{ended}/view"), json!({})).await;
        assert_ne!(
            again.json()["code"],
            body["code"],
            "each press of the button is a code of its own"
        );

        let running = scene.trip_with(3).await;
        let refused = scene.post(&format!("/trips/{running}/view"), json!({})).await;
        assert_refused(&refused, "trip", "api.error.trip_running", &format!("{mount:?}"));
    }

    Ok(())
}

#[laravel::test]
async fn the_code_of_an_old_view_is_gone_when_the_next_one_is_made(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(5).await;
        let first = scene.post(&format!("/trips/{uuid}/view"), json!({})).await.json()["code"]
            .as_str()
            .expect("code")
            .to_owned();

        app.travel(11.minutes());
        let second = scene.post(&format!("/trips/{uuid}/view"), json!({})).await.json()["code"]
            .as_str()
            .expect("code")
            .to_owned();

        let rows = db::query!("SELECT count(*) FROM trip_shares WHERE code IN ({first}, {second})")
            .select_one_as::<i64>()
            .await;
        assert_eq!(count(rows).await, 1, "{mount:?}: the code that ran out was removed");
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn each_route_has_its_own_throttle_per_mount_and_the_refusal_is_a_key(app: Application) -> laravel::Result<()> {
    let api = Scene::on(&app, Mount::Api).await?;
    let web = Scene::on(&app, Mount::Account).await?;

    // Hold the clock still between the explicit refill steps below.
    app.freeze_time();
    // `trip-put`: 60 a minute. Sixty creates (one of them below), then the sixty-first is refused.
    let uuid = api.ended_trip(2).await;
    for _ in 0..59 {
        trip_at(&api, T0).await;
    }
    let throttled = api
        .put(
            &format!("/trips/{}", laravel::str::uuid()),
            json!({ "started_at_ms": T0 }),
        )
        .await;
    throttled.assert_status(429);
    assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
    assert_private(&throttled, "a throttled request");
    throttled.assert_header_present("retry-after");
    // The other mount counts for itself, and so does every other route of the account.
    web.put(
        &format!("/trips/{}", laravel::str::uuid()),
        json!({ "started_at_ms": T0 }),
    )
    .await
    .assert_status(201);
    assert_eq!(
        api.get(&format!("/trips/{uuid}")).await.status().as_u16(),
        200,
        "reading has no throttle of its own"
    );
    // The ceiling of the mount (120 a minute) is shared by every route, so the account that made 60 creates is
    // short of it still, and a minute later the route is open again.
    app.travel(61.seconds());
    api.put(
        &format!("/trips/{}", laravel::str::uuid()),
        json!({ "started_at_ms": T0 }),
    )
    .await
    .assert_status(201);

    // `trip-points-delete` is 30 a minute and `trip-view`, `trip-gpx` and `trip-trim` the same.
    let busy = web.ended_trip(3).await;
    for (name, method, route, limit) in [
        (
            "trip-points-delete",
            Method::Delete,
            format!("/trips/{busy}/points?ranges=0-0"),
            30,
        ),
        ("trip-gpx", Method::Get, format!("/trips/{busy}/gpx"), 30),
        ("trip-view", Method::Post, format!("/trips/{busy}/view"), 30),
        ("trip-trim", Method::Post, format!("/trips/{busy}/trim"), 30),
    ] {
        app.travel(61.seconds());
        for index in 0..limit {
            let answer = web.send(Some(&web.who), method, &route, None).await;
            assert_ne!(answer.status().as_u16(), 429, "{name}: request {index}");
        }
        let over = web.send(Some(&web.who), method, &route, None).await;
        assert_eq!(over.status().as_u16(), 429, "{name}");
    }

    Ok(())
}

/// The throttle of the points route: sixty batches a minute for an account, then a `429` with the key and a
/// `Retry-After`. Both point upload routes share that counter. Other operations have their own limits.
#[laravel::test]
async fn the_points_routes_share_sixty_a_minute_and_leave_other_operations_open(
    app: Application,
) -> laravel::Result<()> {
    // Hold the clock still so the route buckets cannot refill during the bursts.
    app.freeze_time();
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(2).await;
        let points = format!("/trips/{uuid}/points");
        let nothing_to_delete = format!("/trips/{uuid}/points?ranges=50-50");

        // `trip-points-delete`: thirty a minute. The thirty-first is refused.
        for index in 0..30 {
            let answer = scene.delete(&nothing_to_delete).await;
            assert_eq!(answer.status().as_u16(), 200, "{mount:?}: delete {index}");
        }
        let refused = scene.delete(&nothing_to_delete).await;
        assert_eq!(refused.status().as_u16(), 429, "{mount:?}");
        // The points route has not been touched by that: it still has its sixty (one is used by `ended_trip`).
        for index in 1..60 {
            let answer = scene.post(&points, json!({ "points": walk(0, 2) })).await;
            assert_eq!(
                answer.status().as_u16(),
                200,
                "{mount:?}: batch {index}: {}",
                answer.text()
            );
            assert_eq!(answer.json(), json!({ "accepted": 0, "next_seq": 2 }));
        }

        // The sixty-first batch of the minute is refused, with the key and when to come back.
        let over = scene.post(&points, json!({ "points": walk(2, 1) })).await;
        over.assert_status(429);
        assert_eq!(
            over.json(),
            json!({ "message": "account.error.throttled" }),
            "{mount:?}"
        );
        assert_private(&over, "a throttled batch");
        over.assert_header_present("retry-after");
        let guarded = scene
            .post(
                &format!("/trips/{uuid}/unshared/points"),
                json!({ "points": walk(2, 1) }),
            )
            .await;
        guarded.assert_status(429);
        guarded.assert_header_present("retry-after");
        assert_private(&guarded, "a throttled guarded batch");
        assert_eq!(
            points_stored(&uuid).await,
            2,
            "{mount:?}: a refused batch stores nothing"
        );

        // Both routes that ran out stay out; every route that did not is open, in the same minute: a cut of the
        // ends counts for itself, not with the delete of points.
        assert_eq!(scene.delete(&nothing_to_delete).await.status().as_u16(), 429);
        assert_eq!(
            scene
                .post(&points, json!({ "points": walk(2, 1) }))
                .await
                .status()
                .as_u16(),
            429
        );
        let other = scene.trip().await;
        assert_eq!(scene.get(&format!("/trips/{other}")).await.status().as_u16(), 200);
        scene
            .post(&format!("/trips/{uuid}/trim"), json!({ "from_seq": 0 }))
            .await
            .assert_ok();
        assert_eq!(scene.get(&format!("/trips/{uuid}/gpx")).await.status().as_u16(), 200);
        assert_eq!(
            scene
                .post(&format!("/trips/{uuid}/view"), json!({}))
                .await
                .status()
                .as_u16(),
            201
        );
        assert_eq!(
            scene
                .patch(&format!("/trips/{other}"), json!({ "name": "Open" }))
                .await
                .status()
                .as_u16(),
            200
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A deleted account
// ---------------------------------------------------------------------------------------------

/// A device of an account that was deleted is told so, on every trip route, with a token and with a session:
/// `401 api.error.account_deleted` (it removes everything it holds for the account) and not the plain `401`
/// (which keeps it and asks for a sign-in). The deleted account's trips went with it.
#[laravel::test(app = app_with_database_sessions)]
async fn a_deleted_accounts_token_and_session_are_told_it_is_gone_on_every_trip_route(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(3).await;
        let email = format!("mari_{}@example.com", mount.tag());
        // The account deletes itself from another device: the app's own route, with the password.
        let phone = app
            .post("/api/auth/login")
            .json(json!({ "email": email, "password": PASSWORD, "device": "Pixel 9" }))
            .await;
        let phone = phone.json()["token"].as_str().expect("a token").to_owned();
        app.delete("/api/me")
            .token(&phone)
            .json(json!({ "password": PASSWORD }))
            .await
            .assert_status(204);
        assert_eq!(
            points_stored(&uuid).await,
            0,
            "{mount:?}: the trips went with the account"
        );

        for (method, route, body) in [
            (Method::Get, "/trips".to_owned(), None),
            (Method::Get, format!("/trips/{uuid}"), None),
            (
                Method::Put,
                format!("/trips/{}", laravel::str::uuid()),
                Some(json!({ "started_at_ms": T0 })),
            ),
            (Method::Patch, format!("/trips/{uuid}"), Some(json!({ "name": "x" }))),
            (
                Method::Post,
                format!("/trips/{uuid}/points"),
                Some(json!({ "points": walk(3, 1) })),
            ),
            (Method::Delete, format!("/trips/{uuid}/points?ranges=0-1"), None),
            (Method::Get, format!("/trips/{uuid}/gpx"), None),
            (Method::Post, format!("/trips/{uuid}/view"), None),
            (
                Method::Post,
                format!("/trips/{uuid}/trim"),
                Some(json!({ "from_seq": 1 })),
            ),
            (Method::Get, format!("/trips/{uuid}/unshared"), None),
            (Method::Get, format!("/trips/{uuid}?revision=1&fields=seq"), None),
            (
                Method::Post,
                format!("/trips/{uuid}/unshared/points"),
                Some(json!({ "points": walk(3, 1) })),
            ),
            (
                Method::Patch,
                format!("/trips/{uuid}/unshared"),
                Some(json!({ "name": "Fixture", "ended_at_ms": T0 + 180_000 })),
            ),
            (
                Method::Delete,
                format!("/trips/{uuid}/unshared"),
                Some(json!({ "revision": "0".repeat(64) })),
            ),
            (Method::Delete, format!("/trips/{uuid}"), None),
        ] {
            let answer = scene.send(Some(&scene.who), method, &route, body).await;

            assert_eq!(answer.status().as_u16(), 401, "{mount:?} {route}: {}", answer.text());
            assert_eq!(
                answer.json(),
                json!({ "message": "api.error.account_deleted" }),
                "{mount:?} {route}"
            );
            assert_private(&answer, &route);
        }
    }

    Ok(())
}

/// A reset may delete the exact revision only, and cannot remove grants invisible in the share list.
#[laravel::test]
async fn conditional_deletion_preserves_changed_or_shared_trips(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let trip = format!("/trips/{}", scene.trip_with(10).await);
        let unshared = format!("{trip}/unshared");
        let inspected = scene.get(&unshared).await;
        let expected = inspected.json()["revision"].as_str().expect("a revision").to_owned();
        let finished = scene
            .patch(
                &format!("{unshared}?revision={expected}&next_seq=10"),
                json!({ "name": "Fixture", "ended_at_ms": T0 + 180_000 }),
            )
            .await;
        finished.assert_ok();
        let first_revision = finished.json()["revision"].as_str().expect("a revision").to_owned();
        let guard = scene.get(&unshared).await;
        guard.assert_ok();
        assert_private(&guard, &unshared);
        assert_eq!(guard.json()["revision"], first_revision);
        assert_eq!(guard.json()["has_shares"], false);
        scene.send(None, Method::Get, &unshared, None).await.assert_status(401);
        scene
            .send(Some(&scene.other), Method::Get, &unshared, None)
            .await
            .assert_status(404);
        let remove = |revision: &str| Some(json!({ "revision": revision }));
        scene
            .send(Some(&scene.other), Method::Delete, &unshared, remove(&first_revision))
            .await
            .assert_status(404);
        scene
            .send(Some(&scene.who), Method::Delete, &unshared, remove("invalid"))
            .await
            .assert_status(422);

        let absent = scene
            .send(Some(&scene.who), Method::Delete, &unshared, Some(json!({})))
            .await;
        assert_refused(&absent, "revision", "api.error.required", "missing deletion revision");

        // A same-clock rename still changes the revision.
        scene
            .patch(&trip, json!({ "name": "Developer's name" }))
            .await
            .assert_ok();
        scene
            .send(Some(&scene.who), Method::Delete, &unshared, remove(&first_revision))
            .await
            .assert_status(412);
        let renamed = scene.get(&unshared).await;
        assert_eq!(renamed.json()["trip"]["name"], "Developer's name");
        let revision = renamed.json()["revision"].as_str().expect("a revision").to_owned();

        scene.post(&format!("{trip}/view"), json!({})).await.assert_status(201);
        assert_eq!(scene.get(&format!("{trip}/shares")).await.json()["shares"], json!([]));
        assert_eq!(scene.get(&unshared).await.json()["has_shares"], true);
        scene
            .send(Some(&scene.who), Method::Delete, &unshared, remove(&revision))
            .await
            .assert_status(412);
        // Expiry removes access immediately, but the stored grant still prevents conditional deletion.
        app.travel(11.minutes());
        assert_eq!(scene.get(&unshared).await.json()["has_shares"], true);
        scene
            .send(Some(&scene.who), Method::Delete, &unshared, remove(&revision))
            .await
            .assert_status(412);
        scene.get(&trip).await.assert_ok();
        scene.delete(&trip).await.assert_status(204);

        let lone = format!("/trips/{}", scene.ended_trip(3).await);
        let unshared = format!("{lone}/unshared");
        let guard = scene.get(&unshared).await;
        let revision = guard.json()["revision"].as_str().expect("a revision").to_owned();
        scene
            .send(Some(&scene.who), Method::Delete, &unshared, remove(&revision))
            .await
            .assert_status(204);
        scene.get(&lone).await.assert_status(404);
        scene
            .put(&lone, json!({ "started_at_ms": T0 }))
            .await
            .assert_status(404);
    }

    Ok(())
}

/// Guarded mutations test the version and sequence while holding the same lock as ordinary edits.
#[laravel::test]
async fn guarded_upload_checks_the_retained_prefix_and_refuses_other_owners_or_changes(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let trip = format!("/trips/{}", scene.trip().await);
        let guards = format!("{trip}/unshared");
        let read = format!("{trip}?fields=seq&revision=1");
        let original = scene.get(&read).await;
        assert_eq!(original.json()["pristine_upload"], true);
        let revision = original.json()["revision"].as_str().expect("revision").to_owned();
        let batch = format!("{guards}/points?revision={revision}");
        let finish = |revision: &str, next: usize| format!("{guards}?revision={revision}&next_seq={next}");
        let end = json!({ "name": "Fixture", "ended_at_ms": T0 + 180_000 });

        scene
            .send(Some(&scene.other), Method::Get, &read, None)
            .await
            .assert_status(404);
        scene
            .send(
                Some(&scene.other),
                Method::Post,
                &batch,
                Some(json!({ "points": walk(0, 1) })),
            )
            .await
            .assert_status(404);
        scene
            .send(
                Some(&scene.other),
                Method::Patch,
                &finish(&revision, 0),
                Some(end.clone()),
            )
            .await
            .assert_status(404);

        scene
            .post(&format!("{guards}/points"), json!({ "points": walk(0, 1) }))
            .await
            .assert_status(412);
        scene
            .patch(&format!("{guards}?next_seq=0"), end.clone())
            .await
            .assert_status(412);
        scene
            .patch(&format!("{guards}?revision={revision}"), end.clone())
            .await
            .assert_status(412);
        for (field, body) in [
            ("name", json!({ "ended_at_ms": T0 + 180_000 })),
            ("ended_at_ms", json!({ "name": "Fixture" })),
        ] {
            let refused = scene.patch(&finish(&revision, 0), body).await;
            assert_refused(&refused, field, "api.error.required", "incomplete guarded finish");
        }

        let gap = scene.post(&batch, json!({ "points": walk(3, 1) })).await;
        gap.assert_status(409);
        assert_eq!(gap.json()["next_seq"], 0);
        let written = scene.post(&batch, json!({ "points": walk(0, 3) })).await;
        written.assert_ok();
        let stored = written.json()["revision"].as_str().expect("revision").to_owned();
        assert_ne!(revision, stored);
        assert_eq!(scene.get(&read).await.json()["revision"], stored);
        for fields in ["", "&fields=charging", "&fields=seq"] {
            let url = format!("{trip}?max_points=2{fields}");
            let bounded = scene.get(&format!("{url}&revision=1")).await;
            bounded.assert_status(412);
            assert_private(&bounded, "the guarded prefix exceeds the requested limit");
            let ordinary = scene.get(&url).await;
            ordinary.assert_ok();
            assert_eq!(
                ordinary.json()["track"]["count"],
                if fields == "&fields=seq" { 3 } else { 2 }
            );
        }
        assert_eq!(
            scene.get(&format!("{read}&max_points=3")).await.json()["has_sensors"],
            false
        );
        let overlap = scene.post(&batch, json!({ "points": walk(0, 1) })).await;
        overlap.assert_status(409);
        assert_eq!(overlap.json()["next_seq"], 3);
        scene
            .post(&batch, json!({ "points": walk(3, 1) }))
            .await
            .assert_status(412);
        scene.patch(&finish(&stored, 2), end.clone()).await.assert_status(412);

        scene.delete(&format!("{trip}/points?ranges=1-1")).await.assert_ok();
        let edited = scene.get(&read).await;
        assert_eq!(edited.json()["pristine_upload"], false);
        assert_eq!(edited.json()["track"]["seq"], json!([0, 2]));
        let current = edited.json()["revision"].as_str().expect("revision").to_owned();
        scene
            .post(
                &format!("{guards}/points?revision={current}"),
                json!({ "points": walk(3, 1) }),
            )
            .await
            .assert_status(412);
        scene.patch(&finish(&current, 3), end.clone()).await.assert_status(412);

        let other = format!("/trips/{}", scene.trip_with(2).await);
        let original = scene.get(&format!("{other}/unshared")).await;
        let before = original.json()["revision"].as_str().expect("revision").to_owned();
        scene.patch(&other, json!({ "name": "Keep my edit" })).await.assert_ok();
        scene
            .patch(&format!("{other}/unshared?revision={before}&next_seq=2"), end)
            .await
            .assert_status(412);
        assert_eq!(scene.get(&other).await.json()["trip"]["name"], "Keep my edit");

        let sensors = format!("/trips/{}", scene.trip().await);
        let mut fixes = walk(0, 1);
        fixes[0]["charging"] = json!(false);
        scene
            .post(&format!("{sensors}/points"), json!({ "points": fixes }))
            .await
            .assert_ok();
        let inspected = scene
            .get(&format!("{sensors}?fields=seq&revision=1&max_points=2"))
            .await;
        assert_eq!(inspected.json()["has_sensors"], true);
        assert!(inspected.json()["track"].get("charging").is_none());
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Cut the ends off
// ---------------------------------------------------------------------------------------------

/// The `t` of point `seq` of `walk`.
fn at(seq: i64) -> i64 {
    T0 + seq * 5_000
}

async fn stored_trip(uuid: &str) -> laravel::Result<Trip> {
    let uuid = laravel::str::Uuid::parse_str(uuid).expect("a uuid");

    Ok(Trip::with_uuid(uuid).await?.expect("the trip"))
}

/// What the points of a trip made beside its row: the stored line and the heat cells, as text.
async fn drawn(uuid: &str) -> laravel::Result<(Option<String>, Option<String>)> {
    let id = stored_trip(uuid).await?.id;
    let line = db::query!("SELECT ST_AsText(line) FROM trip_lines WHERE trip_id = {id}")
        .select_one_as::<String>()
        .await?;
    let cells = db::query!(
        "SELECT string_agg(ROW(level, x, y)::text, ' ' ORDER BY level, x, y) FROM trip_cells WHERE trip_id = {id}"
    )
    .select_one_as::<Option<String>>()
    .await?
    .flatten();

    Ok((line, cells))
}

/// `trip` is over the points `from..=to` of `walk`, with their times.
fn assert_kept(trip: &Value, from: i64, to: i64, what: &str) {
    assert_eq!(trip["totals"]["point_count"], to - from + 1, "{what}: {trip}");
    assert_eq!(trip["started_at_ms"], at(from), "{what}");
    assert_eq!(trip["ended_at_ms"], at(to), "{what}");
}

impl Scene<'_> {
    async fn trim(&self, uuid: &str, ends: Value) -> TestResponse {
        self.post(&format!("/trips/{uuid}/trim"), ends).await
    }

    async fn send_walk(&self, uuid: &str, from: i64, count: i64) -> Value {
        let answer = self
            .post(&format!("/trips/{uuid}/points"), json!({ "points": walk(from, count) }))
            .await;
        answer.assert_ok();

        answer.json()
    }

    /// The numbers of the points the trip has, and where its breaks are.
    async fn numbers(&self, uuid: &str) -> (Value, Value) {
        let track = self.get(&format!("/trips/{uuid}?fields=seq")).await.json()["track"].clone();

        (track["seq"].clone(), track["starts"].clone())
    }
}

fn seqs(range: std::ops::RangeInclusive<i64>) -> Value {
    json!(range.collect::<Vec<_>>())
}

#[laravel::test]
async fn cutting_both_ends_leaves_the_trip_those_points_alone_would_make(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(20).await;
        // The same ten points as a trip of their own: what the cut one must be.
        let alone = scene.trip().await;
        let points: Vec<Value> = walk(5, 10)
            .into_iter()
            .enumerate()
            .map(|(seq, mut point)| {
                point["seq"] = json!(seq);
                point
            })
            .collect();
        scene
            .post(&format!("/trips/{alone}/points"), json!({ "points": points }))
            .await
            .assert_ok();
        scene
            .patch(&format!("/trips/{alone}"), json!({ "ended_at_ms": at(14) }))
            .await
            .assert_ok();

        let cut = scene.trim(&uuid, json!({ "from_seq": 5, "to_seq": 14 })).await;

        cut.assert_ok();
        assert_private(&cut, "a cut of the ends");
        let trip = cut.json()["trip"].clone();
        assert_eq!(cut.json(), json!({ "trip": trip }), "{mount:?}");
        assert_eq!(
            trip,
            scene.summary(&uuid).await,
            "{mount:?}: the answer is the trip as it is now"
        );
        assert_kept(&trip, 5, 14, &format!("{mount:?}"));
        let wanted = scene.summary(&alone).await;
        assert_eq!(trip["totals"], wanted["totals"], "{mount:?}: every number");
        assert_eq!(trip["bbox"], wanted["bbox"], "{mount:?}");
        assert_eq!(
            drawn(&uuid).await?,
            drawn(&alone).await?,
            "{mount:?}: the line and the heat"
        );
        assert_eq!(trip["next_seq"], 20, "{mount:?}: the numbering goes on where it was");
        assert_eq!(scene.numbers(&uuid).await, (seqs(5..=14), json!([])), "{mount:?}");
        assert_eq!(points_stored(&uuid).await, 10);
        assert_eq!(stored_trip(&uuid).await?.cut_after_seq, Some(14));

        // Repeating it changes nothing, not even when the trip last changed.
        app.travel(2.seconds());
        let again = scene.trim(&uuid, json!({ "from_seq": 5, "to_seq": 14 })).await;
        assert_eq!(again.json(), json!({ "trip": trip }), "{mount:?}");

        // Cutting the start more does not forget where the end was cut.
        let start = scene.trim(&uuid, json!({ "from_seq": 7, "to_seq": null })).await;
        assert_kept(&start.json()["trip"], 7, 14, &format!("{mount:?} the start again"));
        assert_eq!(stored_trip(&uuid).await?.cut_after_seq, Some(14));
        // No later call moves the end cut up, and a smaller one moves it down.
        let past = scene.trim(&uuid, json!({ "to_seq": 19 })).await;
        assert_kept(&past.json()["trip"], 7, 14, &format!("{mount:?} past the cut"));
        assert_eq!(stored_trip(&uuid).await?.cut_after_seq, Some(14));
        let shorter = scene.trim(&uuid, json!({ "to_seq": 12 })).await;
        assert_kept(&shorter.json()["trip"], 7, 12, &format!("{mount:?} shorter"));
        assert_eq!(stored_trip(&uuid).await?.cut_after_seq, Some(12));
    }

    Ok(())
}

#[laravel::test]
async fn an_end_that_was_cut_stays_cut_when_the_phone_sends_more(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(10).await;
        scene.trim(&uuid, json!({ "to_seq": 6 })).await.assert_ok();
        let cut = scene.summary(&uuid).await;
        let stored = drawn(&uuid).await?;

        // A late batch is taken off the phone's queue, without a `409`, and not stored.
        assert_eq!(
            scene.send_walk(&uuid, 10, 5).await,
            json!({ "accepted": 0, "next_seq": 15 }),
            "{mount:?}"
        );
        // A lost reply, a batch that overlaps, and the old points that were cut: nothing comes back.
        assert_eq!(
            scene.send_walk(&uuid, 10, 5).await,
            json!({ "accepted": 0, "next_seq": 15 })
        );
        assert_eq!(
            scene.send_walk(&uuid, 12, 6).await,
            json!({ "accepted": 0, "next_seq": 18 })
        );
        assert_eq!(
            scene.send_walk(&uuid, 0, 10).await,
            json!({ "accepted": 0, "next_seq": 18 })
        );
        let gap = scene
            .post(&format!("/trips/{uuid}/points"), json!({ "points": walk(30, 1) }))
            .await;
        gap.assert_status(409);
        assert_eq!(gap.json()["next_seq"], 18, "{mount:?}");
        assert_eq!(points_stored(&uuid).await, 7, "{mount:?}");
        let after = scene.summary(&uuid).await;
        assert_eq!(after["next_seq"], 18);
        for key in ["totals", "bbox", "started_at_ms", "ended_at_ms", "name"] {
            assert_eq!(after[key], cut[key], "{mount:?}: {key}");
        }
        assert_eq!(drawn(&uuid).await?, stored, "{mount:?}");

        // The guarded upload takes no ended trip, so a cut one neither.
        let read = scene.get(&format!("/trips/{uuid}/unshared")).await.json();
        let revision = read["revision"].as_str().expect("revision");
        scene
            .post(
                &format!("/trips/{uuid}/unshared/points?revision={revision}"),
                json!({ "points": walk(18, 1) }),
            )
            .await
            .assert_status(412);

        // A repeated create changes nothing, and an end sent again (a lost reply) is answered, not obeyed.
        let created = scene
            .put(&format!("/trips/{uuid}"), json!({ "started_at_ms": T0 }))
            .await;
        assert_eq!(created.json()["trip"]["ended_at_ms"], at(6), "{mount:?}");
        for ended_at_ms in [T0 + 3_600_000, at(40), T0 - 1] {
            let ended = scene
                .patch(
                    &format!("/trips/{uuid}"),
                    json!({ "ended_at_ms": ended_at_ms, "lang": "nb" }),
                )
                .await;
            ended.assert_ok();
            assert_eq!(ended.json()["trip"]["ended_at_ms"], at(6), "{mount:?} {ended_at_ms}");
        }
        let named = scene
            .patch(
                &format!("/trips/{uuid}"),
                json!({ "ended_at_ms": at(40), "name": "Kort tur" }),
            )
            .await;
        assert_eq!(
            named.json()["trip"]["name"],
            "Kort tur",
            "{mount:?}: the rest of it still counts"
        );
        assert_eq!(named.json()["trip"]["ended_at_ms"], at(6));

        // A stretch is deleted as ever, and the end stays cut after it.
        scene
            .delete(&format!("/trips/{uuid}/points?ranges=4-6"))
            .await
            .assert_ok();
        assert_eq!(
            scene.send_walk(&uuid, 18, 2).await,
            json!({ "accepted": 0, "next_seq": 20 })
        );
        assert_eq!(scene.numbers(&uuid).await.0, seqs(0..=3), "{mount:?}");
    }

    Ok(())
}

#[laravel::test]
async fn points_not_yet_sent_when_the_end_was_cut_are_kept_up_to_the_cut(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        // Ended with ten points up; the device still holds the ones from 10.
        let uuid = scene.ended_trip(10).await;
        let cut = scene.trim(&uuid, json!({ "from_seq": 2, "to_seq": 14 })).await;
        cut.assert_ok();
        assert_kept(&cut.json()["trip"], 2, 9, &format!("{mount:?}"));

        assert_eq!(
            scene.send_walk(&uuid, 10, 3).await,
            json!({ "accepted": 3, "next_seq": 13 })
        );
        assert_kept(&scene.summary(&uuid).await, 2, 12, &format!("{mount:?} inside"));
        // A batch over the cut: what is inside is stored, the rest is only acknowledged.
        assert_eq!(
            scene.send_walk(&uuid, 13, 7).await,
            json!({ "accepted": 2, "next_seq": 20 })
        );
        let trip = scene.summary(&uuid).await;
        assert_kept(&trip, 2, 14, &format!("{mount:?} over the cut"));
        assert_eq!(scene.numbers(&uuid).await, (seqs(2..=14), json!([])), "{mount:?}");
        let distance = trip["totals"]["distance_m"].as_f64().expect("a distance");
        assert!((distance - 12.0 * 11.12).abs() < 0.5, "{mount:?}: {distance}");
        assert_eq!(
            scene.send_walk(&uuid, 20, 3).await,
            json!({ "accepted": 0, "next_seq": 23 })
        );
        assert_eq!(points_stored(&uuid).await, 13, "{mount:?}");
    }

    Ok(())
}

#[laravel::test]
async fn an_end_that_was_left_keeps_its_time_and_takes_later_points(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(10).await;

        let cut = scene.trim(&uuid, json!({ "from_seq": 3 })).await.json()["trip"].clone();
        assert_eq!(cut["started_at_ms"], at(3), "{mount:?}");
        assert_eq!(cut["ended_at_ms"], T0 + 3_600_000, "{mount:?}: the end was left");
        assert_eq!(stored_trip(&uuid).await?.cut_after_seq, None);

        // Later points are folded onto what is left, without a break, and the start stays cut.
        assert_eq!(
            scene.send_walk(&uuid, 10, 5).await,
            json!({ "accepted": 5, "next_seq": 15 })
        );
        let trip = scene.summary(&uuid).await;
        assert_eq!(trip["totals"]["point_count"], 12, "{mount:?}");
        assert_eq!(trip["started_at_ms"], at(3));
        let distance = trip["totals"]["distance_m"].as_f64().expect("a distance");
        assert!((distance - 11.0 * 11.12).abs() < 0.5, "{mount:?}: {distance}");
        assert_eq!(scene.numbers(&uuid).await, (seqs(3..=14), json!([])), "{mount:?}");
        let ended = scene
            .patch(&format!("/trips/{uuid}"), json!({ "ended_at_ms": at(14) }))
            .await;
        assert_eq!(
            ended.json()["trip"]["ended_at_ms"],
            at(14),
            "{mount:?}: an end still counts"
        );

        // A hidden zone at the end of it is deleted as ever: later points still arrive, after a break.
        scene
            .delete(&format!("/trips/{uuid}/points?ranges=13-14"))
            .await
            .assert_ok();
        assert_eq!(
            scene.send_walk(&uuid, 15, 2).await,
            json!({ "accepted": 2, "next_seq": 17 })
        );
        let (numbers, starts) = scene.numbers(&uuid).await;
        assert_eq!(numbers, json!([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 15, 16]), "{mount:?}");
        assert_eq!(starts, json!([10]), "{mount:?}");

        // A start that was left keeps the time the device gave it, wherever its first fix is.
        let early = laravel::str::uuid().to_string();
        scene
            .put(&format!("/trips/{early}"), json!({ "started_at_ms": T0 - 60_000 }))
            .await
            .assert_status(201);
        scene.send_walk(&early, 0, 10).await;
        scene
            .patch(&format!("/trips/{early}"), json!({ "ended_at_ms": at(6) }))
            .await
            .assert_ok();
        let cut = scene.trim(&early, json!({ "to_seq": 8 })).await.json()["trip"].clone();
        assert_eq!(cut["started_at_ms"], T0 - 60_000, "{mount:?}");
        assert_eq!(cut["ended_at_ms"], at(8), "{mount:?}");
        // A new start past an end that was left would put the end before it: the last kept fix is the end then.
        scene
            .patch(&format!("/trips/{uuid}"), json!({ "ended_at_ms": at(6) }))
            .await
            .assert_ok();
        let passed = scene.trim(&uuid, json!({ "from_seq": 9 })).await.json()["trip"].clone();
        assert_eq!(passed["started_at_ms"], at(9), "{mount:?}");
        assert_eq!(passed["ended_at_ms"], at(16), "{mount:?}");
        // The end the device gave, sent again after a lost reply, is now before the start.
        let resent = scene
            .patch(&format!("/trips/{uuid}"), json!({ "ended_at_ms": at(6) }))
            .await;
        assert_refused(&resent, "ended_at_ms", "api.error.out_of_range", &format!("{mount:?}"));
    }

    Ok(())
}

#[laravel::test]
async fn a_batch_that_is_only_acknowledged_still_moves_the_trip(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(10).await;
        scene.trim(&uuid, json!({ "to_seq": 6 })).await.assert_ok();
        app.travel(5.minutes());
        let since = scene.get("/trips").await.json()["server_time"]
            .as_str()
            .expect("server time")
            .to_owned();
        let before = scene.summary(&uuid).await["updated_at"].clone();
        app.travel(10.minutes());

        assert_eq!(
            scene.send_walk(&uuid, 10, 5).await,
            json!({ "accepted": 0, "next_seq": 15 })
        );

        // Another device learns the new `next_seq` from its next sync.
        assert_ne!(scene.summary(&uuid).await["updated_at"], before, "{mount:?}");
        let next = scene.get(&format!("/trips?since={since}")).await.json();
        assert_eq!(next["trips"][0]["uuid"], uuid.as_str(), "{mount:?}: {next}");
        assert_eq!(next["trips"][0]["next_seq"], 15, "{mount:?}");
    }

    Ok(())
}

#[laravel::test]
async fn a_cut_can_name_a_number_that_was_deleted(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        for (ends, from, to) in [(json!({ "from_seq": 4 }), 6, 9), (json!({ "to_seq": 4 }), 0, 2)] {
            let uuid = scene.ended_trip(10).await;
            scene
                .delete(&format!("/trips/{uuid}/points?ranges=3-5"))
                .await
                .assert_ok();

            let cut = scene.trim(&uuid, ends.clone()).await;

            cut.assert_ok();
            let trip = &cut.json()["trip"];
            let what = format!("{mount:?} {ends}");
            assert_eq!(trip["totals"]["point_count"], to - from + 1, "{what}");
            assert_eq!(scene.numbers(&uuid).await.0, seqs(from..=to), "{what}");
            // Only the cut end's time is that of a kept fix; the other end keeps the one the device gave.
            if from > 0 {
                assert_eq!(trip["started_at_ms"], at(from), "{what}");
            } else {
                assert_eq!(trip["ended_at_ms"], at(to), "{what}");
                assert_eq!(stored_trip(&uuid).await?.cut_after_seq, Some(4), "{what}");
            }
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_cut_that_cannot_be_made_is_refused_and_changes_nothing(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let running = scene.trip_with(10).await;
        let refused = scene.trim(&running, json!({ "from_seq": 2 })).await;
        assert_refused(&refused, "trip", "api.error.trip_running", &format!("{mount:?}"));
        assert_eq!(points_stored(&running).await, 10);

        let uuid = scene.ended_trip(10).await;
        scene
            .delete(&format!("/trips/{uuid}/points?ranges=3-5"))
            .await
            .assert_ok();
        let before = scene.summary(&uuid).await;
        for (ends, field, key) in [
            (json!({}), "from_seq", "api.error.required"),
            (
                json!({ "from_seq": null, "to_seq": null }),
                "from_seq",
                "api.error.required",
            ),
            (json!({ "from_seq": -1 }), "from_seq", "api.error.out_of_range"),
            (json!({ "to_seq": -1 }), "to_seq", "api.error.out_of_range"),
            (json!({ "to_seq": 2_000_001 }), "to_seq", "api.error.out_of_range"),
            (json!({ "from_seq": "north" }), "from_seq", "api.error.invalid"),
            (json!({ "to_seq": 4.5 }), "to_seq", "api.error.invalid"),
            (json!({ "from_seq": 6, "to_seq": 6 }), "to_seq", "api.error.invalid"),
            (json!({ "from_seq": 7, "to_seq": 2 }), "to_seq", "api.error.invalid"),
            // Fewer than two points would be left: one, none, or one with a hole where the other was.
            (json!({ "from_seq": 9 }), "trip", "api.error.trip_trim_too_short"),
            (json!({ "from_seq": 50 }), "trip", "api.error.trip_trim_too_short"),
            (json!({ "to_seq": 0 }), "trip", "api.error.trip_trim_too_short"),
            (
                json!({ "from_seq": 3, "to_seq": 6 }),
                "trip",
                "api.error.trip_trim_too_short",
            ),
        ] {
            let refused = scene.trim(&uuid, ends.clone()).await;
            assert_refused(&refused, field, key, &format!("{mount:?} {ends}"));
        }
        assert_eq!(scene.summary(&uuid).await, before, "{mount:?}");
        assert_eq!(points_stored(&uuid).await, 7, "{mount:?}");
        assert_eq!(stored_trip(&uuid).await?.cut_after_seq, None);

        // Two points are a trip.
        let two = scene.trim(&uuid, json!({ "from_seq": 6, "to_seq": 7 })).await;
        two.assert_ok();
        assert_kept(&two.json()["trip"], 6, 7, &format!("{mount:?}"));
    }

    Ok(())
}

#[laravel::test]
async fn a_cut_names_the_trip_again_from_what_is_left_unless_a_person_named_it(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        // Twenty points far from every name, then past Besseggen.
        let uuid = scene.trip_with(20).await;
        let mut past = past_besseggen(41);
        for (index, point) in past.iter_mut().enumerate() {
            point["seq"] = json!(20 + index);
            point["t"] = json!(at(20 + index as i64));
        }
        past[0]["new_segment"] = json!(true);
        scene
            .post(&format!("/trips/{uuid}/points"), json!({ "points": past }))
            .await
            .assert_ok();
        scene
            .patch(&format!("/trips/{uuid}"), json!({ "ended_at_ms": at(60) }))
            .await
            .assert_ok();
        assert_eq!(scene.summary(&uuid).await["name"], "Besseggen 18. des.", "{mount:?}");

        let cut = scene.trim(&uuid, json!({ "to_seq": 19 })).await;
        assert_eq!(cut.json()["trip"]["name"], "18. des.", "{mount:?}");

        // The lookup's write can fail after the cut is stored, leaving the name of the part that is gone: the
        // same request names the trip again, although no point goes.
        let id = stored_trip(&uuid).await?.id;
        db::query!("UPDATE trips SET name = 'Besseggen 18. des.' WHERE id = {id}")
            .update()
            .await?;
        app.travel(2.seconds());
        let retried = scene.trim(&uuid, json!({ "to_seq": 19 })).await.json()["trip"].clone();
        assert_eq!(retried["name"], "18. des.", "{mount:?}");
        assert_ne!(retried["updated_at"], cut.json()["trip"]["updated_at"], "{mount:?}");
        // With the name right, repeating it writes nothing.
        app.travel(2.seconds());
        let again = scene.trim(&uuid, json!({ "to_seq": 19 })).await;
        assert_eq!(again.json()["trip"], retried, "{mount:?}");

        scene
            .patch(&format!("/trips/{uuid}"), json!({ "name": "Min tur" }))
            .await
            .assert_ok();
        let typed = scene.trim(&uuid, json!({ "from_seq": 4 })).await;
        assert_eq!(typed.json()["trip"]["name"], "Min tur", "{mount:?}");
    }

    Ok(())
}

#[laravel::test(app = app_without_a_basemap)]
async fn a_repeated_cut_keeps_the_name_when_the_tiles_cannot_be_read(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        // Longer than the two hidden ends, so that there is a part to look up.
        let uuid = scene.ended_trip(60).await;
        let id = stored_trip(&uuid).await?.id;
        // A name from the tiles, as the end would have given it had they been there.
        let from_the_tiles = async || {
            db::query!("UPDATE trips SET name = 'Besseggen 18. des.' WHERE id = {id}")
                .update()
                .await
        };
        from_the_tiles().await?;

        // Points go, so the name may be of a part that is gone: the date takes its place.
        let cut = scene.trim(&uuid, json!({ "to_seq": 49 })).await.json()["trip"].clone();
        assert_eq!(cut["name"], "18. des.", "{mount:?}");

        // Nothing goes when it is repeated, and the name that is there stays.
        from_the_tiles().await?;
        app.travel(2.seconds());
        let again = scene.trim(&uuid, json!({ "to_seq": 49 })).await.json()["trip"].clone();
        assert_eq!(again["name"], "Besseggen 18. des.", "{mount:?}");
        assert_eq!(again["updated_at"], cut["updated_at"], "{mount:?}");

        // A trip with no name at all still gets the date.
        db::query!("UPDATE trips SET name = NULL WHERE id = {id}")
            .update()
            .await?;
        let unnamed = scene.trim(&uuid, json!({ "to_seq": 49 })).await;
        assert_eq!(unnamed.json()["trip"]["name"], "18. des.", "{mount:?}");
    }

    Ok(())
}

#[laravel::test]
async fn only_the_owner_can_change_the_statistics_choice(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.ended_trip(30).await;
        let path = format!("/trips/{uuid}");
        assert_eq!(scene.summary(&uuid).await["in_stats"], true);
        let changed = scene.patch(&path, json!({"in_stats":false})).await;
        changed.assert_ok();
        assert_eq!(changed.json()["trip"]["in_stats"], false);
        scene.patch(&path, json!({"name":"Another name"})).await.assert_ok();
        scene
            .send(Some(&scene.other), Method::Patch, &path, Some(json!({"in_stats":true})))
            .await
            .assert_status(404);
        for bad in [json!("maybe"), json!(null), json!([])] {
            scene.patch(&path, json!({"in_stats":bad})).await.assert_status(422);
        }
        assert_eq!(scene.summary(&uuid).await["in_stats"], false);
    }
    Ok(())
}

/// Neither a delayed request nor an old checkpoint can claim the new numbers after a privacy cut.
#[laravel::test]
async fn a_fenced_checkpoint_rejects_late_batches(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let scene = Scene::on(&app, mount).await?;
        let uuid = scene.trip().await;
        let trip = format!("/trips/{uuid}");
        let route = format!("{trip}/points");
        let fence = json!({ "started_at_ms": T0, "fence_upload": true });
        let first = scene.put(&trip, fence.clone()).await;
        first.assert_ok();
        assert_eq!(first.json()["upload_epoch"], 1);
        assert_eq!(first.json()["trip"]["next_seq"], 0);
        let late = scene.post(&route, json!({"points": walk(0, 3)})).await;
        late.assert_status(409);
        assert_eq!(late.json()["upload_epoch"], 1);
        support::answers::check("upload-conflict", late.json());
        assert_eq!(points_stored(&uuid).await, 0);

        let resend = json!({"points": walk(0, 2), "upload_epoch": 1});
        scene.post(&route, resend.clone()).await.assert_ok();
        let next = scene.put(&trip, fence).await;
        assert_eq!(next.json()["trip"]["next_seq"], 2);
        assert_eq!(next.json()["upload_epoch"], 2);
        scene.post(&route, resend).await.assert_status(409);
        assert_eq!(points_stored(&uuid).await, 2);
        scene
            .post(&route, json!({"points": walk(2, 1), "upload_epoch": -1}))
            .await
            .assert_status(422);
        scene.delete(&format!("{route}?ranges=0-0")).await.assert_ok();
        assert_eq!(stored_trip(&uuid).await?.started_at.as_millisecond(), T0 + 5_000);
        scene.delete(&format!("{route}?ranges=1-1")).await.assert_ok();
        scene
            .post(&route, json!({"points": walk(2, 1), "upload_epoch": 2}))
            .await
            .assert_ok();
        assert_eq!(stored_trip(&uuid).await?.started_at.as_millisecond(), T0 + 10_000);
    }
    Ok(())
}
