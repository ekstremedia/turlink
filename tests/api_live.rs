//! Live sharing and recent activity as the app uses them, under `/api` with a bearer token (`docs/app-api.md`,
//! "Live sharing and activity from the app" and "Live consent for one walk"). The rules themselves are pinned against
//! the web's mount in `tests/sharing.rs`; these pin who may do what with a token, what ends a share and when, and what
//! stays stored. Every person, token and position here is made up.

mod support;

use app::models::ApiToken;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::{cache, db, task};
use serde_json::{Value, json};
use support::people::*;
use support::rival;

/// A walk the app records with a secret of its own, and what it holds to share it.
struct Walk {
    uuid: String,
    secret: String,
    generation: Value,
    revision: Value,
    next: usize,
}

impl Walk {
    /// The inserting `PUT` with a fresh secret, as an app that may share the walk makes it.
    async fn start(site: &Site<'_>, owner: &Person) -> Walk {
        let uuid = laravel::str::uuid().to_string();
        let secret = laravel::str::random(43);
        let started = site
            .put(
                owner,
                &format!("/trips/{uuid}?revision=1"),
                json!({ "started_at_ms": T0, "live_secret": secret }),
            )
            .await;
        started.assert_status(201);
        assert!(!started.text().contains(&secret));

        Walk {
            uuid,
            secret,
            generation: started.json()["generation"].clone(),
            revision: started.json()["revision"].clone(),
            next: 0,
        }
    }

    /// `/trips/{uuid}` and what follows it.
    fn path(&self, tail: &str) -> String {
        format!("/trips/{}{tail}", self.uuid)
    }

    /// The body of a batch: the recorder's proof, and the publication it was checked against.
    fn batch(&self, points: &[Value], epoch: Option<&Value>) -> Value {
        let mut body = json!({ "points": points, "live_secret": self.secret, "live_revision": self.revision });
        if let Some(epoch) = epoch {
            body["live_epoch"] = epoch.clone();
        }
        body
    }

    /// Send a batch and remember what the answer says.
    async fn send(&mut self, site: &Site<'_>, owner: &Person, points: &[Value], epoch: Option<&Value>) -> TestResponse {
        let answer = site.post(owner, &self.path("/points"), self.batch(points, epoch)).await;
        if answer.status().as_u16() == 200 {
            self.revision = answer.json()["revision"].clone();
            self.next = answer.json()["next_seq"].as_u64().expect("next_seq") as usize;
        }
        answer
    }

    /// The next `count` points of the walk.
    async fn upload(&mut self, site: &Site<'_>, owner: &Person, count: usize, epoch: Option<&Value>) {
        let points = walk(self.next, count);
        self.send(site, owner, &points, epoch).await.assert_ok();
    }

    /// Who the walk is shared with, as the owner reads it.
    async fn state(&self, site: &Site<'_>, owner: &Person) -> Value {
        let answer = site.get(owner, &self.path("/live")).await;
        answer.assert_ok();
        assert!(!answer.text().contains(&self.secret));
        answer.json()
    }

    fn proof(&self, state: &Value) -> Value {
        json!({
            "live_secret": self.secret, "generation": self.generation, "revision": self.revision,
            "next_seq": self.next, "epoch": state["epoch"], "version": state["version"], "share_from_start": true,
        })
    }

    /// The body that confirms these friends, with every point outside every zone.
    fn choice(&self, state: &Value, friends: &[u64]) -> Value {
        let mut body = self.proof(state);
        body["friends"] = json!(friends);
        body["mode"] = json!("selected");
        if self.next > 0 {
            body["eligible"] = json!(format!("0-{}", self.next - 1));
        }
        body
    }

    async fn share(&self, site: &Site<'_>, owner: &Person, friends: &[u64]) -> Value {
        let state = self.state(site, owner).await;
        let answer = site.put(owner, &self.path("/live"), self.choice(&state, friends)).await;
        answer.assert_ok();
        assert_private(&answer, "consent");
        assert!(!answer.text().contains(&self.secret));
        answer.json()
    }

    async fn renew(&self, site: &Site<'_>, owner: &Person, state: &Value) -> TestResponse {
        let mut body = self.proof(state);
        body["pulse"] = state["pulse"].clone();
        site.post(owner, &self.path("/live/lease"), body).await
    }

    async fn stop(&self, site: &Site<'_>, owner: &Person, state: &Value) -> TestResponse {
        site.send(
            Some(owner),
            Method::Delete,
            &self.path("/live"),
            Some(json!({ "generation": state["generation"], "epoch": state["epoch"] })),
        )
        .await
    }
}

/// Whether `viewer` is shown the walk: in the list and by its own address, or by neither.
async fn sees(site: &Site<'_>, viewer: &Person, walk: &Walk) -> bool {
    let list = site.get(viewer, "/live").await;
    list.assert_ok();
    assert_private(&list, "live list");
    let listed = list.json()["walks"]
        .as_array()
        .expect("walks")
        .iter()
        .any(|shown| shown["uuid"] == walk.uuid.as_str());
    for route in ["", "/changes"] {
        let one = site.get(viewer, &format!("/live/{}{route}", walk.uuid)).await;
        one.assert_status(if listed { 200 } else { 404 });
        assert_private(&one, "live read");
    }
    listed
}

/// What the database still holds of a publication: grants, a position, ranges, a bound sign-in, trail pieces.
async fn kept(walk: &Walk) -> laravel::Result<(i64, bool, bool, bool, i64)> {
    let uuid = laravel::str::Uuid::parse_str(&walk.uuid).expect("a uuid");
    let grants = db::query!("SELECT count(*) FROM live_grants g JOIN trips t ON t.id=g.trip_id WHERE t.uuid={uuid}")
        .scalar::<i64>()
        .await?;
    let position = db::query!(
        "SELECT s.position IS NOT NULL FROM live_sources s JOIN trips t ON t.id=s.trip_id WHERE t.uuid={uuid}"
    )
    .scalar::<bool>()
    .await?;
    let ranges = db::query!(
        "SELECT s.eligible IS NOT NULL FROM live_sources s JOIN trips t ON t.id=s.trip_id WHERE t.uuid={uuid}"
    )
    .scalar::<bool>()
    .await?;
    let sign_in = db::query!(
        "SELECT s.api_token_id IS NOT NULL FROM live_sources s JOIN trips t ON t.id=s.trip_id WHERE t.uuid={uuid}"
    )
    .scalar::<bool>()
    .await?;
    let chunks = db::query!("SELECT count(*) FROM live_chunks c JOIN trips t ON t.id=c.trip_id WHERE t.uuid={uuid}")
        .scalar::<i64>()
        .await?;

    Ok((
        grants.unwrap_or(0),
        position == Some(true),
        ranges == Some(true),
        sign_in == Some(true),
        chunks.unwrap_or(0),
    ))
}

const NOTHING: (i64, bool, bool, bool, i64) = (0, false, false, false, 0);

/// Another sign-in of the same account: a second phone.
async fn second_phone(app: &Application, who: &Person) -> String {
    app.post("/api/auth/login")
        .json(json!({ "email": who.user.email, "password": test_password(), "device_name": "Second" }))
        .await
        .json()["token"]
        .as_str()
        .expect("a token")
        .to_owned()
}

/// A walk shared with one accepted friend, three points sent under the confirmation.
async fn shared(site: &Site<'_>, names: [&str; 2]) -> laravel::Result<(Person, Person, u64, Walk, Value)> {
    let owner = site.person(names[0]).await?;
    let friend = site.person(names[1]).await?;
    let pair = site.befriend(&owner, &friend).await;
    let mut walk = Walk::start(site, &owner).await;
    let state = walk.share(site, &owner, &[pair]).await;
    walk.upload(site, &owner, 3, Some(&state["consent_epoch"])).await;
    let state = walk.state(site, &owner).await;
    assert!(sees(site, &friend, &walk).await);

    Ok((owner, friend, pair, walk, state))
}

#[laravel::test]
async fn only_the_confirmed_friend_sees_a_walk_the_app_shares(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, _, mine, _) = shared(&site, ["walker", "friend"]).await?;

    // A friend who was not chosen, a request nobody answered and a stranger.
    let other = site.person("other").await?;
    site.befriend(&owner, &other).await;
    let pending = site.person("pending").await?;
    site.post(&owner, "/friends", json!({ "username": pending.username() }))
        .await
        .assert_status(201);
    let stranger = site.person("stranger").await?;
    for viewer in [&other, &pending, &stranger, &owner] {
        assert!(
            !sees(&site, viewer, &mine).await,
            "the viewer can still see the live walk"
        );
    }

    let answer = site.get(&friend, &format!("/live/{}", mine.uuid)).await.json();
    assert_eq!(answer["username"], owner.username());
    assert_eq!(answer["position"]["lat"], lat_of(2));
    assert_eq!(answer["position"]["t"], t_of(2));
    let mut fields: Vec<&str> = answer["position"]
        .as_object()
        .expect("a position")
        .keys()
        .map(String::as_str)
        .collect();
    fields.sort_unstable();
    assert_eq!(fields, ["lat", "lon", "t"]);
    for secret in [mine.secret.as_str(), "live_secret", "credential", "api_token"] {
        assert!(
            !answer.to_string().contains(secret),
            "live response exposed a private field"
        );
    }
    Ok(())
}

