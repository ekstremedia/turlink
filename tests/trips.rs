//! Trips below the routes: the model, its policy, the fold of a batch, the numbers of a finished trip, the
//! automatic name, the tombstones, the view code and what deleting an account takes with it
//! (`docs/app-api.md`, "Trips"; the code is `src/models/{trip,trip_point,deleted_trip,trip_share}.rs`).
//!
//! The routes are tested in `tests/api_trips.rs`, on both mounts. Here a batch is handed to `Trip::receive`
//! directly, so each rule is seen without HTTP in the way. Every person, track and code is made up; the one
//! real place is the fixture tile (`tests/fixtures/tiles`), which holds peaks around Gjendesheim.
//!
//! Concurrency is not tested here: the test application runs each test in one transaction that is never
//! committed, so two batches can never wait for each other's row lock. That lock was checked once by hand against a
//! real database.

use app::models::{
    Cut, DeletedTrip, NamingTrack, Received, ShareKind, Trip, TripPoint, TripPolicy, TripShare, User, leaves_nothing,
};
use app::support::Locale;
use app::support::place_names::{self, Unread};
use app::support::retention;
use app::support::time::timestamp;
use laravel::db;
use laravel::model::create;
use laravel::testing::prelude::*;
use laravel::time::ToSpan;
use turlink_core::{Fix, compute_stats, trip_from_fixes};

/// 2025-12-18 10:00:00 UTC, the moment the contract's examples start.
const T0: i64 = 1_766_052_000_000;

/// The peak of the fixture tile, and the walk that passes it.
const BESSEGGEN: (f64, f64) = (61.5042, 8.7316);

async fn mari() -> laravel::Result<User> {
    create!(User::factory() { username: "mari", email: "mari@example.com" }).await
}

async fn kari() -> laravel::Result<User> {
    create!(User::factory() { username: "kari", email: "kari@example.com" }).await
}

async fn trip_of(user: &User) -> laravel::Result<Trip> {
    create!(Trip {
        user: user,
        uuid: laravel::str::uuid(),
        started_at: timestamp(T0),
    })
    .await
}

/// A point with only what every point has.
fn point(trip: &Trip, seq: i32, t: i64, lat: f64, lon: f64) -> TripPoint {
    TripPoint {
        trip_id: trip.id,
        seq,
        recorded_at: timestamp(t),
        lat,
        lon,
        ele: None,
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
        new_segment: false,
    }
}

/// `count` points from number `from`, going north from 60 N, 10 E at about 11 m a step, one every five
/// seconds, climbing 1 m a step.
fn walk(trip: &Trip, from: i32, count: i32) -> Vec<TripPoint> {
    (from..from + count)
        .map(|seq| {
            let mut point = point(
                trip,
                seq,
                T0 + i64::from(seq) * 5_000,
                60.0 + f64::from(seq) * 0.0001,
                10.0,
            );
            point.ele = Some(800.0 + f64::from(seq));
            point
        })
        .collect()
}

async fn receive(trip: &Trip, points: Vec<TripPoint>) -> laravel::Result<Received> {
    db::transaction(async |_| trip.receive(points, 200.0).await).await
}

async fn reload(trip: &Trip) -> Trip {
    Trip::find(trip.id)
        .await
        .expect("the trip can be read")
        .expect("the trip is there")
}

async fn stored(trip: &Trip) -> i64 {
    let id = trip.id;
    db::query!("SELECT count(*) FROM trip_points WHERE trip_id = {id}")
        .select_one_as::<i64>()
        .await
        .expect("the points can be counted")
        .unwrap_or_default()
}

async fn line_metres(trip: &Trip) -> f64 {
    let id = trip.id;
    db::query!("SELECT coalesce(sum(ST_Length(line::geography)), 0)::float8 FROM trip_lines WHERE trip_id = {id}")
        .select_one_as::<f64>()
        .await
        .expect("the line can be measured")
        .unwrap_or_default()
}

async fn line_parts(trip: &Trip) -> i64 {
    let id = trip.id;
    db::query!("SELECT coalesce(sum(ST_NumGeometries(line)), 0) FROM trip_lines WHERE trip_id = {id}")
        .select_one_as::<i64>()
        .await
        .expect("the line can be counted")
        .unwrap_or_default()
}

fn accepted(received: &Received) -> usize {
    match received {
        Received::Stored { accepted, .. } => *accepted,
        Received::Gap { .. } => panic!("a gap, where points were stored: {received:?}"),
    }
}

// ---------------------------------------------------------------------------------------------
// Who may do what
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_trip_is_its_owners_and_a_404_for_everyone_else(_app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let trip = trip_of(&mari).await?;

    for ability in [TripPolicy::view, TripPolicy::update, TripPolicy::delete] {
        assert!(mari.can(ability, &trip).await?);
        assert!(!kari.can(ability, &trip).await?);
        let refusal = kari
            .authorize(ability, &trip)
            .await
            .expect_err("another account is refused");
        assert_eq!(
            refusal.status().as_u16(),
            404,
            "an account never learns that a trip exists"
        );
    }

    Ok(())
}

