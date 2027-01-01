//! Favourite routes (`GET`, `POST`, `PUT` and `DELETE favourites`, `docs/app-api.md` "Favourite routes"), on both
//! mounts. The catalogue is made from a made-up source file the whole way: staged, derived, reviewed and published.

mod support;
#[path = "support/trails.rs"]
#[allow(dead_code)]
mod trails;

use std::fs;
use std::time::Duration;

use app::models::{MAX_FAVOURITES, User};
use app::support::route_catalogue::derive::derive;
use app::support::route_catalogue::draw::Ceilings;
use app::support::route_catalogue::gates::Gates;
use app::support::route_catalogue::outings::{Stored, lift, store, suspend};
use app::support::route_catalogue::publish::{self, Verdict};
use app::support::route_catalogue::review::{Document, Finish};
use app::support::route_catalogue::stage::stage;
use app::support::route_catalogue::{Limits, Source};
use laravel::db;
use laravel::str::Uuid;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::time::ToSpan;
use serde_json::{Value, json};
use support::people::*;
use trails::{CYCLE, FOOT, OTHER, SKI, Trail, on, walk, zipped};

/// The trail of the route at `at`, which is also its number.
fn trail(at: u32, name: &'static str) -> Trail {
    Trail { name, ..on(FOOT, at) }
}

/// A route nobody has reviewed; one that a reviewed outing is all of; one in two segments, of which its outing goes
/// over the first; and one without a name, called by its number.
fn every_trail() -> Vec<Trail> {
    let further = Trail {
        id: "s5b".to_owned(),
        course: vec![[262_550, 6_650_020], [262_600, 6_650_040]],
        ..trail(5, "Halvveisløypa")
    };

    vec![
        trail(1, "Aleineløypa"),
        trail(3, "Heile løypa"),
        trail(5, "Halvveisløypa"),
        further,
        trail(12, ""),
        on(SKI, 901),
        on(CYCLE, 902),
        on(OTHER, 903),
    ]
}

/// The public ids of what [`published`] made.
struct Catalogue {
    generation: i64,
    alone: Uuid,
    walked: Uuid,
    /// The outing that is all of `walked`.
    whole: Stored,
    partly: Uuid,
    /// The outing that is half of `partly`.
    half: Stored,
    numbered: Uuid,
}

async fn staged(trails: &[Trail], baseline: Option<i64>) -> i64 {
    let path = std::env::temp_dir().join(format!("favourites-{}.zip", Uuid::new_v4()));
    fs::write(&path, zipped(trails)).expect("an archive");
    let limits = Limits {
        retry_delay: Duration::ZERO,
        ..Limits::default()
    };
    let staged = stage(Source::File(path.clone()), &std::env::temp_dir(), limits, baseline).await;
    fs::remove_file(path).expect("the archive goes");
    let generation = staged.expect("staged").generation_id;
    derive(generation, Ceilings::default()).await.expect("derived");

    generation
}

/// Publishes a generation over whatever holds it.
async fn show(generation: i64) {
    let moment = laravel::now().timestamp();
    let ask = async |overridden: &[String]| {
        publish::publish(generation, overridden, "ticket 1", &Gates::default(), moment)
            .await
            .expect("a verdict")
    };
    let verdict = match ask(&[]).await {
        Verdict::Held { holds, .. } => ask(&holds).await,
        verdict => verdict,
    };
    assert!(matches!(verdict, Verdict::Published(_)), "{verdict:?}");
}

/// The public id of the route that the source's segment is on.
async fn route_id(generation: i64, segment: &str) -> Uuid {
    db::query!(
        "SELECT i.public_id FROM route_features f
           JOIN route_edges e ON e.generation_id = f.generation_id AND e.feature_id = f.id
           JOIN route_groups g ON g.generation_id = e.generation_id AND g.id = e.group_id
           JOIN route_identities i ON i.id = g.identity_id
          WHERE f.generation_id = {generation} AND f.local_id = {segment}"
    )
    .scalar::<Uuid>()
    .await
    .expect("a query")
    .expect("a route")
}

async fn reviewed(generation: i64, trail: &Trail, route: Uuid) -> Stored {
    let document = walk(trail, route, None, None);

    store(&document, generation, &Ceilings::default(), laravel::now().timestamp())
        .await
        .expect("stored")
}

async fn published() -> Catalogue {
    let generation = staged(&every_trail(), None).await;
    let walked = route_id(generation, "s3").await;
    let partly = route_id(generation, "s5").await;
    let whole = reviewed(generation, &trail(3, "Heile løypa"), walked).await;
    let half = reviewed(generation, &trail(5, "Halvveisløypa"), partly).await;
    show(generation).await;

    Catalogue {
        generation,
        alone: route_id(generation, "s1").await,
        walked,
        whole,
        partly,
        half,
        numbered: route_id(generation, "s12").await,
    }
}

/// The review of the outing that is all of `walked` is made anew today, and a new publication shows it, here of a
/// file that differs elsewhere.
async fn renewed(catalogue: &Catalogue) {
    let (outing, version) = (catalogue.whole.outing, catalogue.whole.version);
    let document = walk(&trail(3, "Heile løypa"), catalogue.walked, Some(outing), Some(version));
    let moment = laravel::now().timestamp();
    store(&document, catalogue.generation, &Ceilings::default(), moment)
        .await
        .expect("renewed");
    let mut trails = every_trail();
    trails.last_mut().expect("a trail").name = "Ein annan stad";
    show(staged(&trails, Some(catalogue.generation)).await).await;
}

async fn save(site: &Site<'_>, who: &Person, id: Uuid) -> TestResponse {
    site.send(Some(who), Method::Put, &format!("/favourites/{id}"), None)
        .await
}

async fn remove(site: &Site<'_>, who: &Person, id: Uuid) {
    let response = site.delete(who, &format!("/favourites/{id}")).await;
    response.assert_status(204);
    response.assert_header("cache-control", "private, no-store");
}

async fn move_to(site: &Site<'_>, who: &Person, ids: &[Uuid]) -> TestResponse {
    site.post(who, "/favourites", json!({ "ids": ids })).await
}

async fn list(site: &Site<'_>, who: &Person) -> Value {
    let response = site.get(who, "/favourites").await;
    response.assert_status(200);
    response.assert_header("cache-control", "private, no-store");

    response.json()
}

fn favourites(answer: &Value) -> &Vec<Value> {
    answer["favourites"].as_array().expect("a list")
}

fn ids(answer: &Value) -> Vec<String> {
    favourites(answer)
        .iter()
        .map(|favourite| favourite["id"].as_str().expect("an id").to_owned())
        .collect()
}

