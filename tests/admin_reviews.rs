//! End-to-end HTTP review of synthetic submissions. All mail is captured by the framework fake.
mod support;

#[path = "../database/migrations/2026_12_26_190000_link_route_reviews_to_actions.rs"]
mod review_history;

#[path = "../database/migrations/2026_12_26_203000_enable_gravatars_by_default.rs"]
mod default_gravatars;

#[path = "../database/migrations/2026_12_26_210000_require_gravatar_opt_in.rs"]
mod opt_in_gravatars;

#[path = "../database/migrations/2026_12_29_191000_backfill_the_lines_of_reports.rs"]
mod backfill_reported_lines;

#[path = "support/review_mail.rs"]
mod review_mail;

use std::collections::HashSet;

use app::community_mail::{ReviewNotice, SendReviewNotice};
use app::support::{Locale, map_link};
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::{db, mail, queue};
use review_mail::{draft, mail_app, submit};
use serde_json::{Value, json};
use support::accounts::{administrator, door, test_password};
use support::mail_layout::pictures;
use support::people::{Mount, Person, Site};

async fn post(app: &Application, session: &TestResponse, route: &str, body: Value) -> TestResponse {
    app.post(format!("/admin/reviews/{route}"))
        .with_cookies_from(session)
        .json(body)
        .await
}

async fn decide(app: &Application, session: &TestResponse, ids: &[i64], action: &str) -> TestResponse {
    post(app, session, "routes", json!({"ids":ids,"action":action})).await
}

/// The number of what was sent last for a route: the suggestion that waits, or else its newest version.
async fn newest(route: &str) -> i64 {
    db::query!(
        "SELECT coalesce((SELECT max(id) FROM route_suggestions WHERE subject = r.id AND status = 'pending'), latest_version)
           FROM contributed_routes r WHERE id = {route}::uuid"
    )
    .scalar::<i64>()
    .await
    .unwrap()
    .unwrap()
}

/// Approve what was sent last for a route, and answer the version that everybody sees then.
async fn approve_newest(app: &Application, session: &TestResponse, route: &str) -> i64 {
    decide(app, session, &[newest(route).await], "approve_selected")
        .await
        .assert_ok();
    db::query!("SELECT published_version FROM contributed_routes WHERE id = {route}::uuid")
        .scalar::<i64>()
        .await
        .unwrap()
        .unwrap()
}

/// A contributor sees only the approved line and cannot edit the uploader's private library or identity.
#[laravel::test]
async fn a_public_edit_preserves_owner_approval_history_and_privacy(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let editor = site.person("editor").await?;
    let editor_id = editor.id() as i64;
    let session = door(&app, &administrator("reviewer").await?).await;
    let mut first = draft("Park");
    first["show_author"] = json!(true);
    first["walked_on"] = json!("2025-02-20");
    first["duration_s"] = json!(3817);
    let result = site.post(&owner, "/contributed-routes", first).await.json();
    let id = result["id"].as_str().unwrap();
    let path = format!("/contributed-routes/{id}");
    let open = format!("{path}/edit");
    let submit_path = format!("{path}/revisions");
    let history = format!("/api/routes/{id}/history");
    let original = newest(id).await;
    site.get(&editor, &open).await.assert_status(404);
    app.get(&history).await.assert_status(404);
    app.get(format!("/account{open}")).await.assert_status(401);
    decide(&app, &session, &[original], "approve_selected")
        .await
        .assert_ok();
    let base = Site::on(&app, Mount::Api).get(&editor, &open).await.json();
    assert_eq!(base["version_id"], original.to_string());
    assert_eq!(base["route"]["author"], owner.username());
    assert!(base["route"].get("checks").is_none());
    assert_eq!(site.get(&owner, &open).await.json(), base);
    let mut proposal = draft("Park");
    proposal["show_author"] = json!(true);
    proposal["revision"] = json!(1);
    proposal["changes"] = json!("Add a toilet and correct the bend");
    site.post(&editor, &submit_path, proposal.clone())
        .await
        .assert_status(409);
    proposal["route"]["segments"][0][1][0] = json!(10.003);
    proposal["route"]["places"].as_array_mut().unwrap().push(json!({
        "kind":"toilet", "lat":60.002, "lon":10.003, "name":"Facilities", "note":"Open daily"
    }));
    for (field, value) in [
        ("changes", json!(" ")),
        ("licence", json!("CC0")),
        ("show_author", json!(false)),
        ("walked_on", json!("2025-02-21")),
        ("walked", json!(false)),
        ("accepted", json!(false)),
        ("trip_id", json!(id)),
        ("plan_id", json!(id)),
    ] {
        let mut invalid = proposal.clone();
        invalid[field] = value;
        site.post(&editor, &submit_path, invalid).await.assert_status(422);
    }
    let sent = site.post(&editor, &submit_path, proposal.clone()).await;
    sent.assert_ok();
    let next = newest(id).await;
    assert_eq!(sent.json(), json!({"id":id, "revision":1, "suggestion":next}));
    site.get(&editor, &path).await.assert_status(404);
    // Nobody else is stopped by it, or told of it.
    assert_eq!(site.get(&owner, &open).await.json(), base);
    site.post(&editor, &format!("{path}/withdraw"), json!({"revision":2}))
        .await
        .assert_status(404);
    let before = site.get(&owner, &path).await.json();
    assert_eq!(before["revision"], 1);
    assert_eq!(before["route"]["places"].as_array().unwrap().len(), 1);
    let public = app.get(&history).await.json();
    assert_eq!(public["revisions"].as_array().unwrap().len(), 1);
    assert!(!public.to_string().contains("Facilities"));
    // The suggested place is on the map of its sender and of an administrator, and on nobody else's.
    let album = format!("/route-photos/for/route/{id}");
    let queue = format!("/admin/reviews/routes/{id}/photos");
    let suggested = json!([{"kind":"toilet", "lat":60.002, "lon":10.003, "name":"Facilities", "note":"Open daily"}]);
    assert_eq!(site.get(&editor, &album).await.json()["places"], suggested);
    assert_eq!(site.get(&owner, &album).await.json(), json!({"photos":[]}));
    let waiting = app.get(&queue).with_cookies_from(&session).await.json();
    assert_eq!(waiting["places"], suggested);
    db::query!("UPDATE users SET banned_at=now() WHERE id={editor_id}")
        .statement()
        .await?;
    let waiting = app.get(&queue).with_cookies_from(&session).await.json();
    assert_eq!(waiting["places"], json!([]));
    db::query!("UPDATE users SET banned_at=NULL WHERE id={editor_id}")
        .statement()
        .await?;
    decide(&app, &session, &[next], "approve").await.assert_status(409);
    let details = post(&app, &session, "details", json!({"version":next})).await.json();
    assert_eq!(details["submitter"], editor.id());
    assert_eq!(details["owner"], owner.id());
    assert_eq!(details["route"]["editor"], editor.username());
    assert_eq!(details["base_revision"], 1);
    assert_eq!(details["previous"]["places"].as_array().unwrap().len(), 1);
    assert_eq!(details["route"]["places"].as_array().unwrap().len(), 2);
    assert_eq!(details["route"]["duration_s"], 3817);
    assert_eq!(details["route"]["walked_on"], "2025-02-20");
    decide(&app, &session, &[next], "approve").await.assert_ok();
    // An answer that was lost is asked for again, also after the decision.
    assert_eq!(
        site.post(&editor, &submit_path, proposal).await.json()["suggestion"],
        next
    );
    let published = newest(id).await;
    let approved = post(&app, &session, "details", json!({"published":published}))
        .await
        .json();
    assert_eq!(approved["previous"], details["previous"]);
    assert_eq!(approved["route"], details["route"]);
    let community = app.get(format!("/api/routes/{id}")).await.json()["community"].clone();
    assert_eq!(community["author"], owner.username());
    assert_eq!(community["editor"], editor.username());
    assert_eq!(community["revision"], 2);
    assert_eq!(site.get(&editor, &album).await.json(), json!({"photos":[]}));
    let log = app.get(&history).await.json();
    assert_eq!(log["revisions"][0]["editor"], editor.username());
    assert_eq!(log["revisions"][1]["editor"], owner.username());
    let es = |key: &str, items: &str| Locale::Es.t(key).replace("{items}", &items.to_lowercase());
    assert_eq!(
        log["revisions"][0]["changes"],
        format!(
            "• {}\n• {}\n\nAdd a toilet and correct the bend",
            Locale::Es.t("community.editor.amend_added").replace(
                "{items}",
                &format!("{} (Facilities)", Locale::Es.t("trip.story.toilet").to_lowercase())
            ),
            es(
                "community.editor.amend_edited",
                Locale::Es.t("community.editor.amend_line")
            ),
        )
    );
    assert_eq!(log["revisions"][0]["locale"], "es");
    assert_eq!(log["more"], false);
    assert!(!log.to_string().contains("Open daily"));
    let older = app.get(format!("{history}?before=2")).await.json();
    assert_eq!(older["revisions"], json!([log["revisions"][1]]));
    editor.user.erase().await?;
    let anonymized = app.get(&history).await.json();
    assert!(anonymized["revisions"][0]["editor"].is_null());
    assert_eq!(anonymized["revisions"][1]["editor"], owner.username());
    site.post(&owner, &format!("{path}/withdraw"), json!({"revision":2}))
        .await
        .assert_ok();
    app.get(&history).await.assert_status(404);
    site.get(&owner, &open).await.assert_status(404);
    Ok(())
}

/// A new route can be found on the map by its sender and an administrator while it waits, and by nobody else.
#[laravel::test]
async fn a_new_route_in_review_is_shown_to_its_sender_and_administrators(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let owner_id = owner.id() as i64;
    let other = site.person("other").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let sent = site.post(&owner, "/contributed-routes", draft("Park")).await.json();
    let id = sent["id"].as_str().unwrap();
    let version = db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
        .scalar::<i64>()
        .await?
        .unwrap();
    let one = format!("/routes-in-review/{id}");
    let queue = "/admin/reviews/routes";
    let ids = |body: Value| -> Vec<Value> {
        let rows = body["routes"].as_array().unwrap();
        rows.iter().map(|row| row["id"].clone()).collect()
    };
    let queued = async || app.get(queue).with_cookies_from(&session).await;

    let own = site.get(&owner, "/routes-in-review").await;
    own.assert_header("cache-control", "private, no-store");
    let row = own.json()["routes"][0].clone();
    assert_eq!(row["name"], "Park");
    assert_eq!(row["community_revision"], version.to_string());
    assert_eq!(row["follow"], false);
    assert_eq!(row["follow_reason"], "catalogue.follow.in_review");
    assert_eq!(row["marker"], row["walker_path"][0]);
    assert_eq!(queued().await.json()["routes"][0], row);
    let preview = site.get(&owner, &one).await.json();
    assert_eq!(preview["waiting"], true);
    assert_eq!(preview["result"]["follow"], false);
    assert_eq!(preview["community"]["places"][0]["name"], "North");
    assert_eq!(preview["community"]["locale"], "es");
    assert_eq!(preview["lines"][0][0], row["marker"]);
    assert!(preview["community"].get("can_contact").is_none());
    let opened = app.get(format!("{queue}/{id}")).with_cookies_from(&session).await;
    assert_eq!(opened.json(), preview);
    // The apps have the same reads.
    let api = Site::on(&app, Mount::Api);
    assert_eq!(ids(api.get(&owner, "/routes-in-review").await.json()), [json!(id)]);

    // Nobody else, neither here, behind the review door nor in what is public.
    assert_eq!(site.get(&other, "/routes-in-review").await.json(), json!({"routes":[]}));
    site.get(&other, &one).await.assert_status(404);
    app.get(format!("/account{one}")).await.assert_status(401);
    let ordinary = app
        .post("/login")
        .form([("email", other.user.email.as_str()), ("password", test_password())])
        .await;
    for path in [queue.to_owned(), format!("{queue}/{id}")] {
        app.get(&path).with_cookies_from(&ordinary).await.assert_status(404);
    }
    app.get(format!("/api/routes/{id}")).await.assert_status(404);

    // A banned person's is out of the queue, and so is one that was withdrawn.
    for (banned, listed) in [(true, 0), (false, 1)] {
        db::query!("UPDATE users SET banned_at=CASE WHEN {banned} THEN now() END WHERE id={owner_id}")
            .statement()
            .await?;
        assert_eq!(ids(queued().await.json()).len(), listed);
    }

    // Approved, it is public and waits no more. A change to it is no new route.
    decide(&app, &session, &[version], "approve_selected").await.assert_ok();
    assert_eq!(queued().await.json(), json!({"routes":[]}));
    site.get(&owner, &one).await.assert_status(404);
    assert!(
        app.get(format!("/api/routes/{id}"))
            .await
            .json()
            .get("waiting")
            .is_none()
    );
    db::query!("UPDATE contributed_route_versions SET status='pending' WHERE id={version}")
        .statement()
        .await?;
    assert_eq!(site.get(&owner, "/routes-in-review").await.json(), json!({"routes":[]}));

    let second = site.post(&owner, "/contributed-routes", draft("Ridge")).await.json();
    let path = format!("/contributed-routes/{}", second["id"].as_str().unwrap());
    assert_eq!(
        ids(site.get(&owner, "/routes-in-review").await.json()),
        [second["id"].clone()]
    );
    site.post(&owner, &format!("{path}/withdraw"), json!({"revision":1}))
        .await
        .assert_ok();
    assert_eq!(queued().await.json(), json!({"routes":[]}));
    Ok(())
}

