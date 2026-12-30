//! Publication (`docs/route-catalogue.md`, "Publication"): making one complete generation visible in one step, and
//! taking it back.
//!
//! **A publication is one row and one pointer says which is active.** Rows are only added, and their ids are the
//! publication sequence: it grows with every activation, a rollback too, so that nothing remembered of an older one
//! becomes valid again. Every activation locks the pointer, checks that it still says what was decided on, and moves it
//! in the transaction that adds the row.
//!
//! **Readers ask here and nowhere else**: [`read`] gives the active publication and keeps one snapshot of the database
//! for whatever is asked about it. What can only take away (a suspension, the day a review expires, a closed
//! catalogue, Follow switched off) is read each time and never kept with a publication.

use std::time::Duration;

use laravel::config::app::Environment;
use laravel::db::{self, FromRow, Json};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use laravel::time::civil::Date;
use serde::Deserialize;

use super::derive::DERIVATION_VERSION;
use super::draw::Ceilings;
use super::gates::{Against, Gates, Hold, assess};
use super::lock::{RunLock, alone};
use super::outings::settle;
use super::review::{Lapse, Standing, day, eligibility, is_reference};
use super::stage::{PARSER_VERSION, failure, hold_alone};
use super::tiles;
use super::{Failure, Reason, SOURCE};

/// The versions of the reader and of the rules whose rows this program can serve. A version that is raised stays here
/// for as long as what reads a publication understands its rows: only then can it be rolled back to.
pub const READABLE_PARSERS: [i32; 1] = [PARSER_VERSION];
// 3 lacks only what 4 added in columns that may be empty, and 4 what 5 did: the parts of a route and its bridged gaps.
pub const READABLE_DERIVATIONS: [i32; 3] = [3, 4, DERIVATION_VERSION];

/// The longest one statement of a request about the catalogue may run.
pub const STATEMENT_TIME: Duration = Duration::from_secs(2);

/// What an activation was.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Published,
    /// The same generation with another list of reviews.
    ReviewsChanged,
    RolledBack,
    /// The pin of a rollback was lifted.
    Resumed,
    Closed,
    Reopened,
}

impl Kind {
    /// As `route_publications.kind` keeps it.
    pub fn code(self) -> &'static str {
        match self {
            Self::Published => "published",
            Self::ReviewsChanged => "reviews_changed",
            Self::RolledBack => "rolled_back",
            Self::Resumed => "resumed",
            Self::Closed => "closed",
            Self::Reopened => "reopened",
        }
    }
}

/// What visitors are shown.
#[derive(Debug, Clone, PartialEq)]
pub struct Publication {
    /// Grows with every activation: what a cursor or a revision is bound to.
    pub sequence: i64,
    pub generation_id: i64,
    /// The provider's notice, to be shown with the data.
    pub attribution: String,
    pub licence_url: String,
    pub source_url: String,
    /// When the source says it was made, in the source's own words.
    pub source_updated: Option<String>,
    pub activated_at: Timestamp,
    /// The reviewed outings it serves, in the order they were made. A later version of a review is not among them.
    pub reviews: Vec<PublishedReview>,
    /// The operator has switched off new starts of Follow ([`super::switches`]): no outing may be followed, whatever
    /// its review says. It is apart from `reviews`, which say what may be followed when the switch is on.
    pub follow_off: bool,
}

/// A review a publication serves, and whether its outing may be followed at the moment that was asked about.
#[derive(Debug, Clone, PartialEq)]
pub struct PublishedReview {
    /// The row of `route_outing_outcomes` of the publication's generation.
    pub review_id: i64,
    pub outing: Uuid,
    pub eligibility: Result<(), Lapse>,
}

#[derive(FromRow)]
struct ActiveRow {
    id: i64,
    generation_id: i64,
    parser_version: i32,
    derivation_version: i32,
    attribution: String,
    licence_url: String,
    source_url: String,
    source_updated: Option<String>,
    activated_at: Timestamp,
    reviews: Json<Vec<ReviewJson>>,
    follow_off: bool,
}

#[derive(Deserialize)]
struct ReviewJson {
    review: i64,
    outing: Uuid,
    recheck_on: String,
    judged: bool,
    lapse: Option<String>,
    suspended: bool,
}

/// Only the readable publication id is needed to check many photo targets in one statement.
pub(crate) async fn photo_publication() -> laravel::Result<Option<i64>> {
    let head = db::query!(
        "SELECT p.id,p.parser_version,p.derivation_version
        FROM route_publication_pointer h JOIN route_publications p ON p.id=h.publication_id
        WHERE h.source={SOURCE} AND p.kind<>'closed'"
    )
    .select_one_as::<(i64, i32, i32)>()
    .await?;
    Ok(head
        .filter(|&(_, parser, derivation)| is_readable(parser, derivation))
        .map(|(id, _, _)| id))
}

