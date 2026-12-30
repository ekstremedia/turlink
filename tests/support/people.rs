//! People, mounts and a walk whose hidden ends can be told apart: what the tests of sharing, friends and old
//! trips (`tests/sharing.rs`, `tests/friends.rs`, `tests/old_trips.rs`) are built from.
//!
//! A route that exists under both mounts is one table of cases run against **both**: `/api` with a bearer
//! token and `/account` with the site's session (`Mount`). Every person here is made up.
//!
//! The walk ([`walk`]) is a straight line north of 60 N, 10 E: point `i` has the time `T0 + 5 s · i`, the
//! latitude `60 + 0.000112° · i` and the height `1000.0625 + 0.25 m · i`, so that **every number of a point is its
//! own** and a number of a hidden point found anywhere in an answer is a leak ([`leaks`]). Which points a cut
//! leaves is worked out from the contract's words ([`visible`]) and not from the server's code.

use app::models::{ApiToken, User};
use laravel::model::create;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use std::ops::RangeInclusive;

pub use super::accounts::test_password;

/// 2025-12-18 10:00:00 UTC.
pub const T0: i64 = 1_766_052_000_000;

/// How many points the walk has: 200, a straight line of about 2.5 km.
pub const POINTS: usize = 200;

/// The ways in to the routes both mounts have.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mount {
    /// The app: `Authorization: Bearer`, no session, no cookie.
    Api,
    /// The web map: the site's session, JSON answers.
    Account,
}

pub const MOUNTS: [Mount; 2] = [Mount::Api, Mount::Account];

impl Mount {
    pub fn path(self, route: &str) -> String {
        match self {
            Mount::Api => format!("/api{route}"),
            Mount::Account => format!("/account{route}"),
        }
    }

