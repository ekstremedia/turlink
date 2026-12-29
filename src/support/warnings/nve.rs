//! NVE's avalanche forecast (Varsom; licence NLOD, <https://api.nve.no/doc/snoeskredvarsel/>): what is asked of
//! `api01.nve.no` and how its answer is read.
//!
//! NVE says that a warning is not complete unless all of it is presented, so **every field it sends is kept** and
//! answered, its pictures as the addresses they are. Its times have no zone and are Norway's: they are written
//! again in UTC, the same moments. An answer that cannot be read is a source that failed, never fewer warnings.
//!
//! **A forecast with no warning that holds is one of those.** NVE sends every region all year, at level 0 out of
//! season (seen on 15 July and 1 October 2026), so an empty answer is never how it says that nothing is warned.
//!
//! NVE sends no `ETag` and says `no-cache`, so how long a copy is current is our choice.

use std::collections::HashMap;
use std::collections::hash_map::Entry;

use laravel::http::client::{self, PendingRequest};
use laravel::stream::TryStreamExt;
use laravel::time::civil::DateTime;
use laravel::time::tz::TimeZone;
use laravel::time::{SignedDuration, Timestamp, ToSpan};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::kept::{Found, Kept};
use super::{Language, ZONE};
use crate::support::hex;
use crate::support::time::iso;

/// NVE takes an old version away at least six months after the next one, without notice: the log says when.
const API: &str = "https://api01.nve.no/hydrology/forecast/avalanche/v6.3.2/api";
const USER_AGENT: &str = "turlink-web";
pub(super) const TIMEOUT: SignedDuration = SignedDuration::from_secs(10);
/// Ten times a winter's forecast (418 kB measured) and four times one whose every warning is as long as the
/// longest: a longer body is not what NVE sends.
const LARGEST_BODY: usize = 4 * 1024 * 1024;

const WARNINGS_FRESH: SignedDuration = SignedDuration::from_mins(15);
/// A forecast runs three days, so an older copy holds no warning that has not run out.
const WARNINGS_KEPT: SignedDuration = SignedDuration::from_hours(72);
/// The regions change rarely: a new season's, at the most.
const REGIONS_FRESH: SignedDuration = SignedDuration::from_hours(24);
const REGIONS_KEPT: SignedDuration = SignedDuration::from_hours(30 * 24);

/// The fields of a warning that hold a time, besides the mountain weather's `LastSavedTime`.
const TIMES: [&str; 6] = [
    "ValidFrom",
    "ValidTo",
    "NextWarningTime",
    "PublishTime",
    "DangerIncreaseTime",
    "DangerDecreaseTime",
];

/// Whether a forecast says anything about now or later, without which it is no forecast.
const HAS_WARNING: fn(&Vec<Level>, bool) -> bool = |levels, _| levels.iter().any(|level| holds(level.to));

/// One region's level for one stretch of time: what the map draws.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Level {
    /// The region's number.
    pub region: u32,
    /// 1 to 5, or 0 for "not assessed".
    pub level: u8,
    /// The first moment the level holds.
    pub from: Timestamp,
    /// The last moment it holds.
    pub to: Timestamp,
}

/// A warning as NVE sent it, and until when it holds.
#[derive(Serialize, Deserialize)]
pub(super) struct Warning {
    pub(super) to: Timestamp,
    pub(super) text: Box<RawValue>,
}

