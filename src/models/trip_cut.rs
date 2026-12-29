//! The **cut** version of a trip: what a share lets a reader see once the first and last `hide_ends_m` metres are
//! left out (`docs/app-api.md`, "Sharing").
//!
//! There is one function that cuts, [`Cut::left`]. Everything a reader other than the owner is given comes from the points it
//! leaves and from nothing else: the GPX file, and through [`Cut::of`] the track of a single read, the numbers, the box, the
//! first and last time, the line and the cells. So a hidden point cannot get into one of them and out of another. The
//! core's `visible` decides which points are left (along the track, from each end, a break adding no distance).
//!
//! A single read (a friend opening a trip, a link, a view code) computes the cut from the trip's points on the
//! spot. The **lists** (the friends' ghost lines, their heat and `trips/shared`) cannot compute a cut for each
//! trip of each friend per request, so a trip shared with friends also keeps its cuts in `trip_cuts` and
//! `trip_cut_cells`, one for each distinct `hide_ends_m` of its `friend` and `all_friends` shares. Both ways they
//! change run under the trip's lock: when the points change every cut is made again ([`refresh`]), and when only the
//! shares do, the missing one is made and the unused ones go ([`follow_shares`]). Those tables are the only ones a
//! friend's list reads, and none of them holds a hidden end. When the rule for heights itself changes,
//! [`recalculate_heights`] writes the four height numbers of the stored cuts again and nothing else of them.

use std::ops::Range;
use std::sync::Arc;

use laravel::db::{self, FromRow};
use laravel::task;
use serde::Serialize;
use turlink_core::{Fix, compute_stats, fold, trip_from_fixes, visible};

use crate::models::trip::{Heights, Totals, line_text};
use crate::models::trip_cell::write_cut_cells;
use crate::models::{Trip, TripPoint, User};
use crate::support::time::iso;

/// The cut of one trip for one `hide_ends_m`.
pub struct Cut {
    /// Metres hidden at each end.
    pub hide_ends_m: i16,
    /// Which of the trip's points are left (empty: nothing is).
    pub range: Range<usize>,
    /// The core's numbers of what is left, `point_count` included.
    pub totals: Totals,
    /// The `t` of the first point that is left; none when nothing is.
    pub started_at_ms: Option<i64>,
    /// The `t` of the last point that is left.
    pub ended_at_ms: Option<i64>,
    /// `[west, south, east, north]` of what is left.
    pub bbox: Option<[f64; 4]>,
    /// The simplified line of what is left, one part for each segment, `(lon, lat)`; empty without one.
    pub line: Vec<Vec<(f64, f64)>>,
}

impl Cut {
    /// Which of `fixes`, a trip's points in order, are left once `hide_ends_m` metres are hidden at each end (empty: none).
    ///
    /// One walk along the points, for a reader who needs no more than them. [`Cut::of`] adds the numbers and the line, and
    /// simplifying the line of a track shaped to be hard to thin takes seconds: not for a thread that serves requests.
    pub fn left(fixes: &[Fix], hide_ends_m: i16) -> Range<usize> {
        let hide = f64::from(hide_ends_m);

        visible(fixes, hide, hide)
    }

    /// Cuts `fixes`, a trip's points in order, `hide_ends_m` metres from each end.
    pub fn of(fixes: &[Fix], hide_ends_m: i16) -> Cut {
        let range = Cut::left(fixes, hide_ends_m);
        let shown = &fixes[range.clone()];
        let folded = fold(None, shown);
        let stats = compute_stats(&trip_from_fixes(shown));

        Cut {
            hide_ends_m,
            totals: Totals::from_core(stats.totals.as_ref(), shown.len()),
            started_at_ms: shown.first().map(|fix| fix.time_ms),
            ended_at_ms: shown.last().map(|fix| fix.time_ms),
            bbox: folded.as_ref().map(|folded| folded.extent),
            line: folded.map(|folded| folded.line).unwrap_or_default(),
            range,
        }
    }

    /// Nothing is left: the trip is shorter than the two hidden ends together.
    pub fn is_empty(&self) -> bool {
        self.range.is_empty()
    }

