//! Editing a trip: each edit and its undo, the refusals, what an edit does to the numbers, and the one
//! property that matters most: **after any edit, the numbers are exactly those of measuring the
//! edited trip from scratch.** The editor remembers most of the last measurement (see
//! `turlink_core::edit`), so this is what keeps the remembering honest.

mod support;

use support::fixture;
use turlink_core::{EditError, Editor, Marks, Op, Point, Segment, Trip, Waypoint, compute_stats, parse_gpx, write_gpx};

#[test]
fn changing_details_and_places_keeps_geometry_measurements_and_undo_order() {
    let original = parse_gpx(
        br#"<gpx>
        <metadata><name>Rock &amp; roll</name><desc>Overview</desc></metadata>
        <wpt lat="60" lon="10"><ele>3.5</ele><name>Creek</name><desc>Spring</desc><sym>Water</sym></wpt>
        <trk><name>Other</name><desc>Fallback</desc><trkseg>
            <trkpt lat="60" lon="10"/><trkpt lat="60.01" lon="10"/>
        </trkseg></trk></gpx>"#,
    )
    .unwrap();
    assert_eq!(original.description.as_deref(), Some("Overview"));
    let mut editor = editor(&original);
    editor.set_details("  Støl & vann ", "First\n<view> & walk").unwrap();
    let mut point = original.waypoints[0].clone();
    point.name = Some("Elv <1>".into());
    editor.set_waypoint(0, Some(point)).unwrap();
    assert_eq!(editor.stats(), compute_stats(&original));
    let changed = editor.trip().clone();
    assert_eq!(changed.name.as_deref(), Some("Støl & vann"));
    assert_eq!(changed.waypoints[0].ele, Some(3.5));
    assert_eq!(changed.waypoints[0].sym.as_deref(), Some("Water"));
    let exported = write_gpx(&changed);
    assert!(exported.contains("<desc>First\n&lt;view&gt; &amp; walk</desc>"));
    assert!(exported.contains("<name>Elv &lt;1&gt;</name>"));
    assert_eq!(parse_gpx(exported.as_bytes()).unwrap(), changed);
    editor.apply(Op::Delete { at: 1 }).unwrap();
    editor.set_waypoint(0, None).unwrap();
    assert!(editor.trip().waypoints.is_empty());
    assert!(editor.undo());
    assert!(editor.undo());
    assert_eq!(editor.trip(), &changed);
    assert_eq!(editor.undo_all(), 2);
    assert_eq!(editor.trip(), &original);
    assert!(editor.redo());
    assert!(editor.redo());
    assert_eq!(editor.trip(), &changed);
}

#[test]
fn a_blank_route_can_have_details_and_places_before_drawing_and_bad_edits_leave_redo_alone() {
    let mut editor = Editor::blank();
    editor.set_details("", "  One line  ").unwrap();
    let point = Waypoint {
        lat: 90.0,
        lon: -180.0,
        name: Some("  Hut  ".into()),
        desc: None,
        sym: None,
        ele: None,
    };
    editor.set_waypoint(0, Some(point.clone())).unwrap();
    assert_eq!(editor.trip().waypoints[0].name.as_deref(), Some("Hut"));
    assert_eq!(parse_gpx(write_gpx(editor.trip()).as_bytes()).unwrap(), *editor.trip());
    assert!(editor.undo());
    assert_eq!(editor.set_waypoint(1, Some(point.clone())), Err(EditError::NoSuchPoint));
    assert_eq!(editor.set_waypoint(0, None), Err(EditError::NoSuchPoint));
    assert_eq!(
        editor.set_waypoint(0, Some(Waypoint { lat: f64::NAN, ..point })),
        Err(EditError::NotAPlace)
    );
    assert_eq!(editor.set_details(" ", "One line"), Err(EditError::Unchanged));
    assert!(editor.redo());
    editor.set_details("Only a title", "").unwrap();
    assert_eq!(editor.trip().description, None);
    assert_eq!(editor.steps(), (3, 0));
}

#[test]
fn a_track_description_fills_missing_metadata_and_an_import_keeps_its_last_point() {
    let trip = parse_gpx(
        br#"<gpx><metadata><desc> </desc></metadata>
        <trk><desc>A track</desc></trk><wpt lat="60" lon="9"><desc>Other</desc></wpt></gpx>"#,
    )
    .unwrap();
    assert_eq!(trip.description.as_deref(), Some("A track"));
    let mut editor = editor(&trip);
    assert_eq!(editor.set_waypoint(0, None), Err(EditError::LastPoint));
    assert_eq!(editor.trip(), &trip);
}

// ---------------------------------------------------------------------------------------------
// Building trips

#[test]
fn a_gesture_is_one_step_and_a_bad_last_point_preserves_the_trip_and_redo() {
    let original = trip_of(vec![walk(6, |_| 100.0), walk(5, |_| 95.0)]);
    let mut editor = editor(&original);
    let moved = |at| Op::Move {
        at,
        lon: 9.0,
        lat: 61.0,
        merge: false,
    };
    editor.gesture(&[moved(1), moved(7)]).unwrap();
    assert_eq!(editor.steps(), (1, 0));
    assert_numbers_are_a_full_measurement(&mut editor);
    let result = editor.trip().clone();
    assert!(editor.undo());
    assert_eq!(editor.trip(), &original);
    assert_eq!(editor.gesture(&[moved(2), moved(99)]), Err(EditError::NoSuchPoint));
    assert_eq!(editor.gesture(&[]), Err(EditError::Unchanged));
    assert_eq!(editor.steps(), (0, 1));
    assert_eq!(editor.trip(), &original);
    assert!(editor.redo());
    assert_eq!(editor.trip(), &result);
    assert_numbers_are_a_full_measurement(&mut editor);
}

/// Metres in a degree of latitude on the core's sphere, near enough for building a trip.
const DEGREE_M: f64 = 111_195.0;

/// A fix `north_m` and `east_m` metres from a point in Jotunheimen, with an optional height and a time in seconds.
fn fix(north_m: f64, east_m: f64, ele: Option<f64>, second: Option<i64>) -> Point {
    let mut point = Point::new(
        61.5 + north_m / DEGREE_M,
        8.8 + east_m / (DEGREE_M * 61.5_f64.to_radians().cos()),
    );
    point.ele = ele;
    point.time_ms = second.map(|second| 1_000_000_000 + second * 1000);
    point
}

/// A trip of these segments.
fn trip_of(segments: Vec<Vec<Point>>) -> Trip {
    Trip {
        segments: segments.into_iter().map(|points| Segment { points }).collect(),
        ..Trip::default()
    }
}

/// A walk of `count` fixes 10 m apart, 10 seconds apart, with heights from `height`.
fn walk(count: usize, height: impl Fn(usize) -> f64) -> Vec<Point> {
    (0..count)
        .map(|i| fix(i as f64 * 10.0, 0.0, Some(height(i)), Some(i as i64 * 10)))
        .collect()
}

fn editor(trip: &Trip) -> Editor {
    Editor::new(trip.clone()).expect("a trip with positions")
}

/// The point at `index` of the line (every segment's points in turn).
fn point_at(editor: &Editor, index: usize) -> Point {
    editor
        .trip()
        .segments
        .iter()
        .flat_map(|segment| segment.points.iter())
        .nth(index)
        .expect("a point there")
        .clone()
}

fn count(editor: &Editor) -> usize {
    editor.trip().segments.iter().map(|segment| segment.points.len()).sum()
}

/// The property: the editor's numbers are the numbers of measuring its trip afresh, to the last bit.
#[track_caller]
fn assert_numbers_are_a_full_measurement(editor: &mut Editor) {
    let expected = compute_stats(editor.trip());
    assert_eq!(editor.stats(), expected);
}

// ---------------------------------------------------------------------------------------------
// Each edit, and taking it back

#[test]
fn moving_a_point_keeps_its_time_and_height_and_marks_it() {
    let original = trip_of(vec![walk(5, |i| 100.0 + i as f64)]);
    let mut editor = editor(&original);
    let before = point_at(&editor, 2);

    editor
        .apply(Op::Move {
            at: 2,
            lon: 8.8001,
            lat: 61.5003,
            merge: false,
        })
        .unwrap();

    let moved = point_at(&editor, 2);
    assert_eq!((moved.lon, moved.lat), (8.8001, 61.5003));
    // The recorder's own values stay: they were measured at that moment, whatever the place.
    assert_eq!((moved.time_ms, moved.ele), (before.time_ms, before.ele));
    assert_eq!(moved.marks, Marks::MOVED);
    // Its neighbours are untouched and unmarked.
    for index in [0, 1, 3, 4] {
        assert_eq!(point_at(&editor, index), original.segments[0].points[index]);
    }
    assert_ne!(
        editor.stats().totals.unwrap().distance_m,
        compute_stats(&original).totals.unwrap().distance_m
    );
    assert_numbers_are_a_full_measurement(&mut editor);

    assert!(editor.undo());
    assert_eq!(editor.trip(), &original);
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.redo());
    assert_eq!(point_at(&editor, 2), moved);
}

#[test]
fn an_inserted_point_has_no_time_and_no_sensors_and_a_computed_marked_height() {
    let mut points = walk(4, |i| 100.0 + 10.0 * i as f64);
    points[1].hr = Some(120);
    points[2].hr = Some(130);
    let original = trip_of(vec![points]);
    let mut editor = editor(&original);

    // On the leg between the points 1 (110 m) and 2 (120 m), a quarter of the way along.
    let (a, b) = (point_at(&editor, 1), point_at(&editor, 2));
    let (lon, lat) = (a.lon + (b.lon - a.lon) * 0.25, a.lat + (b.lat - a.lat) * 0.25);
    editor.apply(Op::Insert { after: 1, lon, lat }).unwrap();

    assert_eq!(count(&editor), 5);
    let new = point_at(&editor, 2);
    assert_eq!((new.lon, new.lat), (lon, lat));
    assert_eq!(
        (new.time_ms, new.hr, new.cad, new.atemp, new.wtemp),
        (None, None, None, None, None)
    );
    assert!((new.ele.unwrap() - 112.5).abs() < 1e-6, "{:?}", new.ele);
    assert_eq!(new.marks, Marks::INSERTED.with(Marks::ELE_COMPUTED));
    // The neighbours are still the recorder's.
    assert_eq!(point_at(&editor, 1), original.segments[0].points[1]);
    assert_eq!(point_at(&editor, 3), original.segments[0].points[2]);
    assert_numbers_are_a_full_measurement(&mut editor);

    assert!(editor.undo());
    assert_eq!(editor.trip(), &original);
}

