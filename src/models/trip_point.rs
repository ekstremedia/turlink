//! One fix of a trip, as it is stored (`docs/app-api.md`, "One point").
//!
//! The trip's `seq` identifies a point across uploads, owner corrections and privacy deletions.
//! A row has no separate id. The owning model is `Trip` (`models::trip`).

use laravel::db::{self, FromRow, Row};
use laravel::time::Timestamp;
use serde_json::Value;
use std::sync::Arc;
use turlink_core::Fix;
use turlink_core::hours::Sensors as Readings;

/// A row of `trip_points`. The columns are the contract's keys (a key the device did not send is `None`,
/// "unknown", never `0`); each sensor has a typed column of its own.
#[derive(Debug, Clone, PartialEq)]
pub struct TripPoint {
    /// The trip the point belongs to (`trips.id`).
    pub trip_id: u64,
    /// The point's number in the device's upload.
    pub seq: i32,
    /// When the device took the fix (the contract's `t`), UTC to the millisecond.
    pub recorded_at: Timestamp,
    /// Degrees north, WGS 84.
    pub lat: f64,
    /// Degrees east, WGS 84.
    pub lon: f64,
    /// Metres above mean sea level.
    pub ele: Option<f64>,
    /// Horizontal accuracy of the fix, in metres.
    pub h_acc: Option<f64>,
    /// Vertical accuracy of the fix, in metres.
    pub v_acc: Option<f64>,
    /// Speed over the ground, in metres per second.
    pub speed: Option<f64>,
    /// Direction of travel, in degrees from north (0 up to, not including, 360).
    pub bearing: Option<f64>,
    /// Direction the phone points, in degrees from north (0 up to, not including, 360).
    pub compass: Option<f64>,
    /// Air pressure, in hectopascals.
    pub pressure: Option<f64>,
    /// Steps counted since the recording began, outside hidden zones.
    pub steps: Option<i32>,
    /// Battery level, in per cent.
    pub battery: Option<i16>,
    /// Whether the phone was charging.
    pub charging: Option<bool>,
    /// Battery temperature, in degrees Celsius.
    pub battery_temp: Option<f64>,
    /// The kind of network: `wifi`, `cellular`, `ethernet`, `other` or `none`.
    pub net_transport: Option<String>,
    /// Whether the network was metered.
    pub net_metered: Option<bool>,
    /// Whether the phone was roaming.
    pub net_roaming: Option<bool>,
    /// Whether the system had validated the network's internet access.
    pub net_validated: Option<bool>,
    /// The cellular generation: `2g`, `3g`, `4g` or `5g`.
    pub net_type: Option<String>,
    /// Signal strength, in dBm.
    pub net_signal_dbm: Option<i16>,
    /// What the phone thought the person was doing: `still`, `walking`, `running`, `cycling`, `vehicle` or `unknown`.
    pub detected_activity: Option<String>,
    /// How many satellites the fix used.
    pub satellites: Option<i16>,
    /// This point starts a new segment.
    pub new_segment: bool,
}

/// What the numbers of a trip are computed from: a stored point's position, height, time and mark, read
/// without any of the sensors.
#[derive(Debug, FromRow)]
pub struct StoredFix {
    pub seq: i32,
    pub t: i64,
    pub lat: f64,
    pub lon: f64,
    pub ele: Option<f64>,
    pub new_segment: bool,
}

/// A stored point as `GET trips/{uuid}` reads it: what every track has, and the sensors when the request asked for
/// one of them (`fields`).
#[derive(Debug)]
pub struct TrackRow {
    pub fix: StoredFix,
    /// Boxed, so that the rows of the ordinary read stay small.
    pub sensors: Option<Box<Sensors>>,
}

/// The sensors of a stored point, as [`TripPoint`] describes them.
#[derive(Debug, FromRow)]
pub struct Sensors {
    pub h_acc: Option<f64>,
    pub v_acc: Option<f64>,
    pub speed: Option<f64>,
    pub bearing: Option<f64>,
    pub compass: Option<f64>,
    pub pressure: Option<f64>,
    pub steps: Option<i32>,
    pub battery: Option<i16>,
    pub charging: Option<bool>,
    pub battery_temp: Option<f64>,
    pub net_transport: Option<String>,
    pub net_metered: Option<bool>,
    pub net_roaming: Option<bool>,
    pub net_validated: Option<bool>,
    pub net_type: Option<String>,
    pub net_signal_dbm: Option<i16>,
    pub detected_activity: Option<String>,
    pub satellites: Option<i16>,
}

/// Just the extra columns the trimmer and step counter need when a recording ends.
#[derive(FromRow)]
struct Recorded {
    seq: i32,
    t: i64,
    lat: f64,
    lon: f64,
    ele: Option<f64>,
    new_segment: bool,
    speed: Option<f64>,
    steps: Option<i32>,
}

/// A row with every sensor's column beside the fix's.
struct Sensed(TrackRow);

impl FromRow for Sensed {
    fn from_row(row: &Row) -> laravel::Result<Sensed> {
        Ok(Sensed(TrackRow {
            fix: StoredFix::from_row(row)?,
            sensors: Some(Box::new(Sensors::from_row(row)?)),
        }))
    }
}

