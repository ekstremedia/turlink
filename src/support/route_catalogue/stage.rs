//! Staging: one publication written as one complete, immutable generation (`docs/route-catalogue.md`, "Staged
//! generations"). **Nothing here publishes**: that is [`super::publish`]'s, and a visitor sees only what it points at.
//!
//! The file is read on a blocking thread ([`super::collect`]) and written in bounded batches on this one, all in
//! one transaction after the download: a run that fails or is killed leaves no generation behind, only its row in
//! `route_import_attempts`. Identities are assigned at the end ([`super::identity`]), when every route's
//! segments are known, against a baseline generation.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::{self, Display, Formatter};
use std::fs::File;
use std::io::BufReader;
use std::path::Path;
use std::time::Instant;

use laravel::db::{self, FromRow};
use laravel::stream::TryStreamExt;
use serde::Serialize;
use tokio::sync::mpsc;

use super::collect::{Batch, Collected, Collector, bytea, collect};
use super::identity::{
    self, Answer, Assigned, Baseline, Content, Hash16, Known, Members, Resolution, Route, Withdrawn,
};
use super::lock::alone;
use super::report::{Origin, Provenance, Reconciliation, Report, SAMPLE, Tally};
use super::switches::{self, Switch};
use super::{
    ATTRIBUTION, Failure, LICENCE_URL, Limits, Reason, SOURCE, SOURCE_URL, Source, acquire, archive, blocking,
    fingerprint, gather, gml, key, report,
};

/// Changes when the same file would be derived differently, so that a later step knows to stage it again.
pub const PARSER_VERSION: i32 = 2;

/// A staged candidate and what it differs by. Its [`Display`] is the command's status output: counts only.
#[derive(Debug, Clone)]
pub struct Staged {
    pub attempt_id: i64,
    pub generation_id: i64,
    pub baseline_id: Option<i64>,
    /// What was read.
    pub report: Report,
    /// How many of each, by `(subject, kind)` of `route_changes`. Empty without a baseline.
    pub changes: BTreeMap<(String, String), i64>,
    /// Questions of identity that nobody has answered, by kind.
    pub questions: BTreeMap<String, i64>,
    /// Questions answered yes whose route or identity a newer yes has.
    pub yes_not_applied: i64,
    /// `skilting`, `belysning` and `skøytetrase` values that are neither true nor false, stored as NULL.
    pub unknown_flags: u64,
    /// The routes, and how many of them are stretches of nameless segments.
    pub routes: u64,
    pub stretches: u64,
    /// Entries without a name beside two names or more of their number: of no route.
    pub undecided_entries: u64,
}

/// Stages `source` as a new generation. `temporary` is where a download waits. `baseline` is the generation it is
/// compared with: whose identities it may continue, and what its changes are counted from.
pub async fn stage(source: Source, temporary: &Path, limits: Limits, baseline: Option<i64>) -> Result<Staged, Failure> {
    let origin = match source {
        Source::National => "feed",
        Source::File(_) => "file",
    };
    let attempt_id = open_attempt(origin).await?;
    // Taken inside the attempt, so that a busy one is recorded too.
    let outcome = alone(async |_| {
        // Looked at under the lock, which turning the switch takes too.
        if switches::off(Switch::Imports).await.map_err(failure)?.is_some() {
            return Err(Reason::ImportsOff.into());
        }

        attempt(attempt_id, source, temporary, limits, baseline).await
    })
    .await;

    close_attempt(attempt_id, outcome).await
}

/// [`stage`] of an archive that is here already: a sync has looked at its digest first.
pub(super) async fn stage_acquired(
    file: File,
    provenance: Provenance,
    limits: Limits,
    baseline: Option<i64>,
) -> Result<Staged, Failure> {
    let origin = match provenance.origin {
        Origin::Feed { .. } => "feed",
        Origin::LocalFile => "file",
    };
    let attempt_id = open_attempt(origin).await?;
    let outcome = keep(attempt_id, file, provenance, limits, baseline, Instant::now()).await;

    close_attempt(attempt_id, outcome).await
}

async fn open_attempt(origin: &str) -> Result<i64, Failure> {
    db::query!("INSERT INTO route_import_attempts (source, origin) VALUES ({SOURCE}, {origin}) RETURNING id")
        .insert_returning_id()
        .await
        .map_err(failure)?
        .ok_or_else(|| Reason::Database.into())
}

/// Records why an attempt failed; one that was staged has said so in the generation's own transaction.
async fn close_attempt(attempt_id: i64, outcome: Result<Staged, Failure>) -> Result<Staged, Failure> {
    if let Err(error) = &outcome {
        let reason = error.reason.code();
        // The run's own reason is what is answered, even if the database cannot take it any more: the row
        // then stays `running`.
        let _ = db::query!(
            "UPDATE route_import_attempts SET outcome = 'failed', reason = {reason}, finished_at = clock_timestamp()
              WHERE id = {attempt_id}"
        )
        .update()
        .await;
    }

    outcome
}

/// The reason a database call failed, with the SQLSTATE at most: a server's message can quote a value out of
/// the file.
pub(super) fn failure(error: laravel::Error) -> Failure {
    if let Some(failure) = error.downcast_ref::<Failure>() {
        return failure.clone();
    }
    let code = error
        .downcast_ref::<db::DatabaseError>()
        .and_then(|error| error.as_server_error())
        .and_then(|error| error.code.clone());

    Failure {
        detail: code,
        ..Reason::Database.into()
    }
}

async fn attempt(
    attempt_id: i64,
    source: Source,
    temporary: &Path,
    limits: Limits,
    baseline: Option<i64>,
) -> Result<Staged, Failure> {
    let started = Instant::now();
    if let Some(baseline) = baseline {
        require(baseline).await?;
    }
    // Before the transaction: nothing holds one open over HTTP.
    let (file, provenance) = acquire(source, temporary, &limits).await?;

    keep(attempt_id, file, provenance, limits, baseline, started).await
}

/// Records which file it is, and writes its generation.
async fn keep(
    attempt_id: i64,
    file: File,
    provenance: Provenance,
    limits: Limits,
    baseline: Option<i64>,
    started: Instant,
) -> Result<Staged, Failure> {
    record_provenance(attempt_id, &provenance).await.map_err(failure)?;

    db::transaction(async |_| load(attempt_id, file, provenance, limits, baseline, started).await)
        .await
        .map_err(failure)
}

/// Refuses a baseline that is not there, before anything is fetched. One removed after this is refused by the
/// foreign key of the generation.
async fn require(baseline: i64) -> Result<(), Failure> {
    let found = db::query!("SELECT id FROM route_generations WHERE id = {baseline} AND source = {SOURCE}")
        .scalar::<i64>()
        .await
        .map_err(failure)?;

    match found {
        Some(_) => Ok(()),
        None => Err(Reason::BaselineMissing.into()),
    }
}

