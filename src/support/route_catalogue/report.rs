//! What a dry run found: counts, never names, labels, identifiers or the coordinates of a feature. The one
//! place it speaks of is the extent of the whole publication, rounded outward to whole kilometres. It also
//! holds the measured [`SAMPLE`] a run is compared with.

use std::collections::{BTreeMap, HashSet};
use std::fmt::{self, Display, Formatter};
use std::time::Duration;

use laravel::console::Console;

use super::feed::Entry;
use super::gml::{Family, Feature, InfoPoint, Membership, Rejected, Rejection, Segment};
use super::projection::to_longitude_latitude;
use super::{DATASET_ID, Failure, Reason, archive, fingerprint};

/// One publication, as it was measured on 2026-12-18. The address is reused, so these numbers apply to the file with
/// this digest and to no other.
pub const SAMPLE: Sample = Sample {
    sha256: "e955a4283c35817024a8c6cd21cf3ce19ae13cfef25208efb05b1ee06ad539e0",
    inflated_bytes: 499_464_800,
    info_points: 9_827,
    families: [
        counts(139_393, 169_414, 21_685, 2_042, 12_909),
        counts(12_870, 14_578, 1_271, 80, 2_492),
        counts(11_959, 16_194, 3_669, 1_297, 518),
        counts(2_430, 2_964, 321, 4, 750),
    ],
};

#[derive(Debug, Clone, Copy)]
pub struct Sample {
    pub sha256: &'static str,
    pub inflated_bytes: u64,
    pub info_points: u64,
    /// In the order of [`Family::ALL`].
    pub families: [Counts; 4],
}

/// The five numbers of a family that the sample was measured by.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counts {
    pub segments: u64,
    /// Every `…Info` entry, repeats and those of rejected segments included.
    pub info_entries: u64,
    pub segments_with_several_entries: u64,
    /// Entries naming a route the same segment already names.
    pub repeated_entries: u64,
    pub groups: u64,
}

const fn counts(
    segments: u64,
    info_entries: u64,
    segments_with_several_entries: u64,
    repeated_entries: u64,
    groups: u64,
) -> Counts {
    Counts {
        segments,
        info_entries,
        segments_with_several_entries,
        repeated_entries,
        groups,
    }
}

impl Counts {
    fn columns(self) -> [u64; 5] {
        [
            self.segments,
            self.info_entries,
            self.segments_with_several_entries,
            self.repeated_entries,
            self.groups,
        ]
    }
}

/// The fields a segment has besides its identity, its line and its entries, by their published names.
const SEGMENT_FIELDS: [&str; 17] = [
    "versjonId",
    "datafangstdato",
    "oppdateringsdato",
    "merking",
    "skilting",
    "anleggsnummer",
    "uukoblingsID",
    "ruteFølger",
    "underlagstype",
    "rutebredde",
    "trafikkbelastning",
    "belysning",
    "sesong",
    "preparering",
    "antallSkispor",
    "skøytetrase",
    "ryddebredde",
];

/// The last four of [`SEGMENT_FIELDS`] are a ski track's alone.
const SKI_FIELDS: usize = 4;

/// The fields a `RuteInfoPunkt` has besides its identity and its position.
const POINT_FIELDS: [&str; 9] = [
    "versjonId",
    "datafangstdato",
    "oppdateringsdato",
    "tilrettelegging",
    "ruteinfoID",
    "vedlikeholdsansvarlig",
    "sesong",
    "anleggsnummer",
    "uukoblingsID",
];

/// The fields of an `…Info` entry. Each family names its `spesial*type` after itself.
const ENTRY_FIELDS: [&str; 8] = [
    "rutenavn",
    "rutenummer",
    "vedlikeholdsansvarlig",
    "spesial*type",
    "gradering",
    "rutetype",
    "rutebetydning",
    "tilpasning",
];

#[derive(Debug, Clone, Default)]
pub struct FamilyTally {
    pub segments: u64,
    pub info_entries: u64,
    /// The part of `info_entries` that rejected segments held.
    pub rejected_entries: u64,
    pub segments_with_several_entries: u64,
    pub repeated_entries: u64,
    /// Distinct routes on each segment, summed: the edges a derivation gets.
    pub memberships: u64,
    /// Entries without a maintainer or a route number, in no route.
    pub incomplete_entries: u64,
    pub line_points: u64,
    /// For each field of a segment that this family has: how many accepted segments leave it blank.
    pub blank_fields: BTreeMap<&'static str, u64>,
    /// The same for each field of their entries.
    pub blank_entry_fields: BTreeMap<&'static str, u64>,
    /// Each route once: maintainer and number, as [`Membership::group_key`] makes them.
    groups: HashSet<[u8; 16]>,
}

