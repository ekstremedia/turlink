//! Removing what is no longer needed (`docs/route-catalogue.md`, "Rollback, closing and pruning"): every generation
//! but the active one, the one a rollback goes back to, the newest candidate that can still be published and the one
//! that was compared with.
//! Identities, reviews, events and publications are never touched. **The change ledger keeps the rows of
//! generations that were published or are still there.** A reader that is in the middle of a response keeps seeing the
//! rows it began with.

use std::fmt::{self, Display, Formatter};

use laravel::db;

use super::lock::{RunLock, alone};
use super::publish::{head, last_told, previous_good, waiting};
use super::stage::{failure, hold_alone};
use super::{Failure, Reason, SOURCE};

/// What one pruning did.
#[derive(Debug, Default)]
pub struct Pruned {
    pub kept: Vec<i64>,
    pub removed: Vec<i64>,
    /// Runs and attempts that were never finished, because their process died.
    pub abandoned: u64,
}

impl Display for Pruned {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let list = |ids: &[i64]| match ids {
            [] => "none".to_owned(),
            ids => ids.iter().map(ToString::to_string).collect::<Vec<_>>().join(", "),
        };
        writeln!(out, "pruned")?;
        writeln!(out, "  kept         {}", list(&self.kept))?;
        writeln!(out, "  removed      {}", list(&self.removed))?;

        write!(out, "  abandoned    {}", self.abandoned)
    }
}

/// Prunes, as the only writer of the catalogue.
pub async fn prune() -> Result<Pruned, Failure> {
    alone(async |lock| prune_held(lock).await).await
}

/// [`prune`] in a run that holds the lock already.
pub(super) async fn prune_held(lock: &RunLock) -> Result<Pruned, Failure> {
    db::transaction(async |_| {
        hold_alone().await?;
        // Whoever holds it is the only run: what is still `running` was left by one that is gone.
        lock.verify().await?;
        let abandoned = abandon().await?;

        let head = head().await?;
        let active = head.as_ref().and_then(|head| head.generation_id);
        let mut kept: Vec<i64> = active.into_iter().collect();
        if let Some(head) = &head {
            kept.extend(previous_good(head).await?.and_then(|previous| previous.generation_id));
        }
        // Held, or waiting behind a pin, it can still be shown without staging its file again. **The one it was compared
        // with is kept beside it**: answers are given against that one, and it may have to be compared with again.
        if let Some(candidate) = waiting(active).await? {
            kept.push(candidate.generation_id);
            kept.extend(candidate.baseline_id);
        }
        // What a run has just said it holds is there to be looked at, though something staged by hand is newer.
        kept.extend(last_told(active).await?);
        kept.sort_unstable();
        kept.dedup();

        let list = serde_json::to_string(&kept)?;
        let mut removed = db::query!(
            "DELETE FROM route_generations
              WHERE source = {SOURCE}
                AND id NOT IN (SELECT v::bigint FROM jsonb_array_elements_text({list}::jsonb) AS t (v))
              RETURNING id"
        )
        .select_as::<i64>()
        .await?;
        removed.sort_unstable();
        // What was to be kept may have been removed before, as what a rollback left behind: told is what is there.
        let kept = db::query!("SELECT id FROM route_generations WHERE source = {SOURCE} ORDER BY id")
            .select_as::<i64>()
            .await?;
        // What a candidate that was never shown had changed goes with it: a refused file, for one, is staged again by
        // every run.
        let gone = serde_json::to_string(&removed)?;
        db::query!(
            "DELETE FROM route_changes
              WHERE generation_id IN (SELECT v::bigint FROM jsonb_array_elements_text({gone}::jsonb) AS t (v))
                AND NOT EXISTS (SELECT 1 FROM route_publications p
                                 WHERE p.generation_id = route_changes.generation_id)"
        )
        .delete()
        .await?;

        Ok(Pruned {
            kept,
            removed,
            abandoned,
        })
    })
    .await
    .map_err(failure)
}

async fn abandon() -> laravel::Result<u64> {
    let reason = Reason::Abandoned.code();
    let attempts = db::query!(
        "UPDATE route_import_attempts SET outcome = 'failed', reason = {reason}, finished_at = now()
          WHERE source = {SOURCE} AND outcome = 'running' RETURNING id"
    )
    .select_as::<i64>()
    .await?;
    // A sync closes its own row last: the newest is this run's when it is one.
    let runs = db::query!(
        "UPDATE route_sync_runs SET outcome = 'failed', reason = {reason}, finished_at = now()
          WHERE source = {SOURCE} AND outcome = 'running'
            AND id < (SELECT max(id) FROM route_sync_runs WHERE source = {SOURCE})
          RETURNING id"
    )
    .select_as::<i64>()
    .await?;

    Ok((attempts.len() + runs.len()) as u64)
}
