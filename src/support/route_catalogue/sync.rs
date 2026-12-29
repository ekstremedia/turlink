//! `routes:sync`: the whole way from the source to what visitors see (`docs/route-catalogue.md`, "A sync"). Check,
//! fetch, stage, derive, draw the map tiles, then publish, hold or refuse; and prune. It runs as the only writer of the
//! catalogue, from before the first request until the end, and no transaction is open while it talks to the source.
//!
//! **What is shown changes in one place** ([`super::publish`]): a run that fails, is killed or holds its candidate
//! leaves it as it was, and runs cheaply again.

use std::fmt::{self, Display, Formatter};
use std::fs::File;
use std::path::{Path, PathBuf};

use laravel::db::{self, FromRow};
use laravel::time::Timestamp;

use super::derive::{DERIVATION_VERSION, derive};
use super::draw::Ceilings;
use super::gates::Gates;
use super::lock::{RunLock, alone};
use super::prune::{Pruned, prune_held};
use super::publish::{Head, Proposal, Verdict, Waiting, decide, head, left_behind, refresh_reviews, waiting};
use super::report::{Origin, Provenance};
use super::stage::{PARSER_VERSION, failure, said_against, stage_acquired};
use super::switches::{self, Switch};
use super::tiles;
use super::{
    ATTRIBUTION, Failure, LICENCE_URL, Limits, Reason, SOURCE, SOURCE_URL, Source, blocking, download, downloaded,
    fetch_entry, open_local,
};

/// The free space a run wants where it downloads to, unless told otherwise: a generation is under half a gigabyte in
/// the database and about a gigabyte of write-ahead log while it is written.
pub const MIN_FREE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Options {
    pub source: Source,
    pub limits: Limits,
    pub gates: Gates,
    /// Where the archive is downloaded to.
    pub temporary: PathBuf,
    /// Recorded with what this run activates.
    pub reference: String,
    /// A run stops before it asks for anything when there is less free than this.
    pub min_free_bytes: u64,
}

impl Options {
    pub fn new(source: Source, temporary: PathBuf) -> Self {
        Self {
            source,
            limits: Limits::default(),
            gates: Gates::default(),
            temporary,
            reference: "routes:sync".to_owned(),
            min_free_bytes: MIN_FREE_BYTES,
        }
    }
}

/// What a run came to, when nothing went wrong.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Visitors see something new: another generation, or the same with other reviews.
    Published {
        sequence: i64,
        generation_id: i64,
    },
    Unchanged,
    /// A candidate waits for a person, and what is shown is as it was.
    Held {
        generation_id: i64,
        holds: Vec<String>,
    },
    /// A candidate can not be published.
    Refused {
        generation_id: i64,
        refusals: Vec<String>,
    },
    /// A rollback's pin holds. `generation_id` is the candidate there is, if the source has something else.
    Pinned {
        generation_id: Option<i64>,
        holds: Vec<String>,
    },
    /// The catalogue is closed: nothing was asked for.
    Closed,
    /// Imports are switched off: nothing was asked for.
    Off,
}

impl Outcome {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Published { .. } => "published",
            Self::Unchanged => "unchanged",
            Self::Held { .. } => "held",
            Self::Refused { .. } => "refused",
            Self::Pinned { .. } => "pinned",
            Self::Closed => "closed",
            Self::Off => "off",
        }
    }
}

impl Display for Outcome {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        writeln!(out, "outcome: {}", self.code())?;
        match self {
            Self::Published {
                sequence,
                generation_id,
            } => write!(out, "  sequence     {sequence}\n  generation   {generation_id}"),
            Self::Unchanged => write!(out, "  what is shown stays as it is"),
            Self::Held { generation_id, holds } => {
                write!(out, "  generation   {generation_id}")?;
                reasons(out, "held for", holds)?;
                write!(out, "\n  nothing public has changed; publish it with")?;
                write!(out, "\n  routes:publish {generation_id} --reference=…")?;
                holds.iter().try_for_each(|hold| write!(out, " --override={hold}"))?;
                write!(
                    out,
                    "\n  or: make routes-publish generation={generation_id} reference=\"…\" reasons=\""
                )?;
                write!(out, "{}\"", holds.join(" "))
            }
            Self::Refused {
                generation_id,
                refusals,
            } => {
                write!(out, "  generation   {generation_id}")?;
                reasons(out, "refused for", refusals)?;
                write!(out, "\n  nothing public has changed, and nothing overrides this")
            }
            Self::Pinned { generation_id, holds } => {
                if let Some(generation_id) = generation_id {
                    write!(out, "  candidate    {generation_id}")?;
                    reasons(out, "also held", holds)?;
                    writeln!(out)?;
                }
                write!(out, "  a rollback holds what is shown until routes:resume")
            }
            Self::Closed => write!(out, "  closed until routes:reopen; nothing was asked for"),
            Self::Off => write!(out, "  imports are off until routes:imports on; nothing was asked for"),
        }
    }
}