impl FamilyTally {
    pub fn groups(&self) -> u64 {
        self.groups.len() as u64
    }

    pub fn counts(&self) -> Counts {
        counts(
            self.segments,
            self.info_entries,
            self.segments_with_several_entries,
            self.repeated_entries,
            self.groups(),
        )
    }
}

/// The running counts of a publication, fed one [`Feature`] at a time.
#[derive(Debug, Clone, Default)]
pub struct Tally {
    pub source_features: u64,
    /// In the order of [`Family::ALL`].
    pub families: [FamilyTally; 4],
    pub info_points: u64,
    /// For each field of a `RuteInfoPunkt`: how many accepted points leave it blank.
    pub blank_point_fields: BTreeMap<&'static str, u64>,
    pub rejected: BTreeMap<Rejection, u64>,
    /// Values outside the schema's code list, by field.
    pub unknown_codes: BTreeMap<&'static str, u64>,
    pub unrecognised_elements: u64,
    pub longest_line: u64,
    pub most_entries: u64,
    /// The south-west and north-east corners of every accepted coordinate, EPSG:25833.
    pub extent: Option<[[f64; 2]; 2]>,
}

impl Tally {
    pub fn family(&self, family: Family) -> &FamilyTally {
        &self.families[family as usize]
    }

    pub fn add(&mut self, feature: &Feature) {
        self.source_features += 1;

        match feature {
            Feature::Segment(segment) => self.segment(segment),
            Feature::Point(point) => self.point(point),
            Feature::Rejected(rejected) => self.reject(rejected),
        }
    }

    fn reject(&mut self, rejected: &Rejected) {
        *self.rejected.entry(rejected.reason).or_default() += 1;

        if let Some(family) = rejected.family {
            let family = &mut self.families[family as usize];
            family.info_entries += rejected.entries;
            family.rejected_entries += rejected.entries;
        }
    }

    fn segment(&mut self, segment: &Segment) {
        for position in &segment.line {
            self.extend(*position);
        }
        self.longest_line = self.longest_line.max(segment.line.len() as u64);
        self.most_entries = self.most_entries.max(segment.memberships.len() as u64);

        self.code("merking", &segment.marking, &["JA", "NEI", "SM"]);
        self.code("skilting", &segment.signposted, BOOLEANS);
        self.code(
            "ruteFølger",
            &segment.follows,
            &[
                "ST", "TR", "SB", "US", "TV", "LT", "GS", "SV", "SF", "FO", "BV", "VV", "IT",
            ],
        );
        self.code("underlagstype", &segment.surface, &["1", "2", "3", "4"]);
        self.code("rutebredde", &segment.width, &["0", "1", "2", "3", "4"]);
        self.code("trafikkbelastning", &segment.traffic, &["1", "2", "3", "4", "5"]);
        self.code("belysning", &segment.lit, BOOLEANS);
        self.code("sesong", &segment.season, SEASONS);
        self.code("preparering", &segment.grooming, &["PM", "PS", "U"]);
        self.code("skøytetrase", &segment.skating_lane, BOOLEANS);
        for membership in &segment.memberships {
            self.membership_codes(segment.family, membership);
        }

        let family = &mut self.families[segment.family as usize];
        family.segments += 1;
        family.line_points += segment.line.len() as u64;
        family.info_entries += segment.memberships.len() as u64;
        family.segments_with_several_entries += u64::from(segment.memberships.len() > 1);

        // In the order of SEGMENT_FIELDS.
        let values = [
            &segment.identity.version,
            &segment.captured,
            &segment.updated,
            &segment.marking,
            &segment.signposted,
            &segment.facility_number,
            &segment.accessibility_id,
            &segment.follows,
            &segment.surface,
            &segment.width,
            &segment.traffic,
            &segment.lit,
            &segment.season,
            &segment.grooming,
            &segment.ski_tracks,
            &segment.skating_lane,
            &segment.cleared_width,
        ];
        let fields = match segment.family {
            Family::Ski => SEGMENT_FIELDS.len(),
            _ => SEGMENT_FIELDS.len() - SKI_FIELDS,
        };
        blanks(&mut family.blank_fields, &SEGMENT_FIELDS[..fields], &values[..fields]);

        let mut routes = HashSet::new();
        for membership in &segment.memberships {
            // In the order of ENTRY_FIELDS.
            let values = [
                &membership.name,
                &membership.number,
                &membership.maintainer,
                &membership.special_type,
                &membership.grade,
                &membership.route_type,
                &membership.significance,
                &membership.adaptation,
            ];
            blanks(&mut family.blank_entry_fields, &ENTRY_FIELDS, &values);

            match membership.group_key() {
                Some(key) if routes.insert(key) => {
                    family.memberships += 1;
                    family.groups.insert(fingerprint(key.0, key.1));
                }
                Some(_) => family.repeated_entries += 1,
                None => family.incomplete_entries += 1,
            }
        }
    }