fn texts(ids: &[Uuid]) -> Vec<String> {
    ids.iter().map(ToString::to_string).collect()
}

fn refused(response: &TestResponse, status: u16, key: &str) {
    response.assert_status(status);
    response.assert_header("cache-control", "private, no-store");
    assert_eq!(response.json()["message"], key);
}

/// `count` favourites with ids of no route, written straight into the table.
async fn filled(user: &User, count: usize) {
    let (user, count) = (user.id, i64::try_from(count).expect("a few"));
    db::query!(
        "INSERT INTO route_favourites (user_id, public_id, created_at, updated_at)
         SELECT {user}, gen_random_uuid(), '2026-01-01', '2026-01-01' FROM generate_series(1, {count})"
    )
    .insert()
    .await
    .expect("filled");
}

async fn saved_by(user: &User) -> i64 {
    let user = user.id;
    db::query!("SELECT count(*) FROM route_favourites WHERE user_id = {user}")
        .scalar::<i64>()
        .await
        .expect("a query")
        .expect("a count")
}

#[laravel::test]
async fn a_guest_is_refused_on_every_route(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let one = format!("/favourites/{}", Uuid::new_v4());
        for (method, route, body) in [
            (Method::Get, "/favourites", None),
            (Method::Post, "/favourites", Some(json!({ "ids": [Uuid::new_v4()] }))),
            (Method::Put, one.as_str(), None),
            (Method::Delete, one.as_str(), None),
        ] {
            let response = site.send(None, method, route, body).await;
            refused(&response, 401, "api.error.unauthenticated");
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_saved_route_is_listed_with_its_row_and_removed_again(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        assert_eq!(list(&site, &mari).await, json!({ "favourites": [] }));

        let first = save(&site, &mari, catalogue.alone).await;
        first.assert_status(201);
        first.assert_header("cache-control", "private, no-store");
        let first = first.json();
        let row = &first["favourite"]["result"];
        assert_eq!(first["favourite"]["id"], catalogue.alone.to_string());
        assert_eq!(row["kind"], "route");
        assert_eq!(row["name"], "Aleineløypa");
        assert_eq!(row["activity"], "walking");
        assert!(row["drawing"].is_array() && row["bounds"].is_array(), "{row}");
        assert_eq!(first["notice"]["attribution"], "© Kartverket");

        // A repeat changes nothing, however much later.
        app.travel(1.hours());
        let again = save(&site, &mari, catalogue.alone).await;
        again.assert_status(200);
        assert_eq!(again.json(), first);

        save(&site, &mari, catalogue.numbered).await.assert_status(201);
        let answer = list(&site, &mari).await;
        assert_eq!(
            ids(&answer),
            texts(&[catalogue.numbered, catalogue.alone]),
            "newest first"
        );
        assert_eq!(favourites(&answer)[1], first["favourite"]);
        assert_eq!(answer["notice"], first["notice"]);
        let numbered = &favourites(&answer)[0];
        assert_eq!(numbered["result"]["number"], "12");
        assert!(
            numbered.get("gone").is_none() && numbered.get("number").is_none(),
            "{numbered}"
        );

        remove(&site, &mari, catalogue.alone).await;
        remove(&site, &mari, catalogue.alone).await;
        assert_eq!(ids(&list(&site, &mari).await), texts(&[catalogue.numbered]));
        app.travel_back();
    }

    Ok(())
}

#[laravel::test]
async fn the_row_says_what_a_search_says(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;
    move_to(
        &site,
        &mari,
        &[catalogue.alone, catalogue.walked, catalogue.half.outing],
    )
    .await
    .assert_status(200);

    let answer = list(&site, &mari).await;
    let around = app::support::route_catalogue::projection::to_longitude_latitude([262_500.0, 6_650_000.0]);
    let area = [around[0] - 0.05, around[1] - 0.02, around[0] + 0.05, around[1] + 0.02];
    let found = app.post("/api/routes/search").json(json!({ "box": area })).await.json();

    assert_eq!(favourites(&answer).len(), 3);
    for favourite in favourites(&answer) {
        let row = favourite["result"].clone();
        let mut hit = found["results"]
            .as_array()
            .expect("results")
            .iter()
            .find(|hit| hit["id"] == row["id"])
            .expect("in the search")
            .clone();
        for of_the_search in ["starts_inside", "marker", "part"] {
            hit.as_object_mut().expect("an object").remove(of_the_search);
        }
        assert_eq!(row, hit);
    }

    Ok(())
}

#[laravel::test]
async fn an_outing_that_is_all_of_its_route_is_the_same_favourite(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;

        let response = save(&site, &mari, catalogue.whole.outing).await;
        response.assert_status(201);
        let favourite = response.json()["favourite"].clone();
        assert_eq!(favourite["id"], catalogue.walked.to_string());
        assert_eq!(favourite["result"]["id"], catalogue.whole.outing.to_string());
        assert_eq!(favourite["result"]["covers_route"], true);

        save(&site, &mari, catalogue.walked).await.assert_status(200);
        assert_eq!(favourites(&list(&site, &mari).await), &[favourite]);

        // Either id removes it.
        remove(&site, &mari, catalogue.whole.outing).await;
        assert!(favourites(&list(&site, &mari).await).is_empty());
        save(&site, &mari, catalogue.walked).await.assert_status(201);
        remove(&site, &mari, catalogue.walked).await;
        assert!(favourites(&list(&site, &mari).await).is_empty());
    }

    Ok(())
}

#[laravel::test]
async fn two_outings_that_are_all_of_a_route_are_one_favourite(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    let back = Document {
        finish: Finish::ReturnSameWay,
        end: None,
        ..walk(&trail(3, "Heile løypa"), catalogue.walked, None, None)
    };
    let moment = laravel::now().timestamp();
    let second = store(&back, catalogue.generation, &Ceilings::default(), moment)
        .await
        .expect("stored");
    // A review is shown by the next publication, here of a file that differs elsewhere.
    let mut trails = every_trail();
    trails.last_mut().expect("a trail").name = "Ein annan stad";
    show(staged(&trails, Some(catalogue.generation)).await).await;
    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;

    let response = save(&site, &mari, second.outing).await;
    response.assert_status(201);
    let favourite = response.json()["favourite"].clone();
    assert_eq!(favourite["id"], catalogue.walked.to_string());
    // Of the two, the one that was made first stands for the route, whichever was pressed.
    assert_eq!(favourite["result"]["id"], catalogue.whole.outing.to_string());
    save(&site, &mari, catalogue.whole.outing).await.assert_status(200);
    assert_eq!(favourites(&list(&site, &mari).await), &[favourite]);

    // One that can be followed goes before one that cannot.
    suspend(catalogue.whole.outing, "ticket 2").await.expect("suspended");
    let answer = list(&site, &mari).await;
    assert_eq!(favourites(&answer)[0]["result"]["id"], second.outing.to_string());
    remove(&site, &mari, second.outing).await;
    assert!(favourites(&list(&site, &mari).await).is_empty());

    Ok(())
}

