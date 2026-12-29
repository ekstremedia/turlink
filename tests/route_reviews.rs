//! Reviewed outings (`support::route_catalogue::{review, outings, listing}`, `routes:review`, `routes:outings`,
//! `routes:suspend`, `routes:lift`, docs/route-catalogue.md "Reviewed outings"): what a review is held against, what
//! makes an approval lapse and what does not, and that nothing a person has said is ever changed.
//!
//! The rule under test is that **an outing is followable only where all of it still is what a person approved**. The
//! first half works on one route without a database, the second on staged generations.
//!
//! Every trail and review is made up: nothing is Kartverket's, and no reviewer is a person.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Cursor, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use app::support::route_catalogue::archive::MEMBER;
use app::support::route_catalogue::assemble::Line;
use app::support::route_catalogue::derive::{RouteSource, SegmentSource, derive};
use app::support::route_catalogue::describe::{Activity, Entry};
use app::support::route_catalogue::draw::Ceilings;
use app::support::route_catalogue::gml::Family;
use app::support::route_catalogue::ground::Effort;
use app::support::route_catalogue::listing::listing;
use app::support::route_catalogue::outings::{
    Outing, Stored, Unfit, check, follow, lift, outings, settle, store, suspend,
};
use app::support::route_catalogue::projection::to_longitude_latitude;
use app::support::route_catalogue::review::{
    Access, Code, DirectedSegment, Direction, Document, Evidence, Examined, Facts, Finish, Lapse, Restriction, Review,
    SegmentFacts, Spot, Standing, StartEvidence, day, eligibility, examine, fingerprint, judge,
};
use app::support::route_catalogue::stage::stage;
use app::support::route_catalogue::{Limits, Reason, SOURCE, Source, feature_key};
use laravel::db;
use laravel::str::Uuid;
use laravel::testing::prelude::*;
use laravel::time::civil::{Date, date};
use laravel::time::{Timestamp, ToSpan};
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

// ---------------------------------------------------------------------------------------------
// A made-up trail network
// ---------------------------------------------------------------------------------------------

const NAMESPACE: &str = "urn:test:trails";

/// Metres east and north of a corner in the middle of zone 33.
type Corner = (f64, f64);

fn position((east, north): Corner) -> [f64; 2] {
    [500_000.0 + east, 6_800_000.0 + north]
}

fn spot(corner: Corner) -> Spot {
    let [longitude, latitude] = to_longitude_latitude(position(corner));

    Spot { longitude, latitude }
}

/// A segment of the network, as the source has it.
#[derive(Debug, Clone)]
struct Piece {
    id: &'static str,
    corners: Vec<Corner>,
    surface: Option<&'static str>,
    season: Option<&'static str>,
    follows: Option<&'static str>,
    special_type: &'static str,
    grade: &'static str,
    significance: &'static str,
    /// How many times the source repeats its entry.
    entries: usize,
}

fn piece(id: &'static str, corners: &[Corner]) -> Piece {
    Piece {
        id,
        corners: corners.to_vec(),
        surface: None,
        season: None,
        follows: None,
        special_type: "",
        grade: "G",
        significance: "",
        entries: 1,
    }
}

const A: &[Corner] = &[(0.0, 0.0), (120.0, 30.0), (200.0, 0.0)];
/// Drawn towards `A`.
const B: &[Corner] = &[(400.0, 0.0), (300.0, 40.0), (200.0, 0.0)];
const SIDE: &[Corner] = &[(200.0, 0.0), (210.0, 300.0)];
const RING: &[Corner] = &[(400.0, 0.0), (500.0, 200.0), (600.0, 0.0)];
const RING_BACK: &[Corner] = &[(600.0, 0.0), (500.0, -200.0), (400.0, 0.0)];

/// A path of two segments, a side path, and a ring at its end.
fn network() -> Vec<Piece> {
    vec![
        piece("a", A),
        piece("b", B),
        piece("side", SIDE),
        piece("ring", RING),
        piece("ring-back", RING_BACK),
    ]
}

/// What a generation has of the route, numbered as the pieces are given.
fn facts_of(family: Family, pieces: &[Piece]) -> Facts {
    let said = |text: &str| (!text.is_empty()).then(|| text.to_owned());
    let mut segments: Vec<(SegmentSource, SegmentFacts)> = pieces
        .iter()
        .zip(1..)
        .map(|(piece, feature_id)| {
            let positions: Vec<[f64; 2]> = piece.corners.iter().copied().map(position).collect();
            let backwards: Vec<[f64; 2]> = positions.iter().rev().copied().collect();
            let entry = Entry {
                name: Some("Testløypa".to_owned()),
                special_type: said(piece.special_type),
                grade: said(piece.grade),
            };

            (
                SegmentSource {
                    feature_id,
                    line: Line {
                        identity: feature_key(NAMESPACE, piece.id),
                        ground: feature_key("ground", &format!("{positions:?}").min(format!("{backwards:?}"))),
                        positions,
                        entries: piece.entries,
                    },
                    season: piece.season.map(str::to_owned),
                    follows: piece.follows.map(str::to_owned),
                    marking: None,
                    entries: vec![entry; piece.entries],
                },
                SegmentFacts {
                    namespace: NAMESPACE.to_owned(),
                    local_id: piece.id.to_owned(),
                    attributes: [piece.surface, piece.season, piece.follows]
                        .map(|text| text.map(str::to_owned))
                        .to_vec(),
                    entries: BTreeSet::from([vec![
                        Some("Testløypa".to_owned()),
                        said(piece.special_type),
                        said(piece.grade),
                        said(piece.significance),
                    ]]),
                },
            )
        })
        .collect();
    segments.sort_by_key(|(source, _)| source.line.identity);
    let (sources, segments) = segments.into_iter().unzip();

    Facts {
        source: RouteSource {
            group_id: 1,
            family,
            number: String::new(),
            segments: sources,
        },
        segments,
    }
}

fn facts(pieces: &[Piece]) -> Facts {
    facts_of(Family::Foot, pieces)
}

/// `"b<"` is segment b against the way it was drawn.
fn way(segments: &[&str]) -> Vec<DirectedSegment> {
    segments
        .iter()
        .map(|segment| DirectedSegment {
            namespace: NAMESPACE.to_owned(),
            local_id: segment.trim_end_matches('<').to_owned(),
            direction: match segment.ends_with('<') {
                true => Direction::Backward,
                false => Direction::Forward,
            },
        })
        .collect()
}

const REVIEWED: Date = date(2026, 6, 10);
const RECHECK: Date = date(2027, 6, 10);

/// The middle of a day after the review.
fn moment() -> Timestamp {
    "2026-06-15T10:00:00Z".parse().expect("a time")
}

fn a_document(route: Uuid, segments: &[&str], finish: Finish, start: Corner) -> Document {
    Document {
        format: 1,
        outing: None,
        corrects: None,
        route,
        activity: Activity::Walking,
        segments: way(segments),
        finish,
        start: spot(start),
        end: None,
        repeats_ground: false,
        start_evidence: Evidence {
            code: StartEvidence::Visited,
            reference: "log 1".to_owned(),
        },
        access: Evidence {
            code: Access::Parking,
            reference: "log 1".to_owned(),
        },
        restrictions: BTreeSet::new(),
        accepted_remarks: BTreeSet::new(),
        reviewer: "register 7".to_owned(),
        reviewed_on: REVIEWED,
        recheck_on: RECHECK,
        operator_note: None,
    }
}

/// Along the path from its beginning to the ring, and no further.
fn one_way(route: Uuid) -> Document {
    Document {
        end: Some(spot((400.0, 0.0))),
        ..a_document(route, &["a", "b<"], Finish::OneWay, (0.0, 0.0))
    }
}

fn round(route: Uuid) -> Document {
    a_document(route, &["ring", "ring-back"], Finish::Loop, (400.0, 0.0))
}

fn there_and_back(route: Uuid) -> Document {
    a_document(route, &["side"], Finish::ReturnSameWay, (200.0, 0.0))
}

fn examined(document: &Document, facts: &Facts) -> Examined {
    examine(document, facts, &Ceilings::default()).expect("a review that holds")
}

fn codes(document: &Document, facts: &Facts) -> Vec<Code> {
    match examine(document, facts, &Ceilings::default()) {
        Ok(_) => Vec::new(),
        Err(refusals) => refusals.iter().map(|refusal| refusal.code).collect(),
    }
}

// ---------------------------------------------------------------------------------------------
// What a review is held against
// ---------------------------------------------------------------------------------------------

#[test]
fn an_outing_is_one_way_through_a_network_measured_as_it_is_gone() {
    let (route, facts) = (Uuid::new_v4(), facts(&network()));

    let path = examined(&one_way(route), &facts);
    let corners = [A, &[(300.0, 40.0), (400.0, 0.0)]].concat();
    let places: Vec<[f64; 2]> = corners
        .iter()
        .map(|&corner| to_longitude_latitude(position(corner)))
        .collect();
    assert_eq!(
        path.way.places, places,
        "b is turned round, and each joint is there once"
    );
    assert_eq!(path.whole.places, places);
    assert_eq!(path.one_way_m(Finish::OneWay), Some(path.total_m()));
    // 424.5 m in the plane of the projection. The core measures on a sphere, a third of a per cent from it here.
    assert!((path.total_m() - 424.5).abs() < 2.0, "{}", path.total_m());

    let ring = examined(&round(route), &facts);
    assert_eq!(ring.one_way_m(Finish::Loop), None, "a loop has no other end");
    assert_eq!(ring.whole.places.len(), 5);
    assert_eq!(ring.whole.places.first(), ring.whole.places.last());

    let side = examined(&there_and_back(route), &facts);
    assert_eq!(side.way.places.len(), 2);
    assert_eq!(side.whole.places.len(), 3, "out, turn, and back");
    assert_eq!(side.whole.places[0], side.whole.places[2]);
    let one_way_m = side.one_way_m(Finish::ReturnSameWay).expect("a turning point");
    assert!(side.total_m() > one_way_m * 1.9);

    // The same segment without a declared return is one way, and nothing is doubled.
    let only_out = Document {
        finish: Finish::OneWay,
        end: Some(spot((210.0, 300.0))),
        ..there_and_back(route)
    };
    assert_eq!(examined(&only_out, &facts).total_m(), one_way_m);
}

