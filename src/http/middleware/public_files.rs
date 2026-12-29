//! The cache policy of the files in `public/`. The framework serves them ahead of every route, with no
//! `Cache-Control`, so a browser would guess from a file's age how long to keep it.

use laravel::http::header::{CACHE_CONTROL, HeaderValue};
use laravel::http::{Next, Request, Response, middleware};

/// The build's scripts, styles and WebAssembly carry a hash of their content in their name: a year, and
/// never asked for again.
const IMMUTABLE: &str = "public, max-age=31536000, immutable";

/// Thirty days for what seldom changes and carries no hash: a changed file needs a new name.
const A_MONTH: &str = "public, max-age=2592000";

/// A file replaced in place under the same name is kept, but asked about each time (an empty 304 while
/// it is unchanged).
const REVALIDATE: &str = "public, no-cache";

/// The directories of the files kept for a month.
const KEPT_A_MONTH: [&str; 5] = ["/fonts/", "/images/", "/icons/", "/map/glyphs/", "/map/sprites/"];

/// The rest of `public/`: a name that ends in `/` is a directory, any other is one file. Listed, not "all
/// that is left", because a route's answer must not be taken for a file's; `tests/routing.rs` walks
/// `public/` and fails on a file that no list here covers. `/map/` is not one directory for the same
/// reason: its two text addresses are routes.
const REVALIDATED: [&str; 8] = [
    "/build/",
    "/examples/",
    "/map/outdoor.json",
    "/map/satellite.json",
    "/favicon.ico",
    "/favicon.svg",
    "/robots.txt",
    "/BingSiteAuth.xml",
];

/// Tells browsers how long to keep a file of `public/`. Only an answer that carries the file (200, 206)
/// or confirms the browser's copy (304) gets the header, so that a 404 or 416 is never remembered, and
/// only when the answer has none of its own (a route under one of these paths decides for itself).
///
/// It is global because no route matches a file, so it runs on every request: a few prefix comparisons.
#[middleware]
pub async fn keep_public_files(request: Request, next: Next) -> Response {
    let policy = policy_of(request.path());
    let mut response = next.run(request).await;

    if let Some(policy) = policy
        && matches!(response.status().as_u16(), 200 | 206 | 304)
    {
        response
            .headers_mut()
            .entry(CACHE_CONTROL)
            .or_insert(HeaderValue::from_static(policy));
    }
    response
}

/// The policy of the file at `path`, or `None` when the path is not in `public/`.
fn policy_of(path: &str) -> Option<&'static str> {
    if path.starts_with("/build/assets/") {
        return Some(IMMUTABLE);
    }
    if KEPT_A_MONTH.iter().any(|directory| path.starts_with(directory)) {
        return Some(A_MONTH);
    }
    REVALIDATED
        .iter()
        .any(|name| path == *name || (name.ends_with('/') && path.starts_with(name)))
        .then_some(REVALIDATE)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The build is not there in every checkout the tests run in (`public/build/` is not committed), so the
    /// paths are pinned here too.
    #[test]
    fn a_path_in_public_has_the_policy_of_its_directory() {
        for (path, policy) in [
            ("/build/assets/app-C5OGFYdN.js", Some(IMMUTABLE)),
            ("/build/manifest.json", Some(REVALIDATE)),
            ("/build/gpx-sw.js", Some(REVALIDATE)),
            ("/fonts/dm-sans-400.woff2", Some(A_MONTH)),
            ("/map/glyphs/Noto%20Sans%20Bold/0-255.pbf", Some(A_MONTH)),
            ("/map/satellite.json", Some(REVALIDATE)),
            ("/map", None),
            ("/map/share-texts", None),
            ("/map/trim-texts", None),
            ("/en/map/friends-texts", None),
            ("/map/route-texts", None),
            ("/map/outdoor.json/more", None),
            ("/robots.txt", Some(REVALIDATE)),
            ("/tiles/basemap-2026-12.pmtiles", None),
            ("/gpx-sw.js", None),
            ("/api/me", None),
            ("/", None),
        ] {
            assert_eq!(policy_of(path), policy, "{path}");
        }
    }
}