/// An editor who knows a place need not claim to have walked the route. The stored base decides the scope of the edit.
#[laravel::test]
async fn only_place_changes_can_skip_the_walk_declaration(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let editor = site.person("editor").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let mut edit = draft("Park");
    edit["walked"] = json!(false);
    site.post(&editor, "/contributed-routes", edit.clone())
        .await
        .assert_status(422);
    let (id, first) = submit(&site, &owner, "Park").await?;
    decide(&app, &session, &[first], "approve_selected").await.assert_ok();
    let path = format!("/contributed-routes/{id}/revisions");
    edit["show_author"] = json!(true);
    edit["revision"] = json!(1);
    edit["changes"] = json!("Update places");
    site.post(&editor, &path, edit.clone()).await.assert_status(409);

    let parking = edit["route"]["places"][0].clone();
    let toilet = json!({"kind":"toilet", "lat":60.002, "lon":10.003, "name":"Facilities", "note":null});
    edit["route"]["places"] = json!([parking, toilet]);
    for (field, value) in [
        ("/accepted", json!(false)),
        ("/terms", json!("expired")),
        ("/route/segments/0/1/2", json!(24.0)),
    ] {
        let mut mixed = edit.clone();
        *mixed.pointer_mut(field).unwrap() = value;
        site.post(&editor, &path, mixed).await.assert_status(422);
    }

    // What the route is called and said to be can be corrected by whoever knows it.
    let mut facts = edit.clone();
    for (field, value) in [
        ("/route/title", json!("New title")),
        ("/route/description", json!("New description")),
        ("/activity", json!("cycling")),
        ("/grade", json!("easy")),
        ("/finish", json!("return_same_way")),
        ("/months", json!([5])),
        ("/suitable", json!([])),
        ("/access", json!("Train")),
    ] {
        *facts.pointer_mut(field).unwrap() = value;
    }
    site.post(&editor, &path, facts).await.assert_ok();
    let taken_back = format!("/contributed-routes/{id}/suggestions/{}/withdraw", newest(&id).await);
    site.post(&editor, &taken_back, json!({})).await.assert_ok();

    let mut moved = toilet.clone();
    moved["lon"] = json!(10.004);
    let mut renamed = moved.clone();
    renamed["name"] = json!("West");
    for (index, places) in [
        json!([parking, toilet]),
        json!([parking, moved]),
        json!([parking, renamed]),
        json!([parking]),
    ]
    .into_iter()
    .enumerate()
    {
        edit["revision"] = json!(index + 1);
        edit["route"]["places"] = places;
        site.post(&editor, &path, edit.clone()).await.assert_ok();
        let version = newest(&id).await;
        let details = post(&app, &session, "details", json!({"version":version})).await.json();
        assert_eq!(details["route"]["places"], edit["route"]["places"]);
        assert!(details["route"].get("walked").is_none());
        assert_eq!(details["route"]["walked_on"], details["previous"]["walked_on"]);
        decide(&app, &session, &[version], "approve_selected").await.assert_ok();
        // A suggestion is a list of changes, and the order of the places is none.
        edit["revision"] = json!(index + 2);
        edit["route"]["places"].as_array_mut().unwrap().reverse();
        site.post(&editor, &path, edit.clone()).await.assert_status(409);
    }
    Ok(())
}

#[laravel::test]
async fn refusal_or_loss_of_an_editor_never_takes_down_the_uploaders_route(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let mut editor = site.person("editor").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let (id, first) = submit(&site, &owner, "River").await?;
    decide(&app, &session, &[first], "approve_selected").await.assert_ok();
    let path = format!("/contributed-routes/{id}");
    let mut proposal = draft("River park");
    proposal["show_author"] = json!(true);
    proposal["revision"] = json!(1);
    proposal["changes"] = json!("New name");
    let offer = async || {
        site.post(&editor, &format!("{path}/revisions"), proposal.clone())
            .await
            .assert_ok();
        newest(&id).await
    };
    let rejected = offer().await;
    post(
        &app,
        &session,
        "routes",
        json!({"ids":[rejected],"action":"reject","reason":"Wrong river"}),
    )
    .await
    .assert_ok();
    let original = site.get(&owner, &path).await.json();
    assert_eq!(original["route"]["title"], "River");
    assert!(original["reason"].is_null());
    let pending = offer().await;
    editor.user.ban(None).await?;
    decide(&app, &session, &[pending], "approve_selected")
        .await
        .assert_status(409);
    let open = site.get(&owner, &format!("{path}/edit")).await.json();
    assert_eq!(open["revision"], 1);
    assert!(open["route"]["author"].is_null());
    editor.user.erase().await?;
    let history = app.get(format!("/api/routes/{id}/history")).await.json();
    assert_eq!(history["revisions"].as_array().unwrap().len(), 1);
    assert!(!history.to_string().contains("Wrong river"));
    Ok(())
}

#[laravel::test]
async fn a_new_publication_starts_its_own_history_even_after_the_previous_editor_leaves(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let editor = site.person("editor").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let (id, first) = submit(&site, &owner, "Creek").await?;
    decide(&app, &session, &[first], "approve_selected").await.assert_ok();
    let path = format!("/contributed-routes/{id}");
    let mut proposal = draft("River");
    proposal["revision"] = json!(1);
    proposal["show_author"] = json!(true);
    proposal["changes"] = json!("New title");
    site.post(&editor, &format!("{path}/revisions"), proposal)
        .await
        .assert_ok();
    site.post(&owner, &format!("{path}/withdraw"), json!({"revision":1}))
        .await
        .assert_ok();
    editor.user.erase().await?;

    let mut update = draft("Brook");
    update["revision"] = json!(1);
    update["from_index"] = json!(0);
    update["to_index"] = json!(2);
    let sent = site.put(&owner, &path, update).await;
    sent.assert_ok();
    assert_eq!(sent.json()["revision"], 2);
    let next = newest(&id).await;
    decide(&app, &session, &[next], "approve_selected").await.assert_ok();
    let history = app.get(format!("/api/routes/{id}/history")).await.json();
    assert_eq!(history["revisions"].as_array().unwrap().len(), 1);
    assert_eq!(history["revisions"][0]["revision"], 2);
    Ok(())
}

#[laravel::test]
async fn approval_records_the_review_of_each_opened_version_and_rolls_back_an_incomplete_batch(
    app: Application,
) -> laravel::Result<()> {
    let queue = queue::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let admin = administrator("first").await?;
    let a = door(&app, &admin).await;
    let b = door(&app, &administrator("second").await?).await;
    let (_, first) = submit(&site, &owner, "Woodland").await?;
    let (_, second) = submit(&site, &owner, "Lake").await?;
    queue.assert_not_pushed::<SendReviewNotice>();
    let list = app
        .get("/admin/turforslag?sort=title&page=99")
        .with_cookies_from(&a)
        .await;
    list.assert_ok()
        .assert_inertia()
        .component("admin/Reviews")
        .equals("pending_reviews", 2)
        .equals("total", 2)
        .equals("page", 1)
        .equals("rows.0.title", "Lake");
    assert!(!list.text().contains("Note for preview"));
    let page = list.assert_inertia();
    let messages = &page.page().props["messages"];
    for field in [
        "amend_added",
        "amend_moved",
        "activity",
        "grade",
        "finish",
        "months",
        "access",
    ] {
        assert!(messages[format!("community.editor.{field}")].is_string(), "{field}");
    }
    app.get("/admin/turforslag?q=wOOd")
        .with_cookies_from(&a)
        .await
        .assert_ok()
        .assert_inertia()
        .equals("total", 1);
    decide(&app, &a, &[first], "review").await.assert_status(409);
    decide(&app, &a, &[first], "approve").await.assert_status(409);
    let preview = post(&app, &a, "details", json!({"version":first})).await;
    preview.assert_ok();
    assert_eq!(preview.json()["route"]["places"][0]["note"], "Note for preview");
    assert!(preview.json()["route"]["author"].is_null());
    decide(&app, &b, &[first], "review").await.assert_status(409);
    decide(&app, &b, &[first], "approve").await.assert_status(409);
    decide(&app, &a, &[first, second], "approve").await.assert_status(409);
    assert_eq!(
        db::query!("SELECT count(*) FROM route_review_receipts WHERE reviewed")
            .scalar::<i64>()
            .await?,
        Some(0)
    );
    assert_eq!(
        db::query!("SELECT count(*) FROM public_contributed_routes")
            .scalar::<i64>()
            .await?,
        Some(0)
    );
    post(&app, &a, "details", json!({"version":second})).await.assert_ok();
    // Older clients can still mark a version separately. Approval must not duplicate that audit entry.
    decide(&app, &a, &[second], "review").await.assert_ok();
    decide(&app, &a, &[second], "review").await.assert_ok();
    decide(&app, &a, &[first, second], "approve").await.assert_ok();
    decide(&app, &b, &[first], "reject").await.assert_status(422);
    decide(&app, &a, &[first], "approve").await.assert_status(409);
    assert_eq!(
        db::query!("SELECT count(*) FROM public_contributed_routes")
            .scalar::<i64>()
            .await?,
        Some(2)
    );
    assert_eq!(
        db::query!("SELECT count(*) FROM admin_actions WHERE action='review_route' AND fields='[]'::jsonb")
            .scalar::<i64>()
            .await?,
        Some(2)
    );
    assert_eq!(
        db::query!("SELECT count(*) FROM admin_actions WHERE action='approve_route' AND fields='[]'::jsonb")
            .scalar::<i64>()
            .await?,
        Some(2)
    );
    app.get("/admin/turforslag")
        .with_cookies_from(&a)
        .await
        .assert_inertia()
        .equals("pending_reviews", 0);
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn queue_approval_publishes_the_selected_versions_together_without_faking_reviews(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let admin = administrator("reviewer").await?;
    let a = door(&app, &admin).await;
    let (_, first) = submit(&site, &owner, "Woodland").await?;
    let (_, second) = submit(&site, &owner, "Lake").await?;
    let approval = "approve_selected";
    decide(&app, &a, &[], approval).await.assert_status(422);
    decide(&app, &a, &[first; 26], approval).await.assert_status(422);
    decide(&app, &a, &[first, second + 1], approval)
        .await
        .assert_status(409);
    assert_eq!(mail.sent::<ReviewNotice>().len(), 4);
    app.get("/admin/logg")
        .with_cookies_from(&a)
        .await
        .assert_inertia()
        .equals("total", 0);
    decide(&app, &a, &[first, second], approval)
        .await
        .assert_ok()
        .assert_json_path("count", 2);
    decide(&app, &a, &[second], approval).await.assert_status(409);
    assert_eq!(
        db::query!("SELECT count(*) FROM public_contributed_routes")
            .scalar::<i64>()
            .await?,
        Some(2)
    );
    assert_eq!(
        db::query!("SELECT count(*) FROM route_review_receipts")
            .scalar::<i64>()
            .await?,
        Some(0)
    );
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), 6);
    assert!(
        sent[4..]
            .iter()
            .all(|m| m.has_to(&owner.user.email) && m.subject() == Locale::Es.t("mail.reviews.published"))
    );
    app.get("/admin/logg")
        .with_cookies_from(&a)
        .await
        .assert_inertia()
        .equals("total", 2)
        .equals("rows.0.route_title", "Lake")
        .equals("rows.1.route_title", "Woodland")
        .equals("rows.1.action", "approve_route");
    Ok(())
}

