//! The one-time recalculation of saved trips after heights were smoothed (`docs/map-screen.md`, R48):
//! `turlink-web trips:recalculate-heights`, with its dry run (`src/console/trips.rs`, `Trip::recalculate_heights`).
//!
//! A trip made before R48 has the ascent, descent, highest and lowest of the raw heights in its row and in its
//! cuts. Here such a trip is made by storing synthetic points and then writing those older numbers over the ones
//! the code computes now.
//!
//! The test application runs each test in one transaction that is never committed. The one test of the trip's row
//! lock therefore commits its own rows on a second connection and removes them again.

use app::models::{Asked, Friendship, Recalculated, Trip, TripPoint, TripShare, User, refresh_cuts};
use app::support::time::timestamp;
use laravel::config::database::Source;
use laravel::db;
use laravel::model::create;
use laravel::testing::prelude::*;

/// 2025-12-18 10:00:00 UTC.
const T0: i64 = 1_766_052_000_000;

const COMMAND: &str = "trips:recalculate-heights";

/// When the old trips last changed, long before the recalculation.
const THEN: &str = "2026-01-02 03:04:05";

async fn mari() -> laravel::Result<User> {
    create!(User::factory() { username: "mari", email: "mari@example.com" }).await
}

/// An ended trip of `points` fixes 5 s and 11 m apart, level at 100 m with a bump of 40 m that is three fixes long
/// (a bad stretch of readings that the smoothing takes out and the older five-point median kept), with its
/// numbers as the code computes them now.
async fn ended_trip(user: &User, points: i32) -> laravel::Result<Trip> {
    let heights: Vec<f64> = (0..points)
        .map(|seq| if (20..23).contains(&seq) { 140.0 } else { 100.0 })
        .collect();

    trip_of(user, &heights, None).await
}

/// An ended trip with one fix for each of `heights`, 5 s and 11 m apart, a new segment starting at `break_at`.
async fn trip_of(user: &User, heights: &[f64], break_at: Option<i32>) -> laravel::Result<Trip> {
    let points = i32::try_from(heights.len()).expect("a few points");
    let trip = create!(Trip {
        user: user,
        uuid: laravel::str::uuid(),
        started_at: timestamp(T0),
        ended_at: Some(timestamp(T0 + i64::from(points) * 5_000)),
    })
    .await?;
    let stored: Vec<TripPoint> = heights
        .iter()
        .zip(0_i32..)
        .map(|(&height, seq)| TripPoint {
            trip_id: trip.id,
            seq,
            recorded_at: timestamp(T0 + i64::from(seq) * 5_000),
            lat: 60.0 + f64::from(seq) * 0.0001,
            lon: 10.0,
            ele: Some(height),
            h_acc: None,
            v_acc: None,
            speed: None,
            bearing: None,
            compass: None,
            pressure: None,
            steps: None,
            battery: None,
            charging: None,
            battery_temp: None,
            net_transport: None,
            net_metered: None,
            net_roaming: None,
            net_validated: None,
            net_type: None,
            net_signal_dbm: None,
            detected_activity: None,
            satellites: None,
            new_segment: break_at == Some(seq),
        })
        .collect();
    if !stored.is_empty() {
        TripPoint::insert(&stored).await?;
    }
    db::transaction(async |_| trip.refold(true, 200.0).await).await?;

    Ok(reload(&trip).await)
}

/// Writes the numbers the code before R48 gave the bump: 40 m up and down, 140 m at the highest.
async fn as_before_r44(trip: &Trip) -> laravel::Result<()> {
    let id = trip.id;
    db::query!(
        "UPDATE trips SET ascent_m = 40, descent_m = 40, highest_m = 140, lowest_m = 100, updated_at = {THEN}::timestamp
          WHERE id = {id}"
    )
    .update()
    .await?;
    db::query!(
        "UPDATE trip_cuts SET totals = totals ||
             '{{\"ascent_m\": 40, \"descent_m\": 40, \"highest_m\": 140, \"lowest_m\": 100}}'::jsonb
          WHERE trip_id = {id}"
    )
    .update()
    .await?;

    Ok(())
}

