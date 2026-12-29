//! Moving and standing still.
//!
//! Telling a pause from slow walking by the speed between two fixes does not work: a GPS at rest
//! wanders by a metre or two between fixes, which looks like half a metre per second, as fast as
//! a tired walker. So a pause is found by where the recorder *stayed*, not how fast it seemed to
//! go: a stretch of time in which every fix is within [`PAUSE_RADIUS_M`] of the first one, and
//! which lasts at least [`PAUSE_MIN_S`]. The two numbers are TurLink's choice: 10 m is above ordinary
//! GPS wander and below what a slow walker covers in a minute, and a minute is long enough that a stop
//! to look at the view or tie a shoe does not count, but a rest does.
//!
//! Everything else counts as moving, including a slow stretch, a stretch with no fixes in it (a
//! recording gap while moving looks the same as one while standing) and short stops.
//!
//! Both limits are inclusive: a fix exactly 10 m from the first one still stays, and a stay of
//! exactly 60 s is a pause. Time is whole milliseconds, so "exactly" means exactly.

use crate::geo::distance_m;
use crate::model::Point;

/// Every fix of a pause is within this many metres of the pause's first fix.
pub const PAUSE_RADIUS_M: f64 = 10.0;

/// A stay shorter than this, in seconds, is not a pause.
pub const PAUSE_MIN_S: i64 = 60;

/// Fixes closer together than this, in milliseconds, count as one when looking for a pause. Real
/// recorders write a fix every second or two (5 Hz at the very most), so for them nothing is
/// skipped. A file that packs thousands of fixes into a minute would otherwise make the search
/// quadratic: every fix of such a minute is compared with every other. Skipping costs a pause
/// at most this much at each end.
pub const MIN_FIX_SPACING_MS: i64 = 200;

/// The pauses in a run of fixes that all have a time and are in order: `(first, last)` indices,
/// inclusive, in order and never overlapping except that one pause may end where the next begins.
///
/// Each fix is compared with the pause's first one only while the stay is shorter than the
/// minimum, so the work is a small multiple of the number of fixes (at most
/// `PAUSE_MIN_S * 1000 / MIN_FIX_SPACING_MS` comparisons for each).
pub(crate) fn pauses(run: &[&Point]) -> Vec<(usize, usize)> {
    pauses_remembering(run, &mut [])
}

/// What the search found when it anchored a stay at one fix, as distances in fixes from that fix, so
/// that fixes inserted or removed *before* the anchor leave the answer valid. All zero is "not
/// searched yet".
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Probe {
    /// Where the search goes on: the next fix to anchor at. At least 1 once searched.
    next: u32,
    /// How far the pause reaches from the anchor, or 0 when the anchor starts none.
    pause: u32,
    /// The farthest fix the search looked at (a position, or the time of a fix skipped for being too
    /// close to the last). The answer can change only if a fix up to here does.
    seen: u32,
}

impl Probe {
    /// How many fixes after the anchor the search looked at, or 0 if it has not run. A change at or
    /// before `anchor + reach()` can change the answer; a change after it cannot.
    pub(crate) fn reach(self) -> usize {
        self.seen as usize
    }
}

/// [`pauses`] with a memory. `probes` is one slot per fix of the run (or empty, for no memory): a
/// slot that is searched is kept, and one that already was is not searched again. The walk over
/// the anchors is a lookup per fix, and the costly part (the distances) is done only for the slots
/// that are empty, so after an edit only the anchors that could see it are searched again. The
/// owner empties those (see `memo`); the answer is the same as with no memory at all.
pub(crate) fn pauses_remembering(run: &[&Point], probes: &mut [Probe]) -> Vec<(usize, usize)> {
    debug_assert!(probes.is_empty() || probes.len() == run.len());
    let mut found = Vec::new();
    let mut first = 0;
    // An anchor that is the last fix has nothing after it to stay with.
    while first + 1 < run.len() {
        let probe = match probes.get_mut(first) {
            Some(slot) if slot.next != 0 => *slot,
            Some(slot) => {
                *slot = probe_at(run, first);
                *slot
            }
            None => probe_at(run, first),
        };
        if probe.pause > 0 {
            found.push((first, first + probe.pause as usize));
        }
        first += probe.next as usize;
    }
    found
}

