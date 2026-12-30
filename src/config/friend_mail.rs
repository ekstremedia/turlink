//! The friend mail demo is available only on the loopback site with an explicit local catcher.

use laravel::config::Env;
use laravel::config::app::{App, Environment};

use super::mail::{Encryption, Smtp};

/// Settings shared by request handlers, the database enqueue trigger and the worker.
#[derive(Debug, laravel::config::Section)]
pub struct FriendMail {
    /// Keep requests off the ordinary transport even when a requested demo fails its safety checks.
    #[env("FRIEND_MAIL_DEMO", default = false)]
    pub(crate) demo_requested: bool,
    #[env(with = local_settings)]
    local: Option<LocalSettings>,
}

#[derive(Debug)]
struct LocalSettings {
    origin: String,
    smtp: Smtp,
}

impl FriendMail {
    /// Whether the demo may enqueue or execute.
    pub fn enabled(&self) -> bool {
        self.local.is_some()
    }

    /// The checked DEV link origin and SMTP settings, never a fallback to the default mailer.
    pub(crate) fn local(&self) -> Option<(&str, &Smtp)> {
        self.local.as_ref().map(|local| (local.origin.as_str(), &local.smtp))
    }
}

/// Use the same approval for database event staging as for handlers and the mail worker.
pub(super) fn enabled(env: &Env) -> bool {
    local_settings(env).is_some()
}

fn local_settings(env: &Env) -> Option<LocalSettings> {
    let app = App::from_env(env);
    let enabled = env.get::<bool>("FRIEND_MAIL_DEMO").unwrap_or(false)
        && matches!(app.env, Environment::Local | Environment::Testing)
        && local_origin(&app.url)
        && env.get::<String>("MAIL_MAILER").as_deref() == Some("smtp");
    let smtp = enabled
        .then(|| Smtp::from_env(env, false))
        .filter(|smtp| local_catcher(env, &app.env, smtp))?;
    Some(LocalSettings { origin: app.url, smtp })
}

fn local_origin(url: &str) -> bool {
    ["http://localhost", "http://127.0.0.1"].into_iter().any(|host| {
        url.strip_prefix(host).is_some_and(|rest| {
            rest.is_empty()
                || rest.strip_prefix(':').is_some_and(|port| {
                    port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok_and(|p| p > 0)
                })
        })
    })
}

fn local_catcher(env: &Env, environment: &Environment, smtp: &Smtp) -> bool {
    smtp.encryption == Encryption::None
        && match smtp.host.as_deref() {
            // A worktree's site runs on the host, beside the catcher that the Docker stack reaches by name.
            Some("127.0.0.1") if *environment == Environment::Local => shared_catcher(smtp),
            Some("127.0.0.1" | "::1") => {
                *environment == Environment::Testing
                    && env.get::<bool>("FRIEND_MAIL_TEST_CATCHER") == Some(true)
                    && env.get::<u16>("MAIL_PORT").is_some_and(|port| port >= 1024)
                    && smtp.credentials.is_none()
            }
            Some("host.docker.internal") => *environment == Environment::Local && shared_catcher(smtp),
            _ => false,
        }
}

/// The developer's one Mailpit, by the port and the made-up login that every site of TurLink uses for it.
fn shared_catcher(smtp: &Smtp) -> bool {
    smtp.port == 1025
        && matches!(&smtp.credentials, Some((user, password)) if user == "turlink" && password == "turlink")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_never_uses_a_production_or_remote_catcher() {
        let allowed = |environment, url, host, port, username, password| {
            local_settings(&Env::from_iter([
                ("APP_ENV", environment),
                ("APP_URL", url),
                ("FRIEND_MAIL_DEMO", "true"),
                ("FRIEND_MAIL_TEST_CATCHER", "true"),
                ("MAIL_MAILER", "smtp"),
                ("MAIL_HOST", host),
                ("MAIL_PORT", port),
                ("MAIL_USERNAME", username),
                ("MAIL_PASSWORD", password),
                ("MAIL_ENCRYPTION", "none"),
            ]))
            .is_some()
        };

        for environment in ["production", "staging"] {
            assert!(!allowed(
                environment,
                "http://localhost:8140",
                "127.0.0.1",
                "51025",
                "",
                ""
            ));
            assert!(!allowed(
                environment,
                "http://localhost:8140",
                "host.docker.internal",
                "1025",
                "turlink",
                "turlink"
            ));
        }
        assert!(!allowed(
            "local",
            "http://localhost:8140",
            "mail.example.test",
            "1025",
            "",
            ""
        ));
        assert!(!allowed(
            "testing",
            "http://localhost:8140@evil.test",
            "127.0.0.1",
            "51025",
            "",
            ""
        ));
        assert!(!allowed(
            "testing",
            "http://localhost:8140",
            "127.0.0.1",
            "51025",
            "ordinary",
            "private"
        ));
        for port in ["", "25", "587"] {
            assert!(!allowed("testing", "http://localhost:8140", "127.0.0.1", port, "", ""));
        }
        assert!(!allowed("local", "http://localhost:8140", "127.0.0.1", "51025", "", ""));
        assert!(!allowed("local", "http://localhost:8150", "127.0.0.1", "1025", "", ""));
        assert!(!allowed(
            "production",
            "http://localhost:8150",
            "127.0.0.1",
            "1025",
            "turlink",
            "turlink"
        ));
        assert!(allowed(
            "local",
            "http://localhost:8150",
            "127.0.0.1",
            "1025",
            "turlink",
            "turlink"
        ));
        assert!(
            local_settings(&Env::from_iter([
                ("APP_ENV", "testing"),
                ("APP_URL", "http://localhost:8140"),
                ("FRIEND_MAIL_DEMO", "true"),
                ("MAIL_MAILER", "smtp"),
                ("MAIL_HOST", "127.0.0.1"),
                ("MAIL_PORT", "51025"),
                ("MAIL_ENCRYPTION", "none"),
            ]))
            .is_none()
        );
        assert!(allowed(
            "testing",
            "http://localhost:8140",
            "127.0.0.1",
            "51025",
            "",
            ""
        ));
        assert!(allowed(
            "local",
            "http://localhost:8140",
            "host.docker.internal",
            "1025",
            "turlink",
            "turlink"
        ));
    }
}