#[test]
fn every_part_of_the_way_must_be_what_the_source_has() {
    let route = Uuid::new_v4();
    let mut pieces = network();
    pieces.push(piece("speck", &[(400.0, 0.0), (400.0, 0.0)]));
    let facts = facts(&pieces);
    let path = || one_way(route);
    let refused = |document: Document, expected: &[Code]| assert_eq!(codes(&document, &facts), expected);

    refused(path(), &[]);
    refused(
        Document {
            segments: way(&["a", "nowhere"]),
            ..path()
        },
        &[Code::SegmentMissing],
    );
    refused(
        Document {
            segments: way(&["a", "b<", "speck"]),
            ..path()
        },
        &[Code::SegmentWithoutLength],
    );
    refused(
        Document {
            segments: Vec::new(),
            ..path()
        },
        &[Code::NoSegments],
    );
    // As drawn, b begins at the ring.
    refused(
        Document {
            segments: way(&["a", "b"]),
            ..path()
        },
        &[Code::JoinBroken],
    );
    refused(
        Document {
            activity: Activity::Cycling,
            ..path()
        },
        &[Code::ActivityMismatch],
    );

    // Just under a metre is the same place, and just over it is not.
    let start = |east: f64| Document {
        start: spot((east, 0.0)),
        ..path()
    };
    refused(start(0.95), &[]);
    refused(start(1.05), &[Code::StartElsewhere]);
    refused(
        Document {
            start: Spot {
                longitude: f64::NAN,
                latitude: 61.0,
            },
            ..path()
        },
        &[Code::StartElsewhere],
    );
    refused(
        Document {
            end: Some(spot((401.05, 0.0))),
            ..path()
        },
        &[Code::EndElsewhere],
    );

    // How it ends is declared, and must be so.
    refused(
        Document {
            finish: Finish::Loop,
            end: None,
            ..path()
        },
        &[Code::LoopOpen],
    );
    for finish in [Finish::OneWay, Finish::ReturnSameWay] {
        refused(Document { finish, ..round(route) }, &[Code::ClosesOnItself]);
    }
}

#[test]
fn a_gap_of_a_centimetre_is_no_join() {
    let route = Uuid::new_v4();
    let mut pieces = network();
    pieces[1].corners[2] = (200.0, 0.01);
    let document = Document {
        accepted_remarks: BTreeSet::from(["near_ends".to_owned()]),
        ..one_way(route)
    };

    assert_eq!(codes(&document, &facts(&pieces)), [Code::JoinBroken]);
}

#[test]
fn ground_gone_twice_is_declared() {
    let route = Uuid::new_v4();
    let facts = facts(&network());
    // Out along b, round the ring and back along b.
    let lollipop = a_document(route, &["b<", "ring", "ring-back", "b"], Finish::Loop, (200.0, 0.0));

    assert_eq!(codes(&lollipop, &facts), [Code::RepeatUndeclared]);
    let declared = Document {
        repeats_ground: true,
        ..lollipop
    };
    let outing = examined(&declared, &facts);
    assert!(outing.total_m() > 2.0 * examined(&one_way(route), &facts).total_m());
    let declared_for_nothing = Document {
        repeats_ground: true,
        ..one_way(route)
    };
    assert_eq!(codes(&declared_for_nothing, &facts), [Code::RepeatNotThere]);
}

#[test]
fn a_short_segment_gone_twice_is_declared_too() {
    let route = Uuid::new_v4();
    // Two rings and less than a metre between them.
    let mut pieces = vec![
        piece("north", &[(0.0, 0.0), (100.0, 100.0), (-100.0, 100.0), (0.0, 0.0)]),
        piece("between", &[(0.0, 0.0), (0.0, -0.8)]),
        piece("south", &[(0.0, -0.8), (100.0, -100.0), (-100.0, -100.0), (0.0, -0.8)]),
    ];
    let around = |repeats_ground: bool, segments: &[&str]| Document {
        repeats_ground,
        ..a_document(route, segments, Finish::Loop, (0.0, 0.0))
    };
    let same = ["north", "between", "south", "between<"];
    assert_eq!(codes(&around(false, &same), &facts(&pieces)), [Code::RepeatUndeclared]);
    assert_eq!(codes(&around(true, &same), &facts(&pieces)), []);

    // Back over another segment on the same ground.
    pieces.push(piece("again", &[(0.0, -0.8), (0.0, 0.0)]));
    let accepting = |repeats_ground: bool| Document {
        accepted_remarks: BTreeSet::from(["repeated_ground".to_owned()]),
        ..around(repeats_ground, &["north", "between", "south", "again"])
    };
    assert_eq!(codes(&accepting(false), &facts(&pieces)), [Code::RepeatUndeclared]);
    assert_eq!(codes(&accepting(true), &facts(&pieces)), []);
}

#[test]
fn a_one_way_track_is_gone_one_way() {
    let route = Uuid::new_v4();
    let mut pieces = network();
    pieces[2].special_type = "SH";
    let facts = facts_of(Family::Ski, &pieces);
    let ski = |document: Document| Document {
        activity: Activity::Skiing,
        accepted_remarks: BTreeSet::from(["one_way".to_owned()]),
        ..document
    };
    let out = Document {
        finish: Finish::OneWay,
        end: Some(spot((210.0, 300.0))),
        ..there_and_back(route)
    };

    // The source does not say which way, so the reviewer answers for it.
    assert_eq!(codes(&ski(out.clone()), &facts), []);
    let not_accepted = Document {
        accepted_remarks: BTreeSet::new(),
        ..ski(out)
    };
    assert_eq!(codes(&not_accepted, &facts), [Code::RemarkNotAccepted]);

    // Both ways is against it one of the times.
    assert_eq!(codes(&ski(there_and_back(route)), &facts), [Code::AgainstOneWay]);
    let both = Document {
        repeats_ground: true,
        ..a_document(route, &["side", "side<"], Finish::Loop, (200.0, 0.0))
    };
    assert_eq!(codes(&ski(both), &facts), [Code::AgainstOneWay]);
}

#[test]
fn a_reviewer_accepts_what_touches_the_way_and_nothing_else() {
    let route = Uuid::new_v4();
    let accepting = |document: Document, remarks: &[&str]| Document {
        accepted_remarks: remarks.iter().map(|remark| (*remark).to_owned()).collect(),
        ..document
    };
    // A trail of the route that crosses a without a joint, and is not on the way.
    let mut crossed = network();
    crossed.push(piece("across", &[(60.0, -100.0), (60.0, 100.0)]));

    let crossed = facts(&crossed);
    assert_eq!(codes(&one_way(route), &crossed), [Code::RemarkNotAccepted]);
    let accepted = examined(&accepting(one_way(route), &["crossing"]), &crossed);
    let places: BTreeMap<&str, usize> = accepted
        .remarks
        .iter()
        .map(|(remark, places)| (remark.as_str(), places.len()))
        .collect();
    assert_eq!(places, BTreeMap::from([("crossing", 1)]));
    // The ring is another way through the same route, and nothing crosses it.
    assert_eq!(codes(&round(route), &crossed), []);
    assert_eq!(
        codes(&accepting(round(route), &["crossing"]), &crossed),
        [Code::RemarkNotThere]
    );

    // One change to a segment of the way, and what has to be accepted for it.
    type OnTheWay = fn(&mut Vec<Piece>);
    let changes: [(OnTheWay, &str); 9] = [
        (|pieces| pieces[0].season = Some("S"), "season_differs"),
        (|pieces| pieces[0].follows = Some("VV"), "over_water"),
        (|pieces| pieces[0].grade = "R", "grade_mixed"),
        (|pieces| pieces[0].grade = "Q", "grade_not_understood"),
        (|pieces| pieces[0].special_type = "XX", "type_not_understood"),
        // Beside a and a hand's breadth from it.
        (
            |pieces| pieces.push(piece("twin", &[(0.0, 0.0), (120.0, 30.2), (200.0, 0.0)])),
            "twin_lines",
        ),
        // On the same leg as a, and on.
        (
            |pieces| pieces.push(piece("over", &[(0.0, 0.0), (120.0, 30.0), (120.0, 500.0)])),
            "repeated_ground",
        ),
        (
            |pieces| pieces.push(piece("loose", &[(120.0, 35.0), (120.0, 500.0)])),
            "near_ends",
        ),
        (
            |pieces| pieces[0].corners = vec![(0.0, 0.0), (150.0, 0.0), (100.0, 50.0), (100.0, -50.0), (200.0, 0.0)],
            "self_crossing",
        ),
    ];
    for (change, remark) in changes {
        let mut pieces = network();
        // A season on both, so that another on one of them differs.
        pieces[1].season = Some("H");
        change(&mut pieces);
        let facts = facts(&pieces);
        let refusals = examine(&one_way(route), &facts, &Ceilings::default()).expect_err("a remark to accept");
        let about: Vec<&str> = refusals
            .iter()
            .filter(|refusal| refusal.code == Code::RemarkNotAccepted)
            .filter_map(|refusal| refusal.about.as_deref())
            .collect();
        assert!(about.contains(&remark), "{remark}: {about:?}");
        assert_eq!(codes(&accepting(one_way(route), &about), &facts), [], "{remark}");
    }
}

#[test]
fn the_line_is_within_the_ceilings_with_the_way_back() {
    let route = Uuid::new_v4();
    let facts = facts(&network());
    let within = |line_points: usize, line_bytes: usize| Ceilings {
        line_points,
        line_bytes,
        ..Ceilings::default()
    };
    let bytes = examined(&there_and_back(route), &facts).line_bytes;
    let refused = |ceilings: &Ceilings| {
        examine(&there_and_back(route), &facts, ceilings)
            .map_or_else(|refusals| refusals[0].code == Code::OverLimit, |_| false)
    };

    // Two points out and one more back.
    assert!(!refused(&within(3, bytes)));
    assert!(refused(&within(2, bytes)));
    assert!(refused(&within(3, bytes - 1)));
}

#[test]
fn a_long_segment_listed_thousands_of_times_is_counted_and_not_laid_out() {
    let route = Uuid::new_v4();
    // 20 000 times 5000 points would be a hundred million, and 1.6 GB.
    let corners: Vec<Corner> = (0..5000).map(|at| (f64::from(at), f64::from(at % 2))).collect();
    let facts = facts(&[piece("long", &corners)]);
    let listed = ["long", "long<"].repeat(10_000);
    let document = Document {
        repeats_ground: true,
        ..a_document(route, &listed, Finish::Loop, corners[0])
    };

    let started = Instant::now();
    assert_eq!(codes(&document, &facts), [Code::OverLimit]);
    assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());

    // What else is wrong is told with it, of the way that was not laid out.
    let wrong = Document {
        start: spot((0.0, 900.0)),
        repeats_ground: false,
        ..document
    };
    assert_eq!(
        codes(&wrong, &facts),
        [Code::StartElsewhere, Code::RepeatUndeclared, Code::OverLimit]
    );
}

