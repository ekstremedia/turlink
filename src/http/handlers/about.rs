//! The common questions about TurLink and their answers, in every language: for a person who wonders, and for a search
//! engine or an assistant that looks for something to quote (`docs/seo.md`).

use laravel::head;
use laravel::prelude::*;
use laravel::view::View;

use crate::http::handlers::{profile, sessions};
use crate::support::Locale;
use crate::support::design::{ABOUT_CSS, CONTOUR_HEART, ICONS};
use crate::support::public_pages::{PublicPage, REPOSITORY_URL, foot_links};

/// Shows the questions and answers in `locale` as a plain view like the front page.
pub fn show(locale: Locale) -> View {
    head::merge(PublicPage::About.head(locale));

    view(
        "about",
        data! {
            locale => locale.code(),
            t => locale.messages(&["about.", "route_page.heading", "landing.cta", "landing.github", "nav.", "common."]),
            languages => Locale::switcher(PublicPage::About.path()),
            css => ABOUT_CSS.as_str(),
            contours => CONTOUR_HEART,
            icons => &*ICONS,
            home_href => locale.path("/"),
            repository_href => REPOSITORY_URL,
            map_href => locale.path(crate::support::map_link::BROWSER_MAP),
            routes_href => locale.path(PublicPage::Routes.path()),
            sources_href => locale.path(PublicPage::Sources.path()) + "#turrutebasen",
            gpx_href => locale.path(PublicPage::Gpx.path()),
            login_href => locale.path(sessions::PATH),
            profile_href => locale.path(profile::PATH),
            foot => foot_links(PublicPage::About, locale),
        },
    )
}
