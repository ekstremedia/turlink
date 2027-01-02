//! Suggested changes to a published route, side by side: each is held against what is published when somebody decides.
//! Every route, place and person is made up. What a single change comes to is in `support::route_changes`.
mod support;

#[path = "support/review_mail.rs"]
mod review_mail;

use std::collections::HashSet;
use std::panic::resume_unwind;

use app::community_mail::ReviewNotice;
use app::support::{Locale, route_suggestions::adopt};
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::{db, mail};
use review_mail::{draft, mail_app, submit};
use serde_json::{Value, json};
use support::accounts::{administrator, door, test_password};
use support::people::{Method, Mount, Person, Site};
use support::races::{caught, committing, in_order};

/// One published route, its owner, and an administrator with the door open.
struct Stage<'a> {
    app: &'a Application,
    site: Site<'a>,
    owner: Person,
    admin: TestResponse,
    id: String,
}

impl<'a> Stage<'a> {
    async fn new(app: &'a Application, mount: Mount) -> laravel::Result<Self> {
        let site = Site::on(app, mount);
        let owner = site.person("owner").await?;
        let admin = door(app, &administrator("reviewer").await?).await;
        let (id, first) = submit(&site, &owner, "Creek").await?;
        let stage = Self {
            app,
            site,
            owner,
            admin,
            id,
        };
        stage
            .decide(json!({"ids":[first], "action":"approve_selected"}))
            .await
            .assert_ok();
        Ok(stage)
    }

    fn path(&self, rest: &str) -> String {
        format!("/contributed-routes/{}{rest}", self.id)
    }

    async fn decide(&self, body: Value) -> TestResponse {
        review(self.app, &self.admin, "routes", body).await
    }

    async fn approve(&self, suggestions: &[i64]) -> TestResponse {
        self.decide(json!({"ids":suggestions, "action":"approve_selected"}))
            .await
    }

    /// Open it, and answer with what is chosen of it.
    async fn take(&self, suggestion: i64, take: Value) -> TestResponse {
        let shown = self.details(suggestion).await;
        self.decide(json!({"ids":[suggestion], "action":"approve", "published":shown["published"], "take":take}))
            .await
    }

    async fn details(&self, suggestion: i64) -> Value {
        let shown = review(self.app, &self.admin, "details", json!({"version":suggestion})).await;
        shown.assert_ok();
        shown.json()
    }

    /// What is published, as somebody who wants to change it sends it back.
    async fn edit(&self, person: &Person) -> Value {
        edit(&self.site, person, &self.id).await
    }

    async fn send(&self, person: &Person, input: Value) -> TestResponse {
        self.site.post(person, &self.path("/revisions"), input).await
    }

    async fn suggest(&self, person: &Person, input: Value) -> i64 {
        number(&self.send(person, input).await)
    }

    async fn published(&self) -> Value {
        db::query!("SELECT snapshot || jsonb_build_object('revision', revision) FROM public_contributed_routes")
            .scalar::<Value>()
            .await
            .unwrap()
            .expect("a public route")
    }

    async fn history(&self) -> Vec<Value> {
        let answer = self.app.get(format!("/api/routes/{}/history", self.id)).await.json();
        answer["revisions"].as_array().unwrap().clone()
    }
}

async fn review(app: &Application, session: &TestResponse, what: &str, body: Value) -> TestResponse {
    app.post(format!("/admin/reviews/{what}"))
        .with_cookies_from(session)
        .json(body)
        .await
}

async fn edit(site: &Site<'_>, person: &Person, route: &str) -> Value {
    let open = site
        .get(person, &format!("/contributed-routes/{route}/edit"))
        .await
        .json();
    let mut input = draft("");
    for key in ["title", "description", "segments", "places", "source"] {
        input["route"][key] = open["route"][key].clone();
    }
    for key in ["activity", "grade", "finish", "months", "suitable", "access", "licence"] {
        input[key] = open["route"][key].clone();
    }
    input["revision"] = open["revision"].clone();
    input["show_author"] = json!(true);
    input["walked"] = json!(false);
    input["changes"] = json!("I was there");
    input["locale"] = json!("nb");
    input
}

fn number(sent: &TestResponse) -> i64 {
    sent.assert_ok();
    sent.json()["suggestion"].as_i64().expect("a suggestion")
}

fn place(kind: &str, name: &str, n: usize) -> Value {
    json!({"kind":kind, "name":name, "note":null, "lon":10.002 + n as f64 * 0.0001, "lat":60.003})
}

fn add(input: &mut Value, place: Value) {
    input["route"]["places"].as_array_mut().unwrap().push(place);
}

fn names(route: &Value) -> Vec<&str> {
    let places = route["places"].as_array().unwrap();
    places.iter().map(|place| place["name"].as_str().unwrap()).collect()
}

async fn status(suggestion: i64) -> String {
    db::query!("SELECT status FROM route_suggestions WHERE id = {suggestion}")
        .scalar::<String>()
        .await
        .unwrap()
        .expect("the suggestion")
}

async fn versions() -> i64 {
    db::query!("SELECT count(*) FROM contributed_route_versions")
        .scalar::<i64>()
        .await
        .unwrap()
        .unwrap()
}

#[laravel::test]
async fn two_places_are_both_published_in_whichever_order_they_are_approved(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    for (round, newest_first) in [(1, false), (2, true)] {
        let base = stage.published().await;
        let mut waiting = Vec::new();
        for (person, n) in [(&ada, round * 10), (&bo, round * 10 + 1)] {
            let mut input = stage.edit(person).await;
            add(&mut input, place("bench", &format!("Bench {n}"), n));
            waiting.push(stage.suggest(person, input).await);
        }
        if newest_first {
            waiting.reverse();
        }
        for (i, &suggestion) in waiting.iter().enumerate() {
            assert!(
                stage.details(suggestion).await["stands"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|stand| stand["stand"] == "fits")
            );
            stage.approve(&[suggestion]).await.assert_ok();
            let now = stage.published().await;
            assert_eq!(
                now["revision"],
                base["revision"].as_i64().unwrap() + i as i64 + 1,
                "no gaps"
            );
        }
        let now = stage.published().await;
        assert_eq!(names(&now).len(), names(&base).len() + 2);
        for n in [round * 10, round * 10 + 1] {
            assert!(names(&now).contains(&format!("Bench {n}").as_str()));
        }
        assert_eq!(now["segments"], base["segments"]);
    }
    let history = stage.history().await;
    assert_eq!(history.len(), 5);
    assert_eq!(history[0]["editor"], ada.username());
    assert_eq!(history[1]["editor"], bo.username());
    assert_eq!(
        history[0]["changes"],
        format!(
            "• La til {} (Bench 20).\n\nI was there",
            Locale::Nb.t("trip.story.bench").to_lowercase()
        )
    );
    // Geometry and pictures are those of the revision before, and not made again.
    let same = db::query!(
        "SELECT count(DISTINCT (ST_AsEWKT(geom), preview::text, follow_line::text)) FROM contributed_route_versions"
    )
    .scalar::<i64>()
    .await?;
    assert_eq!(same, Some(1));
    Ok(())
}