#[laravel::test]
async fn the_log_opens_the_acted_on_version_read_only_and_loses_access_on_withdrawal(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let a = door(&app, &administrator("first").await?).await;
    let b = door(&app, &administrator("second").await?).await;
    let (id, version) = submit(&site, &owner, "First title").await?;
    post(&app, &a, "details", json!({"version":version})).await.assert_ok();
    decide(&app, &a, &[version], "review").await.assert_ok();
    let review = db::query!("SELECT id FROM admin_actions WHERE action='review_route'")
        .scalar::<i64>()
        .await?
        .unwrap();
    let inspect = async |action: i64| post(&app, &b, "details", json!({"action":action})).await;
    inspect(review).await.assert_ok();
    decide(&app, &b, &[version], "review").await.assert_status(409);
    decide(&app, &a, &[version], "approve").await.assert_ok();
    let approval = db::query!("SELECT id FROM admin_actions WHERE action='approve_route'")
        .scalar::<i64>()
        .await?
        .unwrap();
    post(&app, &a, "details", json!({"action":approval, "version":version}))
        .await
        .assert_status(422);
    inspect(approval + 1).await.assert_status(409);
    let path = format!("/contributed-routes/{id}");
    let mut update = draft("New title");
    update["revision"] = json!(1);
    update["from_index"] = json!(0);
    update["to_index"] = json!(2);
    site.put(&owner, &path, update.clone()).await.assert_ok();
    decide(&app, &a, &[version], "approve_selected")
        .await
        .assert_status(409);
    let log = app.get("/admin/logg").with_cookies_from(&a).await;
    log.assert_ok()
        .assert_inertia()
        .equals("rows.0.route_title", "First title")
        .equals("rows.0.revision", 1)
        .equals("rows.1.route_title", "First title");
    for text in ["New title", "Note for preview", &owner.user.email, &id] {
        assert!(!log.text().contains(text));
    }
    let detail = inspect(approval).await.json();
    assert_eq!(detail["route"]["title"], "First title");
    assert_eq!(detail["route"]["places"][0]["note"], "Note for preview");
    assert!(detail["previous"].is_null());
    site.post(&owner, &format!("{path}/withdraw"), json!({"revision":1}))
        .await
        .assert_ok();
    inspect(approval).await.assert_status(409);
    // What waited is the owner's draft now, and has the next number.
    update["revision"] = json!(2);
    site.put(&owner, &path, update).await.assert_ok();
    inspect(review).await.assert_status(409);
    let log = app.get("/admin/logg").with_cookies_from(&a).await;
    log.assert_inertia().equals("total", 2);
    assert!(!log.text().contains("First title"));
    Ok(())
}

#[laravel::test]
async fn the_log_and_selected_approval_recheck_the_account(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let mut owner = site.person("owner").await?;
    let a = door(&app, &administrator("first").await?).await;
    let (_, one) = submit(&site, &owner, "Lookout").await?;
    let (_, two) = submit(&site, &owner, "Waiting").await?;
    decide(&app, &a, &[one], "approve_selected").await.assert_ok();
    let action = db::query!("SELECT id FROM admin_actions WHERE action='approve_route'")
        .scalar::<i64>()
        .await?
        .unwrap();
    owner.user.ban(None).await?;
    decide(&app, &a, &[two], "approve_selected").await.assert_status(409);
    post(&app, &a, "details", json!({"action":action}))
        .await
        .assert_status(409);
    assert!(
        !app.get("/admin/logg")
            .with_cookies_from(&a)
            .await
            .text()
            .contains("Lookout")
    );
    owner.user.unban().await?;
    post(&app, &a, "details", json!({"action":action})).await.assert_ok();
    owner.user.erase().await?;
    post(&app, &a, "details", json!({"action":action}))
        .await
        .assert_status(409);
    Ok(())
}

#[laravel::test]
async fn old_actions_are_linked_only_for_unambiguous_writes_in_the_same_transaction(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let single = site.person("single").await?;
    let batch = site.person("batch").await?;
    let a = door(&app, &administrator("admin").await?).await;
    let (_, one) = submit(&site, &single, "First").await?;
    let (_, two) = submit(&site, &batch, "Second").await?;
    let (_, three) = submit(&site, &batch, "Third").await?;
    post(&app, &a, "details", json!({"version":one})).await.assert_ok();
    decide(&app, &a, &[one], "review").await.assert_ok();
    decide(&app, &a, &[one, two, three], "approve_selected")
        .await
        .assert_ok();
    db::transaction(async |tx| {
        tx.query("DROP VIEW visible_route_review_actions").statement().await?;
        tx.query("DROP TABLE route_review_actions").statement().await?;
        review_history::migrate(tx).await
    })
    .await?;
    let log = app.get("/admin/logg").with_cookies_from(&a).await;
    let page = log.assert_inertia();
    assert!(page.page().props["messages"]["community.editor.amend_added"].is_string());
    log.assert_inertia()
        .equals("rows.2.route_title", "First")
        .equals("rows.3.route_title", "First");
    assert_eq!(
        db::query!("SELECT count(*) FROM route_review_actions")
            .scalar::<i64>()
            .await?,
        Some(2)
    );
    Ok(())
}

#[laravel::test]
async fn replacing_rejecting_or_removing_a_revision_never_approves_it_by_accident(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let a = door(&app, &administrator("first").await?).await;
    let (id, first) = submit(&site, &owner, "A").await?;
    post(&app, &a, "details", json!({"version":first})).await.assert_ok();
    decide(&app, &a, &[first], "review").await.assert_ok();
    decide(&app, &a, &[first], "approve").await.assert_ok();
    let path = format!("/contributed-routes/{id}");
    let mut current = first;
    for title in ["B", "C"] {
        let mut update = draft(title);
        update["revision"] = json!(1);
        update["from_index"] = json!(0);
        update["to_index"] = json!(2);
        // The second is sent in place of the first, which an administrator has open.
        let sent = if title == "B" {
            site.put(&owner, &path, update).await
        } else {
            site.put(&owner, &format!("{path}/suggestions/{current}"), update).await
        };
        sent.assert_ok();
        decide(&app, &a, &[current], "approve").await.assert_status(409);
        current = newest(&id).await;
        decide(&app, &a, &[current], "approve").await.assert_status(409);
        post(&app, &a, "details", json!({"version":current})).await.assert_ok();
        decide(&app, &a, &[current], "review").await.assert_ok();
    }
    let preview = post(&app, &a, "details", json!({"version":current})).await.json();
    assert_eq!(preview["previous"]["title"], "A");
    assert_eq!(preview["route"]["title"], "C");
    post(
        &app,
        &a,
        "routes",
        json!({"ids":[current],"action":"reject","reason":"  "}),
    )
    .await
    .assert_status(422);
    post(
        &app,
        &a,
        "routes",
        json!({"ids":[current],"action":"reject","reason":"Check this"}),
    )
    .await
    .assert_ok();
    assert_eq!(site.get(&owner, &path).await.json()["reason"], "Check this");
    for (filter, title, total) in [("accepted", "A", 1), ("rejected", "C", 1), ("all", "A", 2)] {
        app.get(format!("/admin/turforslag?status={filter}"))
            .with_cookies_from(&a)
            .await
            .assert_inertia()
            .equals("rows.0.title", title)
            .equals("total", total);
    }
    let action = db::query!("SELECT id FROM admin_actions WHERE action='reject_route'")
        .scalar::<i64>()
        .await?
        .unwrap();
    let log = post(&app, &a, "details", json!({"action":action})).await.json();
    assert_eq!(log["reason"], "Check this");
    assert_eq!(log["route"]["title"], "C");
    assert_eq!(
        db::query!("SELECT title FROM public_contributed_routes")
            .scalar::<String>()
            .await?
            .as_deref(),
        Some("A")
    );
    post(
        &app,
        &a,
        "routes",
        json!({"ids":[current],"action":"remove","reason":"Hazard","published":current}),
    )
    .await
    .assert_status(409);
    post(
        &app,
        &a,
        "routes",
        json!({"ids":[current],"action":"remove","reason":"Hazard","published":first}),
    )
    .await
    .assert_ok();
    assert_eq!(
        db::query!("SELECT count(*) FROM public_contributed_routes")
            .scalar::<i64>()
            .await?,
        Some(0)
    );
    assert_eq!(site.get(&owner, &path).await.json()["status"], "removed");
    post(&app, &a, "details", json!({"action":action}))
        .await
        .assert_status(409);
    Ok(())
}

#[laravel::test]
async fn only_approved_routes_show_the_deciding_admin_and_keep_the_date_after_account_deletion(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let deciding = administrator("deciding").await?;
    let session = door(&app, &administrator("reading").await?).await;
    let (_, version) = submit(&site, &owner, "Path").await?;
    let row = async || {
        let page = app
            .get("/admin/turforslag?status=all")
            .with_cookies_from(&session)
            .await;
        page.assert_inertia().page().props["rows"][0].clone()
    };
    let pending = row().await;
    assert!(pending.get("approved_by").is_none() && pending.get("approved_at").is_none());
    decide(&app, &door(&app, &deciding).await, &[version], "approve_selected")
        .await
        .assert_ok();
    let approved = row().await;
    assert_eq!(approved["approved_by"], "deciding");
    assert!(approved["approved_at"].is_string());
    deciding.erase().await?;
    let deleted = row().await;
    assert!(deleted.get("approved_by").is_none());
    assert_eq!(deleted["approved_at"], approved["approved_at"]);
    Ok(())
}

#[laravel::test]
async fn a_link_from_the_map_opens_a_new_route_in_review_and_then_only_the_published_version(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let who = owner.id();
    db::query!("UPDATE users SET is_admin=true WHERE id={who}")
        .statement()
        .await?;
    let a = door(&app, &owner.user).await;
    let second = administrator("second").await?;
    let b = door(&app, &second).await;
    let (id, version) = submit(&site, &owner, "Published path").await?;
    let link = format!("/admin/turforslag?route={id}");
    let open = async || app.get(&link).with_cookies_from(&a).await;
    let inspect = async || post(&app, &a, "details", json!({"published":version})).await;
    // With nothing published, it is the one that waits.
    open()
        .await
        .assert_inertia()
        .equals("linkedRoute", true)
        .equals("rows.0.id", version)
        .equals("rows.0.status", "pending")
        .equals("total", 1);
    inspect().await.assert_status(409);
    decide(&app, &a, &[version], "approve_selected").await.assert_ok();
    let detail = inspect().await.json();
    assert_eq!(detail["adminId"], who);
    assert_eq!(detail["canEdit"], true);
    assert_eq!(detail["hasNewer"], false);
    assert_eq!(detail["owner"], who);
    let other = post(&app, &b, "details", json!({"published":version})).await.json();
    assert_eq!(other["adminId"], second.id);
    assert_eq!(other["canEdit"], false);
    post(&app, &a, "details", json!({"published":version,"version":version}))
        .await
        .assert_status(422);
    laravel::feature::deactivate(app::features::contributed_routes_open).await?;
    assert_eq!(inspect().await.json()["canEdit"], false);
    laravel::feature::activate(app::features::contributed_routes_open).await?;
    let path = format!("/contributed-routes/{id}");
    let mut update = draft("New draft");
    update["revision"] = json!(1);
    update["from_index"] = json!(0);
    update["to_index"] = json!(2);
    site.put(&owner, &path, update).await.assert_ok();
    let page = open().await;
    page.assert_inertia()
        .equals("linkedRoute", true)
        .equals("filters.status", "accepted")
        .equals("rows.0.id", version)
        .equals("rows.0.title", "Published path")
        .equals("rows.0.approved_by", owner.username())
        .equals("total", 1);
    assert!(!page.text().contains("New draft"));
    let filtered = async |query: &str| {
        app.get(format!("/admin/turforslag?{query}"))
            .with_cookies_from(&b)
            .await
    };
    filtered("status=accepted&q=Published")
        .await
        .assert_inertia()
        .equals("rows.0.id", version)
        .equals("rows.0.title", "Published path")
        .equals("rows.0.approved_by", owner.username())
        .equals("total", 1);
    filtered("status=accepted&q=New")
        .await
        .assert_inertia()
        .equals("total", 0);
    filtered("status=all")
        .await
        .assert_inertia()
        .equals("rows.1.title", "New draft")
        .equals("total", 2);
    filtered("kind=reports&status=accepted") // Old bookmarks also open the unified queue.
        .await
        .assert_inertia()
        .equals("total", 1);
    let linked = inspect().await.json();
    assert_eq!(linked["canEdit"], true);
    assert_eq!(linked["hasNewer"], true);
    assert_eq!(linked["route"]["title"], "Published path");
    assert!(linked["previous"].is_null());
    for route in ["", "invalid", "00000000-0000-0000-0000-000000000000"] {
        app.get(format!("/admin/turforslag?route={route}"))
            .with_cookies_from(&a)
            .await
            .assert_inertia()
            .equals("linkedRoute", true)
            .equals("total", 0);
    }
    let queue = app.get("/admin/turforslag").with_cookies_from(&a).await;
    queue
        .assert_inertia()
        .equals("rows.0.title", "New draft")
        .equals("total", 1);
    assert!(!queue.assert_inertia().page().props.contains_key("linkedRoute"));
    let new = approve_newest(&app, &a, &id).await;
    inspect().await.assert_status(409);
    site.post(&owner, &format!("{path}/withdraw"), json!({"revision":2}))
        .await
        .assert_ok();
    open().await.assert_inertia().equals("total", 0);
    post(&app, &a, "details", json!({"published":new}))
        .await
        .assert_status(409);
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn removing_the_live_version_also_stops_a_pending_revision(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let admin = door(&app, &administrator("reviewer").await?).await;
    let (id, live) = submit(&site, &owner, "Public trail").await?;
    decide(&app, &admin, &[live], "approve_selected").await.assert_ok();
    let path = format!("/contributed-routes/{id}");
    let mut update = draft("Pending trail");
    update["revision"] = json!(1);
    update["from_index"] = json!(0);
    update["to_index"] = json!(2);
    site.put(&owner, &path, update.clone()).await.assert_ok();
    let pending = newest(&id).await;
    let take_down = async |row: i64, shown: i64| {
        post(
            &app,
            &admin,
            "routes",
            json!({
                "action":"remove", "ids":[row], "published":shown, "reason":"Private place"
            }),
        )
        .await
    };
    take_down(live, pending).await.assert_status(409);
    take_down(pending, pending).await.assert_status(409);
    // The row of the suggestion takes down the published route, as its page offers.
    take_down(pending, live).await.assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), 6);
    assert!(sent.last().unwrap().has_to(&owner.user.email));
    assert_eq!(site.get(&owner, &path).await.json()["reason"], "Private place");
    app.get(format!("/api/routes/{id}")).await.assert_status(404);
    decide(&app, &admin, &[pending], "approve_selected")
        .await
        .assert_status(409);
    site.put(&owner, &path, update).await.assert_status(409);
    Ok(())
}

