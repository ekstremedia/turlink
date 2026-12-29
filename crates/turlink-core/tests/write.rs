//! Writing GPX (`write_gpx`): the file the page's "Export" gives. What matters: a file that is exported and
//! opened again is the same trip (every fixture, to the last bit); points nobody touched keep exactly what the
//! recorder measured; what the visitor changed is marked, in an element a plain GPX reader can ignore; text is
//! escaped; the same trip is always the same bytes.

mod support;

use support::{fixture, gpx, manifest};
use turlink_core::{
    Editor, Marks, NAMESPACE, Op, Point, Route, Segment, Trip, Waypoint, compute_stats, parse_gpx, write_gpx,
};

/// Every committed fixture that opens and has something to write.
fn fixtures_that_open() -> Vec<String> {
    manifest()["fixtures"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(_, entry)| entry["expect"] == "ok" && entry["committed"] == true)
        .map(|(name, _)| name.clone())
        .collect()
}

fn written(trip: &Trip) -> String {
    write_gpx(trip)
}

/// The `<trkpt>` lines of a written file, in order.
fn point_lines(text: &str) -> Vec<&str> {
    text.lines()
        .filter(|line| line.trim_start().starts_with("<trkpt"))
        .collect()
}

fn trip_of(points: Vec<Point>) -> Trip {
    Trip {
        segments: vec![Segment { points }],
        ..Trip::default()
    }
}

/// A timed point with every sensor, `n` steps north.
fn full_point(n: usize) -> Point {
    let mut point = Point::new(61.5 + n as f64 * 0.0001, 8.8 + n as f64 * 0.00003);
    point.ele = Some(1000.0 + n as f64 * 1.5);
    point.time_ms = Some(1_783_146_600_000 + n as i64 * 10_250);
    point.hr = Some(100 + (n % 150) as u16);
    point.cad = Some(80 + (n % 100) as u16);
    point.atemp = Some(11.25 + (n % 20) as f64);
    point.wtemp = Some(7.5);
    point
}

// ---------------------------------------------------------------------------------------------
// Round trips

#[test]
fn every_fixture_exported_and_opened_again_is_the_same_trip_with_the_same_numbers() {
    let names = fixtures_that_open();
    assert!(names.len() >= 15, "the manifest lists the fixtures: {names:?}");
    for name in names {
        let trip = parse_gpx(&fixture(&name)).unwrap_or_else(|error| panic!("{name}: {error}"));
        let text = written(&trip);
        let again = parse_gpx(text.as_bytes()).unwrap_or_else(|error| panic!("{name} exported: {error}\n{text}"));

        // Totals, segments, waypoints, routes, sensors and every position and time are inside `Trip`'s equality.
        assert_eq!(again, trip, "{name}");
        assert_eq!(compute_stats(&again), compute_stats(&trip), "{name}: numbers");
        // And once more: writing is a fixed point, the same bytes for the same trip.
        assert_eq!(written(&again), text, "{name}: second export");
    }
}

#[test]
fn what_the_fixtures_hold_is_in_the_written_file() {
    // Sensors of both Garmin schemas, in the v2 element names.
    let trip = parse_gpx(&fixture("sensors-v1")).unwrap();
    let text = written(&trip);
    for tag in ["<gpxtpx:hr>", "<gpxtpx:cad>", "<gpxtpx:atemp>"] {
        assert!(text.contains(tag), "{tag}");
    }
    // Waypoints and routes are kept, with their texts.
    let trip = parse_gpx(&fixture("waypoints")).unwrap();
    let text = written(&trip);
    assert_eq!(text.matches("<wpt ").count(), trip.waypoints.len());
    assert!(trip.waypoints.iter().any(|w| w.name.is_some()));
    let trip = parse_gpx(&fixture("route-only")).unwrap();
    let text = written(&trip);
    assert_eq!(
        text.matches("<rtept ").count(),
        trip.routes.iter().map(|r| r.points.len()).sum::<usize>()
    );
    assert!(!text.contains("<trk>"), "a file with no recording gets no track");
    // A file with no times has no `<time>` and a file with no heights no `<ele>` in its track.
    assert!(!written(&parse_gpx(&fixture("no-times")).unwrap()).contains("<time>"));
    assert!(!written(&parse_gpx(&fixture("no-heights")).unwrap()).contains("<ele>"));
    // Separate runs stay separate.
    let trip = parse_gpx(&fixture("two-segments")).unwrap();
    assert_eq!(written(&trip).matches("<trkseg>").count(), trip.segments.len());
}

