//! Friends, blocks and the two badges (`docs/app-api.md`, "Friends and blocks" and "Trips shared with me"; the
//! handlers are `src/http/handlers/api/{friends,blocks,shared_trips}.rs`, the models `src/models/{friendship,block}.rs`).
//!
//! Every route here is mounted twice, so every test is **one table run against both mounts**: `/api` with a
//! bearer token and `/account` with the site's session (`support::people::MOUNTS`). Every person is made up.
//! What a share lets a friend read, and what ends one, is `tests/sharing.rs`.

mod support;

use laravel::db;
use laravel::testing::prelude::*;
use laravel::time::ToSpan;
use serde_json::{Value, json};
use support::people::*;

const UNAVAILABLE: &str = "api.error.friend_unavailable";

async fn friendships(site: &Site<'_>, who: &Person) -> Vec<Value> {
    let answer = site.get(who, "/friends").await;
    answer.assert_ok();
    assert_private(&answer, "the list of friendships");

    answer.json()["friendships"].as_array().expect("friendships").clone()
}

async fn badges(site: &Site<'_>, who: &Person) -> Value {
    let me = site.get(who, "/me").await;
    me.assert_ok();

    me.json()["badges"].clone()
}

// ---------------------------------------------------------------------------------------------
// Asking, and the answers to it
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_request_is_pending_for_both_until_the_asked_accepts_and_nothing_is_shown_by_it(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);

        let asked = site
            .post(&mari, "/friends", json!({ "username": ola.username() }))
            .await;
        asked.assert_status(201);
        assert_private(&asked, "asking");
        if mount == Mount::Api {
            asked.assert_header_missing("set-cookie");
        }
        let friendship = asked.json()["friendship"].clone();
        let id = friendship["id"].as_u64().expect("a number, as passkeys have");
        assert_eq!(friendship["state"], "pending");
        assert_eq!(friendship["direction"], "outgoing");
        assert_eq!(
            friendship["user"],
            json!({ "name": ola.user.name, "username": ola.username() })
        );
        assert!(friendship["created_at"].as_str().is_some_and(|at| at.ends_with('Z')));
        assert!(
            friendship.get("accepted_at").is_none(),
            "a pending one has none: {friendship}"
        );
        assert_eq!(
            friendship.as_object().unwrap().len(),
            5,
            "no email, no id of the account: {friendship}"
        );

        // Ola sees the same friendship from the other side, and a badge.
        let theirs = friendships(&site, &ola).await;
        assert_eq!(theirs.len(), 1);
        assert_eq!(
            (
                theirs[0]["id"].clone(),
                theirs[0]["state"].clone(),
                theirs[0]["direction"].clone()
            ),
            (json!(id), json!("pending"), json!("incoming"))
        );
        assert_eq!(theirs[0]["user"]["username"], mari.username());
        assert_eq!(
            badges(&site, &ola).await,
            json!({ "friend_requests": 1, "shared_trips": 0 })
        );
        assert_eq!(
            badges(&site, &mari).await["friend_requests"],
            0,
            "asking is not being asked"
        );

        // Asking again, with the same name in capitals: the one that exists, a 200.
        let again = site
            .post(&mari, "/friends", json!({ "username": ola.username().to_uppercase() }))
            .await;
        again.assert_ok();
        assert_eq!(again.json()["friendship"], friendship);

        // The asker cannot accept their own request; a stranger cannot; the asked can.
        let stranger = site.person("sigrid").await?;
        for who in [&mari, &stranger] {
            assert_eq!(
                site.post(who, &format!("/friends/{id}/accept"), json!({}))
                    .await
                    .status()
                    .as_u16(),
                404
            );
        }
        let accepted = site.post(&ola, &format!("/friends/{id}/accept"), json!({})).await;
        accepted.assert_ok();
        assert_private(&accepted, "accepting");
        let friendship = accepted.json()["friendship"].clone();
        assert_eq!(
            (friendship["state"].clone(), friendship["direction"].clone()),
            (json!("accepted"), json!("incoming"))
        );
        assert!(
            friendship["accepted_at"].as_str().is_some_and(|at| at.ends_with('Z')),
            "{friendship}"
        );
        let mine = friendships(&site, &mari).await;
        assert_eq!(
            (mine[0]["state"].clone(), mine[0]["direction"].clone()),
            (json!("accepted"), json!("outgoing")),
            "who asked first"
        );
        assert_eq!(badges(&site, &ola).await["friend_requests"], 0);

        // Asking somebody who is a friend already is a 200 with what is.
        let known = site
            .post(&ola, "/friends", json!({ "username": mari.username() }))
            .await;
        known.assert_ok();
        assert_eq!(known.json()["friendship"]["state"], "accepted");
        assert_eq!(friendships(&site, &ola).await.len(), 1, "no second friendship");

        // Being friends shows nothing: no trip, no list, no profile.
        let trip = site.ended_walk(&mari, 60).await;
        assert_eq!(site.get(&ola, &format!("/trips/{trip}")).await.status().as_u16(), 404);
        assert_eq!(site.get(&ola, "/trips/shared").await.json()["trips"], json!([]));
        let lines = site.get(&ola, "/trips/lines?bbox=9,59,11,61&friends=1").await.json();
        assert_eq!(lines["features"], json!([]));
        assert_eq!(badges(&site, &ola).await["shared_trips"], 0);
    }

    Ok(())
}