    /// Part of a made-up username: each mount has accounts of its own.
    pub fn tag(self) -> &'static str {
        match self {
            Mount::Api => "api",
            Mount::Account => "web",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Method {
    Get,
    Put,
    Post,
    Patch,
    Delete,
}

/// An account, and what it holds to prove who it is on either mount.
pub struct Person {
    pub user: User,
    token: String,
}

impl Person {
    pub fn id(&self) -> u64 {
        self.user.id
    }

    pub fn username(&self) -> &str {
        &self.user.username
    }
}

/// One mount of one test application: where requests go.
pub struct Site<'a> {
    pub app: &'a Application,
    pub mount: Mount,
}

impl<'a> Site<'a> {
    pub fn on(app: &'a Application, mount: Mount) -> Site<'a> {
        Site { app, mount }
    }

    /// A new account, `handle` made unique for this mount (`mari` is `mari_api` or `mari_web`).
    pub async fn person(&self, handle: &str) -> laravel::Result<Person> {
        let tag = self.mount.tag();
        let user = create!(User::factory() {
            name: format!("{} Eksempel", handle.to_uppercase()),
            username: format!("{handle}_{tag}"),
            email: format!("{handle}_{tag}@example.com"),
            password: test_password(),
        })
        .await?;
        let token = ApiToken::issue(&user, Some("Pixel 9")).await?;

        Ok(Person { user, token })
    }

    /// A request to a route the mount has, as `who` (or as nobody).
    pub async fn send(&self, who: Option<&Person>, method: Method, route: &str, body: Option<Value>) -> TestResponse {
        self.absolute(who, method, &self.mount.path(route), body).await
    }

    /// A request to a path as it is written (`/api/shared/…`, `/t/…`), as `who` or as nobody.
    pub async fn absolute(
        &self,
        who: Option<&Person>,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> TestResponse {
        let request = match method {
            Method::Get => self.app.get(path),
            Method::Put => self.app.put(path),
            Method::Post => self.app.post(path),
            Method::Patch => self.app.patch(path),
            Method::Delete => self.app.delete(path),
        }
        .header("accept", "application/json");
        // A session loads the account again on every request, so `acting_as` is given the account as it is in the
        // database now: a stale copy would make a model's update think a setting had not changed.
        let session_user = match (who, self.mount) {
            (Some(person), Mount::Account) => User::find(person.user.id)
                .await
                .ok()
                .flatten()
                .or(Some(person.user.clone())),
            _ => None,
        };
        let request = match (who, self.mount) {
            (Some(person), Mount::Api) => request.token(&person.token),
            (Some(_), Mount::Account) => request.acting_as(session_user.as_ref().expect("an account")),
            (None, _) => request,
        };

        match body {
            Some(body) => request.json(body).await,
            None => request.await,
        }
    }

    /// A visit to a page of the site as a browser makes it: no `Accept: application/json`, no account.
    pub async fn page(&self, path: &str) -> TestResponse {
        self.app.get(path).header("accept", "text/html").await
    }

    /// Opt in on an existing trip read without changing the mount's normal credential.
    pub async fn preview(&self, who: &Person, uuid: &str) -> TestResponse {
        let request = self
            .app
            .get(self.mount.path(&format!("/trips/{uuid}")))
            .header("accept", "application/json")
            .header("x-mark-preview", "1");
        match self.mount {
            Mount::Api => request.token(&who.token).await,
            Mount::Account => request.acting_as(&who.user).await,
        }
    }

    pub async fn get(&self, who: &Person, route: &str) -> TestResponse {
        self.send(Some(who), Method::Get, route, None).await
    }

    pub async fn post(&self, who: &Person, route: &str, body: Value) -> TestResponse {
        self.send(Some(who), Method::Post, route, Some(body)).await
    }

    pub async fn put(&self, who: &Person, route: &str, body: Value) -> TestResponse {
        self.send(Some(who), Method::Put, route, Some(body)).await
    }

    pub async fn patch(&self, who: &Person, route: &str, body: Value) -> TestResponse {
        self.send(Some(who), Method::Patch, route, Some(body)).await
    }

    pub async fn delete(&self, who: &Person, route: &str) -> TestResponse {
        self.send(Some(who), Method::Delete, route, None).await
    }

    /// `who` makes a trip of the `walk`, sends its points and ends it. Returns its `uuid`.
    pub async fn ended_walk(&self, who: &Person, count: usize) -> String {
        let uuid = self.running_walk(who, count).await;
        self.patch(who, &format!("/trips/{uuid}"), json!({ "ended_at_ms": T0 + 3_600_000 }))
            .await
            .assert_ok();

        uuid
    }

    /// The same, not ended: a trip still being recorded.
    pub async fn running_walk(&self, who: &Person, count: usize) -> String {
        let uuid = laravel::str::uuid().to_string();
        self.put(who, &format!("/trips/{uuid}"), json!({ "started_at_ms": T0 }))
            .await
            .assert_status(201);
        self.post(
            who,
            &format!("/trips/{uuid}/points"),
            json!({ "points": walk(0, count) }),
        )
        .await
        .assert_ok();

        uuid
    }

    /// `asker` asks `other` to be friends and `other` accepts. Returns the friendship's `id`.
    pub async fn befriend(&self, asker: &Person, other: &Person) -> u64 {
        let asked = self
            .post(asker, "/friends", json!({ "username": other.username() }))
            .await;
        asked.assert_status(201);
        let id = asked.json()["friendship"]["id"].as_u64().expect("a friendship id");
        self.post(other, &format!("/friends/{id}/accept"), json!({}))
            .await
            .assert_ok();

        id
    }
}

// ---------------------------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------------------------

/// Degrees of latitude between two points of the walk.
const STEP_DEGREES: f64 = 0.000112;

/// Metres between two points of the walk: a degree of latitude is `R · π / 180` metres on the core's sphere
/// (`R` is 6,371,008.8 m), worked out here and not read from the core.
pub const LEG_M: f64 = STEP_DEGREES * 6_371_008.8 * std::f64::consts::PI / 180.0;

pub fn lat_of(index: usize) -> f64 {
    60.0 + STEP_DEGREES * index as f64
}

pub fn t_of(index: usize) -> i64 {
    T0 + 5_000 * index as i64
}

pub fn ele_of(index: usize) -> f64 {
    1000.0625 + 0.25 * index as f64
}

/// The points `from` to `from + count - 1` of the walk, numbered as the upload numbers them, with a sensor on
/// each (a sharer must never see them).
pub fn walk(from: usize, count: usize) -> Vec<Value> {
    (from..from + count)
        .map(|index| {
            json!({
                "seq": index, "t": t_of(index), "lat": lat_of(index), "lon": 10.0, "ele": ele_of(index),
                "h_acc": 3.5, "speed": 1.25, "battery": 77, "steps": 1000 + index,
            })
        })
        .collect()
}

/// The points of the walk of `count` points that a cut of `hide_m` metres at each end leaves, by the words of
/// the contract: a point is left when it is at least `hide_m` metres from the start and at least `hide_m`
/// metres from the end along the track. `None` when nothing is left.
pub fn visible(count: usize, hide_m: f64) -> Option<RangeInclusive<usize>> {
    let total = LEG_M * (count - 1) as f64;
    let first = (0..count).find(|index| LEG_M * *index as f64 >= hide_m)?;
    let last = (0..count).rev().find(|index| LEG_M * *index as f64 <= total - hide_m)?;

    (first <= last && hide_m * 2.0 <= total).then_some(first..=last)
}

/// Every number in a JSON document, wherever it is.
pub fn numbers_in(value: &Value) -> Vec<f64> {
    match value {
        Value::Number(number) => number.as_f64().into_iter().collect(),
        Value::Array(items) => items.iter().flat_map(numbers_in).collect(),
        Value::Object(fields) => fields.values().flat_map(numbers_in).collect(),
        _ => Vec::new(),
    }
}

/// The points of the walk of `count` points **outside** `left` whose time, latitude or height is anywhere in
/// `document`: a point that was hidden and is in the answer all the same.
pub fn leaks(document: &Value, count: usize, left: Option<&RangeInclusive<usize>>) -> Vec<usize> {
    let numbers = numbers_in(document);
    let has = |wanted: f64| numbers.iter().any(|number| (number - wanted).abs() < 1e-9);

    (0..count)
        .filter(|index| !left.is_some_and(|left| left.contains(index)))
        .filter(|index| has(t_of(*index) as f64) || has(lat_of(*index)) || has(ele_of(*index)))
        .collect()
}

// ---------------------------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------------------------

/// `private, no-store`: no cache between the client and the server may keep the answer.
#[track_caller]
pub fn assert_private(response: &TestResponse, what: &'static str) {
    for part in ["private", "no-store"] {
        assert!(
            response
                .header("cache-control")
                .is_some_and(|value| value.contains(part)),
            "{what} is missing cache directive {part}"
        );
    }
}

/// The 422 of one refused field: its key as `message`, and as the field's only error.
/// Accept only static case labels so a failure cannot print a request path, body or username.
#[track_caller]
pub fn assert_refused(response: &TestResponse, field: &str, key: &str, what: &'static str) {
    assert_eq!(response.status().as_u16(), 422, "{what}");
    assert_private(response, what);
    assert!(
        response.json() == json!({ "message": key, "errors": { field: [key] } }),
        "{what}: expected only {key} for {field}"
    );
}