fn reasons(out: &mut Formatter, label: &str, reasons: &[String]) -> fmt::Result {
    reasons
        .iter()
        .try_for_each(|reason| write!(out, "\n  {label:<12} {reason}"))
}

/// The room a run has.
#[derive(Debug, Clone, Copy)]
pub struct Space {
    /// Free where the archive is downloaded to.
    pub free_bytes: u64,
    /// The catalogue's tables and indexes in the database.
    pub catalogue_bytes: u64,
}

impl Display for Space {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        const MIB: u64 = 1024 * 1024;

        write!(
            out,
            "free for downloads {} MiB, catalogue {} MiB",
            self.free_bytes / MIB,
            self.catalogue_bytes / MIB
        )
    }
}

/// Measures [`Space`]. **It only reads**: a download directory that is not there yet is measured where it would be,
/// so that asking for the status as another user leaves nothing of theirs behind.
pub async fn space(temporary: &Path) -> Result<Space, Failure> {
    let directory = temporary.to_owned();
    let free_bytes = blocking(move || {
        let there = directory.ancestors().find(|path| path.exists()).unwrap_or(&directory);
        let system = rustix::fs::statvfs(there).map_err(std::io::Error::from)?;

        Ok(system.f_bavail.saturating_mul(system.f_frsize))
    })
    .await?;
    let catalogue = db::query!(
        "SELECT coalesce(sum(pg_total_relation_size(c.oid)), 0)::bigint
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind = 'r' AND n.nspname = current_schema() AND starts_with(c.relname, 'route_')"
    )
    .scalar::<i64>()
    .await
    .map_err(failure)?;

    Ok(Space {
        free_bytes,
        catalogue_bytes: catalogue.unwrap_or_default().unsigned_abs(),
    })
}

/// A finished run: what it came to, and what was pruned after it.
#[derive(Debug)]
pub struct Synced {
    pub outcome: Result<Outcome, Failure>,
    /// The sequence under which a change of reviews was published, apart from what the source had.
    pub reviews: Option<i64>,
    /// Pruning fails apart from the run: what is shown is as `outcome` says.
    pub pruned: Result<Pruned, Failure>,
}

/// One run. It answers [`Reason::Busy`] at once when another is under way.
pub async fn sync(options: &Options, moment: Timestamp) -> Result<Synced, Failure> {
    alone(async |lock| {
        let run = open_run().await.map_err(failure)?;
        // First, and whatever the source has: a changed review waits neither for a file nor for a held candidate.
        let (reviews, outcome) = match reviewed(lock, options).await {
            Ok(reviews) => {
                let outcome = run_held(lock, options, moment).await;
                let outcome = match (outcome, reviews) {
                    (Ok(Outcome::Unchanged), Some((sequence, generation_id))) => Ok(Outcome::Published {
                        sequence,
                        generation_id,
                    }),
                    (outcome, _) => outcome,
                };

                (reviews.map(|(sequence, _)| sequence), outcome)
            }
            Err(failure) => (None, Err(failure)),
        };
        close_run(run, &outcome).await.map_err(failure)?;
        let pruned = prune_held(lock).await;

        Ok(Synced {
            outcome,
            reviews,
            pruned,
        })
    })
    .await
}

/// The source's own validators of the last accepted run.
#[derive(Debug, FromRow)]
struct Accepted {
    sha256: String,
    entry_updated: Option<String>,
    etag: Option<String>,
    last_modified: Option<String>,
}

async fn accepted() -> laravel::Result<Option<Accepted>> {
    let accepted =
        db::query!("SELECT sha256, entry_updated, etag, last_modified FROM route_source_state WHERE source = {SOURCE}")
            .select_as::<Accepted>()
            .await?
            .pop();

    Ok(accepted)
}

