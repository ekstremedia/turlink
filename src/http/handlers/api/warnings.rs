//! `GET /api/warnings`: what is warned in the whole country, in brief: each source's state, the avalanche levels by
//! region, the flood, landslide and weather warnings and the addresses of the shapes (`docs/app-api.md`,
//! "Warnings").
//!
//! **The answer is public and the same for everyone**, and takes no parameter: the device works out what applies
//! where it looks, so the server never learns where that is. No account, no session, no cookie. All three
//! warnings routes are a `404` while the warnings are switched off (`WARNINGS_ENABLED`).

use std::collections::BTreeMap;

use laravel::config::Section;
use laravel::http::Response;
use laravel::prelude::*;
use laravel::task;
use laravel::time::Timestamp;
use laravel::time::tz::TimeZone;
use laravel_yr::MetClient;
use serde::Serialize;

use crate::config::warnings::Warnings;
use crate::support::time::iso;
use crate::support::warnings::areas::{self, Hazard};
use crate::support::warnings::nve::{self, Level};
use crate::support::warnings::{Language, State, ZONE, met};

/// A key with no value is absent. **A source's list is absent when the source is unavailable**: an empty list would
/// read as no warnings.
#[derive(Serialize)]
struct Brief {
    sources: Sources,
    #[serde(skip_serializing_if = "Option::is_none")]
    avalanche: Option<Vec<Day>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    flood: Option<Vec<Area>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    landslide: Option<Vec<Area>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    weather: Option<Vec<met::Warned>>,
}

#[derive(Serialize)]
struct Sources {
    avalanche: Source,
    flood: Source,
    landslide: Source,
    /// **Absent where MET's warnings are switched off**: nothing may then say that they were looked at.
    #[serde(skip_serializing_if = "Option::is_none")]
    weather: Option<Source>,
}

#[derive(Serialize)]
struct Source {
    state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    fetched: Option<String>,
    /// The hash in the address of the source's shapes.
    #[serde(skip_serializing_if = "Option::is_none")]
    shapes: Option<String>,
}

/// The levels that hold for one stretch of time, a day as NVE forecasts.
#[derive(Serialize)]
struct Day {
    /// The day in Norway that `from` is on.
    date: String,
    from: String,
    to: String,
    /// The level of each region, by its number.
    levels: BTreeMap<u32, u8>,
}

/// One flood or landslide warning.
#[derive(Serialize)]
struct Area {
    id: u32,
    level: u8,
    from: String,
    to: String,
    /// Where it is, in NVE's words.
    #[serde(skip_serializing_if = "String::is_empty")]
    area: String,
}

/// What one source puts in the answer, and whether it may be better when asked again soon.
struct Part<T> {
    source: Source,
    warnings: Option<T>,
    complete: bool,
}

/// `GET warnings`.
pub async fn show(config: Section<Warnings>, met: Inject<MetClient>) -> laravel::Result<Response> {
    if !config.enabled {
        laravel::abort!(404);
    }
    // Side by side, so that a source that is slow or failing delays no other's request.
    let (avalanche, flood, landslide, weather) = task::try_join!(
        avalanche(),
        hazard(Hazard::Flood),
        hazard(Hazard::Landslide),
        weather(&met)
    )?;

    let complete =
        avalanche.complete && flood.complete && landslide.complete && weather.as_ref().is_none_or(|part| part.complete);
    let (weather, weather_warnings) = weather.map(|part| (part.source, part.warnings)).unzip();
    let cache_control = if complete { State::Ok } else { State::Unavailable }.cache_control();
    let brief = Brief {
        sources: Sources {
            avalanche: avalanche.source,
            flood: flood.source,
            landslide: landslide.source,
            weather,
        },
        avalanche: avalanche.warnings,
        flood: flood.warnings,
        landslide: landslide.warnings,
        weather: weather_warnings.flatten(),
    };

    Ok(Response::new(Json(brief)).with_header("cache-control", cache_control))
}

async fn avalanche() -> laravel::Result<Part<Vec<Day>>> {
    let (levels, regions) = task::try_join!(nve::levels(Language::Nb), nve::regions())?;

    let state = State::of(levels.as_ref());
    // Without the shapes there is nothing to draw: soon asked for again.
    let complete = state == State::Ok && regions.is_some();
    let source = Source {
        state,
        fetched: levels.as_ref().map(|found| iso(found.fetched)),
        shapes: regions.map(|found| found.head),
    };

    Ok(Part {
        source,
        warnings: levels.map(|found| days(found.head)).transpose()?,
        complete,
    })
}

async fn hazard(hazard: Hazard) -> laravel::Result<Part<Vec<Area>>> {
    let found = areas::warned(hazard, Language::Nb).await?;
    let state = State::of(found.as_ref());
    let warned = found.as_ref().map_or(&[][..], |found| &found.head);
    let outlines = areas::outlines(hazard, warned).await?;
    let complete = state == State::Ok && outlines.as_ref().map_or(0, |outlines| outlines.count) == warned.len();
    let source = Source {
        state,
        fetched: found.as_ref().map(|found| iso(found.fetched)),
        shapes: outlines.map(|outlines| outlines.hash),
    };
    let warnings = found.map(|found| {
        let mut warned = found.head;
        // The first first, and of one day the most serious.
        warned.sort_by_key(|one| (one.from, u8::MAX - one.level, one.id));
        warned
            .into_iter()
            .map(|one| Area {
                id: one.id,
                level: one.level,
                from: iso(one.from),
                to: iso(one.to),
                area: one.area,
            })
            .collect()
    });

    Ok(Part {
        source,
        warnings,
        complete,
    })
}

/// MET's part, `None` where it is switched off. The list and the outlines are the Norwegian copy's; the English one
/// lends the areas their words.
async fn weather(met: &MetClient) -> laravel::Result<Option<Part<Vec<met::Warned>>>> {
    if !met.enabled() {
        return Ok(None);
    }
    let (norwegian, english) = task::try_join!(met::alerts(met, Language::Nb), met::alerts(met, Language::En))?;
    let state = State::of(norwegian.as_ref());
    let outlines = match &norwegian {
        Some(found) => met::outlines(&found.head)?,
        None => None,
    };
    let source = Source {
        state,
        fetched: norwegian.as_ref().map(|found| iso(found.fetched)),
        shapes: outlines.map(|(hash, _)| hash),
    };
    let english = english.map_or_else(Vec::new, |found| found.head);

    Ok(Some(Part {
        source,
        warnings: norwegian.map(|found| met::list(&found.head, &english)),
        complete: state == State::Ok,
    }))
}

/// The levels gathered by the time they hold for, the first first.
fn days(levels: Vec<Level>) -> laravel::Result<Vec<Day>> {
    let zone = TimeZone::get(ZONE)?;
    let mut days: BTreeMap<(Timestamp, Timestamp), BTreeMap<u32, u8>> = BTreeMap::new();
    for level in levels {
        days.entry((level.from, level.to))
            .or_default()
            .insert(level.region, level.level);
    }

    Ok(days
        .into_iter()
        .map(|((from, to), levels)| Day {
            date: from.to_zoned_datetime(zone.clone()).date().to_string(),
            from: iso(from),
            to: iso(to),
            levels,
        })
        .collect())
}