    /// The part of `fixes` that is left.
    pub fn shown<'a, T>(&self, all: &'a [T]) -> &'a [T] {
        &all[self.range.clone()]
    }

    /// What the answer says of the cut: the contract's `cut` key.
    pub fn info(&self) -> CutInfo {
        CutInfo {
            start_m: self.hide_ends_m,
            end_m: self.hide_ends_m,
            empty: self.is_empty(),
        }
    }
}

/// How many points of each end [`leaves_nothing`] looks at before it reads the whole trip: more than the longest hidden
/// end of an ordinary walk.
const END_POINTS: usize = 500;

/// Whether nothing is left of `trip` once `hide_ends_m` metres are hidden at each end: [`Cut::left`]'s own answer, for a
/// page that needs no more of the trip.
///
/// A long trip is told by its two ends. When the first points alone go past what is hidden at the start, the last ones
/// alone past what is hidden at the end, and the two do not meet, there are points between them that are left. One that
/// stands still at an end is read whole, as a short one is: the page of a walk of 28,800 points took 25 ms, and takes 5.
/// The stored count only says which way to begin.
pub async fn leaves_nothing(trip: &Trip, hide_ends_m: i16) -> laravel::Result<bool> {
    if usize::try_from(trip.point_count).is_ok_and(|count| count > 2 * END_POINTS) {
        let hide = f64::from(hide_ends_m);
        let (first, last) = TripPoint::ends_of(trip.id, END_POINTS).await?;
        let is_apart = first.last().zip(last.first()).is_some_and(|(a, b)| a.seq < b.seq);
        let [first, last] = [first, last].map(|end| end.iter().map(Fix::from).collect::<Vec<_>>());
        if is_apart && !visible(&first, hide, 0.0).is_empty() && !visible(&last, 0.0, hide).is_empty() {
            return Ok(false);
        }
    }

    Ok(Cut::left(&trip.fixes().await?, hide_ends_m).is_empty())
}

/// The `cut` of a share's answer: `{ "start_m": 200, "end_m": 200, "empty": false }`.
#[derive(Debug, Serialize)]
pub struct CutInfo {
    /// Metres hidden at the start.
    pub start_m: i16,
    /// Metres hidden at the end (the same as the start: a share hides both alike).
    pub end_m: i16,
    /// Nothing is left of the trip once the two ends are hidden.
    pub empty: bool,
}

/// Who a shared trip is the walk of: a friend sees the name and the username, a code only the name.
#[derive(Debug, Serialize, FromRow)]
pub struct Owner {
    /// The display name.
    pub name: String,
    /// The username: a friend is told it, a code is not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
}

impl Owner {
    /// What a friend is shown.
    pub fn for_friend(user: &User) -> Owner {
        Owner {
            name: user.name.clone(),
            username: Some(user.username.clone()),
        }
    }

    /// What a code is shown: the name, nothing that finds the account.
    pub fn for_code(user: &User) -> Owner {
        Owner {
            name: user.name.clone(),
            username: None,
        }
    }
}

/// A trip as someone else's share shows it (`docs/app-api.md`, "Reading a trip that someone else owns"): the summary
/// of the owner's trip with `access` set, **no `next_seq`**, and `owner`, `cut` and `gpx` added. Every number is the
/// cut's: a trip whose cut is empty has no `bbox`, no `started_at_ms` and no `ended_at_ms`.
#[derive(Debug, Serialize)]
pub struct SharedSummary {
    /// The trip's uuid.
    pub uuid: String,
    /// The trip's name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `walking`, and so on.
    pub activity: String,
    /// The `t` of the first point that is left.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    /// The `t` of the last point that is left.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,
    /// The offset of the trip's local time from UTC, in seconds.
    pub utc_offset_s: i32,
    /// The core's numbers of what is left.
    pub totals: serde_json::Value,
    /// `[west, south, east, north]` of what is left.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bbox: Option<[f64; 4]>,
    /// `friend` for an account the trip is shared with, `link` for a code.
    pub access: &'static str,
    /// When the trip last changed, as ISO 8601.
    pub updated_at: String,
    /// Whose trip it is.
    pub owner: Owner,
    /// How much of each end is hidden.
    pub cut: CutInfo,
    /// Whether the GPX download is allowed.
    pub gpx: bool,
}

