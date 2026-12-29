//! Statistics of a recording split into local hours. A leg stays in the hour where it began,
//! even across midnight. A gap of years therefore costs no more rows than a gap of seconds.

use std::collections::BTreeMap;

use crate::Fix;
use crate::heights::{climb_with, filtered};
use crate::trim::{Sample, Track, WALKING};

/// Extra readings for one fix, in the same order as the recording.
#[derive(Debug, Default, Clone, Copy)]
pub struct Sensors {
    /// Horizontal speed measured by the device.
    pub speed_ms: Option<f64>,
    /// Cumulative steps since recording began, possibly sparse or reset.
    pub steps: Option<i32>,
}

/// What was walked in one hour, before any rounding or minimum trip length.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Hour {
    /// Whole hours from local midnight on 1 January 1970.
    pub local_hour: i64,
    /// Metres outside drives.
    pub distance_m: f64,
    /// Seconds outside drives and pauses.
    pub moving_s: f64,
    /// Counted rises, absent without a pair of heights.
    pub ascent_m: Option<f64>,
    /// Highest filtered height, including the end of the last leg.
    pub highest_m: Option<f64>,
    /// Growth between known counter readings, absent without a pair.
    pub steps: Option<i64>,
}

/// A reversed clock can make timed runs overlap. As in `compute_stats`, pauses take
/// priority and the total cannot exceed the span from the earliest to the latest fix.
fn moving_limit(fixes: &[Fix], paused: &[bool]) -> i64 {
    if fixes.is_sorted_by_key(|fix| fix.time_ms) {
        return i64::MAX;
    }
    let mut first = fixes[0].time_ms;
    let mut last = first;
    let mut stopped = 0_i64;
    for (i, fix) in fixes.iter().enumerate().skip(1) {
        first = first.min(fix.time_ms);
        last = last.max(fix.time_ms);
        if paused[i] {
            stopped = stopped.saturating_add(fix.time_ms.saturating_sub(fixes[i - 1].time_ms));
        }
    }
    last.saturating_sub(first).saturating_sub(stopped).max(0)
}

/// Keep milliseconds integral until the hour is complete, just as the trip totals do.
#[derive(Default)]
struct Bucket {
    hour: Hour,
    moving_ms: i64,
}

/// Measures the owner's continuous walked stretches. Missing sensor rows mean unknown readings.
pub fn walk_hours(fixes: &[Fix], sensors: &[Sensors], utc_offset_s: i32) -> Vec<Hour> {
    let samples: Vec<_> = fixes
        .iter()
        .enumerate()
        .map(|(i, fix)| Sample {
            lat: fix.lat,
            lon: fix.lon,
            ele: fix.ele,
            time_ms: Some(fix.time_ms),
            speed_ms: sensors.get(i).and_then(|s| s.speed_ms),
            new_segment: fix.new_segment,
        })
        .collect();
    let track = Track::new(&samples);
    let mut drive = vec![false; fixes.len()];
    let mut paused = vec![false; fixes.len()];
    for (a, b) in track.drives(&WALKING) {
        drive[a + 1..=b].fill(true);
    }
    for (a, b) in track.pauses() {
        paused[a + 1..=b].fill(true);
    }
    let mut hours = BTreeMap::new();
    let local = |i: usize| {
        fixes[i]
            .time_ms
            .saturating_add(i64::from(utc_offset_s) * 1000)
            .div_euclid(3_600_000)
    };
    let mut start = 0;
    // Split before filtering so a pass crossed by car cannot raise either side of the walk.
    for end in 1..=fixes.len() {
        if end < fixes.len() && !fixes[end].new_segment && !drive[end] {
            continue;
        }
        if end > start + 1 {
            let mut remaining = moving_limit(&fixes[start..end], &paused[start..end]);
            let mut previous = None;
            for i in start..end {
                if i + 1 < end {
                    let local_hour = local(i);
                    let bucket = hours.entry(local_hour).or_insert_with(Bucket::default);
                    bucket.hour.distance_m += track.along_m[i + 1] - track.along_m[i];
                    if !paused[i + 1] {
                        let elapsed = fixes[i + 1]
                            .time_ms
                            .saturating_sub(fixes[i].time_ms)
                            .clamp(0, remaining);
                        bucket.moving_ms = bucket.moving_ms.saturating_add(elapsed);
                        remaining -= elapsed;
                    }
                }
                if let Some(count) = sensors.get(i).and_then(|s| s.steps) {
                    if let Some((index, last)) = previous
                        && count >= last
                    {
                        let hour = &mut hours.get_mut(&local(index)).expect("the earlier leg has an hour").hour;
                        *hour.steps.get_or_insert(0) += i64::from(count) - i64::from(last);
                    }
                    previous = Some((i, count));
                }
            }
            let run = &track.heights[start..end];
            let (_, profile) = filtered(run);
            let known: Vec<_> = (start..end)
                .filter(|&i| fixes[i].ele.is_some_and(f64::is_finite))
                .collect();
            let key = |index: usize| local(known[index].saturating_sub(1).max(start));
            for (i, &height) in profile.iter().enumerate() {
                let hour = &mut hours.get_mut(&key(i)).expect("a height on a walked leg").hour;
                hour.highest_m = Some(hour.highest_m.map_or(height, |h| h.max(height)));
            }
            climb_with(&profile, |i, rise| {
                let hour = &mut hours.get_mut(&key(i)).expect("a rise on a walked leg").hour;
                *hour.ascent_m.get_or_insert(0.0) += rise;
            });
        }
        start = end;
    }
    hours
        .into_iter()
        .map(|(local_hour, bucket)| Hour {
            local_hour,
            moving_s: bucket.moving_ms as f64 / 1000.0,
            ..bucket.hour
        })
        .collect()
}
