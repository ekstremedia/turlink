//! Blocks (`docs/app-api.md`, "Blocks"): who the account will not be asked by, and whose shares have ended.
//! Asking for one is the same lookup as asking for a friend and is counted in the same bucket
//! (`friend-lookup`, `routes::trips`).

use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::{Sometimes, invalid};
use serde_json::json;

use crate::http::handlers::api::friends::{ExactUsername, Username, friendship_id};
use crate::http::handlers::api::{no_content, private_json};
use crate::models::{Block, BlockExpectation, User};
use crate::rules::UsernameFormat;

/// The exact friendship observed before the caller chose to block a peer.
#[laravel::input]
pub struct ExpectedBlockPair {
    #[validate(
        required.message("api.error.required"),
        min_value(1).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    id: i64,
    #[validate(
        required.message("api.error.required"),
        one_of(["pending", "accepted"]).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    state: String,
    #[validate(
        required.message("api.error.required"),
        one_of(["incoming", "outgoing"]).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    direction: String,
}

/// Block the named peer only if the observed pair is unchanged.
#[laravel::input]
#[validate(authenticated)]
pub struct ConditionalBlock {
    #[validate(
        required.message("api.error.required"),
        UsernameFormat.message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    username: String,
    #[validate(invalid = "api.error.invalid")]
    expected: Sometimes<Option<ExpectedBlockPair>>,
}

/// `GET blocks`: whom the account has blocked. (Nobody can read who blocked them.)
pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    let blocks: Vec<_> = Block::of(user.id).await?.iter().map(Block::json).collect();

    Ok(private_json(StatusCode::OK, json!({ "blocks": blocks })))
}

/// `POST blocks`: block by exact username. `201` for a new block, `200` with the same one for a repeat; a name
/// that does not exist and one's own are the one refusal of the friend routes.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<Username>,
) -> laravel::Result<Response> {
    block_response(Block::make(user.id, &form.username).await?)
}

/// `POST blocks/conditional`: the pair is absent or exactly matches the caller's observation.
pub async fn store_conditional(
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<ConditionalBlock>,
) -> laravel::Result<Response> {
    let Some(expected) = form.expected.present() else {
        invalid!("expected" => "api.error.required");
    };
    let expected = expected
        .as_ref()
        .map_or(BlockExpectation::Absent, |pair| BlockExpectation::Present {
            id: pair.id,
            state: &pair.state,
            direction: &pair.direction,
        });
    block_response(Block::make_matching(user.id, &form.username, Some(expected)).await?)
}

fn block_response(block: Option<(Block, bool)>) -> laravel::Result<Response> {
    let Some((block, created)) = block else {
        invalid!("username" => "api.error.friend_unavailable");
    };
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };

    Ok(private_json(status, json!({ "block": block.json() })))
}

/// `DELETE blocks/{id}`: unblock. Nothing the block ended comes back.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
) -> laravel::Result<Response> {
    let id = id.parse::<i64>().ok().filter(|id| *id > 0).or_abort(404)?;
    laravel::abort_if(!Block::remove(user.id, id).await?, 404)?;

    Ok(no_content())
}

/// `DELETE blocks/{id}/conditional`: unblock only the exact block the viewer observed.
pub async fn destroy_conditional(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    Valid(form): Valid<ExactUsername>,
) -> laravel::Result<Response> {
    laravel::abort_if(
        !Block::remove_matching(user.id, friendship_id(&id)?, &form.username).await?,
        412,
    )?;
    Ok(no_content())
}
