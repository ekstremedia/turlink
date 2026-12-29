//! Synthetic walks only. Exercise both guards and keep submitted snapshots distinct from live trips.
#[path = "community/author_edits.rs"]
mod author_edits;
#[path = "community/author_friend.rs"]
mod author_friend;
mod support;

use laravel::db;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use support::people::*;

fn route() -> Value {
    json!({"title":"Granlia","description":"Over the hill","source":"drawing",
        "segments":[[[10.0,60.0,null],[10.001,60.002,23.5],[10.01,60.01,25.0]]],
        "places":[{"kind":"parking","name":"North","note":"Near bridge","lon":10.001,"lat":60.002}]})
}

fn submission() -> Value {
    json!({"route":route(),"activity":"walking","grade":"medium","finish":"one_way","months":[5,6],
        "suitable":["children"],"access":"Bus","show_author":true,"month":"2025-12","duration_s":800,
        "licence":"CC-BY-4.0","changes":"","accepted":true,"walked":true,"locale":"nb","terms":"2026-12-26-v2"})
}

#[laravel::test]
async fn the_daily_submission_limit_tells_the_owner_when_the_oldest_version_expires(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?;
    let inbox = "/contributed-routes";
    let first = site.post(&owner, inbox, submission()).await;
    first.assert_ok();
    let id = first.json()["id"].as_str().unwrap().to_owned();
    db::query!("UPDATE contributed_route_versions SET created_at=now()-interval '23 hours' WHERE route_id={id}::uuid")
        .update()
        .await?;
    for _ in 1..10 {
        site.post(&owner, inbox, submission()).await.assert_ok();
    }
    let refused = site.post(&owner, inbox, submission()).await;
    refused.assert_status(429);
    assert_private(&refused, "daily quota");
    assert_eq!(refused.json(), json!({ "message": "account.error.throttled" }));
    let wait = refused.header("retry-after").unwrap().parse::<u32>().unwrap();
    assert!((3590..=3600).contains(&wait), "{wait}");

    db::query!("UPDATE contributed_route_versions SET created_at=now()-interval '24 hours' WHERE route_id={id}::uuid")
        .update()
        .await?;
    site.post(&owner, inbox, submission()).await.assert_ok();
    Ok(())
}

#[laravel::test]
async fn a_proposed_correction_uses_the_editors_daily_allowance_and_returns_a_retry_time(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let editor = site.person("editor").await?;
    let (id, _) = approved(&site, &owner).await?;
    let inbox = "/contributed-routes";
    for _ in 0..9 {
        site.post(&editor, inbox, submission()).await.assert_ok();
    }
    let mut edit = submission();
    edit["route"]["title"] = json!("Revised title");
    edit["changes"] = json!("Corrected title");
    edit["revision"] = json!(1);
    edit["month"] = Value::Null;
    edit["duration_s"] = Value::Null;
    site.post(&editor, &format!("{inbox}/{id}/revisions"), edit)
        .await
        .assert_ok();
    let refused = site.post(&editor, inbox, submission()).await;
    refused.assert_status(429);
    let wait = refused.header("retry-after").unwrap().parse::<u32>().unwrap();
    assert!((1..=86400).contains(&wait));
    for _ in 0..9 {
        site.post(&owner, inbox, submission()).await.assert_ok();
    }
    Ok(())
}

#[laravel::test]
async fn plans_are_private_versioned_and_independent_on_both_mounts(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("owner").await?;
        let other = site.person("other").await?;
        for path in ["/route-plans", "/contributed-routes", "/route-reports"] {
            site.send(None, Method::Post, path, Some(json!({})))
                .await
                .assert_status(401);
        }
        let created = site.post(&owner, "/route-plans", json!({"route":route()})).await;
        created.assert_ok();
        assert_private(&created, "project");
        let saved = created.json();
        let id = saved["id"].as_str().unwrap();
        let path = format!("/route-plans/{id}");
        let list = site.get(&owner, "/route-plans").await.json();
        assert_eq!(list["plans"][0]["id"], id);
        assert!(list["plans"][0].get("route").is_none());
        assert_eq!(site.get(&other, "/route-plans").await.json()["plans"], json!([]));
        site.get(&other, &path).await.assert_status(404);
        let rename = json!({"title":"Hills","revision":1});
        site.put(&other, &path, rename.clone()).await.assert_status(404);
        site.put(&owner, &path, rename.clone()).await.assert_ok();
        site.put(&owner, &path, rename).await.assert_status(412);
        let copy = site
            .post(
                &owner,
                "/route-plans",
                json!({"plan_id":id,"revision":2,"title":"My route"}),
            )
            .await;
        copy.assert_ok();
        assert_ne!(copy.json()["id"], id);
        let original = site.get(&owner, &path).await.json();
        assert_eq!(original["route"]["title"], "Hills");
        assert_eq!(original["route"]["places"], route()["places"]);
        site.send(Some(&owner), Method::Delete, &path, Some(json!({"revision":1})))
            .await
            .assert_status(412);
        site.send(Some(&owner), Method::Delete, &path, Some(json!({"revision":2})))
            .await
            .assert_status(204);
        site.get(&owner, &path).await.assert_status(404);
        let mut bad = route();
        bad["segments"][0][0][0] = json!(300);
        site.post(&owner, "/route-plans", json!({"route":bad}))
            .await
            .assert_status(422);
    }
    Ok(())
}

