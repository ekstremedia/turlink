//! Routes the outside world depends on, besides the pages themselves.

use std::fs;
use std::path::{Path, PathBuf};

use laravel::http::Method;
use laravel::testing::prelude::*;

/// A deployment may inherit local options from a copied environment file.
#[test]
fn deployed_sites_keep_debug_details_and_sign_in_cookies_private() {
    for environment in ["production", "staging", "Production", "preview", ""] {
        let app = app::configure()
            .for_testing(env!("CARGO_MANIFEST_DIR"))
            .with_envs([
                ("APP_ENV", environment),
                ("APP_DEBUG", "true"),
                ("APP_URL", "http://localhost"),
                ("SESSION_SECURE_COOKIE", "false"),
                ("SESSION_HTTP_ONLY", "false"),
            ])
            .create();
        let config = app.config();
        assert!(!config.app.debug, "{environment}");
        assert_eq!(config.session.secure, Some(true), "{environment}");
        assert!(config.session.http_only, "{environment}");
    }
}

#[test]
fn development_and_tests_can_still_use_http_and_choose_debug_mode() {
    for environment in ["local", "development", "testing"] {
        for debug in ["true", "false"] {
            let app = app::configure()
                .for_testing(env!("CARGO_MANIFEST_DIR"))
                .with_envs([
                    ("APP_ENV", environment),
                    ("APP_DEBUG", debug),
                    ("SESSION_SECURE_COOKIE", "false"),
                ])
                .create();
            assert_eq!(app.config().app.debug, debug == "true", "{environment}");
            assert_eq!(app.config().session.secure, Some(false), "{environment}");
        }
    }
}

/// `make deploy` and the server install script wait for `/up` after a restart.
#[laravel::test]
async fn the_health_route_answers(app: Application) {
    app.get("/up").await.assert_ok();
}

#[laravel::test]
async fn an_unknown_page_is_a_404(app: Application) {
    // The fallback has the Inertia middleware of its own, so the 404 renders through the Inertia error page.
    app.get("/no-such-page")
        .await
        .assert_not_found()
        .assert_inertia()
        .component("Error");
}

/// The error page's text is a translation key sent as a prop, in the language of the address
/// (`tests/accounts.rs` has the other three), so it agrees with `<html lang>`.
#[laravel::test]
async fn the_error_page_sends_its_texts_and_its_language(app: Application) {
    let response = app.get("/no-such-page").await;

    response
        .assert_not_found()
        .assert_see_html(r#"<html lang="nb" data-theme="dark">"#);
    let page = response.assert_inertia();
    page.component("Error")
        .equals("locale", "nb")
        .equals("languages.2.href", "/en/no-such-page")
        .equals("error.status", 404);

    // Only what the page shows: the error texts (the statuses the app renders and a generic one) and
    // the site header's.
    let messages = page.page().props["messages"]
        .as_object()
        .expect("the error page carries messages");
    let mut errors: Vec<_> = messages
        .keys()
        .map(String::as_str)
        .filter(|key| key.starts_with("error."))
        .collect();
    errors.sort_unstable();
    assert_eq!(
        errors,
        [
            "error.403",
            "error.404",
            "error.419",
            "error.429",
            "error.500",
            "error.503",
            "error.generic"
        ]
    );
    assert!(
        messages.keys().all(|key| key.starts_with("error.")
            || key.starts_with("nav.")
            || ["common.language", "common.skip"].contains(&key.as_str())),
        "nothing else is sent: {:?}",
        messages.keys().collect::<Vec<_>>()
    );
    assert_eq!(messages["error.404"], "Fant ikke siden.");
    assert_eq!(messages["nav.home"], "Hjem");
}

/// The tab and a screen reader say the heading in the page's language, and not the framework's reason in English.
#[laravel::test]
async fn the_error_page_is_called_what_it_says_in_every_language(app: Application) {
    for (path, title) in [
        ("/no-such-page", "Fant ikke siden · TurLink"),
        ("/nn/no-such-page", "Fann ikkje sida · TurLink"),
        ("/en/no-such-page", "Page not found · TurLink"),
        ("/es/no-such-page", "No se encontró la página · TurLink"),
    ] {
        let html = app.get(path).await.text();
        assert!(
            html.contains(&format!("<title data-inertia=\"title\">{title}</title>")),
            "{path}: {html}"
        );
        assert_eq!(html.matches("<title").count(), 1, "{path}");
    }
}

/// What fails before the pages' middleware has the same error page, in the language of its address and without a script:
/// an address that only takes a form, and a session that cannot be read.
#[laravel::test(app = without_a_database)]
async fn an_error_before_the_page_can_be_made_speaks_its_language_too(app: Application) {
    for (path, status, lang, text) in [
        ("/logout", 405, "nb", "Noe gikk galt."),
        ("/es/logout", 405, "es", "Algo salió mal."),
        ("/logg-inn", 500, "nb", "Noe gikk galt hos oss. Prøv igjen om litt."),
        (
            "/en/logg-inn",
            500,
            "en",
            "Something went wrong on our side. Try again shortly.",
        ),
    ] {
        let response = app.get(path).await;
        response.assert_status(status);
        let html = response.text();
        let title = text.split('.').next().unwrap();
        assert!(html.contains(&format!("<html lang=\"{lang}\"")), "{path}: {html}");
        assert!(
            html.contains(&format!("<title>{title} · TurLink</title>")),
            "{path}: {html}"
        );
        assert!(html.contains(&format!("<h1>{text}</h1>")), "{path}: {html}");
        assert!(html.contains("noindex"), "{path}");
        if status == 405 {
            assert!(response.header("allow").is_some(), "the headers stay");
        }
    }
    // A client that asked for JSON still gets JSON.
    app.get("/logg-inn")
        .header("accept", "application/json")
        .await
        .assert_status(500)
        .assert_header_contains("content-type", "application/json");
}

/// A missing page stays on this host even when a prefix is followed by a second slash.
#[laravel::test]
async fn the_error_page_switches_language_without_repeating_query_data(app: Application) {
    app.get("/en//example.org/no-page?example=omitted")
        .await
        .assert_not_found()
        .assert_inertia()
        .equals("languages.0.href", "/example.org/no-page")
        .equals("languages.3.href", "/es/example.org/no-page");
}

/// Bots probe unknown addresses all day, so answering one starts no session: a session is a row written for
/// every probe, and its cookies would forbid a cache.
#[laravel::test]
async fn an_unknown_address_sets_no_cookie(app: Application) {
    for path in [
        "/no-such-page",
        "/en/no-such-page",
        "/wp-login.php",
        "/api/nothing",
        "/account/nothing",
    ] {
        app.get(path)
            .await
            .assert_not_found()
            .assert_header_missing("set-cookie");
    }
}

/// The application with its sessions in a database, and no database at that address.
fn without_a_database() -> Application {
    app::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", "testing"),
            ("APP_DEBUG", "false"),
            ("CACHE_STORE", "memory"),
            ("DATABASE_URL", "postgres://nobody@127.0.0.1:1/none"),
            ("SESSION_DRIVER", "database"),
        ])
        .create()
}

