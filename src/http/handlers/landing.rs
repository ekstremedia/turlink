//! The landing page, in every language: what TurLink is and the ways in.
//!
//! A plain view: one HTML response with its CSS and SVG inline and no script file. Its handler
//! takes the language the route was registered for (`routes::pages`).

use laravel::head;
use laravel::prelude::*;
use laravel::view::View;

use crate::http::handlers::{profile, sessions};
use crate::support::Locale;
use crate::support::design::{ICONS, LANDING_CSS};
use crate::support::public_pages::{PublicPage, REPOSITORY_URL};

/// Shows the landing page in `locale`. The head comes from `head()` in the template.
pub fn show(locale: Locale) -> View {
    head::merge(PublicPage::Front.head(locale));

    // The words that take turns in the heading. The page opens with the first of `landing.words`, so in the list the
    // page's script picks from, which runs from the one shown longest ago, that one stands last.
    let (first_word, others) = locale
        .t("landing.words")
        .split_once('|')
        .expect("landing.words is a list, with `|` between the words");
    // Three words act what they say: each is `word:act`, and the stylesheet has an entrance for the act. They stand
    // first in the list, so that they can come early.
    let acting = [
        (locale.t("landing.word_walks"), "walks"),
        (locale.t("landing.word_stretches"), "stretches"),
        (locale.t("landing.word_grows"), "grows"),
    ]
    .map(|(word, act)| format!("{word}:{act}"))
    .join("|");

    view(
        "landing",
        data! {
            first_word => first_word,
            words => format!("{acting}|{others}|{first_word}"),
            locale => locale.code(),
            t => locale.messages(&["landing.", "nav.", "common."]),
            languages => Locale::switcher("/"),
            css => LANDING_CSS.as_str(),
            icons => &*ICONS,
            // Every address the page links to, in its own language.
            home_href => locale.path("/"),
            repository_href => REPOSITORY_URL,
            map_href => locale.path(crate::support::map_link::BROWSER_MAP),
            gpx_href => locale.path(PublicPage::Gpx.path()),
            changelog_href => locale.path(PublicPage::Changelog.path()),
            t_changelog => locale.t("changelog.heading"),
            sources_href => locale.path(PublicPage::Sources.path()),
            sources_label => locale.t("sources.heading"),
            about_href => locale.path(PublicPage::About.path()),
            privacy_href => locale.path(PublicPage::Privacy.path()),
            terms_href => locale.path(PublicPage::Terms.path()),
            login_href => locale.path(sessions::PATH),
            profile_href => locale.path(profile::PATH),
        },
    )
}
