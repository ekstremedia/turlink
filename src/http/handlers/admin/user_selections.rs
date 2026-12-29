//! The accounts selected in the users table, changed together. There is one such change: deleting them.

use std::collections::BTreeSet;

use laravel::db;
use laravel::http::HeaderMap;
use laravel::inertia::{self, Inertia};
use laravel::prelude::*;
use laravel::validation::invalid;

use super::users;
use crate::models::User;
use crate::support::Locale;

// A page of the table can be selected whole. The rule below takes only a number, so it is held to the constant here.
const _: () = assert!(super::PER_PAGE == 25);

/// The selection and its confirmation: how many accounts it holds, typed.
#[laravel::input]
#[validate(authenticated)]
pub struct DeleteSelection {
    #[validate(
        bail,
        min_items(1).message("api.error.invalid"),
        max_items(25).message("api.error.out_of_range"),
        each(min_value(1).message("api.error.invalid")).invalid("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    ids: Vec<i64>,
    #[validate(required.message("admin.users.count_required"))]
    count: String,
}

/// Deletes the selected accounts for good, once their number has been typed, and goes back to the table as it was.
/// All of them or none: one protected account (`403`) stops the rest. One that is gone already is passed over. Each
/// has its own row in the log, and its devices are told as after any delete (`User::erase`).
pub async fn destroy(
    locale: Locale,
    headers: HeaderMap,
    inertia: Inertia,
    Authenticated(admin): Authenticated<User>,
    Valid(form): Valid<DeleteSelection>,
) -> laravel::Result<Redirect> {
    // Each once, and in one order whoever asks: the rows are locked as they are reached.
    let ids: BTreeSet<i64> = form.ids.into_iter().collect();
    if form.count != ids.len().to_string() {
        invalid!(count => "admin.users.count_mismatch");
    }

    db::transaction(async |_| {
        User::lock_before_erase().await?;
        User::lock_all_before_erase(&ids.iter().copied().collect::<Vec<_>>()).await?;
        for id in &ids {
            if let Some(user) = users::editable_if_there(&admin, *id).await? {
                users::erase(&admin, user).await?;
            }
        }
        Ok(())
    })
    .await?;

    // Back must not show a deleted account's page again from the browser's history.
    inertia.clear_history();
    inertia::flash("notice", "admin.notice.deleted_selected")?;

    Ok(users::back_to_table_or(locale, &headers, "/admin/users"))
}
