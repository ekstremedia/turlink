//! Conditional friend and share writes keep the observed state, granting no different action after a race.

mod support;

use laravel::testing::prelude::*;
use laravel::{db, str::Uuid, testing::TestResponse};
use serde_json::{Value, json};
use support::accounts::app_with_database_sessions;
use support::people::*;

#[laravel::test]
async fn conditional_requests_use_the_expected_direction_and_id_on_both_mounts(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mark = site.person("mark").await?;
        let peer = site.person("peer").await?;
        let other = site.person("other").await?;
        let request = json!({ "username": peer.username() });
        site.send(None, Method::Post, "/friends/conditional", Some(request.clone()))
            .await
            .assert_status(401);

        // The peer wrote an incoming request after Mark saw an absent pair.
        let incoming = site
            .post(&peer, "/friends", json!({ "username": mark.username() }))
            .await;
        incoming.assert_status(201);
        let id = incoming.json()["friendship"]["id"].as_u64().unwrap();
        site.post(&mark, "/friends/conditional", request.clone())
            .await
            .assert_status(412);
        site.post(
            &mark,
            "/friends/conditional",
            json!({ "username": peer.username(), "incoming_id": id + 1 }),
        )
        .await
        .assert_status(412);
        let path = format!("/friends/{id}/conditional");
        end(&site, &mark, &path, other.username(), "decline")
            .await
            .assert_status(412);
        end(&site, &other, &path, peer.username(), "decline")
            .await
            .assert_status(412);
        site.post(
            &mark,
            "/blocks/conditional",
            json!({ "username": peer.username(), "expected": null }),
        )
        .await
        .assert_status(412);
        assert_eq!(
            site.get(&mark, "/friends").await.json()["friendships"][0]["state"],
            "pending"
        );

        let crossed = site
            .post(
                &mark,
                "/friends/conditional",
                json!({
                    "username": peer.username(), "incoming_id": id
                }),
            )
            .await;
        crossed.assert_status(201);
        assert_eq!(crossed.json()["friendship"]["id"], id);
        assert_eq!(crossed.json()["friendship"]["state"], "accepted");
        let web = Site::on(&app, Mount::Account);
        assert_eq!(web.get(&mark, "/activity").await.json()["items"], json!([]));
        let feed = web.get(&peer, "/activity").await.json();
        assert_eq!(feed["items"][0]["kind"], "accepted");
        assert_eq!(feed["items"].as_array().unwrap().len(), 1);
        // A late cancel or decline cannot remove a friendship that has since been accepted.
        for (viewer, username, action) in [(&peer, mark.username(), "cancel"), (&mark, peer.username(), "decline")] {
            end(&site, viewer, &path, username, action).await.assert_status(412);
        }
        let walk = format!("/trips/{}", site.ended_walk(&mark, POINTS).await);
        site.post(
            &mark,
            &format!("{walk}/shares"),
            json!({ "kind": "friend", "friends": [id] }),
        )
        .await
        .assert_status(201);
        site.post(
            &mark,
            "/blocks/conditional",
            json!({ "username": peer.username(),
                "expected": { "id": id, "state": "pending", "direction": "incoming" }
            }),
        )
        .await
        .assert_status(412);
        site.get(&peer, &walk).await.assert_ok();
        end(&site, &mark, &path, peer.username(), "remove")
            .await
            .assert_no_content();
        site.get(&peer, &walk).await.assert_status(404);

        let blocked = site
            .post(
                &mark,
                "/blocks/conditional",
                json!({ "username": peer.username(), "expected": null }),
            )
            .await;
        blocked.assert_status(201);
        let block = blocked.json()["block"]["id"].as_u64().unwrap();
        let unblock = format!("/blocks/{block}/conditional");
        site.send(
            Some(&mark),
            Method::Delete,
            &unblock,
            Some(json!({ "username": other.username() })),
        )
        .await
        .assert_status(412);
        let denied = site.post(&mark, "/friends/conditional", request.clone()).await;
        let unknown = site
            .post(&mark, "/friends/conditional", json!({ "username": "unknown_peer" }))
            .await;
        denied.assert_status(422);
        assert_eq!(denied.json(), unknown.json());
        for username in [mark.username(), peer.username(), other.username(), "unknown_peer"] {
            site.post(
                &mark,
                "/friends/conditional",
                json!({ "username": username, "incoming_id": id }),
            )
            .await
            .assert_status(412);
        }
        site.send(Some(&mark), Method::Delete, &unblock, Some(request.clone()))
            .await
            .assert_no_content();
        assert_eq!(site.get(&mark, "/friends").await.json()["friendships"], json!([]));

        let asked = site.post(&mark, "/friends/conditional", request).await;
        asked.assert_status(201);
        assert_eq!(asked.json()["friendship"]["direction"], "outgoing");
        let replacement = asked.json()["friendship"]["id"].as_u64().unwrap();
        site.post(
            &mark,
            "/blocks/conditional",
            json!({ "username": peer.username(),
                "expected": { "id": id, "state": "pending", "direction": "incoming" }
            }),
        )
        .await
        .assert_status(412);
        let renamed = format!("renamed_{}", mount.tag());
        site.patch(&peer, "/me", json!({ "username": renamed }))
            .await
            .assert_ok();
        end(
            &site,
            &mark,
            &format!("/friends/{replacement}/conditional"),
            peer.username(),
            "cancel",
        )
        .await
        .assert_status(412);
        site.post(
            &mark,
            "/blocks/conditional",
            json!({ "username": peer.username(),
                "expected": { "id": replacement, "state": "pending", "direction": "outgoing" }
            }),
        )
        .await
        .assert_status(412);
        end(
            &site,
            &peer,
            &format!("/friends/{replacement}/conditional"),
            mark.username(),
            "decline",
        )
        .await
        .assert_no_content();
        let fresh = site
            .post(&mark, "/friends/conditional", json!({ "username": renamed }))
            .await;
        fresh.assert_status(201);
        let fresh = fresh.json()["friendship"]["id"].as_u64().unwrap();
        site.post(
            &mark,
            "/blocks/conditional",
            json!({ "username": renamed,
                "expected": { "id": fresh, "state": "pending", "direction": "outgoing" }
            }),
        )
        .await
        .assert_status(201);
    }
    Ok(())
}

