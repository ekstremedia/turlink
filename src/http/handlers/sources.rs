//! The public guide to the map and the tools behind it. It needs no running service or version probe.

use std::sync::LazyLock;

use laravel::head;
use laravel::prelude::*;
use laravel::view::View;

use crate::support::Locale;
use crate::support::design::{CONTOUR_HEART, ICONS, SOURCES_CSS};
use crate::support::public_pages::{PublicPage, REPOSITORY_URL, foot_links};

/// The same ordered topics, permanent IDs and reading links that build docs/sources.md.
static TOPICS: LazyLock<serde_json::Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../resources/sources.json")).expect("valid sources.json")
});

/// Serve every explanation and reference in the initial HTML, even without JavaScript.
pub fn show(locale: Locale) -> View {
    let page = PublicPage::Sources;
    head::merge(page.head(locale));
    view(
        "sources",
        data! {
            locale => locale.code(),
            t => locale.messages(&["sources.", "landing.github", "nav.", "common."]),
            languages => Locale::switcher(page.path()),
            css => SOURCES_CSS.as_str(),
            contours => CONTOUR_HEART,
            icons => &*ICONS,
            home_href => locale.path("/"),
            repository_href => REPOSITORY_URL,
            about_href => locale.path(PublicPage::About.path()),
            topics => &*TOPICS,
            foot => foot_links(page, locale),
        },
    )
}
