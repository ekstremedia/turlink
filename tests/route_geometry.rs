//! Deriving the routes of a staged generation (`support::route_catalogue::derive`, `routes:derive`, `routes:report`,
//! docs/route-catalogue.md "Derived routes"): what may be told of a route's shape, names, grade and length, its two
//! pictures and their ceilings, and what the operator reads.
//!
//! The rule under test is one: **nothing is told that the source does not say.** So most cases are lines that look
//! like something they are not. The first half works on single routes without a database, the second on staged ones.
//!
//! Every route is made up: no trail, maintainer or coordinate is Kartverket's.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Cursor, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use app::support::route_catalogue::archive::MEMBER;
use app::support::route_catalogue::assemble::{Graph, Line, Shape};
use app::support::route_catalogue::derive::{
    DERIVATION_VERSION, Derived, Load, Picture, Route, RouteSource, SegmentSource, batches, derive, route, whole_line,
};
use app::support::route_catalogue::describe::{Activity, Entry, Grade, Label};
use app::support::route_catalogue::draw::{Ceilings, Place, encode, line_size};
use app::support::route_catalogue::gml::Family;
use app::support::route_catalogue::ground::Effort;
use app::support::route_catalogue::projection::to_longitude_latitude;
use app::support::route_catalogue::stage::stage;
use app::support::route_catalogue::survey::area;
use app::support::route_catalogue::{Limits, Reason, Source, feature_key};
use laravel::db;
use laravel::testing::prelude::*;
use turlink_core::distance_between;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

// ---------------------------------------------------------------------------------------------
// Made-up routes
// ---------------------------------------------------------------------------------------------

/// Metres east and north of a corner in the middle of zone 33.
type Spot = (f64, f64);

fn position((east, north): Spot) -> [f64; 2] {
    [500_000.0 + east, 6_800_000.0 + north]
}

fn entry(name: &str, special_type: &str, grade: &str) -> Entry {
    let said = |text: &str| (!text.is_empty()).then(|| text.to_owned());

    Entry {
        name: said(name),
        special_type: said(special_type),
        grade: said(grade),
    }
}

/// A segment with one entry. Its place in the list becomes its number in the generation.
fn segment(spots: &[Spot]) -> SegmentSource {
    let positions: Vec<[f64; 2]> = spots.iter().copied().map(position).collect();
    let text = |positions: &mut dyn Iterator<Item = &[f64; 2]>| format!("{:?}", positions.collect::<Vec<_>>());
    let ground = text(&mut positions.iter()).min(text(&mut positions.iter().rev()));

    SegmentSource {
        feature_id: 0,
        line: Line {
            identity: [0; 16],
            ground: feature_key("ground", &ground),
            positions,
            entries: 1,
        },
        season: None,
        follows: None,
        marking: None,
        entries: vec![entry("Testløypa", "", "G")],
    }
}

fn with(mut segment: SegmentSource, entries: &[Entry]) -> SegmentSource {
    segment.line.entries = entries.len();
    segment.entries = entries.to_vec();

    segment
}

fn made_within(family: Family, segments: Vec<SegmentSource>, ceilings: &Ceilings) -> Route {
    let mut segments: Vec<SegmentSource> = segments
        .into_iter()
        .zip(1..)
        .map(|(mut segment, id)| {
            segment.feature_id = id;
            segment.line.identity = feature_key("segment", &id.to_string());
            segment
        })
        .collect();
    segments.sort_by_key(|segment| segment.line.identity);

    route(
        &RouteSource {
            group_id: 1,
            family,
            // Made up, as a number that says nothing: a route without a name is then a path.
            number: String::new(),
            segments,
        },
        ceilings,
    )
}

fn made(segments: Vec<SegmentSource>) -> Route {
    made_within(Family::Foot, segments, &Ceilings::default())
}

/// A walking route of plain segments.
fn walk(lines: &[&[Spot]]) -> Route {
    made(lines.iter().map(|spots| segment(spots)).collect())
}

/// What the entries say, one list for each segment of a line.
fn told(family: Family, segments: &[&[Entry]]) -> Route {
    let segments = segments
        .iter()
        .zip(0..)
        .map(|(entries, at)| {
            let at = f64::from(at) * 100.0;
            with(segment(&[(at, 0.0), (at + 100.0, 0.0)]), entries)
        })
        .collect();

    made_within(family, segments, &Ceilings::default())
}

fn picture(route: &Route) -> &Picture {
    route.picture.as_ref().expect("the route has a line")
}

fn shape(route: &Route) -> Shape {
    picture(route).shape
}

fn drawn(route: &Route) -> Vec<Vec<[i64; 2]>> {
    let drawing = picture(route).drawing.as_deref().expect("a drawing");
    let runs: Vec<Vec<i64>> = serde_json::from_str(drawing).expect("lists of whole numbers");

    runs.iter().map(|run| run.as_chunks::<2>().0.to_vec()).collect()
}

fn previewed(route: &Route) -> Vec<Vec<[f64; 2]>> {
    serde_json::from_str(&picture(route).preview.lines).expect("the coordinates of a MultiLineString")
}

/// A winding line of so many points, a metre or so apart and never on itself.
fn winding(points: u32) -> Vec<Spot> {
    (0..points)
        .map(|at| (f64::from(at) * 20.0, f64::from(at * at % 17) * 15.0))
        .collect()
}

// ---------------------------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------------------------

#[test]
fn a_repeated_entry_makes_no_loop() {
    let twice = [entry("Testløypa", "", "G"), entry("Testløypa", "", "G")];
    let route = made(vec![with(segment(&[(0.0, 0.0), (500.0, 0.0)]), &twice)]);

    assert_eq!(
        route.graph_by_entries,
        Graph::Loop,
        "counted by entries, there and back"
    );
    assert_eq!(route.graph, Graph::Chain);
    assert_eq!(shape(&route), Shape::Line);
    assert!(!picture(&route).traversal.as_ref().expect("one line").closed);
}

#[test]
fn two_ways_apart_are_a_loop_and_two_lines_beside_each_other_are_unclear() {
    let there: &[Spot] = &[(0.0, 0.0), (500.0, 0.0), (1000.0, 0.0)];
    let around = walk(&[there, &[(0.0, 0.0), (500.0, 80.0), (1000.0, 0.0)]]);
    assert_eq!((around.graph, shape(&around)), (Graph::Loop, Shape::Loop));
    assert!(around.remarks.is_empty());

    let beside = walk(&[there, &[(0.0, 0.0), (500.0, 9.0), (1000.0, 0.0)]]);
    assert_eq!((beside.graph, shape(&beside)), (Graph::Loop, Shape::Unclear));
    assert_eq!(beside.remarks, ["twin_lines"]);
    assert_eq!(picture(&beside).line_length_m, None);
    assert!(picture(&beside).traversal.is_none());
    let preview = previewed(&beside);
    assert_eq!(
        (preview.len(), preview[0].len()),
        (1, 4),
        "both are still drawn, there and back"
    );

    // Two places on one side and ten metres on the other: near only in part is not one path.
    let partly = walk(&[there, &[(0.0, 0.0), (250.0, 2.0), (500.0, 11.0), (1000.0, 0.0)]]);
    assert_eq!(shape(&partly), Shape::Loop);
}

#[test]
fn one_line_that_closes_is_a_loop() {
    let route = walk(&[&[(0.0, 0.0), (300.0, 0.0), (300.0, 300.0), (0.0, 300.0), (0.0, 0.0)]]);

    assert_eq!((route.graph, shape(&route)), (Graph::Loop, Shape::Loop));
    let metres = picture(&route).line_length_m.expect("a loop has a length");
    // The core measures on a sphere: up to half a per cent from the ground.
    assert!((metres - 1200.0).abs() < 6.0, "{metres}");
    let run = &drawn(&route)[0];
    assert_eq!(run.first(), run.last());
    assert_eq!(run.len(), 5);
}

#[test]
fn parts_drawn_either_way_are_one_line_with_no_word_on_direction() {
    let route = walk(&[
        &[(0.0, 0.0), (100.0, 0.0)],
        &[(200.0, 0.0), (150.0, 40.0), (100.0, 0.0)],
        &[(200.0, 0.0), (300.0, 0.0)],
    ]);

    assert_eq!(shape(&route), Shape::Line);
    let traversal = picture(&route).traversal.as_ref().expect("one line");
    assert_eq!(traversal.feature_ids, [1, 2, 3]);
    assert_eq!(traversal.reversed, [false, true, false]);
    assert_eq!(traversal.points, 5, "each joint once");
    let whole: f64 = [(0.0, 0.0), (100.0, 0.0), (150.0, 40.0), (200.0, 0.0), (300.0, 0.0)]
        .map(|spot| to_longitude_latitude(position(spot)))
        .windows(2)
        .map(|leg| distance_between((leg[0][1], leg[0][0]), (leg[1][1], leg[1][0])))
        .sum();
    let metres = picture(&route).line_length_m.expect("a length");
    assert!((metres - whole).abs() < 1e-6, "{metres} is not the core's {whole}");
    assert!(!route.remarks.contains(&"one_way"));
}

/// How long the straight legs between these spots are, by the core's ruler.
fn metres_of(spots: &[Spot]) -> f64 {
    let places: Vec<Place> = spots
        .iter()
        .map(|&spot| to_longitude_latitude(position(spot)))
        .collect();

    places
        .windows(2)
        .map(|leg| distance_between((leg[0][1], leg[0][0]), (leg[1][1], leg[1][0])))
        .sum()
}

#[test]
fn a_small_gap_between_the_ends_of_two_sections_is_no_gap() {
    let route = walk(&[&[(0.0, 0.0), (500.0, 0.0)], &[(520.0, 0.0), (1000.0, 0.0)]]);

    assert_eq!(route.graph, Graph::Disconnected, "what the source joins is as it was");
    assert_eq!((shape(&route), picture(&route).sections), (Shape::Line, 1));
    let traversal = picture(&route).traversal.as_ref().expect("one line");
    assert_eq!((&traversal.feature_ids[..], traversal.points), (&[1, 2][..], 4));
    let metres = picture(&route).line_length_m.expect("a length");
    let walked = metres_of(&[(0.0, 0.0), (500.0, 0.0), (520.0, 0.0), (1000.0, 0.0)]);
    assert!(
        (metres - walked).abs() < 1e-6,
        "{metres} leaves the leg out of {walked}"
    );
    assert_eq!(
        previewed(&route).len(),
        1,
        "the line that is followed goes over the gap"
    );
    let ends = [(0.0, 0.0), (1000.0, 0.0)].map(|spot| to_longitude_latitude(position(spot)));
    let line = &previewed(&route)[0];
    assert!((line[0][0] - ends[0][0]).abs() < 1e-5 && (line[line.len() - 1][0] - ends[1][0]).abs() < 1e-5);
    assert_eq!(drawn(&route).len(), 2, "and the drawing is the source's");

    for (gap, told) in [(30.0, Shape::Line), (30.5, Shape::Sections)] {
        let route = walk(&[&[(0.0, 0.0), (500.0, 0.0)], &[(500.0 + gap, 0.0), (1000.0, 0.0)]]);
        assert_eq!(shape(&route), told, "{gap} m");
    }
}