#[laravel::test]
async fn migrating_to_gravatar_opt_in_quarantines_existing_photos_and_keeps_opt_out(
    app: Application,
) -> laravel::Result<()> {
    let http = laravel::http::client::fake().prevent_stray_requests();
    let saved = support::accounts::mari().await?.id;
    let other = support::accounts::kari().await?.id;
    let off = support::accounts::account("off").await?.id;
    let before =
        db::query!("INSERT INTO user_gravatars(user_id,png) VALUES ({saved},'photo') RETURNING image_id::text")
            .scalar::<String>()
            .await?
            .unwrap();
    // Replay the earlier migration, then model one account turning off the automatic setting.
    db::transaction(async |tx| {
        default_gravatars::migrate(tx).await?;
        tx.query("ALTER TABLE user_gravatars DROP COLUMN opted_in_at")
            .statement()
            .await?;
        Ok(())
    })
    .await?;
    assert_eq!(
        db::query!("SELECT image_id::text FROM user_gravatars WHERE user_id={saved} AND png='photo'")
            .scalar::<String>()
            .await?,
        Some(before.clone())
    );
    assert_eq!(
        db::query!("SELECT count(*) FROM user_gravatars WHERE user_id={other} AND png IS NULL AND retry_at IS NULL")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    db::query!("DELETE FROM user_gravatars WHERE user_id={off}")
        .statement()
        .await?;
    db::transaction(async |tx| opt_in_gravatars::migrate(tx).await).await?;
    support::accounts::account("later").await?;
    app.assert_database_count("user_gravatars", 1).await;
    assert_eq!(
        db::query!(
            "SELECT image_id::text FROM user_gravatars WHERE user_id={saved} AND png='photo' AND opted_in_at IS NULL"
        )
        .scalar::<String>()
        .await?,
        Some(before.clone())
    );
    app.get(format!("/avatars/{before}")).await.assert_status(404);
    http.assert_sent_count(0);
    Ok(())
}

#[laravel::test]
async fn only_a_current_public_byline_can_offer_contact_or_a_gravatar_even_if_the_username_is_reused(
    app: Application,
) -> laravel::Result<()> {
    let http = laravel::http::client::fake().prevent_stray_requests();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let reviewer = door(&app, &administrator("reviewer").await?).await;
    let mut submission = draft("Named path");
    submission["show_author"] = json!(true);
    let route = site.post(&owner, "/contributed-routes", submission).await.json();
    let id = route["id"].as_str().unwrap();
    let version = db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
        .scalar::<i64>()
        .await?
        .unwrap();
    decide(&app, &reviewer, &[version], "approve_selected")
        .await
        .assert_ok();
    let preview = async || app.get(format!("/api/routes/{id}")).await.json();
    let named = preview().await;
    assert_eq!(named["community"]["author"], owner.username());
    assert_eq!(named["community"]["can_contact"], true);
    assert_eq!(named["community"]["locale"], "es");
    assert!(named["community"].get("owner_id").is_none());
    let who = owner.id();
    assert!(named["community"].get("gravatar").is_none());
    db::query!("INSERT INTO user_gravatars (user_id,png) VALUES ({who},'old')")
        .statement()
        .await?;
    assert!(preview().await["community"].get("gravatar").is_none());
    let photo = db::query!("UPDATE user_gravatars SET opted_in_at=now(),png='new',image_id=DEFAULT WHERE user_id={who} RETURNING image_id::text")
        .scalar::<String>()
        .await?
        .unwrap();
    assert_eq!(preview().await["community"]["gravatar"], photo);
    assert!(!named.to_string().contains(&owner.user.email));
    http.assert_sent_count(0);
    let (anonymous, version) = submit(&site, &owner, "Anonymous path").await?;
    decide(&app, &reviewer, &[version], "approve_selected")
        .await
        .assert_ok();
    let hidden = app.get(format!("/api/routes/{anonymous}")).await.json();
    assert!(hidden["community"]["author"].is_null());
    assert!(hidden["community"].get("gravatar").is_none());
    assert!(!hidden.to_string().contains(&photo));
    app.delete("/profile/gravatar")
        .acting_as(&owner.user)
        .await
        .assert_redirect_to("/profil");
    let disabled = preview().await;
    assert_eq!(disabled["community"]["can_contact"], true);
    assert!(disabled["community"].get("gravatar").is_none());
    app.get(format!("/avatars/{photo}")).await.assert_status(404);
    http.assert_sent_count(0);

    // With the photo enabled again, neither an old byline nor its new holder may supply an avatar.
    db::query!("INSERT INTO user_gravatars (user_id,png,opted_in_at) VALUES ({who},'new',now())")
        .statement()
        .await?;
    assert!(preview().await["community"]["gravatar"].is_string());
    db::query!("UPDATE users SET username='renamed_owner' WHERE id={who}")
        .statement()
        .await?;
    let replacement = site.person("owner2").await?;
    let replacement = replacement.id();
    let old = owner.username();
    db::query!("UPDATE users SET username={old} WHERE id={replacement}")
        .statement()
        .await?;
    let stale = preview().await;
    assert_eq!(stale["community"]["author"], old);
    assert!(stale["community"].get("can_contact").is_none());
    assert!(stale["community"].get("gravatar").is_none());
    assert!(!stale.to_string().contains("renamed_owner"));
    owner.user.erase().await?;
    let erased = preview().await;
    assert!(erased["community"].get("can_contact").is_none());
    assert!(erased["community"].get("gravatar").is_none());
    Ok(())
}

#[laravel::test]
async fn privacy_reports_never_publish_and_observations_can_expire_or_be_resolved(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let a = door(&app, &administrator("first").await?).await;
    let (route_id, version) = submit(&site, &owner, "Forest").await?;
    post(&app, &a, "details", json!({"version":version})).await.assert_ok();
    decide(&app, &a, &[version], "review").await.assert_ok();
    decide(&app, &a, &[version], "approve").await.assert_ok();
    for category in ["privacy", "danger", "correction"] {
        let response = site
            .post(
                &owner,
                "/route-reports",
                json!({"route_id":route_id,"category":category,"revision":version.to_string(),
            "message":"Synthetic obstacle","observed_on":"2025-01-01","locale":"nb"}),
            )
            .await;
        response.assert_status(201);
        let id = response.json()["id"].as_str().unwrap().to_owned();
        app.get("/admin/turforslag?kind=reports&q=obstacle")
            .with_cookies_from(&a)
            .await
            .assert_inertia()
            .equals("total", 1);
        let detail = post(&app, &a, "details", json!({"report":id})).await.json();
        assert_eq!(detail["report"]["message"], "Synthetic obstacle");
        let send = async |action: &str, expires: Option<&str>| {
            post(
                &app,
                &a,
                "reports",
                json!({"id":id,"action":action,"expires_on":expires}),
            )
            .await
        };
        match category {
            "privacy" => {
                send("approve", None).await.assert_status(422);
            }
            "danger" => {
                send("approve", Some("2000-01-01")).await.assert_status(422);
                send("approve", Some("2099-12-31")).await.assert_ok();
                send("approve", None).await.assert_status(409);
            }
            _ => {
                db::query!("UPDATE route_reports SET target='retired' WHERE id={id}::uuid")
                    .statement()
                    .await?;
                send("approve", None).await.assert_status(409);
            }
        }
        send("resolve", None).await.assert_ok();
    }
    Ok(())
}

/// The number of a suggestion from the author of a route: the last version without the first `cut` points of the last one, so
/// that `left` of the draft's three are left.
async fn revise(site: &Site<'_>, owner: &Person, id: &str, revision: i64, (cut, left): (usize, usize)) -> i64 {
    let mut update = draft(&format!("Forest, version {}", revision + 1));
    update["revision"] = json!(revision);
    update["from_index"] = json!(cut);
    update["to_index"] = json!(cut + left - 1);
    update["route"]["segments"][0].as_array_mut().unwrap().drain(..3 - left);
    let path = format!("/contributed-routes/{id}");
    site.put(owner, &path, update).await.assert_ok();
    newest(id).await
}

/// Reports a hazard on the version that is shown, and answers the number of the report.
async fn hazard(site: &Site<'_>, walker: &Person, route: &str, version: i64, message: &str) -> String {
    let sent = site
        .post(
            walker,
            "/route-reports",
            json!({"route_id":route,"revision":version.to_string(),"category":"danger","message":message,
                "observed_on":"2025-01-01","locale":"nb"}),
        )
        .await;
    sent.assert_status(201);
    sent.json()["id"].as_str().unwrap().to_owned()
}

/// The hazards everybody reads with that version of the route, in alphabetical order.
async fn hazards(app: &Application, route: &str, version: i64) -> Vec<String> {
    let answer = app.get(format!("/api/routes/{route}/reports?revision={version}")).await;
    answer.assert_ok();
    let answer = answer.json();
    let mut messages: Vec<String> = answer["reports"]
        .as_array()
        .unwrap()
        .iter()
        .map(|report| report["message"].as_str().unwrap().to_owned())
        .collect();
    messages.sort();
    messages
}

/// The bridge is still gone when the author corrects the title. When the line itself is another, whoever reviews it is
/// told what leaves the route, and which line a report that waits was made for.
#[laravel::test]
async fn hazards_stay_with_the_line_and_never_leave_it_unsaid(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let walker = site.person("walker").await?;
    let a = door(&app, &administrator("first").await?).await;
    let approve = async |report: &str| post(&app, &a, "reports", json!({"id":report,"action":"approve"})).await;
    let inspect = async |report: &str| post(&app, &a, "details", json!({"report":report})).await.json();
    let waiting = async || {
        let page = app.get("/admin/turforslag").with_cookies_from(&a).await;
        page.assert_inertia().page().props["rows"][0].clone()
    };
    let (id, first) = submit(&site, &owner, "Forest").await?;
    assert!(waiting().await.get("reports_lost").is_none(), "nothing is published");
    decide(&app, &a, &[first], "approve_selected").await.assert_ok();
    let bridge = hazard(&site, &walker, &id, first, "Bridge gone").await;
    let tree = hazard(&site, &walker, &id, first, "Fallen tree").await;
    approve(&bridge).await.assert_ok();

    // Another title for the same line.
    revise(&site, &owner, &id, 1, (0, 3)).await;
    assert!(waiting().await.get("reports_lost").is_none());
    assert_eq!(hazards(&app, &id, first).await, ["Bridge gone"]);
    let second = approve_newest(&app, &a, &id).await;
    assert_eq!(hazards(&app, &id, second).await, ["Bridge gone"]);
    for report in [&bridge, &tree] {
        assert!(inspect(report).await.get("line").is_none());
    }
    approve(&tree).await.assert_ok();
    assert_eq!(hazards(&app, &id, second).await, ["Bridge gone", "Fallen tree"]);

    // A line that is one point shorter. What is dismissed, has run out or is private is no loss.
    let late = hazard(&site, &walker, &id, second, "Loose rocks").await;
    let expired = hazard(&site, &walker, &id, second, "Ice on the path").await;
    db::query!("UPDATE route_reports SET status='accepted', expires_on='2025-01-02' WHERE id={expired}::uuid")
        .update()
        .await?;
    revise(&site, &owner, &id, 2, (1, 2)).await;
    assert_eq!(waiting().await["reports_lost"], 2);
    assert_eq!(hazards(&app, &id, second).await.len(), 2, "still public while it waits");
    let third = approve_newest(&app, &a, &id).await;
    assert_eq!(hazards(&app, &id, third).await, [] as [&str; 0]);
    approve(&late).await.assert_status(409);
    let told = inspect(&late).await;
    assert_eq!(told["report"]["message"], "Loose rocks");
    assert_eq!(told["line"], json!({"seen":2,"shown":3,"gone":false}));
    // One that was public says it as well. One that is closed has nothing left to say.
    assert_eq!(inspect(&bridge).await["line"], json!({"seen":1,"shown":3,"gone":false}));
    post(&app, &a, "reports", json!({"id":tree,"action":"resolve"}))
        .await
        .assert_ok();
    assert!(inspect(&tree).await.get("line").is_none());

    // Off the map and on again, on the shorter line.
    let gate = hazard(&site, &walker, &id, third, "Locked gate").await;
    approve(&gate).await.assert_ok();
    site.post(
        &owner,
        &format!("/contributed-routes/{id}/withdraw"),
        json!({"revision":3}),
    )
    .await
    .assert_ok();
    assert_eq!(inspect(&late).await["line"], json!({"seen":2,"shown":null,"gone":true}));
    approve(&late).await.assert_status(404);
    let fourth = revise(&site, &owner, &id, 3, (0, 2)).await;
    decide(&app, &a, &[fourth], "approve_selected").await.assert_ok();
    assert_eq!(hazards(&app, &id, fourth).await, ["Locked gate"]);
    Ok(())
}

/// Reports that were there before the line was kept, and those of an author who has left.
#[laravel::test]
async fn hazards_from_before_the_line_was_kept_come_back_and_outlive_their_version(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let walker = site.person("walker").await?;
    let a = door(&app, &administrator("first").await?).await;
    let (id, first) = submit(&site, &owner, "Forest").await?;
    decide(&app, &a, &[first], "approve_selected").await.assert_ok();
    let bridge = hazard(&site, &walker, &id, first, "Bridge gone").await;
    post(&app, &a, "reports", json!({"id":bridge,"action":"approve"}))
        .await
        .assert_ok();
    revise(&site, &owner, &id, 1, (0, 3)).await;
    let second = approve_newest(&app, &a, &id).await;

    // As the older program left them: the report names a version, and nothing says where that one went.
    db::query!("UPDATE route_reports SET line = NULL").update().await?;
    assert_eq!(hazards(&app, &id, second).await, [] as [&str; 0]);
    for _ in 0..2 {
        db::transaction(async |tx| backfill_reported_lines::migrate(tx).await).await?;
        assert_eq!(hazards(&app, &id, second).await, ["Bridge gone"]);
    }
    let target = db::query!("SELECT target FROM route_reports")
        .scalar::<String>()
        .await?;
    assert_eq!(target, Some(format!("community:{first}")), "the version that was seen");

    // The versions before the last go with the author's account, and the route stays without a name.
    owner.user.erase().await?;
    assert_eq!(
        db::query!("SELECT count(*) FROM contributed_route_versions")
            .scalar::<i64>()
            .await?,
        Some(1)
    );
    assert_eq!(hazards(&app, &id, second).await, ["Bridge gone"]);
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn notifications_wait_for_commit_and_deliver_only_the_intended_content(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let admin = administrator("first").await?;
    let mut banned = administrator("second").await?;
    banned.ban(None).await?;
    let a = door(&app, &admin).await;
    let (id, version) = submit(&site, &owner, "<i>Synthetic</i>").await?;
    // An earlier valid version makes a premature post-commit callback observable.
    let rollback: laravel::Result<()> = db::transaction(async |_| {
        app::community_mail::submitted(version).await?;
        laravel::abort!(409);
    })
    .await;
    assert!(rollback.is_err());
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), 2);
    let alert = sent.iter().find(|m| m.has_to(&admin.email)).unwrap();
    let receipt = sent.iter().find(|m| m.has_to(&owner.user.email)).unwrap();
    assert!(alert.subject().contains(Locale::Nb.t("mail.reviews.route_alert")));
    assert!(alert.html().unwrap().contains(&format!("/admin/turforslag?q={id}")));
    assert!(alert.html().unwrap().contains(&format!("@{}", owner.username())));
    assert!(alert.text().unwrap().contains(&format!("@{}", owner.username())));
    assert!(receipt.subject().contains(Locale::Es.t("mail.reviews.received")));
    assert!(
        receipt
            .html()
            .unwrap()
            .contains(Locale::Es.t("mail.reviews.confirmation"))
    );
    assert!(receipt.html().unwrap().contains("/es/rediger-kart#submissions"));
    assert!(!receipt.html().unwrap().contains("/admin/turforslag"));
    for message in &sent {
        assert!(message.subject().contains("Synthetic"));
        let html = message.html().unwrap();
        assert!(!html.contains("<i>Synthetic</i>"));
        for body in [html, message.text().unwrap()] {
            assert!(body.contains("Synthetic"));
            assert!(body.contains("1,25 km"));
            for private in [
                "Note for preview",
                "Synthetic review text",
                "10.001",
                &owner.user.email,
                &admin.email,
            ] {
                assert!(!body.contains(private));
            }
        }
        let [image] = pictures(message, "trailhead.jpg") else {
            panic!("expected one inline route preview")
        };
        assert_eq!(image.mime_type(), "image/png");
        let cid = image.content_id().unwrap();
        assert!(html.contains(&format!("<img src=\"cid:{cid}\"")));
        let text = message.text().unwrap();
        assert!(!text.contains("cid:"));
        assert_eq!(text.matches("://").count(), 1);
        assert!(image.bytes().await?.starts_with(b"\x89PNG\r\n\x1a\n"));
        let mime = String::from_utf8_lossy(&message.to_mime().await?).into_owned();
        assert!(mime.contains(&format!("Content-ID: <{cid}>")));
    }
    post(&app, &a, "details", json!({"version":version})).await.assert_ok();
    decide(&app, &a, &[version], "approve").await.assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), 3);
    assert!(sent[2].has_to(owner.user.email.as_str()));
    assert_eq!(sent[2].subject(), Locale::Es.t("mail.reviews.published"));
    // An installed app opens the address and reads only what is after the `#`: a place, and the route beside it.
    let on_map = map_link::to_route(id.parse().unwrap(), [10.0, 60.0, 10.01, 60.01]);
    assert!(on_map.starts_with("/kart#13.2/60.005/10.005&r="), "{on_map}");
    let leads_to_the_map = |message: &mail::SentEmail<ReviewNotice>, language: &str| {
        let html = message.html().unwrap();
        let address = format!("{language}{on_map}");
        assert!(html.contains(&address.replace('&', "&amp;")), "{html}");
        assert!(message.text().unwrap().contains(&address));
        assert!(!html.contains("map?r="));
    };
    leads_to_the_map(&sent[2], "/es");
    assert_eq!(pictures(&sent[2], "summit.jpg").len(), 1);
    assert!(!sent[2].html().unwrap().contains("<i>Synthetic</i>"));
    assert!(sent[2].text().is_some());
    let report = site
        .post(
            &owner,
            "/route-reports",
            json!({"route_id":id,"revision":version.to_string(),
            "category":"privacy","message":"Confidential details","observed_on":"2025-01-01","locale":"nn"}),
        )
        .await;
    report.assert_status(201);
    post(
        &app,
        &a,
        "reports",
        json!({"id":report.json()["id"],"action":"resolve"}),
    )
    .await
    .assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), 6);
    assert!(sent[3].html().unwrap().contains("/admin/turforslag"));
    assert!(sent[4].has_to(owner.user.email.as_str()));
    assert_eq!(sent[4].subject(), Locale::Nn.t("mail.reviews.report_received"));
    assert!(
        sent[4]
            .text()
            .unwrap()
            .contains(Locale::Nn.t("mail.reviews.report_waiting"))
    );
    assert!(sent[5].has_to(owner.user.email.as_str()));
    assert_eq!(sent[5].subject(), Locale::Nn.t("mail.reviews.report"));
    leads_to_the_map(&sent[5], "/nn");
    for message in &sent[3..] {
        assert!(pictures(message, "trailhead.jpg").is_empty());
        for body in [message.html().unwrap(), message.text().unwrap()] {
            assert!(!body.contains("Confidential details"));
            assert!(!body.contains("Synthetic"));
            assert!(!body.contains(owner.username()));
        }
    }

    // A route that is off the map has no place to open at. The address still names it, and the website says that it is
    // gone.
    let late = site
        .post(
            &owner,
            "/route-reports",
            json!({"route_id":id,"revision":version.to_string(),
            "category":"info","message":"Muddy","observed_on":"2025-01-01","locale":"en"}),
        )
        .await;
    late.assert_status(201);
    site.post(
        &owner,
        &format!("/contributed-routes/{id}/withdraw"),
        json!({"revision":1}),
    )
    .await
    .assert_ok();
    post(&app, &a, "reports", json!({"id":late.json()["id"],"action":"resolve"}))
        .await
        .assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), 9);
    assert!(sent[8].html().unwrap().contains(&format!("/en/kart?r={id}")));
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn each_new_revision_gets_a_receipt_even_without_an_administrator(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    app.post("/account/contributed-routes")
        .json(draft("Guest"))
        .await
        .assert_status(401);
    mail.assert_nothing_sent();
    let (id, _) = submit(&site, &owner, "High ridge").await?;
    let path = format!("/contributed-routes/{id}");
    let mut update = draft("Lower ridge");
    update["revision"] = json!(1);
    update["from_index"] = json!(1);
    update["to_index"] = json!(2);
    update["route"]["segments"][0].as_array_mut().unwrap().remove(0);
    update["locale"] = json!("en");
    site.put(&owner, &path, update.clone()).await.assert_ok();
    // An answer that was lost is no reason for another receipt.
    site.put(&owner, &path, update.clone()).await.assert_ok();
    update["access"] = json!("Train");
    site.put(&owner, &path, update).await.assert_status(412);
    let (another, _) = submit(&site, &owner, "Long ridge").await?;
    assert_eq!(submit(&site, &owner, "Long ridge").await?.0, another);
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), 3);
    assert!(sent.iter().all(|m| m.has_to(&owner.user.email)));
    assert!(sent[0].subject().contains("High ridge"));
    assert!(sent[1].subject().contains("Lower ridge"));
    assert!(sent[1].html().unwrap().contains("/en/rediger-kart#submissions"));
    assert_ne!(
        sent[0].attachments()[0].bytes().await?,
        sent[1].attachments()[0].bytes().await?
    );
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn queued_mail_rechecks_withdrawal_and_admin_access_and_keeps_both_roles_distinct(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    let queue = queue::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let owner_id = owner.id();
    let retired = administrator("retired").await?.id;
    db::query!("UPDATE users SET is_admin=true WHERE id={owner_id}")
        .statement()
        .await?;
    let (id, _) = submit(&site, &owner, "Withdrawn").await?;
    site.post(
        &owner,
        &format!("/contributed-routes/{id}/withdraw"),
        json!({"revision":1}),
    )
    .await
    .assert_ok();
    submit(&site, &owner, "Current").await?;
    db::query!("UPDATE users SET is_admin=false WHERE id={retired}")
        .statement()
        .await?;
    queue.assert_pushed_times::<SendReviewNotice>(6);
    for pushed in queue.pushed::<SendReviewNotice>() {
        app.job(pushed.job().clone()).await.assert_succeeded();
    }
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), 2);
    assert!(
        sent.iter()
            .all(|m| m.has_to(&owner.user.email) && m.subject().contains("Current"))
    );
    assert!(sent.iter().any(|m| m.html().unwrap().contains("/admin/turforslag")));
    assert!(
        sent.iter()
            .any(|m| m.html().unwrap().contains("/es/rediger-kart#submissions"))
    );
    Ok(())
}

