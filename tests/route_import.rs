//! The dry run of the national trail import (`support::route_catalogue`, `routes:sync`,
//! docs/route-catalogue.md): the feed, the download, the ZIP, the GML and the report.
//!
//! Everything here is made up: no trail, maintainer or coordinate is Kartverket's. The faked HTTP client
//! answers for Kartverket's host and refuses every other request.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufReader, Cursor, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use app::support::route_catalogue::archive::{self, MEMBER};
use app::support::route_catalogue::download::{ARCHIVE_URL, FEED_URL};
use app::support::route_catalogue::feed;
use app::support::route_catalogue::gml::{Family, Feature, Features, Rejection, Segment};
use app::support::route_catalogue::projection;
use app::support::route_catalogue::report::{Counts, Origin, Reconciliation, Sample, Tally};
use app::support::route_catalogue::{Failure, Limits, Reason, Source, inspect};
use laravel::console::{Console, clap};
use laravel::db;
use laravel::http::client;
use laravel::testing::prelude::*;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

/// Keeps count of the bytes each thread holds, so that a test can say what a read keeps.
struct Counting;

thread_local! {
    static HELD: Cell<isize> = const { Cell::new(0) };
}

fn count(bytes: isize) {
    let _ = HELD.try_with(|held| held.set(held.get() + bytes));
}

// SAFETY: every call is the system allocator's, with a count beside it.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(layout.size().cast_signed());
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        count(-layout.size().cast_signed());
        unsafe { System.dealloc(pointer, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

// ---------------------------------------------------------------------------------------------
// Made-up publications
// ---------------------------------------------------------------------------------------------

const APP: &str = "http://skjema.geonorge.no/SOSI/produktspesifikasjon/TurOgFriluftsruter/20171210";
const GML: &str = "http://www.opengis.net/gml/3.2";
const CRS: &str = "urn:ogc:def:crs:EPSG::25833";

/// Three points a few tens of metres apart, near Oslo.
const LINE: &str = "262000.00 6650000.00 262010.50 6650020.25 262030.00 6650040.00";

fn collection(members: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <gml:FeatureCollection xmlns:app=\"{APP}\" xmlns:gml=\"{GML}\" \
         xmlns:xlink=\"http://www.w3.org/1999/xlink\" gml:id=\"c\">\n\
         <gml:boundedBy><gml:Envelope srsName=\"{CRS}\" srsDimension=\"2\">\
         <gml:lowerCorner>-80000.00 6440000.00</gml:lowerCorner>\
         <gml:upperCorner>1100000.00 7900000.00</gml:upperCorner>\
         </gml:Envelope></gml:boundedBy>\n{members}</gml:FeatureCollection>\n"
    )
}

fn identity(local_id: &str) -> String {
    format!(
        "<app:identifikasjon><app:Identifikasjon><app:lokalId>{local_id}</app:lokalId>\
         <app:navnerom>urn:test:trails</app:navnerom><app:versjonId>v1</app:versjonId>\
         </app:Identifikasjon></app:identifikasjon>"
    )
}

fn line(positions: &str) -> String {
    format!(
        "<app:senterlinje><gml:LineString gml:id=\"l\" srsName=\"{CRS}\" srsDimension=\"2\">\
         <gml:posList>{positions}</gml:posList></gml:LineString></app:senterlinje>"
    )
}

/// One `…Info` entry: `fields` are the elements inside it.
fn info(property: &str, fields: &str) -> String {
    let object = format!("{}{}", property[..1].to_uppercase(), &property[1..]);

    format!("<app:{property}><app:{object}>{fields}</app:{object}></app:{property}>")
}

fn route(number: &str, maintainer: &str) -> String {
    format!(
        "<app:rutenavn>Testløypa</app:rutenavn><app:rutenummer>{number}</app:rutenummer>\
         <app:vedlikeholdsansvarlig>{maintainer}</app:vedlikeholdsansvarlig>"
    )
}

fn member(element: &str, body: &str) -> String {
    format!("<gml:featureMember><app:{element} gml:id=\"f\">{body}</app:{element}></gml:featureMember>\n")
}

fn foot(local_id: &str, positions: &str, entries: &str) -> String {
    member(
        "Fotrute",
        &format!("{}{}{entries}", identity(local_id), line(positions)),
    )
}

fn simple_foot(local_id: &str) -> String {
    foot(local_id, LINE, &info("fotruteInfo", &route("1", "Turlaget")))
}

fn info_point(local_id: &str) -> String {
    member(
        "RuteInfoPunkt",
        &format!(
            "{}<app:posisjon><gml:Point gml:id=\"p\" srsName=\"{CRS}\" srsDimension=\"2\">\
             <gml:pos>262005.00 6650005.00</gml:pos></gml:Point></app:posisjon>\
             <app:tilrettelegging>22</app:tilrettelegging><app:ruteinfoID>I-1</app:ruteinfoID>\
             <app:vedlikeholdsansvarlig>Turlaget</app:vedlikeholdsansvarlig><app:sesong>H</app:sesong>",
            identity(local_id)
        ),
    )
}

/// One segment of each family and one point.
fn every_family() -> String {
    let ski = member(
        "Skiløype",
        &format!(
            "{}{}<app:preparering>PM</app:preparering>{}",
            identity("s"),
            line(LINE),
            info("skiløypeInfo", &route("2", "Skilaget"))
        ),
    );
    let cycle = member(
        "Sykkelrute",
        &format!(
            "{}{}{}",
            identity("c"),
            line(LINE),
            info("sykkelruteInfo", &route("3", "Kommunen"))
        ),
    );
    let other = member(
        "AnnenRute",
        &format!(
            "{}{}{}",
            identity("a"),
            line(LINE),
            info("annenRuteInfo", &route("4", "Padlerne"))
        ),
    );

    collection(&[simple_foot("f"), ski, cycle, other, info_point("p")].concat())
}

fn zipped(files: &[(&str, &[u8])], method: CompressionMethod) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, content) in files {
        writer
            .start_file(*name, SimpleFileOptions::default().compression_method(method))
            .expect("a member starts");
        writer.write_all(content).expect("a member is written");
    }

    writer.finish().expect("the archive closes").into_inner()
}

fn publication(gml: &str) -> Vec<u8> {
    zipped(&[(MEMBER, gml.as_bytes())], CompressionMethod::Deflated)
}

fn read_with(gml: &[u8], limits: &Limits) -> Result<Vec<Feature>, Failure> {
    Features::open(BufReader::with_capacity(7, gml), limits)?.collect()
}

fn read(gml: &str) -> Result<Vec<Feature>, Failure> {
    read_with(gml.as_bytes(), &Limits::default())
}

fn refusal(gml: &str) -> Reason {
    read(gml).expect_err("the publication is refused").reason
}

fn segments(features: Vec<Feature>) -> Vec<Segment> {
    features
        .into_iter()
        .filter_map(|feature| match feature {
            Feature::Segment(segment) => Some(*segment),
            _ => None,
        })
        .collect()
}