#[laravel::test]
async fn live_and_activity_want_the_apps_token_and_controls_are_the_owners(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, pair, mine, state) = shared(&site, ["walker", "friend"]).await?;
    let token = second_phone(&app, &owner).await;
    let read = format!("/live/{}", mine.uuid);
    let control = mine.path("/live");
    let friendship = mine.path(&format!("/live/{pair}"));
    let lease = mine.path("/live/lease");
    let requests = mine.path("/live/requests");

    // Without a token, with a made-up one, and with the site's session, nothing under `/api` answers.
    for (method, route) in [
        (Method::Get, "/live"),
        (Method::Get, read.as_str()),
        (Method::Get, control.as_str()),
        (Method::Put, control.as_str()),
        (Method::Delete, control.as_str()),
        (Method::Delete, friendship.as_str()),
        (Method::Post, lease.as_str()),
        (Method::Post, requests.as_str()),
        (Method::Get, "/activity"),
        (Method::Post, "/activity/1/read"),
    ] {
        site.send(None, method, route, Some(json!({}))).await.assert_status(401);
        let path = format!("/api{route}");
        let request = match method {
            Method::Get => app.get(path),
            Method::Put => app.put(path),
            Method::Post => app.post(path),
            Method::Patch => app.patch(path),
            Method::Delete => app.delete(path),
        };
        request
            .header("accept", "application/json")
            .token("tl_nobody")
            .json(json!({}))
            .await
            .assert_status(401);
    }
    // A real browser session: `acting_as` would satisfy any guard and show nothing.
    let browser = app
        .post("/login")
        .form([("email", owner.user.email.as_str()), ("password", test_password())])
        .await;
    browser.assert_redirect_to("/profile");
    app.get("/account/live")
        .header("accept", "application/json")
        .with_cookies_from(&browser)
        .await
        .assert_ok();
    for route in ["/live", "/activity", control.as_str()] {
        app.get(format!("/api{route}"))
            .header("accept", "application/json")
            .with_cookies_from(&browser)
            .await
            .assert_status(401);
    }
    // The app's token opens nothing under the site's mount.
    app.get("/account/live")
        .header("accept", "application/json")
        .token(&token)
        .await
        .assert_status(401);

    // The friend who watches cannot steer it, even holding the recording secret and a current proof.
    site.get(&friend, &control).await.assert_status(404);
    site.put(&friend, &control, mine.choice(&state, &[pair]))
        .await
        .assert_status(404);
    mine.renew(&site, &friend, &state).await.assert_status(404);
    mine.stop(&site, &friend, &state).await.assert_status(404);
    site.send(
        Some(&friend),
        Method::Delete,
        &friendship,
        Some(json!({ "generation": state["generation"], "epoch": state["epoch"], "version": state["version"] })),
    )
    .await
    .assert_status(404);
    let mut offer = mine.choice(&state, &[pair]);
    offer["username"] = json!(owner.username());
    offer["operation"] = json!(laravel::str::uuid());
    site.post(&friend, &requests, offer).await.assert_status(404);
    site.post(&friend, &mine.path("/points"), mine.batch(&walk(3, 1), None))
        .await
        .assert_status(404);

    assert!(sees(&site, &friend, &mine).await);
    assert_eq!(mine.state(&site, &owner).await["epoch"], state["epoch"]);
    Ok(())
}

#[laravel::test]
async fn ending_the_friendship_the_share_or_the_walk_takes_effect_at_once(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    for (index, what) in [
        "unfriended",
        "the friend blocks",
        "the walker blocks",
        "withdrawn",
        "stopped",
        "ended",
        "deleted",
        "account",
    ]
    .into_iter()
    .enumerate()
    {
        let names = [format!("walker{index}"), format!("friend{index}")];
        let (owner, friend, pair, mut mine, state) = shared(&site, [&names[0], &names[1]]).await?;
        match what {
            "unfriended" => site
                .delete(&friend, &format!("/friends/{pair}"))
                .await
                .assert_status(204),
            "the friend blocks" => site
                .post(&friend, "/blocks", json!({ "username": owner.username() }))
                .await
                .assert_successful(),
            "the walker blocks" => site
                .post(&owner, "/blocks", json!({ "username": friend.username() }))
                .await
                .assert_successful(),
            "withdrawn" => site
                .send(
                    Some(&owner),
                    Method::Delete,
                    &mine.path(&format!("/live/{pair}")),
                    Some(json!({ "generation": state["generation"], "epoch": state["epoch"],
                                 "version": state["version"] })),
                )
                .await
                .assert_status(204),
            "stopped" => mine.stop(&site, &owner, &state).await.assert_status(204),
            "ended" => site
                .patch(&owner, &mine.path(""), json!({ "ended_at_ms": T0 + 60_000 }))
                .await
                .assert_ok(),
            "deleted" => site.delete(&owner, &mine.path("")).await.assert_status(204),
            _ => site
                .send(
                    Some(&owner),
                    Method::Delete,
                    "/me",
                    Some(json!({ "password": test_password() })),
                )
                .await
                .assert_status(204),
        };
        assert!(!sees(&site, &friend, &mine).await, "{what}");
        let (grants, ..) = kept(&mine).await?;
        assert_eq!(grants, 0, "{what}: grants");
        // Unfriending and blocking remove the grant. What the source still holds is readable by nobody.
        if matches!(what, "withdrawn" | "stopped" | "deleted" | "account") {
            assert_eq!(kept(&mine).await?, NOTHING, "{what}");
        }
        // Even when that was the last friend: until the lease runs out, a batch still adds to what is stored.
        if matches!(what, "unfriended" | "the friend blocks" | "the walker blocks") {
            let uuid = laravel::str::Uuid::parse_str(&mine.uuid).expect("a uuid");
            let version = async || {
                db::query!(
                    "SELECT s.projection_version::bigint FROM live_sources s JOIN trips t ON t.id=s.trip_id
                      WHERE t.uuid={uuid}"
                )
                .scalar::<i64>()
                .await
            };
            let before = version().await?;
            mine.upload(&site, &owner, 1, Some(&state["consent_epoch"])).await;
            assert!(version().await? > before, "{what}: the trail grew");
            let (_, position, ranges, _, chunks) = kept(&mine).await?;
            assert!(position && ranges && chunks > 0, "{what}: kept");
            let current = mine.state(&site, &owner).await;
            mine.renew(&site, &owner, &current).await.assert_status(412);
        }
    }
    Ok(())
}

#[laravel::test]
async fn an_app_sign_in_that_ends_takes_its_share_and_what_was_shown_with_it(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    for (index, how) in [
        "logout",
        "ended from the list",
        "all others ended",
        "password",
        "unused",
    ]
    .into_iter()
    .enumerate()
    {
        let names = [format!("walker{index}"), format!("friend{index}")];
        let (owner, friend, _, mine, _) = shared(&site, [&names[0], &names[1]]).await?;
        assert_eq!(kept(&mine).await?, (1, true, true, true, 1), "{how}");
        match how {
            "logout" => {
                site.delete(&owner, "/auth/token").await.assert_status(204);
            }
            "ended from the list" => {
                let second = second_phone(&app, &owner).await;
                let list = app.get("/api/sign-ins").token(&second).await.json();
                let recorder = list["sign_ins"]
                    .as_array()
                    .expect("sign-ins")
                    .iter()
                    .find(|sign_in| sign_in["name"] == "Pixel 9")
                    .expect("the recording phone")["id"]
                    .as_str()
                    .expect("an id")
                    .to_owned();
                app.delete(format!("/api/sign-ins/{recorder}"))
                    .token(&second)
                    .await
                    .assert_status(204);
            }
            "all others ended" => {
                let second = second_phone(&app, &owner).await;
                app.delete("/api/sign-ins").token(&second).await.assert_status(204);
            }
            "password" => {
                app.put("/profile/password")
                    .acting_as(&owner.user)
                    .form([("current_password", test_password()), ("password", "a-new-horse")])
                    .await
                    .assert_redirect_to("/profile");
            }
            _ => {
                let user = owner.id();
                db::query!(
                    "UPDATE api_tokens SET created_at=now()-interval '401 days', last_used_at=NULL WHERE user_id={user}"
                )
                .update()
                .await?;
                app::models::ApiToken::prune_unused().await?;
                assert!(!sees(&site, &friend, &mine).await, "{how}");
                assert_eq!(kept(&mine).await?, NOTHING, "{how}");
                continue;
            }
        };
        assert!(!sees(&site, &friend, &mine).await, "{how}");
        assert_eq!(kept(&mine).await?, NOTHING, "{how}");
        // The walk itself is the account's and stays.
        let user = owner.id();
        let points =
            db::query!("SELECT count(*) FROM trip_points p JOIN trips t ON t.id=p.trip_id WHERE t.user_id={user}")
                .scalar::<i64>()
                .await?;
        assert_eq!(points, Some(3), "{how}");
    }
    Ok(())
}

#[laravel::test]
async fn only_the_sign_in_that_keeps_the_share_alive_ends_it(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, _, mine, state) = shared(&site, ["walker", "friend"]).await?;

    // Another phone signs in and out: nothing changes.
    let other = second_phone(&app, &owner).await;
    app.delete("/api/auth/token").token(&other).await.assert_status(204);
    assert!(sees(&site, &friend, &mine).await);

    // The walk's secret moves with the walk: a second sign-in that renews it is the one that keeps it now.
    let second = second_phone(&app, &owner).await;
    let mut lease = mine.proof(&state);
    lease["pulse"] = state["pulse"].clone();
    app.post(format!("/api{}", mine.path("/live/lease")))
        .token(&second)
        .json(lease)
        .await
        .assert_ok();
    site.delete(&owner, "/auth/token").await.assert_status(204);
    assert!(sees(&site, &friend, &mine).await);
    app.delete("/api/auth/token").token(&second).await.assert_status(204);
    assert!(!sees(&site, &friend, &mine).await);
    assert_eq!(kept(&mine).await?, NOTHING);

    // Signed in again, the recorder that kept its secret confirms anew.
    let third = second_phone(&app, &owner).await;
    let read = app
        .get(format!("/api{}", mine.path("/live")))
        .token(&third)
        .await
        .json();
    let pair = site.get(&friend, "/friends").await.json()["friendships"][0]["id"]
        .as_u64()
        .expect("the friendship");
    app.put(format!("/api{}", mine.path("/live")))
        .token(&third)
        .json(mine.choice(&read, &[pair]))
        .await
        .assert_ok();
    assert!(sees(&site, &friend, &mine).await);
    Ok(())
}

