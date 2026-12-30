//! Closing an account and opening it again. A banned person is out on the web and in the apps from their next
//! request and cannot sign in until unbanned; nothing they recorded is lost, and friends see no sign of it
//! (`User::ban` says what ends). Their devices get the plain `401`, never `api.error.account_deleted`, so
//! walks not sent yet stay on the phone.
//!
//! Both are safe to repeat: two administrators pressing at once make one change and one row of the log, and
//! the first ban's note stands.

use laravel::db;
use laravel::http::HeaderMap;
use laravel::inertia;
use laravel::prelude::*;

use super::users;
use crate::models::{Action, AdminAction, User};
use crate::support::Locale;

/// The dialog's note, for administrators only. It is not required.
#[laravel::input]
#[validate(authenticated)]
pub struct Ban {
    #[validate(
        max_length(500).message("admin.user.ban_note_long"),
        // Lines are fine; a NUL cannot be stored in a text column.
        regex(r"\A(?:[^\p{Cc}]|[\r\n\t])*\z").message("admin.user.ban_note_chars")
    )]
    note: Option<String>,
}

/// Bans the account and goes back to the page it was asked for on: the account's or the table. `403` for a protected
/// account.
pub async fn store(
    locale: Locale,
    headers: HeaderMap,
    Authenticated(admin): Authenticated<User>,
    Params(id): Params<i64>,
    Valid(form): Valid<Ban>,
) -> laravel::Result<Redirect> {
    let note = form.note.filter(|note| !note.is_empty());

    let banned = db::transaction(async |_| {
        let mut user = users::editable(&admin, id).await?;
        if user.is_banned() {
            return Ok(false);
        }
        user.ban(note).await?;
        AdminAction::record(admin.id, Action::Ban, Some(user.id), &[]).await?;
        Ok(true)
    })
    .await?;
    if banned {
        inertia::flash("notice", "admin.notice.banned")?;
    } else {
        inertia::flash("notice", "admin.notice.already_banned")?;
    }

    Ok(users::back_to_table_or(
        locale,
        &headers,
        &format!("{}/{id}", users::PATH),
    ))
}

/// Lifts the ban and goes back as [`store`] does. Public links work again; the person signs in again.
pub async fn destroy(
    locale: Locale,
    headers: HeaderMap,
    Authenticated(admin): Authenticated<User>,
    Params(id): Params<i64>,
) -> laravel::Result<Redirect> {
    db::transaction(async |_| {
        let mut user = users::editable(&admin, id).await?;
        if !user.is_banned() {
            return Ok(());
        }
        user.unban().await?;
        AdminAction::record(admin.id, Action::Unban, Some(user.id), &[]).await
    })
    .await?;
    inertia::flash("notice", "admin.notice.unbanned")?;

    Ok(users::back_to_table_or(
        locale,
        &headers,
        &format!("{}/{id}", users::PATH),
    ))
}
