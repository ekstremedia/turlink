//! The profile asks for a code and returns it from the same signed-in browser. No proof in a URL.

use laravel::inertia;
use laravel::prelude::*;
use laravel::rate_limit::{self, Limit};
use laravel::validation::invalid;
use laravel::{crypt, db, mail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::http::handlers::profile;
use crate::mail::VerifyEmail;
use crate::models::User;
use crate::support::{Locale, hex};

const KEY: &str = "profile_email_verification";
const LIFETIME: i64 = 600;

/// Seal even the short-lived code separately from the database-backed session.
#[derive(Serialize, Deserialize)]
struct Challenge {
    owner: u64,
    email: String,
    revision: String,
    expires: i64,
    code: String,
}

fn challenge(session: &Session, user: &User) -> Option<Challenge> {
    let sealed = session.get::<String>(KEY)?;
    let saved: Challenge = serde_json::from_str(&crypt::decrypt_string(&sealed).ok()?).ok()?;
    (user.email_verified_at.is_none()
        && saved.owner == user.id
        && saved.email == user.email
        && saved.revision == user.updated_at.to_string()
        && saved.expires > laravel::now().timestamp().as_second())
    .then_some(saved)
}

/// Resume a pending confirmation after navigation. Never return the proof as a page prop.
pub(super) fn pending(session: &Session, user: &User) -> bool {
    challenge(session, user).is_some()
}

/// Send only at the owner's request. Limit delivery per address even across account deletions.
pub async fn store(
    locale: Locale,
    session: Session,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Redirect> {
    let back = Redirect::to(locale.path(profile::PATH));
    if user.email_verified_at.is_some() || user.is_banned() {
        return Ok(back);
    }
    let key = format!("verify-email:{}", hex::encode(&Sha256::digest(user.email.as_bytes())));
    if let Err(limited) = rate_limit::attempt(&key, Limit::per_hour(5)).await? {
        return Err(limited.into());
    }
    let code = laravel::str::random(8);
    let proof = Challenge {
        owner: user.id,
        email: user.email.clone(),
        revision: user.updated_at.to_string(),
        expires: laravel::now().timestamp().as_second() + LIFETIME,
        code: code.clone(),
    };
    let sealed = crypt::encrypt_string(&serde_json::to_string(&proof)?)?;
    mail::to(&user).queue(VerifyEmail { locale, code }).await?;
    session.put(KEY, sealed);
    inertia::flash("notice", "account.notice.code_sent")?;
    Ok(back)
}

/// The browser submits the code only. The account and address come from the authenticated session.
#[laravel::input]
#[validate(authenticated)]
pub struct Confirmation {
    code: Option<String>,
}

/// A change of address or a ban between reading the session and writing the row cancels verification.
pub async fn update(
    locale: Locale,
    session: Session,
    Authenticated(user): Authenticated<User>,
    Valid(form): Valid<Confirmation>,
) -> laravel::Result<Redirect> {
    let back = Redirect::to(locale.path(profile::PATH));
    if let Some(proof) = challenge(&session, &user)
        && form.code.as_deref().map(str::trim) == Some(proof.code.as_str())
    {
        session.forget(KEY);
        let (id, email, revision) = (user.id, &user.email, user.updated_at);
        let saved = db::query!(
            "UPDATE users SET email_verified_at = now(), updated_at = now()
             WHERE id = {id} AND email = {email} AND updated_at = {revision}
               AND email_verified_at IS NULL AND banned_at IS NULL"
        )
        .update()
        .await?;
        if saved == 1 {
            inertia::flash("notice", "account.notice.verified")?;
            return Ok(back);
        }
    }
    // On the field, where it stays: a notice is gone again after a few seconds.
    invalid!(code => "account.error.code")
}