/// The active publication at a moment, in one statement, or `None` when visitors are shown nothing: nothing was ever
/// published, the catalogue is closed, or this program does not read what made it.
pub async fn active(moment: Timestamp) -> laravel::Result<Option<Publication>> {
    pointed_at(moment, false).await
}

/// As [`active`], and with `also_closed` what a closed catalogue was showing when it was closed.
async fn pointed_at(moment: Timestamp, also_closed: bool) -> laravel::Result<Option<Publication>> {
    let row = db::query!(
        "SELECT p.id, p.generation_id, p.parser_version, p.derivation_version, p.attribution, p.licence_url,
                p.source_url, p.source_updated, p.activated_at,
                coalesce((SELECT jsonb_agg(jsonb_build_object(
                                     'review', r.id, 'outing', o.public_id, 'recheck_on', r.recheck_on,
                                     'judged', c.review_id IS NOT NULL, 'lapse', c.lapse,
                                     'suspended', coalesce((SELECT e.kind = 'suspended' FROM route_outing_events e
                                                             WHERE e.outing_id = o.id ORDER BY e.id DESC LIMIT 1),
                                                           false))
                                 ORDER BY o.id)
                            FROM unnest(p.review_ids) AS listed (id)
                            JOIN route_reviews r ON r.id = listed.id
                            JOIN route_outings o ON o.id = r.outing_id
                            LEFT JOIN route_outing_outcomes c
                              ON c.generation_id = p.generation_id AND c.review_id = r.id),
                         '[]'::jsonb) AS reviews,
                coalesce((SELECT s.is_off FROM route_switch_events s
                           WHERE s.source = h.source AND s.switch = 'follow' ORDER BY s.id DESC LIMIT 1),
                         false) AS follow_off
           FROM route_publication_pointer h
           JOIN route_publications p ON p.id = h.publication_id
           JOIN route_generations g ON g.id = p.generation_id
          WHERE h.source = {SOURCE} AND (p.kind <> 'closed' OR {also_closed})"
    )
    .select_as::<ActiveRow>()
    .await
    .map_err(failure)?
    .pop();
    let today = day(moment);

    Ok(row
        .filter(|row| is_readable(row.parser_version, row.derivation_version))
        .map(|row| Publication {
            sequence: row.id,
            generation_id: row.generation_id,
            attribution: row.attribution,
            licence_url: row.licence_url,
            source_url: row.source_url,
            source_updated: row.source_updated,
            activated_at: row.activated_at,
            reviews: row
                .reviews
                .0
                .into_iter()
                .map(|review| published(review, today))
                .collect(),
            follow_off: row.follow_off,
        }))
}

fn published(review: ReviewJson, today: Date) -> PublishedReview {
    let kept = match (review.judged, review.lapse.as_deref()) {
        (true, None) => Ok(()),
        (true, Some(code)) => Err(Lapse::from_code(code).unwrap_or(Lapse::NotJudged)),
        (false, _) => Err(Lapse::NotJudged),
    };
    // A day that cannot be read has come.
    let standing = Standing {
        recheck_on: review.recheck_on.parse().unwrap_or(today),
        is_suspended: review.suspended,
    };

    PublishedReview {
        review_id: review.review,
        outing: review.outing,
        eligibility: eligibility(kept, standing, today),
    }
}

/// Stops every later statement of the transaction this is called in that runs longer than [`STATEMENT_TIME`]. Such a
/// statement ends as [`ran_out_of_time`](super::search::ran_out_of_time) says.
async fn limit_statements() -> laravel::Result<()> {
    let time = STATEMENT_TIME.as_millis().to_string();
    db::query!("SELECT set_config('statement_timeout', {time}, true)")
        .statement()
        .await
        .map_err(failure)?;

    Ok(())
}

/// Answers one request about the catalogue. **Every query `work` makes sees the database as it was when the
/// publication was read**, whatever is published or pruned meanwhile; it can write nothing. `None` is as in
/// [`active`]. Every statement, that of the publication first among them, is stopped after [`STATEMENT_TIME`].
///
/// Inside a transaction that has made queries already (a test's) the snapshot is that transaction's, and neither
/// of the two holds.
pub async fn read<T>(
    moment: Timestamp,
    work: impl AsyncFnOnce(Option<Publication>) -> laravel::Result<T>,
) -> laravel::Result<T> {
    reading(moment, false, work).await
}

/// As [`read`], for the operator alone and never for a visitor: a closed catalogue answers with what it was showing.
pub async fn read_also_closed<T>(
    moment: Timestamp,
    work: impl AsyncFnOnce(Option<Publication>) -> laravel::Result<T>,
) -> laravel::Result<T> {
    reading(moment, true, work).await
}

