//! The mail configuration: the framework's own (`MAIL_MAILER`, `MAIL_FROM_*`, the Resend and SES
//! mailers) plus an `smtp` mailer, read from the classic Laravel names so an existing `.env` carries over.
//! The framework has no SMTP transport (its `docs/mail.md`); [`crate::support::smtp`] is ours and this is
//! its settings.
//!
//! | Variable | Meaning | Default |
//! | --- | --- | --- |
//! | `MAIL_MAILER` | the default mailer; `smtp` sends through the server below | `log` (writes to the log) |
//! | `MAIL_HOST` | the SMTP server; required when the default mailer is `smtp` | none |
//! | `MAIL_PORT` | its port | 465 for `ssl`, 587 for `tls`, 25 otherwise |
//! | `MAIL_USERNAME`, `MAIL_PASSWORD` | the login, used only when the username is set | no login |
//! | `MAIL_ENCRYPTION` | `ssl`, `tls`, `none` or empty (below) | `STARTTLS` if offered |
//! | `MAIL_TIMEOUT` | seconds one send may take, and each step of it (connect, each command) | 15 |
//!
//! `MAIL_ENCRYPTION` has four meanings. `ssl` is TLS from the first byte. `tls` starts plain and upgrades with
//! `STARTTLS`, and it is an error when the server does not offer that. `none` is no TLS at all, on purpose, for a
//! local catcher. Empty, `null` or unset is `STARTTLS` when the server offers it, and plain text only when it does
//! not and there is no login.
//!
//! `MAIL_PASSWORD` never crosses an unencrypted connection unless `MAIL_ENCRYPTION=none` says so: lettre
//! would send `AUTH` over whatever connection it ended up with, so with a username set, an unset
//! `MAIL_ENCRYPTION` is treated as `tls`. A downgrade (a server that hides `STARTTLS`) then fails the send
//! instead of leaking the password. The rule needs no list of "local" hosts, which a name can lie about.
//!
//! A bad value stops the application at startup (the framework lists every problem at once), and so does
//! a missing `MAIL_HOST` when `smtp` is the default mailer. When another mailer is the default, `smtp`
//! stays defined (`mail::mailer("smtp")`) and a missing host fails the first send through it, naming the
//! variable, so a developer's `.env` without mail settings still boots.

use std::fmt;
use std::num::{NonZeroU16, NonZeroU64};
use std::str::FromStr;
use std::time::Duration;

use laravel::config::mail::{Mail, MailerConfig};
use laravel::config::{self, Env};

/// The default for [`Smtp::timeout`], in seconds: long enough for a slow relay, short enough that a dead
/// one does not hold a request or a queue worker for a minute.
const DEFAULT_TIMEOUT_SECONDS: u64 = 15;

/// The framework's mail section with the `smtp` mailer added.
#[config::section]
pub fn mail(env: &Env) -> Mail {
    let mut mail = Mail::from_env(env);
    let smtp = Smtp::from_env(env, mail.default.eq_ignore_ascii_case("smtp"));
    mail.add_mailer("smtp", MailerConfig::custom("smtp").settings(smtp));

    mail.add_mailer("friend-demo", MailerConfig::custom("friend-demo"));
    mail
}

/// How the connection to the SMTP server is protected (`MAIL_ENCRYPTION`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encryption {
    /// Unset, empty or `null`: `STARTTLS` when the server offers it, plain text only when it does not.
    /// The login is the exception, which is only ever sent over an encrypted connection: with
    /// `MAIL_USERNAME` set this behaves as [`StartTls`](Self::StartTls). Without a login a downgrade
    /// costs the mail's privacy but no password, which is how an unconfigured relay has always worked.
    Opportunistic,
    /// `none`: no TLS at all, on purpose, for a catcher on the same machine or network (the Docker stack's
    /// Mailpit), where the login is only a tag. Never for the internet: it sends `MAIL_PASSWORD` in the clear.
    None,
    /// `tls`: a plain connection that must upgrade with `STARTTLS` (usually port 587). A server that does
    /// not offer it is an error: the mail is never sent in the clear instead.
    StartTls,
    /// `ssl`: TLS from the first byte (usually port 465).
    Implicit,
}