#[test]
fn a_document_is_refused_for_what_it_says_itself() {
    let route = Uuid::new_v4();
    let today = day(moment());
    let refused = |document: Document, expected: &[Code]| {
        let found: Vec<Code> = document.refusals(today).iter().map(|refusal| refusal.code).collect();
        assert_eq!(found, expected);
    };
    let restricted = |restrictions: &[Restriction], document: Document| Document {
        restrictions: restrictions.iter().copied().collect(),
        ..document
    };

    refused(one_way(route), &[]);
    // PostgreSQL holds no NUL, a terminal acts on the others, and a reference is one line.
    for blank in [
        "",
        "  ",
        &"x".repeat(501),
        "log\u{0}1",
        "log\n1",
        "\u{1b}[2J",
        "log\u{9b}1",
    ] {
        refused(
            Document {
                reviewer: blank.to_owned(),
                ..one_way(route)
            },
            &[Code::ReferenceInvalid],
        );
        let evidence = Evidence {
            code: Access::Boat,
            reference: blank.to_owned(),
        };
        refused(
            Document {
                access: evidence,
                ..one_way(route)
            },
            &[Code::ReferenceInvalid],
        );
        let evidence = Evidence {
            code: StartEvidence::Visited,
            reference: blank.to_owned(),
        };
        refused(
            Document {
                start_evidence: evidence,
                ..one_way(route)
            },
            &[Code::ReferenceInvalid],
        );
    }
    let noted = |note: &str| Document {
        operator_note: Some(note.to_owned()),
        ..one_way(route)
    };
    refused(noted("Two lines,\r\n\tand a tab."), &[]);
    refused(noted(&"x".repeat(4000)), &[]);
    for note in [&"x".repeat(4001), "a\u{0}b", "\u{1b}[2J", "\u{85}"] {
        refused(noted(note), &[Code::NoteInvalid]);
    }

    let correcting = |outing: Option<Uuid>, corrects: Option<i32>| Document {
        outing,
        corrects,
        ..one_way(route)
    };
    refused(correcting(Some(Uuid::new_v4()), Some(1)), &[]);
    refused(correcting(Some(Uuid::new_v4()), None), &[Code::CorrectsMissing]);
    refused(correcting(None, Some(1)), &[Code::CorrectsNotExpected]);
    refused(
        Document {
            end: None,
            ..one_way(route)
        },
        &[Code::EndMissing],
    );
    refused(
        Document {
            end: Some(spot((400.0, 0.0))),
            ..round(route)
        },
        &[Code::EndNotExpected],
    );
    for restrictions in [
        [Restriction::SummerOnly, Restriction::WinterOnly],
        [Restriction::NoDogs, Restriction::DogsOnLeash],
    ] {
        refused(restricted(&restrictions, one_way(route)), &[Code::RestrictionConflict]);
    }
    refused(restricted(&[Restriction::OneWay], one_way(route)), &[]);
    refused(
        restricted(&[Restriction::OneWay], there_and_back(route)),
        &[Code::RestrictionConflict],
    );

    let dated = |reviewed_on: Date, recheck_on: Date| Document {
        reviewed_on,
        recheck_on,
        ..one_way(route)
    };
    refused(dated(today, today + 731.days()), &[]);
    refused(dated(today, today + 732.days()), &[Code::RecheckTooFar]);
    refused(dated(today + 1.day(), today + 2.days()), &[Code::ReviewedInFuture]);
    refused(dated(today - 9.days(), today + 1.day()), &[]);
    refused(dated(today - 9.days(), today), &[Code::RecheckPassed]);
    refused(dated(today, today), &[Code::RecheckBeforeReview, Code::RecheckPassed]);
}

#[test]
fn a_document_is_read_as_its_format_says_or_not_at_all() {
    let route = Uuid::new_v4();
    let whole = serde_json::to_value(one_way(route)).expect("a document");
    let read =
        |document: &serde_json::Value| Document::read(document.to_string().as_bytes()).map_err(|refusal| refusal.code);
    assert_eq!(read(&whole), Ok(one_way(route)));

    let changed = |field: &str, value: serde_json::Value| {
        let mut document = whole.clone();
        document[field] = value;
        read(&document)
    };
    assert_eq!(changed("format", 2.into()), Err(Code::FormatUnknown));
    // A later format is told apart from a mistake in this one, whatever fields it has.
    let mut later = whole.clone();
    later["format"] = 2.into();
    later["zones"] = true.into();
    assert_eq!(read(&later), Err(Code::FormatUnknown));
    assert_eq!(changed("zones", true.into()), Err(Code::DocumentInvalid));
    assert_eq!(changed("finish", "round".into()), Err(Code::DocumentInvalid));
    assert_eq!(changed("activity", "Walking".into()), Err(Code::DocumentInvalid));
    assert_eq!(changed("reviewed_on", "10.6.2026".into()), Err(Code::DocumentInvalid));
    for field in [
        "format",
        "route",
        "activity",
        "segments",
        "finish",
        "start",
        "repeats_ground",
        "start_evidence",
        "access",
        "restrictions",
        "accepted_remarks",
        "reviewer",
        "reviewed_on",
        "recheck_on",
    ] {
        let mut without = whole.clone();
        without.as_object_mut().expect("an object").remove(field);
        assert_eq!(read(&without), Err(Code::DocumentInvalid), "{field}");
    }

    // What is told of a mistake is where it is, and not what is there.
    let refusal = Document::read(b"{\"format\": 1,\n \"secret\": 1}").expect_err("an unknown field");
    assert_eq!(refusal.to_string(), "document_invalid: line 2 column 9");
}

#[test]
fn the_example_in_the_documentation_is_a_document() {
    let documentation = include_str!("../docs/route-catalogue.md");
    let (_, after) = documentation
        .split_once("### The document")
        .expect("the section on the document");
    let example = after
        .split_once("```json\n")
        .and_then(|(_, rest)| rest.split_once("```"))
        .expect("an example")
        .0;

    let document = Document::read(example.as_bytes()).expect("a document of this format");
    assert_eq!(document.refusals(document.reviewed_on), []);
}

#[test]
fn an_identity_is_listed_as_a_document_reads_it() {
    let odd = DirectedSegment {
        namespace: NAMESPACE.to_owned(),
        local_id: "\"\u{1b}[2J\u{9b}2J".to_owned(),
        direction: Direction::Forward,
    };
    let listed = odd.to_string();

    assert!(!listed.contains(char::is_control), "{listed:?}");
    assert_eq!(serde_json::from_str::<DirectedSegment>(&listed).expect("JSON"), odd);
}

// ---------------------------------------------------------------------------------------------
// What an approval rests on
// ---------------------------------------------------------------------------------------------

/// A review of a document as it was when the route was like that.
fn approved(document: &Document, facts: &Facts) -> Review {
    let (outing, version) = (Uuid::new_v4(), 1);
    let examined = examined(document, facts);

    Review {
        outing,
        version,
        document: document.clone(),
        remarks: examined.remarks.clone(),
        fingerprint: fingerprint(outing, version, document, facts, &examined.steps).to_vec(),
    }
}

fn judged(review: &Review, facts: &Facts) -> Result<(), Lapse> {
    judge(review, Some(facts), &Ceilings::default()).map(|_| ())
}

#[test]
fn an_approval_rests_on_the_segments_it_uses() {
    let review = approved(&one_way(Uuid::new_v4()), &facts(&network()));
    let after = |change: &dyn Fn(&mut Vec<Piece>)| {
        let mut pieces = network();
        change(&mut pieces);

        judged(&review, &facts(&pieces))
    };

    // The same route in another order, so with other numbers, and with an entry repeated.
    assert_eq!(after(&|_| {}), Ok(()));
    assert_eq!(after(&|pieces| pieces.reverse()), Ok(()));
    assert_eq!(after(&|pieces| pieces.rotate_left(2)), Ok(()));
    assert_eq!(after(&|pieces| pieces[0].entries = 2), Ok(()));

    // The rest of the route is not what was approved.
    assert_eq!(after(&|pieces| pieces.truncate(2)), Ok(()));
    assert_eq!(after(&|pieces| pieces[3].corners[1] = (500.0, 250.0)), Ok(()));
    assert_eq!(after(&|pieces| pieces[2].surface = Some("5")), Ok(()));
    assert_eq!(after(&|pieces| pieces[2].grade = "S"), Ok(()));
    assert_eq!(
        after(&|pieces| pieces.push(piece("more", &[(900.0, 0.0), (950.0, 0.0)]))),
        Ok(())
    );

    // A segment that is used is, in all it says.
    for change in [
        &(|pieces: &mut Vec<Piece>| pieces[0].corners[1].1 += 0.01) as &dyn Fn(&mut Vec<Piece>),
        &|pieces| pieces[0].corners.insert(1, (60.0, 15.0)),
        &|pieces| pieces[1].corners.reverse(),
        &|pieces| pieces[0].surface = Some("5"),
        &|pieces| pieces[1].season = Some("H"),
        &|pieces| pieces[0].grade = "R",
        &|pieces| pieces[1].significance = "N",
        &|pieces| drop(pieces.remove(0)),
        &|pieces| pieces[0].id = "renamed",
    ] {
        assert_eq!(after(change), Err(Lapse::Changed));
    }
}

