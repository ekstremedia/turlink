//! The `/map` page: a public Inertia page that behaves like a static one. It runs outside the `web` group, so it must
//! set no cookie, ask browsers to revalidate (its document names hashed assets that a deploy replaces), answer a
//! revalidation with an empty 304, and be the same document for everyone: who is looking is found out in the browser, from
//! the device's own hint, never by the server (`resources/js/record/account.ts`).

use laravel::testing::prelude::*;

/// The four addresses and the language each answers in.
const PAGES: [(&str, &str); 4] = [
    ("/kart", "nb"),
    ("/nn/kart", "nn"),
    ("/en/kart", "en"),
    ("/es/kart", "es"),
];

#[laravel::test]
async fn the_map_page_is_an_inertia_page_in_every_language(app: Application) {
    for (path, lang) in PAGES {
        app.get(path)
            .await
            .assert_ok()
            .assert_inertia()
            .component("Map")
            .equals("satelliteEnabled", false)
            .has("tilesUrl")
            .has("languages")
            .equals("locale", lang);
    }
}

fn imagery_enabled() -> Application {
    app::testing::configure()
        .with_envs([("SATELLITE_ENABLED", "true")])
        .create()
}

#[laravel::test(app = imagery_enabled)]
async fn enabling_imagery_only_offers_the_choice(app: Application) {
    let page = app.get("/kart").await;
    page.assert_inertia().equals("satelliteEnabled", true);
    assert!(!page.text().contains("arcgisonline"));
}

