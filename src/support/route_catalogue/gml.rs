//! The publication itself: a `gml:FeatureCollection` of trail segments (`Fotrute`, `Skiløype`,
//! `Sykkelrute`, `AnnenRute`) and `RuteInfoPunkt` points, product specification 2017-12-10, in EPSG:25833.
//! [`Features`] streams them one at a time.
//!
//! A segment names the routes it is part of in repeated `…Info` entries. Every one is kept as published,
//! values untrimmed: two entries of the same route may differ in name or grade, and that is evidence a
//! later step needs.
//!
//! Every field of the schema is kept except five, which are read past and never kept: `kvalitet` (how the
//! position was measured), `kopidata` (where the publisher copied from) and the free prose of `opphav`,
//! `informasjon` and `ruteinformasjon`.
//!
//! What breaks the contract (another schema, projection or axis order, an unknown kind of feature, a field
//! or an identity given twice, an `…Info` of another family, a coordinate outside the file's own envelope,
//! a ceiling) ends the stream with a [`Failure`]. What is wrong with one feature alone is a [`Rejected`],
//! and the stream goes on.

use std::borrow::Cow;
use std::collections::HashSet;
use std::io::BufRead;

use super::projection::{is_in_norway, is_plausible, to_longitude_latitude};
use super::xml::{Document, Element, Namespace};
use super::{Failure, Limits, Reason, fingerprint, key};

const CRS: &str = "urn:ogc:def:crs:EPSG::25833";

/// The four families of segments.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum Family {
    #[default]
    Foot,
    Ski,
    Cycle,
    /// `AnnenRute`: paddling, riding, snowshoeing and the rest.
    Other,
}

impl Family {
    pub const ALL: [Self; 4] = [Self::Foot, Self::Ski, Self::Cycle, Self::Other];

    pub fn name(self) -> &'static str {
        match self {
            Self::Foot => "foot",
            Self::Ski => "ski",
            Self::Cycle => "cycle",
            Self::Other => "other",
        }
    }

    fn element(self) -> &'static str {
        match self {
            Self::Foot => "Fotrute",
            Self::Ski => "Skiløype",
            Self::Cycle => "Sykkelrute",
            Self::Other => "AnnenRute",
        }
    }

    /// The property that repeats, and the object inside it.
    fn info(self) -> (&'static str, &'static str) {
        match self {
            Self::Foot => ("fotruteInfo", "FotruteInfo"),
            Self::Ski => ("skiløypeInfo", "SkiløypeInfo"),
            Self::Cycle => ("sykkelruteInfo", "SykkelruteInfo"),
            Self::Other => ("annenRuteInfo", "AnnenRuteInfo"),
        }
    }

    pub(super) fn special_type(self) -> &'static str {
        match self {
            Self::Foot => "spesialFotrutetype",
            Self::Ski => "spesialSkiløypetype",
            Self::Cycle => "spesialSykkelrutetype",
            Self::Other => "spesialAnnenrutetype",
        }
    }

    /// The code list of `special_type` in the schema.
    pub(super) fn special_types(self) -> &'static [&'static str] {
        match self {
            Self::Foot => &["HF", "KY", "KT", "NT", "TR", "AN"],
            Self::Ski => &["SH", "BV", "HL", "KO", "RL", "AN"],
            Self::Cycle | Self::Other => &["1", "2", "3", "4", "9"],
        }
    }
}

/// What a feature is called at its source. `namespace` and `local_id` together are its identity; `version`
/// changes when the feature does.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Identity {
    pub namespace: String,
    pub local_id: String,
    pub version: Option<String>,
}

/// One `…Info` entry of a segment: a route it is part of.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Membership {
    pub name: Option<String>,
    pub number: Option<String>,
    pub maintainer: Option<String>,
    pub special_type: Option<String>,
    pub grade: Option<String>,
    pub route_type: Option<String>,
    pub significance: Option<String>,
    pub adaptation: Option<String>,
}

