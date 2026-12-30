//! A live share when two requests run at the same time (`docs/app-api.md`, "What ends a live
//! share"): the app confirms, renews or uploads while the sign-in, the friendship or the account ends.
//!
//! A test's own connection is one transaction that is never committed, so two requests there never hold two
//! database transactions at once. This one serves them from a second application, on connections that commit to the
//! same throwaway database, and removes what it made. Every person, token and position is made up.

mod support;
#[path = "../database/migrations/2026_12_25_100000_end_live_walks_with_their_sign_in.rs"]
mod walk_sign_in;

use app::models::{ApiToken, User};
use laravel::config::database::Source;
use laravel::db;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use std::future::poll_fn;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::pin::pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::Poll;
use std::time::Duration;
use support::people::*;

/// The application on connections that commit, pointed at this test's own copy of the database.
async fn committing() -> laravel::Result<Application> {
    let database = db::query!("SELECT current_database()::text")
        .select_one_as::<String>()
        .await?
        .expect("a database has a name");
    let Source::Url(configured) = db::manager().configuration("postgres")?.source else {
        panic!("the tests' database is named by a URL");
    };
    let (base, options) = configured.split_at(configured.find('?').unwrap_or(configured.len()));
    let (server, _) = base.rsplit_once('/').expect("the URL names a database");
    let url = format!("{server}/{database}{options}");

    Ok(app::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", "testing"),
            ("APP_DEBUG", "false"),
            ("BCRYPT_ROUNDS", "4"),
            ("BROADCAST_CONNECTION", "discard"),
            ("CACHE_STORE", "memory"),
            ("FEATURE_STORE", "memory"),
            ("INERTIA_SSR", "false"),
            ("MAIL_MAILER", "log"),
            ("OTEL_SDK_DISABLED", "true"),
            ("QUEUE_CONNECTION", "sync"),
            ("SESSION_DRIVER", "memory"),
            ("WORKFLOW_STORE", "memory"),
        ])
        .with_config(move |config, _| {
            let connection = config.database.connections.get_mut("postgres").expect("configured");
            connection.source = Source::Url(url);
        })
        .create())
}

/// What ends while the app is at work.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Ending {
    Logout,
    OtherSignInsEnded,
    Unfriended,
    Stopped,
    AccountDeleted,
}

/// What the app is doing.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Writing {
    Confirm,
    Renew,
    Upload,
}

/// Which of the two takes its locks first. `Either` leaves it to the scheduler.
#[derive(Clone, Copy, Debug, PartialEq)]
enum First {
    Write,
    Ending,
    Either,
}

/// One walk that is shared, and both sides' tokens.
struct Shared {
    owner: Person,
    friend: Person,
    pair: u64,
    uuid: String,
    /// The proof of the latest owner state, with the friends and ranges a confirmation takes.
    proof: Value,
    state: Value,
    secret: String,
    revision: Value,
    /// Another sign-in of the walker's account: the one that writes during the race, and the one that ends.
    second: String,
}

/// Each round from its own address: the sign-ins are counted per address.
fn address(round: usize) -> [u8; 4] {
    [203, 0, 113, u8::try_from(round).expect("few rounds")]
}

/// Another sign-in of the account, as a second phone makes one.
async fn sign_in(app: &Application, who: &Person, round: usize) -> String {
    let login = app
        .post("/api/auth/login")
        .with_ip(address(round))
        .header("accept", "application/json")
        .json(json!({ "email": who.user.email, "password": test_password() }))
        .await;
    login.assert_status(200);
    login.json()["token"].as_str().expect("a token").to_owned()
}

/// A walk that is being recorded, three points long, that may be shared.
struct Recorded {
    uuid: String,
    secret: String,
    generation: Value,
    revision: Value,
}

async fn record(app: &Application, owner: &Person) -> Recorded {
    let site = Site::on(app, Mount::Api);
    let uuid = laravel::str::uuid().to_string();
    let secret = laravel::str::random(43);
    let started = site
        .put(
            owner,
            &format!("/trips/{uuid}?revision=1"),
            json!({ "started_at_ms": T0, "live_secret": secret }),
        )
        .await
        .json();
    let sent = site
        .post(
            owner,
            &format!("/trips/{uuid}/points"),
            json!({ "points": walk(0, 3), "live_secret": secret, "live_revision": started["revision"] }),
        )
        .await
        .json();

    Recorded {
        uuid,
        secret,
        generation: started["generation"].clone(),
        revision: sent["revision"].clone(),
    }
}