    fn point(&mut self, point: &InfoPoint) {
        self.info_points += 1;
        self.extend(point.position);
        // In the order of POINT_FIELDS.
        let values = [
            &point.identity.version,
            &point.captured,
            &point.updated,
            &point.facility,
            &point.route_info,
            &point.maintainer,
            &point.season,
            &point.facility_number,
            &point.accessibility_id,
        ];
        blanks(&mut self.blank_point_fields, &POINT_FIELDS, &values);
        self.code(
            "tilrettelegging",
            &point.facility,
            &[
                "4", "5", "6", "7", "8", "12", "13", "14", "18", "22", "28", "30", "32", "35", "38", "40", "41", "42",
                "43", "44", "45", "46", "50", "51", "52",
            ],
        );
        self.code("sesong", &point.season, SEASONS);
    }

    fn membership_codes(&mut self, family: Family, membership: &Membership) {
        self.code("spesial*type", &membership.special_type, family.special_types());
        self.code("gradering", &membership.grade, &["G", "B", "R", "S", "I"]);
        self.code("rutetype", &membership.route_type, &["1", "2", "3"]);
        self.code("rutebetydning", &membership.significance, &["1", "2", "3"]);
        self.code("tilpasning", &membership.adaptation, &["G", "B", "R", "S", "A"]);
    }

    fn code(&mut self, field: &'static str, value: &Option<String>, known: &[&str]) {
        if value.as_deref().is_some_and(|value| !known.contains(&value)) {
            *self.unknown_codes.entry(field).or_default() += 1;
        }
    }

    fn extend(&mut self, [easting, northing]: [f64; 2]) {
        let [low, high] = self.extent.get_or_insert([[easting, northing], [easting, northing]]);
        *low = [low[0].min(easting), low[1].min(northing)];
        *high = [high[0].max(easting), high[1].max(northing)];
    }
}

const BOOLEANS: &[&str] = &["true", "false", "1", "0"];
const SEASONS: &[&str] = &["S", "V", "H"];

/// Counts the blank ones among `values`, under their names. A field that is never blank is listed with 0.
fn blanks(counts: &mut BTreeMap<&'static str, u64>, fields: &[&'static str], values: &[&Option<String>]) {
    for (field, value) in fields.iter().zip(values) {
        *counts.entry(field).or_default() += u64::from(value.as_deref().is_none_or(|value| value.trim().is_empty()));
    }
}

#[derive(Debug, Clone)]
pub enum Origin {
    Feed {
        entry: Entry,
        etag: Option<String>,
        last_modified: Option<String>,
        downloaded_at: String,
    },
    LocalFile,
}

/// Which file was read: the digest decides whether it has changed, the times only say when it was offered.
#[derive(Debug, Clone)]
pub struct Provenance {
    pub origin: Origin,
    pub bytes: u64,
    pub sha256: String,
}

/// How a run compares with [`SAMPLE`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reconciliation {
    Matches,
    /// The same file, read differently: the reader is wrong.
    Differs,
    /// Another digest, so the sample's numbers say nothing about it.
    OtherPublication,
}

#[derive(Debug, Clone)]
pub struct Report {
    pub provenance: Provenance,
    pub inflated_bytes: u64,
    pub tally: Tally,
    pub duration: Duration,
    /// The process's peak resident memory, in bytes.
    pub peak_memory: Option<u64>,
}

impl Report {
    /// Whether this run reproduces `sample`, which only a run over the sample's own file can.
    pub fn reconciliation(&self, sample: &Sample) -> Reconciliation {
        if self.provenance.sha256 != sample.sha256 {
            return Reconciliation::OtherPublication;
        }
        let same_families = Family::ALL
            .iter()
            .zip(sample.families)
            .all(|(family, counts)| self.tally.family(*family).counts() == counts);

        if same_families && self.tally.info_points == sample.info_points && self.inflated_bytes == sample.inflated_bytes
        {
            Reconciliation::Matches
        } else {
            Reconciliation::Differs
        }
    }