#[laravel::test]
async fn several_chosen_together_are_all_published_or_none(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut first = stage.edit(&ada).await;
    first["route"]["title"] = json!("Brook");
    add(&mut first, place("bench", "A", 1));
    let first = stage.suggest(&ada, first).await;
    let mut second = stage.edit(&bo).await;
    add(&mut second, place("bench", "B", 2));
    let second = stage.suggest(&bo, second).await;
    let mut third = stage.edit(&bo).await;
    third["route"]["title"] = json!("River");
    let third = stage.suggest(&bo, third).await;

    stage.approve(&[third, second, first]).await.assert_status(409);
    assert_eq!(stage.published().await["revision"], 1);
    assert_eq!(versions().await, 1);
    for suggestion in [first, second, third] {
        assert_eq!(status(suggestion).await, "pending");
    }
    // In the order they came, whatever the selection says.
    stage.approve(&[second, first]).await.assert_ok();
    let history = stage.history().await;
    assert_eq!(history[0]["editor"], bo.username());
    assert_eq!(history[1]["editor"], ada.username());
    let now = stage.published().await;
    assert_eq!((now["revision"].clone(), &now["title"]), (json!(3), &json!("Brook")));
    assert_eq!(names(&now), ["North", "A", "B"]);
    Ok(())
}

#[laravel::test]
async fn declining_one_touches_no_other_and_only_its_sender_reads_why(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Api).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut input = stage.edit(&ada).await;
    add(&mut input, place("bench", "Secret bench", 1));
    let declined = stage.suggest(&ada, input).await;
    let mut input = stage.edit(&bo).await;
    add(&mut input, place("water", "Spring", 2));
    let approved = stage.suggest(&bo, input).await;
    stage
        .decide(json!({"ids":[declined], "action":"reject", "reason":"Not there"}))
        .await
        .assert_ok();
    assert_eq!(status(approved).await, "pending");
    stage.approve(&[approved]).await.assert_ok();
    stage.approve(&[declined]).await.assert_status(409);
    assert_eq!(names(&stage.published().await), ["North", "Spring"]);

    let list = stage.site.get(&ada, "/contributed-routes").await.json();
    assert_eq!(list["routes"], json!([]));
    let row = &list["suggestions"][0];
    assert_eq!(list["suggestions"].as_array().unwrap().len(), 1);
    assert_eq!(
        (&row["id"], &row["status"], &row["reason"], &row["route_id"]),
        (
            &json!(declined),
            &json!("rejected"),
            &json!("Not there"),
            &json!(stage.id)
        )
    );
    assert_eq!(row["changes"][0]["place"]["after"]["name"], "Secret bench");
    for person in [&stage.owner, &bo] {
        let list = stage.site.get(person, "/contributed-routes").await.text();
        assert!(!list.contains("Secret bench") && !list.contains("Not there"));
    }
    let text = json!(stage.history().await).to_string();
    assert!(!text.contains("Secret bench") && !text.contains("Not there"));
    Ok(())
}

/// The same bench gets a name from one and a position from another. Both can be had.
#[laravel::test]
async fn two_changes_to_one_place_can_be_made_together(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut named = stage.edit(&ada).await;
    named["route"]["places"][0]["name"] = json!("South");
    let mut moved = stage.edit(&bo).await;
    moved["route"]["places"][0]["lon"] = json!(10.0015);
    let (named, moved) = (stage.suggest(&ada, named).await, stage.suggest(&bo, moved).await);
    stage.approve(&[named]).await.assert_ok();

    let shown = stage.details(moved).await;
    assert_eq!(shown["stands"][0]["stand"], "collides");
    assert_eq!(shown["stands"][0]["both"], true);
    assert_eq!(shown["stands"][0]["now"]["name"], "South");
    assert_eq!(shown["changes"][0]["place"]["before"]["name"], "North");
    stage.approve(&[moved]).await.assert_status(409);
    stage
        .decide(json!({"ids":[moved], "action":"approve", "published":shown["published"]}))
        .await
        .assert_status(409);
    stage.take(moved, json!([{"change":0, "as":"both"}])).await.assert_ok();
    let now = stage.published().await;
    assert_eq!(now["places"][0]["name"], "South");
    assert_eq!(now["places"][0]["lon"], 10.0015);
    // The history tells of the move alone, for the new name was another person's.
    let history = stage.history().await;
    assert!(history[0]["changes"].as_str().unwrap().starts_with("• Flyttet "));
    assert!(!history[0]["changes"].as_str().unwrap().contains("North"));
    Ok(())
}

#[laravel::test]
async fn whoever_comes_second_to_the_same_field_waits_for_an_answer(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut input = stage.edit(&ada).await;
    input["grade"] = json!("easy");
    let first = stage.suggest(&ada, input).await;
    let mut input = stage.edit(&bo).await;
    input["grade"] = json!("demanding");
    input["access"] = json!("Train");
    let second = stage.suggest(&bo, input).await;
    stage.approve(&[first]).await.assert_ok();
    stage.approve(&[second]).await.assert_status(409);
    let shown = stage.details(second).await;
    assert_eq!(
        shown["changes"],
        json!([{"field":"grade", "before":"medium", "after":"demanding"},
               {"field":"access", "before":"Bus", "after":"Train"}])
    );
    assert_eq!(
        shown["stands"],
        json!([{"stand":"collides", "now":"easy", "both":false}, {"stand":"fits"}])
    );
    // Two changes of one field cannot both be had.
    stage
        .take(second, json!([{"change":0, "as":"both"}]))
        .await
        .assert_status(409);
    stage
        .take(second, json!([{"change":1, "as":"theirs"}]))
        .await
        .assert_ok();
    let now = stage.published().await;
    assert_eq!((&now["grade"], &now["access"]), (&json!("easy"), &json!("Train")));
    assert!(
        !stage.history().await[0]["changes"]
            .as_str()
            .unwrap()
            .contains(&Locale::Nb.t("community.editor.grade").to_lowercase())
    );
    let row = stage.site.get(&bo, "/contributed-routes").await.json()["suggestions"][0].clone();
    assert_eq!((&row["status"], &row["left_out"]), (&json!("accepted"), &json!([0])));
    assert_eq!(row["revision"], 3);
    Ok(())
}

