//! The private channel on which a signed-in browser is told to read again (`routes::channels`).

use crate::models::ApiToken;

/// What names the channel of one session of `owner`: `updates.{scope}`. It is a hash, so that the name is neither a
/// session credential nor a stable identifier for a person.
pub(crate) fn scope(owner: i64, session_id: &str) -> String {
    ApiToken::hash(&format!("private-updates:{owner}:{session_id}"))
}