impl SharedSummary {
    /// The summary of `trip` as the cut `cut` shows it.
    pub fn of(trip: &Trip, cut: &Cut, access: &'static str, owner: Owner, gpx: bool) -> SharedSummary {
        SharedSummary {
            uuid: trip.uuid.to_string(),
            name: trip.name.clone(),
            activity: trip.activity.clone(),
            started_at_ms: cut.started_at_ms,
            ended_at_ms: cut.ended_at_ms,
            utc_offset_s: trip.utc_offset_s,
            totals: serde_json::to_value(&cut.totals).expect("totals are JSON"),
            bbox: cut.bbox,
            access,
            updated_at: iso(trip.updated_at),
            owner,
            cut: cut.info(),
            gpx,
        }
    }
}

/// **The points of a trip changed: every cut is made again** from `fixes` (all of them, in order), one for each
/// distinct `hide_ends_m` of its `friend` and `all_friends` shares, and none when there are no such shares. Nothing
/// that was stored is kept, whatever it was: a cut of the points as they were may show an end that is hidden now.
///
/// Must run inside the transaction that holds the trip's lock, after the points changed, so that no reader sees the
/// new points' trip with the cut of the old ones.
pub async fn refresh(trip_id: u64, fixes: &[Fix]) -> laravel::Result<()> {
    remove(trip_id).await?;
    let missing = missing(trip_id).await?;

    make(trip_id, &missing, fixes).await
}

/// **Only the shares of `trip` changed**: the cuts no share uses any more go, the length that has none is made, and the
/// others are left as they are. A kept cut is right because every change of the points makes them all again
/// ([`refresh`]) under the lock that is held here too; so this reads no point at all unless a cut is missing.
///
/// Must run inside the transaction that holds the trip's lock, after the shares changed.
pub async fn follow_shares(trip: &Trip) -> laravel::Result<()> {
    // Points that arrive while a trip is being recorded do not touch its cuts. Nobody reads them then, and none may
    // be here to be kept: the end of the trip makes them.
    if trip.ended_at.is_none() {
        return remove(trip.id).await;
    }
    prune(&[i64::try_from(trip.id).expect("a stored trip ID fits a bigint")]).await?;
    let missing = missing(trip.id).await?;
    if missing.is_empty() {
        return Ok(());
    }

    make(trip.id, &missing, &trip.fixes().await?).await
}

/// A length some share of the trip hides and no stored cut has.
#[derive(FromRow)]
struct Missing {
    owner_id: i64,
    hide_ends_m: i16,
}

async fn missing(trip_id: u64) -> laravel::Result<Vec<Missing>> {
    db::query!(
        "SELECT DISTINCT t.user_id AS owner_id, s.hide_ends_m
           FROM trip_shares s JOIN trips t ON t.id = s.trip_id
          WHERE s.trip_id = {trip_id} AND s.kind IN ('friend', 'all_friends')
            AND NOT EXISTS (SELECT 1 FROM trip_cuts c WHERE c.trip_id = s.trip_id AND c.hide_ends_m = s.hide_ends_m)
          ORDER BY s.hide_ends_m"
    )
    .select_as::<Missing>()
    .await
}

