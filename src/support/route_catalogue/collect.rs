//! The reading half of staging a generation: features in, batches of rows out, and what has to be remembered
//! until the end. It blocks its thread and touches no database.
//!
//! A batch is bounded by its bytes and carries each table's rows as one JSON array, which the writer hands to
//! PostgreSQL as one value. Of the file's texts only the current batch is held; what stays for the whole run is
//! fingerprints and numbers, so memory does not grow with the length of names or identifiers.

use std::collections::{BTreeSet, HashMap};

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::gml::{Family, Feature, InfoPoint, Membership, Rejection, RouteKey, Segment};
use super::identity::{Content, Hash16};
use super::report::Tally;
use super::{Failure, Reason, feature_key, fingerprint, key};
use crate::support::hex;

/// The most points in one search part. Neighbouring parts share their joint.
pub const PART_POINTS: usize = 256;

/// What a batch may hold before it is sent on; one feature can take it over. On the national file a quarter
/// of this took some 40 MiB less memory at the peak and some 15 % more time.
pub(super) const BATCH_BYTES: usize = 4 << 20;

/// The rows of one table as a JSON array under construction.
#[derive(Default)]
pub(super) struct Rows(Vec<u8>);

impl Rows {
    pub(super) fn push(&mut self, row: &impl Serialize) {
        self.0.push(if self.0.is_empty() { b'[' } else { b',' });
        serde_json::to_writer(&mut self.0, row).expect("a row of texts and numbers is JSON");
    }

    pub(super) fn bytes(&self) -> usize {
        self.0.len()
    }

    pub(super) fn take(&mut self) -> Option<String> {
        if self.0.is_empty() {
            return None;
        }
        self.0.push(b']');

        Some(String::from_utf8(std::mem::take(&mut self.0)).expect("JSON is UTF-8"))
    }
}

/// One table's rows each, in the order they must be written.
pub(super) struct Batch {
    pub groups: Option<String>,
    pub features: Option<String>,
    pub parts: Option<String>,
    pub memberships: Option<String>,
    pub edges: Option<String>,
    pub points: Option<String>,
}

/// What a segment is known by when its texts are gone.
pub(super) struct SegmentMark {
    pub identity: Hash16,
    pub content: Content,
    pub line: Hash16,
    /// The first and the last place of the line, as published: what [`super::gather`] counts branching places from.
    pub ends: [[f64; 2]; 2],
    /// Whether it ever leaves its first place. One that does not is no ground, and no branch of anything
    /// ([`super::assemble::Line::is_degenerate`]).
    pub has_length: bool,
}

/// A route of the candidate: its key as fingerprints and, for each of its segments, a digest of the entries
/// the segment has for it.
pub(super) struct GroupMark {
    /// Its `id` in the generation. [`super::gather`] takes some away again, so it says nothing of its place in a list.
    pub id: u32,
    pub family: Family,
    /// The `key_hash`: of the keeper, number, name and whether it is a stretch.
    pub key: Hash16,
    /// The fingerprint of the keeper ([`key::keeper`]), of the organisation it names, of the number and of the name.
    pub maintainer: Hash16,
    pub organisation: Hash16,
    pub number: Hash16,
    pub name: Option<Hash16>,
    /// The number was given by its maintainer ([`key::is_made_up`]).
    pub is_real: bool,
    /// Nameless segments that hang together, told apart by their ground.
    pub is_stretch: bool,
    /// What `key` becomes if this turns out to be a stretch: of a nameless one only.
    pub stretch_key: Option<Hash16>,
    /// Segment id and the digest of its entries for this route.
    pub members: Vec<(u32, Content)>,
}

#[derive(Default)]
pub(super) struct Collected {
    pub tally: Tally,
    pub inflated_bytes: u64,
    /// The segment of id `n` is at `n - 1`.
    pub segments: Vec<SegmentMark>,
    /// The routes, in the order of their ids.
    pub groups: Vec<GroupMark>,
    pub points: u32,
    pub entries: u64,
    pub incomplete_entries: u64,
    /// Entries without a name on a segment that has two names or more under their number: of neither.
    pub undecided_entries: u64,
    pub edges: u64,
    /// `skilting`, `belysning` and `skøytetrase` values that are neither true nor false.
    pub unknown_flags: u64,
}

