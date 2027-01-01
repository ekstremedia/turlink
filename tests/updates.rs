//! Only the outermost commit may queue a private update. Authorization belongs to one session.

mod support;

#[path = "support/review_mail.rs"]
#[allow(dead_code)] // The mailer is for the tests of mail.
mod review_mail;

use app::jobs::{FriendsChanged, RouteDecided};
use app::models::{BrowserSignIn, Friendship};
use laravel::testing::prelude::*;
use laravel::{db, queue};
use serde_json::json;
use support::people::*;

fn configured() -> laravel::foundation::ApplicationBuilder {
    app::testing::configure().with_envs([
        ("SESSION_DRIVER", "database"),
        ("BROADCAST_CONNECTION", "reverb"),
        ("REVERB_APP_ID", "test"),
        ("REVERB_APP_KEY", "test"),
        ("REVERB_APP_SECRET", "synthetic"),
        ("REVERB_SERVER_HOST", "127.0.0.1"),
        ("REVERB_HOST", "127.0.0.1"),
        ("REVERB_APP_ALLOWED_ORIGINS", "localhost,127.0.0.1"),
        ("REVERB_APP_ACCEPT_CLIENT_EVENTS_FROM", "none"),
    ])
}

fn local() -> Application {
    configured().create()
}

fn prefixed() -> Application {
    configured().with_envs([("REVERB_SERVER_PATH", "/other")]).create()
}

fn encrypted() -> Application {
    configured()
        .with_envs([("REVERB_SERVER_TLS_CERT", "synthetic.pem")])
        .create()
}

/// Nothing listens on this port, so every publication fails at once.
fn unreachable() -> Application {
    configured()
        .with_envs([("REVERB_PORT", "1"), ("REVERB_SERVER_PORT", "1")])
        .create()
}

#[laravel::test(app = prefixed)]
async fn the_gateway_cannot_forward_a_path_prefix(app: Application) -> laravel::Result<()> {
    app.get("/updates").await.assert_status(404);
    let site = Site::on(&app, Mount::Account);
    let a = site.person("anna").await?;
    let b = site.person("bjorn").await?;
    Friendship::ask(&a.user, b.username()).await?;
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox").scalar::<i64>().await?,
        Some(0)
    );
    Ok(())
}

#[laravel::test(app = encrypted)]
async fn the_gateway_never_downgrades_tls(app: Application) {
    app.get("/updates").await.assert_status(404);
}

#[laravel::test(app = local)]
async fn only_a_committed_new_request_queues_the_recipient(app: Application) -> laravel::Result<()> {
    let queue = queue::fake();
    let site = Site::on(&app, Mount::Account);
    let sender = site.person("sender").await?;
    let peer = site.person("peer").await?;
    for rollback in [true, false] {
        let result: laravel::Result<()> = db::transaction(async |_| {
            Friendship::ask(&sender.user, peer.username()).await?;
            queue.assert_nothing_pushed();
            laravel::abort_if(rollback, 409)?;
            Ok(())
        })
        .await;
        assert_eq!(result.is_err(), rollback);
        if rollback {
            queue.assert_nothing_pushed();
            assert!(Friendship::of(peer.id()).await?.is_empty());
        }
    }
    Friendship::ask(&sender.user, peer.username()).await?;
    queue.assert_pushed_times::<FriendsChanged>(1);
    queue.assert_pushed_where::<FriendsChanged>(|job| job.recipient == peer.id() as i64 && job.queue() == "updates");
    Ok(())
}

