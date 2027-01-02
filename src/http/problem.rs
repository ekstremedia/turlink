//! RFC 9457 Problem Details (`application/problem+json`) for the public REST API (`/v1/*`).
//!
//! Unlike the mobile apps' `/api/*` (which answers with translation keys), the public REST API speaks
//! standard RFC 9457 problem objects with plain English explanations and field-level error details.

use laravel::http::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue};
use laravel::http::{Response, StatusCode};
use serde::Serialize;

use crate::support::locale::API_SITE_URL;

/// The media type defined by RFC 9457.
pub const PROBLEM_JSON: &str = "application/problem+json";

/// One invalid query or path parameter in a `422` problem response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FieldError {
    pub field: String,
    pub message: String,
}

/// An RFC 9457 Problem Details response body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    #[serde(rename = "type")]
    pub kind: String,
    pub title: String,
    pub status: u16,
    pub detail: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<FieldError>,
}

impl Problem {
    /// Builds a problem response with a stable type URI under `https://api.turlink.no/v1/problems/`.
    pub fn new(slug: &str, status: StatusCode, title: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            kind: format!("{API_SITE_URL}/v1/problems/{slug}"),
            title: title.into(),
            status: status.as_u16(),
            detail: detail.into(),
            errors: Vec::new(),
        }
    }

    /// Attaches field-level validation errors.
    pub fn with_errors(mut self, errors: Vec<FieldError>) -> Self {
        self.errors = errors;
        self
    }

    /// Validation failure (`422 Unprocessable Content`) naming every offending field.
    pub fn invalid_parameters(errors: Vec<FieldError>) -> Self {
        let detail = if errors.len() == 1 {
            format!("The `{}` parameter is invalid.", errors[0].field)
        } else {
            "One or more query parameters are invalid.".to_owned()
        };
        Self::new(
            "invalid-parameter",
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid query parameter",
            detail,
        )
        .with_errors(errors)
    }

    /// Missing resource (`404 Not Found`).
    pub fn not_found(detail: impl Into<String>) -> Self {
        Self::new("not-found", StatusCode::NOT_FOUND, "Not found", detail)
    }

    /// Unsupported HTTP method (`405 Method Not Allowed`).
    pub fn method_not_allowed() -> Self {
        Self::new(
            "method-not-allowed",
            StatusCode::METHOD_NOT_ALLOWED,
            "Method not allowed",
            "This API is read-only. Only GET and HEAD requests are allowed.",
        )
    }

    /// Search area or candidate set exceeds safety limits (`409 Conflict`).
    pub fn too_broad() -> Self {
        Self::new(
            "search-too-broad",
            StatusCode::CONFLICT,
            "Search too broad",
            "The search matches too many routes. Narrow the bounding box or add a more specific query.",
        )
    }

    /// Cursor belongs to another publication, walker revision or filter set (`409 Conflict`).
    pub fn stale_cursor() -> Self {
        Self::new(
            "stale-cursor",
            StatusCode::CONFLICT,
            "Stale cursor",
            "This cursor no longer matches the current route catalogue or filters. Start again from the first page.",
        )
    }

    /// Route or outing is currently suspended and cannot be exported for navigation (`409 Conflict`).
    pub fn suspended() -> Self {
        Self::new(
            "route-suspended",
            StatusCode::CONFLICT,
            "Route suspended",
            "This route is currently suspended and its track cannot be downloaded for navigation.",
        )
    }

    /// Rate limit exceeded (`429 Too Many Requests`).
    pub fn too_many_requests() -> Self {
        Self::new(
            "rate-limited",
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests",
            "Rate limit exceeded. Wait for the number of seconds given in the Retry-After header before retrying.",
        )
    }

    /// Route catalogue temporarily unavailable (`503 Service Unavailable`).
    pub fn unavailable() -> Self {
        Self::new(
            "service-unavailable",
            StatusCode::SERVICE_UNAVAILABLE,
            "Service unavailable",
            "The route catalogue is temporarily unavailable. Try again shortly.",
        )
    }

    /// Unexpected server failure (`500 Internal Server Error`).
    pub fn internal() -> Self {
        Self::new(
            "internal-error",
            StatusCode::INTERNAL_SERVER_ERROR,
            "Internal server error",
            "An unexpected error occurred while processing the request.",
        )
    }

    /// Serializes the problem as `application/problem+json` with `Cache-Control: no-store`.
    pub fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let body = serde_json::to_vec(&self).unwrap_or_else(|_| {
            br#"{"type":"about:blank","title":"Internal server error","status":500,"detail":"Failed to serialize error."}"#.to_vec()
        });
        let mut response = Response::new(body).with_status(status);
        let headers = response.headers_mut();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static(PROBLEM_JSON));
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response
    }
}
