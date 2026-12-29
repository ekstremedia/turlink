//! `GET /api/weather?lat=&lon=`: the weather where the map looks, for the web map and the apps
//! (`docs/app-api.md`, "Weather"). The forecast is MET Norway's, asked for by the `laravel-yr` package, which
//! keeps MET's rules; this handler decides what is asked for and what is answered.
//!
//! **The answer is public and the same for everyone**: no account, no session, no cookie. So nothing in it may
//! depend on who asks or on which host they used (the icons are paths), and a cache may keep it until MET's
//! copy expires. MET never sees the person asking.
//!
//! **A place is a cell of two decimals**, about a kilometre, whatever was sent: that is what is read from our
//! tiles (the height, so that MET corrects for the hills, and the name of what is near), what MET is asked for,
//! and what is cached. The route is a `404` while the package is switched off (`YR_ENABLED`).

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use laravel::cache;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::time::tz::TimeZone;
use laravel::time::{Timestamp, ToSpan};
use laravel::validation::InvalidInput;
use laravel_yr::{Answer, Error, MetClient, Place, Step, Sun, Symbol};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::http::handlers::api::private_json;
use crate::support::ground;
use crate::support::locale::text_key;
use crate::support::place_names::{self, Names, Unread};
use crate::support::time::iso;

/// The map has detail only in Norway, and Svalbard and Jan Mayen keep the same time: days and sunsets are
/// these.
const ZONE: &str = "Europe/Oslo";

/// How far a peak or place may be from the cell for the box to say "near" it, in metres.
const NEAR_M: f64 = 5_000.0;

/// How long what the tiles say about a cell is kept. A new tile build has a new key, so this only lets cells
/// nobody looks at go.
const TILES_KEPT: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// The heights ground can have where the archive is. Outside this it is a hole in the data (a black Terrarium
/// pixel says -32768 m), which is no height at all.
const GROUND_M: std::ops::RangeInclusive<f64> = -500.0..=9_000.0;

/// MET's steps are sent to the end of this many of Norway's days, today the first: the days a client can draw
/// through. They are an hour apart, and six hours apart further ahead.
const DAYS_OF_STEPS: i64 = 7;

/// The days that are summed up, which reach further than the steps do.
const MOST_DAYS: usize = 9;

/// How long a cache may keep an answer that is not all it could be: one that has expired already (the package
/// leaves a place alone for a minute after MET failed it, so asking sooner gets the same), or one whose tiles
/// were not read.
const SHORT_MAX_AGE_S: i64 = 60;

/// How long a height that could not be read is left alone. A forecast of Norway is normally current for about
/// half an hour, so a cell is not asked about a second time only because its height turned up.
const HEIGHT_LEFT_ALONE: Duration = Duration::from_secs(60 * 60);

/// Norway as `[west, south, east, north]` in hundredths of a degree: the mainland, Svalbard with Bjørnøya, and
/// Jan Mayen. The extent of the outline and the island boxes of `resources/js/map/coverage.ts` with 0.2 degrees
/// around (`tests/weather.rs` holds the two together), so that a cell at the edge passes.
const NORWAY: [[i32; 4]; 3] = [
    [410, 5_750, 3_150, 7_160],
    [880, 7_370, 3_520, 8_120],
    [-1_020, 7_050, -680, 7_150],
];

/// The query of both weather routes, read as text and checked by hand: a bad value is a `422` with a key.
#[laravel::query]
pub struct Spot {
    lat: Option<String>,
    lon: Option<String>,
}

