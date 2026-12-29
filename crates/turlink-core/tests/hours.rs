//! Local hours preserve the measurements of an ordinary walk, excluding drives and cuts.
use turlink_core::{
    Fix, compute_stats,
    hours::{Sensors, walk_hours},
    trip_from_fixes,
};

fn line(count: usize) -> Vec<Fix> {
    (0..count)
        .map(|i| Fix {
            lat: 60.0 + i as f64 * 0.0001,
            lon: 10.0,
            ele: None,
            time_ms: i as i64 * 10_000,
            new_segment: false,
        })
        .collect()
}

fn counts(steps: &[Option<i32>]) -> Vec<Sensors> {
    steps.iter().map(|&steps| Sensors { steps, speed_ms: None }).collect()
}

#[test]
fn sparse_steps_belong_to_the_first_reading_and_reset_after_a_cut_or_reset() {
    let mut fixes = line(9);
    fixes[6].new_segment = true;
    let sensors = counts(&[
        Some(300),
        None,
        Some(305),
        Some(305),
        Some(2),
        Some(4),
        Some(89),
        None,
        Some(100),
    ]);
    for offset in [-3600, 3600] {
        for fix in &mut fixes {
            fix.time_ms += 86_395_000 - i64::from(offset) * 1000;
        }
        let rows = walk_hours(&fixes, &sensors, offset);
        assert_eq!(rows.len(), 2);
        assert_eq!(
            (rows[0].local_hour, rows[0].steps, rows[0].moving_s),
            (23, Some(5), 10.0)
        );
        assert_eq!(
            (rows[1].local_hour, rows[1].steps, rows[1].moving_s),
            (24, Some(13), 60.0)
        );
        for fix in &mut fixes {
            fix.time_ms -= 86_395_000 - i64::from(offset) * 1000;
        }
    }
}

#[test]
fn known_zero_and_unknown_have_different_answers() {
    let mut fixes = line(2);
    let first = walk_hours(&fixes, &[], 0)[0];
    assert_eq!((first.steps, first.ascent_m, first.highest_m), (None, None, None));
    for fix in &mut fixes {
        fix.ele = Some(-5.0);
    }
    let measured = walk_hours(&fixes, &counts(&[Some(100); 2]), 0)[0];
    assert_eq!(
        (measured.steps, measured.ascent_m, measured.highest_m),
        (Some(0), Some(0.0), Some(-5.0))
    );
}

#[test]
fn a_drive_at_either_end_or_over_a_pass_in_the_middle_leaves_no_rise_or_steps() {
    for start in [0, 4, 8] {
        let mut fixes = line(13);
        let mut sensors = counts(&(0..13).map(|i| Some(i * 5)).collect::<Vec<_>>());
        for fix in &mut fixes {
            fix.ele = Some(10.0);
        }
        fixes[start + 2].ele = Some(3000.0);
        for sensor in &mut sensors[start + 1..=start + 4] {
            sensor.speed_ms = Some(9.0);
        }
        let row = walk_hours(&fixes, &sensors, 0)[0];
        assert_eq!(
            (row.moving_s, row.steps, row.ascent_m, row.highest_m),
            (80.0, Some(40), Some(0.0), Some(10.0))
        );
        assert!((row.distance_m - 89.0).abs() < 0.2);
    }
    assert!(
        walk_hours(
            &line(4),
            &[Sensors {
                speed_ms: Some(8.0),
                steps: None
            }; 4],
            0
        )
        .is_empty()
    );
}

#[test]
fn the_walk_still_adds_up_across_an_hour_a_pause_and_a_break() {
    let mut fixes = line(850);
    for (i, fix) in fixes.iter_mut().enumerate() {
        fix.ele = (!i.is_multiple_of(7)).then_some(50.0 + (i % 71) as f64);
        if (370..410).contains(&i) {
            fix.lat = 60.037;
        }
    }
    fixes[600].new_segment = true;
    let totals = compute_stats(&trip_from_fixes(&fixes)).totals.unwrap();
    let rows = walk_hours(&fixes, &[], 0);
    assert_eq!(rows.len(), 3);
    assert!(totals.pause_time_s.unwrap() > 0.0);
    assert!((rows.iter().map(|r| r.distance_m).sum::<f64>() - totals.distance_m).abs() < 1e-6);
    assert_eq!(
        rows.iter().map(|r| r.moving_s).sum::<f64>(),
        totals.moving_time_s.unwrap()
    );
    assert!((rows.iter().filter_map(|r| r.ascent_m).sum::<f64>() - totals.ascent_m.unwrap()).abs() < 1e-6);
    assert_eq!(
        rows.iter().filter_map(|r| r.highest_m).reduce(f64::max),
        totals.highest_m
    );
}

#[test]
fn time_gaps_do_not_create_empty_hours_or_negative_time() {
    for n in [0, 1] {
        assert!(walk_hours(&line(n), &[], 0).is_empty());
    }
    let mut fixes = line(3);
    fixes[0].time_ms = 20_000;
    fixes[2].time_ms = 200_000_000_000;
    assert_eq!(walk_hours(&fixes[..2], &[], 0)[0].moving_s, 0.0);
    assert_eq!(walk_hours(&fixes, &[], 0).len(), 1);
}

#[test]
fn a_clock_reversal_cannot_count_the_same_moving_seconds_twice() {
    let mut fixes = line(5);
    for (fix, time) in fixes.iter_mut().zip([0, 10_000, 5_000, 10_000, 20_000]) {
        fix.time_ms = time;
    }
    let totals = compute_stats(&trip_from_fixes(&fixes)).totals.unwrap();
    let hours = walk_hours(&fixes, &[], 0);
    assert_eq!(totals.moving_time_s, Some(20.0));
    assert_eq!(hours[0].moving_s, totals.moving_time_s.unwrap());
}

#[test]
fn a_drive_requires_more_than_the_limit_for_at_least_thirty_seconds() {
    let mut fixes = line(4);
    let fast = [Sensors {
        speed_ms: Some(7.0),
        steps: None,
    }; 4];
    let threshold = [Sensors {
        speed_ms: Some(25.0 / 3.6),
        steps: None,
    }; 4];
    assert_eq!(walk_hours(&fixes, &threshold, 0)[0].moving_s, 30.0);
    assert!(walk_hours(&fixes, &fast, 0).is_empty());
    fixes[3].time_ms -= 1;
    assert_eq!(walk_hours(&fixes, &fast, 0)[0].moving_s, 29.999);
}
