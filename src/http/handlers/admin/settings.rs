//! The independent site-wide switches on the panel's front page.

use laravel::db;
use laravel::feature;
use laravel::prelude::*;
use serde_json::json;

use crate::features;
use crate::models::{Action, AdminAction, User};

/// The switch as the page saves it. The value it replaces (`was`) is sent along, as for every field that saves
/// itself, and is not needed here: a switch that is not what the page thought is already what it asks for.
#[laravel::input]
#[validate(authenticated)]
pub struct UpdateSettings {
    #[validate(required.message("api.error.required"))]
    registration_open: bool,
}

/// Opens or closes registration, and logs it in the same transaction. JSON: `200 { value }`. Setting what is
/// already set changes and logs nothing.
pub async fn update(
    Authenticated(admin): Authenticated<User>,
    Valid(form): Valid<UpdateSettings>,
) -> laravel::Result<Response> {
    let open = form.registration_open;

    if feature::active(features::registration_open).await? != open {
        db::transaction(async |_| {
            let action = if open {
                feature::activate(features::registration_open).await?;
                Action::OpenRegistration
            } else {
                feature::deactivate(features::registration_open).await?;
                Action::CloseRegistration
            };

            AdminAction::record(admin.id, action, None, &[]).await
        })
        .await?;
    }

    Ok(Json(json!({ "value": open })).into_response())
}

/// The publishing switch controls incoming proposals. Existing routes keep their visibility.
#[laravel::input]
#[validate(authenticated)]
pub struct RouteSetting {
    #[validate(required.message("api.error.required"))]
    contributed_routes_open: bool,
}

/// Opens or closes submissions and records only a change of state.
pub async fn routes(
    Authenticated(admin): Authenticated<User>,
    Valid(form): Valid<RouteSetting>,
) -> laravel::Result<Response> {
    let open = form.contributed_routes_open;
    if feature::active(features::contributed_routes_open).await? != open {
        db::transaction(async |_| {
            let action = if open {
                feature::activate(features::contributed_routes_open).await?;
                Action::OpenContributions
            } else {
                feature::deactivate(features::contributed_routes_open).await?;
                Action::CloseContributions
            };
            AdminAction::record(admin.id, action, None, &[]).await
        })
        .await?;
    }
    Ok(Json(json!({ "value": open })).into_response())
}