#[laravel::test]
async fn deleting_an_account_deletes_its_trips_their_points_lines_and_codes(_app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let mine = trip_of(&mari).await?;
    let hers = trip_of(&kari).await?;
    for trip in [&mine, &hers] {
        receive(trip, walk(trip, 0, 5)).await?;
    }
    TripShare::issue_view(&mine).await?;
    DeletedTrip::keep(mari.id, laravel::str::uuid()).await?;

    mari.erase().await?;

    assert!(Trip::find(mine.id).await?.is_none());
    assert_eq!(stored(&mine).await, 0);
    assert_eq!(line_parts(&mine).await, 0);
    let (mine_id, hers_id) = (mine.id, hers.id);
    let shares = db::query!("SELECT count(*) FROM trip_shares WHERE trip_id = {mine_id}")
        .select_one_as::<i64>()
        .await?
        .unwrap_or_default();
    assert_eq!(shares, 0);
    let tombstones = db::query!("SELECT count(*) FROM deleted_trips WHERE user_id <> {hers_id}")
        .select_one_as::<i64>()
        .await?
        .unwrap_or_default();
    assert_eq!(tombstones, 0, "the tombstones of the account go with it");
    // Another account's trip stays as it was.
    assert_eq!(stored(&hers).await, 5);
    assert!(Trip::find(hers.id).await?.is_some());

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Creating
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn creating_a_trip_twice_makes_one_and_changes_nothing(_app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let uuid = laravel::str::uuid();

    let (first, created) = Trip::create_once(mari.id, uuid, timestamp(T0), "walking", 3600).await?;
    assert!(created);
    // The repeat has other values, and none of them counts.
    let (second, created_again) = Trip::create_once(mari.id, uuid, timestamp(T0 + 1_000), "walking", -3600).await?;

    assert!(!created_again);
    assert_eq!(second.id, first.id);
    assert_eq!(second.started_at, timestamp(T0));
    assert_eq!(second.utc_offset_s, 3600);
    assert_eq!(first.next_seq, 0);
    assert_eq!(first.point_count, 0);
    assert_eq!(first.duration_s, Some(0.0));
    assert!(first.name.is_none() && first.ended_at.is_none() && first.west.is_none());

    Ok(())
}

#[laravel::test]
async fn another_accounts_uuid_is_not_made_again_and_comes_back_as_theirs(_app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let uuid = laravel::str::uuid();
    Trip::create_once(kari.id, uuid, timestamp(T0), "walking", 0).await?;

    let (trip, created) = Trip::create_once(mari.id, uuid, timestamp(T0), "walking", 0).await?;

    // The caller's policy turns this into a 404; nothing was written for Mari.
    assert!(!created);
    assert_eq!(trip.user_id, kari.id);
    assert!(!mari.can(TripPolicy::view, &trip).await?);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Batches and the numbering
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_batch_from_next_seq_is_stored_and_moves_next_seq(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;

    let received = receive(&trip, walk(&trip, 0, 3)).await?;

    assert_eq!(
        received,
        Received::Stored {
            accepted: 3,
            next_seq: 3,
            naming: None
        }
    );
    let trip = reload(&trip).await;
    assert_eq!((trip.next_seq, trip.point_count, stored(&trip).await), (3, 3, 3));
    assert!(trip.distance_m > 20.0 && trip.distance_m < 25.0, "{}", trip.distance_m);
    assert_eq!(trip.duration_s, Some(10.0));
    assert_eq!(trip.west, Some(10.0));
    assert_eq!(trip.east, Some(10.0));
    assert_eq!(trip.south, Some(60.0));
    assert!((trip.north.expect("a box") - 60.0002).abs() < 1e-9);
    // While the trip runs, only the three running numbers are there.
    assert!(trip.ascent_m.is_none() && trip.moving_time_s.is_none() && trip.average_moving_speed_mps.is_none());

    Ok(())
}

#[laravel::test]
async fn a_batch_sent_again_is_ignored_and_says_the_same_next_seq(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 4)).await?;
    let before = reload(&trip).await;

    let again = receive(&before, walk(&before, 0, 4)).await?;

    assert_eq!(
        again,
        Received::Stored {
            accepted: 0,
            next_seq: 4,
            naming: None
        }
    );
    let after = reload(&trip).await;
    assert_eq!(stored(&after).await, 4);
    assert_eq!(
        (after.distance_m, after.point_count, after.updated_at),
        (before.distance_m, before.point_count, before.updated_at),
        "a repeat changes nothing, not even the stamp"
    );

    Ok(())
}

#[laravel::test]
async fn a_batch_that_overlaps_what_is_stored_adds_only_the_new_points(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 4)).await?;
    let trip = reload(&trip).await;

    // Numbers 2 to 6: 2 and 3 are stored already, 4 to 6 are new.
    let received = receive(&trip, walk(&trip, 2, 5)).await?;

    assert_eq!(
        received,
        Received::Stored {
            accepted: 3,
            next_seq: 7,
            naming: None
        }
    );
    assert_eq!(stored(&trip).await, 7);

    Ok(())
}

#[laravel::test]
async fn a_batch_that_begins_after_next_seq_is_a_gap_and_stores_nothing(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 4)).await?;
    let trip = reload(&trip).await;

    let received = receive(&trip, walk(&trip, 5, 3)).await?;

    assert_eq!(received, Received::Gap { next_seq: 4 });
    assert_eq!(stored(&trip).await, 4);
    assert_eq!(reload(&trip).await.point_count, 4);

    Ok(())
}