impl Membership {
    /// The maintainer and the route number, trimmed, case kept: with the source and the family they name a
    /// route (a number is only unique for its maintainer). `None` when either is blank, and blanks are
    /// never merged into a route.
    pub fn group_key(&self) -> Option<(&str, &str)> {
        let maintainer = self.maintainer.as_deref()?.trim();
        let number = self.number.as_deref()?.trim();

        (!maintainer.is_empty() && !number.is_empty()).then_some((maintainer, number))
    }

    /// What this entry says of which route it is, by the rules of [`super::key`]. `None` as [`Membership::group_key`].
    /// The segment's other entries have a say too: one without a name can be of a named route ([`super::collect`]).
    pub fn route_key(&self) -> Option<RouteKey<'_>> {
        let (maintainer, number) = self.group_key()?;

        Some(RouteKey {
            keeper: key::keeper(maintainer, number),
            number,
            name: self.name.as_deref().and_then(key::name).map(key::compared_name),
        })
    }
}

/// Under whom, by which number and by which name, if it has one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteKey<'a> {
    pub keeper: Cow<'a, str>,
    pub number: &'a str,
    /// As names are compared ([`key::compared_name`]).
    pub name: Option<String>,
}

/// One stretch of marked trail, with its line as published: `[easting, northing]` in EPSG:25833.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Segment {
    pub family: Family,
    pub identity: Identity,
    pub captured: Option<String>,
    pub updated: Option<String>,
    /// `merking`, then the other code and flag fields as published.
    pub marking: Option<String>,
    pub signposted: Option<String>,
    pub follows: Option<String>,
    pub surface: Option<String>,
    pub width: Option<String>,
    pub traffic: Option<String>,
    pub lit: Option<String>,
    pub season: Option<String>,
    /// `anleggsnummer`, the facility's number in the register of sports facilities.
    pub facility_number: Option<String>,
    /// `uukoblingsID`, the link to the accessibility (universal design) survey.
    pub accessibility_id: Option<String>,
    /// Ski only: `preparering`, `antallSkispor`, `skøytetrase` and `ryddebredde`.
    pub grooming: Option<String>,
    pub ski_tracks: Option<String>,
    pub skating_lane: Option<String>,
    pub cleared_width: Option<String>,
    pub line: Vec<[f64; 2]>,
    pub memberships: Vec<Membership>,
}

/// A `RuteInfoPunkt`. Its place near a line says nothing about access to it or membership of a route.
#[derive(Debug, Clone, PartialEq)]
pub struct InfoPoint {
    pub identity: Identity,
    pub captured: Option<String>,
    pub updated: Option<String>,
    pub position: [f64; 2],
    pub facility: Option<String>,
    pub route_info: Option<String>,
    pub season: Option<String>,
    pub maintainer: Option<String>,
    pub facility_number: Option<String>,
    pub accessibility_id: Option<String>,
}

/// Why one feature is left out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Rejection {
    MissingIdentity,
    DuplicateIdentity,
    MissingGeometry,
    /// A line of fewer than two points.
    DegenerateLine,
}

impl Rejection {
    pub fn code(self) -> &'static str {
        match self {
            Self::MissingIdentity => "missing_identity",
            Self::DuplicateIdentity => "duplicate_identity",
            Self::MissingGeometry => "missing_geometry",
            Self::DegenerateLine => "degenerate_line",
        }
    }
}

/// A feature that is left out, with what is known of it. None of this is printed: the report counts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rejected {
    pub reason: Rejection,
    /// Its place in the file, from 1.
    pub ordinal: u64,
    /// `None` for a `RuteInfoPunkt`.
    pub family: Option<Family>,
    /// As far as the file gives one.
    pub identity: Identity,
    /// The `…Info` entries a rejected segment held.
    pub entries: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Feature {
    Segment(Box<Segment>),
    Point(Box<InfoPoint>),
    Rejected(Box<Rejected>),
}