#[laravel::test]
async fn only_the_owner_gets_the_small_preview_and_the_submit_form_skips_the_list(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let other = site.person("other").await?;
    let inbox = "/contributed-routes";
    let wizard = "/contributed-routes?for_submission=1";
    site.send(None, Method::Get, inbox, None).await.assert_status(401);
    let mut input = submission();
    input["route"]["segments"] = json!([(0..10_000)
        .map(|i| (10.0, 60.0 + i as f64 * 0.00001, Some(32.0)))
        .collect::<Vec<_>>()]);
    let sent = site.post(&owner, inbox, input).await;
    sent.assert_ok();
    let list = site.get(&owner, inbox).await;
    list.assert_ok();
    assert_private(&list, "owner thumbnails");
    let row = &list.json()["routes"][0];
    assert_eq!(row["id"], sent.json()["id"]);
    let points = row["preview"].as_array().expect("stored overview");
    assert_eq!(points.len(), 64);
    assert!(points.iter().all(|pair| pair.as_array().unwrap().len() == 2));
    assert_eq!(points[0], json!([10.0, 60.0]));
    assert_eq!(points[63], json!([10.0, 60.09999]));
    assert!(row["distance_m"].as_f64().unwrap() > 11_000.0);
    assert!(row.get("route").is_none() && row.get("places").is_none());
    assert_eq!(site.get(&other, inbox).await.json()["routes"], json!([]));
    let form = site.get(&owner, wizard).await;
    assert_private(&form, "current publication terms");
    assert_eq!(
        form.json(),
        json!({"open":true,"terms":submission()["terms"],"routes":[]})
    );
    // A 10,000-point submission measured 1,281 bytes in the list, plus about 0.5% for variations.
    assert!(list.bytes().len() <= 1288, "{} bytes", list.bytes().len());
    // When publication is closed the wizard opens the owner's list instead.
    laravel::feature::deactivate(app::features::contributed_routes_open).await?;
    let closed = site.get(&owner, wizard).await.json();
    assert_eq!(closed["open"], false);
    assert_eq!(closed["routes"], list.json()["routes"]);
    Ok(())
}

#[laravel::test]
async fn explicit_consent_and_only_the_owners_current_cut(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let other = site.person("other").await?;
    let inbox = "/contributed-routes";
    let list = site.get(&owner, inbox).await.json();
    assert_eq!(list["terms"], submission()["terms"]);
    for (field, value) in [
        ("terms", json!("2026-12-26-v1")),
        ("walked", json!(false)),
        ("accepted", json!(false)),
        ("join_gaps", json!(true)),
        ("months", json!([13])),
        ("activity", json!("fly")),
        ("finish", json!("loop")),
        ("month", json!("3000-01")),
        ("month", json!("2026-13")),
        ("months", json!([4, 4])),
        (
            "route",
            json!({"title":"Two parts","source":"gpx","segments":[[[0,0,null]],[[1,1,null]]]}),
        ),
    ] {
        let mut rejected = submission();
        rejected[field] = value;
        site.post(&owner, inbox, rejected).await.assert_status(422);
    }
    let uuid = site.ended_walk(&owner, 10).await;
    let read = format!("/trips/{uuid}/corrections?editor=1");
    let correction = site.get(&owner, &read).await.json();
    let mut input = submission();
    input["trip_id"] = json!(uuid);
    input["trip_revision"] = correction["revision"].clone();
    input["from_index"] = json!(2);
    input["to_index"] = json!(7);
    input["route"]["source"] = json!("walk");
    input["route"]["segments"] = json!([(2..=7).map(|i| json!([10.0, lat_of(i), ele_of(i)])).collect::<Vec<_>>()]);
    site.post(&owner, inbox, input.clone()).await.assert_status(422);
    input["route"]["places"] = json!([]);
    site.post(&other, inbox, input.clone()).await.assert_status(404);
    let mut stale = input.clone();
    stale["trip_revision"] = json!("earlier");
    site.post(&owner, inbox, stale).await.assert_status(412);
    let sent = site.post(&owner, inbox, input).await;
    sent.assert_ok();
    let path = format!("{inbox}/{}", sent.json()["id"].as_str().unwrap());
    site.get(&other, &path).await.assert_status(404);
    let row = &site.get(&owner, inbox).await.json()["routes"][0];
    assert!(leaks(&row["preview"], 10, Some(&(2..=7))).is_empty());
    let answer = site.get(&owner, &path).await.json();
    let snapshot = &answer["route"];
    assert!(leaks(snapshot, 10, Some(&(2..=7))).is_empty());
    assert_eq!(snapshot["segments"][0].as_array().unwrap().len(), 6);
    assert!(!snapshot.to_string().contains(&uuid));
    assert_eq!(answer["status"], "pending");
    assert_eq!(site.get(&owner, &read).await.json()["track"], correction["track"]);
    Ok(())
}

