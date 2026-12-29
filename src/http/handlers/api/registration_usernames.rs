//! Suggest an unclaimed handle during signup, behind the same proof and attempt limit as account creation.

use laravel::db;
use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::json;

/// The client removes spaces and punctuation locally. This request never needs the display name or email.
#[laravel::input]
#[validate(anyone)]
pub struct Candidate {
    #[validate(
        bail,
        required.message("account.error.username_required"),
        regex(r"\A[a-z0-9]{3,24}\z").message("account.error.username_format"),
        invalid = "account.error.username_format"
    )]
    username: String,
}

/// Check the original and a bounded set of alternatives in one indexed query. No name is reserved here.
pub async fn store(Valid(form): Valid<Candidate>) -> laravel::Result<Response> {
    let mut choices = Vec::with_capacity(9);
    choices.push(form.username.clone());
    // Leave space for four digits even on a full-length name. Validation above makes byte slicing safe.
    let stem = &form.username[..form.username.len().min(20)];
    for _ in 0..8 {
        choices.push(format!("{stem}{:04}", rand::random_range(0..10_000)));
    }
    let taken = db::query!("SELECT username FROM users WHERE username IN ({...choices})")
        .select_as::<String>()
        .await?;
    let Some(username) = choices.iter().find(|value| !taken.contains(value)) else {
        invalid!(username => "account.error.username_taken");
    };
    Ok(Response::new(Json(json!({ "username": username }))))
}
