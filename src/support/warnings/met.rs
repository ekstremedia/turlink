//! MET Norway's weather warnings (MetAlerts; licences NLOD 2.0 and CC BY 4.0, <https://api.met.no/doc/TermsOfService>),
//! mapped to the list, shapes and texts of `docs/app-api.md`, "Warnings".
//!
//! **MET is asked by the `laravel-yr` package alone**, which keeps MET's rules and its own copy of each language: what
//! is here asks nothing twice, keeps nothing and retries nothing. It needs `YR_ENABLED` and `YR_USER_AGENT` besides
//! `WARNINGS_ENABLED`.
//!
//! **Only what MET says is for boats is left out**, with what is not in force (lifted, a test, run out). An event, a
//! level or a domain nobody here knows is kept. Each answer of MET's is its whole list, so nothing is merged with the
//! one before. **An old list with nothing in it is not "no warnings"**, and neither is an error.

use std::collections::{HashMap, HashSet};

use laravel::task;
use laravel_yr::{Alert, Domain, Error, MetClient, Polygon};
use serde::Serialize;
use serde_json::value::RawValue;

use super::Language;
use super::kept::Found;
use super::nve::hash;
use crate::support::time::iso;

/// The warnings in `language` that are in force and may be about land, in MET's order. `None` when it cannot be told:
/// MET could not be asked and there is no copy, or the old copy has none left.
pub async fn alerts(met: &MetClient, language: Language) -> laravel::Result<Option<Found<Vec<Alert>>>> {
    let language = match language {
        Language::Nb => laravel_yr::Language::Norwegian,
        Language::En => laravel_yr::Language::English,
    };
    let answer = match met.alerts(language).await {
        Ok(answer) => answer,
        // The cache is ours. Anything else is MET's, which the package has logged.
        Err(Error::Cache(error)) => return Err(error),
        Err(_) => return Ok(None),
    };
    let now = laravel::now().timestamp();
    let current = !answer.stale;
    let mut warned = answer.alerts.list;
    warned.retain(|alert| alert.is_in_force(now) && alert.domain != Domain::Marine);

    Ok((current || !warned.is_empty()).then_some(Found {
        head: warned,
        fetched: answer.fetched_at,
        current,
    }))
}

/// Each warning with the id it goes by here: MET's, and where MET has one twice, the later ones with `#2` and so on.
/// None is dropped: an id names a message, not a danger.
fn keyed(alerts: &[Alert]) -> impl Iterator<Item = (String, &Alert)> {
    let mut seen: HashMap<&str, u32> = HashMap::with_capacity(alerts.len());
    alerts.iter().map(move |alert| {
        let times = seen.entry(&alert.id).or_default();
        *times += 1;
        let id = match *times {
            1 => alert.id.clone(),
            n => format!("{}#{n}", alert.id),
        };

        (id, alert)
    })
}

/// MET's ids whose English words cannot be matched with the Norwegian ones. A repeated id is told apart by its
/// position, and the two lists are asked for apart: unless both have as many of it, at the same times and places and in
/// that order, an English text may be of another area. So may it where times and places cannot show the order: a copy
/// with no shape, or two alike.
fn unmatched<'a>(norwegian: &'a [Alert], english: &'a [Alert]) -> HashSet<&'a str> {
    let mut copies: HashMap<&str, [Vec<&Alert>; 2]> = HashMap::new();
    for (side, alerts) in [norwegian, english].into_iter().enumerate() {
        for alert in alerts {
            copies.entry(&alert.id).or_default()[side].push(alert);
        }
    }
    let same = |a: &Alert, b: &Alert| (a.onset, a.expires, &a.shape) == (b.onset, b.expires, &b.shape);
    let placed = |norwegian: &[&Alert], english: &[&Alert]| {
        norwegian.len() == english.len()
            && norwegian.iter().zip(english).enumerate().all(|(at, (a, b))| {
                a.shape.is_some() && same(a, b) && !norwegian[..at].iter().any(|earlier| same(earlier, a))
            })
    };

    copies
        .into_iter()
        .filter(|(_, [norwegian, english])| {
            let repeated = norwegian.len() > 1 || english.len() > 1;

            repeated && !placed(norwegian, english)
        })
        .map(|(id, _)| id)
        .collect()
}

/// 2 yellow, 3 orange, 4 red, as NVE's levels are; 0 for a colour nobody here knows, which is still a warning.
fn level(alert: &Alert) -> u8 {
    alert
        .level
        .number()
        .filter(|number| (2..=4).contains(number))
        .unwrap_or(0)
}

/// One warning in brief: what the panel and the preview of a route say.
#[derive(Serialize)]
pub struct Warned {
    id: String,
    /// MET's code, such as `forestFire`; absent when MET gave none.
    #[serde(skip_serializing_if = "str::is_empty")]
    event: String,
    level: u8,
    /// When what is warned of is expected to begin; absent when MET does not say.
    #[serde(skip_serializing_if = "Option::is_none")]
    from: Option<String>,
    /// Until when the warning holds; absent when MET does not say, and then it holds.
    #[serde(skip_serializing_if = "Option::is_none")]
    to: Option<String>,
    /// Where it is, in MET's Norwegian words.
    #[serde(skip_serializing_if = "Option::is_none")]
    area: Option<String>,
    /// The same in MET's English; absent when the English list could not be had, has not this warning, or cannot be
    /// matched with it.
    #[serde(skip_serializing_if = "Option::is_none")]
    area_en: Option<String>,
}

