//! The danger warnings of the map (`GET /api/warnings`, `docs/app-api.md`, "Warnings").
//!
//! Each source is asked by its own rules and keeps its own copy, and each answer says the source's state: **a
//! source that failed is never the same as a source with no warnings**. The sources are NVE's avalanche forecast
//! (`nve`) and its flood and landslide warnings (`areas`), whose copies are ours (`kept`), and MET's weather warnings
//! (`met`), whose copy and rules are the `laravel-yr` package's.
//!
//! **No request names a place.** What is asked of a source, and what is answered, is the whole country.

pub mod areas;
pub mod kept;
pub mod met;
pub mod nve;

use serde::Serialize;

use kept::Found;

/// The zone of the sources' times and of the days they warn for.
pub const ZONE: &str = "Europe/Oslo";

/// The language of a source's own texts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    /// Norwegian (Bokmål), which Nynorsk readers get too.
    Nb,
    /// English, which Spanish readers get too.
    En,
}

impl Language {
    /// The language an address names: `nb` or `en`.
    pub fn parse(code: &str) -> Option<Self> {
        match code {
            "nb" => Some(Self::Nb),
            "en" => Some(Self::En),
            _ => None,
        }
    }
}

/// How much what is answered for a source can be trusted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// What the source says now.
    Ok,
    /// A copy older than it should be, with warnings that have not run out: the source failed, or another
    /// request is asking it this moment.
    Old,
    /// Nothing to answer with. It says nothing about whether there are warnings.
    Unavailable,
}

impl State {
    /// The state of an answer made from `found`: no copy is `Unavailable`.
    pub fn of<T>(found: Option<&Found<T>>) -> Self {
        match found {
            Some(found) if found.current => Self::Ok,
            Some(_) => Self::Old,
            None => Self::Unavailable,
        }
    }

    /// How long a cache may keep an answer in this state: a few minutes, and only a minute for one that may be
    /// better when asked again.
    pub fn cache_control(self) -> &'static str {
        match self {
            Self::Ok => "public, max-age=300",
            Self::Old | Self::Unavailable => "public, max-age=60",
        }
    }
}
