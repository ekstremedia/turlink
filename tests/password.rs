//! Changing one's own password on `/profil/rediger` (`src/http/handlers/password.rs`): this browser stays
//! signed in, every other sign-in of the account ends and the passkeys stay. And a new password from the
//! server's shell (`account:password`, `src/console/accounts.rs`), which ends them all. Every person and
//! password here is made up.

#[path = "support/accounts.rs"]
mod accounts;
#[path = "support/later_read.rs"]
mod later_read;

use accounts::{account, app_with_database_sessions, other_password, test_password};
use app::http::handlers::api::tokens::{self, Proof};
use app::models::{ApiToken, User};
use laravel::db;
use laravel::hash;
use laravel::model::update;
use laravel::prelude::*;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use later_read::change_after_the_first_read;
use serde_json::json;

/// Logs in on the site: the response holds the browser's session and its own cookie.
async fn browser(app: &Application, user: &User) -> TestResponse {
    let response = app
        .post("/login")
        .form([("email", user.email.as_str()), ("password", test_password())])
        .await;
    response.assert_redirect_to("/profil");

    response
}

async fn login_status(app: &Application, email: &str, password: &str) -> u16 {
    app.post("/api/auth/login")
        .json(json!({ "email": email, "password": password }))
        .await
        .status()
        .as_u16()
}

/// The form of `/profil/rediger`.
async fn change(app: &Application, session: &TestResponse, current: &str, new: &str) -> TestResponse {
    app.put("/profile/password")
        .with_cookies_from(session)
        .from("/profil/rediger")
        .form([("current_password", current), ("password", new)])
        .await
}

async fn tokens_of(user: &User) -> laravel::Result<u64> {
    ApiToken::query().filter(ApiToken::user_id.eq(user.id)).count().await
}

#[laravel::test(app = app_with_database_sessions)]
async fn this_browser_stays_signed_in_and_every_other_sign_in_ends(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    let id = mari.id as i64;
    db::query!(
        "INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, created_at, updated_at)
         VALUES ({id}, gen_random_uuid(), decode('01', 'hex'), '{{}}', 'Nøkkel', now(), now())"
    )
    .statement()
    .await?;
    let here = browser(&app, &mari).await;
    let there = browser(&app, &mari).await;
    let karis = browser(&app, &kari).await;
    let token = app
        .post("/api/auth/login")
        .json(json!({ "email": mari.email, "password": test_password() }))
        .await
        .json()["token"]
        .as_str()
        .expect("a token")
        .to_owned();

    let changed = change(&app, &here, test_password(), other_password()).await;

    changed.assert_redirect_to("/profil");
    // The edit page from here on: the profile page would read the made-up passkey.
    app.get("/profil/rediger")
        .with_cookies_from(&changed)
        .await
        .assert_ok()
        .assert_see("account.notice.password_changed");
    // The other browser has a session and its cookie from before: neither counts.
    app.get("/profil/rediger")
        .with_cookies_from(&there)
        .await
        .assert_redirect_to("/logg-inn");
    app.get("/api/me")
        .header("authorization", format!("Bearer {token}").as_str())
        .await
        .assert_status(401)
        .assert_see("api.error.unauthenticated");
    assert_eq!(tokens_of(&mari).await?, 0);
    let passkeys = db::query!("SELECT count(*) FROM passkeys WHERE user_id = {id}")
        .scalar::<i64>()
        .await?;
    assert_eq!(passkeys, Some(1));
    app.get("/profil").with_cookies_from(&karis).await.assert_ok();
    assert_eq!(login_status(&app, &mari.email, test_password()).await, 422);
    assert_eq!(login_status(&app, &mari.email, other_password()).await, 200);

    // This browser's new cookie signs it in again once the session has run out.
    db::query!("DELETE FROM sessions").delete().await?;
    app.get("/profil/rediger").with_cookies_from(&changed).await.assert_ok();

    Ok(())
}

