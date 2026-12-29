//! The owner's calendar and individual walks. Decide eligibility and record winners
//! before rounding, then round the sums once for each point the graph can show.

use super::{TrackRow, User};
use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::time::{ToSpan, civil::Date};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use turlink_core::Fix;
use turlink_core::energy::active_kcal;
use turlink_core::hours::{Sensors, walk_hours};

#[derive(FromRow)]
struct Reading {
    trip_id: i64,
    uuid: Uuid,
    started: Date,
    day: Date,
    hour: i16,
    distance_m: f64,
    moving_s: f64,
    steps: Option<i64>,
    ascent_m: Option<f64>,
    highest_m: Option<f64>,
}

#[derive(Default)]
struct Sum {
    distance: f64,
    time: f64,
    steps: Option<i64>,
    climb: Option<f64>,
    calories: f64,
}

impl Sum {
    fn add(&mut self, distance: f64, moving: f64, steps: Option<i64>, climb: Option<f64>, weight: Option<f64>) {
        self.distance += distance;
        self.time += moving;
        if let Some(n) = steps {
            *self.steps.get_or_insert(0) += n;
        }
        if let Some(n) = climb {
            *self.climb.get_or_insert(0.0) += n;
        }
        if let Some(kg) = weight {
            self.calories += active_kcal(distance, moving, kg);
        }
    }

    // The optional fifth value keeps the response small for walkers without a weight.
    fn values(&self, energy: bool) -> Vec<Option<i64>> {
        let mut values = Vec::with_capacity(4 + usize::from(energy));
        values.extend([
            Some(rounded(self.distance)),
            Some(rounded(self.time)),
            self.steps,
            self.climb.map(rounded),
        ]);
        if energy {
            values.push(Some(rounded(self.calories)));
        }
        values
    }

    fn walk(&self, weight: Option<f64>) -> Value {
        json!({
            "distance_m": rounded(self.distance),
            "moving_s": rounded(self.time),
            "steps": self.steps,
            "ascent_m": self.climb.map(rounded),
            "active_kcal": weight.map(|_| rounded(self.calories)),
        })
    }
}

fn rounded(n: f64) -> i64 {
    n.round() as i64
}

#[derive(FromRow)]
struct WalkHour {
    distance_m: f64,
    moving_s: f64,
    steps: Option<i64>,
    ascent_m: Option<f64>,
}

/// One finished walk, even when too short or excluded from the owner's calendar.
pub(crate) async fn walk(id: u64, weight: Option<f64>) -> laravel::Result<Option<Value>> {
    let hours = db::query!(
        "SELECT distance_m, moving_s, steps, ascent_m FROM trip_hours
          WHERE trip_id = {id} ORDER BY day, hour"
    )
    .select_as::<WalkHour>()
    .await?;
    let mut sum = Sum::default();
    for h in &hours {
        sum.add(h.distance_m, h.moving_s, h.steps, h.ascent_m, weight);
    }
    Ok((!hours.is_empty()).then(|| sum.walk(weight)))
}

/// Before the hourly backfill, use the same unthinned points already needed for the owner's track.
pub(crate) fn walk_from_track(rows: &[TrackRow], offset: i32, weight: Option<f64>) -> Option<Value> {
    let fixes: Vec<_> = rows.iter().map(Fix::from).collect();
    let sensors: Vec<_> = rows
        .iter()
        .map(|row| {
            let readings = row.sensors.as_ref().expect("the walk read includes speed and steps");
            Sensors {
                speed_ms: readings.speed,
                steps: readings.steps,
            }
        })
        .collect();
    let hours = walk_hours(&fixes, &sensors, offset);
    let mut sum = Sum::default();
    for h in &hours {
        sum.add(h.distance_m, h.moving_s, h.steps, h.ascent_m, weight);
    }
    (!hours.is_empty()).then(|| sum.walk(weight))
}

/// The three counts are distinct contributors, contributors with steps and those with heights.
#[derive(Default, Serialize)]
struct Coverage(usize, usize, usize);

impl Coverage {
    fn include(&mut self, hours: &[Reading]) {
        self.0 += 1;
        self.1 += usize::from(hours.iter().any(|h| h.steps.is_some()));
        self.2 += usize::from(hours.iter().any(|h| h.ascent_m.is_some()));
    }
}