#[laravel::test]
async fn a_place_that_is_gone_stops_only_its_own_change_and_is_named_nowhere(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut removed = stage.edit(&ada).await;
    removed["route"]["places"] = json!([]);
    let removed = stage.suggest(&ada, removed).await;
    let mut input = stage.edit(&bo).await;
    input["route"]["places"][0]["name"] = json!("Private yard");
    add(&mut input, place("bench", "Bench", 3));
    let renamed = stage.suggest(&bo, input).await;
    stage.approve(&[removed]).await.assert_ok();
    assert_eq!(names(&stage.published().await), [] as [&str; 0]);

    let shown = stage.details(renamed).await;
    assert_eq!(
        shown["stands"],
        json!([{"stand":"gone", "near":null}, {"stand":"fits"}])
    );
    assert_eq!(names(&shown["route"]), ["Bench"], "what is gone stays gone");
    stage.approve(&[renamed]).await.assert_status(409);
    stage
        .take(renamed, json!([{"change":0, "as":"theirs"}]))
        .await
        .assert_status(409);
    stage
        .take(renamed, json!([{"change":1, "as":"theirs"}]))
        .await
        .assert_ok();
    assert_eq!(names(&stage.published().await), ["Bench"]);
    assert!(!json!(stage.history().await).to_string().contains("Private yard"));
    Ok(())
}

#[laravel::test]
async fn a_line_that_others_changed_is_taken_whole_or_not_at_all(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let bend = |input: &mut Value, lon: f64| {
        input["route"]["segments"][0][1][0] = json!(lon);
        input["walked"] = json!(true);
    };
    let mut input = stage.edit(&ada).await;
    bend(&mut input, 10.003);
    let first = stage.suggest(&ada, input).await;
    let mut input = stage.edit(&bo).await;
    bend(&mut input, 10.006);
    add(&mut input, place("bench", "Bench", 3));
    let second = stage.suggest(&bo, input).await;
    stage.approve(&[first]).await.assert_ok();
    let before = stage.published().await;
    let shown = stage.details(second).await;
    assert_eq!(shown["stands"][1]["stand"], "collides");
    assert!(
        shown["changes"][1]["line"].get("after").is_none(),
        "it is in the route beside"
    );
    assert_eq!(shown["route"]["segments"][0][1][0], 10.006);
    assert_eq!(shown["previous"]["segments"][0][1][0], 10.003);
    // The queue tells how it stands without reading what it is about.
    let queue = app.get("/admin/turforslag").with_cookies_from(&stage.admin).await;
    let props = queue.assert_inertia().page().props.clone();
    assert_eq!(props["rows"][0]["suggestion"], true);
    assert_eq!(props["rows"][0]["stands"], json!(["fits", "collides"]));
    assert!(!props["rows"].to_string().contains("10.006") && !props["rows"].to_string().contains("Bench"));

    stage
        .take(second, json!([{"change":1, "as":"theirs"}]))
        .await
        .assert_ok();
    let now = stage.published().await;
    assert_eq!(now["segments"][0][1][0], 10.006);
    assert_ne!(now["distance_m"], before["distance_m"]);
    assert_eq!(names(&now), ["North"]);
    let drawn = db::query!("SELECT ST_X(ST_PointN(geom, 2)) FROM public_contributed_routes")
        .scalar::<f64>()
        .await?;
    assert_eq!(drawn, Some(10.006));
    Ok(())
}

#[laravel::test(app = mail_app)]
async fn what_is_published_already_is_done_without_a_revision_or_an_email(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut waiting = Vec::new();
    for person in [&ada, &bo] {
        let mut input = stage.edit(person).await;
        add(&mut input, place("bench", "Bench", 1));
        waiting.push(stage.suggest(person, input).await);
    }
    stage.approve(&waiting[..1]).await.assert_ok();
    let sent = mail.sent::<ReviewNotice>().len();
    stage.approve(&waiting[1..]).await.assert_ok();
    assert_eq!(status(waiting[1]).await, "done");
    assert_eq!(stage.published().await["revision"], 2);
    assert_eq!(names(&stage.published().await), ["North", "Bench"]);
    assert_eq!(mail.sent::<ReviewNotice>().len(), sent);
    stage.approve(&waiting[1..]).await.assert_status(409);
    // The decision is in the log, and can be opened.
    let action = db::query!("SELECT max(id) FROM admin_actions WHERE action = 'approve_route'")
        .scalar::<i64>()
        .await?
        .unwrap();
    let logged = review(&app, &stage.admin, "details", json!({"action":action})).await;
    logged.assert_ok();
    assert_eq!(names(&logged.json()["route"]), ["North", "Bench"]);
    assert_eq!(names(&logged.json()["previous"]), ["North"]);
    app.get("/admin/logg")
        .with_cookies_from(&stage.admin)
        .await
        .assert_inertia()
        .equals("rows.0.route_title", "Creek");
    Ok(())
}

#[laravel::test]
async fn together_they_never_make_more_than_fifty_places(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut input = stage.edit(&ada).await;
    for n in 0..48 {
        add(&mut input, place("bench", &format!("Bench {n}"), n));
    }
    let many = stage.suggest(&ada, input).await;
    stage.approve(&[many]).await.assert_ok();
    let mut waiting = Vec::new();
    for (person, n) in [(&ada, 60), (&bo, 61)] {
        let mut input = stage.edit(person).await;
        add(&mut input, place("water", &format!("Spring {n}"), n));
        waiting.push(stage.suggest(person, input).await);
    }
    stage.approve(&waiting[..1]).await.assert_ok();
    let refused = stage.approve(&waiting[1..]).await;
    refused.assert_status(422);
    assert!(refused.json()["errors"].get("places").is_some());
    assert_eq!(names(&stage.published().await).len(), 50);
    assert_eq!(status(waiting[1]).await, "pending");
    Ok(())
}

