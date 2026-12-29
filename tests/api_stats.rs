//! The two statistics mounts always measure only the authenticated owner's walks.
mod support;
use laravel::db;
use laravel::testing::prelude::*;
use serde_json::json;
use support::people::*;

#[laravel::test]
async fn owner_overview_detail_and_refusals(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("owner").await?;
        let other = site.person("other").await?;
        for route in ["/stats", "/stats/months/2025-12"] {
            let guest = site.send(None, Method::Get, route, None).await;
            guest.assert_status(401);
            assert_private(&guest, route);
        }
        for month in ["2025-00", "2025-13", "2025-1", "not-a-date", "2025-02-01"] {
            let bad = site.get(&owner, &format!("/stats/months/{month}")).await;
            assert_refused(&bad, "month", "api.error.invalid", month);
        }
        let empty = site.get(&other, "/stats").await.json();
        assert_eq!(empty["days"], json!([]));
        let uuid = site.ended_walk(&owner, 40).await;
        let running = site.running_walk(&owner, 10).await;
        let friend = site.befriend(&owner, &other).await;
        site.post(
            &owner,
            &format!("/trips/{uuid}/shares"),
            json!({"kind":"friend","friends":[friend],"hide_ends_m":0}),
        )
        .await
        .assert_status(201);
        // Reading the shared walk gives no statistics, even when the friend can see its full length.
        let shared = site.get(&other, &format!("/trips/{uuid}")).await;
        shared.assert_ok();
        assert!(shared.json()["trip"].get("in_stats").is_none());
        shared.assert_json_missing_path("walk");
        for query in ["preview_m=0", "revision=1"] {
            site.get(&owner, &format!("/trips/{uuid}?{query}"))
                .await
                .assert_ok()
                .assert_json_missing_path("walk");
        }
        let overview = site.get(&owner, "/stats").await;
        overview.assert_ok();
        assert_private(&overview, "overview");
        let result = overview.json();
        assert_eq!(result["unfinished"]["uuid"], running);
        assert_eq!(result["records"]["distance"][1], uuid);
        assert_eq!(result["days"][0][0], "2025-12-18");
        assert_eq!(result["days"][0][2], 1);
        assert_eq!(result["coverage"]["all"], json!([1, 1, 1]));
        let detail = site.get(&owner, "/stats/months/2025-12").await;
        assert_private(&detail, "detail");
        let body = detail.json();
        let day = &body["days"]["2025-12-18"];
        assert_eq!(day["hours"][0][0], 10);
        assert_eq!(day["walks"][0]["uuid"], uuid);
        assert_eq!(
            site.get(&other, &format!("/stats?user_id={}", owner.id())).await.json(),
            empty
        );
        assert_eq!(
            site.get(&other, "/stats/months/2025-12").await.json()["days"],
            json!({})
        );
        let path = format!("/trips/{uuid}");
        for include in [false, true] {
            site.patch(&owner, &path, json!({"in_stats":include})).await.assert_ok();
            let result = site.get(&owner, "/stats").await.json();
            assert_eq!(result["days"].as_array().unwrap().len(), usize::from(include));
        }
        site.delete(&owner, &path).await.assert_status(204);
        assert_eq!(site.get(&owner, "/stats").await.json()["days"], json!([]));
    }
    Ok(())
}

#[laravel::test]
async fn finishing_and_reopening_one_walk_use_the_full_recording(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("finisher").await?;
        let uuid = site.running_walk(&owner, 40).await;
        let path = format!("/trips/{uuid}");
        site.get(&owner, &path)
            .await
            .assert_ok()
            .assert_json_missing_path("walk");
        let finish = site.patch(&owner, &path, json!({"ended_at_ms":T0+195_000})).await;
        finish.assert_ok();
        assert_private(&finish, "finish");
        let walk = finish.json()["walk"].clone();
        assert_eq!(walk["distance_m"], (39.0 * LEG_M).round() as i64);
        assert_eq!(walk["moving_s"], 195);
        assert_eq!(walk["steps"], 39);
        assert_eq!(walk.get("active_kcal"), Some(&json!(null)));
        let day = &site.get(&owner, "/stats").await.json()["days"][0][1];
        assert_eq!(walk["ascent_m"], day[3]);
        site.patch(&owner, &path, json!({"in_stats":false}))
            .await
            .assert_ok()
            .assert_json_missing_path("walk");
        site.patch(&owner, "/me", json!({"settings":{"weight_kg":70}}))
            .await
            .assert_ok();
        let mut expected = walk;
        expected["active_kcal"] = json!(28);
        let id = owner.id();
        for legacy in [false, true] {
            if legacy {
                db::query!("DELETE FROM trip_hours WHERE user_id={id}").delete().await?;
            }
            let answer = site.get(&owner, &format!("{path}?max_points=2")).await;
            answer
                .assert_ok()
                .assert_json_missing_path("track.steps")
                .assert_json_missing_path("track.speed");
            assert_private(&answer, "owner walk");
            assert_eq!(answer.json()["track"]["count"], 2);
            assert_eq!(answer.json()["walk"], expected);
            let sensed = site.get(&owner, &format!("{path}?fields=battery")).await.json();
            assert_eq!(sensed["track"]["battery"][0], 77);
            assert_eq!(sensed["walk"], expected);
        }
        assert_eq!(
            db::query!("SELECT count(*) FROM trip_hours WHERE user_id={id}")
                .select_one_as::<i64>()
                .await?,
            Some(0)
        );
    }
    Ok(())
}