/// A directory that is removed with the test.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "route-import-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).expect("a scratch directory");

        Self(path)
    }

    fn file(&self, name: &str, content: &[u8]) -> PathBuf {
        let path = self.0.join(name);
        fs::write(&path, content).expect("a scratch file");

        path
    }

    fn is_empty(&self) -> bool {
        fs::read_dir(&self.0).expect("the scratch directory").next().is_none()
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// ---------------------------------------------------------------------------------------------
// The GML reader
// ---------------------------------------------------------------------------------------------

#[test]
fn every_family_and_point_is_read() {
    let features = read(&every_family()).expect("the publication reads");

    let families: Vec<_> = features
        .iter()
        .map(|feature| match feature {
            Feature::Segment(segment) => segment.family.name(),
            Feature::Point(_) => "point",
            Feature::Rejected(_) => "rejected",
        })
        .collect();
    assert_eq!(families, ["foot", "ski", "cycle", "other", "point"]);

    let Feature::Point(point) = &features[4] else {
        panic!("the last feature is the point");
    };
    assert_eq!(point.identity.local_id, "p");
    assert_eq!(point.position, [262_005.0, 6_650_005.0]);
    assert_eq!(point.facility.as_deref(), Some("22"));
    assert_eq!(point.route_info.as_deref(), Some("I-1"));
    assert_eq!(point.season.as_deref(), Some("H"));
    assert_eq!(point.maintainer.as_deref(), Some("Turlaget"));
}

#[test]
fn every_retained_field_comes_back_as_published() {
    let entry = info(
        "fotruteInfo",
        "<app:rutenavn>  Čáhput &amp; Øvre <![CDATA[<sti>]]> &#229;sen </app:rutenavn>\
         <app:rutenummer> Ab-07 </app:rutenummer>\
         <app:vedlikeholdsansvarlig>Sør-Varanger turlag</app:vedlikeholdsansvarlig>\
         <app:spesialFotrutetype>HF</app:spesialFotrutetype><app:gradering>B</app:gradering>\
         <app:rutetype>1</app:rutetype><app:rutebetydning>2</app:rutebetydning>\
         <app:tilpasning>A</app:tilpasning>\
         <app:ruteinformasjon>Prose that is never kept</app:ruteinformasjon>",
    );
    let body = format!(
        "{}<app:datafangstdato>2021-01-07</app:datafangstdato>\
         <app:oppdateringsdato>2023-10-25T11:24:28</app:oppdateringsdato>\
         <app:kvalitet><app:Posisjonskvalitet><app:målemetode>45</app:målemetode></app:Posisjonskvalitet></app:kvalitet>\
         <app:opphav>Kart</app:opphav><app:informasjon>More prose</app:informasjon>\
         <app:kopidata><app:Kopidata><app:områdeId>1</app:områdeId></app:Kopidata></app:kopidata>\
         {}<app:merking>JA</app:merking><app:skilting>true</app:skilting><app:ruteFølger>ST</app:ruteFølger>\
         <app:anleggsnummer>12-34</app:anleggsnummer><app:uukoblingsID>UU-9</app:uukoblingsID>\
         <app:underlagstype>3</app:underlagstype><app:rutebredde>1</app:rutebredde>\
         <app:trafikkbelastning>2</app:trafikkbelastning><app:belysning>false</app:belysning>\
         <app:sesong>S</app:sesong>{entry}",
        identity("x-1"),
        line("-75000.25 6450000.50 -74999.00 6450001.00"),
    );

    let gml = collection(&member("Fotrute", &body));
    let limits = Limits::default();
    let mut features = Features::open(gml.as_bytes(), &limits).expect("opens");
    let read: Vec<_> = (&mut features).collect::<Result<_, _>>().expect("reads");
    assert_eq!(
        features.unrecognised_elements(),
        0,
        "every field of the schema is kept or left out"
    );
    let [segment] = &segments(read)[..] else {
        panic!("one segment");
    };

    assert_eq!(segment.facility_number.as_deref(), Some("12-34"));
    assert_eq!(segment.accessibility_id.as_deref(), Some("UU-9"));
    assert_eq!(segment.family, Family::Foot);
    assert_eq!(segment.identity.namespace, "urn:test:trails");
    assert_eq!(segment.identity.local_id, "x-1");
    assert_eq!(segment.identity.version.as_deref(), Some("v1"));
    assert_eq!(segment.captured.as_deref(), Some("2021-01-07"));
    assert_eq!(segment.updated.as_deref(), Some("2023-10-25T11:24:28"));
    assert_eq!(segment.marking.as_deref(), Some("JA"));
    assert_eq!(segment.signposted.as_deref(), Some("true"));
    assert_eq!(segment.follows.as_deref(), Some("ST"));
    assert_eq!(segment.surface.as_deref(), Some("3"));
    assert_eq!(segment.width.as_deref(), Some("1"));
    assert_eq!(segment.traffic.as_deref(), Some("2"));
    assert_eq!(segment.lit.as_deref(), Some("false"));
    assert_eq!(segment.season.as_deref(), Some("S"));
    assert_eq!(segment.line, [[-75_000.25, 6_450_000.5], [-74_999.0, 6_450_001.0]]);

    let [membership] = &segment.memberships[..] else {
        panic!("one membership");
    };
    assert_eq!(membership.name.as_deref(), Some("  Čáhput & Øvre <sti> åsen "));
    assert_eq!(membership.number.as_deref(), Some(" Ab-07 "));
    assert_eq!(membership.maintainer.as_deref(), Some("Sør-Varanger turlag"));
    assert_eq!(membership.special_type.as_deref(), Some("HF"));
    assert_eq!(membership.grade.as_deref(), Some("B"));
    assert_eq!(membership.route_type.as_deref(), Some("1"));
    assert_eq!(membership.significance.as_deref(), Some("2"));
    assert_eq!(membership.adaptation.as_deref(), Some("A"));
    assert_eq!(membership.group_key(), Some(("Sør-Varanger turlag", "Ab-07")));
}

#[test]
fn the_optional_fields_of_ski_tracks_and_points_are_kept() {
    let ski = member(
        "Skiløype",
        &format!(
            "{}{}<app:preparering>PM</app:preparering><app:antallSkispor>2</app:antallSkispor>\
             <app:skøytetrase>true</app:skøytetrase><app:ryddebredde>6</app:ryddebredde>\
             <app:anleggsnummer>55</app:anleggsnummer><app:uukoblingsID>UU-1</app:uukoblingsID>",
            identity("s"),
            line(LINE),
        ),
    );
    let point = info_point("p").replace(
        "<app:sesong>H</app:sesong>",
        "<app:sesong>H</app:sesong><app:uukoblingsID>UU-2</app:uukoblingsID>\
         <app:anleggsnummer>56</app:anleggsnummer>",
    );

    let features = read(&collection(&[ski, point].concat())).expect("reads");

    let [Feature::Segment(ski), Feature::Point(point)] = &features[..] else {
        panic!("a track and a point");
    };
    let kept = [
        &ski.ski_tracks,
        &ski.skating_lane,
        &ski.cleared_width,
        &ski.facility_number,
        &ski.accessibility_id,
        &point.accessibility_id,
        &point.facility_number,
    ]
    .map(Option::as_deref);
    assert_eq!(kept, ["2", "true", "6", "55", "UU-1", "UU-2", "56"].map(Some));
}

#[test]
fn a_ski_tracks_fields_are_unrecognised_on_any_other_family() {
    let ski_fields = "<app:preparering>PM</app:preparering><app:antallSkispor>2</app:antallSkispor>\
                      <app:skøytetrase>true</app:skøytetrase><app:ryddebredde>6</app:ryddebredde>";

    for element in ["Fotrute", "Sykkelrute", "AnnenRute"] {
        let body = format!("{}{ski_fields}{}", identity("x"), line(LINE));
        let gml = collection(&member(element, &body));
        let limits = Limits::default();
        let mut features = Features::open(gml.as_bytes(), &limits).expect("opens");
        let read: Vec<_> = (&mut features).collect::<Result<_, _>>().expect("reads");

        assert_eq!(features.unrecognised_elements(), 4, "{element}");
        let [segment] = &segments(read)[..] else {
            panic!("one segment");
        };
        let kept = [
            &segment.grooming,
            &segment.ski_tracks,
            &segment.skating_lane,
            &segment.cleared_width,
        ];
        assert_eq!(kept, [&None, &None, &None, &None], "{element}");
    }
}

#[test]
fn a_skating_lane_that_is_neither_true_nor_false_is_an_unknown_code() {
    let ski = |id: &str, value: &str| {
        let body = format!(
            "{}<app:skøytetrase>{value}</app:skøytetrase>{}",
            identity(id),
            line(LINE)
        );
        member("Skiløype", &body)
    };
    let gml = collection(&[ski("a", "true"), ski("b", "false"), ski("c", "JA")].concat());
    let mut tally = Tally::default();

    for feature in read(&gml).expect("reads") {
        tally.add(&feature);
    }

    assert_eq!(tally.unknown_codes, BTreeMap::from([("skøytetrase", 1)]));
}

#[test]
fn a_text_that_is_kept_is_short_whatever_the_token_limit() {
    let whole = every_family();
    let long = "1".repeat(5000);
    let space = " ".repeat(5000);
    let cases = [
        ("<app:lokalId>f", format!("<app:lokalId>{long}")),
        ("urn:test:trails", long.clone()),
        (">v1<", format!(">{long}<")),
        ("Testløypa", long.clone()),
        ("<app:rutenummer>1", format!("<app:rutenummer>{long}")),
        ("Turlaget", long.clone()),
        ("<app:preparering>PM", format!("<app:preparering>{long}")),
        ("I-1", long.clone()),
        ("<app:tilrettelegging>22", format!("<app:tilrettelegging>{long}")),
        ("<gml:pos>", format!("<gml:pos>{space}")),
        ("<gml:lowerCorner>", format!("<gml:lowerCorner>{space}")),
    ];

    for (from, to) in cases {
        let gml = whole.replacen(from, &to, 1);
        assert_ne!(gml, whole, "{from} is there");

        assert_eq!(refusal(&gml), Reason::XmlTokenTooLong, "{from}");
    }

    // A line's coordinates are the one long text.
    let long_line = "262000.00 6650000.00 ".repeat(1000);
    let features = read(&collection(&foot("f", &long_line, ""))).expect("reads");
    assert_eq!(segments(features)[0].line.len(), 1000);
}

#[test]
fn what_a_run_keeps_does_not_grow_with_the_texts_of_the_file() {
    let long = "x".repeat(4000);
    let members: String = (0..1000)
        .map(|at| {
            let entry = info("fotruteInfo", &route("1", &format!("{at}{long}")));
            foot(&format!("{at}{long}"), LINE, &entry)
        })
        .collect();
    let gml = collection(&members);
    let limits = Limits::default();
    let mut tally = Tally::default();

    let before = HELD.get();
    let mut features = Features::open(gml.as_bytes(), &limits).expect("opens");
    for feature in &mut features {
        tally.add(&feature.expect("reads"));
    }
    let kept = HELD.get() - before;

    assert_eq!(tally.family(Family::Foot).groups(), 1000);
    assert!(kept < 1 << 20, "{kept} bytes are held after 8 MB of texts");
}

#[test]
fn another_prefix_for_the_same_namespace_reads_the_same() {
    let renamed = every_family()
        .replace("app:", "t:")
        .replace("xmlns:app", "xmlns:t")
        .replace("gml:", "g:")
        .replace("xmlns:gml", "xmlns:g");

    assert_eq!(read(&renamed), read(&every_family()));
}

#[test]
fn another_schema_version_or_namespace_is_refused() {
    let newer = every_family().replace("20171210", "20250101");
    let older_gml = every_family().replace(GML, "http://www.opengis.net/gml");
    let not_a_collection = "<?xml version=\"1.0\"?><kml/>";

    for gml in [newer.as_str(), older_gml.as_str(), not_a_collection] {
        assert_eq!(refusal(gml), Reason::SchemaNamespace, "{gml:.200}");
    }
}

#[test]
fn another_projection_axis_order_or_dimension_is_refused() {
    let envelope_crs = every_family().replacen("25833", "4258", 1);
    let line_crs = collection(&simple_foot("f").replace("25833", "25832"));
    let no_crs = collection(&simple_foot("f").replace(&format!(" srsName=\"{CRS}\""), ""));
    let three = collection(&simple_foot("f").replace("srsDimension=\"2\"", "srsDimension=\"3\""));
    let swapped = collection(&foot("f", "6650000 262000 6650001 262001", ""));
    let swapped_envelope = every_family().replace(
        "<gml:lowerCorner>-80000.00 6440000.00",
        "<gml:lowerCorner>6440000.00 -80000.00",
    );
    let degrees = collection(&foot("f", "10.75 59.91 10.76 59.92", ""));

    for gml in [envelope_crs, line_crs, no_crs] {
        assert_eq!(refusal(&gml), Reason::WrongCrs);
    }
    assert_eq!(refusal(&three), Reason::WrongDimension);
    for gml in [swapped, swapped_envelope, degrees] {
        assert_eq!(refusal(&gml), Reason::CoordinateOutOfExtent);
    }
}

#[test]
fn an_envelope_that_is_plausible_in_metres_but_not_in_norway_is_refused() {
    // Far north-west and far north-east of the zone: in degrees, well outside the country.
    for corner in ["-150000.00 9100000.00", "1200000.00 9100000.00"] {
        let gml = every_family().replace("1100000.00 7900000.00", corner);

        assert_eq!(refusal(&gml), Reason::CoordinateOutOfExtent, "{corner}");
    }
}

#[test]
fn a_feature_outside_the_envelope_of_its_file_is_refused() {
    let line = collection(&foot("f", "262000 6650000 1100000.01 6650000", ""));
    let south = collection(&foot("f", "262000 6439999.99 262000 6650000", ""));
    let point = collection(&info_point("p").replace("262005.00 6650005.00", "262005.00 7900000.01"));

    for gml in [line, south, point] {
        assert_eq!(refusal(&gml), Reason::CoordinateOutsideEnvelope);
    }
    let on_the_edge = collection(&foot("f", "-80000 6440000 1100000 7900000", ""));
    assert!(read(&on_the_edge).is_ok());
}

#[test]
fn a_coordinate_that_is_not_a_finite_pair_is_refused() {
    for positions in ["262000 NaN", "262000 inf", "262000 north", ""] {
        let gml = collection(&foot("f", positions, ""));

        assert_eq!(refusal(&gml), Reason::CoordinateInvalid, "{positions:?}");
    }
    let odd = collection(&foot("f", "262000 6650000 262001", ""));

    assert_eq!(refusal(&odd), Reason::WrongDimension);
}

#[test]
fn a_failure_says_which_feature_and_nothing_from_the_file() {
    let gml = collection(&[simple_foot("f"), foot("hemmelig-id", "1 2 3 4", "")].concat());

    let failure = read(&gml).expect_err("refused");

    assert_eq!(failure.feature, Some(2));
    assert_eq!(failure.to_string(), "coordinate_out_of_extent at feature 2");
}

#[test]
fn a_dtd_an_entity_or_a_reference_elsewhere_is_refused() {
    let dtd = every_family().replace("?>\n", "?>\n<!DOCTYPE c [<!ENTITY a \"aaaaaaaaaa\">]>\n");
    let entity = every_family().replace("Testløypa", "&a;");
    let in_an_attribute = every_family().replace("gml:id=\"l\"", "gml:id=\"&a;\"");
    let remote = every_family().replacen(
        "<app:senterlinje>",
        "<app:senterlinje xlink:href=\"http://example.invalid/line\">",
        1,
    );
    let latin = every_family().replace("UTF-8", "ISO-8859-1");

    assert_eq!(refusal(&dtd), Reason::XmlDoctype);
    assert_eq!(refusal(&entity), Reason::XmlEntity);
    assert_eq!(refusal(&in_an_attribute), Reason::XmlEntity);
    assert_eq!(refusal(&remote), Reason::XmlExternalReference);
    assert_eq!(refusal(&latin), Reason::XmlEncoding);
}

#[test]
fn a_damaged_or_unfinished_document_is_refused() {
    let whole = every_family();
    let cut = |at: &str| whole[..whole.find(at).expect("present")].to_owned();
    let mismatched =
        whole
            .replacen("</app:merking>", "</app:skilting>", 1)
            .replacen("</app:rutenavn>", "</app:rutenummer>", 1);
    let second_root = format!("{whole}<gml:FeatureCollection xmlns:gml=\"{GML}\"/>");
    let trailing = format!("{whole}trailing");

    // Between elements, then inside the declaration, a tag name, a quoted value and a comment.
    let inside_a_tag = format!("{}rute", cut("rute gml:id"));
    let inside_a_value = format!("{}xmlns:app=\"http:", cut("xmlns:app"));
    let inside_a_comment = format!("{}<!-- unfinished", cut("</gml:FeatureCollection>"));
    for gml in [
        cut("</gml:FeatureCollection>"),
        cut("<app:Sykkelrute"),
        cut("1.0\""),
        inside_a_tag,
        inside_a_value,
        inside_a_comment,
    ] {
        assert_eq!(refusal(&gml), Reason::XmlTruncated, "{gml:.200}");
    }
    let bang = whole.replacen("<app:merking>", "<!oops><app:merking>", 1);
    let bang = bang.replacen("<app:senterlinje>", "<!oops><app:senterlinje>", 1);
    for gml in [mismatched, second_root, trailing, bang] {
        assert_eq!(refusal(&gml), Reason::XmlMalformed);
    }

    let mut bytes = whole.into_bytes();
    let at = bytes
        .windows(4)
        .position(|window| window == "Test".as_bytes())
        .expect("a name");
    bytes[at] = 0xff;
    let failure = read_with(&bytes, &Limits::default()).expect_err("not UTF-8");
    assert_eq!(failure.reason, Reason::XmlEncoding);
}

#[test]
fn a_feature_of_an_unknown_kind_or_a_repeated_field_is_refused() {
    let unknown = collection(&member("Luftrute", &identity("x")));
    let twice = collection(&foot(
        "f",
        LINE,
        &info(
            "fotruteInfo",
            "<app:gradering>G</app:gradering><app:gradering>S</app:gradering>",
        ),
    ));
    let two_lines = collection(&member(
        "Fotrute",
        &format!("{}{}{}", identity("f"), line(LINE), line(LINE)),
    ));
    let curve = collection(&simple_foot("f").replace("LineString", "Curve"));

    // A second identity, or a second geometry after an empty one, would silently replace the first.
    let two_identities = collection(&member(
        "Fotrute",
        &format!("{}{}{}", identity("f"), identity("g"), line(LINE)),
    ));
    let point_identities =
        collection(&info_point("p").replacen("<app:posisjon>", &format!("{}<app:posisjon>", identity("q")), 1));
    let empty_line_first = collection(&member(
        "Fotrute",
        &format!("{}<app:senterlinje/>{}", identity("f"), line(LINE)),
    ));
    let empty_place_first = collection(&info_point("p").replacen("<app:posisjon>", "<app:posisjon/><app:posisjon>", 1));
    // Entries of another family would be routes lost without a word.
    let other_family = collection(&foot("f", LINE, &info("skiløypeInfo", &route("1", "A"))));
    let entry_on_a_point = collection(&info_point("p").replacen(
        "<app:posisjon>",
        &format!("{}<app:posisjon>", info("fotruteInfo", "")),
        1,
    ));

    for gml in [
        unknown,
        twice,
        two_lines,
        curve,
        two_identities,
        point_identities,
        empty_line_first,
        empty_place_first,
        other_family,
        entry_on_a_point,
    ] {
        assert_eq!(refusal(&gml), Reason::UnexpectedElement, "{gml:.900}");
    }
}

#[test]
fn an_unrecognised_element_is_read_past_and_counted() {
    let gml = collection(&member(
        "Fotrute",
        &format!(
            "{}<app:nytt><app:felt>1</app:felt></app:nytt>{}",
            identity("f"),
            line(LINE)
        ),
    ));
    let limits = Limits::default();
    let mut features = Features::open(gml.as_bytes(), &limits).expect("opens");

    assert!(matches!(features.next(), Some(Ok(Feature::Segment(_)))));
    assert!(features.next().is_none());
    assert_eq!(features.unrecognised_elements(), 1);
}

#[test]
fn each_ceiling_of_the_reader_holds() {
    let default = Limits::default();
    let two_entries = collection(&foot(
        "f",
        LINE,
        &[
            info("fotruteInfo", &route("1", "A")),
            info("fotruteInfo", &route("2", "A")),
        ]
        .concat(),
    ));
    let two_features = collection(&[simple_foot("a"), simple_foot("b")].concat());
    let twins = collection(&[simple_foot("a"), simple_foot("a")].concat());
    // A long list of character references is many small tokens that make one long text.
    let references = collection(&foot(
        "f",
        LINE,
        &info(
            "fotruteInfo",
            &format!("<app:rutenavn>{}</app:rutenavn>", "&#97;".repeat(2000)),
        ),
    ));
    let long_tag = collection(&format!("<!--{}-->", "a".repeat(2000)));
    let cases = [
        (
            &two_features,
            Limits {
                max_token_bytes: 40,
                ..default.clone()
            },
            Reason::XmlTokenTooLong,
        ),
        (
            &long_tag,
            Limits {
                max_token_bytes: 1000,
                ..default.clone()
            },
            Reason::XmlTokenTooLong,
        ),
        (
            &references,
            Limits {
                max_text_bytes: 1000,
                ..default.clone()
            },
            Reason::XmlTokenTooLong,
        ),
        (
            &two_features,
            Limits {
                max_depth: 5,
                ..default.clone()
            },
            Reason::XmlTooDeep,
        ),
        (
            &two_features,
            Limits {
                max_features: 1,
                ..default.clone()
            },
            Reason::TooManyFeatures,
        ),
        (
            &two_features,
            Limits {
                max_line_points: 2,
                ..default.clone()
            },
            Reason::TooManyPoints,
        ),
        (
            &two_features,
            Limits {
                max_total_points: 5,
                ..default.clone()
            },
            Reason::TooManyPoints,
        ),
        (
            &two_entries,
            Limits {
                max_memberships: 1,
                ..default.clone()
            },
            Reason::TooManyMemberships,
        ),
        // In all, over every segment: the entries of a rejected one (the second "a") count too.
        (
            &two_features,
            Limits {
                max_total_memberships: 1,
                ..default.clone()
            },
            Reason::TooManyMemberships,
        ),
        (
            &twins,
            Limits {
                max_total_memberships: 1,
                ..default.clone()
            },
            Reason::TooManyMemberships,
        ),
    ];
    let at_the_ceiling = Limits {
        max_total_memberships: 2,
        ..default.clone()
    };
    assert!(read_with(two_features.as_bytes(), &at_the_ceiling).is_ok());

    for (gml, limits, expected) in cases {
        let failure = read_with(gml.as_bytes(), &limits).expect_err("over the ceiling");

        assert_eq!(failure.reason, expected);
        assert!(
            read_with(gml.as_bytes(), &default).is_ok(),
            "{expected:?} is within the defaults"
        );
    }
}

#[test]
fn a_faulty_feature_is_left_out_and_the_rest_are_read() {
    let without_id = member("Fotrute", &line(LINE));
    let without_line = member("Fotrute", &identity("no-line"));
    let empty_line = member("Fotrute", &format!("{}<app:senterlinje/>", identity("empty")));
    let one_point = foot("short", "262000 6650000", "");
    let point_without_place = member("RuteInfoPunkt", &identity("nowhere"));
    let other_namespace = simple_foot("a").replace("urn:test:trails", "urn:test:other");
    let gml = collection(
        &[
            simple_foot("a"),
            simple_foot("a"),
            info_point("a"),
            other_namespace,
            without_id,
            without_line,
            empty_line,
            one_point,
            point_without_place,
        ]
        .concat(),
    );

    let rejected: Vec<_> = read(&gml)
        .expect("the publication reads")
        .iter()
        .map(|feature| match feature {
            Feature::Rejected(rejected) => Some(rejected.reason),
            _ => None,
        })
        .collect();

    assert_eq!(
        rejected,
        [
            None,
            Some(Rejection::DuplicateIdentity),
            Some(Rejection::DuplicateIdentity),
            None,
            Some(Rejection::MissingIdentity),
            Some(Rejection::MissingGeometry),
            Some(Rejection::MissingGeometry),
            Some(Rejection::DegenerateLine),
            Some(Rejection::MissingGeometry),
        ]
    );
}

#[test]
fn a_rejected_record_keeps_what_is_known_of_it() {
    let entries = [
        info("fotruteInfo", &route("1", "A")),
        info("fotruteInfo", &route("2", "A")),
    ]
    .concat();
    // The same letters, divided elsewhere between namespace and id: another identity.
    let divided = simple_foot("sa").replace("urn:test:trails", "urn:test:trail");
    let gml = collection(
        &[
            simple_foot("a"),
            foot("a", LINE, &entries),
            member("Fotrute", &format!("{}{}", line(LINE), info("fotruteInfo", ""))),
            member("RuteInfoPunkt", &identity("nowhere")),
            divided,
        ]
        .concat(),
    );

    let features = read(&gml).expect("reads");

    let rejected: Vec<_> = features
        .iter()
        .filter_map(|feature| match feature {
            Feature::Rejected(rejected) => Some((
                rejected.ordinal,
                rejected.family,
                rejected.identity.local_id.as_str(),
                rejected.entries,
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        rejected,
        [
            (2, Some(Family::Foot), "a", 2),
            (3, Some(Family::Foot), "", 1),
            (4, None, "nowhere", 0),
        ]
    );
    let mut tally = Tally::default();
    for feature in &features {
        tally.add(feature);
    }
    let foot = tally.family(Family::Foot);
    assert_eq!((foot.segments, foot.info_entries, foot.rejected_entries), (2, 5, 3));
}

#[test]
fn every_blank_field_of_an_accepted_feature_is_counted() {
    let bare = |element: &str, property: &str, id: &str| {
        member(
            element,
            &format!("{}{}{}", identity(id), line(LINE), info(property, "")),
        )
    };
    let point = member(
        "RuteInfoPunkt",
        &format!(
            "{}<app:posisjon><gml:Point srsName=\"{CRS}\" srsDimension=\"2\">\
             <gml:pos>262005 6650005</gml:pos></gml:Point></app:posisjon>",
            identity("p")
        ),
    );
    let gml = collection(
        &[
            bare("Fotrute", "fotruteInfo", "f"),
            bare("Skiløype", "skiløypeInfo", "s"),
            point,
            // Filled in, so it adds to no count.
            simple_foot("full"),
        ]
        .concat(),
    );
    let mut tally = Tally::default();
    for feature in read(&gml).expect("reads") {
        tally.add(&feature);
    }

    let blank = |fields: &str, count: u64| -> BTreeMap<&'static str, u64> {
        fields
            .split_whitespace()
            .map(|field| (&*field.to_owned().leak(), count))
            .collect()
    };
    let segment = "datafangstdato oppdateringsdato merking skilting anleggsnummer uukoblingsID ruteFølger \
                   underlagstype rutebredde trafikkbelastning belysning sesong";
    let entry = "rutenavn rutenummer vedlikeholdsansvarlig spesial*type gradering rutetype rutebetydning \
                 tilpasning";
    let ski = "preparering antallSkispor skøytetrase ryddebredde";

    let mut foot = blank(segment, 2);
    foot.insert("versjonId", 0);
    assert_eq!(tally.family(Family::Foot).blank_fields, foot);
    let mut track = blank(&format!("{segment} {ski}"), 1);
    track.insert("versjonId", 0);
    assert_eq!(tally.family(Family::Ski).blank_fields, track);
    let mut place = blank(
        "datafangstdato oppdateringsdato tilrettelegging ruteinfoID vedlikeholdsansvarlig sesong \
         anleggsnummer uukoblingsID",
        1,
    );
    place.insert("versjonId", 0);
    assert_eq!(tally.blank_point_fields, place);

    assert_eq!(tally.family(Family::Ski).blank_entry_fields, blank(entry, 1));
    let mut entries = blank(entry, 1);
    // The filled one has a name, a number and a maintainer; the rest of its fields are blank too.
    for (field, count) in &mut entries {
        if !["rutenavn", "rutenummer", "vedlikeholdsansvarlig"].contains(field) {
            *count = 2;
        }
    }
    assert_eq!(tally.family(Family::Foot).blank_entry_fields, entries);
}

// ---------------------------------------------------------------------------------------------
// The archive
// ---------------------------------------------------------------------------------------------

fn read_archive(archive: &[u8], limits: &Limits) -> Result<(u64, u64), Failure> {
    archive::read_member(Cursor::new(archive), limits, |member| {
        let mut count = 0;
        for feature in Features::open(BufReader::new(member), limits)? {
            feature?;
            count += 1;
        }
        Ok(count)
    })
}

#[test]
fn the_one_member_is_read_and_its_bytes_counted() {
    let gml = every_family();

    let read = read_archive(&publication(&gml), &Limits::default()).expect("reads");

    assert_eq!(read, (5, gml.len() as u64));
}

#[test]
fn any_other_content_of_the_archive_is_refused() {
    let gml = every_family();
    let deflated = CompressionMethod::Deflated;
    let renamed = format!("../{MEMBER}");
    let in_a_directory = format!("data/{MEMBER}");
    // Two members listed, and an end record that owns up to one (both counts, 10 and 12 bytes before its
    // end): the ZIP reader would stop after the first and never see the second.
    let mut understated = zipped(&[(MEMBER, gml.as_bytes()), ("dump.sql", b"--")], deflated);
    let end = understated.len() - 22;
    understated[end + 8] = 1;
    understated[end + 10] = 1;
    let cases = [
        understated,
        zipped(&[("dump.sql", b"DROP TABLE users;")], deflated),
        zipped(&[(MEMBER, gml.as_bytes()), ("dump.sql", b"--")], deflated),
        zipped(&[(&renamed, gml.as_bytes())], deflated),
        zipped(&[(&in_a_directory, gml.as_bytes())], deflated),
        zipped(&[], deflated),
    ];

    for archive in cases {
        let failure = read_archive(&archive, &Limits::default()).expect_err("refused");

        assert_eq!(failure.reason, Reason::ArchiveMember);
    }
}

#[test]
fn a_damaged_archive_is_refused_even_when_its_xml_still_reads() {
    // Stored, so a changed letter leaves good XML and only the checksum knows.
    let mut altered = zipped(&[(MEMBER, every_family().as_bytes())], CompressionMethod::Stored);
    let at = altered
        .windows("Skilaget".len())
        .position(|window| window == "Skilaget".as_bytes())
        .expect("stored as written");
    altered[at] = b'X';
    let whole = publication(&every_family());
    // An end record alone, declaring a member in a directory too small to hold one.
    let no_room = end_record(1, 0, 0);

    for archive in [
        altered,
        whole[..whole.len() / 2].to_vec(),
        b"not a zip".to_vec(),
        no_room,
    ] {
        let failure = read_archive(&archive, &Limits::default()).expect_err("refused");

        assert_eq!(failure.reason, Reason::ArchiveCorrupt);
    }
}

#[test]
fn what_comes_out_of_the_archive_is_bounded_whatever_its_header_says() {
    let archive = publication(&every_family());
    let limits = Limits {
        max_inflated_bytes: 500,
        ..Limits::default()
    };

    let failure = read_archive(&archive, &limits).expect_err("too large");
    assert_eq!(failure.reason, Reason::InflatedTooLarge);

    // The central directory understates the member: its uncompressed size is 24 bytes into the entry.
    let mut understated = archive;
    let entry = understated
        .windows(4)
        .position(|window| window == b"PK\x01\x02")
        .expect("a central directory");
    understated[entry + 24..entry + 28].copy_from_slice(&400_u32.to_le_bytes());

    let failure = read_archive(&understated, &limits).expect_err("longer than it says");
    assert_eq!(failure.reason, Reason::ArchiveCorrupt);
}

/// Counts what is read of an archive.
struct Watched {
    archive: Cursor<Vec<u8>>,
    read: usize,
}

impl Read for Watched {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.archive.read(buffer)?;
        self.read += count;

        Ok(count)
    }
}

impl Seek for Watched {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        self.archive.seek(to)
    }
}

/// Little-endian fields, as ZIP writes them: (value, bytes).
fn fields(fields: &[(u64, usize)]) -> Vec<u8> {
    fields
        .iter()
        .flat_map(|(value, bytes)| value.to_le_bytes()[..*bytes].to_vec())
        .collect()
}

/// A central directory of made-up entries, which is all it takes to list a file.
fn central_directory(entries: u16) -> Vec<u8> {
    (0..entries)
        .flat_map(|at| {
            let name = format!("{at:08}");
            let mut entry = b"PK\x01\x02".to_vec();
            // Versions, flags, method, time and date, CRC and sizes; the name's length; the rest.
            entry.extend(fields(&[(20, 2), (20, 2), (0, 8), (0, 8), (0, 4)]));
            entry.extend(fields(&[(name.len() as u64, 2), (0, 8), (0, 4), (0, 4)]));
            entry.extend(name.into_bytes());
            entry
        })
        .collect()
}

fn end_record(entries: u64, size: u64, offset: u64) -> Vec<u8> {
    let mut record = b"PK\x05\x06".to_vec();
    record.extend(fields(&[
        (0, 4),
        (entries, 2),
        (entries, 2),
        (size, 4),
        (offset, 4),
        (0, 2),
    ]));
    record
}

#[test]
fn a_directory_of_many_members_is_refused_before_it_is_read() {
    let entries = central_directory(2000);
    let size = entries.len() as u64;

    let mut plain = entries.clone();
    plain.extend(end_record(2000, size, 0));

    // One entry that fills its directory as declared, with a comment far too long (its length is at the
    // 32nd byte).
    let mut wide = central_directory(1);
    wide[32..34].copy_from_slice(&60_000_u16.to_le_bytes());
    wide.resize(wide.len() + 60_000, 0);
    let width = wide.len() as u64;
    wide.extend(end_record(1, width, 0));

    // ZIP64: the real numbers are in a record of their own, and the end record only points there.
    let mut zip64 = entries.clone();
    zip64.extend(b"PK\x06\x06");
    zip64.extend(fields(&[(44, 8), (45, 2), (45, 2), (0, 4), (0, 4)]));
    zip64.extend(fields(&[(2000, 8), (2000, 8), (size, 8), (0, 8)]));
    zip64.extend(b"PK\x06\x07");
    zip64.extend(fields(&[(0, 4), (size, 8), (1, 4)]));
    zip64.extend(end_record(0xFFFF, 0xFFFF_FFFF, 0xFFFF_FFFF));

    // A last record that declares one member where there is no directory, after one that lists them all:
    // a reader that goes looking finds the earlier one. What lies there is made to add up as an entry of
    // the declared size (a name of 14 bytes at its 28th), so only the missing signature says it is none.
    let mut stray = plain.clone();
    let mut filler = [0; 38];
    filler[6] = 14;
    stray.extend(filler);
    stray.extend(end_record(1, 60, size));

    let cases = [
        (plain, Reason::ArchiveMember),
        (wide, Reason::ArchiveMember),
        (zip64, Reason::ArchiveMember),
        (stray, Reason::ArchiveCorrupt),
    ];
    for (at, (archive, expected)) in cases.into_iter().enumerate() {
        let mut watched = Watched {
            archive: Cursor::new(archive),
            read: 0,
        };

        let outcome = archive::read_member(&mut watched, &Limits::default(), |_| Ok(()));

        assert_eq!(outcome.expect_err("refused").reason, expected, "case {at}");
        assert!(watched.read < 100, "case {at} read {} bytes", watched.read);
    }
}

#[test]
fn the_clock_is_read_as_the_bytes_are() {
    let limits = Limits {
        read_time: Duration::ZERO,
        ..Limits::default()
    };

    // No feature at all: only the reading itself can notice the time.
    let failure = read_archive(&publication(&collection("")), &limits).expect_err("out of time");

    assert_eq!(failure.reason, Reason::TimeLimit);
}

// ---------------------------------------------------------------------------------------------
// The feed
// ---------------------------------------------------------------------------------------------

fn entry(href: &str, crs: &str) -> String {
    format!(
        "<entry><category term=\"{crs}\" label=\"x\"/><content type=\"html\">Se &lt;a href=\"{href}\"&gt;her&lt;\\a&gt;</content>\
         <id>{href}_2026-12-20T06:47:00</id><link rel=\"alternate\" href=\"{href}\"/>\
         <published>2026-12-21T14:58:10+01:00</published><updated>2026-12-20T06:47:00</updated></entry>"
    )
}

fn atom(entries: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><feed xmlns=\"http://www.w3.org/2005/Atom\">\
         <title>Turrutebasen</title><updated>2026-12-21T13:58Z</updated>{entries}</feed>"
    )
}