#[laravel::test]
async fn five_can_wait_from_one_person_and_the_same_one_is_sent_once(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Api).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let benches = async |person: &Person, n: usize| {
        let mut input = stage.edit(person).await;
        add(&mut input, place("bench", &format!("Bench {n}"), n));
        input
    };
    let mut waiting = Vec::new();
    for n in 0..5 {
        let input = benches(&ada, n).await;
        let sent = stage.send(&ada, input.clone()).await;
        waiting.push(number(&sent));
        assert_eq!(
            sent.json(),
            json!({"id":stage.id, "revision":1, "suggestion":waiting[n]})
        );
        assert_eq!(stage.send(&ada, input).await.json(), sent.json());
    }
    let sixth = benches(&ada, 5).await;
    let refused = stage.send(&ada, sixth.clone()).await;
    refused.assert_status(422);
    assert_eq!(
        refused.json()["errors"]["suggestions"],
        json!(["api.error.suggestions_full"])
    );
    for locale in Locale::ALL {
        assert_ne!(locale.t("api.error.suggestions_full"), "api.error.suggestions_full");
    }
    // It is one person's own limit, and one taken back makes room.
    let input = benches(&bo, 0).await;
    stage.suggest(&bo, input).await;
    let taken_back = stage.path(&format!("/suggestions/{}/withdraw", waiting[0]));
    stage.site.post(&bo, &taken_back, json!({})).await.assert_status(404);
    for _ in 0..2 {
        let answer = stage.site.post(&ada, &taken_back, json!({})).await;
        answer.assert_ok();
        assert_eq!(
            answer.json(),
            json!({"id":stage.id, "suggestion":waiting[0], "status":"withdrawn"})
        );
    }
    stage.suggest(&ada, sixth).await;
    let open = stage.site.get(&ada, &stage.path("/edit")).await.json();
    let mine: Vec<_> = open["suggestions"].as_array().unwrap().iter().collect();
    assert_eq!(mine.len(), 5);
    assert_eq!(mine[0]["id"], waiting[1]);
    assert_eq!(mine[0]["changes"][0]["place"]["after"]["name"], "Bench 1");
    // Six suggestions and no more than four others today.
    db::query!("UPDATE route_suggestions SET status = 'rejected'")
        .statement()
        .await?;
    for n in 10..14 {
        let input = benches(&ada, n).await;
        stage.suggest(&ada, input).await;
    }
    let input = benches(&ada, 20).await;
    let late = stage.send(&ada, input).await;
    late.assert_status(429);
    assert!(late.header("retry-after").is_some());
    Ok(())
}

#[laravel::test]
async fn the_owners_new_version_does_not_bring_back_what_others_changed(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Api).await?;
    let ada = stage.site.person("ada").await?;
    let mut input = stage.edit(&ada).await;
    input["route"]["description"] = json!("Corrected");
    add(&mut input, place("bench", "Bench", 1));
    let other = stage.suggest(&ada, input).await;
    // The owner's page is from before all that, and knows only the first revision.
    let mut own = draft("Creek by night");
    own["revision"] = json!(1);
    own["from_index"] = json!(0);
    own["to_index"] = json!(2);
    own["walked_on"] = json!("2025-02-20");
    own["walked"] = json!(false);
    stage.approve(&[other]).await.assert_ok();
    let sent = stage.site.put(&stage.owner, &stage.path(""), own).await;
    let own = number(&sent);
    assert_eq!(sent.json()["revision"], 1);
    let list = stage.site.get(&stage.owner, "/contributed-routes").await.json();
    let row = &list["routes"][0];
    assert_eq!(
        (&row["status"], &row["title"], &row["revision"], &row["suggestion"]),
        (&json!("pending"), &json!("Creek by night"), &json!(2), &json!(own))
    );
    assert_eq!(list["suggestions"], json!([]), "it is with the route");

    stage.approve(&[own]).await.assert_ok();
    let now = stage.published().await;
    assert_eq!(now["title"], "Creek by night");
    assert_eq!(now["walked_on"], "2025-02-20");
    assert_eq!(now["description"], "Corrected");
    assert_eq!(names(&now), ["North", "Bench"]);
    assert!(now.get("editor").is_none());
    let list = stage.site.get(&stage.owner, "/contributed-routes").await.json();
    assert_eq!(list["routes"][0]["status"], "accepted");
    assert!(list["routes"][0].get("suggestion").is_none());
    // Nothing that is the owner's to decide can come from anybody else.
    let mut foreign = stage.edit(&ada).await;
    foreign["walked_on"] = json!("2025-02-21");
    stage.send(&ada, foreign).await.assert_status(422);
    let untouched = stage.edit(&ada).await;
    stage.send(&ada, untouched).await.assert_status(409);
    Ok(())
}

#[laravel::test]
async fn a_suggestion_can_be_opened_changed_and_taken_back_while_it_waits(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Api).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut input = stage.edit(&ada).await;
    add(&mut input, place("bench", "Bench", 1));
    let first = stage.suggest(&ada, input.clone()).await;
    let path = stage.path(&format!("/suggestions/{first}"));
    for stranger in [&bo, &stage.owner] {
        stage.site.get(stranger, &path).await.assert_status(404);
        stage.site.put(stranger, &path, input.clone()).await.assert_status(404);
    }
    let open = stage.site.get(&ada, &path).await;
    open.assert_ok();
    let open = open.json();
    assert_eq!(names(&open["route"]), ["North", "Bench"]);
    assert_eq!(open["route"]["changes"], "I was there");
    for private in ["editor", "checks"] {
        assert!(open["route"].get(private).is_none());
    }
    let keys: HashSet<&str> = open.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        HashSet::from([
            "id",
            "route_id",
            "revision",
            "base_revision",
            "status",
            "reason",
            "note",
            "locale",
            "created_at",
            "route",
            "changes",
            "stands"
        ])
    );

    // An administrator has it open when it is changed.
    let shown = stage.details(first).await;
    let same = stage.site.put(&ada, &path, input.clone()).await;
    assert_eq!(number(&same), first, "nothing was changed");
    input["route"]["places"][1]["name"] = json!("Long bench");
    let changed = stage.site.put(&ada, &path, input.clone()).await;
    let second = number(&changed);
    assert_ne!(second, first);
    assert_eq!(
        number(&stage.site.put(&ada, &path, input).await),
        second,
        "a lost answer"
    );
    assert_eq!(status(first).await, "withdrawn");
    let approve = json!({"ids":[first], "action":"approve", "published":shown["published"]});
    stage.decide(approve).await.assert_status(409);
    stage.site.get(&ada, &path).await.assert_status(404);

    // The other one is taken back while somebody looks at it.
    stage.details(second).await;
    let path = stage.path(&format!("/suggestions/{second}"));
    stage
        .site
        .post(&ada, &format!("{path}/withdraw"), json!({}))
        .await
        .assert_ok();
    stage
        .decide(json!({"ids":[second], "action":"approve"}))
        .await
        .assert_status(409);
    review(&app, &stage.admin, "details", json!({"version":second}))
        .await
        .assert_status(409);
    assert_eq!(versions().await, 1);
    // What is decided cannot be taken back.
    let mut input = stage.edit(&ada).await;
    add(&mut input, place("bench", "Third", 3));
    let third = stage.suggest(&ada, input).await;
    stage.approve(&[third]).await.assert_ok();
    let path = stage.path(&format!("/suggestions/{third}/withdraw"));
    stage.site.post(&ada, &path, json!({})).await.assert_status(409);
    Ok(())
}

