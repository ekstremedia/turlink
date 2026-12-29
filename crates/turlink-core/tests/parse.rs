//! Reading GPX: what is accepted, every way it is refused, and that no input makes it panic.

mod support;

use support::{fixture, gpx, manifest, parse, point, track};
use turlink_core::{Error, MAX_GPX_BYTES, compute_stats, parse_gpx};

const TWO_POINTS: &str = r#"<gpx><trk><trkseg>
<trkpt lat="61.5" lon="8.8"><ele>1000</ele></trkpt>
<trkpt lat="61.5001" lon="8.8001"><ele>1004</ele></trkpt>
</trkseg></trk></gpx>"#;

fn refused(input: impl AsRef<[u8]>) -> Error {
    parse_gpx(input.as_ref()).expect_err("the input should be refused")
}

// ---------------------------------------------------------------------------------------------
// The fixtures
// ---------------------------------------------------------------------------------------------

#[test]
fn every_fixture_the_manifest_calls_ok_is_read_as_the_manifest_says() {
    let manifest = manifest();
    let mut checked = 0;
    for (name, entry) in manifest["fixtures"].as_object().unwrap() {
        // `big`, `big-spiked` and `over-limit` are generated and git-ignored; `big_tracks_...` builds its own.
        if entry["expect"] != "ok" || entry["committed"] != true {
            continue;
        }
        let trip = parse_gpx(&fixture(name)).unwrap_or_else(|error| panic!("{name}: {error}"));
        let facts = &entry["facts"];
        let points: usize = trip.segments.iter().map(|segment| segment.points.len()).sum();
        if facts["kind"] == "track" {
            assert_eq!(points as u64, facts["pointCount"], "{name}: points");
            assert_eq!(trip.segments.len() as u64, facts["segmentCount"], "{name}: segments");
            assert_eq!(
                trip.segments.iter().all(|s| s.points.iter().all(|p| p.ele.is_some())),
                facts["hasHeights"]
            );
            assert_eq!(
                trip.segments
                    .iter()
                    .all(|s| s.points.iter().all(|p| p.time_ms.is_some())),
                facts["hasTimes"]
            );
        } else if facts["kind"] == "waypoints" {
            assert_eq!(
                (points, trip.segments.len(), trip.routes.len()),
                (0, 0, 0),
                "{name}: only waypoints"
            );
            assert!(!trip.waypoints.is_empty(), "{name}: has waypoints");
        } else {
            assert_eq!((points, trip.segments.len()), (0, 0), "{name}: a route has no segments");
            assert_eq!(trip.routes.len(), 1);
            assert_eq!(trip.routes[0].points.len() as u64, facts["pointCount"]);
        }
        checked += 1;
    }
    assert!(checked >= 12, "only {checked} fixtures were checked");
}

#[test]
fn the_fixtures_that_must_be_refused_give_the_matching_error() {
    for (name, code) in [
        ("empty", "empty"),
        ("malformed", "invalid_xml"),
        ("doctype", "unsupported_doctype"),
        // Every DOCTYPE is refused, also one that declares nothing (kart3d opened that one).
        ("harmless-doctype", "unsupported_doctype"),
        ("not-gpx", "not_gpx"),
        ("invalid-coordinate", "invalid_coordinate"),
        ("no-points", "no_track"),
        ("utf-16", "unsupported_encoding"),
    ] {
        let error = parse_gpx(&fixture(name)).expect_err(name);
        assert_eq!(error.code(), code, "{name}: {error}");
    }
}

#[test]
fn waypoints_keep_their_names_heights_and_escaping() {
    let trip = parse_gpx(&fixture("waypoints")).unwrap();
    let expected = manifest()["fixtures"]["waypoints"]["facts"]["waypoints"].clone();
    assert_eq!(trip.waypoints.len(), expected.as_array().unwrap().len());
    for (waypoint, fact) in trip.waypoints.iter().zip(expected.as_array().unwrap()) {
        assert_eq!(waypoint.name.as_deref(), fact["name"].as_str());
        assert!((waypoint.lat - fact["lat"].as_f64().unwrap()).abs() < 1e-9);
        assert!((waypoint.lon - fact["lon"].as_f64().unwrap()).abs() < 1e-9);
        assert_eq!(waypoint.ele, fact["eleM"].as_f64());
    }
    // `&amp;`, `&lt;` and a non-ASCII letter all come out as the text they stand for.
    let names: Vec<_> = trip.waypoints.iter().filter_map(|w| w.name.as_deref()).collect();
    assert!(names.contains(&"Rast & mat") && names.contains(&"Bru <ny>") && names.contains(&"Utsikt – Åsen"));
}