/// Searches from the fix `first`, which has a fix after it: how long a stay anchored there lasts
/// and where to go on from.
///
/// The fixes looked at are the first, then each one at least [`MIN_FIX_SPACING_MS`] after the one
/// looked at before it, and always the last: a recorder's fixes are a second or two apart, but a
/// file that packs thousands into a minute would otherwise make the search quadratic. Which fix
/// comes after another depends only on the fixes after it, and so does the whole search; that is
/// what makes remembering its result safe.
fn probe_at(run: &[&Point], first: usize) -> Probe {
    let last_fix = run.len() - 1;
    let mut seen = first;
    // The fix looked at after `from`: the first at least the minimum spacing later, else the last.
    let mut after = |from: usize| -> Option<usize> {
        let next = (from + 1..=last_fix)
            .find(|&candidate| {
                run[from]
                    .millis_until(run[candidate])
                    .is_some_and(|millis| millis >= MIN_FIX_SPACING_MS)
            })
            .or((from < last_fix).then_some(last_fix))?;
        seen = seen.max(next);
        Some(next)
    };
    let millis = |from: usize, to: usize| run[from].millis_until(run[to]).unwrap_or(0);
    let stays_near = |candidate: usize| distance_m(run[first], run[candidate]) <= PAUSE_RADIUS_M;
    let minimum = PAUSE_MIN_S * 1000;

    // How far the stay reaches until it has lasted long enough, or the recorder moves off...
    let mut last = first;
    while millis(first, last) < minimum {
        match after(last) {
            Some(next) if stays_near(next) => last = next,
            _ => break,
        }
    }
    if millis(first, last) < minimum {
        let next = after(first).expect("an anchor that is not the last fix has a fix after it");
        return Probe {
            next: (next - first) as u32,
            pause: 0,
            seen: (seen - first) as u32,
        };
    }
    // ...and, once it is a pause, how long it goes on.
    while let Some(next) = after(last) {
        if !stays_near(next) {
            break;
        }
        last = next;
    }
    Probe {
        next: (last - first) as u32,
        pause: (last - first) as u32,
        seen: (seen - first) as u32,
    }
}

/// The search as it was before it could remember (kept for the tests, which check the new one
/// against it on random runs): the fixes to look at are listed first, then searched with indices
/// into that list.
#[cfg(test)]
pub(crate) fn pauses_by_listing_the_fixes(run: &[&Point]) -> Vec<(usize, usize)> {
    let looked_at = sparse(run);
    let fix = |at: usize| run[looked_at[at]];
    let millis = |from: usize, to: usize| fix(from).millis_until(fix(to)).unwrap_or(0);
    let stays_near = |anchor: usize, candidate: usize| distance_m(fix(anchor), fix(candidate)) <= PAUSE_RADIUS_M;

    let mut found = Vec::new();
    let mut first = 0;
    while first + 1 < looked_at.len() {
        let mut last = first;
        while last + 1 < looked_at.len() && millis(first, last) < PAUSE_MIN_S * 1000 && stays_near(first, last + 1) {
            last += 1;
        }
        if millis(first, last) < PAUSE_MIN_S * 1000 {
            first += 1;
            continue;
        }
        while last + 1 < looked_at.len() && stays_near(first, last + 1) {
            last += 1;
        }
        found.push((looked_at[first], looked_at[last]));
        first = last;
    }
    found
}