/// Share the walk with these friendships from the sign-in `token`, or from the account's own when there is none.
/// The proof of the owner state it left, and that state.
async fn confirm(
    app: &Application,
    owner: &Person,
    it: &Recorded,
    friends: &[u64],
    token: Option<&str>,
) -> (Value, Value) {
    let site = Site::on(app, Mount::Api);
    let path = format!("/trips/{}/live", it.uuid);
    let state = site.get(owner, &path).await.json();
    let mut proof = json!({
        "live_secret": it.secret, "generation": it.generation, "revision": it.revision, "next_seq": 3,
        "epoch": state["epoch"], "version": state["version"], "share_from_start": true,
        "friends": friends, "mode": "selected", "eligible": "0-2",
    });
    let confirmed = match token {
        Some(token) => app.put(format!("/api{path}")).token(token).json(proof.clone()).await,
        None => site.put(owner, &path, proof.clone()).await,
    };
    confirmed.assert_status(200);
    let state = confirmed.json();
    proof["epoch"] = state["epoch"].clone();
    proof["version"] = state["version"].clone();
    proof["pulse"] = state["pulse"].clone();

    (proof, state)
}

/// A walk already shared, confirmed by the writing sign-in (`by_writer`) or by the other one. The friend's account
/// is the older one, so that what takes the accounts in order comes to it first.
async fn shared(app: &Application, round: usize, by_writer: bool) -> laravel::Result<Shared> {
    let site = Site::on(app, Mount::Api);
    let friend = site.person(&format!("racef{round}")).await?;
    let owner = site.person(&format!("racew{round}")).await?;
    let pair = site.befriend(&owner, &friend).await;
    let second = sign_in(app, &owner, round).await;
    let recorded = record(app, &owner).await;
    let token = by_writer.then_some(second.as_str());
    let (proof, state) = confirm(app, &owner, &recorded, &[pair], token).await;

    Ok(Shared {
        owner,
        friend,
        pair,
        uuid: recorded.uuid,
        proof,
        state,
        secret: recorded.secret,
        revision: recorded.revision,
        second,
    })
}

async fn write(app: &Application, it: &Shared, what: Writing) -> u16 {
    let trip = format!("/api/trips/{}", it.uuid);
    let request = match what {
        Writing::Confirm => app.put(format!("{trip}/live")).json(it.proof.clone()),
        Writing::Renew => app.post(format!("{trip}/live/lease")).json(it.proof.clone()),
        Writing::Upload => app.post(format!("{trip}/points")).json(json!({
            "points": walk(3, 3), "live_secret": it.secret, "live_revision": it.revision,
            "live_epoch": it.state["consent_epoch"],
        })),
    };
    request
        .header("accept", "application/json")
        .token(&it.second)
        .await
        .status()
        .as_u16()
}

async fn end(app: &Application, it: &Shared, how: Ending) -> u16 {
    let site = Site::on(app, Mount::Api);
    let answer = match how {
        Ending::Logout => app.delete("/api/auth/token").token(&it.second).await,
        Ending::OtherSignInsEnded => site.delete(&it.owner, "/sign-ins").await,
        Ending::Unfriended => site.delete(&it.friend, &format!("/friends/{}", it.pair)).await,
        Ending::Stopped => {
            let body = json!({ "generation": it.state["generation"], "epoch": it.state["epoch"] });
            site.send(
                Some(&it.owner),
                Method::Delete,
                &format!("/trips/{}/live", it.uuid),
                Some(body),
            )
            .await
        }
        Ending::AccountDeleted => {
            let body = json!({ "password": test_password() });
            site.send(Some(&it.owner), Method::Delete, "/me", Some(body)).await
        }
    };
    answer.status().as_u16()
}

/// How many backends of this database wait for a lock.
async fn blocked(monitor: &db::Connection) -> i64 {
    monitor
        .query(
            "SELECT count(*) FROM pg_stat_activity
              WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0",
        )
        .scalar::<i64>()
        .await
        .expect("the activity")
        .unwrap_or(0)
}

