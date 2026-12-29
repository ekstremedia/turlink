//! `POST friends/{id}/accept` (`docs/app-api.md`, "Friends and blocks"): the asked side accepts a request. A
//! sub-resource of a friendship, as `trip_views` is of a trip.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::ValidRequest;
use serde_json::json;

use crate::http::handlers::api::friends::{ExactUsername, accepted_response, friendship_id};
use crate::http::handlers::api::private_json;
use crate::models::{Friendship, FriendshipChange, User};

/// `POST friends/{id}/accept`: only a request made **to** this account. Sent again after a lost answer it is the same
/// friendship; anything else, a request that was withdrawn too, is a `404`.
pub async fn store(Authenticated(user): Authenticated<User>, Params(id): Params<String>) -> laravel::Result<Response> {
    let friendship = Friendship::accept(user.id, friendship_id(&id)?).await?.or_abort(404)?;

    Ok(private_json(
        StatusCode::OK,
        json!({ "friendship": friendship.json(user.id) }),
    ))
}

/// `POST friends/{id}/conditional/accept`: require the exact peer and its pending incoming request.
pub async fn store_conditional(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    input: ValidRequest<ExactUsername>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let (friendship, offer) = Friendship::change_with_receipt(
        user.id,
        friendship_id(&id)?,
        &form.username,
        FriendshipChange::Accept,
        request.path().starts_with("/account/"),
    )
    .await?;
    Ok(accepted_response(
        StatusCode::OK,
        &user,
        &friendship.or_abort(412)?,
        offer,
    ))
}