#[laravel::test]
async fn a_short_walk_still_counts_on_its_own_and_a_drive_does_not(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("short").await?;
        let short = site.running_walk(&owner, 3).await;
        let id = owner.id();
        db::query!(
            "UPDATE trip_points SET steps=NULL,ele=NULL WHERE trip_id IN (SELECT id FROM trips WHERE user_id={id})"
        )
        .update()
        .await?;
        let path = format!("/trips/{short}");
        let answer = site.patch(&owner, &path, json!({"ended_at_ms":T0+10_000})).await;
        answer.assert_ok();
        let expected = json!({"distance_m":25,"moving_s":10,"steps":null,"ascent_m":null,"active_kcal":null});
        assert_eq!(answer.json()["walk"], expected);
        assert_eq!(site.get(&owner, &path).await.json()["walk"], expected);
        assert_eq!(site.get(&owner, "/stats").await.json()["days"], json!([]));

        let drive = site.running_walk(&owner, 12).await;
        db::query!("UPDATE trip_points SET speed=12 WHERE trip_id IN (SELECT id FROM trips WHERE user_id={id} AND ended_at IS NULL)")
            .update().await?;
        let path = format!("/trips/{drive}");
        site.patch(&owner, &path, json!({"ended_at_ms":T0+55_000}))
            .await
            .assert_ok()
            .assert_json_missing_path("walk");
        site.get(&owner, &path)
            .await
            .assert_ok()
            .assert_json_missing_path("walk");
    }
    Ok(())
}

#[laravel::test]
async fn eligibility_precedes_month_filter_and_rounding(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("crossing").await?;
        let uuid = site.ended_walk(&owner, 40).await;
        let user = owner.id();
        db::query!("UPDATE trips SET started_at='2025-12-31 23:50Z' WHERE user_id={user}")
            .update()
            .await?;
        db::query!("DELETE FROM trip_hours WHERE user_id={user}")
            .delete()
            .await?;
        db::query!(
            "INSERT INTO trip_hours(trip_id,user_id,day,hour,distance_m,moving_s,ascent_m,steps)
        SELECT id,user_id,'2025-12-31',23,99.9,70,0,0 FROM trips WHERE user_id={user}
        UNION ALL SELECT id,user_id,'2026-01-01'::date,0,100,80,NULL,NULL FROM trips WHERE user_id={user}"
        )
        .insert()
        .await?;
        assert_eq!(site.get(&owner, "/stats").await.json()["days"], json!([]));
        db::query!("UPDATE trip_hours SET distance_m=100 WHERE user_id={user}")
            .update()
            .await?;
        let result = site.get(&owner, "/stats").await.json();
        assert_eq!(
            result["days"],
            json!([
                ["2025-12-31", [100, 70, 0, 0], 1, [1, 1, 1]],
                ["2026-01-01", [100, 80, null, null], 0, [1, 0, 0]]
            ])
        );
        assert_eq!(result["coverage"]["all"], json!([1, 1, 1]));
        assert_eq!(result["coverage"]["2026"], json!([1, 0, 0]));
        assert_eq!(result["records"]["distance"], json!([200, uuid]));
        assert_eq!(result["records"]["streak"], json!([1, "2025-12-29", "2026-01-04"]));
        let detail = site.get(&owner, "/stats/months/2026-01").await.json();
        let walk = &detail["days"]["2026-01-01"]["walks"][0];
        assert_eq!(walk["began_earlier"], true);
        assert_eq!(walk["distance_m"], 100);
    }
    Ok(())
}

