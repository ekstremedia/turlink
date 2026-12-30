//! The accounts every developer's own site has: a test user, and the developer as an administrator.
//!
//! ```shell
//! turlink-web dev:accounts          # make them
//! turlink-web dev:accounts --list   # show every account of this site, with the passwords that .env knows
//! ```
//!
//! `make worktree`, `make site`, the Docker stack's start, `make deploy` of that stack and `make fresh` run it. The
//! accounts are in `.env` (`config::local_accounts`), and one that is not filled in is not made. **Never on
//! production:** see [`refusal`].

use std::path::Path;

use laravel::config::Section;
use laravel::config::database::{ConnectionConfig, Source};
use laravel::console::{Console, command};
use laravel::hash;
use laravel::model::create;

use super::admins::{self, Change};
use crate::config::developer::Developer;
use crate::config::local_accounts::{LocalAccount, LocalAccounts};
use crate::models::User;
use crate::rules::is_username;
use crate::support::dev_site;

/// Only the machine that runs the live site has this file (`native_config` in `bin/lib/workspace.sh`).
const LIVE_SITE: &str = "/etc/supervisor/conf.d/turlink-web.conf";

/// Make the test user and the administrator of .env, on a developer's own machine only.
///
/// An account that is there already keeps its password and all it has. The output names neither of them, unless a
/// person asks for the list.
#[command("dev:accounts")]
pub async fn create_accounts(
    /// Show the accounts of this site and the passwords in .env, and make none.
    #[arg(long)]
    list: bool,
    accounts: Section<LocalAccounts>,
    developer: Section<Developer>,
    console: &mut Console,
) -> laravel::Result<u8> {
    let config = laravel::config();
    let database = config.database.connections.get(&config.database.default);
    if let Some(reason) = refusal(
        &developer.environment,
        &config.app.url,
        database,
        Path::new(LIVE_SITE).exists(),
    ) {
        let what = if list { "shown" } else { "made" };
        console.error(format!("No account is {what} here: {reason}."));

        return Ok(1);
    }
    if list {
        return show(&accounts, console).await;
    }

    let tester = ensure("The test user", "TEST_USER_", accounts.tester.as_ref(), false, console).await?;
    let administrator = ensure(
        "The administrator",
        "TEST_ADMIN_",
        accounts.administrator.as_ref(),
        true,
        console,
    )
    .await?;

    Ok(u8::from(!(tester && administrator)))
}

/// Every account, oldest first. The database has only hashes, so a password is shown when the one in `.env` opens it.
async fn show(accounts: &LocalAccounts, console: &mut Console) -> laravel::Result<u8> {
    let configured = [&accounts.tester, &accounts.administrator];
    for user in User::query().order_by(User::id.asc()).get().await? {
        let ours = configured
            .iter()
            .filter_map(|account| account.as_ref())
            .find(|account| account.username == user.username);
        let password = match ours {
            Some(account) if hash::check(&account.password, &user.password).await => account.password.as_str(),
            Some(_) => "(not the one in .env)",
            None => "(not in .env)",
        };
        let role = if user.is_admin { "admin" } else { "user" };
        console.line(format!("{role:<6} {:<24} {:<32} {password}", user.username, user.email));
    }

    Ok(0)
}

/// Why this is not a developer's own site, or `None` when it is. Each reason alone is enough, so that one setting
/// copied from production, or one forgotten there, cannot put a known password on the live site.
fn refusal(
    environment: &str,
    app_url: &str,
    database: Option<&ConnectionConfig>,
    beside_live_site: bool,
) -> Option<&'static str> {
    if beside_live_site {
        return Some("this machine runs the live site");
    }
    let origin = app_url.trim_end_matches('/');
    if dev_site::port(environment, origin, origin.strip_prefix("http://")).is_none() {
        return Some("APP_ENV and APP_URL are not those of a local site");
    }
    if !database.is_some_and(is_local) {
        return Some("the database is on another machine");
    }

    None
}

/// Whether everything is written to a database on this machine, or to the one of the Docker stack.
fn is_local(connection: &ConnectionConfig) -> bool {
    let Source::Url(url) = &connection.source else {
        return false;
    };
    let Some((_, rest)) = url.split_once("://") else {
        return false;
    };
    let (address, parameters) = rest.split_once('?').unwrap_or((rest, ""));
    let authority = address.split('/').next().unwrap_or_default();
    let host = authority.rsplit('@').next().unwrap_or_default();
    let name = host.rsplit_once(':').map_or(host, |(name, _)| name);

    // A `host` or `hostaddr` among the parameters wins over the one in front.
    connection.write.is_none()
        && !parameters.contains("host")
        && matches!(name, "localhost" | "127.0.0.1" | "[::1]" | "postgres")
}

