//! Synthetic walks only. Exercise both guards and keep submitted snapshots distinct from live trips.
#[path = "community/ascent.rs"]
mod ascent;
#[path = "community/author_edits.rs"]
mod author_edits;
#[path = "community/author_friend.rs"]
mod author_friend;
#[path = "community/pages.rs"]
mod pages;
#[path = "community/photo_submission.rs"]
mod photo_submission;
#[path = "community/photos.rs"]
mod photos;
mod support;

use app::support::Locale;
use laravel::db;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use support::accounts::{administrator, door};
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

/// Distinct suggestions count towards the daily limit even when the geometry is the same.
fn numbered(n: u8) -> Value {
    let mut input = submission();
    input["route"]["title"] = json!(format!("Granlia {n}"));
    input
}

#[laravel::test]
async fn the_daily_submission_limit_tells_the_owner_when_the_oldest_version_expires(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?;
    let inbox = "/contributed-routes";
    let first = site.post(&owner, inbox, numbered(1)).await;
    first.assert_ok();
    let id = first.json()["id"].as_str().unwrap().to_owned();
    db::query!("UPDATE contributed_route_versions SET created_at=now()-interval '23 hours' WHERE route_id={id}::uuid")
        .update()
        .await?;
    for n in 2..=9 {
        site.post(&owner, inbox, numbered(n)).await.assert_ok();
    }
    let tenth = site.post(&owner, inbox, numbered(10)).await;
    tenth.assert_ok();
    // The answer to the last one of the day can be lost like any other.
    let again = site.post(&owner, inbox, numbered(10)).await;
    again.assert_ok();
    assert_eq!(again.json(), tenth.json());
    let refused = site.post(&owner, inbox, numbered(11)).await;
    refused.assert_status(429);
    assert_private(&refused, "daily quota");
    assert_eq!(refused.json(), json!({ "message": "account.error.throttled" }));
    let wait = refused.header("retry-after").unwrap().parse::<u32>().unwrap();
    assert!((3590..=3600).contains(&wait), "{wait}");

    db::query!("UPDATE contributed_route_versions SET created_at=now()-interval '24 hours' WHERE route_id={id}::uuid")
        .update()
        .await?;
    site.post(&owner, inbox, numbered(11)).await.assert_ok();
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
    for n in 1..=9 {
        site.post(&editor, inbox, numbered(n)).await.assert_ok();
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
    for n in 1..=9 {
        site.post(&owner, inbox, numbered(n)).await.assert_ok();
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
        site.put(&owner, &path, rename).await.assert_ok();
        site.put(&owner, &path, json!({"title":"Valleys","revision":1}))
            .await
            .assert_status(412);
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

/// Another device can delete the plan that is open here. What came with the request is still saved, or suggested.
#[laravel::test]
async fn the_open_route_outlives_a_plan_that_was_deleted_elsewhere(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("owner").await?;
        let other = site.person("other").await?;
        let plans = "/route-plans";
        let opened = site.post(&owner, plans, json!({"route":route()})).await.json();
        let path = format!("{plans}/{}", opened["id"].as_str().unwrap());
        site.send(Some(&owner), Method::Delete, &path, Some(json!({"revision":1})))
            .await
            .assert_status(204);
        let mut work = route();
        work["title"] = json!("Granlia by the lake");
        // The page is told that the plan is gone, so that it can offer to save the work as another.
        site.put(&owner, &path, json!({"revision":1,"route":work}))
            .await
            .assert_status(404);
        let save_as = json!({"plan_id":opened["id"],"plan_revision":1,"route":work});
        let saved = site.post(&owner, plans, save_as).await;
        saved.assert_ok();
        assert_ne!(saved.json()["id"], opened["id"]);
        assert_eq!(saved.json()["revision"], 1);
        assert_eq!(saved.json()["route"], work);
        // Without a route there is nothing to save.
        for body in [
            json!({"plan_id":opened["id"],"revision":1,"title":"Copy"}),
            json!({"plan_id":opened["id"],"plan_revision":1}),
        ] {
            site.post(&owner, plans, body).await.assert_status(404);
        }
        let mut suggestion = submission();
        suggestion["plan_id"] = opened["id"].clone();
        suggestion["plan_revision"] = json!(1);
        site.post(&owner, "/contributed-routes", suggestion.clone())
            .await
            .assert_ok();
        // A plan can hold a walk as well. Only a copy needs the plan it came from.
        suggestion["route"]["source"] = json!("walk");
        suggestion["route"]["title"] = json!("Granlia on foot");
        site.post(&owner, "/contributed-routes", suggestion).await.assert_ok();

        // Another account's plan is missing in just the same way, and gives nothing away.
        let mut private = route();
        private["description"] = json!("Key under the mat");
        let theirs = site.post(&other, plans, json!({"route":private})).await.json();
        work["title"] = json!("Granlia by the mill");
        let mine = site
            .post(
                &owner,
                plans,
                json!({"plan_id":theirs["id"],"plan_revision":1,"route":work}),
            )
            .await;
        mine.assert_ok();
        assert_eq!(mine.json()["route"], work);
        let list = site.get(&other, plans).await.json();
        assert_eq!(list["plans"].as_array().unwrap().len(), 1);
    }
    Ok(())
}

/// Saved as a route of their own it would lose the author and the licence. The GPX file of the page keeps both.
#[laravel::test]
async fn a_credited_copy_cannot_be_saved_without_the_plan_that_knew_its_source(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let author = site.person("author").await?;
    let user = site.person("visitor").await?;
    let (id, version) = approved(&site, &author).await?;
    let plan = site
        .post(&user, "/route-plans", json!({"copy_id":id,"copy_revision":version}))
        .await
        .json();
    let path = format!("/route-plans/{}", plan["id"].as_str().unwrap());
    site.send(Some(&user), Method::Delete, &path, Some(json!({"revision":1})))
        .await
        .assert_status(204);
    let mut work = plan["route"].clone();
    let save_as = json!({"plan_id":plan["id"],"plan_revision":1,"route":work});
    site.post(&user, "/route-plans", save_as).await.assert_status(404);
    let mut suggestion = submission();
    suggestion["route"] = work.clone();
    suggestion["plan_id"] = plan["id"].clone();
    suggestion["plan_revision"] = json!(1);
    suggestion["changes"] = json!("Added a viewpoint");
    site.post(&user, "/contributed-routes", suggestion)
        .await
        .assert_status(404);
    // A credit is never taken from the request.
    let refused = site.post(&user, "/route-plans", json!({"route":work})).await;
    refused.assert_status(422);
    assert_eq!(refused.json()["errors"], json!({"route":["api.error.invalid"]}));
    work["source"] = json!("gpx");
    let own = site.post(&user, "/route-plans", json!({"route":work})).await;
    own.assert_ok();
    assert!(own.json()["route"].get("credit").is_none());
    Ok(())
}

/// The form tells the walker what to correct from the key. A long note must not send anybody off to trim the line.
#[laravel::test]
async fn a_refused_route_names_the_part_to_correct(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let place = |name: &str, note: &str| json!({"kind":"other","name":name,"note":note,"lon":10.001,"lat":60.002});
    // The longest that fits, counted in letters and not in bytes, with the line breaks a note may have.
    let longest = place(&"ø".repeat(120), &"å\n".repeat(250));
    for (key, field, value) in [
        ("title", "title", json!("Coast\nwalk")),
        ("title", "title", json!("ø".repeat(121))),
        ("title", "title", json!(" ")),
        ("description", "description", json!("ø".repeat(4001))),
        ("places", "places", json!([longest, place("Cairn", &"å".repeat(501))])),
        ("places", "places", json!([place(&"ø".repeat(121), "")])),
        ("places", "places", json!([place("By the\nquay", "")])),
        ("places", "places", json!(vec![place("Cairn", ""); 51])),
        (
            "route",
            "segments",
            json!([[[10.0, 60.0, 20_000.0], [10.01, 60.01, null]]]),
        ),
    ] {
        let mut plan = json!({"route":route()});
        let mut proposal = submission();
        plan["route"][field] = value.clone();
        proposal["route"][field] = value;
        for (path, body) in [("/route-plans", plan), ("/contributed-routes", proposal)] {
            let refused = site.post(&owner, path, body).await;
            refused.assert_status(422);
            assert_eq!(
                refused.json()["errors"],
                json!({ key: ["api.error.invalid"] }),
                "{path} {field}"
            );
        }
    }
    let mut fits = submission();
    fits["route"]["places"] = json!([longest]);
    site.post(&owner, "/contributed-routes", fits).await.assert_ok();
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
    // A 10,000-point submission measured 1,299 bytes in the list, plus about 0.5% for variations. 17 of them are the empty
    // list of suggestions for other people's routes.
    assert!(list.bytes().len() <= 1305, "{} bytes", list.bytes().len());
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

/// Approve what `sent` suggested, as an administrator does from the queue. Answers the version that is published then.
async fn approve_suggestion(app: &Application, sent: &TestResponse) -> laravel::Result<i64> {
    let sent = sent.json();
    let session = door(app, &administrator(&format!("reviewer{}", sent["suggestion"])).await?).await;
    app.post("/admin/reviews/routes")
        .with_cookies_from(&session)
        .json(json!({"ids":[sent["suggestion"]], "action":"approve_selected"}))
        .await
        .assert_ok();
    let route = sent["id"].as_str().unwrap();
    Ok(
        db::query!("SELECT published_version FROM contributed_routes WHERE id={route}::uuid")
            .scalar::<i64>()
            .await?
            .unwrap(),
    )
}

/// A walker's own route in the finder and in a favourite. The database assigns the version and the UUID.
#[laravel::test]
async fn a_walkers_route_in_the_shared_api_answers(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let author = site.person("author").await?;
    let (id, version) = approved(&site, &author).await?;
    let map = app.get("/api/routes/walkers").await;
    map.assert_ok().assert_header_missing("set-cookie");
    assert_private(&map, "public walker paths");
    let mut map = map.json();
    let search = app
        .post("/api/routes/search")
        .json(json!({"source":"all", "box":[9.95,59.95,10.05,60.05]}))
        .await;
    search.assert_ok();
    let preview = app.get(format!("/api/routes/{id}?revision={version}")).await;
    preview.assert_ok();
    let mut search = search.json();
    let mut preview = preview.json();
    let example = json!("20000000-0000-4000-8000-000000000002");
    assert_eq!(map["routes"][0]["id"], id);
    assert_eq!(map["routes"][0]["community_revision"], version);
    map["routes"][0]["id"] = example.clone();
    map["routes"][0]["community_revision"] = json!("17");
    assert_eq!(preview["id"], id);
    assert_eq!(preview["revision"], version);
    preview["id"] = example.clone();
    preview["revision"] = json!("17");
    let code = |id: &str| app::support::map_link::code(laravel::str::Uuid::parse_str(id).unwrap());
    assert_eq!(preview["community"]["page"], format!("/ruter/granlia-{}", code(&id)));
    preview["community"]["page"] = json!(format!("/ruter/granlia-{}", code(example.as_str().unwrap())));
    for row in [&mut search["results"][0], &mut preview["result"]] {
        assert_eq!(row["id"], id);
        assert_eq!(row["route_id"], id);
        assert_eq!(row["community_revision"], version);
        row["id"] = example.clone();
        row["route_id"] = example.clone();
        row["community_revision"] = json!("17");
    }
    support::answers::check("walker-map", map);
    support::answers::check("walker-search", search);
    support::answers::check("walker-preview", preview);
    Ok(())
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
    // Each state needs its own submission. Repeating the published one would withdraw it instead.
    let (withdrawn, _) = approve_draft(&site, &owner, numbered(2)).await?;
    site.post(
        &owner,
        &format!("/contributed-routes/{withdrawn}/withdraw"),
        json!({"revision":1}),
    )
    .await
    .assert_ok();
    let pending = site.post(&owner, "/contributed-routes", numbered(3)).await.json();
    for hidden in [&unnamed[..], &withdrawn, pending["id"].as_str().unwrap(), "bad-id"] {
        app.get(format!("/api/routes/{hidden}/author")).await.assert_status(404);
        app.get(format!("/ruter/{hidden}/forfatter")).await.assert_status(404);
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
    app.get(format!("/ruter/{id}/forfatter")).await.assert_status(404);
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
    let page = app.get(format!("/ruter/{id}/forfatter{query}")).await;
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
    let sent = site
        .post(&editor, &format!("/contributed-routes/{id}/revisions"), edit)
        .await;
    sent.assert_ok();
    approve_suggestion(&app, &sent).await?;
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
    edit["route"]["title"] = json!("Another name");
    edit["revision"] = json!(2);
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
    site.post(&author, &format!("{path}/withdraw"), json!({"revision":1}))
        .await
        .assert_ok();
    site.post(&user, "/route-plans", copy).await.assert_status(404);
    // The cut that waited is the author's draft now.
    let draft = site.get(&author, &path).await.json();
    assert_eq!(draft["status"], "withdrawn");
    assert_eq!(draft["revision"], 2);
    assert_eq!(draft["route"]["title"], "New name");
    assert_eq!(draft["route"]["segments"][0].as_array().unwrap().len(), 2);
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

/// The same for a route: two of them would wait in the queue, and both could end up on the map.
#[laravel::test]
async fn a_suggestion_sent_again_is_the_same_one(app: Application) -> laravel::Result<()> {
    let inbox = "/contributed-routes";
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let person = site.person("walker").await?;
        let other = site.person("other").await?;
        let first = site.post(&person, inbox, submission()).await;
        first.assert_ok();
        let mut again = submission();
        again["route"]["title"] = json!(" Granlia\n");
        let second = site.post(&person, inbox, again).await;
        second.assert_ok();
        assert_private(&second, "suggestion");
        assert_eq!(second.json(), first.json());
        assert_eq!(second.json()["revision"], 1);
        assert_eq!(
            site.get(&person, inbox).await.json()["routes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        // Another walker's is their own, and so is every route that differs in anything the walker filled in.
        let theirs = site.post(&other, inbox, submission()).await;
        theirs.assert_ok();
        assert_ne!(theirs.json()["id"], first.json()["id"]);
        let mut higher = route();
        higher["segments"][0][1][2] = json!(23.6);
        let mut noted = route();
        noted["places"][0]["note"] = json!("Far from the bridge");
        let mut ids = vec![first.json()["id"].clone()];
        for (field, value) in [
            ("route", higher),
            ("route", noted),
            ("access", json!("Train")),
            ("show_author", json!(false)),
            ("months", json!([5])),
        ] {
            let mut differs = submission();
            differs[field] = value;
            let sent = site.post(&person, inbox, differs).await;
            sent.assert_ok();
            let id = sent.json()["id"].clone();
            assert!(!ids.contains(&id), "{field}");
            ids.push(id);
        }
    }
    Ok(())
}

/// What the owner or a moderator has done with the first one decides whether the same route is news.
#[laravel::test]
async fn a_route_that_was_taken_back_or_refused_can_be_suggested_again(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let inbox = "/contributed-routes";
    for (name, same) in [
        ("accepted", true),
        ("withdrawn", false),
        ("deleted", false),
        ("removed", false),
        ("rejected", false),
    ] {
        let person = site.person(name).await?;
        let first = site.post(&person, inbox, submission()).await.json();
        let id = first["id"].as_str().unwrap().to_owned();
        let path = format!("{inbox}/{id}");
        match name {
            "withdrawn" => {
                let done = site
                    .post(&person, &format!("{path}/withdraw"), json!({"revision":1}))
                    .await;
                done.assert_ok();
            }
            "deleted" => {
                let done = site
                    .send(Some(&person), Method::Delete, &path, Some(json!({"revision":1})))
                    .await;
                done.assert_ok();
            }
            "removed" => {
                db::query!("UPDATE contributed_routes SET removed=true WHERE id={id}::uuid")
                    .statement()
                    .await?;
            }
            status => {
                db::query!("UPDATE contributed_route_versions SET status={status} WHERE route_id={id}::uuid")
                    .statement()
                    .await?;
            }
        }
        let again = site.post(&person, inbox, submission()).await;
        again.assert_ok();
        assert_eq!(again.json()["id"] == first["id"], same, "{name}");
        if !same {
            let path = format!("{inbox}/{}", again.json()["id"].as_str().unwrap());
            assert_eq!(site.get(&person, &path).await.json()["status"], "pending", "{name}");
        }
    }
    Ok(())
}

#[laravel::test]
async fn a_new_version_sent_again_is_the_same_one_until_a_later_one(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let author = site.person("author").await?;
    let other = site.person("other").await?;
    let (id, _) = approved(&site, &author).await?;
    let path = format!("/contributed-routes/{id}");
    let mut edit = submission();
    edit["revision"] = json!(1);
    edit["from_index"] = json!(1);
    edit["to_index"] = json!(2);
    edit["route"]["segments"][0].as_array_mut().unwrap().remove(0);
    let first = site.put(&author, &path, edit.clone()).await;
    first.assert_ok();
    // The server keeps the source of the first version, so what the request calls it makes no difference.
    let mut again = edit.clone();
    again["route"]["source"] = json!("gpx");
    for repeat in [edit.clone(), again] {
        let second = site.put(&author, &path, repeat).await;
        second.assert_ok();
        assert_eq!(second.json(), first.json());
        assert_eq!(second.json()["revision"], 1);
    }
    let suggestions = async || {
        db::query!("SELECT count(*) FROM route_suggestions WHERE route_id={id}::uuid")
            .scalar::<i64>()
            .await
    };
    assert_eq!(suggestions().await?, Some(1));
    site.put(&other, &path, edit.clone()).await.assert_status(404);
    // Anything else that starts from the published version waits beside it, and the first is still the same one.
    let mut differs = edit.clone();
    differs["access"] = json!("Train");
    let another = site.put(&author, &path, differs.clone()).await;
    another.assert_ok();
    assert_ne!(another.json(), first.json());
    assert_eq!(site.put(&author, &path, edit).await.json(), first.json());
    assert_eq!(suggestions().await?, Some(2));
    // A withdrawal is not undone by the request that came before it.
    site.post(&author, &format!("{path}/withdraw"), json!({"revision":1}))
        .await
        .assert_ok();
    site.put(&author, &path, differs).await.assert_status(412);
    assert_eq!(site.get(&author, &path).await.json()["status"], "withdrawn");
    Ok(())
}

/// The first request has been received, whatever became of the walk or the plan before the walker pressed Send again.
#[laravel::test]
async fn a_suggestion_sent_again_does_not_look_at_what_it_was_made_from(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let author = site.person("author").await?;
    let owner = site.person("owner").await?;
    let inbox = "/contributed-routes";
    let uuid = site.ended_walk(&owner, 10).await;
    let walk = site
        .get(&owner, &format!("/trips/{uuid}/corrections?editor=1"))
        .await
        .json();
    let mut input = submission();
    input["trip_id"] = json!(uuid);
    input["trip_revision"] = walk["revision"].clone();
    input["from_index"] = json!(2);
    input["to_index"] = json!(7);
    input["route"]["source"] = json!("walk");
    input["route"]["segments"] = json!([(2..=7).map(|i| json!([10.0, lat_of(i), ele_of(i)])).collect::<Vec<_>>()]);
    input["route"]["places"] = json!([]);
    let first = site.post(&owner, inbox, input.clone()).await;
    first.assert_ok();
    site.patch(&owner, &format!("/trips/{uuid}"), json!({"name":"Over the bog"}))
        .await
        .assert_ok();
    let again = site.post(&owner, inbox, input.clone()).await;
    again.assert_ok();
    assert_eq!(again.json(), first.json());
    input["access"] = json!("Train");
    site.post(&owner, inbox, input).await.assert_status(412);

    // Two published routes on the same line stay apart by their credit.
    let (one, version) = approved(&site, &author).await?;
    let copied = json!({"copy_id":one,"copy_revision":version});
    let plan = site.post(&owner, "/route-plans", copied).await.json();
    let mut input = submission();
    input["route"] = plan["route"].clone();
    input["changes"] = json!("Added a viewpoint");
    input["plan_id"] = plan["id"].clone();
    input["plan_revision"] = json!(1);
    let first = site.post(&owner, inbox, input.clone()).await;
    first.assert_ok();
    let path = format!("/route-plans/{}", plan["id"].as_str().unwrap());
    site.put(&owner, &path, json!({"revision":1,"title":"My Granlia"}))
        .await
        .assert_ok();
    let again = site.post(&owner, inbox, input.clone()).await;
    again.assert_ok();
    assert_eq!(again.json(), first.json());
    let plan_id = plan["id"].as_str().unwrap().to_owned();
    db::query!(
        "UPDATE route_plans SET route=jsonb_set(route,'{{credit,title}}','\"Another path\"') WHERE id={plan_id}::uuid"
    )
    .statement()
    .await?;
    input["plan_revision"] = json!(2);
    let another = site.post(&owner, inbox, input).await;
    another.assert_ok();
    assert_ne!(another.json()["id"], first.json()["id"]);
    Ok(())
}

/// The private library has the same weak network. A plan nobody has changed since is the one that was asked for.
#[laravel::test]
async fn a_plan_saved_again_is_the_same_one_until_it_changes(app: Application) -> laravel::Result<()> {
    let plans = "/route-plans";
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("owner").await?;
        let other = site.person("other").await?;
        let input = json!({"route":route()});
        let first = site.post(&owner, plans, input.clone()).await;
        first.assert_ok();
        let second = site.post(&owner, plans, input.clone()).await;
        second.assert_ok();
        assert_private(&second, "plan");
        assert_eq!(second.json(), first.json());
        let id = first.json()["id"].clone();
        assert_ne!(site.post(&other, plans, input.clone()).await.json()["id"], id);
        let mut higher = route();
        higher["segments"][0][1][2] = json!(23.6);
        let differs = site.post(&owner, plans, json!({"route":higher})).await;
        differs.assert_ok();
        assert_ne!(differs.json()["id"], id);

        // A copy of a plan is another plan, also under the same name. Asked for again it is that copy.
        for copy in [
            json!({"plan_id":id,"revision":1,"title":"Granlia"}),
            json!({"plan_id":id,"plan_revision":1,"route":route()}),
        ] {
            let made = site.post(&owner, plans, copy.clone()).await;
            made.assert_ok();
            assert_ne!(made.json()["id"], id);
            assert_eq!(site.post(&owner, plans, copy).await.json(), made.json());
        }

        // A save, and a new name, are taken once each. What another device saved in between is not written over.
        let path = format!("{plans}/{}", id.as_str().unwrap());
        let mut work = route();
        work["description"] = json!("Round the lake");
        for (revision, change) in [
            (1, json!({"revision":1,"route":work})),
            (2, json!({"revision":2,"title":"Hills"})),
        ] {
            let saved = site.put(&owner, &path, change.clone()).await;
            saved.assert_ok();
            assert_eq!(saved.json()["revision"], revision + 1);
            let again = site.put(&owner, &path, change.clone()).await;
            again.assert_ok();
            assert_eq!(again.json(), saved.json());
            site.put(&other, &path, change).await.assert_status(404);
        }
        for stale in [
            json!({"revision":1,"route":work}),
            json!({"revision":2,"title":"Valleys"}),
            json!({"revision":4,"title":"Hills"}),
        ] {
            site.put(&owner, &path, stale).await.assert_status(412);
        }
        let kept = site.get(&owner, &path).await.json();
        assert_eq!(kept["revision"], 3);
        assert_eq!(kept["route"]["title"], "Hills");
        assert_eq!(kept["route"]["description"], "Round the lake");
    }
    Ok(())
}

/// The plan as it was first saved can be asked for again once it has been changed or deleted.
#[laravel::test]
async fn a_changed_or_deleted_plan_does_not_answer_for_a_new_one(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let author = site.person("author").await?;
    let owner = site.person("owner").await?;
    let plans = "/route-plans";
    let (id, version) = approved(&site, &author).await?;
    let copy = json!({"copy_id":id,"copy_revision":version});
    let mut seen = vec![];
    for _ in 0..2 {
        let made = site.post(&owner, plans, copy.clone()).await;
        made.assert_ok();
        assert_eq!(made.json()["route"]["credit"]["id"], id);
        assert_eq!(site.post(&owner, plans, copy.clone()).await.json(), made.json());
        assert!(!seen.contains(&made.json()["id"]));
        let path = format!("{plans}/{}", made.json()["id"].as_str().unwrap());
        if seen.is_empty() {
            site.put(&owner, &path, json!({"revision":1,"title":"My Granlia"}))
                .await
                .assert_ok();
        } else {
            site.send(Some(&owner), Method::Delete, &path, Some(json!({"revision":1})))
                .await
                .assert_status(204);
        }
        seen.push(made.json()["id"].clone());
    }
    let third = site.post(&owner, plans, copy).await;
    third.assert_ok();
    assert!(!seen.contains(&third.json()["id"]));
    Ok(())
}

#[laravel::test]
async fn the_last_plan_that_fits_can_be_saved_again(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let who = owner.id();
    db::query!(
        "INSERT INTO route_plans(id, owner_id, title, route, distance_m)
         SELECT gen_random_uuid(), {who}::bigint, 'Filler', '{{}}', 1 FROM generate_series(1, 499)"
    )
    .statement()
    .await?;
    let input = json!({"route":route()});
    let last = site.post(&owner, "/route-plans", input.clone()).await;
    last.assert_ok();
    let again = site.post(&owner, "/route-plans", input).await;
    again.assert_ok();
    assert_eq!(again.json(), last.json());
    let mut one_more = route();
    one_more["title"] = json!("One more");
    site.post(&owner, "/route-plans", json!({"route":one_more}))
        .await
        .assert_status(422);
    Ok(())
}

/// Every new route is looked for among the owner's first. Nobody else's may be read for it, however many there are.
#[laravel::test]
async fn the_search_for_a_repeat_reads_only_the_owners_routes(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let crowd = site.person("crowd").await?;
    site.post(&owner, "/route-plans", json!({"route":route()}))
        .await
        .assert_ok();
    let sent = site.post(&owner, "/contributed-routes", submission()).await;
    sent.assert_ok();
    let id = sent.json()["id"].as_str().unwrap().to_owned();
    let (mine, theirs) = (owner.id(), crowd.id());
    db::query!(
        "INSERT INTO route_plans(id, owner_id, title, route, distance_m)
         SELECT gen_random_uuid(), {theirs}::bigint, title, route, distance_m FROM route_plans, generate_series(1, 5000)"
    )
    .statement()
    .await?;
    db::query!(
        "WITH extra AS (
            INSERT INTO contributed_routes(id, owner_id)
            SELECT gen_random_uuid(), {theirs}::bigint FROM generate_series(1, 5000) RETURNING id)
         INSERT INTO contributed_route_versions
             (route_id, revision, snapshot, title, folded, activity, geom, preview, follow_line, locale, terms)
         SELECT e.id, 1, v.snapshot, v.title, v.folded, v.activity, v.geom, v.preview, v.follow_line, v.locale, v.terms
           FROM extra e JOIN contributed_route_versions v ON v.route_id = {id}::uuid"
    )
    .statement()
    .await?;
    db::query!(
        "UPDATE contributed_routes r SET latest_version = v.id
           FROM contributed_route_versions v WHERE r.id = v.route_id AND r.latest_version IS NULL"
    )
    .statement()
    .await?;
    db::query!("ANALYZE route_plans").statement().await?;
    db::query!("ANALYZE contributed_routes").statement().await?;
    db::query!("ANALYZE contributed_route_versions").statement().await?;
    // The conditions of `route_plans::write` and `Submission::repeated` that all these copies meet, but for the owner.
    let line = route();
    let plans = db::query!(
        "EXPLAIN (ANALYZE, COSTS OFF) SELECT id FROM route_plans
          WHERE owner_id = {mine} AND revision = 1 AND title = 'Granlia' AND route = {line}::jsonb LIMIT 1"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    let suggestions = db::query!(
        "EXPLAIN (ANALYZE, COSTS OFF) SELECT r.id
           FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
          WHERE r.owner_id = {mine} AND NOT r.withdrawn AND NOT r.removed AND r.deleted_at IS NULL
            AND v.status <> 'rejected' AND v.title = 'Granlia' AND v.revision - 1 = 0 LIMIT 1"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    assert!(plans.contains("route_plans_owner"), "{plans}");
    assert!(suggestions.contains("contributions_owner"), "{suggestions}");
    for plan in [plans, suggestions] {
        assert!(!plan.contains("Seq Scan"), "{plan}");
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
            Some(json!({"password":test_password(),"remove_routes":remove})),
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
            !app.get(format!("{prefix}/rediger-kart"))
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
    let page = app.get(&public).await.json()["community"]["page"]
        .as_str()
        .unwrap()
        .to_owned();
    let byline = author.username().to_owned();
    app.get(&page).await.assert_ok().assert_see_html(&byline);
    let edit = format!("{submission_path}/edit");
    assert_eq!(
        site.get(&user, &edit).await.json()["route"]["credit"]["author"],
        author.username()
    );
    author.user.erase().await?;
    app.get(&page).await.assert_ok().assert_dont_see_html(&byline);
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

/// An empty combined search can only rule out named routes if it read the national catalogue.
#[laravel::test]
async fn a_closed_catalogue_still_offers_matching_walkers_but_cannot_confirm_an_empty_search(
    app: Application,
) -> laravel::Result<()> {
    let search = async |source: &str| {
        app.post("/api/routes/search")
            .json(json!({"box":[9.95,59.95,10.05,60.05], "source":source}))
            .await
    };
    let combined = search("all").await;
    combined.assert_status(503);
    assert_eq!(combined.json(), json!({"message":"api.error.catalogue_unavailable"}));
    let empty = search("walkers").await;
    empty.assert_ok();
    assert_eq!(empty.json()["results"], json!([]));

    let site = Site::on(&app, Mount::Api);
    let author = site.person("walker").await?;
    let (id, revision) = approved(&site, &author).await?;
    let found = search("all").await;
    found.assert_ok();
    assert_eq!(found.json()["results"][0]["id"], id);
    assert_eq!(found.json()["results"][0]["community_revision"], revision);
    assert_eq!(found.json()["revision"], "0");
    search("catalogue").await.assert_status(503);
    Ok(())
}

/// A missing answer must not leave the owner stuck on Delete. No response reveals another owner's row.
#[laravel::test]
async fn repeating_a_delete_after_a_lost_answer_does_not_disclose_or_change_another_owners_route(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("owner").await?;
        let other = site.person("other").await?;
        for (resource, input, success) in [
            ("route-plans", json!({"route":route()}), 204),
            ("contributed-routes", submission(), 200),
        ] {
            let created = site.post(&owner, &format!("/{resource}"), input).await;
            created.assert_ok();
            let path = format!("/{resource}/{}", created.json()["id"].as_str().unwrap());
            let delete = async |person: &Person, revision: i64| {
                site.send(Some(person), Method::Delete, &path, Some(json!({"revision":revision})))
                    .await
            };
            site.send(None, Method::Delete, &path, Some(json!({"revision":1})))
                .await
                .assert_status(401);
            delete(&owner, 2).await.assert_status(412);
            let foreign = delete(&other, 1).await;
            site.get(&owner, &path).await.assert_ok();
            let first = delete(&owner, 1).await;
            first.assert_status(success);
            let again = delete(&owner, 1).await;
            again.assert_status(success);
            assert_eq!(again.text(), first.text());
            foreign.assert_status(success);
            assert_eq!(foreign.text(), again.text());
            site.send(Some(&owner), Method::Delete, &path, Some(json!({})))
                .await
                .assert_status(422);
            site.send(
                Some(&owner),
                Method::Delete,
                &format!("/{resource}/bad-id"),
                Some(json!({"revision":1})),
            )
            .await
            .assert_status(404);
            site.get(&owner, &path).await.assert_status(404);
            if resource == "contributed-routes" {
                site.post(&owner, &format!("{path}/withdraw"), json!({"revision":1}))
                    .await
                    .assert_status(404);
            }
        }
    }
    Ok(())
}
