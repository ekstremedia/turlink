//! The tool page at `/rediger-kart`: a public Inertia page that behaves like a static one. `/gpx` is its first address.
//! It runs outside the `web` group, so it must set no cookie, ask browsers to
//! revalidate (its document names hashed assets that a deploy replaces) and
//! answer a revalidation with an empty 304.

use laravel::testing::prelude::*;

/// Describe both local storage and the separate choice to send a copy to the account.
#[laravel::test]
async fn storage_notice_names_the_local_map_key_and_the_account_copy(app: Application) {
    for (locale, key, account) in [
        (app::support::Locale::Nb, "tilfeldig nøkkel", "kontoen"),
        (app::support::Locale::Nn, "tilfeldig nøkkel", "kontoen"),
        (app::support::Locale::En, "random cache key", "your account"),
        (app::support::Locale::Es, "clave aleatoria", "tu cuenta"),
    ] {
        let text = locale.t("gpx.keep.privacy");
        assert!(text.contains(key) && text.contains(account), "{text}");
        app.get(locale.path("/rediger-kart"))
            .await
            .assert_inertia()
            .satisfies("messages", |messages: serde_json::Value| {
                messages["gpx.keep.privacy"] == text
            });
    }
}

#[laravel::test]
async fn the_gpx_page_is_an_inertia_page(app: Application) {
    app.get("/rediger-kart")
        .await
        .assert_ok()
        .assert_inertia()
        .component("Gpx")
        .equals("satelliteEnabled", false)
        .equals("locale", "nb");
}

fn imagery_enabled() -> Application {
    app::testing::configure()
        .with_envs([("SATELLITE_ENABLED", "true")])
        .create()
}

#[laravel::test(app = imagery_enabled)]
async fn the_editor_offers_imagery_without_sending_any_external_address(app: Application) {
    for path in [
        "/rediger-kart",
        "/nn/rediger-kart",
        "/en/rediger-kart",
        "/es/rediger-kart",
    ] {
        let page = app.get(path).await;
        page.assert_inertia()
            .equals("satelliteEnabled", true)
            .satisfies("messages", |words: serde_json::Value| {
                words["map.layers.open"].is_string()
                    && words["map.layers.satellite_notice"].is_string()
                    && words["gpx.satellite.credit"].is_string()
            });
        assert!(!page.text().contains("arcgisonline"));
    }
}

#[laravel::test]
async fn the_gpx_page_names_itself_in_the_server_html(app: Application) {
    // Set on the server, so the title is there before any JavaScript runs.
    app.get("/rediger-kart")
        .await
        .assert_ok()
        .assert_see_html("<title data-inertia=\"title\">Åpne og rediger GPX-filer på kartet ·");
}

#[laravel::test]
async fn the_gpx_page_sets_no_cookies_and_must_be_revalidated(app: Application) {
    app.get("/rediger-kart")
        .await
        .assert_ok()
        .assert_header_missing("set-cookie")
        .assert_header_contains("cache-control", "no-cache")
        .assert_header_present("etag");
}

#[laravel::test]
async fn a_browser_with_the_current_gpx_page_gets_an_empty_304(app: Application) {
    let first = app.get("/rediger-kart").await;
    let etag = first.header("etag").expect("the gpx page sends an ETag");

    let revalidation = app.get("/rediger-kart").header("if-none-match", etag).await;

    revalidation.assert_status(304);
    assert!(revalidation.text().is_empty(), "a 304 carries no body");
}

/// An Inertia visit from inside the app asks for JSON; it is cached like the
/// document, and the two must not share a cache entry.
#[laravel::test]
async fn an_inertia_visit_gets_json_that_varies_from_the_document(app: Application) {
    let document = app.get("/rediger-kart").await;
    // A visit must send the asset version back, or Inertia answers 409.
    let version = document.assert_inertia().page().version.clone();

    let visit = app
        .get("/rediger-kart")
        .header("x-inertia", "true")
        .header("x-inertia-version", &version)
        .await;

    visit
        .assert_ok()
        .assert_header_missing("set-cookie")
        .assert_header_contains("vary", "X-Inertia");
    assert_ne!(document.header("etag"), visit.header("etag"));
}

