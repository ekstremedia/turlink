//! What works for somebody who cannot see the map, use a mouse or read small letters, what does not yet, and where to say so.
//! The page promises no more than the table in `docs/accessibility.md`: change them together.

use laravel::head;
use laravel::prelude::*;
use laravel::view::View;

use crate::config::contact::Contact;
use crate::http::handlers::{profile, sessions};
use crate::support::Locale;
use crate::support::design::{ICONS, LEGAL_CSS};
use crate::support::public_pages::{PublicPage, REPOSITORY_URL, foot_links};

/// Shows the page in `locale` as a plain view, like the notices.
pub fn show(locale: Locale) -> View {
    let page = PublicPage::Accessibility;
    head::merge(page.head(locale));

    view(
        "accessibility",
        data! {
            locale => locale.code(),
            t => locale.messages(&["accessibility.", "nav.", "common.", "landing.github"]),
            languages => Locale::switcher(page.path()),
            css => LEGAL_CSS.as_str(),
            icons => &*ICONS,
            home_href => locale.path("/"),
            login_href => locale.path(sessions::PATH),
            profile_href => locale.path(profile::PATH),
            foot => foot_links(page, locale),
            repository_href => REPOSITORY_URL,
            table_href => format!("{REPOSITORY_URL}/blob/main/docs/accessibility.md#where-we-stand"),
            issue_href => format!("{REPOSITORY_URL}/issues/new/choose"),
            email => Contact::address(),
        },
    )
}
