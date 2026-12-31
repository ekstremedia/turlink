//! `dev:accounts`: the test users and the administrator every developer's own site has (`src/console/local_accounts.rs`).
//! Which sites and databases it refuses is tested beside it.

mod support;

use app::config::developer::Developer;
use app::config::local_accounts::{LocalAccount, LocalAccounts};
use app::models::User;
use laravel::testing::prelude::*;
use serde_json::json;
use support::accounts::{account, other_password, test_password};

/// A site in a directory of its own, where the passwords it makes are kept.
fn site(environment: &'static str, with_administrator: bool, with_passwords: bool) -> Application {
    let checkout = std::env::temp_dir().join(format!("turlink-accounts-{}", laravel::str::uuid()));
    std::fs::create_dir(&checkout).expect("a directory for the test");
    app::testing::configure()
        .with_config(move |config, _| {
            config.app.base_path = checkout.clone();
            config.section_mut::<Developer>().environment = environment.into();
            config.app.url = "http://localhost:8150".into();
            config.set(LocalAccounts {
                tester: Some(LocalAccount {
                    name: "Test Testesen".into(),
                    username: "testtestesen".into(),
                    email: "test@example.com".into(),
                    password: with_passwords.then(|| test_password().into()),
                }),
                friend: Some(LocalAccount {
                    name: "Venn Vennesen".into(),
                    username: "vennvennesen".into(),
                    email: "venn@example.com".into(),
                    password: None,
                }),
                administrator: with_administrator.then(|| LocalAccount {
                    name: "Mari Eksempel".into(),
                    username: "mari".into(),
                    email: "mari@example.com".into(),
                    password: with_passwords.then(|| other_password().into()),
                }),
            });
        })
        .create()
}

fn local() -> Application {
    site("local", true, true)
}

fn without_an_administrator() -> Application {
    site("local", false, true)
}

fn without_passwords() -> Application {
    site("local", true, false)
}

fn production() -> Application {
    site("production", true, true)
}

/// The cells of one account in the list: role, username, address and password.
fn listed(list: &str, username: &str) -> Vec<String> {
    let line = list.lines().find(|line| line.contains(&format!(" {username} ")));
    let cells = line
        .expect("a line for the account")
        .trim()
        .trim_matches('│')
        .split('│');
    cells.map(|cell| cell.trim().to_owned()).collect()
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
async fn the_accounts_are_made_once_and_can_sign_in(app: Application) -> laravel::Result<()> {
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
    assert_eq!(User::query().count().await?, 3);

    Ok(())
}

#[laravel::test(app = without_passwords)]
async fn an_account_without_a_password_gets_one_that_the_list_shows(app: Application) -> laravel::Result<()> {
    let made = app.command("dev:accounts").await;
    made.assert_successful();
    let list = app.command("dev:accounts --list").await;
    list.assert_successful();
    let accounts = [
        ("user", "testtestesen", "test@example.com"),
        ("user", "vennvennesen", "venn@example.com"),
        ("admin", "mari", "mari@example.com"),
    ];
    let mut passwords = Vec::new();
    for (role, username, email) in accounts {
        let cells = listed(list.output(), username);
        assert_eq!(cells[..3], [role, username, email]);
        let password = cells[3].clone();
        assert!(password.len() == 16 && password.chars().all(|c| c.is_ascii_alphanumeric()));
        assert_eq!(login_status(&app, email, &password).await, 200);
        assert!(!made.output().contains(&password) && !made.error_output().contains(&password));
        assert!(!passwords.contains(&password), "no two accounts share one");
        passwords.push(password);
    }
    assert!(!list.output().contains("unknown"));

    let file = laravel::config().app.base_path.join(".env.accounts");
    let mode = std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&file)?.permissions());
    assert_eq!(mode & 0o777, 0o600);
    app.command("dev:accounts").await.assert_successful();
    assert_eq!(app.command("dev:accounts --list").await.output(), list.output());

    Ok(())
}

/// As on a site from before each account had its own.
#[laravel::test(app = local)]
async fn the_list_finds_the_test_users_password_on_the_second_one(app: Application) -> laravel::Result<()> {
    let mut second = account("vennvennesen").await?;
    laravel::model::update!(second {
        password: laravel::hash::make(test_password()).await?
    })
    .await?;
    app.command("dev:accounts").await.assert_successful();

    let list = app.command("dev:accounts --list").await;
    assert_eq!(listed(list.output(), "vennvennesen")[3], test_password());

    Ok(())
}

#[laravel::test(app = local)]
async fn the_list_shows_a_password_only_when_it_opens_the_account(app: Application) -> laravel::Result<()> {
    let mut mari = account("mari").await?;
    laravel::model::update!(mari {
        password: laravel::hash::make("chosen on the site").await?
    })
    .await?;
    account("kari").await?;
    app.command("dev:accounts").await.assert_successful();

    let list = app.command("dev:accounts --list").await;
    list.assert_successful();
    for heading in ["ROLE", "USERNAME", "EMAIL", "PASSWORD"] {
        assert!(list.output().contains(heading));
    }
    let table = list.output().lines().filter(|line| line.contains(['│', '─']));
    let widths: std::collections::BTreeSet<usize> = table.map(|line| line.chars().count()).collect();
    assert_eq!(widths.len(), 1, "the columns line up");
    assert_eq!(listed(list.output(), "testtestesen")[3], test_password());
    let mari = listed(list.output(), "mari");
    assert_eq!((&*mari[0], &*mari[3]), ("admin", "unknown"));
    assert_eq!(listed(list.output(), "kari")[3], "unknown");
    assert!(list.output().contains("account:password"));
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
        .assert_error_output_contains("The administrator is not made: another account has its address");

    assert!(found("mari").await?.is_none());
    assert!(!found("kari").await?.expect("the account").is_admin);

    Ok(())
}

#[laravel::test(app = without_an_administrator)]
async fn an_account_that_is_not_filled_in_is_not_made(app: Application) -> laravel::Result<()> {
    app.command("dev:accounts")
        .await
        .assert_successful()
        .assert_error_output_contains(
            "The administrator is not made: fill in TEST_ADMIN_NAME, TEST_ADMIN_USERNAME and TEST_ADMIN_EMAIL",
        );

    assert_eq!(User::query().count().await?, 2);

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