fn national_entry() -> String {
    entry(ARCHIVE_URL, "EPSG:25833")
}

fn listed(feed: &str) -> Result<feed::Entry, Reason> {
    feed::national_entry(feed.as_bytes(), &Limits::default()).map_err(|failure| failure.reason)
}

#[test]
fn the_national_entry_is_picked_out_with_its_own_times() {
    let oslo = entry(&ARCHIVE_URL.replace("0000_Norge", "0301_Oslo"), "EPSG:25833");
    let other_projection = entry(&ARCHIVE_URL.replace("25833", "3035"), "EPSG:3035");
    let feed = atom(&[oslo, national_entry(), other_projection].concat());

    let entry = listed(&feed).expect("found");

    assert_eq!(entry.feed_updated.as_deref(), Some("2026-12-21T13:58Z"));
    assert_eq!(entry.updated.as_deref(), Some("2026-12-20T06:47:00"));
    assert_eq!(entry.published.as_deref(), Some("2026-12-21T14:58:10+01:00"));
}

#[test]
fn a_feed_without_exactly_that_entry_is_refused() {
    let oslo = entry(&ARCHIVE_URL.replace("0000_Norge", "0301_Oslo"), "EPSG:25833");
    let other_projection = entry(&ARCHIVE_URL.replace("25833", "3035"), "EPSG:3035");
    let cases = [
        (atom(&[oslo, other_projection].concat()), Reason::FeedEntryMissing),
        (atom(""), Reason::FeedEntryMissing),
        (
            atom(&[national_entry(), national_entry()].concat()),
            Reason::FeedEntryDuplicate,
        ),
        (atom(&entry(ARCHIVE_URL, "EPSG:4258")), Reason::WrongCrs),
        (
            atom(&entry(
                &ARCHIVE_URL.replace("nedlasting.geonorge.no", "example.invalid"),
                "EPSG:25833",
            )),
            Reason::FeedUrlRefused,
        ),
        (
            atom(&entry(&ARCHIVE_URL.replace("https:", "http:"), "EPSG:25833")),
            Reason::FeedUrlRefused,
        ),
        ("<rss/>".to_owned(), Reason::FeedInvalid),
        (atom(&national_entry()).replace("</feed>", ""), Reason::XmlTruncated),
        // A time is printed to the operator, so anything else in its place is refused.
        (
            atom(&national_entry()).replace("2026-12-21T13:58Z", "&#27;[2J"),
            Reason::FeedInvalid,
        ),
        (
            atom(&national_entry()).replace("2026-12-20T06:47:00</updated>", "soon</updated>"),
            Reason::FeedInvalid,
        ),
        // A second time would silently replace the first.
        (
            atom(&national_entry()).replace("<title>", "<updated>2026-12-01T00:00Z</updated><title>"),
            Reason::FeedInvalid,
        ),
        (
            atom(&national_entry()).replace("<published>", "<updated></updated><published>"),
            Reason::FeedInvalid,
        ),
        (
            atom(&national_entry()).replace("<published>", "<published>2026-12-01T00:00Z</published><published>"),
            Reason::FeedInvalid,
        ),
    ];

    for (feed, expected) in cases {
        assert_eq!(listed(&feed), Err(expected), "{feed:.300}");
    }
}

