//! Friends (`docs/app-api.md`, "Friends and blocks"): list, ask by exact username, and the one verb that
//! declines, cancels or removes (accepting is `friend_acceptances`). Being friends shows nothing; each trip is shared on purpose.
//!
//! **The username lookup is the only thing here an account could use to list the others**, so asking is limited
//! to twenty an hour **counted whatever the answer** (the throttle sits on the route, before this runs, and is
//! shared with `POST blocks`, `routes::trips`), and every reason a name cannot be asked answers the one refusal
//! `api.error.friend_unavailable`, byte for byte, so that it says nothing of who has blocked whom.

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::validation::{Sometimes, ValidRequest, invalid};
use serde_json::{Value, json};

use crate::http::handlers::api::{no_content, private_json};
use crate::models::{Asked, Friendship, FriendshipChange, RequestExpectation, User, live_walk::LiveOffer};
use crate::rules::UsernameFormat;

/// A username to look up: lower-cased, 3 to 24 of `a-z`, `0-9` and `_`, as every username is. The keys are the
/// site's own (`account.error.*`).
#[laravel::input]
#[validate(authenticated)]
pub struct Username {
    #[transform(lowercase)]
    #[validate(
        bail,
        required.message("account.error.username_required"),
        UsernameFormat
    )]
    pub username: String,
}

/// Ask by exact username, optionally from a public byline, or cross a specific incoming request.
#[laravel::input]
#[validate(authenticated)]
pub struct ConditionalRequest {
    #[validate(
        required.message("api.error.required"),
        UsernameFormat.message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    username: String,
    #[validate(
        required.message("api.error.required"),
        min_value(1).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    incoming_id: Sometimes<i64>,
    // A missing byline is a normal request. A blank or malformed one must never fall back to asking by name.
    byline: Sometimes<Option<Value>>,
}

/// The exact username already attached to a known friendship or block.
#[laravel::input]
#[validate(authenticated)]
pub struct ExactUsername {
    /// The observed peer name that must still belong to the other account.
    #[validate(
        required.message("api.error.required"),
        UsernameFormat.message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    pub username: String,
}

/// The action a viewer selected for this exact friendship.
#[laravel::input]
#[validate(authenticated)]
pub struct ConditionalEnd {
    #[validate(
        required.message("api.error.required"),
        UsernameFormat.message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    username: String,
    #[validate(
        required.message("api.error.required"),
        one_of(["decline", "cancel", "remove"]).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    action: String,
}

/// The friendship number of a path: a whole number, else the route is a `404` as a path that is not a route.
pub(super) fn friendship_id(text: &str) -> laravel::Result<i64> {
    text.parse::<i64>().ok().filter(|id| *id > 0).or_abort(404)
}

/// `GET friends`: every friendship of the account, pending and accepted, newest first.
pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    let friendships: Vec<_> = Friendship::of(user.id)
        .await?
        .iter()
        .map(|friendship| friendship.json(user.id))
        .collect();

    Ok(private_json(StatusCode::OK, json!({ "friendships": friendships })))
}

/// `POST friends`: ask someone, by exact username. `201` for a new request (or one that accepted the request the
/// other account had made), `200` with what exists for a friend or a request already there.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    input: ValidRequest<Username>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    ask_response(
        &user,
        Friendship::ask_with_receipt(&user, &form.username, None, request.path().starts_with("/account/")).await?,
    )
}

/// `POST friends/conditional`: send only when absent, or cross only the stated incoming request.
pub async fn store_conditional(
    Authenticated(user): Authenticated<User>,
    input: ValidRequest<ConditionalRequest>,
) -> laravel::Result<Response> {
    let (form, request) = input.into_parts();
    let expected = match (form.incoming_id.present(), form.byline.present()) {
        (None, None) => RequestExpectation::Absent,
        (Some(id), None) => RequestExpectation::Incoming(*id),
        (None, Some(Some(Value::String(id)))) if let Ok(route) = Uuid::parse_str(id) => {
            RequestExpectation::Byline(route)
        }
        _ => return ask_response(&user, (Asked::Unavailable, None)),
    };
    ask_response(
        &user,
        Friendship::ask_with_receipt(
            &user,
            &form.username,
            Some(expected),
            request.path().starts_with("/account/"),
        )
        .await?,
    )
}

/// Only an acceptance with one active web offer needs the additional identity.
pub(super) fn accepted_response(
    status: StatusCode,
    user: &User,
    friendship: &Friendship,
    offer: Option<LiveOffer>,
) -> Response {
    let mut body = json!({ "friendship": friendship.json(user.id) });
    if let Some(offer) = offer {
        body["live_offer"] = json!(offer);
    }
    private_json(status, body)
}

fn ask_response(user: &User, (asked, offer): (Asked, Option<LiveOffer>)) -> laravel::Result<Response> {
    match asked {
        Asked::Made(friendship) => Ok(accepted_response(StatusCode::CREATED, user, &friendship, offer)),
        Asked::Existing(friendship) => Ok(private_json(
            StatusCode::OK,
            json!({ "friendship": friendship.json(user.id) }),
        )),
        Asked::Unavailable => {
            invalid!("username" => "api.error.friend_unavailable");
        }
    }
}

/// `DELETE friends/{id}/conditional`: end the relationship only if the requested action still matches it.
pub async fn destroy_conditional(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    Valid(form): Valid<ConditionalEnd>,
) -> laravel::Result<Response> {
    let action = match form.action.as_str() {
        "decline" => FriendshipChange::Decline,
        "cancel" => FriendshipChange::Cancel,
        "remove" => FriendshipChange::Remove,
        _ => unreachable!("the action is validated"),
    };
    Friendship::change_matching(user.id, friendship_id(&id)?, &form.username, action).await?;
    Ok(no_content())
}

/// `DELETE friends/{id}`: decline, cancel or remove. The other side is not told, and every share between the two
/// ends with the friendship.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
) -> laravel::Result<Response> {
    laravel::abort_if(!Friendship::end(user.id, friendship_id(&id)?).await?, 404)?;

    Ok(no_content())
}