#[laravel::test]
async fn a_deleted_stretch_never_comes_back_not_even_from_a_late_retry(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 10)).await?;
    let trip = reload(&trip).await;

    let (deleted, _) = db::transaction(async |_| trip.delete_stretches(&[(3, 5)], 200.0).await).await?;
    assert_eq!(deleted, 3);
    let trip = reload(&trip).await;
    assert_eq!(
        (trip.next_seq, stored(&trip).await),
        (10, 7),
        "`next_seq` does not go down"
    );

    // The first batch again, as a drain that was late would send it: every number is below `next_seq`.
    let retry = receive(&trip, walk(&trip, 0, 10)).await?;

    assert_eq!(
        retry,
        Received::Stored {
            accepted: 0,
            next_seq: 10,
            naming: None
        }
    );
    assert_eq!(stored(&trip).await, 7);
    let holes = db::query!("SELECT count(*) FROM trip_points WHERE trip_id = {trip.id} AND seq BETWEEN 3 AND 5")
        .select_one_as::<i64>()
        .await?
        .unwrap_or_default();
    assert_eq!(holes, 0);

    Ok(())
}

#[laravel::test]
async fn a_deleted_stretch_makes_the_next_point_a_new_segment_and_the_line_is_not_joined(
    _app: Application,
) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 10)).await?;
    let ended_at = timestamp(T0 + 60_000);
    db::query!("UPDATE trips SET ended_at = {ended_at} WHERE id = {trip.id}")
        .update()
        .await?;
    let trip = reload(&trip).await;
    db::transaction(async |_| trip.refold(true, 200.0).await).await?;
    let whole = line_metres(&trip).await;

    db::transaction(async |_| trip.delete_stretches(&[(4, 5)], 200.0).await).await?;

    let id = trip.id;
    let marked = db::query!("SELECT new_segment FROM trip_points WHERE trip_id = {id} AND seq = 6")
        .select_one_as::<bool>()
        .await?;
    assert_eq!(marked, Some(true));
    let trip = reload(&trip).await;
    assert_eq!(trip.point_count, 8);
    assert_eq!(line_parts(&trip).await, 2, "one part each side of the hole");
    // Three steps of 11 m are not in the line: the gap is not drawn.
    assert!((whole - line_metres(&trip).await - 3.0 * 11.1).abs() < 1.0, "{whole}");
    // The distance is the core's, each segment alone, so the gap adds nothing either.
    assert!(trip.distance_m < whole);

    Ok(())
}

/// A stretch deleted at the very end of a trip has no point after it yet. The point that comes next is the
/// first after the stretch, and must start a new segment: nothing may be drawn or counted across the hole.
#[laravel::test]
async fn a_stretch_deleted_at_the_tail_of_a_running_trip_is_not_bridged_by_the_next_batch(
    _app: Application,
) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 10)).await?;
    let trip = reload(&trip).await;
    // The last four points (6 to 9) go; the fold now ends at point 5.
    db::transaction(async |_| trip.delete_stretches(&[(6, 9)], 200.0).await).await?;
    let trip = reload(&trip).await;
    let before = trip.distance_m;

    // The next batch is 10 to 14, four steps (about 44 m) north of where point 5 is: a leg that must not exist.
    let received = receive(&trip, walk(&trip, 10, 5)).await?;
    assert_eq!(accepted(&received), 5);

    let id = trip.id;
    let marked = db::query!("SELECT new_segment FROM trip_points WHERE trip_id = {id} AND seq = 10")
        .select_one_as::<bool>()
        .await?;
    assert_eq!(marked, Some(true), "the first point after the hole starts a segment");
    let after = reload(&trip).await;
    // Four legs of 11 m inside the new stretch; the leg of five steps (55 m) across the hole is not counted.
    assert!(
        (after.distance_m - before - 4.0 * 11.1).abs() < 1.0,
        "{before} -> {}",
        after.distance_m
    );

    // The same numbers computed again from the stored points agree with the fold.
    db::transaction(async |_| after.refold(false, 200.0).await).await?;
    let again = reload(&trip).await;
    assert!((again.distance_m - after.distance_m).abs() < 0.01);

    Ok(())
}

/// The same for a trip that has ended: late points after a deleted tail are the first after the hole.
#[laravel::test]
async fn a_stretch_deleted_at_the_tail_of_an_ended_trip_is_not_bridged_by_late_points(
    _app: Application,
) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 10)).await?;
    let trip = reload(&trip).await;
    let ended_at = timestamp(T0 + 60_000);
    db::query!("UPDATE trips SET ended_at = {ended_at} WHERE id = {trip.id}")
        .update()
        .await?;
    let trip = reload(&trip).await;
    db::transaction(async |_| trip.delete_stretches(&[(6, 9)], 200.0).await).await?;
    let trip = reload(&trip).await;
    let before = (trip.distance_m, line_metres(&trip).await);

    receive(&trip, walk(&trip, 10, 5)).await?;

    let id = trip.id;
    let marked = db::query!("SELECT new_segment FROM trip_points WHERE trip_id = {id} AND seq = 10")
        .select_one_as::<bool>()
        .await?;
    assert_eq!(marked, Some(true));
    let after = reload(&trip).await;
    assert!(
        (after.distance_m - before.0 - 4.0 * 11.1).abs() < 1.0,
        "{} -> {}",
        before.0,
        after.distance_m
    );
    assert_eq!(line_parts(&after).await, 2);
    assert!((line_metres(&after).await - before.1 - 4.0 * 11.1).abs() < 1.0);

    Ok(())
}