// ---------------------------------------------------------------------------------------------
// The download and the whole run, against a faked Kartverket
// ---------------------------------------------------------------------------------------------

fn quick() -> Limits {
    Limits {
        retry_delay: Duration::ZERO,
        ..Limits::default()
    }
}

fn served(body: impl Into<Vec<u8>>) -> client::FakeResponse {
    let body = body.into();

    client::response()
        .header("content-length", &body.len().to_string())
        .body(body)
}

async fn run_national(limits: Limits) -> (Result<app::support::route_catalogue::report::Report, Failure>, Scratch) {
    let temporary = Scratch::new();
    let outcome = inspect(Source::National, &temporary.0, limits).await;

    (outcome, temporary)
}

#[laravel::test]
async fn the_national_publication_is_fetched_read_and_reported(_app: Application) {
    let archive = publication(&every_family());
    let http = client::fake()
        .with(FEED_URL, served(atom(&national_entry())))
        .with(
            ARCHIVE_URL,
            served(archive.clone())
                .header("etag", "\"abc\"")
                .header("last-modified", "Sun, 20 Dec 2026 05:47:00 GMT"),
        )
        .prevent_stray_requests();

    let scratch = Scratch::new();
    let temporary = scratch.0.join("private");
    let report = inspect(Source::National, &temporary, quick()).await.expect("a report");

    let Origin::Feed {
        entry,
        etag,
        last_modified,
        downloaded_at,
    } = &report.provenance.origin
    else {
        panic!("it came from the feed");
    };
    assert_eq!(entry.updated.as_deref(), Some("2026-12-20T06:47:00"));
    assert_eq!(etag.as_deref(), Some("\"abc\""));
    assert_eq!(last_modified.as_deref(), Some("Sun, 20 Dec 2026 05:47:00 GMT"));
    assert!(!downloaded_at.is_empty());
    assert_eq!(report.provenance.bytes, archive.len() as u64);
    assert_eq!(report.provenance.sha256, sha256(&archive));
    assert_eq!(report.inflated_bytes, every_family().len() as u64);
    assert_eq!(report.tally.source_features, 5);
    assert_eq!(report.tally.info_points, 1);
    assert!(report.peak_memory.is_some_and(|bytes| bytes > 1 << 20));

    http.assert_sent_count(2);
    http.assert_sent(|request| {
        request.has_header("user-agent", "route-catalogue-sync")
            && request.header("cookie").is_none()
            && request.header("authorization").is_none()
    });
    assert!(
        fs::read_dir(&temporary).expect("made by the run").next().is_none(),
        "nothing is left behind"
    );
    let mode = fs::metadata(&temporary).expect("the directory").permissions().mode();
    assert_eq!(mode & 0o777, 0o700);
}