#[test]
fn a_loop_drawn_in_two_pieces_with_small_gaps_is_a_loop_that_comes_home() {
    let route = walk(&[
        &[(0.0, 0.0), (500.0, 100.0), (1000.0, 0.0)],
        &[(0.0, -10.0), (500.0, -100.0), (1000.0, -10.0)],
    ]);

    assert_eq!((shape(&route), picture(&route).sections), (Shape::Loop, 1));
    let traversal = picture(&route).traversal.as_ref().expect("one way round");
    assert!(traversal.closed);
    assert_eq!(traversal.points, 7, "the last leg goes back to the first place");
    let line = &previewed(&route)[0];
    assert_eq!(line.first(), line.last());
    let metres = picture(&route).line_length_m.expect("a length");
    let round = metres_of(&[
        (0.0, 0.0),
        (500.0, 100.0),
        (1000.0, 0.0),
        (1000.0, -10.0),
        (500.0, -100.0),
        (0.0, -10.0),
        (0.0, 0.0),
    ]);
    assert!((metres - round).abs() < 1e-6, "{metres} is not {round}");
}

#[test]
fn a_gap_is_bridged_only_between_the_nearest_loose_ends_of_two_sections() {
    // An open loop stays open.
    let open = walk(&[&[(0.0, 0.0), (300.0, 0.0), (300.0, 300.0), (0.0, 0.01)]]);
    assert_eq!((open.graph, shape(&open)), (Graph::Chain, Shape::Line));
    assert_eq!(open.remarks, ["near_ends"]);
    assert!(!picture(&open).traversal.as_ref().expect("one line").closed);
    assert_eq!(picture(&open).preview.vertices, 4);

    // An end by the middle of another line is joined to nothing.
    let side = walk(&[
        &[(0.0, 0.0), (200.0, 0.0), (400.0, 0.0)],
        &[(200.0, 5.0), (200.0, 200.0)],
    ]);
    assert_eq!((shape(&side), picture(&side).sections), (Shape::Sections, 2));

    // Of two ends near one, the nearer is joined to it, and the other stays loose.
    let three = walk(&[
        &[(0.0, 0.0), (500.0, 0.0)],
        &[(505.0, 0.0), (1000.0, 0.0)],
        &[(505.0, 12.0), (505.0, 300.0)],
    ]);
    assert_eq!((shape(&three), picture(&three).sections), (Shape::Sections, 2));

    // A connector shorter than the gaps at its ends does not keep them open.
    let short = walk(&[
        &[(0.0, 0.0), (500.0, 0.0)],
        &[(510.0, 0.0), (513.0, 0.0)],
        &[(523.0, 0.0), (900.0, 0.0)],
    ]);
    assert_eq!((shape(&short), picture(&short).sections), (Shape::Line, 1));
}

#[test]
fn the_parts_of_what_is_still_in_parts_are_told_longest_first() {
    let route = walk(&[
        // A loop, of two pieces that the source joins.
        &[(5000.0, 0.0), (5100.0, 0.0), (5100.0, 100.0)],
        &[(5100.0, 100.0), (5000.0, 100.0), (5000.0, 0.0)],
        // A line over a small gap: the longest.
        &[(0.0, 0.0), (500.0, 0.0)],
        &[(520.0, 0.0), (1000.0, 0.0)],
        // Three ways from one place.
        &[(9000.0, 0.0), (9100.0, 0.0)],
        &[(9000.0, 0.0), (8900.0, 0.0)],
        &[(9000.0, 0.0), (9000.0, 100.0)],
    ]);

    assert_eq!((shape(&route), picture(&route).sections), (Shape::Sections, 3));
    assert!(picture(&route).traversal.is_none());
    let parts = &picture(&route).parts;
    let told: Vec<(Shape, bool)> = parts.iter().map(|part| (part.shape, part.way.is_some())).collect();
    assert_eq!(
        told,
        [(Shape::Line, true), (Shape::Loop, true), (Shape::Network, false)]
    );
    assert!((parts[0].length_m - metres_of(&[(0.0, 0.0), (1000.0, 0.0)])).abs() < 1e-6);
    assert!((parts[1].length_m - 400.0).abs() < 2.0, "{}", parts[1].length_m);
    assert!((parts[2].length_m - 300.0).abs() < 2.0, "{}", parts[2].length_m);
    let way = parts[0].way.as_ref().expect("a way");
    assert_eq!(
        (&way.feature_ids[..], &way.reversed[..], way.closed),
        (&[3, 4][..], &[false, false][..], false)
    );
    assert_eq!(parts[0].feature_ids, [3, 4]);

    // A network is not cut, and a line has no parts.
    assert!(picture(&walk(&[&[(0.0, 0.0), (500.0, 0.0)]])).parts.is_empty());
}

#[test]
fn a_gap_whose_ends_have_doubled_ground_on_them_is_no_way_of_its_own() {
    let route = walk(&[
        // Two lines a small gap apart, each with a piece that lies on it and ends at the gap.
        &[(0.0, 0.0), (100.0, 0.0)],
        &[(50.0, 0.0), (100.0, 0.0)],
        &[(110.0, 0.0), (200.0, 0.0)],
        &[(110.0, 0.0), (150.0, 0.0)],
        // And one far off.
        &[(1000.0, 0.0), (1100.0, 0.0)],
    ]);

    assert_eq!((shape(&route), picture(&route).sections), (Shape::Sections, 2));
    let told: Vec<Shape> = picture(&route).parts.iter().map(|part| part.shape).collect();
    assert_eq!(told, [Shape::Unclear, Shape::Line]);
}

#[test]
fn a_figure_eight_has_no_one_way_round() {
    let joined = walk(&[
        &[(0.0, 0.0), (100.0, 100.0), (0.0, 200.0), (0.0, 0.0)],
        &[(0.0, 0.0), (-100.0, -100.0), (0.0, -200.0), (0.0, 0.0)],
    ]);
    assert_eq!((joined.graph, shape(&joined)), (Graph::Branched, Shape::Network));
    assert!(picture(&joined).traversal.is_none());
    assert_eq!(previewed(&joined).len(), 2);

    // Drawn as one line that crosses itself, the source gives the way round, and the crossing is told.
    let single = walk(&[&[(0.0, 0.0), (200.0, 200.0), (200.0, 0.0), (0.0, 200.0), (0.0, 0.0)]]);
    assert_eq!(shape(&single), Shape::Loop);
    assert_eq!(single.remarks, ["self_crossing"]);
}

#[test]
fn a_crossing_is_no_joint() {
    let route = walk(&[&[(0.0, 0.0), (200.0, 200.0)], &[(0.0, 200.0), (200.0, 0.0)]]);

    assert_eq!((route.graph, shape(&route)), (Graph::Disconnected, Shape::Sections));
    assert_eq!(route.remarks, ["crossing"]);

    // An end that lies on another line's middle is no joint either.
    let touching = walk(&[&[(0.0, 0.0), (200.0, 0.0)], &[(100.0, 0.0), (100.0, 200.0)]]);
    assert_eq!(shape(&touching), Shape::Sections);
    assert_eq!(touching.remarks, ["crossing", "near_ends"]);
    assert_eq!(touching.gap_m, Some(0.0));
}

#[test]
fn a_long_route_in_any_order_and_direction_is_one_line() {
    let points = winding(400);
    let mut parts: Vec<SegmentSource> = points
        .windows(2)
        .enumerate()
        .map(|(at, leg)| match at % 3 {
            0 => segment(&[leg[1], leg[0]]),
            _ => segment(leg),
        })
        .collect();
    let straight = made(parts.clone());
    // 211 and 399 share no factor, so every segment is met once.
    parts = (0..parts.len()).map(|at| parts[at * 211 % 399].clone()).collect();
    let shuffled = made(parts);

    for route in [&straight, &shuffled] {
        assert_eq!((route.graph, shape(route)), (Graph::Chain, Shape::Line));
        let traversal = picture(route).traversal.as_ref().expect("one line");
        assert_eq!((traversal.feature_ids.len(), traversal.points), (399, 400));
        assert!(traversal.within_limits);
    }
    assert_eq!(picture(&straight).preview, picture(&shuffled).preview);
    assert_eq!(picture(&straight).drawing, picture(&shuffled).drawing);
    assert_eq!(picture(&straight).line_length_m, picture(&shuffled).line_length_m);
}

#[test]
fn there_and_back_on_the_same_ground_is_no_loop() {
    let twice = walk(&[
        &[(0.0, 0.0), (250.0, 30.0), (500.0, 0.0)],
        &[(500.0, 0.0), (250.0, 30.0), (0.0, 0.0)],
    ]);
    assert_eq!((twice.graph, shape(&twice)), (Graph::Loop, Shape::Unclear));
    assert_eq!(twice.remarks, ["repeated_ground"]);
    assert_eq!(picture(&twice).line_length_m, None);

    let turning = walk(&[&[(0.0, 0.0), (500.0, 0.0), (0.0, 0.0)]]);
    assert_eq!((turning.graph, shape(&turning)), (Graph::Loop, Shape::Unclear));
    assert!(picture(&turning).traversal.is_none());

    // A line that goes back over part of itself has no plain length either.
    let partly = walk(&[&[(0.0, 0.0), (500.0, 0.0), (300.0, 0.0), (500.0, 0.0), (900.0, 0.0)]]);
    assert_eq!((partly.graph, shape(&partly)), (Graph::Chain, Shape::Unclear));
}