/// Where the answer is lost on the way, the person sees the request still waiting and presses Accept again.
#[laravel::test]
async fn accepting_again_is_the_same_friendship_for_the_one_who_accepted_alone(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola, stranger) = (
            site.person("mari").await?,
            site.person("ola").await?,
            site.person("sigrid").await?,
        );
        let ask = async || {
            let asked = site
                .post(&mari, "/friends", json!({ "username": ola.username() }))
                .await;
            asked.assert_status(201);
            format!("/friends/{}/accept", asked.json()["friendship"]["id"])
        };
        let accept = ask().await;
        let lost = site.post(&ola, &accept, json!({})).await;
        lost.assert_ok();

        app.travel(1.minutes());
        for _ in 0..2 {
            let again = site.post(&ola, &accept, json!({})).await;
            again.assert_ok();
            assert_private(&again, "accepting again");
            assert_eq!(again.json(), lost.json(), "since when they are friends is not moved");
        }
        assert_eq!(friendships(&site, &ola).await.len(), 1);
        let told = Site::on(&app, Mount::Account).get(&mari, "/activity").await.json();
        assert_eq!(
            told["items"].as_array().unwrap().len(),
            1,
            "mari hears of it once: {told}"
        );

        // Nobody else learns that the two are friends, or that there is such a number: the answer is the one for a
        // friendship that never was.
        let nothing = site.post(&stranger, "/friends/987654321/accept", json!({})).await;
        nothing.assert_status(404);
        for who in [&mari, &stranger] {
            let refused = site.post(who, &accept, json!({})).await;
            refused.assert_status(404);
            assert_eq!(refused.json(), nothing.json());
        }
        site.send(None, Method::Post, &accept, Some(json!({})))
            .await
            .assert_status(401);

        // Ended since, by either of them, or withdrawn before anybody answered: the old press brings nothing back.
        let ended = async |who: &Person, accept: &str| {
            site.delete(who, accept.trim_end_matches("/accept"))
                .await
                .assert_status(204);
            let gone = site.post(&ola, accept, json!({})).await;
            gone.assert_status(404);
            assert_eq!(gone.json(), nothing.json());
            assert_eq!(friendships(&site, &ola).await.len(), 0);
        };
        ended(&mari, &accept).await;
        let accept = ask().await;
        site.post(&ola, &accept, json!({})).await.assert_ok();
        ended(&ola, &accept).await;
        ended(&mari, &ask().await).await;
    }

    Ok(())
}

#[laravel::test]
async fn asking_someone_who_asked_you_makes_you_friends(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);
        let first = site
            .post(&mari, "/friends", json!({ "username": ola.username() }))
            .await;
        first.assert_status(201);

        let crossing = site
            .post(&ola, "/friends", json!({ "username": mari.username() }))
            .await;
        crossing.assert_status(201);
        assert_eq!(crossing.json()["friendship"]["state"], "accepted");
        assert_eq!(
            crossing.json()["friendship"]["id"],
            first.json()["friendship"]["id"],
            "the two requests are one"
        );
        assert_eq!(
            crossing.json()["friendship"]["direction"],
            "incoming",
            "mari asked first"
        );
        assert_eq!(badges(&site, &mari).await["friend_requests"], 0);
        assert_eq!(badges(&site, &ola).await["friend_requests"], 0);
    }

    Ok(())
}

#[laravel::test]
async fn a_username_that_is_not_one_is_refused_with_the_sites_keys(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let cases = [
            (json!({}), "account.error.username_required"),
            (json!({ "username": null }), "account.error.username_required"),
            (json!({ "username": "" }), "account.error.username_required"),
            (json!({ "username": "ab" }), "account.error.username_format"),
            (json!({ "username": "a".repeat(25) }), "account.error.username_format"),
            (json!({ "username": "has space" }), "account.error.username_format"),
            (json!({ "username": "blåbær" }), "account.error.username_format"),
            (json!({ "username": "x-y" }), "account.error.username_format"),
        ];
        for (body, key) in cases {
            for route in ["/friends", "/blocks"] {
                assert_refused(
                    &site.post(&mari, route, body.clone()).await,
                    "username",
                    key,
                    &format!("{mount:?} {route} {body}"),
                );
            }
        }
    }

    Ok(())
}