#[laravel::test]
async fn joining_a_walk_requires_consent_and_changes_only_the_publication_copy(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let other = site.person("other").await?;
    let uuid = site.running_walk(&owner, 20).await;
    let path = format!("/trips/{uuid}");
    let mut more = walk(20, 60);
    for index in [0, 20, 21, 22, 40] {
        more[index]["new_segment"] = json!(true);
    }
    site.post(&owner, &format!("{path}/points"), json!({"points":more}))
        .await
        .assert_ok();
    site.patch(&owner, &path, json!({"ended_at_ms":T0+3_600_000}))
        .await
        .assert_ok();
    let marker = |i| json!({"kind":"water","lat":lat_of(i),"lon":10.0,"name":"Spring","note":"On the left"});
    for index in [11, 19, 20, 25, 35, 39, 42, 48, 56] {
        let mut place = marker(index);
        place["only_for_me"] = json!(index == 35);
        site.put(&owner, &format!("{path}/places/{}", laravel::str::uuid()), place)
            .await
            .assert_ok();
    }
    let read = format!("{path}/corrections?editor=1");
    let original = site.get(&owner, &read).await.json();
    assert_eq!(original["track"]["starts"], json!([20, 40, 41, 42, 60]));
    let inbox = "/contributed-routes";
    let proposal = |start, end| {
        let mut input = submission();
        input["trip_id"] = json!(uuid);
        input["trip_revision"] = original["revision"].clone();
        input["from_index"] = json!(start);
        input["to_index"] = json!(end);
        input["route"]["source"] = json!("walk");
        input["route"]["segments"] = json!([(start..=end)
            .map(|i| json!([10.0, lat_of(i), ele_of(i)]))
            .collect::<Vec<_>>()]);
        input["route"]["places"] = json!([]);
        input
    };
    let mut whole = proposal(0, 79);
    site.post(&owner, inbox, whole.clone()).await.assert_status(422);
    whole["join_gaps"] = json!(false);
    site.post(&owner, inbox, whole.clone()).await.assert_status(422);
    whole["join_gaps"] = json!(true);
    site.post(&other, inbox, whole.clone()).await.assert_status(404);
    let mut stale = whole.clone();
    stale["trip_revision"] = json!("stale");
    site.post(&owner, inbox, stale).await.assert_status(412);
    let mut altered = whole.clone();
    altered["route"]["segments"][0][20][0] = json!(10.01);
    site.post(&owner, inbox, altered).await.assert_status(422);
    whole["route"]["places"] = json!([marker(19), marker(20), marker(39), marker(42)]);
    let sent = site.post(&owner, inbox, whole.clone()).await;
    sent.assert_ok();
    let url = format!("{inbox}/{}", sent.json()["id"].as_str().unwrap());
    let public_copy = site.get(&owner, &url).await.json();
    assert_eq!(public_copy["route"]["segments"], whole["route"]["segments"]);
    assert_eq!(public_copy["route"]["places"], whole["route"]["places"]);
    assert!((public_copy["route"]["distance_m"].as_f64().unwrap() - 79.0 * LEG_M).abs() < 0.01);

    // The original marker one leg beyond the cut must stay out even when bridges add to its length.
    let mut trimmed = proposal(10, 55);
    trimmed["join_gaps"] = json!(true);
    for index in [11, 35, 56] {
        trimmed["route"]["places"] = json!([marker(index)]);
        site.post(&owner, inbox, trimmed.clone()).await.assert_status(422);
    }
    trimmed["route"]["places"] = json!([marker(48)]);
    site.post(&owner, inbox, trimmed).await.assert_ok();
    // Endpoints either side of a break share the same recorded distance, even across singleton runs.
    for (first, last, index) in [
        (0, 19, 20),
        (20, 39, 19),
        (20, 39, 20),
        (20, 39, 39),
        (20, 39, 42),
        (42, 59, 39),
    ] {
        let mut part = proposal(first, last);
        part["route"]["places"] = json!([marker(index)]);
        site.post(&owner, inbox, part).await.assert_status(422);
    }
    let mut part = proposal(25, 39);
    part["route"]["places"] = json!([marker(25)]);
    site.post(&owner, inbox, part).await.assert_ok();
    assert_eq!(site.get(&owner, &read).await.json(), original);
    Ok(())
}

#[laravel::test]
async fn walked_dates_are_optional_calendar_days_and_cannot_conflict_with_a_legacy_month(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let author = site.person("author").await?;
    let inbox = "/contributed-routes";
    let mut input = submission();
    input["walked_on"] = json!("2024-02-29");
    site.post(&author, inbox, input.clone()).await.assert_status(422);
    input["month"] = Value::Null;
    for date in [
        "2023-02-29",
        "1899-12-31",
        "2024-3-1",
        "3000-01-01",
        "2024-02-29T00:00:00Z",
    ] {
        input["walked_on"] = json!(date);
        site.post(&author, inbox, input.clone()).await.assert_status(422);
    }
    for date in [json!("2024-02-29"), Value::Null] {
        input["walked_on"] = date.clone();
        let sent = site.post(&author, inbox, input.clone()).await;
        sent.assert_ok();
        let path = format!("{inbox}/{}", sent.json()["id"].as_str().unwrap());
        assert_eq!(site.get(&author, &path).await.json()["route"]["walked_on"], date);
    }
    Ok(())
}

#[laravel::test]
async fn recorded_heights_survive_a_browser_round_trip(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let uuid = site.running_walk(&owner, 3).await;
    let path = format!("/trips/{uuid}");
    let mut more = walk(3, 180);
    for (i, p) in more.iter_mut().enumerate() {
        p["ele"] = json!(62.1234567891234 + (i as f64).sin());
        p["new_segment"] = json!(i == 40 || i == 130);
    }
    site.post(&owner, &format!("{path}/points"), json!({"points":more}))
        .await
        .assert_ok();
    site.patch(&owner, &path, json!({"ended_at_ms":T0+3_600_000}))
        .await
        .assert_ok();
    let read = site.get(&owner, &format!("{path}/corrections?editor=1")).await.json();
    let mut input = submission();
    input["trip_id"] = json!(uuid);
    input["trip_revision"] = read["revision"].clone();
    input["from_index"] = json!(0);
    input["to_index"] = json!(182);
    input["join_gaps"] = json!(true);
    input["route"]["source"] = json!("walk");
    input["route"]["places"] = json!([]);
    input["route"]["description"] = json!("");
    let track = &read["track"];
    input["route"]["segments"] = json!([(0..183)
        .map(|i: usize| json!([track["lon"][i], track["lat"][i], track["ele"][i]]))
        .collect::<Vec<_>>()]);
    site.post(&owner, "/contributed-routes", input).await.assert_ok();
    Ok(())
}

