//! Where an account is signed in: the list, ending one sign-in or every other one, from the app
//! (`/api/sign-ins`) and from the profile (`/profile/sign-ins`), what keeps a browser signed in and what ends it
//! (`src/http/middleware/browser.rs`), and the 400 days after which an unused sign-in ends
//! (`src/models/{sign_in,api_token,browser_sign_in}.rs`). Every person, device and token here is made up.

#[path = "support/accounts.rs"]
mod accounts;
#[path = "support/later_read.rs"]
mod later_read;
#[path = "support/rival.rs"]
#[allow(dead_code)]
mod rival;

use accounts::{account, app_with_database_sessions, test_password};
use app::mail::{Change, SecurityMail};
use app::models::{ApiToken, BrowserSignIn, SignIn, Standing, User};
use app::support::Locale;
use app::support::browser_names::BrowserName;
use laravel::auth::Auth;
use laravel::db;
use laravel::mail;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use later_read::change_after_the_first_read;
use serde_json::{Value, json};

/// The browser's own cookie.
const COOKIE: &str = "turlink_browser";

/// A login from an app: the token it is given.
async fn phone(app: &Application, user: &User, device: Option<&str>) -> String {
    let response = app
        .post("/api/auth/login")
        .json(json!({ "email": user.email, "password": test_password(), "device": device }))
        .await;
    response.assert_ok();

    response.json()["token"].as_str().expect("a token").to_owned()
}

/// A login on the site: the response holds the browser's session and its own cookie.
async fn browser(app: &Application, user: &User) -> TestResponse {
    browser_called(app, user, "").await
}

/// The same from a browser that says it is `user_agent`.
async fn browser_called(app: &Application, user: &User, user_agent: &str) -> TestResponse {
    let response = app
        .post("/login")
        .header("user-agent", user_agent)
        .form([("email", user.email.as_str()), ("password", test_password())])
        .await;
    response.assert_redirect_to("/profil");

    response
}

const FIREFOX: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";

/// What the browser's own cookie holds: all it has once its session has run out.
fn cookie_of(login: &TestResponse) -> String {
    login.cookie(COOKIE).expect("the browser is given its cookie")
}

/// A page only a signed-in person gets, asked for with the browser's cookie and no session.
async fn comes_back(app: &Application, cookie: &str) -> TestResponse {
    app.get("/profil/rediger").cookie(COOKIE, cookie).await
}

/// Whether the browser is signed in, with the session and with the cookie alone. A browser that is not is sent
/// to the login page both ways, and told to drop its cookie.
async fn signed_in(app: &Application, login: &TestResponse) -> bool {
    // The cookie is named too: the client drops one that has expired on the application's clock.
    let with_session = app
        .get("/profil/rediger")
        .with_cookies_from(login)
        .cookie(COOKIE, cookie_of(login))
        .await;
    let without = comes_back(app, &cookie_of(login)).await;
    if with_session.status().as_u16() == 200 {
        without.assert_ok();
        return true;
    }
    with_session.assert_redirect_to("/logg-inn");
    with_session.assert_cookie_expired(COOKIE);
    without.assert_redirect_to("/logg-inn");
    without.assert_cookie_expired(COOKIE);

    false
}

/// The id of the account's browser sign-in that `login` made.
async fn id_of_browser(login: &TestResponse, user: &User) -> laravel::Result<String> {
    let held: Value = serde_json::from_str(&cookie_of(login))?;
    let token = held["token"].as_str().expect("a token");
    let row = BrowserSignIn::with_token(user.id, token).await?.expect("its row");

    Ok(format!("browser-{}", row.id))
}

async fn browsers_of(user: &User) -> laravel::Result<u64> {
    BrowserSignIn::query()
        .filter(BrowserSignIn::user_id.eq(user.id))
        .count()
        .await
}

/// Whether the token still opens the API. A refusal is the plain `401`, never `account_deleted`.
async fn works(app: &Application, token: &str) -> bool {
    let response = app.get("/api/me").token(token).await;
    if response.status().as_u16() == 200 {
        return true;
    }
    response.assert_status(401);
    assert_eq!(response.json(), json!({ "message": "api.error.unauthenticated" }));

    false
}

async fn listed(app: &Application, token: &str) -> Vec<Value> {
    let response = app.get("/api/sign-ins").token(token).await;
    response.assert_ok();

    response.json()["sign_ins"].as_array().expect("a list").clone()
}

/// The id of the sign-in of the device that called itself `name`.
async fn id_of(user: &User, name: &str) -> laravel::Result<String> {
    Ok(SignIn::of_app(user.id, None)
        .await?
        .into_iter()
        .find(|sign_in| sign_in.name.as_deref() == Some(name))
        .expect("the device is signed in")
        .id)
}

async fn rows_of(user: &User) -> laravel::Result<u64> {
    ApiToken::query().filter(ApiToken::user_id.eq(user.id)).count().await
}

/// A passkey row; nothing here reads the credential itself.
async fn give_a_passkey(user: &User) -> laravel::Result<()> {
    let id = user.id;
    db::query!(
        "INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, created_at, updated_at)
         VALUES ({id}, gen_random_uuid(), decode('01', 'hex'), '{{}}', 'Nøkkel', now(), now())"
    )
    .statement()
    .await?;

    Ok(())
}