#[laravel::test]
async fn a_token_ended_while_its_request_runs_confirms_and_renews_nothing(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, pair, mine, state) = shared(&site, ["walker", "friend"]).await?;
    for renew in [true, false] {
        let token = second_phone(&app, &owner).await;
        let current = mine.state(&site, &owner).await;
        let request = if renew {
            let mut lease = mine.proof(&current);
            lease["pulse"] = current["pulse"].clone();
            app.post(format!("/api{}", mine.path("/live/lease"))).json(lease)
        } else {
            app.put(format!("/api{}", mine.path("/live")))
                .json(mine.choice(&current, &[pair]))
        };
        let user = owner.id();
        db::query!("UPDATE api_tokens SET last_used_at=NULL WHERE user_id={user}")
            .update()
            .await?;
        // The guard lets the request in, and the sign-in ends before the publication is written.
        rival::ends_the_app_sign_in().await?;
        let answer = request.header("accept", "application/json").token(&token).await;
        answer.assert_status(401);
        db::query!("DROP TRIGGER rival ON api_tokens").statement().await?;
        db::query!("DROP FUNCTION rival_revoke").statement().await?;
        if renew {
            // Nothing was renewed, and what the other sign-in confirmed stands.
            assert_eq!(mine.state(&site, &owner).await["pulse"], state["pulse"]);
            assert!(sees(&site, &friend, &mine).await);
            mine.stop(&site, &owner, &current).await.assert_status(204);
        }
        assert!(!sees(&site, &friend, &mine).await);
        assert_eq!(kept(&mine).await?.0, 0);
    }
    Ok(())
}

#[laravel::test]
async fn a_silent_recorder_and_an_eight_hour_old_consent_run_out(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    for (index, column) in ["source_until", "grant_until"].into_iter().enumerate() {
        let names = [format!("walker{index}"), format!("friend{index}")];
        let (owner, friend, _, mut mine, state) = shared(&site, [&names[0], &names[1]]).await?;
        // The lease is a minute, the consent eight hours.
        let longest = if column == "source_until" { 60.0 } else { 8.0 * 3600.0 };
        let uuid = laravel::str::Uuid::parse_str(&mine.uuid).expect("a uuid");
        let left = db::query!(
            "SELECT extract(epoch FROM (CASE WHEN {index}=0 THEN s.source_until ELSE s.grant_until END)
                    - statement_timestamp())::float8 FROM live_sources s JOIN trips t ON t.id=s.trip_id
              WHERE t.uuid={uuid}"
        )
        .scalar::<f64>()
        .await?
        .expect("a deadline");
        assert!(left > longest - 30.0 && left <= longest, "{column}: {left}");
        let sql = if index == 0 {
            db::query!("UPDATE live_sources SET source_until=statement_timestamp()-interval '1 second'")
        } else {
            db::query!("UPDATE live_sources SET grant_until=statement_timestamp()-interval '1 second'")
        };
        sql.update().await?;
        assert!(!sees(&site, &friend, &mine).await, "{column}");
        mine.renew(&site, &owner, &state).await.assert_status(412);
        // Neither does a late batch bring it back.
        mine.upload(&site, &owner, 2, Some(&state["consent_epoch"])).await;
        assert!(!sees(&site, &friend, &mine).await, "{column}");
        db::query!("DELETE FROM live_grants").delete().await?;
    }
    Ok(())
}

#[laravel::test]
async fn the_hourly_tick_forgets_only_the_expired_display_even_if_the_walk_never_ends(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, pair, mut mine, state) = shared(&site, ["walker", "friend"]).await?;
    let uuid = laravel::str::Uuid::parse_str(&mine.uuid).expect("a uuid");
    let displayed = (1, true, true, true, 1);
    let expired = (1, false, false, true, 0);

    mine.renew(&site, &owner, &state).await.assert_ok();
    app.tick("old-records").await?;
    assert_eq!(kept(&mine).await?, displayed);
    assert!(sees(&site, &friend, &mine).await);

    // The recorder goes offline. The expiry hint may still be waiting when the hourly worker runs.
    db::query!(
        "UPDATE live_sources SET source_until=statement_timestamp()
         WHERE trip_id=(SELECT id FROM trips WHERE uuid={uuid})"
    )
    .update()
    .await?;
    let lapsed = mine.state(&site, &owner).await;
    app.tick("old-records").await?;
    assert_eq!(kept(&mine).await?, expired);
    assert_eq!(
        db::query!(
            "SELECT expiry_pending AND eligible_tail IS NULL AND delta_part IS NULL AND NOT replace_last
             FROM live_sources s JOIN trips t ON t.id=s.trip_id WHERE t.uuid={uuid}"
        )
        .scalar::<bool>()
        .await?,
        Some(true)
    );
    mine.renew(&site, &owner, &lapsed).await.assert_status(412);

    // A late batch continues the private walk. Only fresh consent rebuilds what the friend sees.
    mine.upload(&site, &owner, 2, Some(&state["consent_epoch"])).await;
    assert_eq!(kept(&mine).await?, expired);
    assert!(!sees(&site, &friend, &mine).await);
    mine.share(&site, &owner, &[pair]).await;
    app.tick("old-records").await?;
    assert_eq!(kept(&mine).await?, displayed);
    let shown = site.get(&friend, &format!("/live/{}", mine.uuid)).await.json();
    assert_eq!(shown["position"]["lat"], lat_of(4));

    // This time consent lapses first and the relay has already sent its hint.
    db::query!(
        "UPDATE live_sources SET grant_until=statement_timestamp(), expiry_pending=false
         WHERE trip_id=(SELECT id FROM trips WHERE uuid={uuid})"
    )
    .update()
    .await?;
    app.tick("old-records").await?;
    app.tick("old-records").await?;
    assert_eq!(kept(&mine).await?, expired);
    site.patch(&owner, &mine.path(""), json!({ "ended_at_ms": T0 + 60_000 }))
        .await
        .assert_ok();
    assert_eq!(kept(&mine).await?, NOTHING);
    assert_eq!(
        db::query!("SELECT count(*) FROM trip_points p JOIN trips t ON t.id=p.trip_id WHERE t.uuid={uuid}")
            .scalar::<i64>()
            .await?,
        Some(5)
    );
    Ok(())
}

#[laravel::test]
async fn one_tick_clears_several_batches_even_when_no_trail_was_drawn(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?.id();
    // Thirty-three empty confirmations fill one lock batch and leave one more walk.
    db::query!(
        "WITH walks AS (
             INSERT INTO trips (uuid,user_id,started_at,created_at,updated_at)
             SELECT gen_random_uuid(),{owner},now(),now(),now() FROM generate_series(1,33) RETURNING id
         )
         INSERT INTO live_sources (trip_id,credential_hash,source_until,grant_until,eligible)
         SELECT id,'synthetic',statement_timestamp(),statement_timestamp(),int4multirange(int4range(0,NULL))
           FROM walks"
    )
    .insert()
    .await?;
    app.tick("old-records").await?;
    assert_eq!(
        db::query!("SELECT count(*) FROM live_sources WHERE eligible IS NULL")
            .scalar::<i64>()
            .await?,
        Some(33)
    );
    Ok(())
}

#[laravel::test]
async fn hidden_stretches_stay_off_the_live_map_while_the_hidden_ends_setting_does_not_apply(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?;
    let friend = site.person("friend").await?;
    let pair = site.befriend(&owner, &friend).await;
    // A new historical share would hide 500 m at each end. A live share shows the walk from where it started.
    site.patch(&owner, "/me", json!({ "settings": { "share_hide_ends_m": 500 } }))
        .await
        .assert_ok();
    let mut mine = Walk::start(&site, &owner).await;
    mine.upload(&site, &owner, 9, None).await;
    let state = mine.state(&site, &owner).await;
    // Points 3 to 5 are inside a zone made after they were sent.
    let mut choice = mine.choice(&state, &[pair]);
    choice["eligible"] = json!("0-2,6-8");
    site.put(&owner, &mine.path("/live"), choice).await.assert_ok();

    let seen = site.get(&friend, &format!("/live/{}", mine.uuid)).await.json();
    let numbers = numbers_in(&seen);
    for index in 3..=5 {
        assert!(
            !numbers.iter().any(|number| (number - lat_of(index)).abs() < 1e-9),
            "{index}: {seen}"
        );
    }
    assert!(numbers.iter().any(|number| (number - lat_of(0)).abs() < 1e-9), "{seen}");
    // Two lines, none across the zone.
    let lines: usize = seen["chunks"]
        .as_array()
        .expect("chunks")
        .iter()
        .map(|chunk| chunk["segments"].as_array().expect("segments").len())
        .sum();
    assert_eq!(lines, 2, "{seen}");
    Ok(())
}

#[laravel::test]
async fn replayed_late_and_impossible_positions_and_requests_change_nothing(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, pair, mut mine, state) = shared(&site, ["walker", "friend"]).await?;
    let read = format!("/live/{}", mine.uuid);
    let epoch = state["consent_epoch"].clone();
    let shown = async || site.get(&friend, &read).await.json();

    // A lost reply: the same batch with the revision held before it changes nothing and answers the current one.
    let held = mine.revision.clone();
    let batch = walk(3, 2);
    mine.send(&site, &owner, &batch, Some(&epoch)).await.assert_ok();
    let before = shown().await;
    let answered = std::mem::replace(&mut mine.revision, held);
    let again = mine.send(&site, &owner, &batch, Some(&epoch)).await;
    again.assert_ok();
    assert_eq!(again.json()["accepted"], 0);
    assert_eq!(mine.revision, answered);
    assert_eq!(shown().await["projection_version"], before["projection_version"]);
    // And the walk goes on being shown from there.
    mine.upload(&site, &owner, 1, Some(&epoch)).await;
    assert_eq!(shown().await["position"]["lat"], lat_of(5));

    // An older capture, one from before the walk and one from the future move nothing.
    for (field, t) in [
        ("older", t_of(1)),
        ("before the walk", T0 - 1_000),
        ("an hour ahead", laravel_now_ms() + 3_600_000),
    ] {
        let mut point = walk(mine.next, 1);
        point[0]["t"] = json!(t);
        point[0]["lat"] = json!(61.5);
        mine.send(&site, &owner, &point, Some(&epoch)).await.assert_ok();
        assert_eq!(shown().await["position"]["lat"], lat_of(5), "{field}");
    }
    // A number skipped ahead is refused whole.
    let gap = walk(mine.next + 5, 1);
    mine.send(&site, &owner, &gap, Some(&epoch)).await.assert_status(409);
    assert_eq!(shown().await["position"]["lat"], lat_of(5));

    // A renewal counts once.
    let state = mine.state(&site, &owner).await;
    mine.renew(&site, &owner, &state).await.assert_ok();
    mine.renew(&site, &owner, &state).await.assert_status(412);
    // Nothing from before a Stop works again: not the confirmation, the renewal, the Stop or a batch.
    let confirmed = mine.choice(&mine.state(&site, &owner).await, &[pair]);
    let state = mine.state(&site, &owner).await;
    mine.stop(&site, &owner, &state).await.assert_status(204);
    site.put(&owner, &mine.path("/live"), confirmed)
        .await
        .assert_status(412);
    mine.renew(&site, &owner, &state).await.assert_status(412);
    mine.upload(&site, &owner, 2, Some(&epoch)).await;
    assert!(!sees(&site, &friend, &mine).await);
    let again = mine.share(&site, &owner, &[pair]).await;
    mine.stop(&site, &owner, &state).await.assert_status(412);
    assert!(again["active"] == true && sees(&site, &friend, &mine).await);
    Ok(())
}