/// The review controller and its receipts have their own tests. Make a published fixture here.
async fn approved(site: &Site<'_>, owner: &Person) -> laravel::Result<(String, String)> {
    let mut draft = submission();
    draft["month"] = Value::Null;
    draft["walked_on"] = json!("2024-02-29");
    approve_draft(site, owner, draft).await
}

async fn approve_draft(site: &Site<'_>, owner: &Person, draft: Value) -> laravel::Result<(String, String)> {
    let sent = site.post(owner, "/contributed-routes", draft).await;
    sent.assert_ok();
    let id = sent.json()["id"].as_str().unwrap().to_owned();
    db::query!("UPDATE contributed_route_versions SET status='accepted' WHERE route_id={id}::uuid")
        .statement()
        .await?;
    let version = db::query!(
        "UPDATE contributed_routes SET published_version=latest_version WHERE id={id}::uuid RETURNING published_version"
    )
    .scalar::<i64>()
    .await?
    .unwrap();
    Ok((id, version.to_string()))
}

#[laravel::test]
async fn an_author_list_requires_a_current_named_byline_on_every_public_route(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let other = site.person("other").await?;
    let (id, _) = approved(&site, &owner).await?;
    let url = format!("/api/routes/{id}/author");
    let (foreign, _) = approved(&site, &other).await?;
    let mut anonymous = submission();
    anonymous["show_author"] = json!(false);
    let (unnamed, _) = approve_draft(&site, &owner, anonymous).await?;
    let (withdrawn, _) = approved(&site, &owner).await?;
    site.post(
        &owner,
        &format!("/contributed-routes/{withdrawn}/withdraw"),
        json!({"revision":1}),
    )
    .await
    .assert_ok();
    let pending = site.post(&owner, "/contributed-routes", submission()).await.json();
    for hidden in [&unnamed[..], &withdrawn, pending["id"].as_str().unwrap(), "bad-id"] {
        app.get(format!("/api/routes/{hidden}/author")).await.assert_status(404);
        app.get(format!("/routes/{hidden}/author")).await.assert_status(404);
        app.get(format!("{url}?before={hidden}")).await.assert_status(404);
    }
    app.get(format!("{url}?before={foreign}")).await.assert_status(404);
    let list = app.get(&url).await;
    list.assert_ok().assert_header_missing("set-cookie");
    assert_private(&list, "public author");
    let body = list.json();
    assert_eq!(body["author"], owner.username());
    assert_eq!(body["more"], false);
    assert_eq!(body["routes"].as_array().unwrap().len(), 1);
    let row = &body["routes"][0];
    assert_eq!(row["id"], id);
    assert_eq!(row["title"], "Granlia");
    assert!(row["distance_m"].as_f64().unwrap() > 1000.0);
    assert!(row["ascent_m"].is_number());
    assert_eq!(row["activity"], "walking");
    assert_eq!(row["grade"], "medium");
    assert_eq!(row["licence"], "CC-BY-4.0");
    assert!(row["drawing"][0].as_array().unwrap().iter().all(Value::is_number));
    assert!(app::support::time::parse_iso(row["published_at"].as_str().unwrap()).is_some());
    assert_eq!(row.as_object().unwrap().len(), 9);
    assert_eq!(body.as_object().unwrap().len(), 3);
    let page = author_page(&app, &id, "").await;
    assert_eq!(page["routes"], body["routes"]);
    assert_eq!(page["stats"]["routes"], 1);
    assert_eq!(page["matched"], 1);
    assert_eq!(
        page["stats"]["distance_m"],
        row["distance_m"].as_f64().unwrap().round() as i64
    );
    assert_eq!(
        page["stats"]["ascent_m"],
        row["ascent_m"].as_f64().unwrap().round() as i64
    );
    assert!(page.get("owner_id").is_none());
    // A new holder of a former username never inherits the earlier byline.
    let account = owner.id();
    db::query!("UPDATE users SET username='new_name' WHERE id={account}")
        .statement()
        .await?;
    let renamed = other.id();
    let taken = owner.username();
    db::query!("UPDATE users SET username={taken} WHERE id={renamed}")
        .statement()
        .await?;
    app.get(&url).await.assert_status(404);
    app.get(format!("/routes/{id}/author")).await.assert_status(404);
    let (current, _) = approved(&site, &other).await?;
    let fresh = app.get(format!("/api/routes/{current}/author")).await.json();
    assert_eq!(fresh["author"], taken);
    assert_eq!(fresh["routes"].as_array().unwrap().len(), 1);
    assert_eq!(fresh["routes"][0]["id"], current);
    let page = author_page(&app, &current, "").await;
    assert_eq!(page["routes"], fresh["routes"]);
    assert_eq!(page["stats"]["routes"], 1);
    Ok(())
}

async fn author_page(app: &Application, id: &str, query: &str) -> Value {
    let page = app.get(format!("/routes/{id}/author{query}")).await;
    page.assert_ok().assert_inertia().component("RouteAuthor");
    Value::Object(page.assert_inertia().page().props.clone())
}

