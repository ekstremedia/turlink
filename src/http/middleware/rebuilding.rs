//! A local build replaces templates before it replaces the server that supplies their translations.

use std::time::Duration;

use laravel::http::{Method, Next, Request, Response, StatusCode, middleware};
use laravel::prelude::*;

use crate::support::Locale;
use crate::support::design::REBUILDING_CSS;

/// Each command owns a marker in the bind mount. A killed shell must not block the site indefinitely.
fn building() -> bool {
    let Ok(mut jobs) = std::fs::read_dir("storage/app/rebuilding") else {
        return false;
    };
    jobs.any(|job| {
        let Ok(job) = job else { return false };
        job.file_name().as_encoded_bytes().starts_with(b"job.")
            && job
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|modified| modified.elapsed().unwrap_or_default() < Duration::from_secs(3600))
    })
}

/// Only a page visit can wait. Leave form posts, JSON, assets and the deploy's own health check alone.
#[middleware]
pub async fn wait_for_rebuild(request: Request, next: Next) -> Response {
    let path = request.path();
    // The framework answers /up before middleware, even when the build is still running.
    if path == "/" && request.method() == Method::HEAD && request.header("x-turlink-rebuild") == Some("1") {
        let status = if building() {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::NO_CONTENT
        };
        return Response::new(status).with_header("cache-control", "no-store");
    }
    if request.method() != Method::GET
        || matches!(path, "/up" | "/api" | "/account")
        || path.starts_with("/api/")
        || path.starts_with("/account/")
    {
        return next.run(request).await;
    }

    let inertia = request.header("x-inertia").is_some();
    let document = match request.header("sec-fetch-dest") {
        Some(dest) => dest == "document",
        None => {
            request
                .header("accept")
                .is_some_and(|accept| accept.contains("text/html"))
                && request.header("x-requested-with").is_none()
        }
    };
    if !(document || inertia) || !building() {
        return next.run(request).await;
    }

    let response = if inertia {
        // Let Inertia open the same local address as a document instead of displaying an error dialog.
        let destination = request.uri().path_and_query().map_or("/", |url| url.as_str());
        if !destination.starts_with('/') || destination.starts_with("//") || destination.contains('\\') {
            return next.run(request).await;
        }
        Response::new(StatusCode::CONFLICT).with_header("x-inertia-location", destination.to_owned())
    } else {
        let locale = Locale::of_path(path);
        view(
            "rebuilding",
            data! {
                locale => locale.code(),
                t => locale.messages(&["rebuilding."]),
                css => REBUILDING_CSS.as_str(),
            },
        )
        .with_status(StatusCode::SERVICE_UNAVAILABLE)
        .into_response()
    };
    response
        .with_header("cache-control", "private, no-store")
        .with_header("referrer-policy", "no-referrer")
        .with_header("retry-after", "3")
}
