//! What viewers see of a walk that is shared live: a copy made for display, with only the points the recording device
//! has approved. The simplified trail is kept in chunks (`live_chunks`), and the last position on the walk's row of
//! `live_sources`.
//!
//! Everything that writes here holds the lock on the trip's row. New points rewrite at most the last chunk and add
//! their own, so the work of a batch does not grow with the walk.

use laravel::db::{self, FromRow};
use serde_json::{Value, json};
use turlink_core::{Fix, importance, keep_above};

use super::{ApiToken, StoredFix, Trip, public_walk};

/// How many point numbers one chunk covers.
const WIDTH: i32 = 256;

/// Deletes the display of walks whose sharing has run out. The recorder can still upload and confirm again. The
/// audience, the deadlines and `expiry_pending` stay, because the job that tells viewers of the end needs them.
pub(crate) async fn forget_expired() -> laravel::Result<()> {
    // Only a few walks are locked at a time. One that is busy is skipped until the next run.
    const BATCH: i64 = 32;
    loop {
        let full = db::transaction(async |_| {
            let walks = db::query!(
                "SELECT t.id FROM live_sources s JOIN trips t ON t.id = s.trip_id
                  WHERE s.eligible IS NOT NULL AND least(s.source_until, s.grant_until) <= statement_timestamp()
                  ORDER BY least(s.source_until, s.grant_until), s.trip_id LIMIT {BATCH}
                  FOR UPDATE OF t SKIP LOCKED"
            )
            .select_as::<i64>()
            .await?;
            if walks.is_empty() {
                return Ok(false);
            }
            // The sharing may have been confirmed again, or points uploaded, just before the lock was taken. This second
            // statement reads the deadlines and the chunks together, as they are under the lock.
            db::query!(
                "WITH cleared AS (
                     UPDATE live_sources SET position = NULL, eligible = NULL, eligible_tail = NULL,
                            delta_part = NULL, replace_last = false
                      WHERE trip_id IN ({...walks}) AND least(source_until, grant_until) <= statement_timestamp()
                      RETURNING trip_id
                 )
                 DELETE FROM live_chunks c USING cleared WHERE c.trip_id = cleared.trip_id"
            )
            .delete()
            .await?;
            Ok(walks.len() == BATCH as usize)
        })
        .await?;
        if !full {
            return Ok(());
        }
    }
}

/// What a recorder sends with a batch of points to show that the batch is its own and may be shown live.
#[derive(Default)]
pub(crate) struct Upload {
    /// The secret registered when the trip was created.
    pub secret: Option<String>,
    /// The trip's revision as the server last told this recorder.
    pub revision: Option<String>,
    /// The epoch of the confirmation this batch is shown under. The device sends it only when the batch has passed its
    /// last check against the hidden zones.
    pub epoch: Option<i64>,
    /// The walk was opened for sharing before the device had a position, so its start is provisional and its first
    /// point dates it.
    pub start_at_first_point: bool,
}

/// Turns the points the device has approved (`0-3,8-9`, or `-` for none) into the text of a PostgreSQL
/// `int4multirange`. `None` when the ranges are malformed, overlap, are out of order or reach past the stored points.
/// They may only be left out for a walk without points.
///
/// The result also holds every number from `next` on. Those points are shown only after [`appended`] has checked the
/// batch they came in.
pub(super) fn ranges(next: i32, eligible: Option<&str>) -> Option<String> {
    use std::fmt::Write;
    let mut result = String::from("{");
    let mut after = 0;
    let text = eligible.or_else(|| (next == 0).then_some("-"))?;
    if text != "-" {
        for pair in text.split(',') {
            let (left, right) = pair.split_once('-')?;
            if !left.bytes().chain(right.bytes()).all(|c| c.is_ascii_digit()) {
                return None;
            }
            let (from, to) = (left.parse::<i32>().ok()?, right.parse::<i32>().ok()?);
            if from < after || to < from || to >= next {
                return None;
            }
            after = to + 1;
            write!(result, "[{from},{after}),").ok()?;
        }
    }
    write!(result, "[{next},)}}").ok()?;
    Some(result)
}