#[laravel::test]
async fn every_name_that_cannot_be_asked_gets_the_one_answer_and_no_other(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let (bea, blocked_by_mari, closed, unknown_to_all) = (
            site.person("bea").await?,
            site.person("bjorn").await?,
            site.person("clara").await?,
            "nobody_here_x",
        );
        // Bea blocked Mari, Mari blocked Bjorn, Clara takes no requests.
        site.post(&bea, "/blocks", json!({ "username": mari.username() }))
            .await
            .assert_status(201);
        site.post(&mari, "/blocks", json!({ "username": blocked_by_mari.username() }))
            .await
            .assert_status(201);
        site.patch(
            &closed,
            "/me",
            json!({ "settings": { "accept_friend_requests": false } }),
        )
        .await
        .assert_ok();

        let mut answers = Vec::new();
        for name in [
            unknown_to_all,
            mari.username(),
            bea.username(),
            blocked_by_mari.username(),
            closed.username(),
        ] {
            let refused = site.post(&mari, "/friends", json!({ "username": name })).await;
            assert_refused(&refused, "username", UNAVAILABLE, &format!("{mount:?} {name}"));
            answers.push(refused.text());
        }
        assert!(
            answers.windows(2).all(|pair| pair[0] == pair[1]),
            "byte for byte the same: {answers:?}"
        );
        // The blocked cannot ask the account that blocked them either, and does not learn why.
        let back = site
            .post(&blocked_by_mari, "/friends", json!({ "username": mari.username() }))
            .await;
        assert_eq!(back.text(), answers[0]);
        // A name that can be asked is a 201, and the refused ones left nothing behind.
        site.post(
            &mari,
            "/friends",
            json!({ "username": site.person("ok").await?.username() }),
        )
        .await
        .assert_status(201);
        assert_eq!(friendships(&site, &mari).await.len(), 1);
        assert_eq!(friendships(&site, &closed).await.len(), 0);

        // Blocking is the same: one's own and an unknown name are the one refusal.
        for name in [mari.username(), unknown_to_all] {
            assert_refused(
                &site.post(&mari, "/blocks", json!({ "username": name })).await,
                "username",
                UNAVAILABLE,
                name,
            );
        }
        // A person who takes no requests may still ask, and asking them back is accepting: the two requests are
        // one (the contract), and the setting that is off decides only whether a request can be *made*, so it
        // does not refuse an answer to one that exists.
        let outgoing = site
            .post(&closed, "/friends", json!({ "username": mari.username() }))
            .await;
        outgoing.assert_status(201);
        let back = site
            .post(&mari, "/friends", json!({ "username": closed.username() }))
            .await;
        back.assert_status(201);
        assert_eq!(back.json()["friendship"]["state"], "accepted");
        assert_eq!(back.json()["friendship"]["id"], outgoing.json()["friendship"]["id"]);
        // Asking again, by either side, is the friendship that exists, still not refused.
        for asker in [&mari, &closed] {
            let other = if std::ptr::eq(asker, &mari) { &closed } else { &mari };
            let again = site
                .post(asker, "/friends", json!({ "username": other.username() }))
                .await;
            again.assert_status(200);
            assert_eq!(again.json()["friendship"]["state"], "accepted");
        }
        // The setting still keeps a third account out: no row, so the rules of asking apply.
        let later = site.person("dora").await?;
        let refused = site
            .post(&later, "/friends", json!({ "username": closed.username() }))
            .await;
        assert_refused(&refused, "username", UNAVAILABLE, "dora asks closed");
        assert_eq!(
            refused.text(),
            answers[0],
            "byte for byte the same as every other refusal"
        );
    }

    Ok(())
}

#[laravel::test]
async fn asking_is_twenty_an_hour_whatever_the_answer_and_blocking_is_counted_in_the_same_bucket(
    app: Application,
) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);

        // 19 asks that are refused, then a block: the twentieth of the hour.
        for attempt in 1..=19 {
            let refused = site
                .post(&mari, "/friends", json!({ "username": format!("nobody_{attempt}") }))
                .await;
            assert_eq!(refused.status().as_u16(), 422, "{mount:?} {attempt}");
        }
        site.post(&mari, "/blocks", json!({ "username": ola.username() }))
            .await
            .assert_status(201);
        for (route, body) in [
            ("/friends", json!({ "username": ola.username() })),
            ("/blocks", json!({ "username": ola.username() })),
            ("/friends", json!({ "username": "x" })),
        ] {
            let throttled = site.post(&mari, route, body).await;
            assert_eq!(throttled.status().as_u16(), 429, "{mount:?} {route}");
            assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
            assert_private(&throttled, "throttled");
            assert!(throttled.header("retry-after").is_some());
        }
        // Another account has a count of its own, and reading, accepting and deleting are not counted.
        site.post(&ola, "/friends", json!({ "username": "nobody_1" }))
            .await
            .assert_status(422);
        site.get(&mari, "/friends").await.assert_ok();
        site.get(&mari, "/blocks").await.assert_ok();
        // An hour later the count starts again.
        app.travel(61.minutes());
        site.post(&mari, "/friends", json!({ "username": "nobody_1" }))
            .await
            .assert_status(422);
    }

    Ok(())
}