async fn record_provenance(attempt_id: i64, provenance: &Provenance) -> laravel::Result<()> {
    let sha256 = &provenance.sha256;
    let bytes = provenance.bytes.cast_signed();
    db::query!("UPDATE route_import_attempts SET sha256 = {sha256}, archive_bytes = {bytes} WHERE id = {attempt_id}")
        .update()
        .await?;

    if let Origin::Feed {
        entry,
        etag,
        last_modified,
        downloaded_at,
    } = &provenance.origin
    {
        let (feed_updated, updated, published) = (&entry.feed_updated, &entry.updated, &entry.published);
        db::query!(
            "UPDATE route_import_attempts
                SET feed_updated = {feed_updated}, entry_updated = {updated}, entry_published = {published},
                    etag = {etag}, last_modified = {last_modified}, downloaded_at = {downloaded_at}
              WHERE id = {attempt_id}"
        )
        .update()
        .await?;
    }

    Ok(())
}

/// One writing transaction of the catalogue at a time, so that two cannot mint two identities for one route, derive one
/// generation twice, count the same version of a review or activate past each other. Released with the transaction,
/// however it ends. A run that spans several holds [`super::lock::RunLock`] as well, under another key.
pub(super) async fn hold_alone() -> laravel::Result<()> {
    let alone = db::query!("SELECT pg_try_advisory_xact_lock(hashtextextended({SOURCE}, 0))")
        .scalar::<bool>()
        .await?;

    match alone {
        Some(true) => Ok(()),
        _ => Err(Failure::from(Reason::Busy).into()),
    }
}

/// Everything that happens in the generation's one transaction.
async fn load(
    attempt_id: i64,
    file: File,
    provenance: Provenance,
    limits: Limits,
    baseline_id: Option<i64>,
    started: Instant,
) -> laravel::Result<Staged> {
    hold_alone().await?;

    let sha256 = provenance.sha256.clone();
    let generation = db::query!(
        "INSERT INTO route_generations (source, sha256, parser_version, baseline_id, attribution, licence_url, source_url)
         VALUES ({SOURCE}, {sha256}, {PARSER_VERSION}, {baseline_id}, {ATTRIBUTION}, {LICENCE_URL}, {SOURCE_URL})
         RETURNING id"
    )
    .insert_returning_id()
    .await?
    .ok_or_else(|| Failure::from(Reason::Database))?;

    let mut collected = read_into(generation, file, limits).await?;

    let report = Report {
        provenance,
        inflated_bytes: collected.inflated_bytes,
        tally: std::mem::take(&mut collected.tally),
        duration: started.elapsed(),
        peak_memory: report::peak_memory(),
    };
    if report.reconciliation(&SAMPLE) == Reconciliation::Differs {
        return Err(Failure::from(Reason::ReconciliationDiffers).into());
    }

    // The rows are new to the planner, and the steps below join them.
    db::query!("ANALYZE route_features, route_points, route_groups, route_edges, route_memberships, route_parts")
        .statement()
        .await?;
    gather::gather(generation, &mut collected).await?;
    db::query!(
        "UPDATE route_features f SET coincident = true
           FROM (SELECT line_hash FROM route_features WHERE generation_id = {generation}
                  GROUP BY line_hash HAVING count(*) > 1) d
          WHERE f.generation_id = {generation} AND f.line_hash = d.line_hash"
    )
    .update()
    .await?;

    let (questions, answers_seen) = identify(generation, baseline_id, &collected).await?;
    // Again: which route each is was written just now, and a search joins by it.
    db::query!("ANALYZE route_groups").statement().await?;
    db::query!("INSERT INTO route_candidates (generation_id, answers_seen) VALUES ({generation}, {answers_seen})")
        .insert()
        .await?;
    if let Some(baseline_id) = baseline_id {
        record_changes(generation, baseline_id).await?;
    }
    count(generation, &collected, &report.tally).await?;

    let changes = db::query!(
        "SELECT subject, kind, count(*) AS count FROM route_changes WHERE generation_id = {generation}
          GROUP BY subject, kind"
    )
    .select_as::<ChangeCount>()
    .await?
    .into_iter()
    .map(|row| ((row.subject, row.kind), row.count))
    .collect();

    db::query!(
        "UPDATE route_import_attempts
            SET outcome = 'staged', generation_id = {generation}, finished_at = clock_timestamp()
          WHERE id = {attempt_id}"
    )
    .update()
    .await?;

    Ok(Staged {
        attempt_id,
        generation_id: generation,
        baseline_id,
        report: Report {
            duration: started.elapsed(),
            peak_memory: report::peak_memory(),
            ..report
        },
        changes,
        questions,
        yes_not_applied: yes_not_applied(generation).await?,
        unknown_flags: collected.unknown_flags,
        routes: collected.groups.len() as u64,
        stretches: collected.groups.iter().filter(|group| group.is_stretch).count() as u64,
        undecided_entries: collected.undecided_entries,
    })
}

#[derive(FromRow)]
struct ChangeCount {
    subject: String,
    kind: String,
    count: i64,
}

/// Reads the file on a blocking thread and writes each batch as it comes. The channel holds one, so the
/// reader waits for the writer and memory holds two batches at most.
async fn read_into(generation: i64, file: File, limits: Limits) -> laravel::Result<Collected> {
    let (sender, mut receiver) = mpsc::channel::<Batch>(1);

    let reader = blocking(move || {
        let mut send = |batch| {
            sender
                .blocking_send(batch)
                .map_err(|_| Failure::from(Reason::Interrupted))
        };
        let (collected, inflated_bytes) = archive::read_member(file, &limits, |member| {
            let mut features = gml::Features::open(BufReader::with_capacity(1 << 16, member), &limits)?;
            let mut collector = Collector::default();
            collect(&mut features, &mut collector, &mut send)?;
            let (last, collected) = collector.finish(features.unrecognised_elements());
            send(last)?;

            Ok(collected)
        })?;

        Ok(Collected {
            inflated_bytes,
            ..collected
        })
    });
    // Owns the receiver: a write that fails drops it, which stops the reader at its next batch.
    let writer = async move {
        while let Some(batch) = receiver.recv().await {
            write(generation, batch).await?;
        }

        Ok::<_, laravel::Error>(())
    };

    let (collected, written) = tokio::join!(reader, writer);
    written?;

    Ok(collected?)
}