/// What no longer fits is opened on the revision it was made from, so that the editor loses nothing of it.
#[laravel::test]
async fn a_suggestion_that_collides_is_opened_on_its_own_base(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut input = stage.edit(&ada).await;
    input["route"]["title"] = json!("Brook");
    let waiting = stage.suggest(&ada, input.clone()).await;
    let path = stage.path(&format!("/suggestions/{waiting}"));
    for (title, revision, shown) in [("Creek", 2, "Brook"), ("River", 1, "Brook")] {
        let mut other = stage.edit(&bo).await;
        other["route"]["title"] = json!(title);
        add(&mut other, place("bench", title, 5 + revision));
        let other = stage.suggest(&bo, other).await;
        stage.approve(&[other]).await.assert_ok();
        let open = stage.site.get(&ada, &path).await.json();
        assert_eq!(
            (&open["revision"], &open["route"]["title"]),
            (&json!(revision), &json!(shown))
        );
    }
    let open = stage.site.get(&ada, &path).await.json();
    assert_eq!(
        open["stands"],
        json!([{"stand":"collides", "now":"River", "both":false}])
    );
    assert_eq!(names(&open["route"]), ["North"]);
    // And can be sent from there, for that revision is still public history.
    input["grade"] = json!("easy");
    let changed = number(&stage.site.put(&ada, &path, input).await);
    stage
        .take(changed, json!([{"change":1, "as":"theirs"}]))
        .await
        .assert_ok();
    let now = stage.published().await;
    assert_eq!((&now["title"], &now["grade"]), (&json!("River"), &json!("easy")));
    Ok(())
}

#[laravel::test]
async fn an_answer_is_to_what_the_page_showed(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let ada = stage.site.person("ada").await?;
    let mut waiting = Vec::new();
    for n in 0..2 {
        let mut input = stage.edit(&ada).await;
        add(&mut input, place("bench", &format!("Bench {n}"), n));
        waiting.push(stage.suggest(&ada, input).await);
    }
    let shown = stage.details(waiting[0]).await;
    let published = shown["published"].clone();
    let first = waiting[0];
    let theirs = json!([{"change":0, "as":"theirs"}]);
    for body in [
        json!({"ids":[first], "action":"approve", "take":theirs}),
        json!({"ids":waiting, "action":"approve", "take":theirs, "published":published}),
        json!({"ids":[first], "action":"approve_selected", "take":theirs}),
        json!({"ids":[first], "action":"reject", "reason":"No", "take":theirs, "published":published}),
        json!({"ids":[published], "action":"approve", "take":theirs, "published":published}),
        json!({"ids":[first], "action":"approve", "take":[], "published":published}),
        json!({"ids":[first], "action":"approve", "take":[{"change":1, "as":"theirs"}], "published":published}),
        json!({"ids":[first], "action":"approve", "take":[{"change":-1, "as":"theirs"}], "published":published}),
        json!({"ids":[first], "action":"approve", "take":[{"change":0, "as":"mine"}], "published":published}),
        json!({"ids":[first], "action":"approve", "take":[{"change":0, "as":"theirs"}, {"change":0, "as":"theirs"}],
               "published":published}),
    ] {
        stage.decide(body).await.assert_status(422);
    }
    stage.approve(&waiting[1..]).await.assert_ok();
    // It fits still, but the route is not the one that was looked at.
    let approve = json!({"ids":[first], "action":"approve", "take":theirs, "published":published});
    stage.decide(approve).await.assert_status(409);
    stage.take(first, theirs).await.assert_ok();
    assert_eq!(stage.published().await["revision"], 3);
    Ok(())
}

#[laravel::test]
async fn a_ban_hides_one_persons_suggestions_until_it_is_lifted(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (mut ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut waiting = Vec::new();
    for (person, name) in [(&ada, "A"), (&bo, "B")] {
        let mut input = stage.edit(person).await;
        add(&mut input, place("bench", name, 1 + name.len()));
        input["route"]["places"][1]["lon"] = json!(if name == "A" { 10.004 } else { 10.005 });
        waiting.push(stage.suggest(person, input).await);
    }
    let queue = async || {
        let page = app.get("/admin/turforslag").with_cookies_from(&stage.admin).await;
        let props = page.assert_inertia().page().props.clone();
        (props["total"].clone(), props["pending_reviews"].clone())
    };
    assert_eq!(queue().await, (json!(2), json!(2)));
    ada.user.ban(None).await?;
    assert_eq!(queue().await, (json!(1), json!(1)));
    stage.approve(&waiting[..1]).await.assert_status(409);
    assert_eq!(status(waiting[1]).await, "pending");
    ada.user.unban().await?;
    assert_eq!(queue().await, (json!(2), json!(2)));
    // A banned owner's route is not public, and nobody decides about it.
    let owner = stage.owner.id() as i64;
    db::query!("UPDATE users SET banned_at = now() WHERE id = {owner}")
        .statement()
        .await?;
    assert_eq!(queue().await, (json!(0), json!(0)));
    stage.approve(&waiting).await.assert_status(409);
    db::query!("UPDATE users SET banned_at = NULL WHERE id = {owner}")
        .statement()
        .await?;
    stage.approve(&waiting).await.assert_ok();
    Ok(())
}

#[laravel::test]
async fn a_route_that_is_not_public_has_nothing_to_suggest_for(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Api).await?;
    let ada = stage.site.person("ada").await?;
    let mut input = stage.edit(&ada).await;
    add(&mut input, place("bench", "Bench", 1));
    let waiting = stage.suggest(&ada, input.clone()).await;
    stage.details(waiting).await;
    stage
        .decide(json!({"ids":[waiting], "action":"review"}))
        .await
        .assert_ok();
    let links = async || {
        db::query!("SELECT count(*) FROM route_review_actions")
            .scalar::<i64>()
            .await
    };
    assert_eq!(links().await?, Some(2));
    let revision = json!({"revision":1});
    stage
        .site
        .post(&stage.owner, &stage.path("/withdraw"), revision.clone())
        .await
        .assert_ok();
    assert_eq!(status(waiting).await, "withdrawn");
    assert_eq!(links().await?, Some(0));
    stage.approve(&[waiting]).await.assert_status(409);
    stage.send(&ada, input).await.assert_status(404);
    let list = stage.site.get(&ada, "/contributed-routes").await.json();
    assert_eq!(list["suggestions"], json!([]));
    stage
        .site
        .send(Some(&stage.owner), Method::Delete, &stage.path(""), Some(revision))
        .await
        .assert_ok();
    let left = db::query!("SELECT count(*) FROM route_suggestions")
        .scalar::<i64>()
        .await?;
    assert_eq!(left, Some(0), "an erased route leaves nothing of what was sent for it");
    Ok(())
}

