//! The import and publication of Kartverket's national trail publication, Turrutebasen (docs/route-catalogue.md).
//!
//! A dry run ([`inspect`]) fetches or opens one publication, reads every feature and reports what an import
//! would find, without a database. Staging ([`stage::stage`]) writes the same features as a complete candidate
//! generation in PostGIS, which nobody sees until a publication ([`publish`]) points at it; [`sync::sync`] is the whole
//! way from the source to there. Both read through [`archive::read_member`], which opens the ZIP, and
//! [`gml::Features`], which streams its features one at a time, so a national file is never held in memory.
//!
//! The file is untrusted. Every stage has a ceiling ([`Limits`]) and stops with a [`Failure`] that carries
//! a stable code and nothing from the file.

pub mod archive;
pub mod assemble;
pub mod closing;
mod collect;
pub mod derive;
pub mod describe;
pub mod download;
pub mod draw;
pub mod feed;
pub mod find;
pub mod fold;
pub mod full_line;
pub mod gates;
mod gather;
pub mod gml;
pub mod ground;
pub mod identity;
pub mod itinerary;
pub mod key;
pub mod listing;
pub mod lock;
pub mod outings;
pub mod preview;
pub mod projection;
pub mod prune;
pub mod publish;
pub mod questions;
pub mod report;
pub mod review;
pub mod rows;
pub mod search;
pub mod selection;
pub mod stage;
pub mod status;
pub mod survey;
pub mod switches;
pub mod sync;
pub mod tiles;
mod xml;

pub use collect::PART_POINTS;

use std::fs::{File, Metadata};
use std::io::{self, BufReader, Read, Seek};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use laravel::http::client::Client;
use sha2::{Digest, Sha256};

use self::report::{Origin, Provenance, Report, Tally};

/// Geonorge's identifier of the dataset. Its download feed ([`download::FEED_URL`]) does not repeat it:
/// Geonorge's service feed is what ties the two together.
pub const DATASET_ID: &str = "d1422d17-6d95-4ef1-96ab-8af31744dd63";

/// How a generation and a public identity say where they came from. A later provider gets its own.
pub const SOURCE: &str = "kartverket.turrutebasen";

/// The provider's notice, kept with every generation (CC BY 4.0: credit, licence and source).
pub const ATTRIBUTION: &str = "© Kartverket";
pub const LICENCE_URL: &str = "https://creativecommons.org/licenses/by/4.0/";
pub const SOURCE_URL: &str = "https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen";

/// Where a run reads the publication from. There is no way to name another address.
#[derive(Debug, Clone)]
pub enum Source {
    /// Kartverket's download feed and the national archive it points at.
    National,
    /// An archive already on disk.
    File(PathBuf),
}

/// The ceilings of one run. [`Limits::default`] is what the command uses; tests lower them.
/// `docs/route-catalogue.md`, "Ceilings", says what the national file needs of the main ones.
#[derive(Debug, Clone)]
pub struct Limits {
    pub max_feed_bytes: u64,
    /// The compressed archive, downloaded or local.
    pub max_archive_bytes: u64,
    /// What the archive's member may inflate to, counted as it is read, whatever its header says.
    pub max_inflated_bytes: u64,
    /// One tag, text, comment or character reference of the XML, and the coordinates of one line.
    pub max_token_bytes: usize,
    /// The whole text of any other element that is read: identities, names, numbers, codes and dates.
    pub max_text_bytes: usize,
    pub max_depth: usize,
    pub max_features: u64,
    pub max_line_points: usize,
    pub max_total_points: u64,
    /// `…Info` entries on one segment.
    pub max_memberships: usize,
    /// `…Info` entries over all segments. A run keeps something for each route they name.
    pub max_total_memberships: u64,
    pub max_redirects: usize,
    /// Tries of one download, the first included.
    pub attempts: u32,
    pub retry_delay: Duration,
    /// The longest wait for the response, and then for each chunk of its body.
    pub idle_time: Duration,
    /// One download with all its retries and redirects.
    pub download_time: Duration,
    /// Reading the archive: hashing a local file, and then reading its member, each.
    pub read_time: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_feed_bytes: 8 << 20,
            max_archive_bytes: 160 << 20,
            max_inflated_bytes: 1 << 30,
            max_token_bytes: 4 << 20,
            max_text_bytes: 4 << 10,
            max_depth: 32,
            max_features: 1_000_000,
            max_line_points: 100_000,
            max_total_points: 40_000_000,
            max_memberships: 256,
            max_total_memberships: 1_500_000,
            max_redirects: 3,
            attempts: 3,
            retry_delay: Duration::from_secs(2),
            idle_time: Duration::from_secs(30),
            download_time: Duration::from_secs(600),
            read_time: Duration::from_secs(600),
        }
    }
}

/// Reads one publication through and reports on it. `temporary` is where a download waits.
pub async fn inspect(source: Source, temporary: &Path, limits: Limits) -> Result<Report, Failure> {
    let started = Instant::now();

    let (file, provenance) = acquire(source, temporary, &limits).await?;

    let (tally, inflated_bytes) = blocking(move || read(file, &limits)).await?;

    Ok(Report {
        provenance,
        inflated_bytes,
        tally,
        duration: started.elapsed(),
        peak_memory: report::peak_memory(),
    })
}