/// The features of one publication, in file order. After an `Err` it is exhausted.
pub struct Features<R> {
    document: Document<R>,
    limits: Limits,
    /// The south-west and north-east corners the file declares. Every coordinate lies inside.
    envelope: [[f64; 2]; 2],
    /// The identities taken, as [`fingerprint`]s.
    seen: HashSet<[u8; 16]>,
    ordinal: u64,
    points: u64,
    entries: u64,
    unrecognised: u64,
    done: bool,
}

impl<R: BufRead> Features<R> {
    /// Reads up to the first feature: the collection and its envelope, which states the projection.
    pub fn open(source: R, limits: &Limits) -> Result<Self, Failure> {
        let mut document = Document::new(source, limits);

        if !document.root()?.is(Namespace::Gml, "FeatureCollection") {
            return Err(Reason::SchemaNamespace.into());
        }
        let mut features = Self {
            document,
            limits: limits.clone(),
            envelope: [[0.0; 2]; 2],
            seen: HashSet::new(),
            ordinal: 0,
            points: 0,
            entries: 0,
            unrecognised: 0,
            done: false,
        };
        features.read_envelope()?;

        Ok(features)
    }

    /// Child elements of features that the specification does not have, read past.
    pub fn unrecognised_elements(&self) -> u64 {
        self.unrecognised
    }

    /// The first thing in the collection. Both corners are checked before and after the way back to
    /// longitude and latitude, so a file in another projection or axis order stops here.
    fn read_envelope(&mut self) -> Result<(), Failure> {
        self.expect(Namespace::Gml, "boundedBy")?;
        let envelope = self.expect(Namespace::Gml, "Envelope")?;
        check_crs(&envelope)?;

        for (corner, name) in ["lowerCorner", "upperCorner"].into_iter().enumerate() {
            self.expect(Namespace::Gml, name)?;
            let text = self.document.text()?;
            let [position] = positions(&text, 1)?[..] else {
                return Err(Reason::CoordinateInvalid.into());
            };
            if !is_in_norway(to_longitude_latitude(position)) {
                return Err(Reason::CoordinateOutOfExtent.into());
            }
            self.envelope[corner] = position;
        }
        self.close()?;
        self.close()
    }

    fn next_feature(&mut self) -> Result<Option<Feature>, Failure> {
        let Some(member) = self.document.child()? else {
            self.document.finish()?;

            return Ok(None);
        };
        if !member.is(Namespace::Gml, "featureMember") {
            return Err(Reason::UnexpectedElement.into());
        }

        self.ordinal += 1;
        if self.ordinal > self.limits.max_features {
            return Err(Reason::TooManyFeatures.into());
        }

        let element = self.document.child()?.ok_or(Reason::UnexpectedElement)?;
        if element.namespace != Namespace::App {
            return Err(Reason::SchemaNamespace.into());
        }

        let feature = match Family::ALL.into_iter().find(|family| family.element() == element.name) {
            Some(family) => self.segment(family)?,
            None if element.name == "RuteInfoPunkt" => self.info_point()?,
            None => return Err(Reason::UnexpectedElement.into()),
        };
        self.close()?;

        Ok(Some(feature))
    }