#[laravel::test(app = local)]
async fn an_authorization_is_private_to_one_session_even_for_the_same_account(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let user = site.person("user").await?;
    let login = || {
        app.post("/login")
            .form([("email", user.user.email.as_str()), ("password", test_password())])
    };
    let first = login().await;
    let other = login().await;
    app.get("/account/updates").await.assert_status(401);
    let answer = app.get("/account/updates").with_cookies_from(&first).await;
    answer.assert_ok().assert_header_contains("cache-control", "no-store");
    let channel = &answer.json()["channel"];
    let data = json!({"socket_id": "123.456", "channel_name": channel});
    app.post("/account/updates/auth")
        .with_cookies_from(&first)
        .json(data.clone())
        .await
        .assert_ok()
        .assert_header_contains("cache-control", "no-store");
    let denial = app
        .post("/account/updates/auth")
        .with_cookies_from(&other)
        .json(data.clone())
        .await;
    denial
        .assert_status(403)
        .assert_header_missing("x-csrf-error")
        .assert_header_contains("cache-control", "no-store");
    denial
        .assert_header_contains("content-type", "application/json")
        .assert_header_contains("cache-control", "private")
        .assert_header_missing("x-update-scope");
    assert_eq!(denial.json(), json!({"message":"Forbidden"}));
    let first_read = app.get("/account/me").with_cookies_from(&first).await;
    let other_read = app.get("/account/me").with_cookies_from(&other).await;
    let hint = first_read.header("x-update-scope").expect("a private scope hint");
    assert_eq!(hint.len(), 24);
    assert!(channel.as_str().unwrap().ends_with(hint));
    assert_ne!(Some(hint), other_read.header("x-update-scope"));
    app.post("/account/friends")
        .with_cookies_from(&first)
        .json(json!({"username":"nobody_synthetic"}))
        .await
        .assert_status(422)
        .assert_header_contains("cache-control", "no-store")
        .assert_header("x-update-scope", hint);
    app.post("/account/updates/auth")
        .json(data.clone())
        .await
        .assert_status(401);
    app.post("/broadcasting/auth")
        .with_cookies_from(&first)
        .json(data.clone())
        .await
        .assert_status(404);
    // Ending the other browser takes its channel away and leaves this one's.
    let others = BrowserSignIn::query()
        .order_by(BrowserSignIn::id.desc())
        .first()
        .await?
        .expect("its sign-in")
        .id;
    app.delete(format!("/profile/sign-ins/browser-{others}"))
        .with_cookies_from(&first)
        .await
        .assert_redirect_to("/profil");
    app.post("/account/updates/auth")
        .with_cookies_from(&other)
        .json(data.clone())
        .await
        .assert_status(401);
    app.get("/account/updates")
        .with_cookies_from(&other)
        .await
        .assert_status(401);
    app.post("/account/updates/auth")
        .with_cookies_from(&first)
        .json(data)
        .await
        .assert_ok();
    Ok(())
}

#[laravel::test]
async fn disabled_broadcasting_needs_no_worker_or_socket(app: Application) -> laravel::Result<()> {
    let queue = queue::fake();
    let site = Site::on(&app, Mount::Account);
    let sender = site.person("sender").await?;
    let peer = site.person("peer").await?;
    Friendship::ask(&sender.user, peer.username()).await?;
    queue.assert_nothing_pushed();
    app.get("/account/updates")
        .acting_as(&peer.user)
        .await
        .assert_status(204);
    app.get("/updates").await.assert_status(404);
    app.get("/account/me")
        .acting_as(&peer.user)
        .await
        .assert_header_missing("x-update-scope");
    Ok(())
}

fn missing_queue() -> Application {
    configured()
        .with_envs([("QUEUE_CONNECTION", "database"), ("DB_QUEUE_TABLE", "unavailable_jobs")])
        .create()
}

#[laravel::test(app = missing_queue)]
async fn a_queue_failure_is_reported_without_failing_a_committed_request(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let sender = site.person("sender").await?;
    let peer = site.person("peer").await?;
    assert!(app::config::updates::broker().is_some());
    site.post(&sender, "/friends", json!({"username": peer.username()}))
        .await
        .assert_status(201)
        .assert_reported::<db::DatabaseError>();
    assert_eq!(Friendship::of(peer.id()).await?.len(), 1);
    Ok(())
}

