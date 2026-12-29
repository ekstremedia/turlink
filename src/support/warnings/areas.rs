//! NVE's flood and landslide warnings (Varsom; licence NLOD, <https://api.nve.no/doc/flomvarsling/>): what is asked of
//! `api01.nve.no`, and of NVE's map service for where each warning is.
//!
//! **Unlike the avalanche forecast, an empty list is an answer**: NVE lists only what is warned (levels 2 to 4 of 0 to
//! 4), so `[]` is how it says that nothing is (seen on 24 December 2026). It answers `[]` to a language it does not
//! have too, so it is believed only while it is current: an older copy with nothing that holds is a source that
//! failed. An answer of any other shape is a failure.
//!
//! **A warning holds from 07:00 to 06:59 the next day**, and NVE picks a range of dates by the day a warning starts:
//! yesterday's still holds in the morning. The range starts three days back, so that one that lasts longer than a day
//! is not missed either; what has run out is dropped here.
//!
//! The warnings carry no shapes. Those are in `VARSEL_PUBLISERT`, NVE's map service, under the warning's number
//! (`varselID`), simplified by the query. It is not documented and holds years of history, so it is only ever asked for
//! the warnings that hold, and a warning it has no shape for is still told, as one that counts everywhere.

use std::collections::{BTreeMap, BTreeSet};

use laravel::http::client;
use laravel::time::tz::TimeZone;
use laravel::time::{SignedDuration, Timestamp, ToSpan};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Map, Value, json};

use super::kept::{Found, Kept, Usable};
use super::nve::{TIMEOUT, Unreadable, Warning, get, hash, holds, in_utc, instant, language_key};
use super::{Language, ZONE};

/// Layer 0 is the published landslide warnings, layer 1 the flood warnings.
const MAP: &str = "https://gis3.nve.no/map/rest/services/Mapservices/VARSEL_PUBLISERT/MapServer";
/// Shorter than a forecast's: a warning is told without its shape, so nobody waits long for one.
const SHAPES_TIMEOUT: SignedDuration = SignedDuration::from_secs(5);
/// How far, in degrees, a simplified outline may lie from NVE's: about 200 m north to south. The areas follow
/// municipalities and river basins, and a finer query gives next to the same points (86 kB for six warnings, as
/// measured, against 63 kB at 0.005).
const OFFSET: &str = "0.002";
const DECIMALS: &str = "4";

const FRESH: SignedDuration = SignedDuration::from_mins(10);
/// The forecast looks three days ahead, so an older copy holds no warning that has not run out.
const KEPT: SignedDuration = SignedDuration::from_hours(72);

/// The fields of a warning that hold a time, besides the `DateTime` of each of its updates.
const TIMES: [&str; 8] = [
    "ValidFrom",
    "ValidTo",
    "NextWarningTime",
    "PublishTime",
    "FirstPublishTime",
    "CreatedTime",
    "DangerIncreaseDateTime",
    "DangerDecreaseDateTime",
];

/// A current answer says what it says; an older one only what it still warns of.
const USABLE: Usable<Vec<Warned>> = |warned, current| current || warned.iter().any(|one| holds(one.to));

/// What is warned of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hazard {
    Flood,
    Landslide,
}

impl Hazard {
    /// The hazard an address names.
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "flood" => Some(Self::Flood),
            "landslide" => Some(Self::Landslide),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Flood => "flood",
            Self::Landslide => "landslide",
        }
    }

    /// NVE takes an old version away at least six months after the next one, without notice: the log says when.
    fn api(self) -> &'static str {
        match self {
            Self::Flood => "https://api01.nve.no/hydrology/forecast/flood/v1.0.10/api",
            Self::Landslide => "https://api01.nve.no/hydrology/forecast/landslide/v1.0.10/api",
        }
    }

    /// The layer of `MAP` that has this hazard's shapes.
    fn layer(self) -> u8 {
        match self {
            Self::Flood => 1,
            Self::Landslide => 0,
        }
    }
}

/// A warning in brief: what the map draws, and the panel says.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Warned {
    /// NVE's number of the warning, which its shape has too.
    pub id: u32,
    /// NVE's version of it: an edited warning's shape is asked for again.
    pub version: u32,
    /// 2 to 4.
    pub level: u8,
    /// The first moment it holds.
    pub from: Timestamp,
    /// The last moment it holds.
    pub to: Timestamp,
    /// Where it is, in NVE's words, which are Norwegian in both languages.
    pub area: String,
}

/// The hash of a set of outlines, and how many warnings have one among them.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Outlines {
    pub hash: String,
    pub count: usize,
}

/// The warnings that have not run out, as the answer in `language` has them. `None` when it cannot be told.
pub async fn warned(hazard: Hazard, language: Language) -> laravel::Result<Option<Found<Vec<Warned>>>> {
    let found = forecast(hazard, language)
        .head(USABLE, ask_forecast(hazard, language))
        .await?;

    Ok(found.and_then(|found| {
        told(found.map(|mut warned| {
            warned.retain(|one| holds(one.to));
            warned
        }))
    }))
}