async fn old_trip(user: &User) -> laravel::Result<Trip> {
    let trip = ended_trip(user, 60).await?;
    as_before_r44(&trip).await?;

    Ok(reload(&trip).await)
}

async fn reload(trip: &Trip) -> Trip {
    Trip::find(trip.id)
        .await
        .expect("the trip can be read")
        .expect("the trip is there")
}

/// The four numbers in the trip's row: ascent, descent, highest, lowest.
fn heights(trip: &Trip) -> [Option<f64>; 4] {
    [trip.ascent_m, trip.descent_m, trip.highest_m, trip.lowest_m]
}

const BEFORE: [Option<f64>; 4] = [Some(40.0), Some(40.0), Some(140.0), Some(100.0)];
const AFTER: [Option<f64>; 4] = [Some(0.0), Some(0.0), Some(100.0), Some(100.0)];

/// The one stored cut of the trip, as text.
async fn cut(trip: &Trip) -> String {
    let id = trip.id;
    db::query!("SELECT totals::text FROM trip_cuts WHERE trip_id = {id}")
        .select_one_as::<String>()
        .await
        .expect("the cut can be read")
        .expect("the trip has a cut")
}

async fn cut_value(trip: &Trip, key: &str) -> Option<f64> {
    serde_json::from_str::<serde_json::Value>(&cut(trip).await).expect("JSON")[key].as_f64()
}

/// Shares `trip` with all friends, which keeps a cut of it with its numbers.
async fn shared_with_friends(trip: &Trip) -> laravel::Result<()> {
    TripShare::make_all_friends(trip, 100, false).await?;
    let fixes = trip.fixes().await?;
    db::transaction(async |_| refresh_cuts(trip.id, &fixes).await).await
}

#[laravel::test]
async fn a_dry_run_says_what_would_change_and_writes_nothing(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let trip = ended_trip(&user, 60).await?;
    shared_with_friends(&trip).await?;
    as_before_r44(&trip).await?;
    let (before, cut_before) = (reload(&trip).await, cut(&trip).await);

    let ran = app.command(&format!("{COMMAND} --dry-run")).await;

    ran.assert_successful()
        .assert_output_contains(&format!(
            "{}: ascent 40.0 -> 0.0 m, descent 40.0 -> 0.0 m, highest 140.0 -> 100.0 m, lowest 100.0 -> 100.0 m; 1 shared cut",
            trip.uuid
        ))
        .assert_output_contains("Dry run, nothing was written. Would change 1 of 1 saved trips.");
    let after = reload(&trip).await;
    assert_eq!(heights(&after), BEFORE);
    assert_eq!(after.updated_at, before.updated_at);
    assert_eq!(cut(&trip).await, cut_before);

    Ok(())
}

