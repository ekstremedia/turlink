//! Dated, printable public notices. The account form asks for agreement only to the terms.

use laravel::head;
use laravel::prelude::*;
use laravel::view::View;

use crate::config::contact::Contact;
use crate::config::legal::{self, Legal};
use crate::http::handlers::{profile, sessions};
use crate::support::Locale;
use crate::support::design::{ICONS, LEGAL_CSS};
use crate::support::public_pages::{PublicPage, REPOSITORY_URL, foot_links};

/// Unapproved wording can be reviewed on development sites. Never publish a partial configuration.
pub fn show(page: PublicPage, locale: Locale) -> View {
    head::merge(page.head(locale));
    let config = laravel::config();
    let legal = config.section::<Legal>();
    let published = legal::published();
    let preview = legal::preview();
    let facts = legal.facts(locale);
    let privacy = page == PublicPage::Privacy;
    let document = if privacy { "legal.privacy." } else { "legal.terms." };

    view(
        "legal",
        data! {
            locale => locale.code(),
            t => locale.messages(&["nav.", "common.", "landing.github", "legal.shared.", document]),
            languages => Locale::switcher(page.path()),
            css => LEGAL_CSS.as_str(),
            icons => &*ICONS,
            home_href => locale.path("/"),
            login_href => locale.path(sessions::PATH),
            profile_href => locale.path(profile::PATH),
            privacy_href => locale.path(PublicPage::Privacy.path()),
            terms_href => locale.path(PublicPage::Terms.path()),
            foot => foot_links(page, locale),
            repository_href => REPOSITORY_URL,
            privacy,
            published,
            preview,
            version => legal::VERSION,
            // Shown before approval too: a reader must always be able to see who runs the site and reach them.
            operator => legal.operator(),
            email => Contact::address(),
            hosting => legal.hosting(locale),
            processing => facts.processing,
            transfers => facts.transfers,
            retention => facts.retention,
        },
    )
}