#[laravel::test(app = local)]
async fn a_deleted_owner_with_a_leftover_session_gets_no_publication(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let peer = site.person("peer").await?;
    let recipient = peer.id() as i64;
    app.post("/login")
        .form([("email", peer.user.email.as_str()), ("password", test_password())])
        .await
        .assert_redirect();
    let fake = laravel::broadcast::fake();
    db::query!("INSERT INTO update_outbox(recipients) VALUES (ARRAY[{recipient}::bigint])")
        .insert()
        .await?;
    FriendsChanged { recipient }.handle().await?;
    assert_eq!(fake.broadcast_named("changed").len(), 1);
    db::query!("DELETE FROM users WHERE id = {recipient}").delete().await?;
    assert_eq!(
        db::query!("SELECT count(*) FROM sessions WHERE user_id = {recipient}")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    db::query!("INSERT INTO update_outbox(recipients) VALUES (ARRAY[{recipient}::bigint])")
        .insert()
        .await?;
    FriendsChanged { recipient }.handle().await?;
    assert_eq!(fake.broadcast_named("changed").len(), 1);
    Ok(())
}

/// A channel already open hears nothing once its account is banned, though its session row is still there.
#[laravel::test(app = local)]
async fn a_banned_account_gets_no_publication(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let peer = site.person("peer").await?;
    let recipient = peer.id() as i64;
    app.post("/login")
        .form([("email", peer.user.email.as_str()), ("password", test_password())])
        .await
        .assert_redirect();
    let fake = laravel::broadcast::fake();
    for (banned, heard) in [(true, 0), (false, 1)] {
        db::query!("UPDATE users SET banned_at = CASE WHEN {banned} THEN now() END WHERE id = {recipient}")
            .update()
            .await?;
        db::query!("INSERT INTO update_outbox(recipients) VALUES (ARRAY[{recipient}::bigint])")
            .insert()
            .await?;
        FriendsChanged { recipient }.handle().await?;
        assert_eq!(fake.broadcast_named("changed").len(), heard, "banned: {banned}");
    }
    Ok(())
}

#[laravel::test(app = local)]
async fn the_relay_reclaims_abandoned_hints_and_only_wakes_the_blocker_without_a_pair(
    app: Application,
) -> laravel::Result<()> {
    let _queue = queue::fake();
    let site = Site::on(&app, Mount::Account);
    let a = site.person("alice").await?;
    let b = site.person("bert").await?;
    let c = site.person("carl").await?;
    for person in [&a, &b, &c] {
        app.post("/login")
            .form([("email", person.user.email.as_str()), ("password", test_password())])
            .await
            .assert_redirect();
    }
    let fake = laravel::broadcast::fake();
    site.post(&a, "/blocks", json!({"username":b.username()}))
        .await
        .assert_status(201);
    let owner = a.id();
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox WHERE recipients=ARRAY[{owner}::bigint]")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    app.tick("social-updates").await?;
    assert_eq!(fake.broadcast_named("changed").len(), 1);
    site.befriend(&a, &c).await;
    db::query!("UPDATE update_outbox SET lease=gen_random_uuid(), due=now()-interval '1 minute', attempts=6")
        .update()
        .await?;
    app.tick("social-updates").await?;
    app.tick("social-updates").await?;
    assert_eq!(fake.broadcast_named("changed").len(), 3);
    let id = c.id();
    db::query!("DELETE FROM users WHERE id={id}").delete().await?;
    app.tick("social-updates").await?;
    assert_eq!(fake.broadcast_named("changed").len(), 4);
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox").scalar::<i64>().await?,
        Some(0)
    );
    Ok(())
}

#[laravel::test(app = local)]
async fn a_busy_relay_checks_its_lease_and_resumes_bounded_session_pages(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let viewer = site.person("viewer").await?;
    let recipient = viewer.id() as i64;
    let fake = laravel::broadcast::fake();
    db::query!(
        "INSERT INTO sessions(id,user_id,payload,last_activity)
                SELECT 'fixture'||i,{recipient},'',now() FROM generate_series(1,130) i"
    )
    .insert()
    .await?;
    db::query!("INSERT INTO update_outbox(recipients) VALUES (ARRAY[{recipient}::bigint])")
        .insert()
        .await?;
    for count in [128, 130, 130] {
        FriendsChanged { recipient }.handle().await?;
        assert_eq!(fake.broadcast_named("changed").len(), count);
    }
    Ok(())
}