#[laravel::test]
async fn a_run_writes_the_smoothed_numbers_to_the_trip_and_its_cuts_and_moves_updated_at(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    let trip = ended_trip(&user, 60).await?;
    shared_with_friends(&trip).await?;
    as_before_r44(&trip).await?;
    let before = reload(&trip).await;
    // A number of the cut with more digits than a float holds: what is not a height must keep every one of them.
    let id = trip.id;
    db::query!(
        "UPDATE trip_cuts SET totals = totals || '{{\"distance_m\": 123.45678901234567890123}}'::jsonb
          WHERE trip_id = {id}"
    )
    .update()
    .await?;
    let points = TripPoint::fixes_of(trip.id).await?;

    let ran = app.command(COMMAND).await;

    ran.assert_successful()
        .assert_output_contains("Changed 1 of 1 saved trips.");
    let after = reload(&trip).await;
    assert_eq!(heights(&after), AFTER);
    assert!(after.updated_at > before.updated_at, "the apps must fetch it again");
    // Nothing else of the trip is touched: not its other numbers, its name, its line or a point.
    assert_eq!(
        (
            after.distance_m,
            after.duration_s,
            after.moving_time_s,
            after.pause_time_s
        ),
        (
            before.distance_m,
            before.duration_s,
            before.moving_time_s,
            before.pause_time_s
        )
    );
    assert_eq!(after.average_moving_speed_mps, before.average_moving_speed_mps);
    assert_eq!(
        (after.name, after.point_count, after.next_seq),
        (before.name, 60, before.next_seq)
    );
    let kept = TripPoint::fixes_of(trip.id).await?;
    assert_eq!(
        kept.iter().map(|fix| fix.ele).collect::<Vec<_>>(),
        points.iter().map(|fix| fix.ele).collect::<Vec<_>>()
    );
    // What a friend's list reads: the cut's numbers, the rest of them as they were.
    assert_eq!(cut_value(&trip, "ascent_m").await, Some(0.0));
    assert_eq!(cut_value(&trip, "highest_m").await, Some(100.0));
    let distance = db::query!("SELECT totals->>'distance_m' FROM trip_cuts WHERE trip_id = {id}")
        .select_one_as::<String>()
        .await?;
    assert_eq!(distance.as_deref(), Some("123.45678901234567890123"));

    Ok(())
}

/// The four height numbers of the trip and of each of its cuts, the cuts by the length they hide.
async fn all_heights(trip: &Trip) -> ([f64; 4], Vec<[f64; 4]>) {
    let row = heights(&reload(trip).await).map(|value| value.expect("the trip has the number"));
    let id = trip.id;
    let cuts = db::query!("SELECT totals::text FROM trip_cuts WHERE trip_id = {id} ORDER BY hide_ends_m")
        .select_as::<String>()
        .await
        .expect("the cuts can be read")
        .iter()
        .map(|totals| {
            let totals: serde_json::Value = serde_json::from_str(totals).expect("JSON");
            ["ascent_m", "descent_m", "highest_m", "lowest_m"]
                .map(|key| totals[key].as_f64().expect("the cut has the number"))
        })
        .collect();

    (row, cuts)
}

/// Shares `trip` with one friend too, hiding `hide_ends_m` at each end. The cut is made with the next
/// [`shared_with_friends`].
async fn shared_with_one_friend(owner: &User, trip: &Trip, hide_ends_m: i16) -> laravel::Result<()> {
    let friend = create!(User::factory() { username: "ola", email: "ola@example.com" }).await?;
    let friendship = match Friendship::ask(owner, "ola").await? {
        Asked::Made(pair) | Asked::Existing(pair) => pair.id,
        Asked::Unavailable => panic!("the request should be made"),
    };
    Friendship::accept(friend.id, friendship).await?.expect("accepted");
    TripShare::make_friends(trip, &[friendship], hide_ends_m, false).await?;

    Ok(())
}

/// The command must give what `refold` and `refresh_cuts` store, the two ways the numbers are written otherwise: for a
/// trip with two cuts of different lengths, both hiding a real climb, over uneven ground and a segment break.
#[laravel::test]
async fn it_gives_the_numbers_a_refold_stores_for_the_trip_and_for_each_cut(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let heights: Vec<f64> = (0..80_i32)
        .map(|seq| match seq {
            // 48 m up in the first 90 m, which a cut of 100 m hides.
            0..8 => 40.0 + f64::from(seq) * 6.0,
            // Uneven ground, then a second segment some metres higher.
            8..45 => 90.0 + 9.0 * (f64::from(seq) / 5.0).sin() + f64::from(seq % 3),
            _ => 120.0 + f64::from(seq - 45) * 0.8 + f64::from(seq % 4),
        })
        .collect();
    let trip = trip_of(&user, &heights, Some(45)).await?;
    shared_with_one_friend(&user, &trip, 300).await?;
    shared_with_friends(&trip).await?;
    let (row, cuts) = all_heights(&trip).await;
    assert_eq!(cuts.len(), 2);
    for cut in &cuts {
        assert!(
            cut[3] > row[3] + 20.0,
            "the climb is hidden from the cut: {cut:?} of {row:?}"
        );
    }
    assert!(
        (cuts[0][0] - cuts[1][0]).abs() > 1.0,
        "the two cuts have numbers of their own: {cuts:?}"
    );
    as_before_r44(&trip).await?;

    app.command(COMMAND)
        .await
        .assert_successful()
        .assert_output_contains("; 2 shared cuts");

    let (row_after, cuts_after) = all_heights(&trip).await;
    let after = row_after.iter().chain(cuts_after.iter().flatten());
    for (after, stored) in after.zip(row.iter().chain(cuts.iter().flatten())) {
        assert!(
            (after - stored).abs() < 1e-6,
            "{row_after:?} {cuts_after:?} against {row:?} {cuts:?}"
        );
    }

    Ok(())
}