#[test]
fn the_route_fixture_is_a_route_with_heights_and_no_times() {
    let trip = parse_gpx(&fixture("route-only")).unwrap();
    assert!(trip.segments.is_empty());
    let route = &trip.routes[0];
    assert_eq!(route.name.as_deref(), Some("Route only"));
    assert!(
        route
            .points
            .iter()
            .all(|point| point.ele.is_some() && point.time_ms.is_none())
    );
    assert_eq!(trip.name.as_deref(), Some("Route only"));
}

#[test]
fn the_trip_is_named_from_the_metadata_or_else_the_first_track() {
    assert_eq!(
        parse_gpx(&fixture("two-segments")).unwrap().name.as_deref(),
        Some("Two segments")
    );
    let only_track = parse(&gpx(
        "<trk><name> Morning walk </name><trkseg><trkpt lat=\"61\" lon=\"8\"/></trkseg></trk>",
    ));
    assert_eq!(only_track.name.as_deref(), Some("Morning walk"));
    let both = parse(&gpx(
        "<metadata><name>From metadata</name></metadata><trk><name>From track</name><trkseg><trkpt lat=\"61\" lon=\"8\"/></trkseg></trk>",
    ));
    assert_eq!(both.name.as_deref(), Some("From metadata"));
    assert_eq!(parse(TWO_POINTS).name, None);
}

// ---------------------------------------------------------------------------------------------
// Structure: segments, routes, waypoints, namespaces
// ---------------------------------------------------------------------------------------------

#[test]
fn every_trkseg_of_every_trk_is_a_segment_in_file_order_and_empty_ones_are_left_out() {
    let trip = parse(&gpx(
        r#"<trk><trkseg><trkpt lat="61" lon="8"/><trkpt lat="61.1" lon="8"/></trkseg><trkseg></trkseg></trk>
<trk><trkseg><trkpt lat="62" lon="8"/></trkseg></trk>"#,
    ));
    let lengths: Vec<usize> = trip.segments.iter().map(|segment| segment.points.len()).collect();
    assert_eq!(lengths, [2, 1]);
    assert_eq!(trip.segments[1].points[0].lat, 62.0);
}