/// Writes one batch, in the order its foreign keys need.
async fn write(generation: i64, batch: Batch) -> laravel::Result<()> {
    if let Some(rows) = batch.groups {
        db::query!(
            "INSERT INTO route_groups (generation_id, id, family, key_hash, maintainer_key, number_key, name_key)
             SELECT {generation}::bigint, r.id, r.family, r.key_hash, r.maintainer_key, r.number_key, r.name_key
               FROM jsonb_to_recordset({rows}::jsonb)
                 AS r (id int, family smallint, key_hash bytea, maintainer_key text, number_key text, name_key text)"
        )
        .insert()
        .await?;
    }
    if let Some(rows) = batch.features {
        db::query!(
            "INSERT INTO route_features (generation_id, id, identity_hash, namespace, local_id, version, family,
                    captured, updated, marking, signposted, follows, surface, width, traffic, lit, season,
                    facility_number, accessibility_id, grooming, ski_tracks, skating_lane, cleared_width,
                    content_hash, line_hash, line_source)
             SELECT {generation}::bigint, r.id, r.identity_hash, r.namespace, r.local_id, r.version, r.family,
                    r.captured, r.updated, r.marking, r.signposted, r.follows, r.surface, r.width, r.traffic, r.lit,
                    r.season, r.facility_number, r.accessibility_id, r.grooming, r.ski_tracks, r.skating_lane,
                    r.cleared_width, r.content_hash, r.line_hash, r.line_source::geometry
               FROM jsonb_to_recordset({rows}::jsonb)
                 AS r (id int, identity_hash bytea, namespace text, local_id text, version text, family smallint,
                       captured text, updated text, marking text, signposted boolean, follows text, surface text,
                       width text, traffic text, lit boolean, season text, facility_number text,
                       accessibility_id text, grooming text, ski_tracks text, skating_lane boolean,
                       cleared_width text, content_hash bytea, line_hash bytea, line_source text)"
        )
        .insert()
        .await?;
    }
    if let Some(rows) = batch.parts {
        db::query!(
            "INSERT INTO route_parts (generation_id, feature_id, part, line)
             SELECT {generation}::bigint, r.feature_id, r.part, ST_Transform(r.line::geometry, 4326)
               FROM jsonb_to_recordset({rows}::jsonb) AS r (feature_id int, part smallint, line text)"
        )
        .insert()
        .await?;
    }
    if let Some(rows) = batch.memberships {
        db::query!(
            "INSERT INTO route_memberships (generation_id, feature_id, ordinal, group_id, name, number, maintainer,
                    special_type, grade, route_type, significance, adaptation)
             SELECT {generation}::bigint, r.feature_id, r.ordinal, r.group_id, r.name, r.number, r.maintainer,
                    r.special_type, r.grade, r.route_type, r.significance, r.adaptation
               FROM jsonb_to_recordset({rows}::jsonb)
                 AS r (feature_id int, ordinal smallint, group_id int, name text, number text, maintainer text,
                       special_type text, grade text, route_type text, significance text, adaptation text)"
        )
        .insert()
        .await?;
    }
    if let Some(rows) = batch.edges {
        db::query!(
            "INSERT INTO route_edges (generation_id, group_id, feature_id)
             SELECT {generation}::bigint, r.group_id, r.feature_id
               FROM jsonb_to_recordset({rows}::jsonb) AS r (group_id int, feature_id int)"
        )
        .insert()
        .await?;
    }
    if let Some(rows) = batch.points {
        db::query!(
            "INSERT INTO route_points (generation_id, id, identity_hash, namespace, local_id, version, captured,
                    updated, facility, route_info_id, season, maintainer, facility_number, accessibility_id,
                    content_hash, position_source, position)
             SELECT {generation}::bigint, r.id, r.identity_hash, r.namespace, r.local_id, r.version, r.captured,
                    r.updated, r.facility, r.route_info_id, r.season, r.maintainer, r.facility_number,
                    r.accessibility_id, r.content_hash, r.position_source::geometry,
                    ST_Transform(r.position_source::geometry, 4326)
               FROM jsonb_to_recordset({rows}::jsonb)
                 AS r (id int, identity_hash bytea, namespace text, local_id text, version text, captured text,
                       updated text, facility text, route_info_id text, season text, maintainer text,
                       facility_number text, accessibility_id text, content_hash bytea, position_source text)"
        )
        .insert()
        .await?;
    }

    Ok(())
}

#[derive(FromRow)]
struct KnownRow {
    id: i32,
    identity_id: i64,
    family: i16,
    maintainer_key: String,
    number_key: String,
    name_key: Option<String>,
    is_stretch: bool,
    content_hash: Vec<u8>,
}

/// A row of `route_tombstones`.
#[derive(FromRow)]
struct TombstoneRow {
    identity_id: i64,
    family: i16,
    maintainer_key: String,
    number_key: String,
    name_key: Option<String>,
    is_stretch: bool,
    content_hash: Vec<u8>,
    segments: Vec<u8>,
    withdrawn_in: i64,
}

/// An answer, with what its question was about.
#[derive(FromRow)]
struct AnswerRow {
    id: i64,
    identity_id: i64,
    family: i16,
    maintainer_key: String,
    number_key: String,
    name_key: Option<String>,
    content_hash: Vec<u8>,
    same_route: bool,
}

/// A stored keeper, number or name as [`identity::resolve`] compares them.
fn key_text(text: &str) -> Hash16 {
    fingerprint(text, "")
}

/// What a generation or a tombstone says of a route's number, name and kind.
struct Stored<'a> {
    family: i16,
    maintainer: &'a str,
    number: &'a str,
    name: Option<&'a str>,
    is_stretch: bool,
}

/// A stored route and content, as [`identity::resolve`] compares them.
fn stored_route(stored: &Stored, content: &[u8]) -> Route {
    Route {
        family: stored.family,
        maintainer: key_text(stored.maintainer),
        organisation: key_text(&key::organisation(stored.maintainer)),
        number: key_text(stored.number),
        name: stored.name.map(key_text),
        is_real: !key::is_made_up(stored.number),
        is_stretch: stored.is_stretch,
        content: sized(content),
    }
}

/// The hashes are ours, written with their length.
pub(super) fn sized<const N: usize>(bytes: &[u8]) -> [u8; N] {
    std::array::from_fn(|at| bytes.get(at).copied().unwrap_or_default())
}

/// The baseline as [`identity::resolve`] wants it, with the lines of its segments.
#[derive(Default)]
struct Before {
    baseline: Baseline,
    answers: Vec<Answer>,
    /// What people have corrected of the identities it has, as published, and still holds.
    corrections: Vec<Correction>,
    /// How many answers and corrections there are against it, those that no longer hold too: what a candidate
    /// records as told to it.
    said: i64,
    /// Every segment of the baseline, on a route or not, and its line.
    segments: HashMap<Hash16, Hash16>,
    /// The segments only a withdrawn route has, and their lines.
    remembered: HashMap<Hash16, Hash16>,
}

