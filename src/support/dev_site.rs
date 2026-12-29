//! Whether this app is a developer's own site: a local environment with a loopback `APP_URL`, asked for by
//! that address. Simulated Mark exists only there: his panel in `/admin` and the replay of his walks. It is not
//! the whole guard: a development copy on a server looks the same from here, and Mark's own tools refuse it.

use laravel::http::Request;

use crate::config::developer::Developer;

/// The port of this developer site, when the environment is local, `app_url` is plain HTTP on loopback with an
/// unprivileged port and `host` (the request's `Host`) names that listener. `localhost` and `127.0.0.1` are both
/// names of it, so that Mark's browser can keep cookies of its own.
pub fn port(env: &str, app_url: &str, host: Option<&str>) -> Option<u16> {
    if !matches!(env, "local" | "development") {
        return None;
    }
    let configured = app_url.strip_suffix('/').unwrap_or(app_url).strip_prefix("http://")?;
    let port = configured.split_once(':')?.1.parse::<u16>().ok()?;
    let aliases = [format!("localhost:{port}"), format!("127.0.0.1:{port}")];

    (port >= 1024 && aliases.iter().any(|s| s == configured) && aliases.iter().any(|s| Some(s.as_str()) == host))
        .then_some(port)
}

/// [`port`] for the running application's own configuration.
pub fn serves(host: Option<&str>) -> bool {
    listening(host).is_some()
}

/// The launcher-selected account, only on the original localhost listener. Keep the IP alias
/// for Mark's browser, and reject forwarded requests even if a proxy sets a loopback address.
pub fn login_user(request: &Request) -> Option<String> {
    let config = laravel::config();
    let developer = config.section::<Developer>();
    let username = developer.login_user.as_deref().filter(|name| !name.is_empty())?;
    let host = request.header("host")?;
    let origin = config.app.url.trim_end_matches('/');
    if !host.starts_with("localhost:")
        || origin.strip_prefix("http://") != Some(host)
        || request.headers().get_all("host").iter().count() != 1
        || port(&developer.environment, &config.app.url, Some(host)).is_none()
        || !(request.ip().is_loopback() || Some(request.ip()) == developer.gateway)
        || [
            "forwarded",
            "x-forwarded-for",
            "x-forwarded-host",
            "x-forwarded-proto",
            "x-real-ip",
        ]
        .iter()
        .any(|name| request.headers().contains_key(*name))
    {
        return None;
    }
    Some(username.to_owned())
}

/// The name of this developer site's listener that Mark's browser is on, `127.0.0.1:{port}`: beside
/// `localhost`, where the administrator is, so that the two keep separate cookies. `None` where `host` is not a
/// developer site's (see [`port`]).
pub fn mark_host(host: Option<&str>) -> Option<String> {
    listening(host).map(|port| format!("127.0.0.1:{port}"))
}

fn listening(host: Option<&str>) -> Option<u16> {
    let config = laravel::config();

    port(&config.section::<Developer>().environment, &config.app.url, host)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_is_one_local_listener_only() {
        let url = "http://localhost:15849";
        let alias = Some("127.0.0.1:15849");
        assert_eq!(port("local", url, alias), Some(15849));
        assert_eq!(port("development", url, alias), Some(15849));
        assert_eq!(
            port("local", "http://127.0.0.1:15849/", Some("localhost:15849")),
            Some(15849)
        );
        for (env, url, host) in [
            ("production", url, alias),
            ("testing", url, alias),
            ("local", url, Some("localhost:15848")),
            ("local", url, Some("example.org:15849")),
            ("local", url, None),
            ("local", "http://example.org:15849", alias),
            ("local", "https://localhost:15849", alias),
            ("local", "http://localhost", Some("localhost")),
            ("local", "http://localhost:80", Some("localhost:80")),
            ("local", "http://localhost:15849/app", alias),
        ] {
            assert_eq!(port(env, url, host), None, "{env} {url} {host:?}");
        }
    }
}
