//! A recent sign-in: whether the person has just proved who they are, which adding a passkey asks for. A device
//! stays signed in for up to 400 days and a passkey is a way in that lasts, so a stolen session must not be enough to
//! make one.
//!
//! [`record`] is called only where a password or a passkey has just been checked: the login, the registration, a
//! password reset or change, the door of `/admin` and the confirmation the profile asks for
//! (`handlers::confirmations`, `handlers::passkey_confirmations`). Never where the browser's cookie brings a browser
//! back. It is **not** the door's own confirmation (`admin::confirm`): a sign-in recorded here opens nothing in
//! `/admin`. The app has no session, so its token's age says the same (`handlers::api::passkeys`).

use laravel::auth::Auth;
use laravel::http::{Next, Request, Response, StatusCode, middleware};
use laravel::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::models::User;
use crate::support::locale::text_key;

/// How long a sign-in counts as recent, in seconds.
const RECENT: i64 = 10 * 60;

/// The session key of the last sign-in.
const KEY: &str = "recent_sign_in";

/// Who proved it and when.
#[derive(Serialize, Deserialize)]
struct SignedIn {
    user_id: u64,
    at: i64,
}

/// Whether a sign-in made at `at` (seconds since the epoch) is still recent.
pub fn is_recent(at: i64) -> bool {
    laravel::now().timestamp().as_second() - at < RECENT
}

/// Writes down that `user_id` has just given a password or a passkey in this session.
pub fn record(session: &Session, user_id: u64) {
    session.put(
        KEY,
        SignedIn {
            user_id,
            at: laravel::now().timestamp().as_second(),
        },
    );
}

/// The guard of a step that needs a recent sign-in: without one of **this** account nothing is done, and the script
/// that asked gets `423` with a text key, as at the door of `/admin`. It runs behind `account_only`.
#[middleware]
pub async fn recently_signed_in(
    auth: Auth<User>,
    session: Session,
    request: Request,
    next: Next,
) -> laravel::Result<Response> {
    let Some(user) = auth.user().await? else {
        laravel::abort!(401);
    };
    let recent = session
        .get::<SignedIn>(KEY)
        .is_some_and(|signed_in| signed_in.user_id == user.id && is_recent(signed_in.at));
    if !recent {
        let body = json!({ "message": text_key("account.error.confirm_again") });
        return Ok((StatusCode::LOCKED, Json(body)).into_response());
    }

    Ok(next.run(request).await)
}