impl Encryption {
    /// The port the protocol uses when `MAIL_PORT` is not set.
    pub const fn default_port(self) -> u16 {
        match self {
            Self::Opportunistic | Self::None => 25,
            Self::StartTls => 587,
            Self::Implicit => 465,
        }
    }
}

impl FromStr for Encryption {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.to_ascii_lowercase().as_str() {
            "tls" => Ok(Self::StartTls),
            "ssl" => Ok(Self::Implicit),
            "none" => Ok(Self::None),
            _ => Err(
                "it must be `tls` (STARTTLS), `ssl` (TLS from the start), `none` (plain text, for a local \
                      catcher), or empty to use STARTTLS when the server offers it"
                    .into(),
            ),
        }
    }
}

/// The settings of the `smtp` mailer. Its `Debug` leaves the password out.
#[derive(Clone, PartialEq, Eq)]
pub struct Smtp {
    /// The server, or `None` when `MAIL_HOST` is not set (a send then fails, naming the variable).
    pub host: Option<String>,
    /// The server's port.
    pub port: u16,
    /// How the connection is protected.
    pub encryption: Encryption,
    /// The login, sent only when `MAIL_USERNAME` is set: `(username, password)`. An unset password is
    /// empty, as some catchers want a username and take any password.
    pub credentials: Option<(String, String)>,
    /// How long one send may take, and each step of it.
    pub timeout: Duration,
}

impl Smtp {
    /// Reads the `MAIL_*` variables. `required` makes a missing `MAIL_HOST` a startup problem; it is set
    /// when `smtp` is the default mailer, where the application could never send.
    pub fn from_env(env: &Env, required: bool) -> Self {
        let encryption = env
            .get::<Encryption>("MAIL_ENCRYPTION")
            .unwrap_or(Encryption::Opportunistic);
        let host = if required {
            Some(env.require::<Host>("MAIL_HOST"))
        } else {
            env.get::<Host>("MAIL_HOST")
        };

        Self {
            host: host.map(|Host(host)| host).filter(|host| !host.is_empty()),
            port: env
                .get::<NonZeroU16>("MAIL_PORT")
                .map_or(encryption.default_port(), NonZeroU16::get),
            encryption,
            credentials: env
                .get::<String>("MAIL_USERNAME")
                .map(|username| (username, env.get("MAIL_PASSWORD").unwrap_or_default())),
            timeout: Duration::from_secs(
                env.get::<NonZeroU64>("MAIL_TIMEOUT")
                    .map_or(DEFAULT_TIMEOUT_SECONDS, NonZeroU64::get),
            ),
        }
    }
}

/// `MAIL_HOST`: a name or an address. A URL, a `user@` or a space is a mistake that the SMTP client would
/// only report as "could not connect"; parsing it as a type lets the framework list it at startup.
#[derive(Default)]
struct Host(String);

impl FromStr for Host {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        if value.contains(|c: char| c.is_whitespace() || c == '/' || c == '@') {
            return Err("it must be a host name or an address, without a scheme, a path or a login");
        }

        Ok(Self(value.to_owned()))
    }
}

