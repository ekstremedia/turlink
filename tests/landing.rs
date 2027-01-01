//! The landing page, in all four languages, and the promises that keep it
//! fast: one HTML response with three small inline scripts, no script or stylesheet
//! file, nothing from other hosts, no cookies, and cacheable.
//! (Which text each address shows is in `languages.rs`.)

use laravel::testing::prelude::*;

/// The landing page's four addresses: Bokmål, Nynorsk, English, Spanish.
const ADDRESSES: [&str; 4] = ["/", "/nn", "/en", "/es"];

/// Only the theme, changing words and language switcher execute. The two JSON-LD blocks are data.
fn inline_scripts(html: &str) -> Vec<&str> {
    let data = r#" type="application/ld+json">"#;
    assert_eq!(html.matches(&format!("<script{data}")).count(), 2);
    html.split("<script")
        .skip(1)
        .filter(|rest| !rest.starts_with(data))
        .map(|rest| rest.split("</script>").next().unwrap_or_default())
        .collect()
}

/// The words that take turns in the heading, as the page's script reads them: `word`, or `word:act`.
fn changing_words(html: &str) -> Vec<&str> {
    html.split(r#"data-words=""#)
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .map(|words| words.split('|').collect())
        .unwrap_or_default()
}

#[laravel::test]
async fn the_landing_page_says_what_turlink_is_and_leads_to_the_tool(app: Application) {
    app.get("/")
        .await
        .assert_ok()
        .assert_view_is("landing")
        .assert_see("TurLink")
        .assert_see("Finn turer i nærheten på turkartet. Ta opp og del turen.")
        .assert_see_html(r#"<html lang="nb" data-theme="dark">"#);
}

/// Keep both the shared SVG and its inline stylesheet out of the ridge photograph.
#[laravel::test]
async fn the_landing_page_leaves_the_ridge_clear_in_every_language(app: Application) {
    for address in ADDRESSES {
        app.get(address)
            .await
            .assert_ok()
            .assert_see_html(r#"class="ridge sunset""#)
            .assert_see_html(r#"class="ridge daylight""#)
            .assert_dont_see_html("page-contours")
            .assert_dont_see_html(r#"id="heart""#);
    }
}

/// Screen readers and search engines get one heading that never changes. What people see is two lines beside it: a word
/// that takes turns, over one that stands still.
#[laravel::test]
async fn the_heading_opens_with_its_first_word_over_the_one_that_stands_still(app: Application) {
    for (address, heading, first, still) in [
        ("/", "Turkart for Norge – finn og del turer", "God", "tur."),
        ("/nn", "Turkart for Noreg – finn og del turar", "God", "tur."),
        (
            "/en",
            "Hiking map of Norway – find and share hikes",
            "Enjoy your",
            "walk.",
        ),
        ("/es", "Mapa de senderismo de Noruega", "Buena", "ruta."),
    ] {
        let response = app.get(address).await;
        response
            .assert_see_html(&format!(r#"<h1 class="sr-only">{heading}</h1>"#))
            // Both elements that take turns hold the word from the start, so that both are painted.
            .assert_see_html(&format!(
                r#"<span>{first}</span><span class="next">{first}</span></span>"#
            ))
            .assert_see_html(&format!(r#"<span aria-hidden="true">{still}</span>"#));

        let html = response.text();
        assert_eq!(html.matches("<h1").count(), 1, "{address}: one heading");
        // The word on show was shown last, so the script's list ends with it.
        assert_eq!(changing_words(&html).last(), Some(&first), "{address}");
    }
}

#[laravel::test]
async fn every_language_has_words_enough_to_take_turns(app: Application) {
    for address in ADDRESSES {
        let html = app.get(address).await.text();
        // Without the acts: a word that acts must not stand in the plain list too.
        let mut words: Vec<&str> = changing_words(&html)
            .into_iter()
            .map(|entry| entry.split(':').next().unwrap_or_default())
            .collect();

        assert!(words.len() >= 10, "{address} has only {words:?}");
        assert!(
            words.iter().all(|word| !word.is_empty() && word.trim() == *word),
            "{address}: an empty word, or one with space around it: {words:?}"
        );
        // "Finn tur." needs no article, so in Norwegian every one is a single word. English and Spanish need theirs.
        if ["/", "/nn"].contains(&address) {
            assert!(!words.iter().any(|word| word.contains(' ')), "{address}: {words:?}");
        }
        let all = words.len();
        words.sort_unstable();
        words.dedup();
        assert_eq!(words.len(), all, "{address} has a word twice");
    }
}

/// Three words act what they say, and the page's script is told which (`resources/css/landing.css` moves them). The
/// word the page opens with is none of them: it has no entrance.
#[laravel::test]
async fn three_words_act_what_they_say_in_every_language(app: Application) {
    for (address, walks, stretches, grows) in [
        ("/", "Gå", "Lang", "Liten"),
        ("/nn", "Gå", "Lang", "Liten"),
        ("/en", "Take a", "Long", "Short"),
        ("/es", "Haz una", "Larga", "Pequeña"),
    ] {
        let html = app.get(address).await.text();
        let words = changing_words(&html);
        let acting: Vec<&str> = words.iter().copied().filter(|word| word.contains(':')).collect();

        assert_eq!(
            acting,
            [
                format!("{walks}:walks"),
                format!("{stretches}:stretches"),
                format!("{grows}:grows")
            ],
            "{address}"
        );
        assert!(!words.last().is_some_and(|first| first.contains(':')), "{address}");
    }
}

/// The page asks for one thing: open the map of its language. Nothing beside it competes.
#[laravel::test]
async fn the_page_has_one_main_button_and_it_opens_the_map_in_every_language(app: Application) {
    for (address, prefix, words) in [
        ("/", "", "Åpne kartet"),
        ("/nn", "/nn", "Opne kartet"),
        ("/en", "/en", "Open the map"),
        ("/es", "/es", "Abrir el mapa"),
    ] {
        let page = app.get(address).await.text();

        assert!(
            page.contains(&format!(
                r#"<a class="btn primary big" href="{prefix}/kart/">{words}</a>"#
            )),
            "{address}: the button that opens the map is missing"
        );
        assert_eq!(page.matches(r#"class="btn"#).count(), 1, "{address}: one button");
    }
}

/// Words that change by themselves need a way to stop them (WCAG 2.2.2). The button holds both of its names, and the
/// style shows the one that is true now.
#[laravel::test]
async fn a_button_beside_the_heading_stops_the_words_in_every_language(app: Application) {
    for (address, stop, go) in [
        ("/", "Stopp ordene", "La ordene skifte"),
        ("/nn", "Stopp orda", "La orda skifte"),
        ("/en", "Stop the words", "Let the words change"),
        ("/es", "Detener las palabras", "Dejar que cambien las palabras"),
    ] {
        let html = app.get(address).await.text();
        let button = html
            .split(r#"<button type="button" class="square hold">"#)
            .nth(1)
            .and_then(|rest| rest.split("</button>").next())
            .unwrap_or_else(|| panic!("{address}: no button that stops the words"));

        let names: Vec<&str> = button
            .split(r#"<span class="sr-only">"#)
            .skip(1)
            .filter_map(|rest| rest.split("</span>").next())
            .collect();
        assert_eq!(names, [stop, go], "{address}");
    }
}

/// The first stop of the page leads past the header, to the part that is this page's own (WCAG 2.4.1).
#[laravel::test]
async fn the_first_link_leads_past_the_header_in_every_language(app: Application) {
    for address in ADDRESSES {
        let html = app.get(address).await.text();
        let first = html.find("<a ").expect("a link");

        assert!(
            html[first..].starts_with(r##"<a class="skip" href="#main">"##),
            "{address}"
        );
        assert!(html.contains(r#"<main id="main" tabindex="-1""#), "{address}");
    }
}

#[laravel::test]
async fn the_page_leads_to_the_tool_and_the_account_in_its_own_language(app: Application) {
    for (address, prefix) in [("/", ""), ("/nn", "/nn"), ("/en", "/en"), ("/es", "/es")] {
        let response = app.get(address).await;

        for page in [
            "/kart/",
            "/rediger-kart",
            "/om",
            "/oppdateringer",
            "/kilder",
            "/personvern",
            "/vilkar",
            "/tilgjengelighet",
            "/logg-inn",
            "/profil",
        ] {
            response.assert_see_html(&format!(r#"href="{prefix}{page}""#));
        }
        // A new account is made from the login page.
        response.assert_dont_see_html(&format!(r#"href="{prefix}/opprett-konto""#));
    }

    // Both links are in the document; the device's hint picks one (base.css).
    app.get("/en")
        .await
        .assert_see_html(r#"<a class="quiet-link when-guest" href="/en/logg-inn">Log in</a>"#)
        .assert_see_html(r#"<a class="quiet-link when-account" href="/en/profil">My profile</a>"#);
}

/// One flag opens the four links without scripts. The Norwegian variants share a flag and keep distinct names.
#[laravel::test]
async fn the_header_has_the_current_language_flag_and_the_theme_button(app: Application) {
    for (address, flag, name) in [
        ("/", "no", "Norsk bokmål"),
        ("/nn", "no", "Nynorsk"),
        ("/en", "gb", "English"),
        ("/es", "es", "Español"),
    ] {
        let html = app.get(address).await.text();
        let header = html
            .split("</header>")
            .next()
            .unwrap()
            .split("<header")
            .nth(1)
            .expect("header");
        assert_eq!(header.matches("hreflang=").count(), 4, "{address}");
        assert_eq!(header.matches(r#"aria-current="page""#).count(), 1, "{address}");
        assert!(header.contains("data-theme-switch"), "{address}");
        let summary = header
            .split(r#"<details class="lang">"#)
            .nth(1)
            .and_then(|menu| menu.split("</summary>").next())
            .unwrap_or_else(|| panic!("{address}: no language menu in the header"));
        assert_eq!(header.matches("data-flag=").count(), 1, "{address}");
        assert!(summary.contains(&format!(r#"data-flag="{flag}""#)), "{address}");
        assert!(summary.contains(name), "{address}: the disclosure says {summary}");
        assert_eq!(summary.matches("<svg").count(), 1, "{address}");
        let footer = html.split("<footer").nth(1).unwrap().split("</footer>").next().unwrap();
        assert!(
            !footer.contains("hreflang=") && !footer.contains("data-theme-switch"),
            "{address}"
        );
    }
}

/// An icon the template asks for by a name `resources/icons.json` lacks would render as an empty
/// `<svg>`: nothing on the page, and nothing in the logs.
#[laravel::test]
async fn every_icon_on_the_page_has_a_drawing(app: Application) {
    let html = app.get("/").await.text();

    assert!(html.matches("<svg").count() >= 4, "the page has its icons");
    assert!(!html.contains("\"></svg>"), "an icon is empty");
}

#[laravel::test]
async fn the_landing_page_describes_itself_to_search_engines_and_link_previews(app: Application) {
    app.get("/")
        .await
        .assert_see_html(r#"<meta name="description""#)
        .assert_see_html(r#"<link rel="canonical" href="https://turlink.no/">"#)
        .assert_see_html(r#"<meta property="og:title""#);
}

#[laravel::test]
async fn the_landing_page_has_three_small_inline_scripts_and_loads_no_file_for_them(app: Application) {
    for address in ADDRESSES {
        let response = app.get(address).await;
        response
            .assert_dont_see_html("<script src")
            .assert_dont_see_html(r#"rel="stylesheet""#)
            .assert_dont_see_html(r#"rel="preconnect""#)
            .assert_dont_see_html(r#"rel="modulepreload""#)
            .assert_dont_see_html("<img")
            .assert_dont_see_html("@import");

        let html = response.text();
        let scripts = inline_scripts(&html);
        assert_eq!(
            scripts.len(),
            3,
            "{address} has scripts for the theme, changing words and language"
        );
        // Only the theme blocks the first paint. The words' script also stops them and remembers that on the device. The
        // language script replaces translated regions on demand, closes its menu and answers the skip link.
        for (script, limit) in scripts.iter().zip([700, 660, 2_600]) {
            // The tag itself is bare: no `src`, no `type="module"`, nothing to fetch.
            assert!(script.starts_with('>'), "{address}: a script tag has attributes");
            assert!(
                script.len() < limit,
                "{address}: an inline script grew to {} bytes, over {limit}",
                script.len()
            );
        }
        // The theme's comes first, in the head, so that it runs before the first paint.
        assert!(scripts[0].contains("turlink-theme") && scripts[0].contains("turlink-account"));
        assert!(scripts[1].contains("data-words"));
        assert!(scripts[2].contains("history.pushState"));
    }
}

/// What the page fetches after its own HTML is ours: two fonts it preloads, and the files its
/// inline CSS names (the third font, and each theme’s phone, standard and high-resolution photos).
#[laravel::test]
async fn everything_the_page_fetches_is_served_by_turlink(app: Application) {
    let html = app.get("/").await.text();

    for file in [
        "/fonts/manrope-700.woff2",
        "/fonts/dm-sans-400.woff2",
        "/fonts/dm-sans-700.woff2",
        "/images/ridge-sunset.webp",
        "/images/ridge-sunset-hd.webp",
        "/images/ridge-sunset-phone.webp",
        "/images/ridge-daylight.webp",
        "/images/ridge-daylight-hd.webp",
        "/images/ridge-daylight-phone.webp",
        "/favicon.svg",
    ] {
        assert!(html.contains(file), "the page no longer names {file}");
        app.get(file).await.assert_ok();
    }
    assert_eq!(
        html.matches(r#"rel="preload""#).count(),
        2,
        "only the two fonts of the first screen"
    );
}

/// GitHub is a destination in the footer. Only following the link may contact it.
#[laravel::test]
async fn the_landing_page_has_nothing_from_other_hosts(app: Application) {
    for address in ADDRESSES {
        let html = app.get(address).await.text();

        let repository = r#"<a class="github" href="https://github.com/ekstremedia/turlink""#;
        let footer = html.split_once("<footer").unwrap().1.split_once("</footer>").unwrap().0;
        assert!(footer.contains(repository), "{address}: missing repository link");

        // Neither the footer link nor the two JSON-LD contexts load a resource.
        let html = html
            .replacen(repository, "", 1)
            .replacen(r#""@context":"https://schema.org""#, "", 2);
        for (index, _) in html.match_indices("http") {
            let rest = &html[index..];
            assert!(
                rest.starts_with("https://turlink.no") || rest.starts_with("http://www.w3.org/2000/svg"),
                "{address} mentions another host: {}",
                &rest[..rest.len().min(60)]
            );
        }
    }
}

#[laravel::test]
async fn the_landing_page_sets_no_cookies_so_it_can_be_cached(app: Application) {
    for address in ADDRESSES {
        app.get(address)
            .await
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header("cache-control", "public, max-age=300")
            .assert_header_present("etag");
    }
}

#[laravel::test]
async fn a_browser_with_the_current_page_gets_an_empty_304(app: Application) {
    let first = app.get("/").await;
    let etag = first.header("etag").expect("the landing page sends an ETag");

    app.get("/").header("if-none-match", etag).await.assert_status(304);
}

/// What each language of the landing page measured, uncompressed. The limit is 0.5 % above it, so that growth is a
/// decision with its reason here, never drift (`docs/performance.md`, "The size pins"). Two thirds is the inlined
/// stylesheet. The rest is the head, the texts, the icons and three small scripts.
/// To measure again, read the failure message of this test after lowering a limit.
/// The footer’s GitHub link includes its drawing, translated name and tooltip to avoid another request.
/// The hiking map introduction and the WebSite and Organization records in the head add 253–315 bytes.
/// What WCAG asks for adds 2,052–2,079 bytes: about 980 for the button that stops the words (its two drawings and names,
/// its style and the choice it remembers), 430 for a language menu that closes with Escape or a press outside, 400 for
/// the link past the header, and the rest for veils that grow with the reader's text size.
/// Its second round adds 606–610 bytes: the link to accessibility at the foot, lines of links that share the words evenly with
/// the veil as high, room over the button in a low window, and no photograph where the system sets the colours.
const LANDING_MEASURED: [(&str, usize); 4] = [("/", 32_681), ("/nn", 32_728), ("/en", 32_906), ("/es", 32_748)];

#[laravel::test]
async fn the_page_stays_small_in_every_language(app: Application) {
    assert_eq!(
        LANDING_MEASURED.map(|(address, _)| address),
        ADDRESSES,
        "every address has a measure"
    );
    let mut too_big = Vec::new();
    for (address, measured) in LANDING_MEASURED {
        let response = app.get(address).await;
        let limit = measured + measured / 200;

        if response.text().len() > limit {
            too_big.push(format!(
                "the landing page at {address} is {} bytes: more than the {measured} it was measured at plus 0.5 % ({limit})",
                response.text().len()
            ));
        }
    }
    // Every address is reported at once, so one run gives all four measures.
    assert!(too_big.is_empty(), "{too_big:#?}");
}