#[laravel::test]
async fn author_table_filters_folded_titles_sorts_each_column_and_keeps_the_public_totals(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let (id, _) = approved(&site, &owner).await?;
    let mut draft = submission();
    draft["route"]["title"] = json!("Åsfjellet");
    draft["route"]["segments"][0][2] = json!([10.03, 60.03, 190.0]);
    draft["grade"] = json!("demanding");
    draft["activity"] = json!("cycling");
    let (second, _) = approve_draft(&site, &owner, draft).await?;
    db::query!("UPDATE contributed_route_versions SET reviewed_at='2025-02-01' WHERE route_id={id}::uuid")
        .statement()
        .await?;
    db::query!("UPDATE contributed_route_versions SET reviewed_at='2025-03-01' WHERE route_id={second}::uuid")
        .statement()
        .await?;
    let all = author_page(&app, &id, "").await;
    assert_eq!(all["routes"][0]["id"], second);
    assert_eq!(all["matched"], 2);
    let found = author_page(&app, &id, "?q=AASFJELL").await;
    assert_eq!(found["matched"], 1);
    assert_eq!(found["routes"], json!([all["routes"][0]]));
    let empty = author_page(&app, &id, "?q=nomatch").await;
    assert_eq!(empty["matched"], 0);
    assert_eq!(empty["routes"], json!([]));
    for filtered in [found, empty] {
        assert_eq!(filtered["stats"], all["stats"]);
    }
    for sort in ["title", "activity", "grade", "distance", "ascent", "date"] {
        let asc = author_page(&app, &id, &format!("?sort={sort}&dir=asc")).await;
        let desc = author_page(&app, &id, &format!("?sort={sort}&dir=desc")).await;
        let first = if matches!(sort, "title" | "activity") {
            &second
        } else {
            &id
        };
        assert_eq!(asc["routes"][0]["id"], *first, "{sort}");
        assert_eq!(desc["routes"][1]["id"], *first, "{sort}");
    }
    Ok(())
}

#[laravel::test]
async fn an_authors_routes_page_by_first_approval_then_id_even_after_an_edit(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("author").await?;
    let editor = site.person("editor").await?;
    let (id, _) = approved(&site, &owner).await?;
    let account = owner.id();
    // Make a tie across a page boundary without depending on the hourly allowance for submissions.
    db::query!("UPDATE contributed_route_versions SET reviewed_at='2025-01-01' WHERE route_id={id}::uuid")
        .statement()
        .await?;
    db::query!(
        "INSERT INTO contributed_routes (id, owner_id) SELECT gen_random_uuid(), {account} FROM generate_series(1,21)"
    )
    .statement()
    .await?;
    db::query!(
        "INSERT INTO contributed_route_versions
         (route_id,revision,snapshot,title,folded,activity,geom,preview,follow_line,status,locale,terms,reviewed_at)
         SELECT r.id,1,v.snapshot,v.title,v.folded,v.activity,v.geom,v.preview,v.follow_line,'accepted',v.locale,v.terms,'2025-02-01'
           FROM contributed_routes r CROSS JOIN contributed_route_versions v
          WHERE v.route_id={id}::uuid AND r.owner_id={account} AND r.latest_version IS NULL"
    ).statement().await?;
    db::query!(
        "UPDATE contributed_routes r SET latest_version=v.id, published_version=v.id
           FROM contributed_route_versions v WHERE v.route_id=r.id AND r.owner_id={account} AND r.latest_version IS NULL"
    ).statement().await?;
    let url = format!("/api/routes/{id}/author");
    let first = app.get(&url).await.json();
    let routes = first["routes"].as_array().unwrap();
    assert_eq!(routes.len(), 20);
    assert_eq!(first["more"], true);
    let recent = app.get(format!("{url}?limit=4")).await.json();
    assert_eq!(recent["routes"], json!(routes[..4]));
    assert_eq!(recent["more"], true);
    let cursor = routes[3]["id"].as_str().unwrap();
    let next = app.get(format!("{url}?before={cursor}&limit=4")).await.json();
    assert_eq!(next["routes"], json!(routes[4..8]));
    for invalid in ["0", "21", "example"] {
        app.get(format!("{url}?limit={invalid}")).await.assert_status(422);
    }
    let before = routes.last().unwrap()["id"].as_str().unwrap();
    let mut edit = submission();
    edit["route"]["title"] = json!("Edited title");
    edit["changes"] = json!("Corrected title");
    edit["revision"] = json!(1);
    edit["month"] = Value::Null;
    edit["duration_s"] = Value::Null;
    site.post(&editor, &format!("/contributed-routes/{id}/revisions"), edit)
        .await
        .assert_ok();
    db::query!(
        "UPDATE contributed_route_versions SET status='accepted', reviewed_at='2025-03-01'
                 WHERE route_id={id}::uuid AND revision=2"
    )
    .statement()
    .await?;
    db::query!("UPDATE contributed_routes SET published_version=latest_version WHERE id={id}::uuid")
        .statement()
        .await?;
    let second = app.get(format!("{url}?before={before}")).await.json();
    assert_eq!(second["author"], owner.username());
    assert_eq!(second["more"], false);
    assert_eq!(second["routes"].as_array().unwrap().len(), 2);
    let mut tied: Vec<_> = routes.iter().map(|r| r["id"].as_str().unwrap()).collect();
    tied.push(second["routes"][0]["id"].as_str().unwrap());
    assert!(tied.windows(2).all(|pair| pair[0] > pair[1]));
    let last = &second["routes"][1];
    assert_eq!(last["id"], id);
    assert_eq!(last["title"], "Edited title");
    assert_eq!(last["published_at"], "2025-01-01T00:00:00.000Z");
    let page = author_page(&app, &id, "?page=2").await;
    assert_eq!(page["matched"], 22);
    assert_eq!(page["stats"]["routes"], 22);
    assert_eq!(page["routes"], second["routes"]);
    let stale = author_page(&app, &id, "?page=999").await;
    assert_eq!(stale["filters"]["page"], 2);
    assert_eq!(stale["routes"], page["routes"]);
    let found = author_page(&app, &id, "?q=edited").await;
    assert_eq!(found["routes"], json!([last]));
    assert_eq!(found["matched"], 1);
    assert_eq!(found["stats"]["routes"], 22);
    let end = app.get(format!("{url}?before={id}")).await.json();
    assert_eq!(end, json!({"author":owner.username(), "more":false, "routes":[]}));
    Ok(())
}