/// An address that is not there asks the database nothing, so it is still a 404 while the database is down.
#[laravel::test(app = without_a_database)]
async fn an_unknown_address_is_a_404_while_the_database_is_down(app: Application) {
    // A page of the `web` group needs its session, which shows that this application really has no database.
    app.get("/logg-inn").await.assert_status(500);

    for path in ["/no-such-page", "/en/no-such-page"] {
        app.get(path)
            .await
            .assert_not_found()
            .assert_inertia()
            .component("Error");
    }
    for path in ["/api/nothing", "/account/nothing"] {
        app.get(path)
            .header("accept", "application/json")
            .await
            .assert_not_found();
    }
}

/// The "try an example" button on /rediger-kart fetches this file; it is a file in `public/`,
/// so no session or database is involved.
#[laravel::test]
async fn the_example_trip_is_served_from_public(app: Application) {
    app.get("/examples/trollstien.gpx")
        .await
        .assert_ok()
        .assert_header_missing("set-cookie")
        .assert_see("<?xml version=\"1.0\"")
        .assert_see("<trkpt lat=");
    app.get("/examples/no-such-trip.gpx").await.assert_not_found();
}

/// The example is a GPX file, so it says so, and a visit always asks whether it changed: a deploy
/// may replace it, and a browser must not keep an old one on a guess from the file's age. The answer
/// to that question is an empty 304. The offline copy caches it deliberately, from the service worker.
#[laravel::test]
async fn the_example_trip_is_a_gpx_file_that_browsers_revalidate(app: Application) {
    let first = app.get("/examples/trollstien.gpx").await;
    first
        .assert_ok()
        .assert_header_contains("content-type", "application/gpx+xml")
        .assert_header_contains("cache-control", "no-cache")
        .assert_header_missing("set-cookie");
    let etag = first.header("etag").expect("the example carries an ETag");

    let revalidation = app.get("/examples/trollstien.gpx").header("if-none-match", etag).await;

    revalidation.assert_status(304);
    assert!(revalidation.text().is_empty(), "a 304 carries no body");
}

/// Browsers and crawlers ask for these on their own; a 404 would go through
/// the fallback route and the session middleware for nothing.
#[laravel::test]
async fn the_files_browsers_ask_for_by_themselves_exist(app: Application) {
    app.get("/favicon.ico").await.assert_ok();
    app.get("/favicon.svg").await.assert_ok();
    app.get("/robots.txt").await.assert_ok().assert_see("User-agent");
}

/// The cache policy of the files in `public/`: a year for the build's hashed files, 30 days for what a new name
/// replaces, and a question every time for the rest.
fn policy_of(address: &str) -> &'static str {
    let month = ["/fonts/", "/images/", "/icons/", "/map/glyphs/", "/map/sprites/"];
    if address.starts_with("/build/assets/") {
        "public, max-age=31536000, immutable"
    } else if month.iter().any(|directory| address.starts_with(directory)) {
        "public, max-age=2592000"
    } else {
        "public, no-cache"
    }
}

