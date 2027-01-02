//! The climb of a walker's route: one calculation for the sender's dialog and the server, the numbers of a recording
//! kept while it goes the same way, and `routes:recalculate-heights` for the versions that were stored before.

use super::*;

const COMMAND: &str = "routes:recalculate-heights";

/// The line both sides measure, and what they must both say of it.
fn case() -> Value {
    serde_json::from_str(include_str!("../fixtures/route-ascent.json")).unwrap()
}

fn heights() -> Vec<f64> {
    serde_json::from_value(case()["heights"].clone()).unwrap()
}

fn expected(kind: &str, finish: &str) -> f64 {
    case()["ascent_m"][kind][finish].as_f64().unwrap()
}

fn segments() -> Value {
    json!([heights()
        .iter()
        .enumerate()
        .map(|(i, height)| json!([10.0, lat_of(i), height]))
        .collect::<Vec<_>>()])
}

/// A route that was drawn, or opened from a file: its points have no times.
fn drawn(source: &str, finish: &str) -> Value {
    let mut input = submission();
    input["route"]["source"] = json!(source);
    input["route"]["segments"] = segments();
    input["route"]["places"] = json!([]);
    input["finish"] = json!(finish);
    input["month"] = Value::Null;
    input
}

/// An ended trip over the line, and the submission of the whole of it.
async fn recorded(site: &Site<'_>, owner: &Person, finish: &str) -> laravel::Result<Value> {
    let count = heights().len();
    let mut points = walk(0, count);
    for (point, height) in points.iter_mut().zip(heights()) {
        point["ele"] = json!(height);
    }
    let uuid = laravel::str::uuid().to_string();
    let path = format!("/trips/{uuid}");
    site.put(owner, &path, json!({"started_at_ms":T0}))
        .await
        .assert_status(201);
    site.post(owner, &format!("{path}/points"), json!({"points":points}))
        .await
        .assert_ok();
    site.patch(owner, &path, json!({"ended_at_ms":T0+3_600_000}))
        .await
        .assert_ok();
    let read = site.get(owner, &format!("{path}/corrections?editor=1")).await.json();
    let mut input = drawn("walk", finish);
    // Under the drawing's name it would be taken for the drawing, sent again.
    input["route"]["title"] = json!("Walked");
    input["trip_id"] = json!(uuid);
    input["trip_revision"] = read["revision"].clone();
    input["from_index"] = json!(0);
    input["to_index"] = json!(count - 1);
    Ok(input)
}

/// The stored numbers of the newest version: `(distance_m, ascent_m)`.
async fn numbers(id: &str) -> laravel::Result<(f64, f64)> {
    let snapshot = db::query!(
        "SELECT snapshot FROM contributed_route_versions WHERE route_id = {id}::uuid ORDER BY revision DESC LIMIT 1"
    )
    .scalar::<Value>()
    .await?
    .expect("the route has a version");
    Ok((
        snapshot["distance_m"].as_f64().unwrap(),
        snapshot["ascent_m"].as_f64().unwrap(),
    ))
}

async fn ascent_of(id: &str) -> laravel::Result<f64> {
    Ok(numbers(id).await?.1)
}

#[track_caller]
fn same(actual: f64, wanted: f64, what: &str) {
    assert!((actual - wanted).abs() < 1e-9, "{what}: {actual} and not {wanted}");
}

async fn send(site: &Site<'_>, owner: &Person, input: Value) -> String {
    let sent = site.post(owner, "/contributed-routes", input).await;
    sent.assert_ok();
    sent.json()["id"].as_str().unwrap().to_owned()
}

#[laravel::test]
async fn the_server_stores_the_climb_the_senders_dialog_shows(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    for finish in ["one_way", "return_same_way"] {
        let id = send(&site, &owner, drawn("drawing", finish)).await;
        same(ascent_of(&id).await?, expected("drawn", finish), "drawn");
        let input = recorded(&site, &owner, finish).await?;
        let id = send(&site, &owner, input).await;
        same(ascent_of(&id).await?, expected("recorded", finish), "recorded");
    }
    Ok(())
}

/// A suggestion for the published route, as the editor sends one: everything as it is, until the caller changes it.
fn amendment(finish: &str) -> Value {
    let mut input = drawn("walk", finish);
    input["route"]["title"] = json!("Walked");
    input["revision"] = json!(1);
    input["duration_s"] = Value::Null;
    input["changes"] = json!("A change");
    input
}

