//! Delivery to synthetic accounts after public sign-up and after a new incoming request.
mod support;

use app::account_mail::SendAccountNotice;
use app::mail::{AccountNotice, Change, SecurityMail, VerifyEmail};
use app::models::Friendship;
use app::support::Locale;
use laravel::testing::prelude::*;
use laravel::{db, mail, queue};
use serde_json::json;
use support::people::{MOUNTS, Mount, Site, test_password};

const SITE: &str = "http://localhost:8159";

/// Exercise the real SMTP selection with a fake transport and synchronous queue.
fn mail_app() -> Application {
    site("")
}

/// The same with an address to write to.
fn with_contact() -> Application {
    site("kontakt@example.com")
}

fn site(contact: &str) -> Application {
    app::testing::configure()
        .with_envs([
            ("APP_URL", SITE),
            ("MAIL_MAILER", "smtp"),
            ("MAIL_HOST", "127.0.0.1"),
            ("MAIL_PORT", "1"),
            ("FRIEND_MAIL_DEMO", "false"),
            ("CONTACT_EMAIL", contact),
        ])
        .create()
}

/// Somebody else has the account, and its owner cannot get in. The notice says where to write.
#[laravel::test(app=with_contact)]
async fn a_security_notice_says_where_to_write_for_help(_app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    mail::to("walker@example.test")
        .queue(SecurityMail {
            locale: Locale::Nn,
            change: Change::PasswordChanged,
        })
        .await?;
    let messages = mail.queued::<SecurityMail>();
    let (html, text) = (messages[0].html().unwrap(), messages[0].text().unwrap());
    assert!(html.contains("href=\"mailto:kontakt@example.com\""));
    assert!(text.contains("kontakt@example.com"));
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn public_sign_up_welcomes_the_new_walker_once_in_their_language(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    for (index, locale) in Locale::ALL.into_iter().enumerate() {
        let handle = format!("hiker_{}", locale.code());
        let address = format!("{handle}@example.com");
        let fields = [
            ("name", "Walker"),
            ("username", &handle),
            ("email", &address),
            ("password", test_password()),
        ];
        let path = locale.path("/register");
        let page = locale.path("/opprett-konto");
        app.post(&path)
            .form(fields)
            .await
            .assert_redirect_to(locale.path("/profil"));
        app.post(&path).from(&page).form(fields).await.assert_redirect_to(&page);
        let sent = mail.sent::<AccountNotice>();
        assert_eq!(sent.len(), index + 1);
        let welcome = sent.last().unwrap();
        assert!(support::mail_layout::pictures(welcome, "trailhead.jpg").is_empty());
        assert!(welcome.has_to(address.as_str()));
        assert_eq!(welcome.subject(), locale.t("mail.welcome.subject"));
        let link = format!("{SITE}{}", locale.path("/kart"));
        for part in [welcome.html().unwrap(), welcome.text().unwrap()] {
            assert!(part.contains(&link));
            assert!(part.contains(locale.t("mail.welcome.button")));
            assert!(!part.contains(test_password()));
        }
    }
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn only_a_new_pending_request_mails_the_addressee_on_either_mount(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    for (index, mount) in MOUNTS.into_iter().enumerate() {
        let site = Site::on(&app, mount);
        let asker = site.person("sender").await?;
        let walker = site.person("recipient").await?;
        app.post("/es/login")
            .form([("email", walker.user.email.as_str()), ("password", test_password())])
            .await
            .assert_redirect_to("/es/profil");
        let request = json!({"username":walker.username()});
        site.post(&asker, "/friends", request.clone()).await.assert_status(201);
        site.post(&asker, "/friends", request).await.assert_ok();
        site.post(&walker, "/friends", json!({"username":asker.username()}))
            .await
            .assert_status(201);
        let sent = mail.sent::<AccountNotice>();
        assert_eq!(sent.len(), index + 1);
        let notice = sent.last().unwrap();
        assert!(support::mail_layout::pictures(notice, "trailhead.jpg").is_empty());
        assert!(notice.has_to(walker.user.email.as_str()));
        assert_eq!(notice.subject(), Locale::Es.t("mail.request.subject"));
        for part in [notice.html().unwrap(), notice.text().unwrap()] {
            assert!(part.contains(&format!("{SITE}/es/venner")));
            assert!(!part.contains(&asker.user.email));
            assert!(!part.contains(asker.username()));
        }
    }
    Ok(())
}

fn registration() -> serde_json::Value {
    json!({"name":"New Walker","username":"new_walker","email":"walker@example.com","password":test_password(),"device":"Test phone"})
}

#[laravel::test(app=mail_app)]
async fn app_registration_uses_bokmal_and_a_rejected_registration_never_mails(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    app.post("/api/auth/register")
        .json(registration())
        .await
        .assert_status(201);
    app.post("/api/auth/register")
        .json(registration())
        .await
        .assert_status(422);
    mail.assert_sent_times::<AccountNotice>(1);
    mail.assert_sent_where::<AccountNotice>(|welcome| {
        welcome.has_to("walker@example.com")
            && welcome.subject() == Locale::Nb.t("mail.welcome.subject")
            && welcome.text().unwrap().contains(&format!("{SITE}/kart"))
    });
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn delivery_drops_stale_requests_and_uses_only_the_current_address(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let queue = queue::fake();
    let site = Site::on(&app, Mount::Account);
    let sender = site.person("sender").await?;
    for change in ["cancel", "accept", "block", "closed", "deleted", "changed"] {
        let recipient = site.person(change).await?;
        let asked = site
            .post(&sender, "/friends", json!({"username":recipient.username()}))
            .await;
        asked.assert_status(201);
        let id = asked.json()["friendship"]["id"].as_u64().unwrap();
        let uid = recipient.id();
        match change {
            "cancel" => {
                site.delete(&sender, &format!("/friends/{id}")).await.assert_status(204);
                // The new request must not revive the first job.
                site.post(&sender, "/friends", json!({"username":recipient.username()}))
                    .await
                    .assert_status(201);
            }
            "accept" => {
                site.post(&recipient, &format!("/friends/{id}/accept"), json!({}))
                    .await
                    .assert_ok();
            }
            "block" => {
                site.post(&sender, "/blocks", json!({"username":recipient.username()}))
                    .await
                    .assert_status(201);
            }
            "closed" => {
                db::query!("UPDATE users SET accept_friend_requests=false WHERE id={uid}")
                    .statement()
                    .await?;
            }
            "deleted" => recipient.user.erase().await?,
            "changed" => {
                db::query!("UPDATE users SET email='new_address@example.com' WHERE id={uid}")
                    .statement()
                    .await?;
            }
            _ => unreachable!(),
        }
    }
    queue.assert_pushed_times::<SendAccountNotice>(7);
    for pushed in queue.pushed::<SendAccountNotice>() {
        app.job(pushed.job().clone()).await.assert_succeeded();
    }
    mail.assert_sent_times::<AccountNotice>(2);
    mail.assert_sent_to::<AccountNotice>("cancel_web@example.com");
    mail.assert_sent_to::<AccountNotice>("new_address@example.com");
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn rollback_and_refusal_never_queue_requests(app: Application) -> laravel::Result<()> {
    let queue = queue::fake();
    let site = Site::on(&app, Mount::Api);
    let a = site.person("sender").await?;
    let b = site.person("recipient").await?;
    site.post(&a, "/friends", json!({"username":"missing_friend"}))
        .await
        .assert_status(422);
    let rollback = db::transaction(async |_| {
        Friendship::ask(&a.user, b.username()).await?;
        Err::<(), _>(laravel::Error::msg("synthetic rollback"))
    })
    .await;
    assert!(rollback.unwrap_err().to_string().contains("synthetic rollback"));
    queue.assert_not_pushed::<SendAccountNotice>();
    Ok(())
}

#[laravel::test]
async fn the_log_mailer_queues_no_personal_mail(app: Application) -> laravel::Result<()> {
    let queue = queue::fake();
    app.post("/api/auth/register")
        .json(registration())
        .await
        .assert_status(201);
    let site = Site::on(&app, Mount::Api);
    let sender = site.person("sender").await?;
    site.post(&sender, "/friends", json!({"username":"new_walker"}))
        .await
        .assert_status(201);
    queue.assert_not_pushed::<SendAccountNotice>();
    Ok(())
}

#[laravel::test(app=mail_app)]
async fn codes_and_security_notices_work_without_pictures_in_every_language(_app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    for locale in Locale::ALL {
        let code = "W81m0aIZ";
        mail::to("walker@example.test")
            .queue(VerifyEmail {
                locale,
                code: code.into(),
            })
            .await?;
        let messages = mail.queued::<VerifyEmail>();
        let message = messages.last().unwrap();
        assert!(support::mail_layout::pictures(message, "trailhead.jpg").is_empty());
        for body in [message.html().unwrap(), message.text().unwrap()] {
            assert_eq!(body.matches(code).count(), 1);
            assert!(body.contains(locale.t("mail.verify.note")));
        }
        for (change, key) in [
            (Change::SignIn, "mail.security.sign_in"),
            (Change::PasskeyAdded, "mail.security.passkey_added"),
            (Change::PasswordChanged, "mail.security.password_changed"),
            (Change::PasswordReset, "mail.security.password_reset"),
            (Change::EmailChanged, "mail.security.email_changed"),
        ] {
            mail::to("walker@example.test")
                .queue(SecurityMail { locale, change })
                .await?;
            let messages = mail.queued::<SecurityMail>();
            let message = messages.last().unwrap();
            assert!(support::mail_layout::pictures(message, "trailhead.jpg").is_empty());
            for body in [message.html().unwrap(), message.text().unwrap()] {
                assert!(body.contains(locale.t(key)));
                assert!(body.contains(locale.t("mail.security.note")));
                assert!(!body.contains("mailto:"));
            }
        }
    }
    Ok(())
}