#[laravel::test]
async fn an_outing_of_a_part_is_a_favourite_beside_its_route(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    let site = Site::on(&app, Mount::Account);
    let mari = site.person("mari").await?;

    save(&site, &mari, catalogue.half.outing).await.assert_status(201);
    save(&site, &mari, catalogue.partly).await.assert_status(201);

    let answer = list(&site, &mari).await;
    let mut kept = ids(&answer);
    kept.sort();
    let mut wanted = texts(&[catalogue.half.outing, catalogue.partly]);
    wanted.sort();
    assert_eq!(kept, wanted);
    for favourite in favourites(&answer) {
        assert_eq!(favourite["result"]["id"], favourite["id"]);
    }

    // The route's star takes nothing from the outing's.
    remove(&site, &mari, catalogue.partly).await;
    assert_eq!(ids(&list(&site, &mari).await), texts(&[catalogue.half.outing]));

    Ok(())
}

#[laravel::test]
async fn a_lapsed_outing_leaves_the_route_and_a_lapsed_part_is_gone(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;
    move_to(&site, &mari, &[catalogue.whole.outing, catalogue.half.outing])
        .await
        .assert_status(200);

    // Suspended, the outing still stands for its route, as in the search.
    suspend(catalogue.whole.outing, "ticket 2").await.expect("suspended");
    let answer = list(&site, &mari).await;
    let row = &favourites(&answer)[0]["result"];
    assert_eq!(row["id"], catalogue.whole.outing.to_string());
    assert_eq!(row["follow_reason"], "catalogue.follow.suspended");

    lift(catalogue.whole.outing, "ticket 3").await.expect("lifted");

    // Expired, it covers nothing, and the route is shown. The part is still shown as itself.
    app.travel((181 * 24).hours());
    let answer = list(&site, &mari).await;
    let rows = favourites(&answer);
    assert_eq!(rows[0]["id"], catalogue.walked.to_string());
    assert_eq!(rows[0]["result"]["kind"], "route");
    assert_eq!(rows[0]["result"]["id"], catalogue.walked.to_string());
    assert_eq!(rows[1]["result"]["follow_reason"], "catalogue.follow.expired");

    // Once the source has changed under them, the outing that was saved under its own id is gone.
    let changed: Vec<Trail> = every_trail()
        .into_iter()
        .map(|mut trail| {
            match trail.id.as_str() {
                "s3" => trail.course = vec![[262_300, 6_650_000], [262_300, 6_650_060], [262_350, 6_650_020]],
                "s5" => trail.course = vec![[262_500, 6_650_000], [262_500, 6_650_060], [262_550, 6_650_020]],
                _ => {}
            }
            trail
        })
        .collect();
    show(staged(&changed, Some(catalogue.generation)).await).await;
    let answer = list(&site, &mari).await;
    let rows = favourites(&answer);
    assert_eq!(rows[0]["result"]["kind"], "route");
    assert_eq!(rows[1]["gone"], true);
    assert_eq!(rows[1]["name"], "Halvveisløypa");
    assert!(rows[1].get("result").is_none(), "{}", rows[1]);

    Ok(())
}

#[laravel::test]
async fn an_outing_saved_while_expired_is_one_favourite_with_its_route_once_renewed(
    app: Application,
) -> laravel::Result<()> {
    let catalogue = published().await;
    let (whole, walked) = (catalogue.whole.outing, catalogue.walked);
    let site = Site::on(&app, Mount::Api);
    let [mari, ola, kari] = [
        site.person("mari").await?,
        site.person("ola").await?,
        site.person("kari").await?,
    ];
    app.travel((181 * 24).hours());
    // Expired, the outing covers nothing: it is kept under its own id, and the route beside it is another.
    let first = save(&site, &mari, whole).await.json()["favourite"].clone();
    assert_eq!(first["id"], whole.to_string());
    save(&site, &ola, whole).await.assert_status(201);
    app.travel((181 * 24 + 1).hours());
    save(&site, &ola, walked).await.assert_status(201);
    // One row short of full, and two of the rows are about to be one favourite.
    filled(&kari.user, MAX_FAVOURITES - 2).await;
    save(&site, &kari, whole).await.assert_status(201);
    save(&site, &kari, walked).await.assert_status(201);

    renewed(&catalogue).await;

    for who in [&mari, &ola] {
        let answer = list(&site, who).await;
        assert_eq!(ids(&answer), texts(&[walked]));
        let row = &favourites(&answer)[0];
        assert_eq!(row["result"]["id"], whole.to_string());
        assert_eq!(row["saved_at"], first["saved_at"], "the earliest");
        for id in [walked, whole] {
            let again = save(&site, who, id).await;
            again.assert_status(200);
            assert_eq!(&again.json()["favourite"], row);
            move_to(&site, who, &[id]).await.assert_status(200);
        }
    }
    // Nothing is written by reading or by saving again.
    assert_eq!((saved_by(&mari.user).await, saved_by(&ola.user).await), (1, 2));

    // Either id takes all of it away, also the one that no row has.
    remove(&site, &mari, walked).await;
    assert_eq!(saved_by(&mari.user).await, 0);
    remove(&site, &ola, whole).await;
    assert_eq!(saved_by(&ola.user).await, 0);

    // What is one favourite counts once against the limit: 500 rows are 499 favourites.
    assert_eq!(saved_by(&kari.user).await, 500);
    save(&site, &kari, catalogue.alone).await.assert_status(201);
    let full = save(&site, &kari, catalogue.numbered).await;
    refused(&full, 422, "api.error.favourites_full");
    refused(
        &move_to(&site, &kari, &[catalogue.numbered]).await,
        422,
        "api.error.favourites_full",
    );
    // Removing that one favourite makes room for one.
    remove(&site, &kari, walked).await;
    move_to(&site, &kari, &[catalogue.numbered]).await.assert_status(200);
    assert_eq!(saved_by(&kari.user).await, 500);

    Ok(())
}