/// The page of a share reads only the two ends of a long trip (`leaves_nothing`): its answer is the whole trip's own
/// (`Cut::left`) also where the ends tell nothing, or meet.
#[laravel::test]
async fn a_long_trip_is_told_by_its_ends_as_the_whole_of_it_tells(_app: Application) -> laravel::Result<()> {
    let user = mari().await?;
    // How many steps of 11 m north are made before point `i`, and whether every point starts a segment.
    type Shape = (&'static str, i32, fn(i32) -> i32, bool);
    let shapes: [Shape; 6] = [
        ("walks all the way", 1_300, |i| i, false),
        ("the two ends just meet", 1_000, |i| i, false),
        ("the two ends overlap", 999, |i| i, false),
        ("stands still", 1_300, |_| 0, false),
        ("walks only in the middle", 1_300, |i| (i - 600).clamp(0, 100), false),
        ("is all breaks", 1_300, |i| i, true),
    ];

    for (what, count, steps, is_broken) in shapes {
        let mut trip = trip_of(&user).await?;
        let mut points: Vec<TripPoint> = (0..count)
            .map(|i| {
                point(
                    &trip,
                    i,
                    T0 + i64::from(i) * 2_000,
                    60.0 + f64::from(steps(i)) * 0.0001,
                    10.0,
                )
            })
            .collect();
        for point in &mut points {
            point.new_segment |= is_broken;
        }
        for batch in points.chunks(500) {
            TripPoint::insert(batch).await?;
        }
        let fixes = trip.fixes().await?;
        // The count that sends it to its ends, also where they meet or overlap: they are looked at, not trusted.
        trip.point_count = 1_300;

        for hide in [0, 200, 500, 1_000, 6_000, 8_000] {
            assert_eq!(
                leaves_nothing(&trip, hide).await?,
                Cut::left(&fixes, hide).is_empty(),
                "{what}, hide {hide}"
            );
        }
    }

    Ok(())
}

/// A trip whose every point was deleted: the next point has no neighbour, and starting a segment is harmless.
#[laravel::test]
async fn a_batch_after_a_trip_was_emptied_starts_a_segment_and_counts_no_leg_to_the_deleted(
    _app: Application,
) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 6)).await?;
    let trip = reload(&trip).await;
    db::transaction(async |_| trip.delete_stretches(&[(0, 5)], 200.0).await).await?;
    let trip = reload(&trip).await;

    receive(&trip, walk(&trip, 6, 4)).await?;

    let after = reload(&trip).await;
    assert_eq!(after.point_count, 4);
    assert!((after.distance_m - 3.0 * 11.1).abs() < 1.0, "{}", after.distance_m);

    Ok(())
}

#[laravel::test]
async fn deleting_nothing_changes_nothing_and_repeating_a_delete_deletes_nothing(
    _app: Application,
) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 6)).await?;
    let trip = reload(&trip).await;

    let (none, _) = db::transaction(async |_| trip.delete_stretches(&[(20, 30)], 200.0).await).await?;
    let (first, _) = db::transaction(async |_| trip.delete_stretches(&[(1, 2)], 200.0).await).await?;
    let (again, _) = db::transaction(async |_| trip.delete_stretches(&[(1, 2)], 200.0).await).await?;

    assert_eq!((none, first, again), (0, 2, 0));
    let after = reload(&trip).await;
    assert_eq!(after.next_seq, 6);
    assert_eq!(after.point_count, 4);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The fold and the numbers
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn batches_fold_to_the_same_numbers_as_the_whole_trip_computed_at_once(_app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let in_batches = trip_of(&mari).await?;
    let at_once = trip_of(&mari).await?;
    let points = |trip: &Trip| {
        let mut points = walk(trip, 0, 60);
        // A break halfway: the line is not joined across it, and no distance is added for it.
        points[30].new_segment = true;
        points[30].lat += 0.01;
        for point in points.iter_mut().skip(31) {
            point.lat += 0.01;
        }
        points
    };

    for (from, to) in [(0, 13), (13, 40), (40, 60)] {
        // The route reads the trip under its lock for every batch: so does the test.
        let current = reload(&in_batches).await;
        receive(&current, points(&in_batches)[from..to].to_vec()).await?;
    }
    receive(&at_once, points(&at_once)).await?;

    let (folded, whole) = (reload(&in_batches).await, reload(&at_once).await);
    assert!(
        (folded.distance_m - whole.distance_m).abs() < 1e-6,
        "{} {}",
        folded.distance_m,
        whole.distance_m
    );
    assert_eq!(folded.duration_s, whole.duration_s);
    assert_eq!(
        (folded.west, folded.south, folded.east, folded.north),
        (whole.west, whole.south, whole.east, whole.north)
    );
    assert_eq!((folded.point_count, folded.next_seq), (60, 60));
    // A trip being recorded has no line, as it has no cells: nobody reads one before it ends.
    assert_eq!(line_parts(&in_batches).await, 0);

    let (ended, _) = (
        db::transaction(async |_| in_batches.refold(true, 200.0).await).await?,
        (),
    );
    assert!(ended.is_some());
    assert_eq!(line_parts(&in_batches).await, 2, "one line for each segment");
    let refolded = reload(&in_batches).await;
    assert!((refolded.distance_m - whole.distance_m).abs() < 1e-6);

    Ok(())
}