impl Before {
    /// Adds a withdrawn route. Its segments the baseline does not have are noted with their lines.
    fn remember(&mut self, row: &TombstoneRow) {
        let mut segments = HashSet::new();
        for pair in row.segments.as_chunks::<32>().0 {
            let identity: Hash16 = sized(&pair[..16]);
            segments.insert(identity);
            if !self.segments.contains_key(&identity) {
                self.remembered.insert(identity, sized(&pair[16..]));
            }
        }

        let stored = Stored {
            family: row.family,
            maintainer: &row.maintainer_key,
            number: &row.number_key,
            name: row.name_key.as_deref(),
            is_stretch: row.is_stretch,
        };
        self.baseline.withdrawn.push(Withdrawn {
            identity: row.identity_id,
            route: Members {
                route: stored_route(&stored, &row.content_hash),
                segments,
            },
            withdrawn_in: row.withdrawn_in,
        });
    }
}

/// A row of `route_identity_corrections`: a route by its key, whatever it holds now.
#[derive(FromRow)]
struct CorrectionRow {
    id: i64,
    identity_id: i64,
    family: i16,
    maintainer_key: String,
    number_key: String,
    name_key: Option<String>,
    same_route: bool,
}

#[derive(Debug)]
struct Correction {
    order: i64,
    identity: i64,
    key: identity::Key,
    same: bool,
}

impl Before {
    /// Moves each correction to the route that [`identity::compared`] pairs the corrected one with. A real number that
    /// is one route before and now is that route under whatever name. Of a name under made-up numbers it is the route
    /// on the same ground, so **where none is compared with it, the correction is of no route**: its number may be
    /// another trail's by now.
    ///
    /// Answers, for each route of the candidate that has a name under a made-up number, the identity of the one it is
    /// compared with, which [`super::questions::told`] reads.
    fn follow_corrections(&mut self, candidate: &[Members]) -> Vec<Option<i64>> {
        let compared = identity::compared(candidate, &self.baseline);
        let renamed: HashMap<identity::Key, identity::Key> = candidate
            .iter()
            .zip(&compared)
            .filter_map(|(members, was)| Some(((*was)?.route.route.key()?, members.route.key()?)))
            .collect();
        let batches: HashSet<identity::Key> = self
            .baseline
            .routes
            .iter()
            .filter(|known| known.route.route.is_batch())
            .filter_map(|known| known.route.route.key())
            .collect();
        let pairs = candidate
            .iter()
            .zip(&compared)
            .map(|(members, was)| was.filter(|_| members.route.is_batch()).map(|known| known.identity))
            .collect();
        self.corrections
            .retain_mut(|correction| match renamed.get(&correction.key) {
                Some(&key) => {
                    correction.key = key;
                    true
                }
                None => !batches.contains(&correction.key),
            });

        pairs
    }

    /// The corrections as answers about the candidate's routes: **a correction is of a route, so it holds whatever the
    /// route has come to hold since**, where an answer to a question is about one content.
    fn corrected(&self, candidate: &[Members]) -> Vec<Answer> {
        let at_key: HashMap<identity::Key, Content> = candidate
            .iter()
            .filter_map(|members| Some((members.route.key()?, members.route.content)))
            .collect();

        self.corrections
            .iter()
            .filter_map(|correction| {
                Some(Answer {
                    order: correction.order,
                    identity: correction.identity,
                    key: correction.key,
                    content: *at_key.get(&correction.key)?,
                    same: correction.same,
                })
            })
            .collect()
    }
}

#[derive(FromRow)]
struct MarkRow {
    identity_hash: Vec<u8>,
    line_hash: Vec<u8>,
}

#[derive(FromRow)]
struct EdgeRow {
    group_id: i32,
    identity_hash: Vec<u8>,
}

async fn before(baseline: i64) -> laravel::Result<Before> {
    let mut before = Before::default();
    let mut at = HashMap::new();
    // Streamed, so that the keys' texts are not all held at once.
    let mut routes = db::query!(
        "SELECT id, identity_id, family, maintainer_key, number_key, name_key, is_stretch, content_hash
           FROM route_groups WHERE generation_id = {baseline} ORDER BY id"
    )
    .cursor_as::<KnownRow>();
    while let Some(row) = routes.try_next().await? {
        at.insert(row.id, before.baseline.routes.len());
        let stored = Stored {
            family: row.family,
            maintainer: &row.maintainer_key,
            number: &row.number_key,
            name: row.name_key.as_deref(),
            is_stretch: row.is_stretch,
        };
        before.baseline.routes.push(Known {
            identity: row.identity_id,
            route: Members {
                route: stored_route(&stored, &row.content_hash),
                segments: HashSet::new(),
            },
        });
    }
    drop(routes);

    let mut edges = db::query!(
        "SELECT e.group_id, f.identity_hash
           FROM route_edges e
           JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
          WHERE e.generation_id = {baseline}"
    )
    .cursor_as::<EdgeRow>();
    while let Some(edge) = edges.try_next().await? {
        if let Some(&at) = at.get(&edge.group_id) {
            before.baseline.routes[at]
                .route
                .segments
                .insert(sized(&edge.identity_hash));
        }
    }
    drop(edges);

    let mut segments =
        db::query!("SELECT identity_hash, line_hash FROM route_features WHERE generation_id = {baseline}")
            .cursor_as::<MarkRow>();
    while let Some(segment) = segments.try_next().await? {
        before
            .segments
            .insert(sized(&segment.identity_hash), sized(&segment.line_hash));
    }
    drop(segments);

    let mut withdrawn = db::query!(
        "SELECT identity_id, family, maintainer_key, number_key, name_key, is_stretch, content_hash, segments,
                withdrawn_in
           FROM route_withdrawn_before({baseline}) ORDER BY identity_id"
    )
    .cursor_as::<TombstoneRow>();
    while let Some(row) = withdrawn.try_next().await? {
        before.remember(&row);
    }
    drop(withdrawn);
    before.answers = answers(baseline).await?;
    before.corrections = corrections(baseline).await?;
    before.said = said_against(baseline).await?;

    Ok(before)
}

/// What has been corrected against this baseline and still holds.
async fn corrections(baseline: i64) -> laravel::Result<Vec<Correction>> {
    let rows = db::query!(
        "SELECT id, identity_id, family, maintainer_key, number_key, name_key, same_route
           FROM route_corrections_standing({baseline}) ORDER BY id, identity_id"
    )
    .select_as::<CorrectionRow>()
    .await?;

    Ok(rows
        .into_iter()
        .map(|row| Correction {
            order: row.id,
            identity: row.identity_id,
            key: (
                row.family,
                key_text(&row.maintainer_key),
                key_text(&row.number_key),
                row.name_key.as_deref().map(key_text),
            ),
            same: row.same_route,
        })
        .collect())
}