#[laravel::test]
async fn a_route_that_has_left_the_catalogue_keeps_its_name_and_can_be_removed(
    app: Application,
) -> laravel::Result<()> {
    let catalogue = published().await;
    let site = Site::on(&app, Mount::Account);
    let mari = site.person("mari").await?;
    move_to(&site, &mari, &[catalogue.numbered, catalogue.alone, catalogue.walked])
        .await
        .assert_status(200);

    let left: Vec<Trail> = every_trail()
        .into_iter()
        .filter(|trail| !["s1", "s12"].contains(&trail.id.as_str()))
        .collect();
    show(staged(&left, Some(catalogue.generation)).await).await;

    let answer = list(&site, &mari).await;
    let rows = favourites(&answer);
    assert_eq!(rows[0]["gone"], true);
    assert_eq!(rows[0]["number"], "12");
    assert!(rows[0].get("name").is_none(), "{}", rows[0]);
    assert_eq!(rows[1]["name"], "Aleineløypa");
    assert!(rows[2].get("gone").is_none(), "{}", rows[2]);
    assert!(answer["notice"].is_object());

    // What is gone can not be saved anew, and can be removed.
    save(&site, &mari, catalogue.alone).await.assert_status(404);
    remove(&site, &mari, catalogue.alone).await;
    assert_eq!(
        ids(&list(&site, &mari).await),
        texts(&[catalogue.numbered, catalogue.walked])
    );

    Ok(())
}

#[laravel::test]
async fn what_the_map_opens_and_no_search_lists_can_be_kept(app: Application) -> laravel::Result<()> {
    // A path with neither a name nor a number of its maintainer's, and a walk that is over water from end to end.
    let path = Trail {
        number: "F_14".to_owned(),
        ..trail(14, "")
    };
    let water = Trail {
        says: "<app:ruteFølger>VV</app:ruteFølger>",
        ..trail(15, "Testsundet")
    };
    let mut trails = every_trail();
    trails.extend([path, water]);
    let generation = staged(&trails, None).await;
    show(generation).await;
    let [path, water] = [route_id(generation, "s14").await, route_id(generation, "s15").await];
    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;

    let around = app::support::route_catalogue::projection::to_longitude_latitude([263_000.0, 6_650_000.0]);
    let area = [around[0] - 0.05, around[1] - 0.02, around[0] + 0.05, around[1] + 0.02];
    let found = app.post("/api/routes/search").json(json!({ "box": area })).await.json();
    let listed = found["results"].as_array().expect("results");
    assert!(!listed.is_empty());
    assert!(
        listed
            .iter()
            .all(|hit| hit["id"] != path.to_string() && hit["id"] != water.to_string()),
        "{found}"
    );

    save(&site, &mari, path).await.assert_status(201);
    save(&site, &mari, water).await.assert_status(201);
    let answer = list(&site, &mari).await;
    let rows = favourites(&answer);
    assert_eq!(rows[0]["result"]["crossing"], "all", "{}", rows[0]);
    assert_eq!(rows[0]["result"]["follow_reason"], "catalogue.follow.boat");
    assert_eq!(rows[1]["result"]["label"], "unnamed", "{}", rows[1]);

    // Gone from the catalogue, a path has nothing it was called.
    show(staged(&every_trail(), Some(generation)).await).await;
    let answer = list(&site, &mari).await;
    let rows = favourites(&answer);
    assert_eq!(rows[0]["name"], "Testsundet");
    assert_eq!(rows[1]["id"], path.to_string());
    assert_eq!(rows[1]["gone"], true);
    assert!(
        ["result", "name", "number"]
            .iter()
            .all(|key| rows[1].get(key).is_none()),
        "{}",
        rows[1]
    );

    Ok(())
}

#[laravel::test]
async fn a_kept_route_that_branches_says_that_it_can_be_followed_as_its_lines(app: Application) -> laravel::Result<()> {
    // Three ways from one place, beside a route that is one line.
    let hub = [263_000, 6_650_500];
    let arm = |at: u32, end: [u32; 2]| Trail {
        id: format!("s{at}"),
        course: vec![hub, end],
        ..trail(21, "Greinløypa")
    };
    let mut trails = every_trail();
    trails.extend([
        arm(21, [263_200, 6_650_500]),
        arm(22, [262_800, 6_650_500]),
        arm(23, [263_000, 6_650_700]),
    ]);
    let generation = staged(&trails, None).await;
    show(generation).await;
    let [branching, line] = [route_id(generation, "s21").await, route_id(generation, "s1").await];
    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;
    save(&site, &mari, line).await.assert_status(201);
    save(&site, &mari, branching).await.assert_status(201);

    let answer = list(&site, &mari).await;

    let [network, line] = [&favourites(&answer)[0]["result"], &favourites(&answer)[1]["result"]];
    assert_eq!(network["id"], branching.to_string());
    assert_eq!(network["follow"], false, "{network}");
    assert_eq!(network["follow_reason"], "catalogue.follow.network", "{network}");
    assert_eq!(network["follow_lines"], true, "{network}");
    assert_eq!(
        (&line["follow"], line.get("follow_lines")),
        (&json!(true), None),
        "{line}"
    );

    Ok(())
}

#[laravel::test]
async fn only_what_the_catalogue_shows_can_be_saved(app: Application) -> laravel::Result<()> {
    published().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let trip = site.ended_walk(&mari, 5).await;
        for id in [Uuid::new_v4().to_string(), trip, "nonsense".to_owned()] {
            let response = site
                .send(Some(&mari), Method::Put, &format!("/favourites/{id}"), None)
                .await;
            response.assert_status(404);
            response.assert_header("cache-control", "private, no-store");
        }
        site.delete(&mari, "/favourites/nonsense").await.assert_status(404);
        assert_eq!(saved_by(&mari.user).await, 0);
    }

    Ok(())
}

#[laravel::test]
async fn an_account_reads_and_changes_its_own_alone(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);
        save(&site, &mari, catalogue.alone).await.assert_status(201);

        assert!(favourites(&list(&site, &ola).await).is_empty());
        remove(&site, &ola, catalogue.alone).await;
        assert_eq!(saved_by(&mari.user).await, 1);
        // The same route is each account's own.
        save(&site, &ola, catalogue.alone).await.assert_status(201);
    }

    Ok(())
}