async fn reading<T>(
    moment: Timestamp,
    also_closed: bool,
    work: impl AsyncFnOnce(Option<Publication>) -> laravel::Result<T>,
) -> laravel::Result<T> {
    let mut work = Some(work);
    // The snapshot is chosen by the first statement, so that a request costs no round trip to find out.
    let answered = db::transaction(async |tx| {
        tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .statement()
            .await?;
        let work = work.take().ok_or_else(|| Failure::from(Reason::Database))?;
        limit_statements().await?;

        work(pointed_at(moment, also_closed).await?).await
    })
    .await;

    match (answered, work) {
        // The database refused to choose it, and `work` is still to be done.
        (Err(error), Some(work)) if has_begun(&error) => {
            lost_snapshot(&laravel::config().app.env);

            db::transaction(async |_| {
                limit_statements().await?;

                work(pointed_at(moment, also_closed).await?).await
            })
            .await
        }
        (answered, _) => answered,
    }
}

/// Says that a read has no snapshot of its own. Only a test, which runs inside a transaction, is a caller that may.
fn lost_snapshot(environment: &Environment) {
    if *environment != Environment::Testing {
        tracing::warn!("the route catalogue was read inside a transaction that had begun: no snapshot of its own");
    }
}

/// PostgreSQL's `active_sql_transaction`: too late to say how this one reads.
fn has_begun(error: &laravel::Error) -> bool {
    error
        .downcast_ref::<db::DatabaseError>()
        .and_then(|error| error.as_server_error())
        .is_some_and(|error| error.code.as_deref() == Some("25001"))
}

pub(super) fn is_readable(parser: i32, derivation: i32) -> bool {
    READABLE_PARSERS.contains(&parser) && READABLE_DERIVATIONS.contains(&derivation)
}

/// The publication the pointer is on, as whoever changes it sees it: a closed one too.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct Head {
    pub sequence: i64,
    pub kind: String,
    pub generation_id: Option<i64>,
    review_ids: Json<Vec<i64>>,
    pub pinned: bool,
    pub reference: String,
    pub sha256: Option<String>,
    pub parser_version: Option<i32>,
    pub derivation_version: Option<i32>,
    pub attribution: Option<String>,
    pub licence_url: Option<String>,
    pub source_url: Option<String>,
    pub source_updated: Option<String>,
    pub activated_at: Timestamp,
}

impl Head {
    pub fn is_closed(&self) -> bool {
        self.kind == Kind::Closed.code()
    }

    pub fn review_ids(&self) -> &[i64] {
        &self.review_ids.0
    }
}

/// The publication the pointer is on.
pub async fn head() -> laravel::Result<Option<Head>> {
    let head = db::query!(
        "SELECT p.id AS sequence, p.kind, p.generation_id, to_jsonb(p.review_ids) AS review_ids, p.pinned, p.reference,
                p.sha256, p.parser_version, p.derivation_version, p.attribution, p.licence_url, p.source_url,
                p.source_updated, p.activated_at
           FROM route_publication_pointer h JOIN route_publications p ON p.id = h.publication_id
          WHERE h.source = {SOURCE}"
    )
    .select_as::<Head>()
    .await?
    .pop();

    Ok(head)
}

/// What a rollback from `head` goes back to: the last publication before the generation it serves was first shown.
/// Rolling back again therefore goes further back, never forward to what was rolled back from.
pub async fn previous_good(head: &Head) -> laravel::Result<Option<Head>> {
    let generation = head.generation_id;
    let previous = db::query!(
        "SELECT p.id AS sequence, p.kind, p.generation_id, to_jsonb(p.review_ids) AS review_ids, p.pinned, p.reference,
                p.sha256, p.parser_version, p.derivation_version, p.attribution, p.licence_url, p.source_url,
                p.source_updated, p.activated_at
           FROM route_publications p
          WHERE p.source = {SOURCE} AND p.kind <> 'closed' AND p.generation_id IS NOT NULL
            AND p.id < (SELECT min(f.id) FROM route_publications f
                         WHERE f.source = {SOURCE} AND f.generation_id = {generation} AND f.kind <> 'closed')
          ORDER BY p.id DESC LIMIT 1"
    )
    .select_as::<Head>()
    .await?
    .pop();

    Ok(previous)
}

/// A generation that waits for a person or for a pin, and can still be shown.
#[derive(Debug, FromRow)]
pub(super) struct Waiting {
    pub generation_id: i64,
    pub baseline_id: Option<i64>,
    /// How much had been said against its baseline when it was staged.
    pub answers_seen: i64,
}

/// The newest candidate that can still be shown: held against what is active and not refused. Also one that was
/// rolled back from. Before anything is published there is no active generation to have been compared with, and
/// **one that a run has told of goes before one a person only tried to publish**.
pub(super) async fn waiting(active: Option<i64>) -> laravel::Result<Option<Waiting>> {
    let waiting = db::query!(
        "SELECT c.generation_id, g.baseline_id, c.answers_seen FROM route_candidates c
           JOIN route_generations g ON g.id = c.generation_id
          WHERE g.source = {SOURCE} AND c.assessed_at IS NOT NULL AND cardinality(c.refusals) = 0
            AND ({active}::bigint IS NULL OR (g.baseline_id = {active}::bigint AND g.id <> {active}::bigint))
          ORDER BY ({active}::bigint IS NULL
                    AND EXISTS (SELECT 1 FROM route_sync_runs r
                                 WHERE r.source = g.source AND r.generation_id = g.id)) DESC,
                   c.generation_id DESC
          LIMIT 1"
    )
    .select_as::<Waiting>()
    .await?
    .pop();

    Ok(waiting)
}

