//! Signing an account out everywhere: its sessions, browsers and app tokens end, and nothing else
//! changes. The devices get the plain `401`, so they keep what they hold and ask for a sign-in.

use laravel::db;
use laravel::http::HeaderMap;
use laravel::inertia;
use laravel::prelude::*;

use super::users;
use crate::models::{Action, AdminAction, User};
use crate::support::Locale;

/// Ends every sign-in of the account and goes back to the page it was asked for on: the account's or the table.
pub async fn destroy(
    locale: Locale,
    headers: HeaderMap,
    Authenticated(admin): Authenticated<User>,
    Params(id): Params<i64>,
) -> laravel::Result<Redirect> {
    db::transaction(async |_| {
        let user = users::editable(&admin, id).await?;
        User::end_sign_ins(user.id).await?;
        AdminAction::record(admin.id, Action::SignOut, Some(user.id), &[]).await
    })
    .await?;
    inertia::flash("notice", "admin.notice.signed_out")?;

    Ok(users::back_to_table_or(
        locale,
        &headers,
        &format!("{}/{id}", users::PATH),
    ))
}
