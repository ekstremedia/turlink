//! `dev:accounts`: the test user and the administrator every developer's own site has (`src/console/local_accounts.rs`).
//! Which sites and databases it refuses is tested beside it.

mod support;

use app::config::developer::Developer;
use app::config::local_accounts::{LocalAccount, LocalAccounts};
use app::models::User;
use laravel::testing::prelude::*;
use serde_json::json;
use support::accounts::{account, other_password, test_password};

fn site(environment: &'static str, with_administrator: bool) -> Application {
    app::testing::configure()
        .with_config(move |config, _| {
            config.section_mut::<Developer>().environment = environment.into();
            config.app.url = "http://localhost:8150".into();
            config.set(LocalAccounts {
                tester: Some(LocalAccount {
                    name: "Test Testesen".into(),
                    username: "testtestesen".into(),
                    email: "test@example.com".into(),
                    password: test_password().into(),
                }),
                administrator: with_administrator.then(|| LocalAccount {
                    name: "Mari Eksempel".into(),
                    username: "mari".into(),
                    email: "mari@example.com".into(),
                    password: other_password().into(),
                }),
            });
        })
        .create()
}

fn local() -> Application {
    site("local", true)
}

fn without_an_administrator() -> Application {
    site("local", false)
}

fn production() -> Application {
    site("production", true)
}

async fn found(username: &str) -> laravel::Result<Option<User>> {
    User::query().filter(User::username.eq(username)).first().await
}

async fn login_status(app: &Application, email: &str, password: &str) -> u16 {
    app.post("/api/auth/login")
        .json(json!({ "email": email, "password": password }))
        .await
        .status()
        .as_u16()
}

#[laravel::test(app = local)]
async fn both_accounts_are_made_once_and_can_sign_in(app: Application) -> laravel::Result<()> {
    let ran = app.command("dev:accounts").await;
    ran.assert_successful()
        .assert_error_output_contains("The test user is made.")
        .assert_error_output_contains("The administrator is made.");
    for private in ["mari", "testtestesen", test_password(), other_password()] {
        assert!(!ran.error_output().contains(private) && !ran.output().contains(private));
    }

    let tester = found("testtestesen").await?.expect("the test user");
    let mari = found("mari").await?.expect("the administrator");
    assert!(!tester.is_admin && mari.is_admin);
    assert!(tester.email_verified_at.is_some() && mari.email_verified_at.is_some());
    assert_eq!(login_status(&app, "test@example.com", test_password()).await, 200);
    assert_eq!(login_status(&app, "mari@example.com", other_password()).await, 200);

    app.command("dev:accounts")
        .await
        .assert_successful()
        .assert_error_output_contains("The administrator is there already");
    assert_eq!(User::query().count().await?, 2);

    Ok(())
}

#[laravel::test(app = local)]
async fn the_list_shows_a_password_only_when_it_opens_the_account(app: Application) -> laravel::Result<()> {
    account("mari").await?;
    account("kari").await?;
    app.command("dev:accounts").await.assert_successful();

    let list = app.command("dev:accounts --list").await;
    list.assert_successful();
    let line = |name: &str| {
        let found = list.output().lines().find(|line| line.contains(name));
        found.expect("a line for the account").to_owned()
    };
    assert!(line(" testtestesen ").starts_with("user") && line(" testtestesen ").ends_with(test_password()));
    assert!(line(" mari ").starts_with("admin") && line(" mari ").ends_with("(not the one in .env)"));
    assert!(line(" kari ").ends_with("(not in .env)"));
    assert!(!list.output().contains(other_password()));

    Ok(())
}

/// The account may be the copy of a real one, with walks: it only becomes an administrator.
#[laravel::test(app = local)]
async fn an_account_that_is_there_keeps_its_password(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;

    app.command("dev:accounts").await.assert_successful();

    let now = User::find(mari.id).await?.expect("the account");
    assert!(now.is_admin);
    assert_eq!(now.password.as_str(), mari.password.as_str());

    Ok(())
}

#[laravel::test(app = local)]
async fn what_cannot_be_made_is_said_and_the_other_is_made(app: Application) -> laravel::Result<()> {
    let mut mari = account("mari").await?;
    mari.ban(None).await?;

    app.command("dev:accounts")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("The administrator is banned");

    assert!(!found("mari").await?.expect("the account").is_admin);
    assert!(found("testtestesen").await?.is_some());

    Ok(())
}

#[laravel::test(app = local)]
async fn an_address_in_use_makes_no_second_account(app: Application) -> laravel::Result<()> {
    let mut kari = account("kari").await?;
    laravel::model::update!(kari {
        email: "mari@example.com"
    })
    .await?;

    app.command("dev:accounts")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("another account has the address in TEST_ADMIN_EMAIL");

    assert!(found("mari").await?.is_none());
    assert!(!found("kari").await?.expect("the account").is_admin);

    Ok(())
}

#[laravel::test(app = without_an_administrator)]
async fn an_account_that_is_not_filled_in_is_not_made(app: Application) -> laravel::Result<()> {
    app.command("dev:accounts")
        .await
        .assert_successful()
        .assert_error_output_contains("The administrator is not made: fill in the four TEST_ADMIN_… lines");

    assert_eq!(User::query().count().await?, 1);

    Ok(())
}

#[laravel::test(app = production)]
async fn production_never_gets_them(app: Application) -> laravel::Result<()> {
    account("mari").await?;

    app.command("dev:accounts")
        .await
        .assert_exit_code(1)
        .assert_error_output_contains("No account is made here");
    let list = app.command("dev:accounts --list").await;
    list.assert_exit_code(1);
    assert!(!list.output().contains("mari"));

    assert_eq!(User::query().count().await?, 1);
    assert!(!found("mari").await?.expect("the account").is_admin);

    Ok(())
}