fn sha256(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};

    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Runs against a feed that is fine and an archive address that answers `archive`, expects a failure,
/// and answers its reason with how many requests were made. Nothing may be left in the directory.
async fn failed_download(archive: impl Into<client::Sequence>, limits: Limits) -> (Reason, usize) {
    let http = client::fake()
        .with(FEED_URL, served(atom(&national_entry())))
        .with(ARCHIVE_URL, archive.into())
        .prevent_stray_requests();

    let (outcome, temporary) = run_national(limits).await;

    assert!(temporary.is_empty(), "a failed run leaves nothing behind");

    (outcome.expect_err("the run fails").reason, http.sent().len() - 1)
}

#[laravel::test]
async fn a_passing_network_fault_is_tried_again(_app: Application) {
    let http = client::fake()
        .with(FEED_URL, served(atom(&national_entry())))
        .with(
            ARCHIVE_URL,
            client::sequence()
                .push(client::failed_connection())
                .push(503)
                .push(served(publication(&every_family()))),
        )
        .prevent_stray_requests();

    let (report, _temporary) = run_national(quick()).await;

    assert_eq!(report.expect("the third try works").tally.source_features, 5);
    http.assert_sent_count(4);
}

#[laravel::test]
async fn retries_are_bounded_and_a_refusal_is_not_retried(_app: Application) {
    let unreachable = client::sequence()
        .push(client::failed_connection())
        .push(client::failed_connection())
        .push(client::failed_connection());
    assert_eq!(failed_download(unreachable, quick()).await, (Reason::RequestFailed, 3));

    let busy = client::sequence().push(503).push(429).push(500);
    assert_eq!(failed_download(busy, quick()).await, (Reason::HttpStatus, 3));

    let short = || served("half").header("content-length", "400");
    let truncated = client::sequence().push(short()).push(short()).push(short());
    assert_eq!(
        failed_download(truncated, quick()).await,
        (Reason::DownloadTruncated, 3)
    );

    let missing = client::sequence().push(404);
    assert_eq!(failed_download(missing, quick()).await, (Reason::HttpStatus, 1));
}