#[laravel::test]
async fn another_device_or_an_unproven_batch_cannot_put_anything_on_the_map(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, pair, mut mine, state) = shared(&site, ["walker", "friend"]).await?;
    let epoch = state["consent_epoch"].clone();

    // A second sign-in of the same account cannot bind a secret of its own, and its points are never shown.
    let second = second_phone(&app, &owner).await;
    let stolen = laravel::str::random(43);
    app.put(format!("/api{}", mine.path("")))
        .token(&second)
        .json(json!({ "started_at_ms": T0, "live_secret": stolen }))
        .await
        .assert_ok();
    let mut claim = mine.choice(&state, &[pair]);
    claim["live_secret"] = json!(stolen);
    app.put(format!("/api{}", mine.path("/live")))
        .token(&second)
        .json(claim)
        .await
        .assert_status(412);
    let mut foreign = walk(3, 1);
    foreign[0]["lat"] = json!(61.5);
    app.post(format!("/api{}", mine.path("/points")))
        .token(&second)
        .json(json!({ "points": foreign }))
        .await
        .assert_ok();
    assert!(!sees(&site, &friend, &mine).await);

    // The recorder is behind for good: no batch, renewal or new confirmation shows the walk again.
    mine.next = 4;
    let trip = site
        .get(&owner, &mine.path("?fields=seq&revision=1&max_points=500"))
        .await;
    mine.revision = trip.json()["revision"].clone();
    mine.upload(&site, &owner, 1, Some(&epoch)).await;
    mine.renew(&site, &owner, &state).await.assert_status(412);
    let current = mine.state(&site, &owner).await;
    site.put(&owner, &mine.path("/live"), mine.choice(&current, &[pair]))
        .await
        .assert_status(412);
    assert!(!sees(&site, &friend, &mine).await);

    // Any sign-in of the account may still stop it.
    app.delete(format!("/api{}", mine.path("/live")))
        .token(&second)
        .json(json!({ "generation": current["generation"], "epoch": current["epoch"] }))
        .await
        .assert_status(204);

    // A batch without the publication's epoch hides the walk at once, whatever it holds.
    let (other, watcher, _, mut walked, _) = shared(&site, ["second", "watcher"]).await?;
    walked.upload(&site, &other, 2, None).await;
    assert!(!sees(&site, &watcher, &walked).await);

    // A walk made without a secret can never be shared.
    let plain = site.running_walk(&owner, 2).await;
    site.get(&owner, &format!("/trips/{plain}/live"))
        .await
        .assert_status(412);
    Ok(())
}

/// What the app's one rule for hidden zones rests on: its Stop is sent with a state read after the change, and once
/// that is answered no confirmation or renewal it sent earlier can share the walk again.
#[laravel::test]
async fn after_a_stop_with_a_state_read_since_nothing_sent_before_it_can_land(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, pair, mut mine, state) = shared(&site, ["walker", "friend"]).await?;
    // On its way since before the change: a confirmation that names the state held then.
    let delayed = mine.choice(&state, &[pair]);
    // And one that landed with its answer lost, so that the state held is old.
    let landed = mine.share(&site, &owner, &[pair]).await;
    mine.stop(&site, &owner, &state).await.assert_status(412);
    assert!(sees(&site, &friend, &mine).await);

    let current = mine.state(&site, &owner).await;
    mine.stop(&site, &owner, &current).await.assert_status(204);
    assert!(!sees(&site, &friend, &mine).await);
    for late in [delayed, mine.choice(&landed, &[pair])] {
        site.put(&owner, &mine.path("/live"), late).await.assert_status(412);
    }
    mine.renew(&site, &owner, &landed).await.assert_status(412);
    assert!(!sees(&site, &friend, &mine).await);

    // The batches of such a walk carry no proof, and the server then refuses a sharing by itself.
    site.post(&owner, &mine.path("/points"), json!({ "points": walk(3, 1) }))
        .await
        .assert_ok();
    let read = site
        .put(&owner, &mine.path("?revision=1"), json!({ "started_at_ms": T0 }))
        .await
        .json();
    (mine.revision, mine.next) = (read["revision"].clone(), 4);
    let current = mine.state(&site, &owner).await;
    site.put(&owner, &mine.path("/live"), mine.choice(&current, &[pair]))
        .await
        .assert_status(412);
    Ok(())
}

#[laravel::test]
async fn a_revision_the_app_reads_again_keeps_the_walk_shared_and_a_stale_one_ends_it(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, pair, mut mine, state) = shared(&site, ["walker", "friend"]).await?;
    let epoch = state["consent_epoch"].clone();
    let rename = async |walk: &Walk, name: &str| {
        let body = json!({ "name": name });
        site.send(Some(&owner), Method::Patch, &walk.path(""), Some(body))
            .await
            .assert_ok();
    };
    // A repeated `PUT` of the walk that now has a name, without its secret.
    let read_again = async |walk: &mut Walk| {
        let body = json!({ "started_at_ms": T0 });
        let answer = site.put(&owner, &walk.path("?revision=1"), body).await;
        answer.assert_status(200);
        let answer = answer.json();
        assert_eq!(answer["trip"]["next_seq"], walk.next);
        assert_ne!(answer["revision"], walk.revision);
        walk.revision = answer["revision"].clone();
    };

    rename(&mine, "Synthetic walk").await;
    mine.renew(&site, &owner, &state).await.assert_status(412);
    read_again(&mut mine).await;
    mine.renew(&site, &owner, &state).await.assert_ok();
    mine.upload(&site, &owner, 2, Some(&epoch)).await;
    assert!(sees(&site, &friend, &mine).await);

    // A delete answers the next revision to a caller of this mount too, when it asks for it.
    let path = mine.path("/points?ranges=0-0&revision=1");
    let deleted = site.send(Some(&owner), Method::Delete, &path, None).await;
    deleted.assert_ok();
    mine.revision = deleted.json()["revision"].clone();
    mine.upload(&site, &owner, 1, Some(&epoch)).await;
    assert!(sees(&site, &friend, &mine).await);

    // A batch under the revision from before a rename is stored, and the walk cannot be shared again.
    let state = mine.state(&site, &owner).await;
    rename(&mine, "Renamed elsewhere").await;
    mine.upload(&site, &owner, 1, Some(&state["consent_epoch"])).await;
    assert!(!sees(&site, &friend, &mine).await);
    let current = mine.state(&site, &owner).await;
    site.put(&owner, &mine.path("/live"), mine.choice(&current, &[pair]))
        .await
        .assert_status(412);
    Ok(())
}

/// A batch too large for a poor connection gets no answer. The recorder then asks with a fence what the server has and
/// goes on in smaller batches. The friend keeps the walk, whether the lost batch arrived or not.
#[laravel::test]
async fn a_lost_batch_settled_with_a_fence_goes_on_in_smaller_ones_and_stays_shared(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    for (arrived, names) in [(false, ["walker", "friend"]), (true, ["second", "watcher"])] {
        let (owner, friend, _, mut mine, state) = shared(&site, names).await?;
        let epoch = state["consent_epoch"].clone();
        let lost = mine.batch(&walk(3, 100), Some(&epoch));
        if arrived {
            site.post(&owner, &mine.path("/points"), lost.clone()).await.assert_ok();
        }

        let fence = json!({ "started_at_ms": T0, "fence_upload": true });
        let settled = site.put(&owner, &mine.path("?revision=1"), fence).await;
        settled.assert_status(200);
        let settled = settled.json();
        assert_eq!(settled["trip"]["next_seq"], if arrived { 103 } else { 3 });
        assert_eq!(settled["upload_epoch"], 1);
        assert_eq!(
            settled["revision"] == mine.revision,
            !arrived,
            "a fence alone is no new version"
        );
        mine.next = if arrived { 103 } else { 3 };
        mine.revision = settled["revision"].clone();

        // The lost batch comes late, or once more. It stores nothing and hides nothing.
        let late = site.post(&owner, &mine.path("/points"), lost).await;
        late.assert_status(409);
        assert_eq!(late.json()["upload_epoch"], 1);
        assert_eq!(late.json()["next_seq"], mine.next);
        assert!(sees(&site, &friend, &mine).await);

        for count in [50, 25] {
            let mut smaller = mine.batch(&walk(mine.next, count), Some(&epoch));
            smaller["upload_epoch"] = json!(1);
            let stored = site.post(&owner, &mine.path("/points"), smaller).await;
            stored.assert_ok();
            assert_eq!(stored.json()["accepted"], count);
            mine.next += count;
            assert_eq!(stored.json()["next_seq"], mine.next);
            mine.revision = stored.json()["revision"].clone();
            assert!(sees(&site, &friend, &mine).await);
        }
        mine.renew(&site, &owner, &state).await.assert_ok();
        assert!(sees(&site, &friend, &mine).await);
    }
    Ok(())
}

