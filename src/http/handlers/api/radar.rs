//! `GET /api/radar`: the pictures there are of the last hour's rain (`docs/app-api.md`, "The radar"; `support::radar`).
//!
//! **The answer is public and the same for everyone**, and takes no parameter: every picture is the whole of mainland Norway,
//! so the server never learns where somebody looks. No account, no session, no cookie. This and the pictures are a `404`
//! while the radar is switched off (`RADAR_ENABLED`), or while nothing says who asks MET (`YR_USER_AGENT`).

use laravel::config::Section;
use laravel::http::Response;
use laravel::prelude::*;
use laravel::time::Timestamp;
use laravel_yr::YrConfig;
use serde::Serialize;

use crate::config::radar::Radar;
use crate::support::radar::kept::{self, State};
use crate::support::radar::{Out, picture};
use crate::support::time::iso;

/// How a picture's time is written in its address.
const IN_ADDRESS: &str = "%Y%m%dT%H%M%SZ";

#[derive(Serialize)]
struct Answer {
    state: State,
    /// Oldest first. **Absent when unavailable**: an empty list would read as no rain.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pictures: Vec<Picture>,
    /// `[west, south, east, north]` of every picture.
    bounds: [f64; 4],
    /// When it is worth asking again.
    next: String,
    /// The Norwegian radars that are out. Absent when none is.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    out: Vec<Out>,
}

#[derive(Serialize)]
struct Picture {
    time: String,
    url: String,
}

/// `GET radar`.
pub async fn show(config: Section<Radar>, yr: Section<YrConfig>) -> laravel::Result<Response> {
    let Some(user_agent) = asks(&config, &yr) else {
        laravel::abort!(404);
    };
    let hour = kept::hour(user_agent).await?;

    let seconds = hour.next.duration_since(laravel::now().timestamp()).as_secs().max(1);
    let answer = Answer {
        state: hour.state,
        pictures: hour.times.into_iter().map(Picture::of).collect(),
        bounds: picture::bounds().map(|degrees| (degrees * 1e6).round() / 1e6),
        next: iso(hour.next),
        out: hour.out,
    };

    Ok(Response::new(Json(answer)).with_header("cache-control", format!("public, max-age={seconds}")))
}

impl Picture {
    fn of(time: Timestamp) -> Self {
        Self {
            time: iso(time),
            url: format!("/api/radar/{}.png", time.strftime(IN_ADDRESS)),
        }
    }
}

/// Who asks MET, when the radar is on: `None` is off.
pub fn asks<'a>(config: &Radar, yr: &'a YrConfig) -> Option<&'a str> {
    let user_agent = yr.user_agent.as_deref().map(str::trim).filter(|name| !name.is_empty());

    user_agent.filter(|_| config.enabled)
}

/// The time in a picture's address (`20261225T234000Z.png`), written in exactly that way.
pub(super) fn time_in(address: &str) -> Option<Timestamp> {
    let text = address.strip_suffix(".png")?;
    let shaped = text.len() == 16
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 => byte == b'T',
            15 => byte == b'Z',
            _ => byte.is_ascii_digit(),
        });
    let time: Timestamp = shaped.then(|| text.parse().ok()).flatten()?;

    (time.strftime(IN_ADDRESS).to_string() == text).then_some(time)
}