    /// Prints the report and answers the command's exit code: 1 when the sample's own file was read and
    /// gave other numbers, so nothing that runs this takes the run for a good one.
    pub fn conclude(&self, sample: &Sample, console: &mut Console) -> u8 {
        console.line(self.to_string());

        if self.reconciliation(sample) == Reconciliation::Differs {
            let failure = Failure::from(Reason::ReconciliationDiffers);
            console.error(format!("routes:sync failed: {failure}"));

            return 1;
        }

        0
    }

    fn source(&self, out: &mut Formatter) -> fmt::Result {
        writeln!(out, "source")?;
        writeln!(out, "  dataset          {DATASET_ID}")?;
        match &self.provenance.origin {
            Origin::Feed {
                entry,
                etag,
                last_modified,
                downloaded_at,
            } => {
                writeln!(out, "  origin           national download feed")?;
                writeln!(out, "  feed updated     {}", known(&entry.feed_updated))?;
                writeln!(out, "  entry updated    {}", known(&entry.updated))?;
                writeln!(out, "  entry published  {}", known(&entry.published))?;
                writeln!(out, "  ETag             {}", known(etag))?;
                writeln!(out, "  Last-Modified    {}", known(last_modified))?;
                writeln!(out, "  downloaded at    {downloaded_at}")?;
            }
            Origin::LocalFile => writeln!(out, "  origin           local file")?,
        }
        writeln!(out, "  member           {}", archive::MEMBER)?;
        writeln!(out, "  archive bytes    {}", self.provenance.bytes)?;
        writeln!(out, "  inflated bytes   {}", self.inflated_bytes)?;
        writeln!(out, "  sha256           {}", self.provenance.sha256)
    }

    fn families(&self, out: &mut Formatter) -> fmt::Result {
        const COLUMNS: [&str; 8] = [
            "segments",
            "entries",
            "multiple",
            "repeated",
            "routes",
            "memberships",
            "incomplete",
            "line points",
        ];

        writeln!(out, "\nfamilies")?;
        write!(out, "  {:<6}", "")?;
        for column in COLUMNS {
            write!(out, "{column:>12}")?;
        }
        writeln!(out)?;

        for family in Family::ALL {
            let tally = self.tally.family(family);
            let row = tally.counts().columns().into_iter().chain([
                tally.memberships,
                tally.incomplete_entries,
                tally.line_points,
            ]);

            write!(out, "  {:<6}", family.name())?;
            for value in row {
                write!(out, "{value:>12}")?;
            }
            writeln!(out)?;
        }

        Ok(())
    }

    /// Two tables: a row for each field, a column for each kind of feature that can have it (`-` where it
    /// cannot).
    fn blank_fields(&self, out: &mut Formatter) -> fmt::Result {
        let heading = |out: &mut Formatter, title: &str, point: &str| {
            write!(out, "\n{title}\n  {:<22}", "")?;
            for family in Family::ALL {
                write!(out, "{:>10}", family.name())?;
            }
            writeln!(out, "{point}")
        };
        let count = |counts: &BTreeMap<&'static str, u64>, field: &str| counts.get(field).copied().unwrap_or(0);

        heading(out, "blank fields of accepted features", "     point")?;
        let points = POINT_FIELDS.iter().filter(|field| !SEGMENT_FIELDS.contains(field));
        for field in SEGMENT_FIELDS.iter().chain(points) {
            write!(out, "  {field:<22}")?;
            for family in Family::ALL {
                let has = SEGMENT_FIELDS
                    .iter()
                    .position(|name| name == field)
                    .is_some_and(|at| family == Family::Ski || at < SEGMENT_FIELDS.len() - SKI_FIELDS);
                cell(out, has.then(|| count(&self.tally.family(family).blank_fields, field)))?;
            }
            cell(
                out,
                POINT_FIELDS
                    .contains(field)
                    .then(|| count(&self.tally.blank_point_fields, field)),
            )?;
            writeln!(out)?;
        }

        heading(out, "blank fields of their entries", "")?;
        for field in ENTRY_FIELDS {
            write!(out, "  {field:<22}")?;
            for family in Family::ALL {
                cell(out, Some(count(&self.tally.family(family).blank_entry_fields, field)))?;
            }
            writeln!(out)?;
        }

        Ok(())
    }

