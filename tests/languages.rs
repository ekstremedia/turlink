//! The four languages and their addresses: `/` and `/rediger-kart` are Bokmål, the rest
//! sit under `/nn`, `/en` and `/es`. The language comes from the URL alone, so
//! nothing is stored and no cookie is needed, and every address is cacheable.

use app::support::Locale;
use laravel::testing::prelude::*;

/// What a visitor sees at each address, so a wrong language shows as a wrong word.
const LANDING: [(&str, &str, &str); 4] = [
    ("/", "nb", "Åpne kartet"),
    ("/nn", "nn", "Opne kartet"),
    ("/en", "en", "Open the map"),
    ("/es", "es", "Abrir el mapa"),
];

const GPX: [(&str, &str, &str); 4] = [
    ("/rediger-kart", "nb", "Åpne og rediger GPX-filer på kartet"),
    ("/nn/rediger-kart", "nn", "Opne og rediger GPX-filer på kartet"),
    ("/en/rediger-kart", "en", "Open and edit GPX files on a map"),
    ("/es/rediger-kart", "es", "Abre y edita archivos GPX en un mapa"),
];

#[laravel::test]
async fn every_landing_address_answers_in_its_own_language(app: Application) {
    for (path, lang, cta) in LANDING {
        app.get(path)
            .await
            .assert_ok()
            .assert_view_is("landing")
            .assert_see_html(&format!(r#"<html lang="{lang}" data-theme="dark">"#))
            .assert_see(cta);
    }
}

#[laravel::test]
async fn every_gpx_address_answers_in_its_own_language(app: Application) {
    for (path, lang, title) in GPX {
        let response = app.get(path).await;

        response
            .assert_ok()
            .assert_see_html(&format!(r#"<html lang="{lang}" data-theme="dark">"#))
            .assert_see_html(&format!("<title data-inertia=\"title\">{title} ·"));
        let page = response.assert_inertia();
        page.component("Gpx").equals("locale", lang);
    }
}

#[laravel::test]
async fn an_unknown_language_or_the_bokmal_prefix_is_a_404(app: Application) {
    // `/nb` would be a second address for the page at `/`, so there is none.
    for path in [
        "/nb",
        "/nb/rediger-kart",
        "/fr",
        "/fr/rediger-kart",
        "/NN",
        "/gpx/en",
        "/en/gpx/more",
        "/en/nope",
    ] {
        app.get(path).await.assert_not_found();
    }
}

#[laravel::test]
async fn every_page_names_itself_and_all_its_translations(app: Application) {
    const MAP: [(&str, &str, &str); 4] = [
        ("/kart", "nb", ""),
        ("/nn/kart", "nn", ""),
        ("/en/kart", "en", ""),
        ("/es/kart", "es", ""),
    ];
    const ABOUT: [(&str, &str, &str); 4] = [
        ("/om", "nb", ""),
        ("/nn/om", "nn", ""),
        ("/en/om", "en", ""),
        ("/es/om", "es", ""),
    ];
    for (page, paths) in [("/", LANDING), ("/rediger-kart", GPX), ("/kart", MAP), ("/om", ABOUT)] {
        for (path, code, _) in paths {
            let own = Locale::ALL.into_iter().find(|locale| locale.code() == code).unwrap();
            let response = app.get(path).await;

            // Every language links to every other and to itself, as hreflang asks.
            Locale::ALL.into_iter().fold(
                response.assert_head().link("canonical", &own.url(page)),
                |head, locale| head.link("alternate", &locale.url(page)),
            );

            // A visitor in none of the four languages gets Bokmål, the default. A plain page writes
            // its head into the HTML; an Inertia page also holds it as page data, one string per tag.
            let x_default = format!(r#"href="{}" hreflang="x-default""#, Locale::Nb.url(page));
            if page == "/" || page == "/om" {
                assert!(
                    response.text().contains(&x_default),
                    "{path} has no x-default alternate"
                );
            } else {
                let page = response.assert_inertia();
                let tags = page.page().props["head"].as_array().expect("the head is page data");
                assert!(
                    tags.iter()
                        .filter_map(|tag| tag.as_str())
                        .any(|tag| tag.contains(&x_default)),
                    "{path} has no x-default alternate"
                );
            }
        }
    }
}

#[laravel::test]
async fn the_landing_page_links_to_the_map_and_the_tool_in_the_same_language(app: Application) {
    for (landing, _, _) in LANDING {
        let locale = Locale::ALL.iter().find(|locale| locale.path("/") == landing).unwrap();
        // Kept in the browser: an installed Android app takes `/kart` alone (`support/map_link.rs`).
        let map = locale.path("/kart/");
        let expected = locale.path("/rediger-kart");

        app.get(landing)
            .await
            // The button opens the map; the tool is a link in the footer.
            .assert_see_html(&format!(r#"<a class="btn primary big" href="{map}">"#))
            .assert_see_html(&format!(r#"<a href="{expected}">"#));
    }
}

#[laravel::test]
async fn the_landing_switcher_is_four_plain_links_to_the_same_page(app: Application) {
    for (path, current, _) in LANDING {
        let html = app.get(path).await.text();

        for locale in Locale::ALL {
            let code = locale.code();
            let aria = if code == current { r#" aria-current="page""# } else { "" };
            let opening = format!(
                r#"<a href="{}" hreflang="{code}" lang="{code}"{aria}>"#,
                locale.path("/")
            );
            let label = html
                .split_once(&opening)
                .and_then(|(_, rest)| rest.split_once("</a>"))
                .map(|(label, _)| label)
                .unwrap_or_else(|| panic!("{path} is missing {opening}"));
            assert!(label.contains(locale.name()), "{path} has no name for {code}");
            assert!(label.contains(r#"class="flag""#), "{path} has no flag for {code}");
            // Only the current language adds a check after its name.
            assert_eq!(label.matches("<svg ").count(), 1 + usize::from(code == current));
        }
    }
}

#[laravel::test]
async fn the_tool_pages_get_the_same_four_links_as_page_data(app: Application) {
    for (path, current, _) in GPX {
        let page = app.get(path).await.assert_inertia();

        for (index, locale) in Locale::ALL.into_iter().enumerate() {
            page.equals(&format!("languages.{index}.code"), locale.code())
                .equals(&format!("languages.{index}.name"), locale.name())
                .equals(&format!("languages.{index}.href"), locale.path("/rediger-kart"));
        }
        page.equals("locale", current);
    }
}

#[laravel::test]
async fn the_choice_is_never_stored(app: Application) {
    for (path, ..) in LANDING.into_iter().chain(GPX) {
        app.get(path)
            .header("accept-language", "es")
            .await
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_missing("location");
    }
}

#[laravel::test]
async fn the_browsers_language_does_not_change_the_page(app: Application) {
    // No redirect and no negotiation: the URL alone decides.
    let plain = app.get("/").await.text();
    let spanish = app.get("/").header("accept-language", "es-ES,es;q=0.9").await.text();

    assert_eq!(plain, spanish);
}

#[laravel::test]
async fn every_address_is_cacheable_and_has_its_own_etag(app: Application) {
    let mut etags = Vec::new();

    for (path, ..) in LANDING.into_iter().chain(GPX) {
        let response = app.get(path).await;
        response.assert_ok().assert_header_missing("set-cookie");
        let etag = response
            .header("etag")
            .unwrap_or_else(|| panic!("{path} sends no ETag"))
            .to_owned();
        assert!(!etags.contains(&etag), "{path} shares an ETag with another address");
        etags.push(etag.clone());

        // The ETag turns a revalidation into an empty 304.
        app.get(path).header("if-none-match", etag).await.assert_status(304);
    }
}

#[laravel::test]
async fn the_landing_pages_are_public_and_the_tool_pages_must_be_revalidated(app: Application) {
    for (path, ..) in LANDING {
        app.get(path)
            .await
            .assert_header("cache-control", "public, max-age=300");
    }
    for (path, ..) in GPX {
        app.get(path).await.assert_header_contains("cache-control", "no-cache");
    }
}

#[laravel::test]
async fn a_tool_page_carries_only_the_messages_of_its_own_language(app: Application) {
    let spanish = app.get("/es/rediger-kart").await.text();

    assert!(spanish.contains("o suelta el archivo aqu"));
    // None of the other three languages, and none of the landing page's texts.
    for foreign in [
        "eller slipp filen her",
        "eller slepp fila her",
        "or drop the file here",
        "Abrir el mapa",
    ] {
        assert!(!spanish.contains(foreign), "the /es/gpx document contains {foreign:?}");
    }
}

/// Meta texts (title, description) are for the server's head; sending them to the browser
/// too would be bytes nobody reads. The tool page gets exactly the texts it shows.
#[laravel::test]
async fn a_tool_page_sends_only_the_texts_it_shows(app: Application) {
    let page = app.get("/en/rediger-kart").await.assert_inertia();

    let messages = page.page().props["messages"].as_object().expect("messages are sent");
    let mut keys: Vec<_> = messages.keys().map(String::as_str).collect();
    keys.sort_unstable();
    // The viewer's texts, its error messages and its units: all of them before a file is opened,
    // because opening a file must not ask the network for more. Nothing of the head or the landing page.
    assert!(keys.contains(&"gpx.title") && keys.contains(&"gpx.error.not_gpx") && keys.contains(&"units.metres"));
    // The shared title, description, place tools and trim slider work offline. Account and publication texts stay out.
    let toolbar = [
        "trip.story.parking",
        "trip.story.bus",
        "trip.story.toilet",
        "trip.story.water",
        "trip.story.shop",
        "trip.story.hut",
        "trip.story.shelter",
        "trip.story.campfire",
        "trip.story.bench",
        "trip.story.fishing",
        "trip.story.swimming",
        "trip.story.view",
        "trip.story.caution",
        "trip.story.danger",
        "trip.story.other",
        "trip.page.write",
        "trip.page.name",
        "trip.page.description",
        "trip.page.done",
        "trip.page.cancel",
        "trip.page.draft_changed",
        "trip.page.failed_edit",
        "trip.page.add",
        "trip.page.more",
        "trip.page.place",
        "trip.page.icon",
        "trip.page.move",
        "trip.page.placing",
        "trip.page.label",
        "trip.page.note",
        "trip.page.remove",
        "trip.page.hint",
        "trip.page.place_added",
        "trip.page.place_moved",
        "trip.page.place_changed",
        "trip.page.removed",
        // The slider of the Trim tool, without the words for a cut that is saved for good.
        "trim.label",
        "trim.kept",
        "trim.distance",
        "trim.time",
        "trim.ascent",
        "trim.profile_speed",
        "trim.profile_height",
        "trim.from",
        "trim.to",
        "trim.from_handle",
        "trim.to_handle",
        "trim.at",
        "trim.from_back",
        "trim.from_on",
        "trim.to_back",
        "trim.to_on",
        "trim.lost",
        "trim.nothing",
        "trim.failed",
        "trim.cancel",
        "map.tools.zoom_in",
        "map.tools.zoom_out",
        "nav.home_label",
        "nav.theme_light",
        "nav.theme_dark",
        "nav.about",
        "nav.about_terms",
        "nav.about_privacy",
        "nav.about_accessibility",
        "nav.about_intro",
        "nav.about_questions",
        "nav.about_tool.title",
        "nav.about_tool.text",
        "nav.close",
        "nav.profile",
    ];
    assert!(
        keys.iter()
            .all(|key| ["common.", "gpx.", "map.pad.", "photos.", "units."]
                .iter()
                .any(|prefix| key.starts_with(prefix))
                || toolbar.contains(key)),
        "{keys:?}"
    );
    assert!(toolbar.iter().all(|key| keys.contains(key)), "{keys:?}");
}

#[laravel::test]
async fn an_inertia_visit_to_a_tool_page_keeps_its_language(app: Application) {
    let version = app
        .get("/en/rediger-kart")
        .await
        .assert_inertia()
        .page()
        .version
        .clone();

    app.get("/en/rediger-kart")
        .header("x-inertia", "true")
        .header("x-inertia-version", &version)
        .await
        .assert_ok()
        .assert_inertia()
        .component("Gpx")
        .equals("locale", "en");
}
