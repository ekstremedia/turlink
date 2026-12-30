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

use app::community_mail::{ReviewNotice, SendReviewNotice};
use app::models::User;
use app::support::{Locale, map_link};
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::{db, mail, queue};
use review_mail::{draft, mail_app, submit};
use serde_json::{Value, json};
use support::accounts::{administrator, test_password};
use support::people::{Mount, Person, Site};

async fn door(app: &Application, admin: &User) -> TestResponse {
    let session = app
        .post("/login")
        .form([("email", admin.email.as_str()), ("password", test_password())])
        .await;
    let open = app
        .post("/admin/confirm")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await;
    open.assert_redirect_to("/admin");
    open
}

async fn post(app: &Application, session: &TestResponse, route: &str, body: Value) -> TestResponse {
    app.post(format!("/admin/reviews/{route}"))
        .with_cookies_from(session)
        .json(body)
        .await
}

async fn decide(app: &Application, session: &TestResponse, ids: &[i64], action: &str) -> TestResponse {
    post(app, session, "routes", json!({"ids":ids,"action":action})).await
}

/// A contributor sees only the approved line and cannot edit the uploader's private library or identity.
#[laravel::test]
async fn a_public_edit_preserves_owner_approval_history_and_privacy(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let editor = site.person("editor").await?;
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
    let latest = async || {
        db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
            .scalar::<i64>()
            .await
            .unwrap()
            .unwrap()
    };
    let original = latest().await;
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
    assert_eq!(sent.json(), json!({"id":id, "revision":2}));
    let next = latest().await;
    site.post(&owner, &submit_path, proposal.clone())
        .await
        .assert_status(409);
    site.get(&editor, &path).await.assert_status(404);
    site.get(&owner, &open).await.assert_status(409);
    site.post(&editor, &format!("{path}/withdraw"), json!({"revision":2}))
        .await
        .assert_status(404);
    let before = site.get(&owner, &path).await.json();
    assert_eq!(before["revision"], 1);
    assert_eq!(before["route"]["places"].as_array().unwrap().len(), 1);
    let public = app.get(&history).await.json();
    assert_eq!(public["revisions"].as_array().unwrap().len(), 1);
    assert!(!public.to_string().contains("Facilities"));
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
    site.post(&editor, &submit_path, proposal).await.assert_status(412);
    let approved = post(&app, &session, "details", json!({"published":next})).await.json();
    assert_eq!(approved["previous"], details["previous"]);
    assert_eq!(approved["route"], details["route"]);
    let community = app.get(format!("/api/routes/{id}")).await.json()["community"].clone();
    assert_eq!(community["author"], owner.username());
    assert_eq!(community["editor"], editor.username());
    assert_eq!(community["revision"], 2);
    let log = app.get(&history).await.json();
    assert_eq!(log["revisions"][0]["editor"], editor.username());
    assert_eq!(log["revisions"][1]["editor"], owner.username());
    assert_eq!(log["revisions"][0]["changes"], "Add a toilet and correct the bend");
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
        ("/route/title", json!("New title")),
        ("/route/description", json!("New description")),
        ("/route/segments/0/1/2", json!(24.0)),
        ("/activity", json!("cycling")),
        ("/grade", json!("easy")),
        ("/finish", json!("return_same_way")),
        ("/months", json!([5])),
        ("/suitable", json!([])),
        ("/access", json!("Train")),
    ] {
        let mut mixed = edit.clone();
        *mixed.pointer_mut(field).unwrap() = value;
        site.post(&editor, &path, mixed).await.assert_status(422);
    }

    let mut moved = toilet.clone();
    moved["lon"] = json!(10.004);
    let mut renamed = moved.clone();
    renamed["name"] = json!("West");
    for (index, places) in [
        json!([parking, toilet]),
        json!([toilet, parking]),
        json!([moved, parking]),
        json!([renamed, parking]),
        json!([parking]),
    ]
    .into_iter()
    .enumerate()
    {
        edit["revision"] = json!(index + 1);
        edit["route"]["places"] = places;
        site.post(&editor, &path, edit.clone()).await.assert_ok();
        let version = db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
            .scalar::<i64>()
            .await?
            .unwrap();
        let details = post(&app, &session, "details", json!({"version":version})).await.json();
        assert_eq!(details["route"]["places"], edit["route"]["places"]);
        assert!(details["route"].get("walked").is_none());
        assert_eq!(details["route"]["walked_on"], details["previous"]["walked_on"]);
        decide(&app, &session, &[version], "approve_selected").await.assert_ok();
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
        db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
            .scalar::<i64>()
            .await
            .unwrap()
            .unwrap()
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
    assert_eq!(sent.json()["revision"], 3);
    let next = db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
        .scalar::<i64>()
        .await?
        .unwrap();
    decide(&app, &session, &[next], "approve_selected").await.assert_ok();
    let history = app.get(format!("/api/routes/{id}/history")).await.json();
    assert_eq!(history["revisions"].as_array().unwrap().len(), 1);
    assert_eq!(history["revisions"][0]["revision"], 3);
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
    site.post(&owner, &format!("{path}/withdraw"), json!({"revision":2}))
        .await
        .assert_ok();
    inspect(approval).await.assert_status(409);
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
    for (rev, title) in [(1, "B"), (2, "C")] {
        let mut update = draft(title);
        update["revision"] = json!(rev);
        update["from_index"] = json!(0);
        update["to_index"] = json!(2);
        site.put(&owner, &path, update).await.assert_ok();
        decide(&app, &a, &[current], "approve").await.assert_status(409);
        current = db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
            .scalar::<i64>()
            .await?
            .unwrap();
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
    for (filter, title) in [("accepted", "A"), ("rejected", "C"), ("all", "C")] {
        app.get(format!("/admin/turforslag?status={filter}"))
            .with_cookies_from(&a)
            .await
            .assert_inertia()
            .equals("rows.0.title", title)
            .equals("total", 1);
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
async fn a_link_from_the_public_map_opens_only_the_published_version_even_with_a_newer_draft(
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
    open()
        .await
        .assert_inertia()
        .equals("linkedRoute", true)
        .equals("total", 0);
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
        .equals("rows.0.title", "New draft")
        .equals("total", 1);
    filtered("kind=reports&status=accepted")
        .await
        .assert_inertia()
        .equals("total", 0);
    let linked = inspect().await.json();
    assert_eq!(linked["canEdit"], false);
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
    let new = db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
        .scalar::<i64>()
        .await?
        .unwrap();
    decide(&app, &a, &[new], "approve_selected").await.assert_ok();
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
    let pending = db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
        .scalar::<i64>()
        .await?
        .unwrap();
    let take_down = async |shown: i64| {
        post(
            &app,
            &admin,
            "routes",
            json!({
                "action":"remove", "ids":[live], "published":shown, "reason":"Private place"
            }),
        )
        .await
    };
    take_down(pending).await.assert_status(409);
    take_down(live).await.assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), 6);
    assert!(sent.last().unwrap().has_to(&owner.user.email));
    assert_eq!(site.get(&owner, &path).await.json()["reason"], "Private place");
    app.get(format!("/api/routes/{id}")).await.assert_status(404);
    decide(&app, &admin, &[pending], "approve_selected")
        .await
        .assert_status(409);
    update["revision"] = json!(2);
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

/// The number of the next version of a route, sent in by its author: without the first `cut` points of the last one, so
/// that `left` of the draft's three are left.
async fn revise(site: &Site<'_>, owner: &Person, id: &str, revision: i64, (cut, left): (usize, usize)) -> i64 {
    let mut update = draft(&format!("Forest, version {}", revision + 1));
    update["revision"] = json!(revision);
    update["from_index"] = json!(cut);
    update["to_index"] = json!(cut + left - 1);
    update["route"]["segments"][0].as_array_mut().unwrap().drain(..3 - left);
    let path = format!("/contributed-routes/{id}");
    site.put(owner, &path, update).await.assert_ok();
    db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
        .scalar::<i64>()
        .await
        .unwrap()
        .unwrap()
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
    let second = revise(&site, &owner, &id, 1, (0, 3)).await;
    assert!(waiting().await.get("reports_lost").is_none());
    assert_eq!(hazards(&app, &id, first).await, ["Bridge gone"]);
    decide(&app, &a, &[second], "approve_selected").await.assert_ok();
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
    let third = revise(&site, &owner, &id, 2, (1, 2)).await;
    assert_eq!(waiting().await["reports_lost"], 2);
    assert_eq!(hazards(&app, &id, second).await.len(), 2, "still public while it waits");
    decide(&app, &a, &[third], "approve_selected").await.assert_ok();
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
    let second = revise(&site, &owner, &id, 1, (0, 3)).await;
    decide(&app, &a, &[second], "approve_selected").await.assert_ok();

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
        let [image] = message.attachments() else {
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
    assert_eq!(sent.len(), 5);
    assert!(sent[3].html().unwrap().contains("kind=reports"));
    assert!(sent[4].has_to(owner.user.email.as_str()));
    assert_eq!(sent[4].subject(), Locale::Nn.t("mail.reviews.report"));
    leads_to_the_map(&sent[4], "/nn");
    for message in &sent[3..] {
        assert!(message.attachments().is_empty());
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
    assert_eq!(sent.len(), 7);
    assert!(sent[6].html().unwrap().contains(&format!("/en/kart?r={id}")));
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
    let latest = async || {
        db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
            .scalar::<i64>()
            .await
            .unwrap()
            .unwrap()
    };
    let mut edit = draft("North loop");
    edit["revision"] = json!(1);
    edit["changes"] = json!("Marked the facilities near the bridge");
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
    let pending = latest().await;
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

    // A declined proposal has not changed the published base.
    site.post(&editor, &path, edit.clone()).await.assert_ok();
    let before = mail.sent::<ReviewNotice>().len();
    decide(&app, &session, &[latest().await], "approve_selected")
        .await
        .assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), before + 2);
    for (person, locale) in [(&owner, Locale::Es), (&editor, Locale::En)] {
        let notice = sent[before..].iter().find(|m| m.has_to(&person.user.email)).unwrap();
        assert_eq!(notice.subject(), locale.t("mail.reviews.edit_published"));
        assert!(!notice.html().unwrap().contains("<b>WC</b>"));
        for body in [notice.html().unwrap(), notice.text().unwrap()] {
            for visible in [
                "Marked the facilities near the bridge",
                "Bridge",
                locale.t("trip.story.toilet"),
                locale.t("mail.reviews.line_changed"),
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
    edit["revision"] = json!(3);
    edit["route"]["title"] = json!("North bridge loop");
    edit["changes"] = json!("Clarified the route name");
    site.post(&owner, &path, edit).await.assert_ok();
    let before = mail.sent::<ReviewNotice>().len();
    decide(&app, &session, &[latest().await], "approve_selected")
        .await
        .assert_ok();
    let sent = mail.sent::<ReviewNotice>();
    assert_eq!(sent.len(), before + 1);
    assert!(sent.last().unwrap().has_to(&owner.user.email));
    Ok(())
}