/// The candidate that the last run to name one of [`waiting`]'s kind did name: what a person was last told to look
/// at, which need not be the newest.
pub(super) async fn last_told(active: Option<i64>) -> laravel::Result<Option<i64>> {
    db::query!(
        "SELECT c.generation_id FROM route_sync_runs r
           JOIN route_candidates c ON c.generation_id = r.generation_id
           JOIN route_generations g ON g.id = c.generation_id
          WHERE r.source = {SOURCE} AND c.assessed_at IS NOT NULL AND cardinality(c.refusals) = 0
            AND ({active}::bigint IS NULL OR (g.baseline_id = {active}::bigint AND g.id <> {active}::bigint))
          ORDER BY r.id DESC LIMIT 1"
    )
    .scalar::<i64>()
    .await
}

/// The generation that was rolled back from and whose file the next run may publish again, with that file's
/// digest and the reasons it was published over: the last that was ever published, while another is active and no
/// newer file waits.
pub(super) async fn left_behind() -> laravel::Result<Option<(i64, String, Vec<String>)>> {
    let found = db::query!(
        "SELECT last.generation_id, last.sha256, to_jsonb(last.overridden) AS overridden
           FROM (SELECT generation_id, sha256, overridden FROM route_publications
                  WHERE source = {SOURCE} AND kind = 'published' ORDER BY id DESC LIMIT 1) last
           JOIN route_publication_pointer h ON h.source = {SOURCE}
           JOIN route_publications shown ON shown.id = h.publication_id
          WHERE shown.kind <> 'closed' AND shown.generation_id <> last.generation_id
            AND NOT EXISTS (SELECT 1 FROM route_candidates c
                             WHERE c.generation_id > last.generation_id AND c.assessed_at IS NOT NULL
                               AND cardinality(c.refusals) = 0
                               AND NOT EXISTS (SELECT 1 FROM route_publications p
                                                WHERE p.generation_id = c.generation_id))"
    )
    .select()
    .await?
    .pop();

    found
        .map(|row| {
            let overridden: Json<Vec<String>> = row.try_get(2)?;

            Ok((row.try_get(0)?, row.try_get(1)?, overridden.0))
        })
        .transpose()
}

/// What people said against a generation that has been rolled back from. It counts for nothing while another is
/// shown: only a candidate compared with that generation hears it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, FromRow)]
pub struct SetAside {
    pub generation_id: i64,
    /// Questions with an answer.
    pub answers: i64,
    /// Routes with a correction that stands.
    pub corrections: i64,
    /// The generation has been removed, so what was said of it can not count again.
    pub pruned: bool,
}

/// [`SetAside`] for every generation that has been rolled back from since a new one was last published: **last
/// words only**, a question or a route once however often it was spoken of.
pub async fn set_aside() -> laravel::Result<Vec<SetAside>> {
    db::query!(
        "WITH rolled AS (
             SELECT DISTINCT before.generation_id
               FROM route_publications r
               JOIN LATERAL (SELECT generation_id FROM route_publications p
                              WHERE p.source = r.source AND p.id < r.id ORDER BY p.id DESC LIMIT 1) before ON true
              WHERE r.source = {SOURCE} AND r.kind = 'rolled_back'
                AND r.id > coalesce((SELECT max(id) FROM route_publications
                                      WHERE source = {SOURCE} AND kind = 'published'), 0)
                AND before.generation_id IS DISTINCT FROM
                    (SELECT s.generation_id FROM route_publication_pointer h
                       JOIN route_publications s ON s.id = h.publication_id WHERE h.source = {SOURCE}))
         SELECT * FROM (
             SELECT r.generation_id,
                    (SELECT count(DISTINCT q.id) FROM route_identity_questions q
                       JOIN route_identity_answers a ON a.question_id = q.id
                      WHERE q.baseline_id = r.generation_id) AS answers,
                    (SELECT count(DISTINCT (c.family, c.key_hash))
                       FROM route_corrections_standing(r.generation_id) c) AS corrections,
                    NOT EXISTS (SELECT 1 FROM route_generations g WHERE g.id = r.generation_id) AS pruned
               FROM rolled r) said
          WHERE answers > 0 OR corrections > 0
          ORDER BY generation_id"
    )
    .select_as::<SetAside>()
    .await
}

/// The publication to add.
struct Next {
    kind: Kind,
    generation_id: Option<i64>,
    review_ids: Vec<i64>,
    pinned: bool,
    reference: String,
    overridden: Vec<String>,
    source_updated: Option<String>,
}