#[test]
fn an_inserted_point_has_no_height_when_a_neighbour_has_none() {
    let mut points = walk(3, |i| 100.0 + i as f64);
    points[2].ele = None;
    let mut editor = editor(&trip_of(vec![points]));
    let a = point_at(&editor, 1);
    editor
        .apply(Op::Insert {
            after: 1,
            lon: a.lon,
            lat: a.lat + 0.00003,
        })
        .unwrap();
    let new = point_at(&editor, 2);
    assert_eq!((new.ele, new.marks), (None, Marks::INSERTED));
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn moving_an_inserted_point_works_its_height_out_again_for_the_new_place() {
    let original = trip_of(vec![walk(4, |i| 100.0 + 10.0 * i as f64)]);
    let (a, b) = {
        let editor = editor(&original);
        (point_at(&editor, 1), point_at(&editor, 2))
    };
    let at = |share: f64| (a.lon + (b.lon - a.lon) * share, a.lat + (b.lat - a.lat) * share);

    // Inserted a quarter of the way along, then dragged to three quarters.
    let mut moved = editor(&original);
    let (lon, lat) = at(0.25);
    moved.apply(Op::Insert { after: 1, lon, lat }).unwrap();
    assert!((point_at(&moved, 2).ele.unwrap() - 112.5).abs() < 1e-6);
    let (lon, lat) = at(0.75);
    moved
        .apply(Op::Move {
            at: 2,
            lon,
            lat,
            merge: false,
        })
        .unwrap();

    // The result is what inserting it there in the first place gives: the same height to the last bit.
    let mut fresh = editor(&original);
    fresh.apply(Op::Insert { after: 1, lon, lat }).unwrap();
    let (got, wanted) = (point_at(&moved, 2), point_at(&fresh, 2));
    assert_eq!(got.ele.map(f64::to_bits), wanted.ele.map(f64::to_bits));
    assert!((got.ele.unwrap() - 117.5).abs() < 1e-6, "{:?}", got.ele);
    // Still a worked-out height, and now also a moved point.
    assert_eq!(got.marks, Marks::INSERTED.with(Marks::ELE_COMPUTED).with(Marks::MOVED));
    assert_numbers_are_a_full_measurement(&mut moved);

    // Taking the move back gives the height of the first place again.
    assert!(moved.undo());
    assert!((point_at(&moved, 2).ele.unwrap() - 112.5).abs() < 1e-6);
}

#[test]
fn nudging_an_inserted_point_keeps_its_height_a_fresh_working_out_at_every_step() {
    let original = trip_of(vec![walk(4, |i| 100.0 + 10.0 * i as f64)]);
    let mut editor = editor(&original);
    let (a, b) = (point_at(&editor, 1), point_at(&editor, 2));
    editor
        .apply(Op::Insert {
            after: 1,
            lon: a.lon + (b.lon - a.lon) * 0.25,
            lat: a.lat + (b.lat - a.lat) * 0.25,
        })
        .unwrap();
    let steps = editor.steps().0;

    // A run of nudges north along the leg, each joined to the one before.
    for share in [0.3, 0.4, 0.5, 0.6] {
        editor
            .apply(Op::Move {
                at: 2,
                lon: a.lon + (b.lon - a.lon) * share,
                lat: a.lat + (b.lat - a.lat) * share,
                merge: true,
            })
            .unwrap();
        let height = point_at(&editor, 2).ele.unwrap();
        assert!((height - (110.0 + 10.0 * share)).abs() < 1e-3, "{share}: {height}");
    }

    assert_eq!(editor.steps().0, steps + 1);
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn an_inserted_point_that_loses_the_neighbour_its_height_came_from_has_no_height_when_moved() {
    let mut points = walk(4, |i| 100.0 + 10.0 * i as f64);
    points[3].ele = None;
    let original = trip_of(vec![points]);
    let mut editor = editor(&original);
    let (a, b) = (point_at(&editor, 1), point_at(&editor, 2));
    // Inserted between 1 and 2 (both with heights), and then point 2 deleted: its new neighbour has no height.
    editor
        .apply(Op::Insert {
            after: 1,
            lon: a.lon + (b.lon - a.lon) * 0.5,
            lat: a.lat + (b.lat - a.lat) * 0.5,
        })
        .unwrap();
    editor.apply(Op::Delete { at: 3 }).unwrap();
    let new = point_at(&editor, 2);
    assert_eq!(new.ele.map(|height| height.round()), Some(115.0));

    editor
        .apply(Op::Move {
            at: 2,
            lon: new.lon,
            lat: new.lat + 0.00001,
            merge: false,
        })
        .unwrap();

    // A height worked out for another place is not kept: there is nothing to work it out from now.
    let moved = point_at(&editor, 2);
    assert_eq!(moved.ele, None);
    assert_eq!(moved.marks, Marks::INSERTED.with(Marks::MOVED));
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn a_point_moved_back_to_where_it_began_stays_marked_moved_until_the_step_is_undone() {
    let original = trip_of(vec![walk(4, |i| 100.0 + i as f64)]);
    let mut editor = editor(&original);
    let start = point_at(&editor, 1);

    editor
        .apply(Op::Move {
            at: 1,
            lon: start.lon + 0.0001,
            lat: start.lat,
            merge: true,
        })
        .unwrap();
    editor
        .apply(Op::Move {
            at: 1,
            lon: start.lon,
            lat: start.lat,
            merge: true,
        })
        .unwrap();

    // One step, ending at the place it began: touched, and so marked; undo is what makes it untouched.
    assert_eq!(editor.steps().0, 1);
    assert_eq!(point_at(&editor, 1).marks, Marks::MOVED);
    assert!(editor.undo());
    assert_eq!(editor.trip(), &original);
}

#[test]
fn an_insert_never_bridges_a_break() {
    let original = trip_of(vec![walk(3, |_| 100.0), walk(3, |_| 100.0)]);
    let mut editor = editor(&original);

    // After the last point of the first segment comes a break: there is no leg to put a point on.
    assert_eq!(
        editor.apply(Op::Insert {
            after: 2,
            lon: 8.8,
            lat: 61.5
        }),
        Err(EditError::NoLegAfter)
    );
    assert_eq!(
        editor.apply(Op::Insert {
            after: 5,
            lon: 8.8,
            lat: 61.5
        }),
        Err(EditError::NoLegAfter)
    );
    assert_eq!(editor.trip(), &original);
    assert_eq!(editor.steps(), (0, 0));
    // Inside a segment it works, and the break stays where it was.
    editor
        .apply(Op::Insert {
            after: 3,
            lon: 8.8,
            lat: 61.50004,
        })
        .unwrap();
    assert_eq!(editor.trip().segments.len(), 2);
    assert_eq!(editor.trip().segments[1].points.len(), 4);
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn deleting_a_point_joins_its_neighbours_and_deleting_the_only_point_of_a_segment_removes_it() {
    let lone = vec![fix(500.0, 0.0, Some(100.0), Some(500))];
    let original = trip_of(vec![walk(4, |_| 100.0), lone, walk(3, |_| 100.0)]);
    let mut editor = editor(&original);

    editor.apply(Op::Delete { at: 1 }).unwrap();
    assert_eq!(count(&editor), 7);
    let joined = compute_stats(editor.trip()).segments[0].totals.distance_m;
    assert!((joined - 30.0).abs() < 0.01, "{joined}");
    assert_numbers_are_a_full_measurement(&mut editor);

    // Point 3 is now the lone segment between the two; deleting it takes the segment, and the two
    // around it stay apart.
    editor.apply(Op::Delete { at: 3 }).unwrap();
    let lengths = |editor: &Editor| {
        editor
            .trip()
            .segments
            .iter()
            .map(|s| s.points.len())
            .collect::<Vec<_>>()
    };
    assert_eq!(lengths(&editor), [3, 3]);
    assert_numbers_are_a_full_measurement(&mut editor);

    assert_eq!(editor.undo_all(), 2);
    assert_eq!(lengths(&editor), [4, 1, 3]);
    assert_eq!(editor.trip(), &original);
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn the_last_point_of_the_trip_cannot_be_deleted() {
    let mut editor = editor(&trip_of(vec![vec![fix(0.0, 0.0, None, None)]]));
    assert_eq!(editor.apply(Op::Delete { at: 0 }), Err(EditError::LastPoint));
    assert_eq!(count(&editor), 1);
}

#[test]
fn a_range_of_points_is_one_step_that_joins_its_neighbours_and_never_crosses_a_break() {
    let original = trip_of(vec![
        walk(8, |i| 100.0 + i as f64),
        walk(3, |_| 100.0),
        walk(4, |_| 100.0),
    ]);
    let mut editor = editor(&original);

    // Points 2, 3 and 4 of the first segment: one step, however many points.
    editor.apply(Op::DeleteRange { at: 2, count: 3 }).unwrap();
    assert_eq!((count(&editor), editor.steps()), (12, (1, 0)));
    assert_eq!(
        compute_stats(editor.trip()).segments[0].totals.point_count,
        5,
        "the neighbours are joined"
    );
    assert_numbers_are_a_full_measurement(&mut editor);

    // A whole segment goes with its segment, and the two around it stay apart.
    editor.apply(Op::DeleteRange { at: 5, count: 3 }).unwrap();
    assert_eq!(editor.trip().segments.len(), 2);
    assert_numbers_are_a_full_measurement(&mut editor);

    assert_eq!(editor.undo_all(), 2);
    assert_eq!(editor.trip(), &original);
    assert_numbers_are_a_full_measurement(&mut editor);

    // Past the end of its segment is a break; past the end of the trip is no point; nothing is nothing.
    for (at, count, error) in [
        (6, 3, EditError::RangeAcrossBreak),
        (7, 2, EditError::RangeAcrossBreak),
        (13, 3, EditError::RangeAcrossBreak),
        (6, usize::MAX, EditError::RangeAcrossBreak),
        (15, 1, EditError::NoSuchPoint),
        (2, 0, EditError::Unchanged),
    ] {
        assert_eq!(editor.apply(Op::DeleteRange { at, count }), Err(error), "{at} {count}");
    }
    assert_eq!(editor.trip(), &original);
    assert_eq!(
        editor.steps(),
        (0, 2),
        "the two steps taken back are still there to redo"
    );
}

#[test]
fn several_runs_are_one_step_and_the_trip_keeps_a_point() {
    let original = trip_of(vec![walk(10, |_| 100.0), walk(2, |_| 100.0), walk(6, |_| 100.0)]);
    let mut editor = editor(&original);

    // Out of order, across segments, one of them a whole segment.
    editor.remove_runs(&[(12, 2), (1, 2), (10, 2), (6, 3)]).unwrap();
    assert_eq!(editor.steps(), (1, 0));
    assert_eq!(
        editor
            .trip()
            .segments
            .iter()
            .map(|s| s.points.len())
            .collect::<Vec<_>>(),
        [5, 4]
    );
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.undo());
    assert_eq!(editor.trip(), &original);
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.redo());
    assert_eq!(count(&editor), 9);
    editor.undo();

    for (runs, error) in [
        (vec![(2, 3), (4, 2)], EditError::OverlappingRanges),
        (vec![(2, 1), (2, 1)], EditError::OverlappingRanges),
        (vec![(8, 3)], EditError::RangeAcrossBreak),
        (vec![], EditError::Unchanged),
        (vec![(0, 10), (10, 2), (12, 6)], EditError::LastPoint),
    ] {
        assert_eq!(editor.remove_runs(&runs), Err(error), "{runs:?}");
    }
    assert_eq!(editor.trip(), &original);
    assert_eq!(
        editor.steps(),
        (0, 1),
        "a refusal changes nothing, the step to redo included"
    );
}

#[test]
fn runs_side_by_side_that_cover_a_whole_segment_take_the_segment_and_leave_no_empty_one() {
    let original = trip_of(vec![walk(4, |_| 100.0), walk(5, |_| 100.0), walk(3, |_| 100.0)]);
    let mut editor = editor(&original);

    // The middle segment (line indexes 4..9) as two runs, given out of order, and a run of the last one.
    editor.remove_runs(&[(7, 2), (4, 3), (9, 1)]).unwrap();

    let lengths = |editor: &Editor| {
        editor
            .trip()
            .segments
            .iter()
            .map(|s| s.points.len())
            .collect::<Vec<_>>()
    };
    assert_eq!(lengths(&editor), [4, 2], "the segment is gone, not left empty");
    assert_eq!(editor.steps(), (1, 0));
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.undo());
    assert_eq!(editor.trip(), &original);
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.redo());
    assert_eq!(lengths(&editor), [4, 2]);

    // Three runs side by side, and the segment before them kept whole.
    editor.undo();
    editor.remove_runs(&[(4, 1), (5, 1), (6, 3)]).unwrap();
    assert_eq!(lengths(&editor), [4, 3]);

    // All of the only segment is still refused: the trip keeps a point.
    let mut single = Editor::new(trip_of(vec![walk(4, |_| 100.0)])).unwrap();
    assert_eq!(single.remove_runs(&[(0, 2), (2, 2)]), Err(EditError::LastPoint));
    assert_eq!(single.trip().segments[0].points.len(), 4);
}

#[test]
fn trimming_takes_everything_before_or_after_and_whole_segments_with_it() {
    let original = trip_of(vec![walk(4, |_| 100.0), walk(5, |_| 100.0), walk(3, |_| 100.0)]);

    // From the middle of the second segment (line index 6): the first segment goes, and two points of the second.
    let mut editor = editor(&original);
    editor.apply(Op::TrimStart { at: 6 }).unwrap();
    assert_eq!(
        editor
            .trip()
            .segments
            .iter()
            .map(|s| s.points.len())
            .collect::<Vec<_>>(),
        [3, 3]
    );
    assert_eq!(point_at(&editor, 0), original.segments[1].points[2]);
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.undo());
    assert_eq!(editor.trip(), &original, "one undo takes the whole trim back");
    assert_numbers_are_a_full_measurement(&mut editor);

    // The same from the other end: index 5 is the second point of the second segment.
    editor.apply(Op::TrimEnd { at: 5 }).unwrap();
    assert_eq!(
        editor
            .trip()
            .segments
            .iter()
            .map(|s| s.points.len())
            .collect::<Vec<_>>(),
        [4, 2]
    );
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.undo());
    assert_eq!(editor.trip(), &original);
    assert!(editor.redo());
    assert_eq!(count(&editor), 6);
}

