//! The relying party of passkeys (`docs/passkeys.md`, "One relying party for the site and the apps"): the one
//! identity they share, so a passkey made in the browser works in the app and the other way round.
//!
//! A passkey is bound to the relying party ID by the authenticator: change it and every passkey stops
//! working. So it is read from the environment and not chosen per request, and by default it is the
//! host of `APP_URL` (`turlink.no` in production, `localhost` on the Docker copy).

use laravel::config::{Env, Section};

use crate::support::Locale;

/// The `PASSKEY_*` settings.
#[derive(Debug, Clone, Section)]
pub struct Passkeys {
    /// The relying party ID: a registrable domain of the site's origin, no scheme and no port.
    #[env(with = rp_id_from_env, default = "localhost")]
    pub rp_id: String,

    /// The origin the browser reports for the site, such as `https://turlink.no`: the scheme, the host
    /// and a port that is not the default. A ceremony whose `clientDataJSON` names another origin is
    /// refused.
    #[env(with = origin_from_env, default = "http://localhost")]
    pub origin: String,

    /// The name an authenticator may show beside the passkey.
    #[env("PASSKEY_RP_NAME", default = "TurLink")]
    pub rp_name: String,

    /// More origins that may complete a ceremony, separated by commas. The Android app reports
    /// `android:apk-key-hash:<hash>` and not a web origin, so its origin is listed here (the hash is the
    /// base64url of the signing certificate's SHA-256, `docs/passkeys.md`).
    #[env("PASSKEY_EXTRA_ORIGINS", separator = ",")]
    pub extra_origins: Vec<String>,

    /// The Android app's package name (`no.turlink.app`), for `/.well-known/assetlinks.json`. That file
    /// is how Android learns that the app may use this site's passkeys.
    #[env("PASSKEY_ANDROID_PACKAGE")]
    pub android_package: Option<String>,

    /// The SHA-256 fingerprints (`AA:BB:…`) of the certificates the app is signed with, separated by
    /// commas: the debug and the release key. Without package and fingerprints there is no assetlinks file.
    #[env("PASSKEY_ANDROID_FINGERPRINTS", separator = ",")]
    pub android_fingerprints: Vec<String>,

    /// The iOS app IDs (`<team id>.<bundle id>`), separated by commas, for
    /// `/.well-known/apple-app-site-association`. Without any there is no such file.
    #[env("PASSKEY_APPLE_APP_IDS", separator = ",")]
    pub apple_app_ids: Vec<String>,
}

impl Passkeys {
    /// The Digital Asset Links file of the Android app, or `None` until its package and at least one
    /// certificate are configured. Both relations are listed: `get_login_creds` is what Credential Manager
    /// checks for passkeys, `handle_all_urls` lets the app open the site's links.
    pub fn asset_links(&self) -> Option<serde_json::Value> {
        let package = self.android_package.as_deref().filter(|package| !package.is_empty())?;
        if self.android_fingerprints.is_empty() {
            return None;
        }

        Some(serde_json::json!([{
            "relation": [
                "delegate_permission/common.get_login_creds",
                "delegate_permission/common.handle_all_urls",
            ],
            "target": {
                "namespace": "android_app",
                "package_name": package,
                "sha256_cert_fingerprints": self.android_fingerprints,
            },
        }]))
    }

    /// The Apple app site association file of the iOS app, or `None` until an app ID is configured. The app may
    /// use the site's passkeys (`webcredentials`) and open links to shared trips (`applinks`): the page of a share in
    /// each language and no other address, so the rest of the site stays in the browser.
    pub fn app_site_association(&self) -> Option<serde_json::Value> {
        if self.apple_app_ids.is_empty() {
            return None;
        }

        let shared_trips = Locale::ALL.map(|locale| serde_json::json!({ "/": locale.path("/t/*") }));

        Some(serde_json::json!({
            "applinks": { "details": [{ "appIDs": self.apple_app_ids, "components": shared_trips }] },
            "webcredentials": { "apps": self.apple_app_ids },
        }))
    }
}

/// `PASSKEY_RP_ID`, or the host of `APP_URL`.
fn rp_id_from_env(env: &Env) -> Option<String> {
    env.get::<String>("PASSKEY_RP_ID")
        .or_else(|| host_of(&env.get::<String>("APP_URL")?))
}