/// An administrator's new password that lands right after the person's own change, before this browser is signed in
/// again. A test has one connection and never commits, so a trigger on the last statement of the change
/// (`User::end_sign_ins` removing the tokens) stands in for the second session.
#[laravel::test(app = app_with_database_sessions)]
async fn a_password_set_by_someone_else_right_after_the_change_leaves_this_browser_signed_out(
    app: Application,
) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let here = browser(&app, &mari).await;
    let theirs = hash::make("set-by-an-administrator").await?;
    let theirs = theirs.as_str();
    db::query!("CREATE TABLE overtaking (password text NOT NULL)")
        .statement()
        .await?;
    db::query!("INSERT INTO overtaking VALUES ({theirs})")
        .statement()
        .await?;
    db::query!(
        "CREATE FUNCTION overtake() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
             UPDATE users SET password = o.password FROM overtaking o WHERE users.username = 'mari';
             RETURN NULL;
         END $$"
    )
    .statement()
    .await?;
    db::query!("CREATE TRIGGER overtake AFTER DELETE ON api_tokens FOR EACH STATEMENT EXECUTE FUNCTION overtake()")
        .statement()
        .await?;

    let changed = change(&app, &here, test_password(), other_password()).await;

    changed.assert_redirect_to("/logg-inn");
    app.get("/profil/rediger")
        .with_cookies_from(&changed)
        .await
        .assert_redirect_to("/logg-inn");

    Ok(())
}

/// What the change could have written, read past the view of [`change_after_the_first_read`].
async fn stored_password_and_token_count(user: &User) -> laravel::Result<(String, u64)> {
    let id = user.id;
    let password = db::query!("SELECT password FROM accounts_behind WHERE id = {id}")
        .scalar::<String>()
        .await?
        .expect("the account is there");

    Ok((password, tokens_of(user).await?))
}

/// The current password passes its check, and is another one by the time the row is locked: an administrator's
/// new password stands.
#[laravel::test(app = app_with_database_sessions)]
async fn a_password_set_by_someone_else_during_the_change_refuses_it(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let here = browser(&app, &mari).await;
    let _issued = tokens::issue(&mari, Some("Pixel 9"), Proof::Password).await?;
    let before = mari.password.as_str().to_owned();
    change_after_the_first_read("password", "(password || 'x')::varchar(255)").await?;

    let refused = change(&app, &here, test_password(), other_password()).await;

    refused.assert_invalid_messages(&[("current_password", "account.error.password_wrong")]);
    assert_eq!(stored_password_and_token_count(&mari).await?, (before, 1));

    Ok(())
}

