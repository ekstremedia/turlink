//! The climb of walkers' routes, computed again after drawn lines and files were measured as recordings: their points
//! were given the time 0, so that short climbs were smoothed away. Without `--write` it only says what would change.
//!
//! ```shell
//! turlink-web routes:recalculate-heights
//! turlink-web routes:recalculate-heights --write
//! ```

use laravel::console::{Console, command};
use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use serde_json::Value;

use crate::support::community::{climb, untimed};

/// How many versions are listed at a time. Their lines are read one version at a time, so this bounds the list alone.
const PAGE: i64 = 100;

/// A stored version to look at.
#[derive(FromRow)]
struct Version {
    id: i64,
    route_id: Uuid,
    revision: i64,
}

/// What a run has seen so far.
#[derive(Default)]
struct Tally {
    looked_at: u64,
    changed: u64,
    failed: u64,
}

/// Compute the ascent of every stored version of a route that was drawn, opened from a file or copied again from its
/// line.
///
/// A version whose source is a recorded walk is left alone: its times are not stored with the route. Only `ascent_m` of
/// the snapshot is written, and no time of change, so nothing is reordered and no reviewer is told. It is safe while the
/// site runs, and running it again changes nothing. **The old numbers are not kept.**
#[command("routes:recalculate-heights")]
pub async fn recalculate_heights(
    /// Write the new numbers. Without it nothing is written.
    #[arg(long)]
    write: bool,
    console: &mut Console,
) -> laravel::Result<u8> {
    let mut tally = Tally::default();
    let mut after = 0;
    loop {
        let page = db::query!(
            "SELECT id, route_id, revision FROM contributed_route_versions
              WHERE id > {after} AND metadata->>'source' <> 'walk' ORDER BY id LIMIT {PAGE}"
        )
        .select_as::<Version>()
        .await?;
        let Some(last) = page.last() else { break };
        after = last.id;

        for Version { id, route_id, revision } in page {
            tally.looked_at += 1;
            match recalculate(id, write).await {
                Ok(None) => {}
                Ok(Some((before, after))) => {
                    tally.changed += 1;
                    console.line(format!(
                        "{route_id} revision {revision}: ascent {} -> {} m",
                        metres(before),
                        metres(after)
                    ));
                }
                Err(error) => {
                    tally.failed += 1;
                    console.error(format!("{route_id} revision {revision}: {error}"));
                }
            }
        }
    }
    let recorded = db::query!("SELECT count(*) FROM contributed_route_versions WHERE metadata->>'source' = 'walk'")
        .select_one_as::<i64>()
        .await?
        .unwrap_or_default();

    summarise(&tally, recorded, write, console);

    Ok(u8::from(tally.failed > 0))
}

/// One version: the stored and the new ascent when they differ, with the new one written if `write`. The line of a
/// stored version never changes, so nothing has to be locked.
async fn recalculate(id: i64, write: bool) -> laravel::Result<Option<(Option<f64>, Option<f64>)>> {
    // A version that was erased between the list and its turn is nothing to do.
    let Some(snapshot) = db::query!("SELECT snapshot FROM contributed_route_versions WHERE id = {id}")
        .scalar::<Value>()
        .await?
    else {
        return Ok(None);
    };
    let segments: Vec<Vec<(f64, f64, Option<f64>)>> = serde_json::from_value(snapshot["segments"].clone())?;
    let before = snapshot["ascent_m"].as_f64();
    let after = climb(&untimed(&segments), snapshot["finish"].as_str().unwrap_or_default());
    let same = match (before, after) {
        (Some(before), Some(after)) => (before - after).abs() < 1e-6,
        (before, after) => before == after,
    };
    if same {
        return Ok(None);
    }
    if write {
        let ascent = serde_json::to_string(&after)?;
        db::query!(
            "UPDATE contributed_route_versions SET snapshot = jsonb_set(snapshot, '{{ascent_m}}', {ascent}::jsonb)
              WHERE id = {id}"
        )
        .update()
        .await?;
    }

    Ok(Some((before, after)))
}

/// A height as the lines write it, `-` for none.
fn metres(value: Option<f64>) -> String {
    value.map_or_else(|| "-".to_owned(), |value| format!("{value:.1}"))
}

/// What the run did, after the lines of the versions.
fn summarise(tally: &Tally, recorded: i64, write: bool, console: &mut Console) {
    let Tally {
        looked_at,
        changed,
        failed,
    } = *tally;
    console.line(match write {
        true => format!("Changed {changed} of {looked_at} versions."),
        false => format!("Dry run, nothing was written. Would change {changed} of {looked_at} versions."),
    });
    match recorded {
        0 => {}
        1 => console.line("1 version of a recorded walk was left alone."),
        more => console.line(format!("{more} versions of recorded walks were left alone.")),
    }
    if failed > 0 {
        console.error(format!(
            "{failed} of the versions could not be recalculated. Run the command again."
        ));
    }
}