impl Next {
    /// The same as `head`, under another kind.
    fn again(head: &Head, kind: Kind, reference: &str) -> Self {
        Self {
            kind,
            generation_id: head.generation_id,
            review_ids: head.review_ids().to_vec(),
            pinned: head.pinned,
            reference: reference.to_owned(),
            overridden: Vec::new(),
            source_updated: head.source_updated.clone(),
        }
    }
}

/// Holds the pointer until the transaction ends, and answers what it is on. Activations wait for each other here.
async fn lock_pointer() -> laravel::Result<Option<Head>> {
    db::query!("INSERT INTO route_publication_pointer (source) VALUES ({SOURCE}) ON CONFLICT DO NOTHING")
        .insert()
        .await?;
    db::query!("SELECT publication_id FROM route_publication_pointer WHERE source = {SOURCE} FOR UPDATE")
        .select_one()
        .await?;

    head().await
}

/// Activates `next` in the caller's transaction, **only if what it was decided on is still active and the run still
/// holds its lock**. `after` is the sequence that was decided on, or `None` for nothing.
async fn activate(lock: &RunLock, after: Option<i64>, next: Next) -> laravel::Result<i64> {
    // Written before the pointer is locked, so that closing waits for no more than the switch: the catalogue's lock
    // keeps other writers away, and nothing of it stays unless the activation does.
    if matches!(next.kind, Kind::Published | Kind::RolledBack)
        && let Some(generation) = next.generation_id
    {
        remember_identities(generation).await?;
    }
    let head = lock_pointer().await?;
    // Asked with the pointer held, as late as it can be.
    lock.verify().await?;
    if head.as_ref().map(|head| head.sequence) != after {
        let closed = head.as_ref().is_some_and(Head::is_closed);

        return Err(Failure::from(if closed { Reason::Closed } else { Reason::Superseded }).into());
    }

    add(next).await
}

/// Adds the publication and moves the pointer, which the caller holds.
async fn add(next: Next) -> laravel::Result<i64> {
    let Next {
        kind,
        generation_id,
        review_ids,
        pinned,
        reference,
        overridden,
        source_updated,
    } = next;
    let kind = kind.code();
    let (review_ids, overridden) = (serde_json::to_string(&review_ids)?, serde_json::to_string(&overridden)?);
    let sequence = db::query!(
        "INSERT INTO route_publications (source, kind, generation_id, review_ids, pinned, reference, overridden, sha256,
                parser_version, derivation_version, attribution, licence_url, source_url, source_updated)
         SELECT {SOURCE}::text, {kind}::text, {generation_id}::bigint,
                ARRAY(SELECT v::bigint FROM jsonb_array_elements_text({review_ids}::jsonb) WITH ORDINALITY t (v, nth)
                       ORDER BY nth),
                {pinned}::boolean, {reference}::text,
                ARRAY(SELECT jsonb_array_elements_text({overridden}::jsonb)),
                g.sha256, g.parser_version, d.version, g.attribution, g.licence_url, g.source_url,
                {source_updated}::text
           FROM (SELECT 1) one
           LEFT JOIN route_generations g ON g.id = {generation_id}::bigint
           LEFT JOIN route_derivations d ON d.generation_id = g.id
         RETURNING id"
    )
    .insert_returning_id()
    .await?
    .ok_or_else(|| Failure::from(Reason::Database))?;
    db::query!("UPDATE route_publication_pointer SET publication_id = {sequence} WHERE source = {SOURCE}")
        .update()
        .await?;

    Ok(sequence)
}

/// Keeps every identity of a generation that is shown, as the route it is there, so that a later candidate knows it
/// also when no generation with it is left.
async fn remember_identities(generation: i64) -> laravel::Result<()> {
    db::query!(
        "INSERT INTO route_published_identities AS kept
                (identity_id, generation_id, family, maintainer_key, number_key, name_key, is_stretch, content_hash,
                 segments)
         SELECT g.identity_id, g.generation_id, g.family, g.maintainer_key, g.number_key, g.name_key, g.is_stretch,
                g.content_hash, route_segments_of(g.generation_id, g.id)
           FROM route_groups g WHERE g.generation_id = {generation}
         ON CONFLICT (identity_id) DO UPDATE
            SET generation_id = excluded.generation_id, family = excluded.family,
                maintainer_key = excluded.maintainer_key, number_key = excluded.number_key,
                name_key = excluded.name_key, is_stretch = excluded.is_stretch,
                content_hash = excluded.content_hash, segments = excluded.segments
          WHERE kept.generation_id <> excluded.generation_id"
    )
    .insert()
    .await?;

    Ok(())
}