/// How many answers and corrections there are against a baseline now.
pub(super) async fn said_against(baseline: i64) -> laravel::Result<i64> {
    let said = db::query!(
        "SELECT (SELECT count(*) FROM route_identity_questions q
                   JOIN route_identity_answers a ON a.question_id = q.id WHERE q.baseline_id = {baseline})
              + (SELECT count(*) FROM route_identity_corrections WHERE baseline_id = {baseline})"
    )
    .scalar::<i64>()
    .await?;

    Ok(said.unwrap_or_default())
}

/// What people have answered against this baseline.
async fn answers(baseline: i64) -> laravel::Result<Vec<Answer>> {
    let rows = db::query!(
        "SELECT a.id, q.identity_id, q.family, q.maintainer_key, q.number_key, q.name_key, q.content_hash,
                a.same_route
           FROM route_identity_questions q JOIN route_identity_answers a ON a.question_id = q.id
          WHERE q.baseline_id = {baseline}"
    )
    .select_as::<AnswerRow>()
    .await?;

    Ok(rows
        .into_iter()
        .map(|row| Answer {
            order: row.id,
            identity: row.identity_id,
            // Nothing is asked about a stretch, so every question has a key.
            key: (
                row.family,
                key_text(&row.maintainer_key),
                key_text(&row.number_key),
                row.name_key.as_deref().map(key_text),
            ),
            content: sized(&row.content_hash),
            same: row.same_route,
        })
        .collect())
}

/// The segments of the candidate that take an old identity (by segment id): new ones on exactly the line of one
/// that is gone, so that a publisher that issues new identifiers moves no route. The route of the key that had an
/// old identity takes it first, so that coincident segments stay with their own routes. Each is taken once while
/// there are enough; the segments left over on the line all share the first of its old identities.
fn reissued(collected: &Collected, before: &Before) -> HashMap<u32, Hash16> {
    let segment = |id: u32| &collected.segments[id as usize - 1];
    let now: HashSet<Hash16> = collected.segments.iter().map(|segment| segment.identity).collect();
    let new = |id: u32| {
        let identity = &segment(id).identity;
        !before.segments.contains_key(identity) && !before.remembered.contains_key(identity)
    };

    // The identities that went, by the line they were on: the baseline's first, each part lowest first.
    let mut gone: HashMap<Hash16, Vec<Hash16>> = HashMap::new();
    for lines in [&before.segments, &before.remembered] {
        let mut went: Vec<_> = lines.iter().filter(|(identity, _)| !now.contains(*identity)).collect();
        went.sort_unstable();
        for (identity, line) in went {
            gone.entry(*line).or_default().push(*identity);
        }
    }

    // What each number and name held: in the baseline, then when it was withdrawn. The stretches of a number share
    // one: their ground tells them apart, and a segment is on one of them.
    let mut held: HashMap<_, Vec<&HashSet<Hash16>>> = HashMap::new();
    let baseline = before.baseline.routes.iter().map(|known| &known.route);
    let withdrawn = before.baseline.withdrawn.iter().map(|gone| &gone.route);
    for members in baseline.chain(withdrawn) {
        let Route {
            family,
            maintainer,
            number,
            name,
            ..
        } = members.route;
        held.entry((family, maintainer, number, name))
            .or_default()
            .push(&members.segments);
    }

    // In the order of the keys and of the segments' identities, never the file's.
    let mut routes: Vec<_> = collected.groups.iter().collect();
    routes.sort_by_cached_key(|group| {
        let lowest = group.members.iter().map(|&(id, _)| segment(id).identity).min();

        (group.family as i16, group.maintainer, group.number, group.name, lowest)
    });

    let mut renamed: HashMap<u32, Hash16> = HashMap::new();
    let mut taken: HashSet<Hash16> = HashSet::new();
    for group in routes {
        let Some(held) = held.get(&(group.family as i16, group.maintainer, group.number, group.name)) else {
            continue;
        };
        let mut ids: Vec<u32> = group.members.iter().map(|&(id, _)| id).filter(|&id| new(id)).collect();
        ids.sort_unstable_by_key(|&id| segment(id).identity);
        for id in ids {
            if renamed.contains_key(&id) {
                continue;
            }
            let Some(candidates) = gone.get(&segment(id).line) else {
                continue;
            };
            let own = held.iter().find_map(|segments| {
                candidates
                    .iter()
                    .find(|old| segments.contains(*old) && !taken.contains(*old))
            });
            if let Some(&old) = own {
                taken.insert(old);
                renamed.insert(id, old);
            }
        }
    }

    // The rest take what is left on their line.
    let mut rest: Vec<u32> = (1..=collected.segments.len() as u32)
        .filter(|&id| new(id) && !renamed.contains_key(&id))
        .collect();
    rest.sort_unstable_by_key(|&id| segment(id).identity);
    for id in rest {
        let Some(candidates) = gone.get(&segment(id).line) else {
            continue;
        };
        let old = *candidates
            .iter()
            .find(|old| !taken.contains(*old))
            .unwrap_or(&candidates[0]);
        taken.insert(old);
        renamed.insert(id, old);
    }

    renamed
}

/// Names the remembered segments as the candidate's are named, where new identifiers were issued while their
/// route was away: the baseline then knows the new one, and nothing else ties it to the old. One that went takes
/// a segment on exactly its line, first those no route of the baseline has, so that ground a withdrawn route
/// shared is not taken for its own; of several each takes another while there are enough, and the rest share the
/// last.
fn rename_remembered(collected: &Collected, before: &mut Before, name: impl Fn(u32) -> Hash16) {
    let mut present: HashSet<Hash16> = HashSet::new();
    let mut on_line: HashMap<Hash16, Vec<Hash16>> = HashMap::new();
    let mut lost: HashMap<Hash16, Vec<Hash16>> = HashMap::new();
    let lines: HashSet<Hash16> = before.remembered.values().copied().collect();
    for (id, segment) in (1..).zip(&collected.segments) {
        present.insert(name(id));
        if lines.contains(&segment.line) {
            on_line.entry(segment.line).or_default().push(name(id));
        }
    }
    for (&segment, &line) in before
        .remembered
        .iter()
        .filter(|(segment, _)| !present.contains(*segment))
    {
        lost.entry(line).or_default().push(segment);
    }

    let on_route: HashSet<Hash16> = before
        .baseline
        .routes
        .iter()
        .flat_map(|known| known.route.segments.iter().copied())
        .collect();
    let mut renamed: HashMap<Hash16, Hash16> = HashMap::new();
    for (line, mut segments) in lost {
        let Some(mut names) = on_line.remove(&line) else {
            continue;
        };
        segments.sort_unstable();
        names.sort_unstable_by_key(|name| (on_route.contains(name), *name));
        names.dedup();
        let last = names.len() - 1;
        renamed.extend(
            segments
                .into_iter()
                .enumerate()
                .map(|(at, segment)| (segment, names[at.min(last)])),
        );
    }
    if renamed.is_empty() {
        return;
    }

    for gone in &mut before.baseline.withdrawn {
        gone.route.segments = gone
            .route
            .segments
            .iter()
            .map(|segment| renamed.get(segment).copied().unwrap_or(*segment))
            .collect();
    }
}

