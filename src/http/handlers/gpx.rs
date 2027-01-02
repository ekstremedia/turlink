//! The GPX tool page, in every language, and the web app manifest that makes it installable.

use laravel::config::Section;
use laravel::head;
use laravel::head::schema::Thing;
use laravel::http::{Json, Response};
use laravel::inertia::{self, Page, props};
use serde_json::json;

use crate::config::tiles::Tiles;
use crate::support::Locale;
use crate::support::public_pages::PublicPage;

/// The tool's first address, in Bokmål. It serves the page still, without a redirect, for the copies installed there
/// (`routes::pages`), and it is the identity the manifest gives the app, so that a browser sees the same one.
pub const FIRST_PATH: &str = "/gpx";

/// The page's own colour (`--base`) in the default (dark) theme: the installed app's title bar and splash screen.
/// The toolbar is a shade lighter (`--surface`, `#102c24`). A manifest has one colour and cannot follow the theme the
/// visitor picks; the page's `theme-color` tag does (`partials/theme.html` writes it; the head below adds none).
const PAGE_COLOUR: &str = "#081f19";

/// Shows the GPX tool in `locale`: an Inertia page that carries its language, only the texts
/// it shows in it, the switcher's links and the address the map's files are fetched from
/// (`TILES_URL`). The root view takes `<html lang>` from `lang`, set apart from the props because
/// it is not page data.
pub fn show(locale: Locale, tiles: Section<Tiles>) -> Page {
    head::merge(
        PublicPage::Gpx
            .head(locale)
            .schema(
                Thing::new("WebApplication")
                    .set("name", app_name(locale))
                    .set("url", locale.url(PublicPage::Gpx.path()))
                    .set("inLanguage", locale.code())
                    .set("description", locale.t("gpx.intro")),
            )
            // What makes the tool installable: its manifest (one per language, below) and the icon an iPhone puts on
            // the home screen. Only this page has them; the landing page's head is untouched. No `theme_color`: the
            // document already has one that follows the theme, and a second would be the one a browser ignores.
            .manifest(locale.path("/gpx.webmanifest"))
            .apple_touch_icon("/icons/gpx-192.png"),
    );

    // Files need only the place picker and title fields, even offline. Keep account and sharing actions out.
    let mut words = locale.messages(&[
        "gpx.",
        "common.",
        "photos.",
        "units.",
        // The buttons that move the map with single presses.
        "map.pad.",
        "map.tools.zoom_",
        "nav.home_label",
        "nav.theme_",
        "nav.about",
        "nav.close",
        "nav.profile",
    ]);
    for key in [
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
        // The slider of the Trim tool. The words for a cut that is saved for good stay with the saved trips.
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
    ] {
        words.insert(key, locale.t(key));
    }
    if tiles.satellite_enabled {
        words.extend(locale.messages(&[
            "map.layers.open",
            "map.layers.outdoor",
            "map.layers.satellite",
            "map.credits.label",
            "map.credits.ok",
        ]));
    } else {
        words.retain(|key, _| !key.starts_with("gpx.satellite."));
    }

    inertia::render(
        "Gpx",
        props! {
            locale => locale.code(),
            messages => words,
            languages => Locale::switcher(PublicPage::Gpx.path()),
            // Only read when a trip is shown, by the lazily loaded map (resources/js/map).
            tilesUrl => tiles.url.as_str(),
            satelliteEnabled => tiles.satellite_enabled,
        },
    )
    .with_view_data("lang", locale.code())
    // The page's own first words, in the HTML before the script has come (`resources/views/app.html`).
    .with_view_data(
        "opening",
        json!({
            "heading": locale.t("gpx.open.heading"),
            "intro": locale.t("gpx.intro"),
            "privacy": locale.t("gpx.open.privacy"),
            "map_href": locale.path(crate::support::map_link::BROWSER_MAP),
            "about_href": locale.path(PublicPage::About.path()),
        }),
    )
    // What a browser without WebAssembly or module scripts is told instead of an empty page (`resources/views/app.html`).
    // A `meta.` text, so the document carries it once: the browser code never asks for it.
    .with_view_data("unsupported", locale.t("meta.gpx.unsupported"))
}

/// Search engines and the browser installing the app get the same localised name.
fn app_name(locale: Locale) -> String {
    format!("TurLink {}", locale.t("gpx.title"))
}

/// The web app manifest of the tool in `locale`: what a browser needs to install `/rediger-kart` (or
/// `/nn/rediger-kart`, ...) as an app. One per language, because the name, the description and the address the app
/// opens at differ; the scope is that address, so the installed app is the tool and nothing else of the site, and the
/// landing page is outside it. The `id` and the manifest's own address are the ones the tool started with
/// ([`FIRST_PATH`]): changed, a browser would take it for another app.
///
/// `file_handlers` makes the installed app an option when a `.gpx` file is opened on the desktop (Chrome and Edge; where a
/// browser ignores the member nothing is lost): the file reaches the page through `launchQueue` (`gpx/offline.ts`)
/// and is read in the browser like one the visitor chose, never uploaded.
pub fn manifest(locale: Locale) -> Response {
    let start = locale.path(PublicPage::Gpx.path());
    let manifest = json!({
        "id": locale.path(FIRST_PATH),
        "name": app_name(locale),
        "short_name": "TurLink GPX",
        "description": locale.t("meta.gpx.description"),
        "lang": locale.code(),
        "dir": "ltr",
        "start_url": start,
        "scope": start,
        "display": "standalone",
        "background_color": PAGE_COLOUR,
        "theme_color": PAGE_COLOUR,
        "icons": [
            { "src": "/icons/gpx-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
            { "src": "/icons/gpx-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
            { "src": "/icons/gpx-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" },
        ],
        "file_handlers": [
            { "action": start, "accept": { "application/gpx+xml": [".gpx"] } },
        ],
    });

    Response::new(Json(manifest)).with_header("content-type", "application/manifest+json")
}
