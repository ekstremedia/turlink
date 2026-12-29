//! Local private updates use one loopback Reverb app and the database session store.

use laravel::config::{app::Environment, broadcasting::ConnectionConfig, reverb::ClientEvents, session::Driver};

/// Fail closed on an incomplete or unsafe configuration. Production needs its own broker and TLS gateway.
pub fn broker() -> Option<(u16, String)> {
    configured_broker(&laravel::config())
}

/// Database initialization and publication must make the same decision, including malformed DEV settings.
pub(super) fn configured_broker(config: &laravel::config::Config) -> Option<(u16, String)> {
    let server = &config.reverb;
    let [app] = server.apps.as_slice() else { return None };
    let ConnectionConfig::Reverb(publisher) = config.broadcasting.connections.get(&config.broadcasting.default)? else {
        return None;
    };
    (matches!(config.app.env, Environment::Local | Environment::Testing)
        && matches!(config.session.driver, Driver::Database)
        && config.session.table == "sessions"
        && config.session.connection.is_none()
        && server.host == "127.0.0.1"
        && server.path.is_empty()
        && server.tls.is_none()
        && !app.id.trim().is_empty()
        && !app.key.is_empty()
        && !app.secret.trim().is_empty()
        && publisher.app_id == app.id
        && publisher.key == app.key
        && publisher.secret == app.secret
        && publisher.endpoint == format!("http://127.0.0.1:{}", server.port)
        && matches!(app.client_events, ClientEvents::None)
        && app.allowed_origins == ["localhost", "127.0.0.1"]
        && app
            .key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
    .then(|| (server.port, app.key.clone()))
}