/// A hint that a grant ran out is only true until the grant is renewed. The retry of a failed one has to know that too.
#[laravel::test(app = unreachable)]
async fn the_retry_of_an_expiry_hint_goes_with_the_grant_that_is_renewed(app: Application) -> laravel::Result<()> {
    let _queue = queue::fake();
    db::query!("SET CONSTRAINTS grant_change IMMEDIATE").statement().await?;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let viewer = site.person("viewer").await?;
    let recipient = viewer.id() as i64;
    let pair = site.befriend(&owner, &viewer).await;
    db::query!("INSERT INTO sessions(id,user_id,payload,last_activity) VALUES ('fixture',{recipient},'',now())")
        .insert()
        .await?;
    let share = json!({"kind":"friend","friends":[pair],"hide_ends_m":0});
    // What the retries of the viewer's session are kept for: the grant that ran out, or nothing in particular.
    let kept = async || {
        db::query!(
            "SELECT COALESCE(expiry::text,'any') FROM update_outbox
              WHERE retry_session IS NOT NULL AND recipients=ARRAY[{recipient}::bigint] ORDER BY 1"
        )
        .select_as::<String>()
        .await
    };
    let due = async || {
        db::query!("UPDATE update_outbox SET due=clock_timestamp()-interval '1 second'")
            .update()
            .await
    };

    for (renewed, also) in [(true, false), (false, false), (true, true)] {
        let path = format!("/trips/{}/shares", site.ended_walk(&owner, 3).await);
        site.post(&owner, &path, share.clone()).await.assert_status(201);
        db::query!("UPDATE trip_shares SET expires_at=statement_timestamp()-interval '1 second'")
            .update()
            .await?;
        // A deadline in the past counts as announced already.
        db::query!("UPDATE trip_shares SET expiry_pending=true")
            .update()
            .await?;
        let grant = db::query!("SELECT id::text FROM trip_shares WHERE friendship_id={pair}")
            .scalar::<String>()
            .await?
            .expect("the grant");
        db::query!("DELETE FROM update_outbox").delete().await?;
        // One tick finds the grant that ran out, the next cannot reach the broker.
        app.tick("social-updates").await?;
        due().await?;
        // Two hints about the same thing leave one retry.
        db::query!("INSERT INTO update_outbox(recipients,expiry) SELECT recipients,expiry FROM update_outbox")
            .insert()
            .await?;
        if also {
            db::query!(
                "INSERT INTO update_outbox(recipients) SELECT ARRAY[{recipient}::bigint] FROM generate_series(1,2)"
            )
            .insert()
            .await?;
        }
        app.tick("social-updates").await?;
        // A hint that is due anyway covers the other.
        assert_eq!(kept().await?, [if also { "any" } else { grant.as_str() }]);
        // The retry fails as well, and is still about the same thing.
        due().await?;
        app.tick("social-updates").await?;
        assert_eq!(kept().await?, [if also { "any" } else { grant.as_str() }]);

        if renewed {
            site.post(&owner, &path, share.clone()).await.assert_status(201);
        }
        db::query!("DELETE FROM update_outbox WHERE retry_session IS NULL")
            .delete()
            .await?;
        due().await?;
        let fake = laravel::broadcast::fake();
        app.tick("social-updates").await?;
        let expected = usize::from(!renewed || also);
        assert_eq!(fake.broadcast_named("changed").len(), expected, "{renewed} {also}");
        app.assert_database_count("update_outbox", 0).await;
        drop(fake);
        db::query!("DELETE FROM trip_shares WHERE friendship_id={pair}")
            .delete()
            .await?;
    }
    Ok(())
}