#[test]
fn a_trim_that_cuts_nothing_is_refused() {
    let mut editor = editor(&trip_of(vec![walk(4, |_| 100.0), walk(2, |_| 100.0)]));
    assert_eq!(editor.apply(Op::TrimStart { at: 0 }), Err(EditError::Unchanged));
    assert_eq!(editor.apply(Op::TrimEnd { at: 5 }), Err(EditError::Unchanged));
    assert_eq!(editor.steps(), (0, 0));
}

#[test]
fn a_refused_edit_changes_nothing() {
    let original = trip_of(vec![walk(4, |_| 100.0)]);
    let mut editor = editor(&original);
    let same = point_at(&editor, 1);
    let place = |lon, lat| Op::Move {
        at: 1,
        lon,
        lat,
        merge: false,
    };
    assert_eq!(editor.apply(place(same.lon, same.lat)), Err(EditError::Unchanged));
    for (lon, lat) in [
        (f64::NAN, 61.5),
        (8.8, f64::INFINITY),
        (8.8, 90.1),
        (180.1, 61.5),
        (8.8, -91.0),
    ] {
        assert_eq!(editor.apply(place(lon, lat)), Err(EditError::NotAPlace), "{lon} {lat}");
    }
    assert_eq!(
        editor.apply(Op::Move {
            at: 4,
            lon: 8.8,
            lat: 61.5,
            merge: false
        }),
        Err(EditError::NoSuchPoint)
    );
    assert_eq!(editor.apply(Op::Delete { at: 4 }), Err(EditError::NoSuchPoint));
    assert_eq!(editor.apply(Op::TrimStart { at: 99 }), Err(EditError::NoSuchPoint));
    assert_eq!(editor.trip(), &original);
    assert_eq!(editor.steps(), (0, 0));
    // The extreme places that are on the earth are fine.
    editor.apply(place(-180.0, -90.0)).unwrap();
    editor.apply(place(180.0, 90.0)).unwrap();
}

#[test]
fn every_refusal_has_its_own_code() {
    let codes = [
        EditError::NoSuchPoint,
        EditError::NotAPlace,
        EditError::Unchanged,
        EditError::NoLegAfter,
        EditError::LastPoint,
        EditError::PointWithoutPlace,
        EditError::RangeAcrossBreak,
        EditError::OverlappingRanges,
        EditError::NotAtSegmentEnd,
        EditError::NoBreakAfter,
        EditError::NoSuchSuggestion,
    ]
    .map(|error| error.code());
    let mut sorted = codes.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(sorted.len(), codes.len());
}

#[test]
fn a_trip_with_a_point_that_is_not_anywhere_cannot_be_edited() {
    let mut points = walk(3, |_| 100.0);
    points[1].lat = f64::NAN;
    assert!(matches!(
        Editor::new(trip_of(vec![points])),
        Err(EditError::PointWithoutPlace)
    ));
}

#[test]
fn a_file_of_routes_only_has_nothing_to_edit() {
    let trip = parse_gpx(&fixture("route-only")).unwrap();
    let mut editor = Editor::new(trip).unwrap();
    assert!(!editor.editable());
    assert_eq!(editor.apply(Op::Delete { at: 0 }), Err(EditError::NoSuchPoint));
    // Its numbers are still the core's.
    assert_numbers_are_a_full_measurement(&mut editor);
}

// ---------------------------------------------------------------------------------------------
// History

#[test]
fn undo_and_redo_go_all_the_way_and_a_new_edit_forgets_what_was_undone() {
    let original = trip_of(vec![walk(8, |i| 100.0 + i as f64), walk(4, |_| 50.0)]);
    let mut editor = editor(&original);
    let step = |editor: &mut Editor, op| editor.apply(op).unwrap();
    step(&mut editor, Op::Delete { at: 2 });
    let after_delete = editor.trip().clone();
    step(
        &mut editor,
        Op::Insert {
            after: 0,
            lon: 8.8,
            lat: 61.50003,
        },
    );
    step(&mut editor, Op::TrimStart { at: 1 });
    step(
        &mut editor,
        Op::Move {
            at: 3,
            lon: 8.8002,
            lat: 61.5001,
            merge: false,
        },
    );
    let edited = editor.trip().clone();
    assert_eq!(editor.steps(), (4, 0));

    // Back, one step at a time, through every state, to the file as it was opened.
    assert!(editor.undo());
    assert!(editor.undo());
    assert!(editor.undo());
    assert_eq!(editor.trip(), &after_delete);
    assert_eq!(editor.steps(), (1, 3));
    assert!(editor.undo());
    assert_eq!(editor.trip(), &original);
    assert!(!editor.undo(), "nothing is left to undo");
    assert_numbers_are_a_full_measurement(&mut editor);

    // And forward again to the last.
    while editor.redo() {}
    assert_eq!(editor.trip(), &edited);
    assert_eq!(editor.steps(), (4, 0));
    assert_numbers_are_a_full_measurement(&mut editor);

    // A step taken after an undo ends the redo.
    assert!(editor.undo());
    step(&mut editor, Op::Delete { at: 0 });
    assert_eq!(editor.steps(), (4, 0));
    assert!(!editor.redo());

    // "Back to the original" is every undo at once, and the steps stay to be redone.
    assert_eq!(editor.undo_all(), 4);
    assert_eq!(editor.trip(), &original);
    assert_eq!(editor.steps(), (0, 4));
    assert_eq!(
        editor.stats().totals,
        editor.original().totals,
        "the numbers of the original are the ones kept from the opening"
    );
}