/// `GET weather`.
pub async fn show(Query(spot): Query<Spot>, met: Inject<MetClient>) -> laravel::Result<Response> {
    // Before the query is looked at: a switched-off route is not there, whatever it is asked.
    if !met.enabled() {
        laravel::abort!(404);
    }
    let cell = Cell::parse(&spot)?;

    let (terrain, basemap) = archives().await;
    let height = of_tiles(terrain, cell, Some(HEIGHT_LEFT_ALONE), move |archive| {
        ground::height_in(archive, cell.lat(), cell.lon())
    })
    .await?;
    let near = of_tiles(basemap, cell, None, move |archive| {
        place_names::around(archive, (cell.lat(), cell.lon()), NEAR_M)
    })
    .await?;
    let unread = matches!(height, Reading::Unread) || matches!(near, Reading::Unread);

    let height = height.found().filter(|metres| GROUND_M.contains(metres));
    let place = Place::new(cell.lat(), cell.lon(), height)?;
    let answer = match met.forecast(place).await {
        Ok(answer) => answer,
        Err(error) => return unavailable(error),
    };

    let now = laravel::now().timestamp();
    let mut max_age = seconds_current(answer.expires, answer.stale, now);
    if unread {
        max_age = max_age.min(SHORT_MAX_AGE_S);
    }
    let weather = Weather::of(answer, place, near.found(), now)?;

    Ok(shared(weather, max_age))
}

/// The answer when the package has none to give. It has logged what MET did: the person is only told that there
/// is no forecast now. A cache that failed is our own error.
pub(super) fn unavailable(error: Error) -> laravel::Result<Response> {
    match error {
        Error::Cache(error) => Err(error),
        _ => Ok(private_json(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "message": text_key("api.error.weather_unavailable") }),
        )),
    }
}

/// How long a cache may keep an answer made of MET's copy that is current until `expires`, in seconds.
pub(super) fn seconds_current(expires: Timestamp, stale: bool, now: Timestamp) -> i64 {
    if stale {
        SHORT_MAX_AGE_S
    } else {
        expires.duration_since(now).as_secs().max(0)
    }
}

/// An answer that every cache may keep for `max_age` seconds. The route's `CacheHeaders` adds the ETag.
pub(super) fn shared(body: impl Serialize, max_age: i64) -> Response {
    Response::new(Json(body)).with_header("cache-control", format!("public, max-age={max_age}"))
}

/// A cell of the grid of two decimals, in hundredths of a degree, so that equal cells are equal numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Cell {
    lat: i32,
    lon: i32,
}

impl Cell {
    pub(super) fn parse(spot: &Spot) -> Result<Self, InvalidInput> {
        let mut errors = InvalidInput::new();
        let mut hundredths = |field: &'static str, text: Option<&str>, limit: f64| {
            let value = text.map(|text| text.trim().parse::<f64>().ok().filter(|value| value.is_finite()));
            let error = match value {
                Some(Some(value)) if value.abs() <= limit => return (value * 100.0).round() as i32,
                Some(Some(_)) => "api.error.out_of_range",
                Some(None) => "api.error.invalid",
                None => "api.error.required",
            };
            errors.add(field, error);
            0
        };
        let cell = Self {
            lat: hundredths("lat", spot.lat.as_deref(), 90.0),
            lon: hundredths("lon", spot.lon.as_deref(), 180.0),
        };

        // An open route must not be a way to spend our quota at MET on the whole world.
        if errors.is_empty() && !cell.in_norway() {
            errors.add("lat", "api.error.out_of_range");
            errors.add("lon", "api.error.out_of_range");
        }

        if errors.is_empty() { Ok(cell) } else { Err(errors) }
    }

    fn in_norway(self) -> bool {
        NORWAY.iter().any(|&area| self.within(area))
    }

    /// Whether it is on the mainland, the first of the boxes, and not on Svalbard or Jan Mayen.
    pub(super) fn on_mainland(self) -> bool {
        self.within(NORWAY[0])
    }

    fn within(self, [west, south, east, north]: [i32; 4]) -> bool {
        (west..=east).contains(&self.lon) && (south..=north).contains(&self.lat)
    }

    pub(super) fn lat(self) -> f64 {
        f64::from(self.lat) / 100.0
    }

    pub(super) fn lon(self) -> f64 {
        f64::from(self.lon) / 100.0
    }
}

impl fmt::Display for Cell {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.lat, self.lon)
    }
}

