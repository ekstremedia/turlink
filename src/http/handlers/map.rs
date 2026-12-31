//! The map and recording page, `/kart`, in every language.

use laravel::config::Section;
use laravel::head;
use laravel::inertia::{self, Page, props};
use laravel_yr::YrConfig;
use serde_json::json;

use crate::config::radar::Radar;
use crate::config::tiles::Tiles;
use crate::config::warnings::Warnings;
use crate::http::handlers::api::radar;
use crate::support::Locale;
use crate::support::public_pages::PublicPage;

/// Shows the map screen in `locale`: an Inertia page that is the same document for everyone, so it is routed outside the
/// `web` group (`routes/pages.rs`) with no session and no cookie. It carries its language, the texts the screen shows, the
/// switcher's links (the settings panel offers the other three languages) and the address the map's files are fetched
/// from (`TILES_URL`). Who is looking is not here: the page asks `/account/me` in the browser, and only when the device's
/// `turlink-account` hint says someone is signed in (`resources/js/record/account.ts`). Whether the weather, the
/// danger warnings and the precipitation radar are switched on is the site's configuration (`YR_ENABLED`, `WARNINGS_ENABLED`,
/// `RADAR_ENABLED`), the same for everyone.
pub fn show(
    locale: Locale,
    tiles: Section<Tiles>,
    yr: Section<YrConfig>,
    warnings: Section<Warnings>,
    radar_config: Section<Radar>,
) -> Page {
    head::merge(PublicPage::Map.head(locale));

    inertia::render(
        "Map",
        props! {
            locale => locale.code(),
            // `nav.`: only the keys this page uses (the compact header's brand, theme switch and menu, the dock's label,
            // the About dialog and the dialogs' close button), not the site header's `nav.main`; each is a prefix, so
            // `nav.about` brings the About texts and `nav.home` the brand's label. `common.` is the name of the menu's
            // languages. The recorder uses symbols (`record/format.ts`). `trip.name.` is the day-and-month shape a
            // guest's walk is named by, the server's own.
            // The share sheet's texts (`share.sheet.`) are not here: `/map/share-texts` sends them when the sheet is
            // first opened (`handlers/map_texts.rs`), because only an account that shares needs them and this document
            // is the same for everyone.
            messages => locale.messages(&[
                "map.", "common.", "photos.", "trip.page.draft_changed", "trip.name.","nav.about", "nav.close", "nav.example", "nav.find", "nav.gpx", "nav.home",
                "nav.login", "nav.map", "nav.menu", "nav.more", "nav.open_menu", "nav.profile", "nav.stats", "nav.theme_",
                "stats.walked", "stats.time", "stats.steps", "stats.climb", "stats.calories", "stats.kcal", "stats.unknown",
                "units.metres", "units.kilometres", "units.duration_",
            ]),
            languages => Locale::switcher(crate::support::map_link::BROWSER_MAP),
            // Read by the lazily loaded map (resources/js/map/live-map.ts).
            tilesUrl => tiles.url.as_str(),
            satelliteEnabled => tiles.satellite_enabled,
            // With it off the page fetches and asks nothing about the weather (`components/map/WeatherHost.vue`).
            weather => yr.enabled,
            // With it off the page shows no warnings and asks nothing about them (`components/map/WarningsHost.vue`).
            warnings => warnings.enabled,
            // With it off the page neither offers the precipitation radar nor asks for it (`components/map/RadarHost.vue`).
            radar => radar::asks(&radar_config, &yr).is_some(),
        },
    )
    .with_view_data("lang", locale.code())
    // The map cannot be drawn without scripts, so the document says what it is to a browser, or a robot, that runs none.
    .with_view_data(
        "without_scripts",
        json!({
            "heading": locale.t("map.title"),
            "about": locale.t("meta.map.description"),
            "needs": locale.t("meta.map.noscript"),
            "gpx_href": locale.path(PublicPage::Gpx.path()),
            "about_href": locale.path(PublicPage::About.path()),
        }),
    )
}