#[test]
fn a_line_back_over_itself_is_doubled_ground_wherever_its_points_are() {
    let doubled: [&[&[Spot]]; 8] = [
        // Back by way of a point that the way out does not have.
        &[&[(0.0, 0.0), (500.0, 0.0), (250.0, 0.0), (0.0, 0.0)]],
        // Two lines from one joint, the shorter on the longer.
        &[&[(0.0, 0.0), (100.0, 0.0)], &[(0.0, 0.0), (50.0, 0.0)]],
        // Past the turning point and back a little.
        &[&[(0.0, 0.0), (500.0, 0.0), (480.0, 0.0), (480.0, 300.0)]],
        // Where two segments are joined.
        &[
            &[(0.0, 0.0), (500.0, 0.0)],
            &[(500.0, 0.0), (450.0, 0.0), (450.0, 300.0)],
        ],
        // Neither end of the stretch is a point of both.
        &[&[
            (0.0, 0.0),
            (500.0, 0.0),
            (500.0, 90.0),
            (400.0, 0.0),
            (100.0, 0.0),
            (100.0, 90.0),
        ]],
        // Within the centimetre that coordinates are rounded to.
        &[&[(0.0, 0.0), (500.0, 0.0), (250.0, 0.004), (0.0, 0.0)]],
        // At an angle, where no coordinate is exact.
        &[&[
            (0.0, 0.0),
            (300.1, 170.3),
            (100.0, 100.0 * 170.3 / 300.1),
            (90.0, 400.0),
        ]],
        // Over a metre in all, and no leg of it is.
        &[&[
            (0.0, 0.0),
            (500.0, 0.0),
            (499.6, 0.0),
            (499.2, 0.0),
            (498.8, 0.0),
            (498.8, 90.0),
        ]],
    ];
    for lines in doubled {
        let route = walk(lines);
        assert_eq!(shape(&route), Shape::Unclear, "{lines:?}");
        assert!(
            route.remarks.contains(&"repeated_ground"),
            "{lines:?}: {:?}",
            route.remarks
        );
        assert_eq!(picture(&route).line_length_m, None, "no doubled length");
        assert!(picture(&route).traversal.is_none());
    }

    let plain: [&[&[Spot]]; 6] = [
        // A hook where someone drew a joint is no ground to go over: nobody is told a length closer than this.
        &[&[(0.0, 0.0), (500.0, 0.0), (499.1, 0.0), (499.1, 90.0)]],
        // Straight on is not back.
        &[&[(0.0, 0.0), (250.0, 0.0), (500.0, 0.0)]],
        &[&[(0.0, 0.0), (250.0, 0.0)], &[(250.0, 0.0), (500.0, 0.0)]],
        // Two metres apart at the most is two ways, however it looks.
        &[&[(0.0, 0.0), (500.0, 0.0), (250.0, 2.0), (0.0, 0.0)]],
        // A sharp turn, and a crossing at a small angle, lie on each other for less than anyone drew.
        &[&[(0.0, 0.0), (500.0, 0.0), (0.0, 60.0)]],
        &[&[(0.0, 0.0), (500.0, 0.0)], &[(0.0, -2.0), (500.0, 2.0)]],
    ];
    for lines in plain {
        assert!(!walk(lines).remarks.contains(&"repeated_ground"), "{lines:?}");
    }

    // Back in steps as short as coordinates are rounded to, so that no leg of it bridges two others.
    for step_m in [0.01, 0.008, 0.001] {
        let mut steps: Vec<Spot> = vec![(0.0, 0.0), (500.0, 0.0)];
        steps.extend((1..=1500).map(|step| (500.0 - f64::from(step) * step_m, 0.0)));
        steps.push((500.0 - 1500.0 * step_m, 90.0));
        let hesitant = walk(&[&steps]);
        assert_eq!(shape(&hesitant), Shape::Unclear, "{step_m}");
        assert_eq!(hesitant.remarks, ["repeated_ground"], "{step_m}");
    }
    // On in such steps is on, also round a bend.
    let bend: Vec<Spot> = (0..=1500)
        .map(|step| f64::from(step) / 1000.0)
        .map(|angle| (angle.sin() * 10.0, angle.cos() * 10.0))
        .collect();
    assert!(walk(&[&bend]).remarks.is_empty());

    // A whole segment that is there twice is told however short: without it the shape would be unclear for no reason given.
    let short: &[Spot] = &[(500.0, 0.0), (500.4, 0.3)];
    let copied = walk(&[&[(0.0, 0.0), (500.0, 0.0)], short, short, &[(500.4, 0.3), (900.0, 0.0)]]);
    assert_eq!((copied.graph, shape(&copied)), (Graph::Branched, Shape::Unclear));
    assert_eq!(copied.remarks, ["repeated_ground"]);
    // Also one within the rounding, whichever side of a centimetre its coordinates come to.
    for length_m in [0.01, 0.004] {
        let end = 100.0 + length_m;
        let short: &[Spot] = &[(100.0, 0.0), (end, 0.0)];
        let copied = walk(&[&[(0.0, 0.0), (100.0, 0.0)], short, short, &[(end, 0.0), (200.0, 0.0)]]);
        assert_eq!(
            (copied.graph, shape(&copied)),
            (Graph::Branched, Shape::Unclear),
            "{length_m}"
        );
        assert_eq!(copied.remarks, ["repeated_ground"], "{length_m}");
    }
}

/// Every order of some lines, so that each of them has each of the identities.
fn orders<'a>(lines: &[&'a [Spot]]) -> Vec<Vec<&'a [Spot]>> {
    if lines.is_empty() {
        return vec![Vec::new()];
    }

    (0..lines.len())
        .flat_map(|first| {
            let mut rest = lines.to_vec();
            let first = rest.remove(first);
            orders(&rest).into_iter().map(move |mut order| {
                order.push(first);
                order
            })
        })
        .collect()
}

#[test]
fn a_way_that_parts_only_on_doubled_ground_is_unclear() {
    let before: &[Spot] = &[(-300.0, 0.0), (0.0, 0.0)];
    let long: &[Spot] = &[(0.0, 0.0), (1000.0, 0.0)];
    let (half, rest): (&[Spot], &[Spot]) = (&[(0.0, 0.0), (500.0, 0.0)], &[(500.0, 0.0), (1000.0, 0.0)]);
    let aside: &[Spot] = &[(0.0, 0.0), (500.0, 6.0), (1000.0, 0.0)];
    let unclear: [&[&[Spot]]; 7] = [
        // A side path that lies on the way it leaves.
        &[long, half, before],
        // Drawn the other way, and by other points.
        &[long, &[(500.0, 0.0), (250.0, 0.004), (0.0, 0.0)], before],
        // On two others together.
        &[half, rest, long, before],
        // With shorter ones on parts of it, and one of those begins later and ends sooner.
        &[
            long,
            half,
            before,
            &[(0.0, 0.0), (300.0, 0.0)],
            &[(100.0, 0.0), (300.0, 0.0)],
        ],
        // On one of two that may be one path, whichever of them comes first.
        &[long, aside, half, before],
        // Two parts, of which one is on the other.
        &[long, &[(200.0, 0.0), (700.0, 0.0)]],
        // A short one is as doubled as a long.
        &[long, &[(0.0, 0.0), (0.7, 0.0)], before],
    ];
    for lines in unclear {
        for order in orders(lines) {
            let route = walk(&order);
            assert_eq!(shape(&route), Shape::Unclear, "{order:?}");
            assert!(
                route.remarks.contains(&"repeated_ground"),
                "{order:?}: {:?}",
                route.remarks
            );
        }
    }

    let (up, down): (&[Spot], &[Spot]) = (&[(0.0, 0.0), (0.0, 300.0)], &[(0.0, 0.0), (0.0, -300.0)]);
    let networks: [&[&[Spot]]; 5] = [
        // Together for a stretch, and then apart.
        &[long, &[(0.0, 0.0), (500.0, 0.0), (500.0, 400.0)], before],
        // It parts in the same place without the one that is doubled.
        &[long, half, before, up],
        // Each of these lies on some of the others. All of them left out, the ground they are on would be gone.
        &[long, half, rest, up, down],
        &[long, &[(0.0, 0.0), (400.0, 0.004), (1000.0, 0.0)], half, rest, up, down],
        // A connector of a centimetre is within the rounding of whatever it touches, and lies on nothing for that.
        &[before, &[(0.0, 0.0), (0.0, 0.01)], &[(0.0, 0.01), (0.0, 300.0)], down],
    ];
    for lines in networks {
        for order in orders(lines) {
            assert_eq!(shape(&walk(&order)), Shape::Network, "{order:?}");
        }
    }

    // Nor does it make a line unclear, and nothing is told of it.
    let joined = walk(&[before, &[(0.0, 0.0), (0.0, 0.01)], &[(0.0, 0.01), (0.0, 300.0)]]);
    assert_eq!(shape(&joined), Shape::Line);
    assert_eq!(joined.remarks, [""; 0]);
    // Two of them with a bend between are no segment that is there twice.
    let bent = walk(&[
        before,
        &[(0.0, 0.0), (0.01, 0.01)],
        &[(0.01, 0.01), (0.01, 0.0)],
        &[(0.01, 0.0), (300.0, -90.0)],
    ]);
    assert_eq!(shape(&bent), Shape::Line);
    assert_eq!(bent.remarks, [""; 0]);
}

#[test]
fn a_line_that_meets_itself_at_its_own_end_is_told() {
    let eight: &[Spot] = &[
        (0.0, 0.0),
        (100.0, 100.0),
        (0.0, 200.0),
        (0.0, 0.0),
        (-100.0, -100.0),
        (0.0, -200.0),
        (0.0, 0.0),
    ];
    assert_eq!(walk(&[eight]).remarks, ["self_crossing"]);

    // Along a tail to a junction, round, and to the junction again.
    let lollipop: &[Spot] = &[(0.0, -300.0), (0.0, 0.0), (100.0, 100.0), (-100.0, 100.0), (0.0, 0.0)];
    let route = walk(&[lollipop]);
    assert_eq!(shape(&route), Shape::Line);
    assert!(route.remarks.contains(&"self_crossing"), "{:?}", route.remarks);

    // Joined to another line where it ends, which it also passes through.
    let through = walk(&[&[(0.0, 0.0), (0.0, 0.0), (300.0, -300.0)], lollipop]);
    assert!(through.remarks.contains(&"crossing"), "{:?}", through.remarks);

    // Closing, and simply being joined, is neither.
    assert!(
        walk(&[&[(0.0, 0.0), (300.0, 0.0), (300.0, 300.0), (0.0, 0.0)]])
            .remarks
            .is_empty()
    );
    let star = walk(&[
        &[(0.0, 0.0), (100.0, 0.0)],
        &[(0.0, 100.0), (0.0, 0.0)],
        &[(0.0, 0.0), (-100.0, 0.0)],
    ]);
    assert!(star.remarks.is_empty());
}