/// The newest time the source has given to anything that was accepted.
pub(super) async fn accepted_updated() -> laravel::Result<Option<String>> {
    Ok(accepted().await?.and_then(|accepted| accepted.entry_updated))
}

/// What the source has now: either what is shown, or a file.
enum Offered {
    /// The server says that the archive is the one that is shown.
    Same,
    File(File, Box<Provenance>),
}

async fn offer(options: &Options, shown: Option<&Head>) -> Result<Offered, Failure> {
    let limits = &options.limits;
    let path = match &options.source {
        Source::National => {
            let client = download::client(limits);
            let entry = fetch_entry(&client, &options.temporary, limits).await?;
            let accepted = accepted().await.map_err(failure)?;
            // Only when the feed says nothing new about the very file that is shown, and the server named it then.
            let since = accepted.as_ref().and_then(|accepted| {
                let shows_it = shown.is_some_and(|head| head.sha256.as_deref() == Some(&accepted.sha256));
                // A feed that gives no time says nothing, so the file is fetched.
                let same_entry = entry.updated.is_some() && accepted.entry_updated == entry.updated;

                (shows_it && same_entry).then(|| {
                    Some(download::Validators {
                        etag: accepted.etag.as_deref()?,
                        last_modified: accepted.last_modified.as_deref()?,
                    })
                })?
            });
            let archive = download::fetch_since(
                &client,
                download::ARCHIVE_URL,
                since,
                limits.max_archive_bytes,
                &options.temporary,
                limits,
            )
            .await?;

            return Ok(match archive {
                None => Offered::Same,
                Some(archive) => {
                    let (file, provenance) = downloaded(entry, archive);

                    Offered::File(file, Box::new(provenance))
                }
            });
        }
        Source::File(path) => path.clone(),
    };
    let limits = limits.clone();
    let (file, provenance) = blocking(move || open_local(&path, &limits)).await?;

    Ok(Offered::File(file, Box::new(provenance)))
}

/// Publishes the active generation again when its reviews have changed: the new sequence, and that generation.
async fn reviewed(lock: &RunLock, options: &Options) -> Result<Option<(i64, i64)>, Failure> {
    let head = head().await.map_err(failure)?;
    // A pin holds everything, and rows made by other rules are not judged by these.
    let Some(head) = head.filter(|head| !head.is_closed() && !head.pinned && is_current(head)) else {
        return Ok(None);
    };
    let sequence = refresh_reviews(lock, &head, &options.reference).await?;

    Ok(sequence.zip(head.generation_id))
}