impl TrackRow {
    /// The point's value of `field` (a name of [`TripPoint::FIELDS`]) as the track's array of it holds it: `null` for
    /// "unknown".
    pub fn value(&self, field: &str) -> Value {
        if field == "seq" {
            return self.fix.seq.into();
        }
        let Some(of) = self.sensors.as_deref() else {
            return Value::Null;
        };

        match field {
            "h_acc" => number(of.h_acc),
            "v_acc" => number(of.v_acc),
            "speed" => number(of.speed),
            "bearing" => number(of.bearing),
            "compass" => number(of.compass),
            "pressure" => number(of.pressure),
            "steps" => of.steps.into(),
            "battery" => of.battery.into(),
            "charging" => of.charging.into(),
            "battery_temp" => number(of.battery_temp),
            "net_transport" => of.net_transport.as_deref().into(),
            "net_metered" => of.net_metered.into(),
            "net_roaming" => of.net_roaming.into(),
            "net_validated" => of.net_validated.into(),
            "net_type" => of.net_type.as_deref().into(),
            "net_signal_dbm" => of.net_signal_dbm.into(),
            "detected_activity" => of.detected_activity.as_deref().into(),
            "satellites" => of.satellites.into(),
            _ => Value::Null,
        }
    }

    /// Whether the point has any sensor's value. Only for rows that were read with the sensors.
    pub fn has_sensors(&self) -> bool {
        TripPoint::FIELDS
            .iter()
            .any(|field| *field != "seq" && !self.value(field).is_null())
    }
}

/// A sensor's number as the contract's first version wrote it, which was PostgreSQL's JSON read by `serde_json`: a whole
/// number without `.0` and no negative zero, where `Value::from` would write `5.0` and `-0.0`. A fraction is written and
/// read back because `serde_json` may read 17 digits as the number next to the one that was written, and the answer
/// must stay the same to the byte.
fn number(value: Option<f64>) -> Value {
    match value {
        None => Value::Null,
        // No rule of a point lets a number in that is near the 2^53 where a whole number stops being exact.
        #[expect(
            clippy::cast_possible_truncation,
            reason = "the rules of a point keep it far below an i64"
        )]
        Some(value) if value.fract() == 0.0 => (value as i64).into(),
        Some(value) => Value::from(value).to_string().parse().unwrap_or(Value::Null),
    }
}

impl TripPoint {
    /// The keys of a point that `GET trips/{uuid}?fields=` may add to a track as an array of their own: `seq`
    /// and the sensors. `t`, `lat`, `lon` and `ele` are in every track and the breaks are its `starts`, so
    /// those are not among them. This is an allow-list: a name from a request is only ever put in a query
    /// after it is found here.
    pub const FIELDS: [&'static str; 19] = [
        "seq",
        "h_acc",
        "v_acc",
        "speed",
        "bearing",
        "compass",
        "pressure",
        "steps",
        "battery",
        "charging",
        "battery_temp",
        "net_transport",
        "net_metered",
        "net_roaming",
        "net_validated",
        "net_type",
        "net_signal_dbm",
        "detected_activity",
        "satellites",
    ];

    /// Stores `points` in one multi-row insert (one statement, whatever the batch: 25 parameters a row, so 500
    /// points are 12,500 of PostgreSQL's 65,535). The caller holds the trip's lock and has decided that these
    /// numbers are new.
    pub async fn insert(points: &[TripPoint]) -> laravel::Result<u64> {
        let stored = db::query!(
            "INSERT INTO trip_points (trip_id, seq, recorded_at, lat, lon, ele, h_acc, v_acc, speed, bearing, compass,
                 pressure, steps, battery, charging, battery_temp, net_transport, net_metered, net_roaming,
                 net_validated, net_type, net_signal_dbm, detected_activity, satellites, new_segment)
             VALUES {...points(trip_id, seq, recorded_at, lat, lon, ele, h_acc, v_acc, speed, bearing, compass,
                 pressure, steps, battery, charging, battery_temp, net_transport, net_metered, net_roaming,
                 net_validated, net_type, net_signal_dbm, detected_activity, satellites, new_segment)}"
        )
        .insert()
        .await?;