/// What the next page tells the person after `response` (the edit page: it reads no passkey).
async fn assert_notice(app: &Application, response: &TestResponse, key: &str) {
    app.get("/profil/rediger")
        .with_cookies_from(response)
        .await
        .assert_inertia()
        .flash("notice", key);
}

fn days(count: i64) -> laravel::time::Span {
    (count * 24).hours()
}

#[laravel::test]
async fn security_mail_follows_new_password_sign_ins_but_not_session_or_cookie_restores(
    app: Application,
) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let login = app
        .post("/es/login")
        .form([("email", user.email.as_str()), ("password", test_password())])
        .await;
    login.assert_redirect_to("/es/profil");
    assert!(signed_in(&app, &login).await);
    mail.assert_queued_times::<SecurityMail>(1);
    mail.assert_queued_where::<SecurityMail>(|m| {
        m.has_to(&user.email) && m.mailable().change == Change::SignIn && m.mailable().locale == Locale::Es
    });

    let token = phone(&app, &user, None).await;
    assert!(works(&app, &token).await);
    mail.assert_queued_times::<SecurityMail>(2);
    mail.assert_queued_where::<SecurityMail>(|m| {
        m.has_to(&user.email) && m.mailable().change == Change::SignIn && m.mailable().locale == Locale::Nb
    });

    Ok(())
}