#[laravel::test]
async fn an_account_has_at_most_five_hundred(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        filled(&mari.user, MAX_FAVOURITES - 2).await;

        // Three would be one too many, so none is saved.
        let over = move_to(&site, &mari, &[catalogue.alone, catalogue.partly, catalogue.numbered]).await;
        refused(&over, 422, "api.error.favourites_full");
        assert_eq!(over.json()["errors"]["ids"], json!(["api.error.favourites_full"]));
        assert_eq!(saved_by(&mari.user).await, 498);

        move_to(&site, &mari, &[catalogue.alone, catalogue.partly])
            .await
            .assert_status(200);
        assert_eq!(saved_by(&mari.user).await, 500);
        let full = save(&site, &mari, catalogue.numbered).await;
        refused(&full, 422, "api.error.favourites_full");
        assert_eq!(full.json()["errors"]["id"], json!(["api.error.favourites_full"]));

        // A full list takes a repeat, and has room again after a removal.
        save(&site, &mari, catalogue.alone).await.assert_status(200);
        move_to(&site, &mari, &[catalogue.alone]).await.assert_status(200);
        remove(&site, &mari, catalogue.partly).await;
        save(&site, &mari, catalogue.numbered).await.assert_status(201);
    }

    Ok(())
}

#[laravel::test]
async fn many_are_saved_in_the_order_given_and_the_unknown_answered_back(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        let unknown = Uuid::new_v4();

        let response = move_to(
            &site,
            &mari,
            &[
                catalogue.numbered,
                catalogue.whole.outing,
                unknown,
                catalogue.walked,
                catalogue.half.outing,
                catalogue.alone,
            ],
        )
        .await;
        response.assert_status(200);
        response.assert_header("cache-control", "private, no-store");
        assert_eq!(response.json(), json!({ "gone": [unknown] }));
        let wanted = [
            catalogue.numbered,
            catalogue.walked,
            catalogue.half.outing,
            catalogue.alone,
        ];
        let answer = list(&site, &mari).await;
        assert_eq!(ids(&answer), texts(&wanted));

        // Again, and a newer one first: what was saved keeps its time and place.
        app.travel(1.hours());
        let again = move_to(&site, &mari, &[catalogue.partly, catalogue.alone]).await;
        assert_eq!(again.json(), json!({ "gone": [] }));
        let after = list(&site, &mari).await;
        assert_eq!(ids(&after)[0], catalogue.partly.to_string());
        assert_eq!(&favourites(&after)[1..], favourites(&answer).as_slice());
        app.travel_back();
    }

    Ok(())
}

#[laravel::test]
async fn a_list_that_is_no_list_of_ids_is_refused(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;
    let many: Vec<Uuid> = (0..=MAX_FAVOURITES).map(|_| Uuid::new_v4()).collect();
    for (body, path, key) in [
        (json!({}), "ids", "api.error.required"),
        (json!({ "ids": "one" }), "ids", "api.error.invalid"),
        (json!({ "ids": [Uuid::new_v4(), "one"] }), "ids.1", "api.error.invalid"),
        (json!({ "ids": many }), "ids", "api.error.out_of_range"),
    ] {
        let response = site.post(&mari, "/favourites", body.clone()).await;
        refused(&response, 422, key);
        assert_eq!(response.json()["errors"][path], json!([key]), "{body}");
    }

    Ok(())
}

#[laravel::test]
async fn without_a_catalogue_nothing_is_called_gone_and_removing_works(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;
    let unpublished = Uuid::new_v4();
    refused(
        &save(&site, &mari, unpublished).await,
        503,
        "api.error.catalogue_unavailable",
    );

    let catalogue = published().await;
    move_to(&site, &mari, &[catalogue.alone, catalogue.walked])
        .await
        .assert_status(200);
    publish::close("ticket 3").await.expect("closed");

    for response in [
        site.get(&mari, "/favourites").await,
        save(&site, &mari, catalogue.alone).await,
        move_to(&site, &mari, &[catalogue.partly]).await,
    ] {
        refused(&response, 503, "api.error.catalogue_unavailable");
    }
    // An outing's id is resolved only while the catalogue can be read: a `204`, and the route's row stays.
    remove(&site, &mari, catalogue.whole.outing).await;
    assert_eq!(saved_by(&mari.user).await, 2);
    // The id a row is kept under needs no catalogue.
    remove(&site, &mari, catalogue.alone).await;
    remove(&site, &mari, catalogue.walked).await;
    assert_eq!(saved_by(&mari.user).await, 0);
    // Someone with none is told so, whatever the catalogue does.
    let ola = site.person("ola").await?;
    assert_eq!(list(&site, &ola).await, json!({ "favourites": [] }));

    Ok(())
}

#[laravel::test]
async fn closed_a_favourite_listed_under_another_id_than_its_row_stays(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    let site = Site::on(&app, Mount::Api);
    let mari = site.person("mari").await?;
    app.travel((181 * 24).hours());
    save(&site, &mari, catalogue.whole.outing).await.assert_status(201);
    renewed(&catalogue).await;
    let listed = list(&site, &mari).await;
    assert_eq!(ids(&listed), texts(&[catalogue.walked]));

    // The only row has the outing's id, and which route that is cannot be read now.
    publish::close("ticket 3").await.expect("closed");
    remove(&site, &mari, catalogue.walked).await;
    assert_eq!(saved_by(&mari.user).await, 1);

    publish::reopen("ticket 4").await.expect("reopened");
    assert_eq!(list(&site, &mari).await["favourites"], listed["favourites"]);

    Ok(())
}

#[laravel::test]
async fn the_favourites_go_with_the_account(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    let site = Site::on(&app, Mount::Api);
    let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);
    save(&site, &mari, catalogue.alone).await.assert_status(201);
    save(&site, &ola, catalogue.alone).await.assert_status(201);

    site.send(
        Some(&mari),
        Method::Delete,
        "/me",
        Some(json!({ "password": test_password() })),
    )
    .await
    .assert_status(204);

    assert_eq!(saved_by(&mari.user).await, 0);
    assert_eq!(saved_by(&ola.user).await, 1);

    Ok(())
}

#[laravel::test]
async fn each_mount_counts_its_writes(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let mari = site.person("mari").await?;
        for _ in 0..10 {
            move_to(&site, &mari, &[catalogue.alone]).await.assert_status(200);
        }
        refused(
            &move_to(&site, &mari, &[catalogue.alone]).await,
            429,
            "account.error.throttled",
        );
        // Another route has its own count.
        save(&site, &mari, catalogue.alone).await.assert_status(200);
    }

    Ok(())
}