#[laravel::test]
async fn the_apps_live_routes_refuse_too_much_and_stop_is_never_counted_out(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, pair, mine, state) = shared(&site, ["walker", "friend"]).await?;
    let control = mine.path("/live");

    let empty = site.put(&owner, &control, mine.choice(&state, &[])).await;
    empty.assert_status(422);
    for eligible in ["0-3", "1-0", "0-1,1-2", &"9".repeat(100_000)] {
        let mut choice = mine.choice(&state, &[pair]);
        choice["eligible"] = json!(eligible);
        site.put(&owner, &control, choice).await.assert_status(412);
    }
    let mut huge = mine.choice(&state, &[pair]);
    huge["eligible"] = json!("9".repeat(2 * 1024 * 1024));
    site.put(&owner, &control, huge).await.assert_status(413);
    let mut short = mine.choice(&state, &[pair]);
    short["live_secret"] = json!("short");
    site.put(&owner, &control, short).await.assert_status(422);
    site.post(
        &owner,
        &mine.path("/points"),
        json!({ "points": walk(3, 501), "live_secret": mine.secret, "live_revision": mine.revision }),
    )
    .await
    .assert_status(422);
    assert!(sees(&site, &friend, &mine).await);

    // Thirty confirmations a minute. The one that made this share and the refusals above count too.
    let mut limited = None;
    for _ in 0..31 {
        let answer = site.put(&owner, &control, json!({})).await;
        if answer.status().as_u16() == 429 {
            limited = Some(answer);
            break;
        }
        answer.assert_status(422);
    }
    let limited = limited.expect("a limit");
    assert!(limited.header("retry-after").is_some());
    assert_eq!(limited.json()["message"], "account.error.throttled");
    mine.stop(&site, &owner, &state).await.assert_status(204);
    assert!(!sees(&site, &friend, &mine).await);
    Ok(())
}

#[laravel::test]
async fn an_app_reads_and_acknowledges_only_its_own_current_activity(app: Application) -> laravel::Result<()> {
    // Laravel rolls the outer test transaction back. Run the commit trigger for each write here.
    db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;
    let ola = site.person("ola").await?;
    let stranger = site.person("stranger").await?;
    let empty = site.get(&mari, "/activity").await;
    empty.assert_ok();
    assert_private(&empty, "activity");
    assert_eq!(empty.json(), json!({ "items": [], "next": null }));

    let pair = site.befriend(&ola, &mari).await;
    let walk = site.ended_walk(&ola, POINTS).await;
    site.post(
        &ola,
        &format!("/trips/{walk}/shares"),
        json!({ "kind": "friend", "friends": [pair] }),
    )
    .await
    .assert_status(201);

    let list = site.get(&mari, "/activity").await.json();
    let kinds: Vec<_> = list["items"]
        .as_array()
        .expect("items")
        .iter()
        .map(|item| item["kind"].clone())
        .collect();
    assert_eq!(kinds, [json!("share")], "{list}");
    assert_eq!(list["items"][0]["username"], ola.username());
    assert_eq!(list["items"][0]["read"], false);
    let asker = site.get(&ola, "/activity").await.json();
    assert_eq!(asker["items"][0]["kind"], "accepted", "{asker}");

    let id = list["items"][0]["id"].as_i64().expect("an id");
    let read = format!("/activity/{id}/read");
    for other in [&ola, &stranger] {
        site.post(other, &read, json!({})).await.assert_status(404);
    }
    site.post(&mari, &read, json!({})).await.assert_status(204);
    site.post(&mari, &read, json!({})).await.assert_status(204);
    assert_eq!(site.get(&mari, "/activity").await.json()["items"][0]["read"], true);
    for before in ["abc", "0", "-1"] {
        assert_refused(
            &site.get(&mari, &format!("/activity?before={before}")).await,
            "before",
            "api.error.invalid",
            before,
        );
    }
    assert_eq!(
        site.get(&mari, &format!("/activity?before={id}")).await.json()["items"],
        json!([])
    );

    // A block removes what that person did, at once.
    site.post(&mari, "/blocks", json!({ "username": ola.username() }))
        .await
        .assert_successful();
    assert_eq!(site.get(&mari, "/activity").await.json()["items"], json!([]));
    site.post(&mari, &read, json!({})).await.assert_status(404);
    Ok(())
}

/// The server's clock in milliseconds: the test's own, on the same machine.
fn laravel_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("after 1970")
        .as_millis() as i64
}

#[laravel::test]
async fn public_walk_consent_and_visibility(app: Application) -> laravel::Result<()> {
    for (mount, names) in [
        (Mount::Api, ["walker", "peer"]),
        (Mount::Account, ["webwalker", "webpeer"]),
    ] {
        let site = Site::on(&app, mount);
        let (owner, friend, _, mut walk, mut state) = shared(&site, names).await?;
        let mut code = String::new();
        let mut short = String::new();
        let view = "/api/public-walk";
        app.get(view)
            .header("accept", "application/json")
            .await
            .assert_status(404);
        for mask in [31, 47, 63, 34, 15, 4, 8, 2, 1, 0] {
            let mut body = walk.proof(&state);
            body["confirmation"] = json!(laravel::str::uuid());
            body["public_mask"] = json!(mask);
            body["eligible"] = json!("0-0,2-2");
            let response = site.put(&owner, &walk.path("/live/public"), body).await;
            response.assert_ok();
            state = response.json();
            assert!(sees(&site, &friend, &walk).await);
            if mask == 0 {
                assert!(state.get("public_code").is_none() && state.get("public_short_code").is_none());
                break;
            }
            let current = state["public_code"].as_str().unwrap();
            let compact = state["public_short_code"].as_str().expect("a compact link");
            if code.is_empty() {
                code = current.to_owned();
                short = compact.to_owned();
                assert_eq!(code.len(), 64);
                assert_eq!(short.len(), 22);
                assert!(
                    short
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                );
                for invalid in [
                    &code[..22],
                    &short[..21],
                    &format!("{short}0"),
                    &format!("{}!", &short[..21]),
                ] {
                    app.get(view).token(invalid).await.assert_status(404);
                }
            }
            assert_eq!(current, code);
            assert_eq!(compact, short);
            let ordinary = walk.state(&site, &owner).await.to_string();
            assert!(!ordinary.contains(&code) && !ordinary.contains(&short));
            walk.renew(&site, &owner, &state).await.assert_status(412);
            let read = app.get(view).token(&code).await;
            read.assert_ok();
            assert_private(&read, "watch");
            let data = read.json();
            let small = app.get(view).token(&short).await;
            small.assert_ok();
            assert_private(&small, "compact link");
            let small = small.json();
            for field in ["chunks", "position", "name", "username", "version"] {
                assert_eq!(data[field], small[field]);
            }
            assert_eq!(data.get("position").is_some(), mask & 2 != 0);
            assert_eq!(data.get("name").is_some(), mask & 16 != 0);
            assert_eq!(data.get("username").is_some(), mask & 32 != 0);
            if mask & 32 != 0 {
                assert_eq!(data["username"], owner.username());
            }
            for private in ["id", "user_id", "email"] {
                assert!(data.get(private).is_none());
            }
            let chunk = &data["chunks"][0];
            for (bit, key) in [(1, "path"), (4, "stats"), (8, "graphs")] {
                assert_eq!(chunk.get(key).is_some(), mask & bit != 0);
            }
            if mask & 1 != 0 {
                assert_eq!(chunk["path"]["segments"].as_array().unwrap().len(), 2);
            }
            if mask & 4 != 0 {
                assert_eq!(chunk["stats"]["distance"].as_f64(), Some(0.0));
            }
            if mask & 3 == 0 {
                assert!(!read.text().contains("lon"));
            }
            let same = app
                .get(format!("{view}?since={}", data["version"]))
                .token(&code)
                .await
                .json();
            assert_eq!(same["chunks"], json!([]));
            assert_eq!(same.get("username"), data.get("username"));
        }
        app.get(view).token(&code).await.assert_status(404);
        app.get(view).token(&short).await.assert_status(404);
        walk.stop(&site, &owner, &state).await.assert_status(204);
        let mut body = walk.proof(&walk.state(&site, &owner).await);
        body["public_mask"] = json!(15);
        body["confirmation"] = json!(laravel::str::uuid());
        body["eligible"] = json!("0-2");
        let active = site.put(&owner, &walk.path("/live/public"), body).await.json();
        assert_eq!(active["active"], true);
        let next = active["public_code"].as_str().unwrap();
        let next_short = active["public_short_code"].as_str().unwrap();
        assert_ne!(next, code);
        assert_ne!(next_short, short);
        app.get(view).token(&short).await.assert_status(404);
        app.get(view).token(next_short).await.assert_ok();
        walk.upload(&site, &owner, 260, Some(&active["epoch"])).await;
        let data = app.get(view).token(next).await.json();
        assert_eq!(data["chunks"].as_array().unwrap().len(), 2);
        assert!(!sees(&site, &friend, &walk).await);
        walk.stop(&site, &owner, &active).await.assert_status(204);
        app.get(view).token(next).await.assert_status(404);
        app.get(view).token(next_short).await.assert_status(404);
    }
    Ok(())
}

/// Enable the trail and all measurements for an empty walk.
fn public_choice(walk: &Walk, state: &Value) -> Value {
    let mut body = walk.proof(state);
    body["confirmation"] = json!(laravel::str::uuid());
    body["public_mask"] = json!(15);
    body
}

#[laravel::test]
async fn sharing_before_gps_dates_the_walk_from_the_first_uploaded_point(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("waiting").await?;
        let mine = Walk::start(&site, &owner).await;
        let choice = public_choice(&mine, &mine.state(&site, &owner).await);
        let grant = site.put(&owner, &mine.path("/live/public"), choice).await.json();
        let code = grant["public_short_code"].as_str().unwrap();
        let view = "/api/public-walk";
        assert!(app.get(view).token(code).await.json().get("position").is_none());

        let mut first = walk(0, 1);
        first[0]["t"] = json!(t_of(5));
        let mut body = mine.batch(&first, Some(&grant["epoch"]));
        body["start_at_first_point"] = json!(true);
        let path = mine.path("/points");
        let saved = site.post(&owner, &path, body.clone()).await;
        saved.assert_ok();
        let trip = site.get(&owner, &mine.path("")).await.json();
        assert_eq!(trip["trip"]["started_at_ms"], t_of(5));
        assert_eq!(app.get(view).token(code).await.json()["position"]["t"], t_of(5));

        // Even an overlap that contributes a new point cannot date the walk a second time.
        body["points"] = json!(walk(0, 2));
        body["points"][1]["t"] = json!(t_of(6));
        body["live_revision"] = saved.json()["revision"].clone();
        let replay = site.post(&owner, &path, body).await;
        assert_eq!(replay.json()["accepted"], 1);
        assert_eq!(
            site.get(&owner, &mine.path("")).await.json()["trip"]["started_at_ms"],
            t_of(5)
        );
        assert_eq!(app.get(view).token(code).await.json()["position"]["t"], t_of(6));
    }
    Ok(())
}