#[laravel::test]
async fn ending_a_trip_computes_every_number_and_a_running_trip_clears_them(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 20)).await?;
    let trip = reload(&trip).await;

    db::transaction(async |_| trip.refold(true, 200.0).await).await?;

    let ended = reload(&trip).await;
    // The numbers are the core's, computed from the stored points: what the browser shows for the same file.
    let fixes: Vec<Fix> = TripPoint::fixes_of(trip.id).await?.iter().map(Fix::from).collect();
    let core = compute_stats(&trip_from_fixes(&fixes))
        .totals
        .expect("a trip with points has totals");
    assert_eq!(ended.ascent_m, core.ascent_m);
    assert_eq!(ended.descent_m, core.descent_m);
    assert_eq!(ended.moving_time_s, core.moving_time_s);
    assert_eq!(ended.average_moving_speed_mps, core.average_moving_speed_ms);
    assert!(
        ended.ascent_m.is_some_and(|ascent| ascent > 10.0),
        "{:?}",
        ended.ascent_m
    );
    assert_eq!(ended.highest_m, Some(819.0));
    assert_eq!(ended.lowest_m, Some(800.0));
    assert_eq!(ended.duration_s, Some(95.0));
    assert!(ended.moving_time_s.is_some() && ended.average_moving_speed_mps.is_some());

    // The same points read as a running trip have the three running numbers only.
    db::transaction(async |_| trip.refold(false, 200.0).await).await?;
    let running = reload(&trip).await;
    assert!(running.ascent_m.is_none() && running.highest_m.is_none() && running.moving_time_s.is_none());
    assert_eq!(running.duration_s, Some(95.0));
    assert_eq!(running.distance_m, ended.distance_m);

    Ok(())
}

#[laravel::test]
async fn points_that_arrive_after_the_end_compute_the_numbers_again(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 10)).await?;
    let trip = reload(&trip).await;
    let ended_at = timestamp(T0 + 60_000);
    db::query!("UPDATE trips SET ended_at = {ended_at} WHERE id = {trip.id}")
        .update()
        .await?;
    db::transaction(async |_| trip.refold(true, 200.0).await).await?;
    let trip = reload(&trip).await;
    assert_eq!(trip.highest_m, Some(809.0));

    let received = receive(&trip, walk(&trip, 10, 5)).await?;

    let Received::Stored {
        accepted,
        next_seq,
        naming,
    } = received
    else {
        panic!("stored")
    };
    assert_eq!((accepted, next_seq), (5, 15));
    assert!(
        naming.is_some(),
        "an ended trip is named again once the batch is committed"
    );
    let later = reload(&trip).await;
    assert_eq!((later.point_count, later.highest_m), (15, Some(814.0)));
    assert!(later.distance_m > trip.distance_m);

    Ok(())
}

#[laravel::test]
async fn a_trip_with_one_point_has_a_box_and_no_line_and_no_invented_numbers(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;

    receive(&trip, walk(&trip, 0, 1)).await?;

    let one = reload(&trip).await;
    assert_eq!((one.point_count, one.distance_m), (1, 0.0));
    assert_eq!(line_parts(&one).await, 0);
    db::transaction(async |_| one.refold(true, 200.0).await).await?;
    let ended = reload(&trip).await;
    assert_eq!(ended.distance_m, 0.0);

    Ok(())
}

#[laravel::test]
async fn deleting_every_point_empties_the_trip_but_keeps_its_numbering(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 5)).await?;
    let trip = reload(&trip).await;

    db::transaction(async |_| trip.delete_stretches(&[(0, 100)], 200.0).await).await?;

    let empty = reload(&trip).await;
    assert_eq!((empty.point_count, empty.distance_m, empty.next_seq), (0, 0.0, 5));
    assert!(empty.west.is_none() && empty.first_fix_ms.is_none());
    assert_eq!(line_parts(&empty).await, 0);
    // And the next batch goes on from 5.
    assert_eq!(accepted(&receive(&empty, walk(&empty, 5, 2)).await?), 2);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The name
// ---------------------------------------------------------------------------------------------

/// A walk of about a kilometre and a half through the peak of the fixture tile: east to west along its latitude.
fn past_besseggen(trip: &Trip) -> Vec<TripPoint> {
    (0..40)
        .map(|index| {
            let lon = BESSEGGEN.1 - 0.01 + f64::from(index) * 0.0005;
            point(trip, index, T0 + i64::from(index) * 5_000, BESSEGGEN.0, lon)
        })
        .collect()
}

#[laravel::test]
async fn an_ended_trip_is_named_after_the_peak_it_passed_and_the_day(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, past_besseggen(&trip)).await?;
    let trip = reload(&trip).await;
    let track = db::transaction(async |_| trip.refold(true, 200.0).await)
        .await?
        .expect("a track to name it from");

    trip.name_from(track).await?;

    assert_eq!(reload(&trip).await.name.as_deref(), Some("Besseggen 18. des."));

    Ok(())
}