#[laravel::test]
async fn an_oversized_or_slow_download_is_stopped(_app: Application) {
    let small = Limits {
        max_archive_bytes: 100,
        ..quick()
    };
    let body = || vec![b'a'; 200];

    // Announced, and then only by what arrives.
    let announced = client::sequence().push(served(body()));
    assert_eq!(
        failed_download(announced, small.clone()).await,
        (Reason::FileTooLarge, 1)
    );
    let silent = client::sequence().push(client::response().body(body()));
    assert_eq!(failed_download(silent, small).await, (Reason::FileTooLarge, 1));

    let slow = client::fake().with(FEED_URL, |_: &client::Request| {
        std::thread::sleep(Duration::from_millis(60));
        served(atom(""))
    });
    let limits = Limits {
        download_time: Duration::from_millis(20),
        ..quick()
    };
    let (outcome, temporary) = run_national(limits).await;
    assert_eq!(outcome.expect_err("too slow").reason, Reason::TimeLimit);
    assert!(temporary.is_empty());
    slow.assert_sent_count(1);
}

#[laravel::test]
async fn a_redirect_is_followed_only_on_the_download_host(_app: Application) {
    let moved = "https://nedlasting.geonorge.no/geonorge/moved.zip";
    let redirect = |to: &str| client::response().status(302).header("location", to);
    let http = client::fake()
        .with(FEED_URL, served(atom(&national_entry())))
        .with(ARCHIVE_URL, redirect("/geonorge/moved.zip"))
        .with(moved, served(publication(&every_family())))
        .prevent_stray_requests();

    let (report, _temporary) = run_national(quick()).await;
    assert!(report.is_ok());
    http.assert_sent(|request| request.url() == moved);
    drop(http);

    for target in [
        "https://example.invalid/geonorge/a.zip",
        "http://nedlasting.geonorge.no/geonorge/a.zip",
        "https://nedlasting.geonorge.no:8443/geonorge/a.zip",
        "https://user@nedlasting.geonorge.no/geonorge/a.zip",
        "https://nedlasting.geonorge.no/geonorge/../private",
    ] {
        let answer = client::sequence().push(redirect(target));
        assert_eq!(
            failed_download(answer, quick()).await,
            (Reason::RedirectRefused, 1),
            "{target}"
        );
    }
    let nowhere = client::sequence().push(302);
    assert_eq!(failed_download(nowhere, quick()).await, (Reason::RedirectRefused, 1));

    let circle = client::sequence().when_empty(redirect(ARCHIVE_URL));
    assert_eq!(failed_download(circle, quick()).await, (Reason::TooManyRedirects, 4));
}