/// Cuts `fixes`, all the points of the trip, once for each length of `missing`, and stores the cuts with their cells.
async fn make(trip_id: u64, missing: &[Missing], fixes: &[Fix]) -> laravel::Result<()> {
    let fixes: Arc<[Fix]> = fixes.into();
    for &Missing { owner_id, hide_ends_m } in missing {
        let owner_id = u64::try_from(owner_id).expect("a row number is not negative");
        // Folding and simplifying what is left: seconds for a track shaped to be hard to thin, so not on a thread
        // that serves requests.
        let whole = fixes.clone();
        let cut = task::spawn_blocking(move || Cut::of(&whole, hide_ends_m)).await?;
        let totals = serde_json::to_string(&cut.totals).expect("totals are JSON");
        let [west, south, east, north] = cut.bbox.map_or([None; 4], |bbox| bbox.map(Some));
        let (empty, started_at_ms, ended_at_ms) = (cut.is_empty(), cut.started_at_ms, cut.ended_at_ms);
        let line = (!cut.line.is_empty()).then(|| line_text(&cut.line));

        db::query!(
            "INSERT INTO trip_cuts (trip_id, hide_ends_m, empty, totals, started_at_ms, ended_at_ms,
                                    west, south, east, north, line)
             VALUES ({trip_id}, {hide_ends_m}, {empty}, {totals}::jsonb, {started_at_ms}, {ended_at_ms},
                     {west}, {south}, {east}, {north}, ST_GeomFromText({line}, 4326))"
        )
        .insert()
        .await?;
        write_cut_cells(trip_id, owner_id, hide_ends_m, cut.shown(&fixes)).await?;
    }

    Ok(())
}

/// A stored cut's numbers, as the JSON it keeps.
#[derive(FromRow)]
struct StoredTotals {
    hide_ends_m: i16,
    totals: String,
}

/// **The rule for heights changed: the height numbers of the stored cuts are computed again** from `fixes`, all the
/// points of the trip. Returns how many cuts have other numbers, and with `write` stores them. The cut itself (which
/// points are left, the line, the cells) does not depend on heights and is not made again.
///
/// Must run inside a transaction, which holds the trip's lock when `write`. The cuts are then locked in the order
/// [`prune`] takes them.
pub async fn recalculate_heights(trip_id: u64, fixes: &[Fix], write: bool) -> laravel::Result<usize> {
    if write {
        lock(&[i64::try_from(trip_id).expect("a stored trip ID fits a bigint")]).await?;
    }
    let stored = db::query!(
        "SELECT hide_ends_m, totals::text AS totals FROM trip_cuts WHERE trip_id = {trip_id} ORDER BY hide_ends_m"
    )
    .select_as::<StoredTotals>()
    .await?;

    let mut differ = 0;
    for StoredTotals { hide_ends_m, totals } in stored {
        let shown = &fixes[Cut::left(fixes, hide_ends_m)];
        let fresh = Heights::of(compute_stats(&trip_from_fixes(shown)).totals.as_ref());
        let kept: Heights = serde_json::from_str(&totals)?;
        if kept.same(fresh) {
            continue;
        }
        differ += 1;
        if write {
            // PostgreSQL takes the four out and puts the new ones in: every other number keeps each of its digits,
            // which a way through Rust's floats would not. A number that is unknown is left out, as `Totals` does.
            let numbers = serde_json::to_string(&fresh)?;
            db::query!(
                "UPDATE trip_cuts
                    SET totals = (totals - ARRAY['ascent_m', 'descent_m', 'highest_m', 'lowest_m']) || {numbers}::jsonb
                  WHERE trip_id = {trip_id} AND hide_ends_m = {hide_ends_m}"
            )
            .update()
            .await?;
        }
    }

    Ok(differ)
}

/// Removes the cuts of `trip_ids` that no `friend` or `all_friends` share of the trip uses any more, and their cells
/// with them: what is left after a friendship ends, a block, or an account is deleted took `friend` shares with it.
/// Cheap by design: only the trips whose shares just went are looked at, and nothing is cut again.
///
/// **The cuts are locked first and judged after, in a statement of its own.** Whoever ends a friendship does not hold the
/// trip's lock (they hold the friendship, which comes after the trip in the lock order of `models::friendship`), so the
/// owner may be sharing the trip at this moment and keeping one of these cuts ([`follow_shares`]). Both lock the cuts
/// here, after changing their shares: the later of the two waits, and then sees the shares the first one left. In one
/// statement the wait would end with the shares as they were before it, and the cut a new share just relied on would be
/// removed.
pub async fn prune(trip_ids: &[i64]) -> laravel::Result<()> {
    if trip_ids.is_empty() {
        return Ok(());
    }
    lock(trip_ids).await?;
    db::query!(
        "DELETE FROM trip_cuts c WHERE c.trip_id IN ({...trip_ids})
            AND NOT EXISTS (SELECT 1 FROM trip_shares s
                             WHERE s.trip_id = c.trip_id AND s.hide_ends_m = c.hide_ends_m
                               AND s.kind IN ('friend', 'all_friends'))"
    )
    .delete()
    .await?;

    Ok(())
}