/// The warnings in `language` that have not run out, whole, as JSON.
pub async fn texts(hazard: Hazard, language: Language) -> laravel::Result<Option<Found<Vec<Box<RawValue>>>>> {
    let found = forecast(hazard, language)
        .whole(USABLE, ask_forecast(hazard, language))
        .await?;

    Ok(found.and_then(|found| {
        told(found.map(|(_, warnings): (Vec<Warned>, Vec<Warning>)| {
            warnings
                .into_iter()
                .filter(|warning| holds(warning.to))
                .map(|warning| warning.text)
                .collect()
        }))
    }))
}

/// The outlines of `warned`, which are of the warnings that hold: `None` when there are none to be had.
pub async fn outlines(hazard: Hazard, warned: &[Warned]) -> laravel::Result<Option<Outlines>> {
    if warned.is_empty() {
        return Ok(None);
    }
    let found = outlines_kept(hazard, warned)
        .head(|_, _| true, ask_outlines(hazard, ids(warned)))
        .await?;

    Ok(found.map(|found| found.head).filter(|outlines| outlines.count > 0))
}

/// The outlines of the warnings that hold, as a GeoJSON `FeatureCollection`, if `hash` is theirs.
pub async fn shapes(hazard: Hazard, hash: &str) -> laravel::Result<Option<Box<RawValue>>> {
    let Some(found) = self::warned(hazard, Language::Nb).await? else {
        return Ok(None);
    };
    let warned = found.head;
    if outlines(hazard, &warned)
        .await?
        .is_none_or(|current| current.hash != hash)
    {
        return Ok(None);
    }
    let found = outlines_kept(hazard, &warned)
        .whole(|_, _| true, ask_outlines(hazard, ids(&warned)))
        .await?;

    Ok(found
        .map(|found| found.head)
        .filter(|(current, _): &(Outlines, _)| current.hash == hash)
        .map(|(_, shapes)| shapes))
}

fn forecast(hazard: Hazard, language: Language) -> Kept {
    Kept {
        key: format!("warnings:{}:{}", hazard.name(), language_key(language)),
        fresh_for: FRESH,
        kept_for: KEPT,
    }
}

/// A copy for each set of warnings and their versions.
fn outlines_kept(hazard: Hazard, warned: &[Warned]) -> Kept {
    let asked: BTreeMap<u32, u32> = warned.iter().map(|one| (one.id, one.version)).collect();

    Kept {
        key: format!("warnings:{}:shapes:{}", hazard.name(), hash(&format!("{asked:?}"))),
        fresh_for: FRESH,
        kept_for: KEPT,
    }
}

fn ids(warned: &[Warned]) -> BTreeSet<u32> {
    warned.iter().map(|one| one.id).collect()
}

/// The answer, unless it is an old one with nothing left in it: the last warning can run out while NVE is being
/// asked, after the copy was found usable.
fn told<T>(found: Found<Vec<T>>) -> Option<Found<Vec<T>>> {
    (found.current || !found.head.is_empty()).then_some(found)
}

/// The country's warnings that start from three days back, Norway's days, to the day after tomorrow.
async fn ask_forecast(hazard: Hazard, language: Language) -> laravel::Result<(Vec<Warned>, Vec<Warning>)> {
    let zone = TimeZone::get(ZONE)?;
    let today = laravel::now().timestamp().to_zoned_datetime(zone.clone()).date();
    let (first, last) = (today.checked_sub(3.days())?, today.checked_add(2.days())?);
    let url = format!("{}/Warning/{}/{first}/{last}", hazard.api(), language_key(language));
    let sent: Vec<Map<String, Value>> = get(client::get(url), TIMEOUT).await?;

    // Where each number stands in the two lists.
    let mut seen = BTreeMap::new();
    let mut warned: Vec<Warned> = Vec::new();
    let mut warnings: Vec<Warning> = Vec::new();
    for warning in sent {
        let Some((brief, warning)) = read(warning, &zone)? else {
            continue;
        };
        let Some(&at) = seen.get(&brief.id) else {
            seen.insert(brief.id, warned.len());
            warned.push(brief);
            warnings.push(warning);
            continue;
        };
        if warnings[at].text.get() == warning.text.get() {
            continue;
        }
        tracing::warn!(
            hazard = hazard.name(),
            id = brief.id,
            "NVE sent two different warnings under one number"
        );
        if severity(&brief) > severity(&warned[at]) {
            warned[at] = brief;
            warnings[at] = warning;
        }
    }

    Ok((warned, warnings))
}

/// By which of two warnings of one number is kept: one that still holds, for what has run out is dropped later, then
/// the more serious, then the longer.
fn severity(warned: &Warned) -> (bool, u8, SignedDuration) {
    (holds(warned.to), warned.level, warned.to.duration_since(warned.from))
}