#[laravel::test]
async fn contribution_switch_is_independent_of_registration(app: Application) -> laravel::Result<()> {
    let a = door(&app, &administrator("first").await?).await;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    for open in [false, false, true] {
        app.patch("/admin/settings/routes")
            .with_cookies_from(&a)
            .json(json!({"contributed_routes_open":open}))
            .await
            .assert_ok();
        app.get("/admin")
            .with_cookies_from(&a)
            .await
            .assert_inertia()
            .equals("settings.registration_open", true)
            .equals("settings.contributed_routes_open", open);
        assert_eq!(site.get(&owner, "/contributed-routes").await.json()["open"], open);
    }
    assert_eq!(
        db::query!("SELECT count(*) FROM admin_actions WHERE action LIKE '%contributions'")
            .scalar::<i64>()
            .await?,
        Some(2)
    );
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn a_route_edit_has_a_private_review_and_a_localized_diff_for_both_participants(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let editor = site.person("editor").await?;
    let admin = administrator("reviewer").await?;
    let session = door(&app, &admin).await;
    let (id, original) = submit(&site, &owner, "North loop").await?;
    decide(&app, &session, &[original], "approve_selected")
        .await
        .assert_ok();
    let path = format!("/contributed-routes/{id}/revisions");
    let mut edit = draft("North loop");
    edit["revision"] = json!(1);
    edit["changes"] =
        json!("• Added toilet (Bridge <b>WC</b>).\n• Updated route line.\n\nMarked the facilities near the bridge");
    edit["show_author"] = json!(true);
    edit["locale"] = json!("en");
    edit["route"]["segments"][0][1][1] = json!(60.00347);
    edit["route"]["places"].as_array_mut().unwrap().push(json!({
        "kind":"toilet", "name":"Bridge <b>WC</b>", "note":"A place note", "lat":60.00347, "lon":10.001
    }));
    let baseline = mail.sent::<ReviewNotice>().len();
    site.post(&editor, &path, edit.clone()).await.assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), baseline + 2);
    let notices = &sent[baseline..];
    let alert = notices.iter().find(|m| m.has_to(&admin.email)).unwrap();
    assert!(alert.html().unwrap().contains(&format!("@{}", editor.username())));
    assert!(notices.iter().any(|m| m.has_to(&editor.user.email)));
    assert!(notices.iter().all(|m| !m.has_to(&owner.user.email)));
    let pending = newest(&id).await;
    post(
        &app,
        &session,
        "routes",
        json!({"ids":[pending],"action":"reject","reason":"Check the bridge"}),
    )
    .await
    .assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), baseline + 3);
    assert!(sent.last().unwrap().has_to(&editor.user.email));
    assert!(sent.last().unwrap().text().unwrap().contains("Check the bridge"));

    // The test shares a transaction clock. Separate the previous approval from the later upload.
    db::query!("UPDATE contributed_route_versions SET reviewed_at=now()-interval '1 day' WHERE id={original}")
        .statement()
        .await?;
    // One photo predates the original approval, another arrived between approvals.
    let photographer = owner.id();
    db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,edition,image,thumbnail,lon,lat,method,created_at,updated_at)
         VALUES ({photographer},'route',{id}::uuid,'community',{original},''::bytea,''::bytea,10.001,60.002,'manual',now(),now()),
                ({photographer},'route',{id}::uuid,'community',{original},''::bytea,''::bytea,10.01,60.01,'manual',
                 now()-interval '2 days',now()-interval '2 days')"
    )
    .statement()
    .await?;
    // A declined proposal has not changed the published base.
    site.post(&editor, &path, edit.clone()).await.assert_ok();
    let before = mail.sent::<ReviewNotice>().len();
    decide(&app, &session, &[newest(&id).await], "approve_selected")
        .await
        .assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), before + 2);
    for (person, locale) in [(&owner, Locale::Es), (&editor, Locale::En)] {
        let notice = sent[before..].iter().find(|m| m.has_to(&person.user.email)).unwrap();
        assert_eq!(notice.subject(), locale.t("mail.reviews.edit_published"));
        assert!(notice.html().unwrap().contains("<ul"), "the changes are a list");
        assert!(!notice.html().unwrap().contains("<b>WC</b>"));
        let bytes = pictures(notice, "summit.jpg")[0].bytes().await?;
        let colours = colours(&bytes);
        assert!(colours.contains(&TOILET), "missing new place marker");
        assert!(colours.contains(&calm(PARKING)), "existing place should be muted");
        assert!(!colours.contains(&PARKING), "existing place should be muted");
        assert!(colours.contains(&CAMERA), "missing new public photo marker");
        assert!(colours.contains(&calm(CAMERA)), "existing photo should be muted");
        for body in [notice.html().unwrap(), notice.text().unwrap()] {
            assert!(!body.contains("• Added"), "automatic summary repeated");
            assert_eq!(body.matches("Bridge").count(), 1);
            for visible in [
                "Marked the facilities near the bridge",
                "Bridge",
                locale.t("trip.story.toilet"),
                locale.t("mail.reviews.changed"),
                locale.t("community.editor.amend_line"),
                &format!("@{}", editor.username()),
                &format!("/kart?r={id}"),
            ] {
                assert!(body.contains(visible), "review mail is missing required information");
            }
            for hidden in [
                "A place note",
                "60.00347",
                "Note for preview",
                "Check the bridge",
                &owner.user.email,
                &editor.user.email,
            ] {
                assert!(!body.contains(hidden));
            }
        }
    }
    // The owner suggesting their own change has a single mailbox in both roles.
    edit["revision"] = json!(2);
    edit["route"]["title"] = json!("North bridge loop");
    edit["changes"] = json!("Clarified the route name");
    site.post(&owner, &path, edit).await.assert_ok();
    let before = mail.sent::<ReviewNotice>().len();
    decide(&app, &session, &[newest(&id).await], "approve_selected")
        .await
        .assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), before + 1);
    assert!(sent.last().unwrap().has_to(&owner.user.email));
    // On the next, title-only revision, the same pins and line are now context.
    let bytes = sent.last().unwrap().attachments()[0].bytes().await?;
    let colours = colours(&bytes);
    for colour in [LINE, TOILET, PARKING, CAMERA] {
        assert!(!colours.contains(&colour));
        assert!(colours.contains(&calm(colour)));
    }
    Ok(())
}