#[derive(Default)]
pub(super) struct Collector {
    collected: Collected,
    routes: HashMap<(Family, Hash16), u32>,
    groups: Rows,
    features: Rows,
    parts: Rows,
    memberships: Rows,
    edges: Rows,
    points: Rows,
}

#[derive(Serialize)]
struct GroupRow<'a> {
    id: u32,
    family: i16,
    key_hash: String,
    maintainer_key: &'a str,
    number_key: &'a str,
    name_key: Option<&'a str>,
}

#[derive(Serialize)]
struct FeatureRow<'a> {
    id: u32,
    identity_hash: String,
    namespace: &'a str,
    local_id: &'a str,
    version: Option<&'a str>,
    family: i16,
    captured: Option<&'a str>,
    updated: Option<&'a str>,
    marking: Option<&'a str>,
    signposted: Option<bool>,
    follows: Option<&'a str>,
    surface: Option<&'a str>,
    width: Option<&'a str>,
    traffic: Option<&'a str>,
    lit: Option<bool>,
    season: Option<&'a str>,
    facility_number: Option<&'a str>,
    accessibility_id: Option<&'a str>,
    grooming: Option<&'a str>,
    ski_tracks: Option<&'a str>,
    skating_lane: Option<bool>,
    cleared_width: Option<&'a str>,
    content_hash: String,
    line_hash: String,
    line_source: String,
}

#[derive(Serialize)]
struct PartRow {
    feature_id: u32,
    part: usize,
    line: String,
}

#[derive(Serialize)]
struct MembershipRow<'a> {
    feature_id: u32,
    ordinal: usize,
    group_id: Option<u32>,
    name: Option<&'a str>,
    number: Option<&'a str>,
    maintainer: Option<&'a str>,
    special_type: Option<&'a str>,
    grade: Option<&'a str>,
    route_type: Option<&'a str>,
    significance: Option<&'a str>,
    adaptation: Option<&'a str>,
}

#[derive(Serialize)]
struct EdgeRow {
    group_id: u32,
    feature_id: u32,
}

#[derive(Serialize)]
struct PointRow<'a> {
    id: u32,
    identity_hash: String,
    namespace: &'a str,
    local_id: &'a str,
    version: Option<&'a str>,
    captured: Option<&'a str>,
    updated: Option<&'a str>,
    facility: Option<&'a str>,
    route_info_id: Option<&'a str>,
    season: Option<&'a str>,
    maintainer: Option<&'a str>,
    facility_number: Option<&'a str>,
    accessibility_id: Option<&'a str>,
    content_hash: String,
    position_source: String,
}

impl Collector {
    /// Takes one feature, and answers a batch when there is enough for one. A rejected feature is only
    /// counted.
    pub fn add(&mut self, feature: &Feature) -> Option<Batch> {
        self.collected.tally.add(feature);

        match feature {
            Feature::Segment(segment) => self.segment(segment),
            Feature::Point(point) => self.point(point),
            Feature::Rejected(_) => {}
        }

        let held = [
            &self.groups,
            &self.features,
            &self.parts,
            &self.memberships,
            &self.edges,
            &self.points,
        ]
        .map(Rows::bytes);

        (held.iter().sum::<usize>() >= BATCH_BYTES).then(|| self.batch())
    }

    /// What is left, and what was remembered.
    pub fn finish(mut self, unrecognised_elements: u64) -> (Batch, Collected) {
        self.collected.tally.unrecognised_elements = unrecognised_elements;
        let batch = self.batch();

        (batch, self.collected)
    }

    fn batch(&mut self) -> Batch {
        Batch {
            groups: self.groups.take(),
            features: self.features.take(),
            parts: self.parts.take(),
            memberships: self.memberships.take(),
            edges: self.edges.take(),
            points: self.points.take(),
        }
    }

