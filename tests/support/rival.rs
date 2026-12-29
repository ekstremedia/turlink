//! A second request that wins the race for a unique value, between a form's own check and its write.
//!
//! A trigger puts the rival's row in just before the write: every `unique` rule has passed by then, and the
//! unique index refuses the write as it does when two requests race. It needs no timing and no second
//! connection, and it goes with the test's transaction.

use laravel::db;

/// From now on, another account takes the username of any account that is saved with one.
pub async fn takes_the_username() -> laravel::Result<()> {
    db::query!(
        "CREATE FUNCTION rival_username() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         IF pg_trigger_depth() = 1 THEN \
         INSERT INTO users (name, username, email, password, created_at, updated_at) \
         VALUES ('A rival', NEW.username, 'rival@example.com', 'x', now(), now()); \
         END IF; RETURN NEW; END $$"
    )
    .statement()
    .await?;
    db::query!(
        "CREATE TRIGGER rival BEFORE INSERT OR UPDATE OF username ON users \
         FOR EACH ROW EXECUTE FUNCTION rival_username()"
    )
    .statement()
    .await?;

    Ok(())
}

/// From now on, another account takes the email address of any account that is saved with one.
pub async fn takes_the_email() -> laravel::Result<()> {
    db::query!(
        "CREATE FUNCTION rival_email() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         IF pg_trigger_depth() = 1 THEN \
         INSERT INTO users (name, username, email, password, created_at, updated_at) \
         VALUES ('A rival', 'a_rival', NEW.email, 'x', now(), now()); \
         END IF; RETURN NEW; END $$"
    )
    .statement()
    .await?;
    db::query!(
        "CREATE TRIGGER rival BEFORE INSERT OR UPDATE OF email ON users \
         FOR EACH ROW EXECUTE FUNCTION rival_email()"
    )
    .statement()
    .await?;

    Ok(())
}

/// From now on, another request keeps a passkey's credential id just before the passkey is kept.
pub async fn takes_the_credential() -> laravel::Result<()> {
    db::query!(
        "CREATE FUNCTION rival_credential() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         IF pg_trigger_depth() = 1 THEN \
         INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, created_at, updated_at) \
         VALUES (NEW.user_id, NEW.user_handle, NEW.credential_id, NEW.credential, 'A rival', now(), now()); \
         END IF; RETURN NEW; END $$"
    )
    .statement()
    .await?;
    db::query!("CREATE TRIGGER rival BEFORE INSERT ON passkeys FOR EACH ROW EXECUTE FUNCTION rival_credential()")
        .statement()
        .await?;

    Ok(())
}

/// From now on, a browser's sign-in is ended the moment a request of its has read it: the trigger removes the row
/// as its last use is written, which is after the read that let the request in. The request is on its way. A test
/// moves the clock a minute first, so that the use is written.
pub async fn ends_the_browser() -> laravel::Result<()> {
    db::query!(
        "CREATE FUNCTION rival_end() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         DELETE FROM browser_sign_ins WHERE id = NEW.id; RETURN NULL; END $$"
    )
    .statement()
    .await?;
    db::query!("CREATE TRIGGER rival AFTER UPDATE ON browser_sign_ins FOR EACH ROW EXECUTE FUNCTION rival_end()")
        .statement()
        .await?;

    Ok(())
}

/// The same for an app's sign-in: the token is ended the moment a request of its has been let in, as its last use
/// is written. A test clears `last_used_at` first, so that the use is written.
pub async fn ends_the_app_sign_in() -> laravel::Result<()> {
    db::query!(
        "CREATE FUNCTION rival_revoke() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         DELETE FROM api_tokens WHERE id = NEW.id; RETURN NULL; END $$"
    )
    .statement()
    .await?;
    db::query!(
        "CREATE TRIGGER rival AFTER UPDATE OF last_used_at ON api_tokens FOR EACH ROW EXECUTE FUNCTION rival_revoke()"
    )
    .statement()
    .await?;

    Ok(())
}

/// The rival stops racing for the accounts, so that the next one can be named.
pub async fn leaves_the_accounts() -> laravel::Result<()> {
    db::query!("DROP TRIGGER rival ON users").statement().await?;

    Ok(())
}
