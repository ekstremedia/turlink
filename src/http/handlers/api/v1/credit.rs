//! Per-route attribution, licence and provenance metadata for the public REST API.
//!
//! One list response can mix routes from Kartverket's *Turrutebasen* (CC BY 4.0) and walkers' contributions
//! (CC BY 4.0 or CC0-1.0), so every route carries its own [`Credit`] in JSON, GeoJSON and GPX.

use std::collections::HashMap;

use laravel::db::{self, FromRow, Json as DbJson};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

use crate::config::public_api::PublicApi;
use crate::http::handlers::route_pages;
use crate::support::community;
use crate::support::locale::SITE_URL;
use crate::support::map_link::BROWSER_MAP;
use crate::support::route_catalogue::publish::Publication;

/// Creative Commons Attribution 4.0 International URL.
const CC_BY_4_URL: &str = "https://creativecommons.org/licenses/by/4.0/";

/// Creative Commons CC0 1.0 Universal URL.
const CC0_1_URL: &str = "https://creativecommons.org/publicdomain/zero/1.0/";

/// Attribution and licence attached to a single route.
#[derive(Debug, Clone, Serialize)]
pub struct Credit {
    pub attribution: String,
    pub licence: String,
    pub licence_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<SourceCredit>,
}

/// An upstream source when a walker's route was copied or adapted from another route.
#[derive(Debug, Clone, Serialize)]
pub struct SourceCredit {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attribution: Option<String>,
    pub licence: String,
    pub licence_url: String,
}

/// Links to related representations of one route.
#[derive(Debug, Clone, Serialize)]
pub struct RouteLinks {
    #[serde(rename = "self")]
    pub own: String,
    pub geometry: String,
    pub gpx: String,
    pub web: String,
}

impl RouteLinks {
    /// Builds canonical links for a route id, preferring its public route page when one exists.
    pub fn for_route(id: Uuid, page_path: Option<&str>) -> Self {
        let config = laravel::config();
        let api = config.section::<PublicApi>();
        let web = match page_path {
            Some(path) => format!("{SITE_URL}{path}"),
            None => format!("{SITE_URL}{BROWSER_MAP}?r={id}"),
        };
        Self {
            own: api.url(&format!("/v1/routes/{id}")),
            geometry: api.url(&format!("/v1/routes/{id}/geometry")),
            gpx: api.url(&format!("/v1/routes/{id}/gpx")),
            web,
        }
    }
}

impl Credit {
    /// Attribution and licence for a route from Kartverket's *Turrutebasen*.
    pub fn catalogue(publication: &Publication, simplified: bool) -> Self {
        let changes = if simplified {
            "Processed and simplified by TurLink"
        } else {
            "Processed by TurLink"
        };
        Self {
            attribution: publication.attribution.clone(),
            licence: "CC-BY-4.0".to_owned(),
            licence_url: publication.licence_url.clone(),
            source_url: Some(publication.source_url.clone()),
            changes: Some(changes.to_owned()),
            sources: Vec::new(),
        }
    }

    /// Attribution and licence for an approved walker's contribution from `public_contributed_routes`.
    ///
    /// Only names an author where the site displays a current public byline (`can_contact`).
    pub fn walker(author: Option<&str>, licence: Option<&str>, simplified: bool, upstream: Option<&Value>) -> Self {
        let (code, url) = normalise_licence(licence);
        let attribution = author
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or("Anonymous")
            .to_owned();
        let changes = simplified.then(|| "Simplified by TurLink".to_owned());

        Self {
            attribution,
            licence: code.to_owned(),
            licence_url: url.to_owned(),
            source_url: None,
            changes,
            sources: collect_sources(upstream),
        }
    }
}

/// Normalises internal licence strings (`"CC0"`, `"CC-BY-4.0"`) to SPDX identifiers and canonical URLs.
pub(super) fn normalise_licence(licence: Option<&str>) -> (&'static str, &'static str) {
    match licence {
        Some("CC0" | "CC0-1.0") => ("CC0-1.0", CC0_1_URL),
        _ => {
            let url = community::licence_url(licence);
            ("CC-BY-4.0", if url.is_empty() { CC_BY_4_URL } else { url })
        }
    }
}

/// Flattens the recursive `route_credit(metadata->'credit', true)` ancestry into a plain list of upstream credits.
fn collect_sources(upstream: Option<&Value>) -> Vec<SourceCredit> {
    let mut out = Vec::new();
    let mut current = upstream;
    while let Some(Value::Object(map)) = current {
        let title = map
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let attribution = map
            .get("author")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let raw_licence = map.get("licence").and_then(Value::as_str);
        let (licence, licence_url) = normalise_licence(raw_licence);
        if title.is_some() || attribution.is_some() || raw_licence.is_some() {
            out.push(SourceCredit {
                title,
                attribution,
                licence: licence.to_owned(),
                licence_url: licence_url.to_owned(),
            });
        }
        current = map.get("original").filter(|v| v.is_object());
    }
    out
}

/// Public attribution, timestamp and link metadata read in one batch for walkers' routes on a page.
#[derive(FromRow)]
pub struct WalkerMeta {
    pub route_id: Uuid,
    pub title: String,
    pub updated_at: Timestamp,
    pub author: Option<String>,
    pub licence: Option<String>,
    pub credit: Option<DbJson<Value>>,
    pub exact: bool,
    pub has_page: bool,
}

impl WalkerMeta {
    /// Builds the route's public [`Credit`].
    pub fn to_credit(&self) -> Credit {
        Credit::walker(
            self.author.as_deref(),
            self.licence.as_deref(),
            !self.exact,
            self.credit.as_ref().map(|c| &c.0),
        )
    }

    /// Public route page path on `turlink.no`, when published and past the search notice.
    pub fn page_path(&self) -> Option<String> {
        self.has_page.then(|| route_pages::path(self.route_id, &self.title))
    }
}

/// Fetches public attribution and timestamps for every walker route id on a list page in one indexed query.
pub async fn walker_metas(ids: &[Uuid]) -> laravel::Result<HashMap<Uuid, WalkerMeta>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let encoded = serde_json::to_string(ids)?;
    let rows = db::query!(
        "SELECT p.route_id, p.title, p.updated_at,
                CASE WHEN p.can_contact THEN p.metadata->>'author' END AS author,
                p.metadata->>'licence' AS licence,
                route_credit(p.metadata->'credit', true) AS credit,
                ST_NPoints(p.geom) = jsonb_array_length(p.follow_line) AS exact,
                EXISTS (SELECT 1 FROM contributed_routes r WHERE r.id = p.route_id AND NOT r.awaiting_search_notice)
                    AS has_page
           FROM public_contributed_routes p
          WHERE p.route_id IN (SELECT value::uuid FROM jsonb_array_elements_text({encoded}::jsonb))"
    )
    .select_as::<WalkerMeta>()
    .await?;

    Ok(rows.into_iter().map(|row| (row.route_id, row)).collect())
}