#[test]
fn a_loose_end_by_a_trail_it_is_joined_to_further_away_is_told() {
    let round = walk(&[
        &[(0.0, 0.0), (1000.0, 0.0)],
        &[(0.0, 0.0), (500.0, 300.0), (500.0, 0.01)],
    ]);
    assert_eq!(shape(&round), Shape::Line);
    assert_eq!(round.remarks, ["near_ends"]);
    assert!((round.gap_m.expect("a gap") - 0.01).abs() < 1e-6);

    // One line that nearly comes back to its own middle.
    let lollipop = walk(&[&[(0.0, -300.0), (0.0, 0.0), (100.0, 100.0), (-100.0, 100.0), (-0.01, 0.0)]]);
    assert_eq!(lollipop.remarks, ["near_ends"]);
    assert!((lollipop.gap_m.expect("a gap") - 0.01).abs() < 1e-6);

    // Through a third line that joins the two.
    let by_way_of = walk(&[
        &[(0.0, 0.0), (1000.0, 0.0)],
        &[(0.0, 0.0), (0.0, 300.0)],
        &[(0.0, 300.0), (500.0, 300.0), (500.0, 4.0)],
    ]);
    assert_eq!((by_way_of.remarks, by_way_of.gap_m), (vec!["near_ends"], Some(4.0)));

    // A short side path ends near the trail it leaves, and has hardly gone anywhere.
    let short = walk(&[&[(0.0, 0.0), (1000.0, 0.0)], &[(0.0, 0.0), (0.0, 6.0)]]);
    assert_eq!((short.remarks.len(), short.gap_m), (0, None));
    let bent = walk(&[&[(0.0, 0.0), (500.0, 0.0), (504.0, 4.0)]]);
    assert_eq!((bent.remarks.len(), bent.gap_m), (0, None));
    // A hook at the end of a line, two centimetres from where it was.
    let hooked = walk(&[&[(0.0, 0.0), (500.0, 0.0), (500.0, 0.3), (499.9, 0.02)]]);
    assert_eq!((hooked.remarks.len(), hooked.gap_m), (0, None));
}

#[test]
fn a_trail_that_crosses_doubled_ground_is_told() {
    let there: &[Spot] = &[(0.0, 0.0), (250.0, 0.0), (500.0, 0.0)];
    let back: &[Spot] = &[(500.0, 0.0), (250.0, 0.0), (0.0, 0.0)];
    let doubled = walk(&[there, back]);
    assert_eq!(
        doubled.remarks,
        ["repeated_ground"],
        "on each other, and across nothing"
    );

    let crossed = walk(&[there, back, &[(250.0, -200.0), (250.0, 0.0), (250.0, 200.0)]]);
    assert_eq!(crossed.remarks, ["repeated_ground", "crossing"]);

    // One line there and nearly back, and then across where it went.
    let across: &[Spot] = &[
        (0.0, 0.0),
        (250.0, 0.0),
        (500.0, 0.0),
        (250.0, 0.0),
        (100.0, 0.0),
        (100.0, 200.0),
        (250.0, 200.0),
        (250.0, 0.0),
        (250.0, -200.0),
    ];
    assert_eq!(walk(&[across]).remarks, ["repeated_ground", "self_crossing"]);
    assert_eq!(walk(&[&across[..6]]).remarks, ["repeated_ground"]);
}

/// Up and down between `low` and `high` with a point at every metre east, or the same turned a quarter round.
fn zigzag(points: usize, is_turned: bool) -> Vec<Spot> {
    let side = points as f64;

    (0..points)
        .map(|at| (at as f64, if at % 2 == 0 { -5.0 } else { side + 5.0 }))
        .map(|(east, north)| if is_turned { (north, east) } else { (east, north) })
        .collect()
}

#[test]
fn ground_that_is_too_much_to_look_at_is_told_as_that_and_nothing_else() {
    let within = |segments: Vec<SegmentSource>, ground: Effort| {
        let ceilings = Ceilings {
            ground,
            ..Ceilings::default()
        };

        made_within(Family::Foot, segments, &ceilings)
    };
    let lines = || {
        vec![
            segment(&[(0.0, 0.0), (500.0, 0.0)]),
            segment(&[(500.0, 0.0), (500.0, 300.0), (200.0, -300.0)]),
        ]
    };

    // At the ceiling of each it is looked at, and one under it nothing is known.
    let used = made(lines()).effort.expect("examined");
    let whole = within(lines(), used);
    assert_eq!((shape(&whole), &whole.remarks[..]), (Shape::Line, &["crossing"][..]));
    assert_eq!(whole.effort, Some(used));
    assert_eq!(used.points, 5);
    for short in [
        Effort { points: 4, ..used },
        Effort {
            steps: used.steps - 1,
            ..used
        },
        Effort {
            places: used.places - 1,
            ..used
        },
    ] {
        let route = within(lines(), short);
        // Whether it goes back over itself nobody has looked, so a line is not told.
        assert_eq!((route.graph, shape(&route)), (Graph::Chain, Shape::Unclear));
        assert_eq!(route.remarks, ["ground_not_examined"]);
        assert_eq!((route.gap_m, route.effort), (None, None));
        assert!(picture(&route).traversal.is_none());
        assert_eq!(previewed(&route), previewed(&whole), "it is drawn as before");
    }

    // Nor are parts or a network: any of the lines can lie on another, and nobody has looked.
    let apart: [&[Spot]; 2] = [&[(0.0, 0.0), (500.0, 0.0)], &[(900.0, 0.0), (990.0, 0.0)]];
    let parting: [&[Spot]; 3] = [
        &[(0.0, 0.0), (500.0, 0.0)],
        &[(0.0, 0.0), (0.0, 500.0)],
        &[(0.0, 0.0), (-500.0, 0.0)],
    ];
    for (lines, graph) in [(&apart[..], Graph::Disconnected), (&parting, Graph::Branched)] {
        let lines = lines.iter().map(|&line| segment(line)).collect();
        let route = within(
            lines,
            Effort {
                steps: 0,
                ..Ceilings::default().ground
            },
        );
        assert_eq!((route.graph, shape(&route)), (graph, Shape::Unclear));
        assert_eq!(route.remarks, ["ground_not_examined"]);
    }
}

#[test]
fn two_lines_that_cross_everywhere_do_not_take_everything() {
    // 160 000 crossings of two lines of 400 points.
    let route = made(vec![segment(&zigzag(400, false)), segment(&zigzag(400, true))]);

    assert!(route.remarks.contains(&"ground_not_examined"), "{:?}", route.remarks);
    assert!(
        !route.remarks.contains(&"crossing"),
        "half an answer reads as a whole one"
    );
    assert_eq!(shape(&route), Shape::Unclear);
}

#[test]
fn a_segment_without_length_is_no_ground() {
    let point: &[Spot] = &[(500.0, 0.0), (500.0, 0.0)];
    let route = walk(&[&[(0.0, 0.0), (500.0, 0.0)], point]);
    assert_eq!(route.graph, Graph::Branched, "counted as published");
    assert_eq!(shape(&route), Shape::Line);
    assert_eq!(route.remarks, ["degenerate_line"]);
    assert_eq!(picture(&route).traversal.as_ref().expect("one line").feature_ids, [1]);

    let nothing = walk(&[point]);
    assert!(nothing.picture.is_none(), "there is nothing to show");
}

// ---------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------

#[test]
fn a_grade_is_told_by_the_hardest_part() {
    let grade = |grades: &[&str]| {
        let entries: Vec<[Entry; 1]> = grades.iter().map(|grade| [entry("Testløypa", "", grade)]).collect();
        let segments: Vec<&[Entry]> = entries.iter().map(|entries| &entries[..]).collect();

        told(Family::Foot, &segments).description.grade
    };

    assert_eq!(grade(&["G", "G"]), Grade::Graded("easy"));
    assert_eq!(grade(&["B"]), Grade::Graded("medium"));
    assert_eq!(grade(&["R"]), Grade::Graded("demanding"));
    assert_eq!(grade(&["S"]), Grade::Graded("expert"));
    // Not graded, not said, said of a part and differing are four different things.
    assert_eq!(grade(&["I", "I"]), Grade::Ungraded);
    assert_eq!(grade(&["", ""]), Grade::Unknown);
    assert_eq!(grade(&["G", ""]), Grade::Partial(Some("easy")));
    assert_eq!(grade(&["R", "G"]), Grade::Mixed("demanding"), "never the easiest");
    assert_eq!(grade(&["S", "R", "G"]), Grade::Mixed("expert"), "never a mean");
    assert_eq!(grade(&["I", "G"]), Grade::Partial(Some("easy")));
    assert_eq!(grade(&["I", ""]), Grade::Partial(None));
    // A code that is not understood leaves its part without a grade.
    assert_eq!(grade(&["X", "G"]), Grade::Partial(Some("easy")));
    assert_eq!(grade(&["X", ""]), Grade::NotUnderstood);

    // Two entries of one segment can disagree too, and one that says nothing takes nothing from the other.
    let entries = [entry("Testløypa", "", "G"), entry("Testløypa", "", "S")];
    assert_eq!(
        told(Family::Foot, &[&entries]).description.grade,
        Grade::Mixed("expert")
    );
    let entries = [entry("Testløypa", "", "G"), entry("Testløypa", "", "")];
    assert_eq!(told(Family::Foot, &[&entries]).description.grade, Grade::Graded("easy"));
}

#[test]
fn marking_and_crossings_are_of_all_the_segments_together() {
    let line = |at: f64, marking: &str, follows: &str| {
        let mut segment = segment(&[(at, 0.0), (at + 100.0, 0.0)]);
        segment.marking = (!marking.is_empty()).then(|| marking.to_owned());
        segment.follows = (!follows.is_empty()).then(|| follows.to_owned());

        segment
    };
    let of = |first: &str, second: &str| made(vec![line(0.0, first, ""), line(100.0, second, "")]).marking;

    assert_eq!(of("NEI", "NEI"), Some("unmarked"));
    assert_eq!(of("NEI", "JA"), Some("partly"));
    assert_eq!(of("NEI", "SM"), Some("partly"));
    assert_eq!(of("JA", "SM"), None);
    assert_eq!(of("", ""), None, "not said is not unmarked");
    assert_eq!(of("NEI", ""), None, "and says of no part that it is marked");

    let part = made(vec![line(0.0, "", ""), line(100.0, "", "VV")]);
    assert_eq!(part.crossing, Some("part"));
    let by_boat = picture(&part).crossing_m.expect("a length by boat");
    assert!((by_boat - 100.0).abs() < 1.0, "{by_boat}");
    assert!((picture(&part).line_length_m.expect("one line") - 200.0).abs() < 2.0);
    let all = made(vec![line(0.0, "", "VV"), line(100.0, "", "VV")]);
    assert_eq!(all.crossing, Some("all"));
    for family in [Family::Ski, Family::Other] {
        let skied = made_within(family, vec![line(0.0, "", "VV")], &Ceilings::default());
        assert_eq!((skied.crossing, picture(&skied).crossing_m), (None, None), "{family:?}");
    }
}

#[test]
fn a_name_on_every_segment_is_the_routes_and_so_is_one_on_some() {
    let named = told(
        Family::Foot,
        &[&[entry("Vårstien", "", "")], &[entry("Vårstien", "", "")]],
    );
    assert_eq!(named.description.label, Label::Named);
    assert_eq!(named.description.name(), Some("Vårstien"));
    assert!(named.remarks.is_empty());

    let partly = told(Family::Foot, &[&[entry("Vårstien", "", "")], &[entry("", "", "")]]);
    // The rest is of the same route, which its number says, so the name is the route's. The person who reviews is told.
    assert_eq!(partly.description.label, Label::Named);
    assert_eq!(partly.description.name(), Some("Vårstien"));
    assert_eq!(partly.remarks, ["name_partial"]);
}