/// The newest terrain and basemap archives, whose names are the tile versions.
async fn archives() -> (Option<PathBuf>, Option<PathBuf>) {
    let directory = place_names::tiles_directory();

    place_names::within(place_names::BUDGET, move || {
        Ok((
            place_names::newest_archive(&directory, "terrain"),
            place_names::newest_archive(&directory, "basemap"),
        ))
    })
    .await
    .unwrap_or_default()
}

/// What the tiles said about a cell, and what the cache holds of it.
#[derive(Serialize, Deserialize)]
enum Reading<T> {
    /// Read: what is there, or that there is nothing.
    Found(Option<T>),
    /// Not read: no archive (also a machine with no tiles at all), or a reading that failed or was too slow.
    Unread,
}

impl<T> Reading<T> {
    fn found(self) -> Option<T> {
        match self {
            Self::Found(found) => found,
            Self::Unread => None,
        }
    }
}

/// What `archive` says about `cell`, read once for each version of the archive
/// (`weather:terrain-2026-12:6150:873`). A reading that fails is kept only for `leave_alone`, if at all, so the
/// next request after that tries again.
async fn of_tiles<T>(
    archive: Option<PathBuf>,
    cell: Cell,
    leave_alone: Option<Duration>,
    read: impl FnOnce(&Path) -> Result<Option<T>, Unread> + Send + 'static,
) -> laravel::Result<Reading<T>>
where
    T: Serialize + DeserializeOwned + Send + Sync + 'static,
{
    let Some(archive) = archive else {
        return Ok(Reading::Unread);
    };
    let Some(version) = archive.file_stem().and_then(|stem| stem.to_str()) else {
        return Ok(Reading::Unread);
    };
    let key = format!("weather:{version}:{cell}");
    if let Some(kept) = cache::get(&key).await? {
        return Ok(kept);
    }

    let read = place_names::within(place_names::BUDGET, move || read(&archive)).await;
    let (reading, time) = match read {
        Ok(found) => (Reading::Found(found), Some(TILES_KEPT)),
        Err(_) => (Reading::Unread, leave_alone),
    };
    if let Some(time) = time {
        cache::put(&key, &reading, time).await?;
    }

    Ok(reading)
}

/// The answer, with short keys and only what its readers show: the web's chip and panel, and the apps' weather.
/// `icons` is for a client that would rather ask for the files than draw the symbols. **A key with no value is
/// absent**, the contract's rule: MET leaves out more the further ahead it looks, and nothing is ever made up as 0.
#[derive(Serialize)]
struct Weather {
    #[serde(skip_serializing_if = "Option::is_none")]
    place: Option<Names>,
    /// Metres above sea level that the forecast is for.
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<i32>,
    /// When MET made the forecast, when it last gave it to us, and until when it is current.
    updated: String,
    fetched: String,
    expires: String,
    stale: bool,
    now: Hour,
    /// The steps after `now`. The name is from when all of them were an hour long: `span` says which are not.
    hours: Vec<Hour>,
    days: Vec<Day>,
    sun: Today,
    /// The path of the icon of every symbol above, by its code. A path and no host: the answer is shared.
    icons: BTreeMap<String, String>,
}

/// The weather from one moment on.
#[derive(Serialize)]
struct Hour {
    time: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    sym: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    t: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    feels: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rain: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chance: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    wind: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gust: Option<f64>,
    /// Where the wind comes from, degrees clockwise from north.
    #[serde(skip_serializing_if = "Option::is_none")]
    dir: Option<u16>,
    /// The hours that `sym`, `rain` and `chance` cover, when it is not one.
    #[serde(skip_serializing_if = "Option::is_none")]
    span: Option<u8>,
}

impl Hour {
    fn of(step: &Step) -> Self {
        let period = step.period();

        Self {
            time: iso(step.time),
            sym: period.and_then(|period| period.symbol.as_ref()).map(code),
            t: step.temperature,
            feels: step.feels_like,
            rain: period.and_then(|period| period.precipitation),
            chance: period.and_then(|period| period.precipitation_probability).map(percent),
            wind: step.wind_speed,
            gust: step.wind_gust,
            dir: step.wind_from.map(|degrees| (degrees.round().rem_euclid(360.0)) as u16),
            span: period.map(|period| period.hours).filter(|hours| *hours != 1),
        }
    }
}