/// The archive as an open file, and which file it is.
async fn acquire(source: Source, temporary: &Path, limits: &Limits) -> Result<(File, Provenance), Failure> {
    match source {
        Source::National => fetch_national(temporary, limits).await,
        Source::File(path) => {
            let limits = limits.clone();

            blocking(move || open_local(&path, &limits)).await
        }
    }
}

/// The feed says when the national archive was last made and where it is; then the archive itself.
async fn fetch_national(temporary: &Path, limits: &Limits) -> Result<(File, Provenance), Failure> {
    let client = download::client(limits);
    let entry = fetch_entry(&client, temporary, limits).await?;
    let archive = download::fetch(
        &client,
        download::ARCHIVE_URL,
        limits.max_archive_bytes,
        temporary,
        limits,
    )
    .await?;

    Ok(downloaded(entry, archive))
}

/// The national entry of the download feed.
async fn fetch_entry(client: &Client, temporary: &Path, limits: &Limits) -> Result<feed::Entry, Failure> {
    let listing = download::fetch(client, download::FEED_URL, limits.max_feed_bytes, temporary, limits).await?;

    feed::national_entry(BufReader::new(listing.file), limits)
}

/// A downloaded archive as an open file, and which file it is.
fn downloaded(entry: feed::Entry, archive: download::Download) -> (File, Provenance) {
    let provenance = Provenance {
        origin: Origin::Feed {
            entry,
            etag: archive.etag,
            last_modified: archive.last_modified,
            downloaded_at: laravel::now().to_string(),
        },
        bytes: archive.bytes,
        sha256: archive.sha256,
    };

    (archive.file, provenance)
}

fn open_local(path: &Path, limits: &Limits) -> Result<(File, Provenance), Failure> {
    // Asked before opening, because opening a named pipe waits for someone to write to it; and after,
    // because the answer is about the file that was opened.
    let regular = |metadata: Metadata| metadata.is_file().then_some(()).ok_or(Reason::Storage);
    regular(path.metadata()?)?;
    let mut file = File::open(path)?;
    regular(file.metadata()?)?;

    let (bytes, sha256) = digest(&mut file, limits)?;
    file.rewind()?;

    Ok((
        file,
        Provenance {
            origin: Origin::LocalFile,
            bytes,
            sha256,
        },
    ))
}

fn digest(source: &mut impl Read, limits: &Limits) -> Result<(u64, String), Failure> {
    let deadline = Instant::now() + limits.read_time;
    let mut hasher = download::Digest::default();
    let mut buffer = vec![0; 1 << 16];

    loop {
        if Instant::now() >= deadline {
            return Err(Reason::TimeLimit.into());
        }
        let read = source.read(&mut buffer)?;

        if read == 0 {
            return Ok(hasher.finish());
        }

        hasher.update(&buffer[..read]);

        if hasher.bytes() > limits.max_archive_bytes {
            return Err(Reason::FileTooLarge.into());
        }
    }
}

fn read(file: File, limits: &Limits) -> Result<(Tally, u64), Failure> {
    archive::read_member(file, limits, |member| {
        let mut features = gml::Features::open(BufReader::with_capacity(1 << 16, member), limits)?;
        let mut tally = Tally::default();

        for feature in &mut features {
            tally.add(&feature?);
        }
        tally.unrecognised_elements = features.unrecognised_elements();

        Ok(tally)
    })
}

/// How a staged segment or point is found by its source identity: the `identity_hash` of its row.
pub fn feature_key(namespace: &str, local_id: &str) -> [u8; 16] {
    fingerprint(namespace, local_id)
}

/// A name of two parts as 16 bytes, for what a run has to remember of every feature and route: the texts
/// come from the file and there are very many of them, so they are not kept themselves.
fn fingerprint(first: &str, second: &str) -> [u8; 16] {
    // The length keeps where one part ends and the other begins.
    let digest = Sha256::new()
        .chain_update((first.len() as u64).to_le_bytes())
        .chain_update(first)
        .chain_update(second)
        .finalize();

    std::array::from_fn(|at| digest[at])
}

/// Hashing and parsing block their thread.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, Failure> + Send + 'static) -> Result<T, Failure> {
    laravel::task::spawn_blocking(work)
        .await
        .map_err(|_| Failure::from(Reason::Interrupted))?
}

/// Why a run stopped. It carries a code, how far the reader got and, for our own disk and network, what
/// happened: never a name, a label, a coordinate or an identifier out of the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub reason: Reason,
    /// The ordinal (from 1) of the feature being read.
    pub feature: Option<u64>,
    /// The HTTP status, or the kind of the input/output error.
    pub detail: Option<String>,
}

impl Failure {
    pub(crate) fn at_feature(mut self, ordinal: u64) -> Self {
        self.feature.get_or_insert(ordinal);
        self
    }
}

impl From<Reason> for Failure {
    fn from(reason: Reason) -> Self {
        Self {
            reason,
            feature: None,
            detail: None,
        }
    }
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self {
            reason: Reason::Storage,
            feature: None,
            detail: Some(error.kind().to_string()),
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.reason.code())?;