/// Missed timeouts do not require a fresh GPS point. Only previously authorized viewers get the hint.
#[laravel::test(app = local)]
async fn live_expiry_is_claimed_once_and_never_announced_to_a_pending_peer(app: Application) -> laravel::Result<()> {
    let _queue = queue::fake();
    let site = Site::on(&app, Mount::Account);
    let walker = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let waiting = site.person("waiting").await?;
    let late = site.person("late").await?;
    let owner = walker.id();
    let viewer = peer.id();
    site.befriend(&walker, &peer).await;
    site.post(&walker, "/friends", json!({"username":waiting.username()}))
        .await
        .assert_status(201);
    let uuid = laravel::str::uuid();
    site.put(
        &walker,
        &format!("/trips/{uuid}"),
        json!({"started_at_ms":T0,"live_secret":laravel::str::random(43)}),
    )
    .await
    .assert_status(201);
    db::query!("UPDATE friendships SET accepted_at=statement_timestamp()-interval '1 hour' WHERE state='accepted'")
        .update()
        .await?;
    db::query!(
        "UPDATE live_sources SET grant_until=statement_timestamp()+interval '1 hour',
                source_until=statement_timestamp()-interval '1 second',expiry_pending=true,
                verified_next_seq=0,projection_version=1,epoch=1"
    )
    .update()
    .await?;
    db::query!("INSERT INTO live_grants(trip_id,friendship_id,viewer_id,epoch)
        SELECT t.id,f.id,f.addressee_id,1 FROM trips t JOIN friendships f ON f.requester_id=t.user_id WHERE t.uuid={uuid}").insert().await?;
    // A real acceptance after expiry, but before the worker runs, cannot receive the previous hint.
    let ask = site
        .post(&walker, "/friends", json!({"username": late.username()}))
        .await
        .json();
    let pair = ask["friendship"]["id"].as_i64().unwrap();
    let addressee = late.id();
    db::query!(
        "INSERT INTO live_grants(trip_id,friendship_id,viewer_id,epoch)
        SELECT trip_id,{pair},{addressee},epoch FROM live_sources"
    )
    .insert()
    .await?;
    site.post(&late, &format!("/friends/{pair}/accept"), json!({}))
        .await
        .assert_ok();
    db::query!("DELETE FROM update_outbox").delete().await?;
    app.tick("social-updates").await?;
    assert_eq!(
        db::query!(
            "SELECT count(*) FROM update_outbox WHERE cardinality(recipients)=2
        AND {owner}=ANY(recipients) AND {viewer}=ANY(recipients)"
        )
        .scalar::<i64>()
        .await?,
        Some(1)
    );
    app.assert_database_count("update_outbox", 1).await;
    app.tick("social-updates").await?;
    app.assert_database_count("update_outbox", 0).await;
    Ok(())
}

#[laravel::test(app = local)]
async fn live_updates_are_coalesced_after_commit_and_cannot_outlive_a_stop(app: Application) -> laravel::Result<()> {
    let _queue = queue::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let peer = site.person("peer").await?;
    let pair = site.befriend(&owner, &peer).await;
    let uuid = laravel::str::uuid();
    let path = format!("/trips/{uuid}");
    let live = format!("{path}/live");
    let secret = laravel::str::random(43);
    let inserted = site
        .put(
            &owner,
            &format!("{path}?revision=1"),
            json!({"started_at_ms":T0,"live_secret":secret}),
        )
        .await
        .json();
    let state = site.get(&owner, &live).await.json();
    let mut revision = inserted["revision"].clone();
    let grant = site
        .put(
            &owner,
            &live,
            json!({"friends":[pair],"mode":"selected","live_secret":secret,"epoch":0,
        "version":state["version"],"generation":inserted["generation"],"revision":revision,
        "next_seq":0,"share_from_start":true}),
        )
        .await;
    grant.assert_ok();
    db::query!("DELETE FROM update_outbox").delete().await?;
    for i in 0..3 {
        let batch = site
            .post(
                &owner,
                &format!("{path}/points"),
                json!({"points":walk(i,1),"live_secret":secret,
              "live_revision":revision,"live_epoch":1}),
            )
            .await;
        batch.assert_ok();
        revision = batch.json()["revision"].clone();
    }
    app.assert_database_count("update_outbox", 0).await;
    app.tick("social-updates").await?;
    let viewer = peer.id();
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox WHERE {viewer}=ANY(recipients)")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    app.tick("social-updates").await?;
    app.assert_database_count("update_outbox", 0).await;
    site.post(&owner, &format!("{path}/points"), json!({"points":walk(3,1)}))
        .await
        .assert_ok();
    site.send(
        Some(&owner),
        Method::Delete,
        &live,
        Some(json!({"epoch":1,"generation":inserted["generation"]})),
    )
    .await
    .assert_status(204);
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox WHERE {viewer}=ANY(recipients)")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    db::query!("DELETE FROM update_outbox").delete().await?;
    app.tick("social-updates").await?;
    app.assert_database_count("update_outbox", 0).await;
    site.get(&peer, &format!("/live/{uuid}")).await.assert_status(404);
    Ok(())
}

#[laravel::test(app=local)]
async fn live_suspension_then_finish_still_invalidates_only_the_previous_viewer(
    app: Application,
) -> laravel::Result<()> {
    let _queue = queue::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let viewer = site.person("viewer").await?;
    let pending = site.person("pending").await?;
    site.befriend(&owner, &viewer).await;
    site.post(&owner, "/friends", json!({"username":pending.username()}))
        .await
        .assert_status(201);
    let uuid = laravel::str::uuid();
    let path = format!("/trips/{uuid}");
    site.put(
        &owner,
        &format!("{path}?revision=1"),
        json!({"started_at_ms":T0,"live_secret":laravel::str::random(43)}),
    )
    .await
    .assert_status(201);
    db::query!("UPDATE live_sources SET epoch=1,consent_epoch=1,verified_next_seq=0,eligible=int4multirange(int4range(0,NULL)),
        eligible_tail=int4multirange(int4range(0,NULL)),expiry_pending=true,source_until=statement_timestamp()+interval '1 minute',
        grant_until=statement_timestamp()+interval '1 hour'").update().await?;
    db::query!("INSERT INTO live_grants(trip_id,friendship_id,viewer_id,epoch)
        SELECT t.id,f.id,f.addressee_id,1 FROM trips t JOIN friendships f ON f.requester_id=t.user_id WHERE t.uuid={uuid}").insert().await?;
    db::query!("DELETE FROM update_outbox").delete().await?;
    site.post(&owner, &format!("{path}/points"), json!({"points":walk(0,1)}))
        .await
        .assert_ok();
    app.assert_database_count("update_outbox", 0).await;
    site.patch(&owner, &path, json!({"ended_at_ms":t_of(2)}))
        .await
        .assert_ok();
    let id = viewer.id();
    let waiting = pending.id();
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox WHERE {id}=ANY(recipients)")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    assert_eq!(
        db::query!("SELECT count(*) FROM update_outbox WHERE {waiting}=ANY(recipients)")
            .scalar::<i64>()
            .await?,
        Some(0)
    );
    Ok(())
}

/// Only public submissions wake the review queue. An uploader receives no reviewer hints.
#[laravel::test(app = local)]
async fn direct_photo_changes_wake_only_reviewers(app: Application) -> laravel::Result<()> {
    let reviewer = support::accounts::administrator("reviewer").await?.id as i64;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?.id();
    let photo = db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,image,thumbnail,review)
        VALUES ({owner},'route',gen_random_uuid(),'route:fixture',''::bytea,''::bytea,'pending')
        RETURNING id::text"
    )
    .scalar::<String>()
    .await?
    .unwrap();
    db::query!("UPDATE route_photos SET review='accepted' WHERE id={photo}::uuid")
        .statement()
        .await?;
    // New words bring a published photo back to the queue.
    db::query!("UPDATE route_photos SET description='En bro',review='pending' WHERE id={photo}::uuid")
        .statement()
        .await?;
    db::query!("DELETE FROM route_photos WHERE id={photo}::uuid")
        .statement()
        .await?;
    let counts =
        db::query!("SELECT count(*),count(*) FILTER(WHERE recipients=ARRAY[{reviewer}::bigint]) FROM update_outbox")
            .select_one_as::<(i64, i64)>()
            .await?;
    assert_eq!(counts, Some((4, 4)));
    Ok(())
}