/// The key of a share's cut in the lists' filters: `trip * 65536 + hide_ends_m` (`hide_ends_m` is at most 2,000).
pub fn cut_key(trip_id: i64, hide_ends_m: i16) -> i64 {
    trip_id * 65_536 + i64::from(hide_ends_m)
}

#[derive(FromRow)]
struct ReadableCut {
    trip_id: i64,
    hide_ends_m: i16,
}

/// The cuts that cover `viewer`, as sorted [`cut_key`]s: one for each trip a friend shared with them, read by itself.
///
/// **The lists never join `trip_shares_readable_by` to cells or cuts in SQL.** The planner counts one row in that
/// function and has twice chosen a nested loop that tests every row against all of its (thousands of) rows: 7 seconds
/// for the heat, 41 ms for a street of ghost lines that two reads answer in 1 ms. A list reads the keys here and
/// filters by them (`= ANY (string_to_array(…))`, one bound text), through [`read_with_keys`].
pub async fn readable_keys(viewer: u64) -> laravel::Result<Vec<i64>> {
    let mut keys: Vec<i64> = db::query!("SELECT trip_id, hide_ends_m FROM trip_shares_readable_by({viewer})")
        .select_as::<ReadableCut>()
        .await?
        .iter()
        .map(|share| cut_key(share.trip_id, share.hide_ends_m))
        .collect();
    keys.sort_unstable();

    Ok(keys)
}

/// `keys` as the text a statement binds, and the trips they name as another (for the index on the trip).
pub fn key_texts(keys: &[i64]) -> (String, String) {
    let mut trips: Vec<i64> = keys.iter().map(|key| key >> 16).collect();
    trips.dedup();
    let text = |numbers: &[i64]| numbers.iter().map(i64::to_string).collect::<Vec<_>>().join(",");

    (text(keys), text(&trips))
}

/// Runs `read` with the keys of the cuts that cover `viewer`, and once more if the shares changed while it ran: a
/// share changed from 200 m to 500 m while another friend keeps a 200 m cut of the trip would otherwise show the
/// shorter cut for one answer. The third read is not checked; a share changing three times in a few milliseconds
/// is not worth another round trip.
pub async fn read_with_keys<T, F>(viewer: u64, read: impl Fn(Vec<i64>) -> F) -> laravel::Result<T>
where
    F: Future<Output = laravel::Result<T>>,
{
    let mut keys = readable_keys(viewer).await?;
    for _ in 0..2 {
        let answer = read(keys.clone()).await?;
        let after = readable_keys(viewer).await?;
        if after == keys {
            return Ok(answer);
        }
        keys = after;
    }

    read(keys).await
}

/// Locks the stored cuts of `trip_ids`, always in the same order: whoever removes cuts comes here first, so that two who do
/// never wait on each other. A `DELETE` alone takes its rows in the order it finds them.
async fn lock(trip_ids: &[i64]) -> laravel::Result<()> {
    db::query!(
        "SELECT hide_ends_m FROM trip_cuts WHERE trip_id IN ({...trip_ids})
          ORDER BY trip_id, hide_ends_m FOR UPDATE"
    )
    .select_as::<i16>()
    .await?;

    Ok(())
}

/// Removes every cut of a trip: it is being recorded again, so nothing of it is shared, or its points changed.
pub async fn remove(trip_id: u64) -> laravel::Result<()> {
    lock(&[i64::try_from(trip_id).expect("a stored trip ID fits a bigint")]).await?;
    db::query!("DELETE FROM trip_cuts WHERE trip_id = {trip_id}")
        .delete()
        .await?;

    Ok(())
}