/// What the picture in a mail is drawn with. The places have the colours of the map (`resources/js/place-icons.ts`).
const LINE: [u8; 3] = [207, 63, 64];
const CAMERA: [u8; 3] = [114, 45, 132];
const TOILET: [u8; 3] = [0x11, 0x64, 0x5b];
const PARKING: [u8; 3] = [0x20, 0x53, 0xb8];

/// The colour of what is only there for context.
fn calm(colour: [u8; 3]) -> [u8; 3] {
    let paper = [232, 240, 227];
    std::array::from_fn(|i| ((45 * u16::from(colour[i]) + 55 * paper[i]) / 100) as u8)
}

/// Every colour that a picture really uses.
fn colours(png: &[u8]) -> HashSet<[u8; 3]> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(png));
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = decoder.read_info().unwrap();
    let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
    reader.next_frame(&mut pixels).unwrap();
    pixels.as_chunks::<3>().0.iter().copied().collect()
}

/// A retained public walk can still receive reviewed corrections without assigning a new owner.
#[laravel::test]
async fn a_retained_public_walk_accepts_reviewed_edits(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let editor = site.person("editor").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let (id, first) = submit(&site, &owner, "Creek").await?;
    decide(&app, &session, &[first], "approve_selected").await.assert_ok();
    owner.user.erase().await?;
    let path = format!("/contributed-routes/{id}");
    let open = format!("{path}/edit");
    let base = site.get(&editor, &open).await;
    base.assert_ok();
    assert!(base.json()["route"]["author"].is_null());
    let mut proposal = draft("River");
    proposal["revision"] = json!(1);
    proposal["show_author"] = json!(true);
    proposal["changes"] = json!("New title");
    let departing = site.person("departing").await?;
    site.post(&departing, &format!("{path}/revisions"), proposal.clone())
        .await
        .assert_ok();
    app.get("/admin/turforslag")
        .with_cookies_from(&session)
        .await
        .assert_inertia()
        .equals("pending_reviews", 1);
    departing.user.erase().await?;
    site.get(&editor, &open).await.assert_ok();
    let mut banned = site.person("banned").await?;
    site.post(&banned, &format!("{path}/revisions"), proposal.clone())
        .await
        .assert_ok();
    banned.user.ban(None).await?;
    site.get(&editor, &open).await.assert_ok();
    app.get(format!("/api/routes/{id}")).await.assert_ok();
    site.post(&editor, &format!("{path}/revisions"), proposal)
        .await
        .assert_ok();
    site.get(&editor, &open).await.assert_ok();
    let next = newest(&id).await;
    decide(&app, &session, &[next], "approve_selected").await.assert_ok();
    let updated = site.get(&editor, &open).await.json();
    assert_eq!(updated["route"]["title"], "River");
    assert!(updated["route"]["author"].is_null());
    Ok(())
}