#[laravel::test]
async fn an_administrators_removal_ends_what_waits(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let ada = stage.site.person("ada").await?;
    let mut input = stage.edit(&ada).await;
    add(&mut input, place("bench", "Bench", 1));
    let waiting = stage.suggest(&ada, input).await;
    let shown = stage.details(waiting).await["published"].clone();
    stage
        .decide(json!({"ids":[waiting], "action":"remove", "reason":"Private ground", "published":shown}))
        .await
        .assert_ok();
    assert_eq!(status(waiting).await, "withdrawn");
    let row = stage.site.get(&stage.owner, "/contributed-routes").await.json()["routes"][0].clone();
    assert_eq!(
        (&row["status"], &row["reason"]),
        (&json!("removed"), &json!("Private ground"))
    );
    Ok(())
}

#[laravel::test]
async fn a_deleted_account_takes_what_waits_along_and_its_name_out_of_the_rest(
    app: Application,
) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let mut input = stage.edit(&ada).await;
    add(&mut input, place("bench", "Approved", 1));
    let approved = stage.suggest(&ada, input).await;
    let mut own = draft("Creek");
    own["revision"] = json!(1);
    own["from_index"] = json!(0);
    own["to_index"] = json!(2);
    own["show_author"] = json!(true);
    own["walked_on"] = json!("2025-02-20");
    own["duration_s"] = json!(3817);
    let own = number(&stage.site.put(&stage.owner, &stage.path(""), own).await);
    stage.approve(&[approved, own]).await.assert_ok();
    let mut input = stage.edit(&ada).await;
    add(&mut input, place("bench", "Waiting", 2));
    let waiting = stage.suggest(&ada, input).await;
    let mut input = stage.edit(&bo).await;
    add(&mut input, place("bench", "Another", 3));
    let another = stage.suggest(&bo, input).await;

    let (ada_name, owner_name) = (ada.username().to_owned(), stage.owner.username().to_owned());
    ada.user.erase().await?;
    stage.owner.user.erase().await?;
    let stored = db::query!("SELECT coalesce(jsonb_agg(to_jsonb(s)), '[]') FROM route_suggestions s")
        .scalar::<Value>()
        .await?
        .unwrap();
    let ids: Vec<_> = stored.as_array().unwrap().iter().map(|row| &row["id"]).collect();
    assert!(!ids.contains(&&json!(waiting)) && ids.contains(&&json!(approved)));
    let text = stored.to_string();
    for private in [ada_name.as_str(), owner_name.as_str(), "2025-02-20", "3817"] {
        assert!(!text.contains(private), "{private}");
    }
    // The route stays without a name, and other people's suggestions with it.
    let stage_published = db::query!("SELECT snapshot->'places' FROM public_contributed_routes")
        .scalar::<Value>()
        .await?;
    assert_eq!(stage_published.unwrap().as_array().unwrap().len(), 2);
    let approve = json!({"ids":[another], "action":"approve_selected"});
    review(&app, &stage.admin, "routes", approve).await.assert_ok();
    Ok(())
}

/// The phone app knows three requests. What it sends and gets is what it was before there were suggestions.
#[laravel::test]
async fn the_apps_three_requests_keep_their_shape(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let sent = site.post(&owner, "/contributed-routes", draft("Creek")).await;
    sent.assert_ok();
    let id = sent.json()["id"].clone();
    assert_eq!(sent.json(), json!({"id":id, "revision":1}));
    let form = site.get(&owner, "/contributed-routes?for_submission=1").await;
    assert_eq!(form.json(), json!({"open":true, "terms":"2026-12-26-v2", "routes":[]}));
    let keys = |value: &Value| {
        let mut keys: Vec<_> = value.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    };
    let list = async || site.get(&owner, "/contributed-routes").await.json();
    let row = [
        "distance_m",
        "id",
        "preview",
        "published",
        "reason",
        "revision",
        "status",
        "title",
        "updated_at",
    ];
    let before = list().await;
    assert_eq!(keys(&before), ["open", "routes", "suggestions", "terms"]);
    assert_eq!(keys(&before["routes"][0]), row);
    assert_eq!(before["routes"][0]["status"], "pending");
    let version = db::query!("SELECT latest_version FROM contributed_routes")
        .scalar::<i64>()
        .await?;
    let admin = door(&app, &administrator("reviewer").await?).await;
    review(
        &app,
        &admin,
        "routes",
        json!({"ids":[version], "action":"approve_selected"}),
    )
    .await
    .assert_ok();
    // Another walker's suggestion changes nothing in it.
    let ada = site.person("ada").await?;
    let mut input = edit(&site, &ada, id.as_str().unwrap()).await;
    input["route"]["title"] = json!("Brook");
    let path = format!("/contributed-routes/{}", id.as_str().unwrap());
    number(&site.post(&ada, &format!("{path}/revisions"), input).await);
    let after = list().await;
    assert_eq!(keys(&after["routes"][0]), row);
    assert_eq!(after["routes"][0]["title"], "Creek");
    assert_eq!(after["routes"][0]["status"], "accepted");
    assert_eq!(after["routes"][0]["published"], true);
    let revision = after["routes"][0]["revision"].clone();
    let withdrawn = site
        .post(&owner, &format!("{path}/withdraw"), json!({"revision":revision}))
        .await;
    withdrawn.assert_ok();
    assert_eq!(withdrawn.json(), json!({"id":id, "revision":1}));
    assert_eq!(list().await["routes"][0]["status"], "withdrawn");
    Ok(())
}