#[laravel::test]
async fn a_bad_publication_fails_the_run_and_leaves_nothing(_app: Application) {
    let cases = [
        (b"not a zip".to_vec(), Reason::ArchiveCorrupt),
        (publication(&every_family().replace("25833", "4258")), Reason::WrongCrs),
        (publication(&every_family()[..600]), Reason::XmlTruncated),
    ];

    for (archive, expected) in cases {
        let answer = client::sequence().push(served(archive));
        assert_eq!(failed_download(answer, quick()).await, (expected, 1));
    }
}

#[laravel::test]
async fn a_local_archive_is_hashed_bounded_and_timed(_app: Application) {
    let scratch = Scratch::new();
    let archive = publication(&every_family());
    let path = scratch.file("national.zip", &archive);
    let not_a_zip = scratch.file("other.bin", &[b'a'; 100]);
    let http = client::fake().prevent_stray_requests();
    let run = |path: &Path, limits: Limits| inspect(Source::File(path.to_owned()), &scratch.0, limits);

    let report = run(&path, Limits::default()).await.expect("a report");
    assert!(matches!(report.provenance.origin, Origin::LocalFile));
    assert_eq!(report.provenance.sha256, sha256(&archive));

    let cases = [
        (
            path.clone(),
            Limits {
                max_archive_bytes: 10,
                ..Limits::default()
            },
            Reason::FileTooLarge,
        ),
        (
            path.clone(),
            Limits {
                read_time: Duration::ZERO,
                ..Limits::default()
            },
            Reason::TimeLimit,
        ),
        // Out of time while hashing, before the archive is looked at.
        (
            not_a_zip,
            Limits {
                read_time: Duration::ZERO,
                ..Limits::default()
            },
            Reason::TimeLimit,
        ),
        (scratch.0.join("missing.zip"), Limits::default(), Reason::Storage),
        (scratch.0.clone(), Limits::default(), Reason::Storage),
    ];
    for (path, limits, expected) in cases {
        let failure = run(&path, limits).await.expect_err("refused");

        assert_eq!(failure.reason, expected);
    }
    http.assert_nothing_sent();
}

#[laravel::test]
async fn a_named_pipe_is_refused_without_waiting_for_a_writer(_app: Application) {
    let scratch = Scratch::new();
    let pipe = scratch.0.join("pipe.zip");
    let made = std::process::Command::new("mkfifo")
        .arg(&pipe)
        .status()
        .expect("mkfifo");
    assert!(made.success());

    let run = inspect(Source::File(pipe.clone()), &scratch.0, Limits::default());
    let Ok(outcome) = tokio::time::timeout(Duration::from_secs(5), run).await else {
        // Frees the thread that waits in `open`, so that the test can end.
        let _ = fs::OpenOptions::new().write(true).open(&pipe);
        panic!("the run waits for someone to write to the pipe");
    };

    assert_eq!(outcome.expect_err("refused").reason, Reason::Storage);
}

// ---------------------------------------------------------------------------------------------
// The report and the command
// ---------------------------------------------------------------------------------------------