/// The current version of every outing that has an outcome in a generation, in the order the outings were made.
pub(super) async fn current_reviews(generation: i64) -> laravel::Result<Vec<i64>> {
    db::query!(
        "SELECT r.id FROM route_outings o
           JOIN LATERAL (SELECT id FROM route_reviews r WHERE r.outing_id = o.id ORDER BY r.version DESC LIMIT 1) r
                ON true
           JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id
          ORDER BY o.id"
    )
    .select_as::<i64>()
    .await
}

/// Publishes the active generation again when its outings' current reviews are not the ones it serves. `None` when
/// they are. Nothing is fetched, staged or derived.
pub(super) async fn refresh_reviews(lock: &RunLock, head: &Head, reference: &str) -> Result<Option<i64>, Failure> {
    let Some(generation) = head.generation_id else {
        return Ok(None);
    };

    db::transaction(async |_| {
        // Settled and read under one lock, so that no review comes between.
        hold_alone().await?;
        settle(generation, &Ceilings::default()).await?;
        let review_ids = current_reviews(generation).await?;
        if review_ids == head.review_ids() {
            return Ok(None);
        }
        let next = Next {
            review_ids,
            ..Next::again(head, Kind::ReviewsChanged, reference)
        };

        activate(lock, Some(head.sequence), next).await.map(Some)
    })
    .await
    .map_err(failure)
}

/// What a candidate came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// It is shown now, under this sequence.
    Published(i64),
    /// It is the generation that is shown already.
    Unchanged,
    /// Nothing changed: these reasons stand, and `named` is what an override named, if one was given.
    Held {
        holds: Vec<String>,
        named: Vec<String>,
    },
    /// It can not be published, whatever is said.
    Refused(Vec<String>),
    /// A rollback's pin holds, whatever the candidate is.
    Pinned {
        holds: Vec<String>,
    },
    Closed,
}

/// The candidate that is decided on.
pub(super) struct Proposal<'a> {
    pub generation_id: i64,
    /// When its source says it was made.
    pub source_updated: Option<String>,
    /// The newest such time of what has been accepted, to tell an older publication.
    pub accepted_updated: Option<String>,
    /// The reasons to hold that a person overrides.
    pub overridden: &'a [String],
    pub reference: &'a str,
}

/// Holds a candidate against what is active and, when nothing stands against it, publishes it: all in one transaction
/// under the catalogue's lock, so that no review, answer or other activation comes between.
pub(super) async fn decide(
    lock: &RunLock,
    proposal: Proposal<'_>,
    gates: &Gates,
    moment: Timestamp,
) -> Result<Verdict, Failure> {
    db::transaction(async |_| {
        hold_alone().await?;
        let generation = proposal.generation_id;
        let head = head().await?;
        if head.as_ref().is_some_and(Head::is_closed) {
            return Ok(Verdict::Closed);
        }
        if head.as_ref().is_some_and(|head| head.generation_id == Some(generation)) {
            return Ok(Verdict::Unchanged);
        }
        let derived = db::query!("SELECT version FROM route_derivations WHERE generation_id = {generation}")
            .scalar::<i32>()
            .await?;
        if derived == Some(DERIVATION_VERSION) {
            settle(generation, &Ceilings::default()).await?;
        }
        let against = match &head {
            Some(head) => against(head, &proposal, moment).await?,
            None => None,
        };
        let assessment = assess(generation, against.as_ref(), proposal.source_updated.as_deref(), gates).await?;
        let refusals: Vec<String> = assessment.refusals.iter().map(ToString::to_string).collect();
        let holds: Vec<String> = assessment.holds.iter().map(ToString::to_string).collect();
        record_assessment(generation, &refusals, &holds).await?;

        if !refusals.is_empty() {
            return Ok(Verdict::Refused(refusals));
        }
        if head.as_ref().is_some_and(|head| head.pinned) {
            return Ok(Verdict::Pinned { holds });
        }
        // Exactly the reasons there are: not one that came after it was written, and none that is not there.
        let mut named = proposal.overridden.to_vec();
        named.sort();
        named.dedup();
        let mut stand = holds.clone();
        stand.sort();
        if named != stand {
            return Ok(Verdict::Held { holds, named });
        }

        db::query!("ANALYZE route_identities, route_tombstones, route_outing_outcomes, route_generation_questions")
            .statement()
            .await?;
        let older = named.contains(&Hold::OlderPublication.to_string());
        let next = Next {
            kind: Kind::Published,
            generation_id: Some(generation),
            review_ids: current_reviews(generation).await?,
            pinned: false,
            reference: proposal.reference.to_owned(),
            overridden: named,
            source_updated: proposal.source_updated.clone(),
        };
        let sequence = activate(lock, head.as_ref().map(|head| head.sequence), next).await?;
        // A person has said that this time is the one to go by, however far ahead an earlier one claimed to be.
        if older && let Some(updated) = &proposal.source_updated {
            db::query!("UPDATE route_source_state SET entry_updated = {updated} WHERE source = {SOURCE}")
                .update()
                .await?;
        }

        Ok(Verdict::Published(sequence))
    })
    .await
    .map_err(failure)
}