/// A connection to this test's own copy of the database that commits, as a second request would.
/// `db::default_connection()?.outside_transaction()`, which `tests/required_timestamps.rs` uses, is a second session
/// but not a committing one: in a test it too begins a transaction as it connects and never commits it, so what it
/// "commits" the test's own connection never sees. Hence one made from the configuration.
async fn committing_connection() -> laravel::Result<db::Connection> {
    let database = db::query!("SELECT current_database()::text")
        .select_one_as::<String>()
        .await?
        .expect("a database has a name");
    let mut config = db::manager().configuration("postgres")?;
    let Source::Url(url) = &config.source else {
        panic!("the tests' database is named by a URL");
    };
    let (base, options) = url.split_at(url.find('?').unwrap_or(url.len()));
    let (server, _) = base.rsplit_once('/').expect("the URL names a database");
    config.source = Source::Url(format!("{server}/{database}{options}"));

    db::manager().connect(config)
}

/// Another connection holds the trip while the command comes to it, then changes the points and commits. The write
/// takes the trip's lock before it reads the points, so it must compute from the changed ones. Without the lock it
/// would read the old points, wait only at its own `UPDATE` and write numbers of points that are gone.
///
/// The other connection sees committed rows alone, so this test commits its own and removes them again; what the
/// command writes is rolled back with a savepoint, which also lets go of its locks.
#[laravel::test]
async fn a_write_waits_for_the_trip_s_lock_before_it_reads_the_points(_app: Application) -> laravel::Result<()> {
    let apart = committing_connection().await?;
    let uuid = laravel::str::uuid();
    // A username has at most 24 characters.
    let name = format!("held_{}", &uuid.simple().to_string()[20..]);
    let mut setup = apart.begin().await?;
    for sql in [
        format!(
            "INSERT INTO users (name, username, email, password, created_at, updated_at)
             VALUES ('Held', '{name}', '{name}@example.com', 'x', now(), now())"
        ),
        format!(
            "INSERT INTO trips (uuid, user_id, started_at, ended_at, ascent_m, point_count, next_seq, created_at, updated_at)
             SELECT '{uuid}', id, now(), now(), 999, 60, 60, now(), now() FROM users WHERE username = '{name}'"
        ),
        // A climb of 118 m.
        format!(
            "INSERT INTO trip_points (trip_id, seq, recorded_at, lat, lon, ele, new_segment, received_at)
             SELECT id, g, now() + g * interval '5 seconds', 60 + g * 0.0001, 10, 100 + g * 2, false, now()
               FROM trips, generate_series(0, 59) g WHERE uuid = '{uuid}'"
        ),
    ] {
        setup.query(db::AssertSqlSafe(sql)).statement().await?;
    }
    setup.commit().await?;

    let mut holder = apart.begin().await?;
    holder
        .query(db::AssertSqlSafe(format!(
            "SELECT id FROM trips WHERE uuid = '{uuid}' FOR UPDATE"
        )))
        .statement()
        .await?;
    let mut ascent = None;
    let recalculation = db::transaction(async |_| {
        Trip::recalculate_heights(uuid, true).await?;
        ascent = Trip::with_uuid(uuid).await?.and_then(|trip| trip.ascent_m);
        // Rolled back: see above.
        Err::<(), _>(laravel::Error::from(std::io::Error::other("roll back")))
    });
    let change = async {
        // Until the recalculation waits for a lock, and at most 10 s.
        for _ in 0..200 {
            let waiting = holder
                .query("SELECT count(*) FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))")
                .scalar::<i64>()
                .await?;
            if waiting.is_some_and(|waiting| waiting > 0) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        holder
            .query(db::AssertSqlSafe(format!(
                "UPDATE trip_points SET ele = 100 WHERE trip_id = (SELECT id FROM trips WHERE uuid = '{uuid}')"
            )))
            .statement()
            .await?;
        holder.commit().await
    };
    let (rolled_back, changed) = tokio::join!(recalculation, change);

    for sql in [
        format!("DELETE FROM trips WHERE uuid = '{uuid}'"),
        format!("DELETE FROM users WHERE username = '{name}'"),
    ] {
        apart.query(db::AssertSqlSafe(sql)).statement().await?;
    }
    changed?;
    let why = rolled_back.expect_err("the recalculation is rolled back").to_string();
    assert!(why.contains("roll back"), "{why}");
    assert_eq!(
        ascent,
        Some(0.0),
        "it must have read the points as the other connection left them"
    );

    Ok(())
}

#[laravel::test]
async fn a_second_run_changes_nothing(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let trip = ended_trip(&user, 60).await?;
    shared_with_friends(&trip).await?;
    as_before_r44(&trip).await?;
    app.command(COMMAND).await.assert_successful();
    let id = trip.id;
    db::query!("UPDATE trips SET updated_at = {THEN}::timestamp WHERE id = {id}")
        .update()
        .await?;
    let (first, cut_first) = (reload(&trip).await, cut(&trip).await);

    let ran = app.command(COMMAND).await;

    ran.assert_successful()
        .assert_output_contains("Changed 0 of 1 saved trips.")
        .assert_output_missing(&trip.uuid.to_string());
    assert_eq!(reload(&trip).await.updated_at, first.updated_at);
    assert_eq!(cut(&trip).await, cut_first);

    Ok(())
}

#[laravel::test]
async fn a_cut_that_differs_is_a_change_of_its_trip(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let trip = ended_trip(&user, 60).await?;
    shared_with_friends(&trip).await?;
    let id = trip.id;
    // The trip's own numbers are right and its cut's are old: a friend's app must still fetch it again.
    db::query!("UPDATE trip_cuts SET totals = totals || '{{\"ascent_m\": 40}}'::jsonb WHERE trip_id = {id}")
        .update()
        .await?;
    db::query!("UPDATE trips SET updated_at = {THEN}::timestamp WHERE id = {id}")
        .update()
        .await?;
    let before = reload(&trip).await;

    app.command(COMMAND)
        .await
        .assert_successful()
        .assert_output_contains("Changed 1 of 1 saved trips.");

    assert_eq!(cut_value(&trip, "ascent_m").await, Some(0.0));
    assert!(reload(&trip).await.updated_at > before.updated_at);

    Ok(())
}

#[laravel::test]
async fn a_trip_being_recorded_one_without_points_and_a_deleted_one_are_left_alone(
    app: Application,
) -> laravel::Result<()> {
    let user = mari().await?;
    // Still recording, with numbers that are not the core's: not this command's to judge.
    let running = old_trip(&user).await?;
    let id = running.id;
    db::query!("UPDATE trips SET ended_at = NULL WHERE id = {id}")
        .update()
        .await?;
    // Ended, but no point is stored: there is nothing to compute from, and the numbers it has stay.
    let empty = ended_trip(&user, 0).await?;
    as_before_r44(&empty).await?;
    let empty = reload(&empty).await;
    let deleted = old_trip(&user).await?;
    let gone = deleted.uuid;
    deleted.erase().await?;

    let ran = app.command(COMMAND).await;

    ran.assert_successful()
        .assert_output_contains("Changed 0 of 1 saved trips.")
        .assert_output_contains("1 saved trip has no stored points and was left alone.")
        .assert_output_contains("1 trip is still being recorded and was left alone.");
    for trip in [&running, &empty] {
        let after = reload(trip).await;
        assert_eq!(heights(&after), BEFORE);
        assert_eq!(after.updated_at, timestamp(THEN_MS));
    }
    // A trip deleted between the list and its turn is nothing to do, and is not made again.
    assert!(matches!(
        Trip::recalculate_heights(gone, true).await?,
        Recalculated::Gone
    ));
    assert!(Trip::with_uuid(gone).await?.is_none());

    Ok(())
}

/// [`THEN`] in milliseconds since 1970.
const THEN_MS: i64 = 1_767_323_045_000;

#[laravel::test]
async fn every_saved_trip_is_reached_however_many_there_are(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let pattern = old_trip(&user).await?;
    // More than two of the command's pages of copies, each with the pattern's points and old numbers.
    let id = pattern.id;
    db::query!(
        "WITH copies AS (
             INSERT INTO trips (uuid, user_id, started_at, ended_at, ascent_m, descent_m, highest_m, lowest_m, point_count, next_seq, created_at, updated_at)
             SELECT gen_random_uuid(), user_id, started_at, ended_at, ascent_m, descent_m, highest_m, lowest_m, point_count, next_seq, created_at, updated_at
               FROM trips, generate_series(1, 205) WHERE id = {id}
             RETURNING id
         )
         INSERT INTO trip_points SELECT (jsonb_populate_record(p, jsonb_build_object('trip_id', copies.id))).*
           FROM trip_points p CROSS JOIN copies WHERE p.trip_id = {id}"
    )
    .statement()
    .await?;

    app.command(COMMAND)
        .await
        .assert_successful()
        .assert_output_contains("Changed 206 of 206 saved trips.");

    let old = db::query!("SELECT count(*) FROM trips WHERE ascent_m <> 0")
        .select_one_as::<i64>()
        .await?;
    assert_eq!(old, Some(0));

    Ok(())
}

