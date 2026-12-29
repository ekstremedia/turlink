//! Trips shared with an account (`docs/app-api.md`, "Trips shared with me"): the list a friend's shares make, with
//! the cut numbers of each, and the moment the account last looked.
//!
//! The list reads `trip_shares_readable_by` (which trips, with whose share's settings), the trip's row for what is
//! not a number (name, activity, offset) and `trip_cuts` for every number: **the cut's**, as the policy says, so a
//! hidden end is in no value of a list item. Nothing here reads a point. The web's list also gets a small drawing of
//! each route, made from the cut's line.

use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;

use crate::models::trip_cut::{CutInfo, Owner, SharedSummary};
use crate::support::cursor;
use crate::support::time::iso;

/// One trip of the list: the summary as a friend reads it, when it was shared and whether the account has not yet
/// seen it.
#[derive(Debug, Serialize)]
pub struct SharedItem {
    #[serde(flatten)]
    pub summary: SharedSummary,
    /// When the earliest share that reaches the account was made.
    pub shared_at: String,
    /// Shared after the account's last `POST trips/shared/seen`.
    pub new: bool,
    /// Only the browser receives a relative deadline, separately from the stable mobile payload.
    #[serde(skip)]
    pub expires_at: Option<Timestamp>,
    /// The route for the web finder to draw small: at most [`DRAWING_POINTS`] vertices of the cut's line, one list for
    /// each part, `(lon, lat)`. Empty, and left out, for the apps and for a cut with no line.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub drawing: Drawing,
}

/// The parts of a route, each a list of `(lon, lat)`.
type Drawing = Vec<Vec<[f64; 2]>>;

/// The most vertices a drawing has, whatever its route: it is shown 48 pixels wide.
const DRAWING_POINTS: usize = 64;

/// At most [`DRAWING_POINTS`] vertices for the whole drawing. Each part that stays keeps its ends, so that it starts and
/// stops where the route does: with more parts than there is room for, the shortest go. The rest of the room is shared
/// by every so many of the vertices between the ends.
fn thinned(drawing: Drawing) -> Drawing {
    let drawing = longest(drawing, DRAWING_POINTS / 2);
    let room = DRAWING_POINTS - 2 * drawing.len();
    let between: usize = drawing.iter().map(|part| part.len().saturating_sub(2)).sum();
    if between <= room {
        return drawing;
    }
    // With no room between the ends, a step longer than any part takes none of them.
    let step = if room == 0 { usize::MAX } else { between.div_ceil(room) };

    drawing
        .into_iter()
        .map(|part| match part.as_slice() {
            [first, inner @ .., last] => std::iter::once(first)
                .chain(inner.iter().skip(step - 1).step_by(step))
                .chain(std::iter::once(last))
                .copied()
                .collect(),
            _ => part,
        })
        .collect()
}

/// The `count` longest parts of a drawing, in their own order.
fn longest(drawing: Drawing, count: usize) -> Drawing {
    if drawing.len() <= count {
        return drawing;
    }
    // In degrees, which is enough to tell a long part from a short one of the same route.
    let length = |part: &[[f64; 2]]| {
        part.windows(2)
            .map(|leg| (leg[1][0] - leg[0][0]).hypot(leg[1][1] - leg[0][1]))
            .sum::<f64>()
    };
    let mut parts: Vec<(usize, f64, Vec<[f64; 2]>)> = drawing
        .into_iter()
        .enumerate()
        .map(|(at, part)| (at, length(&part), part))
        .collect();
    parts.sort_by(|a, b| b.1.total_cmp(&a.1));
    parts.truncate(count);
    parts.sort_by_key(|(at, ..)| *at);

    parts.into_iter().map(|(.., part)| part).collect()
}

#[derive(FromRow)]
struct Row {
    shared_revision: Option<String>,
    uuid: Uuid,
    name: Option<String>,
    activity: String,
    utc_offset_s: i32,
    updated_at: Timestamp,
    empty: bool,
    #[db(json)]
    totals: serde_json::Value,
    started_at_ms: Option<i64>,
    ended_at_ms: Option<i64>,
    west: Option<f64>,
    south: Option<f64>,
    east: Option<f64>,
    north: Option<f64>,
    hide_ends_m: i16,
    gpx: bool,
    shared_at: Timestamp,
    unseen: bool,
    through_at: Option<Timestamp>,
    expires_at: Option<Timestamp>,
    owner_name: String,
    owner_username: String,
    #[db(json)]
    drawing: Drawing,
}

/// Where a page of the list ended: when the last trip was shared (to the microsecond, as stored) and its `uuid`,
/// which together are unique and are what the list is ordered by. Opaque to a device: hexadecimal of
/// `microseconds:uuid`, the same coding as `GET trips`.
#[derive(Debug, PartialEq)]
pub struct SharedCursor {
    shared_at: Timestamp,
    uuid: Uuid,
}

