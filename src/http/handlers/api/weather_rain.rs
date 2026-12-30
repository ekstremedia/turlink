//! `GET /api/weather/rain?lat=&lon=`: the rain and snow that the weather radar expects in the next two hours
//! where the map looks (`docs/app-api.md`, "Rain in the next two hours"). It is MET Norway's Nowcast, asked for
//! by the `laravel-yr` package.
//!
//! A route of its own beside `GET weather`, because MET's copy is current for a few minutes, not half an hour.
//! The cell, the switch, the refusals and the sharing are that route's (`super::weather`).
//!
//! **A place the radar does not see must never read as dry.** Only a response with `radar` set to `ok` has `rates`.

use laravel::http::Response;
use laravel::prelude::*;
use laravel::time::{SignedDuration, Timestamp};
use laravel_yr::{MetClient, NowcastAnswer, NowcastStep, Place, Symbol};
use serde::Serialize;

use crate::http::handlers::api::weather::{Cell, Spot, seconds_current, shared, unavailable};
use crate::support::time::iso;

/// How long a cell outside the mainland is answered as unseen: the radar's reach does not move. The package
/// keeps MET's own "outside the area" as long.
const OUT_OF_REACH: SignedDuration = SignedDuration::from_hours(1);

/// `GET weather/rain`.
pub async fn show(Query(spot): Query<Spot>, met: Inject<MetClient>) -> laravel::Result<Response> {
    // Before the query is looked at: a switched-off route is not there, whatever it is asked.
    if !met.enabled() {
        laravel::abort!(404);
    }
    let cell = Cell::parse(&spot)?;

    // Svalbard and Jan Mayen are answered without asking: MET's radar covers the Nordics alone.
    if !cell.on_mainland() {
        let expires = laravel::now().timestamp() + OUT_OF_REACH;

        return Ok(shared(Rain::unseen(expires), OUT_OF_REACH.as_secs()));
    }
    // No height, and so no tile is read: MET corrects the temperature by it, and only the rain is used here.
    let place = Place::new(cell.lat(), cell.lon(), None)?;
    let answer = match met.nowcast(place).await {
        Ok(answer) => answer,
        Err(error) => return unavailable(error),
    };
    let max_age = seconds_current(answer.expires, answer.stale, laravel::now().timestamp());

    Ok(shared(Rain::of(answer), max_age))
}

/// The answer. **A key with no value is absent**, the contract's rule.
#[derive(Serialize)]
struct Rain {
    #[serde(flatten)]
    radar: Radar,
    /// When MET made it. Absent outside the Nowcast's area, for which MET makes none.
    #[serde(skip_serializing_if = "Option::is_none")]
    updated: Option<String>,
    /// Until when it is current.
    expires: String,
    /// `rain`, `sleet` or `snow`, when the symbol of the next hour says.
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<&'static str>,
}

/// What the radar says, as `radar` and, only where it sees, the steps.
#[derive(Serialize)]
#[serde(tag = "radar")]
enum Radar {
    /// The first step's time, and each step as `[minutes after it, mm an hour]`. A step MET gave no rate for is
    /// not among them, so the minutes can have holes.
    #[serde(rename = "ok")]
    Seen { from: String, rates: Vec<(i64, f64)> },
    /// The radar is down for now.
    #[serde(rename = "down")]
    Down,
    /// The radar does not reach the place.
    #[serde(rename = "none")]
    Unseen,
}

impl Rain {
    fn unseen(expires: Timestamp) -> Self {
        Self {
            radar: Radar::Unseen,
            updated: None,
            expires: iso(expires),
            kind: None,
        }
    }

    fn of(answer: NowcastAnswer) -> Self {
        let nowcast = answer.nowcast;

        Self {
            radar: match nowcast.radar {
                laravel_yr::Radar::Covered(steps) => Radar::seen(&steps),
                laravel_yr::Radar::Unavailable => Radar::Down,
                laravel_yr::Radar::NoCoverage => Radar::Unseen,
            },
            updated: nowcast.updated_at.map(iso),
            expires: iso(answer.expires),
            kind: nowcast.symbol.as_ref().and_then(kind),
        }
    }
}

impl Radar {
    /// The steps as MET sent them: the package never has coverage without one.
    fn seen(steps: &[NowcastStep]) -> Self {
        let first = steps[0].time;

        Self::Seen {
            from: iso(first),
            rates: steps
                .iter()
                .map(|step| (step.time.duration_since(first).as_mins(), step.precipitation_rate))
                .collect(),
        }
    }
}

/// What falls, by MET's code for the next hour. A dry symbol says nothing, and neither does one the package does
/// not know, whatever its letters: it is never guessed.
fn kind(symbol: &Symbol) -> Option<&'static str> {
    if matches!(symbol, Symbol::Unknown(_)) {
        return None;
    }

    ["sleet", "snow", "rain"]
        .into_iter()
        .find(|kind| symbol.code().contains(kind))
}