/// Builds the display of a newly confirmed walk from its first point. The confirmation was compared with the trip under
/// the trip's lock, so `eligible` speaks of exactly the points stored now, and a later batch can only add to them.
pub(super) async fn seed(trip: &Trip, eligible: &str) -> laravel::Result<()> {
    let id = trip.id;
    let next = trip.next_seq;
    // `eligible` can be large after a long walk with many gaps. A later batch only needs the last chunk and the point
    // before it, so that part is also stored alone and read instead.
    let before = next / WIDTH * WIDTH - 1;
    db::query!(
        "UPDATE live_sources SET eligible = {eligible}::int4multirange, verified_next_seq = {next},
                 eligible_tail = {eligible}::int4multirange * int4multirange(int4range({before}, NULL)),
                 dirty_at = NULL WHERE trip_id = {id}"
    )
    .update()
    .await?;
    project(trip, Change::Seed, next).await
}

/// Whether the display must be built again ([`deleted`]) after the points in `ranges` are deleted. The caller asks
/// before it deletes them. Only a point that is shown matters, because the line is already split where one is hidden.
/// If the sharing is not active, the display is deleted here instead.
pub(super) async fn deleting(trip: &Trip, ranges: &[(i32, i32)]) -> laravel::Result<bool> {
    let (id, next) = (trip.id, trip.next_seq);
    let Some(active) = db::query!(
        "SELECT (verified_next_seq = {next} AND source_until > statement_timestamp()
         AND grant_until > statement_timestamp()) IS TRUE FROM live_sources WHERE trip_id = {id}"
    )
    .scalar::<bool>()
    .await?
    else {
        return Ok(false);
    };
    if !active {
        db::query!(
            "UPDATE live_sources SET position = NULL, eligible = NULL, eligible_tail = NULL,
                   delta_part = NULL, replace_last = false WHERE trip_id = {id}"
        )
        .update()
        .await?;
        db::query!("DELETE FROM live_chunks WHERE trip_id = {id}")
            .delete()
            .await?;
        return Ok(false);
    }
    let cuts = serde_json::to_string(ranges).expect("integer pairs are JSON");
    Ok(db::query!(
        "SELECT EXISTS(SELECT 1 FROM jsonb_array_elements({cuts}::jsonb) r
          JOIN trip_points p ON p.trip_id = {id} AND p.seq BETWEEN (r->>0)::integer AND (r->>1)::integer
          JOIN trips t ON t.id = p.trip_id JOIN live_sources s ON s.trip_id = p.trip_id
         WHERE p.recorded_at BETWEEN t.started_at AND p.received_at AND p.seq <@ s.eligible)"
    )
    .scalar::<bool>()
    .await?
        == Some(true))
}

/// Builds the display again after points were deleted, under the same lock as the trip's new numbers. `recorder_next`
/// stays, because a deletion does not change which number comes next.
pub(super) async fn deleted(trip: &Trip) -> laravel::Result<()> {
    project(trip, Change::Rebuild, trip.next_seq).await
}

/// What a stored batch means for the display.
#[derive(FromRow)]
struct Advance {
    /// The batch is the recorder's own and belongs to the current confirmation: show it.
    extend: bool,
    /// The walk was shown until now. If the batch does not extend the display, the walk is hidden.
    suspend: bool,
}

