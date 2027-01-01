//! Synthetic browser sessions and a fake mailer. No verification request goes to a real mailbox.

use app::mail::VerifyEmail;
use app::models::User;
use laravel::prelude::*;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::{db, mail};

fn site() -> Application {
    app::testing::configure()
        .with_envs([("SESSION_DRIVER", "database"), ("CACHE_STORE", "database")])
        .create()
}

async fn register(app: &Application) -> TestResponse {
    let session = app
        .post("/register")
        .form([
            ("name", "Example Walker"),
            ("username", "walker"),
            ("email", "walker@example.com"),
            ("password", "several unrelated words"),
        ])
        .await;
    session.assert_redirect_to("/profil");
    session
}

async fn send(app: &Application, session: &TestResponse) -> TestResponse {
    app.post("/nn/profile/email-code").with_cookies_from(session).await
}

async fn confirm(app: &Application, session: &TestResponse, code: &str) -> TestResponse {
    app.post("/en/profile/email-verification")
        .with_cookies_from(session)
        .form([("code", code)])
        .await
}

async fn verified() -> laravel::Result<bool> {
    Ok(User::first_where(User::username.eq("walker"))
        .await?
        .unwrap()
        .email_verified_at
        .is_some())
}

fn code(html: &str) -> &str {
    html.split_once("<strong>")
        .unwrap()
        .1
        .split_once("</strong>")
        .unwrap()
        .0
}

#[laravel::test(app = site)]
async fn verify_once_in_the_requesting_browser_and_keep_the_code_out_of_urls(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let browser = register(&app).await;
    assert!(mail.queued::<VerifyEmail>().is_empty());
    app.post("/profile/email-code")
        .with_cookies_from(&browser)
        .header("X-Expected-Account", "0")
        .await
        .assert_status(412);
    let sent = send(&app, &browser).await;
    sent.assert_redirect_to("/nn/profil");
    let messages = mail.queued::<VerifyEmail>();
    assert_eq!(messages.len(), 1);
    assert!(messages[0].has_to("walker@example.com"));
    let html = messages[0].html().unwrap();
    assert!(html.contains("lang=\"nn\""));
    let secret = code(html);
    assert_eq!(secret.len(), 8);
    assert!(!html.contains(&format!("?code={secret}")));
    app.get("/profil")
        .with_cookies_from(&sent)
        .await
        .assert_inertia()
        .equals("emailVerified", false)
        .equals("verificationPending", true);
    let other = app
        .post("/login")
        .form([("email", "walker@example.com"), ("password", "several unrelated words")])
        .await;
    // Refused on the field, where it stays, and not as a notice that is soon gone.
    for refused in [
        confirm(&app, &other, secret).await,
        confirm(&app, &sent, "wrong").await,
        confirm(&app, &sent, "").await,
    ] {
        refused.assert_invalid_messages(&[("code", "account.error.code")]);
    }
    assert!(!verified().await?);
    let done = confirm(&app, &sent, secret).await;
    done.assert_redirect_to("/en/profil");
    assert!(verified().await?);
    app.get("/profil")
        .with_cookies_from(&done)
        .await
        .assert_inertia()
        .equals("emailVerified", true)
        .equals("verificationPending", false);
    send(&app, &done).await;
    assert_eq!(mail.queued::<VerifyEmail>().len(), 1);
    Ok(())
}

#[laravel::test(app = site)]
async fn codes_expire_are_replaced_and_do_not_follow_a_change_of_address(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let browser = register(&app).await;
    let first = send(&app, &browser).await;
    let second = send(&app, &first).await;
    let messages = mail.queued::<VerifyEmail>();
    confirm(&app, &second, code(messages[0].html().unwrap())).await;
    assert!(!verified().await?);
    app.travel(10.minutes());
    confirm(&app, &second, code(messages[1].html().unwrap())).await;
    assert!(!verified().await?);
    let third = send(&app, &second).await;
    let messages = mail.queued::<VerifyEmail>();
    db::query!("UPDATE users SET email='elsewhere@example.com' WHERE username='walker'")
        .update()
        .await?;
    confirm(&app, &third, code(messages[2].html().unwrap())).await;
    assert!(!verified().await?);
    Ok(())
}

#[laravel::test(app = site)]
async fn limits_apply_across_locales_and_guests_cannot_send_codes(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    app.post("/profile/email-code").await.assert_redirect_to("/logg-inn");
    let browser = register(&app).await;
    for _ in 0..5 {
        send(&app, &browser).await.assert_redirect_to("/nn/profil");
    }
    app.post("/es/profile/email-code")
        .with_cookies_from(&browser)
        .await
        .assert_status(429);
    assert_eq!(mail.queued::<VerifyEmail>().len(), 5);
    Ok(())
}