#[laravel::test]
async fn the_map_page_names_itself_in_the_server_html(app: Application) {
    // Set on the server, so the title is there before any JavaScript runs.
    for (path, lang) in PAGES {
        app.get(path)
            .await
            .assert_ok()
            .assert_see_html(&format!(r#"<html lang="{lang}" data-theme="dark">"#))
            .assert_see_html("<title data-inertia=\"title\">")
            .assert_see("TurLink");
    }
    app.get("/kart")
        .await
        .assert_see("Turkart på nett – merkede stier og turruter i Norge");
    app.get("/en/kart")
        .await
        .assert_see("Norway hiking map – find marked trails and routes");
}

#[laravel::test]
async fn the_map_page_sets_no_cookies_and_must_be_revalidated(app: Application) {
    for (path, _) in PAGES {
        app.get(path)
            .await
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "no-cache")
            .assert_header_contains("cache-control", "public")
            .assert_header_present("etag");
    }
}

#[laravel::test]
async fn a_browser_with_the_current_map_page_gets_an_empty_304(app: Application) {
    let first = app.get("/kart").await;
    let etag = first.header("etag").expect("the map page sends an ETag");

    let revalidation = app.get("/kart").header("if-none-match", etag).await;

    revalidation.assert_status(304);
    assert!(revalidation.text().is_empty(), "a 304 carries no body");
}

/// The page is one document for every visitor: a session cookie or a bearer token changes nothing in it and is never
/// answered with a cookie. The account is found in the browser, by a request the page makes itself.
#[laravel::test]
async fn the_map_page_is_the_same_document_for_everyone(app: Application) {
    let guest = app.get("/kart").await;
    let with_cookie = app
        .get("/kart")
        .header("cookie", "turlink-session=abc; XSRF-TOKEN=def")
        .await;
    let with_token = app.get("/kart").header("authorization", "Bearer tl_x").await;

    with_cookie.assert_ok().assert_header_missing("set-cookie");
    with_token.assert_ok().assert_header_missing("set-cookie");
    assert_eq!(guest.text(), with_cookie.text(), "a cookie changed the document");
    assert_eq!(guest.text(), with_token.text(), "a token changed the document");
    assert_eq!(guest.header("etag"), with_cookie.header("etag"));
    // And it says nothing about an account: no `auth` prop, no name, no badge.
    assert!(
        !guest.text().contains("&quot;auth&quot;"),
        "the document carries an account"
    );
}

/// An Inertia visit from inside the app asks for JSON; it is cached like the document, and the two must not share a cache
/// entry.
#[laravel::test]
async fn an_inertia_visit_gets_json_that_varies_from_the_document(app: Application) {
    let document = app.get("/kart").await;
    // A visit must send the asset version back, or Inertia answers 409.
    let version = document.assert_inertia().page().version.clone();

    let visit = app
        .get("/kart")
        .header("x-inertia", "true")
        .header("x-inertia-version", &version)
        .await;

    visit
        .assert_ok()
        .assert_header_missing("set-cookie")
        .assert_header_contains("vary", "X-Inertia");
    assert_ne!(document.header("etag"), visit.header("etag"));
}

/// The page sends the texts of the screen in its own language and nothing of the other pages or languages: the contract's
/// ids' words, the `nav.` texts of the compact header, the menu and the About dialog, and the day names of a guest's walk.
#[laravel::test]
async fn the_map_page_carries_only_its_own_texts_in_its_own_language(app: Application) {
    let spanish = app.get("/es/kart").await.text();

    assert!(spanish.contains("Grabar ruta"), "the Spanish record button is missing");
    assert!(spanish.contains("map.layers.heat_many") && spanish.contains("nav.more"));
    for foreign in [
        "Ta opp tur",
        "Record a trip",
        // Another page's texts: the GPX tool's, the landing page's, the account forms'.
        "o suelta el archivo aqu",
        "Abrir el mapa",
        "Contraseña",
    ] {
        assert!(!spanish.contains(foreign), "the /es/map document contains {foreign:?}");
    }
    // The head's texts are the server's: the browser is not sent them a second time as messages.
    assert!(!spanish.contains("meta.map.title"));
    // The contract's ids are the code's; the page's data holds texts only for what it shows.
    let norwegian = app.get("/kart").await;
    norwegian.assert_inertia().has("messages").has("languages");
}

/// The share sheet's texts are not in the map's document: only an account that shares a trip needs them, and the page is
/// the same for everyone, so they are fetched when the sheet is first opened (`/map/share-texts`, per language), with the
/// sheet's code. The document keeps the two rows of the trip menu that lead to the sheet (`map.trips.share`,
/// `map.trips.open_page`).
#[laravel::test]
async fn the_share_sheets_texts_come_on_their_own_and_not_with_the_map_page(app: Application) {
    for (prefix, code) in [("", "nb"), ("/nn", "nn"), ("/en", "en"), ("/es", "es")] {
        let document = app.get(format!("{prefix}/kart")).await.text();
        assert!(document.contains("map.review.publish"));
        assert!(
            !document.contains("share.sheet."),
            "{code}: the map page carries the sheet's texts"
        );
        assert!(
            document.contains("map.trips.share"),
            "{code}: the trip menu's row is missing"
        );

        assert!(!document.contains("friends.add_label"));
        let friends = app.get(format!("{prefix}/map/friends-texts")).await;
        friends
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "public")
            .assert_header_present("etag");

        let texts = app.get(format!("{prefix}/map/share-texts")).await;
        texts
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "public")
            .assert_header_contains("cache-control", "no-cache")
            .assert_header_present("etag");
        let sent = texts.json();
        let sent = sent.as_object().expect("an object of texts");

        // The sheet also launches a route submission. Its form texts are still lazy.
        let catalog: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(format!("lang/{code}.json")).expect("the language file"))
                .expect("valid JSON");
        for key in [
            "friends.add_label",
            "friends.changed",
            "api.error.friend_unavailable",
            "account.error.throttled",
        ] {
            assert_eq!(friends.json()[key], catalog[key]);
        }
        let wanted: Vec<&String> = catalog
            .as_object()
            .expect("an object")
            .keys()
            .filter(|key| key.starts_with("share.sheet."))
            .collect();
        assert!(wanted.len() > 30, "{code}: the sheet has about forty texts");
        assert_eq!(sent.len(), wanted.len(), "{code}");
        for key in wanted {
            assert_eq!(sent.get(key), catalog.get(key), "{code}: {key}");
        }
    }

    // Like the page: revalidated, and a 304 with no body when nothing changed.
    let first = app.get("/en/map/share-texts").await;
    let etag = first.header("etag").expect("an ETag");
    let again = app.get("/en/map/share-texts").header("if-none-match", etag).await;
    again.assert_status(304);
    assert!(again.text().is_empty());
}