/// What is active, as a candidate is held against it.
async fn against(head: &Head, proposal: &Proposal<'_>, moment: Timestamp) -> laravel::Result<Option<Against>> {
    let Some(generation_id) = head.generation_id else {
        return Ok(None);
    };
    // As visitors have it, except that nothing is taken away for this program not reading it.
    let today = day(moment);
    let ids = serde_json::to_string(head.review_ids())?;
    let followable = db::query!(
        "SELECT o.public_id FROM jsonb_array_elements_text({ids}::jsonb) AS listed (id)
           JOIN route_reviews r ON r.id = listed.id::bigint
           JOIN route_outings o ON o.id = r.outing_id
           JOIN route_outing_outcomes c ON c.generation_id = {generation_id} AND c.review_id = r.id
          WHERE c.lapse IS NULL AND r.recheck_on > {today}
            AND NOT coalesce((SELECT e.kind = 'suspended' FROM route_outing_events e
                               WHERE e.outing_id = o.id ORDER BY e.id DESC LIMIT 1), false)
          ORDER BY o.id"
    )
    .select_as::<Uuid>()
    .await?;

    Ok(Some(Against {
        generation_id,
        followable,
        source_updated: [&head.source_updated, &proposal.accepted_updated]
            .into_iter()
            .flatten()
            .max()
            .cloned(),
    }))
}

async fn record_assessment(generation: i64, refusals: &[String], holds: &[String]) -> laravel::Result<()> {
    let (refusals, holds) = (serde_json::to_string(refusals)?, serde_json::to_string(holds)?);
    db::query!(
        "INSERT INTO route_candidates (generation_id, answers_seen, refusals, holds, assessed_at)
         SELECT id, 0, ARRAY(SELECT jsonb_array_elements_text({refusals}::jsonb)),
                ARRAY(SELECT jsonb_array_elements_text({holds}::jsonb)), now()
           FROM route_generations WHERE id = {generation}
         ON CONFLICT (generation_id) DO UPDATE
            SET refusals = excluded.refusals, holds = excluded.holds, assessed_at = excluded.assessed_at"
    )
    .insert()
    .await?;

    Ok(())
}

/// Publishes a candidate by hand. `overridden` must be exactly the reasons that hold it, as they were told.
pub async fn publish(
    generation: i64,
    overridden: &[String],
    reference: &str,
    gates: &Gates,
    moment: Timestamp,
) -> Result<Verdict, Failure> {
    accountable(reference)?;

    alone(async |lock| {
        let source_updated = db::query!(
            "SELECT coalesce((SELECT a.entry_updated FROM route_import_attempts a
                               WHERE a.generation_id = g.id ORDER BY a.id DESC LIMIT 1), '')
               FROM route_generations g WHERE g.id = {generation} AND g.source = {SOURCE}"
        )
        .scalar::<String>()
        .await
        .map_err(failure)?
        .ok_or(Reason::GenerationMissing)?;
        let proposal = Proposal {
            generation_id: generation,
            source_updated: Some(source_updated).filter(|time| !time.is_empty()),
            accepted_updated: super::sync::accepted_updated().await.map_err(failure)?,
            overridden,
            reference,
        };
        // As a run does before it decides. A generation that is not derived is left to be refused for that.
        match tiles::make_held(lock, generation).await {
            Err(failure) if failure.reason != Reason::NotDerived => return Err(failure),
            _ => {}
        }

        decide(lock, proposal, gates, moment).await
    })
    .await
}

/// Goes back to the generation that was good before, with the reviews it served, and holds it there until
/// [`resume`]. **A review that has been corrected since is left out**, never served in its old version.
pub async fn rollback(reference: &str) -> Result<i64, Failure> {
    accountable(reference)?;

    alone(async |lock| {
        db::transaction(async |_| {
            hold_alone().await?;
            let head = open_head().await?;
            let target = previous_good(&head)
                .await?
                .ok_or_else(|| Failure::from(Reason::NothingToRollBackTo))?;
            let generation = target.generation_id;
            let there = db::query!("SELECT id FROM route_generations WHERE id = {generation}")
                .scalar::<i64>()
                .await?;
            if there.is_none() {
                return Err(Failure::from(Reason::GenerationMissing).into());
            }
            if !is_readable(
                target.parser_version.unwrap_or_default(),
                target.derivation_version.unwrap_or_default(),
            ) {
                return Err(Failure::from(Reason::UnreadableVersion).into());
            }
            let next = Next {
                review_ids: uncorrected(target.review_ids()).await?,
                pinned: true,
                ..Next::again(&target, Kind::RolledBack, reference)
            };

            activate(lock, Some(head.sequence), next).await
        })
        .await
        .map_err(failure)
    })
    .await
}