impl SharedCursor {
    /// The cursor a device sends back, or `None` when it is not one this server made.
    pub fn parse(text: &str) -> Option<SharedCursor> {
        let (microseconds, uuid) = cursor::decode(text)?;

        Some(SharedCursor {
            shared_at: Timestamp::from_microsecond(microseconds).ok()?,
            uuid,
        })
    }

    fn encode(&self) -> String {
        cursor::encode(self.shared_at.as_microsecond(), self.uuid)
    }
}

/// A page of the list, and the cursor of the next one when there is one.
pub struct SharedPage {
    /// Opaque web permission snapshot, independent of this page and of acknowledgement.
    pub shared_revision: Option<String>,
    /// Newest share first, or the unseen ones before them, at most the limit asked for.
    pub trips: Vec<SharedItem>,
    /// Only a nonempty web list needs a receipt for a subsequent acknowledgement.
    pub through_at: Option<Timestamp>,
    /// What to send back as `cursor` for the page after this one; none on the last page, or with `unseen_first`.
    pub next_cursor: Option<String>,
}

/// The newest `limit` trips shared with `viewer` after `after`, newest share first. The web finder receives a private
/// receipt keyed to this statement’s exact visibility snapshot. Trim to 15 visible receipts plus this read.
///
/// `unseen_first` puts what the account has not seen ahead of the rest: an old grant that commits late sorts behind a
/// full page, where it could never be seen or acknowledged. It is one page, so it gives no cursor.
pub async fn shared_with(
    viewer: u64,
    receipt: Option<Timestamp>,
    limit: u64,
    after: Option<SharedCursor>,
    unseen_first: bool,
) -> laravel::Result<SharedPage> {
    // One more than asked for tells whether there is a next page, without a count.
    let fetch = i64::try_from(limit).expect("a small limit") + 1;
    // Without a cursor every share is "after" the beginning of time.
    let (after_at, after_uuid) = match after {
        Some(SharedCursor { shared_at, uuid }) => (Some(shared_at), Some(uuid)),
        None => (None, None),
    };
    // Match User::badges over the whole authorized snapshot, before pagination or a subsequent grant edit.
    let mut rows = db::query!(
        "WITH remember AS (
             INSERT INTO shared_list_receipts (viewer, through_at, visible)
             SELECT {viewer}, GREATEST({receipt}::timestamp, statement_timestamp() AT TIME ZONE 'UTC'),
                    pg_current_snapshot()
             WHERE {receipt}::timestamp IS NOT NULL ON CONFLICT DO NOTHING RETURNING through_at
         ), retire AS (
             DELETE FROM shared_list_receipts
              WHERE {receipt}::timestamp IS NOT NULL AND viewer = {viewer} AND through_at IN (
                  SELECT through_at FROM shared_list_receipts WHERE viewer = {viewer}
                  ORDER BY through_at DESC OFFSET 15
              )
         ), readable AS (
             SELECT r.*, s.expires_at, t.updated_at, t.next_seq, t.point_count, t.uuid, t.name, t.activity,
                    t.utc_offset_s
               FROM trip_shares_with_seen({viewer}) r
               JOIN trip_shares s ON s.id = r.share_id
               JOIN trips t ON t.id = r.trip_id
         ), page AS (
             SELECT r.uuid, r.name, r.activity, r.utc_offset_s, r.updated_at, c.empty, c.totals,
                    c.started_at_ms, c.ended_at_ms, c.west, c.south, c.east, c.north, c.line,
                    r.hide_ends_m, r.gpx, r.shared_at, r.unseen, r.expires_at,
                    u.name AS owner_name, u.username AS owner_username
               FROM readable r
               JOIN trip_cuts c ON c.trip_id = r.trip_id AND c.hide_ends_m = r.hide_ends_m
               JOIN users u ON u.id = r.owner_id
              WHERE {after_at}::timestamp IS NULL OR (r.shared_at, r.uuid) < ({after_at}::timestamp, {after_uuid}::uuid)
              ORDER BY ({unseen_first}::boolean AND r.unseen) DESC, r.shared_at DESC, r.uuid DESC
              LIMIT {fetch}
         )
         SELECT (SELECT through_at FROM remember) AS through_at,
                CASE WHEN {receipt}::timestamp IS NOT NULL THEN
                    (SELECT encode(sha256(convert_to({viewer}::text || ':' ||
                        string_agg(ROW(trip_id, share_id, hide_ends_m, gpx, expires_at, updated_at, next_seq,
                                       point_count)::text,
                                   ';' ORDER BY trip_id), 'UTF8')), 'hex') FROM readable)
                END AS shared_revision,
                uuid, name, activity, utc_offset_s, updated_at, empty, totals, started_at_ms, ended_at_ms,
                west, south, east, north, hide_ends_m, gpx, shared_at, unseen, expires_at, owner_name, owner_username,
                -- Out here, so that only the lines of the page are thinned, not of every trip shared with the viewer.
                COALESCE(
                    CASE WHEN {receipt}::timestamp IS NOT NULL THEN
                        ST_AsGeoJSON(ST_Simplify(line, GREATEST(east - west, north - south) / 40), 5)::jsonb
                            -> 'coordinates'
                    END,
                    '[]') AS drawing
           FROM page
          ORDER BY ({unseen_first}::boolean AND unseen) DESC, shared_at DESC, uuid DESC"
    )
    .select_as::<Row>()
    .await?;

    let shared_revision = rows.first_mut().and_then(|row| row.shared_revision.take());
    let through_at = rows.first().and_then(|row| row.through_at);
    let more = !unseen_first && rows.len() as u64 > limit;
    rows.truncate(limit as usize);
    let next_cursor = rows.last().filter(|_| more).map(|row| {
        SharedCursor {
            shared_at: row.shared_at,
            uuid: row.uuid,
        }
        .encode()
    });

    let trips = rows
        .into_iter()
        .map(|row| {
            let bbox = match (row.west, row.south, row.east, row.north) {
                (Some(west), Some(south), Some(east), Some(north)) => Some([west, south, east, north]),
                _ => None,
            };

            SharedItem {
                expires_at: row.expires_at,
                drawing: thinned(row.drawing),
                new: row.unseen,
                shared_at: iso(row.shared_at),
                summary: SharedSummary {
                    uuid: row.uuid.to_string(),
                    name: row.name,
                    activity: row.activity,
                    started_at_ms: row.started_at_ms,
                    ended_at_ms: row.ended_at_ms,
                    utc_offset_s: row.utc_offset_s,
                    totals: row.totals,
                    bbox,
                    access: "friend",
                    updated_at: iso(row.updated_at),
                    owner: Owner {
                        name: row.owner_name,
                        username: Some(row.owner_username),
                    },
                    cut: CutInfo {
                        start_m: row.hide_ends_m,
                        end_m: row.hide_ends_m,
                        empty: row.empty,
                    },
                    gpx: row.gpx,
                },
            }
        })
        .collect();

    Ok(SharedPage {
        shared_revision,
        trips,
        through_at,
        next_cursor,
    })
}