/// Only submitted photos enter the review queue. Each can receive just one decision.
#[laravel::test(app=mail_app)]
async fn direct_route_photos_wait_for_an_admin(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let (route, version) = submit(&site, &owner, "River").await?;
    decide(&app, &session, &[version], "approve_selected").await.assert_ok();
    submit(&site, &owner, "Alpine").await?;
    let user = owner.id();
    let mut byline = None;
    for action in ["approve", "reject"] {
        let before = mail.sent::<ReviewNotice>().len();
        let id = db::query!("INSERT INTO route_photos(owner_id,kind,target,subject,edition,image,thumbnail,lon,lat,method,review)
            VALUES ({user},'route','community',{route}::uuid,{version},'sample'::bytea,'thumb'::bytea,10.0,60.0,'manual','pending')
            RETURNING id::text").scalar::<String>().await?.unwrap();
        app.get("/admin/turforslag")
            .with_cookies_from(&session)
            .await
            .assert_inertia()
            .equals("rows.0.title", "Alpine")
            .equals("rows.1.photo", id.clone())
            .equals("pending_reviews", 2)
            .equals("total", 2);
        for query in ["q=River", "q=walker&sort=title&dir=desc"] {
            app.get(format!("/admin/turforslag?{query}"))
                .with_cookies_from(&session)
                .await
                .assert_inertia()
                .equals("rows.0.photo", id.clone())
                .equals("rows.0.title", "River");
        }
        let listing = app.get("/admin/turforslag").with_cookies_from(&session).await;
        if let Some(ref path) = byline {
            listing.assert_inertia().equals("rows.1.profile", path);
        } else {
            listing
                .assert_inertia()
                .equals("rows.1.profile", format!("/admin/brukere/{user}"));
        }
        let placement = post(&app, &session, "details", json!({"photo":id})).await.json();
        assert_eq!(placement["title"], "River");
        assert_eq!(placement["revision"], version.to_string());
        post(
            &app,
            &session,
            "photos",
            json!({"id":id,"action":"approve","along_m":100,"revision":"obsolete"}),
        )
        .await
        .assert_status(409);
        post(
            &app,
            &session,
            "photos",
            json!({"id":id,"action":"approve","along_m":100}),
        )
        .await
        .assert_status(422);
        assert_eq!(placement["lon"], 10.0);
        assert!(placement["lines"][0][0][0].is_number());
        let image = format!("/admin/reviews/photos/{id}");
        app.get(&image)
            .with_cookies_from(&session)
            .await
            .assert_ok()
            .assert_header("cache-control", "private, no-store");
        let public = format!("/api/routes/photos/{id}/image");
        app.get(&public).await.assert_status(404);
        post(
            &app,
            &session,
            "photos",
            json!({"id":id,"action":"reject","reason":"  "}),
        )
        .await
        .assert_status(422);
        post(
            &app,
            &session,
            "photos",
            json!({"id":id,"action":"approve","along_m":999999,"revision":placement["revision"]}),
        )
        .await
        .assert_status(422);
        assert_eq!(mail.sent::<ReviewNotice>().len(), before);
        if action == "approve" {
            post(
                &app,
                &session,
                "photos",
                json!({"id":id,"action":action,"along_m":100,"revision":placement["revision"]}),
            )
            .await
            .assert_ok();
            let moved = db::query!("SELECT lat FROM route_photos WHERE id={id}::uuid")
                .scalar::<f64>()
                .await?
                .unwrap();
            assert!(moved > 60.0 && moved < 60.001);
            let sent = mail.sent::<ReviewNotice>();
            assert_eq!(sent.len(), before + 1);
            assert!(sent[before].has_to(owner.user.email.as_str()));
            let html = sent[before].html().unwrap();
            assert!(html.contains("River") && html.contains("Bildebidrag godkjent") && html.contains(&route));
            assert!(!html.contains(&id));
            assert_eq!(pictures(&sent[before], "trailhead.jpg").len(), 2);
            for body in [html, sent[before].text().unwrap()] {
                assert!(body.contains("100 m fra start"), "{body}");
            }
        } else {
            post(
                &app,
                &session,
                "photos",
                json!({"id":id,"action":action,"reason":"Too blurry <b>here</b>"}),
            )
            .await
            .assert_ok();
            let sent = mail.sent::<ReviewNotice>();
            assert_eq!(sent.len(), before + 1);
            assert!(sent[before].has_to(owner.user.email.as_str()));
            let html = sent[before].html().unwrap();
            assert!(pictures(&sent[before], "trailhead.jpg").is_empty());
            assert!(html.contains("Too blurry &lt;b&gt;here&lt;/b&gt;") && html.contains("River"));
            for body in [html, sent[before].text().unwrap()] {
                let whose = body
                    .find("Tilbakemelding fra TurLink")
                    .expect("the reason says whose it is");
                assert!(whose < body.find("Too blurry").unwrap());
            }
            assert!(!html.contains(&id));
        }
        app.get(&image).with_cookies_from(&session).await.assert_status(404);
        post(&app, &session, "details", json!({"photo":id}))
            .await
            .assert_status(404);
        post(&app, &session, "photos", json!({"id":id,"action":"approve"}))
            .await
            .assert_status(409);
        app.get(&public)
            .await
            .assert_status(if action == "approve" { 200 } else { 404 });
        if action == "approve" {
            db::query!(
                "UPDATE route_photos SET photographer=(SELECT username FROM users WHERE id={user}) WHERE id={id}::uuid"
            )
            .statement()
            .await?;
            byline = Some(format!("/ruter/{route}/forfatter?photo={id}"));
        }
        site.get(&owner, &format!("/route-photos/{id}/image")).await.assert_ok();
    }
    app.get("/admin/turforslag")
        .with_cookies_from(&session)
        .await
        .assert_inertia()
        .equals("total", 1);
    Ok(())
}

/// A stale photo cancels the entire mixed selection. Photo-only decisions work without version IDs.
# [laravel::test(app=mail_app)]
async fn mixed_selection_is_atomic(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let (route, version) = submit(&site, &owner, "River").await?;
    decide(&app, &session, &[version], "approve_selected").await.assert_ok();
    let (_, other) = submit(&site, &owner, "Hill").await?;
    let user = owner.id();
    let photos = db::query!("INSERT INTO route_photos(owner_id,kind,target,subject,edition,image,thumbnail,lon,lat,method,review)
        SELECT {user},'route','community',{route}::uuid,{version},'sample'::bytea,'thumb'::bytea,10.0,60.0,'manual','pending'
        FROM generate_series(1,5) RETURNING id::text").select_as::<(String,)>().await?;
    let ids = photos.into_iter().map(|p| p.0).collect::<Vec<_>>();
    let send = async |versions: &[i64], selected: &[String], action: &str| {
        post(
            &app,
            &session,
            "routes",
            json!({"ids":versions,"photos":selected,"action":action,"reason":(action=="reject_selected").then_some("Blurry")}),
        )
        .await
    };
    send(&[other], &ids, "reject_selected").await.assert_status(422);
    let before = mail.sent::<ReviewNotice>().len();
    post(
        &app,
        &session,
        "routes",
        json!({"ids":[],"photos":ids,"action":"reject_selected"}),
    )
    .await
    .assert_status(422);
    send(&[], &ids[..2], "reject_selected").await.assert_ok();
    send(&[], &ids, "reject_selected").await.assert_status(409);
    let notices = mail.sent::<ReviewNotice>();
    assert_eq!(notices.len(), before + 1);
    assert!(notices[before].has_to(owner.user.email.as_str()));
    assert!(notices[before].html().unwrap().contains("Blurry"));
    send(&[other], &ids, "approve_selected").await.assert_status(409);
    app.get("/admin/turforslag")
        .with_cookies_from(&session)
        .await
        .assert_inertia()
        .equals("total", 4);
    // The sender wrote something after the queue was opened. Nobody publishes words they have not seen.
    let third = &ids[2];
    db::query!("UPDATE route_photos SET description='En bro' WHERE id={third}::uuid")
        .update()
        .await?;
    send(&[], &ids[2..4], "approve_selected").await.assert_status(409);
    let read = async |words: Value| {
        post(
            &app,
            &session,
            "routes",
            json!({"ids":[],"photos":ids[2..4],"descriptions":words,"action":"approve_selected"}),
        )
        .await
    };
    read(json!(["En foss", ""])).await.assert_status(409);
    read(json!(["En bro"])).await.assert_status(422);
    read(json!(["En bro", ""])).await.assert_ok();
    let counts = db::query!(
        "SELECT count(*) FILTER (WHERE action='approve_photo'), count(*) FILTER (WHERE action='reject_photo')
        FROM admin_actions WHERE user_id={user} AND fields='[]'::jsonb"
    )
    .select_one_as::<(i64, i64)>()
    .await?;
    assert_eq!(counts, Some((2, 2)));
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), before + 2);
    let approved = sent[before + 1].html().unwrap();
    assert!(approved.contains("Bildebidrag godkjent"));
    assert_eq!(pictures(&sent[before + 1], "trailhead.jpg").len(), 4);
    assert!(approved.contains("Bilde 2 av 2"));
    // A picture says what it shows, and the button is the one way to the map.
    assert_eq!(approved.matches("alt=\"En bro\"").count(), 1);
    assert_eq!(approved.matches("alt=\"Bildet ditt\"").count(), 1);
    assert_eq!(
        approved
            .matches("alt=\"Kart som viser hvor bildet er på ruten\"")
            .count(),
        2
    );
    assert_eq!(approved.matches("<a ").count(), 2, "the button and its address");
    assert!(sent[before + 1].text().unwrap().contains("En bro"));
    send(&[other], &ids[4..], "approve_selected").await.assert_ok();
    app.get("/admin/turforslag")
        .with_cookies_from(&session)
        .await
        .assert_inertia()
        .equals("total", 0);
    Ok(())
}

/// Whatever a photo is said to show is read before anybody else sees it, and what was read is what is published.
#[laravel::test(app=mail_app)]
async fn words_about_a_photo_are_published_only_as_the_reviewer_read_them(app: Application) -> laravel::Result<()> {
    let _mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let (route, version) = submit(&site, &owner, "River").await?;
    let user = owner.id();
    // Chosen with the route, and read with it.
    let chosen = db::query!(
        "INSERT INTO route_photos(owner_id,kind,target,subject,edition,source_photo,image,thumbnail,lon,lat,method,description)
         VALUES ({user},'route','community',{route}::uuid,{version},gen_random_uuid(),'a'::bytea,'b'::bytea,10.0,60.0,'manual','En bro')
         RETURNING id::text"
    )
    .scalar::<String>()
    .await?
    .unwrap();
    let detail = async || post(&app, &session, "details", json!({"version":version})).await.json();
    let rows = app.get("/admin/turforslag").with_cookies_from(&session).await;
    assert_eq!(rows.assert_inertia().prop("rows").unwrap()[0]["has_photo_texts"], true);
    let preview = app
        .get(format!("/admin/reviews/routes/{route}"))
        .with_cookies_from(&session)
        .await;
    assert_eq!(preview.json()["has_photo_texts"], true);
    decide(&app, &session, &[version], "approve_selected")
        .await
        .assert_status(409);
    assert_eq!(detail().await["photo_texts"], json!(["En bro"]));
    let item = format!("/route-photos/{chosen}");
    site.put(&owner, &item, json!({"description":"En foss"}))
        .await
        .assert_ok();
    // The walker wrote something else meanwhile. That waits on its own when the route goes out.
    assert_eq!(detail().await["photo_texts"], json!(null));
    decide(&app, &session, &[version], "approve").await.assert_ok();
    let gallery = format!("/api/routes/{route}/photos?revision={version}");
    assert_eq!(app.get(&gallery).await.json()["photos"], json!([]));

    let row = async || {
        app.get("/admin/turforslag")
            .with_cookies_from(&session)
            .await
            .assert_inertia()
            .prop("rows")
            .unwrap()[0]
            .clone()
    };
    assert_eq!(row().await["photo"], chosen);
    assert_eq!(row().await["description"], "En foss");
    let map = app
        .get(format!("/admin/reviews/routes/{route}/photos"))
        .with_cookies_from(&session)
        .await
        .json();
    assert_eq!(map["photos"][0]["description"], "En foss");
    let approve = async |words: Value| {
        post(
            &app,
            &session,
            "photos",
            json!({"id":chosen,"action":"approve","description":words}),
        )
        .await
    };
    for stale in [json!(null), json!("En bro")] {
        approve(stale).await.assert_status(409);
    }
    assert_eq!(app.get(&gallery).await.json()["photos"], json!([]));
    approve(json!("En foss")).await.assert_ok();
    assert_eq!(app.get(&gallery).await.json()["photos"][0]["description"], "En foss");

    // A refusal needs no words read.
    site.put(&owner, &item, json!({"description":"En elv"}))
        .await
        .assert_ok();
    post(
        &app,
        &session,
        "photos",
        json!({"id":chosen,"action":"reject","reason":"Wrong river"}),
    )
    .await
    .assert_ok();
    assert_eq!(app.get(&gallery).await.json()["photos"], json!([]));
    Ok(())
}