/// A published version and no reference to a private or recorded walk.
async fn contribution(owner: u64, name: &str) -> laravel::Result<(Uuid, i64)> {
    let id = Uuid::new_v4();
    let folded = app::support::route_catalogue::fold::fold(name);
    db::query!("INSERT INTO contributed_routes (id,owner_id) VALUES({id},{owner})")
        .statement()
        .await?;
    let snapshot = json!({
        "title": name, "author":null, "grade":"easy", "activity":"walking", "distance_m":1112, "access":"",
        "description":"Synthetic trail", "licence":"CC0", "months":[], "suitable":[], "places":[], "changes":"",
        "finish":"return_same_way", "checks":["private review"], "segments":[[[10,60,null],[10.01,60,null]]]
    })
    .to_string();
    let version = db::query!(
        "INSERT INTO contributed_route_versions
        (route_id, revision, snapshot, title, folded, activity, geom, preview, follow_line, status, locale, terms)
        VALUES ({id},1,{snapshot}::jsonb,{name},{folded},'walking',
            ST_GeomFromText('LINESTRING(10 60,10.01 60)',4326),'[[10,60],[10.01,60]]',
            '[[10,60,null],[10.01,60,null]]','accepted','nb','test') RETURNING id"
    )
    .scalar::<i64>()
    .await?
    .unwrap();
    db::query!(
        "UPDATE contributed_routes SET latest_version = {version}, published_version = {version} WHERE id = {id}"
    )
    .statement()
    .await?;
    Ok((id, version))
}

#[laravel::test]
async fn community_route_is_searchable_followable_and_saved_without_a_catalogue(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("mari").await?;
    let reader = site.person("kari").await?;
    let (id, version) = contribution(owner.user.id, "Tur ved sjøen").await?;
    let nearby = async |source: &str| {
        app.post("/api/routes/search")
            .json(json!({"source":source,"box":[9.95,59.95,10.05,60.05]}))
            .await
    };
    let search = nearby("all").await;
    search.assert_status(200);
    search.assert_header("cache-control", "private, no-store");
    let row = &search.json()["results"][0];
    assert_eq!(row["walker_path"], json!([[10.0, 60.0], [10.01, 60.0]]));
    assert_eq!(row["community_revision"], version.to_string());
    assert_eq!(row["id"], id.to_string());
    let url = format!("/api/routes/{id}");
    let preview = app.get(&url).await;
    preview.assert_status(200);
    preview.assert_header("cache-control", "private, no-store");
    let preview = preview.json();
    assert_eq!(row["walker_path"], preview["preview"]["lines"][0]);
    assert!(preview["result"].get("walker_path").is_none());
    assert_eq!((&row["follow"], row.get("follow_lines")), (&json!(true), None), "{row}");
    assert_eq!(preview["community"]["description"], "Synthetic trail");
    assert!(preview["community"]["author"].is_null());
    assert!(preview["community"].get("can_contact").is_none());
    for private in ["checks", "segments", "owner_id", "private review"] {
        assert!(!preview.to_string().contains(private));
        assert!(!row.to_string().contains(private));
    }
    app.get(format!("{url}?revision=99{version}")).await.assert_status(409);
    let follow = app.get(format!("{url}/geometry?revision={version}")).await.json();
    assert_eq!(follow["line"], json!([[10.0, 60.0], [10.01, 60.0], [10.0, 60.0]]));
    assert_eq!(follow["turns_at"], 1);
    app.get(format!("{url}/line?revision={version}"))
        .await
        .assert_status(200);
    save(&site, &reader, id).await.assert_status(201);
    let saved = list(&site, &reader).await;
    let result = &favourites(&saved)[0]["result"];
    assert_eq!(result["community_revision"], version.to_string());
    assert!(result.get("walker_path").is_none());
    db::query!("UPDATE contributed_routes SET withdrawn = true WHERE id = {id}")
        .statement()
        .await?;
    // With the national catalogue unavailable, a search of both sources cannot confirm an empty result.
    refused(&nearby("all").await, 503, "api.error.catalogue_unavailable");
    let walkers = nearby("walkers").await;
    walkers.assert_ok();
    assert_eq!(walkers.json()["results"], json!([]));
    assert_eq!(app.get("/api/routes/walkers").await.json(), json!({"routes":[]}));
    for path in [
        url.clone(),
        format!("{url}/geometry?revision={version}"),
        format!("{url}/line?revision={version}"),
    ] {
        app.get(path).await.assert_status(404);
    }
    let gone = list(&site, &reader).await;
    assert_eq!(favourites(&gone)[0]["gone"], true);
    assert!(favourites(&gone)[0].get("name").is_none());
    remove(&site, &reader, id).await;
    Ok(())
}

#[laravel::test]
async fn community_reports_require_a_live_version_and_public_review(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("mari").await?.user.id;
    let (id, version) = contribution(owner, "Testtur").await?;
    let target = format!("community:{version}");
    let url = format!("/api/routes/{id}/reports?revision={version}");
    let today = app::support::route_catalogue::review::day(laravel::now().timestamp()).to_string();
    db::query!(
        "INSERT INTO route_reports(id,owner_id,route_id,target,category,message,observed_on,locale,status,expires_on)
        SELECT gen_random_uuid(),{owner},{id},t,c,m,{today}::date,'nb',s,d FROM (VALUES
        ({target},'info','Show','accepted',{today}::date), ({target},'privacy','Secret','accepted',NULL),
        ({target},'danger','Pending','pending',NULL),({target},'danger','Expired','accepted',{today}::date - 1),
        ('community:stale','info','Old path','accepted',NULL)) AS r(t,c,m,s,d)"
    )
    .statement()
    .await?;
    let reports = app.get(&url).await;
    reports.assert_status(200);
    reports.assert_header("cache-control", "private, no-store");
    let rows = reports.json();
    assert_eq!(rows["reports"].as_array().unwrap().len(), 1);
    assert_eq!(rows["reports"][0]["message"], "Show");
    assert!(rows["reports"][0].get("owner_id").is_none());
    db::query!("UPDATE users SET banned_at=now() WHERE id = {owner}")
        .statement()
        .await?;
    app.get(&url).await.assert_status(404);
    Ok(())
}

