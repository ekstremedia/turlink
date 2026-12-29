//! What exists on a developer's own machine (`support::dev_site`).

use std::net::{IpAddr, Ipv4Addr};

use laravel::config::app::Environment;
use laravel::config::{Env, Section};

/// Only development sites and the test suite may use debug pages, HTTP cookies and logged reset links.
pub(crate) fn is_deployed(environment: &Environment) -> bool {
    !matches!(environment.as_str(), "local" | "development" | "testing")
}

/// The test suite runs as `testing` to refresh its database. A test of the developer-only
/// pages can stand in for a local machine here without changing that.
#[derive(Debug, Clone, Section)]
pub struct Developer {
    /// Unset counts as production, as for the framework.
    #[env("APP_ENV", default = "production")]
    pub environment: String,
    /// Only the site launchers select the local account. Never sent to the browser.
    #[env("DEV_LOGIN_USER")]
    pub login_user: Option<String>,
    /// The single peer used by the Docker stack's loopback port, if known.
    #[env(with = docker_gateway)]
    pub gateway: Option<IpAddr>,
}

fn docker_gateway(env: &Env) -> Option<IpAddr> {
    if !env.get::<bool>("DEV_LOGIN_DOCKER").unwrap_or(false) {
        return None;
    }
    gateway(&std::fs::read_to_string("/proc/net/route").ok()?).map(IpAddr::V4)
}

// Linux lists the IPv4 gateway in native byte order. Trust no subnet or guessed fallback.
fn gateway(routes: &str) -> Option<Ipv4Addr> {
    let mut defaults = routes.lines().filter_map(|line| {
        let mut fields = line.split_whitespace().skip(1);
        if fields.next()? != "00000000" {
            return None;
        }
        fields.next()
    });
    let ip = Ipv4Addr::from(u32::from_str_radix(defaults.next()?, 16).ok()?.to_ne_bytes());
    (defaults.next().is_none() && ip.is_private()).then_some(ip)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_one_private_default_gateway_is_accepted() {
        let route = "eth0 00000000 010013AC 0003";
        assert_eq!(
            gateway(&format!(
                "Iface Destination Gateway Flags\n{route}\neth0 000013AC 00000000 0001"
            )),
            Some(Ipv4Addr::new(172, 19, 0, 1))
        );
        for invalid in [
            "",
            "eth0 00000000 malformed",
            "eth0 00000000 00000000",
            "eth0 00000000 01010101",
            &format!("{route}\n{route}"),
        ] {
            assert_eq!(gateway(invalid), None);
        }
    }
}