#[test]
fn a_gpx_with_only_waypoints_or_only_a_route_is_readable() {
    let waypoints = parse(&gpx(r#"<wpt lat="61" lon="8"><name>Hut</name></wpt>"#));
    assert_eq!((waypoints.segments.len(), waypoints.waypoints.len()), (0, 1));
    let route = parse(&gpx(
        r#"<rte><rtept lat="61" lon="8"/><rtept lat="61.1" lon="8"/></rte><rte></rte>"#,
    ));
    assert_eq!(route.routes.len(), 1, "a route with no points is left out");
}

#[test]
fn any_namespace_prefix_is_ignored_when_matching_names() {
    let trip = parse(
        r#"<g:gpx xmlns:g="http://www.topografix.com/GPX/1/1"><g:trk><g:trkseg>
<g:trkpt lat="61" lon="8"><g:ele>5</g:ele></g:trkpt></g:trkseg></g:trk></g:gpx>"#,
    );
    assert_eq!(trip.segments[0].points[0].ele, Some(5.0));
}

#[test]
fn elements_in_the_wrong_place_are_ignored() {
    let trip = parse(&gpx(
        r#"<extensions><trkpt lat="1" lon="1"/><wpt lat="1" lon="1"/></extensions>
<foo><wpt lat="1" lon="1"/><trk><trkseg><trkpt lat="1" lon="1"/></trkseg></trk></foo>
<trk><trkseg><bar><trkpt lat="1" lon="1"/></bar><trkpt lat="61" lon="8"/></trkseg></trk>"#,
    ));
    assert_eq!(trip.waypoints.len(), 0);
    assert_eq!(trip.segments.len(), 1);
    assert_eq!(trip.segments[0].points.len(), 1);
    assert_eq!(trip.segments[0].points[0].lat, 61.0);
}

#[test]
fn a_height_or_time_that_cannot_be_read_is_none_and_the_point_is_kept() {
    let trip = parse(&gpx(r#"<trk><trkseg>
<trkpt lat="61" lon="8"><ele>high</ele><time>yesterday</time></trkpt>
<trkpt lat="61" lon="8"><ele>NaN</ele><time>2026-02-30T00:00:00Z</time></trkpt>
<trkpt lat="61" lon="8"><ele></ele><time/></trkpt>
<trkpt lat="61" lon="8"><ele>0x10</ele></trkpt>
<trkpt lat="61" lon="8"><ele>1e999</ele></trkpt>
<trkpt lat="61" lon="8"><ele>12.5</ele><time>2026-07-04T06:30:00+02:00</time></trkpt>
</trkseg></trk>"#));
    let points = &trip.segments[0].points;
    assert_eq!(points.len(), 6);
    assert!(
        points[..5]
            .iter()
            .all(|point| point.ele.is_none() && point.time_ms.is_none())
    );
    assert_eq!(points[5].ele, Some(12.5));
    assert_eq!(points[5].time_ms, Some(1_783_146_600_000 - 2 * 3_600_000));
}

#[test]
fn entities_cdata_and_a_byte_order_mark_are_handled() {
    let text = gpx(
        r#"<wpt lat="61" lon="8"><name>A &amp; B &#x41;&#66; &lt;c&gt; &quot;d&quot; &apos;e&apos;</name>
<desc><![CDATA[<b>bold</b> & more]]></desc><sym>&nbsp;flag</sym></wpt>"#,
    );
    let trip = parse(&text);
    assert_eq!(trip.waypoints[0].name.as_deref(), Some("A & B AB <c> \"d\" 'e'"));
    assert_eq!(trip.waypoints[0].desc.as_deref(), Some("<b>bold</b> & more"));
    // An entity nobody declared is kept as written, as kart3d does.
    assert_eq!(trip.waypoints[0].sym.as_deref(), Some("&nbsp;flag"));

    let mut with_bom = vec![0xEF, 0xBB, 0xBF];
    with_bom.extend_from_slice(text.as_bytes());
    assert_eq!(parse_gpx(&with_bom).unwrap(), trip);
}

#[test]
fn a_waypoint_keeps_its_description_symbol_and_leaves_out_empty_text() {
    let trip = parse(&gpx(
        r#"<wpt lat="61" lon="8"><ele>900</ele><name>  </name><desc> Nice view </desc><sym>Summit</sym></wpt>"#,
    ));
    let waypoint = &trip.waypoints[0];
    assert_eq!(
        (
            waypoint.name.as_deref(),
            waypoint.desc.as_deref(),
            waypoint.sym.as_deref()
        ),
        (None, Some("Nice view"), Some("Summit"))
    );
    assert_eq!(waypoint.ele, Some(900.0));
}

// ---------------------------------------------------------------------------------------------
// Sensors
// ---------------------------------------------------------------------------------------------

#[test]
fn sensors_are_read_under_the_v1_prefix_ns3_and_the_v2_prefix_gpxtpx() {
    let manifest = manifest();
    for (name, hr_max, cad_max) in [("sensors-v1", 152, 90), ("sensors-v2", 148, 91)] {
        let facts = &manifest["fixtures"][name]["facts"];
        let points = &parse_gpx(&fixture(name)).unwrap().segments[0].points;
        let missing: Vec<usize> = points
            .iter()
            .enumerate()
            .filter(|(_, p)| p.hr.is_none())
            .map(|(i, _)| i)
            .collect();
        let expected_missing: Vec<usize> = facts["hrMissingIndices"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i.as_u64().unwrap() as usize)
            .collect();
        assert_eq!(missing, expected_missing, "{name}: the five points with no heart rate");
        let hrs: Vec<u16> = points.iter().filter_map(|p| p.hr).collect();
        assert_eq!(
            (hrs.iter().min().copied(), hrs.iter().max().copied()),
            (Some(90), Some(hr_max)),
            "{name}"
        );
        assert_eq!(points.iter().filter_map(|p| p.cad).max(), Some(cad_max), "{name}");
        let temperatures: Vec<f64> = points.iter().filter_map(|p| p.atemp).collect();
        assert_eq!(
            temperatures.len(),
            points.len(),
            "{name}: every point has a temperature"
        );
        assert_eq!(
            temperatures.iter().copied().fold(f64::MAX, f64::min),
            facts["atempMinC"].as_f64().unwrap()
        );
        assert_eq!(
            temperatures.iter().copied().fold(f64::MIN, f64::max),
            facts["atempMaxC"].as_f64().unwrap()
        );
        assert!(points.iter().all(|p| p.wtemp.is_none()));
    }
}

#[test]
fn the_older_gpxdata_style_and_water_temperature_are_read_too() {
    let trip = parse(&gpx(r#"<trk><trkseg><trkpt lat="61" lon="8"><extensions>
<gpxdata:hr xmlns:gpxdata="http://www.cluetrust.com/XML/GPXDATA/1/0">142</gpxdata:hr>
<gpxdata:cadence xmlns:gpxdata="http://www.cluetrust.com/XML/GPXDATA/1/0">88</gpxdata:cadence>
<gpxdata:temp xmlns:gpxdata="http://www.cluetrust.com/XML/GPXDATA/1/0">7.5</gpxdata:temp>
<x:deeper xmlns:x="urn:x"><x:wtemp>4.25</x:wtemp></x:deeper>
</extensions></trkpt></trkseg></trk>"#));
    let point = &trip.segments[0].points[0];
    assert_eq!(
        (point.hr, point.cad, point.atemp, point.wtemp),
        (Some(142), Some(88), Some(7.5), Some(4.25))
    );
}

#[test]
fn a_sensor_value_outside_what_is_plausible_is_unknown_not_clamped() {
    let reading = |tag: &str, value: &str| {
        let trip = parse(&gpx(&format!(
            r#"<trk><trkseg><trkpt lat="61" lon="8"><extensions><gpxtpx:TrackPointExtension><gpxtpx:{tag}>{value}</gpxtpx:{tag}></gpxtpx:TrackPointExtension></extensions></trkpt></trkseg></trk>"#
        )));
        let point = trip.segments[0].points[0].clone();
        (
            point.hr.map(f64::from),
            point.cad.map(f64::from),
            point.atemp,
            point.wtemp,
        )
    };
    assert_eq!(reading("hr", "0").0, None, "0 bpm is a sensor that dropped out");
    assert_eq!(reading("hr", "1").0, Some(1.0));
    assert_eq!(reading("hr", "300").0, Some(300.0));
    assert_eq!(reading("hr", "301").0, None);
    assert_eq!(reading("hr", "-5").0, None);
    assert_eq!(reading("hr", "70000").0, None);
    assert_eq!(reading("hr", "140.6").0, Some(141.0));
    assert_eq!(reading("hr", "fast").0, None);
    assert_eq!(reading("cad", "0").1, Some(0.0), "standing still has cadence 0");
    assert_eq!(reading("cad", "501").1, None);
    assert_eq!(reading("atemp", "-100").2, Some(-100.0));
    assert_eq!(reading("atemp", "-100.5").2, None);
    assert_eq!(reading("wtemp", "100.1").3, None);
}

#[test]
fn sensors_only_count_inside_a_track_points_extensions() {
    let trip = parse(&gpx(
        r#"<trk><extensions><hr>99</hr></extensions><trkseg><extensions><hr>99</hr></extensions>
<trkpt lat="61" lon="8"><hr>98</hr><extensions><hr>140</hr></extensions></trkpt></trkseg></trk>
<rte><rtept lat="61" lon="8"><extensions><hr>97</hr></extensions><time>2026-07-04T06:30:00Z</time></rtept></rte>"#,
    ));
    assert_eq!(trip.segments[0].points[0].hr, Some(140));
    let route_point = &trip.routes[0].points[0];
    assert_eq!(
        (route_point.hr, route_point.time_ms),
        (None, None),
        "a plan has no sensors and no clock"
    );
}

// ---------------------------------------------------------------------------------------------
// Every error
// ---------------------------------------------------------------------------------------------

#[test]
fn too_large_is_checked_first_and_the_limit_itself_is_fine() {
    let at_limit = {
        let mut text = TWO_POINTS.to_owned();
        text.push_str(&" ".repeat(MAX_GPX_BYTES - text.len()));
        text
    };
    assert_eq!(at_limit.len(), MAX_GPX_BYTES);
    assert!(parse_gpx(at_limit.as_bytes()).is_ok());

    let over = vec![b'x'; MAX_GPX_BYTES + 1];
    // Even though it is not XML at all, the size is what is reported, and it is not read.
    assert_eq!(
        refused(over),
        Error::TooLarge {
            bytes: MAX_GPX_BYTES + 1,
            limit: MAX_GPX_BYTES
        }
    );
    assert_eq!(
        MAX_GPX_BYTES,
        20 * 1024 * 1024,
        "the page's limit (MAX_FILE_BYTES in problems.ts)"
    );
}

#[test]
fn empty_and_blank_input_is_empty() {
    for input in ["", " ", "\n\t \r\n", "\u{feff}", "\u{feff}  \n"] {
        assert_eq!(refused(input), Error::Empty, "{input:?}");
    }
}

#[test]
fn broken_xml_is_invalid_xml_with_a_message_that_does_not_repeat_the_file() {
    for input in [
        "<gpx><trk>",
        "<gpx></trk></gpx>",
        "<gpx><trk></gpx></trk>",
        "<gpx",
        "<gpx>&",
        "<gpx><wpt lat=\"1\" lat=\"2\" lon=\"1\"/></gpx>",
        "<gpx><!-- never closed </gpx>",
        "text before <gpx/>",
        "<gpx/> text after",
        "<gpx/><gpx/>",
        "<?xml version=\"1.0\"?>",
        "<?xml version=\"1.0\"?><!-- nothing else -->",
        "just words",
    ] {
        let error = refused(input);
        assert!(matches!(error, Error::InvalidXml { .. }), "{input:?} gave {error:?}");
        assert_eq!(error.code(), "invalid_xml");
    }
    let secret = "SECRET-TEXT-FROM-THE-FILE";
    let message = refused(format!("<gpx><{secret}></gpx>")).to_string();
    assert!(!message.contains(secret), "{message}");
}

#[test]
fn text_that_is_not_utf_8_and_does_not_say_otherwise_is_invalid_xml() {
    // A Latin-1 "Å" with no declaration, and with one that says UTF-8: damaged, not another encoding.
    for input in [
        &b"<gpx><trk><name>\xC5</name></trk></gpx>"[..],
        &b"<?xml version=\"1.0\" encoding=\"UTF-8\"?><gpx><trk><name>\xC5</name></trk></gpx>"[..],
    ] {
        assert!(matches!(refused(input), Error::InvalidXml { .. }));
    }
}

#[test]
fn latin_1_and_windows_1252_files_are_read_with_their_letters() {
    let trip = parse_gpx(&fixture("latin1")).unwrap();
    assert_eq!(trip.name.as_deref(), Some("Bjørnstad rundt"));
    let names: Vec<_> = trip.waypoints.iter().filter_map(|w| w.name.as_deref()).collect();
    assert_eq!(names, ["Bjørnstad gard", "Ærfugl & Åsen"]);
    assert_eq!(trip.segments[0].points.len(), 40);

    let trip = parse_gpx(&fixture("windows-1252")).unwrap();
    assert_eq!(trip.name.as_deref(), Some("«Krøkla» – 5 € turen"));
    let names: Vec<_> = trip.waypoints.iter().filter_map(|w| w.name.as_deref()).collect();
    assert_eq!(names, ["Rast “ved elva”", "Stein’s plass"]);
}

#[test]
fn a_file_in_another_encoding_has_its_own_error_and_is_not_called_damaged() {
    let utf_16 = refused(fixture("utf-16"));
    assert_eq!(
        utf_16,
        Error::UnsupportedEncoding {
            encoding: "UTF-16".into()
        }
    );
    assert_eq!(utf_16.code(), "unsupported_encoding");
    let shift_jis = refused(&b"<?xml version=\"1.0\" encoding=\"Shift_JIS\"?><gpx/>"[..]);
    assert_eq!(shift_jis.code(), "unsupported_encoding");
}

#[test]
fn the_size_limit_counts_the_original_bytes_of_a_converted_file() {
    // 20 MiB of Latin-1 "å" would be 40 MiB of UTF-8; it is the 20 MiB that is the limit, and it is allowed.
    let mut text = b"<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><gpx><wpt lat=\"1\" lon=\"1\"><name>".to_vec();
    text.resize(MAX_GPX_BYTES - 20, 0xe5);
    text.extend_from_slice(b"</name></wpt></gpx>");
    assert!(text.len() <= MAX_GPX_BYTES);
    assert!(parse_gpx(&text).is_ok());
    text.extend_from_slice(&[b' '; 64]);
    assert!(matches!(refused(text), Error::TooLarge { .. }));
}

#[test]
fn any_doctype_is_refused_before_anything_is_expanded() {
    let billion_laughs = r#"<?xml version="1.0"?>
<!DOCTYPE lolz [
 <!ENTITY lol "lol">
 <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
 <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
 <!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">
 <!ENTITY lol5 "&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;">
]>
<gpx><metadata><name>&lol5;</name></metadata><wpt lat="1" lon="1"/></gpx>"#;
    assert_eq!(refused(billion_laughs), Error::UnsupportedDoctype);
    assert_eq!(refused(fixture("doctype")), Error::UnsupportedDoctype);
    // A harmless DOCTYPE is refused too (kart3d would skip it): GPX has no use for one.
    assert_eq!(
        refused("<!DOCTYPE gpx><gpx><wpt lat=\"1\" lon=\"1\"/></gpx>"),
        Error::UnsupportedDoctype
    );
    assert_eq!(
        refused("<!DOCTYPE gpx SYSTEM \"http://example.invalid/gpx.dtd\"><gpx><wpt lat=\"1\" lon=\"1\"/></gpx>"),
        Error::UnsupportedDoctype
    );
}

#[test]
fn a_root_that_is_not_gpx_is_not_gpx_and_its_name_is_kept_short() {
    assert_eq!(refused(fixture("not-gpx")), Error::NotGpx { root: "svg".into() });
    assert_eq!(
        refused("<kml:kml xmlns:kml=\"x\"/>"),
        Error::NotGpx { root: "kml".into() }
    );
    let long = "a".repeat(5_000);
    let Error::NotGpx { root } = refused(format!("<{long}/>")) else {
        panic!("not a NotGpx")
    };
    assert_eq!(root.len(), 64);
}

#[test]
fn a_bad_coordinate_refuses_the_file_and_says_which_point_and_attribute() {
    for (attributes, attribute) in [
        (r#"lon="8""#, "lat"),
        (r#"lat="61""#, "lon"),
        (r#"lat="north" lon="8""#, "lat"),
        (r#"lat="61" lon="east""#, "lon"),
        (r#"lat="" lon="8""#, "lat"),
        (r#"lat="NaN" lon="8""#, "lat"),
        (r#"lat="Infinity" lon="8""#, "lat"),
        (r#"lat="inf" lon="8""#, "lat"),
        (r#"lat="0x3D" lon="8""#, "lat"),
        (r#"lat="61,5" lon="8""#, "lat"),
        (r#"lat="1e999" lon="8""#, "lat"),
        (r#"lat="1e308" lon="8""#, "lat"),
        (r#"lat="90.0000001" lon="8""#, "lat"),
        (r#"lat="-91" lon="8""#, "lat"),
        (r#"lat="61" lon="180.5""#, "lon"),
        (r#"lat="61" lon="-1000""#, "lon"),
        (r#"lat="61" lon="NaN""#, "lon"),
    ] {
        let body = format!(r#"<trk><trkseg><trkpt lat="61" lon="8"/><trkpt {attributes}/></trkseg></trk>"#);
        assert_eq!(
            refused(gpx(&body)),
            Error::InvalidCoordinate {
                element: "trkpt",
                number: 2,
                attribute
            },
            "{attributes}"
        );
    }
    // A route point and a waypoint are held to the same rule, and counted separately.
    assert_eq!(
        refused(gpx(r#"<rte><rtept lat="61" lon="8"/><rtept lat="91" lon="8"/></rte>"#)),
        Error::InvalidCoordinate {
            element: "rtept",
            number: 2,
            attribute: "lat"
        }
    );
    assert_eq!(
        refused(gpx(r#"<wpt lat="61" lon="8"/><wpt lat="61" lon="181"/>"#)),
        Error::InvalidCoordinate {
            element: "wpt",
            number: 2,
            attribute: "lon"
        }
    );
    assert_eq!(
        refused(fixture("invalid-coordinate")),
        Error::InvalidCoordinate {
            element: "trkpt",
            number: 3,
            attribute: "lat"
        }
    );
}

#[test]
fn the_edges_of_the_world_are_valid() {
    let trip = parse(&gpx(
        r#"<trk><trkseg><trkpt lat="90" lon="180"/><trkpt lat="-90" lon="-180"/><trkpt lat="+0" lon="-0.0"/><trkpt lat="6.15e1" lon=" 8 "/></trkseg></trk>"#,
    ));
    let points = &trip.segments[0].points;
    assert_eq!(
        (points[0].lat, points[0].lon, points[1].lat, points[1].lon),
        (90.0, 180.0, -90.0, -180.0)
    );
    assert_eq!((points[3].lat, points[3].lon), (61.5, 8.0));
    let stats = compute_stats(&trip);
    let distance_m = stats.totals.unwrap().distance_m;
    assert!(distance_m.is_finite() && distance_m > 0.0);
}

#[test]
fn a_file_with_nothing_to_show_is_no_points() {
    assert_eq!(refused(fixture("no-points")), Error::NoPoints);
    assert_eq!(refused(gpx("<trk><trkseg/></trk>")), Error::NoPoints);
    assert_eq!(
        refused(gpx("<metadata><name>Nothing</name></metadata>")),
        Error::NoPoints
    );
    assert_eq!(refused(gpx("<rte><name>Empty</name></rte>")), Error::NoPoints);
    assert_eq!(Error::NoPoints.code(), "no_track", "the page's key for it");
}

#[test]
fn every_error_has_a_distinct_stable_code_and_a_message() {
    let errors = [
        Error::TooLarge { bytes: 2, limit: 1 },
        Error::Empty,
        Error::InvalidXml { message: "x".into() },
        Error::UnsupportedEncoding {
            encoding: "UTF-16".into(),
        },
        Error::UnsupportedDoctype,
        Error::NotGpx { root: "svg".into() },
        Error::InvalidCoordinate {
            element: "trkpt",
            number: 1,
            attribute: "lat",
        },
        Error::NoPoints,
    ];
    let codes: Vec<_> = errors.iter().map(Error::code).collect();
    assert_eq!(
        codes,
        [
            "too_large",
            "empty",
            "invalid_xml",
            "unsupported_encoding",
            "unsupported_doctype",
            "not_gpx",
            "invalid_coordinate",
            "no_track"
        ]
    );
    assert!(errors.iter().all(|error| !error.to_string().is_empty()));
}

// ---------------------------------------------------------------------------------------------
// No input panics
// ---------------------------------------------------------------------------------------------

/// A small document that uses every feature the parser has.
fn everything() -> String {
    let mut text = String::from(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="urn:tpx">
<metadata><name>All &amp; sundry</name></metadata>
<wpt lat="61.1" lon="8.1"><ele>900</ele><name>Hut</name><desc><![CDATA[x]]></desc><sym>Flag</sym></wpt>
<rte><name>Plan</name><rtept lat="61.2" lon="8.2"><ele>10</ele></rtept><rtept lat="61.3" lon="8.2"/></rte>
<trk><name>Walk</name>"#,
    );
    for segment in 0..2 {
        text.push_str("<trkseg>");
        for i in 0..4 {
            text.push_str(&format!(
                r#"<trkpt lat="61.{segment}{i}" lon="8.5"><ele>{}</ele><time>2026-07-04T06:3{i}:00Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>{}</gpxtpx:hr><gpxtpx:atemp>7.5</gpxtpx:atemp></gpxtpx:TrackPointExtension></extensions></trkpt>"#,
                1000 + i * 5,
                100 + i
            ));
        }
        text.push_str("</trkseg>");
    }
    text.push_str("</trk></gpx>");
    text
}

/// Parses and, when that works, computes and serialises: the whole pipeline must stay quiet and
/// give finite numbers for whatever the bytes are.
fn run_everything(input: &[u8]) {
    if let Ok(trip) = parse_gpx(input) {
        let stats = compute_stats(&trip);
        let json = serde_json::to_string(&stats).expect("stats serialise");
        assert!(!json.contains("NaN") && !json.contains("Infinity"), "{json}");
        assert!(stats.totals.is_none_or(|totals| totals.distance_m.is_finite()));
    }
}

/// A small deterministic random source (xorshift64*), so a failure can be replayed.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, bound: usize) -> usize {
        (self.next() % bound as u64) as usize
    }
}

#[test]
fn the_document_that_uses_everything_is_valid() {
    let trip = parse(&everything());
    assert_eq!(
        (trip.segments.len(), trip.routes.len(), trip.waypoints.len()),
        (2, 1, 1)
    );
    assert_eq!(trip.segments[0].points[3].hr, Some(103));
}

#[test]
fn every_truncation_of_a_document_is_handled() {
    let text = everything();
    for length in 0..=text.len() {
        // A cut inside a multi-byte character is not UTF-8: still must not panic.
        run_everything(&text.as_bytes()[..length]);
    }
    for name in ["two-segments", "sensors-v1", "waypoints", "route-only"] {
        let bytes = fixture(name);
        for length in (0..bytes.len()).step_by(211) {
            run_everything(&bytes[..length]);
        }
    }
}

#[test]
fn thousands_of_random_mutations_of_a_document_are_handled() {
    let original = everything().into_bytes();
    let mut random = Random(0x9E37_79B9_7F4A_7C15);
    // Pieces that are meaningful to XML and to the parser, so mutations reach the interesting paths.
    let pieces: [&[u8]; 14] = [
        b"<",
        b">",
        b"&",
        b"\"",
        b"/",
        b"<![CDATA[",
        b"]]>",
        b"<!DOCTYPE x>",
        b"<trkpt lat=\"1\" lon=\"1\">",
        b"</trkpt>",
        b"<extensions>",
        b"</extensions>",
        b"NaN",
        b"\xFF",
    ];
    for _ in 0..20_000 {
        let mut bytes = original.clone();
        for _ in 0..1 + random.below(4) {
            let at = random.below(bytes.len());
            match random.below(5) {
                0 => bytes[at] = random.next() as u8,
                1 => {
                    bytes.remove(at);
                }
                2 => bytes.insert(at, random.next() as u8),
                3 => {
                    let piece = pieces[random.below(pieces.len())];
                    bytes.splice(at..at, piece.iter().copied());
                }
                _ => {
                    let end = (at + 1 + random.below(40)).min(bytes.len());
                    bytes.drain(at..end);
                }
            }
            if bytes.is_empty() {
                bytes.push(b'<');
            }
        }
        run_everything(&bytes);
    }
}

#[test]
fn deep_nesting_and_huge_attribute_lists_do_not_overflow_anything() {
    let depth = 200_000;
    let nested = format!("<gpx>{}{}</gpx>", "<a>".repeat(depth), "</a>".repeat(depth));
    assert_eq!(refused(nested), Error::NoPoints);
    let broken = format!("<gpx>{}", "<a>".repeat(depth));
    assert!(matches!(refused(broken), Error::InvalidXml { .. }));
    let attributes: String = (0..50_000).map(|i| format!(" a{i}=\"x\"")).collect();
    assert!(parse_gpx(format!("<gpx><wpt lat=\"1\" lon=\"1\"{attributes}/></gpx>").as_bytes()).is_ok());
}

#[test]
fn a_hundred_thousand_points_read_and_compute() {
    // Built here, not read from tests/fixtures/generated, which is git-ignored and made by Node.
    let points: Vec<String> = (0..100_000)
        .map(|i| point(i as f64 * 1.2, Some(1000.0 + (i % 50) as f64), Some(i)))
        .collect();
    let text = track(&[&points]);
    let trip = parse(&text);
    assert_eq!(trip.segments[0].points.len(), 100_000);
    let stats = compute_stats(&trip);
    let distance_m = stats.totals.as_ref().unwrap().distance_m;
    assert!((distance_m - 99_999.0 * 1.2).abs() < 100.0, "{distance_m}");
    assert_eq!(stats.segments[0].series.distance_m.len(), 100_000);
}
