//! The world the policy tests read from: one owner, two finished trips of hers, and everyone who may or may not
//! read them (`tests/sharing.rs`, `tests/trip_pages.rs`).
//!
//! | Who | Trip `a` | Trip `b` |
//! | --- | --- | --- |
//! | `owner` | all of it | all of it |
//! | `f1`, a friend | a `friend` share: hides 200 m, GPX allowed | the `all_friends` share: hides 500 m, no GPX |
//! | `f2`, a friend | **nothing shared** | the `all_friends` share |
//! | `f3`, a friend | nothing shared | a `friend` share (hides 200 m, GPX) **and** the `all_friends` one: the friend's own wins |
//! | `former`, once a friend | a `friend` share, ended with the friendship | the `all_friends` share, no longer theirs |
//! | `blocked`, blocked by the owner | a `friend` share, ended by the block | likewise |
//! | `blocker`, who blocked the owner | a `friend` share, ended by the block | likewise |
//! | `pending`, asked by the owner, not yet accepted | nothing | nothing (the `all_friends` share does not reach a request) |
//! | `asking`, who asked the owner, not yet accepted | nothing | nothing |
//! | `stranger` | nothing | nothing |
//!
//! And on trip `a` the codes: `link` (hides 200 m, GPX, 30 days), `day_link` (hides 500 m, no GPX, one day),
//! `withdrawn` (made, then withdrawn) and `view` (ten minutes, the whole trip, no GPX). Every trip is the
//! `walk` of 200 points.

use super::people::{POINTS, Person, Site};
use serde_json::json;

pub struct World {
    pub owner: Person,
    pub f1: Person,
    pub f2: Person,
    pub f3: Person,
    pub former: Person,
    pub blocked: Person,
    pub blocker: Person,
    pub pending: Person,
    pub asking: Person,
    pub stranger: Person,
    pub a: String,
    pub b: String,
    pub link: String,
    pub day_link: String,
    pub withdrawn: String,
    pub view: String,
    /// The friendship ids, in the order `f1`, `f2`, `f3`, `former`.
    pub friendships: [u64; 4],
}

impl World {
    pub async fn build(site: &Site<'_>) -> laravel::Result<World> {
        let owner = site.person("mari").await?;
        let f1 = site.person("fred").await?;
        let f2 = site.person("frida").await?;
        let f3 = site.person("finn").await?;
        let former = site.person("fjor").await?;
        let blocked = site.person("bjorn").await?;
        let blocker = site.person("berit").await?;
        let stranger = site.person("sigrid").await?;
        let pending = site.person("pelle").await?;
        let asking = site.person("petra").await?;

        // Two requests that nobody accepts, one each way: a request is not a friendship.
        site.post(&owner, "/friends", json!({ "username": pending.username() }))
            .await
            .assert_status(201);
        site.post(&asking, "/friends", json!({ "username": owner.username() }))
            .await
            .assert_status(201);

        let friendships = [
            site.befriend(&owner, &f1).await,
            site.befriend(&owner, &f2).await,
            site.befriend(&owner, &f3).await,
            site.befriend(&owner, &former).await,
        ];
        let blocked_friendship = site.befriend(&owner, &blocked).await;
        let blocker_friendship = site.befriend(&owner, &blocker).await;

        let a = site.ended_walk(&owner, POINTS).await;
        let b = site.ended_walk(&owner, POINTS).await;

        // Trip a: friend shares, and the friends who will lose them.
        for friendship in [friendships[0], friendships[3], blocked_friendship, blocker_friendship] {
            site.post(
                &owner,
                &format!("/trips/{a}/shares"),
                json!({ "kind": "friend", "friends": [friendship], "hide_ends_m": 200, "gpx": true }),
            )
            .await
            .assert_status(201);
        }
        // Trip b: every friend at 500 m with no GPX, and f3 on their own at 200 m with it.
        site.post(
            &owner,
            &format!("/trips/{b}/shares"),
            json!({ "kind": "all_friends", "hide_ends_m": 500, "gpx": false }),
        )
        .await
        .assert_status(201);
        site.post(
            &owner,
            &format!("/trips/{b}/shares"),
            json!({ "kind": "friend", "friends": [friendships[2]], "hide_ends_m": 200, "gpx": true }),
        )
        .await
        .assert_status(201);

        // The codes of trip a.
        let link = Self::code(
            site,
            &owner,
            &a,
            json!({ "kind": "link", "hide_ends_m": 200, "gpx": true, "expires_in_days": 30 }),
        )
        .await;
        let day_link = Self::code(
            site,
            &owner,
            &a,
            json!({ "kind": "link", "hide_ends_m": 500, "gpx": false, "expires_in_days": 1 }),
        )
        .await;
        let withdrawn_share = site
            .post(&owner, &format!("/trips/{a}/shares"), json!({ "kind": "link" }))
            .await;
        withdrawn_share.assert_status(201);
        let withdrawn = withdrawn_share.json()["shares"][0]["code"]
            .as_str()
            .expect("a code")
            .to_owned();
        let withdrawn_id = withdrawn_share.json()["shares"][0]["id"]
            .as_str()
            .expect("an id")
            .to_owned();
        site.delete(&owner, &format!("/trips/{a}/shares/{withdrawn_id}"))
            .await
            .assert_status(204);
        let view_answer = site.post(&owner, &format!("/trips/{a}/view"), json!({})).await;
        view_answer.assert_status(201);
        let view = view_answer.json()["code"].as_str().expect("a code").to_owned();

        // The friendships that end: removed, blocked by the owner, and the owner blocked by the friend.
        site.delete(&owner, &format!("/friends/{}", friendships[3]))
            .await
            .assert_status(204);
        site.post(&owner, "/blocks", json!({ "username": blocked.username() }))
            .await
            .assert_status(201);
        site.post(&blocker, "/blocks", json!({ "username": owner.username() }))
            .await
            .assert_status(201);

        Ok(World {
            owner,
            f1,
            f2,
            f3,
            former,
            blocked,
            blocker,
            pending,
            asking,
            stranger,
            a,
            b,
            link,
            day_link,
            withdrawn,
            view,
            friendships,
        })
    }

    async fn code(site: &Site<'_>, owner: &Person, trip: &str, body: serde_json::Value) -> String {
        let made = site.post(owner, &format!("/trips/{trip}/shares"), body).await;
        made.assert_status(201);

        made.json()["shares"][0]["code"].as_str().expect("a code").to_owned()
    }
}