#[derive(Serialize)]
struct Day {
    date: String,
    partial: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    sym: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tmin: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tmax: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rain: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chance: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    wind: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gust: Option<f64>,
}

impl Day {
    fn of(day: &laravel_yr::Day) -> Self {
        Self {
            date: day.date.to_string(),
            partial: day.partial,
            sym: day.symbol.as_ref().map(code),
            tmin: day.temperature_min,
            tmax: day.temperature_max,
            rain: day.precipitation,
            chance: day.precipitation_probability_max.map(percent),
            wind: day.wind_speed_max,
            gust: day.wind_gust_max,
        }
    }
}

/// What the sun does today at the place: `state` is `rises_and_sets` with `rise` and `set`, `midnight_sun` or
/// `polar_night`.
#[derive(Serialize)]
struct Today {
    date: String,
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    rise: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    set: Option<String>,
}

impl Today {
    fn of(date: String, sun: Sun) -> Self {
        let (state, rise, set) = match sun {
            Sun::RisesAndSets { sunrise, sunset } => ("rises_and_sets", Some(iso(sunrise)), Some(iso(sunset))),
            Sun::MidnightSun => ("midnight_sun", None, None),
            Sun::PolarNight => ("polar_night", None, None),
        };

        Self { date, state, rise, set }
    }
}

impl Weather {
    /// The forecast as it reads at `now`: from the step that `now` is in, and from today.
    fn of(answer: Answer, place: Place, near: Option<Names>, now: Timestamp) -> laravel::Result<Self> {
        let zone = TimeZone::get(ZONE)?;
        let today = now.to_zoned_datetime(zone.clone()).date();
        let steps = &answer.forecast.steps;
        // The last step that has begun; MET's first can be a few minutes ahead of us. Never empty.
        let current = steps.iter().rposition(|step| step.time <= now).unwrap_or(0);
        // The midnight that ends the last day, by the calendar: a day the clocks change on is not 24 hours.
        let end = today
            .checked_add(DAYS_OF_STEPS.days())?
            .to_zoned_datetime(zone.clone())?
            .timestamp();
        let ahead = &steps[current + 1..];
        // And the first step from that midnight on, so that the last day's drawing has somewhere to end.
        let hours = &ahead[..ahead.len().min(ahead.partition_point(|step| step.time < end) + 1)];
        let days: Vec<laravel_yr::Day> = answer
            .forecast
            .days(&zone)
            .into_iter()
            .filter(|day| day.date >= today)
            .take(MOST_DAYS)
            .collect();

        let symbols = std::iter::once(&steps[current])
            .chain(hours)
            .filter_map(|step| step.period()?.symbol.as_ref())
            .chain(days.iter().filter_map(|day| day.symbol.as_ref()));
        let icons = symbols
            .filter_map(|symbol| Some((code(symbol), path(symbol.icon_url()?))))
            .collect();

        Ok(Self {
            place: near,
            height: place.altitude(),
            updated: iso(answer.forecast.updated_at),
            fetched: iso(answer.fetched_at),
            expires: iso(answer.expires),
            stale: answer.stale,
            now: Hour::of(&steps[current]),
            hours: hours.iter().map(Hour::of).collect(),
            days: days.iter().map(Day::of).collect(),
            sun: Today::of(today.to_string(), Sun::on(place, today, &zone)),
            icons,
        })
    }
}

fn code(symbol: &Symbol) -> String {
    symbol.code().to_owned()
}

fn percent(chance: f64) -> u8 {
    chance.round().clamp(0.0, 100.0) as u8
}

/// The path of an icon's address. The package answers it with the host of the request, which has no place in an
/// answer that is cached and shared.
fn path(url: String) -> String {
    match url.find("/vendor/") {
        Some(start) => url[start..].to_owned(),
        None => url,
    }
}
