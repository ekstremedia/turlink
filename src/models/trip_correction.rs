//! Reversible owner corrections. Only live points enter statistics, the map and any reader's cut.
use super::{StoredFix, Trip, TripPoint};
use laravel::db::{self, FromRow};
use laravel::task;
use serde::Serialize;
use std::collections::HashSet;
use turlink_core::{Fix, compute_stats, distance_between, find_spikes, trip_from_fixes};

/// The saved sequence numbers for one range in the revision the owner inspected.
struct RemovedRange {
    first: i32,
    last: i32,
}

/// A coordinate tied to the device's sequence number even when that point has been removed.
#[derive(FromRow)]
pub(crate) struct Position {
    /// Stable number for privacy deletion.
    pub seq: i32,
    /// Degrees north.
    pub lat: f64,
    /// Degrees east.
    pub lon: f64,
}

/// One validated change. The indices in a preview refer to the supplied revision of the walk.
#[derive(Serialize)]
pub struct Correction {
    /// Inclusive spans in the current track, with a break before the next fix when needed.
    pub spans: Vec<(usize, usize, bool)>,
    /// Distance after applying all the spans together.
    pub distance_m: f64,
    /// How many points survive the change.
    pub count: usize,
    #[serde(skip)]
    changes: Vec<RemovedRange>,
    #[serde(skip)]
    moves: Vec<Position>,
    #[serde(skip)]
    gaps: Vec<i32>,
    #[serde(skip)]
    end: Option<i32>,
}

impl Correction {
    /// Never join through an existing break, even when the two positions are close.
    pub async fn preview(
        id: u64,
        action: String,
        first: usize,
        last: usize,
        selection: Vec<(usize, usize)>,
        moves: Vec<(usize, f64, f64)>,
    ) -> laravel::Result<Option<Self>> {
        let stored = TripPoint::fixes_of(id).await?;
        Ok(task::spawn_blocking(move || Self::plan(stored, &action, first, last, selection, moves)).await?)
    }

    fn plan(
        stored: Vec<StoredFix>,
        action: &str,
        first: usize,
        last: usize,
        selection: Vec<(usize, usize)>,
        moves: Vec<(usize, f64, f64)>,
    ) -> Option<Self> {
        let n = stored.len();
        if n < 2 || first > last || last >= n {
            return None;
        }
        let mut fixes: Vec<Fix> = stored.iter().map(Fix::from).collect();
        let mut ranges = Vec::new();
        match action {
            "remove" => ranges.push((first, last)),
            "selection" => {
                // Every interior range must have both neighbours left after the whole selection goes.
                if selection.iter().any(|&(a, b)| a > b || b >= n)
                    || selection.windows(2).any(|pair| pair[1].0 <= pair[0].1 + 1)
                {
                    return None;
                }
                ranges = selection;
            }
            "trim" => {
                if first > 0 {
                    ranges.push((0, first - 1));
                }
                if last + 1 < n {
                    ranges.push((last + 1, n - 1));
                }
            }
            "spikes" | "spike" => {
                for spike in find_spikes(&trip_from_fixes(&fixes)) {
                    if action == "spikes" || first == spike.first {
                        ranges.push((spike.first, spike.first + spike.count - 1));
                    }
                }
            }
            _ => return None,
        }
        let mut seen = HashSet::with_capacity(moves.len());
        let mut moved = Vec::with_capacity(moves.len());
        for (index, lat, lon) in moves {
            let fix = fixes.get_mut(index)?;
            if !seen.insert(index) || ranges.iter().any(|&(a, b)| (a..=b).contains(&index)) {
                return None;
            }
            if (fix.lat, fix.lon) != (lat, lon) {
                (fix.lat, fix.lon) = (lat, lon);
                moved.push(Position {
                    seq: stored[index].seq,
                    lat,
                    lon,
                });
            }
        }
        if ranges.is_empty() && moved.is_empty() {
            return None;
        }
        // Measure joins after moving points, but recognise GPS errors only on the inspected revision.
        let mut detected = None;
        let mut is_spike = |a: usize, b: usize| {
            detected
                .get_or_insert_with(|| {
                    if moved.is_empty() {
                        return find_spikes(&trip_from_fixes(&fixes));
                    }
                    let original: Vec<_> = stored.iter().map(Fix::from).collect();
                    find_spikes(&trip_from_fixes(&original))
                })
                .iter()
                .any(|spike| spike.first == a && spike.count == b - a + 1)
        };
        let mut spans = Vec::new();
        let mut changes = Vec::new();
        let mut gaps = Vec::new();
        let mut end = None;
        let mut kept = Vec::with_capacity(n);
        let mut start = 0;
        for (a, b) in ranges {
            kept.extend_from_slice(&fixes[start..a]);
            start = b + 1;
            let mut gap = false;
            if a > 0 && start < n && !fixes[start].new_segment {
                let (p, q) = (fixes[a - 1], fixes[start]);
                gap = fixes[a..=b].iter().any(|f| f.new_segment)
                    || (distance_between((p.lat, p.lon), (q.lat, q.lon)) > 100.0
                        && (action == "remove" || (action == "selection" && !is_spike(a, b))));
                if gap {
                    gaps.push(stored[start].seq);
                    kept.push(Fix { new_segment: true, ..q });
                    start += 1;
                }
            }
            if b + 1 == n && a > 0 {
                end = Some(stored[a - 1].seq);
            }
            changes.push(RemovedRange {
                first: stored[a].seq,
                last: stored[b].seq,
            });
            spans.push((a, b, gap));
        }
        kept.extend_from_slice(&fixes[start..]);
        if kept.len() < 2 {
            return None;
        }
        let distance_m = compute_stats(&trip_from_fixes(&kept)).totals?.distance_m;
        Some(Self {
            spans,
            distance_m,
            count: kept.len(),
            changes,
            moves: moved,
            gaps,
            end,
        })
    }