    fn segment(&mut self, segment: &Segment) {
        let id = self.collected.segments.len() as u32 + 1;
        let identity = feature_key(&segment.identity.namespace, &segment.identity.local_id);
        // In an order of their own content, so that the file's order makes no difference.
        let mut entries: Vec<&Membership> = segment.memberships.iter().collect();
        entries.sort_by(|a, b| entry_fields(a).cmp(&entry_fields(b)));
        let places = places(&entries);
        let content = segment_content(segment, &entries, &places);
        let line = line_fingerprint(&segment.line);
        let ends = [segment.line[0], segment.line[segment.line.len() - 1]];
        let has_length = segment.line.windows(2).any(|leg| leg[0] != leg[1]);
        self.collected.segments.push(SegmentMark {
            identity,
            content,
            line,
            ends,
            has_length,
        });
        // Their columns are booleans, so what is neither is stored as NULL: counted, so that it shows.
        self.collected.unknown_flags += [&segment.signposted, &segment.lit, &segment.skating_lane]
            .into_iter()
            .filter(|value| value.as_deref().is_some_and(|text| !text.trim().is_empty()) && flag(value).is_none())
            .count() as u64;

        self.features.push(&FeatureRow {
            id,
            identity_hash: bytea(&identity),
            namespace: &segment.identity.namespace,
            local_id: &segment.identity.local_id,
            version: segment.identity.version.as_deref(),
            family: segment.family as i16,
            captured: segment.captured.as_deref(),
            updated: segment.updated.as_deref(),
            marking: segment.marking.as_deref(),
            signposted: flag(&segment.signposted),
            follows: segment.follows.as_deref(),
            surface: segment.surface.as_deref(),
            width: segment.width.as_deref(),
            traffic: segment.traffic.as_deref(),
            lit: flag(&segment.lit),
            season: segment.season.as_deref(),
            facility_number: segment.facility_number.as_deref(),
            accessibility_id: segment.accessibility_id.as_deref(),
            grooming: segment.grooming.as_deref(),
            ski_tracks: segment.ski_tracks.as_deref(),
            skating_lane: flag(&segment.skating_lane),
            cleared_width: segment.cleared_width.as_deref(),
            content_hash: bytea(&content),
            line_hash: bytea(&line),
            line_source: line_ewkb(&segment.line),
        });

        let mut start = 0;
        for part in 0.. {
            let end = segment.line.len().min(start + PART_POINTS);
            self.parts.push(&PartRow {
                feature_id: id,
                part,
                line: line_ewkb(&segment.line[start..end]),
            });
            if end == segment.line.len() {
                break;
            }
            start = end - 1;
        }

        self.memberships(id, segment.family, &entries, &places);
    }

    /// Every entry, each where [`places`] puts it, and each route once as an edge.
    fn memberships(&mut self, feature_id: u32, family: Family, entries: &[&Membership], places: &[Place]) {
        let mut routes: Vec<(u32, Sha256)> = Vec::new();
        for (ordinal, (entry, place)) in entries.iter().zip(places).enumerate() {
            let group_id = match place {
                Place::Route(route) => Some(self.group(family, route)),
                Place::Incomplete | Place::Undecided => None,
            };
            self.collected.entries += 1;
            self.memberships.push(&MembershipRow {
                feature_id,
                ordinal,
                group_id,
                name: entry.name.as_deref(),
                number: entry.number.as_deref(),
                maintainer: entry.maintainer.as_deref(),
                special_type: entry.special_type.as_deref(),
                grade: entry.grade.as_deref(),
                route_type: entry.route_type.as_deref(),
                significance: entry.significance.as_deref(),
                adaptation: entry.adaptation.as_deref(),
            });

            let Some(group_id) = group_id else {
                match place {
                    Place::Undecided => self.collected.undecided_entries += 1,
                    _ => self.collected.incomplete_entries += 1,
                }
                continue;
            };
            let at = routes
                .iter()
                .position(|(group, _)| *group == group_id)
                .unwrap_or_else(|| {
                    routes.push((group_id, Sha256::new()));
                    routes.len() - 1
                });
            for field in entry_fields(entry) {
                text(&mut routes[at].1, field);
            }
        }

        for (group_id, digest) in routes {
            self.collected.edges += 1;
            // While the file is read, no route has been taken away, so its id is its place.
            self.collected.groups[group_id as usize - 1]
                .members
                .push((feature_id, digest.finalize().into()));
            self.edges.push(&EdgeRow { group_id, feature_id });
        }
    }

