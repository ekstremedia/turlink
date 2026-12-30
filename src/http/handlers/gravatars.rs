//! Only the owner can initiate a lookup. Public avatar requests serve a local copy or return 404.

use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::inertia;
use laravel::prelude::*;
use laravel::str::Uuid;

use crate::http::handlers::profile;
use crate::models::User;
use crate::support::Locale;
use crate::support::gravatar::{self, Failure};
use crate::support::locale::text_key;

/// The profile gets the active address or an offer to delete an older copy, never its bytes.
pub(super) async fn current(owner: u64) -> laravel::Result<(Option<Uuid>, bool)> {
    let picture = db::query!(
        "SELECT CASE WHEN opted_in_at IS NOT NULL THEN image_id END, opted_in_at IS NULL
           FROM user_gravatars WHERE user_id = {owner} AND png IS NOT NULL"
    )
    .select_one_as::<(Option<Uuid>, bool)>()
    .await?;
    Ok(picture.unwrap_or_default())
}

/// GET /avatars/{uuid} has no session or provider calls. Every unavailable address gives an empty 404.
pub async fn show(Params(id): Params<String>) -> laravel::Result<Response> {
    let image = match Uuid::parse_str(&id) {
        Ok(id) => {
            db::query!(
                "SELECT g.png FROM user_gravatars g JOIN users u ON u.id = g.user_id
              WHERE g.image_id = {id} AND g.opted_in_at IS NOT NULL AND g.png IS NOT NULL
                AND u.email_verified_at IS NOT NULL AND u.banned_at IS NULL"
            )
            .scalar::<Vec<u8>>()
            .await?
        }
        Err(_) => None,
    };
    let response = match image {
        Some(png) => Response::new(png).with_header("content-type", "image/png"),
        None => Response::new(()).with_status(StatusCode::NOT_FOUND),
    };
    Ok(response.with_header("x-content-type-options", "nosniff"))
}

/// Import or refresh a verified account's photo. A failed request never publishes an older copy.
pub async fn store(locale: Locale, Authenticated(user): Authenticated<User>) -> laravel::Result<Redirect> {
    let Some(import) = reserve(&user).await? else {
        inertia::flash("notice", "account.gravatar.verify")?;
        return Ok(Redirect::to(locale.path(profile::PATH)));
    };
    let owner = user.id;
    let notice = match gravatar::photo(&user.email).await {
        Ok(png) if save(owner, import, &png).await? => text_key("account.gravatar.saved"),
        result => {
            // Do not keep a placeholder after a failed first import or disturb a subsequent request.
            db::query!("DELETE FROM user_gravatars WHERE user_id = {owner} AND import_id = {import} AND png IS NULL")
                .statement()
                .await?;
            match result {
                Err(Failure::Missing) => text_key("account.gravatar.missing"),
                _ => text_key("account.gravatar.unavailable"),
            }
        }
    };
    inertia::flash("notice", notice)?;
    Ok(Redirect::to(locale.path(profile::PATH)))
}

/// Lock and recheck the current email before sending its hash, even if the signed-in profile is stale.
async fn reserve(user: &User) -> laravel::Result<Option<Uuid>> {
    let (owner, email) = (user.id, &user.email);
    db::query!(
        "INSERT INTO user_gravatars (user_id)
         SELECT id FROM users WHERE id = {owner} AND email = {email} AND email_verified_at IS NOT NULL
            AND banned_at IS NULL FOR UPDATE
         ON CONFLICT (user_id) DO UPDATE SET import_id = EXCLUDED.import_id RETURNING import_id"
    )
    .scalar::<Uuid>()
    .await
}

/// A new address invalidates previous links. Removal or loss of verification cancels a late reply.
async fn save(owner: u64, import: Uuid, png: &[u8]) -> laravel::Result<bool> {
    let written = db::query!(
        "UPDATE user_gravatars SET image_id = DEFAULT, png = {png}, opted_in_at = now()
          WHERE user_id = {owner} AND import_id = {import}
            AND EXISTS (SELECT 1 FROM users WHERE id = {owner} AND email_verified_at IS NOT NULL AND banned_at IS NULL)"
    )
    .update()
    .await?;
    Ok(written == 1)
}

/// Withdraw the photo without contacting Gravatar. Its old public address stops working immediately.
pub async fn destroy(locale: Locale, Authenticated(user): Authenticated<User>) -> laravel::Result<Redirect> {
    let owner = user.id;
    db::query!("DELETE FROM user_gravatars WHERE user_id = {owner}")
        .statement()
        .await?;
    inertia::flash("notice", "account.gravatar.removed")?;
    Ok(Redirect::to(locale.path(profile::PATH)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use laravel::model::create;
    use laravel::testing::prelude::*;

    /// Pause both first imports before the network reply, then remove the quicker one's photo.
    #[laravel::test(app = crate::testing::create)]
    async fn a_late_gravatar_import_cannot_undo_removal(app: Application) -> laravel::Result<()> {
        let user = create!(User::factory() { username: "mari" }).await?;
        let delayed = reserve(&user).await?.unwrap();
        let quick = reserve(&user).await?.unwrap();
        assert_ne!(delayed, quick);
        assert_eq!(current(user.id).await?, (None, false));
        assert!(save(user.id, quick, b"quick").await?);
        assert!(current(user.id).await?.0.is_some());
        app.delete("/profile/gravatar")
            .acting_as(&user)
            .await
            .assert_redirect_to("/profil");
        assert!(!save(user.id, delayed, b"late").await?);
        assert_eq!(current(user.id).await?, (None, false));
        Ok(())
    }
}