    fn segment(&mut self, family: Family) -> Result<Feature, Failure> {
        let (property, object) = family.info();
        let mut identity = None;
        let mut segment = Segment {
            family,
            ..Segment::default()
        };
        let mut line = None;

        while let Some(element) = self.document.child()? {
            let field = match (element.namespace, element.name.as_str()) {
                (Namespace::App, "identifikasjon") => {
                    self.identity(&mut identity)?;
                    continue;
                }
                (Namespace::App, "senterlinje") => {
                    let found = self.geometry("LineString", "posList", self.limits.max_line_points)?;
                    once(&mut line, found)?;
                    continue;
                }
                (Namespace::App, name) if name == property => {
                    self.entries += 1;
                    if segment.memberships.len() == self.limits.max_memberships
                        || self.entries > self.limits.max_total_memberships
                    {
                        return Err(Reason::TooManyMemberships.into());
                    }
                    let membership = self.membership(family, object)?;
                    segment.memberships.push(membership);
                    continue;
                }
                (Namespace::App, "datafangstdato") => &mut segment.captured,
                (Namespace::App, "oppdateringsdato") => &mut segment.updated,
                (Namespace::App, "merking") => &mut segment.marking,
                (Namespace::App, "skilting") => &mut segment.signposted,
                (Namespace::App, "ruteFølger") => &mut segment.follows,
                (Namespace::App, "underlagstype") => &mut segment.surface,
                (Namespace::App, "rutebredde") => &mut segment.width,
                (Namespace::App, "trafikkbelastning") => &mut segment.traffic,
                (Namespace::App, "belysning") => &mut segment.lit,
                (Namespace::App, "sesong") => &mut segment.season,
                (Namespace::App, "anleggsnummer") => &mut segment.facility_number,
                (Namespace::App, "uukoblingsID") => &mut segment.accessibility_id,
                // A ski track's own: the schema gives them to no other family, where they are unrecognised.
                (Namespace::App, "preparering") if family == Family::Ski => &mut segment.grooming,
                (Namespace::App, "antallSkispor") if family == Family::Ski => &mut segment.ski_tracks,
                (Namespace::App, "skøytetrase") if family == Family::Ski => &mut segment.skating_lane,
                (Namespace::App, "ryddebredde") if family == Family::Ski => &mut segment.cleared_width,
                _ => {
                    self.pass(&element)?;
                    continue;
                }
            };
            fill(field, self.document.text()?)?;
        }

        let line: Vec<[f64; 2]> = line.flatten().unwrap_or_default();
        self.points += line.len() as u64;
        if self.points > self.limits.max_total_points {
            return Err(Reason::TooManyPoints.into());
        }

        let identity = identity.unwrap_or_default();
        let rejection = self.identify(&identity).or(match line.len() {
            0 => Some(Rejection::MissingGeometry),
            1 => Some(Rejection::DegenerateLine),
            _ => None,
        });
        if let Some(reason) = rejection {
            let entries = segment.memberships.len() as u64;

            return Ok(self.rejected(reason, Some(family), identity, entries));
        }
        segment.identity = identity;
        segment.line = line;

        Ok(Feature::Segment(Box::new(segment)))
    }

    fn info_point(&mut self) -> Result<Feature, Failure> {
        let mut identity = None;
        let mut position = None;
        let [
            mut captured,
            mut updated,
            mut facility,
            mut route_info,
            mut season,
            mut maintainer,
            mut facility_number,
            mut accessibility_id,
        ] = [const { None }; 8];

        while let Some(element) = self.document.child()? {
            let field = match (element.namespace, element.name.as_str()) {
                (Namespace::App, "identifikasjon") => {
                    self.identity(&mut identity)?;
                    continue;
                }
                (Namespace::App, "posisjon") => {
                    let found = self.geometry("Point", "pos", 1)?;
                    once(&mut position, found.map(|positions| positions[0]))?;
                    continue;
                }
                (Namespace::App, "datafangstdato") => &mut captured,
                (Namespace::App, "oppdateringsdato") => &mut updated,
                (Namespace::App, "tilrettelegging") => &mut facility,
                (Namespace::App, "ruteinfoID") => &mut route_info,
                (Namespace::App, "sesong") => &mut season,
                (Namespace::App, "vedlikeholdsansvarlig") => &mut maintainer,
                (Namespace::App, "anleggsnummer") => &mut facility_number,
                (Namespace::App, "uukoblingsID") => &mut accessibility_id,
                _ => {
                    self.pass(&element)?;
                    continue;
                }
            };
            fill(field, self.document.text()?)?;
        }

        let identity = identity.unwrap_or_default();
        if let Some(reason) = self.identify(&identity) {
            return Ok(self.rejected(reason, None, identity, 0));
        }
        let Some(position) = position.flatten() else {
            return Ok(self.rejected(Rejection::MissingGeometry, None, identity, 0));
        };

        Ok(Feature::Point(Box::new(InfoPoint {
            identity,
            captured,
            updated,
            position,
            facility,
            route_info,
            season,
            maintainer,
            facility_number,
            accessibility_id,
        })))
    }