/// Follows a batch that was just stored. `trip` is the walk as it was before the batch, and `next` the number after it.
///
/// Points are stored with or without a proof, so that a walk is never lost. The proof only decides whether they are
/// shown. A batch without the recorder's secret and last revision also leaves `recorder_next` behind for good. The walk
/// can then not be shared live again, even by a client that knows its `next_seq`.
pub(super) async fn appended(trip: &Trip, next: i32, upload: &Upload) -> laravel::Result<()> {
    let (id, old) = (trip.id, trip.next_seq);
    let hash = upload
        .secret
        .as_deref()
        .filter(|_| upload.revision.as_deref() == Some(&trip.revision()))
        .map(ApiToken::hash);
    let epoch = upload.epoch;
    let state = db::query!(
        "UPDATE live_sources SET recorder_next = CASE WHEN credential_hash = {hash} AND recorder_next = {old}
              THEN {next} ELSE recorder_next END
         WHERE trip_id = {id} AND recorder_next = {old}
         RETURNING (recorder_next = {next} AND {epoch} BETWEEN consent_epoch AND epoch AND verified_next_seq = {old}
             AND source_until > statement_timestamp() AND grant_until > statement_timestamp()) IS TRUE AS extend,
             (verified_next_seq = {old} AND source_until > statement_timestamp()
              AND grant_until > statement_timestamp()) IS TRUE AS suspend"
    )
    .select_one_as::<Advance>()
    .await?;
    let Some(state) = state else { return Ok(()) };
    if state.extend {
        project(trip, Change::Append(old), next).await?;
    } else if state.suspend {
        db::query!(
            "UPDATE live_sources SET verified_next_seq = NULL, suspended_at = statement_timestamp(),
                projection_version = projection_version + 1,
                dirty_at = coalesce(dirty_at, statement_timestamp()) WHERE trip_id = {id}"
        )
        .update()
        .await?;
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Change {
    /// The sharing was just confirmed. The caller tells the viewers.
    Seed,
    /// Points were deleted.
    Rebuild,
    /// New points came, from this number on.
    Append(i32),
}

/// Writes the chunks that `change` touches, up to the point before `next`, and the last position. The points are read a
/// page at a time, so that a long walk is never in memory at once. Only the simplified line and one exact fix are
/// stored, with the measurements a public link shows.
async fn project(trip: &Trip, change: Change, next: i32) -> laravel::Result<()> {
    let old = match change {
        Change::Append(old) => old,
        _ => 0,
    };
    let notify = !matches!(change, Change::Seed);
    let append = matches!(change, Change::Append(_));
    let rebuild = matches!(change, Change::Rebuild);
    let id = trip.id;
    let mask = db::query!("SELECT public_mask FROM live_sources WHERE trip_id = {id}")
        .scalar::<i32>()
        .await?
        .unwrap_or(0);
    let measured = mask & public_walk::MEASURED != 0;
    let part = old / WIDTH;
    let start = part * WIDTH;
    // New points can change only the chunk they begin in. Its old line is kept for a comparison below, so that viewers
    // are not told of a line that looks the same.
    let prior = if old > 0 {
        db::query!("DELETE FROM live_chunks WHERE trip_id = {id} AND part = {part} RETURNING display")
            .scalar::<Value>()
            .await?
    } else {
        None
    };
    let replace = if !notify {
        db::query!("DELETE FROM live_chunks WHERE trip_id = {id}")
            .delete()
            .await?
            > 0
    } else {
        prior.is_some()
    };
    let mut geometry = false;
    let mut latest: Option<StoredFix> = None;
    let mut cursor = start;
    while cursor < next {
        let end = next.min(cursor + WIDTH * 16);
        // The page is read with the point before it, which decides whether its first chunk continues the line. If that
        // point is hidden, deleted or invalid, it is not in the result and the line breaks there.
        let before = cursor - 1;
        let fixes = db::query!(
            "WITH page AS MATERIALIZED (
                SELECT CASE WHEN {old} > 0 THEN eligible_tail
                            ELSE eligible * int4multirange(int4range({before}, {end})) END AS allowed
                FROM live_sources WHERE trip_id = {id})
             SELECT p.seq, (extract(epoch FROM p.recorded_at) * 1000)::bigint AS t, p.lat, p.lon, p.ele, p.new_segment
             FROM trip_points p JOIN trips t ON t.id = p.trip_id CROSS JOIN page
             WHERE p.trip_id = {id} AND p.seq BETWEEN {before} AND {end} - 1 AND p.seq <@ page.allowed
                AND p.recorded_at BETWEEN t.started_at AND p.received_at
             ORDER BY p.seq"
        )
        .select_as::<StoredFix>()
        .await?;
        let mut previous = fixes.first().filter(|f| f.seq == before).map(|f| f.seq);
        let mut predecessor = previous.map(|_| Fix::from(&fixes[0]));
        let mut chunks = Vec::new();
        for group in fixes[usize::from(previous.is_some())..].chunk_by(|a, b| a.seq / WIDTH == b.seq / WIDTH) {
            let first = &group[0];
            let join = !first.new_segment && previous == Some(first.seq - 1);
            let mut line = Vec::with_capacity(group.len());
            for row in group {
                let mut fix = Fix::from(row);
                fix.new_segment |= previous != Some(row.seq - 1);
                previous = Some(row.seq);
                line.push(fix);
            }
            let (measures, graphs) = public_walk::measure(&line, if join { predecessor } else { None }, mask);
            predecessor = line.last().copied();
            let mut segments = Vec::<Vec<[f64; 2]>>::new();
            for i in keep_above(&importance(&line), 5.0) {
                let fix = &line[i];
                if i == 0 || fix.new_segment {
                    segments.push(Vec::new());
                }
                segments
                    .last_mut()
                    .expect("first fix opens a segment")
                    .push([fix.lon, fix.lat]);
            }
            let mut block = json!({"part":first.seq/WIDTH,"display":{"join":join,"segments":segments}});
            if measured {
                block["measures"] = measures;
                block["graphs"] = graphs;
            }
            chunks.push(block);
        }
        // The simplified line can be the same after a deletion. The old and new chunks of the page are compared, also
        // those that are gone, so that a deletion nobody can see does not make viewers fetch the whole trail again.
        if rebuild {
            let first_part = cursor / WIDTH;
            let last_part = (end - 1) / WIDTH;
            let removed = db::query!(
                "WITH removed AS (DELETE FROM live_chunks WHERE trip_id = {id}
                     AND part BETWEEN {first_part} AND {last_part} RETURNING part, display)
                 SELECT coalesce(jsonb_agg(removed ORDER BY part), '[]'::jsonb) FROM removed"
            )
            .scalar::<Value>()
            .await?;
            geometry |= removed.as_ref().and_then(Value::as_array) != Some(&chunks);
        } else if !chunks.is_empty() {
            geometry |= chunks.len() != 1 || prior.as_ref() != Some(&chunks[0]["display"]);
        }
        if !chunks.is_empty() {
            let rows = serde_json::to_string(&chunks).expect("display data are JSON");
            db::query!(
                "INSERT INTO live_chunks (trip_id, part, display, measures, graphs)
                 SELECT {id}, part, display, measures, graphs
                   FROM jsonb_to_recordset({rows}::jsonb)
                        AS c(part integer, display jsonb, measures jsonb, graphs jsonb)"
            )
            .insert()
            .await?;
        }
        latest = latest
            .into_iter()
            .chain(fixes.into_iter().filter(|fix| fix.seq >= old))
            .max_by_key(|fix| (fix.t, fix.seq));
        cursor = end;
    }
    let position = latest.map(|f| json!({"lat":f.lat,"lon":f.lon,"t":f.t}).to_string());
    // Whether there is something new to show. A confirmation always replaces the display. With measurements on a public
    // link, every new position and every deletion counts, because the numbers change with it. A batch of only bad
    // readings moves `verified_next_seq` and tells nobody.
    let update = if !notify || geometry || (measured && (position.is_some() || rebuild)) {
        true
    } else if rebuild {
        db::query!("SELECT position IS DISTINCT FROM {position}::jsonb FROM live_sources WHERE trip_id = {id}")
            .scalar::<bool>()
            .await?
            == Some(true)
    } else if position.is_none() {
        false
    } else {
        db::query!(
            "SELECT position IS DISTINCT FROM {position}::jsonb
                    AND (position IS NULL OR (position->>'t')::bigint <= ({position}::jsonb->>'t')::bigint)
               FROM live_sources WHERE trip_id = {id}"
        )
        .scalar::<bool>()
        .await?
            == Some(true)
    };
    db::query!(
        "UPDATE live_sources SET verified_next_seq = {next},
          position = CASE WHEN {old} = 0 OR position IS NULL
                            OR (position->>'t')::bigint <= ({position}::jsonb->>'t')::bigint
                          THEN {position}::jsonb ELSE position END,
          delta_part = CASE WHEN NOT {update} THEN delta_part WHEN {append} THEN {part} ELSE NULL END,
          replace_last = CASE WHEN {update} THEN {replace} ELSE replace_last END,
          projection_version = projection_version + CASE WHEN {notify} AND {update} THEN 1 ELSE 0 END,
          dirty_at = CASE WHEN {notify} AND {update} THEN coalesce(dirty_at, statement_timestamp()) ELSE dirty_at END
          WHERE trip_id = {id}"
    )
    .update()
    .await?;
    Ok(())
}