/// Those of the reviews that are still the last version of their outing.
async fn uncorrected(review_ids: &[i64]) -> laravel::Result<Vec<i64>> {
    let ids = serde_json::to_string(review_ids)?;

    db::query!(
        "SELECT r.id FROM jsonb_array_elements_text({ids}::jsonb) WITH ORDINALITY AS listed (id, nth)
           JOIN route_reviews r ON r.id = listed.id::bigint
          WHERE NOT EXISTS (SELECT 1 FROM route_reviews newer
                             WHERE newer.outing_id = r.outing_id AND newer.version > r.version)
          ORDER BY listed.nth"
    )
    .select_as::<i64>()
    .await
}

/// The active publication of an open catalogue.
async fn open_head() -> laravel::Result<Head> {
    let head = head().await?.ok_or_else(|| Failure::from(Reason::NothingPublished))?;
    if head.is_closed() {
        return Err(Failure::from(Reason::Closed).into());
    }

    Ok(head)
}

/// Lifts the pin of a rollback. What is shown stays until the next sync publishes, but for a review that has been
/// corrected since.
pub async fn resume(reference: &str) -> Result<i64, Failure> {
    accountable(reference)?;

    alone(async |lock| {
        db::transaction(async |_| {
            hold_alone().await?;
            let head = open_head().await?;
            if !head.pinned {
                return Err(Failure::from(Reason::NotPinned).into());
            }
            let next = Next {
                review_ids: uncorrected(head.review_ids()).await?,
                pinned: false,
                ..Next::again(&head, Kind::Resumed, reference)
            };

            activate(lock, Some(head.sequence), next).await
        })
        .await
        .map_err(failure)
    })
    .await
}

/// Takes the whole catalogue out of view at once. **It waits for no run** (a sync that is under way will find it
/// closed and publish nothing) and deletes nothing.
pub async fn close(reference: &str) -> Result<i64, Failure> {
    accountable(reference)?;

    db::transaction(async |_| {
        let head = lock_pointer().await?;
        if head.as_ref().is_some_and(Head::is_closed) {
            return Err(Failure::from(Reason::Closed).into());
        }
        let next = match &head {
            Some(head) => Next::again(head, Kind::Closed, reference),
            // Closed before anything was published: nothing will be until it is reopened.
            None => Next {
                kind: Kind::Closed,
                generation_id: None,
                review_ids: Vec::new(),
                pinned: false,
                reference: reference.to_owned(),
                overridden: Vec::new(),
                source_updated: None,
            },
        };

        add(next).await
    })
    .await
    .map_err(failure)
}

/// Shows again what was shown when the catalogue was closed, pinned if it was, but for a review that has been
/// corrected since.
pub async fn reopen(reference: &str) -> Result<i64, Failure> {
    accountable(reference)?;

    alone(async |lock| {
        db::transaction(async |_| {
            // No review is stored between looking for newer versions and serving what there is none of.
            hold_alone().await?;
            let head = head()
                .await?
                .filter(Head::is_closed)
                .ok_or_else(|| Failure::from(Reason::NotClosed))?;
            let next = Next {
                review_ids: uncorrected(head.review_ids()).await?,
                ..Next::again(&head, Kind::Reopened, reference)
            };

            activate(lock, Some(head.sequence), next).await
        })
        .await
        .map_err(failure)
    })
    .await
}

/// Fails unless the reference says where a decision can be looked up.
pub fn accountable(reference: &str) -> Result<(), Failure> {
    match is_reference(reference) {
        true => Ok(()),
        false => Err(Reason::ReferenceInvalid.into()),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use laravel::config::app::Environment;
    use tracing::span::{Attributes, Id, Record};
    use tracing::{Event, Level, Metadata, Subscriber};

    use super::lost_snapshot;

    /// Counts the warnings logged on this thread.
    struct Warnings(Arc<AtomicUsize>);

    impl Subscriber for Warnings {
        fn enabled(&self, metadata: &Metadata) -> bool {
            *metadata.level() == Level::WARN
        }

        fn event(&self, _: &Event) {
            self.0.fetch_add(1, Ordering::Relaxed);
        }

        fn new_span(&self, _: &Attributes) -> Id {
            Id::from_u64(1)
        }

        fn record(&self, _: &Id, _: &Record) {}

        fn record_follows_from(&self, _: &Id, _: &Id) {}

        fn enter(&self, _: &Id) {}

        fn exit(&self, _: &Id) {}
    }

    /// The harness starts no test application outside `testing`, so this is asked of the function itself.
    #[test]
    fn a_read_without_its_snapshot_is_logged_outside_tests() {
        let warnings = Arc::new(AtomicUsize::new(0));
        tracing::subscriber::with_default(Warnings(warnings.clone()), || {
            lost_snapshot(&Environment::Testing);
            assert_eq!(warnings.load(Ordering::Relaxed), 0);
            lost_snapshot(&Environment::Local);
            lost_snapshot(&Environment::Production);
        });

        assert_eq!(warnings.load(Ordering::Relaxed), 2);
    }
}