    /// The id of the route with this key, made and written when it is first met. A nameless one is made under its
    /// number's key: which kind it is can only be said once the whole file is read ([`super::gather`]).
    fn group(&mut self, family: Family, route: &RouteKey) -> u32 {
        let RouteKey { keeper, number, name } = route;
        let name = name.as_deref();
        let hash = route_key(keeper, number, name, false);

        *self.routes.entry((family, hash)).or_insert_with(|| {
            let id = self.collected.groups.len() as u32 + 1;
            self.collected.groups.push(GroupMark {
                id,
                family,
                key: hash,
                maintainer: fingerprint(keeper, ""),
                organisation: fingerprint(&key::organisation(keeper), ""),
                number: fingerprint(number, ""),
                name: name.map(|name| fingerprint(name, "")),
                is_real: !key::is_made_up(number),
                is_stretch: false,
                stretch_key: name.is_none().then(|| route_key(keeper, number, None, true)),
                members: Vec::new(),
            });
            self.groups.push(&GroupRow {
                id,
                family: family as i16,
                key_hash: bytea(&hash),
                maintainer_key: keeper,
                number_key: number,
                name_key: name,
            });

            id
        })
    }

    fn point(&mut self, point: &InfoPoint) {
        self.collected.points += 1;
        self.points.push(&PointRow {
            id: self.collected.points,
            identity_hash: bytea(&feature_key(&point.identity.namespace, &point.identity.local_id)),
            namespace: &point.identity.namespace,
            local_id: &point.identity.local_id,
            version: point.identity.version.as_deref(),
            captured: point.captured.as_deref(),
            updated: point.updated.as_deref(),
            facility: point.facility.as_deref(),
            route_info_id: point.route_info.as_deref(),
            season: point.season.as_deref(),
            maintainer: point.maintainer.as_deref(),
            facility_number: point.facility_number.as_deref(),
            accessibility_id: point.accessibility_id.as_deref(),
            content_hash: bytea(&point_content(point)),
            position_source: point_ewkb(point.position),
        });
    }
}

/// An entry's fields, in the order they are hashed and compared.
fn entry_fields(entry: &Membership) -> [Option<&str>; 8] {
    [
        &entry.name,
        &entry.number,
        &entry.maintainer,
        &entry.special_type,
        &entry.grade,
        &entry.route_type,
        &entry.significance,
        &entry.adaptation,
    ]
    .map(Option::as_deref)
}

/// Where one entry of a segment belongs.
enum Place<'a> {
    Route(RouteKey<'a>),
    /// Its maintainer or number is blank.
    Incomplete,
    /// It has no name, and the segment has two or more under its number.
    Undecided,
}

/// Which route each entry of a segment speaks for. **A segment that has a name in one entry and none in another is
/// named**, so an entry without one speaks for the route of the one name the segment has under its keeper and number,
/// and for none where there are several.
fn places<'a>(entries: &[&'a Membership]) -> Vec<Place<'a>> {
    let routes: Vec<Option<RouteKey>> = entries.iter().map(|entry| entry.route_key()).collect();

    routes
        .iter()
        .map(|route| {
            let Some(route) = route else {
                return Place::Incomplete;
            };
            if route.name.is_some() {
                return Place::Route(route.clone());
            }
            let names: BTreeSet<&str> = routes
                .iter()
                .flatten()
                .filter(|other| other.keeper == route.keeper && other.number == route.number)
                .filter_map(|other| other.name.as_deref())
                .collect();
            if names.len() > 1 {
                return Place::Undecided;
            }

            Place::Route(RouteKey {
                name: names.first().map(|&name| name.to_owned()),
                ..route.clone()
            })
        })
        .collect()
}

/// The `key_hash` of a route: what finds it from one generation to the next.
fn route_key(keeper: &str, number: &str, name: Option<&str>, is_stretch: bool) -> Hash16 {
    let mut digest = Sha256::new();
    for field in [Some(keeper), Some(number), name] {
        text(&mut digest, field);
    }
    digest.update([u8::from(is_stretch)]);
    let digest = digest.finalize();

    std::array::from_fn(|at| digest[at])
}

/// What a segment is: its family, line, attributes and the entries that speak for no route. Its version and the
/// two dates are left out, so that a publisher stamping a segment anew invalidates nothing; the other entries
/// belong to their routes' digests.
fn segment_content(segment: &Segment, entries: &[&Membership], places: &[Place]) -> Content {
    let mut digest = Sha256::new();
    digest.update([segment.family as u8]);
    for field in [
        &segment.marking,
        &segment.signposted,
        &segment.follows,
        &segment.surface,
        &segment.width,
        &segment.traffic,
        &segment.lit,
        &segment.season,
        &segment.facility_number,
        &segment.accessibility_id,
        &segment.grooming,
        &segment.ski_tracks,
        &segment.skating_lane,
        &segment.cleared_width,
    ] {
        text(&mut digest, field.as_deref());
    }
    digest.update((segment.line.len() as u64).to_le_bytes());
    for position in &segment.line {
        coordinate(&mut digest, *position);
    }
    // No route's digest holds these, so without them a change here would be in no hash at all.
    let loose = entries
        .iter()
        .zip(places)
        .filter(|(_, place)| !matches!(place, Place::Route(_)))
        .map(|(entry, _)| entry_fields(entry));
    for field in loose.flatten() {
        text(&mut digest, field);
    }

    digest.finalize().into()
}

