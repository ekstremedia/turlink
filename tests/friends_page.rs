//! The friends page, `/friends` (and `/nn/friends`, `/en/friends`, `/es/friends`): the account's friendships
//! and blocks as the page starts from them. It is in the `web` group behind `account_only`, so a guest goes to the login
//! page of the language, and what it answers is `private, no-store`.
//!
//! The page does nothing the JSON routes under `/account` do not: asking, accepting, removing and blocking are those
//! routes' (`tests/friends.rs` holds the rules and the one refusal, on both mounts). What is pinned here is what the page
//! **carries**: only the account's own two lists and the words, never a way to find another account, and nothing that
//! tells a blocked account that it was.

mod support;

use app::support::Locale;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Map, Value, json};
use support::people::*;

/// The texts the page needs from the server in every language: its own and the one refusal of an add, which is shown as
/// the server wrote it (`api.error.friend_unavailable`), never reworded by the page.
const WORDS: [&str; 4] = [
    "friends.title",
    "friends.add",
    "api.error.friend_unavailable",
    "nav.home_label",
];

#[laravel::test]
async fn the_page_is_the_accounts_own_in_every_language_and_no_cache_may_keep_it(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let mari = site.person("mari").await?;

    for locale in Locale::ALL {
        let page = app.get(locale.path("/friends")).acting_as(&mari.user).await;
        page.assert_ok()
            .assert_header_contains("cache-control", "private")
            .assert_header_contains("cache-control", "no-store")
            .assert_see_html(&format!(r#"<html lang="{}""#, locale.code()))
            .assert_see_html(&format!(r#"data-friends-viewer="{}""#, mari.user.id))
            // The lists are private to the account: a search engine keeps nothing of them.
            .assert_see(r#"name="robots""#);
        page.assert_inertia()
            .component("account/Friends")
            .equals("locale", locale.code())
            .equals("viewerId", mari.user.id)
            .has("languages")
            .has_count("friendships", 0)
            .has_count("blocks", 0)
            .satisfies("messages", |messages: Map<String, Value>| {
                WORDS
                    .iter()
                    .all(|key| messages.get(*key).and_then(Value::as_str) == Some(locale.t(key)))
            });
    }

    Ok(())
}

#[laravel::test]
async fn a_guest_is_sent_to_the_login_page_of_the_language(app: Application) -> laravel::Result<()> {
    for locale in Locale::ALL {
        app.get(locale.path("/friends"))
            .await
            .assert_redirect_to(locale.path("/login"));
    }

    Ok(())
}

#[laravel::test]
async fn the_page_starts_from_the_friendships_and_blocks_of_the_account_and_nobody_elses(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let mari = site.person("mari").await?;
    let fred = site.person("fred").await?;
    let petra = site.person("petra").await?;
    let pelle = site.person("pelle").await?;
    let bjorn = site.person("bjorn").await?;
    let stranger = site.person("sigrid").await?;
    let others = site.person("others_friend").await?;

    // One of each: a friend, a request this account got, one it made, and a block.
    let accepted = site.befriend(&mari, &fred).await;
    site.post(&petra, "/friends", json!({ "username": mari.username() }))
        .await
        .assert_status(201);
    site.post(&mari, "/friends", json!({ "username": pelle.username() }))
        .await
        .assert_status(201);
    site.post(&mari, "/blocks", json!({ "username": bjorn.username() }))
        .await
        .assert_status(201);
    // Somebody else's friendship, which this page must not carry.
    site.befriend(&stranger, &others).await;

    // The profile can show the count before the socket joins, without loading friendship details.
    for (viewer, waiting) in [(&mari, 1), (&petra, 0), (&fred, 0), (&pelle, 1)] {
        app.get("/profile")
            .acting_as(&viewer.user)
            .await
            .assert_inertia()
            .component("account/Profile")
            .equals("friendRequests", waiting)
            .missing("friendships");
    }

    let page = app.get("/friends").acting_as(&mari.user).await;
    page.assert_ok();
    let props = page.assert_inertia();
    props
        .has_count("friendships", 3)
        .has_count("blocks", 1)
        .satisfies("friendships", |list: Vec<Value>| {
            let by = |username: &str| list.iter().find(|item| item["user"]["username"] == username);
            let state = |username: &str| {
                by(username).map(|item| {
                    (
                        item["state"].as_str().unwrap_or("").to_owned(),
                        item["direction"].as_str().unwrap_or("").to_owned(),
                    )
                })
            };
            state(fred.username()) == Some(("accepted".into(), "outgoing".into()))
                && state(petra.username()) == Some(("pending".into(), "incoming".into()))
                && state(pelle.username()) == Some(("pending".into(), "outgoing".into()))
                && by(fred.username()).is_some_and(|item| item["id"] == accepted)
                && by(stranger.username()).is_none()
                && by(others.username()).is_none()
        })
        .satisfies("blocks", |list: Vec<Value>| {
            list.len() == 1 && list[0]["user"]["username"] == bjorn.username()
        });
    // A row is a name, a username and numbers: nobody else's email address is in the page (the account's own is in the
    // shared `auth` prop, as on every page).
    for other in [&fred, &petra, &pelle, &bjorn] {
        assert!(
            !page.text().contains(&other.user.email),
            "{} is in the page",
            other.user.email
        );
    }

    Ok(())
}

#[laravel::test]
async fn being_blocked_leaves_nothing_on_the_blockeds_page(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let mari = site.person("mari").await?;
    let berit = site.person("berit").await?;
    let pia = site.person("pia").await?;

    // Mari and Berit were friends; Berit blocks Mari. Pia and Mari never met. Mari's page must be the same for both:
    // no friendship, no block, and no sign that one of the two ended on the other's word.
    site.befriend(&mari, &berit).await;
    site.post(&berit, "/blocks", json!({ "username": mari.username() }))
        .await
        .assert_status(201);

    let page = app.get("/friends").acting_as(&mari.user).await;
    page.assert_ok();
    page.assert_inertia().has_count("friendships", 0).has_count("blocks", 0);
    assert!(
        !page.text().contains(berit.username()),
        "the blocker's username is on the blocked account's page"
    );
    // Everything the page carries besides the viewer's own account is the same as a stranger's page carries: the lists, the words
    // and the language links. The blocked account's page is no different from the page of someone who never met anyone.
    let strangers = app.get("/friends").acting_as(&pia.user).await;
    strangers.assert_ok();
    assert_eq!(
        carried(&page),
        carried(&strangers),
        "the blocked account's page differs from a stranger's"
    );
    // A request from the blocked account is the one refusal, and the same as asking a name that is not there.
    let refused = site
        .post(&mari, "/friends", json!({ "username": berit.username() }))
        .await;
    let unknown = site.post(&mari, "/friends", json!({ "username": "nobody_here" })).await;
    refused.assert_status(422);
    unknown.assert_status(422);
    assert_eq!(refused.json(), unknown.json());

    Ok(())
}

/// What the friends page carries for its viewer besides the viewer's own account: the two lists, the texts and the
/// language links.
fn carried(page: &TestResponse) -> Vec<Value> {
    let found = std::cell::RefCell::new(Vec::new());
    let inertia = page.assert_inertia();
    for prop in ["friendships", "blocks", "messages", "languages"] {
        inertia.satisfies(prop, |value: Value| {
            found.borrow_mut().push(value);
            true
        });
    }
    found.into_inner()
}

#[laravel::test]
async fn the_page_asks_nothing_about_a_username_by_itself(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let mari = site.person("mari").await?;
    let fred = site.person("fred").await?;

    // An address that names a username is no lookup: the page is the same and the lookup count is untouched.
    let page = app
        .get(format!("/friends?username={}", fred.username()))
        .acting_as(&mari.user)
        .await;
    page.assert_ok();
    page.assert_inertia().has_count("friendships", 0).has_count("blocks", 0);
    // The bucket of lookups was not touched: twenty asks are still all answered (none is a `429`).
    for _ in 0..20 {
        assert_ne!(
            site.post(&mari, "/friends", json!({ "username": "nobody_here" }))
                .await
                .status()
                .as_u16(),
            429
        );
    }

    Ok(())
}