#[laravel::test]
async fn a_trip_that_fails_is_reported_and_the_next_run_finishes_it(app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    let first = old_trip(&user).await?;
    let failing = old_trip(&user).await?;
    let last = old_trip(&user).await?;
    let id = failing.id;
    let refuse = format!(
        "CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
             IF NEW.id = {id} THEN RAISE EXCEPTION 'refused by the test'; END IF; RETURN NEW; END $$;
         CREATE TRIGGER refuse BEFORE UPDATE ON trips FOR EACH ROW EXECUTE FUNCTION refuse_write()"
    );
    db::transaction(async |tx| {
        tx.query(db::AssertSqlSafe(refuse)).unprepared().await?;
        Ok(())
    })
    .await?;

    let ran = app.command(COMMAND).await;

    ran.assert_exit_code(1)
        .assert_output_contains("Changed 2 of 3 saved trips.")
        .assert_error_output_contains(&failing.uuid.to_string())
        .assert_error_output_contains("1 trip could not be recalculated. Run the command again.");
    assert_eq!(heights(&reload(&first).await), AFTER);
    assert_eq!(heights(&reload(&failing).await), BEFORE);
    assert_eq!(heights(&reload(&last).await), AFTER);

    db::query!("DROP TRIGGER refuse ON trips").statement().await?;
    app.command(COMMAND)
        .await
        .assert_successful()
        .assert_output_contains("Changed 1 of 3 saved trips.");
    assert_eq!(heights(&reload(&failing).await), AFTER);

    Ok(())
}
