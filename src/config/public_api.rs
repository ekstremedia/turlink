//! Public REST API host and origin (`PUBLIC_API_URL`), derived from `APP_URL` when unset.
//!
//! In production, the public REST API and its developer documentation live on `https://api.turlink.no` while the
//! website and mobile app API stay on `https://turlink.no`. In local development, worktrees and tests, leaving
//! `PUBLIC_API_URL` unset derives `http://api.localhost:<port>` from `APP_URL` so the same host isolation works
//! locally without editing `/etc/hosts`.

use laravel::config::Section;

/// Where the public REST API and its documentation are served.
#[derive(Debug, Clone, PartialEq, Eq, Section)]
pub struct PublicApi {
    /// Optional explicit origin (e.g. `https://api.turlink.no`). When blank, derived from `APP_URL`.
    #[env("PUBLIC_API_URL", default = "")]
    pub configured_url: String,

    /// Fallback site URL used to derive `api.<host>` when `PUBLIC_API_URL` is unset.
    #[env("APP_URL", default = "http://localhost")]
    pub app_url: String,
}

impl PublicApi {
    /// Scheme, host and optional port without a trailing slash (e.g. `https://api.turlink.no` or
    /// `http://api.localhost:8155`).
    pub fn origin(&self) -> String {
        self.resolved().0
    }

    /// Lowercase hostname without port (e.g. `api.turlink.no` or `api.localhost`).
    pub fn host(&self) -> String {
        self.resolved().1
    }

    /// Returns an absolute URL on the public API host for `path` (which must begin with `/`).
    pub fn url(&self, path: &str) -> String {
        debug_assert!(path.starts_with('/'), "an API path starts with `/`");
        format!("{}{path}", self.origin())
    }

    /// Whether `host` (with or without a port) names the public API host.
    pub fn matches_host(&self, host: &str) -> bool {
        let stripped = host.split(':').next().unwrap_or(host);
        stripped.eq_ignore_ascii_case(&self.host())
    }

    fn resolved(&self) -> (String, String) {
        let configured = self.configured_url.trim();
        if !configured.is_empty()
            && let Some(parsed) = parse_origin(configured)
        {
            return parsed;
        }
        let app_url = if self.app_url.trim().is_empty() {
            "http://localhost"
        } else {
            self.app_url.trim()
        };
        derive_from_app_url(app_url)
    }
}

/// Parses an explicit origin such as `https://api.turlink.no` or `http://api.localhost:8155/`.
fn parse_origin(url: &str) -> Option<(String, String)> {
    let (scheme, rest) = url.trim().split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?.trim();
    if authority.is_empty() {
        return None;
    }
    let host = strip_port(authority).to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }

    Some((format!("{}://{authority}", scheme.to_ascii_lowercase()), host))
}

/// Derives `api.<host>` from `app_url`. Loopback addresses (`localhost`, `127.0.0.1`, `[::1]`) become
/// `api.localhost` with the same scheme and port.
fn derive_from_app_url(app_url: &str) -> (String, String) {
    let (scheme, rest) = app_url.trim().split_once("://").unwrap_or(("http", "localhost"));
    let scheme = scheme.to_ascii_lowercase();
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("localhost");
    let (raw_host, port) = split_host_port(authority);
    let raw_host = raw_host.to_ascii_lowercase();

    let host = match raw_host.as_str() {
        "" | "localhost" | "127.0.0.1" | "[::1]" => "api.localhost".to_owned(),
        other if other.starts_with("api.") => other.to_owned(),
        other => format!("api.{other}"),
    };
    let origin = match port {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    };

    (origin, host)
}

fn strip_port(authority: &str) -> &str {
    split_host_port(authority).0
}

fn split_host_port(authority: &str) -> (&str, Option<&str>) {
    if let Some(rest) = authority.strip_prefix('[')
        && let Some(end) = rest.find(']')
    {
        let host = &authority[..=end + 1];
        let port = authority[end + 2..].strip_prefix(':');
        return (host, port);
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => (host, Some(port)),
        _ => (authority, None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_the_api_subdomain_from_app_url_when_unset() {
        for (app_url, expected_origin, expected_host) in [
            ("https://turlink.no", "https://api.turlink.no", "api.turlink.no"),
            ("https://turlink.no/", "https://api.turlink.no", "api.turlink.no"),
            ("http://localhost:8140", "http://api.localhost:8140", "api.localhost"),
            ("http://127.0.0.1:8155", "http://api.localhost:8155", "api.localhost"),
            ("http://[::1]:8155", "http://api.localhost:8155", "api.localhost"),
            ("http://localhost", "http://api.localhost", "api.localhost"),
        ] {
            let cfg = PublicApi {
                configured_url: String::new(),
                app_url: app_url.to_owned(),
            };
            assert_eq!(cfg.origin(), expected_origin, "{app_url}");
            assert_eq!(cfg.host(), expected_host, "{app_url}");
        }
    }

    #[test]
    fn explicit_public_api_url_overrides_app_url() {
        let cfg = PublicApi {
            configured_url: "https://data.example.org/".to_owned(),
            app_url: "https://example.org".to_owned(),
        };
        assert_eq!(cfg.origin(), "https://data.example.org");
        assert_eq!(cfg.host(), "data.example.org");
        assert!(cfg.matches_host("DATA.EXAMPLE.ORG:443"));
        assert!(!cfg.matches_host("example.org"));
    }
}