/// One count for an account however it asks, the app's `/api` and the web map's `/account` together: 20
/// lookups an hour in all, so that two ways in are not twice the accounts to try.
#[laravel::test]
async fn the_two_mounts_share_one_count_and_accepting_is_not_counted(app: Application) -> laravel::Result<()> {
    // The clock stands still, so a slow machine cannot refill the limit during the burst.
    app.freeze_time();
    let api = Site::on(&app, Mount::Api);
    let account = Site::on(&app, Mount::Account);
    let (mari, ola) = (api.person("mari").await?, api.person("ola").await?);
    let asked = api.post(&ola, "/friends", json!({ "username": mari.username() })).await;
    asked.assert_status(201);
    let id = asked.json()["friendship"]["id"].as_u64().expect("a friendship id");

    let lookup = json!({ "username": "nobody_x" });
    for _ in 0..5 {
        for (site, route) in [
            (&api, "/friends"),
            (&account, "/friends"),
            (&api, "/blocks"),
            (&account, "/blocks"),
        ] {
            site.post(&mari, route, lookup.clone()).await.assert_status(422);
        }
    }
    for (site, route) in [
        (&api, "/friends"),
        (&account, "/friends"),
        (&api, "/blocks"),
        (&account, "/blocks"),
        (&api, "/friends/conditional"),
        (&account, "/blocks/conditional"),
        // Asking a walker to share a live walk looks a username up too.
        (&api, "/trips/0b6f9a1e-5c3d-4e7a-9b21-7d4c8e2f1a60/live/requests"),
        (&account, "/trips/0b6f9a1e-5c3d-4e7a-9b21-7d4c8e2f1a60/live/requests"),
    ] {
        let throttled = site.post(&mari, route, lookup.clone()).await;
        assert_eq!(throttled.status().as_u16(), 429, "{:?} {route}", site.mount);
        assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
    }
    account
        .post(&mari, &format!("/friends/{id}/accept"), json!({}))
        .await
        .assert_ok();

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Declining, cancelling, removing
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn one_delete_declines_cancels_or_removes_and_the_other_side_is_not_told(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola, kari, stranger) = (
            site.person("mari").await?,
            site.person("ola").await?,
            site.person("kari").await?,
            site.person("sigrid").await?,
        );

        // Declined by the asked.
        let id = site
            .post(&mari, "/friends", json!({ "username": ola.username() }))
            .await
            .json()["friendship"]["id"]
            .as_u64()
            .unwrap();
        assert_eq!(
            site.delete(&stranger, &format!("/friends/{id}"))
                .await
                .status()
                .as_u16(),
            404,
            "a stranger's id"
        );
        let declined = site.delete(&ola, &format!("/friends/{id}")).await;
        declined.assert_status(204);
        assert_private(&declined, "declining");
        assert_eq!(
            friendships(&site, &mari).await.len(),
            0,
            "the asker is not told: it is simply not there"
        );
        assert_eq!(
            site.delete(&ola, &format!("/friends/{id}")).await.status().as_u16(),
            404,
            "again"
        );
        assert_eq!(badges(&site, &ola).await["friend_requests"], 0);
        // A declined request can be made again.
        let again = site
            .post(&mari, "/friends", json!({ "username": ola.username() }))
            .await;
        again.assert_status(201);
        let id = again.json()["friendship"]["id"].as_u64().unwrap();

        // Cancelled by the asker.
        site.delete(&mari, &format!("/friends/{id}")).await.assert_status(204);
        assert_eq!(friendships(&site, &ola).await.len(), 0);

        // Removed, by either side, with shares between the two ended.
        for remover in 0..2 {
            let id = site.befriend(&mari, &kari).await;
            let trip = site.ended_walk(&mari, 100).await;
            let hers = site.ended_walk(&kari, 100).await;
            site.post(
                &mari,
                &format!("/trips/{trip}/shares"),
                json!({ "kind": "friend", "friends": [id] }),
            )
            .await
            .assert_status(201);
            site.post(
                &kari,
                &format!("/trips/{hers}/shares"),
                json!({ "kind": "all_friends" }),
            )
            .await
            .assert_status(201);
            assert_eq!(site.get(&kari, &format!("/trips/{trip}")).await.status().as_u16(), 200);
            assert_eq!(site.get(&mari, &format!("/trips/{hers}")).await.status().as_u16(), 200);

            let who = if remover == 0 { &mari } else { &kari };
            site.delete(who, &format!("/friends/{id}")).await.assert_status(204);
            assert_eq!(
                site.get(&kari, &format!("/trips/{trip}")).await.status().as_u16(),
                404,
                "mari's share to kari ended"
            );
            assert_eq!(
                site.get(&mari, &format!("/trips/{hers}")).await.status().as_u16(),
                404,
                "kari's share to mari ended"
            );
            assert_eq!(friendships(&site, &mari).await.len(), 0);
            assert_eq!(friendships(&site, &kari).await.len(), 0);
            // Nothing was left behind for them to count.
            assert_eq!(badges(&site, &kari).await["shared_trips"], 0);
            let shares = site.get(&mari, &format!("/trips/{trip}/shares")).await.json();
            assert_eq!(shares["shares"], json!([]), "the friend share is gone");
        }
        // A friendship that is not there, or an id that is not one.
        assert_eq!(site.delete(&mari, "/friends/987654321").await.status().as_u16(), 404);
        assert_eq!(site.delete(&mari, "/friends/abc").await.status().as_u16(), 404);
        assert_eq!(
            site.post(&mari, "/friends/abc/accept", json!({}))
                .await
                .status()
                .as_u16(),
            404
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_block_ends_the_friendship_the_shares_and_the_requests_and_is_silent(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola, pia) = (
            site.person("mari").await?,
            site.person("ola").await?,
            site.person("pia").await?,
        );
        let id = site.befriend(&mari, &ola).await;
        let mine = site.ended_walk(&mari, 100).await;
        let hers = site.ended_walk(&ola, 100).await;
        site.post(
            &mari,
            &format!("/trips/{mine}/shares"),
            json!({ "kind": "friend", "friends": [id] }),
        )
        .await
        .assert_status(201);
        site.post(
            &ola,
            &format!("/trips/{hers}/shares"),
            json!({ "kind": "friend", "friends": [id] }),
        )
        .await
        .assert_status(201);
        let link = site
            .post(&mari, &format!("/trips/{mine}/shares"), json!({ "kind": "link" }))
            .await
            .json()["shares"][0]["code"]
            .as_str()
            .unwrap()
            .to_owned();
        // Pia asked Mari: the request goes too.
        site.post(&pia, "/friends", json!({ "username": mari.username() }))
            .await
            .assert_status(201);
        assert_eq!(badges(&site, &mari).await["friend_requests"], 1);

        let blocked = site.post(&mari, "/blocks", json!({ "username": ola.username() })).await;
        blocked.assert_status(201);
        assert_private(&blocked, "blocking");
        let block = blocked.json()["block"].clone();
        assert!(block["id"].as_u64().is_some());
        assert_eq!(
            block["user"],
            json!({ "name": ola.user.name, "username": ola.username() })
        );
        assert!(block["created_at"].as_str().is_some_and(|at| at.ends_with('Z')));
        assert_eq!(block.as_object().unwrap().len(), 3, "{block}");
        site.post(&mari, "/blocks", json!({ "username": pia.username() }))
            .await
            .assert_status(201);

        // Ended: the friendship, both ways of sharing, and the request that was waiting.
        assert_eq!(friendships(&site, &mari).await.len(), 0);
        assert_eq!(
            friendships(&site, &ola).await.len(),
            0,
            "silent: nothing tells the blocked, it is just gone"
        );
        assert_eq!(friendships(&site, &pia).await.len(), 0);
        assert_eq!(badges(&site, &mari).await["friend_requests"], 0);
        assert_eq!(site.get(&ola, &format!("/trips/{mine}")).await.status().as_u16(), 404);
        assert_eq!(site.get(&mari, &format!("/trips/{hers}")).await.status().as_u16(), 404);
        // A link works in anybody's hands, the blocked's too, until it expires or is withdrawn.
        site.absolute(None, Method::Get, &format!("/api/shared/{link}"), None)
            .await
            .assert_ok();

        // The list, repeated blocks, and the refusals.
        let listed = site.get(&mari, "/blocks").await;
        listed.assert_ok();
        assert_private(&listed, "the list of blocks");
        assert_eq!(listed.json()["blocks"].as_array().unwrap().len(), 2);
        let again = site.post(&mari, "/blocks", json!({ "username": ola.username() })).await;
        again.assert_ok();
        assert_eq!(again.json()["block"]["id"], block["id"], "a repeat is the same block");
        assert_eq!(
            site.get(&ola, "/blocks").await.json()["blocks"],
            json!([]),
            "the blocked cannot see that they are"
        );
        for blocked_person in [&ola, &pia] {
            assert_refused(
                &site
                    .post(blocked_person, "/friends", json!({ "username": mari.username() }))
                    .await,
                "username",
                UNAVAILABLE,
                "the blocked cannot ask",
            );
        }

        // Unblocking changes nothing else: the old friendship and its shares do not come back.
        let unblock = format!("/blocks/{}", block["id"]);
        assert_eq!(
            site.delete(&ola, &unblock).await.status().as_u16(),
            404,
            "not theirs to remove"
        );
        site.delete(&mari, &unblock).await.assert_status(204);
        assert_eq!(site.delete(&mari, &unblock).await.status().as_u16(), 404);
        assert_eq!(friendships(&site, &mari).await.len(), 0);
        assert_eq!(site.get(&ola, &format!("/trips/{mine}")).await.status().as_u16(), 404);
        assert_eq!(site.get(&mari, &format!("/trips/{hers}")).await.status().as_u16(), 404);
        assert_eq!(
            site.get(&mari, &format!("/trips/{mine}/shares")).await.json()["shares"]
                .as_array()
                .unwrap()
                .len(),
            1,
            "only the link"
        );
        // They may ask again now.
        site.post(&ola, "/friends", json!({ "username": mari.username() }))
            .await
            .assert_status(201);
        assert_eq!(site.delete(&mari, "/blocks/abc").await.status().as_u16(), 404);
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The badges
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_badges_count_what_waits_and_seen_clears_the_trips_only(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola, kari) = (
            site.person("mari").await?,
            site.person("ola").await?,
            site.person("kari").await?,
        );
        let id = site.befriend(&mari, &ola).await;
        site.post(&kari, "/friends", json!({ "username": ola.username() }))
            .await
            .assert_status(201);
        assert_eq!(
            badges(&site, &ola).await,
            json!({ "friend_requests": 1, "shared_trips": 0 })
        );

        let (one, two, three) = (
            site.ended_walk(&mari, 100).await,
            site.ended_walk(&mari, 100).await,
            site.ended_walk(&mari, 100).await,
        );
        let running = site.running_walk(&mari, 20).await;
        site.post(
            &mari,
            &format!("/trips/{one}/shares"),
            json!({ "kind": "friend", "friends": [id] }),
        )
        .await
        .assert_status(201);
        // The clock of a test stands still; "newest first" needs the shares made at different times.
        app.travel(1.seconds());
        let all = site
            .post(&mari, &format!("/trips/{two}/shares"), json!({ "kind": "all_friends" }))
            .await;
        all.assert_status(201);
        // One trip shared both ways counts once.
        site.post(
            &mari,
            &format!("/trips/{two}/shares"),
            json!({ "kind": "friend", "friends": [id] }),
        )
        .await
        .assert_status(201);
        assert_eq!(
            badges(&site, &ola).await,
            json!({ "friend_requests": 1, "shared_trips": 2 })
        );
        assert_eq!(
            badges(&site, &mari).await,
            json!({ "friend_requests": 0, "shared_trips": 0 }),
            "your own trips are not shared with you"
        );

        let listed = site.get(&ola, "/trips/shared").await;
        let json = listed.json();
        assert!(json["server_time"].is_string());
        let trips = json["trips"].as_array().unwrap();
        assert_eq!(trips.len(), 2);
        assert!(
            trips
                .iter()
                .all(|trip| trip["new"] == true && trip["shared_at"].is_string()),
            "{json}"
        );
        assert_eq!(trips[0]["uuid"], two.as_str(), "newest share first");

        // The clock stands still in a test, and the column keeps milliseconds: look a second after the last share.
        app.travel(1.seconds());
        let seen = site.post(&ola, "/trips/shared/seen", json!({})).await;
        seen.assert_status(204);
        assert_private(&seen, "seen");
        assert_eq!(
            badges(&site, &ola).await,
            json!({ "friend_requests": 1, "shared_trips": 0 }),
            "the requests are not cleared by it"
        );
        let listed = site.get(&ola, "/trips/shared").await.json();
        assert!(
            listed["trips"]
                .as_array()
                .unwrap()
                .iter()
                .all(|trip| trip["new"] == false)
        );
        assert_eq!(listed["trips"].as_array().unwrap().len(), 2, "seen is not gone");

        // Changing a share is not a new one; a new one is, and a withdrawn one is not counted.
        app.travel(1.minutes());
        site.post(
            &mari,
            &format!("/trips/{one}/shares"),
            json!({ "kind": "friend", "friends": [id], "hide_ends_m": 500 }),
        )
        .await
        .assert_status(201);
        assert_eq!(badges(&site, &ola).await["shared_trips"], 0);
        site.post(
            &mari,
            &format!("/trips/{three}/shares"),
            json!({ "kind": "friend", "friends": [id] }),
        )
        .await
        .assert_status(201);
        assert_eq!(badges(&site, &ola).await["shared_trips"], 1);
        let listed = site.get(&ola, "/trips/shared").await.json();
        assert_eq!(listed["trips"][0]["uuid"], three.as_str());
        assert_eq!(listed["trips"][0]["new"], true);
        assert_eq!(listed["trips"][1]["new"], false);
        let shares = site.get(&mari, &format!("/trips/{three}/shares")).await.json();
        let share = shares["shares"][0]["id"].as_str().unwrap().to_owned();
        site.delete(&mari, &format!("/trips/{three}/shares/{share}"))
            .await
            .assert_status(204);
        assert_eq!(
            badges(&site, &ola).await["shared_trips"],
            0,
            "withdrawn: not counted, not listed"
        );
        assert_eq!(
            site.get(&ola, "/trips/shared").await.json()["trips"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        // A deleted trip too; and a trip that runs is never counted.
        app.travel(1.minutes());
        let four = site.ended_walk(&mari, 100).await;
        site.post(
            &mari,
            &format!("/trips/{four}/shares"),
            json!({ "kind": "all_friends" }),
        )
        .await
        .assert_status(201);
        assert_eq!(badges(&site, &ola).await["shared_trips"], 1);
        site.delete(&mari, &format!("/trips/{four}")).await.assert_status(204);
        assert_eq!(badges(&site, &ola).await["shared_trips"], 0);
        let _ = running;
        // The limit the page reads: `limit` 1 to 100.
        for (query, status) in [
            ("limit=1", 200),
            ("limit=100", 200),
            ("limit=0", 422),
            ("limit=101", 422),
            ("limit=x", 422),
        ] {
            assert_eq!(
                site.get(&ola, &format!("/trips/shared?{query}"))
                    .await
                    .status()
                    .as_u16(),
                status,
                "{query}"
            );
        }
        assert_eq!(
            site.get(&ola, "/trips/shared?limit=1").await.json()["trips"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        // The friend requests badge follows accepting and declining.
        let kari_friendship = friendships(&site, &ola)
            .await
            .iter()
            .find(|f| f["state"] == "pending")
            .unwrap()["id"]
            .as_u64()
            .unwrap();
        site.post(&ola, &format!("/friends/{kari_friendship}/accept"), json!({}))
            .await
            .assert_ok();
        assert_eq!(badges(&site, &ola).await["friend_requests"], 0);
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Accounts that are gone
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_deleted_accounts_token_is_told_so_on_every_social_route_and_a_revoked_one_is_not(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);
    let trip = site.ended_walk(&mari, 50).await;
    let routes = [
        (Method::Get, "/friends".to_owned()),
        (Method::Post, "/friends".to_owned()),
        (Method::Get, "/blocks".to_owned()),
        (Method::Get, "/trips/shared".to_owned()),
        (Method::Post, "/trips/shared/seen".to_owned()),
        (Method::Get, format!("/trips/{trip}/shares")),
        (Method::Get, "/trips/lines?bbox=9,59,11,61".to_owned()),
        (Method::Get, "/trips/heat?bbox=9,59,11,61&z=10".to_owned()),
    ];
    mari.user.clone().erase().await?;

    for (method, route) in routes {
        let answer = site
            .send(Some(&mari), method, &route, Some(json!({ "username": ola.username() })))
            .await;
        assert_eq!(answer.status().as_u16(), 401, "{route}");
        assert_eq!(
            answer.json(),
            json!({ "message": "api.error.account_deleted" }),
            "{route}"
        );
        assert_private(&answer, &route);
    }

    Ok(())
}

#[laravel::test]
async fn deleting_an_account_takes_its_friendships_blocks_and_requests_with_it(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola, kari, pia) = (
            site.person("mari").await?,
            site.person("ola").await?,
            site.person("kari").await?,
            site.person("pia").await?,
        );
        site.befriend(&mari, &ola).await;
        site.post(&mari, "/friends", json!({ "username": kari.username() }))
            .await
            .assert_status(201);
        site.post(&pia, "/friends", json!({ "username": mari.username() }))
            .await
            .assert_status(201);
        site.post(
            &mari,
            "/blocks",
            json!({ "username": site.person("bjorn").await?.username() }),
        )
        .await
        .assert_status(201);
        site.post(&kari, "/blocks", json!({ "username": mari.username() }))
            .await
            .assert_status(201);

        mari.user.clone().erase().await?;

        let id = mari.id();
        let left = db::query!(
            "SELECT (SELECT count(*) FROM friendships WHERE requester_id = {id} OR addressee_id = {id})
                  + (SELECT count(*) FROM blocks WHERE blocker_id = {id} OR blocked_id = {id})"
        )
        .select_one_as::<i64>()
        .await?
        .unwrap_or_default();
        assert_eq!(left, 0, "{mount:?}");
        for person in [&ola, &kari, &pia] {
            assert_eq!(friendships(&site, person).await.len(), 0);
            assert_eq!(
                badges(&site, person).await,
                json!({ "friend_requests": 0, "shared_trips": 0 })
            );
        }
        // The one who blocked her has no block of her left to read either.
        assert_eq!(site.get(&kari, "/blocks").await.json()["blocks"], json!([]));
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// What ending a friendship leaves behind
// ---------------------------------------------------------------------------------------------

/// How many cuts, and how many cells of cuts, the trip `uuid` has stored for its friends' lists.
async fn stored_cuts(uuid: &str) -> (i64, i64) {
    let cuts =
        db::query!("SELECT count(*) FROM trip_cuts c JOIN trips t ON t.id = c.trip_id WHERE t.uuid::text = {uuid}")
            .select_one_as::<i64>()
            .await
            .expect("a count")
            .unwrap_or_default();
    let cells = db::query!(
        "SELECT count(*) FROM trip_cut_cells c JOIN trips t ON t.id = c.trip_id WHERE t.uuid::text = {uuid}"
    )
    .select_one_as::<i64>()
    .await
    .expect("a count")
    .unwrap_or_default();

    (cuts, cells)
}

/// A walk of `owner`, shared by name with the friendship `friendship`, hiding `hide` metres.
async fn shared_with_friend(site: &Site<'_>, owner: &Person, friendship: u64, hide: u32) -> String {
    let uuid = site.ended_walk(owner, 120).await;
    site.post(
        owner,
        &format!("/trips/{uuid}/shares"),
        json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": hide }),
    )
    .await
    .assert_status(201);

    uuid
}

#[laravel::test]
async fn the_cuts_only_a_friendships_shares_kept_go_when_it_is_removed_blocked_or_deleted(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola, kari, pia) = (
            site.person("mari").await?,
            site.person("ola").await?,
            site.person("kari").await?,
            site.person("pia").await?,
        );
        let (with_ola, with_kari, with_pia) = (
            site.befriend(&mari, &ola).await,
            site.befriend(&kari, &mari).await,
            site.befriend(&pia, &mari).await,
        );

        // One trip for each way a friendship ends, shared by name; and one shared with everyone as well, and
        // one shared by name and with everyone at the same distance: those cuts are still wanted.
        let by_removal = shared_with_friend(&site, &mari, with_ola, 200).await;
        let by_block = shared_with_friend(&site, &mari, with_kari, 200).await;
        let by_deletion = shared_with_friend(&site, &mari, with_pia, 200).await;
        let for_everyone = site.ended_walk(&mari, 120).await;
        site.post(
            &mari,
            &format!("/trips/{for_everyone}/shares"),
            json!({ "kind": "all_friends", "hide_ends_m": 500 }),
        )
        .await
        .assert_status(201);
        let both = shared_with_friend(&site, &mari, with_ola, 300).await;
        site.post(
            &mari,
            &format!("/trips/{both}/shares"),
            json!({ "kind": "all_friends", "hide_ends_m": 300 }),
        )
        .await
        .assert_status(201);

        for uuid in [&by_removal, &by_block, &by_deletion, &for_everyone, &both] {
            let (cuts, cells) = stored_cuts(uuid).await;
            assert_eq!(cuts, 1, "{mount:?} {uuid}: a cut for the share");
            assert!(cells > 0, "{mount:?} {uuid}: and its cells");
        }

        // Ola is removed: the trip only shared with her loses its cut, the others keep theirs.
        site.delete(&mari, &format!("/friends/{with_ola}"))
            .await
            .assert_status(204);
        assert_eq!(stored_cuts(&by_removal).await, (0, 0), "{mount:?} removed");
        assert_eq!(
            stored_cuts(&for_everyone).await.0,
            1,
            "{mount:?} the share with everyone still has its cut"
        );
        assert_eq!(
            stored_cuts(&both).await.0,
            1,
            "{mount:?} the share with everyone at that distance needs it"
        );
        assert!(stored_cuts(&both).await.1 > 0);

        // Kari blocks Mari.
        site.post(&kari, "/blocks", json!({ "username": mari.username() }))
            .await
            .assert_status(201);
        assert_eq!(stored_cuts(&by_block).await, (0, 0), "{mount:?} blocked");

        // Pia's account is deleted.
        pia.user.clone().erase().await?;
        assert_eq!(stored_cuts(&by_deletion).await, (0, 0), "{mount:?} deleted");
        assert_eq!(stored_cuts(&for_everyone).await.0, 1, "{mount:?} still wanted");
    }

    Ok(())
}

/// A block refuses before anything else is looked at: with a block and a request from the other side both stored (what
/// a block racing a request leaves), asking is refused and the request is not accepted by it.
#[laravel::test]
async fn a_block_beats_a_request_waiting_from_the_other_side(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);
    let (m, o) = (mari.id() as i64, ola.id() as i64);
    db::query!(
        "INSERT INTO friendships (requester_id, addressee_id, state, created_at, updated_at)
         VALUES ({o}, {m}, 'pending', now(), now())"
    )
    .statement()
    .await?;
    db::query!("INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ({m}, {o}, now())")
        .statement()
        .await?;

    let asked = site
        .post(&mari, "/friends", json!({ "username": ola.username() }))
        .await;
    assert_refused(&asked, "username", UNAVAILABLE, "the blocker asks");
    let asked = site
        .post(&ola, "/friends", json!({ "username": mari.username() }))
        .await;
    assert_refused(&asked, "username", UNAVAILABLE, "the blocked asks");

    let state = db::query!("SELECT state FROM friendships WHERE requester_id = {o} AND addressee_id = {m}")
        .select_one_as::<String>()
        .await?;
    assert_eq!(state.as_deref(), Some("pending"), "nothing accepted it");

    Ok(())
}

/// The pair lock of asking and blocking says "no" when one of the two accounts is gone by the time it is taken (an
/// account deleted between the lookup and the lock), and the two refusals that follow are the one refusal. The
/// moment between the two statements cannot be made in a test, which runs in one transaction; this is the lock's
/// own answer, which both callers turn into `Unavailable` and `None`.
#[laravel::test]
async fn the_pair_lock_says_no_when_one_account_is_gone(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);

    assert!(app::models::lock_pair(mari.id(), ola.id() as i64).await?);
    assert!(app::models::lock_pair(ola.id(), mari.id() as i64).await?);
    assert!(
        !app::models::lock_pair(mari.id(), 9_999_999).await?,
        "an account that is not there"
    );
    assert!(!app::models::lock_pair(9_999_999, ola.id() as i64).await?);

    Ok(())
}

#[laravel::test]
async fn activity_is_private_current_and_independent_of_the_two_badges(app: Application) -> laravel::Result<()> {
    let api = Site::on(&app, Mount::Api);
    let web = Site::on(&app, Mount::Account);
    let a = api.person("anna").await?;
    let b = api.person("bjorn").await?;
    let c = api.person("cato").await?;
    app.get("/account/activity").await.assert_status(401);
    app.get("/api/activity")
        .header("accept", "application/json")
        .await
        .assert_status(401);
    api.get(&a, "/activity").await.assert_ok();
    for _ in 0..2 {
        api.post(&a, "/friends", json!({"username":b.username()})).await;
    }
    let activity = web.get(&b, "/activity").await;
    activity.assert_ok();
    assert_private(&activity, "the recipient's activity");
    let feed = activity.json();
    let item = &feed["items"][0];
    assert_eq!(feed["items"].as_array().unwrap().len(), 1);
    assert_eq!(item["kind"], "request");
    assert_eq!(item["read"], false);
    let read = format!("/activity/{}/read", item["id"]);
    for who in [&a, &c] {
        assert_eq!(web.get(who, "/activity").await.json()["items"], json!([]));
        web.post(who, &read, json!({})).await.assert_status(404);
    }
    for _ in 0..2 {
        web.post(&b, &read, json!({})).await.assert_status(204);
    }
    assert_eq!(web.get(&b, "/activity").await.json()["items"][0]["read"], true);
    assert_eq!(badges(&web, &b).await["friend_requests"], 1);
    api.post(&b, "/friends", json!({"username":a.username()}))
        .await
        .assert_status(201);
    assert_eq!(web.get(&b, "/activity").await.json()["items"], json!([]));
    web.post(&b, &read, json!({})).await.assert_status(404);
    assert_eq!(web.get(&a, "/activity").await.json()["items"][0]["kind"], "accepted");
    web.post(&b, "/blocks", json!({"username":a.username()}))
        .await
        .assert_status(201);
    assert_eq!(web.get(&a, "/activity").await.json()["items"], json!([]));
    Ok(())
}

#[laravel::test]
async fn an_older_finder_cannot_acknowledge_a_later_share_or_undo_a_newer_tab(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let a = site.person("anna").await?;
    let b = site.person("bjorn").await?;
    site.befriend(&a, &b).await;
    let mut times = vec![];
    for _ in 0..2 {
        let trip = site.ended_walk(&a, 20).await;
        site.post(&a, &format!("/trips/{trip}/shares"), json!({"kind":"all_friends"}))
            .await
            .assert_status(201);
        times.push(
            site.get(&b, "/trips/shared").await.json()["seen_through"]
                .as_i64()
                .unwrap(),
        );
        app.travel(2.seconds());
    }
    // A valid receipt for a different account is not an acknowledgement.
    app.post("/account/trips/shared/seen")
        .acting_as(&a.user)
        .header("X-Seen-Through", times[0].to_string())
        .await
        .assert_status(422);
    for (index, count) in [(0, 1), (1, 0), (0, 0)] {
        app.post("/account/trips/shared/seen")
            .acting_as(&b.user)
            .header("X-Seen-Through", times[index].to_string())
            .await
            .assert_status(204);
        assert_eq!(badges(&site, &b).await["shared_trips"], count);
    }
    Ok(())
}

#[laravel::test]
async fn activity_pages_are_bounded_and_keep_their_place_across_a_new_request(app: Application) -> laravel::Result<()> {
    let web = Site::on(&app, Mount::Account);
    let viewer = web.person("viewer").await?;
    let id = viewer.id();
    db::query!(
        "WITH peers AS (
            INSERT INTO users (username,email,name,password,created_at,updated_at)
            SELECT 'sender_'||i, 'sender_'||i||'@example.com','Synthetic','unused',now(),now()
            FROM generate_series(1,21) i RETURNING id
        )
        INSERT INTO friendships(requester_id,addressee_id,created_at,updated_at)
        SELECT id,{id},now(),now() FROM peers"
    )
    .statement()
    .await?;
    let first = web.get(&viewer, "/activity").await.json();
    assert_eq!(first["items"].as_array().unwrap().len(), 20);
    assert_eq!(first["items"][19]["id"], first["next"]);
    let newer = web.person("newer").await?;
    web.post(&newer, "/friends", json!({"username":viewer.username()}))
        .await
        .assert_status(201);
    let last = web
        .get(&viewer, &format!("/activity?before={}", first["next"]))
        .await
        .json();
    assert_eq!(last["items"].as_array().unwrap().len(), 1);
    assert!(last["items"][0]["id"].as_i64() < first["next"].as_i64());
    assert!(last["next"].is_null());
    web.get(&viewer, "/activity?before=-1").await.assert_status(422);
    Ok(())
}

#[laravel::test]
async fn a_grant_committed_while_the_finder_waits_for_a_connection_is_seen_with_the_list(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let sender = site.person("sender").await?;
    let viewer = site.person("viewer").await?;
    let pair = site.befriend(&sender, &viewer).await;
    let waiting = laravel::now().timestamp();
    shared_with_friend(&site, &sender, pair, 0).await;
    let read = app::models::shared_with(viewer.id(), Some(waiting), 100, None, false).await?;
    assert_eq!(read.trips.len(), 1);
    let through = read.through_at.unwrap();
    assert!(through > waiting);
    app::models::mark_seen_through(viewer.id(), through).await?;
    assert_eq!(badges(&site, &viewer).await["shared_trips"], 0);
    Ok(())
}