#[derive(Default)]
struct Day {
    sum: Sum,
    starts: usize,
    coverage: Coverage,
}

#[derive(Default)]
struct Calendar {
    days: BTreeMap<Date, Day>,
    months: BTreeMap<String, [f64; 24]>,
    coverage: BTreeMap<String, Coverage>,
    longest: Option<(f64, Uuid)>,
    highest: Option<(f64, Uuid)>,
}

fn best<T>(winner: &mut Option<(f64, T)>, value: f64, target: T) {
    if winner.as_ref().is_none_or(|(n, _)| value > *n) {
        *winner = Some((value, target));
    }
}

fn record<T: Serialize>(value: Option<(f64, T)>) -> Value {
    value.map_or(Value::Null, |(n, target)| json!([rounded(n), target]))
}

impl Calendar {
    // Each slice is one trip in local date order, so a New Year crossing counts once in
    // all time, once in each year's coverage and only on the original date for starts.
    fn include(&mut self, trip: &[Reading], weight: Option<f64>) {
        let distance = trip.iter().map(|h| h.distance_m).sum::<f64>();
        if distance < 200.0 {
            return;
        }
        let first = &trip[0];
        best(&mut self.longest, distance, first.uuid);
        self.days.entry(first.started).or_default().starts += 1;
        self.coverage.entry("all".into()).or_default().include(trip);
        for year in trip.chunk_by(|a, b| a.day.year() == b.day.year()) {
            self.coverage
                .entry(year[0].day.year().to_string())
                .or_default()
                .include(year);
            for month in year.chunk_by(|a, b| a.day.month() == b.day.month()) {
                let key = month[0].day.strftime("%Y-%m").to_string();
                self.coverage.entry(key.clone()).or_default().include(month);
                let clock = self.months.entry(key).or_default();
                for group in month.chunk_by(|a, b| a.day == b.day) {
                    let day = self.days.entry(group[0].day).or_default();
                    day.coverage.include(group);
                    for h in group {
                        day.sum.add(h.distance_m, h.moving_s, h.steps, h.ascent_m, weight);
                        clock[h.hour as usize] += h.distance_m;
                        if let Some(peak) = h.highest_m {
                            best(&mut self.highest, peak, h.uuid);
                        }
                    }
                }
            }
        }
    }

    fn answer(self, unfinished: Option<Unfinished>, energy: bool) -> Value {
        let mut climb = None;
        let mut steps = None;
        let mut weeks = BTreeSet::new();
        let mut days = Vec::with_capacity(self.days.len());
        for (date, day) in self.days {
            if day.starts > 0 {
                weeks.insert(date - i64::from(date.weekday().to_monday_zero_offset()).days());
            }
            if let Some(n) = day.sum.climb {
                best(&mut climb, n, date);
            }
            if let Some(n) = day.sum.steps {
                best(&mut steps, n as f64, date);
            }
            days.push((date, day.sum.values(energy), day.starts, day.coverage));
        }
        let months: BTreeMap<_, _> = self
            .months
            .into_iter()
            .map(|(key, hours)| (key, hours.map(rounded)))
            .collect();
        json!({"days":days,"months":months,"coverage":self.coverage,"unfinished":unfinished,
            "records":{"distance":record(self.longest),"height":record(self.highest),"climb":record(climb),
            "steps":record(steps),"streak":streak(weeks)}})
    }
}

fn streak(weeks: BTreeSet<Date>) -> Option<(usize, Date, Date)> {
    let mut best = None;
    let mut run = 0;
    let mut previous = None;
    for monday in weeks {
        run = if previous == Some(monday - 7.days()) {
            run + 1
        } else {
            1
        };
        previous = Some(monday);
        if best.is_none_or(|(n, _, _)| run > n) {
            best = Some((run, monday - ((run as i64 - 1) * 7).days(), monday + 6.days()));
        }
    }
    best
}

#[derive(FromRow, Serialize)]
struct Unfinished {
    count: i64,
    uuid: Uuid,
    distance_m: i64,
    last_fix_ms: i64,
}