/// The candidate's routes, their segments and the remembered ones named alike.
fn members(collected: &Collected, before: &mut Before) -> Vec<Members> {
    let renamed = reissued(collected, before);
    let name = |id: u32| {
        renamed
            .get(&id)
            .copied()
            .unwrap_or(collected.segments[id as usize - 1].identity)
    };
    rename_remembered(collected, before, name);

    collected
        .groups
        .iter()
        .map(|group| {
            // In the order of the segments' own identities, so that the file's order is not part of it.
            let mut held: Vec<(Hash16, Content, Content)> = group
                .members
                .iter()
                .map(|&(id, entries)| {
                    let segment = &collected.segments[id as usize - 1];
                    (segment.identity, segment.content, entries)
                })
                .collect();
            held.sort_unstable();

            Members {
                route: Route {
                    family: group.family as i16,
                    maintainer: group.maintainer,
                    organisation: group.organisation,
                    number: group.number,
                    name: group.name,
                    is_real: group.is_real,
                    is_stretch: group.is_stretch,
                    content: content(&held),
                },
                segments: group.members.iter().map(|&(id, _)| name(id)).collect(),
            }
        })
        .collect()
}

/// A route's canonical hash: which segments, what each is, and what its entries say of the route. An edit to
/// a shared segment therefore changes every route on it.
fn content(held: &[(Hash16, Content, Content)]) -> Content {
    use sha2::{Digest, Sha256};

    let mut digest = Sha256::new();
    for (identity, segment, entries) in held {
        digest.update(identity);
        digest.update(segment);
        digest.update(entries);
    }

    digest.finalize().into()
}

#[derive(Serialize)]
struct MintRow {
    id: u32,
    content_hash: String,
}

#[derive(Serialize)]
struct AssignedRow {
    id: u32,
    identity_id: i64,
    compared_identity_id: Option<i64>,
    content_hash: String,
    feature_count: usize,
}

/// A doubt of [`identity::resolve`], by the route's id in the generation.
#[derive(Serialize)]
struct DoubtRow {
    kind: &'static str,
    identity_id: i64,
    group_id: u32,
    shared_features: usize,
}

#[derive(FromRow)]
struct QuestionCount {
    kind: String,
    count: i64,
}

#[derive(FromRow)]
struct IdentityRow {
    id: i64,
    family: i16,
    key_hash: Vec<u8>,
    content_hash: Vec<u8>,
}

/// Gives every route of the generation its identity, and writes its tombstones and questions. Answers how many
/// wait for a person, by kind, and how many answers and corrections were read.
///
/// **A baseline that another parser read is compared with nothing**: its routes were told apart by other rules, so
/// that none of them is a route here. Nothing of it is withdrawn and nothing is asked. What was said against it is
/// still counted, so that the candidate is not held for answers it cannot use.
async fn identify(
    generation: i64,
    baseline: Option<i64>,
    collected: &Collected,
) -> laravel::Result<(BTreeMap<String, i64>, i64)> {
    let comparable = match baseline {
        Some(baseline) => {
            let parser = db::query!("SELECT parser_version FROM route_generations WHERE id = {baseline}")
                .scalar::<i32>()
                .await?;

            (parser == Some(PARSER_VERSION)).then_some(baseline)
        }
        None => None,
    };
    let mut before = match comparable {
        Some(baseline) => before(baseline).await?,
        None => Before::default(),
    };
    let said = match baseline {
        Some(baseline) => said_against(baseline).await?,
        None => 0,
    };
    let candidate = members(collected, &mut before);
    let compared = before.follow_corrections(&candidate);
    let corrected = before.corrected(&candidate);
    let answers: Vec<Answer> = before.answers.iter().cloned().chain(corrected).collect();
    let mut resolution = identity::resolve(&candidate, &before.baseline, &answers);
    // What a person has corrected is not asked about again.
    resolution.doubts.retain(|doubt| {
        !before.corrections.iter().any(|correction| {
            correction.identity == doubt.from && Some(correction.key) == candidate[doubt.to].route.key()
        })
    });
    let known = before.baseline.identities();
    let identities = mint(generation, collected, &candidate, &resolution.assigned, &known).await?;

    let rows: Vec<AssignedRow> = candidate
        .iter()
        .zip(&identities)
        .zip(&collected.groups)
        .zip(compared)
        .map(|(((route, &identity_id), group), compared_identity_id)| AssignedRow {
            id: group.id,
            identity_id,
            compared_identity_id,
            content_hash: bytea(&route.route.content),
            feature_count: group.members.len(),
        })
        .collect();
    let rows = serde_json::to_string(&rows)?;
    db::query!(
        "UPDATE route_groups g
            SET identity_id = r.identity_id, compared_identity_id = r.compared_identity_id,
                content_hash = r.content_hash, feature_count = r.feature_count
           FROM jsonb_to_recordset({rows}::jsonb)
             AS r (id int, identity_id bigint, compared_identity_id bigint, content_hash bytea, feature_count int)
          WHERE g.generation_id = {generation} AND g.id = r.id"
    )
    .update()
    .await?;

    let Some(baseline) = comparable else {
        // Nothing to have left, or to be in doubt about.
        return Ok((BTreeMap::new(), said));
    };
    write_tombstones(generation, baseline).await?;
    write_questions(generation, baseline, collected, &resolution).await?;

    let waiting = db::query!(
        "SELECT q.kind, count(*) AS count
           FROM route_generation_questions l JOIN route_identity_questions q ON q.id = l.question_id
          WHERE l.generation_id = {generation}
            AND NOT EXISTS (SELECT 1 FROM route_identity_answers a WHERE a.question_id = q.id)
          GROUP BY q.kind"
    )
    .select_as::<QuestionCount>()
    .await?
    .into_iter()
    .map(|row| (row.kind, row.count))
    .collect();

    Ok((waiting, said))
}