#[test]
fn moves_of_one_point_in_a_row_that_ask_to_are_one_step_and_nothing_else_joins_them() {
    let original = trip_of(vec![walk(6, |_| 100.0)]);
    let mut editor = editor(&original);
    let nudge = |lat: f64, merge| Op::Move {
        at: 2,
        lon: 8.8,
        lat,
        merge,
    };

    editor.apply(nudge(61.50021, true)).unwrap();
    editor.apply(nudge(61.50022, true)).unwrap();
    editor.apply(nudge(61.50023, true)).unwrap();
    assert_eq!(editor.steps(), (1, 0), "three nudges of the same point are one step");
    assert_eq!(point_at(&editor, 2).lat, 61.50023);
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.undo());
    assert_eq!(
        editor.trip(),
        &original,
        "and one undo takes it back to before the first"
    );

    // Redoing it and then nudging again is a step of its own: the redo ended the run.
    assert!(editor.redo());
    editor.apply(nudge(61.50024, true)).unwrap();
    assert_eq!(editor.steps(), (2, 0));

    // Another point, another kind of edit, or asking not to, all start a step.
    let mut editor2 = self::editor(&original);
    editor2.apply(nudge(61.50021, true)).unwrap();
    editor2
        .apply(Op::Move {
            at: 3,
            lon: 8.8,
            lat: 61.5003,
            merge: true,
        })
        .unwrap();
    editor2.apply(Op::Delete { at: 5 }).unwrap();
    editor2.apply(nudge(61.50022, true)).unwrap();
    editor2.apply(nudge(61.50023, false)).unwrap();
    assert_eq!(editor2.steps(), (5, 0));
    assert_numbers_are_a_full_measurement(&mut editor2);
    editor2.undo_all();
    assert_eq!(editor2.trip(), &original);
}

// ---------------------------------------------------------------------------------------------
// What an edit does to the numbers

#[test]
fn edits_to_a_profile_that_keeps_crossing_the_ascent_threshold_are_a_full_measurement() {
    // The 3 m rule counts a climb whenever the height is 3 m (exactly 3 is enough) from the height
    // last counted, so what it counts after a point depends on every point before it, not only on the
    // neighbours the median looks at: an edit can change the count anywhere after it. This profile
    // sits on the threshold all the way (up 3, down 3, with a drift), and each edit below is checked.
    let heights = |i: usize| 100.0 + i as f64 * 0.4 + if i % 4 < 2 { 0.0 } else { 3.0 };
    let original = trip_of(vec![walk(120, heights)]);
    let mut editor = editor(&original);

    editor.apply(Op::Delete { at: 1 }).unwrap();
    editor.apply(Op::Delete { at: 1 }).unwrap();
    assert_numbers_are_a_full_measurement(&mut editor);

    // Every single edit at every place gives the same as measuring afresh, the median window and the
    // threshold included.
    let n = count(&editor);
    for at in (0..n).step_by(7) {
        for op in [
            Op::Delete { at },
            Op::Move {
                at,
                lon: 8.8002,
                lat: 61.5,
                merge: false,
            },
            Op::TrimStart { at },
            Op::TrimEnd { at },
        ] {
            if editor.apply(op).is_ok() {
                assert_numbers_are_a_full_measurement(&mut editor);
                assert!(editor.undo());
                assert_numbers_are_a_full_measurement(&mut editor);
            }
        }
    }
}

#[test]
fn a_height_spike_removed_by_a_delete_is_measured_with_the_median_around_it() {
    let mut heights = [100.0; 12];
    heights[6] = 140.0;
    let original = trip_of(vec![walk(12, |i| heights[i])]);
    let mut editor = editor(&original);
    // The median shaves a single spike anyway; deleting it must give the same as a file without it.
    editor.apply(Op::Delete { at: 6 }).unwrap();
    assert_numbers_are_a_full_measurement(&mut editor);
    assert_eq!(editor.stats().totals.unwrap().highest_m, Some(100.0));
}

#[test]
fn edits_to_a_noisy_recording_at_a_fix_a_second_are_a_full_measurement() {
    // At a fix a second the smoothing (R48) reaches 15 fixes each side, the furthest an edit can change a height or a speed
    // from where it is made.
    let points: Vec<Point> = (0..200)
        .map(|i| {
            let height = 100.0 + i as f64 * 0.1 + (i * 37 % 11) as f64;
            let north = i as f64 * 1.4 + (i * 53 % 7) as f64;
            fix(north, 0.0, Some(height), Some(i as i64))
        })
        .collect();
    let mut editor = editor(&trip_of(vec![points]));
    assert_numbers_are_a_full_measurement(&mut editor);
    for at in (0..200).step_by(9).chain([1, 198, 199]) {
        for op in [
            Op::Delete { at },
            Op::DeleteRange { at, count: 30 },
            Op::Move {
                at,
                lon: 8.8002,
                lat: 61.5,
                merge: false,
            },
            Op::TrimStart { at },
            Op::TrimEnd { at },
        ] {
            if editor.apply(op).is_ok() {
                assert_numbers_are_a_full_measurement(&mut editor);
                assert!(editor.undo());
                assert_numbers_are_a_full_measurement(&mut editor);
            }
        }
    }
}

#[test]
fn an_edit_that_turns_a_recorded_segment_into_a_planned_one_is_a_full_measurement() {
    // A segment is a recording once two of its points have times (R48). Here only two do.
    let points: Vec<Point> = (0..20)
        .map(|i| {
            let height = 100.0 + (i % 4) as f64 * 5.0;
            fix(i as f64 * 10.0, 0.0, Some(height), [3, 4].contains(&i).then_some(i))
        })
        .collect();
    let original = trip_of(vec![points]);
    let mut editor = editor(&original);
    let recorded = editor.stats().segments[0].series.ele_m.clone();

    editor.apply(Op::Delete { at: 3 }).unwrap();
    assert_numbers_are_a_full_measurement(&mut editor);
    // Planned: every height is shown as it is.
    let planned = editor.stats().segments[0].series.ele_m.clone().unwrap();
    assert_eq!(planned[9], Some(110.0));

    assert!(editor.undo());
    assert_numbers_are_a_full_measurement(&mut editor);
    assert_eq!(editor.stats().segments[0].series.ele_m, recorded);
}

#[test]
fn edits_next_to_a_break_never_bridge_it_and_the_numbers_stay_a_full_measurement() {
    let original = trip_of(vec![walk(30, |i| 100.0 + (i % 5) as f64 * 2.0), {
        // The second segment starts 2 km away.
        (0..30)
            .map(|i| {
                fix(
                    2000.0 + i as f64 * 10.0,
                    0.0,
                    Some(100.0 + (i % 4) as f64 * 3.0),
                    Some(1000 + i * 10),
                )
            })
            .collect()
    }]);
    let mut editor = editor(&original);
    // Nothing is measured across the break: the trip's distance is the segments' two.
    let nothing_across = |editor: &mut Editor| {
        let stats = editor.stats();
        let segments: f64 = stats.segments.iter().map(|segment| segment.totals.distance_m).sum();
        assert_eq!(stats.totals.unwrap().distance_m, segments);
    };
    nothing_across(&mut editor);

    for op in [
        Op::Delete { at: 29 },
        Op::Delete { at: 30 },
        Op::Move {
            at: 29,
            lon: 8.8,
            lat: 61.5,
            merge: false,
        },
        Op::Move {
            at: 30,
            lon: 8.8,
            lat: 61.5,
            merge: false,
        },
        Op::TrimStart { at: 30 },
        Op::TrimEnd { at: 29 },
        Op::Insert {
            after: 28,
            lon: 8.8,
            lat: 61.50026,
        },
        Op::Insert {
            after: 30,
            lon: 8.8,
            lat: 61.5181,
        },
    ] {
        editor.apply(op).unwrap_or_else(|error| panic!("{op:?}: {error}"));
        assert_numbers_are_a_full_measurement(&mut editor);
        nothing_across(&mut editor);
        // Only a trim takes a whole segment; nothing ever joins two.
        let trimmed = matches!(op, Op::TrimStart { .. } | Op::TrimEnd { .. });
        assert_eq!(editor.trip().segments.len(), if trimmed { 1 } else { 2 }, "{op:?}");
        editor.undo();
    }
    assert_eq!(editor.trip(), &original);
}

/// A walk with a rest of two minutes in the middle, a fix every 10 seconds.
fn walk_with_a_rest() -> Trip {
    let mut points = Vec::new();
    let mut north = 0.0;
    for second in (0..300).step_by(10) {
        let resting = (100..220).contains(&second);
        if !resting {
            north += 12.0;
        }
        points.push(fix(north, (second % 3) as f64, Some(100.0), Some(second)));
    }
    trip_of(vec![points])
}

#[test]
fn edits_in_and_around_a_pause_give_the_numbers_of_a_full_measurement() {
    let original = walk_with_a_rest();
    let mut editor = editor(&original);
    let rest = editor.stats().totals.unwrap().pause_time_s.unwrap();
    assert!(rest >= 100.0, "the walk must have a rest to disturb: {rest}");

    let place = |editor: &Editor, at: usize, north_m: f64, east_m: f64| {
        let p = point_at(editor, at);
        Op::Move {
            at,
            lon: p.lon + east_m / (DEGREE_M * 61.5_f64.to_radians().cos()),
            lat: p.lat + north_m / DEGREE_M,
            merge: false,
        }
    };
    // The middle of the rest taken 50 m away breaks it in two; so does one fix with no time (an insert).
    let op = place(&editor, 15, 50.0, 0.0);
    editor.apply(op).unwrap();
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.stats().totals.unwrap().pause_time_s.unwrap() < rest);
    editor.undo();
    assert_eq!(editor.stats().totals.unwrap().pause_time_s.unwrap(), rest);

    let middle = point_at(&editor, 14);
    editor
        .apply(Op::Insert {
            after: 14,
            lon: middle.lon,
            lat: middle.lat,
        })
        .unwrap();
    assert_numbers_are_a_full_measurement(&mut editor);
    editor.undo();

    // And every place a change can be made, for every kind of change, against the same measure.
    for at in 0..30 {
        let ops = [
            place(&editor, at, 30.0, 0.0),
            Op::Delete { at },
            Op::TrimStart { at },
            Op::TrimEnd { at },
        ];
        for op in ops {
            if editor.apply(op).is_ok() {
                assert_numbers_are_a_full_measurement(&mut editor);
                editor.undo();
            }
        }
    }
    assert_eq!(editor.trip(), &original);
}