/// Everybody with the route open hears of a decision on the route's own channel, and learns nothing else from it.
#[laravel::test(app = local)]
async fn a_decision_tells_the_open_route_and_the_sender(app: Application) -> laravel::Result<()> {
    let queue = queue::fake();
    let _mail = laravel::mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let user = owner.id() as i64;
    let session = support::accounts::door(&app, &support::accounts::administrator("reviewer").await?).await;
    let decide = async |path: &str, body: serde_json::Value| {
        app.post(format!("/admin/reviews/{path}"))
            .with_cookies_from(&session)
            .json(body)
            .await
    };
    let woken = async || {
        db::query!("SELECT count(*) FROM update_outbox WHERE recipients=ARRAY[{user}::bigint]")
            .scalar::<i64>()
            .await
    };
    let (route, version) = review_mail::submit(&site, &owner, "River").await?;
    db::query!("DELETE FROM update_outbox").delete().await?;
    // A refused decision commits nothing, and so tells nobody.
    decide(
        "routes",
        json!({"ids":[version, version + 1],"action":"approve_selected"}),
    )
    .await
    .assert_status(409);
    queue.assert_not_pushed::<RouteDecided>();
    assert_eq!(woken().await?, Some(0));
    decide("routes", json!({"ids":[version],"action":"approve_selected"}))
        .await
        .assert_ok();
    let told = |times| {
        queue.assert_pushed_times::<RouteDecided>(times);
        queue.assert_pushed_where::<RouteDecided>(|job| job.route.to_string() == route && job.queue() == "updates");
    };
    told(1);
    assert_eq!(woken().await?, Some(1));

    let mut photos = Vec::new();
    for _ in 0..2 {
        photos.push(
            db::query!(
                "INSERT INTO route_photos(owner_id,kind,target,subject,edition,image,thumbnail,lon,lat,method,review)
                 VALUES ({user},'route','community',{route}::uuid,{version},'a'::bytea,'b'::bytea,10.0,60.0,'manual','pending')
                 RETURNING id::text"
            )
            .scalar::<String>()
            .await?
            .unwrap(),
        );
    }
    // Two photos of one route are one hint.
    decide("routes", json!({"ids":[],"photos":photos,"action":"approve_selected"}))
        .await
        .assert_ok();
    told(2);

    let fake = laravel::broadcast::fake();
    RouteDecided {
        route: route.parse().unwrap(),
    }
    .handle()
    .await?;
    assert_eq!(fake.broadcast_named("changed").len(), 1);
    Ok(())
}

/// The channel of a route is for every account, and for no guest.
#[laravel::test(app = local)]
async fn any_account_may_listen_to_a_route_and_a_guest_may_not(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let person = site.person("walker").await?;
    let route = laravel::str::uuid();
    let ask = |channel: String| {
        app.post("/account/updates/auth")
            .json(json!({"socket_id":"123.456","channel_name":channel}))
    };
    ask(format!("private-routes.{route}")).await.assert_status(401);
    let answer = ask(format!("private-routes.{route}")).acting_as(&person.user).await;
    answer.assert_ok().assert_header_contains("cache-control", "no-store");
    assert!(answer.json()["auth"].is_string());
    ask("private-routes.everything".into())
        .acting_as(&person.user)
        .await
        .assert_status(403);
    Ok(())
}