#[laravel::test]
async fn a_walk_without_a_provisional_start_or_already_ended_keeps_its_date(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("early").await?;
    let mut points = walk(0, 1);
    points[0]["t"] = json!(t_of(4));
    for ended in [false, true] {
        let mine = Walk::start(&site, &owner).await;
        let mut body = mine.batch(&points, None);
        if ended {
            site.patch(&owner, &mine.path(""), json!({"ended_at_ms":t_of(9)}))
                .await
                .assert_ok();
            body["start_at_first_point"] = json!(true);
        } else {
            let mut invalid = body.clone();
            invalid["start_at_first_point"] = json!("yesterday");
            site.post(&owner, &mine.path("/points"), invalid)
                .await
                .assert_status(422);
        }
        site.post(&owner, &mine.path("/points"), body).await.assert_ok();
        let trip = site.get(&owner, &mine.path("")).await.json();
        assert_eq!(trip["trip"]["started_at_ms"], T0);
        assert_eq!(trip["trip"]["totals"]["point_count"], 1);
    }
    Ok(())
}

#[laravel::test]
async fn public_walk_route_is_validated_sent_on_reset_and_removed_by_omission(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("planner").await?;
    let mut walk = Walk::start(&site, &owner).await;
    let control = walk.path("/live/public");
    let view = "/api/public-walk";
    let mut choice = public_choice(&walk, &walk.state(&site, &owner).await);
    let route = json!([[[10.1, 60.1], [10.2, 60.2]], [[10.4, 60.3], [10.5, 60.4]]]);
    for invalid in [
        json!({"segments":route,"name":"private"}),
        json!([]),
        json!([[[10.1, 60.1]]]),
        json!([[[10.1, 60.1, 4.0], [10.2, 60.0, 5.0]]]),
        json!([[[181.0, 60.0], [1.0, 60.0]]]),
        json!([[[10.1, 91.0], [1.0, 60.0]]]),
        json!([vec![[1, 2]; 8001]]),
    ] {
        choice["public_route"] = json!(invalid.to_string());
        site.put(&owner, &control, choice.clone()).await.assert_status(422);
    }
    choice["public_route"] = json!(route.to_string());
    let published = site.put(&owner, &control, choice).await;
    published.assert_ok();
    let state = published.json();
    let code = state["public_short_code"].as_str().unwrap();
    assert_eq!(state["public_has_route"], true);
    assert!(state.get("public_route").is_none());
    walk.upload(&site, &owner, 2, Some(&state["epoch"])).await;
    let first = app.get(view).token(code).await.json();
    assert_eq!(first["public_route"], route);
    assert_eq!(first["reset"], true);
    let cursor = format!("{view}?since={}", first["version"]);
    let unchanged = app.get(&cursor).token(code).await.json();
    assert_eq!(unchanged["reset"], false);
    assert!(unchanged.get("public_route").is_none());
    walk.upload(&site, &owner, 1, Some(&state["epoch"])).await;
    let delta = app.get(&cursor).token(code).await.json();
    assert_eq!(delta["reset"], false);
    assert!(delta.get("public_route").is_none());
    assert_eq!(delta["chunks"].as_array().unwrap().len(), 1);
    let mut save = public_choice(&walk, &walk.state(&site, &owner).await);
    save["eligible"] = json!("0-2");
    let cleared = site.put(&owner, &control, save).await;
    cleared.assert_ok();
    assert_eq!(cleared.json()["public_has_route"], false);
    let reset = app
        .get(format!("{view}?since={}", delta["version"]))
        .token(code)
        .await
        .json();
    assert_eq!(reset["reset"], true);
    assert!(reset.get("public_route").is_none());
    assert!(app.get(view).token(code).await.json().get("public_route").is_none());
    Ok(())
}

#[laravel::test]
async fn public_walk_counts_recent_tabs_for_one_grant_without_changing_consent(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("viewed").await?;
    let walk = Walk::start(&site, &owner).await;
    let control = walk.path("/live/public");
    let before = walk.state(&site, &owner).await;
    assert!(before.get("public_viewers").is_none());
    let state = site.put(&owner, &control, public_choice(&walk, &before)).await.json();
    let code = state["public_code"].as_str().unwrap();
    let short = state["public_short_code"].as_str().unwrap();
    let view = "/api/public-walk";
    let header = "x-live-viewer";
    let one = laravel::str::uuid().to_string();
    let two = laravel::str::uuid().to_string();
    app.freeze_time();
    app.get(view)
        .token("a".repeat(22))
        .header(header, &one)
        .await
        .assert_status(404);
    for malformed in ["bad", "00000000-0000-0000-0000-000000000000"] {
        let found = app.get(view).token(short).header(header, malformed).await.json();
        assert_eq!(found["public_viewers"], 0);
    }
    assert_eq!(app.get(view).token(code).await.json()["public_viewers"], 0);
    let first = app.get(view).token(short).header(header, &one).await.json();
    assert_eq!(first["public_viewers"], 1);
    let same = format!("{view}?since={}", first["version"]);
    let again = app.get(&same).token(code).header(header, &one).await.json();
    assert_eq!(again["public_viewers"], 1);
    assert_eq!(again["reset"], false);
    let second = app.get(view).token(short).header(header, &two).await.json();
    assert_eq!(second["public_viewers"], 2);
    assert!(!second.to_string().contains(&one) && !second.to_string().contains(&two));
    let seen = walk.state(&site, &owner).await;
    assert_eq!(seen["public_viewers"], 2);
    assert_eq!(seen["version"], state["version"]);
    app.travel(10.seconds());
    assert_eq!(
        app.get(&same).token(short).header(header, &one).await.json()["public_viewers"],
        2
    );
    app.travel(5.seconds());
    assert_eq!(walk.state(&site, &owner).await["public_viewers"], 1);
    app.travel(10.seconds());
    assert_eq!(app.get(view).token(code).await.json()["public_viewers"], 0);

    app.get(view).token(short).header(header, &two).await.assert_ok();
    let saved = site.put(&owner, &control, public_choice(&walk, &seen)).await.json();
    assert_eq!(walk.state(&site, &owner).await["public_viewers"], 1);
    walk.stop(&site, &owner, &saved).await.assert_status(204);
    let stopped = walk.state(&site, &owner).await;
    assert!(stopped.get("public_viewers").is_none());
    site.put(&owner, &control, public_choice(&walk, &stopped))
        .await
        .assert_ok();
    assert_eq!(walk.state(&site, &owner).await["public_viewers"], 0);
    Ok(())
}

/// The short link a tab opens and the cache key shared by all tabs watching it.
async fn counted_link(site: &Site<'_>, owner: &Person) -> laravel::Result<(Walk, String, String)> {
    let walk = Walk::start(site, owner).await;
    let choice = public_choice(&walk, &walk.state(site, owner).await);
    let answer = site.put(owner, &walk.path("/live/public"), choice).await;
    answer.assert_ok();
    let short = answer.json()["public_short_code"].as_str().unwrap().to_owned();
    let nonce = db::query!("SELECT public_nonce FROM live_sources")
        .scalar::<String>()
        .await?
        .unwrap();
    Ok((walk, short, format!("public-walk:{}", ApiToken::hash(&nonce))))
}

/// The count is optional after 50 ms. Exercise its bounds and expiry with the in-memory cache so they
/// do not depend on how long PostgreSQL takes to answer under load.
#[laravel::test]
async fn public_walk_counts_stay_bounded_and_expire(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("tabs").await?;
    let (walk, short, key) = counted_link(&site, &owner).await?;
    app.freeze_time();
    let poll = || {
        app.get("/api/public-walk")
            .token(&short)
            .header("x-live-viewer", laravel::str::uuid().to_string())
    };
    let (first, second) = task::join!(poll(), poll());
    first.assert_ok();
    second.assert_ok();
    assert_eq!(walk.state(&site, &owner).await["public_viewers"], 2);

    let until = laravel::now().timestamp().as_millisecond() + 15_000;
    let full = (0..1000)
        .map(|n| (ApiToken::hash(&n.to_string()), until))
        .collect::<std::collections::HashMap<_, _>>();
    cache::put(&key, full, 15.seconds()).await?;
    let bounded = poll().await;
    bounded.assert_ok();
    assert_eq!(bounded.json()["public_viewers"], 1000);
    app.travel(16.seconds());
    let fresh = poll().await;
    fresh.assert_ok();
    assert_eq!(fresh.json()["public_viewers"], 1);
    Ok(())
}

fn shared_cache() -> Application {
    app::testing::configure()
        .with_envs([("CACHE_STORE", "database")])
        .create()
}

#[laravel::test(app = shared_cache)]
async fn public_walk_with_a_busy_cache_never_denies_readers(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("busy").await?;
    let (_, short, key) = counted_link(&site, &owner).await?;
    app.freeze_time();
    let lock = cache::lock(&format!("{key}:lock"), 5.seconds())?;
    assert!(lock.acquire().await?);
    let busy = app
        .get("/api/public-walk")
        .token(&short)
        .header("x-live-viewer", laravel::str::uuid().to_string())
        .await;
    lock.release().await?;
    busy.assert_ok();
    assert!(busy.json().get("public_viewers").is_none());
    Ok(())
}