async fn end(site: &Site<'_>, viewer: &Person, path: &str, username: &str, action: &str) -> TestResponse {
    site.send(
        Some(viewer),
        Method::Delete,
        path,
        Some(json!({ "username": username, "action": action })),
    )
    .await
}

async fn grant(site: &Site<'_>, owner: &Person, path: &str, peer: &Person) -> Value {
    let observed = site.get(owner, &format!("{path}?username={}", peer.username())).await;
    observed.assert_ok();
    observed.json()["share"].clone()
}

// Count only this test transaction's share updates. A single changed setting needs one row write.
async fn grant_updates() -> laravel::Result<i64> {
    Ok(
        db::query!("SELECT n_tup_upd FROM pg_stat_xact_user_tables WHERE relid = 'trip_shares'::regclass")
            .select_one_as::<i64>()
            .await?
            .expect("trip_shares has transaction statistics"),
    )
}

#[laravel::test]
async fn a_conditional_direct_share_uses_the_trip_revision_and_preserves_a_concurrent_grant(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mark = site.person("mark").await?;
        let peer = site.person("peer").await?;
        let other = site.person("other").await?;
        let id = site.befriend(&mark, &peer).await;
        let uuid = site.ended_walk(&mark, POINTS).await;
        let root = format!("/trips/{uuid}");
        let path = format!("{root}/friend-share/{id}");
        let revision = || async { site.get(&mark, &format!("{root}/unshared")).await.json()["revision"].clone() };
        let original = revision().await;
        assert_eq!(grant(&site, &mark, &path, &peer).await, Value::Null);
        let create = json!({ "username": peer.username(), "expected": null,
            "hide_ends_m": 200, "gpx": false, "revision": original });
        site.send(None, Method::Put, &path, Some(create.clone()))
            .await
            .assert_status(401);
        site.put(&peer, &path, create.clone()).await.assert_status(404);
        site.put(
            &mark,
            &path,
            json!({ "username": other.username(), "expected": null,
            "hide_ends_m": 200, "gpx": false, "revision": original }),
        )
        .await
        .assert_status(412);

        site.patch(&mark, &root, json!({ "name": "Owner edited the walk" }))
            .await
            .assert_ok();
        site.put(&mark, &path, create.clone()).await.assert_status(412);
        let mut create = create;
        create["revision"] = revision().await;
        let manual = site
            .post(
                &mark,
                &format!("{root}/shares"),
                json!({
                    "kind": "friend", "friends": [id], "hide_ends_m": 500, "gpx": true
                }),
            )
            .await;
        manual.assert_status(201);
        site.put(&mark, &path, create).await.assert_status(412);
        let observed = grant(&site, &mark, &path, &peer).await;
        assert_eq!(observed["id"], manual.json()["shares"][0]["id"]);
        assert_eq!(observed["hide_ends_m"], 500);
        assert_eq!(observed["gpx"], true);

        let query = format!("{path}?username={}", peer.username());
        site.send(None, Method::Get, &query, None).await.assert_status(401);
        site.get(&peer, &query).await.assert_status(404);
        let revoke = json!({ "username": peer.username(), "expected": observed });
        site.send(None, Method::Delete, &path, Some(revoke.clone()))
            .await
            .assert_status(401);
        site.send(Some(&peer), Method::Delete, &path, Some(revoke.clone()))
            .await
            .assert_status(404);

        // Repeating the same settings on the ordinary route still changes the observed grant version.
        let normal = site
            .patch(
                &mark,
                &format!("{root}/shares/{}", observed["id"].as_str().unwrap()),
                json!({ "hide_ends_m": 500, "gpx": true }),
            )
            .await;
        normal.assert_ok();
        let refreshed = grant(&site, &mark, &path, &peer).await;
        assert_eq!(observed["id"], refreshed["id"]);
        assert_eq!(observed["hide_ends_m"], refreshed["hide_ends_m"]);
        assert_eq!(observed["gpx"], refreshed["gpx"]);
        assert_ne!(observed["version"], refreshed["version"]);
        site.send(Some(&mark), Method::Delete, &path, Some(revoke))
            .await
            .assert_status(412);
        let observed = refreshed;

        let narrowed = site
            .put(
                &mark,
                &path,
                json!({ "username": peer.username(), "expected": observed,
            "hide_ends_m": 600, "gpx": false }),
            )
            .await;
        narrowed.assert_ok();
        assert_eq!(narrowed.json()["share"]["id"], observed["id"]);
        let stale = json!({ "username": peer.username(), "expected": observed });
        site.send(Some(&mark), Method::Delete, &path, Some(stale))
            .await
            .assert_status(412);
        let current = grant(&site, &mark, &path, &peer).await;
        site.put(
            &mark,
            &path,
            json!({ "username": peer.username(), "expected": current,
            "hide_ends_m": 300, "gpx": false }),
        )
        .await
        .assert_status(412);
        // A GPX-only change also widens access. Both a missing and a stale trip revision must leave the cut and rights alone.
        let mut enable_gpx = json!({ "username": peer.username(), "expected": current,
            "hide_ends_m": 600, "gpx": true });
        for stale in [false, true] {
            if stale {
                enable_gpx["revision"] = original.clone();
            }
            let refused = site.put(&mark, &path, enable_gpx.clone()).await;
            refused.assert_status(412);
            assert_private(&refused, "GPX-only widening without a current revision");
            assert_eq!(grant(&site, &mark, &path, &peer).await, current);
            site.get(&peer, &format!("{root}/gpx")).await.assert_status(403);
        }
        let before = grant_updates().await?;
        let cut_only = site
            .put(
                &mark,
                &path,
                json!({
                    "username": peer.username(), "expected": current, "hide_ends_m": 650, "gpx": false
                }),
            )
            .await;
        cut_only.assert_ok();
        assert_eq!(grant_updates().await?, before + 1);
        let current = grant(&site, &mark, &path, &peer).await;
        assert_eq!(current["hide_ends_m"], 650);
        assert_eq!(current["gpx"], false);

        let other_id = site.befriend(&mark, &other).await;
        site.post(
            &mark,
            &format!("{root}/shares"),
            json!({
                "kind": "friend", "friends": [other_id], "hide_ends_m": 200, "gpx": true
            }),
        )
        .await
        .assert_status(201);
        site.patch(&mark, &root, json!({ "name": "Owner edited after granting" }))
            .await
            .assert_ok();
        site.send(
            Some(&mark),
            Method::Delete,
            &path,
            Some(json!({
                "username": peer.username(), "expected": current
            })),
        )
        .await
        .assert_no_content();
        site.get(&peer, &root).await.assert_status(404);
        site.get(&other, &root).await.assert_ok();
        assert_eq!(
            site.get(&mark, &format!("{root}/shares")).await.json()["shares"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
    Ok(())
}

/// Expiry during the deferred grant wakeup must roll back the conditional edit.
#[laravel::test]
async fn conditional_direct_put_refuses_expiry_during_outbox_wakeup(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let mark = site.person("mark").await?;
    let peer = site.person("peer").await?;
    let pair = site.befriend(&mark, &peer).await;
    let uuid = site.ended_walk(&mark, POINTS).await;
    let root = format!("/trips/{uuid}");
    let path = format!("{root}/friend-share/{pair}");
    site.post(
        &mark,
        &format!("{root}/shares"),
        json!({
            "kind":"friend", "friends":[pair], "hide_ends_m":500, "gpx":true
        }),
    )
    .await
    .assert_status(201);
    let saved = grant(&site, &mark, &path, &peer).await;
    let id = saved["id"].as_str().unwrap();
    db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
    db::query!("SET CONSTRAINTS grant_change DEFERRED").statement().await?;
    // Sequence advances survive the edit's rollback. A pre-expired PUT cannot satisfy this witness.
    db::query!("CREATE TEMP SEQUENCE direct_wakeup_entered")
        .statement()
        .await?;
    db::query!(
        "CREATE FUNCTION delay_direct_expiry_wakeup() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
            PERFORM nextval('direct_wakeup_entered') FROM trip_shares
             WHERE id=OLD.expiry AND hide_ends_m=650 AND expires_at>clock_timestamp();
            PERFORM pg_sleep(1.1);
            RETURN OLD;
         END $$"
    )
    .statement()
    .await?;
    db::query!(
        "CREATE TRIGGER delay_direct_expiry_wakeup BEFORE DELETE ON update_outbox
         FOR EACH ROW WHEN (OLD.expiry IS NOT NULL) EXECUTE FUNCTION delay_direct_expiry_wakeup()"
    )
    .statement()
    .await?;
    db::query!(
        "INSERT INTO update_outbox(recipients,expiry) SELECT ARRAY[owner_id],id FROM trip_shares WHERE id={id}::uuid"
    )
    .insert()
    .await?;
    db::query!("UPDATE trip_shares SET expires_at=clock_timestamp()+interval '1 second' WHERE id={id}::uuid")
        .update()
        .await?;
    let current = grant(&site, &mark, &path, &peer).await;
    assert_eq!(current["id"], id);
    let answer = site
        .put(
            &mark,
            &path,
            json!({
                "username": peer.username(), "expected": current, "hide_ends_m": 650, "gpx": false,
            }),
        )
        .await;
    answer.assert_status(412);
    assert_eq!(
        db::query!("SELECT is_called FROM direct_wakeup_entered")
            .scalar::<bool>()
            .await?,
        Some(true),
        "the edited grant must still be current when the deferred wakeup starts"
    );
    assert_eq!(
        db::query!("SELECT hide_ends_m=500 AND gpx FROM trip_shares WHERE id={id}::uuid")
            .scalar::<bool>()
            .await?,
        Some(true)
    );
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox WHERE expiry={id}::uuid")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    Ok(())
}

/// An observed ID cannot authorize a different caller, direction or replacement relationship.
#[laravel::test]
async fn conditional_refusals_are_private_and_leave_the_pair_and_trip_unchanged(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mark = site.person("mark").await?;
        let peer = site.person("peer").await?;
        let stranger = site.person("stranger").await?;
        let ask = || async {
            site.post(&peer, "/friends", json!({ "username": mark.username() }))
                .await
        };
        let requested = ask().await;
        requested.assert_status(201);
        let id = requested.json()["friendship"]["id"].as_u64().unwrap();
        let accept = format!("/friends/{id}/conditional/accept");
        let pending = site.get(&mark, "/friends").await.json();
        for (caller, username) in [
            (&stranger, peer.username()),
            (&peer, mark.username()),
            (&mark, stranger.username()),
        ] {
            let refused = site.post(caller, &accept, json!({ "username": username })).await;
            refused.assert_status(412);
            assert_private(&refused, "stranger, outgoing or mismatched acceptance");
            assert_eq!(site.get(&mark, "/friends").await.json(), pending);
        }
        site.delete(&peer, &format!("/friends/{id}")).await.assert_no_content();
        let fresh = ask().await;
        fresh.assert_status(201);
        let current = fresh.json()["friendship"]["id"].as_u64().unwrap();
        assert_ne!(current, id);
        let replacement = site.get(&mark, "/friends").await.json();
        let stale = site.post(&mark, &accept, json!({ "username": peer.username() })).await;
        stale.assert_status(412);
        assert_private(&stale, "stale acceptance");
        assert_eq!(site.get(&mark, "/friends").await.json(), replacement);
        let accepted = site
            .post(
                &mark,
                &format!("/friends/{current}/conditional/accept"),
                json!({ "username": peer.username() }),
            )
            .await;
        accepted.assert_ok();
        assert_private(&accepted, "guarded acceptance");
        let friends = site.get(&mark, "/friends").await.json();
        let repeat = site
            .post(
                &mark,
                &format!("/friends/{current}/conditional/accept"),
                json!({ "username": peer.username() }),
            )
            .await;
        repeat.assert_status(412);
        assert_private(&repeat, "already accepted");

        let blocked = site
            .post(&mark, "/blocks", json!({ "username": stranger.username() }))
            .await;
        blocked.assert_status(201);
        let block_id = blocked.json()["block"]["id"].as_u64().unwrap();
        let blocks = site.get(&mark, "/blocks").await.json();
        let refused = site
            .send(
                Some(&peer),
                Method::Delete,
                &format!("/blocks/{block_id}/conditional"),
                Some(json!({ "username": stranger.username() })),
            )
            .await;
        refused.assert_status(412);
        assert_private(&refused, "unrelated unblock");
        assert_eq!(site.get(&mark, "/blocks").await.json(), blocks);

        let root = format!("/trips/{}", site.running_walk(&mark, 3).await);
        let direct = format!("{root}/friend-share/{current}");
        let body = json!({ "username": peer.username(), "expected": null, "gpx": true, "hide_ends_m": 0,
            "revision": site.get(&mark, &format!("{root}/unshared")).await.json()["revision"] });
        let running = site.put(&mark, &direct, body).await;
        assert_refused(&running, "trip", "api.error.trip_running", "grant on a running trip");
        assert_eq!(grant(&site, &mark, &direct, &peer).await, Value::Null);
        assert_eq!(site.get(&mark, "/friends").await.json(), friends);
        assert_eq!(
            site.get(&mark, &format!("{root}/shares")).await.json()["shares"],
            json!([])
        );
        site.get(&peer, &root).await.assert_status(404);
        site.delete(&mark, &format!("/friends/{current}"))
            .await
            .assert_no_content();
        let gone = site.get(&mark, &format!("{direct}?username={}", peer.username())).await;
        gone.assert_status(412);
        assert_private(&gone, "a vanished friendship has no grant subresource");
    }
    Ok(())
}

#[laravel::test]
async fn conditional_lookups_count_against_the_existing_friend_and_block_budget(
    app: Application,
) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mark = site.person("mark").await?;
        let known_missing = json!({ "username": "unknown_peer", "expected": null });
        for path in ["/friends/conditional", "/blocks/conditional"] {
            for _ in 0..10 {
                site.post(&mark, path, known_missing.clone()).await.assert_status(422);
            }
        }
        for path in ["/friends", "/blocks", "/friends/conditional", "/blocks/conditional"] {
            site.post(&mark, path, known_missing.clone()).await.assert_status(429);
        }
    }
    Ok(())
}