#[laravel::test(app = mail_app)]
async fn the_mails_follow_the_suggestion_and_keep_the_reason_from_the_owner(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let stage = Stage::new(&app, Mount::Account).await?;
    let (ada, bo) = (stage.site.person("ada").await?, stage.site.person("bo").await?);
    let before = mail.sent::<ReviewNotice>().len();
    let mut input = stage.edit(&ada).await;
    input["route"]["places"] = json!([]);
    input["route"]["title"] = json!("Brook");
    let first = stage.suggest(&ada, input).await;
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(
        sent.len(),
        before + 2,
        "one for the sender and one for the administrator"
    );
    for notice in &sent[before..] {
        assert!(!notice.has_to(&stage.owner.user.email));
        assert!(notice.subject().contains("Brook"));
        let html = notice.html().unwrap();
        // A place that goes may have been somebody's. The picture has its kind and position, and the words nothing.
        assert!(!html.contains("North") && !html.contains("Note for preview"));
    }
    assert_eq!(sent[before..].iter().filter(|m| m.has_to(&ada.user.email)).count(), 1);
    let mut input = stage.edit(&bo).await;
    add(&mut input, place("bench", "Bench", 1));
    let second = stage.suggest(&bo, input).await;

    // Two approved together are both told of, though only the last is what is published.
    let before = mail.sent::<ReviewNotice>().len();
    for suggestion in [first, second] {
        stage.details(suggestion).await;
    }
    let approve = json!({"ids":[first, second], "action":"approve", "reason":"Thanks, well seen"});
    stage.decide(approve).await.assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    let to = |person: &Person| {
        sent[before..]
            .iter()
            .filter(|m| m.has_to(&person.user.email))
            .collect::<Vec<_>>()
    };
    assert_eq!((to(&ada).len(), to(&bo).len(), to(&stage.owner).len()), (1, 1, 2));
    assert!(to(&ada)[0].text().unwrap().contains("Thanks, well seen"));
    for notice in to(&stage.owner) {
        assert!(!notice.text().unwrap().contains("Thanks, well seen"));
    }
    Ok(())
}

/// Rows as the program before this one wrote them, with their receipts and log entries.
#[laravel::test]
async fn what_waited_as_a_version_becomes_a_suggestion_with_the_same_number(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let ada = stage.site.person("ada").await?;
    let (sender, name, route) = (ada.id() as i64, ada.username().to_owned(), stage.id.clone());
    // A suggested place, and the whole route copied around it.
    let bench = place("bench", "Bench", 1);
    let edit = db::query!(
        "INSERT INTO contributed_route_versions (route_id, revision, base_revision, submitted_by, snapshot, title, folded,
                activity, geom, preview, follow_line, locale, terms)
         SELECT route_id, 2, 1, {sender}, snapshot || jsonb_build_object('editor', {name}::text,
                    'changes', E'• La til rasteplass (Bench).\\n\\nFin utsikt', 'places', (snapshot->'places') || {bench}::jsonb),
                title, folded, activity, geom, preview, follow_line, 'nb', terms
           FROM contributed_route_versions WHERE route_id = {route}::uuid RETURNING id"
    )
    .scalar::<i64>()
    .await?
    .unwrap();
    db::query!("UPDATE contributed_routes SET latest_version = {edit} WHERE id = {route}::uuid")
        .statement()
        .await?;
    db::query!(
        "INSERT INTO route_review_receipts (admin_id, version_id, reviewed)
         SELECT id, {edit}, true FROM users WHERE is_admin"
    )
    .statement()
    .await?;
    let action = db::query!(
        "INSERT INTO admin_actions (admin_id, action, fields, created_at)
         SELECT id, 'review_route', '[]', now() FROM users WHERE is_admin RETURNING id"
    )
    .scalar::<i64>()
    .await?
    .unwrap();
    db::query!("INSERT INTO route_review_actions (action_id, version_id) VALUES ({action}, {edit})")
        .statement()
        .await?;
    // The owner's own new version of another route, which was declined. It said nothing of what it was made from.
    let (other, first) = submit(&stage.site, &stage.owner, "Ridge").await?;
    stage.approve(&[first]).await.assert_ok();
    let owner = stage.owner.id() as i64;
    let own = db::query!(
        "INSERT INTO contributed_route_versions (route_id, revision, submitted_by, snapshot, title, folded, activity, geom,
                preview, follow_line, locale, terms, status, reason)
         SELECT route_id, 2, {owner}, jsonb_set(snapshot, '{{segments,0}}', (snapshot->'segments'->0) - 0)
                    || jsonb_build_object('walked_on', '2025-02-20'), 'Ridge', 'ridge', activity,
                ST_RemovePoint(geom, 0), preview, follow_line, 'nb', terms, 'rejected', 'Too short'
           FROM contributed_route_versions WHERE route_id = {other}::uuid RETURNING id"
    )
    .scalar::<i64>()
    .await?
    .unwrap();
    db::query!("UPDATE contributed_routes SET latest_version = {own} WHERE id = {other}::uuid")
        .statement()
        .await?;
    // A new route that waits is a version still.
    let (_, new) = submit(&stage.site, &stage.owner, "New route").await?;

    // The migration, and then the worker at its first start.
    for _ in 0..2 {
        adopt().await?;
    }

    let rows = db::query!(
        "SELECT to_jsonb(s) - 'overview' || jsonb_build_object('measured', s.overview->'distance_m')
           FROM route_suggestions s ORDER BY id"
    )
    .select_as::<Value>()
    .await?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["id"], edit);
    assert_eq!(rows[0]["changes"], json!([{"place":{"before":null, "after":bench}}]));
    assert_eq!(rows[0]["note"], "Fin utsikt");
    assert_eq!(rows[0]["editor"], name);
    assert_eq!(
        (&rows[0]["status"], &rows[0]["measured"]),
        (&json!("pending"), &Value::Null)
    );
    assert_eq!(rows[1]["id"], own);
    assert_eq!(
        (&rows[1]["status"], &rows[1]["reason"]),
        (&json!("rejected"), &json!("Too short"))
    );
    assert_eq!(rows[1]["editor"], Value::Null);
    assert!(rows[1]["measured"].is_f64());
    assert_eq!(rows[1]["changes"][0]["line"]["after"][0].as_array().unwrap().len(), 2);
    assert_eq!(
        rows[1]["changes"][1],
        json!({"field":"walked_on", "before":null, "after":"2025-02-20"})
    );
    let pointers = db::query!("SELECT count(*) FROM contributed_routes WHERE latest_version = published_version")
        .scalar::<i64>()
        .await?;
    assert_eq!(pointers, Some(2));
    let left = db::query!("SELECT latest_version FROM contributed_routes WHERE published_version IS NULL")
        .scalar::<i64>()
        .await?;
    assert_eq!(left, Some(new));
    // The owner reads the same about their route as before, and the log opens what it told of.
    let mine = stage
        .site
        .get(&stage.owner, &format!("/contributed-routes/{other}"))
        .await
        .json();
    assert_eq!(
        (&mine["status"], &mine["reason"]),
        (&json!("rejected"), &json!("Too short"))
    );
    let logged = review(&app, &stage.admin, "details", json!({"action":action})).await;
    logged.assert_ok();
    assert_eq!(names(&logged.json()["route"]), ["North", "Bench"]);
    // A page that was open during the deploy names it by the same number, and the receipt came along.
    stage
        .decide(json!({"ids":[edit], "action":"approve"}))
        .await
        .assert_ok();
    let now = db::query!(
        "SELECT snapshot || jsonb_build_object('revision', revision) FROM public_contributed_routes
          WHERE route_id = {route}::uuid"
    )
    .scalar::<Value>()
    .await?
    .unwrap();
    assert_eq!(now["revision"], 2);
    assert_eq!(names(&now), ["North", "Bench"]);
    Ok(())
}