#[laravel::test]
async fn an_older_public_walk_gains_an_indexed_short_link_when_saved(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("existing").await?;
    let walk = Walk::start(&site, &owner).await;
    let control = walk.path("/live/public");
    let state = walk.state(&site, &owner).await;
    let first = site.put(&owner, &control, public_choice(&walk, &state)).await.json();
    let old = first["public_code"].as_str().unwrap();
    let short = first["public_short_code"].as_str().unwrap();
    // A link already in use when the new nullable column appeared.
    db::query!("UPDATE live_sources SET public_short_digest=NULL")
        .update()
        .await?;
    let view = "/api/public-walk";
    app.get(view).token(old).await.assert_ok();
    app.get(view).token(short).await.assert_status(404);
    let mut choice = public_choice(&walk, &first);
    choice["public_mask"] = json!(79);
    let saved = site.put(&owner, &control, choice).await.json();
    assert_eq!(saved["public_code"], old);
    assert_eq!(saved["public_short_code"], short);

    let id = owner.id();
    db::query!(
        "WITH walks AS (
            INSERT INTO trips (uuid,user_id,started_at,created_at,updated_at)
            SELECT gen_random_uuid(),{id},now(),now(),now() FROM generate_series(1,2000) RETURNING id
         )
         INSERT INTO live_sources (trip_id,credential_hash,public_mask,public_digest,public_short_digest)
         SELECT id,'synthetic',1,'old-'||id,'short-'||id FROM walks"
    )
    .insert()
    .await?;
    db::query!("ANALYZE live_sources").statement().await?;
    let picture = saved["public_preview"].as_str().unwrap();
    let plan = db::query!(
        "EXPLAIN (ANALYZE,COSTS OFF) SELECT trip_id FROM live_sources
          WHERE public_preview={picture} AND (public_mask & 65)=65"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    assert!(plan.contains("live_public_preview"), "{plan}");
    eprintln!("live_public_preview, {}", plan.lines().last().unwrap());
    for (key, index, unused) in [
        (old, "public_walk_lookup", "public_walk_short_lookup"),
        (short, "public_walk_short_lookup", "public_walk_lookup"),
    ] {
        let digest = (key == old).then(|| ApiToken::hash(key));
        let short_digest = (key == short).then(|| ApiToken::hash(key));
        let locked = digest.as_ref().map(|d| format!("locked:{d}"));
        let locked_short = short_digest.as_ref().map(|d| format!("locked:{d}"));
        let plan = db::query!(
            "EXPLAIN (ANALYZE,COSTS OFF) SELECT trip_id FROM live_sources
              WHERE (public_digest IN ({digest},{locked}) OR public_short_digest IN ({short_digest},{locked_short})) AND public_mask<>0"
        )
        .select_as::<String>()
        .await?
        .join("\n");
        assert!(plan.contains(index) && !plan.contains(unused), "{plan}");
        let start = std::time::Instant::now();
        app.get(view).token(key).await.assert_ok();
        eprintln!("{index}, HTTP {:?}, {}", start.elapsed(), plan.lines().last().unwrap());
    }
    Ok(())
}