#[laravel::test]
async fn conditional_inputs_return_keyed_errors_and_share_creates_keep_the_write_budget(
    app: Application,
) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mark = site.person("mark").await?;
        let peer = site.person("peer").await?;
        let id = site.befriend(&mark, &peer).await;
        let uuid = site.ended_walk(&mark, POINTS).await;
        let root = format!("/trips/{uuid}");
        let direct = format!("{root}/friend-share/{id}");
        let end = format!("/friends/{id}/conditional");
        let accept = end.clone() + "/accept";
        for (method, path, body, field, key) in [
            (Method::Post, "/friends/conditional", json!({}), "username", "required"),
            (
                Method::Post,
                "/friends/conditional",
                json!({ "username": peer.username(), "incoming_id": "no" }),
                "incoming_id",
                "invalid",
            ),
            (
                Method::Post,
                accept.as_str(),
                json!({ "username": true }),
                "username",
                "invalid",
            ),
            (
                Method::Delete,
                end.as_str(),
                json!({ "username": peer.username() }),
                "action",
                "required",
            ),
            (
                Method::Post,
                "/blocks/conditional",
                json!({ "username": peer.username() }),
                "expected",
                "required",
            ),
            (
                Method::Post,
                "/blocks/conditional",
                json!({ "username": peer.username(), "expected": false }),
                "expected",
                "invalid",
            ),
            (
                Method::Post,
                "/blocks/conditional",
                json!({ "username": peer.username(), "expected": { "id": id, "state": "other" } }),
                "expected.state",
                "invalid",
            ),
            (
                Method::Put,
                direct.as_str(),
                json!({ "username": peer.username(), "expected": null, "hide_ends_m": false, "gpx": false }),
                "hide_ends_m",
                "invalid",
            ),
            (
                Method::Put,
                direct.as_str(),
                json!({ "username": peer.username(), "expected": null, "hide_ends_m": 100 }),
                "gpx",
                "required",
            ),
            (
                Method::Put,
                direct.as_str(),
                json!({ "username": peer.username(), "expected": true, "hide_ends_m": 100, "gpx": false }),
                "expected",
                "invalid",
            ),
            (
                Method::Delete,
                direct.as_str(),
                json!({ "username": peer.username(), "expected": { "id": "bad", "hide_ends_m": 200, "gpx": false, "version": "1" } }),
                "expected.id",
                "invalid",
            ),
        ] {
            let answer = site.send(Some(&mark), method, path, Some(body)).await;
            answer.assert_status(422);
            assert_eq!(
                answer.json()["errors"][field],
                json!([format!("api.error.{key}")]),
                "{path} {field}: {}",
                answer.json()
            );
            for messages in answer.json()["errors"].as_object().unwrap().values() {
                assert!(
                    messages
                        .as_array()
                        .unwrap()
                        .iter()
                        .all(|text| text.as_str().unwrap().starts_with("api.error."))
                );
            }
        }
        let query = site.get(&mark, &direct).await;
        query.assert_status(422);
        query.assert_json_path("errors.username.0", "api.error.required");

        let ordinary = format!("{root}/shares");
        let broad = json!({ "kind": "all_friends" });
        // The three guarded PUTs above consumed three attempts in the share bucket.
        for _ in 0..26 {
            site.post(&mark, &ordinary, json!({})).await.assert_status(422);
        }
        let create = json!({ "username": peer.username(), "expected": null, "hide_ends_m": 100, "gpx": false,
            "revision": site.get(&mark, &format!("{root}/unshared")).await.json()["revision"] });
        site.put(&mark, &direct, create).await.assert_status(201);
        site.post(&mark, &ordinary, broad).await.assert_status(429);
    }
    Ok(())
}