/// `PASSKEY_ORIGIN`, or `APP_URL`, either one cut down to its origin ([`origin_of`]).
fn origin_from_env(env: &Env) -> Option<String> {
    env.get::<String>("PASSKEY_ORIGIN")
        .or_else(|| env.get::<String>("APP_URL"))
        .map(|url| origin_of(&url))
}

/// The origin of an address: the scheme, then the host and any port, with no login, path, query or
/// fragment. A browser reports exactly that in `clientDataJSON`, so an `APP_URL` that carries more
/// (`https://turlink.no/`, `http://localhost:8140/app`) would otherwise refuse every ceremony. An address
/// with no `://` is returned as it is, minus trailing slashes, and the ceremony will say what is wrong.
fn origin_of(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.trim_end_matches('/').to_owned();
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host_and_port = authority.rsplit('@').next().unwrap_or_default();

    format!("{scheme}://{host_and_port}")
}

/// The host of an address: what lies between `://` and the next `/` or `:`, without credentials. In
/// `https://user@turlink.no` the host is `turlink.no`; taking `user` for it would make the wrong
/// relying party out of a mistyped `APP_URL`.
fn host_of(url: &str) -> Option<String> {
    let authority = url.split_once("://")?.1.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?.split(':').next()?;
    (!host.is_empty()).then(|| host.to_owned())
}

#[cfg(test)]
mod tests {
    use laravel::config::Env;

    use super::{host_of, origin_from_env};

    fn origin(vars: &[(&str, &str)]) -> Option<String> {
        origin_from_env(&Env::from_iter(vars.iter().copied()))
    }

    #[test]
    fn the_origin_of_app_url_has_no_path() {
        assert_eq!(
            origin(&[("APP_URL", "https://turlink.no")]).as_deref(),
            Some("https://turlink.no")
        );
        assert_eq!(
            origin(&[("APP_URL", "https://turlink.no/")]).as_deref(),
            Some("https://turlink.no")
        );
        assert_eq!(
            origin(&[("APP_URL", "https://turlink.no/en/login?next=1#top")]).as_deref(),
            Some("https://turlink.no")
        );
        assert_eq!(
            origin(&[("APP_URL", "http://localhost:8140/app/")]).as_deref(),
            Some("http://localhost:8140")
        );
        // A login in the address is not part of an origin.
        assert_eq!(
            origin(&[("APP_URL", "https://user:secret@turlink.no:8443/x")]).as_deref(),
            Some("https://turlink.no:8443")
        );
    }

    #[test]
    fn an_explicit_origin_wins_and_is_cleaned_the_same_way() {
        assert_eq!(
            origin(&[
                ("APP_URL", "https://turlink.no"),
                ("PASSKEY_ORIGIN", "https://app.turlink.no/")
            ])
            .as_deref(),
            Some("https://app.turlink.no")
        );
        assert_eq!(origin(&[]), None);
    }

    #[test]
    fn the_host_is_what_lies_between_the_scheme_and_the_port_or_path() {
        assert_eq!(host_of("https://turlink.no").as_deref(), Some("turlink.no"));
        assert_eq!(host_of("http://localhost:8140").as_deref(), Some("localhost"));
        assert_eq!(host_of("https://turlink.no/en/login").as_deref(), Some("turlink.no"));
        assert_eq!(host_of("https://turlink.no?x=1").as_deref(), Some("turlink.no"));
        assert_eq!(host_of("turlink.no"), None);
        assert_eq!(host_of("https://"), None);
    }

    #[test]
    fn credentials_in_the_address_are_not_the_host() {
        assert_eq!(host_of("https://user@turlink.no").as_deref(), Some("turlink.no"));
        assert_eq!(
            host_of("https://user:secret@turlink.no:8443/en").as_deref(),
            Some("turlink.no")
        );
        assert_eq!(
            host_of("https://evil.example@turlink.no/").as_deref(),
            Some("turlink.no")
        );
        assert_eq!(host_of("https://user@"), None);
        assert_eq!(host_of("https://user@:8140"), None);
    }
}