#[test]
fn a_new_doubt_about_the_same_segments_ends_an_approval() {
    let across = |id: &'static str, east: f64| piece(id, &[(east, -100.0), (east, 100.0)]);
    let mut pieces = network();
    pieces.push(across("across", 60.0));
    let document = Document {
        accepted_remarks: BTreeSet::from(["crossing".to_owned()]),
        ..one_way(Uuid::new_v4())
    };
    let review = approved(&document, &facts(&pieces));
    assert_eq!(judged(&review, &facts(&pieces)), Ok(()));

    // Accepting one crossing accepts no second one, and none of another kind.
    let mut second = pieces.clone();
    second.push(across("again", 80.0));
    assert_eq!(judged(&review, &facts(&second)), Err(Lapse::Conflict));
    let mut other = pieces.clone();
    other.push(piece("loose", &[(120.0, 35.0), (120.0, 500.0)]));
    assert_eq!(judged(&review, &facts(&other)), Err(Lapse::Conflict));

    let mut twice = network();
    twice.push(piece(
        "across",
        &[(60.0, -100.0), (60.0, 100.0), (90.0, 100.0), (90.0, -100.0)],
    ));
    assert_eq!(judged(&review, &facts(&twice)), Err(Lapse::Conflict));
    // Nor does it accept another trail in its place, where the count is the same.
    let mut instead = network();
    instead.push(across("again", 60.0));
    assert_eq!(judged(&review, &facts(&instead)), Err(Lapse::Conflict));

    // A crossing that is gone leaves nothing to look at.
    assert_eq!(judged(&review, &facts(&network())), Ok(()));
}

/// One change to the made-up trails.
type Change<'a> = &'a dyn Fn(&mut Vec<Piece>);

/// Approves an outing over the network with `was`, accepting `remarks`, and judges it over the network with `is`.
fn approved_then(document: &Document, remarks: &[&str], was: Change, is: Change) -> Result<(), Lapse> {
    let after = |change: Change| {
        let mut pieces = network();
        change(&mut pieces);

        facts(&pieces)
    };
    let document = Document {
        accepted_remarks: remarks.iter().map(|remark| (*remark).to_owned()).collect(),
        ..document.clone()
    };

    judged(&approved(&document, &after(was)), &after(is))
}

#[test]
fn what_was_accepted_is_accepted_where_it_was() {
    let path = one_way(Uuid::new_v4());
    // Metres along a, which is 123.7 m long to its bend.
    let along = |metres: f64| (120.0 * metres / 123.7, 30.0 * metres / 123.7);
    let across = |pieces: &mut Vec<Piece>, metres: &[f64]| {
        let corners: Vec<Corner> = metres
            .iter()
            .enumerate()
            .flat_map(|(nth, &metres)| {
                let (east, north) = along(metres);
                let ends = [(east, north - 100.0), (east, north + 100.0)];
                // Up at one and down at the next, so that it crosses nothing between.
                if nth % 2 == 0 { ends } else { [ends[1], ends[0]] }
            })
            .collect();
        pieces.push(piece("across", &corners));
    };
    let crossing = |was: &[f64], is: &[f64]| {
        approved_then(&path, &["crossing"], &|pieces| across(pieces, was), &|pieces| {
            across(pieces, is)
        })
    };
    assert_eq!(crossing(&[60.0], &[69.0]), Ok(()), "drawn a little anew");
    assert_eq!(crossing(&[60.0], &[51.0]), Ok(()));
    assert_eq!(crossing(&[60.0], &[80.0]), Err(Lapse::Conflict), "somewhere else");
    assert_eq!(crossing(&[60.0], &[40.0]), Err(Lapse::Conflict));
    // Each for its own, also when they all moved, and one of two for one.
    assert_eq!(crossing(&[50.0, 60.0], &[42.0, 55.0]), Ok(()));
    assert_eq!(crossing(&[50.0, 60.0], &[58.0, 69.0]), Ok(()));
    assert_eq!(crossing(&[50.0, 60.0], &[55.0]), Ok(()));
    assert_eq!(crossing(&[50.0], &[48.0, 52.0]), Err(Lapse::Conflict));
    // In whatever order they were kept.
    let with = |metres: &[f64]| {
        let mut pieces = network();
        across(&mut pieces, metres);

        facts(&pieces)
    };
    let document = Document {
        accepted_remarks: BTreeSet::from(["crossing".to_owned()]),
        ..path.clone()
    };
    let mut review = approved(&document, &with(&[50.0, 60.0]));
    for _ in 0..2 {
        assert_eq!(judged(&review, &with(&[58.0, 69.0])), Ok(()));
        assert_eq!(judged(&review, &with(&[41.0, 52.0])), Ok(()));
        review.remarks.get_mut("crossing").expect("two crossings").reverse();
    }

    // The end of a loose trail by the path.
    let loose = |pieces: &mut Vec<Piece>, metres: f64| {
        let (east, north) = along(metres);
        pieces.push(piece("loose", &[(east, north + 5.0), (east, north + 500.0)]));
    };
    let near = |is: f64| {
        approved_then(&path, &["near_ends"], &|pieces| loose(pieces, 60.0), &|pieces| {
            loose(pieces, is);
        })
    };
    assert_eq!(near(66.0), Ok(()));
    assert_eq!(near(80.0), Err(Lapse::Conflict));

    // A trail on the same ground, over another stretch of it.
    let over = |pieces: &mut Vec<Piece>, from: f64, to: f64| {
        let corners = [(300.0, 400.0), along(from), along(to), (300.0, 500.0)];
        pieces.push(piece("over", &corners));
    };
    let doubled = |from: f64, to: f64| {
        approved_then(
            &path,
            &["repeated_ground"],
            &|pieces| over(pieces, 40.0, 80.0),
            &|pieces| over(pieces, from, to),
        )
    };
    assert_eq!(doubled(35.0, 85.0), Ok(()));
    assert_eq!(doubled(50.0, 60.0), Ok(()), "less of it");
    assert_eq!(doubled(40.0, 95.0), Err(Lapse::Conflict), "more of it");
    assert_eq!(doubled(20.0, 80.0), Err(Lapse::Conflict));
}

#[test]
fn a_trail_that_goes_away_ends_an_approval_only_when_it_leaves_something_new() {
    let used = piece("used", &[(0.0, 0.0), (500.0, 0.0), (1000.0, 0.0)]);
    let beside = piece("beside", &[(0.0, 0.0), (500.0, 5.0), (1000.0, 0.0)]);
    let copy = piece("copy", &beside.corners);
    let along = |remark: &str| Document {
        end: Some(spot((1000.0, 0.0))),
        accepted_remarks: BTreeSet::from([remark.to_owned()]),
        ..a_document(Uuid::new_v4(), &["used"], Finish::OneWay, (0.0, 0.0))
    };

    // Two trails beside it on the same ground, and then either of them alone.
    let review = approved(
        &along("twin_lines"),
        &facts(&[used.clone(), beside.clone(), copy.clone()]),
    );
    assert_eq!(judged(&review, &facts(&[used.clone(), beside.clone()])), Ok(()));
    assert_eq!(judged(&review, &facts(&[used.clone(), copy.clone()])), Ok(()));
    // The other way round there is one more to look at.
    let review = approved(&along("twin_lines"), &facts(&[used.clone(), beside.clone()]));
    assert_eq!(
        judged(&review, &facts(&[used.clone(), beside, copy])),
        Err(Lapse::Conflict)
    );

    // The trail that this one led on to is gone, and leaves an end by the way that nobody has looked at.
    let ends = piece("ends", &[(500.0, 5.0), (500.0, 300.0)]);
    let on = piece("on", &[(500.0, 5.0), (900.0, 200.0)]);
    let review = approved(
        &Document {
            accepted_remarks: BTreeSet::new(),
            ..along("near_ends")
        },
        &facts(&[used.clone(), ends.clone(), on]),
    );
    assert_eq!(judged(&review, &facts(&[used, ends])), Err(Lapse::Conflict));
}

#[test]
fn what_is_remembered_of_a_place_is_nothing_of_the_other_trail() {
    let mut pieces = network();
    pieces.push(piece("across", &[(60.0, -100.0), (60.0, 100.0)]));
    let document = Document {
        accepted_remarks: BTreeSet::from(["crossing".to_owned()]),
        ..one_way(Uuid::new_v4())
    };

    let remarks = examined(&document, &facts(&pieces)).remarks;
    let place = &remarks["crossing"][0];
    // 60 m east is 61.85 m along a, and 115 m along the other.
    assert_eq!(place.at, [[61.85, 61.85]]);
    assert_eq!(place.segments.len(), 32);
}

#[test]
fn a_way_back_over_a_turned_line_is_ground_gone_twice() {
    let route = Uuid::new_v4();
    // One segment that goes out and comes back by a point the way out does not have.
    let turning = facts(&[piece("turning", &[(0.0, 0.0), (500.0, 0.0), (250.0, 0.0), (0.0, 0.0)])]);
    let around = |repeats_ground: bool, remarks: &[&str]| Document {
        repeats_ground,
        accepted_remarks: remarks.iter().map(|remark| (*remark).to_owned()).collect(),
        ..a_document(route, &["turning"], Finish::Loop, (0.0, 0.0))
    };

    assert_eq!(
        codes(&around(false, &[]), &turning),
        [Code::RepeatUndeclared, Code::RemarkNotAccepted]
    );
    assert_eq!(codes(&around(true, &["repeated_ground"]), &turning), []);

    // Back in steps that none of them is a metre.
    let steps = [
        (0.0, 0.0),
        (500.0, 0.0),
        (499.6, 0.0),
        (499.2, 0.0),
        (498.8, 0.0),
        (498.8, 90.0),
    ];
    let hesitant = facts(&[piece("hesitant", &steps)]);
    let on = Document {
        end: Some(spot((498.8, 90.0))),
        accepted_remarks: BTreeSet::from(["repeated_ground".to_owned()]),
        ..a_document(route, &["hesitant"], Finish::OneWay, (0.0, 0.0))
    };
    assert_eq!(codes(&on, &hesitant), [Code::RepeatUndeclared]);

    // And in steps shorter than coordinates are rounded to.
    let mut steps: Vec<Corner> = vec![(0.0, 0.0), (500.0, 0.0)];
    steps.extend((1..=1250).map(|step| (500.0 - f64::from(step) * 0.008, 0.0)));
    steps.push((490.0, 90.0));
    let slow = facts(&[piece("slow", &steps)]);
    let on = Document {
        end: Some(spot((490.0, 90.0))),
        accepted_remarks: BTreeSet::from(["repeated_ground".to_owned()]),
        ..a_document(route, &["slow"], Finish::OneWay, (0.0, 0.0))
    };
    assert_eq!(codes(&on, &slow), [Code::RepeatUndeclared]);

    // Two segments, the second back over a part of the first.
    let back = facts(&[
        piece("out", &[(0.0, 0.0), (500.0, 0.0)]),
        piece("off", &[(500.0, 0.0), (450.0, 0.0), (450.0, 300.0)]),
    ]);
    let on = Document {
        end: Some(spot((450.0, 300.0))),
        accepted_remarks: BTreeSet::from(["repeated_ground".to_owned()]),
        ..a_document(route, &["out", "off"], Finish::OneWay, (0.0, 0.0))
    };
    assert_eq!(codes(&on, &back), [Code::RepeatUndeclared]);
}