#[laravel::test]
async fn community_name_matches_precede_nearby_catalogue_rows_across_pages(app: Application) -> laravel::Result<()> {
    let catalogue = published().await;
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("mari").await?.user.id;
    let (id, _) = contribution(owner, "Tur til Aleineløypa").await?;
    let [x, y] = app::support::route_catalogue::projection::to_longitude_latitude([262100., 6650000.]);
    let query = async |source: &str, cursor: Option<String>| {
        let result = app
            .post("/api/routes/search")
            .json(json!({"source":source,"text":"Aleineløypa",
            "box":[x-0.02,y-0.02,x+0.02,y+0.02],"limit":1, "cursor":cursor}))
            .await;
        result.assert_status(200);
        result.json()
    };
    let first = query("all", None).await;
    assert_eq!(first["total"], 2);
    assert_eq!(first["in_area"], 1);
    assert_eq!(first["results"][0]["id"], id.to_string());
    assert_eq!(first["results"][0]["walker_elsewhere"], true);
    assert_eq!(first["results"][0]["walker_path"], json!([[10.0, 60.0], [10.01, 60.0]]));
    let next = query("all", Some(first["next_cursor"].as_str().unwrap().to_string())).await;
    assert_eq!(next["results"][0]["id"], catalogue.alone.to_string());
    assert!(next["results"][0].get("walker_path").is_none());
    assert!(next.get("next_cursor").is_none());
    let filtered = query("catalogue", None).await;
    assert_eq!(filtered["results"][0]["id"], catalogue.alone.to_string());
    assert!(filtered["results"][0].get("walker_path").is_none());
    assert_eq!(filtered["total"], 1);
    let walkers = query("walkers", None).await;
    assert_eq!(walkers["total"], 1);
    assert_eq!(walkers["results"][0]["walker_path"], first["results"][0]["walker_path"]);
    Ok(())
}

#[laravel::test]
async fn official_report_targets_survive_only_the_same_published_ground(app: Application) -> laravel::Result<()> {
    use app::support::community::report_target;
    let catalogue = published().await;
    let marked = catalogue.alone;
    let outing = catalogue.whole.outing;
    let version = app.get(format!("/api/routes/{marked}")).await.json()["revision"]
        .as_str()
        .unwrap()
        .to_owned();
    let key = report_target(marked, &version).await?;
    let reviewed = report_target(outing, &version).await?;
    assert!(key.starts_with("route:") && reviewed.starts_with("outing:"));
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("per").await?.user.id;
    db::query!(
        "INSERT INTO route_reports(id,owner_id,route_id,target,category,message,observed_on,locale,status)
       VALUES(gen_random_uuid(),{owner},{marked},{key},'obstruction','Fallen tree',CURRENT_DATE,'en','accepted'),
             (gen_random_uuid(),{owner},{outing},{reviewed},'danger','Bridge gone',CURRENT_DATE,'en','accepted')"
    )
    .statement()
    .await?;
    let url = format!("/api/routes/{marked}/reports");
    app.get(&url).await.assert_status(422);
    let reports = app.get(format!("{url}?revision={version}")).await.json();
    assert_eq!(reports["reports"][0]["message"], "Fallen tree");
    renewed(&catalogue).await;
    app.get(format!("{url}?revision={version}")).await.assert_status(409);
    assert_eq!(report_target(marked, "").await?, key);
    assert_ne!(report_target(outing, "").await?, reviewed);
    let current = app.get(format!("/api/routes/{marked}")).await.json()["revision"]
        .as_str()
        .unwrap()
        .to_owned();
    let url = format!("{url}?revision={current}");
    assert_eq!(app.get(&url).await.json()["reports"][0]["message"], "Fallen tree");

    // A mail about the report opens the map there, for whichever of them it is about.
    for id in [marked, outing] {
        let preview = app.get(format!("/api/routes/{id}")).await.json();
        assert_eq!(
            json!(app::support::community::bounds(id).await?),
            preview["result"]["bounds"]
        );
    }
    assert_eq!(app::support::community::bounds(Uuid::new_v4()).await?, None);

    // The outing was looked at again and goes the same way, so the bridge is still gone. Another way is not that one.
    let walked = format!("/api/routes/{outing}/reports?revision={current}");
    assert_eq!(app.get(&walked).await.json()["reports"][0]["message"], "Bridge gone");
    let there_and_back = Document {
        finish: Finish::ReturnSameWay,
        end: None,
        ..walk(&trail(3, "Heile løypa"), catalogue.walked, Some(outing), Some(2))
    };
    let another = store(
        &there_and_back,
        catalogue.generation,
        &Ceilings::default(),
        laravel::now().timestamp(),
    )
    .await
    .expect("another way");
    let review = another.review_id;
    let same = db::query!("SELECT reported_line({reviewed}) = reported_line('outing:' || {review}::bigint)")
        .scalar::<bool>()
        .await?;
    assert_eq!(same, Some(false));

    db::query!("UPDATE users SET banned_at=now() WHERE id = {owner}")
        .statement()
        .await?;
    assert_eq!(app.get(&url).await.json()["reports"], json!([]));
    Ok(())
}

#[laravel::test]
async fn community_moderation_gates_every_public_reader_and_stales_saved_cursors(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("mari").await?.user.id;
    let reader = site.person("per").await?;
    let (id, version) = contribution(owner, "Syntetisk sti").await?;
    let (visible, _) = contribution(reader.user.id, "Syntetisk runde").await?;
    let search = async |cursor: Option<String>| {
        app.post("/api/routes/search")
            .json(json!({
                "source":"walkers","limit":1,"text":"syntetisk","box":[9.9,59.9,10.1,60.1],"cursor":cursor,
            }))
            .await
    };
    let both = search(None).await.json();
    assert_eq!(both["total"], 2);
    let walkers = async || app.get("/api/routes/walkers").await.json()["routes"].clone();
    assert_eq!(walkers().await.as_array().unwrap().len(), 2);
    let cursor = both["next_cursor"].as_str().unwrap().to_owned();
    save(&site, &reader, id).await.assert_status(201);
    let hidden = async || {
        for suffix in [
            String::new(),
            format!("/line?revision={version}"),
            format!("/geometry?revision={version}"),
            format!("/reports?revision={version}"),
        ] {
            app.get(format!("/api/routes/{id}{suffix}")).await.assert_status(404);
        }
        let list = list(&site, &reader).await;
        assert_eq!(list["favourites"][0]["gone"], true);
        assert!(list["favourites"][0].get("name").is_none());
        let remaining = search(None).await.json();
        assert_eq!(remaining["total"], 1);
        assert_eq!(remaining["results"][0]["id"], visible.to_string());
        let paths = walkers().await;
        assert_eq!(paths.as_array().unwrap().len(), 1);
        assert_eq!(paths[0]["id"], visible.to_string());
        search(Some(cursor.clone())).await.assert_status(409);
    };
    db::query!("UPDATE users SET banned_at=now() WHERE id={owner}")
        .statement()
        .await?;
    hidden().await;
    db::query!("UPDATE users SET banned_at=NULL WHERE id={owner}")
        .statement()
        .await?;
    app.get(format!("/api/routes/{id}")).await.assert_status(200);
    for state in ["pending", "rejected"] {
        db::query!("UPDATE contributed_route_versions SET status={state} WHERE id={version}")
            .statement()
            .await?;
        hidden().await;
    }
    db::query!("UPDATE contributed_route_versions SET status='accepted' WHERE id={version}")
        .statement()
        .await?;
    db::query!("UPDATE contributed_routes SET removed=true WHERE id={id}")
        .statement()
        .await?;
    hidden().await;
    db::query!("UPDATE contributed_routes SET removed=false,deleted_at=now() WHERE id={id}")
        .statement()
        .await?;
    hidden().await;
    Ok(())
}