/// Records that the account has looked at what is shared with it, now.
pub async fn mark_seen(viewer: u64) -> laravel::Result<()> {
    let now = laravel::now().timestamp();
    db::query!(
        "UPDATE users SET shared_seen_at = {now}, shared_seen_snapshot = NULL WHERE id = {viewer}
                AND (shared_seen_at IS NULL OR shared_seen_at <= {now})"
    )
    .update()
    .await?;
    Ok(())
}

/// A delayed acknowledgement from an older tab cannot put the watermark back.
pub async fn mark_seen_through(viewer: u64, through: Timestamp) -> laravel::Result<()> {
    let present = db::query!(
        "WITH receipt AS MATERIALIZED (
             SELECT visible FROM shared_list_receipts WHERE viewer = {viewer} AND through_at = {through}
               AND through_at > statement_timestamp() - interval '10 minutes'
         ), seen AS (
             UPDATE users SET shared_seen_at = {through}, shared_seen_snapshot = receipt.visible FROM receipt
             WHERE id = {viewer} AND (shared_seen_at IS NULL OR shared_seen_at < {through})
         ) SELECT EXISTS(SELECT 1 FROM receipt)"
    )
    .scalar::<bool>()
    .await?;
    laravel::abort_if(present != Some(true), 422)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A part of `points` vertices along its own parallel, each vertex told from every other by where it is.
    fn part(at: usize, points: usize) -> Vec<[f64; 2]> {
        (0..points).map(|index| [index as f64, at as f64]).collect()
    }

    #[test]
    fn a_drawing_has_at_most_its_number_of_points_in_any_number_of_parts() {
        for parts in [0, 1, 2, 31, 32, 33] {
            // An empty part and a one-point one first, the rest long enough to be thinned.
            let drawing: Drawing = (0..parts)
                .map(|at| part(at, [0, 1].get(at).copied().unwrap_or(200)))
                .collect();
            let drawn = thinned(drawing.clone());

            let points: usize = drawn.iter().map(Vec::len).sum();
            assert!(points <= DRAWING_POINTS, "{parts} parts: {points} points");
            assert_eq!(drawn.len(), parts.min(DRAWING_POINTS / 2), "{parts} parts");
            for kept in &drawn {
                let whole = drawing
                    .iter()
                    .find(|part| part.first() == kept.first())
                    .expect("a part of the route");
                assert_eq!(kept.last(), whole.last(), "{parts} parts: a part keeps its ends");
                assert!(kept.iter().all(|point| whole.contains(point)), "{parts} parts");
            }
        }
    }

    #[test]
    fn the_shortest_parts_are_the_ones_left_out_and_the_rest_keep_their_order() {
        // 33 parts, one more than there is room for, and the fifth has no length.
        let drawing: Drawing = (0..33).map(|at| part(at, if at == 4 { 1 } else { 3 })).collect();
        let drawn = thinned(drawing);

        let kept: Vec<f64> = drawn.iter().map(|part| part[0][1]).collect();
        let wanted: Vec<f64> = (0..33).filter(|at| *at != 4).map(f64::from).collect();
        assert_eq!(kept, wanted);
    }
}
