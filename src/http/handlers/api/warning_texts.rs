//! `GET /api/warnings/texts/{source}/{lang}`: the whole warnings of one source, in Norwegian (`nb`) or English
//! (`en`) as the source wrote them (`docs/app-api.md`, "Warnings"). `weather` is MET's, and a `404` while MET's
//! warnings are switched off.

use laravel::config::Section;
use laravel::http::Response;
use laravel::prelude::*;
use laravel_yr::MetClient;
use serde::Serialize;
use serde_json::value::RawValue;

use crate::config::warnings::Warnings;
use crate::support::time::iso;
use crate::support::warnings::areas::{self, Hazard};
use crate::support::warnings::{Language, State, met, nve};

/// **`warnings` is absent when the source is unavailable**: an empty list would read as no warnings.
#[derive(Serialize)]
struct Texts {
    state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    fetched: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warnings: Option<Vec<Box<RawValue>>>,
}

/// `GET warnings/texts/{source}/{lang}`.
pub async fn show(
    Params((source, lang)): Params<(String, String)>,
    config: Section<Warnings>,
    met: Inject<MetClient>,
) -> laravel::Result<Response> {
    if !config.enabled {
        laravel::abort!(404);
    }
    let Some(language) = Language::parse(&lang) else {
        laravel::abort!(404);
    };
    let found = match Hazard::parse(&source) {
        Some(hazard) => areas::texts(hazard, language).await?,
        None if source == "avalanche" => nve::texts(language).await?,
        None if source == "weather" && met.enabled() => met::texts(&met, language).await?,
        None => laravel::abort!(404),
    };

    let state = State::of(found.as_ref());
    let texts = Texts {
        state,
        fetched: found.as_ref().map(|found| iso(found.fetched)),
        warnings: found.map(|found| found.head),
    };

    Ok(Response::new(Json(texts)).with_header("cache-control", state.cache_control()))
}