#[laravel::test]
async fn a_new_version_that_goes_the_same_way_keeps_the_recorded_numbers(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let editor = site.person("editor").await?;
    let mut original = recorded(&site, &owner, "one_way").await?;
    original["duration_s"] = Value::Null;
    let (id, _) = approve_draft(&site, &owner, original.clone()).await?;
    let (distance, ascent) = numbers(&id).await?;
    same(ascent, expected("recorded", "one_way"), "the walk itself");
    let revisions = format!("/contributed-routes/{id}/revisions");

    // The length and the climb of the route as the editor suggests it.
    let wanted = async |input: Value| {
        let sent = site.post(&editor, &revisions, input).await;
        sent.assert_ok();
        let open = format!("/contributed-routes/{id}/suggestions/{}", sent.json()["suggestion"]);
        let route = site.get(&editor, &open).await.json()["route"].clone();
        let number = |key: &str| route[key].as_f64().unwrap();
        (sent, number("distance_m"), number("ascent_m"))
    };

    // A new parking place moves nothing.
    let mut place = amendment("one_way");
    place["walked"] = json!(false);
    place["route"]["places"] = json!([{"kind":"parking","lon":10.0,"lat":lat_of(0)}]);
    let (_, length, climbed) = wanted(place).await;
    assert_eq!((length, climbed), (distance, ascent));

    // Walking back is another climb: the line is measured again, and it has no times.
    let (there_and_back, length, climbed) = wanted(amendment("return_same_way")).await;
    same(length, distance * 2.0, "there and back");
    same(climbed, expected("drawn", "return_same_way"), "another finish");

    // So is a shorter line.
    let mut shorter = amendment("one_way");
    shorter["route"]["segments"][0].as_array_mut().unwrap().truncate(31);
    let (_, length, climbed) = wanted(shorter).await;
    assert!(length < distance);
    same(climbed, expected("drawn", "one_way"), "another line");

    // The owner's own new version goes by the same rule, and so does what is published.
    let mut titled = original;
    for key in ["trip_id", "trip_revision"] {
        titled.as_object_mut().unwrap().remove(key);
    }
    titled["revision"] = json!(1);
    titled["route"]["title"] = json!("A new name");
    let sent = site.put(&owner, &format!("/contributed-routes/{id}"), titled).await;
    sent.assert_ok();
    approve_suggestion(&app, &sent).await?;
    assert_eq!(numbers(&id).await?, (distance, ascent));
    approve_suggestion(&app, &there_and_back).await?;
    let (length, climbed) = numbers(&id).await?;
    same(length, distance * 2.0, "there and back");
    same(climbed, expected("drawn", "return_same_way"), "another finish");
    Ok(())
}

/// What the command must leave as it is: all of each version but its snapshot, and the times of the routes.
async fn untouched() -> laravel::Result<Value> {
    Ok(db::query!(
        "SELECT jsonb_build_array(
            (SELECT jsonb_agg(to_jsonb(v) - 'snapshot' - 'metadata' ORDER BY v.id) FROM contributed_route_versions v),
            (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM contributed_routes r),
            (SELECT count(*) FROM update_outbox), (SELECT count(*) FROM jobs))"
    )
    .scalar::<Value>()
    .await?
    .expect("one row"))
}

/// Every version's snapshot and its generated copy, in the order of the versions.
async fn snapshots() -> laravel::Result<Vec<(Value, Value)>> {
    db::query!("SELECT snapshot, metadata FROM contributed_route_versions ORDER BY id")
        .select_as::<(Value, Value)>()
        .await
}

#[laravel::test]
async fn the_command_corrects_the_climb_of_stored_routes_once(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("owner").await?;
    let walked = recorded(&site, &owner, "one_way").await?;
    let walk_id = send(&site, &owner, walked).await;
    let (first, _) = approve_draft(&site, &owner, drawn("drawing", "one_way")).await?;
    let second = send(&site, &owner, drawn("gpx", "return_same_way")).await;
    let mut flat = drawn("drawing", "one_way");
    flat["route"]["title"] = json!("No heights");
    for point in flat["route"]["segments"][0].as_array_mut().unwrap() {
        point[2] = Value::Null;
    }
    send(&site, &owner, flat).await;
    // As they were stored before: too little climb. The recording's number is not the command's to judge.
    db::query!(
        "UPDATE contributed_route_versions SET snapshot = jsonb_set(snapshot, '{{ascent_m}}', '1')
          WHERE snapshot->>'ascent_m' IS NOT NULL"
    )
    .update()
    .await?;
    let (before, kept) = (snapshots().await?, untouched().await?);

    let dry = app.command(COMMAND).await;

    dry.assert_successful()
        .assert_output_contains(&format!("{first} revision 1: ascent 1.0 -> 42.0 m"))
        .assert_output_contains(&format!("{second} revision 1: ascent 1.0 -> 66.0 m"))
        .assert_output_contains("Dry run, nothing was written. Would change 2 of 3 versions.")
        .assert_output_contains("1 version of a recorded walk was left alone.")
        .assert_output_missing(&walk_id)
        .assert_output_missing("Granlia")
        .assert_output_missing("Walked")
        .assert_output_missing(owner.username());
    assert_eq!(snapshots().await?, before);

    let wrote = app.command(&format!("{COMMAND} --write")).await;

    wrote
        .assert_successful()
        .assert_output_contains("Changed 2 of 3 versions.");
    same(ascent_of(&first).await?, 42.0, "the published drawing");
    same(ascent_of(&second).await?, 66.0, "there and back");
    same(ascent_of(&walk_id).await?, 1.0, "the recording");
    // Only the one number changed, and the generated copy of it.
    let after = snapshots().await?;
    for ((mut old, _), (mut new, metadata)) in before.into_iter().zip(after.clone()) {
        assert_eq!(metadata["ascent_m"], new["ascent_m"]);
        old.as_object_mut().unwrap().remove("ascent_m");
        new.as_object_mut().unwrap().remove("ascent_m");
        assert_eq!(new, old);
    }
    assert_eq!(untouched().await?, kept);

    app.command(&format!("{COMMAND} --write"))
        .await
        .assert_successful()
        .assert_output_contains("Changed 0 of 3 versions.")
        .assert_output_missing(&first);
    assert_eq!(snapshots().await?, after);
    assert_eq!(untouched().await?, kept);
    Ok(())
}