#[laravel::test]
async fn the_gpx_page_stays_small(app: Application) {
    // Most of it is texts: every one the tool shows in the page's language, the refusals too, because opening,
    // editing or keeping a file must not wait for the network to say what happened. Only the account's routes and the
    // form that suggests one to everybody fetch theirs when they open (`/community-texts`). The rest is the head (as
    // tags and as the page's data), the theme script, the build's preload links, the first words as HTML and the
    // message for a browser that cannot run the tool.
    // A pin is what was measured plus about 0.5 %, so a bigger number is a decision with its reason here, never drift
    // (`docs/performance.md`, "The size pins").
    // The offline editor also explains how to keep a draft when the storage is slow. Only the site flag
    // travels when imagery is disabled. The editor has a photo button and an offline error message. The gallery's
    // remaining texts wait for a press. Measured after the build at 32,920 / 32,943 / 32,583 / 34,864 bytes.
    // The tool's address became /rediger-kart, which the head (canonical, the other languages, the preview, as tags and
    // as data) and the language links write out: measured at 33,127 / 33,150 / 32,790 / 35,071 bytes.
    // The head identifies the WebApplication. The opening includes help and links to the map and FAQ without scripts.
    // Measured at 34,672 / 34,696 / 34,363 / 36,743 bytes after the build.
    // The way past the header (WCAG 2.4.1) stands before everything else, and its words are also in the page's data for a
    // change of language: 34,851 / 34,874 / 34,533 / 36,929 bytes.
    // The buttons that move the map with single presses have names, and the tool says what became of a place and how many
    // tools a search found (WCAG 2.5.1, 2.5.7 and 4.1.3): 35,621 / 35,635 / 35,255 / 37,729 bytes.
    // The two 3D tilt buttons share their labels with the live map. The built pages now measure
    // 35,873 / 35,884 / 35,477 / 37,974 bytes, with the same 0.5% margin.
    const PINS: [(&str, usize); 4] = [
        ("/rediger-kart", 36_053),
        ("/nn/rediger-kart", 36_064),
        ("/en/rediger-kart", 35_655),
        ("/es/rediger-kart", 38_164),
    ];
    let mut sizes = Vec::new();
    for (path, pin) in PINS {
        let response = app.get(path).await;
        response.assert_ok();
        sizes.push((path, response.text().len(), pin));
    }

    assert!(
        sizes.iter().all(|(_, bytes, pin)| bytes < pin),
        "the documents are {sizes:?} bytes (address, size, pin)"
    );
}