impl fmt::Debug for Smtp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Smtp")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("encryption", &self.encryption)
            .field("username", &self.credentials.as_ref().map(|(username, _)| username))
            .field("password", &self.credentials.as_ref().map(|_| "[redacted]"))
            .field("timeout", &self.timeout)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(vars: &[(&str, &str)], required: bool) -> (Smtp, Result<(), String>) {
        let env = Env::from_iter(vars.iter().copied());
        let smtp = Smtp::from_env(&env, required);

        (smtp, env.validate().map_err(|error| error.to_string()))
    }

    #[test]
    fn nothing_set_is_opportunistic_starttls_on_port_25_without_a_login() {
        let (smtp, valid) = read(&[], false);

        assert!(valid.is_ok());
        assert_eq!(smtp.host, None);
        assert_eq!(smtp.encryption, Encryption::Opportunistic);
        assert_eq!(smtp.port, 25);
        assert_eq!(smtp.credentials, None);
        assert_eq!(smtp.timeout, Duration::from_secs(15));
    }

    #[test]
    fn the_encryption_names_are_tls_ssl_none_and_unset() {
        let encryption = |value| read(&[("MAIL_ENCRYPTION", value)], false).0;

        assert_eq!(encryption("tls").encryption, Encryption::StartTls);
        assert_eq!(encryption("TLS").encryption, Encryption::StartTls);
        assert_eq!(encryption("ssl").encryption, Encryption::Implicit);
        assert_eq!(encryption("none").encryption, Encryption::None);
        // Laravel's own `.env` files say `null`; an empty value counts as unset. Neither means "no TLS":
        // only the explicit `none` does.
        assert_eq!(encryption("null").encryption, Encryption::Opportunistic);
        assert_eq!(encryption("").encryption, Encryption::Opportunistic);
    }

    #[test]
    fn the_port_follows_the_encryption_unless_it_is_set() {
        let port = |vars: &[(&str, &str)]| read(vars, false).0.port;

        assert_eq!(port(&[("MAIL_ENCRYPTION", "tls")]), 587);
        assert_eq!(port(&[("MAIL_ENCRYPTION", "ssl")]), 465);
        assert_eq!(port(&[("MAIL_ENCRYPTION", "none")]), 25);
        assert_eq!(port(&[("MAIL_ENCRYPTION", "ssl"), ("MAIL_PORT", "2525")]), 2525);
        assert_eq!(port(&[("MAIL_PORT", "1025")]), 1025);
    }

    #[test]
    fn credentials_exist_only_when_a_username_is_set() {
        let (smtp, _) = read(&[("MAIL_USERNAME", "turlink"), ("MAIL_PASSWORD", "hunter2")], false);
        assert_eq!(smtp.credentials, Some(("turlink".into(), "hunter2".into())));

        let (smtp, _) = read(&[("MAIL_USERNAME", "turlink")], false);
        assert_eq!(smtp.credentials, Some(("turlink".into(), String::new())));

        // A password alone is no login.
        let (smtp, _) = read(&[("MAIL_PASSWORD", "hunter2")], false);
        assert_eq!(smtp.credentials, None);
    }

    #[test]
    fn a_bad_value_is_refused_with_its_name_and_never_falls_back() {
        for (name, value) in [
            ("MAIL_ENCRYPTION", "starttls"),
            ("MAIL_ENCRYPTION", "yes"),
            ("MAIL_PORT", "0"),
            ("MAIL_PORT", "smtp"),
            ("MAIL_PORT", "70000"),
            ("MAIL_TIMEOUT", "0"),
            ("MAIL_TIMEOUT", "soon"),
            ("MAIL_HOST", "smtp://mail.example.test"),
            ("MAIL_HOST", "mail.example.test/relay"),
            ("MAIL_HOST", "user@mail.example.test"),
            ("MAIL_HOST", "mail example"),
        ] {
            let (_, valid) = read(&[(name, value)], false);
            let error = valid.expect_err(&format!("{name}={value} must be refused"));

            assert!(error.contains(name), "{error}");
        }
    }

    #[test]
    fn a_missing_host_is_a_startup_problem_only_when_smtp_is_the_default_mailer() {
        assert!(read(&[], false).1.is_ok());

        let error = read(&[], true).1.expect_err("smtp as the default mailer needs a host");
        assert!(error.contains("MAIL_HOST"), "{error}");
        assert!(read(&[("MAIL_HOST", "mail.example.test")], true).1.is_ok());
    }

    #[test]
    fn the_default_mailer_stays_log_and_smtp_is_defined_beside_it() {
        let mail = super::mail(&Env::from_iter([("MAIL_HOST", "mail.example.test")]));

        assert_eq!(mail.default, "log");
        assert!(matches!(mail.mailers.get("smtp"), Some(MailerConfig::Custom(_))));
        assert!(matches!(mail.mailers.get("log"), Some(MailerConfig::Log)));
    }

    #[test]
    fn the_password_is_never_in_the_debug_output() {
        let (smtp, _) = read(&[("MAIL_USERNAME", "turlink"), ("MAIL_PASSWORD", "hunter2")], false);
        let shown = format!("{smtp:?}");

        assert!(!shown.contains("hunter2"), "{shown}");
        assert!(shown.contains("turlink"));
    }
}
