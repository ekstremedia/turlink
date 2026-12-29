//! What an administrator can turn on and off while the site runs: the framework's feature flags
//! (its `docs/feature-flags.md`), one stored value for the whole site, read by every process and kept across
//! deploys. The function under a flag gives its first value only; from then on the stored one counts, which
//! `/admin` changes (`handlers::admin::settings`).

use laravel::config::app::Environment;
use laravel::feature::flag;

/// Whether anyone may create an account, on the site and in the apps
/// (`middleware::while_registration_is_open`). An administrator can always make one in `/admin`.
#[flag]
pub fn registration_open() -> bool {
    opens_by_itself(&laravel::config().app.env)
}

/// Public submissions require an explicit launch decision outside developer and test sites.
#[flag]
pub fn contributed_routes_open() -> bool {
    opens_by_itself(&laravel::config().app.env)
}

/// Registration begins open only where the accounts are made up. On a public site an administrator opens it.
fn opens_by_itself(environment: &Environment) -> bool {
    matches!(environment, Environment::Local | Environment::Testing)
}

/// The administrator's switch cannot publish incomplete terms, even if it was opened on an earlier release.
pub async fn can_register() -> laravel::Result<bool> {
    Ok(crate::config::legal::permits_signup() && laravel::feature::active(registration_open).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_public_site_begins_with_registration_closed() {
        assert!(!opens_by_itself(&Environment::Production));
        assert!(opens_by_itself(&Environment::Local));
        assert!(opens_by_itself(&Environment::Testing));
    }
}
