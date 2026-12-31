//! The accounts a developer's own site starts with (`console::local_accounts`), from `.env`.

use laravel::config::{Env, Section};

/// The accounts, each `None` until its name, username and address are filled in. Without `Debug`, which would print a
/// password.
#[derive(Clone, Section)]
pub struct LocalAccounts {
    /// An ordinary account to try things with (`TEST_USER_…`).
    #[env(with = tester)]
    pub tester: Option<LocalAccount>,
    /// A second one, the same everywhere, to be a friend of the others. It comes with the test user.
    #[env(with = friend)]
    pub friend: Option<LocalAccount>,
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
    /// `None` gives the account a password of its own on each site (`dev:accounts`).
    pub password: Option<String>,
}

fn tester(env: &Env) -> Option<LocalAccount> {
    Some(LocalAccount {
        name: env.get("TEST_USER_NAME")?,
        username: env.get::<String>("TEST_USER_USERNAME")?.to_lowercase(),
        email: env.get::<String>("TEST_USER_EMAIL")?.to_lowercase(),
        password: env.get("TEST_USER_PASSWORD"),
    })
}

/// `bin/example-data.mjs` knows the username too.
fn friend(env: &Env) -> Option<LocalAccount> {
    tester(env).map(|_| LocalAccount {
        name: "Venn Vennesen".into(),
        username: "vennvennesen".into(),
        email: "venn@test.no".into(),
        password: env.get("TEST_FRIEND_PASSWORD"),
    })
}

fn administrator(env: &Env) -> Option<LocalAccount> {
    Some(LocalAccount {
        name: env.get("TEST_ADMIN_NAME")?,
        username: env.get::<String>("TEST_ADMIN_USERNAME")?.to_lowercase(),
        email: env.get::<String>("TEST_ADMIN_EMAIL")?.to_lowercase(),
        password: env.get("TEST_ADMIN_PASSWORD"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_needs_a_name_a_username_and_an_address() {
        let all = [
            ("TEST_ADMIN_NAME", "Mari Eksempel"),
            ("TEST_ADMIN_USERNAME", "Mari"),
            ("TEST_ADMIN_EMAIL", "Mari@example.com"),
            ("TEST_ADMIN_PASSWORD", "made up"),
        ];
        let mari = administrator(&Env::from_iter(all)).expect("all are there");
        assert_eq!((&*mari.username, &*mari.email), ("mari", "mari@example.com"));
        assert_eq!(mari.password.as_deref(), Some("made up"));

        for (missing, _) in &all[..3] {
            let env = Env::from_iter(all.map(|(key, value)| (key, if key == *missing { "" } else { value })));
            assert!(administrator(&env).is_none(), "{missing}");
        }
        assert!(tester(&Env::from_iter(all)).is_none(), "one is not the other");

        let empty = Env::from_iter(all.map(|(key, value)| (key, if key.ends_with("PASSWORD") { "" } else { value })));
        assert!(administrator(&empty).expect("no password is needed").password.is_none());
    }

    #[test]
    fn the_second_test_user_comes_with_the_first() {
        let all = [
            ("TEST_USER_NAME", "Test Testesen"),
            ("TEST_USER_USERNAME", "testtestesen"),
            ("TEST_USER_EMAIL", "test@example.com"),
            ("TEST_USER_PASSWORD", "the first one's"),
        ];
        let second = friend(&Env::from_iter(all)).expect("the test user is there");
        assert!(second.password.is_none(), "it never takes the other's password");
        assert!(friend(&Env::from_iter(all[1..].iter().copied())).is_none());
    }
}
