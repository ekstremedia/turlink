//! Stateless ALTCHA challenge issuance for the website and mobile signup forms.

use laravel::prelude::*;

use crate::{features, support::registration_proof};

/// Only issue fresh challenges while the registration switch and the legal notices permit signup.
pub async fn show() -> laravel::Result<Response> {
    laravel::abort_if(!features::can_register().await?, 404)?;
    Ok(Response::new(Json(registration_proof::issue().await?)).with_header("cache-control", "no-store"))
}