#[test]
fn nothing_is_approved_on_ground_that_nobody_has_examined() {
    let facts = facts(&network());
    let document = one_way(Uuid::new_v4());
    let review = approved(&document, &facts);
    let within = |steps: u64| Ceilings {
        ground: Effort {
            steps,
            ..Ceilings::default().ground
        },
        ..Ceilings::default()
    };
    let refused = |document: &Document, steps: u64| match examine(document, &facts, &within(steps)) {
        Ok(_) => Vec::new(),
        Err(refusals) => refusals.iter().map(|refusal| refusal.code).collect(),
    };

    assert_eq!(refused(&document, 10), [Code::GroundNotExamined]);
    // Whether there is a crossing is not known, and so not that there is none.
    let accepting = Document {
        accepted_remarks: BTreeSet::from(["crossing".to_owned()]),
        ..document.clone()
    };
    assert_eq!(refused(&accepting, 10), [Code::GroundNotExamined]);
    assert_eq!(
        judge(&review, Some(&facts), &within(10)).map(|_| ()),
        Err(Lapse::OverLimit)
    );
    assert_eq!(refused(&document, 10_000), []);
    assert_eq!(judge(&review, Some(&facts), &within(10_000)).map(|_| ()), Ok(()));
}

#[test]
fn a_fingerprint_is_of_one_version_of_one_outing_gone_one_way() {
    let facts = facts(&network());
    let outing = Uuid::new_v4();
    let of = |outing: Uuid, version: i32, document: &Document| {
        fingerprint(outing, version, document, &facts, &examined(document, &facts).steps)
    };
    let document = there_and_back(Uuid::new_v4());
    let first = of(outing, 1, &document);

    assert_eq!(of(outing, 1, &document), first);
    assert_ne!(of(outing, 2, &document), first);
    assert_ne!(of(Uuid::new_v4(), 1, &document), first);
    let one_way = Document {
        finish: Finish::OneWay,
        ..document.clone()
    };
    assert_ne!(of(outing, 1, &one_way), first);
    let from_the_other_end = Document {
        segments: way(&["side<"]),
        start: spot((210.0, 300.0)),
        ..document.clone()
    };
    assert_ne!(of(outing, 1, &from_the_other_end), first);

    // The same ground under another source identity.
    let mut pieces = network();
    pieces[2].id = "renamed";
    let renamed = self::facts(&pieces);
    let by_that_name = Document {
        segments: way(&["renamed"]),
        ..document
    };
    let steps = examined(&by_that_name, &renamed).steps;
    assert_ne!(fingerprint(outing, 1, &by_that_name, &renamed, &steps), first);
}

#[test]
fn a_route_that_is_gone_and_a_line_that_is_too_long_are_told_apart() {
    let facts = facts(&network());
    let review = approved(&one_way(Uuid::new_v4()), &facts);
    let small = Ceilings {
        line_points: 4,
        ..Ceilings::default()
    };

    assert_eq!(
        judge(&review, None, &Ceilings::default()).map(|_| ()),
        Err(Lapse::Withdrawn)
    );
    assert_eq!(judge(&review, Some(&facts), &small).map(|_| ()), Err(Lapse::OverLimit));

    // Something new on the ground is the reason before that is, whether the line is laid out or not.
    let mut pieces = network();
    pieces.push(piece("across", &[(60.0, -100.0), (60.0, 100.0)]));
    let crossed = self::facts(&pieces);
    assert_eq!(judge(&review, Some(&crossed), &small).map(|_| ()), Err(Lapse::Conflict));
}

#[test]
fn the_day_and_a_suspension_only_take_away() {
    let today = date(2026, 6, 15);
    let standing = |recheck_on: Date, is_suspended: bool| Standing {
        recheck_on,
        is_suspended,
    };
    let tomorrow = today + 1.day();

    assert_eq!(eligibility(Ok(()), standing(tomorrow, false), today), Ok(()));
    assert_eq!(
        eligibility(Ok(()), standing(today, false), today),
        Err(Lapse::Expired),
        "from the day itself"
    );
    assert_eq!(
        eligibility(Ok(()), standing(tomorrow, true), today),
        Err(Lapse::Suspended)
    );
    assert_eq!(eligibility(Ok(()), standing(today, true), today), Err(Lapse::Suspended));
    for lapse in Lapse::ALL {
        for recheck_on in [today, tomorrow] {
            for is_suspended in [false, true] {
                assert!(eligibility(Err(lapse), standing(recheck_on, is_suspended), today).is_err());
            }
        }
        assert_eq!(eligibility(Err(lapse), standing(tomorrow, false), today), Err(lapse));
        assert_eq!(Lapse::from_code(lapse.code()), Some(lapse));
    }
    assert_eq!(
        eligibility(Err(Lapse::Withdrawn), standing(today, true), today),
        Err(Lapse::Withdrawn)
    );
}

#[test]
fn the_day_is_the_one_in_norway() {
    let at = |text: &str| day(text.parse().expect("a time"));

    // Two hours before midnight in UTC in summer, and one in winter.
    assert_eq!(at("2026-06-14T21:59:59Z"), date(2026, 6, 14));
    assert_eq!(at("2026-06-14T22:00:00Z"), date(2026, 6, 15));
    assert_eq!(at("2026-12-14T22:59:59Z"), date(2026, 12, 14));
    assert_eq!(at("2026-12-14T23:00:00Z"), date(2026, 12, 15));
}

// ---------------------------------------------------------------------------------------------
// Staged generations
// ---------------------------------------------------------------------------------------------

const CRS: &str = "urn:ogc:def:crs:EPSG::25833";

/// A segment with the numbers of the routes on it.
type Published = (&'static str, Vec<Corner>, Vec<&'static str>);

/// The network as route 1, the ring also on route 2, and a trail of route 3 alone.
fn publication() -> Vec<Published> {
    let mut segments: Vec<Published> = network()
        .into_iter()
        .map(|piece| {
            let routes = match piece.id.starts_with("ring") {
                true => vec!["1", "2"],
                false => vec!["1"],
            };

            (piece.id, piece.corners, routes)
        })
        .collect();
    segments.push(("far", vec![(5000.0, 0.0), (5100.0, 0.0)], vec!["3"]));

    segments
}

/// An archive on disk that is removed with the test.
struct Scratch(PathBuf);

impl Scratch {
    fn new(extension: &str, bytes: &[u8]) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "route-reviews-{}-{}.{extension}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::write(&path, bytes).expect("a scratch file");

        Self(path)
    }

    fn document(document: &Document) -> Self {
        Self::new("json", &serde_json::to_vec_pretty(document).expect("a document"))
    }

    fn path(&self) -> &str {
        self.0.to_str().expect("a UTF-8 path")
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn archive(segments: &[Published]) -> Scratch {
    let members: String = segments
        .iter()
        .map(|(id, corners, routes)| {
            let numbers: Vec<String> = corners
                .iter()
                .copied()
                .map(position)
                .map(|[east, north]| format!("{east} {north}"))
                .collect();
            let entries: String = routes
                .iter()
                .map(|number| {
                    format!(
                        "<app:fotruteInfo><app:FotruteInfo><app:rutenavn>Testløypa {number}</app:rutenavn>\
                         <app:rutenummer>{number}</app:rutenummer>\
                         <app:vedlikeholdsansvarlig>Turlaget</app:vedlikeholdsansvarlig>\
                         <app:gradering>G</app:gradering></app:FotruteInfo></app:fotruteInfo>"
                    )
                })
                .collect();

            format!(
                "<gml:featureMember><app:Fotrute gml:id=\"f\"><app:identifikasjon><app:Identifikasjon>\
                 <app:lokalId>{id}</app:lokalId><app:navnerom>{NAMESPACE}</app:navnerom>\
                 <app:versjonId>v1</app:versjonId></app:Identifikasjon></app:identifikasjon>\
                 <app:senterlinje><gml:LineString gml:id=\"l\" srsName=\"{CRS}\" srsDimension=\"2\">\
                 <gml:posList>{}</gml:posList></gml:LineString></app:senterlinje>{entries}</app:Fotrute>\
                 </gml:featureMember>\n",
                numbers.join(" ")
            )
        })
        .collect();
    let gml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <gml:FeatureCollection \
         xmlns:app=\"http://skjema.geonorge.no/SOSI/produktspesifikasjon/TurOgFriluftsruter/20171210\" \
         xmlns:gml=\"http://www.opengis.net/gml/3.2\" gml:id=\"c\">\n\
         <gml:boundedBy><gml:Envelope srsName=\"{CRS}\" srsDimension=\"2\">\
         <gml:lowerCorner>-80000 6440000</gml:lowerCorner><gml:upperCorner>1100000 7900000</gml:upperCorner>\
         </gml:Envelope></gml:boundedBy>\n{members}</gml:FeatureCollection>\n"
    );
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    writer
        .start_file(MEMBER, SimpleFileOptions::default())
        .expect("a member starts");
    writer.write_all(gml.as_bytes()).expect("a member is written");

    Scratch::new("zip", &writer.finish().expect("the archive closes").into_inner())
}

/// A derived generation, continuing the identities of `baseline`.
async fn derived(segments: &[Published], baseline: Option<i64>) -> i64 {
    let archive = archive(segments);
    let generation = stage(
        Source::File(archive.0.clone()),
        &std::env::temp_dir(),
        Limits::default(),
        baseline,
    )
    .await
    .expect("a candidate")
    .generation_id;
    derive(generation, Ceilings::default())
        .await
        .expect("a derived generation");

    generation
}

/// The public id of a route by its number.
async fn route(generation: i64, number: &'static str) -> Uuid {
    db::query!(
        "SELECT i.public_id FROM route_groups g JOIN route_identities i ON i.id = g.identity_id
          WHERE g.generation_id = {generation} AND g.number_key = {number}"
    )
    .scalar::<Uuid>()
    .await
    .expect("a query")
    .expect("the route")
}

async fn stored(document: &Document, generation: i64) -> Stored {
    store(document, generation, &Ceilings::default(), moment())
        .await
        .expect("a review that holds")
}