/// The list: the Norwegian warnings, which are the truth of it, with the area's English words from the other copy.
/// The first first, and of one time the most serious.
pub fn list(norwegian: &[Alert], english: &[Alert]) -> Vec<Warned> {
    let unmatched = unmatched(norwegian, english);
    let english: HashMap<String, &Alert> = keyed(english)
        .filter(|(_, alert)| !unmatched.contains(alert.id.as_str()))
        .collect();
    let mut warned: Vec<(&Alert, Warned)> = keyed(norwegian)
        .map(|(id, alert)| {
            let one = Warned {
                area_en: english.get(&id).and_then(|same| same.area.clone()),
                event: alert.event.code().to_owned(),
                level: level(alert),
                from: alert.onset.map(iso),
                to: alert.expires.map(iso),
                area: alert.area.clone(),
                id,
            };

            (alert, one)
        })
        .collect();
    warned.sort_by(|(a, one), (b, other)| {
        (a.onset, u8::MAX - one.level, &one.id).cmp(&(b.onset, u8::MAX - other.level, &other.id))
    });

    warned.into_iter().map(|(_, one)| one).collect()
}

#[derive(Serialize)]
struct Collection<'a> {
    r#type: &'static str,
    features: Vec<Feature<'a>>,
}

#[derive(Serialize)]
struct Feature<'a> {
    r#type: &'static str,
    id: &'a str,
    properties: Empty,
    geometry: Geometry<'a>,
}

#[derive(Serialize)]
struct Empty {}

#[derive(Serialize)]
struct Geometry<'a> {
    r#type: &'static str,
    coordinates: &'a [Polygon],
}

/// The shapes of these warnings as one GeoJSON document, in the order of their ids, and its hash. `None` when none
/// has a shape. MET's own points: nothing is thinned, so that no warned place can read as not warned.
pub fn outlines(alerts: &[Alert]) -> laravel::Result<Option<(String, String)>> {
    let mut shaped: Vec<(String, &[Polygon])> = keyed(alerts)
        .filter_map(|(id, alert)| Some((id, alert.shape.as_deref()?)))
        .collect();
    if shaped.is_empty() {
        return Ok(None);
    }
    shaped.sort_by(|(a, _), (b, _)| a.cmp(b));
    let features = shaped
        .iter()
        .map(|(id, polygons)| Feature {
            r#type: "Feature",
            id,
            properties: Empty {},
            geometry: Geometry {
                r#type: "MultiPolygon",
                coordinates: polygons,
            },
        })
        .collect();
    let shapes = serde_json::to_string(&Collection {
        r#type: "FeatureCollection",
        features,
    })?;

    Ok(Some((hash(&shapes), shapes)))
}

/// A whole warning: every text of MET's, as it is, under our names.
#[derive(Serialize)]
struct Text<'a> {
    id: String,
    #[serde(skip_serializing_if = "str::is_empty")]
    event: &'a str,
    level: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    to: Option<String>,
    /// When the weather is expected to be over.
    #[serde(skip_serializing_if = "Option::is_none")]
    ending: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    area: Option<&'a str>,
    /// MET's one-line summary.
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<&'a str>,
    /// What the warning is called.
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    instruction: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    consequences: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    seriousness: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    trigger_level: Option<&'a str>,
    /// The name of an extreme weather.
    #[serde(skip_serializing_if = "Option::is_none")]
    incident: Option<&'a str>,
    /// MET's code: `Observed`, `Likely`, `Possible` or one nobody here knows.
    #[serde(skip_serializing_if = "Option::is_none")]
    certainty: Option<&'a str>,
    /// Metres above sea level.
    #[serde(skip_serializing_if = "Option::is_none")]
    altitude: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ceiling: Option<f64>,
    /// MET's page about this kind of warning.
    #[serde(skip_serializing_if = "Option::is_none")]
    web: Option<&'a str>,
}

fn text(id: String, alert: &Alert) -> Text<'_> {
    // Empty is how the package says that MET sent none.
    let certainty = Some(alert.certainty.code()).filter(|code| !code.is_empty());

    Text {
        id,
        event: alert.event.code(),
        level: level(alert),
        from: alert.onset.map(iso),
        to: alert.expires.map(iso),
        ending: alert.ending.map(iso),
        area: alert.area.as_deref(),
        title: alert.title.as_deref(),
        name: alert.name.as_deref(),
        description: alert.description.as_deref(),
        instruction: alert.instruction.as_deref(),
        consequences: alert.consequences.as_deref(),
        response: alert.response.as_deref(),
        seriousness: alert.seriousness.as_deref(),
        trigger_level: alert.trigger_level.as_deref(),
        incident: alert.incident.as_deref(),
        certainty,
        altitude: alert.altitude,
        ceiling: alert.ceiling,
        web: alert.web.as_deref(),
    }
}

/// The whole warnings in `language` that are in force, as JSON; `None` when it cannot be told. An English warning that
/// cannot be matched with the Norwegian list is left out: its id there may be another area's.
pub async fn texts(met: &MetClient, language: Language) -> laravel::Result<Option<Found<Vec<Box<RawValue>>>>> {
    let norwegian = async {
        match language {
            Language::Nb => Ok(None),
            Language::En => alerts(met, Language::Nb).await,
        }
    };
    let (found, norwegian) = task::try_join!(alerts(met, language), norwegian)?;
    let Some(found) = found else {
        return Ok(None);
    };
    let norwegian = norwegian.map_or_else(Vec::new, |found| found.head);
    let unmatched = match language {
        Language::Nb => HashSet::new(),
        Language::En => unmatched(&norwegian, &found.head),
    };
    let whole = keyed(&found.head)
        .filter(|(_, alert)| !unmatched.contains(alert.id.as_str()))
        .map(|(id, alert)| serde_json::value::to_raw_value(&text(id, alert)))
        .collect::<Result<Vec<_>, _>>()?;
    drop(unmatched);

    Ok(Some(found.map(|_| whole)))
}