/// The identities the baseline holds or has withdrawn, and those published besides, that no route of the generation has:
/// each as the route it last was. A tombstone is a whole copy, so that it does not need the generations before it.
async fn write_tombstones(generation: i64, baseline: i64) -> laravel::Result<()> {
    db::query!(
        "INSERT INTO route_tombstones (generation_id, identity_id, family, maintainer_key, number_key, name_key,
                is_stretch, content_hash, segments, withdrawn_in)
         SELECT {generation}::bigint, gone.*
           FROM (SELECT g.identity_id, g.family, g.maintainer_key, g.number_key, g.name_key, g.is_stretch,
                        g.content_hash, route_segments_of(g.generation_id, g.id), {generation}::bigint
                   FROM route_groups g WHERE g.generation_id = {baseline}
                 UNION ALL
                 SELECT * FROM route_withdrawn_before({baseline})) gone
          WHERE NOT EXISTS (SELECT 1 FROM route_groups c
                             WHERE c.generation_id = {generation} AND c.identity_id = gone.identity_id)"
    )
    .insert()
    .await?;

    Ok(())
}

/// Asks what nobody has been asked against this baseline before, and links the generation to every question about
/// it: its doubts, and those with a yes for exactly one of its routes. Such a yes may have given way to a newer
/// one, and is linked all the same, so that no identity a person confirmed is gone without a word.
async fn write_questions(
    generation: i64,
    baseline: i64,
    collected: &Collected,
    resolution: &Resolution,
) -> laravel::Result<()> {
    let doubts: Vec<DoubtRow> = resolution
        .doubts
        .iter()
        .map(|doubt| DoubtRow {
            kind: doubt.kind.code(),
            identity_id: doubt.from,
            group_id: collected.groups[doubt.to].id,
            shared_features: doubt.shared,
        })
        .collect();
    let rows = serde_json::to_string(&doubts)?;
    db::query!(
        "INSERT INTO route_identity_questions (kind, baseline_id, identity_id, family, key_hash, maintainer_key,
                number_key, name_key, content_hash, shared_features)
         SELECT r.kind, {baseline}::bigint, r.identity_id, g.family, g.key_hash, g.maintainer_key, g.number_key,
                g.name_key, g.content_hash, r.shared_features
           FROM jsonb_to_recordset({rows}::jsonb)
             AS r (kind text, identity_id bigint, group_id int, shared_features int)
           JOIN route_groups g ON g.generation_id = {generation} AND g.id = r.group_id
          ORDER BY g.family, g.key_hash, r.identity_id
         ON CONFLICT DO NOTHING"
    )
    .insert()
    .await?;

    db::query!(
        "INSERT INTO route_generation_questions (generation_id, question_id, group_id)
         SELECT {generation}::bigint, q.id, g.id
           FROM route_identity_questions q
           JOIN route_groups g
             ON g.generation_id = {generation} AND g.family = q.family AND g.key_hash = q.key_hash
            AND g.content_hash = q.content_hash
          WHERE q.baseline_id = {baseline}
            AND ((q.identity_id, g.id) IN (SELECT r.identity_id, r.group_id
                                             FROM jsonb_to_recordset({rows}::jsonb)
                                               AS r (identity_id bigint, group_id int))
                 OR (SELECT a.same_route FROM route_identity_answers a
                      WHERE a.question_id = q.id ORDER BY a.id DESC LIMIT 1))"
    )
    .insert()
    .await?;

    Ok(())
}

/// How many questions of the generation have a yes as their last answer that its route did not get the identity by.
async fn yes_not_applied(generation: i64) -> laravel::Result<i64> {
    let count = db::query!(
        "SELECT count(*)
           FROM route_generation_questions l
           JOIN route_identity_questions q ON q.id = l.question_id
           JOIN route_groups g ON g.generation_id = l.generation_id AND g.id = l.group_id
          WHERE l.generation_id = {generation} AND g.identity_id <> q.identity_id
            AND (SELECT a.same_route FROM route_identity_answers a
                  WHERE a.question_id = q.id ORDER BY a.id DESC LIMIT 1)"
    )
    .scalar::<i64>()
    .await?;

    Ok(count.unwrap_or_default())
}

/// The identity of each route, in order. A route without one gets its own: one the registry has for exactly this
/// key and content ([`identity::own_identity`]), or a new one. The stretches of a number share a `key_hash`, so it
/// is the content that tells them apart.
async fn mint(
    generation: i64,
    collected: &Collected,
    candidate: &[Members],
    assigned: &[Assigned],
    known: &HashSet<i64>,
) -> laravel::Result<Vec<i64>> {
    let mut registry: HashMap<(i16, Hash16, Content), Vec<i64>> = HashMap::new();
    let mut rows = db::query!(
        "SELECT id, family, key_hash, content_hash FROM route_identities WHERE source = {SOURCE} ORDER BY id"
    )
    .cursor_as::<IdentityRow>();
    while let Some(row) = rows.try_next().await? {
        registry
            .entry((row.family, sized(&row.key_hash), sized(&row.content_hash)))
            .or_default()
            .push(row.id);
    }
    drop(rows);

    let mut identities: Vec<Option<i64>> = assigned.iter().map(|assigned| assigned.identity()).collect();
    let mut new = Vec::new();
    for (at, identity) in identities.iter_mut().enumerate() {
        if identity.is_some() {
            continue;
        }
        let (group, content) = (&collected.groups[at], candidate[at].route.content);
        *identity = registry
            .get(&(group.family as i16, group.key, content))
            .and_then(|made| identity::own_identity(made, known));
        if identity.is_none() {
            new.push(MintRow {
                id: group.id,
                content_hash: bytea(&content),
            });
        }
    }

    let new = serde_json::to_string(&new)?;
    let minted: HashMap<(i16, Hash16, Content), i64> = db::query!(
        "INSERT INTO route_identities (source, family, key_hash, maintainer_key, number_key, name_key, content_hash)
         SELECT {SOURCE}::text, g.family, g.key_hash, g.maintainer_key, g.number_key, g.name_key, r.content_hash
           FROM jsonb_to_recordset({new}::jsonb) AS r (id int, content_hash bytea)
           JOIN route_groups g ON g.generation_id = {generation} AND g.id = r.id
          ORDER BY g.family, g.key_hash, r.content_hash
         RETURNING id, family, key_hash, content_hash"
    )
    .insert_returning_all_as::<IdentityRow>()
    .await?
    .into_iter()
    .map(|row| ((row.family, sized(&row.key_hash), sized(&row.content_hash)), row.id))
    .collect();

    identities
        .into_iter()
        .zip(collected.groups.iter().zip(candidate))
        .map(|(identity, (group, members))| {
            identity
                .or_else(|| {
                    minted
                        .get(&(group.family as i16, group.key, members.route.content))
                        .copied()
                })
                .ok_or_else(|| Failure::from(Reason::Database).into())
        })
        .collect()
}