#[test]
fn the_file_is_utf8_without_a_doctype_and_declares_the_turlink_namespace() {
    let trip = parse_gpx(&fixture("latin1")).unwrap();
    let text = written(&trip);
    assert!(text.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"));
    assert!(!text.contains("<!DOCTYPE"));
    assert!(text.contains(&format!("xmlns:turlink=\"{NAMESPACE}\"")));
    assert!(text.contains("xmlns=\"http://www.topografix.com/GPX/1/1\""));
    // The Latin-1 file's letters are UTF-8 letters now.
    let name = trip.name.as_deref().unwrap();
    assert!(!name.is_ascii(), "the fixture has a non-ASCII name: {name}");
    assert!(text.contains(name));
    assert!(parse_gpx(text.as_bytes()).is_ok());
}

#[test]
fn the_same_trip_is_always_the_same_bytes() {
    let trip = parse_gpx(&fixture("jotunheimen")).unwrap();
    assert_eq!(written(&trip), written(&trip.clone()));
    assert_eq!(written(&trip), written(&parse_gpx(&fixture("jotunheimen")).unwrap()));
}

#[test]
fn numbers_are_written_so_that_they_read_back_exactly() {
    let mut point = Point::new(61.123_456_789_012_345, -8.000_000_000_000_1);
    point.ele = Some(1_234.567_890_123_456_7);
    point.atemp = Some(-0.000_000_1);
    point.time_ms = Some(1_783_146_600_123);
    let trip = trip_of(vec![point.clone(), Point::new(61.2, 8.9)]);
    let again = parse_gpx(written(&trip).as_bytes()).unwrap();
    assert_eq!(again.segments[0].points[0], point);
}

// ---------------------------------------------------------------------------------------------
// What an edit leaves in the file

/// A trip of five full points, edited: one moved, one inserted (with a computed height), one deleted.
fn edited() -> (Trip, Trip) {
    let original = trip_of((0..6).map(full_point).collect());
    let mut editor = Editor::new(original.clone()).unwrap();
    let place = editor.trip().segments[0].points[2].clone();
    editor
        .apply(Op::Move {
            at: 2,
            lon: place.lon + 0.0001,
            lat: place.lat,
            merge: false,
        })
        .unwrap();
    editor
        .apply(Op::Insert {
            after: 3,
            lon: 8.8001,
            lat: 61.5004,
        })
        .unwrap();
    editor.apply(Op::Delete { at: 0 }).unwrap();
    (original, editor.trip().clone())
}

#[test]
fn moved_and_inserted_points_are_marked_and_untouched_points_are_the_recorders_byte_for_byte() {
    let (original, edited) = edited();
    let before = written(&original);
    let after = written(&edited);
    let (before, after) = (point_lines(&before), point_lines(&after));

    // Point 0 was deleted; 1 stays, 2 was moved, 3 stays, a new point follows 3, then 4 and 5 stay.
    assert_eq!(after.len(), before.len());
    let untouched = [
        (before[1], after[0]),
        (before[3], after[2]),
        (before[4], after[4]),
        (before[5], after[5]),
    ];
    for (was, is) in untouched {
        assert_eq!(is, was, "an untouched point is written exactly as it was");
        assert!(!is.contains("turlink:"), "{is}");
    }

    // Moved: the new place, but the time and every sensor are the recorder's, and the mark says so.
    let moved = after[1];
    assert!(moved.contains(r#"<turlink:marks moved="1"/>"#), "{moved}");
    assert!(moved.contains("<time>2026-07-04T06:30:20.500Z</time>"), "{moved}");
    for tag in [
        "<gpxtpx:hr>102<",
        "<gpxtpx:cad>82<",
        "<gpxtpx:atemp>13.25<",
        "<gpxtpx:wtemp>7.5<",
    ] {
        assert!(moved.contains(tag), "{tag} in {moved}");
    }
    assert_ne!(
        moved.split("<time>").next(),
        before[2].split("<time>").next(),
        "the place changed"
    );

    // Inserted: no time and no sensors, a computed height, and all of it said.
    let inserted = after[3];
    assert!(
        inserted.contains(r#"<turlink:marks inserted="1" eleComputed="1"/>"#),
        "{inserted}"
    );
    assert!(inserted.contains("<ele>"), "{inserted}");
    assert!(
        !inserted.contains("<time>") && !inserted.contains("gpxtpx"),
        "{inserted}"
    );
}

#[test]
fn an_edited_trip_exported_and_opened_again_is_the_same_trip_marks_and_all() {
    let (_, edited) = edited();
    let text = written(&edited);
    let again = parse_gpx(text.as_bytes()).unwrap();
    assert_eq!(again, edited);
    assert!(again.segments[0].points.iter().any(|p| p.marks.contains(Marks::MOVED)));
    assert!(
        again.segments[0]
            .points
            .iter()
            .any(|p| p.marks.contains(Marks::INSERTED))
    );
    assert!(
        again.segments[0]
            .points
            .iter()
            .any(|p| p.marks.contains(Marks::ELE_COMPUTED))
    );
}

#[test]
fn a_plain_reader_that_ignores_the_marks_still_reads_the_track() {
    let (_, edited) = edited();
    let text = written(&edited);
    // What a reader that does not know TurLink sees: the same file without its extension elements.
    let plain: String = text
        .lines()
        .map(|line| match line.find("<turlink:marks") {
            Some(start) => {
                let end = start + line[start..].find("/>").unwrap() + 2;
                format!("{}{}", &line[..start], &line[end..])
            }
            None => line.to_owned(),
        })
        .collect::<Vec<_>>()
        .join("\n");
    assert!(!plain.contains("turlink:marks"));
    let trip = parse_gpx(plain.as_bytes()).unwrap();
    let mut expected = edited.clone();
    for point in &mut expected.segments[0].points {
        point.marks = Marks::NONE;
    }
    assert_eq!(
        trip, expected,
        "the same places, times and sensors; only the marks are not known"
    );
}

#[test]
fn marks_are_only_read_from_the_extensions_of_a_track_point_and_only_when_set() {
    let text = gpx(r#"<trk><trkseg>
        <trkpt lat="61.5" lon="8.8"><extensions><turlink:marks moved="1" inserted="0" eleComputed="true" other="1"/></extensions></trkpt>
        <trkpt lat="61.6" lon="8.8"><extensions><marks moved="1"/></extensions></trkpt>
        <trkpt lat="61.7" lon="8.8"><marks moved="1"/></trkpt>
        </trkseg></trk>"#);
    let trip = parse_gpx(text.replace("<gpx ", "<gpx xmlns:turlink=\"x\" ").as_bytes()).unwrap();
    let marks: Vec<Marks> = trip.segments[0].points.iter().map(|p| p.marks).collect();
    assert_eq!(marks[0], Marks::MOVED.with(Marks::ELE_COMPUTED));
    assert_eq!(marks[1], Marks::MOVED, "found by local name, as the sensors are");
    assert_eq!(marks[2], Marks::NONE, "not inside <extensions>");
}

// ---------------------------------------------------------------------------------------------
// Text, and strange trips

#[test]
fn hostile_names_are_escaped_and_come_back_as_they_were() {
    let hostile = "Tom & Jerry's <\"best\"> trip ]]> &amp; &#38; </gpx><gpx>";
    let trip = Trip {
        name: Some(hostile.to_owned()),
        segments: vec![Segment {
            points: vec![Point::new(61.5, 8.8), Point::new(61.6, 8.8)],
        }],
        description: Some("Sightseeing <with> & friends".into()),
        routes: vec![Route {
            name: Some("<rte>&".to_owned()),
            points: vec![Point::new(61.5, 8.8)],
        }],
        waypoints: vec![Waypoint {
            lat: 61.5,
            lon: 8.8,
            ele: Some(10.0),
            name: Some("<script>alert(1)</script>".to_owned()),
            desc: Some("line one\nline two\ttabbed \"quoted\" 'single' é ø 𝔘".to_owned()),
            sym: Some("a&b".to_owned()),
        }],
    };
    let text = written(&trip);
    // No raw markup from the names got through: the document has the elements we wrote and no others.
    assert!(!text.contains("<script>") && !text.contains("<gpx><"));
    assert_eq!(text.matches("<gpx ").count(), 1);
    assert_eq!(text.matches("</gpx>").count(), 1);
    assert!(
        text.contains("Tom &amp; Jerry's &lt;\"best\"&gt; trip ]]&gt; &amp;amp; &amp;#38; &lt;/gpx&gt;&lt;gpx&gt;")
    );
    assert_eq!(parse_gpx(text.as_bytes()).unwrap(), trip);
}

#[test]
fn characters_xml_cannot_hold_are_dropped_and_carriage_returns_survive() {
    let trip = Trip {
        name: Some("bell\u{7} nul\u{1}\u{1f} fffe\u{fffe} ok\r\nnext".to_owned()),
        segments: vec![Segment {
            points: vec![Point::new(61.5, 8.8)],
        }],
        ..Trip::default()
    };
    let text = written(&trip);
    assert!(
        !text
            .chars()
            .any(|c| matches!(c, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}'))
    );
    let again = parse_gpx(text.as_bytes()).unwrap();
    assert_eq!(again.name.as_deref(), Some("bell nul fffe ok\r\nnext"));
}

#[test]
fn empty_segments_empty_routes_and_points_without_a_place_are_left_out() {
    let mut nowhere = Point::new(61.5, 8.8);
    nowhere.lat = f64::NAN;
    let trip = Trip {
        segments: vec![
            Segment { points: vec![] },
            Segment {
                points: vec![Point::new(61.5, 8.8), nowhere.clone(), Point::new(61.6, 8.8)],
            },
            Segment { points: vec![nowhere] },
        ],
        routes: vec![Route {
            name: Some("empty".into()),
            points: vec![],
        }],
        waypoints: vec![],
        name: None,
        description: None,
    };
    let text = written(&trip);
    assert_eq!(text.matches("<trkseg>").count(), 1);
    assert_eq!(text.matches("<trkpt ").count(), 2);
    assert!(!text.contains("<rte>") && !text.contains("NaN"));
    let again = parse_gpx(text.as_bytes()).unwrap();
    assert_eq!(again.segments.len(), 1);
    assert_eq!(again.segments[0].points.len(), 2);
}

#[test]
fn values_a_reader_could_not_read_are_not_written() {
    let mut point = Point::new(61.5, 8.8);
    point.ele = Some(f64::INFINITY);
    point.atemp = Some(f64::NAN);
    point.time_ms = Some(i64::MAX);
    let text = written(&trip_of(vec![point, Point::new(61.6, 8.8)]));
    assert!(!text.contains("inf") && !text.contains("NaN") && !text.contains("<time>") && !text.contains("<ele>"));
    assert!(!text.contains("<extensions>"), "nothing to put in them");
    assert!(parse_gpx(text.as_bytes()).is_ok());
}

#[test]
fn a_heart_rate_or_cadence_the_garmin_schema_cannot_hold_is_not_written() {
    // The reader takes a value as the file says it; Garmin's unsignedByte stops at 255 (a cadence at 254).
    let mut high = Point::new(61.5, 8.8);
    high.hr = Some(256);
    high.cad = Some(255);
    let mut edge = Point::new(61.6, 8.8);
    edge.hr = Some(255);
    edge.cad = Some(254);
    let mut one = Point::new(61.7, 8.8);
    one.hr = Some(300);
    one.cad = Some(90);
    let text = written(&trip_of(vec![high, edge, one]));
    let lines = point_lines(&text);

    // Nothing at all to put in the extensions of the first point.
    assert!(
        !lines[0].contains("extensions") && !lines[0].contains("hr"),
        "{}",
        lines[0]
    );
    // The largest values the schema allows are written.
    assert!(
        lines[1].contains("<gpxtpx:hr>255</gpxtpx:hr><gpxtpx:cad>254</gpxtpx:cad>"),
        "{}",
        lines[1]
    );
    // One value out of range does not take the other with it.
    assert!(
        !lines[2].contains("gpxtpx:hr") && lines[2].contains("<gpxtpx:cad>90</gpxtpx:cad>"),
        "{}",
        lines[2]
    );

    // Read again: what was out of range is not there (the one place a round trip is not the identity).
    let again = parse_gpx(text.as_bytes()).unwrap();
    let points = &again.segments[0].points;
    assert_eq!((points[0].hr, points[0].cad), (None, None));
    assert_eq!((points[1].hr, points[1].cad), (Some(255), Some(254)));
    assert_eq!((points[2].hr, points[2].cad), (None, Some(90)));
}

#[test]
fn a_trip_with_only_waypoints_is_a_file_with_only_waypoints() {
    let trip = parse_gpx(&fixture("waypoints-only")).unwrap();
    let text = written(&trip);
    assert!(!text.contains("<trk>") && !text.contains("<rte>"));
    assert_eq!(parse_gpx(text.as_bytes()).unwrap(), trip);
}

// ---------------------------------------------------------------------------------------------
// A drawn route

#[test]
fn a_drawn_route_is_a_track_without_times_whose_computed_heights_are_marked_and_that_opens_again_the_same() {
    let mut editor = Editor::blank();
    for (at, ele) in [Some(1000.5), Some(1010.25), None, Some(1030.0)]
        .into_iter()
        .enumerate()
    {
        editor
            .apply(Op::Append {
                at,
                lon: 8.8,
                lat: 61.5 + at as f64 * 0.0001,
                ele,
            })
            .unwrap();
    }
    editor
        .apply(Op::NewSegment {
            at: 4,
            lon: 8.81,
            lat: 61.5,
            ele: Some(900.0),
        })
        .unwrap();
    let text = written(editor.trip());

    // No `<time>` at all, and no sensors: nothing measured them.
    assert!(!text.contains("<time>") && !text.contains("gpxtpx:TrackPointExtension>"));
    assert_eq!(text.matches("<trkseg>").count(), 2, "the break is kept");
    // A height that was looked up is marked as computed, and nothing else is: a drawn point is not "inserted".
    let lines = point_lines(&text);
    assert_eq!(lines.len(), 5);
    assert!(lines[0].contains(r#"<ele>1000.5</ele><extensions><turlink:marks eleComputed="1"/></extensions>"#));
    assert!(lines.iter().all(|line| !line.contains("inserted")));
    // The point the terrain had nothing for has no height and no mark: absent, not 0.
    assert_eq!(lines[2], r#"      <trkpt lat="61.5002" lon="8.8"></trkpt>"#);

    // Opened again it is the same trip, marks included, and still without a time or a speed.
    let reread = parse_gpx(text.as_bytes()).unwrap();
    assert_eq!(&reread, editor.trip());
    let totals = compute_stats(&reread).totals.unwrap();
    assert_eq!(
        (totals.duration_s, totals.moving_time_s, totals.average_moving_speed_ms),
        (None, None, None)
    );
}

#[test]
fn the_blank_document_is_the_empty_one_the_writer_makes_and_is_not_a_trip() {
    let blank = turlink_core::blank_gpx();
    assert_eq!(blank, turlink_core::BLANK_GPX);
    // Today the writer makes exactly the constant. If the writer's header ever changes this test goes red as a
    // reminder, and the constant stays as it is (saved drawings are recognised by it); then this line is what changes.
    assert_eq!(blank, written(&Trip::default()));
    // As a file it has no point: the reader refuses it, which is why a drawn route is opened with `Editor::blank`.
    assert_eq!(parse_gpx(blank.as_bytes()).unwrap_err().code(), "no_track");
}

#[test]
fn what_the_writer_makes_of_an_empty_trip_is_read_as_a_gpx_with_nothing_in_it() {
    // Not as a damaged file or another kind of file: a well-formed GPX 1.1 that has no point, which is the only thing
    // the page's drawn route and its kept copy can be (the writer cannot silently make something the reader balks at).
    let text = written(&Trip::default());
    assert_eq!(parse_gpx(text.as_bytes()).unwrap_err().code(), "no_track");
    assert_eq!(
        parse_gpx(turlink_core::BLANK_GPX.as_bytes()).unwrap_err().code(),
        "no_track"
    );
}

// ---------------------------------------------------------------------------------------------
// Size and speed

#[test]
fn a_hundred_thousand_points_are_written_in_a_moment_and_read_back_exactly() {
    // What a recorder writes: positions to six decimals, whole seconds, a height and a heart rate (the
    // reader takes at most 20 MiB, so a file with every sensor and a dozen digits a point would not open again).
    let points: Vec<Point> = (0..100_000)
        .map(|n| {
            let round = |degrees: f64| (degrees * 1e6).round() / 1e6;
            let mut point = Point::new(round(61.5 + n as f64 * 0.00001), round(8.8 + n as f64 * 0.000003));
            point.ele = Some((1000.0 + n as f64 * 0.1).round() / 10.0);
            point.time_ms = Some(1_783_146_600_000 + n as i64 * 1000);
            point.hr = Some(100 + (n % 150) as u16);
            point
        })
        .collect();
    let trip = trip_of(points);
    let started = std::time::Instant::now();
    let text = written(&trip);
    let elapsed = started.elapsed();
    eprintln!(
        "100,000 points written in {elapsed:?} ({} bytes{})",
        text.len(),
        if cfg!(debug_assertions) { ", debug build" } else { "" }
    );
    // A debug build is 10-30 times slower than the release one the page runs (examples/export.rs times that).
    assert!(elapsed.as_secs_f64() < 5.0, "{elapsed:?}");
    assert_eq!(point_lines(&text).len(), 100_000);
    assert_eq!(parse_gpx(text.as_bytes()).unwrap(), trip);
}

/// Android records these in its own namespace. An inserted vertex must not invent readings.
#[test]
fn android_position_readings_survive_export_and_ignore_an_unrelated_speed() {
    let bytes = br#"<gpx version="1.1" xmlns:a="https://nesthus.no/gpx/1" xmlns:x="urn:other">
        <trk><trkseg>
        <trkpt lat="60" lon="10"><extensions><a:speed>1.25</a:speed><a:heading>67.5</a:heading><a:accuracy>4.5</a:accuracy><x:speed>90</x:speed></extensions></trkpt>
        <trkpt lat="60.001" lon="10"><extensions><x:speed>12</x:speed><a:accuracy>-1</a:accuracy><a:heading>NaN</a:heading></extensions></trkpt>
        </trkseg></trk></gpx>"#;
    let parsed = parse_gpx(bytes).unwrap();
    let text = written(&parsed);
    let lines = point_lines(&text);
    assert!(text.contains("https://nesthus.no/gpx/1"));
    for expected in [":speed>1.25<", ":heading>67.5<", ":accuracy>4.5<"] {
        assert!(lines[0].contains(expected), "{expected}");
    }
    assert!(!lines[1].contains("<extensions>"));
    assert_eq!(parse_gpx(text.as_bytes()).unwrap(), parsed);

    let mut editor = Editor::new(parsed).unwrap();
    editor
        .apply(Op::Insert {
            after: 0,
            lon: 10.0,
            lat: 60.0005,
        })
        .unwrap();
    let inserted = written(editor.trip());
    assert!(!point_lines(&inserted)[1].contains("nesthus:"));
    assert!(editor.undo());
    assert_eq!(written(editor.trip()), text);
}