/// The indices of the fixes to look at: the first, then every fix at least [`MIN_FIX_SPACING_MS`]
/// after the one before it, and always the last, so the end of a run is never cut off.
#[cfg(test)]
fn sparse(run: &[&Point]) -> Vec<usize> {
    let mut kept: Vec<usize> = Vec::new();
    for (index, fix) in run.iter().enumerate() {
        let spaced = kept.last().is_none_or(|&previous| {
            run[previous]
                .millis_until(fix)
                .is_some_and(|millis| millis >= MIN_FIX_SPACING_MS)
        });
        if spaced {
            kept.push(index);
        }
    }
    if let Some(last) = run.len().checked_sub(1)
        && kept.last() != Some(&last)
    {
        kept.push(last);
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::{Probe, pauses, pauses_by_listing_the_fixes, pauses_remembering, probe_at};
    use crate::model::Point;

    fn fix_at(north_m: f64, millis: i64) -> Point {
        let mut point = Point::new(61.5 + north_m / 111_195.0, 8.8);
        point.time_ms = Some(millis);
        point
    }

    fn fix(north_m: f64, second: i64) -> Point {
        fix_at(north_m, second * 1000)
    }

    fn find(fixes: &[Point]) -> Vec<(usize, usize)> {
        pauses(&fixes.iter().collect::<Vec<_>>())
    }

    #[test]
    fn walking_has_no_pauses() {
        let fixes: Vec<Point> = (0..100).map(|i| fix(i as f64 * 1.2, i)).collect();
        assert_eq!(find(&fixes), []);
    }

    #[test]
    fn a_rest_in_the_middle_is_one_pause_from_its_first_to_its_last_fix() {
        let mut fixes: Vec<Point> = (0..20).map(|i| fix(i as f64 * 20.0, i * 10)).collect();
        // Rest at 380 m, fixes every 10 s for 100 s, jittering by a metre or two.
        fixes.extend((1..=10).map(|i| fix(380.0 + (i % 3) as f64, 190 + i * 10)));
        fixes.extend((1..=5).map(|i| fix(380.0 + i as f64 * 20.0, 290 + i * 10)));
        assert_eq!(find(&fixes), [(19, 29)]);
    }

    #[test]
    fn a_stop_under_a_minute_is_not_a_pause() {
        let fixes: Vec<Point> = (0..=5).map(|i| fix(0.0, i * 11)).chain([fix(500.0, 70)]).collect();
        assert_eq!(find(&fixes), []);
    }

    #[test]
    fn exactly_a_minute_is_a_pause_and_a_millisecond_less_is_not() {
        let stay = |millis: i64| [fix(0.0, 0), fix_at(0.0, millis), fix(500.0, 120)];
        assert_eq!(find(&stay(60_000)), [(0, 1)]);
        assert_eq!(find(&stay(59_999)), []);
        assert_eq!(find(&stay(59_000)), []);
    }

    #[test]
    fn exactly_ten_metres_from_the_first_fix_still_stays_and_a_little_more_does_not() {
        // Out to `distance` for the second half of a minute and back, so the only thing that
        // decides is whether the far fixes are within the radius of the first.
        let stay = |distance: f64| [fix(0.0, 0), fix(distance, 30), fix(0.0, 60), fix(500.0, 120)];
        assert_eq!(find(&stay(9.9)), [(0, 2)]);
        assert_eq!(find(&stay(10.1)), []);
    }

    #[test]
    fn drifting_away_slowly_is_not_a_stay() {
        // 0.2 m/s for ten minutes: 120 m, far beyond the radius.
        let fixes: Vec<Point> = (0..=60).map(|i| fix(i as f64 * 2.0, i * 10)).collect();
        assert_eq!(find(&fixes), []);
    }

    #[test]
    fn a_recording_gap_in_one_place_is_a_pause() {
        let fixes = [fix(0.0, 0), fix(2.0, 600), fix(300.0, 660)];
        assert_eq!(find(&fixes), [(0, 1)]);
    }

    #[test]
    fn two_rests_are_two_pauses() {
        let mut fixes: Vec<Point> = (0..=7).map(|i| fix(0.0, i * 10)).collect();
        fixes.extend((1..=5).map(|i| fix(200.0 + i as f64 * 100.0, 70 + i * 10)));
        fixes.extend((1..=7).map(|i| fix(700.0, 120 + i * 10)));
        assert_eq!(find(&fixes), [(0, 7), (12, 19)]);
    }

    #[test]
    fn nothing_to_compare_is_no_pause() {
        assert_eq!(find(&[]), []);
        assert_eq!(find(&[fix(0.0, 0)]), []);
    }

    #[test]
    fn a_pile_of_fixes_in_no_time_is_neither_slow_nor_a_pause() {
        let fixes: Vec<Point> = (0..3_000).map(|_| fix(0.0, 0)).collect();
        assert_eq!(find(&fixes), []);
    }

    #[test]
    fn a_file_denser_than_any_recorder_is_still_a_pause_when_it_stands_still() {
        // 100,000 fixes a millisecond apart: 100 seconds in one place.
        let fixes: Vec<Point> = (0..100_000).map(|i| fix_at(0.0, i)).collect();
        assert_eq!(find(&fixes), [(0, 99_999)]);
    }

    #[test]
    fn a_dense_file_that_moves_has_no_pause() {
        // A millimetre a fix, a fix a millisecond: a metre a second for two minutes.
        let fixes: Vec<Point> = (0..120_000).map(|i| fix_at(i as f64 * 0.001, i)).collect();
        assert_eq!(find(&fixes), []);
    }

    /// Runs of fixes that rest, wander and bunch up, from a fixed seed (xorshift), as a recorder's do.
    fn random_runs() -> impl Iterator<Item = Vec<Point>> {
        let mut state = 0x2545_F491_4F6C_DD1D_u64;
        let mut next = move |below: u64| {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            state.wrapping_mul(0x2545_F491_4F6C_DD1D) % below
        };
        (0..600).map(move |_| {
            let (mut north, mut millis) = (0.0, 0_i64);
            (0..2 + next(250) as usize)
                .map(|_| {
                    // Often within the minimum spacing, sometimes a long silence; at rest or a stride away.
                    millis += [0, 50, 150, 199, 200, 201, 999, 2_000, 5_000, 20_000][next(10) as usize];
                    north += if next(3) == 0 {
                        next(40) as f64
                    } else {
                        next(5) as f64 * 0.8
                    };
                    fix_at(north, millis)
                })
                .collect()
        })
    }

    #[test]
    fn the_search_that_remembers_finds_what_the_one_that_listed_the_fixes_found() {
        let mut with_pauses = 0;
        for (number, fixes) in random_runs().enumerate() {
            let run: Vec<&Point> = fixes.iter().collect();
            let found = pauses_by_listing_the_fixes(&run);
            assert_eq!(pauses(&run), found, "run {number}");
            // With a memory, whether it starts empty or is read back from what it kept.
            let mut probes = vec![Probe::default(); run.len()];
            assert_eq!(pauses_remembering(&run, &mut probes), found, "run {number}");
            assert_eq!(pauses_remembering(&run, &mut probes), found, "run {number}, read back");
            with_pauses += usize::from(!found.is_empty());
        }
        assert!(with_pauses > 50, "the runs must have pauses in them: {with_pauses}");
    }

    #[test]
    fn what_an_anchor_looked_at_is_how_far_a_change_could_matter() {
        // Every answer depends on the fixes up to its reach and no further: change a fix beyond the
        // reach of an anchor and the same search from that anchor says the same, whatever the change.
        let mut checked = 0;
        for fixes in random_runs().take(120) {
            let run: Vec<&Point> = fixes.iter().collect();
            let mut probes = vec![Probe::default(); run.len()];
            pauses_remembering(&run, &mut probes);
            for (anchor, probe) in probes.iter().enumerate().filter(|(_, probe)| probe.reach() > 0) {
                let beyond = anchor + probe.reach() + 1;
                if beyond >= run.len() {
                    continue;
                }
                let mut changed = fixes.clone();
                changed[beyond] = fix_at(9_999.0, changed[beyond].time_ms.unwrap());
                let after: Vec<&Point> = changed.iter().collect();
                assert_eq!(probe_at(&after, anchor), *probe, "anchor {anchor}");
                checked += 1;
            }
        }
        assert!(checked > 1_000, "{checked}");
    }
}
