//! The guard for public signup and its optional username suggestion.

use laravel::http::{Next, Request, Response, middleware};
use laravel::validation::invalid;

use crate::features;
use crate::http::handlers::admin::mark::MARK;
use crate::support::{dev_site, registration_proof};

/// Who the form says is signing up.
#[laravel::input]
struct SignUp {
    username: Option<String>,
    email: Option<String>,
}

/// Parse the proof separately so an unverified request never reaches the account fields.
#[laravel::input]
struct SubmittedProof {
    altcha: String,
}

/// Refuses to create an account while registration is closed: the site's form goes back to its page, which says
/// so, and an app gets a `422` with the key. It runs before the form's rules, which look names and addresses
/// up and would tell which of them have an account. A developer can still set up Mark, the simulated walker,
/// on a local site while registration is closed.
#[middleware]
pub async fn while_registration_is_open(mut request: Request, next: Next) -> laravel::Result<Response> {
    if !features::can_register().await? {
        if !sets_up_mark(&mut request).await? {
            invalid!(email => "account.error.registration_closed");
        }
    } else if registration_proof::required() {
        // Check before validation looks up a name or address, and before any registration transaction starts.
        request.load_input().await?;
        let Ok(proof) = request.parse::<SubmittedProof>() else {
            invalid!(altcha => "account.error.altcha");
        };
        if !registration_proof::consume(&proof.altcha).await? {
            invalid!(altcha => "account.error.altcha");
        }
    }

    Ok(next.run(request).await)
}

/// Whether this is Mark's sign-up on a developer's own site (`support::dev_site`): his username with an address
/// of the shape his tools derive, through the form they use (`bin/agent/session.mjs`), so that "Set up Mark" also
/// works while registration is closed. It tells nothing about who asks: anyone who can reach a developer's
/// loopback site, also through a tunnel to a development copy on a server, passes the closed switch this way.
async fn sets_up_mark(request: &mut Request) -> laravel::Result<bool> {
    if request.path() != "/register" || !dev_site::serves(request.header("host")) {
        return Ok(false);
    }
    request.load_input().await?;
    let form: SignUp = request.parse()?;

    Ok(form.username.as_deref() == Some(MARK) && form.email.as_deref().is_some_and(is_marks_address))
}

/// `mark_`, 32 hexadecimal digits, `@example.com`. His tools derive the digits from the checkout's private seed,
/// which the server does not have: only the shape is checked.
fn is_marks_address(email: &str) -> bool {
    email
        .strip_prefix("mark_")
        .and_then(|rest| rest.strip_suffix("@example.com"))
        .is_some_and(|digits| digits.len() == 32 && digits.bytes().all(|byte| byte.is_ascii_hexdigit()))
}