    /// A child of a feature that has no field here: one of the omitted ones, or one the specification does
    /// not have, which is counted. The entries of another family are neither: they would be lost.
    fn pass(&mut self, element: &Element) -> Result<(), Failure> {
        let omitted = element.namespace == Namespace::App
            && matches!(
                element.name.as_str(),
                "kvalitet" | "opphav" | "kopidata" | "informasjon"
            );

        if element.namespace == Namespace::App && Family::ALL.iter().any(|family| family.info().0 == element.name) {
            return Err(Reason::UnexpectedElement.into());
        }
        if !omitted {
            self.unrecognised += 1;
        }

        self.document.skip()
    }

    fn rejected(&self, reason: Rejection, family: Option<Family>, identity: Identity, entries: u64) -> Feature {
        Feature::Rejected(Box::new(Rejected {
            reason,
            ordinal: self.ordinal,
            family,
            identity,
            entries,
        }))
    }

    /// Reads an `identifikasjon` into `found`, which a feature has at most once.
    fn identity(&mut self, found: &mut Option<Identity>) -> Result<(), Failure> {
        let mut identity = Identity::default();
        let [mut namespace, mut local_id] = [const { None }; 2];

        self.expect(Namespace::App, "Identifikasjon")?;
        while let Some(element) = self.document.child()? {
            let field = match (element.namespace, element.name.as_str()) {
                (Namespace::App, "lokalId") => &mut local_id,
                (Namespace::App, "navnerom") => &mut namespace,
                (Namespace::App, "versjonId") => &mut identity.version,
                _ => {
                    self.unrecognised += 1;
                    self.document.skip()?;
                    continue;
                }
            };
            fill(field, self.document.text()?)?;
        }
        self.close()?;

        identity.namespace = namespace.unwrap_or_default();
        identity.local_id = local_id.unwrap_or_default();

        once(found, identity)
    }

    fn membership(&mut self, family: Family, object: &str) -> Result<Membership, Failure> {
        let mut membership = Membership::default();

        self.expect(Namespace::App, object)?;
        while let Some(element) = self.document.child()? {
            let field = match (element.namespace, element.name.as_str()) {
                (Namespace::App, "rutenavn") => &mut membership.name,
                (Namespace::App, "rutenummer") => &mut membership.number,
                (Namespace::App, "vedlikeholdsansvarlig") => &mut membership.maintainer,
                (Namespace::App, name) if name == family.special_type() => &mut membership.special_type,
                (Namespace::App, "gradering") => &mut membership.grade,
                (Namespace::App, "rutetype") => &mut membership.route_type,
                (Namespace::App, "rutebetydning") => &mut membership.significance,
                (Namespace::App, "tilpasning") => &mut membership.adaptation,
                (Namespace::App, "ruteinformasjon") => {
                    self.document.skip()?;
                    continue;
                }
                _ => {
                    self.unrecognised += 1;
                    self.document.skip()?;
                    continue;
                }
            };
            fill(field, self.document.text()?)?;
        }
        self.close()?;

        Ok(membership)
    }