        if let Some(detail) = &self.detail {
            write!(formatter, " ({detail})")?;
        }
        if let Some(feature) = self.feature {
            write!(formatter, " at feature {feature}")?;
        }

        Ok(())
    }
}

impl std::error::Error for Failure {}

macro_rules! reasons {
    ($($(#[$doc:meta])* $variant:ident => $code:literal,)*) => {
        /// The stable reason codes. An operator reads them, and never a name or a coordinate from the file.
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum Reason {
            $($(#[$doc])* $variant,)*
        }

        impl Reason {
            pub fn code(self) -> &'static str {
                match self {
                    $(Self::$variant => $code,)*
                }
            }
        }
    };
}

reasons! {
    Storage => "storage",
    Interrupted => "interrupted",
    RequestFailed => "request_failed",
    HttpStatus => "http_status",
    RedirectRefused => "redirect_refused",
    TooManyRedirects => "too_many_redirects",
    /// The feed or the archive, downloaded or local, is over its ceiling.
    FileTooLarge => "file_too_large",
    DownloadTruncated => "download_truncated",
    TimeLimit => "time_limit",
    FeedInvalid => "feed_invalid",
    FeedEntryMissing => "feed_entry_missing",
    FeedEntryDuplicate => "feed_entry_duplicate",
    FeedUrlRefused => "feed_url_refused",
    ArchiveCorrupt => "archive_corrupt",
    ArchiveMember => "archive_member",
    InflatedTooLarge => "inflated_too_large",
    XmlMalformed => "xml_malformed",
    XmlTruncated => "xml_truncated",
    XmlDoctype => "xml_doctype",
    XmlEntity => "xml_entity",
    XmlEncoding => "xml_encoding",
    XmlExternalReference => "xml_external_reference",
    XmlTokenTooLong => "xml_token_too_long",
    XmlTooDeep => "xml_too_deep",
    SchemaNamespace => "schema_namespace",
    UnexpectedElement => "unexpected_element",
    WrongCrs => "wrong_crs",
    WrongDimension => "wrong_dimension",
    CoordinateInvalid => "coordinate_invalid",
    CoordinateOutOfExtent => "coordinate_out_of_extent",
    /// A feature lies outside the envelope its own file declares.
    CoordinateOutsideEnvelope => "coordinate_outside_envelope",
    TooManyFeatures => "too_many_features",
    TooManyPoints => "too_many_points",
    TooManyMemberships => "too_many_memberships",
    /// The sample's own file gave other numbers than the sample: the reader is wrong.
    ReconciliationDiffers => "reconciliation_differs",
    /// Two features of the file have one identity, so which one to stage is not known.
    DuplicateIdentity => "duplicate_identity",
    /// Another run holds the catalogue, or a write to it is under way.
    Busy => "busy",
    /// The generation to compare with is not there.
    BaselineMissing => "baseline_missing",
    /// The generation to derive or report on is not there.
    GenerationMissing => "generation_missing",
    /// The generation is not derived, or by another version of the rules.
    NotDerived => "not_derived",
    /// The generation has no route of that public id.
    RouteMissing => "route_missing",
    /// The session that held the run's lock is gone, so nothing may be activated.
    LockLost => "lock_lost",
    /// Another activation came between what was decided on and this one.
    Superseded => "superseded",
    /// The catalogue is closed, and only reopening it changes that.
    Closed => "closed",
    /// There is no pin to lift.
    NotPinned => "not_pinned",
    /// There is nothing to reopen.
    NotClosed => "not_closed",
    /// Imports are switched off ([`switches`]), so nothing is fetched or staged.
    ImportsOff => "imports_off",
    /// The switch is off already.
    AlreadyOff => "already_off",
    /// The switch is on already.
    AlreadyOn => "already_on",
    /// There is no active publication.
    NothingPublished => "nothing_published",
    /// There is no earlier published generation to go back to.
    NothingToRollBackTo => "nothing_to_roll_back_to",
    /// The generation was made by rules that this version of the program does not read.
    UnreadableVersion => "unreadable_version",
    /// The generation is or was published, so it is never derived again.
    PublishedGeneration => "published_generation",
    /// What a person must give to be accountable is blank, too long or has a control character.
    ReferenceInvalid => "reference_invalid",
    /// No route identity has that public id.
    IdentityMissing => "identity_missing",
    /// The route has that identity already.
    IdentityUnchanged => "identity_unchanged",
    /// The route is a stretch of nameless segments, told apart by where it lies: there is no key to say anything of.
    RouteWithoutKey => "route_without_key",
    /// There is no identity question of that number.
    QuestionMissing => "question_missing",
    /// The generation the question compares with is not one a candidate can still be compared with: an answer
    /// would count for nothing.
    QuestionStale => "question_stale",
    /// There is less free space than a run needs.
    LowDisk => "low_disk",
    /// The process that ran it ended without finishing.
    Abandoned => "abandoned",
    /// A database call failed; the detail is its SQLSTATE, never its message.
    Database => "database",
}
