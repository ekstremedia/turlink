//! The accounts every developer's own site has: a test user, a friend for it, and the developer as an administrator.
//!
//! ```shell
//! turlink-web dev:accounts          # make them
//! turlink-web dev:accounts --list   # show every account of this site, with the passwords it knows
//! ```
//!
//! `make worktree`, `make site`, the Docker stack's start, `make deploy` of that stack and `make fresh` run it. The
//! accounts are in `.env` (`config::local_accounts`), and one that is not filled in is not made. One without a password
//! there gets a random one, kept in [`SAVED`] for the list. **Never on production:** see [`refusal`].

use std::collections::BTreeMap;
use std::io::{ErrorKind, Write as _};
use std::path::{Path, PathBuf};

use laravel::config::Section;
use laravel::config::database::{ConnectionConfig, Source};
use laravel::console::{Console, command, escape_markup};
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

/// The passwords made here, by username, in the checkout. Git ignores it, and only its owner can read it. Not in `.env`,
/// which a worktree's site copies its accounts from: every site has passwords of its own.
const SAVED: &str = ".env.accounts";

/// Make the test users and the administrator of .env, on a developer's own machine only.
///
/// An account that is there already keeps its password and all it has. The output names none of them, unless a person
/// asks for the list.
#[command("dev:accounts")]
pub async fn create_accounts(
    /// Show the accounts of this site and the passwords this site knows, and make none.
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

    let mut passwords = Passwords::read(config.app.base_path.join(SAVED))?;
    let mut all_there = true;
    for (who, account, is_admin) in [
        ("The test user", &accounts.tester, false),
        ("The second test user", &accounts.friend, false),
        ("The administrator", &accounts.administrator, true),
    ] {
        if let Some(account) = account {
            all_there &= ensure(who, account, is_admin, &mut passwords, console).await?;
        }
    }
    for (who, settings, account) in [
        ("The test user", "TEST_USER_", &accounts.tester),
        ("The administrator", "TEST_ADMIN_", &accounts.administrator),
    ] {
        if account.is_none() {
            console.info(format!(
                "{who} is not made: fill in {settings}NAME, {settings}USERNAME and {settings}EMAIL in .env."
            ));
        }
    }

    Ok(u8::from(!all_there))
}

/// The passwords of [`SAVED`].
struct Passwords {
    path: PathBuf,
    saved: BTreeMap<String, String>,
}

impl Passwords {
    fn read(path: PathBuf) -> laravel::Result<Self> {
        let saved = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => return Err(error.into()),
        };

        Ok(Self { path, saved })
    }

    /// What `.env` says, or else what was made for the account here.
    fn of<'a>(&'a self, account: &'a LocalAccount) -> Option<&'a str> {
        let saved = || self.saved.get(&account.username).map(String::as_str);
        account.password.as_deref().or_else(saved)
    }

    /// As [`Self::of`], with a new one when there is none. It is saved before anybody has it, so that an account can
    /// never have a password that was lost.
    fn for_new(&mut self, account: &LocalAccount) -> laravel::Result<String> {
        if let Some(password) = self.of(account) {
            return Ok(password.to_owned());
        }
        let password = User::new_password();
        self.saved.insert(account.username.clone(), password.clone());
        // Moved into place whole. A temporary file is its owner's alone, and Git ignores this name too.
        let directory = self.path.parent().unwrap_or(Path::new("."));
        let mut file = tempfile::Builder::new()
            .prefix(".env.accounts.")
            .tempfile_in(directory)?;
        file.write_all(&serde_json::to_vec_pretty(&self.saved)?)?;
        file.persist(&self.path).map_err(|error| error.error)?;

        Ok(password)
    }
}