#[test]
fn the_name_shown_is_the_spelling_most_segments_have_then_the_first_in_order() {
    let shown = |segments: &[&[Entry]]| {
        let route = told(Family::Foot, segments);

        route.description.names.clone().into_iter().collect::<Vec<_>>()
    };
    let as_written = |name| [entry(name, "", "")];
    let (lower, spaced, scored) = (
        as_written("vårstien  nord"),
        as_written("Vårstien nord"),
        as_written("Vårstien_Nord"),
    );

    // One name, on all three, under the spelling of the two.
    assert_eq!(shown(&[&lower, &scored, &scored]), [("Vårstien_Nord".to_owned(), 3)]);
    // Of equals, the first in the order of the texts. A segment with two spellings counts once for the name.
    assert_eq!(shown(&[&lower, &spaced]), [("Vårstien nord".to_owned(), 2)]);
    let both = [entry("vårstien  nord", "", ""), entry("Vårstien nord", "", "")];
    assert_eq!(shown(&[&both]), [("Vårstien nord".to_owned(), 1)]);
}

#[test]
fn a_route_without_a_name_is_called_by_a_real_number_and_not_by_a_made_up_one() {
    let called = |number: &str, name: &str| {
        let segments = vec![with(segment(&[(0.0, 0.0), (100.0, 0.0)]), &[entry(name, "", "")])];
        let route = route(
            &RouteSource {
                group_id: 1,
                family: Family::Foot,
                number: number.to_owned(),
                segments,
            },
            &Ceilings::default(),
        );

        (route.description.label, route.number)
    };

    assert_eq!(called("12a", ""), (Label::Numbered, Some("12a".to_owned())));
    assert_eq!(called("12a", "Ukjent"), (Label::Numbered, Some("12a".to_owned())));
    for made_up in ["F_19920701", "F_1", "abc", "20210510"] {
        assert_eq!(called(made_up, ""), (Label::Unnamed, None), "{made_up}");
    }
    // A name goes before any number.
    assert_eq!(called("12a", "Vårstien"), (Label::Named, None));
    assert_eq!(called("F_1", "Vårstien"), (Label::Named, None));
}

#[test]
fn no_name_and_the_word_for_unknown_are_no_name() {
    for name in ["", "Ukjent", "ukjent", "Ukjent navn", "UkjentNavn"] {
        let route = told(Family::Foot, &[&[entry(name, "", "")]]);
        assert_eq!(route.description.label, Label::Unnamed, "{name}");
        assert!(route.description.names.is_empty(), "{name}");
    }

    let beside = told(
        Family::Foot,
        &[&[entry("Ukjent", "", "")], &[entry("Vårstien", "", "")]],
    );
    assert_eq!(beside.description.label, Label::Named);
    assert_eq!(beside.description.name(), Some("Vårstien"));
    assert_eq!(beside.remarks, ["name_partial"]);
    let place = told(Family::Foot, &[&[entry("Ukjentmyra rundt", "", "")]]);
    assert_eq!(place.description.name(), Some("Ukjentmyra rundt"));
}

#[test]
fn a_special_type_is_told_when_every_segment_has_it() {
    let kinds = |family: Family, segments: &[&[Entry]]| {
        let route = told(family, segments);

        (
            route.description.activity,
            route.description.special_types.clone(),
            route.remarks.clone(),
        )
    };
    let kind = |code: &str| entry("Testløypa", code, "");

    assert_eq!(
        kinds(Family::Foot, &[&[kind("HF"), kind("KY")], &[kind("HF")]]),
        (Activity::Walking, vec!["historic"], vec!["type_partial"])
    );
    // One route may be registered as two kinds, and that is no conflict.
    assert_eq!(
        kinds(Family::Foot, &[&[kind("HF"), kind("KY")]]),
        (Activity::Walking, vec!["historic", "coastal"], vec![])
    );
    assert_eq!(
        kinds(Family::Cycle, &[&[kind("7")]]),
        (Activity::Cycling, vec![], vec!["type_not_understood"])
    );
    // The codes are the family's own: 1 is touring on a bicycle and paddling elsewhere.
    assert_eq!(kinds(Family::Cycle, &[&[kind("1")]]).1, ["touring"]);

    assert_eq!(kinds(Family::Other, &[&[kind("1")]]).0, Activity::Paddling);
    assert_eq!(kinds(Family::Other, &[&[kind("2")]]).0, Activity::Riding);
    assert_eq!(kinds(Family::Other, &[&[kind("3")]]).0, Activity::Snowshoeing);
    assert_eq!(kinds(Family::Other, &[&[kind("4")]]).0, Activity::Climbing);
    assert_eq!(
        kinds(Family::Other, &[&[kind("9")]]),
        (Activity::Other, vec!["other"], vec![])
    );
    assert_eq!(kinds(Family::Other, &[&[kind("")]]), (Activity::Other, vec![], vec![]));
    // Paddled in part is not a paddling route.
    assert_eq!(
        kinds(Family::Other, &[&[kind("1")], &[kind("2")]]),
        (Activity::Other, vec![], vec!["type_partial", "activity_unclear"])
    );
    assert_eq!(
        kinds(Family::Other, &[&[kind("1")], &[kind("")]]),
        (Activity::Other, vec![], vec!["type_partial", "activity_unclear"])
    );
}

#[test]
fn restrictions_are_told_and_change_no_shape() {
    let line = |at: f64| segment(&[(at, 0.0), (at + 100.0, 0.0)]);
    let one_way = made_within(
        Family::Ski,
        vec![with(line(0.0), &[entry("Testløypa", "SH", "")]), line(100.0)],
        &Ceilings::default(),
    );
    assert!(one_way.remarks.contains(&"one_way"));
    assert_eq!(
        shape(&one_way),
        Shape::Line,
        "which way is not said, so nothing is turned"
    );

    let (mut summer, mut winter) = (line(0.0), line(100.0));
    summer.season = Some("Sommer".to_owned());
    winter.season = Some("Vinter".to_owned());
    assert_eq!(made(vec![summer.clone(), winter]).remarks, ["season_differs"]);
    assert!(made(vec![summer, line(100.0)]).remarks.is_empty());

    let mut water = line(0.0);
    water.follows = Some("VV".to_owned());
    assert_eq!(made(vec![water.clone()]).remarks, ["over_water"]);
    let paddled = made_within(Family::Other, vec![water], &Ceilings::default());
    assert!(paddled.remarks.is_empty(), "a paddling route is meant to be on water");
}

// ---------------------------------------------------------------------------------------------
// Pictures and ceilings
// ---------------------------------------------------------------------------------------------

#[test]
fn a_drawing_has_the_proportions_of_the_ground() {
    // 600 m east and 300 m north, at some 61 degrees north where a degree of longitude is half one of latitude.
    let drawing = drawn(&walk(&[&[(0.0, 0.0), (600.0, 0.0), (600.0, 300.0)]]));

    let [[left, bottom], [right, _], [_, top]] = drawing[0][..] else {
        panic!("three corners in {drawing:?}");
    };
    assert_eq!((left, right), (0, 240));
    assert!(
        (bottom - top - 120).abs() <= 1,
        "half as high as wide, and north is up: {drawing:?}"
    );
    assert!((top - (240 - bottom)).abs() <= 1, "centred: {drawing:?}");
}

#[test]
fn a_drawing_and_a_preview_stay_within_their_vertices() {
    let route = walk(&[&winding(3000)]);

    let drawing = drawn(&route);
    assert!(drawing[0].len() <= 32, "{}", drawing[0].len());
    assert!(
        drawing
            .iter()
            .flatten()
            .flatten()
            .all(|number| (0..=240).contains(number))
    );
    let preview = &picture(&route).preview;
    assert_eq!((preview.vertices, preview.shown, preview.runs), (512, 1, 1));
    assert_eq!(previewed(&route)[0].len(), 512);
    let ends = [previewed(&route)[0][0], previewed(&route)[0][511]];
    let [first, last] = [0.0, 2999.0].map(|at| (at * 20.0, (at * at % 17.0) * 15.0));
    for (end, spot) in ends.into_iter().zip([first, last]) {
        let place = to_longitude_latitude(position(spot));
        assert!(
            distance_between((end[1], end[0]), (place[1], place[0])) < 0.2,
            "an end moved"
        );
    }
    assert!(route.remarks.is_empty(), "a simplified picture is not a partial one");
}

#[test]
fn a_ring_stays_a_ring_when_little_is_left() {
    let ring = |radius: f64| -> Vec<Spot> {
        (0..=360)
            .map(|degree| f64::from(degree % 360).to_radians())
            .map(|angle| (angle.cos() * radius, angle.sin() * radius))
            .collect()
    };
    let ceilings = Ceilings {
        drawing_vertices: 4,
        preview_vertices: 4,
        ..Ceilings::default()
    };
    let route = made_within(Family::Foot, vec![segment(&ring(200.0))], &ceilings);
    let (preview, drawing) = (&previewed(&route)[0], &drawn(&route)[0]);
    assert_eq!((preview.len(), preview.first()), (4, preview.last()));
    assert_eq!((drawing.len(), drawing.first()), (4, drawing.last()));

    // Smaller than what a preview leaves out: with its two ends alone it would be a line of no length.
    let small = previewed(&walk(&[&ring(0.8)]));
    assert_eq!((small[0].len(), small[0].first()), (4, small[0].last()));
}

#[test]
fn more_ends_than_a_drawing_has_room_for_make_no_drawing() {
    let apart = |count: u32| {
        let lines = (0..count)
            .map(|at| segment(&[(f64::from(at) * 100.0, 0.0), (f64::from(at) * 100.0 + 50.0, 60.0)]))
            .collect();

        made(lines)
    };

    let fits = apart(16);
    assert_eq!(drawn(&fits).len(), 16);
    let over = apart(17);
    assert_eq!(picture(&over).drawing, None, "never sixteen of seventeen");
    assert_eq!(over.remarks, ["drawing_over_limit"]);
    assert_eq!((picture(&over).preview.shown, picture(&over).preview.runs), (17, 17));

    // What counts is what came out: parts too small for one unit are a point each, and then there is room.
    let dots = (0..20)
        .map(|at| segment(&[(f64::from(at) * 1000.0, 0.0), (f64::from(at) * 1000.0 + 5.0, 0.0)]))
        .collect();
    let dots = made(dots);
    assert_eq!(drawn(&dots).len(), 20);
    assert!(drawn(&dots).iter().all(|run| run.len() == 1));
}