/// One of NVE's warnings in brief and whole, its times in UTC; `None` for one below level 2, which warns of nothing.
fn read(mut sent: Map<String, Value>, zone: &TimeZone) -> laravel::Result<Option<(Warned, Warning)>> {
    // NVE writes numbers as strings here.
    let number = |field: &str| sent.get(field).and_then(Value::as_str)?.parse::<u32>().ok();
    let level = sent
        .get("ActivityLevel")
        .and_then(Value::as_str)
        .and_then(|level| level.parse().ok())
        .filter(|level| *level <= 4)
        .ok_or(Unreadable("ActivityLevel"))?;
    let brief = Warned {
        id: number("Id").ok_or(Unreadable("Id"))?,
        version: sent
            .get("Version")
            .and_then(Value::as_u64)
            .and_then(|version| u32::try_from(version).ok())
            .unwrap_or_default(),
        level,
        from: sent
            .get("ValidFrom")
            .and_then(|time| instant(time, zone))
            .ok_or(Unreadable("ValidFrom"))?,
        to: sent
            .get("ValidTo")
            .and_then(|time| instant(time, zone))
            .ok_or(Unreadable("ValidTo"))?,
        area: sent
            .get("Area")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned(),
    };
    if level < 2 {
        return Ok(None);
    }

    for field in TIMES {
        in_utc(sent.get_mut(field), zone);
    }
    if let Some(updates) = sent.get_mut("MicroBlogPostList").and_then(Value::as_array_mut) {
        for update in updates {
            in_utc(update.get_mut("DateTime"), zone);
        }
    }

    let warning = Warning {
        to: brief.to,
        text: serde_json::value::to_raw_value(&sent)?,
    };

    Ok(Some((brief, warning)))
}

/// What the map service answers a query with. An error is a `200` of another shape.
#[derive(Deserialize)]
struct Collection {
    #[serde(rename = "type")]
    kind: String,
    features: Vec<Feature>,
}

#[derive(Deserialize)]
struct Feature {
    properties: Properties,
    geometry: Option<Geometry>,
}

#[derive(Deserialize)]
struct Properties {
    #[serde(rename = "varselID")]
    id: u32,
}

type Polygon = Vec<Vec<[f64; 2]>>;

#[derive(Deserialize)]
#[serde(tag = "type", content = "coordinates")]
enum Geometry {
    Polygon(Polygon),
    MultiPolygon(Vec<Polygon>),
}

/// The outlines of these warnings, and no others, as one GeoJSON document in the order of their numbers.
async fn ask_outlines(hazard: Hazard, ids: BTreeSet<u32>) -> laravel::Result<(Outlines, Box<RawValue>)> {
    let list = ids.iter().map(ToString::to_string).collect::<Vec<_>>().join(",");
    let query = [
        ("where", format!("varselID IN ({list})")),
        ("outFields", "varselID".to_owned()),
        ("outSR", "4326".to_owned()),
        ("maxAllowableOffset", OFFSET.to_owned()),
        ("geometryPrecision", DECIMALS.to_owned()),
        ("f", "geojson".to_owned()),
    ];
    let url = format!("{MAP}/{}/query", hazard.layer());
    let sent: Collection = get(client::get(url).query(query), SHAPES_TIMEOUT).await?;
    if sent.kind != "FeatureCollection" {
        return Err(Unreadable("no FeatureCollection").into());
    }

    let mut outlines: BTreeMap<u32, Vec<Polygon>> = BTreeMap::new();
    for feature in sent.features {
        let id = feature.properties.id;
        // A service that no longer narrows by the query would answer with its history.
        if !ids.contains(&id) {
            return Err(Unreadable("a warning that was not asked for").into());
        }
        let polygons = match feature.geometry {
            None => continue,
            Some(Geometry::Polygon(polygon)) => vec![polygon],
            Some(Geometry::MultiPolygon(polygons)) => polygons,
        };
        if polygons.is_empty() || !polygons.iter().all(is_area) {
            return Err(Unreadable("geometry").into());
        }
        outlines.entry(id).or_default().extend(polygons);
    }
    if outlines.len() < ids.len() {
        tracing::warn!(
            hazard = hazard.name(),
            asked = ids.len(),
            found = outlines.len(),
            "NVE's map service has no shape for every warning"
        );
    }

    let count = outlines.len();
    let features: Vec<Value> = outlines
        .into_iter()
        .map(|(id, polygons)| {
            json!({
                "type": "Feature",
                "id": id,
                "properties": {},
                "geometry": { "type": "MultiPolygon", "coordinates": polygons },
            })
        })
        .collect();
    let shapes = serde_json::to_string(&json!({ "type": "FeatureCollection", "features": features }))?;

    Ok((
        Outlines {
            hash: hash(&shapes),
            count,
        },
        RawValue::from_string(shapes)?,
    ))
}

/// Rings of longitude and latitude, each three corners and the first again at least.
fn is_area(polygon: &Polygon) -> bool {
    !polygon.is_empty()
        && polygon
            .iter()
            .all(|ring| ring.len() >= 4 && ring.iter().all(|[lon, lat]| lon.abs() <= 180.0 && lat.abs() <= 90.0))
}