async fn run_held(lock: &RunLock, options: &Options, moment: Timestamp) -> Result<Outcome, Failure> {
    let head = head().await.map_err(failure)?;
    if head.as_ref().is_some_and(Head::is_closed) {
        return Ok(Outcome::Closed);
    }
    // Under the run's lock, which turning the switch takes too: it stays as it is until the run has ended.
    if switches::off(Switch::Imports).await.map_err(failure)?.is_some() {
        return Ok(Outcome::Off);
    }
    let room = space(&options.temporary).await?;
    if room.free_bytes < options.min_free_bytes {
        return Err(Failure {
            detail: Some(room.to_string()),
            ..Failure::from(Reason::LowDisk)
        });
    }

    // What is shown gets its tiles here when it has none of this version, as after an upgrade.
    let current = head.as_ref().filter(|head| is_current(head));
    if let Some(generation) = current.and_then(|head| head.generation_id) {
        tiles::make_held(lock, generation).await?;
    }

    let shown = match head.as_ref() {
        Some(head) if answers_for_itself(head).await.map_err(failure)? => Some(head),
        _ => None,
    };
    let (file, provenance) = match offer(options, shown).await? {
        Offered::Same => return unchanged(head.as_ref(), None).await,
        Offered::File(file, provenance) => (file, *provenance),
    };
    if shown.is_some_and(|head| head.sha256.as_deref() == Some(&provenance.sha256)) {
        return unchanged(head.as_ref(), Some(&provenance)).await;
    }

    let source_updated = match &provenance.origin {
        Origin::Feed { entry, .. } => entry.updated.clone(),
        Origin::LocalFile => None,
    };
    let active = head.as_ref().and_then(|head| head.generation_id);
    let waiting = waiting(active).await.map_err(failure)?;
    let generation = match reusable(&provenance.sha256, active, waiting.as_ref())
        .await
        .map_err(failure)?
    {
        Some(generation) => generation,
        None => {
            let baseline = match active {
                Some(active) => Some(active),
                None => continued(waiting.as_ref()).await.map_err(failure)?,
            };
            stage_acquired(file, provenance.clone(), options.limits.clone(), baseline)
                .await?
                .generation_id
        }
    };
    derive(generation, Ceilings::default()).await?;
    tiles::make_held(lock, generation).await?;

    let proposal = Proposal {
        generation_id: generation,
        source_updated,
        accepted_updated: accepted_updated().await.map_err(failure)?,
        overridden: &[],
        reference: &options.reference,
    };
    let verdict = decide(lock, proposal, &options.gates, moment).await?;

    Ok(match verdict {
        Verdict::Published(sequence) => {
            remember(&provenance).await.map_err(failure)?;

            Outcome::Published {
                sequence,
                generation_id: generation,
            }
        }
        Verdict::Unchanged => {
            remember(&provenance).await.map_err(failure)?;

            Outcome::Unchanged
        }
        Verdict::Held { holds, .. } => Outcome::Held {
            generation_id: generation,
            holds,
        },
        Verdict::Refused(refusals) => Outcome::Refused {
            generation_id: generation,
            refusals,
        },
        Verdict::Pinned { holds } => Outcome::Pinned {
            generation_id: Some(generation),
            holds,
        },
        Verdict::Closed => Outcome::Closed,
    })
}

/// The source has what is shown.
async fn unchanged(head: Option<&Head>, provenance: Option<&Provenance>) -> Result<Outcome, Failure> {
    if let Some(provenance) = provenance {
        remember(provenance).await.map_err(failure)?;
    }

    Ok(match head {
        Some(head) if head.pinned => Outcome::Pinned {
            generation_id: None,
            holds: Vec::new(),
        },
        _ => Outcome::Unchanged,
    })
}

fn is_current(head: &Head) -> bool {
    head.parser_version == Some(PARSER_VERSION)
        && head.derivation_version == Some(DERIVATION_VERSION)
        && head.attribution.as_deref() == Some(ATTRIBUTION)
        && head.licence_url.as_deref() == Some(LICENCE_URL)
        && head.source_url.as_deref() == Some(SOURCE_URL)
}

/// Whether what is shown answers for its own file: only while the rules and the rights that made it are those of
/// this program, and no identity of it stands corrected, which only another generation can show.
async fn answers_for_itself(head: &Head) -> laravel::Result<bool> {
    let generation = head.generation_id;
    if generation.is_none() || !is_current(head) {
        return Ok(false);
    }
    let corrections = db::query!("SELECT count(*) FROM route_corrections_standing({generation})")
        .scalar::<i64>()
        .await?;

    Ok(corrections.unwrap_or_default() == 0)
}

/// The file that was rolled back from, while the next run would still publish it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Returning {
    /// The run shows that very generation again.
    Generation(i64),
    /// The run takes that generation up: it was published over these reasons, an override is for one publication,
    /// and it is held for those of them that still stand.
    HeldAgain(i64, Vec<String>),
    /// The run stages the file anew: the generation it was published as will not be shown again as it is.
    File(i64),
}

/// What the next run makes of the file that was rolled back from, if the source still has it: **asked as the run
/// asks**. `None` when nothing was rolled back from, a newer file waits, or what is shown is of the same file.
pub async fn returning() -> laravel::Result<Option<Returning>> {
    let Some((generation, sha256, overridden)) = left_behind().await? else {
        return Ok(None);
    };
    let head = head().await?;
    if let Some(head) = &head
        && head.sha256.as_deref() == Some(&sha256)
        && answers_for_itself(head).await?
    {
        return Ok(None);
    }
    let active = head.and_then(|head| head.generation_id);
    let waiting = waiting(active).await?;
    let reused = reusable(&sha256, active, waiting.as_ref()).await?;

    Ok(Some(match reused == Some(generation) {
        true if overridden.is_empty() => Returning::Generation(generation),
        true => Returning::HeldAgain(generation, overridden),
        false => Returning::File(generation),
    }))
}