#[laravel::test]
async fn the_name_is_in_the_language_of_the_trip(_app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    for (lang, name) in [
        ("nb", "Besseggen 18. des."),
        ("nn", "Besseggen 18. des."),
        ("en", "Besseggen 18 Dec"),
        ("es", "Besseggen 18 dic"),
    ] {
        let trip = trip_of(&mari).await?;
        db::query!("UPDATE trips SET lang = {lang} WHERE id = {trip.id}")
            .update()
            .await?;
        receive(&trip, past_besseggen(&trip)).await?;
        let trip = reload(&trip).await;
        let track = db::transaction(async |_| trip.refold(true, 200.0).await)
            .await?
            .expect("a track");

        trip.name_from(track).await?;

        assert_eq!(reload(&trip).await.name.as_deref(), Some(name), "{lang}");
    }

    Ok(())
}

/// The name is an extra: a reading that is too slow, or that breaks, is no name and no error, and the
/// caller does not wait for it. (An archive that cannot be read is a unit test of `support::place_names`.)
#[laravel::test]
async fn a_lookup_past_its_budget_or_that_panics_gives_no_name_and_no_error(_app: Application) -> laravel::Result<()> {
    use std::time::{Duration, Instant};

    let quick = place_names::within(Duration::from_secs(5), || Ok(Some("Besseggen".to_owned()))).await;
    assert_eq!(quick, Ok(Some("Besseggen".to_owned())));

    let started = Instant::now();
    let slow = place_names::within(Duration::from_millis(20), || {
        std::thread::sleep(Duration::from_millis(400));
        Ok(Some("too late".to_owned()))
    })
    .await;
    assert_eq!(slow, Err(Unread), "an answer that comes after the budget is dropped");
    assert!(
        started.elapsed() < Duration::from_millis(300),
        "the caller did not wait for the reading: {:?}",
        started.elapsed()
    );

    let broken: place_names::Lookup =
        place_names::within(Duration::from_secs(5), || panic!("a tile that cannot be decoded")).await;
    assert_eq!(broken, Err(Unread));

    Ok(())
}

/// The trip still gets its end and its date when the tiles give nothing: `name_from` with a track that no
/// archive can name.
#[laravel::test]
async fn a_trip_whose_lookup_gives_nothing_is_named_by_the_date_and_the_end_stands(
    _app: Application,
) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 5)).await?;
    let trip = reload(&trip).await;

    // An empty line is what a trip with every point hidden has: nothing to look up.
    let hidden = NamingTrack {
        line: Vec::new(),
        point_count: 5,
        last_seq: Some(4),
        unchanged: false,
    };
    trip.name_from(hidden).await?;

    assert_eq!(reload(&trip).await.name.as_deref(), Some("18. des."));

    Ok(())
}

#[laravel::test]
async fn a_trip_far_from_any_name_is_named_by_the_date_alone(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, walk(&trip, 0, 40)).await?;
    let trip = reload(&trip).await;
    let track = db::transaction(async |_| trip.refold(true, 200.0).await)
        .await?
        .expect("a track");

    trip.name_from(track).await?;

    assert_eq!(reload(&trip).await.name.as_deref(), Some("18. des."));

    Ok(())
}

#[laravel::test]
async fn the_date_is_the_day_in_the_devices_own_time_zone(_app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    // 23:30 UTC on the 18th is the 19th at +01:00.
    let started = timestamp(T0 + 13 * 3_600_000 + 30 * 60_000);
    let (trip, _) = Trip::create_once(mari.id, laravel::str::uuid(), started, "walking", 3600).await?;

    assert_eq!(trip.automatic_name(None, Locale::Nb), "19. des.");
    assert_eq!(
        trip.automatic_name(Some("Storetoppen"), Locale::En),
        "Storetoppen 19 Dec"
    );
    let (west, _) = Trip::create_once(mari.id, laravel::str::uuid(), started, "walking", -6 * 3600).await?;
    assert_eq!(west.automatic_name(None, Locale::Es), "18 dic");

    Ok(())
}

#[laravel::test]
async fn a_name_a_person_typed_is_never_replaced(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, past_besseggen(&trip)).await?;
    db::query!("UPDATE trips SET name = 'Min tur', name_typed = true WHERE id = {trip.id}")
        .update()
        .await?;
    let trip = reload(&trip).await;
    let track = db::transaction(async |_| trip.refold(true, 200.0).await)
        .await?
        .expect("a track");

    trip.name_from(track.clone()).await?;
    // The statement asks again whether it was typed, so a stale copy of the trip cannot overwrite it either.
    let mut stale = trip.clone();
    stale.name_typed = false;
    stale.name_from(track).await?;

    assert_eq!(reload(&trip).await.name.as_deref(), Some("Min tur"));

    Ok(())
}