#[test]
fn the_committed_trips_survive_a_round_of_edits_with_exact_numbers() {
    // The example trip has a spike and a pause; the others have breaks, sensors, no times, no heights.
    for name in [
        "jotunheimen",
        "two-segments",
        "sensors-v1",
        "no-times",
        "no-heights",
        "loop",
        "out-and-back",
    ] {
        let trip = parse_gpx(&fixture(name)).unwrap();
        let original = trip.clone();
        let mut editor = Editor::new(trip).unwrap();
        let n = count(&editor);
        let ops = |at: usize, editor: &Editor| {
            let p = point_at(editor, at);
            [
                Op::Move {
                    at,
                    lon: p.lon + 0.0004,
                    lat: p.lat - 0.0002,
                    merge: false,
                },
                Op::Insert {
                    after: at,
                    lon: p.lon + 0.00001,
                    lat: p.lat,
                },
                Op::Delete { at },
                Op::TrimStart { at },
                Op::TrimEnd { at },
            ]
        };
        for at in (0..n).step_by((n / 12).max(1)) {
            for op in ops(at, &editor) {
                if editor.apply(op).is_ok() {
                    assert_numbers_are_a_full_measurement(&mut editor);
                    assert!(editor.undo(), "{name} {op:?}");
                    assert_eq!(editor.trip(), &original, "{name} {op:?}");
                }
            }
        }
        assert_numbers_are_a_full_measurement(&mut editor);
    }
}

// ---------------------------------------------------------------------------------------------
// Drawing a route, splitting a segment and merging two

/// Draws `count` points 10 m apart going north from the first, one `Op::Append` each, with the heights `height` gives.
fn draw(editor: &mut Editor, count: usize, height: impl Fn(usize) -> Option<f64>) {
    for i in 0..count {
        let place = fix(i as f64 * 10.0, 0.0, None, None);
        editor
            .apply(Op::Append {
                at: i,
                lon: place.lon,
                lat: place.lat,
                ele: height(i),
            })
            .unwrap();
    }
}

#[test]
fn a_blank_trip_is_editable_with_no_point_and_every_number_unknown() {
    let mut editor = Editor::blank();

    assert!(editor.editable() && editor.drawing());
    assert_eq!(count(&editor), 0);
    assert_eq!(editor.stats().totals, None, "no totals: not zero distance");
    assert_numbers_are_a_full_measurement(&mut editor);
    // There is nothing to take back, and nothing to delete.
    assert!(!editor.undo());
    assert_eq!(editor.apply(Op::Delete { at: 0 }), Err(EditError::NoSuchPoint));
    // A file is not a drawing, and a file of routes is not editable at all.
    let opened = editor_of_walk();
    assert!(opened.editable() && !opened.drawing());
}

fn editor_of_walk() -> Editor {
    editor(&trip_of(vec![walk(6, |i| 1000.0 + i as f64)]))
}

#[test]
fn drawing_adds_one_point_a_step_with_a_computed_height_or_none_and_undo_goes_back_to_nothing() {
    let mut editor = Editor::blank();
    draw(&mut editor, 4, |i| (i != 2).then_some(1000.0 + i as f64 * 5.0));

    assert_eq!(count(&editor), 4);
    assert_eq!(editor.steps(), (4, 0), "one step for each point");
    let points = &editor.trip().segments[0].points;
    // A height that was looked up is marked computed; a point the terrain had nothing for has no height and no mark.
    assert_eq!(points[0].ele, Some(1000.0));
    assert_eq!(points[0].marks, Marks::ELE_COMPUTED);
    assert_eq!((points[2].ele, points[2].marks), (None, Marks::NONE));
    // Drawn points have no time and no sensor values.
    assert!(
        points
            .iter()
            .all(|p| p.time_ms.is_none() && p.hr.is_none() && p.cad.is_none())
    );
    assert_numbers_are_a_full_measurement(&mut editor);

    let stats = editor.stats();
    let totals = stats.totals.expect("a drawn route has totals");
    assert!((totals.distance_m - 30.0).abs() < 0.1, "{}", totals.distance_m);
    // No time, so no duration, no moving or pause time, no speed: not zero but absent.
    assert_eq!(
        (
            totals.duration_s,
            totals.moving_time_s,
            totals.pause_time_s,
            totals.average_moving_speed_ms,
            stats.elapsed_s,
        ),
        (None, None, None, None, None)
    );
    assert!(stats.segments[0].series.speed_ms.is_none());

    // Undo takes the points back one at a time, to nothing; redo draws them again.
    for expected in (0..4).rev() {
        assert!(editor.undo());
        assert_eq!(count(&editor), expected);
        assert_numbers_are_a_full_measurement(&mut editor);
    }
    assert!(editor.trip().segments.is_empty(), "no empty segment is left");
    assert!(editor.redo() && editor.redo());
    assert_eq!(count(&editor), 2);
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn a_drawing_gives_up_its_last_point_to_delete_and_undo_brings_it_back() {
    let mut editor = Editor::blank();
    draw(&mut editor, 1, |_| Some(1000.0));
    let one = editor.trip().clone();

    editor.apply(Op::Delete { at: 0 }).unwrap();

    assert!(editor.trip().segments.is_empty(), "no empty segment is left");
    assert!(editor.editable(), "an empty drawing is still a drawing");
    assert_eq!(editor.stats().totals, None);
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.undo());
    assert_eq!(editor.trip(), &one);
    assert_numbers_are_a_full_measurement(&mut editor);

    // Several points at once, and the point after an empty drawing goes on from nothing.
    draw_from(&mut editor, 1, 2);
    editor.apply(Op::DeleteRange { at: 0, count: 3 }).unwrap();
    assert_eq!(count(&editor), 0);
    draw(&mut editor, 2, |_| None);
    assert_eq!(count(&editor), 2);
    assert_numbers_are_a_full_measurement(&mut editor);
}

/// Draws `more` points after the `count` a drawing has.
fn draw_from(editor: &mut Editor, count: usize, more: usize) {
    for i in count..count + more {
        let place = fix(i as f64 * 10.0, 0.0, None, None);
        editor
            .apply(Op::Append {
                at: i,
                lon: place.lon,
                lat: place.lat,
                ele: None,
            })
            .unwrap();
    }
}

#[test]
fn a_height_that_is_not_a_number_is_no_height_and_never_zero() {
    let mut editor = Editor::blank();
    for (at, ele) in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY].into_iter().enumerate() {
        editor
            .apply(Op::Append {
                at,
                lon: 8.8,
                lat: 61.5 + at as f64 * 0.0001,
                ele: Some(ele),
            })
            .unwrap();
    }
    let points = &editor.trip().segments[0].points;
    assert!(points.iter().all(|p| p.ele.is_none() && p.marks == Marks::NONE));
    assert_eq!(editor.stats().totals.unwrap().highest_m, None);
}

#[test]
fn a_point_drawn_on_an_opened_file_is_marked_inserted_and_has_no_time() {
    let mut editor = editor_of_walk();
    editor
        .apply(Op::Append {
            at: 6,
            lon: 8.8,
            lat: 61.51,
            ele: Some(1234.5),
        })
        .unwrap();

    let drawn = point_at(&editor, 6);
    assert_eq!(drawn.marks, Marks::INSERTED.with(Marks::ELE_COMPUTED));
    assert_eq!((drawn.ele, drawn.time_ms), (Some(1234.5), None));
    // The leg to it has no duration: it is left out of the moving time and the speed, as an inserted point's legs are.
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.undo());
    assert_eq!(count(&editor), 6);
}

#[test]
fn a_new_point_goes_only_at_the_end_of_a_segment() {
    let mut editor = editor(&trip_of(vec![walk(4, |_| 1000.0), walk(3, |_| 1000.0)]));
    let append = |at| Op::Append {
        at,
        lon: 8.8,
        lat: 61.6,
        ele: None,
    };

    // The middle of a segment is an insert's business; before the first point is not a place for it either.
    assert_eq!(editor.apply(append(2)), Err(EditError::NotAtSegmentEnd));
    assert_eq!(editor.apply(append(0)), Err(EditError::NotAtSegmentEnd));
    assert_eq!(editor.apply(append(99)), Err(EditError::NoSuchPoint));
    assert_eq!(count(&editor), 7);
    // The end of the first segment (the break is after it) extends that segment.
    editor.apply(append(4)).unwrap();
    assert_eq!(editor.trip().segments[0].points.len(), 5);
    assert_eq!(editor.trip().segments.len(), 2);
    // The end of the trip extends the last one.
    editor.apply(append(8)).unwrap();
    assert_eq!(editor.trip().segments[1].points.len(), 4);
    assert_numbers_are_a_full_measurement(&mut editor);
    // A refusal is no step.
    assert_eq!(editor.steps(), (2, 0));
}

#[test]
fn a_file_of_routes_only_cannot_be_drawn_on() {
    let trip = parse_gpx(&fixture("route-only")).unwrap();
    let mut editor = Editor::new(trip).unwrap();
    let place = |at| Op::Append {
        at,
        lon: 8.8,
        lat: 61.5,
        ele: None,
    };
    assert_eq!(editor.apply(place(0)), Err(EditError::NoSuchPoint));
    assert_eq!(
        editor.apply(Op::NewSegment {
            at: 0,
            lon: 8.8,
            lat: 61.5,
            ele: None
        }),
        Err(EditError::NoSuchPoint)
    );
    assert!(editor.trip().segments.is_empty());
}

