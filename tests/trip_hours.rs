//! A synthetic recording folded under the same lock as a finish or a late batch.
use app::models::Trip;
use laravel::db;
use laravel::testing::prelude::*;

async fn points(id: u64, start: i32, end: i32) -> laravel::Result<()> {
    db::query!(
        "INSERT INTO trip_points (trip_id,seq,recorded_at,lat,lon,ele,speed,steps,new_segment)
    SELECT {id}, i, '2025-12-18 10:00Z'::timestamptz + i * interval '5 seconds',
    60 + i*0.00004, 10, 100 + sin(i/50.0)*20, 1.0, 1000 + 5*i, false
    FROM generate_series({start}::int,{end}::int) i"
    )
    .insert()
    .await?;
    Ok(())
}

#[laravel::test]
async fn timing_a_long_recording(_app: Application) -> laravel::Result<()> {
    let trip = Trip::factory().ended().create().await?;
    points(trip.id, 0, 19999).await?;
    for i in 0..6 {
        if i > 0 {
            points(trip.id, 19999 + i, 19999 + i).await?;
        }
        let start = std::time::Instant::now();
        db::transaction(async |_| {
            Trip::lock(trip.uuid).await?.unwrap().refold(true, 200.0).await?;
            Ok(())
        })
        .await?;
        eprintln!("20k fold {i} {:?}", start.elapsed());
    }
    Ok(())
}

async fn steps(id: u64) -> laravel::Result<Option<i64>> {
    db::query!("SELECT sum(steps)::bigint FROM trip_hours WHERE trip_id={id} GROUP BY trip_id")
        .select_one_as::<i64>()
        .await
}

#[laravel::test]
async fn finishing_replacing_and_removing_hours_are_atomic(_app: Application) -> laravel::Result<()> {
    let trip = Trip::factory().ended().create().await?;
    let id = trip.id;
    points(id, 0, 100).await?;
    trip.refold(false, 0.0).await?;
    assert_eq!(steps(id).await?, None);
    for _ in 0..2 {
        trip.refold(true, 0.0).await?;
        assert_eq!(steps(id).await?, Some(500));
    }
    points(id, 101, 120).await?;
    trip.refold(true, 0.0).await?;
    assert_eq!(steps(id).await?, Some(600));
    db::query!("UPDATE trip_points SET new_segment=true WHERE trip_id={id} AND seq=80")
        .update()
        .await?;
    db::query!("DELETE FROM trip_points WHERE trip_id={id} AND seq BETWEEN 61 AND 79")
        .delete()
        .await?;
    trip.refold(true, 0.0).await?;
    assert_eq!(steps(id).await?, Some(500));
    let rolled: laravel::Result<()> = db::transaction(async |_| {
        trip.refold(false, 0.0).await?;
        assert_eq!(steps(id).await?, None);
        Err(laravel::abort(409))
    })
    .await;
    assert!(rolled.is_err());
    assert_eq!(steps(id).await?, Some(500));
    db::query!("DELETE FROM trips WHERE id={id}").delete().await?;
    assert_eq!(steps(id).await?, None);
    Ok(())
}

#[laravel::test]
async fn backfill_is_repeatable_and_keeps_sync_time(app: Application) -> laravel::Result<()> {
    let trip = Trip::factory().ended().create().await?;
    let running = Trip::factory().create().await?;
    for id in [trip.id, running.id] {
        points(id, 0, 100).await?;
    }
    app.command("trips:add-up-hours --dry-run")
        .await
        .assert_successful()
        .assert_output_contains("Would update 1 recordings");
    assert_eq!(steps(trip.id).await?, None);
    for changed in [1, 0] {
        app.command("trips:add-up-hours")
            .await
            .assert_successful()
            .assert_output_contains(&format!("Updated {changed} recordings"));
        assert_eq!(steps(trip.id).await?, Some(500));
        assert_eq!(steps(running.id).await?, None);
        assert_eq!(Trip::find(trip.id).await?.unwrap().updated_at, trip.updated_at);
    }
    Ok(())
}

#[laravel::test]
async fn a_failed_backfill_rolls_back_one_trip_and_continues(app: Application) -> laravel::Result<()> {
    let first = Trip::factory().ended().create().await?;
    let failed = Trip::factory().ended().create().await?;
    let last = Trip::factory().ended().create().await?;
    points(first.id, 0, 90).await?;
    points(failed.id, 0, 80).await?;
    failed.refold(true, 0.0).await?;
    points(failed.id, 81, 100).await?;
    points(last.id, 0, 110).await?;
    db::query!("ALTER TABLE trip_hours ADD CONSTRAINT refuse_one CHECK (steps <> 500)")
        .statement()
        .await?;

    app.command("trips:add-up-hours")
        .await
        .assert_exit_code(1)
        .assert_output_contains("Updated 2 recordings. 1 failed.")
        .assert_error_output_contains(&failed.uuid.to_string());
    assert_eq!(steps(first.id).await?, Some(450));
    assert_eq!(steps(failed.id).await?, Some(400));
    assert_eq!(steps(last.id).await?, Some(550));
    db::query!("ALTER TABLE trip_hours DROP CONSTRAINT refuse_one")
        .statement()
        .await?;
    app.command("trips:add-up-hours")
        .await
        .assert_successful()
        .assert_output_contains("Updated 1 recordings. 0 failed.");
    assert_eq!(steps(failed.id).await?, Some(500));
    Ok(())
}