/// The finder's route views have texts of their own too (`/map/route-texts`, per language), fetched with their code when the
/// finder first opens: `routes.` and the reasons a route cannot be followed (`catalogue.follow.`). The document carries only
/// the sentence for when they cannot be fetched.
#[laravel::test]
async fn the_route_views_texts_come_on_their_own_and_not_with_the_map_page(app: Application) {
    for (prefix, code) in [("", "nb"), ("/nn", "nn"), ("/en", "en"), ("/es", "es")] {
        let document = app.get(format!("{prefix}/kart")).await.text();
        assert!(
            !document.contains("\"routes.") && !document.contains("catalogue.follow."),
            "{code}: the map page carries the route views' texts"
        );
        assert!(document.contains("map.finder.routes_failed"), "{code}");

        let texts = app.get(format!("{prefix}/map/route-texts")).await;
        texts
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "public")
            .assert_header_contains("cache-control", "no-cache")
            .assert_header_present("etag");
        let sent = texts.json();
        let sent = sent.as_object().expect("an object of texts");
        let catalog: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(format!("lang/{code}.json")).expect("the language file"))
                .expect("valid JSON");
        let wanted: Vec<&String> = catalog
            .as_object()
            .expect("an object")
            .keys()
            .filter(|key| {
                key.starts_with("routes.")
                    || key.starts_with("catalogue.follow.")
                    || key.starts_with("trip.story.")
                    || matches!(
                        key.as_str(),
                        "gpx.edit.route.previous"
                            | "gpx.edit.route.next"
                            | "walk.up"
                            | "nav.new_tab"
                            | "community.photos.photo"
                            | "community.photos.relief"
                            | "community.photos.zone"
                            | "community.photos.size"
                            | "community.photos.invalid"
                            | "community.editor.preview_zoom_in"
                            | "community.editor.preview_zoom_out"
                            | "community.editor.preview_fit"
                    )
            })
            .collect();
        assert!(wanted.len() > 60, "{code}: the views have about eighty texts");
        assert_eq!(sent.len(), wanted.len(), "{code}");
        for key in wanted {
            assert_eq!(sent[key.as_str()], catalog[key.as_str()], "{code}: {key}");
        }
    }
}

/// The trimmer's texts (`trim.`) come on their own too, when a trip is first cut; the document keeps the menu's row and the
/// words for a trimmer that would not open (`map.trips.trim*`).
#[laravel::test]
async fn the_trimmers_texts_come_on_their_own_and_not_with_the_map_page(app: Application) {
    for (prefix, code) in [("", "nb"), ("/nn", "nn"), ("/en", "en"), ("/es", "es")] {
        let document = app.get(format!("{prefix}/kart")).await.text();
        assert!(
            !document.contains("trim.confirm"),
            "{code}: the map page carries the trimmer's texts"
        );
        assert!(
            document.contains("map.trips.trim_waiting"),
            "{code}: the trip menu's row is missing"
        );

        let texts = app.get(format!("{prefix}/map/trim-texts")).await;
        texts
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "public")
            .assert_header_present("etag");
        let catalog: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(format!("lang/{code}.json")).expect("the language file"))
                .expect("valid JSON");
        let wanted = catalog
            .as_object()
            .expect("an object")
            .iter()
            .filter(|(key, _)| key.starts_with("trim."))
            .collect::<Vec<_>>();
        let sent = texts.json();
        assert_eq!(
            sent.as_object().expect("an object of texts").len(),
            wanted.len(),
            "{code}"
        );
        for (key, text) in wanted {
            assert_eq!(sent.get(key), Some(text), "{code}: {key}");
        }
    }
}

/// The weather is the site's configuration, not a visitor's: off unless `YR_ENABLED` says otherwise, the same for
/// everyone, and said in the public document so that a page with it off fetches and asks nothing.
#[laravel::test]
async fn the_map_page_says_whether_the_weather_is_switched_on(app: Application) {
    for (path, _) in PAGES {
        app.get(path).await.assert_inertia().equals("weather", false);
    }
}

fn weather_on() -> Application {
    app::testing::configure()
        .with_envs([
            ("YR_ENABLED", "true"),
            ("YR_USER_AGENT", "turlink-tests/1.0 (tests@turlink.invalid)"),
        ])
        .create()
}

#[laravel::test(app = weather_on)]
async fn a_site_with_the_weather_on_says_so_and_the_page_is_still_public(app: Application) {
    app.get("/kart")
        .await
        .assert_ok()
        .assert_header_missing("set-cookie")
        .assert_header_contains("cache-control", "public")
        .assert_inertia()
        .equals("weather", true);
}