    /// The box round every accepted coordinate, grown to whole kilometres so that it places no feature.
    fn extent(&self, out: &mut Formatter) -> fmt::Result {
        let Some([low, high]) = self.tally.extent else {
            return Ok(());
        };
        let low = low.map(|metres| (metres / 1000.0).floor() * 1000.0);
        let high = high.map(|metres| (metres / 1000.0).ceil() * 1000.0);
        let [west, south] = to_longitude_latitude(low);
        let [east, north] = to_longitude_latitude(high);

        writeln!(out, "\nextent, rounded outward to whole kilometres")?;
        writeln!(
            out,
            "  EPSG:25833  {:.0} {:.0} to {:.0} {:.0}",
            low[0], low[1], high[0], high[1]
        )?;
        writeln!(
            out,
            "  its corners in WGS84  {west:.2} {south:.2} and {east:.2} {north:.2}"
        )
    }

    fn reconciled(&self, out: &mut Formatter) -> fmt::Result {
        let verdict = match self.reconciliation(&SAMPLE) {
            Reconciliation::Matches => "matches",
            Reconciliation::Differs => "DIFFERS from the sample of the same file",
            Reconciliation::OtherPublication => {
                "not comparable: another publication than the sample (differences shown for information)"
            }
        };

        writeln!(out, "\nreconciliation with the sample {}", SAMPLE.sha256)?;
        writeln!(out, "  {verdict}")?;
        for (family, sample) in Family::ALL.into_iter().zip(SAMPLE.families) {
            write!(out, "  {:<6}", family.name())?;
            for (found, expected) in self
                .tally
                .family(family)
                .counts()
                .columns()
                .into_iter()
                .zip(sample.columns())
            {
                write!(out, "{:>+12}", found.cast_signed() - expected.cast_signed())?;
            }
            writeln!(out)?;
        }
        writeln!(
            out,
            "  info points {:+}, inflated bytes {:+}",
            self.tally.info_points.cast_signed() - SAMPLE.info_points.cast_signed(),
            self.inflated_bytes.cast_signed() - SAMPLE.inflated_bytes.cast_signed(),
        )
    }
}

impl Display for Report {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let tally = &self.tally;

        writeln!(
            out,
            "Turrutebasen dry run: nothing was published and no database was used.\n"
        )?;
        self.source(out)?;

        writeln!(out, "\nfeatures")?;
        writeln!(out, "  source features       {}", tally.source_features)?;
        writeln!(out, "  RuteInfoPunkt         {}", tally.info_points)?;
        writeln!(out, "  longest line, points  {}", tally.longest_line)?;
        writeln!(out, "  most entries on one   {}", tally.most_entries)?;
        writeln!(out, "  unrecognised elements {}", tally.unrecognised_elements)?;
        self.families(out)?;
        self.blank_fields(out)?;

        let rejected = tally.rejected.iter().map(|(reason, count)| (reason.code(), *count));
        list(out, "rejected records", rejected)?;
        let held = Family::ALL
            .into_iter()
            .map(|family| (family.name(), tally.family(family).rejected_entries))
            .filter(|(_, entries)| *entries > 0);
        list(out, "entries on rejected segments (counted in entries above)", held)?;
        list(
            out,
            "unknown codes",
            tally.unknown_codes.iter().map(|(field, count)| (*field, *count)),
        )?;

        self.extent(out)?;
        self.reconciled(out)?;

        writeln!(out, "\ncost")?;
        writeln!(out, "  duration     {:.1} s", self.duration.as_secs_f64())?;
        match self.peak_memory {
            Some(bytes) => write!(out, "  peak memory  {:.0} MiB", bytes as f64 / f64::from(1 << 20)),
            None => write!(out, "  peak memory  unknown"),
        }
    }
}

fn cell(out: &mut Formatter, value: Option<u64>) -> fmt::Result {
    match value {
        Some(value) => write!(out, "{value:>10}"),
        None => write!(out, "{:>10}", "-"),
    }
}

fn list<'a>(out: &mut Formatter, title: &str, entries: impl Iterator<Item = (&'a str, u64)>) -> fmt::Result {
    writeln!(out, "\n{title}")?;

    let mut entries = entries.peekable();
    if entries.peek().is_none() {
        return writeln!(out, "  none");
    }
    for (code, count) in entries {
        writeln!(out, "  {code:<20}{count:>10}")?;
    }

    Ok(())
}

fn known(value: &Option<String>) -> &str {
    value.as_deref().unwrap_or("not given")
}

/// The highest resident memory this process has had.
pub fn peak_memory() -> Option<u64> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    // SAFETY: `getrusage` fills the whole struct it is given when it answers 0, and only then is it read.
    let usage = unsafe { (libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) == 0).then(|| usage.assume_init())? };
    let peak = u64::try_from(usage.ru_maxrss).ok()?;

    // macOS counts in bytes, Linux in KiB.
    Some(if cfg!(target_os = "macos") { peak } else { peak * 1024 })
}