fn point_content(point: &InfoPoint) -> Content {
    let mut digest = Sha256::new();
    for field in [
        &point.facility,
        &point.route_info,
        &point.season,
        &point.maintainer,
        &point.facility_number,
        &point.accessibility_id,
    ] {
        text(&mut digest, field.as_deref());
    }
    coordinate(&mut digest, point.position);

    digest.finalize().into()
}

/// The same for a line and its reverse: two segments on the same ground.
fn line_fingerprint(line: &[[f64; 2]]) -> Hash16 {
    let bits = |position: &[f64; 2]| position.map(f64::to_bits);
    let backwards = line.iter().rev().map(bits).lt(line.iter().map(bits));
    let mut digest = Sha256::new();

    if backwards {
        line.iter()
            .rev()
            .for_each(|position| coordinate(&mut digest, *position));
    } else {
        line.iter().for_each(|position| coordinate(&mut digest, *position));
    }
    let digest = digest.finalize();

    std::array::from_fn(|at| digest[at])
}

/// A field with its presence and length, so that no two lists of fields hash the same.
pub(super) fn text(digest: &mut Sha256, field: Option<&str>) {
    match field {
        Some(field) => {
            digest.update([1]);
            digest.update((field.len() as u64).to_le_bytes());
            digest.update(field);
        }
        None => digest.update([0]),
    }
}

pub(super) fn coordinate(digest: &mut Sha256, [easting, northing]: [f64; 2]) {
    digest.update(easting.to_le_bytes());
    digest.update(northing.to_le_bytes());
}

/// A published boolean; anything else is unknown (the report counts it, the content hash keeps it).
fn flag(value: &Option<String>) -> Option<bool> {
    match value.as_deref() {
        Some("true" | "1") => Some(true),
        Some("false" | "0") => Some(false),
        _ => None,
    }
}

/// PostgreSQL's text form of a `bytea`.
pub(super) fn bytea(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(2 + bytes.len() * 2);
    text.push_str("\\x");
    hex::push(&mut text, bytes);

    text
}

/// Hex EWKB, which PostGIS reads without rounding: little-endian, the type flagged as carrying SRID 25833.
fn ewkb(kind: u32, count: Option<usize>, positions: &[[f64; 2]]) -> String {
    const HAS_SRID: u32 = 0x2000_0000;
    let mut text = String::with_capacity(26 + positions.len() * 32);

    hex::push(&mut text, &[1]);
    hex::push(&mut text, &(kind | HAS_SRID).to_le_bytes());
    hex::push(&mut text, &25_833_u32.to_le_bytes());
    if let Some(count) = count {
        hex::push(&mut text, &(count as u32).to_le_bytes());
    }
    for number in positions.iter().flatten() {
        hex::push(&mut text, &number.to_le_bytes());
    }

    text
}

fn line_ewkb(line: &[[f64; 2]]) -> String {
    ewkb(2, Some(line.len()), line)
}

fn point_ewkb(position: [f64; 2]) -> String {
    ewkb(1, None, &[position])
}

/// Sends every batch of `features` to `send`, which answers whether the writer is still there.
pub(super) fn collect(
    features: impl Iterator<Item = Result<Feature, Failure>>,
    collector: &mut Collector,
    send: &mut impl FnMut(Batch) -> Result<(), Failure>,
) -> Result<(), Failure> {
    for feature in features {
        let feature = feature?;
        // Two features under one identity: the file's order would choose which is staged, so neither is.
        if let Feature::Rejected(rejected) = &feature
            && rejected.reason == Rejection::DuplicateIdentity
        {
            return Err(Failure::from(Reason::DuplicateIdentity).at_feature(rejected.ordinal));
        }
        if let Some(batch) = collector.add(&feature) {
            send(batch)?;
        }
    }

    Ok(())
}