/// `routes:sync`'s end with a sample of the file it reads, which the real sample cannot be: `--off` adds to
/// the expected routes.
#[derive(clap::Parser)]
#[command(name = "test:conclude")]
struct Conclude {
    #[arg(long)]
    file: PathBuf,
    #[arg(long)]
    off: u64,
}

#[laravel::console::command]
impl Conclude {
    async fn handle(self, console: &mut Console) -> laravel::Result<u8> {
        let temporary = self.file.parent().expect("a directory").to_owned();
        let report = inspect(Source::File(self.file), &temporary, Limits::default()).await?;
        let mut families = Family::ALL.map(|family| report.tally.family(family).counts());
        families[0].groups += self.off;
        let sample = Sample {
            sha256: report.provenance.sha256.clone().leak(),
            inflated_bytes: report.inflated_bytes,
            info_points: report.tally.info_points,
            families,
        };

        Ok(report.conclude(&sample, console))
    }
}

fn app_that_concludes() -> Application {
    app::testing::configure()
        .with_commands(|commands, _| {
            commands.add::<Conclude>();
        })
        .create()
}

#[laravel::test(app = app_that_concludes)]
async fn other_numbers_from_the_samples_own_file_fail_the_command(app: Application) {
    let scratch = Scratch::new();
    let path = scratch.file("national.zip", &publication(&every_family()));
    let path = path.to_str().expect("a UTF-8 path");

    app.command_args(["test:conclude", "--file", path, "--off", "0"])
        .await
        .assert_successful()
        .assert_output_contains("source features       5");
    app.command_args(["test:conclude", "--file", path, "--off", "1"])
        .await
        .assert_exit_code(1)
        .assert_output_contains("source features       5")
        .assert_error_output_contains("routes:sync failed: reconciliation_differs");
}

#[laravel::test]
async fn the_extent_is_printed_to_whole_kilometres_outward(app: Application) {
    let scratch = Scratch::new();
    let gml = collection(&foot("f", "-75000.25 6450000.50 -74999.00 6450001.75", ""));
    let path = scratch.file("national.zip", &publication(&gml));
    let path = path.to_str().expect("a UTF-8 path");

    app.command_args(["routes:sync", "--dry-run", "--file", path])
        .await
        .assert_successful()
        .assert_output_contains("extent, rounded outward to whole kilometres")
        .assert_output_contains("EPSG:25833  -76000 6450000 to -74000 6451000")
        .assert_output_missing("75000.25")
        .assert_output_missing("74999")
        .assert_output_missing("6450001");
}

/// Repeats, conflicts, blanks, case and two maintainers with one number.
fn memberships() -> String {
    let entry = |number: &str, maintainer: &str, extra: &str| {
        info("fotruteInfo", &format!("{}{extra}", route(number, maintainer)))
    };
    let first = [
        entry("7", "Turlaget", "<app:gradering>G</app:gradering>"),
        // The same route again, with another grade and padding: one edge, two entries.
        entry(" 7 ", "Turlaget ", "<app:gradering>R</app:gradering>"),
        entry("7", "Kommunen", ""),
        entry("", "Turlaget", ""),
        entry("", "Turlaget", ""),
    ]
    .concat();
    let second = [
        entry("7", "Turlaget", ""),
        entry("7", "turlaget", "<app:gradering>X</app:gradering>"),
    ]
    .concat();

    collection(
        &[
            foot("one", LINE, &first),
            foot("two", LINE, &second),
            simple_foot("three"),
        ]
        .concat(),
    )
}

#[laravel::test]
async fn the_report_counts_occurrences_routes_and_memberships(_app: Application) {
    let scratch = Scratch::new();
    let path = scratch.file("national.zip", &publication(&memberships()));

    let report = inspect(Source::File(path), &scratch.0, Limits::default())
        .await
        .expect("a report");

    let foot = report.tally.family(Family::Foot);
    assert_eq!(
        foot.counts(),
        Counts {
            segments: 3,
            info_entries: 8,
            segments_with_several_entries: 2,
            repeated_entries: 1,
            groups: 4,
        }
    );
    assert_eq!(foot.memberships, 5);
    assert_eq!(foot.incomplete_entries, 2);
    assert_eq!(foot.blank_entry_fields["rutenummer"], 2);
    assert_eq!(foot.blank_entry_fields["gradering"], 5);
    assert_eq!(foot.line_points, 9);
    assert_eq!(report.tally.unknown_codes.get("gradering"), Some(&1));

    let mut sample = Sample {
        sha256: Box::leak(report.provenance.sha256.clone().into_boxed_str()),
        inflated_bytes: report.inflated_bytes,
        info_points: 0,
        families: [foot.counts(), Counts::default(), Counts::default(), Counts::default()],
    };
    assert_eq!(report.reconciliation(&sample), Reconciliation::Matches);
    sample.families[0].groups += 1;
    assert_eq!(report.reconciliation(&sample), Reconciliation::Differs);
    sample.sha256 = "another";
    assert_eq!(report.reconciliation(&sample), Reconciliation::OtherPublication);
}

#[laravel::test]
async fn the_command_reports_a_local_file_without_its_labels(app: Application) {
    let scratch = Scratch::new();
    // Two records with one identity: the second is rejected with its entry, and neither is named.
    let twins = [simple_foot("SECRET-ID"), simple_foot("SECRET-ID")].concat();
    let gml = memberships()
        .replace("</gml:FeatureCollection>", &format!("{twins}</gml:FeatureCollection>"))
        .replace("Testløypa", "SECRET-NAME")
        .replace("Kommunen", "SECRET-OWNER");
    let path = scratch.file("national.zip", &publication(&gml));
    let path = path.to_str().expect("a UTF-8 path");

    app.command_args(["routes:sync", "--dry-run", "--file", path])
        .await
        .assert_successful()
        .assert_output_contains("nothing was published")
        .assert_output_contains("source features       5")
        .assert_output_contains("duplicate_identity")
        .assert_output_contains("entries on rejected segments (counted in entries above)\n  foot")
        .assert_output_contains("blank fields of accepted features")
        .assert_output_contains("blank fields of their entries")
        .assert_output_contains("not comparable: another publication than the sample")
        .assert_output_contains("peak memory")
        .assert_output_missing("SECRET")
        .assert_output_missing("urn:test");
}

#[laravel::test]
async fn the_command_fails_with_a_reason_code(app: Application) {
    let scratch = Scratch::new();
    let gml = every_family().replace("25833", "4258");
    let path = scratch.file("national.zip", &publication(&gml));
    let path = path.to_str().expect("a UTF-8 path");

    app.command_args(["routes:sync", "--dry-run", "--file", path])
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("routes:sync failed: wrong_crs");
}

#[laravel::test]
async fn the_command_takes_no_address(app: Application) {
    let http = client::fake().prevent_stray_requests();

    // The source is Kartverket's or a file that is here; what a flagless run does is in tests/route_releases.rs.
    for command in [
        "routes:sync --url https://example.invalid/a.zip",
        "routes:sync --dry-run --url https://example.invalid/a.zip",
        "routes:sync --dry-run --reference somewhere",
    ] {
        app.command(command).await.assert_failed();
    }
    http.assert_nothing_sent();
}

#[laravel::test]
async fn coordinates_go_back_to_longitude_and_latitude_as_postgis_does(_app: Application) -> laravel::Result<()> {
    // The central meridian, a west-coast negative easting, Oslo, the far north-east and Svalbard.
    for [easting, northing] in [
        [500_000.0, 7_000_000.0],
        [-75_852.04, 6_450_708.52],
        [262_000.0, 6_650_000.0],
        [1_102_954.28, 7_935_596.44],
        [515_000.0, 8_700_000.0],
    ] {
        let row = db::query!(
            "SELECT ST_X(p), ST_Y(p) FROM ST_Transform(ST_SetSRID(ST_MakePoint({easting}::float8, {northing}::float8), 25833), 4326) p"
        )
        .select_one()
        .await?
        .expect("a row");

        let [longitude, latitude] = projection::to_longitude_latitude([easting, northing]);

        assert!(
            (longitude - row.try_get::<f64>(0)?).abs() < 1e-7,
            "{easting} {northing}"
        );
        assert!((latitude - row.try_get::<f64>(1)?).abs() < 1e-7, "{easting} {northing}");
    }

    Ok(())
}