async fn refused(document: &Document, generation: i64) -> Vec<Code> {
    match check(document, generation, &Ceilings::default(), moment()).await {
        Err(Unfit::Refused(refusals)) => refusals.iter().map(|refusal| refusal.code).collect(),
        other => panic!("not refused: {other:?}"),
    }
}

/// Settles, and answers the outings.
async fn listed(generation: i64) -> Vec<Outing> {
    settle(generation, &Ceilings::default()).await.expect("judged");

    outings(generation, moment()).await.expect("the outings")
}

async fn states(generation: i64) -> Vec<Result<(), Lapse>> {
    listed(generation)
        .await
        .iter()
        .map(|outing| outing.eligibility)
        .collect()
}

/// Whether a review may be followed in a generation at a moment.
async fn followed(generation: i64, review_id: i64, moment: Timestamp) -> Result<(), Lapse> {
    follow(generation, review_id, moment)
        .await
        .expect("an answer")
        .map(|_| ())
}

#[laravel::test]
async fn a_review_is_stored_with_what_it_came_to(_app: Application) -> laravel::Result<()> {
    let generation = derived(&publication(), None).await;
    let network = route(generation, "1").await;

    let checked = check(&one_way(network), generation, &Ceilings::default(), moment())
        .await
        .expect("a review that holds");
    assert_eq!(checked.version, 1);
    assert_eq!(listed(generation).await, [], "checking stores nothing");

    let path = stored(&one_way(network), generation).await;
    let ring = stored(&round(network), generation).await;
    let side = stored(&there_and_back(network), generation).await;
    assert_ne!(path.outing, ring.outing);

    let found = outings(generation, moment()).await?;
    let told: Vec<_> = found
        .iter()
        .map(|outing| (outing.outing, outing.route, outing.version, outing.eligibility))
        .collect();
    assert_eq!(
        told,
        [path, ring, side].map(|stored| (stored.outing, network, 1, Ok(())))
    );
    assert_eq!(found[1].one_way_m, None);
    assert_eq!(found[0].one_way_m, found[0].total_m);
    assert!(found[2].total_m > found[2].one_way_m);

    // Follow gets the exact line of the source, as it is gone.
    let line = follow(generation, path.review_id, moment()).await?.expect("a line");
    let corners = [A, &[(300.0, 40.0), (400.0, 0.0)]].concat();
    let places: Vec<[f64; 2]> = corners
        .iter()
        .map(|&corner| to_longitude_latitude(position(corner)))
        .collect();
    assert_eq!((line.line.places, line.turns_at), (places, None));
    let line = follow(generation, side.review_id, moment()).await?.expect("a line");
    assert_eq!((line.line.places.len(), line.turns_at), (3, Some(1)));
    assert_eq!(Some(line.line.length_m()), found[2].total_m);
    let line = follow(generation, ring.review_id, moment()).await?.expect("a line");
    assert_eq!(line.line.places.first(), line.line.places.last());

    // What is kept is of the outing, and not of its route.
    let kept = db::query!(
        "SELECT name || ' ' || grade || ' ' || point_count || ' ' || jsonb_array_length(preview::jsonb)
           FROM route_outing_outcomes ORDER BY review_id LIMIT 1"
    )
    .scalar::<String>()
    .await?;
    assert_eq!(kept.as_deref(), Some("Testløypa 1 easy 5 1"));

    Ok(())
}

#[laravel::test]
async fn an_outing_on_ground_without_the_name_says_so(_app: Application) -> laravel::Result<()> {
    let generation = derived(&publication(), None).await;
    db::query!(
        "UPDATE route_memberships SET name = NULL
          WHERE feature_id = (SELECT id FROM route_features WHERE local_id = 'b')"
    )
    .update()
    .await?;
    let document = Document {
        accepted_remarks: BTreeSet::from(["name_partial".to_owned()]),
        ..one_way(route(generation, "1").await)
    };
    stored(&document, generation).await;

    let kept = db::query!("SELECT label || ': ' || name FROM route_outing_outcomes")
        .scalar::<String>()
        .await?;
    assert_eq!(kept.as_deref(), Some("named: Testløypa 1"));

    Ok(())
}

#[laravel::test]
async fn a_route_with_too_much_ground_has_no_outing(_app: Application) -> laravel::Result<()> {
    let first = derived(&publication(), None).await;
    let network = route(first, "1").await;
    let little = Ceilings {
        ground: Effort {
            steps: 10,
            ..Ceilings::default().ground
        },
        ..Ceilings::default()
    };

    let refusal = store(&one_way(network), first, &little, moment()).await;
    assert_eq!(refusal, Err(Unfit::from(Code::GroundNotExamined)));
    let listed = listing(first, network, &little).await?.to_string();
    assert!(listed.contains("no outing on it can be approved"), "{listed}");
    assert!(listed.contains("to accept: not known"), "{listed}");
    assert!(!listed.contains("nothing\n"), "{listed}");

    // One that was approved holds in no generation where nobody has looked.
    let path = stored(&one_way(network), first).await;
    let second = derived(&publication(), Some(first)).await;
    let settled = settle(second, &little).await?;
    assert_eq!(settled.lapsed, BTreeMap::from([(Lapse::OverLimit, 1)]));
    assert_eq!(followed(second, path.review_id, moment()).await, Err(Lapse::OverLimit));
    assert_eq!(followed(first, path.review_id, moment()).await, Ok(()));

    Ok(())
}

#[laravel::test]
async fn a_review_is_held_against_what_the_database_has(_app: Application) -> laravel::Result<()> {
    let generation = derived(&publication(), None).await;
    let (network, ring) = (route(generation, "1").await, route(generation, "2").await);

    assert_eq!(
        refused(&one_way(Uuid::new_v4()), generation).await,
        [Code::RouteMissing]
    );
    assert_eq!(
        refused(&one_way(ring), generation).await,
        [Code::SegmentOfAnotherRoute, Code::SegmentOfAnotherRoute]
    );
    let nowhere = Document {
        segments: way(&["a", "nowhere"]),
        ..one_way(network)
    };
    assert_eq!(refused(&nowhere, generation).await, [Code::SegmentMissing]);
    let nothing = Document {
        segments: Vec::new(),
        ..one_way(network)
    };
    assert_eq!(refused(&nothing, generation).await, [Code::NoSegments], "once");

    let path = stored(&one_way(network), generation).await;
    assert_eq!(refused(&one_way(network), generation).await, [Code::OutingExists]);
    let of = |outing: Uuid, document: Document| Document {
        outing: Some(outing),
        corrects: Some(1),
        ..document
    };
    assert_eq!(
        refused(&of(Uuid::new_v4(), one_way(network)), generation).await,
        [Code::OutingMissing]
    );
    assert_eq!(
        refused(&of(path.outing, round(ring)), generation).await,
        [Code::OutingOfAnotherRoute]
    );
    // The ring is on both routes, so an outing of either may use it.
    stored(&round(ring), generation).await;

    let refusal = store(&nowhere, generation, &Ceilings::default(), moment()).await;
    assert!(matches!(refusal, Err(Unfit::Refused(_))), "{refusal:?}");
    let reviews = db::query!("SELECT count(*) FROM route_reviews").scalar::<i64>().await?;
    assert_eq!(reviews, Some(2));

    Ok(())
}

#[laravel::test]
async fn a_corrected_review_is_a_new_version_and_changes_no_other(_app: Application) -> laravel::Result<()> {
    let generation = derived(&publication(), None).await;
    let network = route(generation, "1").await;
    let first = stored(&one_way(network), generation).await;

    let corrected = Document {
        outing: Some(first.outing),
        corrects: Some(1),
        segments: way(&["a"]),
        end: Some(spot((200.0, 0.0))),
        ..one_way(network)
    };
    let second = stored(&corrected, generation).await;

    // Someone else who wrote from the first has not seen the second, and neither has one who guesses the next.
    for corrects in [1, 3] {
        let late = Document {
            corrects: Some(corrects),
            ..corrected.clone()
        };
        let refusal = store(&late, generation, &Ceilings::default(), moment()).await;
        assert_eq!(refusal, Err(Unfit::from(Code::CorrectsNotLast)));
    }

    assert_eq!((second.outing, second.version), (first.outing, 2));
    let current = outings(generation, moment()).await?;
    assert_eq!(current.len(), 1);
    assert_eq!((current[0].review_id, current[0].version), (second.review_id, 2));
    // A publication that recorded the first still serves the first.
    let published = follow(generation, first.review_id, moment()).await?.expect("a line");
    assert_eq!(published.line.places.len(), 5);

    // The way of the first is nobody's now, and is free for a new outing.
    stored(&one_way(network), generation).await;

    Ok(())
}

#[laravel::test]
async fn an_outcome_that_holds_is_never_without_the_pictures_of_its_segments(_app: Application) -> laravel::Result<()> {
    let generation = derived(&publication(), None).await;
    stored(&one_way(route(generation, "1").await), generation).await;
    // The row once more, without one thing of it. A rule is looked at before the key, so that one it lets by is told by
    // the key alone: the drawing may be missing, as any drawing.
    let without = |column: &str| {
        format!(
            "INSERT INTO route_outing_outcomes
             SELECT (jsonb_populate_record(c, '{{\"{column}\": null}}')).* FROM route_outing_outcomes c"
        )
    };
    let lapsed = "INSERT INTO route_outing_outcomes (generation_id, review_id, lapse, marked_partial)
                  SELECT generation_id, review_id, 'changed', false FROM route_outing_outcomes"
        .to_owned();

    for (statement, rule) in [
        (without("marked_preview"), "route_outing_outcomes_held_with_marked"),
        (without("marked_partial"), "route_outing_outcomes_held_with_marked"),
        (without("marked_drawing"), "route_outing_outcomes_pkey"),
        (lapsed, "route_outing_outcomes_lapsed_without_marked"),
    ] {
        let outcome =
            db::transaction(async |tx| tx.query(db::AssertSqlSafe(statement.clone())).statement().await).await;
        let message = format!("{:?}", outcome.expect_err(&statement));
        assert!(message.contains(rule), "{statement}: {message}");
    }

    Ok(())
}