#[laravel::test]
async fn the_public_profile_uses_only_the_approved_walk_and_includes_the_return(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let author = site.person("hiker").await?;
    let mut draft = submission();
    draft["finish"] = json!("return_same_way");
    draft["route"]["segments"][0][0][2] = json!(32.0);
    let (id, _) = approve_draft(&site, &author, draft.clone()).await?;
    let url = format!("/api/routes/{id}");
    let reply = app.get(&url).await.json();
    let samples = reply["community"]["profile"].as_array().unwrap();
    assert_eq!(samples.len(), 5);
    assert_eq!(samples[0], json!([0.0, 32.0]));
    let total = samples[4][0].as_f64().unwrap();
    assert_eq!(total.round() as i64, reply["result"]["total_m"].as_i64().unwrap());
    assert_eq!(samples[2], json!([total / 2.0, 25.0]));
    assert_eq!(samples[4], json!([total, 32.0]));

    draft["route"]["segments"][0][1][2] = json!(777.0);
    draft["revision"] = json!(1);
    draft["changes"] = json!("Correct a height");
    draft["month"] = Value::Null;
    draft["duration_s"] = Value::Null;
    site.post(&author, &format!("/contributed-routes/{id}/revisions"), draft)
        .await
        .assert_ok();
    let current = app.get(&url).await.json();
    assert_eq!(current["community"]["profile"], reply["community"]["profile"]);

    let mut flat = submission();
    flat["route"]["segments"] = json!([[[10.0, 60.0, null], [10.01, 60.01, null]]]);
    let (id, _) = approve_draft(&site, &author, flat).await?;
    let absent = app.get(format!("/api/routes/{id}")).await.json();
    assert!(absent["community"].as_object().unwrap().get("profile").is_none());
    Ok(())
}

#[laravel::test]
async fn copies_keep_credit_and_updates_wait_for_review(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let author = site.person("author").await?;
    let user = site.person("visitor").await?;
    let (id, version) = approved(&site, &author).await?;
    let details = app.get(format!("/api/routes/{id}")).await.json();
    assert_eq!(details["community"]["walked_on"], "2024-02-29");
    // Its own route, and all of it: an app that has it as a favourite would else look for a route to open in its place.
    assert_eq!(details["result"]["route_id"], id);
    assert_eq!(details["result"]["covers_route"], true);
    let copy = json!({"copy_id":id,"copy_revision":version});
    let saved = site.post(&user, "/route-plans", copy.clone()).await;
    saved.assert_ok();
    let plan = saved.json();
    assert_eq!(plan["route"]["credit"]["author"], author.username());
    let mut send = submission();
    send["route"] = plan["route"].clone();
    send["plan_id"] = plan["id"].clone();
    send["plan_revision"] = json!(1);
    send["route"]["credit"] = Value::Null;
    site.post(&user, "/contributed-routes", send.clone())
        .await
        .assert_status(422);
    send["changes"] = json!("Added a viewpoint");
    let submitted = site.post(&user, "/contributed-routes", send).await;
    submitted.assert_ok();
    let path = format!("/contributed-routes/{}", submitted.json()["id"].as_str().unwrap());
    assert_eq!(site.get(&user, &path).await.json()["route"]["credit"]["id"], id);
    let path = format!("/contributed-routes/{id}");
    let mut edit = submission();
    edit["revision"] = json!(1);
    edit["from_index"] = json!(1);
    edit["to_index"] = json!(2);
    edit["route"]["segments"][0].as_array_mut().unwrap().remove(0);
    edit["route"]["title"] = json!("New name");
    site.put(&author, &path, edit.clone()).await.assert_ok();
    site.put(&author, &path, edit).await.assert_status(412);
    // The owner sees the pending cut, even while the public still sees the complete first version.
    let latest = &site.get(&author, "/contributed-routes").await.json()["routes"][0];
    assert_eq!(latest["status"], "pending");
    assert_eq!(latest["published"], true);
    assert_eq!(latest["preview"], json!([[10.001, 60.002], [10.01, 60.01]]));
    assert_eq!(
        db::query!("SELECT title FROM public_contributed_routes WHERE route_id={id}::uuid")
            .scalar::<String>()
            .await?
            .unwrap(),
        "Granlia"
    );
    site.post(&author, &format!("{path}/withdraw"), json!({"revision":2}))
        .await
        .assert_ok();
    site.post(&user, "/route-plans", copy).await.assert_status(404);
    site.send(Some(&author), Method::Delete, &path, Some(json!({"revision":2})))
        .await
        .assert_ok();
    site.get(&author, &path).await.assert_status(404);
    Ok(())
}