/// Daily totals and records of one owner, in chronological order for stable ties.
pub async fn overview(user: &User) -> laravel::Result<Value> {
    let owner = user.id;
    let hours = db::query!(
        "SELECT h.trip_id, t.uuid,
        ((t.started_at AT TIME ZONE 'UTC') + t.utc_offset_s * interval '1 second')::date AS started,
        h.day, h.hour, h.distance_m, h.moving_s, h.steps, h.ascent_m, h.highest_m
        FROM trip_hours h JOIN trips t ON t.id = h.trip_id AND t.user_id = h.user_id
        WHERE h.user_id = {owner} AND t.ended_at IS NOT NULL AND t.in_stats
        ORDER BY t.started_at, h.trip_id, h.day, h.hour"
    )
    .select_as::<Reading>()
    .await?;
    let mut calendar = Calendar::default();
    for trip in hours.chunk_by(|a, b| a.trip_id == b.trip_id) {
        calendar.include(trip, user.weight_kg);
    }
    let unfinished = db::query!(
        "SELECT count(*) OVER () AS count, uuid, round(distance_m)::bigint AS distance_m, last_fix_ms
        FROM trips WHERE user_id = {owner} AND ended_at IS NULL AND point_count > 0 AND last_fix_ms IS NOT NULL
        ORDER BY last_fix_ms DESC, id DESC LIMIT 1"
    )
    .select_one_as::<Unfinished>()
    .await?;
    Ok(calendar.answer(unfinished, user.weight_kg.is_some()))
}

#[derive(FromRow)]
struct Detail {
    trip_id: i64,
    uuid: Uuid,
    name: Option<String>,
    whole: f64,
    started: Date,
    day: Date,
    hour: i16,
    distance_m: f64,
    moving_s: f64,
    steps: Option<i64>,
    ascent_m: Option<f64>,
}

/// A single calendar month. The inner aggregate sees both halves of a midnight crossing
/// even when only one of those dates falls in the requested month.
pub async fn month(user: &User, first: Date) -> laravel::Result<Value> {
    let owner = user.id;
    let last = first.last_of_month();
    let rows = db::query!(
        "WITH eligible AS (
        SELECT a.trip_id FROM trip_hours a
        WHERE a.user_id = {owner} AND a.trip_id IN (
            SELECT trip_id FROM trip_hours WHERE user_id = {owner} AND day BETWEEN {first} AND {last})
        GROUP BY a.trip_id HAVING sum(a.distance_m) >= 200)
        SELECT h.trip_id, t.uuid, t.name, t.distance_m AS whole,
           ((t.started_at AT TIME ZONE 'UTC') + t.utc_offset_s * interval '1 second')::date AS started,
           h.day, h.hour, h.distance_m, h.moving_s, h.steps, h.ascent_m
        FROM trip_hours h JOIN eligible e USING(trip_id)
        JOIN trips t ON t.id = h.trip_id AND t.user_id = h.user_id
        WHERE h.user_id = {owner} AND h.day BETWEEN {first} AND {last} AND t.ended_at IS NOT NULL AND t.in_stats
        ORDER BY h.day, t.started_at, h.trip_id, h.hour"
    )
    .select_as::<Detail>()
    .await?;
    let mut days = BTreeMap::new();
    for day in rows.chunk_by(|a, b| a.day == b.day) {
        let mut hours = BTreeMap::<i16, Sum>::new();
        let mut walks = Vec::new();
        for trip in day.chunk_by(|a, b| a.trip_id == b.trip_id) {
            let first = &trip[0];
            let mut distance = 0.0;
            for h in trip {
                distance += h.distance_m;
                let hour = hours.entry(h.hour).or_default();
                hour.add(h.distance_m, h.moving_s, h.steps, h.ascent_m, user.weight_kg);
            }
            walks.push(
                json!({"uuid":first.uuid,"name":first.name,"distance_m":rounded(distance),
                "whole_m":rounded(first.whole),"began_earlier":first.started<first.day}),
            );
        }
        let hours: Vec<_> = hours
            .into_iter()
            .map(|(hour, sum)| (hour, sum.values(user.weight_kg.is_some())))
            .collect();
        days.insert(day[0].day.to_string(), json!({"hours":hours,"walks":walks}));
    }
    Ok(json!({"month":first.strftime("%Y-%m").to_string(),"days":days}))
}