/// An answer that is not what NVE has sent before.
#[derive(Debug, thiserror::Error)]
#[error("NVE's answer could not be read: {0}")]
pub(super) struct Unreadable(pub(super) &'static str);

/// The levels that have not run out, as the forecast in `language` has them.
pub async fn levels(language: Language) -> laravel::Result<Option<Found<Vec<Level>>>> {
    let found = forecast(language).head(HAS_WARNING, ask_forecast(language)).await?;

    Ok(found.and_then(|found| {
        left(found.map(|mut levels| {
            levels.retain(|level| holds(level.to));
            levels
        }))
    }))
}

/// The warnings in `language` that have not run out, whole, as JSON.
pub async fn texts(language: Language) -> laravel::Result<Option<Found<Vec<Box<RawValue>>>>> {
    let found = forecast(language).whole(HAS_WARNING, ask_forecast(language)).await?;

    Ok(found.and_then(|found| {
        left(found.map(|(_, warnings): (Vec<Level>, Vec<Warning>)| {
            warnings
                .into_iter()
                .filter(|warning| holds(warning.to))
                .map(|warning| warning.text)
                .collect()
        }))
    }))
}

/// The hash of the regions' shapes, which is their address.
pub async fn regions() -> laravel::Result<Option<Found<String>>> {
    shapes_kept().head(|_, _| true, ask_regions()).await
}

/// The regions as a GeoJSON `FeatureCollection`, if `hash` is the one of those we have.
pub async fn shapes(hash: &str) -> laravel::Result<Option<Box<RawValue>>> {
    // The hash alone first: an address of another source's shapes then reads none of these outlines.
    if regions().await?.is_none_or(|current| current.head != hash) {
        return Ok(None);
    }
    let found = shapes_kept().whole(|_, _| true, ask_regions()).await?;

    Ok(found
        .map(|found| found.head)
        .filter(|(current, _)| current == hash)
        .map(|(_, shapes)| shapes))
}

fn forecast(language: Language) -> Kept {
    Kept {
        key: format!("warnings:avalanche:{}", language_key(language)),
        fresh_for: WARNINGS_FRESH,
        kept_for: WARNINGS_KEPT,
    }
}

fn shapes_kept() -> Kept {
    Kept {
        key: "warnings:avalanche:regions".to_owned(),
        fresh_for: REGIONS_FRESH,
        kept_for: REGIONS_KEPT,
    }
}

/// NVE's `languageKey`.
pub(super) fn language_key(language: Language) -> u8 {
    match language {
        Language::Nb => 1,
        Language::En => 2,
    }
}

/// The copy, unless nothing is left in it: the last warning can run out while NVE is being asked,
/// after the copy was found usable.
fn left<T>(found: Found<Vec<T>>) -> Option<Found<Vec<T>>> {
    (!found.head.is_empty()).then_some(found)
}

/// Whether a warning with this `to` has not run out.
pub(super) fn holds(to: Timestamp) -> bool {
    laravel::now().timestamp() <= to
}

/// Every region's warnings for today and the two days after, Norway's days.
async fn ask_forecast(language: Language) -> laravel::Result<(Vec<Level>, Vec<Warning>)> {
    let zone = TimeZone::get(ZONE)?;
    let today = laravel::now().timestamp().to_zoned_datetime(zone.clone()).date();
    let last = today.checked_add(2.days())?;
    let key = language_key(language);
    let sent: Vec<Map<String, Value>> =
        get(client::get(format!("{API}/Warning/All/{key}/{today}/{last}")), TIMEOUT).await?;

    let (levels, warnings) = once(
        sent.into_iter()
            .map(|warning| read(warning, &zone))
            .collect::<laravel::Result<Vec<_>>>()?,
    );
    if !HAS_WARNING(&levels, true) {
        return Err(Unreadable("no warning that still holds").into());
    }

    Ok((levels, warnings))
}

/// One warning for each region and period, in NVE's order. Where it sends two, the higher level stands, on the map
/// and in the text alike: too much is safer than too little.
fn once(sent: Vec<(Level, Warning)>) -> (Vec<Level>, Vec<Warning>) {
    let mut kept: Vec<(Level, Warning)> = Vec::with_capacity(sent.len());
    let mut at = HashMap::with_capacity(sent.len());
    for (level, warning) in sent {
        match at.entry((level.region, level.from, level.to)) {
            Entry::Vacant(free) => {
                free.insert(kept.len());
                kept.push((level, warning));
            }
            Entry::Occupied(taken) => {
                let held = &mut kept[*taken.get()];
                tracing::warn!(region = level.region, from = %level.from, "NVE sent a region and period twice");
                if level.level > held.0.level {
                    *held = (level, warning);
                }
            }
        }
    }

    kept.into_iter().unzip()
}

/// What the map needs of one of NVE's warnings, and the whole of it with its times in UTC.
fn read(mut sent: Map<String, Value>, zone: &TimeZone) -> laravel::Result<(Level, Warning)> {
    let level = Level {
        region: sent
            .get("RegionId")
            .and_then(Value::as_u64)
            .and_then(|id| u32::try_from(id).ok())
            .ok_or(Unreadable("RegionId"))?,
        level: sent
            .get("DangerLevel")
            .and_then(Value::as_str)
            .and_then(|level| level.parse().ok())
            .filter(|level| *level <= 5)
            .ok_or(Unreadable("DangerLevel"))?,
        from: sent
            .get("ValidFrom")
            .and_then(|time| instant(time, zone))
            .ok_or(Unreadable("ValidFrom"))?,
        to: sent
            .get("ValidTo")
            .and_then(|time| instant(time, zone))
            .ok_or(Unreadable("ValidTo"))?,
    };

    for field in TIMES {
        in_utc(sent.get_mut(field), zone);
    }
    let weather = sent.get_mut("MountainWeather");
    in_utc(weather.and_then(|weather| weather.get_mut("LastSavedTime")), zone);

    let warning = Warning {
        to: level.to,
        text: serde_json::value::to_raw_value(&sent)?,
    };

    Ok((level, warning))
}

/// The moment NVE means by a time without a zone.
pub(super) fn instant(time: &Value, zone: &TimeZone) -> Option<Timestamp> {
    let time: DateTime = time.as_str()?.parse().ok()?;

    Some(time.to_zoned_datetime(zone.clone()).ok()?.timestamp())
}

/// Write a time field again with its zone. One that is empty, or no time, stays as NVE sent it.
pub(super) fn in_utc(field: Option<&mut Value>, zone: &TimeZone) {
    if let Some(field) = field
        && let Some(time) = instant(field, zone)
    {
        *field = iso(time).into();
    }
}

/// A region of `/Region`, of which the counties and municipalities are in every warning already.
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Region {
    id: u32,
    name: String,
    type_name: String,
    /// Rings of `"lat,lon lat,lon …"`.
    polygon: Vec<String>,
}

/// All the regions as one GeoJSON document, and its hash.
async fn ask_regions() -> laravel::Result<(String, Box<RawValue>)> {
    let mut regions: Vec<Region> = get(client::get(format!("{API}/Region")), TIMEOUT).await?;
    if regions.is_empty() {
        return Err(Unreadable("no regions").into());
    }
    // By id, so that the same regions always have the same hash.
    regions.sort_by_key(|region| region.id);

    let features = regions.iter().map(feature).collect::<laravel::Result<Vec<_>>>()?;
    let shapes = serde_json::to_string(&json!({ "type": "FeatureCollection", "features": features }))?;

    Ok((hash(&shapes), RawValue::from_string(shapes)?))
}

fn feature(region: &Region) -> laravel::Result<Value> {
    let polygons = region
        .polygon
        .iter()
        .map(|text| ring(text).map(|ring| [ring]))
        .collect::<Option<Vec<_>>>()
        .filter(|polygons| !polygons.is_empty())
        .ok_or(Unreadable("Polygon"))?;

    Ok(json!({
        "type": "Feature",
        "id": region.id,
        "properties": { "name": region.name, "type": region.type_name },
        "geometry": { "type": "MultiPolygon", "coordinates": polygons },
    }))
}

/// One of NVE's rings, which has latitude first, as GeoJSON has it: longitude first, four decimals (about 10 m),
/// and closed.
fn ring(text: &str) -> Option<Vec<[f64; 2]>> {
    let degrees = |text: &str, limit: f64| {
        let value: f64 = text.parse().ok()?;

        (value.abs() <= limit).then(|| (value * 10_000.0).round() / 10_000.0)
    };
    let mut ring = text
        .split_whitespace()
        .map(|point| {
            let (lat, lon) = point.split_once(',')?;

            Some([degrees(lon, 180.0)?, degrees(lat, 90.0)?])
        })
        .collect::<Option<Vec<_>>>()?;
    if ring.first() != ring.last() {
        ring.push(ring[0]);
    }

    // Three corners and the first again.
    (ring.len() >= 4).then_some(ring)
}

/// The first 64 bits of the SHA-256, as 16 hex characters.
pub(super) fn hash(content: &str) -> String {
    hex::encode(&Sha256::digest(content)[..8])
}

/// What NVE answers `request` with, read as JSON. The body is read as it arrives and given up at the limit, so that
/// no answer is held whole before its size is known.
pub(super) async fn get<T: DeserializeOwned>(request: PendingRequest, timeout: SignedDuration) -> laravel::Result<T> {
    let request = request
        .user_agent(USER_AGENT)
        .accept_json()
        .timeout(timeout)
        .ensure_successful();
    // A streamed request's timeout limits each wait alone: the whole answer has the same limit here.
    let body = tokio::time::timeout(timeout.unsigned_abs(), limited(request))
        .await
        .map_err(|_| Unreadable("too slow"))??;

    Ok(serde_json::from_slice(&body)?)
}

/// The body of the answer to `request`, if it is no longer than [`LARGEST_BODY`].
async fn limited(request: PendingRequest) -> laravel::Result<Vec<u8>> {
    let mut chunks = request.stream().await?.chunks();
    let mut body = Vec::new();
    while let Some(chunk) = chunks.try_next().await? {
        if body.len() + chunk.len() > LARGEST_BODY {
            return Err(Unreadable("too large").into());
        }
        body.extend_from_slice(&chunk);
    }

    Ok(body)
}

#[cfg(test)]
mod tests {
    use std::io::{Read as _, Write as _};
    use std::net::{TcpListener, TcpStream};
    use std::thread;
    use std::time::Duration;

    use super::*;

    /// A server on this machine that begins an answer with no length and lets `send` write its body, which it
    /// never ends. A fake's body is in memory whole, so only a socket shows when reading stops.
    fn answering(send: fn(&mut TcpStream)) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
        let address = format!("http://{}/", listener.local_addr().expect("its address"));
        thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("the request");
            let _ = socket.read(&mut [0; 4096]);
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n");
            send(&mut socket);
            thread::sleep(Duration::from_secs(30));
        });

        address
    }

    async fn refusal(address: String, timeout: i64) -> String {
        get::<Value>(client::get(address), SignedDuration::from_secs(timeout))
            .await
            .expect_err("an answer that never ends")
            .to_string()
    }

    #[laravel::test(app = crate::testing::create)]
    async fn an_answer_over_the_limit_is_given_up_while_it_arrives() {
        let address = answering(|socket| {
            let spaces = [b' '; 64 * 1024];
            for _ in 0..=LARGEST_BODY / spaces.len() {
                if socket.write_all(&spaces).is_err() {
                    return;
                }
            }
        });

        let refusal = refusal(address, 5).await;

        assert!(refusal.contains("too large"), "{refusal}");
    }

    /// A streamed request's own timeout starts again with every part that comes.
    #[laravel::test(app = crate::testing::create)]
    async fn an_answer_that_trickles_is_given_up_after_the_timeout() {
        let address = answering(|socket| {
            for _ in 0..100 {
                if socket.write_all(b" ").is_err() {
                    return;
                }
                thread::sleep(Duration::from_millis(200));
            }
        });
        let began = std::time::Instant::now();

        refusal(address, 1).await;

        assert!(began.elapsed() < Duration::from_secs(5), "{:?}", began.elapsed());
    }
}