#[laravel::test]
async fn reports_are_checked_against_the_route_and_never_publish_privacy(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let person = site.person("walker").await?;
    let (id, revision) = approved(&site, &person).await?;
    let mut report = json!({"route_id":id,"revision":"old","message":"Bridge gone","category":"danger",
        "observed_on":"2025-01-01","locale":"en","lon":10.0,"lat":60.0});
    site.post(&person, "/route-reports", report.clone())
        .await
        .assert_status(409);
    report["revision"] = json!(revision);
    site.post(&person, "/route-reports", report.clone())
        .await
        .assert_status(201);
    report["category"] = json!("privacy");
    report["message"] = json!("Private information");
    site.post(&person, "/route-reports", report.clone())
        .await
        .assert_status(201);
    let url = format!("/api/routes/{id}/reports?revision={revision}");
    assert!(!app.get(&url).await.json().to_string().contains("Bridge gone"));
    db::query!("UPDATE route_reports SET status='accepted' WHERE route_id={id}::uuid")
        .statement()
        .await?;
    let public = app.get(&url).await.json().to_string();
    assert!(public.contains("Bridge gone"));
    assert!(!public.contains("Private information"));
    db::query!("UPDATE route_reports SET expires_on='2001-01-01' WHERE route_id={id}::uuid")
        .statement()
        .await?;
    assert!(!app.get(&url).await.json().to_string().contains("Bridge gone"));
    report["lon"] = Value::Null;
    site.post(&person, "/route-reports", report).await.assert_status(422);
    Ok(())
}

/// On a mountain the answer is what gets lost: the walker presses Send again, and the report is there once.
#[laravel::test]
async fn a_report_sent_again_is_the_same_one_until_it_is_looked_at(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let person = site.person("walker").await?;
    let other = site.person("other").await?;
    let (id, revision) = approved(&site, &person).await?;
    for (lon, lat) in [(json!(10.0), json!(60.0)), (Value::Null, Value::Null)] {
        let report = json!({"route_id":id,"revision":revision,"message":"Bridge gone","category":"danger",
            "observed_on":"2025-01-01","locale":"en","lon":lon,"lat":lat});
        let first = site.post(&person, "/route-reports", report.clone()).await;
        first.assert_status(201);
        let mut again = report.clone();
        again["message"] = json!(" Bridge gone\n");
        let second = site.post(&person, "/route-reports", again).await;
        second.assert_status(200);
        assert_private(&second, "report");
        assert_eq!(second.json(), first.json());

        // Another's, another day and another message are reports of their own.
        site.post(&other, "/route-reports", report.clone())
            .await
            .assert_status(201);
        for (key, value) in [
            ("observed_on", "2025-01-02"),
            ("message", "Bridge back"),
            ("category", "info"),
        ] {
            let mut differs = report.clone();
            differs[key] = json!(value);
            site.post(&person, "/route-reports", differs).await.assert_status(201);
        }

        // Once somebody has looked at it, it is news that the bridge is still gone.
        db::query!("UPDATE route_reports SET status='rejected' WHERE route_id={id}::uuid")
            .statement()
            .await?;
        site.post(&person, "/route-reports", report).await.assert_status(201);
    }
    Ok(())
}

#[laravel::test]
async fn deleting_an_account_keeps_only_the_chosen_anonymous_edition(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    for (name, remove) in [("kept", false), ("forgotten", true)] {
        let author = site.person(name).await?;
        let (id, _) = approved(&site, &author).await?;
        site.post(&author, "/route-plans", json!({"route":route()}))
            .await
            .assert_ok();
        site.post(&author, "/contributed-routes", submission())
            .await
            .assert_ok();
        site.send(
            Some(&author),
            Method::Delete,
            "/me",
            Some(json!({"password":PASSWORD,"remove_routes":remove})),
        )
        .await
        .assert_status(204);
        let public = db::query!("SELECT metadata FROM public_contributed_routes WHERE route_id={id}::uuid")
            .scalar::<Value>()
            .await?;
        assert_eq!(public.is_none(), remove);
        app.get(format!("/api/routes/{id}/author")).await.assert_status(404);
        if let Some(snapshot) = public {
            for key in ["author", "month", "walked_on", "duration_s", "checks", "segments"] {
                assert!(snapshot.get(key).is_none(), "{key}");
            }
        }
        assert_eq!(
            db::query!("SELECT count(*) FROM route_plans").scalar::<i64>().await?,
            Some(0)
        );
        assert_eq!(
            db::query!("SELECT count(*) FROM contributed_route_versions WHERE status='pending'")
                .scalar::<i64>()
                .await?,
            Some(0)
        );
    }
    Ok(())
}

#[laravel::test]
async fn an_account_ban_and_removal_cannot_leave_a_hidden_route_public(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let mut author = site.person("author").await?;
    let (id, _) = approved(&site, &author).await?;
    author.user.ban(None).await?;
    app.get(format!("/api/routes/{id}/author")).await.assert_status(404);
    assert_eq!(
        db::query!("SELECT id FROM public_contributed_routes WHERE route_id={id}::uuid")
            .scalar::<i64>()
            .await?,
        None
    );
    author.user.erase().await?;
    assert_eq!(
        db::query!("SELECT id FROM public_contributed_routes WHERE route_id={id}::uuid")
            .scalar::<i64>()
            .await?,
        None
    );
    Ok(())
}