/// A zigzag of so many points in segments end to end: what takes the choosing of points longest.
fn long_zigzag(segments: usize, points: usize) -> Vec<SegmentSource> {
    let spots: Vec<Spot> = (0..=segments * points)
        .map(|at| (at as f64, if at % 2 == 0 { 0.0 } else { 100.0 }))
        .collect();

    (0..segments)
        .map(|at| segment(&spots[at * points..=(at + 1) * points]))
        .collect()
}

#[test]
fn a_line_that_takes_too_long_to_draw_is_told_without_a_picture() {
    let route = made(long_zigzag(2, 50_000));

    // What is told of it is as of any other line.
    assert_eq!(shape(&route), Shape::Line);
    let picture = picture(&route);
    assert!(picture.line_length_m.expect("a length") > 100.0 * 100_000.0 * 0.99);
    assert_eq!(picture.traversal.as_ref().expect("one line").points, 100_001);
    assert_eq!(picture.drawing, None);
    assert_eq!(
        (picture.preview.shown, picture.preview.runs, &picture.preview.lines[..]),
        (0, 1, "[]")
    );
    assert_eq!(
        route.remarks,
        ["near_ends", "drawing_over_limit", "preview_partial", "line_over_limit"]
    );
}

#[test]
fn a_line_is_counted_as_it_would_be_served() {
    for spots in [winding(2), winding(700), vec![(0.0, 0.0), (0.0, 1000.0), (0.5, 0.25)]] {
        let places: Vec<Place> = spots
            .into_iter()
            .map(|spot| to_longitude_latitude(position(spot)))
            .chain([[10.0, 60.0], [10.5, -0.25]])
            .collect();

        let counted = line_size(places.iter().copied());
        assert_eq!(counted, (places.len(), encode(std::slice::from_ref(&places)).len()));
    }
}

#[test]
fn every_ceiling_leaves_a_mark_when_it_is_reached() {
    let lines = || {
        vec![
            segment(&winding(40)),
            segment(&[(0.0, 5000.0), (300.0, 5000.0)]),
            segment(&[(0.0, 6000.0), (90.0, 6000.0)]),
        ]
    };
    let within = |change: fn(&mut Ceilings)| {
        let mut ceilings = Ceilings::default();
        change(&mut ceilings);
        ceilings
    };
    let all = made(lines());
    assert!(all.remarks.is_empty());

    let bytes = made_within(Family::Foot, lines(), &within(|to| to.drawing_bytes = 40));
    assert_eq!(picture(&bytes).drawing, None);
    assert_eq!(bytes.remarks, ["drawing_over_limit"]);

    for ceilings in [
        within(|to| to.preview_vertices = 5),
        within(|to| to.preview_bytes = 100),
    ] {
        let partial = made_within(Family::Foot, lines(), &ceilings);
        let preview = &picture(&partial).preview;
        assert!(preview.shown < 3 && preview.runs == 3, "{preview:?}");
        assert!(preview.vertices <= ceilings.preview_vertices && preview.lines.len() <= ceilings.preview_bytes);
        assert_eq!(partial.remarks, ["preview_partial"]);
        assert_eq!(
            picture(&partial).sections,
            3,
            "what is told of the route is of the whole route"
        );
        assert_eq!(picture(&partial).bounds, picture(&all).bounds);
    }

    // Choosing points is counted as the squares of 40, 2 and 2 points, and what fits is drawn as it always is.
    let longest_first = previewed(&all);
    let working = |picture_work: u64| {
        let ceilings = Ceilings {
            picture_work,
            ..Ceilings::default()
        };

        made_within(Family::Foot, lines(), &ceilings)
    };
    let fits = working(1608);
    assert_eq!(picture(&fits).work, 1608);
    assert_eq!(picture(&fits).drawing, picture(&all).drawing);
    assert_eq!(picture(&fits).preview, picture(&all).preview);
    assert!(fits.remarks.is_empty());
    for (work, shown) in [
        (1607, vec![&longest_first[0], &longest_first[1]]),
        // The longest is too much by itself, and the others are not left out for it.
        (1599, vec![&longest_first[1], &longest_first[2]]),
        (4, vec![&longest_first[1]]),
        (3, vec![]),
    ] {
        let partial = working(work);
        assert_eq!(picture(&partial).drawing, None, "never a part of the route");
        assert_eq!(previewed(&partial).iter().collect::<Vec<_>>(), shown, "{work}");
        let preview = &picture(&partial).preview;
        assert_eq!((preview.shown, preview.runs), (shown.len(), 3));
        assert_eq!(partial.remarks, ["drawing_over_limit", "preview_partial"]);
        assert_eq!(picture(&partial).bounds, picture(&all).bounds);
        assert_eq!((shape(&partial), picture(&partial).sections), (Shape::Sections, 3));
    }

    for ceilings in [within(|to| to.line_points = 39), within(|to| to.line_bytes = 200)] {
        let route = made_within(Family::Foot, vec![segment(&winding(40))], &ceilings);
        let traversal = picture(&route).traversal.as_ref().expect("one line");
        assert!(!traversal.within_limits);
        assert_eq!(traversal.points, 40, "it is not shortened to fit");
        assert_eq!(route.remarks, ["line_over_limit"]);
        assert_eq!(shape(&route), Shape::Line);
    }
    let exactly = made_within(
        Family::Foot,
        vec![segment(&winding(40))],
        &within(|to| to.line_points = 40),
    );
    assert!(picture(&exactly).traversal.as_ref().expect("one line").within_limits);
}

// ---------------------------------------------------------------------------------------------
// Staged generations
// ---------------------------------------------------------------------------------------------

const CRS: &str = "urn:ogc:def:crs:EPSG::25833";

/// A walking segment: its id, its line, and the number and name of each route on it.
type Published = (&'static str, Vec<Spot>, Vec<(&'static str, &'static str)>);

fn feature(id: &str, body: &str, element: &str) -> String {
    format!(
        "<gml:featureMember><app:{element} gml:id=\"f\"><app:identifikasjon><app:Identifikasjon>\
         <app:lokalId>{id}</app:lokalId><app:navnerom>urn:test:trails</app:navnerom>\
         <app:versjonId>v1</app:versjonId></app:Identifikasjon></app:identifikasjon>{body}</app:{element}>\
         </gml:featureMember>\n"
    )
}

fn positions(spots: &[Spot]) -> String {
    let numbers: Vec<String> = spots
        .iter()
        .copied()
        .map(position)
        .map(|[east, north]| format!("{east} {north}"))
        .collect();

    numbers.join(" ")
}

fn published((id, spots, routes): &Published) -> String {
    let entries: String = routes
        .iter()
        .map(|(number, name)| {
            format!(
                "<app:fotruteInfo><app:FotruteInfo><app:rutenavn>{name}</app:rutenavn>\
                 <app:rutenummer>{number}</app:rutenummer>\
                 <app:vedlikeholdsansvarlig>Turlaget</app:vedlikeholdsansvarlig>\
                 <app:gradering>G</app:gradering></app:FotruteInfo></app:fotruteInfo>"
            )
        })
        .collect();
    let line = format!(
        "<app:senterlinje><gml:LineString gml:id=\"l\" srsName=\"{CRS}\" srsDimension=\"2\">\
         <gml:posList>{}</gml:posList></gml:LineString></app:senterlinje>{entries}",
        positions(spots)
    );

    feature(id, &line, "Fotrute")
}

/// A parking place: code 22.
fn parking(spot: Spot) -> String {
    let body = format!(
        "<app:posisjon><gml:Point gml:id=\"p\" srsName=\"{CRS}\" srsDimension=\"2\"><gml:pos>{}</gml:pos>\
         </gml:Point></app:posisjon><app:tilrettelegging>22</app:tilrettelegging>",
        positions(&[spot])
    );

    feature("parking", &body, "RuteInfoPunkt")
}

fn collection(members: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <gml:FeatureCollection \
         xmlns:app=\"http://skjema.geonorge.no/SOSI/produktspesifikasjon/TurOgFriluftsruter/20171210\" \
         xmlns:gml=\"http://www.opengis.net/gml/3.2\" gml:id=\"c\">\n\
         <gml:boundedBy><gml:Envelope srsName=\"{CRS}\" srsDimension=\"2\">\
         <gml:lowerCorner>-80000 6440000</gml:lowerCorner><gml:upperCorner>1100000 7900000</gml:upperCorner>\
         </gml:Envelope></gml:boundedBy>\n{members}</gml:FeatureCollection>\n"
    )
}

/// An archive on disk that is removed with the test.
struct Archive(PathBuf);

impl Archive {
    fn new(gml: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "route-geometry-{}-{}.zip",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file(MEMBER, SimpleFileOptions::default())
            .expect("a member starts");
        writer.write_all(gml.as_bytes()).expect("a member is written");
        fs::write(&path, writer.finish().expect("the archive closes").into_inner()).expect("a scratch archive");

        Self(path)
    }

    fn path(&self) -> &str {
        self.0.to_str().expect("a UTF-8 path")
    }
}

impl Drop for Archive {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Stages, and derives nothing.
async fn staged(segments: &[Published]) -> i64 {
    let archive = Archive::new(&collection(&segments.iter().map(published).collect::<String>()));

    stage(
        Source::File(archive.0.clone()),
        &std::env::temp_dir(),
        Limits::default(),
        None,
    )
    .await
    .expect("a candidate")
    .generation_id
}

async fn derived(generation: i64) -> Derived {
    derive(generation, Ceilings::default())
        .await
        .expect("a derived generation")
}

/// Three routes: a line of three segments with a side path of its own number, a loop, and one in two parts.
fn publication() -> Vec<Published> {
    vec![
        (
            "a",
            vec![(0.0, 0.0), (120.0, 30.0), (200.0, 0.0)],
            vec![("1", "Vårstien")],
        ),
        (
            "b",
            vec![(400.0, 0.0), (300.0, 40.0), (200.0, 0.0)],
            vec![("1", "Vårstien"), ("1", "Vårstien")],
        ),
        (
            "c",
            vec![(400.0, 0.0), (600.0, 0.0)],
            vec![("1", "Vårstien"), ("2", "Aspestien")],
        ),
        (
            "d",
            vec![(600.0, 0.0), (600.0, 300.0), (400.0, 0.0)],
            vec![("2", "Aspestien")],
        ),
        ("e", vec![(0.0, 900.0), (100.0, 900.0)], vec![("3", "")]),
        ("f", vec![(300.0, 900.0), (400.0, 900.0)], vec![("3", "")]),
    ]
}

/// Everything derived for a generation, by route number, with segments by the source's identity: what has to be the
/// same whatever order the file had.
async fn rows(generation: i64) -> BTreeMap<String, String> {
    db::query!(
        "SELECT g.number_key || ' ' || jsonb_build_array(
                    to_jsonb(e) - 'group_id' - 'generation_id', to_jsonb(s) - 'group_id' - 'generation_id',
                    (SELECT jsonb_agg(jsonb_build_array(n.ordinal, n.name, n.feature_count) ORDER BY n.ordinal)
                       FROM route_names n WHERE n.generation_id = g.generation_id AND n.group_id = g.id),
                    p.lines::text, p.vertex_count, p.shown_runs, p.run_count,
                    (SELECT jsonb_agg(f.local_id ORDER BY w.nth)
                       FROM unnest(t.feature_ids) WITH ORDINALITY AS w (id, nth)
                       JOIN route_features f ON f.generation_id = g.generation_id AND f.id = w.id),
                    t.reversed, t.closed, t.point_count, t.line_bytes, t.within_limits)::text
           FROM route_groups g
           JOIN route_evidence e ON e.generation_id = g.generation_id AND e.group_id = g.id
           LEFT JOIN route_summaries s ON s.generation_id = g.generation_id AND s.group_id = g.id
           LEFT JOIN route_previews p ON p.generation_id = g.generation_id AND p.group_id = g.id
           LEFT JOIN route_traversals t ON t.generation_id = g.generation_id AND t.group_id = g.id
          WHERE g.generation_id = {generation}"
    )
    .select_as::<String>()
    .await
    .expect("a query")
    .into_iter()
    .map(|row| {
        let (number, rest) = row.split_once(' ').expect("a number first");
        (number.to_owned(), rest.to_owned())
    })
    .collect()
}

