//! A new password for an account, made by an administrator for a person who has lost theirs or whose account
//! someone else may be in. It is answered once, and the person is signed out everywhere: sessions,
//! browsers and app tokens (`User::end_sign_ins`). Passkeys stay.

use laravel::db;
use laravel::hash;
use laravel::model::update;
use laravel::prelude::*;
use serde_json::json;

use super::users;
use crate::models::{Action, AdminAction, User};

/// Sets a new password on the account. JSON: `200 { password }`, or `403` for a protected account.
pub async fn store(Authenticated(admin): Authenticated<User>, Params(id): Params<i64>) -> laravel::Result<Response> {
    let password = User::new_password();
    // Hashed before the row is locked: it is slow on purpose.
    let hashed = hash::make(&password).await?;

    db::transaction(async |_| {
        let mut user = users::editable(&admin, id).await?;
        update!(user { password: hashed }).await?;
        User::end_sign_ins(user.id).await?;
        AdminAction::record(admin.id, Action::SetPassword, Some(user.id), &[]).await
    })
    .await?;

    Ok(Json(json!({ "password": password })).into_response())
}