#[laravel::test]
async fn security_mail_skips_refused_sign_ins_and_unverified_addresses(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = account("mari").await?;
    let mut banned = account("ola").await?;
    banned.ban(None).await?;
    for (account, password) in [(&user, "incorrect"), (&banned, test_password())] {
        for path in ["/login", "/api/auth/login"] {
            app.post(path)
                .json(json!({ "email": account.email, "password": password }))
                .await
                .assert_status(422);
        }
    }

    let id = user.id;
    db::query!("UPDATE users SET email_verified_at=NULL WHERE id={id}")
        .statement()
        .await?;
    browser(&app, &user).await;
    phone(&app, &user, None).await;
    mail.assert_not_sent::<SecurityMail>();

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_app_lists_its_sign_ins_last_used_first_with_its_own_marked(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    app.freeze_time();
    let old = phone(&app, &mari, Some("Old phone")).await;
    app.travel(1.hours());
    let nameless = phone(&app, &mari, None).await;
    app.travel(1.hours());
    let asking = phone(&app, &mari, Some("Pixel 9")).await;
    app.travel(1.hours());
    let _karis = phone(&app, &kari, Some("Kari's phone")).await;
    // The oldest is used again: its use counts, not its age.
    assert!(works(&app, &old).await);
    app.travel(1.hours());

    let response = app.get("/api/sign-ins").token(&asking).await;

    response.assert_ok();
    assert_eq!(response.header("cache-control"), Some("private, no-store"));
    let list = response.json()["sign_ins"].as_array().expect("a list").clone();
    let shape: Vec<_> = list
        .iter()
        .map(|row| (row["name"].as_str(), row["current"].as_bool()))
        .collect();
    assert_eq!(
        shape,
        [
            (Some("Pixel 9"), Some(true)),
            (Some("Old phone"), Some(false)),
            (None, Some(false))
        ]
    );
    // Exactly these keys, and a value that is not there is absent: no name, and no use yet.
    let keys = |row: &Value| {
        let mut keys: Vec<_> = row.as_object().expect("an object").keys().cloned().collect();
        keys.sort_unstable();
        keys
    };
    assert_eq!(
        keys(&list[1]),
        ["created_at", "current", "id", "kind", "last_used_at", "name"]
    );
    assert_eq!(keys(&list[2]), ["created_at", "current", "id", "kind"]);
    for row in &list {
        assert_eq!(row["kind"], "app");
        let number = row["id"].as_str().and_then(|id| id.strip_prefix("app-"));
        assert!(number.is_some_and(|number| number.parse::<u64>().is_ok()), "{row}");
    }
    // No token, and nothing a token is stored as.
    for token in [&old, &nameless, &asking] {
        assert!(!response.text().contains(token.as_str()));
        assert!(!response.text().contains(&ApiToken::hash(token)));
    }

    Ok(())
}

#[laravel::test]
async fn the_profile_lists_the_same_sign_ins_in_every_language(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    let token = phone(&app, &mari, Some("Pixel 9")).await;
    let _karis = phone(&app, &kari, Some("Kari's phone")).await;
    let expected = id_of(&mari, "Pixel 9").await?;
    let here = browser_called(&app, &mari, FIREFOX).await;
    let this = id_of_browser(&here, &mari).await?;

    // The browser is named in the page's language, so no page needs the rule in its script.
    for (address, name) in [
        ("/profil", "Firefox på Windows"),
        ("/nn/profil", "Firefox på Windows"),
        ("/en/profil", "Firefox on Windows"),
        ("/es/profil", "Firefox en Windows"),
    ] {
        let response = app.get(address).with_cookies_from(&here).await;

        response
            .assert_inertia()
            .component("account/Profile")
            .has_count("signIns", 2)
            .equals("signIns.0.id", this.as_str())
            .equals("signIns.0.kind", "browser")
            .equals("signIns.0.name", name)
            .equals("signIns.0.current", true)
            .equals("signIns.1.id", expected.as_str())
            .equals("signIns.1.name", "Pixel 9")
            .equals("signIns.1.current", false)
            .has("messages")
            .satisfies("messages", |messages: Value| {
                messages.get("account.sign_ins.title").is_some()
            });
        assert!(!response.text().contains(&ApiToken::hash(&token)));
        assert!(!response.text().contains("Kari's phone"));
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Ending one
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_app_ends_one_sign_in_and_no_other(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let asking = phone(&app, &mari, Some("Pixel 9")).await;
    let lost = phone(&app, &mari, Some("Lost phone")).await;
    let tablet = phone(&app, &mari, Some("Tablet")).await;
    let id = id_of(&mari, "Lost phone").await?;

    let response = app.delete(format!("/api/sign-ins/{id}")).token(&asking).await;

    response.assert_status(204);
    assert_eq!(response.header("cache-control"), Some("private, no-store"));
    assert!(!works(&app, &lost).await);
    assert!(works(&app, &asking).await);
    assert!(works(&app, &tablet).await);
    // Gone is a 404.
    app.delete(format!("/api/sign-ins/{id}"))
        .token(&asking)
        .await
        .assert_status(404);
    // The one asking may end itself: that is a log-out.
    let own = id_of(&mari, "Pixel 9").await?;
    app.delete(format!("/api/sign-ins/{own}"))
        .token(&asking)
        .await
        .assert_status(204);
    assert!(!works(&app, &asking).await);
    assert!(works(&app, &tablet).await);

    Ok(())
}

#[laravel::test]
async fn the_profile_ends_one_sign_in_and_comes_back_with_a_notice(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let lost = phone(&app, &mari, Some("Lost phone")).await;
    let tablet = phone(&app, &mari, Some("Tablet")).await;
    let id = id_of(&mari, "Lost phone").await?;
    let here = browser(&app, &mari).await;

    let response = app
        .delete(format!("/en/profile/sign-ins/{id}"))
        .with_cookies_from(&here)
        .await;

    response.assert_redirect_to("/en/profil");
    assert!(!works(&app, &lost).await);
    assert!(works(&app, &tablet).await);
    assert_notice(&app, &response, "account.notice.signed_out").await;

    Ok(())
}

#[laravel::test]
async fn the_notice_mentions_passkeys_when_the_account_has_one(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    give_a_passkey(&mari).await?;
    phone(&app, &mari, Some("Lost phone")).await;
    let id = id_of(&mari, "Lost phone").await?;
    let here = browser(&app, &mari).await;

    let one = app
        .delete(format!("/profile/sign-ins/{id}"))
        .with_cookies_from(&here)
        .await;
    assert_notice(&app, &one, "account.notice.signed_out_passkey").await;

    let rest = app.delete("/profile/sign-ins").with_cookies_from(&here).await;
    assert_notice(&app, &rest, "account.notice.signed_out_others_passkey").await;

    // Another account's passkey is not this account's.
    let theirs = browser(&app, &kari).await;
    let rest = app.delete("/profile/sign-ins").with_cookies_from(&theirs).await;
    assert_notice(&app, &rest, "account.notice.signed_out_others").await;

    Ok(())
}

#[laravel::test]
async fn an_id_that_is_not_one_of_the_accounts_sign_ins_is_a_404_on_both_mounts(
    app: Application,
) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    let asking = phone(&app, &mari, Some("Pixel 9")).await;
    let karis = phone(&app, &kari, Some("Kari's phone")).await;
    let theirs = id_of(&kari, "Kari's phone").await?;
    let their_browser = browser(&app, &kari).await;
    let theirs_too = id_of_browser(&their_browser, &kari).await?;
    let own = id_of(&mari, "Pixel 9").await?;
    let number = own.strip_prefix("app-").expect("an app's id").to_owned();
    let here = browser(&app, &mari).await;

    for id in [
        theirs.as_str(),
        theirs_too.as_str(),
        "app-0",
        "app-999999999",
        "browser-0",
        "browser-999999999",
        // The number of one's own sign-in, but not its id.
        number.as_str(),
        &format!("app-+{number}"),
        "app-",
        "app-18446744073709551615",
    ] {
        app.delete(format!("/api/sign-ins/{id}"))
            .token(&asking)
            .await
            .assert_status(404);
        app.delete(format!("/profile/sign-ins/{id}"))
            .with_cookies_from(&here)
            .await
            .assert_status(404);
    }

    assert!(works(&app, &asking).await);
    assert!(works(&app, &karis).await);
    assert!(signed_in(&app, &their_browser).await);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Ending every other one
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = app_with_database_sessions)]
async fn every_other_from_the_app_keeps_the_token_in_use_and_nothing_else(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    give_a_passkey(&mari).await?;
    let asking = phone(&app, &mari, Some("Pixel 9")).await;
    let other = phone(&app, &mari, Some("Tablet")).await;
    let third = phone(&app, &mari, None).await;
    let there = browser(&app, &mari).await;
    let karis = phone(&app, &kari, Some("Kari's phone")).await;
    let karis_browser = browser(&app, &kari).await;

    let response = app.delete("/api/sign-ins").token(&asking).await;

    response.assert_status(204);
    assert_eq!(response.header("cache-control"), Some("private, no-store"));
    assert!(works(&app, &asking).await);
    assert!(!works(&app, &other).await);
    assert!(!works(&app, &third).await);
    assert_eq!(rows_of(&mari).await?, 1);
    // The browser had a session and its cookie: neither counts.
    assert!(!signed_in(&app, &there).await);
    assert_eq!(browsers_of(&mari).await?, 0);
    assert!(works(&app, &karis).await);
    assert!(signed_in(&app, &karis_browser).await);
    let id = mari.id;
    let passkeys = db::query!("SELECT count(*) FROM passkeys WHERE user_id = {id}")
        .scalar::<i64>()
        .await?;
    assert_eq!(passkeys, Some(1), "passkeys stay");

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn every_other_from_the_profile_keeps_this_browser(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    let token = phone(&app, &mari, Some("Pixel 9")).await;
    let here = browser(&app, &mari).await;
    let there = browser(&app, &mari).await;
    let karis = phone(&app, &kari, Some("Kari's phone")).await;

    let response = app.delete("/en/profile/sign-ins").with_cookies_from(&here).await;

    response.assert_redirect_to("/en/profil");
    assert_notice(&app, &response, "account.notice.signed_out_others").await;
    assert!(!signed_in(&app, &there).await);
    assert!(!works(&app, &token).await);
    assert!(works(&app, &karis).await);
    // This browser keeps its sign-in as it was: the same session, the same cookie and the same row.
    assert!(signed_in(&app, &here).await);
    assert_eq!(browsers_of(&mari).await?, 1);

    Ok(())
}

/// Two "every other" at once, as the server sees the second: the request was let in, and by the time it holds the
/// account's row the first has removed its sign-in. It must end nothing, or a browser just ended would end the one
/// that ended it.
#[laravel::test(app = app_with_database_sessions)]
async fn a_browser_ended_while_its_request_was_on_the_way_ends_nothing(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let token = phone(&app, &mari, Some("Pixel 9")).await;
    let here = browser(&app, &mari).await;
    browser(&app, &mari).await;
    app.freeze_time();
    app.travel(61.seconds());
    rival::ends_the_browser().await?;

    let response = app.delete("/profile/sign-ins").with_cookies_from(&here).await;

    response.assert_redirect_to("/logg-inn");
    assert!(works(&app, &token).await);
    // The other browser's row is still there; only the asking one is gone.
    assert_eq!(browsers_of(&mari).await?, 1);

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn an_account_banned_while_the_request_was_on_the_way_ends_nothing(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    phone(&app, &mari, Some("Pixel 9")).await;
    let here = browser(&app, &mari).await;
    change_after_the_first_read("banned_at", "now()").await?;

    app.delete("/profile/sign-ins")
        .with_cookies_from(&here)
        .await
        .assert_redirect_to("/logg-inn");

    assert_eq!(rows_of(&mari).await?, 1);

    Ok(())
}

/// The same for two apps: the guard let the request in, and the token it came with was ended before the
/// account's row was locked.
#[laravel::test]
async fn an_app_ended_while_its_request_was_on_the_way_ends_nothing(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let ended = phone(&app, &mari, Some("Lost phone")).await;
    let owner = phone(&app, &mari, Some("Pixel 9")).await;
    ApiToken::revoke(&ended).await?;

    assert!(!SignIn::end_others_of_app(&mari, &ended).await?);

    assert!(works(&app, &owner).await);

    Ok(())
}

/// The request itself, when what refuses it happens after the guard let it in (here the account is closed): the
/// app hears the plain `401`, as from any token that no longer works, and nothing ends.
#[laravel::test]
async fn a_refused_every_other_from_the_app_answers_the_plain_401(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let asking = phone(&app, &mari, Some("Pixel 9")).await;
    phone(&app, &mari, Some("Tablet")).await;
    change_after_the_first_read("banned_at", "now()").await?;

    let response = app.delete("/api/sign-ins").token(&asking).await;

    response.assert_status(401);
    assert_eq!(response.json(), json!({ "message": "api.error.unauthenticated" }));
    assert_eq!(rows_of(&mari).await?, 2);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Who may, and how often
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_routes_need_a_sign_in(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let token = phone(&app, &mari, Some("Pixel 9")).await;
    let id = id_of(&mari, "Pixel 9").await?;
    let here = browser(&app, &mari).await;

    for response in [
        app.get("/api/sign-ins").await,
        app.delete("/api/sign-ins").await,
        app.delete(format!("/api/sign-ins/{id}")).await,
        // The site's session is not a token.
        app.delete("/api/sign-ins").with_cookies_from(&here).await,
    ] {
        response.assert_status(401);
        assert_eq!(response.json(), json!({ "message": "api.error.unauthenticated" }));
    }
    for address in ["/profile/sign-ins".to_owned(), format!("/profile/sign-ins/{id}")] {
        app.delete(&address).await.assert_redirect_to("/logg-inn");
        // Nor is a token the site's session.
        app.delete(&address).token(&token).await.assert_redirect_to("/logg-inn");
    }
    assert!(works(&app, &token).await);

    Ok(())
}

/// The rows are closed by hand, so that the guards are what refuses: a ban also removes them.
#[laravel::test]
async fn a_banned_account_is_refused_everywhere(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let token = phone(&app, &mari, Some("Pixel 9")).await;
    let id = id_of(&mari, "Pixel 9").await?;
    let here = browser(&app, &mari).await;
    let user = mari.id;
    db::query!("UPDATE users SET banned_at = now() WHERE id = {user}")
        .update()
        .await?;

    for response in [
        app.get("/api/sign-ins").token(&token).await,
        app.delete("/api/sign-ins").token(&token).await,
        app.delete(format!("/api/sign-ins/{id}")).token(&token).await,
    ] {
        response.assert_status(401);
        assert_eq!(response.json(), json!({ "message": "api.error.unauthenticated" }));
    }
    for address in ["/profile/sign-ins".to_owned(), format!("/profile/sign-ins/{id}")] {
        app.delete(&address)
            .with_cookies_from(&here)
            .await
            .assert_redirect_to("/logg-inn");
    }
    assert_eq!(rows_of(&mari).await?, 1);

    Ok(())
}

#[laravel::test]
async fn ending_sign_ins_is_limited_per_account(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    let maris = phone(&app, &mari, Some("Pixel 9")).await;
    let karis = phone(&app, &kari, Some("Kari's phone")).await;
    // Hold the clock still so the buckets cannot refill during the bursts.
    app.freeze_time();

    let one = async |token: &str| app.delete("/api/sign-ins/app-0").token(token).await;
    for _ in 0..30 {
        one(&maris).await.assert_status(404);
    }
    let throttled = one(&maris).await;
    throttled.assert_status(429);
    assert_eq!(throttled.json(), json!({ "message": "account.error.throttled" }));
    one(&karis).await.assert_status(404);

    let others = async |token: &str| app.delete("/api/sign-ins").token(token).await;
    for _ in 0..10 {
        others(&maris).await.assert_status(204);
    }
    others(&maris).await.assert_status(429);
    others(&karis).await.assert_status(204);

    // The site counts its own, also by account: the address is the same for both here.
    let row = async |user: &User| app.delete("/profile/sign-ins/app-0").acting_as(user).await;
    for _ in 0..30 {
        row(&mari).await.assert_status(404);
    }
    row(&mari).await.assert_status(429);
    row(&kari).await.assert_status(404);

    // Ending the rest is asked from a browser that is signed in.
    let (maris, karis) = (browser(&app, &mari).await, browser(&app, &kari).await);
    let rest = async |login: &TestResponse| app.delete("/profile/sign-ins").with_cookies_from(login).await;
    for _ in 0..10 {
        rest(&maris).await.assert_redirect_to("/profil");
    }
    rest(&maris).await.assert_status(429);
    rest(&karis).await.assert_redirect_to("/profil");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// 400 days unused
// ---------------------------------------------------------------------------------------------

/// Refused from the age on, listed nowhere and nothing to end; the prune takes the row away later, and nothing
/// about the answers changes. Both a token that was used and one that never was, on either side of the line.
#[laravel::test]
async fn a_token_unused_for_400_days_is_dead_before_and_after_the_prune(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    app.freeze_time();
    let used_then_left = phone(&app, &mari, Some("Used then left")).await;
    let never_used = phone(&app, &mari, Some("Never used")).await;
    let kept_used = phone(&app, &mari, Some("Kept, used")).await;
    let id = id_of(&mari, "Used then left").await?;
    assert!(works(&app, &used_then_left).await);
    app.travel(days(2));
    let kept_unused = phone(&app, &mari, Some("Kept, unused")).await;
    assert!(works(&app, &kept_used).await);

    // 399 days after the last two were last used or made, 401 after the first two were.
    app.travel(days(399));
    let asking = phone(&app, &mari, Some("Asking")).await;

    let check = async || -> laravel::Result<()> {
        assert!(!works(&app, &used_then_left).await);
        assert!(!works(&app, &never_used).await);
        let list = listed(&app, &asking).await;
        let mut names: Vec<_> = list.iter().filter_map(|row| row["name"].as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["Asking", "Kept, unused", "Kept, used"]);
        app.delete(format!("/api/sign-ins/{id}"))
            .token(&asking)
            .await
            .assert_status(404);
        app.delete(format!("/profile/sign-ins/{id}"))
            .acting_as(&mari)
            .await
            .assert_status(404);

        Ok(())
    };
    check().await?;
    assert_eq!(rows_of(&mari).await?, 5, "nothing has removed the rows yet");

    app.tick("unused-sign-ins").await?;

    assert_eq!(rows_of(&mari).await?, 3);
    check().await?;
    // 399 days: still good.
    assert!(works(&app, &kept_used).await);
    assert!(works(&app, &kept_unused).await);

    Ok(())
}

/// A device whose token had run out is not told that the account is gone, which would make it remove what it
/// holds: it gets the plain `401`, whether or not the prune had reached its row.
#[laravel::test]
async fn a_deleted_account_does_not_tell_a_device_whose_token_had_run_out(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    app.freeze_time();
    let left = phone(&app, &mari, Some("Left")).await;
    app.travel(days(401));
    let live = phone(&app, &mari, Some("Live")).await;

    mari.erase().await?;

    assert!(!works(&app, &left).await);
    app.get("/api/me")
        .token(&live)
        .await
        .assert_status(401)
        .assert_see("api.error.account_deleted");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A browser's sign-in
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_login_makes_one_row_with_the_tokens_hash_and_sets_no_remember_cookie(
    app: Application,
) -> laravel::Result<()> {
    let mari = account("mari").await?;

    let login = browser_called(&app, &mari, FIREFOX).await;

    let held: Value = serde_json::from_str(&cookie_of(&login))?;
    assert_eq!(held["id"], mari.id);
    let token = held["token"].as_str().expect("a token");
    assert_eq!(token.len(), 43);
    let rows = BrowserSignIn::query().get().await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].token_hash, ApiToken::hash(token));
    assert_eq!(
        (rows[0].browser.as_deref(), rows[0].system.as_deref()),
        (Some("Firefox"), Some("Windows"))
    );
    // Neither the token nor the user agent is in the table.
    let dump = db::query!("SELECT row_to_json(browser_sign_ins)::text FROM browser_sign_ins")
        .select_as::<String>()
        .await?
        .join("\n");
    assert!(!dump.contains(token) && !dump.contains("Mozilla"), "{dump}");
    // The framework's cookie, one for the whole account, is never set.
    assert_eq!(login.cookie("remember_web"), None);
    // Encrypted on the wire, and out of a script's reach.
    let header = set_cookie(&login, COOKIE);
    assert!(!header.contains(token), "the cookie is readable");
    assert!(
        header.contains("HttpOnly") && header.contains("SameSite=Lax"),
        "{header}"
    );
    assert!(header.contains("Max-Age=34560000"), "400 days: {header}");

    Ok(())
}

/// The `Set-Cookie` header of `name` as it is sent.
fn set_cookie(response: &TestResponse, name: &str) -> String {
    response
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find(|value| value.starts_with(&format!("{name}=")))
        .expect("the cookie is set")
        .to_owned()
}

/// An app carries no language, so it is told the two words alone; one the header did not tell is left out.
#[laravel::test]
async fn the_app_lists_browsers_by_their_two_words(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    app.freeze_time();
    browser_called(&app, &mari, "curl/8.7.1").await;
    app.travel(1.hours());
    browser_called(&app, &mari, "SomeApp/1.0 (Windows NT 10.0)").await;
    app.travel(1.hours());
    browser_called(&app, &mari, FIREFOX).await;
    app.travel(1.hours());
    let asking = phone(&app, &mari, Some("Pixel 9")).await;

    let list = listed(&app, &asking).await;

    let names: Vec<_> = list
        .iter()
        .map(|row| (row["kind"].as_str(), row["name"].as_str()))
        .collect();
    assert_eq!(
        names,
        [
            (Some("app"), Some("Pixel 9")),
            (Some("browser"), Some("Firefox, Windows")),
            (Some("browser"), Some("Windows")),
            (Some("browser"), None),
        ]
    );
    let mut keys: Vec<_> = list[1].as_object().expect("an object").keys().cloned().collect();
    keys.sort_unstable();
    assert_eq!(keys, ["created_at", "current", "id", "kind", "last_used_at", "name"]);

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn logging_out_ends_this_browser_and_no_other(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let token = phone(&app, &mari, Some("Pixel 9")).await;
    let here = browser(&app, &mari).await;
    let there = browser(&app, &mari).await;

    let response = app.post("/logout").with_cookies_from(&here).await;

    response.assert_cookie_expired(COOKIE);
    assert!(!signed_in(&app, &here).await);
    // The other browser stays in, also after its session has run out.
    db::query!("DELETE FROM sessions").delete().await?;
    comes_back(&app, &cookie_of(&there)).await.assert_ok();
    assert!(works(&app, &token).await);
    assert_eq!(browsers_of(&mari).await?, 1);

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn an_ended_browser_is_out_at_its_next_request_with_or_without_its_session(
    app: Application,
) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let here = browser(&app, &mari).await;
    let there = browser(&app, &mari).await;
    let third = browser(&app, &mari).await;
    let id = id_of_browser(&there, &mari).await?;

    app.delete(format!("/profile/sign-ins/{id}"))
        .with_cookies_from(&here)
        .await
        .assert_redirect_to("/profil");

    // A web page sends it to log in; the map's JSON and a write get the plain 401 and do nothing.
    app.get("/account/me")
        .with_cookies_from(&there)
        .await
        .assert_status(401)
        .assert_see("api.error.unauthenticated");
    app.put("/profile")
        .with_cookies_from(&there)
        .form([("name", "Ended"), ("username", "mari"), ("email", "mari@example.com")])
        .await
        .assert_redirect_to("/logg-inn");
    assert_eq!(User::find(mari.id).await?.expect("there").name, mari.name);
    assert!(!signed_in(&app, &there).await);
    assert!(signed_in(&app, &here).await);
    assert!(signed_in(&app, &third).await);

    // The login page says why it opened, in the page's language. A guest who was never signed in came to log in.
    let sent = app.get("/en/profil").with_cookies_from(&there).await;
    sent.assert_redirect_to("/en/logg-inn");
    let login = app.get("/en/logg-inn").with_cookies_from(&sent).await;
    login.assert_ok().assert_see("You are no longer logged in.");
    login.assert_inertia().flash("notice", "account.login.ended");
    let guest = app.get("/en/profil").await;
    let login = app.get("/en/logg-inn").with_cookies_from(&guest).await;
    login.assert_inertia().missing_flash("notice");

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_browser_that_comes_back_gets_a_new_session_and_cookie_and_proves_nothing(
    app: Application,
) -> laravel::Result<()> {
    let mari = account("mari").await?;
    app.freeze_time();
    let login = browser(&app, &mari).await;
    let cookie = cookie_of(&login);
    let used = async || -> laravel::Result<laravel::time::Timestamp> {
        Ok(BrowserSignIn::query().get().await?.first().expect("a row").last_used_at)
    };
    let first = used().await?;
    db::query!("DELETE FROM sessions").delete().await?;

    // Within a minute the use is not written again.
    app.travel(59.seconds());
    let back = comes_back(&app, &cookie).await;
    back.assert_ok();
    assert_eq!(used().await?, first);
    // Renewed: the same token, for another 400 days.
    back.assert_cookie_present(COOKIE);
    assert_eq!(cookie_of(&back), cookie);
    // No new row, and no recent sign-in: neither a password nor a passkey was given.
    assert_eq!(browsers_of(&mari).await?, 1);
    app.post("/profile/passkeys/options")
        .with_cookies_from(&back)
        .await
        .assert_status(423);
    // A request in the session it was given renews nothing.
    app.travel(2.seconds());
    let again = app.get("/profil/rediger").with_cookies_from(&back).await;
    again.assert_ok();
    assert_eq!(again.cookie(COOKIE), None);
    assert!(used().await? > first);

    Ok(())
}

/// The request is already past the read that let it in when the row goes, with a session and without one. It is
/// answered; nothing it carries away signs anything in afterwards.
#[laravel::test(app = app_with_database_sessions)]
async fn a_request_on_its_way_cannot_bring_an_ended_browser_back(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    app.freeze_time();
    let with_session = browser(&app, &mari).await;
    let cookie_alone = browser(&app, &mari).await;
    app.travel(61.seconds());
    rival::ends_the_browser().await?;

    let first = app.get("/profil/rediger").with_cookies_from(&with_session).await;
    first.assert_ok();
    let second = comes_back(&app, &cookie_of(&cookie_alone)).await;
    second.assert_ok();
    assert_eq!(browsers_of(&mari).await?, 0);

    for response in [&first, &second] {
        app.get("/profil/rediger")
            .with_cookies_from(response)
            .await
            .assert_redirect_to("/logg-inn");
    }
    assert!(!signed_in(&app, &with_session).await);
    assert!(!signed_in(&app, &cookie_alone).await);

    Ok(())
}

/// Signs in as the release before did: the framework's session and its remember cookie, with no sign-in row.
async fn old_release(Params(id): Params<u64>, auth: Auth<User>) -> laravel::Result<StatusCode> {
    let user = User::find(id).await?.expect("the account is there");
    auth.login(&user).remember(true).await?;

    Ok(StatusCode::NO_CONTENT)
}

fn app_with_the_old_login() -> Application {
    app::testing::configure()
        .with_envs([("SESSION_DRIVER", "database")])
        .with_routing(|routing, _| {
            routing.web(|route| {
                route.post("/old-release-login/{id}", old_release);
            });
        })
        .create()
}

#[laravel::test(app = app_with_the_old_login)]
async fn the_cookies_of_the_release_before_sign_nobody_in(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let id = mari.id;
    db::query!("UPDATE users SET remember_token = 'token-of-the-old-release' WHERE id = {id}")
        .update()
        .await?;
    let old = app.post(format!("/old-release-login/{id}")).await;
    old.assert_status(204);
    let remembered = old.cookie("remember_web").expect("the old release's cookie");

    // With its session, which has no sign-in behind it, and with the remember cookie alone.
    for response in [
        app.get("/profil/rediger").with_cookies_from(&old).await,
        app.get("/profil/rediger").cookie("remember_web", &remembered).await,
    ] {
        response.assert_redirect_to("/logg-inn");
        response.assert_cookie_expired("remember_web");
    }
    assert_eq!(browsers_of(&mari).await?, 0);

    Ok(())
}

/// The row is written under the account's lock, so a ban or a new password committed since the password was
/// checked makes no sign-in. A browser has one cookie: what it held before goes, whoever's it was.
#[laravel::test]
async fn a_sign_in_replaces_the_browsers_last_and_follows_no_ban_or_new_password(
    _app: Application,
) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    let name = BrowserName::default();
    let first = BrowserSignIn::start(&mari, name, (None, None))
        .await?
        .expect("signed in");

    // The same account again, found by its cookie's token; then another one, found by the session's row.
    let second = BrowserSignIn::start(&mari, name, (None, Some(&first.token)))
        .await?
        .expect("signed in");
    assert_eq!(browsers_of(&mari).await?, 1);
    BrowserSignIn::start(&kari, name, (Some(second.row), None))
        .await?
        .expect("signed in");
    assert_eq!((browsers_of(&mari).await?, browsers_of(&kari).await?), (0, 1));

    let read_before = User::find(mari.id).await?.expect("there");
    let id = mari.id;
    db::query!("UPDATE users SET password = 'another' WHERE id = {id}")
        .update()
        .await?;
    let refused = BrowserSignIn::start(&read_before, name, (None, None)).await?;
    assert!(matches!(refused, Err(Standing::PasswordChanged)));
    let kari_before = User::find(kari.id).await?.expect("there");
    let id = kari.id;
    db::query!("UPDATE users SET banned_at = now() WHERE id = {id}")
        .update()
        .await?;
    let refused = BrowserSignIn::start(&kari_before, name, (None, None)).await?;
    assert!(matches!(refused, Err(Standing::Banned)));
    assert_eq!((browsers_of(&mari).await?, browsers_of(&kari).await?), (0, 1));

    Ok(())
}

/// The other browser goes out too when the password is changed; this one is signed in anew, with one row.
#[laravel::test(app = app_with_database_sessions)]
async fn a_new_password_ends_every_browser_but_the_one_that_chose_it(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let here = browser(&app, &mari).await;
    let there = browser(&app, &mari).await;

    let response = app
        .put("/profile/password")
        .with_cookies_from(&here)
        .form([("current_password", test_password()), ("password", "a-new-horse")])
        .await;

    response.assert_redirect_to("/profil");
    assert!(!signed_in(&app, &there).await);
    assert!(!signed_in(&app, &here).await);
    assert!(signed_in(&app, &response).await);
    assert_eq!(browsers_of(&mari).await?, 1);

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_browser_unused_for_400_days_is_dead_before_and_after_the_prune(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    app.freeze_time();
    let left = browser(&app, &mari).await;
    let id = id_of_browser(&left, &mari).await?;
    let kept = browser(&app, &mari).await;
    app.travel(days(2));
    comes_back(&app, &cookie_of(&kept)).await.assert_ok();
    app.travel(days(399));
    let asking = phone(&app, &mari, Some("Asking")).await;

    let check = async || -> laravel::Result<()> {
        assert!(!signed_in(&app, &left).await);
        assert_eq!(listed(&app, &asking).await.len(), 2);
        app.delete(format!("/api/sign-ins/{id}"))
            .token(&asking)
            .await
            .assert_status(404);

        Ok(())
    };
    check().await?;
    assert_eq!(browsers_of(&mari).await?, 2, "nothing has removed the row yet");

    app.tick("unused-sign-ins").await?;

    assert_eq!(browsers_of(&mari).await?, 1);
    check().await?;
    comes_back(&app, &cookie_of(&kept)).await.assert_ok();

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The queries are served by their indexes
// ---------------------------------------------------------------------------------------------

/// The plan the database chooses for an `EXPLAIN` query, one line per row.
macro_rules! plan {
    ($sql:literal) => {
        db::query!($sql).select_as::<String>().await?.join("\n")
    };
}

#[laravel::test]
async fn the_list_and_the_prune_are_served_by_their_indexes(_app: Application) -> laravel::Result<()> {
    // Enough rows that reading the table would cost more than the index: 2,000 accounts with ten tokens each, of
    // which one in two hundred is old enough to prune.
    db::query!(
        "INSERT INTO users (name, username, email, password, created_at, updated_at) \
         SELECT 'Person ' || n, 'p' || n, 'p' || n || '@example.com', 'x', now(), now() FROM generate_series(1, 2000) n"
    )
    .insert()
    .await?;
    db::query!(
        "INSERT INTO api_tokens (user_id, token_hash, last_used_at, created_at, updated_at) \
         SELECT u.id, encode(sha256(convert_to('t' || u.id || '-' || k, 'UTF8')), 'hex'), \
                CASE WHEN k % 2 = 0 THEN now() END, \
                now() - CASE WHEN (u.id * 10 + k) % 200 = 1 THEN interval '500 days' ELSE interval '1 day' END, now() \
         FROM users u, generate_series(1, 10) k"
    )
    .insert()
    .await?;
    db::query!("ANALYZE api_tokens").statement().await?;

    let list = plan!(
        "EXPLAIN SELECT * FROM api_tokens WHERE (last_used_at > now() - interval '400 days' OR (last_used_at IS NULL \
         AND created_at > now() - interval '400 days')) AND user_id = 1500"
    );
    assert!(list.contains("api_tokens_user_id_index"), "{list}");
    let prune =
        plan!("EXPLAIN DELETE FROM api_tokens WHERE COALESCE(last_used_at, created_at) <= now() - interval '400 days'");
    assert!(prune.contains("api_tokens_last_use"), "{prune}");

    // Browsers: one signed-in request reads by the primary key, a returning one by the token's unique index.
    db::query!(
        "INSERT INTO browser_sign_ins (user_id, token_hash, last_used_at, created_at, updated_at) \
         SELECT u.id, encode(sha256(convert_to('b' || u.id || '-' || k, 'UTF8')), 'hex'), \
                now() - CASE WHEN (u.id * 10 + k) % 200 = 1 THEN interval '500 days' ELSE interval '1 day' END, \
                now(), now() \
         FROM users u, generate_series(1, 10) k"
    )
    .insert()
    .await?;
    db::query!("ANALYZE browser_sign_ins").statement().await?;
    let session = plan!(
        "EXPLAIN SELECT * FROM browser_sign_ins WHERE last_used_at > now() - interval '400 days' AND id = 15000 \
         AND user_id = 1500"
    );
    assert!(session.contains("browser_sign_ins_pkey"), "{session}");
    let cookie = plan!(
        "EXPLAIN SELECT * FROM browser_sign_ins WHERE last_used_at > now() - interval '400 days' AND token_hash = 'x' \
         AND user_id = 1500"
    );
    assert!(cookie.contains("browser_sign_ins_token_hash_unique"), "{cookie}");
    let list = plan!(
        "EXPLAIN SELECT * FROM browser_sign_ins WHERE last_used_at > now() - interval '400 days' AND user_id = 1500"
    );
    assert!(list.contains("browser_sign_ins_user_id_index"), "{list}");
    let prune = plan!("EXPLAIN DELETE FROM browser_sign_ins WHERE last_used_at <= now() - interval '400 days'");
    assert!(prune.contains("browser_sign_ins_last_used_at_index"), "{prune}");

    Ok(())
}