/// The account is open when the request is let in, and closed by the time the row is locked.
#[laravel::test(app = app_with_database_sessions)]
async fn a_ban_during_the_change_leaves_the_password_as_it_was(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let here = browser(&app, &mari).await;
    let _issued = tokens::issue(&mari, Some("Pixel 9"), Proof::Password).await?;
    let before = mari.password.as_str().to_owned();
    change_after_the_first_read("banned_at", "now()").await?;

    let answered = change(&app, &here, test_password(), other_password()).await;

    answered.assert_redirect_to("/logg-inn");
    // The ban is what ends the sign-ins; the refused change touches nothing.
    assert_eq!(stored_password_and_token_count(&mari).await?, (before, 1));

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_refused_change_changes_and_ends_nothing(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let here = browser(&app, &mari).await;
    let there = browser(&app, &mari).await;
    let long = "a".repeat(73);

    for (current, new, field, key) in [
        (
            "wrong-password",
            other_password(),
            "current_password",
            "account.error.password_wrong",
        ),
        (
            "",
            other_password(),
            "current_password",
            "account.error.password_required",
        ),
        (test_password(), "", "password", "account.error.password_required"),
        (test_password(), "short77", "password", "account.error.password_short"),
        (
            test_password(),
            long.as_str(),
            "password",
            "account.error.password_long",
        ),
    ] {
        change(&app, &here, current, new)
            .await
            .assert_invalid_messages(&[(field, key)]);
    }

    app.get("/profil").with_cookies_from(&there).await.assert_ok();
    assert_eq!(login_status(&app, &mari.email, test_password()).await, 200);

    Ok(())
}

#[laravel::test]
async fn a_guest_cannot_change_a_password(app: Application) {
    app.put("/profile/password")
        .form([("current_password", test_password()), ("password", other_password())])
        .await
        .assert_redirect_to("/logg-inn");
}

#[laravel::test(app = app_with_database_sessions)]
async fn ten_tries_a_minute_are_allowed(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let here = browser(&app, &mari).await;
    app.travel_to(laravel::now());

    for _ in 0..10 {
        change(&app, &here, "wrong-password", other_password())
            .await
            .assert_redirect();
    }

    change(&app, &here, test_password(), other_password())
        .await
        .assert_status(429);
    assert_eq!(login_status(&app, &mari.email, test_password()).await, 200);

    Ok(())
}

#[laravel::test]
async fn no_token_follows_a_password_that_was_changed_while_it_was_checked(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    // The login has read the account and accepted the old password; the change lands before the token is made.
    let mut changed = User::find(mari.id).await?.expect("there");
    update!(changed {
        password: other_password()
    })
    .await?;

    assert!(tokens::issue(&mari, Some("Pixel 9"), Proof::Password).await.is_err());
    assert_eq!(tokens_of(&mari).await?, 0);

    let _issued = tokens::issue(&changed, Some("Pixel 9"), Proof::Password).await?;
    assert_eq!(tokens_of(&mari).await?, 1);
    drop(app);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A new password from the server's shell
// ---------------------------------------------------------------------------------------------

/// Runs `account:password` and returns the password it printed: the only thing on stdout, so it can be piped.
async fn password_from_the_command(app: &Application, username: &str) -> String {
    let ran = app.command(&format!("account:password {username}")).await;
    ran.assert_successful();
    let password = ran.output().trim().to_owned();
    assert_eq!(password.len(), 16, "one generated password and nothing else");
    assert!(password.chars().all(|c| c.is_ascii_alphanumeric()));
    assert!(!ran.error_output().contains(&password), "said once, on stdout only");

    password
}

#[laravel::test(app = app_with_database_sessions)]
async fn the_command_sets_a_new_password_and_ends_every_sign_in(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    let id = mari.id as i64;
    db::query!(
        "INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, created_at, updated_at)
         VALUES ({id}, gen_random_uuid(), decode('01', 'hex'), '{{}}', 'Nøkkel', now(), now())"
    )
    .statement()
    .await?;
    let maris = browser(&app, &mari).await;
    let karis = browser(&app, &kari).await;
    assert_eq!(login_status(&app, &mari.email, test_password()).await, 200);
    assert_eq!(tokens_of(&mari).await?, 1);

    // Usernames are stored lower-case.
    let password = password_from_the_command(&app, "Mari").await;

    assert_eq!(login_status(&app, &mari.email, test_password()).await, 422);
    assert_eq!(tokens_of(&mari).await?, 0);
    // The session and the browser's cookie are both from before.
    app.get("/profil/rediger")
        .with_cookies_from(&maris)
        .await
        .assert_redirect_to("/logg-inn");
    let passkeys = db::query!("SELECT count(*) FROM passkeys WHERE user_id = {id}")
        .scalar::<i64>()
        .await?;
    assert_eq!(passkeys, Some(1));
    assert_eq!(login_status(&app, &mari.email, &password).await, 200);

    app.get("/profil").with_cookies_from(&karis).await.assert_ok();
    assert_eq!(login_status(&app, &kari.email, test_password()).await, 200);

    Ok(())
}

/// The panel changes no administrator, so this is the only way back in for one who has lost the password.
#[laravel::test(app = app_with_database_sessions)]
async fn the_command_works_for_an_administrator(app: Application) -> laravel::Result<()> {
    let mut mari = account("mari").await?;
    update!(mari { is_admin: true }).await?;

    let password = password_from_the_command(&app, "mari").await;

    assert_eq!(login_status(&app, &mari.email, &password).await, 200);
    assert!(User::find(mari.id).await?.expect("the account").is_admin);

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn the_command_leaves_a_banned_account_closed(app: Application) -> laravel::Result<()> {
    let mut mari = account("mari").await?;
    mari.ban(None).await?;

    let ran = app.command("account:password mari").await;

    ran.assert_successful()
        .assert_error_output_contains("`mari` is banned and stays closed.");
    let refused = app
        .post("/api/auth/login")
        .json(json!({ "email": mari.email, "password": ran.output().trim() }))
        .await;
    refused.assert_status(422).assert_see("account.error.banned");

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn the_command_refuses_an_unknown_username(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;

    let ran = app.command("account:password nobody").await;

    ran.assert_exit_code(1)
        .assert_error_output_contains("No account has the username `nobody`.");
    assert_eq!(ran.output(), "", "no password without an account");
    assert_eq!(login_status(&app, &mari.email, test_password()).await, 200);

    Ok(())
}
