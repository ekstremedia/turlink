//! `GET shared/{code}/gpx`: the GPX file of a trip read by its code (`docs/app-api.md`, "By link or view code (no
//! account)"). No token and no cookie; the cut and the refusal of a share that allows no file are
//! `handlers::api::shared`'s.

use laravel::http::Response;
use laravel::prelude::*;

use crate::http::handlers::api::shared;
use crate::models::TripPolicy;

/// `GET shared/{code}/gpx`. A code that is unknown, withdrawn, expired or of an unfinished trip is a `404`.
pub async fn show(Params(code): Params<String>) -> laravel::Result<Response> {
    let (trip, sharing) = TripPolicy::reading_by_code(&code).await?.or_abort(404)?;

    shared::gpx(&trip, sharing).await
}