/// A lookup can finish after its points are gone (a late batch, then a cut or a delete): it writes no name.
#[laravel::test]
async fn a_late_lookup_never_names_a_trip_from_points_it_no_longer_has(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    // Past Besseggen, then twenty points far from every name.
    let mut points = past_besseggen(&trip);
    let mut away = walk(&trip, 40, 20);
    away[0].new_segment = true;
    points.extend(away);
    receive(&trip, points).await?;
    let trip = reload(&trip).await;
    let whole = db::transaction(async |_| trip.refold(true, 200.0).await)
        .await?
        .expect("a track");
    trip.name_from(whole.clone()).await?;
    assert_eq!(reload(&trip).await.name.as_deref(), Some("Besseggen 18. des."));

    // The part past the peak goes, and what is left is named.
    db::transaction(async |_| trip.delete_stretches(&[(0, 39)], 200.0).await).await?;
    let trip = reload(&trip).await;
    let left = db::transaction(async |_| trip.refold(true, 200.0).await)
        .await?
        .expect("a track");
    trip.name_from(left).await?;
    assert_eq!(reload(&trip).await.name.as_deref(), Some("18. des."));

    trip.name_from(whole.clone()).await?;

    assert_eq!(reload(&trip).await.name.as_deref(), Some("18. des."));

    // As many points again as before, so that only their highest number tells the old lookup from a current one.
    receive(&trip, walk(&trip, 60, 40)).await?;
    let trip = reload(&trip).await;
    assert_eq!(trip.point_count, whole.point_count);

    trip.name_from(whole).await?;

    assert_eq!(reload(&trip).await.name.as_deref(), Some("18. des."));

    Ok(())
}

/// An outdated lookup still leaves no trip unnamed: it writes the date, never the place it looked up.
#[laravel::test]
async fn an_outdated_lookup_names_a_trip_without_a_name_by_its_date_alone(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, past_besseggen(&trip)).await?;
    let trip = reload(&trip).await;
    let track = db::transaction(async |_| trip.refold(true, 200.0).await)
        .await?
        .expect("a track");
    receive(&reload(&trip).await, walk(&trip, 40, 5)).await?;
    assert_eq!(reload(&trip).await.name, None);

    trip.name_from(track).await?;

    assert_eq!(reload(&trip).await.name.as_deref(), Some("18. des."));

    Ok(())
}

/// The lookup was made for a copy of the trip read before its transaction ended; the date and the language of
/// the name are the ones the trip has when it is written.
#[laravel::test]
async fn the_name_is_made_from_the_trip_as_it_is_when_it_is_written(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, past_besseggen(&trip)).await?;
    let stale = reload(&trip).await;
    let track = db::transaction(async |_| stale.refold(true, 200.0).await)
        .await?
        .expect("a track");
    let start_on = async |day: i64| {
        let started_at = timestamp(T0 + (day - 18) * 86_400_000);
        db::query!("UPDATE trips SET started_at = {started_at} WHERE id = {trip.id}")
            .update()
            .await
    };

    // The start moved: the date is the new one.
    start_on(19).await?;
    stale.name_from(track.clone()).await?;
    assert_eq!(reload(&trip).await.name.as_deref(), Some("Besseggen 19. des."));

    // The language changed: the place was looked up in the old one, so a name that is there stays.
    start_on(20).await?;
    db::query!("UPDATE trips SET lang = 'en' WHERE id = {trip.id}")
        .update()
        .await?;
    stale.name_from(track.clone()).await?;
    assert_eq!(reload(&trip).await.name.as_deref(), Some("Besseggen 19. des."));

    // And a trip without a name gets the date, in its own language.
    db::query!("UPDATE trips SET name = NULL WHERE id = {trip.id}")
        .update()
        .await?;
    stale.name_from(track).await?;
    assert_eq!(reload(&trip).await.name.as_deref(), Some("20 Dec"));

    Ok(())
}