#[laravel::test]
async fn nothing_that_was_said_can_be_changed(_app: Application) -> laravel::Result<()> {
    let generation = derived(&publication(), None).await;
    let path = stored(&one_way(route(generation, "1").await), generation).await;
    suspend(path.outing, "log 2").await.expect("suspended");

    for statement in [
        "UPDATE route_outings SET created_at = now()",
        "DELETE FROM route_outings",
        "UPDATE route_reviews SET recheck_on = '2030-01-01'",
        "DELETE FROM route_reviews",
        "UPDATE route_outing_events SET kind = 'lifted'",
        "DELETE FROM route_outing_events",
        "UPDATE route_outing_outcomes SET lapse = NULL",
    ] {
        let outcome = db::transaction(async |tx| tx.query(statement).statement().await).await;
        let message = format!("{:?}", outcome.expect_err(statement));
        assert!(message.contains("are only added"), "{statement}: {message}");
    }

    // What a review came to goes with its generation. The review stays.
    db::query!("DELETE FROM route_generations WHERE id = {generation}")
        .delete()
        .await?;
    let left = db::query!(
        "SELECT (SELECT count(*) FROM route_outing_outcomes) || ' ' || (SELECT count(*) FROM route_reviews)"
    )
    .scalar::<String>()
    .await?;
    assert_eq!(left.as_deref(), Some("0 1"));

    Ok(())
}

#[laravel::test]
async fn a_later_generation_keeps_the_approvals_that_still_hold(_app: Application) -> laravel::Result<()> {
    let first = derived(&publication(), None).await;
    let network = route(first, "1").await;
    let path = stored(&one_way(network), first).await;
    stored(&round(network), first).await;

    // The same trails in another order.
    let mut backwards = publication();
    backwards.reverse();
    let same = derived(&backwards, Some(first)).await;
    assert_eq!(route(same, "1").await, network);
    assert_eq!(
        followed(same, path.review_id, moment()).await,
        Err(Lapse::NotJudged),
        "not before it is judged"
    );
    assert_eq!(states(same).await, [Ok(()), Ok(())]);

    // One end of the ring moves a little: the path beside it is what it was.
    let mut moved = publication();
    moved[3].1[1] = (500.0, 201.0);
    let moved = derived(&moved, Some(same)).await;
    assert_eq!(states(moved).await, [Ok(()), Err(Lapse::Changed)]);

    // A new trail of the route crosses the path. Nothing the path is made of has changed.
    let mut crossed = publication();
    crossed.push(("across", vec![(60.0, -100.0), (60.0, 100.0)], vec!["1"]));
    let crossed = derived(&crossed, Some(same)).await;
    assert_eq!(states(crossed).await, [Err(Lapse::Conflict), Ok(())]);

    // Another route on the same segment says nothing of this one, and losing this one does.
    let mut shared = publication();
    shared[0].2 = vec!["1", "3"];
    let shared = derived(&shared, Some(same)).await;
    assert_eq!(states(shared).await, [Ok(()), Ok(())]);
    let mut left = publication();
    left[0].2 = vec!["3"];
    let left = derived(&left, Some(same)).await;
    assert_eq!(states(left).await, [Err(Lapse::Changed), Ok(())]);

    // None of it reaches the generation they were approved in.
    assert_eq!(states(first).await, [Ok(()), Ok(())]);

    Ok(())
}

#[laravel::test]
async fn every_field_of_the_segments_used_is_in_the_approval(_app: Application) -> laravel::Result<()> {
    let generation = derived(&publication(), None).await;
    let network = route(generation, "1").await;
    stored(&one_way(network), generation).await;
    // Judged anew after each change. A stored outcome is never changed, but goes with what is derived.
    let state = async || {
        db::query!("DELETE FROM route_outing_outcomes").delete().await?;

        laravel::Result::<Result<(), Lapse>>::Ok(states(generation).await[0])
    };
    let set = async |table: &str, segment: &str, change: &str| {
        let key = if table == "route_features" { "id" } else { "feature_id" };
        let sql = format!(
            "UPDATE {table} SET {change} WHERE generation_id = {generation} AND {key} =
                (SELECT id FROM route_features WHERE generation_id = {generation} AND local_id = '{segment}')"
        );

        db::transaction(async |tx| tx.query(db::AssertSqlSafe(sql)).statement().await).await
    };

    // Stamps, and which numbers rows have, are not what the segment is.
    for change in ["version = 'v9'", "captured = '2001'", "updated = '2002'"] {
        set("route_features", "a", change).await?;
        assert_eq!(state().await?, Ok(()), "{change}");
    }
    for (table, column, value) in [
        ("route_features", "marking", "'JA'"),
        ("route_features", "signposted", "true"),
        ("route_features", "follows", "'ST'"),
        ("route_features", "surface", "'5'"),
        ("route_features", "width", "'2'"),
        ("route_features", "traffic", "'1'"),
        ("route_features", "lit", "true"),
        ("route_features", "season", "'S'"),
        ("route_features", "facility_number", "'9'"),
        ("route_features", "accessibility_id", "'9'"),
        ("route_features", "grooming", "'1'"),
        ("route_features", "ski_tracks", "'2'"),
        ("route_features", "skating_lane", "true"),
        ("route_features", "cleared_width", "'3'"),
        ("route_memberships", "name", "'Annen'"),
        ("route_memberships", "special_type", "'KU'"),
        ("route_memberships", "grade", "'B'"),
        ("route_memberships", "route_type", "'9'"),
        ("route_memberships", "significance", "'9'"),
        ("route_memberships", "adaptation", "'9'"),
    ] {
        let before = match column {
            "name" => "'Testløypa 1'",
            "grade" => "'G'",
            _ => "NULL",
        };
        // On a segment that is not used it does not matter, and on one that is it does.
        for (segment, expected) in [("ring", Ok(())), ("b", Err(Lapse::Changed))] {
            set(table, segment, &format!("{column} = {value}")).await?;
            assert_eq!(state().await?, expected, "{column} of {segment}");
            set(table, segment, &format!("{column} = {before}")).await?;
        }
        // The ring is on two routes, so its names were made one by the way back: the path is what counts here.
        assert_eq!(state().await?, Ok(()), "{column} as it was");
    }

    Ok(())
}

#[laravel::test]
async fn an_outing_follows_its_route_and_no_other_identity(_app: Application) -> laravel::Result<()> {
    let first = derived(&publication(), None).await;
    let network = route(first, "1").await;
    let path = stored(&one_way(network), first).await;

    // The route is gone for a generation, and comes back as it was.
    let without: Vec<Published> = publication().into_iter().filter(|(id, ..)| *id == "far").collect();
    let gone = derived(&without, Some(first)).await;
    assert_eq!(states(gone).await, [Err(Lapse::Withdrawn)]);
    assert_eq!(outings(gone, moment()).await?[0].group_id, None);
    let back = derived(&publication(), Some(gone)).await;
    assert_eq!(route(back, "1").await, network, "the identity is the old one");
    assert_eq!(states(back).await, [Ok(())]);

    // Compared with nothing, a route whose content is another has another identity, though the path is as it was. The
    // approval is not of that one.
    let mut changed = publication();
    changed[2].1[1] = (215.0, 300.0);
    let other = derived(&changed, None).await;
    let renamed = route(other, "1").await;
    assert_ne!(renamed, network);
    assert_eq!(states(other).await, [Err(Lapse::Withdrawn)]);
    let moved = Document {
        outing: Some(path.outing),
        corrects: Some(path.version),
        ..one_way(renamed)
    };
    assert_eq!(refused(&moved, other).await, [Code::OutingOfAnotherRoute]);
    let anew = stored(&one_way(renamed), other).await;
    assert_ne!(anew.outing, path.outing);

    Ok(())
}

#[laravel::test]
async fn an_approval_ends_with_the_day_before_the_next_look(_app: Application) -> laravel::Result<()> {
    let generation = derived(&publication(), None).await;
    let path = stored(&one_way(route(generation, "1").await), generation).await;
    // The tenth of June begins at ten in the evening before, in UTC.
    let last: Timestamp = "2027-06-09T21:59:59Z".parse()?;
    let first: Timestamp = "2027-06-09T22:00:00Z".parse()?;

    assert_eq!(followed(generation, path.review_id, last).await, Ok(()));
    assert_eq!(followed(generation, path.review_id, first).await, Err(Lapse::Expired));
    assert_eq!(outings(generation, last).await?[0].eligibility, Ok(()));
    assert_eq!(outings(generation, first).await?[0].eligibility, Err(Lapse::Expired));

    // What is kept does not know the day.
    let kept = db::query!("SELECT count(*) FROM route_outing_outcomes WHERE lapse IS NULL")
        .scalar::<i64>()
        .await?;
    assert_eq!(kept, Some(1));

    Ok(())
}

#[laravel::test]
async fn a_suspension_reaches_every_version_in_every_generation(_app: Application) -> laravel::Result<()> {
    let first = derived(&publication(), None).await;
    let network = route(first, "1").await;
    let path = stored(&one_way(network), first).await;
    let ring = stored(&round(network), first).await;
    let second = derived(&publication(), Some(first)).await;
    states(second).await;

    suspend(path.outing, "log 2").await.expect("suspended");
    for generation in [first, second] {
        assert_eq!(
            followed(generation, path.review_id, moment()).await,
            Err(Lapse::Suspended)
        );
        assert_eq!(
            followed(generation, ring.review_id, moment()).await,
            Ok(()),
            "the other goes on"
        );
    }

    // A corrected review is no answer to why it was stopped.
    let corrected = Document {
        outing: Some(path.outing),
        corrects: Some(path.version),
        ..one_way(network)
    };
    let corrected = stored(&corrected, second).await;
    assert_eq!(
        followed(second, corrected.review_id, moment()).await,
        Err(Lapse::Suspended)
    );

    // Suspended twice, one lift is enough. And a lift approves nothing.
    suspend(path.outing, "log 3").await.expect("suspended again");
    lift(path.outing, "log 4").await.expect("lifted");
    assert_eq!(followed(second, corrected.review_id, moment()).await, Ok(()));
    assert_eq!(
        followed(second, corrected.review_id, "2028-01-01T00:00:00Z".parse()?).await,
        Err(Lapse::Expired)
    );
    for (outcome, code) in [
        (lift(path.outing, "log 5").await, Code::NotSuspended),
        (lift(ring.outing, "log 5").await, Code::NotSuspended),
        (suspend(Uuid::new_v4(), "log 5").await, Code::OutingMissing),
        (suspend(ring.outing, " ").await, Code::ReferenceInvalid),
        (suspend(ring.outing, &"x".repeat(501)).await, Code::ReferenceInvalid),
        (suspend(ring.outing, "log\u{0}5").await, Code::ReferenceInvalid),
        (lift(ring.outing, &"x".repeat(501)).await, Code::ReferenceInvalid),
    ] {
        assert_eq!(outcome, Err(Unfit::from(code)));
    }
    let events = db::query!("SELECT count(*) FROM route_outing_events")
        .scalar::<i64>()
        .await?;
    assert_eq!(events, Some(3));

    Ok(())
}