/// The email pairs the published pin with a small, camera-free copy even when the uploader retained GPS.
#[laravel::test(app=mail_app)]
async fn approval_cards_follow_the_route_and_strip_camera_metadata(app: Application) -> laravel::Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let mail = mail::fake();
    let _disk = laravel::storage::fake("local")?;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let (route, version) = submit(&site, &owner, "River").await?;
    decide(&app, &session, &[version], "approve_selected").await.assert_ok();
    let mut ids = vec![];
    for (lon, lat, kind) in [(10.01, 60.01, None), (10.001, 60.002, Some("parking"))] {
        let mut png = std::io::Cursor::new(Vec::new());
        let image = image::RgbImage::from_fn(322, 24, |x, y| {
            image::Rgb([x as u8, y as u8, if kind.is_some() { 90 } else { 190 }])
        });
        image.write_to(&mut png, image::ImageFormat::Png).unwrap();
        if kind.is_some() {
            site.post(
                &owner,
                &format!("/route-photos/for/route/{route}"),
                json!({"revision":version.to_string(),"public":true,"image":STANDARD.encode(png.get_ref()),
                       "lon":lon,"lat":lat,"method":"manual","place_kind":"toilet"}),
            )
            .await
            .assert_status(422);
        }
        let upload = site
            .post(
                &owner,
                &format!("/route-photos/for/route/{route}"),
                json!({
                    "revision":version.to_string(),"public":true,"image":STANDARD.encode(png.into_inner()),
                    "lon":lon,"lat":lat,"method":"manual","place_kind":kind,"gps":{"lat":60.0001,"lon":10.0001}
                }),
            )
            .await;
        upload.assert_status(201);
        assert_eq!(upload.json()["place_kind"], json!(kind));
        ids.push(upload.json()["id"].clone());
    }
    post(
        &app,
        &session,
        "photos",
        json!({"id":ids[1],"action":"approve","along_m":10,"revision":version.to_string()}),
    )
    .await
    .assert_status(422);
    site.put(
        &owner,
        &format!("/route-photos/{}", ids[1].as_str().unwrap()),
        json!({"lon":10.0,"lat":60.0,"method":"manual"}),
    )
    .await
    .assert_status(422);
    let pending = format!("/admin/reviews/routes/{route}/photos");
    let ordinary = app
        .post("/login")
        .form([("email", owner.user.email.as_str()), ("password", test_password())])
        .await;
    app.get(&pending).with_cookies_from(&ordinary).await.assert_status(404);
    let previews = app.get(&pending).with_cookies_from(&session).await;
    previews.assert_header("cache-control", "private, no-store");
    let previews = previews.json();
    let waiting = previews["photos"].as_array().unwrap();
    assert_eq!(waiting.len(), 2);
    // This anonymous route and the two unpublished photos cannot anchor a public profile.
    assert!(waiting.iter().all(|p| p.get("profile").is_none()));
    assert!(
        waiting
            .iter()
            .any(|p| p["id"] == ids[1] && p["place_kind"] == "parking")
    );
    assert!(
        waiting
            .iter()
            .all(|p| p.get("gps").is_none() && p.get("image").is_none())
    );
    let details = post(&app, &session, "details", json!({"photo":ids[1]})).await.json();
    assert_eq!(details["place"], "North");
    let page = app.get("/admin/turforslag").with_cookies_from(&session).await;
    let queue = page.assert_inertia();
    let rows = queue.prop("rows").unwrap().as_array().unwrap();
    assert!(
        rows.iter()
            .any(|row| row["photo"] == ids[1] && row["place_kind"] == "parking")
    );
    assert!(
        rows.iter()
            .any(|row| row["photo"] == ids[0] && row.get("place_kind").is_none())
    );
    let gallery = format!("/api/routes/{route}/photos?revision={version}");
    assert_eq!(app.get(&gallery).await.json()["photos"], json!([]));
    let own = site
        .get(&owner, &format!("/route-photos/for/route/{route}"))
        .await
        .json();
    assert!(
        own["photos"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["place_kind"] == "parking" && f["review"] == "pending")
    );
    post(
        &app,
        &session,
        "routes",
        json!({"ids":[],"photos":ids,"action":"approve_selected"}),
    )
    .await
    .assert_ok();
    assert_eq!(
        app.get(&pending).with_cookies_from(&session).await.json()["photos"],
        json!([])
    );
    let sent = mail.sent::<ReviewNotice>();
    let message = sent.last().unwrap();
    let html = message.html().unwrap();
    let gallery = format!("/api/routes/{route}/photos?revision={version}");
    let photos = app.get(&gallery).await.json();
    assert!(
        photos["photos"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["id"] == ids[1] && f["place_kind"] == "parking")
    );
    assert!(html.find(" m fra start").unwrap() < html.find("km fra start").unwrap());
    assert!(!message.text().unwrap().contains("cid:"));
    let cards = pictures(message, "trailhead.jpg");
    assert_eq!(cards.len(), 4);
    for pair in cards.as_chunks::<2>().0 {
        assert_eq!(pair[0].mime_type(), "image/avif");
        assert_eq!(pair[1].mime_type(), "image/png");
        let bytes = pair[0].bytes().await?;
        assert!(!bytes.windows(4).any(|w| w == b"Exif"));
        let info = avif_parse::read_avif(&mut bytes.as_ref())
            .unwrap()
            .primary_item_metadata()
            .unwrap();
        assert_eq!(info.max_frame_width.get(), 320);
        for part in pair {
            let cid = format!("cid:{}", part.content_id().unwrap());
            assert!(html.contains(&cid));
        }
    }
    // A second reviewer has this ordinary photo open when the new revision goes live.
    let user = owner.id();
    let waiting = db::query!("INSERT INTO route_photos(owner_id,kind,target,subject,edition,image,thumbnail,lon,lat,method,review)
        VALUES ({user},'route','community',{route}::uuid,{version},'sample'::bytea,'thumb'::bytea,10.0,60.0,'manual','pending')
        RETURNING id::text").scalar::<String>().await?.unwrap();
    let inspected = post(&app, &session, "details", json!({"photo":waiting})).await.json();
    // A removed place must not silently turn into a regular photo near the line.
    let mut edit = draft("River");
    edit["revision"] = json!(1);
    edit["changes"] = json!("Removed the parking area");
    edit["show_author"] = json!(true);
    edit["route"]["places"] = json!([]);
    site.post(&owner, &format!("/contributed-routes/{route}/revisions"), edit)
        .await
        .assert_ok();
    let revised = approve_newest(&app, &session, &route).await;
    post(
        &app,
        &session,
        "photos",
        json!({"id":waiting,"action":"approve","along_m":100,"revision":inspected["revision"]}),
    )
    .await
    .assert_status(409);
    let reopened = post(&app, &session, "details", json!({"photo":waiting})).await.json();
    assert_eq!(reopened["revision"], revised.to_string());
    assert_eq!(reopened["lat"], 60.0);
    let remaining = app
        .get(format!("/api/routes/{route}/photos?revision={revised}"))
        .await
        .json();
    assert_eq!(remaining["photos"].as_array().unwrap().len(), 1);
    assert_eq!(remaining["photos"][0]["id"], ids[0]);
    Ok(())
}

/// A catalogue withdrawal removes the image from both queues and invalidates an open decision.
#[laravel::test(app=mail_app)]
async fn obsolete_catalogue_photos_cannot_be_approved(app: Application) -> laravel::Result<()> {
    let _mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let user = site.person("walker").await?.id();
    let session = door(&app, &administrator("reviewer").await?).await;
    for target in ["route:obsolete", "outing:123"] {
        let (id,route) = db::query!("INSERT INTO route_photos(owner_id,kind,target,subject,image,thumbnail,lon,lat,method,review)
            VALUES ({user},'route',{target},gen_random_uuid(),'sample'::bytea,'thumb'::bytea,10.0,60.0,'manual','pending')
            RETURNING id::text,subject::text").select_one_as::<(String,String)>().await?.unwrap();
        app.get("/admin/turforslag")
            .with_cookies_from(&session)
            .await
            .assert_inertia()
            .equals("total", 0)
            .equals("pending_reviews", 0);
        let path = format!("/admin/reviews/routes/{route}/photos");
        assert_eq!(
            app.get(&path).with_cookies_from(&session).await.json()["photos"],
            json!([])
        );
        post(&app, &session, "photos", json!({"id":id,"action":"approve"}))
            .await
            .assert_status(409);
        post(
            &app,
            &session,
            "routes",
            json!({"ids":[],"photos":[id],"action":"approve_selected"}),
        )
        .await
        .assert_status(409);
    }
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn route_and_report_alerts_use_each_reviewers_language(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("sender").await?;
    let mut reviewers = Vec::new();
    for locale in Locale::ALL {
        let admin = administrator(&format!("reviewer_{}", locale.code())).await?;
        let id = admin.id;
        let code = locale.code();
        db::query!("UPDATE users SET friend_mail_locale = {code} WHERE id = {id}")
            .statement()
            .await?;
        reviewers.push((admin, locale));
    }
    let session = door(&app, &reviewers[0].0).await;
    let (route, version) = submit(&site, &owner, "Example").await?;
    decide(&app, &session, &[version], "approve_selected").await.assert_ok();
    hazard(&site, &owner, &route, version, "Private report").await;
    let sent = mail.sent::<ReviewNotice>();
    for (admin, locale) in reviewers {
        let alerts = sent.iter().filter(|m| m.has_to(&admin.email)).collect::<Vec<_>>();
        assert_eq!(alerts.len(), 2);
        assert!(alerts[0].subject().starts_with(locale.t("mail.reviews.route_alert")));
        assert_eq!(alerts[1].subject(), locale.t("mail.reviews.alert"));
        for alert in alerts {
            for body in [alert.html().unwrap(), alert.text().unwrap()] {
                assert!(body.contains(&locale.path("/admin/turforslag")));
                assert!(!body.contains("Private report"));
            }
        }
    }
    Ok(())
}

/// The audience, review and route are checked again for both sizes, even through saved addresses.
#[laravel::test(app=mail_app)]
async fn report_photos_belong_to_one_review_and_follow_its_visibility(app: Application) -> laravel::Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let mail = mail::fake();
    let _disk = laravel::storage::fake("local")?;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let other = site.person("other").await?;
    let session = door(&app, &administrator("reviewer").await?).await;
    let (route, version) = submit(&site, &owner, "River").await?;
    decide(&app, &session, &[version], "approve_selected").await.assert_ok();
    let upload = "/route-reports/photos";
    app.post(format!("/account{upload}"))
        .json(json!({}))
        .await
        .assert_status(401);
    site.post(&owner, upload, json!({"image":"bad"}))
        .await
        .assert_status(422);
    let mut png = std::io::Cursor::new(Vec::new());
    image::RgbImage::new(8, 8)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let image = STANDARD.encode(png.into_inner());
    site.post(&owner, upload, json!({"image":image,"gps":{"lon":0,"lat":0}}))
        .await
        .assert_status(422);
    let listing = format!("/api/routes/{route}/reports?revision={version}");
    for (private, action) in [
        (true, "resolve"),
        (false, "reject"),
        (false, "resolve"),
        (false, "approve"),
    ] {
        let mut photos = Vec::new();
        for _ in 0..if action == "approve" { 3 } else { 1 } {
            let answer = site.post(&owner, upload, json!({"image":image})).await;
            answer.assert_status(201);
            photos.push(answer.json()["id"].as_str().unwrap().to_owned());
        }
        let photo = &photos[0];
        let public = |size: &str| format!("/api/routes/report-photos/{photo}/{size}");
        let review = |size: &str| format!("/admin/reviews/report-photos/{photo}/{size}");
        app.get(review("image"))
            .with_cookies_from(&session)
            .await
            .assert_status(404);
        let mut report = json!({"route_id":route,"category":"info","revision":version.to_string(),
            "message":"Synthetic report","observed_on":"2025-01-01","locale":"en",
            "audience":if private {"turlink"} else {"walkers"}, "photo_ids":photos});
        site.post(&other, "/route-reports", report.clone())
            .await
            .assert_status(422);
        if private {
            let mut bad = report.clone();
            bad["photo_ids"] = json!([photo, photo, photo, photo]);
            site.post(&owner, "/route-reports", bad.clone())
                .await
                .assert_status(422);
            bad["photo_ids"] = json!([photo, photo]);
            site.post(&owner, "/route-reports", bad).await.assert_status(422);
            let mut invalid = report.clone();
            invalid["audience"] = json!("unknown");
            site.post(&owner, "/route-reports", invalid).await.assert_status(422);
            db::query!("UPDATE route_photo_files SET created_at=now()-interval '2 hours' WHERE id={photo}::uuid")
                .update()
                .await?;
            site.post(&owner, "/route-reports", report.clone())
                .await
                .assert_status(422);
            db::query!("UPDATE route_photo_files SET created_at=now() WHERE id={photo}::uuid")
                .update()
                .await?;
        }
        let sent = site.post(&owner, "/route-reports", report.clone()).await;
        sent.assert_status(201);
        let id = sent.json()["id"].as_str().unwrap().to_owned();
        site.post(&owner, "/route-reports", report.clone()).await.assert_ok();
        report["message"] = json!("Reuse");
        site.post(&owner, "/route-reports", report).await.assert_status(422);
        let detail = post(&app, &session, "details", json!({"report":id})).await.json();
        assert_eq!(detail["report"]["photo_ids"], json!(photos));
        assert_eq!(detail["report"]["private"], private);
        for size in ["image", "thumbnail"] {
            app.get(public(size)).await.assert_status(404);
            app.get(review(size)).with_cookies_from(&session).await.assert_ok();
            site.get(&other, &format!("/route-photos/{photo}/{size}"))
                .await
                .assert_status(404);
            app.get(format!("/api/routes/photos/{photo}/{size}"))
                .await
                .assert_status(404);
        }
        let choose = async |action: &str, reason: Option<&str>| {
            post(
                &app,
                &session,
                "reports",
                json!({"id":id,"action":action,"reason":reason}),
            )
            .await
        };
        if private {
            choose("approve", None).await.assert_status(422);
        }
        if action == "reject" {
            choose(action, None).await.assert_status(422);
        }
        choose(action, Some("Synthetic answer")).await.assert_ok();
        let sent = mail.sent::<ReviewNotice>();
        let decision = sent.last().unwrap();
        assert!(decision.has_to(owner.user.email.as_str()));
        assert!(decision.text().unwrap().contains("Synthetic answer"));
        let rows = app.get(&listing).await.json();
        if action == "approve" {
            assert_eq!(rows["reports"][0]["photo_ids"], json!(photos));
            assert_eq!(rows["reports"][0]["locale"], "en");
            assert!(rows["reports"][0].get("owner").is_none());
            for size in ["image", "thumbnail"] {
                app.get(public(size)).await.assert_ok();
            }
            db::query!("UPDATE route_reports SET expires_on='2001-01-01' WHERE id={id}::uuid")
                .update()
                .await?;
            app.get(public("image")).await.assert_status(404);
            db::query!("UPDATE route_reports SET expires_on=NULL WHERE id={id}::uuid")
                .update()
                .await?;
            let owner_id = owner.id() as i64;
            db::query!("UPDATE users SET banned_at=now() WHERE id={owner_id}")
                .update()
                .await?;
            app.get(public("thumbnail")).await.assert_status(404);
            db::query!("UPDATE users SET banned_at=NULL WHERE id={owner_id}")
                .update()
                .await?;
            app.get(public("image")).await.assert_ok();
            choose("resolve", None).await.assert_ok();
        } else {
            assert_eq!(rows["reports"], json!([]));
        }
        for size in ["image", "thumbnail"] {
            app.get(public(size)).await.assert_status(404);
        }
        db::query!("DELETE FROM route_reports WHERE id={id}::uuid")
            .delete()
            .await?;
        assert_eq!(
            db::query!("SELECT links=0 AND purge_at IS NOT NULL FROM route_photo_files WHERE id={photo}::uuid")
                .scalar::<bool>()
                .await?,
            Some(true)
        );
    }
    Ok(())
}