#[test]
fn a_new_segment_is_a_break_and_every_place_it_can_go_is_a_segments_end() {
    let mut editor = editor(&trip_of(vec![walk(4, |_| 1000.0), walk(3, |_| 1000.0)]));
    let segment = |at| Op::NewSegment {
        at,
        lon: 8.81,
        lat: 61.5,
        ele: Some(900.0),
    };

    assert_eq!(editor.apply(segment(2)), Err(EditError::NotAtSegmentEnd));
    // After the first segment: a new one between the two.
    editor.apply(segment(4)).unwrap();
    assert_eq!(
        editor
            .trip()
            .segments
            .iter()
            .map(|s| s.points.len())
            .collect::<Vec<_>>(),
        [4, 1, 3]
    );
    // Before everything.
    editor.apply(segment(0)).unwrap();
    assert_eq!(editor.trip().segments.len(), 4);
    // At the end of the trip.
    editor.apply(segment(count(&editor))).unwrap();
    assert_eq!(editor.trip().segments.len(), 5);
    assert_eq!(
        editor.trip().segments[4].points[0].marks,
        Marks::INSERTED.with(Marks::ELE_COMPUTED)
    );
    assert_numbers_are_a_full_measurement(&mut editor);
    // The breaks are not bridged: the distance is the sum of the segments.
    let total = editor.stats().totals.unwrap().distance_m;
    assert!((total - 50.0).abs() < 0.2, "two segments of 30 and 20 m: {total}");
    while editor.undo() {
        assert_numbers_are_a_full_measurement(&mut editor);
    }
    assert_eq!(editor.trip(), &trip_of(vec![walk(4, |_| 1000.0), walk(3, |_| 1000.0)]));
}