/// The public list keeps full tracks out of its response. Both the area and the typed name can use
/// the same indexed versions even when most walks belong to one person.
#[laravel::test]
async fn combined_search_uses_the_published_indexes_and_a_small_response(app: Application) -> laravel::Result<()> {
    let _catalogue = published().await;
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("mari").await?.user.id;
    let (id, _) = contribution(owner, "Tur til Aleineløypa").await?;
    db::query!(
        "WITH extra AS (
            INSERT INTO contributed_routes (id,owner_id) SELECT gen_random_uuid(),{owner} FROM generate_series(1,5000)
            RETURNING id)
         INSERT INTO contributed_route_versions
             (route_id,revision,snapshot,title,folded,activity,geom,preview,follow_line,status,locale,terms)
         SELECT e.id,1,v.snapshot,'Annen tur','annen tur',v.activity,ST_Translate(v.geom,2,2),v.preview,v.follow_line,
                'accepted','nb','test'
           FROM extra e JOIN contributed_route_versions v ON v.route_id={id}"
    )
    .statement()
    .await?;
    // Before publication the map can skip all 5,000 drafts by following just the one public pointer.
    db::query!("ANALYZE contributed_route_versions").statement().await?;
    db::query!("ANALYZE contributed_routes").statement().await?;
    let paths = db::query!(
        "EXPLAIN (ANALYZE,COSTS OFF) SELECT route_id, id, title, activity, metadata, preview
           FROM public_contributed_routes ORDER BY id"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    assert!(paths.contains("contributed_routes_live"), "{paths}");
    let map = app.get("/api/routes/walkers").await;
    map.assert_ok();
    assert_eq!(map.json()["routes"].as_array().unwrap().len(), 1);
    assert_eq!(map.json()["routes"][0]["id"], id.to_string());
    db::query!(
        "UPDATE contributed_routes r SET latest_version=v.id,published_version=v.id
        FROM contributed_route_versions v WHERE r.id=v.route_id AND r.published_version IS NULL"
    )
    .statement()
    .await?;
    // Immediately after a bulk import the trigrams still sit in the GIN pending list.
    db::query!("SELECT gin_clean_pending_list('contributions_search')")
        .scalar::<i64>()
        .await?;
    db::query!("ANALYZE contributed_route_versions").statement().await?;
    db::query!("ANALYZE contributed_routes").statement().await?;
    let area = db::query!(
        "EXPLAIN (ANALYZE,COSTS OFF) SELECT id FROM public_contributed_routes
         WHERE ST_Intersects(geom,ST_MakeEnvelope(9.95,59.95,10.05,60.05,4326))"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    let name =
        db::query!("EXPLAIN (ANALYZE,COSTS OFF) SELECT id FROM public_contributed_routes WHERE folded LIKE '%aleine%'")
            .select_as::<String>()
            .await?
            .join("\n");
    let [x, y] = app::support::route_catalogue::projection::to_longitude_latitude([262100., 6650000.]);
    let answer = app
        .post("/api/routes/search")
        .json(json!({
            "source":"all","text":"Aleineløypa","box":[x-0.02,y-0.02,x+0.02,y+0.02]
        }))
        .await;
    answer.assert_status(200);
    assert_eq!(answer.json()["total"], 2);
    assert_eq!(answer.json()["results"][0]["id"], id.to_string());
    // 1,169 bytes for the two matches, including 41 for the walker's two-point path, plus about 0.5%.
    let size = answer.bytes().len();
    assert!(size <= 1175, "{size} bytes");
    assert!(area.contains("contributions_location"), "{area}");
    assert!(name.contains("contributions_search"), "{name}");
    Ok(())
}

/// Use the published catalogue fixture to check both reviewer links and withdrawal of a superseded outing.
#[laravel::test]
async fn only_current_catalogue_photos_link_reviewers_to_the_sender(app: Application) -> laravel::Result<()> {
    use support::accounts::{administrator, door};
    let catalogue = published().await;
    let session = door(&app, &administrator("reviewer").await?).await;
    let site = Site::on(&app, Mount::Account);
    let mut pending = None;
    for (name, route) in [("marka", catalogue.alone), ("skogen", catalogue.whole.outing)] {
        let owner = site.person(name).await?.id();
        let target = app::support::community::report_target(route, "").await?;
        let photo = db::query!("INSERT INTO route_photos(owner_id,kind,target,subject,image,thumbnail,lon,lat,method,review,photographer)
            SELECT id,'route',{target},{route},'sample'::bytea,'thumb'::bytea,10.0,60.0,'manual','accepted',username FROM users WHERE id={owner}
            RETURNING id::text").scalar::<String>().await?.unwrap();
        let id = db::query!(
            "INSERT INTO route_photos(owner_id,kind,target,subject,image,thumbnail,lon,lat,method,review)
            VALUES ({owner},'route',{target},{route},'sample'::bytea,'thumb'::bytea,10.0,60.0,'manual','pending')
            RETURNING id::text"
        )
        .scalar::<String>()
        .await?
        .unwrap();
        let link = format!("/ruter/{route}/forfatter?photo={photo}");
        app.get(format!("/admin/turforslag?q={route}"))
            .with_cookies_from(&session)
            .await
            .assert_inertia()
            .equals("rows.0.profile", link.clone());
        let list = app
            .get(format!("/admin/reviews/routes/{route}/photos"))
            .with_cookies_from(&session)
            .await
            .json();
        assert_eq!(list["photos"][0]["profile"], link);
        app.get(link).await.assert_ok();
        pending = Some(id);
    }
    renewed(&catalogue).await;
    app.get("/admin/turforslag")
        .with_cookies_from(&session)
        .await
        .assert_inertia()
        .equals("total", 1)
        .equals("rows.0.route_id", catalogue.alone.to_string());
    app.post("/admin/reviews/photos")
        .with_cookies_from(&session)
        .json(json!({"id":pending,"action":"approve"}))
        .await
        .assert_status(409);
    Ok(())
}