/// Makes the account unless it is there, and says what became of it. `false` when it is asked for and could not be had.
async fn ensure(
    who: &str,
    settings: &str,
    account: Option<&LocalAccount>,
    is_admin: bool,
    console: &mut Console,
) -> laravel::Result<bool> {
    let Some(account) = account else {
        console.info(format!(
            "{who} is not made: fill in the four {settings}… lines of .env."
        ));

        return Ok(true);
    };
    if !is_username(&account.username) {
        console.error(format!(
            "{who} is not made: {settings}USERNAME takes 3 to 24 of a-z, 0-9 and _."
        ));

        return Ok(false);
    }

    if let Some(user) = User::query()
        .filter(User::username.eq(&account.username))
        .first()
        .await?
    {
        if is_admin && !user.is_admin && !matches!(admins::change(&account.username, true).await?, Change::Made) {
            console.error(format!("{who} is banned, and is not made an administrator."));

            return Ok(false);
        }
        console.info(format!("{who} is there already, with the password it had."));

        return Ok(true);
    }
    if User::query().filter(User::email.eq(&account.email)).exists().await? {
        console.error(format!(
            "{who} is not made: another account has the address in {settings}EMAIL."
        ));

        return Ok(false);
    }

    create!(User {
        name: &account.name,
        username: &account.username,
        email: &account.email,
        email_verified_at: laravel::now(),
        password: &account.password,
        is_admin,
    })
    .await?;
    console.success(format!("{who} is made."));

    Ok(true)
}

#[cfg(test)]
mod tests {
    use laravel::config::database::Endpoint;

    use super::*;

    const LOCAL: &str = "postgres://turlink:secret@127.0.0.1:5440/turlink";

    #[test]
    fn only_a_local_site_with_a_local_database_gets_accounts() {
        let database = |url: &str| ConnectionConfig::new(url);
        for (environment, app_url, url) in [
            ("local", "http://localhost:8150", LOCAL),
            ("development", "http://127.0.0.1:8150/", LOCAL),
            // The Docker stack's own.
            (
                "local",
                "http://localhost:8140",
                "postgres://turlink:secret@postgres:5432/turlink",
            ),
            (
                "local",
                "http://localhost:8140",
                "postgres://postgres@localhost/laravel",
            ),
            ("local", "http://localhost:8140", "postgres://u:p@[::1]:5432/turlink"),
        ] {
            assert_eq!(
                refusal(environment, app_url, Some(&database(url)), false),
                None,
                "{app_url} {url}"
            );
        }

        for (environment, app_url, url) in [
            ("production", "https://turlink.no", LOCAL),
            ("production", "http://localhost:8150", LOCAL),
            ("staging", "http://localhost:8150", LOCAL),
            ("local", "https://turlink.no", LOCAL),
            (
                "local",
                "http://localhost:8150",
                "postgres://u:p@db.example.org/turlink",
            ),
            (
                "local",
                "http://localhost:8150",
                "postgres://127.0.0.1:x@db.example.org:5432/turlink",
            ),
            (
                "local",
                "http://localhost:8150",
                "postgres://u:p@localhost/turlink?host=db.example.org",
            ),
            ("local", "http://localhost:8150", "turlink"),
        ] {
            assert!(
                refusal(environment, app_url, Some(&database(url)), false).is_some(),
                "{environment} {app_url} {url}"
            );
        }

        let elsewhere = database(LOCAL).write(Endpoint::new("postgres://u:p@db.example.org/turlink"));
        assert!(refusal("local", "http://localhost:8150", Some(&elsewhere), false).is_some());
        assert!(refusal("local", "http://localhost:8150", None, false).is_some());
    }

    /// A development checkout on the server has local settings, and could name the live database.
    #[test]
    fn the_machine_of_the_live_site_never_gets_accounts() {
        let database = ConnectionConfig::new(LOCAL);
        assert!(refusal("local", "http://localhost:8150", Some(&database), true).is_some());
    }
}