#[laravel::test]
async fn public_walk_long_track_delta_and_finish(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("longwalk").await?;
    let mut mine = Walk::start(&site, &owner).await;
    let mut body = mine.proof(&mine.state(&site, &owner).await);
    body["confirmation"] = json!(laravel::str::uuid());
    let control = mine.path("/live/public");
    for invalid in [-1, 0, 16, 32, 48, 64, 66, 128, 129] {
        body["public_mask"] = json!(invalid);
        let refused = site.put(&owner, &control, body.clone()).await;
        assert!(refused.status().is_client_error());
    }
    body["public_mask"] = json!(15);
    let state = site.put(&owner, &control, body.clone()).await.json();
    let code = state["public_short_code"].as_str().unwrap();
    site.put(&owner, &control, body).await.assert_status(412);
    for _ in 0..20 {
        mine.upload(&site, &owner, 500, Some(&state["epoch"])).await;
    }
    let view = "/api/public-walk";
    let tab = laravel::str::uuid().to_string();
    let poll = |url: &str| app.get(url).token(code).header("x-live-viewer", &tab);
    let full = poll(view).await;
    full.assert_ok();
    let data = full.json();
    let chunks = data["chunks"].as_array().unwrap();
    assert_eq!(chunks.len(), 40);
    let metres: f64 = chunks.iter().map(|b| b["stats"]["distance"].as_f64().unwrap()).sum();
    assert!((metres - 9999.0 * LEG_M).abs() < 0.1);
    let cursor = format!("{view}?since={}", data["version"]);
    let unchanged = poll(&cursor).await;
    assert_eq!(unchanged.json()["public_viewers"], 1);
    assert_eq!(unchanged.json()["chunks"], json!([]));
    for url in [view, &cursor] {
        let start = std::time::Instant::now();
        for _ in 0..10 {
            poll(url).await.assert_ok();
        }
        eprintln!("live {url} mean {:?}", start.elapsed() / 10);
    }
    mine.upload(&site, &owner, 1, Some(&state["epoch"])).await;
    let delta = poll(&cursor).await;
    assert_eq!(delta.json()["replace_last"], true);
    assert_eq!(delta.json()["chunks"].as_array().unwrap().len(), 1);
    eprintln!(
        "live bytes full={}, unchanged={}, change={}",
        full.text().len(),
        unchanged.text().len(),
        delta.text().len()
    );
    assert!(delta.text().len() < full.text().len() / 10);

    let mut limited = mine.proof(&mine.state(&site, &owner).await);
    limited["confirmation"] = json!(laravel::str::uuid());
    limited["public_mask"] = json!(12);
    limited["eligible"] = json!("0-1,3-4");
    site.put(&owner, &control, limited).await.assert_ok();
    let limited = app.get(view).token(code).await.json();
    let block = &limited["chunks"][0];
    assert_eq!(block["graphs"][1][0][0], 0.0);
    let distance: f64 = block["graphs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|run| run.as_array().unwrap().last().unwrap()[0].as_f64().unwrap())
        .sum();
    assert!((distance - block["stats"]["distance"].as_f64().unwrap()).abs() < 0.001);
    site.patch(&owner, &mine.path(""), json!({"ended_at_ms":t_of(10002)}))
        .await
        .assert_ok();
    app.get(view).token(code).await.assert_status(404);
    app.get(view)
        .token(state["public_code"].as_str().unwrap())
        .await
        .assert_status(404);
    Ok(())
}

/// A social image can show progress without granting a read of the JSON display or any name.
#[laravel::test]
async fn public_walk_picture_needs_separate_consent_and_retires_on_a_new_choice(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("contours").await?;
    let mut mine = Walk::start(&site, &owner).await;
    mine.upload(&site, &owner, 8, None).await;
    let mut state = mine.state(&site, &owner).await;
    let mut old = None::<String>;
    let mut first = None::<Vec<u8>>;
    for mask in [15, 65, 127, 15, 67] {
        let mut body = mine.proof(&state);
        body["public_mask"] = json!(mask);
        body["eligible"] = json!("0-2,5-7");
        body["confirmation"] = json!(laravel::str::uuid());
        let result = site.put(&owner, &mine.path("/live/public"), body).await;
        result.assert_ok();
        state = result.json();
        let code = state["public_short_code"].as_str().unwrap();
        if let Some(address) = old.take() {
            app.get(&address).await.assert_status(404);
        }
        app.get(format!("/w/{code}/map.png")).await.assert_status(404);
        if mask & 64 == 0 {
            assert!(state.get("public_preview").is_none());
            continue;
        }
        let id = state["public_preview"].as_str().unwrap();
        assert_eq!(id.len(), 24);
        let address = format!("/w/{id}/map.png");
        let page = app.get(format!("/en/w/{id}")).await;
        page.assert_ok().assert_header_missing("set-cookie");
        let html = page.text();
        assert!(html.contains(&format!("https://turlink.no{address}")));
        assert!(html.contains("summary_large_image"));
        assert!(!html.contains(code) && !html.contains(owner.username()));
        app.get("/api/public-walk").token(id).await.assert_status(404);
        let display = app.get("/api/public-walk").token(code).await;
        assert!(!display.text().contains(id));
        let image = app.get(&address).await;
        image
            .assert_ok()
            .assert_header("content-type", "image/png")
            .assert_header("cache-control", "private, no-store")
            .assert_header_missing("set-cookie");
        let bytes = image.bytes();
        assert!(bytes.starts_with(b"\x89PNG"));
        assert_eq!(&bytes[16..24], &[0, 0, 4, 176, 0, 0, 2, 118]);
        if let Some(trail) = &first {
            assert_ne!(bytes, trail.as_slice(), "the marker needs separate permission");
        } else {
            first = Some(bytes.to_vec());
        }
        old = Some(address);
    }
    mine.stop(&site, &owner, &state).await.assert_status(204);
    app.get(old.unwrap()).await.assert_status(404);
    Ok(())
}

#[laravel::test]
async fn online_is_the_snapshot_of_recent_map_readers_among_all_accepted_friends(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("recorder").await?;
    let here = site.person("here").await?;
    let away = site.person("away").await?;
    let other = site.person("other").await?;
    let first = site.befriend(&owner, &here).await;
    let second = site.befriend(&owner, &away).await;
    let walk = Walk::start(&site, &owner).await;
    let path = walk.path("/live");
    let mut choice = walk.choice(&walk.state(&site, &owner).await, &[first, second]);
    choice["mode"] = json!("online");
    site.get(&away, "/live").await.assert_ok();
    app.travel(31.seconds());
    site.get(&other, "/live").await.assert_ok();
    site.put(&owner, &path, choice.clone()).await.assert_status(409);
    assert_eq!(walk.state(&site, &owner).await["active"], false);
    Site::on(&app, Mount::Account).get(&here, "/live").await.assert_ok();
    let mut stale = choice.clone();
    stale["friends"] = json!([first]);
    site.put(&owner, &path, stale).await.assert_status(412);
    let answer = site.put(&owner, &path, choice).await;
    answer.assert_ok();
    assert_eq!(answer.json()["audience"], json!([{"id":first,"state":"accepted"}]));
    assert!(sees(&site, &here, &walk).await);
    assert!(!sees(&site, &away, &walk).await);
    assert!(!sees(&site, &other, &walk).await);
    walk.renew(&site, &owner, &answer.json()).await.assert_ok();
    assert!(!sees(&site, &away, &walk).await);
    site.delete(&here, &format!("/friends/{first}"))
        .await
        .assert_status(204);
    assert!(!sees(&site, &here, &walk).await);
    Ok(())
}

#[laravel::test]
async fn password_links_require_the_same_publication_on_every_read(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("recorder").await?;
    let mut walk = Walk::start(&site, &owner).await;
    walk.upload(&site, &owner, 3, None).await;
    let path = walk.path("/live/public/protected");
    let view = "/api/public-walk";
    let unlock = "/api/public-walk/unlock";
    let password = laravel::str::random(16);
    let prepare = |state: &Value| {
        let mut choice = public_choice(&walk, state);
        choice["public_mask"] = json!(3);
        choice["eligible"] = json!("0-0,2-2");
        choice["password"] = json!(password);
        choice
    };
    let choice = prepare(&walk.state(&site, &owner).await);
    for bad in [
        json!(null),
        json!("short"),
        json!("x".repeat(73)),
        json!(" trim me please"),
        json!("invalid\nline"),
    ] {
        let mut invalid = choice.clone();
        invalid["password"] = bad;
        site.put(&owner, &path, invalid).await.assert_status(422);
    }
    let mut preview = choice.clone();
    preview["public_mask"] = json!(67);
    site.put(&owner, &path, preview).await.assert_status(422);
    site.put(&owner, &walk.path("/live/public"), choice.clone())
        .await
        .assert_status(422);
    let published = site.put(&owner, &path, choice).await;
    published.assert_ok();
    assert!(!published.text().contains(&password));
    let state = published.json();
    assert_eq!(state["public_protected"], true);
    assert!(state["public_preview"].is_null());
    let code = state["public_short_code"].as_str().unwrap();
    let legacy = state["public_code"].as_str().unwrap();
    for link in [code, legacy] {
        let denied = app.get(view).token(link).await;
        denied.assert_status(401);
        assert_private(&denied, "locked");
        assert!(!denied.text().contains("position"));
    }
    let payload = json!({"password": password});
    app.post(unlock).json(payload.clone()).await.assert_status(404);
    app.post(unlock)
        .token(code)
        .json(json!({"password":"wrong choice"}))
        .await
        .assert_status(401);
    let unlocked = app.post(unlock).token(code).json(payload.clone()).await;
    unlocked.assert_ok();
    assert_private(&unlocked, "unlocked");
    let body = unlocked.json();
    let token = body["access_token"].as_str().unwrap();
    let read = |link: &str| app.get(view).token(link).header("X-Live-Access", token);
    app.get(view)
        .token(code)
        .header("X-Live-Access", code)
        .await
        .assert_status(401);
    let display = read(code).await.json();
    assert!(display["position"].is_object());
    assert!(display.get("name").is_none() && display.get("username").is_none());
    assert!(display["chunks"][0]["stats"].is_null());
    let mut renewal = walk.proof(&state);
    renewal["pulse"] = state["pulse"].clone();
    renewal["public_mask"] = json!(3);
    site.post(&owner, &walk.path("/live/lease"), renewal).await.assert_ok();
    read(code).await.assert_ok();
    let now = walk.state(&site, &owner).await;
    assert_eq!(now["public_protected"], true);
    assert!(now.get("public_short_code").is_none());
    site.put(&owner, &walk.path("/live/public"), public_choice(&walk, &now))
        .await
        .assert_status(412);
    walk.stop(&site, &owner, &now).await.assert_status(204);
    read(code).await.assert_status(404);
    app.post(unlock)
        .token(code)
        .json(payload.clone())
        .await
        .assert_status(404);
    let next = site
        .put(&owner, &path, prepare(&walk.state(&site, &owner).await))
        .await
        .json();
    let replacement = next["public_short_code"].as_str().unwrap();
    assert!(replacement != code);
    read(replacement).await.assert_status(401);
    read(code).await.assert_status(404);
    Ok(())
}

#[laravel::test]
async fn password_attempts_share_one_limit_across_both_codes_and_addresses(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("recorder").await?;
    let walk = Walk::start(&site, &owner).await;
    let mut choice = public_choice(&walk, &walk.state(&site, &owner).await);
    let password = laravel::str::random(20);
    choice["password"] = json!(password);
    let state = site
        .put(&owner, &walk.path("/live/public/protected"), choice)
        .await
        .json();
    let unlock = "/api/public-walk/unlock";
    for i in 0..10 {
        let key = if i % 2 == 0 { "public_short_code" } else { "public_code" };
        app.post(unlock)
            .token(state[key].as_str().unwrap())
            .json(json!({"password":"wrong password"}))
            .await
            .assert_status(401);
    }
    let short = state["public_short_code"].as_str().unwrap();
    let response = app
        .post(unlock)
        .with_ip([192, 0, 2, 23])
        .token(short)
        .json(json!({"password": password}))
        .await;
    response.assert_status(429);
    assert_private(&response, "unlock limit");
    app.travel(61.seconds());
    app.post(unlock)
        .token(short)
        .json(json!({"password": password}))
        .await
        .assert_ok();
    Ok(())
}

/// Moves the lease of the only shared walk so that the recorder was last heard `minutes` ago.
async fn silent_for(minutes: i32) -> laravel::Result<()> {
    db::query!(
        "UPDATE live_sources SET source_until = statement_timestamp()
            + interval '30 minutes' - make_interval(mins => {minutes}) - interval '1 second'"
    )
    .update()
    .await?;
    Ok(())
}

#[laravel::test]
async fn a_link_that_waits_tells_of_the_silence_and_goes_on_for_half_an_hour(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("tunnel").await?;
    let mut walk = Walk::start(&site, &owner).await;
    walk.upload(&site, &owner, 3, None).await;
    let view = "/api/public-walk";
    let mut choice = public_choice(&walk, &walk.state(&site, &owner).await);
    choice["wait_for_contact"] = json!(true);
    choice["eligible"] = json!("0-2");
    let made = site.put(&owner, &walk.path("/live/public"), choice).await;
    made.assert_ok();
    let mut state = made.json();
    let short = state["public_short_code"].as_str().unwrap().to_owned();
    assert_eq!(state["public_waits"], true);
    // In whole seconds, since the answer is read a moment after the lease was set.
    let lease = |state: &Value| {
        let left = state["source_until_ms"].as_i64().unwrap() - state["server_ms"].as_i64().unwrap();
        (left + 999) / 1000
    };
    assert!((1770..=1800).contains(&lease(&state)));
    let fresh = app.get(view).token(&short).await;
    fresh.assert_ok();
    assert!(fresh.json().get("silent_since_ms").is_none());

    // Twenty minutes without a word: the walk is still there, and says since when.
    silent_for(20).await?;
    let quiet = app.get(view).token(&short).await;
    quiet.assert_ok();
    let data = quiet.json();
    let silence = data["server_ms"].as_i64().unwrap() - data["silent_since_ms"].as_i64().expect("a silence");
    assert!((20 * 60_000..21 * 60_000).contains(&silence), "{silence}");
    assert!(data["valid_until_ms"].as_i64().unwrap() - data["server_ms"].as_i64().unwrap() <= 15_000);

    // The recorder is back: the same link, no silence, and new points are shown.
    let mut body = walk.proof(&state);
    body["pulse"] = state["pulse"].clone();
    body["public_mask"] = json!(15);
    let renewed = site.post(&owner, &walk.path("/live/lease"), body).await;
    renewed.assert_ok();
    assert!((1770..=1800).contains(&lease(&renewed.json())));
    walk.upload(&site, &owner, 2, Some(&state["consent_epoch"])).await;
    let back = app.get(view).token(&short).await;
    back.assert_ok();
    assert!(back.json().get("silent_since_ms").is_none());

    // A change without the wish takes it back, and one with it asks again.
    for wish in [false, true] {
        state = walk.state(&site, &owner).await;
        let mut change = public_choice(&walk, &state);
        change["wait_for_contact"] = json!(wish);
        change["eligible"] = json!("0-4");
        let changed = site.put(&owner, &walk.path("/live/public"), change).await;
        changed.assert_ok();
        state = changed.json();
        assert_eq!(state["public_short_code"], short.as_str());
        assert_eq!(state["public_waits"], wish);
        let longest = if wish { 1800 } else { 60 };
        assert!((longest - 30..=longest).contains(&lease(&state)));
    }

    // Half an hour is the end of it, and nothing brings it back.
    silent_for(30).await?;
    app.get(view).token(&short).await.assert_status(404);
    let mut late = walk.proof(&state);
    late["pulse"] = state["pulse"].clone();
    late["public_mask"] = json!(15);
    site.post(&owner, &walk.path("/live/lease"), late)
        .await
        .assert_status(412);
    Ok(())
}

#[laravel::test]
async fn a_link_that_waits_still_ends_at_once_and_never_stands_with_friends(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (owner, friend, friendship, walk, state) = shared(&site, ["waiter", "watcher"]).await?;
    let seen = json!(format!("0-{}", walk.next - 1));
    let mut choice = public_choice(&walk, &state);
    choice["eligible"] = seen.clone();
    choice["wait_for_contact"] = json!(true);
    // The friends keep their minute. Only the wish is refused: the same link without it may stand beside them.
    site.put(&owner, &walk.path("/live/public"), choice.clone())
        .await
        .assert_status(412);
    assert!(sees(&site, &friend, &walk).await);
    choice["wait_for_contact"] = json!(false);
    let beside = site.put(&owner, &walk.path("/live/public"), choice).await;
    beside.assert_ok();
    let state = beside.json();
    walk.stop(&site, &owner, &state).await.assert_status(204);

    let mut choice = public_choice(&walk, &walk.state(&site, &owner).await);
    choice["eligible"] = seen;
    choice["wait_for_contact"] = json!(true);
    let made = site.put(&owner, &walk.path("/live/public"), choice).await;
    made.assert_ok();
    let state = made.json();
    let short = state["public_short_code"].as_str().unwrap();
    let mut both = walk.choice(&state, &[friendship]);
    both["public_mask"] = json!(15);
    site.put(&owner, &walk.path("/live"), both).await.assert_status(412);
    walk.stop(&site, &owner, &state).await.assert_status(204);
    app.get("/api/public-walk").token(short).await.assert_status(404);
    let waits = db::query!("SELECT public_waits FROM live_sources")
        .scalar::<bool>()
        .await?;
    assert_eq!(waits, Some(false));
    Ok(())
}