/// What differs from the baseline, into the ledger: segments and points by their source identity, routes by
/// their public one.
async fn record_changes(generation: i64, baseline: i64) -> laravel::Result<()> {
    db::query!(
        "INSERT INTO route_changes (generation_id, baseline_id, subject, kind, namespace, local_id)
         SELECT {generation}::bigint, {baseline}::bigint, 'segment',
                CASE WHEN b.id IS NULL THEN 'added' WHEN c.id IS NULL THEN 'removed' ELSE 'changed' END,
                coalesce(c.namespace, b.namespace), coalesce(c.local_id, b.local_id)
           FROM (SELECT * FROM route_features WHERE generation_id = {generation}) c
           FULL JOIN (SELECT * FROM route_features WHERE generation_id = {baseline}) b
             ON c.identity_hash = b.identity_hash
          WHERE c.id IS NULL OR b.id IS NULL OR c.content_hash <> b.content_hash"
    )
    .insert()
    .await?;
    db::query!(
        "INSERT INTO route_changes (generation_id, baseline_id, subject, kind, namespace, local_id)
         SELECT {generation}::bigint, {baseline}::bigint, 'point',
                CASE WHEN b.id IS NULL THEN 'added' WHEN c.id IS NULL THEN 'removed' ELSE 'changed' END,
                coalesce(c.namespace, b.namespace), coalesce(c.local_id, b.local_id)
           FROM (SELECT * FROM route_points WHERE generation_id = {generation}) c
           FULL JOIN (SELECT * FROM route_points WHERE generation_id = {baseline}) b
             ON c.identity_hash = b.identity_hash
          WHERE c.id IS NULL OR b.id IS NULL OR c.content_hash <> b.content_hash"
    )
    .insert()
    .await?;
    db::query!(
        "INSERT INTO route_changes (generation_id, baseline_id, subject, kind, identity_id)
         SELECT {generation}::bigint, {baseline}::bigint, 'route',
                CASE WHEN b.identity_id IS NOT NULL THEN 'changed'
                     WHEN t.identity_id IS NOT NULL THEN 'restored' ELSE 'added' END,
                c.identity_id
           FROM route_groups c
           LEFT JOIN route_groups b ON b.generation_id = {baseline} AND b.identity_id = c.identity_id
           LEFT JOIN route_withdrawn_before({baseline}) t ON t.identity_id = c.identity_id
          WHERE c.generation_id = {generation} AND (b.identity_id IS NULL OR b.content_hash <> c.content_hash)
         UNION ALL
         SELECT {generation}::bigint, {baseline}::bigint, 'route', 'removed', b.identity_id
           FROM route_groups b
          WHERE b.generation_id = {baseline}
            AND NOT EXISTS (SELECT 1 FROM route_groups c
                             WHERE c.generation_id = {generation} AND c.identity_id = b.identity_id)"
    )
    .insert()
    .await?;

    Ok(())
}

async fn count(generation: i64, collected: &Collected, tally: &Tally) -> laravel::Result<()> {
    let segments = collected.segments.len() as i64;
    let points = i64::from(collected.points);
    let rejected = tally.rejected.values().sum::<u64>().cast_signed();
    let routes = collected.groups.len() as i64;
    let edges = collected.edges.cast_signed();
    let entries = collected.entries.cast_signed();
    let incomplete = collected.incomplete_entries.cast_signed();
    let unknown = collected.unknown_flags.cast_signed();
    db::query!(
        "UPDATE route_generations
            SET segment_count = {segments}, point_count = {points}, rejected_count = {rejected},
                unknown_flag_count = {unknown},
                route_count = {routes}, edge_count = {edges}, entry_count = {entries},
                incomplete_entry_count = {incomplete}
          WHERE id = {generation}"
    )
    .update()
    .await?;

    Ok(())
}

impl Display for Staged {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let tally = &self.report.tally;

        writeln!(
            out,
            "Turrutebasen candidate staged. This run published nothing: no visitor sees a candidate.\n"
        )?;
        writeln!(out, "  attempt          {}", self.attempt_id)?;
        writeln!(out, "  generation       {}", self.generation_id)?;
        match self.baseline_id {
            Some(baseline) => writeln!(out, "  compared with    {baseline}")?,
            None => writeln!(out, "  compared with    nothing: no --against <generation>")?,
        }
        writeln!(out, "  sha256           {}", self.report.provenance.sha256)?;
        writeln!(out, "  source features  {}", tally.source_features)?;
        writeln!(out, "  RuteInfoPunkt    {}", tally.info_points)?;
        writeln!(out, "  rejected         {}", tally.rejected.values().sum::<u64>())?;
        writeln!(out, "  unknown flags    {}", self.unknown_flags)?;

        // A number is what the source calls a route; the routes are counted below.
        writeln!(
            out,
            "\n  {:<6}{:>12}{:>12}{:>12}{:>12}{:>12}",
            "", "segments", "entries", "numbers", "memberships", "incomplete"
        )?;
        for family in gml::Family::ALL {
            let family_tally = tally.family(family);
            writeln!(
                out,
                "  {:<6}{:>12}{:>12}{:>12}{:>12}{:>12}",
                family.name(),
                family_tally.segments,
                family_tally.info_entries,
                family_tally.groups(),
                family_tally.memberships,
                family_tally.incomplete_entries,
            )?;
        }
        writeln!(out, "\n  routes           {}", self.routes)?;
        writeln!(out, "  stretches        {}", self.stretches)?;
        writeln!(out, "  undecided        {}", self.undecided_entries)?;

        writeln!(out, "\nchanges")?;
        if self.changes.is_empty() {
            writeln!(out, "  none recorded")?;
        }
        for ((subject, kind), count) in &self.changes {
            writeln!(out, "  {subject:<8}{kind:<10}{count:>10}")?;
        }
        writeln!(out, "\nidentities to review")?;
        if self.questions.is_empty() {
            writeln!(out, "  none")?;
        }
        for (kind, count) in &self.questions {
            writeln!(out, "  {kind:<20}{count:>8}")?;
        }
        if self.yes_not_applied > 0 {
            writeln!(out, "\nidentities confirmed and not applied")?;
            writeln!(out, "  {:<20}{:>8}", "newer yes first", self.yes_not_applied)?;
        }

        writeln!(out, "\ncost")?;
        writeln!(out, "  duration     {:.1} s", self.report.duration.as_secs_f64())?;
        match self.report.peak_memory {
            Some(bytes) => write!(out, "  peak memory  {:.0} MiB", bytes as f64 / f64::from(1 << 20)),
            None => write!(out, "  peak memory  unknown"),
        }
    }
}