#[laravel::test]
async fn a_generation_is_derived_from_what_was_staged(_app: Application) -> laravel::Result<()> {
    let generation = staged(&publication()).await;

    let done = derived(generation).await;

    assert_eq!((done.routes, done.searchable, done.was_there), (3, 3, false));
    assert_eq!(done.version, DERIVATION_VERSION);
    let row = |number: &'static str| async move {
        db::query!(
            "SELECT s.label, s.name, s.name_count, s.shape, s.section_count, s.grade, s.line_length_m,
                    e.graph_by_entries, g.id
               FROM route_summaries s
               JOIN route_evidence e USING (generation_id, group_id)
               JOIN route_groups g ON g.generation_id = s.generation_id AND g.id = s.group_id
              WHERE s.generation_id = {generation} AND g.number_key = {number}"
        )
        .select_one()
        .await
        .map(|row| row.expect("the route"))
    };

    let line = row("1").await?;
    assert_eq!(line.try_get::<Option<String>>("name")?.as_deref(), Some("Vårstien"));
    assert_eq!(line.try_get::<String>("shape")?, "line");
    assert_eq!(
        line.try_get::<String>("graph_by_entries")?,
        "branched",
        "b is entered twice"
    );
    assert_eq!(line.try_get::<Option<String>>("grade")?.as_deref(), Some("easy"));

    let ring = row("2").await?;
    assert_eq!(ring.try_get::<String>("label")?, "named");
    assert_eq!(ring.try_get::<Option<String>>("name")?.as_deref(), Some("Aspestien"));
    assert_eq!(ring.try_get::<i32>("name_count")?, 1);
    assert_eq!(ring.try_get::<String>("shape")?, "loop");

    let parts = row("3").await?;
    assert_eq!(parts.try_get::<String>("label")?, "numbered");
    assert_eq!(parts.try_get::<i32>("section_count")?, 2);
    assert_eq!(parts.try_get::<Option<f64>>("line_length_m")?, None, "no sum of parts");

    // The whole line is the source's own, joint by joint, and as long as the summary says.
    let whole = whole_line(generation, line.try_get::<i32>("id")?)
        .await?
        .expect("one line");
    let source = [
        (0.0, 0.0),
        (120.0, 30.0),
        (200.0, 0.0),
        (300.0, 40.0),
        (400.0, 0.0),
        (600.0, 0.0),
    ];
    assert_eq!(whole.places, source.map(|spot| to_longitude_latitude(position(spot))));
    assert_eq!(Some(whole.length_m()), line.try_get::<Option<f64>>("line_length_m")?);
    assert!(whole_line(generation, parts.try_get::<i32>("id")?).await?.is_none());

    Ok(())
}

#[laravel::test]
async fn a_name_on_some_of_the_segments_is_told_as_that(app: Application) -> laravel::Result<()> {
    let mut segments = publication();
    segments[5].2 = vec![("3", "Lyngstien")];
    let generation = staged(&segments).await;
    derived(generation).await;

    let label = db::query!(
        "SELECT s.label || ': ' || s.name FROM route_summaries s
           JOIN route_groups g ON g.generation_id = s.generation_id AND g.id = s.group_id WHERE g.number_key = '3'"
    )
    .scalar::<String>()
    .await?;
    assert_eq!(label.as_deref(), Some("named: Lyngstien"));
    app.command_args(["routes:report", &generation.to_string(), "--area=14.9,61.2,15.1,61.5"])
        .await
        .assert_successful()
        .assert_output_contains("Lyngstien (on some of its segments)")
        .assert_output_missing("Vårstien (on");
    app.command_args(["routes:report", &generation.to_string()])
        .await
        .assert_successful()
        .assert_output_contains(&format!("  {:<24}{:>12}", "named", 3));

    Ok(())
}

#[laravel::test]
async fn a_route_with_too_much_ground_stops_no_other(_app: Application) -> laravel::Result<()> {
    let mut segments = publication();
    segments.push(("up", zigzag(40, false), vec![("4", "Sikksakk")]));
    segments.push(("across", zigzag(40, true), vec![("4", "Sikksakk")]));
    let generation = staged(&segments).await;
    let ceilings = Ceilings {
        ground: Effort {
            places: 1000,
            ..Ceilings::default().ground
        },
        ..Ceilings::default()
    };

    let derived = derive(generation, ceilings).await.expect("a derived generation");
    assert_eq!((derived.routes, derived.searchable, derived.unexamined), (4, 4, 1));
    assert!(derived.effort.places < 10, "{:?}", derived.effort);
    assert!(derived.to_string().contains("1 not examined"));
    let told = db::query!(
        "SELECT string_agg(g.number_key || ' ' || s.shape || ' ' || e.remarks::text, ', ' ORDER BY g.number_key)
           FROM route_summaries s
           JOIN route_evidence e USING (generation_id, group_id)
           JOIN route_groups g ON g.generation_id = s.generation_id AND g.id = s.group_id
          WHERE 'ground_not_examined' = ANY(e.remarks)"
    )
    .scalar::<String>()
    .await?;
    assert_eq!(told.as_deref(), Some("4 unclear {ground_not_examined}"));

    Ok(())
}

#[test]
fn routes_are_read_together_by_what_they_hold() {
    let read = |bytes: &[i64]| -> Vec<(i32, i32)> {
        let loads: Vec<Load> = bytes
            .iter()
            .zip(1..)
            .map(|(&bytes, group_id)| Load { group_id, bytes })
            .collect();

        batches(&loads)
            .iter()
            .map(|batch| (*batch.start(), *batch.end()))
            .collect()
    };
    let most = 32 << 20;

    assert_eq!(read(&[]), []);
    assert_eq!(read(&[100; 600]), [(1, 256), (257, 512), (513, 600)]);
    // Up to the ceiling and not over it, and one that is over it by itself is alone.
    assert_eq!(read(&[most - 1, 1, 1, most]), [(1, 2), (3, 3), (4, 4)]);
    assert_eq!(read(&[1, 9 * most, 1, 1]), [(1, 1), (2, 2), (3, 4)]);
    // 256 routes on the same long lines.
    assert_eq!(read(&[most / 2; 256]).len(), 128);
}

#[laravel::test]
async fn more_than_there_is_time_for_is_not_derived(_app: Application) -> laravel::Result<()> {
    let generation = staged(&publication()).await;
    let no_time = Ceilings {
        time: Duration::ZERO,
        ..Ceilings::default()
    };

    let failure = derive(generation, no_time).await.expect_err("no time");
    assert_eq!(failure.reason, Reason::TimeLimit);
    let left = db::query!("SELECT count(*) FROM route_derivations")
        .scalar::<i64>()
        .await?;
    assert_eq!(left, Some(0), "not a part of it");
    assert_eq!(derived(generation).await.routes, 3, "and what was staged is there");

    Ok(())
}

#[laravel::test]
async fn names_are_written_however_many_one_route_has(_app: Application) -> laravel::Result<()> {
    // Over two of the arrays that PostgreSQL gets at a time.
    let generation = staged(&publication()).await;
    db::query!(
        "INSERT INTO route_memberships (generation_id, feature_id, ordinal, group_id, name)
         SELECT m.generation_id, m.feature_id, 100 + n, m.group_id, n || repeat(' Vårstien', 400)
           FROM route_memberships m CROSS JOIN generate_series(1, 2500) n
          WHERE m.generation_id = {generation} AND m.feature_id = 1 AND m.ordinal = 0"
    )
    .insert()
    .await?;

    derived(generation).await;

    let names = db::query!("SELECT count(*) FROM route_names WHERE length(name) > 3000")
        .scalar::<i64>()
        .await?;
    assert_eq!(names, Some(2500));

    Ok(())
}

#[laravel::test]
async fn the_same_generation_gives_the_same_rows(_app: Application) -> laravel::Result<()> {
    let generation = staged(&publication()).await;
    derived(generation).await;
    let first = rows(generation).await;
    assert_eq!(first.len(), 3);

    // Again: nothing to do, and nothing written.
    let written_by = async || {
        db::query!("SELECT xmin::text FROM route_derivations WHERE generation_id = {generation}")
            .scalar::<String>()
            .await
    };
    let before = written_by().await?;
    let again = derived(generation).await;
    assert!(again.was_there);
    assert_eq!((again.routes, again.searchable), (3, 3));
    assert_eq!(written_by().await?, before);
    assert_eq!(rows(generation).await, first);

    // The same publication the other way round, so that every number in it is another.
    let mut backwards = publication();
    backwards.reverse();
    let other = staged(&backwards).await;
    derived(other).await;
    assert_eq!(rows(other).await, first);

    Ok(())
}

#[laravel::test]
async fn an_older_version_is_replaced_as_a_whole(_app: Application) -> laravel::Result<()> {
    let generation = staged(&publication()).await;
    derived(generation).await;
    let first = rows(generation).await;

    db::query!("UPDATE route_derivations SET version = 0").update().await?;
    db::query!("UPDATE route_summaries SET shape = 'network', line_length_m = NULL")
        .update()
        .await?;
    db::query!("DELETE FROM route_names").delete().await?;
    assert_ne!(rows(generation).await, first);

    assert!(!derived(generation).await.was_there);
    assert_eq!(rows(generation).await, first);

    Ok(())
}