/// A browser the tool cannot run in (no WebAssembly, no module scripts, scripts off) is told so in its own language, by a
/// sentence and a check that are in the document itself: the app's bundle cannot run in such a browser.
#[laravel::test]
async fn the_gpx_page_carries_a_message_for_a_browser_that_cannot_run_it(app: Application) {
    let sentences = [
        ("/rediger-kart", "GPX-verktøyet trenger JavaScript og WebAssembly."),
        ("/nn/rediger-kart", "GPX-verktøyet treng JavaScript og WebAssembly."),
        ("/en/rediger-kart", "The GPX tool needs JavaScript and WebAssembly."),
        (
            "/es/rediger-kart",
            "La herramienta GPX necesita JavaScript y WebAssembly.",
        ),
    ];
    for (path, sentence) in sentences {
        let html = app.get(path).await.text();

        // Once (the text is a `meta.` one, which the page's data does not carry), not shown until the check says otherwise.
        assert_eq!(html.matches(sentence).count(), 1, "{path}");
        assert!(
            html.contains(r#"<div id="tl-unsupported" role="alert" style="display:none;"#),
            "{path}"
        );
        // The check is a classic script in the document, not one of the module scripts that cannot run in that browser;
        // with scripts off a rule in the head shows the sentence.
        assert!(
            html.contains(r#"<script>!function(d){if(!(window.WebAssembly&&"noModule"in"#),
            "{path}"
        );
        assert!(
            html.contains("<noscript><style>.drop-zone{display:none}body{display:flex;flex-direction:column}#tl-unsupported{display:block!important;order:-1}"),
            "{path}"
        );
    }
}

/// The message belongs to the tool: the landing page carries none of it, and the error page does not talk about GPX.
#[laravel::test]
async fn only_the_gpx_page_carries_the_unsupported_browser_message(app: Application) {
    for path in ["/", "/nn", "/en", "/es"] {
        app.get(path).await.assert_dont_see_html("tl-unsupported");
    }
    app.get("/no-such-page").await.assert_dont_see_html("tl-unsupported");
}

/// The map page reads where the tile files are from the page, not from a constant in the
/// browser code: `TILES_URL` can move them to a web server or another host of ours.
#[laravel::test]
async fn the_gpx_page_says_where_the_map_files_are(app: Application) {
    for path in [
        "/rediger-kart",
        "/nn/rediger-kart",
        "/en/rediger-kart",
        "/es/rediger-kart",
    ] {
        app.get(path)
            .await
            .assert_ok()
            .assert_inertia()
            .equals("tilesUrl", "/tiles");
    }
}

// ---------------------------------------------------------------------------------------------
// Installable and usable offline: the manifest, the icons and the service worker's address.
// The worker's own behaviour is tested in the browser (tests/browser/offline.spec.ts) and in
// tests/unit/sw-*.test.ts; what the server owes it is here.

/// Each language of the tool: the address of the page, what its manifest is at and the tool's first address. The manifest
/// and the app's identity stay where they were, so that a browser sees the same app.
const LANGUAGES: [(&str, &str, &str, &str); 4] = [
    ("nb", "/rediger-kart", "/gpx.webmanifest", "/gpx"),
    ("nn", "/nn/rediger-kart", "/nn/gpx.webmanifest", "/nn/gpx"),
    ("en", "/en/rediger-kart", "/en/gpx.webmanifest", "/en/gpx"),
    ("es", "/es/rediger-kart", "/es/gpx.webmanifest", "/es/gpx"),
];

/// A copy installed at the first address stays there (an iPhone keeps the scope it was installed with), so that address
/// answers with the tool itself and not with a redirect. The canonical address is the new one.
#[laravel::test]
async fn the_first_address_serves_the_tool_and_names_the_new_one(app: Application) {
    for (_, page, _, first) in LANGUAGES {
        let old = app.get(first).await;
        old.assert_ok()
            .assert_header_missing("location")
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "public")
            .assert_header_present("etag");
        old.assert_head()
            .link("canonical", &format!("https://turlink.no{page}"));
        let new = app.get(page).await;
        let (old, new) = (old.assert_inertia(), new.assert_inertia());
        assert_eq!(old.page().component, new.page().component, "{first}");
        assert_eq!(old.page().props, new.page().props, "{first}");
    }
}

#[laravel::test]
async fn every_language_of_the_tool_links_its_own_manifest(app: Application) {
    for (code, page, manifest, first) in LANGUAGES {
        for address in [page, first] {
            let response = app.get(address).await;
            response.assert_ok();
            // In the server's own HTML (`data-inertia` marks what the page's head may replace), so a browser finds them
            // before any script runs.
            response.assert_see_html(&format!(
                r#"<link data-inertia="manifest" rel="manifest" href="{manifest}">"#
            ));
            response.assert_see_html(r#"rel="apple-touch-icon" href="/icons/gpx-192.png""#);
            assert!(
                !response.text().contains("serviceWorker"),
                "{code}: the document starts no worker; the page's idle code does"
            );
        }
    }
}

/// The toolbar needs a few of the site header's texts (the brand's name, the theme switch, "Help"'s dialog, the profile
/// link), and not the menu's: the page's data is the same for everyone and stays small. It carries no `auth` either: the
/// profile link follows the device's own hint, as on the landing page.
#[laravel::test]
async fn the_toolbar_gets_its_texts_from_the_page_and_nothing_about_who_is_visiting(app: Application) {
    for (path, brand, theme) in [
        ("/rediger-kart", "TurLink, hjem", "Bruk lyst tema"),
        ("/en/rediger-kart", "TurLink, home", "Use the light theme"),
    ] {
        let page = app.get(path).await;
        page.assert_ok().assert_inertia().missing("auth");
        let messages = page.assert_inertia().page().props["messages"].clone();

        assert_eq!(messages["nav.home_label"], brand, "{path}");
        assert_eq!(messages["nav.theme_light"], theme, "{path}");
        for key in [
            "nav.about",
            "nav.about_terms",
            "nav.about_privacy",
            "nav.about_intro",
            "nav.about_tool.text",
            "nav.close",
            "nav.profile",
            // The toolbar's example button says what the row of the panel says.
            "gpx.open.example",
            "gpx.open.walks",
            "gpx.walk.search",
        ] {
            assert!(messages[key].is_string(), "{path}: {key}");
        }
        for key in [
            "nav.login",
            "nav.register",
            "nav.menu",
            "nav.open_menu",
            "nav.main",
            "nav.example",
        ] {
            assert!(
                messages.get(key).is_none(),
                "{path}: {key} is the site header's, not the toolbar's"
            );
        }
    }
}

/// The browser's chrome takes the page's `theme-color`, and the document's inline script rewrites it when the theme is
/// switched. That only works on the one tag the script finds, so the page has exactly one, the dark default, and the
/// Inertia head (`data-inertia`, replaced by the client) has none beside it.
#[laravel::test]
async fn the_gpx_page_has_one_theme_colour_and_it_is_the_one_the_theme_switch_rewrites(app: Application) {
    for path in [
        "/rediger-kart",
        "/nn/rediger-kart",
        "/en/rediger-kart",
        "/es/rediger-kart",
    ] {
        let html = app.get(path).await.text();

        assert_eq!(html.matches(r#"name="theme-color""#).count(), 1, "{path}");
        assert!(
            html.contains(r##"<meta name="theme-color" content="#081f19">"##),
            "{path}"
        );
        assert!(
            html.contains("meta[name=theme-color]"),
            "{path}: the switch's script writes it"
        );
    }
}

#[laravel::test]
async fn the_manifest_makes_the_tool_installable_in_its_own_language(app: Application) {
    for (code, page, manifest, first) in LANGUAGES {
        let response = app.get(manifest).await;
        response
            .assert_ok()
            .assert_header_contains("content-type", "application/manifest+json")
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "no-cache")
            .assert_header_present("etag");

        let body = response.json();
        assert_eq!(body["lang"], code);
        // The identity an installed app has had from the start.
        assert_eq!(body["id"], first);
        // The app opens at the tool and owns only the tool: the landing page and the rest of the site are outside its scope.
        assert_eq!(body["start_url"], page);
        assert_eq!(body["scope"], page);
        assert_eq!(body["display"], "standalone");
        assert_eq!(body["short_name"], "TurLink GPX");
        assert!(
            body["name"].as_str().is_some_and(|name| name.starts_with("TurLink ")),
            "{code}: {}",
            body["name"]
        );
        assert!(body["description"].as_str().is_some_and(|text| !text.is_empty()));
        // The colour of the tool's toolbar in the default theme (dark): a manifest cannot follow the theme the visitor picks.
        assert_eq!(body["background_color"], "#081f19");
        assert_eq!(body["theme_color"], "#081f19");

        // Opening a .gpx file with the installed app lands on the tool, in its own language.
        let handlers = body["file_handlers"].as_array().expect("file_handlers");
        assert_eq!(handlers.len(), 1);
        assert_eq!(handlers[0]["action"], page);
        assert_eq!(handlers[0]["accept"]["application/gpx+xml"][0], ".gpx");
    }
}

#[laravel::test]
async fn each_language_names_the_app_in_its_own_words(app: Application) {
    let mut names = Vec::new();
    for (_, _, manifest, _) in LANGUAGES {
        names.push(app.get(manifest).await.json()["name"].as_str().unwrap().to_owned());
    }
    assert_eq!(names[0], "TurLink GPX-verktøy");
    assert_eq!(names[2], "TurLink GPX tool");
    assert!(names[1] != names[2] && names[2] != names[3], "{names:?}");
}

#[laravel::test]
async fn the_manifest_icons_exist_and_are_the_sizes_it_says(app: Application) {
    let body = app.get("/gpx.webmanifest").await.json();
    let icons = body["icons"].as_array().expect("icons");
    // 192 and 512 for the home screen and the install dialog, and a maskable one that the system may cut to any shape.
    assert!(
        icons
            .iter()
            .any(|icon| icon["sizes"] == "192x192" && icon["purpose"] == "any")
    );
    assert!(
        icons
            .iter()
            .any(|icon| icon["sizes"] == "512x512" && icon["purpose"] == "any")
    );
    assert!(
        icons
            .iter()
            .any(|icon| icon["sizes"] == "512x512" && icon["purpose"] == "maskable")
    );

    for icon in icons {
        let src = icon["src"].as_str().unwrap();
        let sizes = icon["sizes"].as_str().unwrap();
        let bytes = std::fs::read(format!("public{src}")).unwrap_or_else(|_| panic!("{src} is not in public/"));
        // A PNG's width and height are the two numbers after the signature and the "IHDR" tag.
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n", "{src} is not a PNG");
        let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
        let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
        assert_eq!(format!("{width}x{height}"), sizes, "{src}");

        // And the app serves it, with the right type, so the install dialog can show it.
        app.get(src)
            .await
            .assert_ok()
            .assert_header_contains("content-type", "image/png");
    }
}

#[laravel::test]
async fn a_browser_with_the_current_manifest_gets_an_empty_304(app: Application) {
    let first = app.get("/nn/gpx.webmanifest").await;
    let etag = first.header("etag").expect("the manifest sends an ETag");

    let revalidation = app.get("/nn/gpx.webmanifest").header("if-none-match", etag).await;

    revalidation.assert_status(304);
    assert!(revalidation.text().is_empty());
}

/// The manifest's address of each language is also the scope the page registers its worker under
/// (`resources/js/sw/names.ts`): a worker whose scope is not the app's would install an app that does
/// not work offline. The two sides are written in two languages, so this reads one of them as text.
#[laravel::test]
async fn the_manifest_scopes_are_the_scopes_the_worker_is_registered_under(app: Application) {
    let names = std::fs::read_to_string("resources/js/sw/names.ts").expect("the worker's names");
    for (code, page, manifest, first) in LANGUAGES {
        // The new address, and the first one, whose registrations must go on updating.
        for scope in [page, first] {
            assert!(
                names.contains(&format!("{code}: '{scope}'")),
                "resources/js/sw/names.ts does not register {code} under {scope}"
            );
        }
        assert_eq!(app.get(manifest).await.json()["scope"], page);
    }
}

/// The worker's route follows the file `npm run build` writes: `/gpx-sw.js` answers 200 with a script when
/// `public/build/gpx-sw.js` exists and a plain 404 when it does not (a page whose build has not run, whose registration
/// then fails quietly and the tool works without it), and is never a 500 or a redirect.
///
/// This test does NOT check the worker's headers: `cargo test` runs before `npm run build` in `make verify` and in
/// CI's Rust job, so the file may not be there, and a header check that skips itself then would pass without having
/// looked. The headers (a script type, `no-cache`, no cookie, no other host) are asserted where the build always
/// exists: `tests/browser/offline.spec.ts` ("the worker file and the manifest are served as a browser needs them") and
/// `tests/bundle/gpx.test.mjs` ("the worker is one small file").
#[laravel::test]
async fn the_service_worker_route_follows_the_built_file(app: Application) {
    let response = app.get("/gpx-sw.js").await;
    if std::path::Path::new("public/build/gpx-sw.js").exists() {
        response.assert_ok();
    } else {
        response.assert_not_found();
    }
}

#[laravel::test]
async fn the_landing_page_knows_nothing_of_the_app_or_the_worker(app: Application) {
    // The landing page is outside every scope and every manifest: no link, no script file, no worker, in every language.
    // The theme, heading and language switcher run inline. `tests/landing.rs` pins all three.
    for path in ["/", "/nn", "/en", "/es"] {
        let page = app.get(path).await;
        page.assert_ok();
        let html = page.text();
        for word in [
            "manifest",
            "serviceWorker",
            "gpx-sw",
            "<script src",
            "type=\"module\"",
            "apple-touch-icon",
        ] {
            assert!(!html.contains(word), "{path} mentions {word}");
        }
    }
}

#[laravel::test]
async fn the_worker_and_the_manifest_are_not_pages_of_another_language(app: Application) {
    // `/fr/...` and `/nb/...` are not languages of the tool: no manifest there.
    for path in [
        "/fr/gpx.webmanifest",
        "/nb/gpx.webmanifest",
        "/nn/gpx-sw.js",
        "/gpx-sw.json",
    ] {
        app.get(path).await.assert_not_found();
    }
}