#[laravel::test]
async fn calendar_records_break_ties_by_time_and_coverage_counts_distinct_walks(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("records").await?;
        let late = site.ended_walk(&owner, 40).await;
        let early = site.ended_walk(&owner, 40).await;
        let user = owner.id();
        let early_uuid = laravel::str::Uuid::parse_str(&early).unwrap();
        db::query!("UPDATE trips SET started_at='2025-12-11 10:00Z' WHERE uuid={early_uuid}")
            .update()
            .await?;
        db::query!(
            "UPDATE trip_hours SET day='2025-12-11' WHERE trip_id IN (SELECT id FROM trips WHERE uuid={early_uuid})"
        )
        .update()
        .await?;
        let answer = site.get(&owner, "/stats").await.json();
        assert_eq!(answer["records"]["distance"][1], early);
        assert_eq!(answer["records"]["height"][1], early);
        assert_eq!(answer["records"]["steps"][1], "2025-12-11");
        assert_eq!(answer["records"]["climb"][1], "2025-12-11");
        assert_eq!(answer["records"]["streak"], json!([2, "2025-12-08", "2025-12-21"]));
        let late_uuid = laravel::str::Uuid::parse_str(&late).unwrap();
        db::query!(
            "UPDATE trip_hours SET steps=NULL,ascent_m=NULL WHERE user_id={user}
                    AND trip_id IN (SELECT id FROM trips WHERE uuid={late_uuid})"
        )
        .update()
        .await?;
        let answer = site.get(&owner, "/stats").await.json();
        for period in ["2025-12", "2025", "all"] {
            assert_eq!(answer["coverage"][period], json!([2, 1, 1]));
        }
    }
    Ok(())
}

#[laravel::test]
async fn edits_and_late_points_leave_the_same_hours_as_a_fresh_fold(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("edited").await?;
    let uuid = site.ended_walk(&owner, 100).await;
    let path = format!("/trips/{uuid}");
    let correction = format!("{path}/corrections");
    let original = site.get(&owner, "/stats").await.json();
    let before = site.get(&owner, &correction).await.json();
    let edit = site
        .post(
            &owner,
            &correction,
            json!({"action":"selection","revision":before["revision"],
        "ranges":"0-4","moves":[{"index":50,"lat":lat_of(50),"lon":10.003}]}),
        )
        .await;
    edit.assert_ok();
    assert_ne!(site.get(&owner, "/stats").await.json(), original);
    assert_fresh(&app).await;
    site.post(
        &owner,
        &correction,
        json!({"action":"undo","revision":edit.json()["revision"]}),
    )
    .await
    .assert_ok();
    assert_eq!(site.get(&owner, "/stats").await.json(), original);
    assert_fresh(&app).await;
    site.post(&owner, &format!("{path}/points"), json!({"points":walk(100,10)}))
        .await
        .assert_ok();
    assert_fresh(&app).await;
    site.post(&owner, &format!("{path}/trim"), json!({"from_seq":10,"to_seq":105}))
        .await
        .assert_ok();
    assert_fresh(&app).await;
    site.delete(&owner, &format!("{path}/points?ranges=30-39"))
        .await
        .assert_ok();
    assert_fresh(&app).await;
    let answer = site.get(&owner, "/stats").await.json();
    assert_eq!(answer["days"][0][1][2], 84);
    Ok(())
}

async fn assert_fresh(app: &Application) {
    app.command("trips:add-up-hours --dry-run")
        .await
        .assert_successful()
        .assert_output_contains("Would update 0 recordings. 0 failed.");
}

#[laravel::test]
async fn calories_follow_current_weight_without_rewriting_a_walk(app: Application) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("energy").await?;
        site.ended_walk(&owner, 40).await;
        let id = owner.id();
        db::query!("UPDATE trip_hours SET distance_m=5000,moving_s=3600 WHERE user_id={id}")
            .update()
            .await?;
        for (kg, expected) in [(None, None), (Some(70), Some(196)), (Some(80), Some(224)), (None, None)] {
            site.patch(&owner, "/me", json!({"settings":{"weight_kg":kg,"height_cm":172}}))
                .await
                .assert_ok();
            let overview = site.get(&owner, "/stats").await.json();
            let detail = site.get(&owner, "/stats/months/2025-12").await.json();
            let values = &overview["days"][0][1];
            assert_eq!(values[4], json!(expected));
            assert_eq!(values, &detail["days"]["2025-12-18"]["hours"][0][1]);
        }
    }
    Ok(())
}