/// While nothing is shown and a candidate waits, a run keeps to it: that candidate, one compared with it, or one
/// compared with what it was compared with. **A generation staged by hand on something else is a person's to
/// publish**, for nothing that was said so far was said about it.
fn kept_to(active: Option<i64>, waiting: Option<&Waiting>) -> (Option<i64>, Option<i64>) {
    match waiting.filter(|_| active.is_none()) {
        Some(waiting) => (Some(waiting.generation_id), waiting.baseline_id),
        None => (None, None),
    }
}

/// What a candidate was compared with, while something has been said against that which it has not heard: only a
/// generation compared with it again can follow what was said.
async fn unheard(candidate: Option<&Waiting>) -> laravel::Result<Option<i64>> {
    let Some((baseline, seen)) = candidate.and_then(|candidate| Some((candidate.baseline_id?, candidate.answers_seen)))
    else {
        return Ok(None);
    };

    Ok((said_against(baseline).await? > seen).then_some(baseline))
}

/// What a run has to compare with while nothing is published, so that what was said about the candidate that waits
/// is followed: **an answer counts only for the generation it was given against**. That is what the candidate was
/// compared with, while it has not heard it all, or the candidate itself, once something has been said of what was
/// staged by hand against it. `None` when any generation the run keeps to will do ([`kept_to`]).
async fn answered(waiting: Option<&Waiting>) -> laravel::Result<Option<i64>> {
    let older = unheard(waiting).await?;
    let Some(waiting) = waiting else {
        return Ok(older);
    };
    let own = waiting.generation_id;
    if said_against(own).await? == 0 {
        return Ok(older);
    }
    let Some(older) = older else {
        return Ok(Some(own));
    };

    // Both have been spoken about and only one comparison can be made: the last word's. Nothing is published, so
    // there are no corrections.
    db::query!(
        "SELECT q.baseline_id FROM route_identity_answers a
           JOIN route_identity_questions q ON q.id = a.question_id
          WHERE q.baseline_id IN ({older}, {own})
          ORDER BY a.id DESC LIMIT 1"
    )
    .scalar::<i64>()
    .await
}

/// A generation of this very file that was compared with what is shown, by the rules of this program, and has been
/// told everything that has been said since: there is nothing to stage again.
async fn reusable(sha256: &str, active: Option<i64>, waiting: Option<&Waiting>) -> laravel::Result<Option<i64>> {
    let (kept, compared) = kept_to(active, waiting);
    // Once something is shown, only what was compared with it is taken at all.
    let only = match active {
        Some(_) => None,
        None => answered(waiting).await?,
    };

    db::query!(
        "SELECT g.id FROM route_generations g
           JOIN route_candidates c ON c.generation_id = g.id
          WHERE g.source = {SOURCE} AND g.sha256 = {sha256} AND g.parser_version = {PARSER_VERSION}
            AND g.attribution = {ATTRIBUTION} AND g.licence_url = {LICENCE_URL} AND g.source_url = {SOURCE_URL}
            AND ({active}::bigint IS NULL OR g.baseline_id = {active}::bigint)
            AND ({kept}::bigint IS NULL OR g.id = {kept}::bigint OR g.baseline_id = {kept}::bigint
                 OR g.baseline_id = {compared}::bigint)
            AND ({only}::bigint IS NULL OR g.baseline_id = {only}::bigint)
            AND c.answers_seen =
                (SELECT count(*) FROM route_identity_questions q
                   JOIN route_identity_answers a ON a.question_id = q.id WHERE q.baseline_id = g.baseline_id)
              + (SELECT count(*) FROM route_identity_corrections x WHERE x.baseline_id = g.baseline_id)
            AND (NOT EXISTS (SELECT 1 FROM route_publications p WHERE p.generation_id = g.id)
                 OR EXISTS (SELECT 1 FROM route_derivations d
                             WHERE d.generation_id = g.id AND d.version = {DERIVATION_VERSION}))
          ORDER BY g.id DESC LIMIT 1"
    )
    .scalar::<i64>()
    .await
}

