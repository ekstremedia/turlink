//! Made-up trails as the source publishes them, for the suites that stage and publish catalogues
//! (among them `route_catalogue`, `route_releases` and `favourites`): a route is one trail on its own ground. A suite
//! that needs a shape gives a trail its own course, and several trails of one number make one route.

use std::io::{Cursor, Write};

use app::support::route_catalogue::archive::MEMBER;
use app::support::route_catalogue::projection::to_longitude_latitude;
use app::support::route_catalogue::review::{
    Access, DirectedSegment, Direction, Document, Evidence, Finish, Spot, StartEvidence, day,
};
use laravel::str::Uuid;
use laravel::time::ToSpan;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const CRS: &str = "urn:ogc:def:crs:EPSG::25833";
pub const NAMESPACE: &str = "urn:test:trails";

/// One segment: a route of its own, on its own ground, unless others share its number.
#[derive(Clone)]
pub struct Trail {
    /// The element and its entry's, as the source names the family's.
    pub family: [&'static str; 2],
    pub id: String,
    pub number: String,
    pub name: &'static str,
    pub east: u32,
    pub north: u32,
    /// A line of one point, which the reader rejects.
    pub broken: bool,
    /// Its places in the source's metres, when it is not the short straight from `east` and `north`.
    pub course: Vec<[u32; 2]>,
    /// The numbers of further routes this segment is on, each with its own entry.
    pub also: &'static [&'static str],
    /// What else the segment says of itself, as the source's elements: how it is marked and what it follows.
    pub says: &'static str,
    /// The grade each of its entries gives, `""` for none.
    pub grade: &'static str,
}

pub const FOOT: [&str; 2] = ["Fotrute", "fotruteInfo"];
pub const SKI: [&str; 2] = ["Skiløype", "skiløypeInfo"];
pub const CYCLE: [&str; 2] = ["Sykkelrute", "sykkelruteInfo"];
pub const OTHER: [&str; 2] = ["AnnenRute", "annenRuteInfo"];

/// The route with number `at` on the ground of the same number.
pub fn on(family: [&'static str; 2], at: u32) -> Trail {
    Trail {
        family,
        id: format!("s{at}"),
        number: at.to_string(),
        name: "Testløypa",
        east: 262_000 + at * 100,
        north: 6_650_000,
        broken: false,
        course: Vec::new(),
        also: &[],
        says: "",
        grade: "",
    }
}

impl Trail {
    fn positions(&self) -> String {
        let (east, north) = (self.east, self.north);
        if self.broken {
            return format!("{east} {north}");
        }
        if !self.course.is_empty() {
            let places: Vec<String> = self
                .course
                .iter()
                .map(|[east, north]| format!("{east} {north}"))
                .collect();

            return places.join(" ");
        }

        format!(
            "{east} {north} {} {} {} {}",
            east + 25,
            north + 10,
            east + 50,
            north + 20
        )
    }

    fn xml(&self) -> String {
        let [element, info] = self.family;
        let object = format!("{}{}", info[..1].to_uppercase(), &info[1..]);

        let grade = match self.grade {
            "" => String::new(),
            grade => format!("<app:gradering>{grade}</app:gradering>"),
        };
        let entries: String = std::iter::once(self.number.as_str())
            .chain(self.also.iter().copied())
            .map(|number| {
                format!(
                    "<app:{info}><app:{object}><app:rutenavn>{}</app:rutenavn><app:rutenummer>{number}</app:rutenummer>\
                     <app:vedlikeholdsansvarlig>Testlaget</app:vedlikeholdsansvarlig>{grade}</app:{object}></app:{info}>",
                    self.name,
                )
            })
            .collect();

        format!(
            "<gml:featureMember><app:{element} gml:id=\"f\">\
             <app:identifikasjon><app:Identifikasjon><app:lokalId>{}</app:lokalId>\
             <app:navnerom>{NAMESPACE}</app:navnerom><app:versjonId>v1</app:versjonId>\
             </app:Identifikasjon></app:identifikasjon>\
             <app:senterlinje><gml:LineString gml:id=\"l\" srsName=\"{CRS}\" srsDimension=\"2\">\
             <gml:posList>{}</gml:posList></gml:LineString></app:senterlinje>\
             {}{entries}\
             </app:{element}></gml:featureMember>\n",
            self.id,
            self.positions(),
            self.says,
        )
    }
}

/// The publication of these trails, as the source delivers one.
pub fn zipped(trails: &[Trail]) -> Vec<u8> {
    let members: String = trails.iter().map(Trail::xml).collect();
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
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        // The same trails give the same bytes, whenever they are zipped.
        .last_modified_time(zip::DateTime::default());
    writer.start_file(MEMBER, options).expect("a member starts");
    writer.write_all(gml.as_bytes()).expect("a member is written");

    writer.finish().expect("the archive closes").into_inner()
}

/// A review of the trail as the route `route`, walked from its first end to its other: a new outing, or the next
/// version of one.
pub fn walk(trail: &Trail, route: Uuid, outing: Option<Uuid>, corrects: Option<i32>) -> Document {
    let spot = |east: u32, north: u32| {
        let [longitude, latitude] = to_longitude_latitude([f64::from(east), f64::from(north)]);

        Spot { longitude, latitude }
    };
    let today = day(laravel::now().timestamp());
    let evidence = "log 1".to_owned();

    Document {
        format: 1,
        outing,
        corrects,
        route,
        activity: app::support::route_catalogue::describe::Activity::Walking,
        segments: vec![DirectedSegment {
            namespace: NAMESPACE.to_owned(),
            local_id: trail.id.clone(),
            direction: Direction::Forward,
        }],
        finish: Finish::OneWay,
        start: spot(trail.east, trail.north),
        end: Some(spot(trail.east + 50, trail.north + 20)),
        repeats_ground: false,
        start_evidence: Evidence {
            code: StartEvidence::Visited,
            reference: evidence.clone(),
        },
        access: Evidence {
            code: Access::Parking,
            reference: evidence,
        },
        restrictions: Default::default(),
        accepted_remarks: Default::default(),
        reviewer: "register 7".to_owned(),
        reviewed_on: today,
        recheck_on: today.checked_add(180.days()).expect("a day"),
        operator_note: None,
    }
}