#[laravel::test]
async fn a_route_without_a_line_is_left_out_with_the_reason(_app: Application) -> laravel::Result<()> {
    let mut segments = publication();
    segments.push(("g", vec![(50.0, 50.0), (50.0, 50.0)], vec![("4", "Punktet")]));
    let generation = staged(&segments).await;

    let done = derived(generation).await;

    assert_eq!((done.routes, done.searchable), (4, 3));
    let excluded = db::query!(
        "SELECT e.excluded FROM route_evidence e JOIN route_groups g ON g.generation_id = e.generation_id
            AND g.id = e.group_id WHERE g.number_key = '4'"
    )
    .scalar::<String>()
    .await?;
    assert_eq!(excluded.as_deref(), Some("no_line"));

    Ok(())
}

#[laravel::test]
async fn deleting_a_generation_takes_what_was_derived_with_it(_app: Application) -> laravel::Result<()> {
    let generation = staged(&publication()).await;
    derived(generation).await;

    db::query!("DELETE FROM route_generations WHERE id = {generation}")
        .delete()
        .await?;

    let left = db::query!(
        "SELECT (SELECT count(*) FROM route_derivations) + (SELECT count(*) FROM route_evidence)
              + (SELECT count(*) FROM route_summaries) + (SELECT count(*) FROM route_names)
              + (SELECT count(*) FROM route_previews) + (SELECT count(*) FROM route_traversals)"
    )
    .scalar::<i64>()
    .await?;
    assert_eq!(left, Some(0));

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn staging_derives_and_the_report_counts_without_a_name(app: Application) -> laravel::Result<()> {
    let members: String = publication().iter().map(published).collect::<String>() + &parking((5.0, 5.0));
    let archive = Archive::new(&collection(&members));
    app.command_args(["routes:sync", "--stage-candidate", "--file", archive.path()])
        .await
        .assert_successful()
        .assert_output_contains("candidate staged")
        .assert_output_contains("derived\n")
        .assert_output_contains("searchable   3");
    let generation = db::query!("SELECT max(generation_id) FROM route_derivations")
        .scalar::<i64>()
        .await?
        .expect("a derived generation")
        .to_string();

    let columns = |label: &str, counts: &[u32]| {
        let cells: String = counts.iter().map(|count| format!("{count:>12}")).collect();

        format!("  {label:<24}{cells}\n")
    };
    let printed = app.command_args(["routes:report", &generation]).await;
    let mut report = printed.assert_successful();
    for (label, counts) in [
        ("segments", &[6, 0, 0, 0][..]),
        ("repeating a route", &[1, 0, 0, 0]),
        // By entry the line of route 1 is branched; by segment it is a chain.
        ("no name", &[1, 0, 0, 0]),
        ("branched", &[1, 0, 0, 0]),
        ("chain", &[1, 0, 0, 0]),
        ("searchable", &[3, 0, 0, 0, 0, 0, 0, 0]),
        ("left out: no line", &[0; 8]),
        // The two that are one line can be followed as they are marked, with no review, and the one in parts as its
        // lines.
        ("followable", &[2, 0, 0, 0, 0, 0, 0, 0]),
        ("followable as lines", &[1, 0, 0, 0, 0, 0, 0, 0]),
        ("preview only", &[0; 8]),
        ("  over limit", &[0; 8]),
        ("  by boat", &[0; 8]),
        ("  suspended or too short", &[0; 8]),
        ("named", &[2, 0, 0, 0, 0, 0, 0, 0]),
    ] {
        report = report.assert_output_contains(&columns(label, counts));
    }
    for secret in ["Vårstien", "Aspestien", "Turlaget", "urn:test", "61.3"] {
        report = report.assert_output_missing(secret);
    }

    Ok(())
}

#[laravel::test]
async fn a_fault_while_deriving_costs_no_staging_and_leaves_no_part(app: Application) -> laravel::Result<()> {
    db::query!("ALTER TABLE route_previews ADD CONSTRAINT refused CHECK (run_count < 0)")
        .statement()
        .await?;
    let archive = Archive::new(&collection(&publication().iter().map(published).collect::<String>()));
    app.command_args(["routes:sync", "--stage-candidate", "--file", archive.path()])
        .await
        .assert_exit_code(1)
        .assert_output_contains("candidate staged")
        .assert_error_output_contains("routes:sync failed: database (23514)");
    let counts = db::query!(
        "SELECT (SELECT count(*) FROM route_generations) || ' ' || (SELECT count(*) FROM route_derivations) || ' '
             || (SELECT count(*) FROM route_evidence)"
    );
    assert_eq!(counts.scalar::<String>().await?.as_deref(), Some("1 0 0"));

    db::query!("ALTER TABLE route_previews DROP CONSTRAINT refused")
        .statement()
        .await?;
    let generation = db::query!("SELECT max(id) FROM route_generations")
        .scalar::<i64>()
        .await?
        .expect("the generation that was staged");
    assert_eq!(derived(generation).await.searchable, 3);

    Ok(())
}

#[laravel::test]
async fn a_path_is_counted_apart_from_what_can_be_searched_for(app: Application) -> laravel::Result<()> {
    // A route with a name, one with a number of its maintainer's, and nameless ground under a made-up one.
    let segments: [Published; 3] = [
        ("a", vec![(0.0, 0.0), (100.0, 0.0)], vec![("1", "Vårstien")]),
        ("n", vec![(0.0, 300.0), (100.0, 300.0)], vec![("2", "")]),
        ("p", vec![(0.0, 600.0), (100.0, 600.0)], vec![("F_19920701", "")]),
    ];
    let archive = Archive::new(&collection(&segments.iter().map(published).collect::<String>()));
    app.command_args(["routes:sync", "--stage-candidate", "--file", archive.path()])
        .await
        .assert_successful()
        .assert_output_contains("searchable   2\n  paths        1");
    let generation = db::query!("SELECT max(generation_id) FROM route_derivations")
        .scalar::<i64>()
        .await?
        .expect("a derived generation");
    assert_eq!(
        (derived(generation).await.searchable, derived(generation).await.paths),
        (2, 1)
    );

    let columns = |label: &str, walking: u32| format!("  {label:<24}{walking:>12}{:>12}", 0);
    app.command_args(["routes:report", &generation.to_string()])
        .await
        .assert_successful()
        .assert_output_contains(&columns("routes", 3))
        .assert_output_contains(&columns("searchable", 2))
        .assert_output_contains(&columns("paths", 1));

    Ok(())
}

#[laravel::test]
async fn an_area_lists_names_and_ends_and_confirms_no_start(app: Application) -> laravel::Result<()> {
    let members: String = publication().iter().map(published).collect::<String>() + &parking((5.0, 5.0));
    let archive = Archive::new(&collection(&members));
    app.command_args(["routes:sync", "--stage-candidate", "--file", archive.path()])
        .await
        .assert_successful();
    let generation = db::query!("SELECT max(generation_id) FROM route_derivations")
        .scalar::<i64>()
        .await?
        .expect("a derived generation")
        .to_string();
    let around = |low: Spot, high: Spot| {
        let ([west, south], [east, north]) = (
            to_longitude_latitude(position(low)),
            to_longitude_latitude(position(high)),
        );

        format!("--area={west},{south},{east},{north}")
    };

    let end = |place: &str, spot: Spot| {
        let [longitude, latitude] = to_longitude_latitude(position(spot));

        format!("  end {place}  {latitude:.5}, {longitude:.5}")
    };

    // The first segment of route 1 alone.
    app.command_args(["routes:report", &generation, &around((-50.0, -50.0), (150.0, 100.0))])
        .await
        .assert_successful()
        .assert_output_contains(": 1\n")
        .assert_output_contains("walking  Vårstien  ")
        .assert_output_contains("parking 7 m")
        .assert_output_contains(&end("inside", (0.0, 0.0)))
        .assert_output_contains(&end("outside", (600.0, 0.0)))
        .assert_output_contains("The source has no field for a start")
        .assert_output_contains(&format!("  {:<24}{:>12}", "followable", 1))
        .assert_output_missing("Aspestien")
        .assert_output_missing("Turlaget");
    app.command_args(["routes:report", &generation, &around((-50.0, -50.0), (700.0, 1000.0))])
        .await
        .assert_successful()
        .assert_output_contains(": 3\n")
        .assert_output_contains(&format!("  {:<24}{:>12}", "followable", 2))
        .assert_output_contains(&format!("  {:<24}{:>12}", "followable as lines", 1))
        .assert_output_contains("walking  Aspestien  ")
        // What the page calls it, so that it can be told from its neighbours.
        .assert_output_contains("walking  none, called by its number \"3\"  ");
    app.command_args(["routes:report", &generation, &around((500.0, -50.0), (700.0, 50.0))])
        .await
        .assert_successful()
        .assert_output_contains(&end("outside", (0.0, 0.0)))
        .assert_output_contains(&end("inside", (600.0, 0.0)));

    for area in [
        "--area=1,2,3",
        "--area=10,60,9,61",
        "--area=a,b,c,d",
        "--area=1,2,NaN,4",
    ] {
        app.command_args(["routes:report", &generation, area])
            .await
            .assert_exit_code(2)
            .assert_error_output_contains("expected west,south,east,north");
    }

    Ok(())
}

#[laravel::test]
async fn a_gap_too_small_to_print_is_not_told_as_none(_app: Application) -> laravel::Result<()> {
    for (gap, told) in [(0.004, "loose end under 1 cm from"), (0.05, "loose end 0.05 m from")] {
        let generation = staged(&[
            ("a", vec![(0.0, 0.0), (100.0, 0.0)], vec![("1", "Vårstien")]),
            ("b", vec![(100.0 + gap, 0.0), (200.0, 0.0)], vec![("1", "Vårstien")]),
        ])
        .await;
        derived(generation).await;

        let everywhere = "-10,50,40,80".parse().expect("a box");
        let listed = area(generation, everywhere, laravel::now().timestamp())
            .await?
            .to_string();
        assert!(listed.contains(told), "{listed}");
    }

    Ok(())
}

#[laravel::test]
async fn only_a_generation_of_this_version_is_reported_on(app: Application) -> laravel::Result<()> {
    assert_eq!(
        derive(404, Ceilings::default())
            .await
            .expect_err("no such generation")
            .reason,
        Reason::GenerationMissing
    );
    for command in ["routes:derive 404", "routes:report 404"] {
        app.command(command)
            .await
            .assert_exit_code(1)
            .assert_error_output_contains("failed: generation_missing");
    }

    let generation = staged(&publication()).await;
    let report = format!("routes:report {generation}");
    app.command(&report)
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("routes:report failed: not_derived");

    let derive = format!("routes:derive {generation}");
    app.command(&derive).await.assert_successful();
    app.command(&derive)
        .await
        .assert_successful()
        .assert_output_contains("nothing to do");
    app.command(&report).await.assert_successful();

    db::query!("UPDATE route_derivations SET version = version - 1")
        .update()
        .await?;
    app.command(&report)
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("not_derived");

    Ok(())
}
