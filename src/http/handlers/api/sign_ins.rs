//! Where the account is signed in, for the app: the list, ending one sign-in and ending every other one
//! (`docs/app-api.md`, "Where the account is signed in"). The site's own are `handlers::sign_ins`.

use laravel::prelude::*;
use serde_json::json;

use crate::http::handlers::api::no_content;
use crate::models::{SignIn, User};

/// Everywhere the account is signed in, the asking app's own row marked and first.
pub async fn index(
    Authenticated(user): Authenticated<User>,
    request: Request,
) -> laravel::Result<Json<serde_json::Value>> {
    let sign_ins = SignIn::of_app(user.id, request.bearer_token()).await?;

    Ok(Json(json!({ "sign_ins": sign_ins })))
}

/// Ends one sign-in, the asking app's own included (that is a log-out). Another account's, or one that has
/// ended, is a 404.
pub async fn destroy(
    Params(id): Params<String>,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Response> {
    if !SignIn::end(user.id, &id).await? {
        laravel::abort!(404);
    }

    Ok(no_content())
}

/// Ends every sign-in but the asking app's: the other apps and every browser. A token ended while this request
/// was on its way ends nothing and is answered like any other that no longer works.
pub async fn destroy_others(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Response> {
    let Some(token) = request.bearer_token() else {
        laravel::abort!(401);
    };
    if !SignIn::end_others_of_app(&user, token).await? {
        laravel::abort!(401);
    }

    Ok(no_content())
}