    /// A geometry property: `None` when it is empty, else the coordinates of its one `shape`, all inside the
    /// envelope.
    fn geometry(
        &mut self,
        shape: &str,
        coordinates: &str,
        max_positions: usize,
    ) -> Result<Option<Vec<[f64; 2]>>, Failure> {
        let Some(element) = self.document.child()? else {
            return Ok(None);
        };
        if !element.is(Namespace::Gml, shape) {
            return Err(Reason::UnexpectedElement.into());
        }
        check_crs(&element)?;

        self.expect(Namespace::Gml, coordinates)?;
        // Only a line's list of positions is long.
        let text = match max_positions {
            1 => self.document.text()?,
            _ => self.document.coordinates()?,
        };
        let positions = positions(&text, max_positions)?;
        self.close()?;
        self.close()?;

        let [low, high] = self.envelope;
        let inside = |position: &[f64; 2]| (0..2).all(|axis| (low[axis]..=high[axis]).contains(&position[axis]));
        if !positions.iter().all(inside) {
            return Err(Reason::CoordinateOutsideEnvelope.into());
        }

        Ok(Some(positions))
    }

    /// Records the identity, unless it is incomplete or already taken.
    fn identify(&mut self, identity: &Identity) -> Option<Rejection> {
        if identity.namespace.trim().is_empty() || identity.local_id.trim().is_empty() {
            return Some(Rejection::MissingIdentity);
        }
        let new = self.seen.insert(fingerprint(&identity.namespace, &identity.local_id));

        (!new).then_some(Rejection::DuplicateIdentity)
    }

    /// The next child, which has to be this one.
    fn expect(&mut self, namespace: Namespace, name: &str) -> Result<Element, Failure> {
        match self.document.child()? {
            Some(element) if element.is(namespace, name) => Ok(element),
            Some(element) if element.name == name => Err(Reason::SchemaNamespace.into()),
            _ => Err(Reason::UnexpectedElement.into()),
        }
    }

    /// The element being read ends here.
    fn close(&mut self) -> Result<(), Failure> {
        match self.document.child()? {
            None => Ok(()),
            Some(_) => Err(Reason::UnexpectedElement.into()),
        }
    }
}

impl<R: BufRead> Iterator for Features<R> {
    type Item = Result<Feature, Failure>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.done {
            return None;
        }

        match self.next_feature() {
            Ok(Some(feature)) => Some(Ok(feature)),
            Ok(None) => {
                self.done = true;
                None
            }
            Err(failure) => {
                self.done = true;
                Some(Err(match self.ordinal {
                    0 => failure,
                    ordinal => failure.at_feature(ordinal),
                }))
            }
        }
    }
}

/// Something the specification allows once: a second one would silently replace the first.
fn once<T>(field: &mut Option<T>, value: T) -> Result<(), Failure> {
    match field.replace(value) {
        None => Ok(()),
        Some(_) => Err(Reason::UnexpectedElement.into()),
    }
}

/// A text field, allowed once.
fn fill(field: &mut Option<String>, value: String) -> Result<(), Failure> {
    once(field, value)
}

fn check_crs(element: &Element) -> Result<(), Failure> {
    if element.attribute("srsName") != Some(CRS) {
        return Err(Reason::WrongCrs.into());
    }
    if element.attribute("srsDimension") != Some("2") {
        return Err(Reason::WrongDimension.into());
    }

    Ok(())
}

/// Easting and northing pairs, each finite and plausible for Norway.
fn positions(text: &str, max: usize) -> Result<Vec<[f64; 2]>, Failure> {
    let mut numbers = text.split_ascii_whitespace().map(|number| {
        number
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite())
            .ok_or(Reason::CoordinateInvalid)
    });
    let mut positions = Vec::new();

    while let Some(easting) = numbers.next() {
        let position = [easting?, numbers.next().ok_or(Reason::WrongDimension)??];

        if !is_plausible(position) {
            return Err(Reason::CoordinateOutOfExtent.into());
        }
        if positions.len() == max {
            return Err(Reason::TooManyPoints.into());
        }
        positions.push(position);
    }
    if positions.is_empty() {
        return Err(Reason::CoordinateInvalid.into());
    }

    Ok(positions)
}