/// Until `count` backends of this database wait for a lock, at most ten seconds. Whether they did.
async fn until_blocked(monitor: &db::Connection, count: i64) -> bool {
    for _ in 0..500 {
        if blocked(monitor).await >= count {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

/// The lock that holds a walk's own row.
fn walk_row(uuid: &str) -> String {
    format!("SELECT id FROM trips WHERE uuid = '{uuid}' FOR UPDATE")
}

/// Run the two at once while another connection holds what `hold` locks: the first waits for a lock, then the second
/// starts, and the lock is let go when the second waits too or is done. So the order is the one named and not the
/// scheduler's. Also whether both waited.
async fn in_order<A, B>(
    app: &Application,
    hold: String,
    first: impl Future<Output = A>,
    second: impl Future<Output = B>,
) -> laravel::Result<(A, B, bool)> {
    let apart = app.scope(async || db::default_connection()).await?;
    let mut holder = apart.begin().await?;
    holder.query(db::AssertSqlSafe(hold)).statement().await?;
    let done = AtomicBool::new(false);
    let second = async {
        assert!(until_blocked(&apart, 1).await, "the first never waited");
        let out = second.await;
        done.store(true, Ordering::Relaxed);
        out
    };
    let release = async {
        let mut both = false;
        for _ in 0..500 {
            both = blocked(&apart).await >= 2;
            if both || done.load(Ordering::Relaxed) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        holder.commit().await.map(|()| both)
    };
    let (first, second, both) = tokio::join!(first, second, release);

    Ok((first, second, both?))
}

async fn race(app: &Application, it: &Shared, what: Writing, how: Ending, first: First) -> laravel::Result<(u16, u16)> {
    let hold = walk_row(&it.uuid);
    Ok(match first {
        First::Either => tokio::join!(write(app, it, what), end(app, it, how)),
        First::Write => {
            let (written, ended, both) = in_order(app, hold, write(app, it, what), end(app, it, how)).await?;
            assert!(both, "{what:?} and {how:?}: they never both waited");
            (written, ended)
        }
        First::Ending => {
            let (ended, written, both) = in_order(app, hold, end(app, it, how), write(app, it, what)).await?;
            assert!(both, "{what:?} and {how:?}: they never both waited");
            (written, ended)
        }
    })
}

/// The panel signed in and its door open, for a new administrator.
async fn door(app: &Application, round: usize) -> laravel::Result<TestResponse> {
    let admin = Site::on(app, Mount::Api).person(&format!("raceadm{round}")).await?;
    let id = admin.id();
    db::query!("UPDATE users SET is_admin=true WHERE id={id}")
        .update()
        .await?;
    let session = app
        .post("/login")
        .with_ip(address(round))
        .form([("email", admin.user.email.as_str()), ("password", test_password())])
        .await;
    session.assert_redirect_to("/profil");
    let opened = app
        .post("/admin/confirm")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await;
    opened.assert_redirect_to("/admin");

    Ok(opened)
}

/// The panel's delete of the selected accounts, and that they are gone.
async fn delete_selected(app: &Application, door: &TestResponse, ids: [u64; 2]) -> laravel::Result<()> {
    let status = app
        .delete("/admin/users")
        .with_cookies_from(door)
        .from("/admin/brukere")
        .json(json!({ "ids": ids, "count": "2" }))
        .await
        .status()
        .as_u16();
    if status >= 400 {
        return Err(std::io::Error::other(format!("the panel answered {status}")).into());
    }
    for id in ids {
        assert!(User::find(id).await?.is_none(), "the account is still there");
    }
    Ok(())
}

/// The app's logout of this sign-in: `204`, or `401` when the account went first.
async fn log_out(app: &Application, token: &str) -> laravel::Result<()> {
    let answer = app
        .delete("/api/auth/token")
        .header("accept", "application/json")
        .token(token)
        .await;
    match answer.status().as_u16() {
        204 | 401 => Ok(()),
        status => Err(std::io::Error::other(format!("the logout answered {status}")).into()),
    }
}

/// Makes the sign-in one nobody has used for `days`.
async fn unused(token: &str, days: i64) -> laravel::Result<()> {
    let hash = ApiToken::hash(token);
    db::query!(
        "UPDATE api_tokens SET created_at=now()-make_interval(days => {days}::int),
                last_used_at=now()-make_interval(days => {days}::int) WHERE token_hash={hash}"
    )
    .update()
    .await?;
    Ok(())
}

/// What the app does with the sign-in that keeps a walk shared, while the panel deletes that account and a friend's.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Meanwhile {
    Logout,
    Pruned,
    Renewal,
}

/// The selection takes the older account first, the walker's friend, and then the walker: neither a sign-in that
/// ends nor a renewal meets it going the other way.
async fn selections(app: &Application) -> laravel::Result<()> {
    let mut round = 130;
    for meanwhile in [Meanwhile::Logout, Meanwhile::Pruned, Meanwhile::Renewal] {
        for deleting_first in [true, false] {
            round += 1;
            let case = format!("{meanwhile:?}, deleting first: {deleting_first}");
            app.scope(async || {
                let it = shared(app, round, true).await?;
                if meanwhile == Meanwhile::Pruned {
                    unused(&it.second, 401).await?;
                }
                let door = door(app, round).await?;
                let delete = delete_selected(app, &door, [it.friend.id(), it.owner.id()]);
                let other = async {
                    match meanwhile {
                        Meanwhile::Logout => log_out(app, &it.second).await,
                        Meanwhile::Pruned => ApiToken::prune_unused().await,
                        Meanwhile::Renewal => match write(app, &it, Writing::Renew).await {
                            200 | 401 | 404 => Ok(()),
                            status => Err(std::io::Error::other(format!("the renewal answered {status}")).into()),
                        },
                    }
                };
                let hold = walk_row(&it.uuid);
                let (deleted, done) = if deleting_first {
                    let (deleted, done, _) = in_order(app, hold, delete, other).await?;
                    (deleted, done)
                } else {
                    let (done, deleted, _) = in_order(app, hold, other, delete).await?;
                    (deleted, done)
                };
                deleted.unwrap_or_else(|error| panic!("{case}: deleting: {error:#}"));
                done.unwrap_or_else(|error| panic!("{case}: meanwhile: {error:#}"));
                Ok::<_, laravel::Error>(())
            })
            .await?;
        }
    }
    Ok(())
}

/// A walk is shared with two accounts that the panel deletes together, and its friendships are in the other order
/// than the accounts: the walker's logout takes them by their own numbers, and so does the deletion.
async fn friendships_of_a_selection(app: &Application) -> laravel::Result<()> {
    let round = 140;
    app.scope(async || {
        let site = Site::on(app, Mount::Api);
        let older = site.person(&format!("racea{round}")).await?;
        let newer = site.person(&format!("raceb{round}")).await?;
        let walker = site.person(&format!("racew{round}")).await?;
        let with_newer = site.befriend(&walker, &newer).await;
        let with_older = site.befriend(&walker, &older).await;
        let second = sign_in(app, &walker, round).await;
        let recorded = record(app, &walker).await;
        confirm(app, &walker, &recorded, &[with_newer, with_older], Some(&second)).await;
        let door = door(app, round).await?;
        // Held after the deletion has erased the older account and before it comes to the newer one's friendship:
        // at that account's session.
        let id = newer.id();
        let session = i64::try_from(id).expect("an id");
        db::query!(
            "INSERT INTO sessions (id, user_id, payload, last_activity) VALUES ('race-held', {session}, '', now())"
        )
        .insert()
        .await?;
        let hold = format!("SELECT id FROM sessions WHERE user_id = {id} FOR UPDATE");
        let delete = delete_selected(app, &door, [older.id(), id]);
        let (deleted, left, _) = in_order(app, hold, delete, log_out(app, &second)).await?;
        deleted.unwrap_or_else(|error| panic!("deleting: {error:#}"));
        left.unwrap_or_else(|error| panic!("leaving: {error:#}"));
        Ok(())
    })
    .await
}

/// Two sign-ins end at once, each keeping a walk shared with another friend, while those friends' accounts are
/// deleted together.
async fn several_sign_ins(app: &Application) -> laravel::Result<()> {
    for (round, pruned) in [(150, false), (151, true)] {
        app.scope(async || {
            let site = Site::on(app, Mount::Api);
            let older = site.person(&format!("racea{round}")).await?;
            let newer = site.person(&format!("raceb{round}")).await?;
            let walker = site.person(&format!("racew{round}")).await?;
            let with_older = site.befriend(&walker, &older).await;
            let with_newer = site.befriend(&walker, &newer).await;
            let tokens = [sign_in(app, &walker, round).await, sign_in(app, &walker, round).await];
            let walks = [record(app, &walker).await, record(app, &walker).await];
            // The sign-in that goes first keeps the walk shared through the younger friendship.
            confirm(app, &walker, &walks[0], &[with_newer], Some(&tokens[0])).await;
            confirm(app, &walker, &walks[1], &[with_older], Some(&tokens[1])).await;
            if pruned {
                unused(&tokens[0], 402).await?;
                unused(&tokens[1], 401).await?;
            }
            let door = door(app, round).await?;
            let leave = async {
                if pruned {
                    ApiToken::prune_unused().await
                } else {
                    done(site.delete(&walker, "/sign-ins").await.status().as_u16())
                }
            };
            let delete = delete_selected(app, &door, [older.id(), newer.id()]);
            let (left, deleted, _) = in_order(app, walk_row(&walks[1].uuid), leave, delete).await?;
            left.unwrap_or_else(|error| panic!("pruned {pruned}: leaving: {error:#}"));
            deleted.unwrap_or_else(|error| panic!("pruned {pruned}: deleting: {error:#}"));
            Ok::<_, laravel::Error>(())
        })
        .await?;
    }
    Ok(())
}

/// One sign-in keeps two walks shared with one friend, who ends the friendship while it signs out: the cascade takes
/// the two grants in an order of its own, and the sign-out has to have the friendship before it takes either.
async fn two_walks(app: &Application) -> laravel::Result<()> {
    // Whichever grant was written first.
    for (round, first) in [(120, 0), (121, 1)] {
        app.scope(async || {
            let site = Site::on(app, Mount::Api);
            let friend = site.person(&format!("racef{round}")).await?;
            let walker = site.person(&format!("racew{round}")).await?;
            let pair = site.befriend(&walker, &friend).await;
            let second = sign_in(app, &walker, round).await;
            let walks = [record(app, &walker).await, record(app, &walker).await];
            for walk in [first, 1 - first] {
                confirm(app, &walker, &walks[walk], &[pair], Some(&second)).await;
            }
            // The earlier walk's trail is held: the sign-out has taken that walk's grant and not yet the other's.
            let uuid = &walks[0].uuid;
            let hold = format!(
                "SELECT c.trip_id FROM live_chunks c JOIN trips t ON t.id=c.trip_id
                  WHERE t.uuid = '{uuid}' FOR UPDATE OF c"
            );
            let unfriend = async {
                done(
                    site.delete(&friend, &format!("/friends/{pair}"))
                        .await
                        .status()
                        .as_u16(),
                )
            };
            let (left, ended, both) = in_order(app, hold, log_out(app, &second), unfriend).await?;
            assert!(both, "they never both waited");
            left.unwrap_or_else(|error| panic!("first {first}: leaving: {error:#}"));
            ended.unwrap_or_else(|error| panic!("first {first}: unfriending: {error:#}"));
            Ok::<_, laravel::Error>(())
        })
        .await?;
    }
    Ok(())
}

/// Three that could each hold what the next one wants: a walk is offered to someone who already is a friend (refused,
/// after their friendship is locked), an account that both walks are shared with is deleted, and that friend signs
/// out of the phone that shares the other walk.
async fn offer_deletion_and_logout(app: &Application) -> laravel::Result<()> {
    let round = 160;
    app.scope(async || {
        let site = Site::on(app, Mount::Api);
        let owner = site.person(&format!("racew{round}")).await?;
        let peer = site.person(&format!("racep{round}")).await?;
        let gone = site.person(&format!("racez{round}")).await?;
        // In the order of their numbers: the offer's pair is the highest.
        let with_owner = site.befriend(&owner, &gone).await;
        let with_peer = site.befriend(&peer, &gone).await;
        let pair = site.befriend(&owner, &peer).await;
        let mine = record(app, &owner).await;
        let (mut offer, _) = confirm(app, &owner, &mine, &[with_owner], None).await;
        offer["username"] = json!(peer.username());
        offer["operation"] = json!(laravel::str::uuid().to_string());
        let second = sign_in(app, &peer, round).await;
        let theirs = record(app, &peer).await;
        confirm(app, &peer, &theirs, &[with_peer, pair], Some(&second)).await;

        let apart = app.scope(async || db::default_connection()).await?;
        let mut holder = apart.begin().await?;
        holder
            .query(db::AssertSqlSafe(format!(
                "SELECT id FROM friendships WHERE id = {with_peer} FOR UPDATE"
            )))
            .statement()
            .await?;
        let leaving = log_out(app, &second);
        let deleting = async {
            assert!(until_blocked(&apart, 1).await, "the logout never waited");
            let body = json!({ "password": test_password() });
            done(
                site.send(Some(&gone), Method::Delete, "/me", Some(body))
                    .await
                    .status()
                    .as_u16(),
            )
        };
        let offering = async {
            assert!(until_blocked(&apart, 2).await, "the deletion never waited");
            let path = format!("/trips/{}/live/requests", mine.uuid);
            site.post(&owner, &path, offer.clone()).await.status().as_u16()
        };
        let release = async {
            let all = until_blocked(&apart, 3).await;
            holder.commit().await.map(|()| all)
        };
        let (left, deleted, offered, all) = tokio::join!(leaving, deleting, offering, release);
        assert!(all?, "they never all waited");
        left.unwrap_or_else(|error| panic!("leaving: {error:#}"));
        deleted.unwrap_or_else(|error| panic!("deleting: {error:#}"));
        assert_eq!(offered, 412, "offering");
        Ok(())
    })
    .await
}

/// What takes every sign-in of the account at once.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Closing {
    Ban,
    Delete,
}

/// What takes the one sign-in that keeps the walk shared, at the same time.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Leaving {
    Logout,
    /// The queue worker's hourly removal of sign-ins nobody has used for 400 days.
    Pruned,
}

/// Close the account as the panel's ban does, under the account's lock, or as the app's deletion does.
async fn close(app: &Application, it: &Shared, how: Closing) -> laravel::Result<()> {
    match how {
        Closing::Ban => {
            let id = it.owner.id();
            db::transaction(async |_| {
                db::query!("SELECT id FROM users WHERE id={id} FOR UPDATE")
                    .select_one_as::<i64>()
                    .await?;
                User::find(id).await?.expect("the walker").ban(None).await
            })
            .await
        }
        Closing::Delete => {
            let body = json!({ "password": test_password() });
            let answer = Site::on(app, Mount::Api)
                .send(Some(&it.owner), Method::Delete, "/me", Some(body))
                .await;
            done(answer.status().as_u16())
        }
    }
}

async fn leave(app: &Application, it: &Shared, how: Leaving) -> laravel::Result<()> {
    match how {
        Leaving::Logout => done(app.delete("/api/auth/token").token(&it.second).await.status().as_u16()),
        Leaving::Pruned => ApiToken::prune_unused().await,
    }
}

/// An error, and not a panic, for anything but a `204`, so that the failure names its case.
fn done(status: u16) -> laravel::Result<()> {
    if status == 204 {
        return Ok(());
    }
    Err(std::io::Error::other(format!("answered {status}")).into())
}

/// A ban or a deletion against a sign-in that ends by itself: both finish, whichever comes first.
async fn closings(app: &Application) -> laravel::Result<()> {
    let mut round = 100;
    for how in [Closing::Ban, Closing::Delete] {
        for leaving in [Leaving::Logout, Leaving::Pruned] {
            for closing_first in [true, false] {
                round += 1;
                let case = format!("{how:?} and {leaving:?}, closing first: {closing_first}");
                app.scope(async || {
                    let it = shared(app, round, true).await?;
                    if leaving == Leaving::Pruned {
                        let hash = ApiToken::hash(&it.second);
                        db::query!(
                            "UPDATE api_tokens SET created_at=now()-interval '401 days',
                                    last_used_at=now()-interval '401 days' WHERE token_hash={hash}"
                        )
                        .update()
                        .await?;
                    }
                    let hold = walk_row(&it.uuid);
                    let (closed, left, both) = if closing_first {
                        in_order(app, hold, close(app, &it, how), leave(app, &it, leaving)).await?
                    } else {
                        let (left, closed, both) =
                            in_order(app, hold, leave(app, &it, leaving), close(app, &it, how)).await?;
                        (closed, left, both)
                    };
                    assert!(both, "{case}: they never both waited");
                    closed.unwrap_or_else(|error| panic!("{case}: closing: {error:#}"));
                    left.unwrap_or_else(|error| panic!("{case}: leaving: {error:#}"));
                    let site = Site::on(app, Mount::Api);
                    let seen = site.get(&it.friend, "/live").await.json()["walks"].clone();
                    assert_eq!(seen, json!([]), "{case}");
                    Ok::<_, laravel::Error>(())
                })
                .await?;
            }
        }
    }
    Ok(())
}

/// What this test committed, gone again. Also run first: a run that was killed leaves its rows behind.
async fn remove_committed(app: &Application) -> laravel::Result<()> {
    app.scope(async || {
        for sql in [
            "DELETE FROM users WHERE username LIKE 'race%'",
            "DELETE FROM social_activity",
            "DELETE FROM update_outbox",
            // What a deleted account leaves behind, to tell its other devices.
            "DELETE FROM deleted_credentials",
            "DELETE FROM admin_actions",
        ] {
            db::default_connection()?.query(sql).statement().await?;
        }
        Ok(())
    })
    .await
}

/// The future's output, or the panic that stopped it, so that the committed rows are removed either way.
async fn caught<T>(future: impl Future<Output = T>) -> std::thread::Result<T> {
    let mut future = pin!(future);
    poll_fn(
        |context| match catch_unwind(AssertUnwindSafe(|| future.as_mut().poll(context))) {
            Ok(poll) => poll.map(Ok),
            Err(panic) => Poll::Ready(Err(panic)),
        },
    )
    .await
}

#[laravel::test]
async fn whatever_ends_while_the_app_writes_leaves_nothing_shown_and_nothing_deadlocks(
    _app: Application,
) -> laravel::Result<()> {
    on_committing_connections(async |app| every_case(app).await).await
}

#[laravel::test]
async fn cleanup_skips_a_locked_walk_and_keeps_a_fresh_confirmation(_app: Application) -> laravel::Result<()> {
    on_committing_connections(async |app| {
        app.scope(async || {
            let mut it = shared(app, 1, true).await?;
            let uuid = laravel::str::Uuid::parse_str(&it.uuid).expect("a uuid");
            db::query!(
                "UPDATE live_sources SET source_until=statement_timestamp()
                 WHERE trip_id=(SELECT id FROM trips WHERE uuid={uuid})"
            )
            .update()
            .await?;
            let site = Site::on(app, Mount::Api);
            let current = site.get(&it.owner, &format!("/trips/{}/live", it.uuid)).await.json();
            it.proof["version"] = current["version"].clone();
            let cleanup = async {
                app.tick("old-records").await?;
                db::query!("SELECT count(*) FROM live_chunks c JOIN trips t ON t.id=c.trip_id WHERE t.uuid={uuid}")
                    .scalar::<i64>()
                    .await
            };
            let (status, kept, both) =
                in_order(app, walk_row(&it.uuid), write(app, &it, Writing::Confirm), cleanup).await?;
            assert!(!both, "cleanup waited for the trip lock");
            assert_eq!(kept?, Some(1));
            assert_eq!(status, 200);
            app.tick("old-records").await?;
            let shown = site.get(&it.friend, &format!("/live/{}", it.uuid)).await.json();
            assert_eq!(shown["position"]["lat"], lat_of(2));
            Ok(())
        })
        .await
    })
    .await
}

#[laravel::test]
async fn a_ban_or_a_deletion_and_a_sign_in_ending_at_once_do_not_deadlock(_app: Application) -> laravel::Result<()> {
    on_committing_connections(async |app| closings(app).await).await
}

/// The migration runs on the live database, where `pg_dump` holds every table it reads until it is done. The test's
/// transaction is that other connection; the migration runs outside it, as `migrate` does, on a schema it already has.
#[laravel::test]
async fn the_migration_does_not_queue_behind_a_table_that_stays_held(_app: Application) -> laravel::Result<()> {
    let held = db::default_connection()?;
    let apart = held.clone().outside_transaction();
    for table in ["live_sources", "api_tokens"] {
        let mut holder = held.begin().await?;
        // A dump's lock stops the column's change; only a writer's stops the trigger's.
        let mode = if table == "api_tokens" {
            "ROW EXCLUSIVE"
        } else {
            "ACCESS SHARE"
        };
        holder
            .query(db::AssertSqlSafe(format!("LOCK TABLE {table} IN {mode} MODE")))
            .statement()
            .await?;

        let migrated = tokio::time::timeout(Duration::from_secs(60), walk_sign_in::migrate(&apart)).await;

        holder.rollback().await?;
        let why = migrated
            .expect("the tries are bounded")
            .expect_err("the table was held all along");
        assert!(why.to_string().contains("lock timeout"), "{table}: {why}");
    }
    // And with nothing held it runs, a second time over.
    walk_sign_in::migrate(&apart).await
}

#[laravel::test]
async fn the_panels_selection_deleted_together_keeps_the_lock_order(_app: Application) -> laravel::Result<()> {
    on_committing_connections(async |app| selections(app).await).await
}

#[laravel::test]
async fn a_selections_friendships_are_locked_by_their_own_numbers(_app: Application) -> laravel::Result<()> {
    on_committing_connections(async |app| friendships_of_a_selection(app).await).await
}

#[laravel::test]
async fn sign_ins_ending_together_do_not_deadlock_with_a_selection(_app: Application) -> laravel::Result<()> {
    on_committing_connections(async |app| several_sign_ins(app).await).await
}

#[laravel::test]
async fn a_sign_out_with_two_walks_and_an_unfriending_do_not_deadlock(_app: Application) -> laravel::Result<()> {
    on_committing_connections(async |app| two_walks(app).await).await
}

#[laravel::test]
async fn an_offer_takes_its_friendships_in_ascending_order(_app: Application) -> laravel::Result<()> {
    on_committing_connections(async |app| offer_deletion_and_logout(app).await).await
}

/// Run `cases` on the application that commits, with its rows removed before and after, whatever happens.
async fn on_committing_connections(
    cases: impl AsyncFnOnce(&Application) -> laravel::Result<()>,
) -> laravel::Result<()> {
    let app = committing().await?;
    remove_committed(&app).await?;
    let outcome = caught(cases(&app)).await;
    remove_committed(&app).await?;

    match outcome {
        Ok(result) => result,
        Err(panic) => resume_unwind(panic),
    }
}

async fn every_case(app: &Application) -> laravel::Result<()> {
    use Ending::*;
    use Writing::*;

    let mut cases = Vec::new();
    // The two orders that matter for a sign-in: the publication holds the token, or the token's end holds the walk.
    for what in [Confirm, Renew] {
        for how in [Logout, OtherSignInsEnded] {
            cases.push((what, how, First::Write));
            cases.push((what, how, First::Ending));
        }
    }
    cases.push((Upload, Logout, First::Write));
    cases.push((Upload, Logout, First::Ending));
    // Everything else as it comes, a few times over.
    for what in [Confirm, Renew, Upload] {
        for how in [Logout, Unfriended, Stopped, AccountDeleted] {
            // A confirmation changes the epoch named by Stop. Exercise each lock order every run.
            if what == Confirm && how == Stopped {
                cases.push((what, how, First::Write));
                cases.push((what, how, First::Ending));
                continue;
            }
            cases.push((what, how, First::Either));
            cases.push((what, how, First::Either));
        }
    }

    for (round, (what, how, first)) in cases.into_iter().enumerate() {
        let case = format!("{what:?} while {how:?}, first {first:?}");
        app.scope(async || {
            // For the sign-in races, only the token lock protects a writer that has yet to confirm.
            let by_writer = !(first == First::Write && what != Writing::Upload);
            let mut it = shared(app, round, by_writer).await?;
            let (written, ended) = race(app, &it, what, how, first).await?;
            let site = Site::on(app, Mount::Api);
            if (what, how, first) == (Confirm, Stopped, First::Write) {
                // The stale Stop must leave the new confirmation alone. Read its epoch and stop it explicitly.
                assert_eq!(ended, 412, "{case}");
                let current = site.get(&it.owner, &format!("/trips/{}/live", it.uuid)).await;
                current.assert_ok();
                let state = current.json();
                assert_ne!(state["epoch"], it.state["epoch"], "{case}");
                assert_eq!(state["active"], true, "{case}");
                it.state = state;
                assert_eq!(end(app, &it, Stopped).await, 204, "{case}");
            } else {
                assert_eq!(ended, 204, "{case}");
            }
            // A clean refusal or success, never a deadlock's 500.
            match first {
                First::Write => assert_eq!(written, 200, "{case}"),
                First::Ending if how == Stopped => assert_eq!(written, 412, "{case}"),
                First::Ending if what != Writing::Upload => assert_eq!(written, 401, "{case}"),
                _ => assert!([200, 401, 404, 412].contains(&written), "{case}: {written}"),
            }
            let seen = site.get(&it.friend, "/live").await.json()["walks"].clone();
            assert_eq!(seen, json!([]), "{case}");
            let uuid = laravel::str::Uuid::parse_str(&it.uuid).expect("a uuid");
            let grants =
                db::query!("SELECT count(*) FROM live_grants g JOIN trips t ON t.id=g.trip_id WHERE t.uuid={uuid}")
                    .scalar::<i64>()
                    .await?;
            assert_eq!(grants, Some(0), "{case}");
            Ok::<_, laravel::Error>(())
        })
        .await?;
    }
    Ok(())
}