#[laravel::test]
async fn gpx_edits_and_withdrawals_preserve_surviving_cut_lines_and_cells(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let mark = site.person("mark").await?;
    let peer = site.person("peer").await?;
    let id = site.befriend(&mark, &peer).await;
    let uuid = site.ended_walk(&mark, POINTS).await;
    let root = format!("/trips/{uuid}");
    let path = format!("{root}/friend-share/{id}");
    site.post(
        &mark,
        &format!("{root}/shares"),
        json!({
            "kind": "friend", "friends": [id], "hide_ends_m": 200, "gpx": true
        }),
    )
    .await
    .assert_status(201);
    site.post(
        &mark,
        &format!("{root}/shares"),
        json!({ "kind": "all_friends", "hide_ends_m": 100, "gpx": false }),
    )
    .await
    .assert_status(201);
    let trip_uuid = Uuid::parse_str(&uuid).unwrap();
    let cut_rows = || async {
        db::query!("SELECT c.ctid::text FROM trip_cuts c JOIN trips t ON c.trip_id = t.id WHERE t.uuid = {trip_uuid} ORDER BY c.hide_ends_m")
            .select_as::<String>()
            .await
    };
    let cell_rows = || async {
        db::query!("SELECT c.ctid::text FROM trip_cut_cells c JOIN trips t ON c.trip_id = t.id WHERE t.uuid = {trip_uuid} ORDER BY c.hide_ends_m, level, x, y")
            .select_as::<String>().await
    };
    let cut = cut_rows().await?;
    let cells = cell_rows().await?;
    assert_eq!(cut.len(), 2);
    assert!(!cells.is_empty());
    let expected = grant(&site, &mark, &path, &peer).await;
    let before = grant_updates().await?;
    site.put(
        &mark,
        &path,
        json!({ "username": peer.username(), "expected": expected, "hide_ends_m": 200, "gpx": false }),
    )
    .await
    .assert_ok();
    assert_eq!(grant_updates().await?, before + 1);
    assert_eq!(cut_rows().await?, cut);
    assert_eq!(cell_rows().await?, cells);
    site.get(&peer, &format!("{root}/gpx")).await.assert_status(403);
    let expected = grant(&site, &mark, &path, &peer).await;
    let revision = site.get(&mark, &format!("{root}/unshared")).await.json()["revision"].clone();
    let before = grant_updates().await?;
    let enabled = site
        .put(
            &mark,
            &path,
            json!({
                "username": peer.username(), "expected": expected, "hide_ends_m": 200,
                "gpx": true, "revision": revision
            }),
        )
        .await;
    enabled.assert_ok();
    assert_eq!(enabled.json()["share"]["id"], expected["id"]);
    assert_eq!(enabled.json()["share"]["gpx"], true);
    assert_eq!(grant_updates().await?, before + 1);
    assert_eq!(cut_rows().await?, cut);
    assert_eq!(cell_rows().await?, cells);
    site.get(&peer, &format!("{root}/gpx")).await.assert_ok();
    let expected = grant(&site, &mark, &path, &peer).await;
    site.send(
        Some(&mark),
        Method::Delete,
        &path,
        Some(json!({ "username": peer.username(), "expected": expected })),
    )
    .await
    .assert_no_content();
    assert_eq!(cut_rows().await?, cut[..1]);
    let surviving = cell_rows().await?;
    assert!(!surviving.is_empty() && surviving.len() < cells.len());
    assert_eq!(surviving, cells[..surviving.len()]);
    assert_eq!(site.get(&peer, &root).await.json()["trip"]["cut"]["start_m"], 100);
    Ok(())
}