/// The chip's words come with the chip, and the box's with the box: none of them in the document, and neither address
/// carries the other's.
#[laravel::test]
async fn the_weathers_texts_come_on_their_own_and_not_with_the_map_page(app: Application) {
    for (prefix, code) in [("", "nb"), ("/nn", "nn"), ("/en", "en"), ("/es", "es")] {
        let document = app.get(format!("{prefix}/kart")).await.text();
        assert!(
            !document.contains("weather.sym.") && !document.contains("weather.box."),
            "{code}: the map page carries the weather's texts"
        );

        let catalog: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(format!("lang/{code}.json")).expect("the language file"))
                .expect("valid JSON");
        for (address, groups) in [
            ("weather-texts", &["weather.chip.", "weather.sym."][..]),
            ("weather-box-texts", &["weather.box.", "radar.key."][..]),
        ] {
            let texts = app.get(format!("{prefix}/map/{address}")).await;
            texts
                .assert_ok()
                .assert_header_missing("set-cookie")
                .assert_header_contains("cache-control", "public")
                .assert_header_present("etag");
            let wanted = catalog
                .as_object()
                .expect("an object")
                .iter()
                .filter(|(key, _)| groups.iter().any(|group| key.starts_with(group)))
                .collect::<Vec<_>>();
            let sent = texts.json();
            assert_eq!(
                sent.as_object().expect("an object of texts").len(),
                wanted.len(),
                "{code} {address}"
            );
            assert!(!wanted.is_empty(), "{code} {address}");
            for (key, text) in wanted {
                assert_eq!(sent.get(key), Some(text), "{code}: {key}");
            }
        }
    }
}

/// The danger warnings are the site's configuration too: off unless `WARNINGS_ENABLED` says otherwise, and a page with
/// them off offers, fetches and asks nothing.
#[laravel::test]
async fn the_map_page_says_whether_the_warnings_are_switched_on(app: Application) {
    for (path, _) in PAGES {
        app.get(path).await.assert_inertia().equals("warnings", false);
    }
}

fn warnings_on() -> Application {
    app::testing::configure()
        .with_envs([("WARNINGS_ENABLED", "true")])
        .create()
}

#[laravel::test(app = warnings_on)]
async fn a_site_with_the_warnings_on_says_so_and_the_page_is_still_public(app: Application) {
    app.get("/kart")
        .await
        .assert_ok()
        .assert_header_missing("set-cookie")
        .assert_header_contains("cache-control", "public")
        .assert_inertia()
        .equals("warnings", true);
}

/// The precipitation radar is the site's configuration too, and needs a name to ask MET by: without one of the two the page
/// offers, fetches and asks nothing.
#[laravel::test]
async fn the_map_page_says_whether_the_radar_is_switched_on(app: Application) {
    for (path, _) in PAGES {
        app.get(path).await.assert_inertia().equals("radar", false);
    }
}

fn radar_asked_by(user_agent: &str) -> Application {
    app::testing::configure()
        .with_envs([("RADAR_ENABLED", "true"), ("YR_USER_AGENT", user_agent)])
        .create()
}

fn radar_on() -> Application {
    radar_asked_by("turlink-tests hei@example.com")
}

fn radar_without_a_name() -> Application {
    radar_asked_by(" ")
}

#[laravel::test(app = radar_on)]
async fn a_site_with_the_radar_on_says_so_and_the_page_is_still_public(app: Application) {
    app.get("/kart")
        .await
        .assert_ok()
        .assert_header_missing("set-cookie")
        .assert_header_contains("cache-control", "public")
        .assert_inertia()
        .equals("radar", true);
}

#[laravel::test(app = radar_without_a_name)]
async fn a_radar_that_nobody_can_ask_for_is_not_offered(app: Application) {
    app.get("/kart").await.assert_inertia().equals("radar", false);
}

/// The strip's words come with its code. The document has what stands before it: the switch, the credits, and a fetch of that
/// code that takes long or fails (`map.radar.*`).
#[laravel::test]
async fn the_radars_texts_come_on_their_own_and_not_with_the_map_page(app: Application) {
    for (prefix, code) in [("", "nb"), ("/nn", "nn"), ("/en", "en"), ("/es", "es")] {
        let document = app.get(format!("{prefix}/kart")).await.text();
        assert!(
            document.contains("map.radar.switch") && !document.contains("radar.key."),
            "{code}: the map page has no name for the switch, or carries the strip's texts"
        );

        let texts = app.get(format!("{prefix}/map/radar-texts")).await;
        texts
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "public")
            .assert_header_contains("cache-control", "no-cache")
            .assert_header_present("etag");
        let sent = texts.json();
        let sent = sent.as_object().expect("an object of texts");
        assert!(sent.contains_key("radar.key.light"), "{code}");
        assert!(sent.keys().all(|key| key.starts_with("radar.")), "{code}");
    }
}

