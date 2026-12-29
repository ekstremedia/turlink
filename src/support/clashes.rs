//! The unique values two requests can race for. A form checks that a username or an address is free and writes
//! afterwards, with nothing held in between: two requests can both pass, and the unique index refuses the
//! second write. That is the form's own refusal, not a server error.

use laravel::db::{self, DatabaseError};
use laravel::validation::invalid;

/// Runs `write`, and answers a clash on one of the unique indexes of an account or a passkey with the
/// refusal the form's check would have given: a `422` on the field, or a redirect back to the form.
///
/// The write has a transaction of its own, which inside an outer one is a savepoint: Postgres aborts a
/// transaction on a clash, and only rolling back to here leaves the outer one usable.
pub async fn refuse_clash<T>(write: impl AsyncFnOnce() -> laravel::Result<T>) -> laravel::Result<T> {
    let error = match db::transaction(async |_| write().await).await {
        Ok(written) => return Ok(written),
        Err(error) => error,
    };

    match violated_index(&error) {
        Some("users_username_unique") => invalid!("username" => "account.error.username_taken"),
        Some("users_email_unique") => invalid!("email" => "account.error.email_taken"),
        Some("passkeys_credential_id_unique") => invalid!("credential" => "account.error.passkey"),
        _ => Err(error),
    }
}

/// The unique index `error` is a clash on, if it is one.
fn violated_index(error: &laravel::Error) -> Option<&str> {
    if !db::is_unique_violation(error) {
        return None;
    }

    error
        .downcast_ref::<DatabaseError>()?
        .as_server_error()?
        .constraint
        .as_deref()
}

#[cfg(test)]
mod tests {
    use laravel::model::create;

    use super::*;
    use crate::models::User;

    /// The app's registration writes inside a transaction of its own. The savepoint is what keeps that one
    /// usable; outside a transaction (the forms' case) a failed statement aborts nothing.
    #[laravel::test(app = crate::testing::create)]
    async fn an_outer_transaction_goes_on_after_a_clash() -> laravel::Result<()> {
        db::transaction(async |_| {
            create!(User::factory() { username: "mari" }).await?;

            let clash = refuse_clash(async || create!(User::factory() { username: "mari" }).await).await;

            assert!(clash.is_err(), "the second `mari` is refused");
            assert_eq!(User::query().count().await?, 1);
            Ok(())
        })
        .await
    }
}