    /// Archive each change in the same statement that makes it. The caller holds the trip lock.
    pub async fn save(&self, trip: &Trip) -> laravel::Result<()> {
        let id = trip.id;
        let step = trip.edit_version + 1;
        let old = trip.edit_end;
        // One round trip for all ranges, including selections that cross the same area many times.
        let changes = &self.changes;
        if !changes.is_empty() {
            db::query!(
                "WITH removed AS (
                DELETE FROM trip_points p USING (VALUES {...changes(first, last)}) AS cut(a, b)
                WHERE p.trip_id = {id} AND p.seq BETWEEN cut.a AND cut.b RETURNING p.*
            ) INSERT INTO trip_points_removed (trip_id, seq, step, old_end, point)
              SELECT {id}, seq, {step}, {old}, to_jsonb(removed) FROM removed"
            )
            .insert()
            .await?;
        }
        let moves = &self.moves;
        if !moves.is_empty() {
            db::query!(
                "WITH moved AS (
                    UPDATE trip_points p SET lat = m.lat, lon = m.lon
                    FROM (VALUES {...moves(seq, lat, lon)}) AS m(seq, lat, lon)
                    WHERE p.trip_id = {id} AND p.seq = m.seq RETURNING old.seq, old.lat, old.lon
                ) INSERT INTO trip_point_moves (trip_id, seq, step, old_end, lat, lon)
                  SELECT {id}, seq, {step}, {old}, lat, lon FROM moved"
            )
            .insert()
            .await?;
        }
        let gaps = &self.gaps;
        if !gaps.is_empty() {
            db::query!(
                "UPDATE trip_points SET new_segment = true, correction_gap = {step}
                 WHERE trip_id = {id} AND seq IN ({...gaps})"
            )
            .update()
            .await?;
        }
        let end = self.end.or(old);
        db::query!("UPDATE trips SET edit_version = {step}, edit_end = {end} WHERE id = {id}")
            .update()
            .await?;
        Ok(())
    }
}

