//! The made-up accounts most tests of signing in and of `/admin` start from, and an app whose sessions can be counted.

// Each test binary uses its own part of this module.
#![allow(dead_code)]

use app::models::User;
use laravel::model::{create, update};
use laravel::testing::prelude::*;

/// What everyone here signs in with.
pub const PASSWORD: &str = "correct-horse";

/// `mari` is `mari Eksempel`, with the address `mari@example.com`.
pub async fn account(handle: &str) -> laravel::Result<User> {
    named(&format!("{handle} Eksempel"), handle).await
}

/// The same, and an administrator.
pub async fn administrator(handle: &str) -> laravel::Result<User> {
    let mut user = account(handle).await?;
    update!(user { is_admin: true }).await?;

    Ok(user)
}

/// Mari, whose name is written as a person writes one.
pub async fn mari() -> laravel::Result<User> {
    named("Mari Eksempel", "mari").await
}

/// Kari, for what two people are needed for.
pub async fn kari() -> laravel::Result<User> {
    named("Kari Eksempel", "kari").await
}

async fn named(name: &str, handle: &str) -> laravel::Result<User> {
    create!(User::factory() {
        name: name,
        username: handle,
        email: format!("{handle}@example.com"),
        password: PASSWORD,
    })
    .await
}

/// The site's own session driver: the sessions are rows, so what signs a browser out is the removal of one, and a
/// deleted account's can be found (`models::DeletedCredential`).
pub fn app_with_database_sessions() -> Application {
    app::testing::configure()
        .with_envs([("SESSION_DRIVER", "database")])
        .create()
}