/// Every account, oldest first. The database has only hashes, so a password is shown when one that the site knows opens
/// the account.
async fn show(accounts: &LocalAccounts, console: &mut Console) -> laravel::Result<u8> {
    let config = laravel::config();
    let passwords = Passwords::read(config.app.base_path.join(SAVED))?;
    let ours: Vec<&LocalAccount> = [&accounts.tester, &accounts.friend, &accounts.administrator]
        .into_iter()
        .flatten()
        .collect();
    let mut rows = Vec::new();
    for user in User::query().order_by(User::id.asc()).get().await? {
        let mut password = None;
        if let Some(own) = ours.iter().find(|account| account.username == user.username) {
            // Its own first. The second test user had the first one's password until each got its own.
            let others = ours.iter().filter(|account| account.username != user.username);
            for candidate in std::iter::once(own)
                .chain(others)
                .filter_map(|account| passwords.of(account))
            {
                if hash::check(candidate, &user.password).await {
                    password = Some(candidate);
                    break;
                }
            }
        }
        rows.push(Row {
            is_admin: user.is_admin,
            cells: [
                if user.is_admin { "admin" } else { "user" }.into(),
                user.username.to_string(),
                user.email.to_string(),
                password.unwrap_or("unknown").into(),
            ],
            known: password.is_some(),
        });
    }

    console.markup(format!(
        "\n  <options=bold>Accounts</> <fg=zinc-500>on</> <fg=sky-400>{}</>\n",
        escape_markup(&config.app.url)
    ));
    for line in table(&rows) {
        console.markup(line);
    }
    if rows.iter().any(|row| !row.known) {
        console.markup(
            "\n  <fg=zinc-500>The site does not know an unknown password. `turlink-web account:password` with the \
             username makes a new one.</>",
        );
    }
    console.new_line();

    Ok(0)
}

/// One account in the list: its role, username, address and password.
struct Row {
    is_admin: bool,
    cells: [String; 4],
    known: bool,
}

/// The lines of the list, as markup. A password has spaces around it, so that a double-click selects it alone.
fn table(rows: &[Row]) -> Vec<String> {
    const HEADERS: [&str; 4] = ["ROLE", "USERNAME", "EMAIL", "PASSWORD"];
    let widths: [usize; 4] = std::array::from_fn(|column| {
        let cells = rows.iter().map(|row| row.cells[column].chars().count());
        cells.chain([HEADERS[column].len()]).max().unwrap_or_default()
    });
    let rule = |left: &str, middle: &str, right: &str| {
        let bars = widths.map(|width| "─".repeat(width + 2)).join(middle);
        format!("  <fg=zinc-600>{left}{bars}{right}</>")
    };
    let line = |cells: [&str; 4], styles: [&str; 4]| {
        let bar = "<fg=zinc-600>│</>";
        let cells: [String; 4] = std::array::from_fn(|column| {
            // Padded outside the markup, which has no width on the screen.
            let padding = " ".repeat(widths[column] - cells[column].chars().count());
            format!(" <{}>{}</>{padding} ", styles[column], escape_markup(cells[column]))
        });
        format!("  {bar}{}{bar}", cells.join(bar))
    };

    let mut lines = vec![
        rule("╭", "┬", "╮"),
        line(HEADERS, ["fg=zinc-400;options=bold"; 4]),
        rule("├", "┼", "┤"),
    ];
    lines.extend(rows.iter().map(|row| {
        let role = if row.is_admin {
            "fg=amber-400;options=bold"
        } else {
            "fg=sky-400"
        };
        let password = if row.known {
            "fg=emerald-400;options=bold"
        } else {
            "fg=zinc-500"
        };
        line(
            row.cells.each_ref().map(String::as_str),
            [role, "options=bold", "fg=zinc-400", password],
        )
    }));
    lines.push(rule("╰", "┴", "╯"));
    lines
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

/// Makes the account unless it is there, and says what became of it. `false` when it could not be had.
async fn ensure(
    who: &str,
    account: &LocalAccount,
    is_admin: bool,
    passwords: &mut Passwords,
    console: &mut Console,
) -> laravel::Result<bool> {
    if !is_username(&account.username) {
        console.error(format!(
            "{who} is not made: a username takes 3 to 24 of a-z, 0-9 and _."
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
        console.error(format!("{who} is not made: another account has its address."));

        return Ok(false);
    }

    let password = passwords.for_new(account)?;
    create!(User {
        name: &account.name,
        username: &account.username,
        email: &account.email,
        email_verified_at: laravel::now(),
        password: &password,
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