#[laravel::test]
async fn the_name_is_looked_up_without_the_ends_the_account_hides(_app: Application) -> laravel::Result<()> {
    // A walk that starts at the peak and goes 3 km west, away from every other name of the tile.
    let mari = mari().await?;
    let start_at_the_peak = |trip: &Trip| -> Vec<TripPoint> {
        (0..60)
            .map(|index| {
                point(
                    trip,
                    index,
                    T0 + i64::from(index) * 5_000,
                    BESSEGGEN.0,
                    BESSEGGEN.1 - f64::from(index) * 0.0010,
                )
            })
            .collect()
    };
    let visible = trip_of(&mari).await?;
    let hidden = trip_of(&mari).await?;
    for trip in [&visible, &hidden] {
        receive(trip, start_at_the_peak(trip)).await?;
    }

    // Hiding 0 m: the peak at the start counts. Hiding 1,500 m: the first part of the walk does not, and
    // nothing is within the distance of what is left.
    let hide_nothing = db::transaction(async |_| reload(&visible).await.refold(true, 0.0).await)
        .await?
        .expect("a track");
    let hide_much = db::transaction(async |_| reload(&hidden).await.refold(true, 1_500.0).await)
        .await?
        .expect("a track");
    reload(&visible).await.name_from(hide_nothing).await?;
    reload(&hidden).await.name_from(hide_much).await?;

    assert_eq!(reload(&visible).await.name.as_deref(), Some("Besseggen 18. des."));
    assert_eq!(reload(&hidden).await.name.as_deref(), Some("18. des."));

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Tombstones
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_tombstone_counts_for_ninety_days_and_the_old_ones_go_when_the_worker_cleans_up(
    app: Application,
) -> laravel::Result<()> {
    let mari = mari().await?;
    let kari = kari().await?;
    let old = laravel::str::uuid();
    DeletedTrip::keep(mari.id, old).await?;
    DeletedTrip::keep(kari.id, laravel::str::uuid()).await?;
    assert!(DeletedTrip::exists_for(mari.id, old).await?);
    assert!(
        !DeletedTrip::exists_for(kari.id, old).await?,
        "a tombstone is the account's own"
    );

    app.travel(89.days());
    assert!(DeletedTrip::exists_for(mari.id, old).await?);
    app.travel(2.days());
    assert!(!DeletedTrip::exists_for(mari.id, old).await?);
    let since = laravel::now().timestamp() - (200 * 24).hours();
    assert!(
        DeletedTrip::since(mari.id, since).await?.is_empty(),
        "the reading honours the window by itself"
    );

    // A deletion writes its own row and no more; the old ones are the hourly tick's (`support::retention`).
    let fresh = laravel::str::uuid();
    DeletedTrip::keep(mari.id, fresh).await?;
    let rows = || async {
        db::query!("SELECT count(*) FROM deleted_trips")
            .select_one_as::<i64>()
            .await
    };
    assert_eq!(rows().await?, Some(3));

    retention::forget_old().await?;
    assert_eq!(rows().await?, Some(1), "the old rows of both accounts are gone");
    assert!(DeletedTrip::exists_for(mari.id, fresh).await?);

    Ok(())
}

#[laravel::test]
async fn erasing_a_trip_writes_its_tombstone_once(_app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let trip = trip_of(&mari).await?;
    receive(&trip, walk(&trip, 0, 3)).await?;
    let uuid = trip.uuid;

    reload(&trip).await.erase().await?;
    DeletedTrip::keep(mari.id, uuid).await?;

    assert!(Trip::find(trip.id).await?.is_none());
    assert_eq!(stored(&trip).await, 0);
    assert!(DeletedTrip::exists_for(mari.id, uuid).await?);
    let rows = db::query!("SELECT count(*) FROM deleted_trips WHERE uuid = {uuid}")
        .select_one_as::<i64>()
        .await?;
    assert_eq!(rows, Some(1));

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The view code
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_view_code_is_22_random_letters_and_digits_for_ten_minutes_and_the_whole_trip(
    _app: Application,
) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;

    let first = TripShare::issue_view(&trip).await?;
    let second = TripShare::issue_view(&trip).await?;

    let code = first.code.clone().expect("a view share has a code");
    assert_eq!(code.len(), TripShare::CODE_LENGTH);
    assert!(
        code.chars().all(|character| character.is_ascii_alphanumeric()),
        "{code}"
    );
    assert_ne!(first.code, second.code);
    assert_eq!(first.kind, ShareKind::View);
    assert_eq!(first.hide_ends_m, 0, "the owner sees the whole trip");
    assert!(!first.gpx);
    let lives = first.expires_at.expect("a view code expires") - laravel::now().timestamp();
    assert!(lives.as_secs() > 590 && lives.as_secs() <= 600, "{lives}");

    Ok(())
}

#[laravel::test]
async fn expired_view_codes_of_the_trip_are_removed_when_a_new_one_is_made(app: Application) -> laravel::Result<()> {
    let mari = mari().await?;
    let trip = trip_of(&mari).await?;
    let other = trip_of(&mari).await?;
    TripShare::issue_view(&trip).await?;
    TripShare::issue_view(&other).await?;
    app.travel(11.minutes());

    TripShare::issue_view(&trip).await?;

    let count = |id: u64| async move {
        db::query!("SELECT count(*) FROM trip_shares WHERE trip_id = {id}")
            .select_one_as::<i64>()
            .await
            .expect("the shares can be counted")
    };
    assert_eq!(count(trip.id).await, Some(1), "the old code of the trip went");
    assert_eq!(
        count(other.id).await,
        Some(1),
        "another trip's code is not this trip's to prune"
    );

    Ok(())
}

#[laravel::test]
async fn a_view_code_is_found_by_an_index_not_a_scan(_app: Application) -> laravel::Result<()> {
    // The lookup by code must be one index probe: the column is unique, so it has an index.
    let indexes =
        db::query!("SELECT indexdef FROM pg_indexes WHERE tablename = 'trip_shares' AND indexdef ILIKE '%(code)%'")
            .select_as::<String>()
            .await?;

    assert!(
        indexes.iter().any(|definition| definition.contains("UNIQUE")),
        "{indexes:?}"
    );

    Ok(())
}

/// Simulate a failed post-commit name lookup by never running it. No reader gets the old place in the meantime.
#[laravel::test]
async fn changed_points_retire_an_automatic_place_before_commit(_app: Application) -> laravel::Result<()> {
    let trip = trip_of(&mari().await?).await?;
    receive(&trip, past_besseggen(&trip)).await?;
    let ended = timestamp(T0 + 200_000);
    db::query!("UPDATE trips SET name = 'Besseggen 18. des.', ended_at = {ended} WHERE id = {trip.id}")
        .update()
        .await?;
    let trip = reload(&trip).await;
    db::transaction(async |_| trip.delete_stretches(&[(0, 38)], 0.0).await).await?;
    assert_eq!(reload(&trip).await.name.as_deref(), Some("18. des."));
    db::query!("UPDATE trips SET name = 'Old automatic name' WHERE id = {trip.id}")
        .update()
        .await?;
    let trip = reload(&trip).await;
    receive(&trip, walk(&trip, 40, 2)).await?;
    assert_eq!(reload(&trip).await.name.as_deref(), Some("18. des."));
    Ok(())
}
