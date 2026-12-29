//! The height numbers of the saved trips, computed again after their rule changed: once after heights began
//! to be smoothed (`docs/map-screen.md`, R48). Begin with a dry run, which says what would change.
//!
//! ```shell
//! turlink-web trips:recalculate-heights --dry-run
//! turlink-web trips:recalculate-heights
//! ```

use laravel::console::{Console, command};
use laravel::db::{self, FromRow};
use laravel::str::Uuid;

use crate::models::{Heights, Recalculated, Trip};

/// How many saved trips are listed at a time. Their points are read one trip at a time, so this bounds the list
/// alone.
const PAGE: i64 = 100;

/// A saved trip to look at.
#[derive(FromRow)]
struct Saved {
    id: i64,
    uuid: Uuid,
}

/// What a run has seen so far.
#[derive(Default)]
struct Tally {
    saved: u64,
    changed: u64,
    no_points: u64,
    failed: u64,
    /// The ascent of the changed trips together, before and after: a number to hold the run against.
    ascent_before: f64,
    ascent_after: f64,
}

/// Compute ascent, descent, highest and lowest of every saved trip again from its stored points.
///
/// Each trip is one transaction, under the lock its uploads take, so it is safe while the site runs; a trip that
/// fails is named and the others go on. Only trips whose numbers differ are written (and get a new `updated_at`),
/// so running it again changes nothing. **The old numbers are not kept.**
#[command("trips:recalculate-heights")]
pub async fn recalculate_heights(
    /// Write nothing: say which trips would change, and how.
    #[arg(long)]
    dry_run: bool,
    console: &mut Console,
) -> laravel::Result<u8> {
    let mut tally = Tally::default();
    let mut after = 0;
    loop {
        // By id and not by page number: a trip saved or deleted during the run shifts nothing.
        let page = db::query!(
            "SELECT id, uuid FROM trips WHERE ended_at IS NOT NULL AND id > {after} ORDER BY id LIMIT {PAGE}"
        )
        .select_as::<Saved>()
        .await?;
        let Some(last) = page.last() else { break };
        after = last.id;

        for Saved { uuid, .. } in page {
            recalculate(uuid, dry_run, &mut tally, console).await;
        }
    }
    let running = db::query!("SELECT count(*) FROM trips WHERE ended_at IS NULL")
        .select_one_as::<i64>()
        .await?
        .unwrap_or_default();

    summarise(&tally, running, dry_run, console);

    Ok(u8::from(tally.failed > 0))
}

/// One trip: recalculates it, says what changed and counts it. A failure is reported and does not stop the run.
async fn recalculate(uuid: Uuid, dry_run: bool, tally: &mut Tally, console: &mut Console) {
    let found = match Trip::recalculate_heights(uuid, !dry_run).await {
        Ok(found) => found,
        Err(error) => {
            tally.saved += 1;
            tally.failed += 1;
            console.error(format!("{uuid}: {error}"));
            return;
        }
    };
    let differs = found.differs();
    match found {
        Recalculated::Gone => {}
        Recalculated::NoPoints => {
            tally.saved += 1;
            tally.no_points += 1;
        }
        Recalculated::Checked { before, after, cuts } => {
            tally.saved += 1;
            if differs {
                tally.changed += 1;
                tally.ascent_before += before.ascent_m.unwrap_or_default();
                tally.ascent_after += after.ascent_m.unwrap_or_default();
                console.line(line(uuid, before, after, cuts));
            }
        }
    }
}

/// `{uuid}: ascent 412.0 -> 356.2 m, …; 1 shared cut`
fn line(uuid: Uuid, before: Heights, after: Heights, cuts: usize) -> String {
    let metres = |value: Option<f64>| value.map_or_else(|| "-".to_owned(), |value| format!("{value:.1}"));
    let numbers = [
        ("ascent", before.ascent_m, after.ascent_m),
        ("descent", before.descent_m, after.descent_m),
        ("highest", before.highest_m, after.highest_m),
        ("lowest", before.lowest_m, after.lowest_m),
    ]
    .map(|(name, before, after)| format!("{name} {} -> {} m", metres(before), metres(after)))
    .join(", ");
    let cuts = match cuts {
        0 => String::new(),
        1 => "; 1 shared cut".to_owned(),
        more => format!("; {more} shared cuts"),
    };

    format!("{uuid}: {numbers}{cuts}")
}

/// What the run did, after the lines of the trips.
fn summarise(tally: &Tally, running: i64, dry_run: bool, console: &mut Console) {
    let Tally { saved, changed, .. } = *tally;
    if changed > 0 {
        console.line(format!(
            "Ascent of those trips together: {:.0} m -> {:.0} m.",
            tally.ascent_before, tally.ascent_after
        ));
    }
    console.line(match dry_run {
        true => format!("Dry run, nothing was written. Would change {changed} of {saved} saved trips."),
        false => format!("Changed {changed} of {saved} saved trips."),
    });
    match tally.no_points {
        0 => {}
        1 => console.line("1 saved trip has no stored points and was left alone."),
        more => console.line(format!("{more} saved trips have no stored points and were left alone.")),
    }
    match running {
        0 => {}
        1 => console.line("1 trip is still being recorded and was left alone."),
        more => console.line(format!("{more} trips are still being recorded and were left alone.")),
    }
    match tally.failed {
        0 => {}
        1 => console.error("1 trip could not be recalculated. Run the command again."),
        more => console.error(format!(
            "{more} trips could not be recalculated. Run the command again."
        )),
    }
}

/// Populate hourly statistics for existing recordings without changing their sync timestamps.
#[command("trips:add-up-hours")]
pub async fn add_up_hours(
    /// Compare the hours and report the number of trips that need rebuilding without writing.
    #[arg(long)]
    dry_run: bool,
    console: &mut Console,
) -> laravel::Result<u8> {
    let (mut after, mut changed, mut failed) = (0_i64, 0, 0);
    loop {
        let page = db::query!(
            "SELECT id, uuid FROM trips WHERE ended_at IS NOT NULL AND id > {after} ORDER BY id LIMIT {PAGE}"
        )
        .select_as::<Saved>()
        .await?;
        let Some(last) = page.last() else { break };
        after = last.id;
        for saved in page {
            match crate::models::trip_hour::backfill(saved.uuid, dry_run).await {
                Ok(true) => changed += 1,
                Ok(false) => (),
                Err(error) => {
                    failed += 1;
                    console.error(format!("{}: {error}", saved.uuid));
                }
            }
        }
    }
    let verb = if dry_run { "Would update" } else { "Updated" };
    console.line(format!("{verb} {changed} recordings. {failed} failed."));
    Ok(u8::from(failed > 0))
}