#[laravel::test]
async fn a_writer_makes_a_review_wait_and_never_a_suspension(_app: Application) -> laravel::Result<()> {
    // Another writer has the catalogue. It must be there first: deriving takes the lock for the rest of this test.
    let mut held = db::default_connection()?.outside_transaction().begin().await?;
    db::query!(held, "SELECT pg_advisory_xact_lock(hashtextextended({SOURCE}, 0))")
        .select()
        .await?;
    let outing = Uuid::new_v4();
    db::query!(
        "WITH i AS (INSERT INTO route_identities (source, family, key_hash, maintainer_key, number_key, content_hash)
                    VALUES ({SOURCE}, 0, '', 'turlaget', '1', '') RETURNING id)
         INSERT INTO route_outings (public_id, identity_id) SELECT {outing}, id FROM i"
    )
    .insert()
    .await?;

    let soon = Duration::from_secs(5);
    let document = one_way(Uuid::new_v4());
    let ceilings = Ceilings::default();
    let busy = tokio::time::timeout(soon, store(&document, 1, &ceilings, moment())).await;
    let suspended = tokio::time::timeout(soon, suspend(outing, "log 2")).await;
    let lifted = tokio::time::timeout(soon, lift(outing, "log 3")).await;

    held.rollback().await?;
    assert_eq!(busy, Ok(Err(Unfit::Failed(Reason::Busy.into()))));
    assert_eq!((suspended, lifted), (Ok(Ok(())), Ok(Ok(()))));
    // Without the other writer it gets as far as the generation.
    assert_eq!(
        store(&document, 1, &ceilings, moment()).await,
        Err(Unfit::Failed(Reason::GenerationMissing.into()))
    );

    Ok(())
}

#[laravel::test]
async fn settling_again_changes_nothing(_app: Application) -> laravel::Result<()> {
    let first = derived(&publication(), None).await;
    stored(&one_way(route(first, "1").await), first).await;
    let second = derived(&publication(), Some(first)).await;
    let rows = async || {
        db::query!(
            "SELECT string_agg(xmin::text || ' ' || c::text, ',' ORDER BY generation_id) FROM route_outing_outcomes c"
        )
        .scalar::<String>()
        .await
    };

    let settled = settle(second, &Ceilings::default()).await?;
    assert_eq!((settled.hold, settled.lapsed.len()), (1, 0));
    let before = rows().await?;
    assert_eq!(settle(second, &Ceilings::default()).await?, settled);
    assert_eq!(rows().await?, before);

    // A generation that is not derived has no answer to give.
    db::query!("DELETE FROM route_derivations WHERE generation_id = {second}")
        .delete()
        .await?;
    assert_eq!(
        settle(second, &Ceilings::default())
            .await
            .map_err(|failure| failure.reason),
        Err(Reason::NotDerived)
    );
    assert_eq!(
        outings(second, moment()).await.map_err(|failure| failure.reason),
        Err(Reason::NotDerived)
    );
    let refusal = check(&one_way(route(first, "1").await), 404, &Ceilings::default(), moment()).await;
    assert!(
        matches!(&refusal, Err(Unfit::Failed(failure)) if failure.reason == Reason::GenerationMissing),
        "{refusal:?}"
    );

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------------------------

/// A line of the report, over its eight activities.
fn counted(label: &str, walking: u32) -> String {
    format!("  {label:<24}{walking:>12}{}\n", format!("{:>12}", 0).repeat(7))
}

#[laravel::test]
async fn an_operator_goes_from_a_listing_to_a_followable_outing(app: Application) -> laravel::Result<()> {
    app.travel_to(moment());
    let generation = derived(&publication(), None).await;
    let network = route(generation, "1").await;
    let generation_text = generation.to_string();

    // The segments as the listing has them are the segments of a document.
    let listing = format!("--route={network}");
    let listed = app.command_args(["routes:report", &generation_text, &listing]).await;
    let mut listed = listed.assert_successful();
    for segment in way(&["a", "b<", "side"]) {
        listed = listed.assert_output_contains(&serde_json::to_string(&segment)?);
    }
    listed
        .assert_output_contains("network, 5 segments")
        .assert_output_contains("to accept: nothing")
        .assert_output_contains("nothing of a start or a direction");
    app.command_args([
        "routes:report",
        &generation_text,
        &format!("--route={}", Uuid::new_v4()),
    ])
    .await
    .assert_exit_code(1)
    .assert_error_output_contains("failed: route_missing");

    let document = Scratch::document(&one_way(network));
    app.command_args(["routes:review", &generation_text, document.path()])
        .await
        .assert_successful()
        .assert_output_contains("Nothing is stored")
        .assert_output_contains("in total     423 m")
        .assert_output_contains("holds until  2027-06-10");
    app.command_args(["routes:outings", &generation_text])
        .await
        .assert_successful()
        .assert_output_contains("reviewed     0");
    app.command_args(["routes:report", &generation_text])
        .await
        .assert_successful()
        .assert_output_contains(&counted("with a reviewed outing", 0))
        // The line and the loop can be followed as they are marked, reviewed or not, and the network as its lines.
        .assert_output_contains(&counted("followable", 2))
        .assert_output_contains(&counted("followable as lines", 1))
        .assert_output_contains(&counted("preview only", 0));

    app.command_args(["routes:review", &generation_text, document.path(), "--store"])
        .await
        .assert_successful()
        .assert_output_contains("Stored version 1 of outing");
    app.command_args(["routes:outings", &generation_text])
        .await
        .assert_successful()
        .assert_output_contains("reviewed     1\n  followable   1")
        .assert_output_contains("walking, one_way, followable, holds until 2027-06-10")
        .assert_output_missing("register 7");
    app.command_args(["routes:report", &generation_text])
        .await
        .assert_successful()
        .assert_output_contains(&counted("with a reviewed outing", 1))
        .assert_output_contains(&counted("followable", 3))
        .assert_output_contains(&counted("followable as lines", 0))
        .assert_output_contains(&counted("preview only", 0));

    // A suspended one is reviewed still, and its route is to be looked at again.
    let outing = outings(generation, moment()).await?[0].outing.to_string();
    app.command_args(["routes:suspend", &outing, "--reference=log 2"])
        .await
        .assert_successful()
        .assert_output_contains("is suspended");
    app.command_args(["routes:report", &generation_text])
        .await
        .assert_successful()
        .assert_output_contains(&counted("with a reviewed outing", 1))
        .assert_output_contains(&counted("suspended", 1))
        .assert_output_contains(&counted("followable", 2))
        .assert_output_contains(&counted("followable as lines", 0))
        .assert_output_contains(&counted("preview only", 1))
        .assert_output_contains(&counted("  suspended or too short", 1));
    app.command_args(["routes:lift", &outing, "--reference=log 3"])
        .await
        .assert_successful();
    app.command_args(["routes:lift", &outing, "--reference=log 3"])
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("not_suspended");
    app.command_args(["routes:suspend", &outing]).await.assert_exit_code(2);

    Ok(())
}

#[laravel::test]
async fn a_list_judges_nothing(app: Application) -> laravel::Result<()> {
    app.travel_to(moment());
    let first = derived(&publication(), None).await;
    let second = derived(&publication(), Some(first)).await;
    let network = route(first, "1").await;
    let path = stored(&one_way(network), first).await;

    // The second could be published by now, without the review.
    let second_text = second.to_string();
    let route = format!("--route={network}");
    for arguments in [
        &["routes:outings", &second_text][..],
        &["routes:report", &second_text],
        &["routes:report", &second_text, &route],
    ] {
        app.command_args(arguments.iter().copied()).await.assert_successful();
        assert_eq!(
            followed(second, path.review_id, moment()).await,
            Err(Lapse::NotJudged),
            "{arguments:?}"
        );
    }
    app.command_args(["routes:outings", &second_text])
        .await
        .assert_output_contains("reviewed     1\n  followable   0")
        .assert_output_contains("not_judged");

    Ok(())
}

#[laravel::test]
async fn a_refused_document_is_told_why_and_stores_nothing(app: Application) -> laravel::Result<()> {
    app.travel_to(moment());
    let generation = derived(&publication(), None).await;
    let network = route(generation, "1").await;
    let generation_text = generation.to_string();
    let wrong = Document {
        segments: way(&["a", "secret-segment"]),
        reviewer: String::new(),
        ..one_way(network)
    };

    for (file, reasons) in [
        (
            Scratch::document(&wrong),
            &["refused", "reference_invalid: reviewer", "segment_missing at segment 2"][..],
        ),
        (
            Scratch::new("json", b"{\"format\": 1, \"secret\": 2}"),
            &["document_invalid: line 1"],
        ),
        (Scratch::new("json", b"{\"format\": 7}"), &["format_unknown"]),
        (
            Scratch::new("json", &[b' '; (1 << 20) + 1]),
            &["failed: file_too_large"],
        ),
    ] {
        let printed = app
            .command_args(["routes:review", &generation_text, file.path(), "--store"])
            .await;
        let mut printed = printed.assert_exit_code(1);
        for reason in reasons {
            printed = printed.assert_error_output_contains(reason);
        }
    }
    app.command_args(["routes:review", &generation_text, "/nowhere.json"])
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("failed: storage");
    let reviews = db::query!("SELECT count(*) FROM route_outings").scalar::<i64>().await?;
    assert_eq!(reviews, Some(0));

    Ok(())
}

#[laravel::test]
async fn staging_judges_the_outings_that_are_there(app: Application) -> laravel::Result<()> {
    let first = derived(&publication(), None).await;
    stored(&one_way(route(first, "1").await), first).await;
    let mut changed = publication();
    changed[0].1[1] = (120.0, 31.0);
    let archive = archive(&changed);

    app.command_args([
        "routes:sync",
        "--stage-candidate",
        "--file",
        archive.path(),
        "--against",
        &first.to_string(),
    ])
    .await
    .assert_successful()
    .assert_output_contains("hold here    0")
    .assert_output_contains("changed      1");

    Ok(())
}
