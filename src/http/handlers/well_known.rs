//! The public reporting address and the two files that let a mobile app use this site's passkeys.
//!
//! Each mobile association (`docs/passkeys.md`) is built from `PASSKEY_*` configuration, so no certificate fingerprint sits in the repository, and
//! each answers 404 until it is configured: a file that names no app would tell the phone that no app may
//! use the site, which is what a missing file says as well, and cheaper.

use laravel::config::Section;
use laravel::prelude::*;

use crate::config::contact::Contact;
use crate::config::passkeys::Passkeys;

/// `/.well-known/assetlinks.json`: the Android app (package and signing certificates) that may sign
/// in with this site's passkeys and open its links.
pub async fn asset_links(config: Section<Passkeys>) -> laravel::Result<Json<serde_json::Value>> {
    config.asset_links().map(Json).or_abort(404)
}

/// `/.well-known/apple-app-site-association`: the iOS apps that may use this site's passkeys
/// (`webcredentials`) and open its links to shared trips (`applinks`). Apple fetches it without a file extension,
/// and wants JSON.
pub async fn app_site_association(config: Section<Passkeys>) -> laravel::Result<Json<serde_json::Value>> {
    config.app_site_association().map(Json).or_abort(404)
}

/// The operator's reporting address (RFC 9116), 404 until `CONTACT_EMAIL` is set. Renew after checking delivery each year.
pub async fn security() -> laravel::Result<Response> {
    let address = Contact::address().or_abort(404)?;
    let site = crate::support::locale::SITE_URL;
    Ok(Response::new(format!(
        "Contact: mailto:{address}\nExpires: 2027-12-01T00:00:00Z\nCanonical: {site}/.well-known/security.txt\n"
    ))
    .with_header("content-type", "text/plain; charset=utf-8"))
}