#[test]
fn a_drawn_route_can_start_with_a_new_segment_and_have_several() {
    let mut editor = Editor::blank();
    let at = |at| Op::NewSegment {
        at,
        lon: 8.8 + at as f64 * 0.001,
        lat: 61.5,
        ele: None,
    };
    editor.apply(at(0)).unwrap();
    editor.apply(at(1)).unwrap();
    assert_eq!(editor.trip().segments.len(), 2);
    assert_eq!(
        editor.trip().segments[0].points[0].marks,
        Marks::NONE,
        "drawn points are not 'inserted'"
    );
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn connecting_drawn_ends_preserves_the_other_strokes_and_one_undo_restores_their_order() {
    for (a, b, expected) in [
        (2, 5, [0, 1, 2, 5, 6, 7]),
        (7, 2, [0, 1, 2, 7, 6, 5]),
        (0, 5, [2, 1, 0, 5, 6, 7]),
        (0, 7, [2, 1, 0, 7, 6, 5]),
    ] {
        let mut editor = Editor::blank();
        draw(&mut editor, 8, |i| Some(10.0 + i as f64));
        let samples = editor.trip().segments[0].points.clone();
        editor.apply(Op::Split { at: 2 }).unwrap();
        editor.apply(Op::Split { at: 4 }).unwrap();
        let before = editor.trip().clone();
        let cost = editor.history_points();
        editor.apply(Op::Connect { at: a, to: b }).unwrap();
        let after = editor.trip().clone();
        assert_eq!(after.segments.len(), 2);
        assert_eq!(after.segments[0].points, expected.map(|i| samples[i].clone()));
        assert_eq!(after.segments[1], before.segments[1]);
        assert_eq!(editor.history_points(), cost);
        assert_numbers_are_a_full_measurement(&mut editor);
        assert!(editor.undo());
        assert_eq!(editor.trip(), &before);
        assert!(editor.redo());
        assert_eq!(editor.trip(), &after);
        assert_numbers_are_a_full_measurement(&mut editor);
    }
}

#[test]
fn connecting_a_recording_only_closes_an_existing_gap_in_recorded_order() {
    let mut editor = editor(&trip_of(vec![
        walk(3, |_| 100.0),
        walk(2, |_| 101.0),
        walk(3, |_| 102.0),
    ]));
    let before = editor.trip().clone();
    for (at, to) in [(0, 2), (1, 3), (0, 3), (2, 4), (2, 5)] {
        assert!(editor.apply(Op::Connect { at, to }).is_err());
    }
    assert_eq!(editor.trip(), &before);
    assert_eq!(editor.steps(), (0, 0));
    editor.apply(Op::Connect { at: 3, to: 2 }).unwrap();
    assert_eq!(editor.trip().segments[0].points.len(), 5);
    assert!(editor.undo());
    assert_eq!(editor.trip(), &before);
}

#[test]
fn splitting_puts_a_break_after_the_point_and_merging_takes_it_away_keeping_every_point() {
    let original = trip_of(vec![walk(30, |i| 1000.0 + (i % 7) as f64 * 3.0)]);
    let mut editor = editor(&original);
    let whole = editor.stats();

    editor.apply(Op::Split { at: 11 }).unwrap();
    assert_eq!(
        editor
            .trip()
            .segments
            .iter()
            .map(|s| s.points.len())
            .collect::<Vec<_>>(),
        [12, 18]
    );
    assert_eq!(count(&editor), 30);
    assert_numbers_are_a_full_measurement(&mut editor);
    // The leg across the break counts for nothing: 10 m shorter than the whole.
    let split = editor.stats().totals.unwrap().distance_m;
    assert!((whole.totals.as_ref().unwrap().distance_m - split - 10.0).abs() < 0.1);

    editor.apply(Op::Merge { at: 11 }).unwrap();
    assert_eq!(editor.trip(), &original, "a merge puts the points back as they were");
    assert_eq!(editor.stats(), whole, "and the numbers with them");
    assert_eq!(editor.steps(), (2, 0));

    // Undo and redo walk both ways.
    assert!(editor.undo());
    assert_eq!(editor.trip().segments.len(), 2);
    assert_numbers_are_a_full_measurement(&mut editor);
    assert!(editor.undo());
    assert_eq!(editor.trip(), &original);
    assert!(editor.redo() && editor.redo());
    assert_eq!(editor.trip(), &original);
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn a_split_and_a_merge_in_a_walk_with_a_rest_are_a_full_measurement() {
    let mut editor = editor(&walk_with_a_rest());
    let n = count(&editor);
    for at in [3, n / 3, n / 2, n - 4] {
        editor.apply(Op::Split { at }).unwrap();
        assert_numbers_are_a_full_measurement(&mut editor);
    }
    assert_eq!(editor.trip().segments.len(), 5);
    // Merge them back, in another order than they were made.
    for at in [n / 2, 3, n - 4, n / 3] {
        editor.apply(Op::Merge { at }).unwrap();
        assert_numbers_are_a_full_measurement(&mut editor);
    }
    assert_eq!(editor.trip().segments.len(), 1);
    assert_eq!(editor.trip(), &walk_with_a_rest());
    editor.undo_all();
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn a_split_or_a_merge_that_is_not_possible_is_refused_and_changes_nothing() {
    let mut editor = editor(&trip_of(vec![walk(4, |_| 1000.0), walk(3, |_| 1000.0)]));
    let before = editor.trip().clone();

    // No leg after the last point of a segment: it is already a break.
    assert_eq!(editor.apply(Op::Split { at: 3 }), Err(EditError::NoLegAfter));
    assert_eq!(editor.apply(Op::Split { at: 6 }), Err(EditError::NoLegAfter));
    assert_eq!(editor.apply(Op::Split { at: 99 }), Err(EditError::NoSuchPoint));
    // Merge needs the point before a break.
    assert_eq!(editor.apply(Op::Merge { at: 1 }), Err(EditError::NoBreakAfter));
    assert_eq!(editor.apply(Op::Merge { at: 4 }), Err(EditError::NoBreakAfter));
    assert_eq!(
        editor.apply(Op::Merge { at: 6 }),
        Err(EditError::NoBreakAfter),
        "the end of the trip"
    );
    assert_eq!(editor.apply(Op::Merge { at: 99 }), Err(EditError::NoSuchPoint));
    assert_eq!(editor.trip(), &before);
    assert_eq!(editor.steps(), (0, 0));
}

#[test]
fn a_split_is_not_remembered_as_points_so_a_big_one_costs_the_history_nothing() {
    let mut editor = editor(&trip_of(vec![walk(500, |i| 1000.0 + i as f64)]));
    editor.apply(Op::Split { at: 100 }).unwrap();
    editor.apply(Op::Merge { at: 100 }).unwrap();
    assert_eq!(editor.history_points(), 0);
}

#[test]
fn breaks_stay_unless_the_visitor_merges_them() {
    // Every other edit leaves a break where it was: moving, inserting beside it, deleting its neighbours, trimming.
    let mut editor = editor(&trip_of(vec![walk(6, |_| 1000.0), walk(6, |_| 1000.0)]));
    editor.apply(Op::Delete { at: 5 }).unwrap();
    editor.apply(Op::Delete { at: 6 }).unwrap();
    editor
        .apply(Op::Move {
            at: 4,
            lon: 8.8,
            lat: 61.5,
            merge: false,
        })
        .unwrap();
    assert_eq!(editor.trip().segments.len(), 2);
    editor.apply(Op::Merge { at: 4 }).unwrap();
    assert_eq!(editor.trip().segments.len(), 1);
}

#[test]
fn a_height_looked_up_for_the_new_place_goes_to_a_point_without_a_measured_height() {
    let mut editor = Editor::blank();
    draw(&mut editor, 3, |i| (i != 2).then_some(1000.0));
    let to = fix(100.0, 5.0, None, None);

    // The last point (no height: the terrain had none there) is dragged somewhere that has one.
    editor
        .apply(Op::MoveTo {
            at: 2,
            lon: to.lon,
            lat: to.lat,
            ele: Some(1100.0),
            merge: false,
        })
        .unwrap();
    let moved = point_at(&editor, 2);
    assert_eq!(moved.ele, Some(1100.0));
    assert_eq!(moved.marks, Marks::MOVED.with(Marks::ELE_COMPUTED));

    // A computed height is replaced by the new place's; without one a drawn point's height is unknown.
    editor
        .apply(Op::MoveTo {
            at: 2,
            lon: to.lon + 0.0001,
            lat: to.lat,
            ele: Some(1111.0),
            merge: false,
        })
        .unwrap();
    assert_eq!(point_at(&editor, 2).ele, Some(1111.0));
    editor
        .apply(Op::MoveTo {
            at: 2,
            lon: to.lon + 0.0002,
            lat: to.lat,
            ele: None,
            merge: false,
        })
        .unwrap();
    assert_eq!(point_at(&editor, 2).ele, None);
    assert!(!point_at(&editor, 2).marks.contains(Marks::ELE_COMPUTED));
    assert_numbers_are_a_full_measurement(&mut editor);

    // A height the recorder measured is never replaced by one from the terrain.
    let mut recorded = editor_of_walk();
    recorded
        .apply(Op::MoveTo {
            at: 2,
            lon: 8.8001,
            lat: 61.5002,
            ele: Some(5.0),
            merge: false,
        })
        .unwrap();
    assert_eq!(point_at(&recorded, 2).ele, Some(1002.0));
    assert_eq!(point_at(&recorded, 2).marks, Marks::MOVED);
}

#[test]
fn in_a_drawing_a_move_without_a_looked_up_height_leaves_it_unknown_and_never_interpolates() {
    let mut editor = Editor::blank();
    draw(&mut editor, 4, |i| Some(1000.0 + i as f64 * 10.0));
    let to = fix(15.0, 3.0, None, None);

    // A middle point with a height on each side: it would have 1015 if worked out from them, and it must not.
    for command in [
        Op::MoveTo {
            at: 1,
            lon: to.lon,
            lat: to.lat,
            ele: None,
            merge: false,
        },
        Op::Move {
            at: 2,
            lon: to.lon,
            lat: to.lat + 0.0001,
            merge: false,
        },
    ] {
        editor.apply(command).unwrap();
    }

    for at in [1, 2] {
        let moved = point_at(&editor, at);
        assert_eq!(
            moved.ele, None,
            "point {at}: unknown, not worked out from its neighbours"
        );
        assert!(!moved.marks.contains(Marks::ELE_COMPUTED), "point {at}");
        assert!(moved.marks.contains(Marks::MOVED), "point {at}");
    }
    // The same place again with the same (no) height is nothing; with a height it is a change.
    assert_eq!(
        editor.apply(Op::MoveTo {
            at: 1,
            lon: to.lon,
            lat: to.lat,
            ele: None,
            merge: false
        }),
        Err(EditError::Unchanged)
    );
    editor
        .apply(Op::MoveTo {
            at: 1,
            lon: to.lon,
            lat: to.lat,
            ele: Some(1234.0),
            merge: false,
        })
        .unwrap();
    assert_eq!(point_at(&editor, 1).ele, Some(1234.0));
    assert_numbers_are_a_full_measurement(&mut editor);
}

#[test]
fn in_an_opened_file_a_moved_inserted_point_is_worked_out_from_its_neighbours_not_taken_from_the_terrain() {
    let to = fix(25.0, 4.0, None, None);
    let made = |terrain: Option<f64>| {
        let mut editor = editor_of_walk();
        editor
            .apply(Op::Insert {
                after: 2,
                lon: to.lon,
                lat: to.lat,
            })
            .unwrap();
        // The inserted point is index 3, between points of 1002 and 1003 m.
        editor
            .apply(Op::MoveTo {
                at: 3,
                lon: to.lon + 0.00005,
                lat: to.lat,
                ele: terrain,
                merge: false,
            })
            .unwrap();
        point_at(&editor, 3)
    };

    let with_terrain = made(Some(777.0));
    let without = made(None);

    assert_eq!(
        with_terrain.ele, without.ele,
        "from the neighbours, whatever the terrain says"
    );
    assert_ne!(with_terrain.ele, Some(777.0));
    assert!((1002.0..=1003.0).contains(&with_terrain.ele.unwrap()));
    assert!(with_terrain.marks.contains(Marks::ELE_COMPUTED) && with_terrain.marks.contains(Marks::INSERTED));
}

#[test]
fn in_an_opened_file_the_looked_up_height_serves_where_the_neighbours_give_none() {
    let mut editor = editor_of_walk();
    let end = fix(60.0, 0.0, None, None);
    // A point drawn on the end of the file has a neighbour on one side only.
    editor
        .apply(Op::Append {
            at: 6,
            lon: end.lon,
            lat: end.lat,
            ele: Some(1234.0),
        })
        .unwrap();

    editor
        .apply(Op::MoveTo {
            at: 6,
            lon: end.lon,
            lat: end.lat + 0.0002,
            ele: Some(777.0),
            merge: false,
        })
        .unwrap();

    assert_eq!(point_at(&editor, 6).ele, Some(777.0));
    assert!(point_at(&editor, 6).marks.contains(Marks::ELE_COMPUTED));
    // And a recorded height beside it is still untouched.
    assert_eq!(point_at(&editor, 5).ele, Some(1005.0));
}

#[test]
fn a_drawn_route_has_no_spike_suggestions_and_refuses_to_accept_or_turn_one_down() {
    // 80 m steps with a 1.5 km out-and-back detour in the middle: a recorder would call the detour a spike.
    let mut editor = Editor::blank();
    let mut at = 0;
    let mut go = |editor: &mut Editor, north: f64, east: f64| {
        let place = fix(north, east, None, None);
        editor
            .apply(Op::Append {
                at,
                lon: place.lon,
                lat: place.lat,
                ele: Some(1000.0),
            })
            .unwrap();
        at += 1;
    };
    for i in 0..6 {
        go(&mut editor, i as f64 * 80.0, 0.0);
    }
    go(&mut editor, 400.0, 1500.0);
    for i in 6..12 {
        go(&mut editor, i as f64 * 80.0, 0.0);
    }

    let offered = editor.offer(None);
    assert!(offered.items.is_empty() && !offered.more);
    assert!(editor.suggestions().is_empty());
    assert_eq!(editor.accept_suggestion(6), Err(EditError::NoSuchSuggestion));
    assert_eq!(editor.accept_all_suggestions(), Err(EditError::Unchanged));
    assert_eq!(editor.dismiss_suggestion(6), Err(EditError::NoSuchSuggestion));
    assert_eq!(count(&editor), 13, "nothing was taken out");

    // The same line recorded, as a file, does get one: it is the drawing that has none.
    let recorded = trip_of(vec![
        (0..13)
            .map(|i| {
                let (north, east) = match i {
                    6 => (400.0, 1500.0),
                    i if i < 6 => (i as f64 * 80.0, 0.0),
                    i => ((i - 1) as f64 * 80.0, 0.0),
                };
                fix(north, east, Some(1000.0), Some(i * 10))
            })
            .collect(),
    ]);
    assert!(
        !Editor::new(recorded).unwrap().suggestions().is_empty(),
        "the case is a spike for a recording"
    );
}

#[test]
fn moves_that_ask_to_join_do_so_with_a_looked_up_height_too() {
    let mut editor = Editor::blank();
    draw(&mut editor, 2, |_| Some(1000.0));
    let steps = editor.steps().0;
    for east in 1..4 {
        editor
            .apply(Op::MoveTo {
                at: 1,
                lon: 8.8 + east as f64 * 0.0001,
                lat: 61.5001,
                ele: Some(1000.0 + east as f64),
                merge: true,
            })
            .unwrap();
    }
    assert_eq!(
        editor.steps().0,
        steps + 1,
        "a run of such moves of one point is one step"
    );
    assert_eq!(point_at(&editor, 1).ele, Some(1003.0));
    editor.undo();
    assert_eq!(point_at(&editor, 1).ele, Some(1000.0));
}

// ---------------------------------------------------------------------------------------------
// Random edits against a full measurement

/// A small, fixed random number generator (xorshift64*), so a failing seed can be run again.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    /// A number from 0 to `n` - 1.
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    /// From -1 to 1.
    fn signed(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1_u64 << 52) as f64 - 1.0
    }
    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
}

/// A segment that behaves like a recording: walking, resting for a minute or two, fixes now and then
/// at the same moment or a hair apart, a clock that goes back, a point without a time or a height,
/// heights that wander across the 3 m threshold.
fn random_segment(random: &mut Random, length: usize, base_second: i64) -> Vec<Point> {
    let timed = random.chance(90);
    let heights = random.chance(90);
    let (mut north, mut east, mut height, mut second) = (0.0_f64, 0.0_f64, 1000.0_f64, base_second);
    let mut resting = 0;
    let mut points = Vec::with_capacity(length);
    for _ in 0..length {
        if resting > 0 {
            resting -= 1;
            north += random.signed() * 2.0;
            east += random.signed() * 2.0;
        } else if random.chance(4) {
            resting = 6 + random.below(25);
        } else {
            north += 1.0 + random.signed() * 4.0;
            east += random.signed() * 3.0;
        }
        height += random.signed() * 1.6 + if random.chance(3) { random.signed() * 8.0 } else { 0.0 };
        // Mostly a few seconds, sometimes closer than the search's minimum spacing, rarely a jump back.
        second += match random.below(100) {
            0..=9 => 0,
            10..=12 => -(random.below(20) as i64),
            _ => 2 + random.below(9) as i64,
        };
        let mut point = fix(north, east, heights.then_some(height), timed.then_some(second));
        if random.chance(8) {
            // A fix a fraction of a second after the one before.
            point.time_ms = point.time_ms.map(|time| time + random.below(900) as i64 - 450);
        }
        if random.chance(4) {
            point.ele = None;
        }
        if random.chance(3) {
            point.time_ms = None;
        }
        if random.chance(10) {
            point.hr = Some(60 + random.below(100) as u16);
        }
        points.push(point);
    }
    points
}

fn random_trip(random: &mut Random) -> Trip {
    let segments = 1 + random.below(3);
    let mut parts = Vec::new();
    let mut second = 0;
    for _ in 0..segments {
        let length = 1 + random.below(160);
        parts.push(random_segment(random, length, second));
        second += 4000;
    }
    trip_of(parts)
}

/// How often the random edits removed a whole segment as two runs side by side (the random test checks it happened).
static WHOLE_SEGMENTS_AS_RUNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// How often the random drawing edits were made (not refused): the random tests check the generator reaches each.
static DRAWING_EDITS_MADE: [std::sync::atomic::AtomicUsize; 5] = [const { std::sync::atomic::AtomicUsize::new(0) }; 5];

/// A drawing edit at random: a point at the end of a segment or as a segment of its own (with a height, none, or a number that is
/// not one), a split, a merge, or a move that brings a height. Places that are refused are part of what is tried.
fn random_drawing_op(random: &mut Random, editor: &mut Editor) {
    let n = count(editor);
    // The place after the last point of each segment, in the line: where a new point can go.
    let mut ends = Vec::new();
    let mut end = 0;
    for segment in &editor.trip().segments {
        end += segment.points.len();
        ends.push(end);
    }
    let near = if n > 0 {
        point_at(editor, random.below(n))
    } else {
        fix(0.0, 0.0, None, None)
    };
    let (lon, lat) = (
        near.lon + random.signed() * 0.0005,
        (near.lat + random.signed() * 0.0005).clamp(-90.0, 90.0),
    );
    let ele = match random.below(5) {
        0 => None,
        1 => Some(f64::NAN),
        _ => Some(900.0 + random.signed() * 50.0),
    };
    let end_or_first = |random: &mut Random, ends: &[usize]| {
        if ends.is_empty() || random.chance(20) {
            0
        } else {
            ends[random.below(ends.len())]
        }
    };
    let (kind, made) = match random.below(8) {
        0..=2 => (
            0,
            editor.apply(Op::Append {
                at: end_or_first(random, &ends),
                lon,
                lat,
                ele,
            }),
        ),
        3 => {
            let at = if random.chance(30) {
                0
            } else {
                end_or_first(random, &ends)
            };
            (1, editor.apply(Op::NewSegment { at, lon, lat, ele }))
        }
        4..=5 if n > 0 => (2, editor.apply(Op::Split { at: random.below(n) })),
        6 if !ends.is_empty() => {
            // The last point of a segment, which is a break when another follows it.
            let at = ends[random.below(ends.len())] - 1;
            (3, editor.apply(Op::Merge { at }))
        }
        _ if n > 0 => (
            4,
            editor.apply(Op::MoveTo {
                at: random.below(n),
                lon,
                lat,
                ele,
                merge: random.chance(30),
            }),
        ),
        _ => return,
    };
    if made.is_ok() {
        DRAWING_EDITS_MADE[kind].fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
}

/// An edit at random: most are moves, inserts and deletes, a few trims, some undo and redo, and now and then one of the
/// edits that draw, split or merge.
fn random_op(random: &mut Random, editor: &mut Editor) {
    let n = count(editor);
    // A drawn route may have no point yet: all there is to do is draw one.
    if n == 0 || random.chance(16) {
        return random_drawing_op(random, editor);
    }
    let at = random.below(n);
    let p = point_at(editor, at);
    // Mostly a nudge of a few metres, now and then a jump of kilometres.
    let reach = if random.chance(10) { 0.05 } else { 0.0003 };
    let (lon, lat) = (
        p.lon + random.signed() * reach,
        (p.lat + random.signed() * reach).clamp(-90.0, 90.0),
    );
    match random.below(100) {
        0..=34 => {
            let _ = editor.apply(Op::Move {
                at,
                lon,
                lat,
                merge: random.chance(40),
            });
        }
        35..=54 => {
            let _ = editor.apply(Op::Insert { after: at, lon, lat });
        }
        55..=64 => {
            let _ = editor.apply(Op::Delete { at });
        }
        // A run of points, one step (a refusal across a break or past the end is part of what is tried).
        65..=69 => {
            let _ = editor.apply(Op::DeleteRange {
                at,
                count: 1 + random.below(6),
            });
        }
        // Several runs as one step, in any order, sometimes overlapping.
        70..=72 => {
            if random.chance(50) {
                // A whole segment as two runs side by side: it must go as a segment, not stay empty.
                let segments = &editor.trip().segments;
                let which = random.below(segments.len());
                let start: usize = segments[..which].iter().map(|s| s.points.len()).sum();
                let len = segments[which].points.len();
                if len >= 2 {
                    let split = 1 + random.below(len - 1);
                    if editor
                        .remove_runs(&[(start + split, len - split), (start, split)])
                        .is_ok()
                    {
                        WHOLE_SEGMENTS_AS_RUNS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                }
            } else {
                let other = random.below(n);
                let _ = editor.remove_runs(&[(at, 1 + random.below(4)), (other, 1 + random.below(4))]);
            }
        }
        // The suggestions: measuring them must leave the editor as it was, and accepting is an edit like the rest.
        73..=74 => {
            let found = editor.suggestions();
            match random.below(3) {
                0 => {
                    let _ = editor.accept_all_suggestions();
                }
                1 => {
                    if let Some(first) = found.first() {
                        let _ = editor.accept_suggestion(first.first);
                    }
                }
                _ => {
                    if let Some(first) = found.first() {
                        let _ = editor.dismiss_suggestion(first.first);
                    }
                }
            }
        }
        75..=78 if n > 12 => {
            let _ = editor.apply(Op::TrimStart { at });
        }
        79..=82 if n > 12 => {
            let _ = editor.apply(Op::TrimEnd { at });
        }
        83..=91 => {
            editor.undo();
        }
        92..=98 => {
            editor.redo();
        }
        _ => {
            editor.undo_all();
        }
    }
}

#[test]
fn after_random_edits_the_numbers_are_always_those_of_a_full_measurement() {
    let mut steps = 0;
    let mut edits_that_changed_a_pause = 0;
    for seed in 1..=300_u64 {
        let mut random = Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
        let original = random_trip(&mut random);
        let mut editor = Editor::new(original.clone()).unwrap();
        let mut states = vec![compute_stats(&original)];
        for _ in 0..60 {
            let pause_time = |stats: &turlink_core::TripStats| stats.totals.as_ref().and_then(|t| t.pause_time_s);
            let before = pause_time(states.last().unwrap());
            random_op(&mut random, &mut editor);
            let expected = compute_stats(editor.trip());
            assert_eq!(editor.stats(), expected, "seed {seed}, step {steps}");
            if pause_time(&expected) != before {
                edits_that_changed_a_pause += 1;
            }
            // No segment is ever left empty, and the trip keeps a point.
            assert!(
                editor.trip().segments.iter().all(|segment| !segment.points.is_empty()),
                "seed {seed}"
            );
            states.push(expected);
            steps += 1;
        }
        // However it went, every undo leads back to the file as it was opened, with its numbers.
        editor.undo_all();
        assert_eq!(editor.trip(), &original, "seed {seed}");
        assert_eq!(editor.stats(), states[0], "seed {seed}");
    }
    // The generator must reach what it is there to test: pauses are changed by edits, not left alone.
    assert!(
        edits_that_changed_a_pause > 100,
        "only {edits_that_changed_a_pause} of {steps} steps touched a pause"
    );
    // ... and removes a whole segment as runs side by side, which once left an empty segment.
    let whole = WHOLE_SEGMENTS_AS_RUNS.load(std::sync::atomic::Ordering::Relaxed);
    assert!(whole > 5, "only {whole} whole segments were removed as runs");
    // ... and draws, starts segments, splits, merges and moves with a looked-up height.
    for (kind, name) in ["appends", "new segments", "splits", "merges", "moves with a height"]
        .iter()
        .enumerate()
    {
        let made = DRAWING_EDITS_MADE[kind].load(std::sync::atomic::Ordering::Relaxed);
        assert!(made > 50, "only {made} {name} were made");
    }
}

#[test]
fn after_random_edits_to_a_drawn_route_the_numbers_are_always_those_of_a_full_measurement() {
    let mut steps = 0;
    for seed in 1..=200_u64 {
        let mut random = Random(seed.wrapping_mul(0xD1B5_4A32_D192_ED03) | 1);
        let mut editor = Editor::blank();
        for _ in 0..80 {
            random_op(&mut random, &mut editor);
            let expected = compute_stats(editor.trip());
            assert_eq!(editor.stats(), expected, "seed {seed}, step {steps}");
            assert!(
                editor.trip().segments.iter().all(|segment| !segment.points.is_empty()),
                "seed {seed}: no empty segment"
            );
            steps += 1;
        }
        // Every undo leads back to nothing, and the numbers with it.
        editor.undo_all();
        assert_eq!(editor.trip(), &Trip::default(), "seed {seed}");
        assert_eq!(editor.stats(), compute_stats(&Trip::default()), "seed {seed}");
    }
}

#[test]
fn a_big_trip_gives_a_full_measurement_after_an_edit() {
    // 20,000 points of the same kind (a debug build measures them in a moment; the 100,000-point
    // timing is in `examples/edits.rs` and the browser tests).
    let mut random = Random(7);
    let mut points = random_segment(&mut random, 20_000, 0);
    // Keep it timed, so that the pause search has all of it to do.
    for (i, point) in points.iter_mut().enumerate() {
        point.time_ms = Some(i as i64 * 3000);
    }
    let mut editor = Editor::new(trip_of(vec![points])).unwrap();
    for at in [0, 1, 9_999, 10_000, 19_998, 19_999] {
        let p = point_at(&editor, at);
        editor
            .apply(Op::Move {
                at,
                lon: p.lon + 0.0002,
                lat: p.lat,
                merge: false,
            })
            .unwrap();
        assert_numbers_are_a_full_measurement(&mut editor);
    }
    editor.apply(Op::Delete { at: 5_000 }).unwrap();
    editor.apply(Op::TrimStart { at: 100 }).unwrap();
    assert_numbers_are_a_full_measurement(&mut editor);
    editor.undo_all();
    assert_numbers_are_a_full_measurement(&mut editor);
}