/// A session cookie can change between choosing a row and dispatching the request, even before a storage event.
#[laravel::test]
async fn web_friends_requests_can_require_the_rendered_viewer(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let original = site.person("original").await?;
    let current = site.person("current").await?;
    let peer = site.person("peer").await?;
    let id = current.user.id.to_string();
    let walk = format!("/trips/{}", laravel::str::uuid());
    app.put(format!("/account{walk}"))
        .acting_as(&current.user)
        .header("X-Expected-Account", original.user.id.to_string().as_str())
        .json(json!({"started_at_ms": T0}))
        .await
        .assert_status(412)
        .assert_header_contains("x-account-mismatch", "1");
    site.get(&current, &walk).await.assert_status(404);
    site.get(&original, &walk).await.assert_status(404);
    for invalid in [original.user.id.to_string(), format!("0{id}"), "invalid".to_string()] {
        app.post("/account/friends")
            .acting_as(&current.user)
            .header("X-Expected-Account", invalid.as_str())
            .json(json!({"username": peer.username()}))
            .await
            .assert_status(412)
            .assert_header_contains("x-account-mismatch", "1")
            .assert_header_contains("cache-control", "private")
            .assert_header_contains("cache-control", "no-store");
        app.get("/account/blocks")
            .acting_as(&current.user)
            .header("X-Expected-Account", invalid.as_str())
            .await
            .assert_status(412);
    }
    let list = app
        .get("/account/friends")
        .acting_as(&current.user)
        .header("X-Expected-Account", id.as_str())
        .await;
    list.assert_ok();
    assert_eq!(list.json()["friendships"], json!([]));
    Ok(())
}

