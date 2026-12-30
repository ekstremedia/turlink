//! The accounts a developer's own site starts with (`console::local_accounts`), from `.env`.

use laravel::config::{Env, Section};

/// The two accounts, each `None` until all four of its settings are filled in: `.env.example` leaves the password out.
/// Without `Debug`, which would print a password.
#[derive(Clone, Section)]
pub struct LocalAccounts {
    /// An ordinary account to try things with (`TEST_USER_…`).
    #[env(with = tester)]
    pub tester: Option<LocalAccount>,
    /// The developer's own, an administrator (`TEST_ADMIN_…`).
    #[env(with = administrator)]
    pub administrator: Option<LocalAccount>,
}

/// One account as `.env` describes it, the username and the address in lower case as the register form stores them.
#[derive(Clone)]
pub struct LocalAccount {
    pub name: String,
    pub username: String,
    pub email: String,
    pub password: String,
}

fn tester(env: &Env) -> Option<LocalAccount> {
    Some(LocalAccount {
        name: env.get("TEST_USER_NAME")?,
        username: env.get::<String>("TEST_USER_USERNAME")?.to_lowercase(),
        email: env.get::<String>("TEST_USER_EMAIL")?.to_lowercase(),
        password: env.get("TEST_USER_PASSWORD")?,
    })
}

fn administrator(env: &Env) -> Option<LocalAccount> {
    Some(LocalAccount {
        name: env.get("TEST_ADMIN_NAME")?,
        username: env.get::<String>("TEST_ADMIN_USERNAME")?.to_lowercase(),
        email: env.get::<String>("TEST_ADMIN_EMAIL")?.to_lowercase(),
        password: env.get("TEST_ADMIN_PASSWORD")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_needs_all_four_settings() {
        let all = [
            ("TEST_ADMIN_NAME", "Mari Eksempel"),
            ("TEST_ADMIN_USERNAME", "Mari"),
            ("TEST_ADMIN_EMAIL", "Mari@example.com"),
            ("TEST_ADMIN_PASSWORD", "made up"),
        ];
        let mari = administrator(&Env::from_iter(all)).expect("all four are there");
        assert_eq!((&*mari.username, &*mari.email), ("mari", "mari@example.com"));

        for (missing, _) in all {
            let env = Env::from_iter(all.map(|(key, value)| (key, if key == missing { "" } else { value })));
            assert!(administrator(&env).is_none(), "{missing}");
        }
        assert!(tester(&Env::from_iter(all)).is_none(), "one is not the other");
    }
}