/// Lists and counts are read by indexes, and the long new lines stay where they are until one is opened.
#[laravel::test]
async fn the_queue_reads_only_what_waits(app: Application) -> laravel::Result<()> {
    let stage = Stage::new(&app, Mount::Account).await?;
    let (sender, route) = (stage.owner.id() as i64, stage.id.clone());
    db::query!(
        "INSERT INTO route_suggestions (subject, kind, submitted_by, base_revision, changes, note, locale, terms, status)
         SELECT {route}::uuid, 'walker', {sender}, 1, '[]', '', 'nb', '', 'accepted' FROM generate_series(1, 20000)"
    )
    .statement()
    .await?;
    db::query!("ANALYZE route_suggestions").statement().await?;
    for (sql, index) in [
        (
            format!("SELECT id FROM route_suggestions WHERE route_id = '{route}' AND status = 'pending'"),
            "route_suggestions_",
        ),
        (
            "SELECT count(*) FROM route_suggestions WHERE status = 'pending'".to_owned(),
            "route_suggestions_queue",
        ),
        (
            format!("SELECT id FROM route_suggestions WHERE subject = '{route}' AND result = 7"),
            "route_suggestions_result",
        ),
        (
            format!(
                "SELECT created_at FROM route_suggestions WHERE submitted_by = {} ORDER BY created_at DESC LIMIT 10",
                sender + 1
            ),
            "route_suggestions_sender",
        ),
    ] {
        let plan = db::default_connection()?
            .query(db::AssertSqlSafe(format!("EXPLAIN (ANALYZE, FORMAT JSON) {sql}")))
            .scalar::<Value>()
            .await?
            .unwrap()
            .to_string();
        assert!(plan.contains(index) && !plan.contains("Seq Scan"), "{sql}: {plan}");
    }
    Ok(())
}

async fn remove_committed(app: &Application) -> laravel::Result<()> {
    app.scope(async || {
        for sql in [
            "DELETE FROM contributed_routes",
            "DELETE FROM users WHERE username LIKE 'suggest%'",
            "DELETE FROM update_outbox",
            "DELETE FROM deleted_credentials",
            "DELETE FROM admin_actions",
        ] {
            db::default_connection()?.query(sql).statement().await?;
        }
        Ok(())
    })
    .await
}

async fn raced(app: &Application) -> laravel::Result<()> {
    let site = Site::on(app, Mount::Api);
    let owner = site.person("suggest_owner").await?;
    let ada = site.person("suggest_ada").await?;
    let mut admins = Vec::new();
    for name in ["suggest_first", "suggest_second"] {
        admins.push(door(app, &administrator(name).await?).await);
    }
    let approve = async |admin: usize, ids: &[i64]| {
        let body = json!({"ids":ids, "action":"approve_selected"});
        review(app, &admins[admin], "routes", body).await.status().as_u16()
    };
    let mut routes = Vec::new();
    for title in ["One", "Two"] {
        let (id, version) = submit(&site, &owner, title).await?;
        assert_eq!(approve(0, &[version]).await, 200);
        routes.push(id);
    }
    let suggest = async |route: usize, n: usize| {
        let mut input = edit(&site, &ada, &routes[route]).await;
        add(&mut input, place("bench", &format!("Bench {n}"), n));
        let path = format!("/contributed-routes/{}/revisions", routes[route]);
        number(&site.post(&ada, &path, input).await)
    };
    let hold = |route: usize| {
        format!(
            "SELECT id FROM contributed_routes WHERE id = '{}' FOR UPDATE",
            routes[route]
        )
    };
    let shown = async |route: usize| {
        let route = routes[route].clone();
        db::query!(
            "SELECT snapshot || jsonb_build_object('revision', revision) FROM public_contributed_routes
              WHERE route_id = {route}::uuid"
        )
        .scalar::<Value>()
        .await
        .unwrap()
        .unwrap()
    };

    // Two administrators, each with a suggestion for the same route: the second starts from what the first published.
    let (a, b) = (suggest(0, 1).await, suggest(0, 2).await);
    let (first, second, both) = in_order(app, hold(0), approve(0, &[a]), approve(1, &[b])).await?;
    assert!(both, "they never both waited");
    assert_eq!((first, second), (200, 200));
    let now = shown(0).await;
    assert_eq!(now["revision"], 3);
    assert_eq!(names(&now), ["North", "Bench 1", "Bench 2"]);

    // The same suggestion is published once.
    let c = suggest(0, 3).await;
    let (first, second, both) = in_order(app, hold(0), approve(0, &[c]), approve(1, &[c])).await?;
    assert!(both, "they never both waited");
    assert_eq!((first, second), (200, 409));
    assert_eq!(shown(0).await["revision"], 4);

    // Selections that overlap in routes, and not in the order of either.
    let (d, e) = (suggest(0, 4).await, suggest(1, 5).await);
    let (f, g) = (suggest(1, 6).await, suggest(0, 7).await);
    for route in [0, 1] {
        assert!(shown(route).await["revision"].as_i64().unwrap() > 0);
    }
    let (first, second, _) = in_order(app, hold(0), approve(0, &[d, e]), approve(1, &[f, g])).await?;
    assert_eq!((first, second), (200, 200));
    assert_eq!(names(&shown(0).await).len(), 6);
    assert_eq!(names(&shown(1).await), ["North", "Bench 5", "Bench 6"]);

    // The sender deletes the account while an administrator approves. Whoever is first, nobody waits forever.
    let last = suggest(1, 8).await;
    let delete = async {
        let body = json!({"password":test_password()});
        site.send(Some(&ada), Method::Delete, "/me", Some(body))
            .await
            .status()
            .as_u16()
    };
    let (approved, deleted, _) = in_order(app, hold(1), approve(0, &[last]), delete).await?;
    assert_eq!((approved, deleted), (200, 204));
    assert!(names(&shown(1).await).contains(&"Bench 8"));
    assert!(shown(1).await.get("editor").is_none());
    Ok(())
}

#[laravel::test]
async fn two_administrators_at_once_publish_everything_once(_app: Application) -> laravel::Result<()> {
    let app = committing().await?;
    remove_committed(&app).await?;
    let outcome = caught(app.scope(async || raced(&app).await)).await;
    remove_committed(&app).await?;
    outcome.unwrap_or_else(|panic| resume_unwind(panic))
}