/// The address of every file under `directory` of `public/`, spaces encoded as a browser sends them. Hidden files
/// (a Mac's `.DS_Store`) are nobody's to ask for.
fn addresses(directory: &Path) -> Vec<String> {
    let public = Path::new(env!("CARGO_MANIFEST_DIR")).join("public");
    let mut found = Vec::new();
    let mut directories: Vec<PathBuf> = vec![directory.to_owned()];

    while let Some(directory) = directories.pop() {
        for entry in fs::read_dir(&directory).expect("a directory of public/") {
            let path = entry.expect("an entry of public/").path();
            if path
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with('.'))
            {
                continue;
            }
            if path.is_dir() {
                directories.push(path);
                continue;
            }
            let relative = path.strip_prefix(&public).expect("a file under public/");
            found.push(format!("/{}", relative.to_string_lossy().replace(' ', "%20")));
        }
    }
    found.sort();
    found
}

/// Every file, not a list of them, so that a new file or directory in `public/` cannot go out without a policy.
/// `public/build/` is there only after `npm run build`; what is there is checked.
#[laravel::test]
async fn every_file_in_public_says_how_long_a_browser_may_keep_it(app: Application) {
    let found = addresses(&Path::new(env!("CARGO_MANIFEST_DIR")).join("public"));

    for expected in [
        "/fonts/manrope-700.woff2",
        "/images/morning.webp",
        "/icons/gpx-192.png",
        "/map/glyphs/Noto%20Sans%20Regular/0-255.pbf",
        "/map/sprites/outdoor.png",
        "/map/outdoor.json",
        "/map/satellite.json",
        "/robots.txt",
    ] {
        assert!(
            found.iter().any(|address| address == expected),
            "{expected} is in public/"
        );
    }
    for address in found {
        let response = app.get(&address).await;

        response.assert_ok().assert_header_missing("set-cookie");
        assert_eq!(response.header("cache-control"), Some(policy_of(&address)), "{address}");
    }
}

/// A part of a file and the confirmation that the browser's copy is current carry the same policy as the file.
#[laravel::test]
async fn a_range_and_a_revalidation_of_a_public_file_carry_its_policy(app: Application) {
    for address in ["/fonts/manrope-700.woff2", "/map/outdoor.json"] {
        let whole = app.get(address).await;
        let etag = whole.header("etag").map(str::to_owned);
        let changed = whole
            .header("last-modified")
            .expect("a public file says when it changed")
            .to_owned();

        app.get(address)
            .header("range", "bytes=0-9")
            .await
            .assert_status(206)
            .assert_header("cache-control", policy_of(address));
        app.get(address)
            .header("if-modified-since", &changed)
            .await
            .assert_status(304)
            .assert_header("cache-control", policy_of(address));
        if let Some(etag) = etag {
            app.get(address)
                .header("if-none-match", etag)
                .await
                .assert_status(304)
                .assert_header("cache-control", policy_of(address));
        }
    }
}

/// A file that is not there, or a range the file does not have, must not be remembered.
#[laravel::test]
async fn a_refusal_under_public_is_not_kept(app: Application) {
    let refusals = [
        (app.get("/fonts/no-such-font.woff2").await, 404),
        (app.get("/images/no-such-image.webp").await, 404),
        (app.get("/build/assets/no-such-12345678.js").await, 404),
        (app.get("/map/glyphs/no-such/0-255.pbf").await, 404),
        (
            app.get("/fonts/manrope-700.woff2")
                .header("range", "bytes=99999999-")
                .await,
            416,
        ),
    ];

    for (response, status) in refusals {
        response.assert_status(status);
        let kept = response.header("cache-control").unwrap_or_default();
        assert!(
            !kept.contains("max-age") && !kept.contains("public"),
            "{status}: {kept:?}"
        );
    }
}

/// The two texts under `/map/` are routes, not files: the headers they set themselves stay.
#[laravel::test]
async fn the_texts_under_map_keep_their_own_policy(app: Application) {
    for address in [
        "/map/share-texts",
        "/en/map/share-texts",
        "/map/trim-texts",
        "/es/map/trim-texts",
        "/map/walk-edit-texts",
        "/nn/map/walk-edit-texts",
        "/map/friends-texts",
        "/nn/map/friends-texts",
        "/map/route-texts",
        "/es/map/route-texts",
    ] {
        let response = app.get(address).await;
        response
            .assert_ok()
            .assert_header_contains("cache-control", "public")
            .assert_header_contains("cache-control", "no-cache")
            .assert_header_present("etag");
    }
}

/// A map that cannot fetch a part of itself asks for its own script with HEAD, and offers a reload on a 404 alone
/// (`MapNotes.vue`). A 405 here would leave it saying "try again" for ever.
#[laravel::test]
async fn a_page_can_ask_whether_a_file_of_its_build_is_still_there(app: Application) {
    app.request(Method::HEAD, "/build/assets/no-such-12345678.js")
        .await
        .assert_not_found();
    app.request(Method::HEAD, "/favicon.svg").await.assert_ok();
}