#[laravel::test]
async fn closing_publication_keeps_the_library_private_and_working(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    laravel::feature::deactivate(app::features::contributed_routes_open).await?;
    assert_eq!(site.get(&owner, "/contributed-routes").await.json()["open"], false);
    site.post(&owner, "/contributed-routes", submission())
        .await
        .assert_status(403);
    let mut data = route();
    data["segments"] = json!([(0..10_000)
        .map(|i| (10.0, 60.0 + i as f64 * 0.00001, Some(32.0)))
        .collect::<Vec<_>>()]);
    let saved = site.post(&owner, "/route-plans", json!({"route":data})).await;
    saved.assert_ok();
    let id = saved.json()["id"].as_str().unwrap().to_owned();
    let list = site.get(&owner, "/route-plans").await;
    list.assert_ok();
    assert!(list.text().len() < 300);
    assert!(!list.text().contains("segments"));
    let full = site.get(&owner, &format!("/route-plans/{id}")).await;
    assert_eq!(full.json()["route"]["segments"][0].as_array().unwrap().len(), 10_000);
    println!(
        "10,000 points, list {} bytes, single plan {} bytes",
        list.text().len(),
        full.text().len()
    );
    Ok(())
}

#[laravel::test]
async fn community_words_are_cached_without_accounts_and_only_loaded_on_demand(app: Application) {
    for prefix in ["", "/nn", "/en", "/es"] {
        let response = app.get(format!("{prefix}/community-texts")).await;
        response
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_present("etag");
        let messages = response.json();
        let words = messages.as_object().unwrap();
        assert!(words.contains_key("community.editor.sent_note"));
        assert!(words.keys().all(|k| k.starts_with("community.")));
        assert!(
            !app.get(format!("{prefix}/gpx"))
                .await
                .text()
                .contains("community.editor.sent_note")
        );
    }
}

/// A copy keeps its licence and the route's identity, but it cannot outlive a deleted byline.
#[laravel::test]
async fn copies_lose_the_author_when_an_account_is_erased(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let author = site.person("original").await?;
    let user = site.person("visitor").await?;
    let (id, version) = approved(&site, &author).await?;
    let plan = site
        .post(&user, "/route-plans", json!({"copy_id":id,"copy_revision":version}))
        .await
        .json();
    let path = format!("/route-plans/{}", plan["id"].as_str().unwrap());
    assert_eq!(plan["route"]["credit"]["author"], author.username());
    let mut send = submission();
    send["route"] = plan["route"].clone();
    send["plan_id"] = plan["id"].clone();
    send["plan_revision"] = json!(1);
    send["changes"] = json!("New viewpoint");
    let sent = site.post(&user, "/contributed-routes", send).await;
    sent.assert_ok();
    let submission_path = format!("/contributed-routes/{}", sent.json()["id"].as_str().unwrap());
    for url in [&path, &submission_path] {
        assert_eq!(
            site.get(&user, url).await.json()["route"]["credit"]["author"],
            author.username()
        );
    }
    // The public preview and a second generation of copies use the same source references.
    let copy_id = sent.json()["id"].as_str().unwrap().to_owned();
    db::query!("UPDATE contributed_route_versions SET status='accepted' WHERE route_id={copy_id}::uuid")
        .statement()
        .await?;
    let second_version = db::query!(
        "UPDATE contributed_routes SET published_version=latest_version WHERE id={copy_id}::uuid RETURNING published_version"
    ).scalar::<i64>().await?.unwrap().to_string();
    let second = site
        .post(
            &user,
            "/route-plans",
            json!({"copy_id":copy_id, "copy_revision":second_version}),
        )
        .await
        .json();
    let second_path = format!("/route-plans/{}", second["id"].as_str().unwrap());
    assert_eq!(second["route"]["credit"]["original"]["author"], author.username());
    let stored = db::query!("SELECT route->'credit' FROM route_plans WHERE route->'credit'->>'id'={copy_id}")
        .scalar::<Value>()
        .await?
        .unwrap();
    assert!(stored.get("author").is_none());
    assert!(stored["original"].get("author").is_none());
    let public = format!("/api/routes/{copy_id}");
    assert_eq!(
        app.get(&public).await.json()["community"]["credit"]["author"],
        author.username()
    );
    let edit = format!("{submission_path}/edit");
    assert_eq!(
        site.get(&user, &edit).await.json()["route"]["credit"]["author"],
        author.username()
    );
    author.user.erase().await?;
    let edit_credit = site.get(&user, &edit).await.json()["route"]["credit"].clone();
    assert_eq!(edit_credit["id"], id);
    assert!(edit_credit["author"].is_null());
    let nested = site.get(&user, &second_path).await.json()["route"]["credit"].clone();
    assert_eq!(nested["author"], user.username());
    assert_eq!(nested["original"]["id"], id);
    assert!(nested["original"]["author"].is_null());
    let preview = app.get(&public).await.json();
    assert_eq!(preview["community"]["credit"]["id"], id);
    assert!(preview["community"]["credit"]["author"].is_null());
    for url in [&path, &submission_path] {
        let credit = site.get(&user, url).await.json()["route"]["credit"].clone();
        assert_eq!(credit["id"], id);
        assert_eq!(credit["licence"], plan["route"]["credit"]["licence"]);
        assert!(credit["author"].is_null());
    }
    Ok(())
}
