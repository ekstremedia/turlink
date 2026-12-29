//! What the routes of the catalogue answer alike (`docs/app-api.md`, "The route catalogue"): the refusals
//! they share, the provider's notice and how an id in an address is read.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Serialize;
use serde_json::json;

use crate::http::handlers::api::private_json;
use crate::support::locale::text_key;
use crate::support::route_catalogue::publish::Publication;
use crate::support::route_catalogue::review::Lapse;
use crate::support::route_catalogue::search::{NoFollow, ran_out_of_time};

/// Whose data it is, told once for a whole answer.
#[derive(Serialize)]
pub struct Notice<'a> {
    attribution: &'a str,
    licence_url: &'a str,
    source_url: &'a str,
    /// When the source says it was made, in its own words.
    #[serde(skip_serializing_if = "Option::is_none")]
    source_updated: Option<&'a str>,
}

impl<'a> Notice<'a> {
    /// Credit for a contributed walk, or for a search without a national catalogue.
    pub fn community(author: Option<&'a str>, licence: Option<&str>) -> Self {
        Self {
            attribution: author.unwrap_or("TurLink"),
            licence_url: match licence {
                Some("CC0") => "https://creativecommons.org/publicdomain/zero/1.0/",
                Some("CC-BY-4.0") => "https://creativecommons.org/licenses/by/4.0/",
                _ => "",
            },
            source_url: "",
            source_updated: None,
        }
    }

    pub fn of(publication: &'a Publication) -> Self {
        Self {
            attribution: &publication.attribution,
            licence_url: &publication.licence_url,
            source_url: &publication.source_url,
            source_updated: publication.source_updated.as_deref(),
        }
    }
}

pub fn refusal(status: StatusCode, key: &str) -> Response {
    private_json(status, json!({ "message": key }))
}

/// Nothing is published, or what is cannot be read by this server.
pub fn unavailable() -> Response {
    refusal(
        StatusCode::SERVICE_UNAVAILABLE,
        text_key("api.error.catalogue_unavailable"),
    )
}

/// The answer, or "unavailable" for a read whose statement was stopped for running too long. Any other fault stays a
/// fault.
pub fn or_unavailable<T: From<Response>>(answered: laravel::Result<T>) -> laravel::Result<T> {
    match answered {
        Err(error) if ran_out_of_time(&error) => {
            tracing::warn!("a read of the route catalogue ran out of time");

            Ok(unavailable().into())
        }
        answered => answered,
    }
}

/// What was asked for belongs to another publication than the current one.
pub fn stale() -> Response {
    refusal(StatusCode::CONFLICT, text_key("api.error.search_stale"))
}

/// An outing that may not be followed, with the reason. One that lapsed for another reason has nothing to show, and
/// is not there.
pub fn not_followable(lapse: Lapse) -> laravel::Result<Response> {
    let reason = match lapse {
        Lapse::Expired => NoFollow::Expired,
        Lapse::Suspended => NoFollow::Suspended,
        _ => laravel::abort!(404),
    };

    Ok(refusal(StatusCode::CONFLICT, reason.key()))
}

/// The id in an address. What is no UUID is no route's and no outing's.
pub fn public_id(text: &str) -> laravel::Result<Uuid> {
    Uuid::parse_str(text).ok().or_abort(404)
}