/// The one deletion notice must never instruct A to erase originals because B's cookie replaced A's: the
/// browser's cookie says whose it is, and that must be the account the page holds data for.
#[laravel::test(app = app_with_database_sessions)]
async fn a_deleted_browser_must_prove_the_expected_owner(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let original = site.person("original").await?;
    // A browser with its session and cookie, and one whose session has run out.
    for cookie_alone in [false, true] {
        let deleted = site.person(if cookie_alone { "idle" } else { "active" }).await?;
        let id = deleted.id();
        let login = app
            .post("/login")
            .form([("email", deleted.user.email.as_str()), ("password", test_password())])
            .await;
        login.assert_redirect_to("/profile");
        if cookie_alone {
            db::query!("DELETE FROM sessions WHERE user_id = {id}").delete().await?;
        }
        deleted.user.erase().await?;
        for header in ["X-Expected-Account", "X-Deletion-Owner"] {
            for (expected, message) in [
                (original.id().to_string(), "api.error.unauthenticated"),
                (format!("0{id}"), "api.error.unauthenticated"),
                (id.to_string(), "api.error.account_deleted"),
            ] {
                let reply = app
                    .get("/account/friends")
                    .with_cookies_from(&login)
                    .header(header, expected.as_str())
                    .await;
                reply.assert_status(401);
                assert_eq!(reply.json()["message"], message);
            }
        }
        let ambiguous = app
            .get("/account/me")
            .with_cookies_from(&login)
            .header("X-Deletion-Owner", id.to_string().as_str())
            .header("X-Expected-Account", original.id().to_string().as_str())
            .await;
        assert_eq!(ambiguous.json()["message"], "api.error.unauthenticated");
        let ordinary = app.get("/account/me").with_cookies_from(&login).await;
        assert_eq!(ordinary.json()["message"], "api.error.account_deleted");
    }
    Ok(())
}