impl Trip {
    /// The top undo step, skipping steps entirely erased by privacy cuts.
    pub async fn last_correction(&self) -> laravel::Result<Option<i32>> {
        if self.edit_version == 0 {
            return Ok(None);
        }
        let id = self.id;
        db::query!(
            "SELECT step FROM (
                (SELECT step FROM trip_points_removed WHERE trip_id = {id} ORDER BY step DESC LIMIT 1)
                UNION ALL
                (SELECT step FROM trip_point_moves WHERE trip_id = {id} ORDER BY step DESC LIMIT 1)
            ) edits ORDER BY step DESC LIMIT 1"
        )
        .select_one_as::<i32>()
        .await
    }

    /// Restore the last step, including every sensor but only breaks introduced by that step.
    pub async fn undo_correction(&self, step: i32) -> laravel::Result<()> {
        let id = self.id;
        db::query!(
            "UPDATE trips SET edit_version = edit_version + 1, edit_end = (
            SELECT old_end FROM trip_points_removed WHERE trip_id = {id} AND step = {step}
            UNION ALL SELECT old_end FROM trip_point_moves WHERE trip_id = {id} AND step = {step} LIMIT 1
        ) WHERE id = {id}"
        )
        .update()
        .await?;
        db::query!(
            "WITH restored AS (
            DELETE FROM trip_points_removed WHERE trip_id = {id} AND step = {step} RETURNING point
        ) INSERT INTO trip_points SELECT (jsonb_populate_record(NULL::trip_points, point)).* FROM restored"
        )
        .insert()
        .await?;
        db::query!(
            "WITH prior AS (
                DELETE FROM trip_point_moves WHERE trip_id = {id} AND step = {step} RETURNING seq, lat, lon
             ) UPDATE trip_points p SET lat = prior.lat, lon = prior.lon
               FROM prior WHERE p.trip_id = {id} AND p.seq = prior.seq"
        )
        .update()
        .await?;
        db::query!(
            "UPDATE trip_points SET new_segment = false, correction_gap = NULL
                    WHERE trip_id = {id} AND correction_gap = {step}"
        )
        .update()
        .await?;
        Ok(())
    }

    /// Privacy erasure reaches points in history too. A restored row cannot bridge the erased stretch.
    pub(super) async fn forget_archived(&self, from: i32, to: i32) -> laravel::Result<u64> {
        let id = self.id;
        // A fix counts once, however many positions it has had.
        db::query!(
            "WITH old_positions AS (
                DELETE FROM trip_point_moves WHERE trip_id = {id} AND seq BETWEEN {from} AND {to}
             ) DELETE FROM trip_points_removed WHERE trip_id = {id} AND seq BETWEEN {from} AND {to}"
        )
        .delete()
        .await
    }

    /// Leave a permanent break even when the first surviving point is currently in history.
    pub(super) async fn break_archived(&self, to: i32) -> laravel::Result<()> {
        let id = self.id;
        db::query!(
            "UPDATE trip_points_removed
                SET point = jsonb_set(point - 'correction_gap', ARRAY['new_segment'], 'true')
              WHERE trip_id = {id}
                AND seq = (SELECT min(seq) FROM trip_points_removed WHERE trip_id = {id} AND seq > {to})
                AND NOT EXISTS (
                    SELECT 1 FROM trip_points p
                     WHERE p.trip_id = {id} AND p.seq > {to} AND p.seq < trip_points_removed.seq
                )"
        )
        .update()
        .await?;
        Ok(())
    }

    /// The owner checks all positions locally. The zone itself never reaches the server.
    pub(crate) async fn cleanup_positions(&self) -> laravel::Result<Vec<Position>> {
        let id = self.id;
        db::query!(
            "SELECT seq, lat, lon FROM trip_points WHERE trip_id = {id}
             UNION ALL SELECT seq, (point->>'lat')::double precision, (point->>'lon')::double precision
               FROM trip_points_removed WHERE trip_id = {id}
             UNION ALL SELECT seq, lat, lon FROM trip_point_moves WHERE trip_id = {id}
             ORDER BY seq"
        )
        .select_as::<Position>()
        .await
    }

    /// Original export uses the first position of each live or removed fix and skips every temporary break.
    pub async fn original_fixes(&self) -> laravel::Result<Vec<StoredFix>> {
        if self.edit_version == 0 {
            return TripPoint::fixes_of(self.id).await;
        }
        let id = self.id;
        db::query!(
            "SELECT seq, (extract(epoch FROM recorded_at) * 1000)::bigint AS t,
                    coalesce(initial.lat, original.lat) AS lat, coalesce(initial.lon, original.lon) AS lon, ele,
                    (new_segment AND correction_gap IS NULL) AS new_segment FROM (
            SELECT * FROM trip_points WHERE trip_id = {id}
            UNION ALL
            SELECT (jsonb_populate_record(NULL::trip_points, point)).* FROM trip_points_removed WHERE trip_id = {id}
        ) AS original LEFT JOIN (
            SELECT DISTINCT ON (seq) seq, lat, lon FROM trip_point_moves WHERE trip_id = {id} ORDER BY seq, step
        ) AS initial USING (seq) ORDER BY seq"
        )
        .select_as::<StoredFix>()
        .await
    }
}