        Ok(stored.rows_affected())
    }

    /// The points of a trip in the order of their numbers, for a track, each with its sensors when `fields` (names of
    /// [`FIELDS`](Self::FIELDS)) has one of them. Both statements are fixed: nothing from a request is part of the SQL.
    pub async fn track_of(trip_id: u64, fields: &[&str]) -> laravel::Result<Vec<TrackRow>> {
        // Every fix has its `seq`, so asking for that alone (the search for a hidden zone's points) reads no more.
        if fields.iter().all(|field| *field == "seq") {
            let fixes = Self::fixes_of(trip_id).await?;

            return Ok(fixes.into_iter().map(|fix| TrackRow { fix, sensors: None }).collect());
        }
        let rows = db::query!(
            "SELECT seq, (extract(epoch FROM recorded_at) * 1000)::bigint AS t, lat, lon, ele, new_segment,
                    h_acc, v_acc, speed, bearing, compass, pressure, steps, battery, charging, battery_temp,
                    net_transport, net_metered, net_roaming, net_validated, net_type, net_signal_dbm,
                    detected_activity, satellites
             FROM trip_points WHERE trip_id = {trip_id} ORDER BY seq"
        )
        .select_as::<Sensed>()
        .await?;

        Ok(rows.into_iter().map(|Sensed(row)| row).collect())
    }

    /// Whether point `seq` of the trip is stored: one probe of the primary key `(trip_id, seq)`.
    pub async fn is_stored(trip_id: u64, seq: i32) -> laravel::Result<bool> {
        let found = db::query!("SELECT 1 FROM trip_points WHERE trip_id = {trip_id} AND seq = {seq}")
            .select_one_as::<i32>()
            .await?;

        Ok(found.is_some())
    }

    /// Whether at least two points are stored in `from..=to`, the least that is still a track: two entries of the
    /// primary key `(trip_id, seq)` at most are read.
    pub async fn has_two_between(trip_id: u64, from: i32, to: i32) -> laravel::Result<bool> {
        let second = db::query!(
            "SELECT 1 FROM trip_points WHERE trip_id = {trip_id} AND seq BETWEEN {from} AND {to}
             ORDER BY seq OFFSET 1 LIMIT 1"
        )
        .select_one_as::<i32>()
        .await?;

        Ok(second.is_some())
    }

    /// The highest `seq` stored for the trip, `None` with no point: the last entry of the primary key.
    pub async fn last_seq(trip_id: u64) -> laravel::Result<Option<i32>> {
        db::query!("SELECT seq FROM trip_points WHERE trip_id = {trip_id} ORDER BY seq DESC LIMIT 1")
            .select_one_as::<i32>()
            .await
    }

    /// The fixes of a trip in the order of their numbers: what its totals, its line and its GPX file are
    /// computed from.
    pub async fn fixes_of(trip_id: u64) -> laravel::Result<Vec<StoredFix>> {
        db::query!(
            "SELECT seq, (extract(epoch FROM recorded_at) * 1000)::bigint AS t, lat, lon, ele, new_segment
             FROM trip_points WHERE trip_id = {trip_id} ORDER BY seq"
        )
        .select_as::<StoredFix>()
        .await
    }

    /// Fetch the two sensor columns only for a fold or backfill, in the same pass as the track.
    pub(super) async fn recording(trip_id: u64) -> laravel::Result<(Arc<[Fix]>, Vec<Readings>, Option<i32>)> {
        let rows = db::query!(
            "SELECT seq, (extract(epoch FROM recorded_at) * 1000)::bigint AS t, lat, lon, ele, new_segment, speed, steps
            FROM trip_points WHERE trip_id = {trip_id} ORDER BY seq"
        )
        .select_as::<Recorded>()
        .await?;
        let last = rows.last().map(|r| r.seq);
        let fixes = rows
            .iter()
            .map(|r| Fix {
                lat: r.lat,
                lon: r.lon,
                ele: r.ele,
                time_ms: r.t,
                new_segment: r.new_segment,
            })
            .collect();
        let sensors = rows
            .into_iter()
            .map(|r| Readings {
                speed_ms: r.speed,
                steps: r.steps,
            })
            .collect();
        Ok((fixes, sensors, last))
    }

    /// The first `count` and the last `count` fixes of a trip, each in the order of their numbers: two short walks along
    /// the primary key, however long the trip is. Of a trip with fewer than twice `count` they overlap.
    pub async fn ends_of(trip_id: u64, count: usize) -> laravel::Result<(Vec<StoredFix>, Vec<StoredFix>)> {
        let count = i64::try_from(count).expect("a small number");
        let first = db::query!(
            "SELECT seq, (extract(epoch FROM recorded_at) * 1000)::bigint AS t, lat, lon, ele, new_segment
             FROM trip_points WHERE trip_id = {trip_id} ORDER BY seq LIMIT {count}"
        )
        .select_as::<StoredFix>()
        .await?;
        let mut last = db::query!(
            "SELECT seq, (extract(epoch FROM recorded_at) * 1000)::bigint AS t, lat, lon, ele, new_segment
             FROM trip_points WHERE trip_id = {trip_id} ORDER BY seq DESC LIMIT {count}"
        )
        .select_as::<StoredFix>()
        .await?;
        last.reverse();

        Ok((first, last))
    }
}

impl From<&StoredFix> for Fix {
    fn from(fix: &StoredFix) -> Fix {
        Fix {
            lat: fix.lat,
            lon: fix.lon,
            ele: fix.ele,
            time_ms: fix.t,
            new_segment: fix.new_segment,
        }
    }
}

impl From<&TrackRow> for Fix {
    fn from(row: &TrackRow) -> Fix {
        Fix::from(&row.fix)
    }
}

impl From<&TripPoint> for Fix {
    fn from(point: &TripPoint) -> Fix {
        Fix {
            lat: point.lat,
            lon: point.lon,
            ele: point.ele,
            time_ms: point.recorded_at.as_millisecond(),
            new_segment: point.new_segment,
        }
    }
}