/// What a candidate is compared with while nothing is published. The newest generation is continued ([`kept_to`]),
/// so that routes keep their identities between the candidates that reviews are made from, unless something has been
/// said that only a comparison with another can follow ([`answered`]).
async fn continued(waiting: Option<&Waiting>) -> laravel::Result<Option<i64>> {
    if let Some(baseline) = answered(waiting).await? {
        return Ok(Some(baseline));
    }
    let (kept, compared) = kept_to(None, waiting);
    let newest = db::query!(
        "SELECT g.id AS generation_id, g.baseline_id, coalesce(c.answers_seen, 0) AS answers_seen
           FROM route_generations g
           LEFT JOIN route_candidates c ON c.generation_id = g.id
          WHERE g.source = {SOURCE}
            AND ({kept}::bigint IS NULL OR g.id = {kept}::bigint OR g.baseline_id = {kept}::bigint
                 OR g.baseline_id = {compared}::bigint)
          ORDER BY g.id DESC LIMIT 1"
    )
    .select_as::<Waiting>()
    .await?
    .pop();
    // Also while no run has made one wait: one staged by hand, answered about, is compared again.
    if let Some(baseline) = unheard(newest.as_ref()).await? {
        return Ok(Some(baseline));
    }

    Ok(newest.map(|newest| newest.generation_id))
}

/// Keeps what the source called an accepted file. A local file has no such names.
async fn remember(provenance: &Provenance) -> laravel::Result<()> {
    let Origin::Feed {
        entry,
        etag,
        last_modified,
        ..
    } = &provenance.origin
    else {
        return Ok(());
    };
    let (sha256, updated) = (provenance.sha256.as_str(), entry.updated.as_deref());
    let (etag, last_modified) = (etag.as_deref(), last_modified.as_deref());
    // Nothing is written when nothing is other than it was. The time never goes back.
    db::query!(
        "INSERT INTO route_source_state AS kept (source, sha256, entry_updated, etag, last_modified)
         VALUES ({SOURCE}, {sha256}, {updated}, {etag}, {last_modified})
         ON CONFLICT (source) DO UPDATE
            SET sha256 = excluded.sha256, entry_updated = greatest(kept.entry_updated, excluded.entry_updated),
                etag = excluded.etag, last_modified = excluded.last_modified, accepted_at = now()
          WHERE (kept.sha256, kept.entry_updated, kept.etag, kept.last_modified)
                IS DISTINCT FROM
                (excluded.sha256, greatest(kept.entry_updated, excluded.entry_updated), excluded.etag,
                 excluded.last_modified)"
    )
    .insert()
    .await?;

    Ok(())
}

async fn open_run() -> laravel::Result<i64> {
    db::query!("INSERT INTO route_sync_runs (source) VALUES ({SOURCE}) RETURNING id")
        .insert_returning_id()
        .await?
        .ok_or_else(|| Failure::from(Reason::Database).into())
}

async fn close_run(run: i64, outcome: &Result<Outcome, Failure>) -> laravel::Result<()> {
    // A run that found imports off looked at nothing, and is no more a check of the source than a dry run is.
    if matches!(outcome, Ok(Outcome::Off)) {
        db::query!("DELETE FROM route_sync_runs WHERE id = {run}")
            .delete()
            .await?;

        return Ok(());
    }
    let (code, reason, sequence, generation) = match outcome {
        Err(failure) => ("failed", Some(failure.reason.code().to_owned()), None, None),
        Ok(outcome) => {
            let (reason, sequence, generation) = match outcome {
                Outcome::Published {
                    sequence,
                    generation_id,
                } => (None, Some(*sequence), Some(*generation_id)),
                Outcome::Held { generation_id, holds } => (Some(holds.join(" ")), None, Some(*generation_id)),
                Outcome::Refused {
                    generation_id,
                    refusals,
                } => (Some(refusals.join(" ")), None, Some(*generation_id)),
                Outcome::Pinned { generation_id, .. } => (None, None, *generation_id),
                Outcome::Unchanged | Outcome::Closed | Outcome::Off => (None, None, None),
            };

            (outcome.code(), reason, sequence, generation)
        }
    };
    // The clock and not the transaction's start: a publication made after the run has a later time (`routes:status`).
    db::query!(
        "UPDATE route_sync_runs
            SET outcome = {code}, reason = {reason}, publication_id = {sequence}, generation_id = {generation},
                finished_at = clock_timestamp()
          WHERE id = {run}"
    )
    .update()
    .await?;

    Ok(())
}