/// The warnings' words come with the code that shows them: the document keeps only what the layers panel, the credits
/// and a failed fetch of that code say (`map.warnings.*`).
#[laravel::test]
async fn the_warnings_texts_come_on_their_own_and_not_with_the_map_page(app: Application) {
    for (prefix, code) in [("", "nb"), ("/nn", "nn"), ("/en", "en"), ("/es", "es")] {
        let document = app.get(format!("{prefix}/kart")).await.text();
        assert!(
            !document.contains("warnings.note.") && !document.contains("warnings.problem."),
            "{code}: the map page carries the warnings' texts"
        );
        assert!(
            document.contains("map.warnings.avalanche"),
            "{code}: the switch has no name"
        );

        let texts = app.get(format!("{prefix}/map/warning-texts")).await;
        texts
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "public")
            .assert_header_contains("cache-control", "no-cache")
            .assert_header_present("etag");
        let catalog: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(format!("lang/{code}.json")).expect("the language file"))
                .expect("valid JSON");
        let wanted = catalog
            .as_object()
            .expect("an object")
            .iter()
            .filter(|(key, _)| key.starts_with("warnings."))
            .collect::<Vec<_>>();
        let sent = texts.json();
        assert_eq!(
            sent.as_object().expect("an object of texts").len(),
            wanted.len(),
            "{code}"
        );
        assert!(!wanted.is_empty(), "{code}");
        for (key, text) in wanted {
            assert_eq!(sent.get(key), Some(text), "{code}: {key}");
        }
    }
}

/// The box's credit links where the package says MET's is.
#[test]
fn the_weather_box_credits_met_at_the_packages_address() {
    let source = std::fs::read_to_string("resources/js/components/map/WeatherBox.vue").expect("the weather box");
    assert!(source.contains(laravel_yr::credit::URL));
}

/// The size of the document in each language. A pin is what was measured plus about 0.5 %, so a bigger number is a decision
/// with its reason here, never drift (`docs/performance.md`, "The size pins"). The document is the same for everyone, so the
/// numbers hold for a visitor with a cookie too (`the_map_page_is_the_same_document_for_everyone`).
///
/// Most of it is the texts the screen may have to show without a network, such as following a route, a walk that could not
/// be sent and the question before logging out. The panels that only some visitors open fetch theirs
/// (`src/http/handlers/map_texts.rs`). The rest is the head (as tags and as the page's data), the theme script, the build's
/// preload links and what the page says to a browser that runs no scripts.
#[laravel::test]
async fn the_map_page_stays_small_in_every_language(app: Application) {
    // The offline screen explains failed reads of shared walks and can reload a replaced build, even
    // when it cannot fetch any more scripts. Measured after `npm run build`: 26,785 / 26,890 / 27,130 / 28,397 bytes.
    //
    // The Norwegian addresses add 16 bytes: `/kart` is one byte longer than `/map` in each of 19 places, `/om` three
    // shorter than `/about`. Before them the document had already grown to 26,920 / 27,026 / 27,262 / 28,530, one byte
    // over the Bokmål and Nynorsk pins. With them: 26,936 / 27,042 / 27,278 / 28,546.
    //
    // The chooser opens from a cached heatmap, including offline. Its title and More button add 53 / 54 / 55 / 60
    // bytes to this build. Measured with both texts and the current preload links after `npm run build`:
    // 27,169 / 27,276 / 27,487 / 28,784 bytes. Keep the same 0.5% margin.
    // The hiking map heading, help and links to the GPX tool and FAQ are also available without scripts.
    // Measured at 27,647 / 27,744 / 27,953 / 29,168 bytes after the build.
    //
    // What only the eye could tell is said in words as well (WCAG 2.2): what the map shows and the keys that move it, the
    // buttons that move and turn it, the way along a followed route, and the question before a hidden zone is removed. They
    // are needed with the map and without a network, and add some 2,200 bytes (600 compressed).
    // Measured at 30,172 / 30,278 / 30,533 / 31,875 bytes after the build.
    //
    // So is where a followed friend walks, who has come to the map, that a track is being fetched for trimming, that a trip is
    // deleted and that the goal of a route is reached (WCAG 1.1.1, 4.1.3): some 430 bytes, heard while the map is in use.
    // Measured at 30,598 / 30,702 / 30,968 / 32,330 bytes after the build.
    // Two tilt labels and the shared view-link preload for the 3D pitch limit take the built pages to
    // 30,834 / 30,934 / 31,186 / 32,579 bytes. Keep the 0.5% margin.
    const PINS: [(&str, usize); 4] = [
        ("/kart", 30_989),
        ("/nn/kart", 31_089),
        ("/en/kart", 31_342),
        ("/es/kart", 32_742),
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
