//! The public pages: the ones a search engine may list and a person may share.
//!
//! **One list decides.** `/sitemap.xml` and `/llms.txt` are made from it (`handlers::sitemap`), each page takes its head
//! from it, and `tests/public_pages.rs` holds every page in it to the rules in `docs/seo.md`. That test also walks every
//! page the application has and fails on one that is neither here nor named there as not for search engines, so a new
//! page is a decision.

use laravel::head::schema::{Organization, WebSite};
use laravel::head::{Head, OgImage, OgType};
use serde::Serialize;

use crate::config::public_api::PublicApi;
use crate::support::Locale;
use crate::support::locale::SITE_URL;

/// TurLink’s repository, shared by the homepage, About page and sources guide.
pub const REPOSITORY_URL: &str = "https://github.com/ekstremedia/turlink";

/// The same name in search results and link previews, in every language.
const SITE_NAME: &str = "TurLink";

/// The picture beside a shared link, drawn by `npm run share-image`. The services keep it for as long as they like: a
/// changed picture needs a new name.
const SHARE_IMAGE: &str = "/images/share.jpg";

/// A public page, in all four languages.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PublicPage {
    /// The front page.
    Front,
    /// The map and the recorder.
    Map,
    /// Routes published by walkers.
    Routes,
    /// The GPX tool.
    Gpx,
    /// The common questions and their answers.
    About,
    /// Map layers, licences and the technology used by TurLink.
    Sources,
    /// Released changes on the website and in the apps.
    Changelog,
    /// What happens to personal information on the service.
    Privacy,
    /// The agreement for using the service.
    Terms,
    /// What works without a mouse or without seeing the map, and what does not yet.
    Accessibility,
}

impl PublicPage {
    /// A dynamic page has one canonical language. Only the published rows with enough text enter the sitemap.
    pub const ROUTE: &str = "/ruter/{slug}";

    /// Every public page, in the order the sitemap has them.
    pub const ALL: [PublicPage; 10] = [
        Self::Front,
        Self::Map,
        Self::Routes,
        Self::Gpx,
        Self::About,
        Self::Sources,
        Self::Changelog,
        Self::Privacy,
        Self::Terms,
        Self::Accessibility,
    ];

    /// Its address in Bokmål, which `Locale::path` and `Locale::url` put a language before.
    pub fn path(self) -> &'static str {
        match self {
            PublicPage::Front => "/",
            PublicPage::Map => "/kart",
            PublicPage::Routes => "/ruter",
            PublicPage::Gpx => "/rediger-kart",
            PublicPage::About => "/om",
            PublicPage::Sources => "/kilder",
            PublicPage::Changelog => "/oppdateringer",
            PublicPage::Privacy => "/personvern",
            PublicPage::Terms => "/vilkar",
            PublicPage::Accessibility => "/tilgjengelighet",
        }
    }

    /// What the page is for, without the site's name (but for the front page, whose title begins with it).
    pub fn title(self, locale: Locale) -> &'static str {
        match self {
            PublicPage::Front => locale.t("meta.landing.title"),
            PublicPage::Map => locale.t("meta.map.title"),
            PublicPage::Routes => locale.t("meta.routes.title"),
            PublicPage::Gpx => locale.t("meta.gpx.title"),
            PublicPage::About => locale.t("meta.about.title"),
            PublicPage::Sources => locale.t("meta.sources.title"),
            PublicPage::Changelog => locale.t("meta.changelog.title"),
            PublicPage::Privacy => locale.t("meta.privacy.title"),
            PublicPage::Terms => locale.t("meta.terms.title"),
            PublicPage::Accessibility => locale.t("meta.accessibility.title"),
        }
    }

    /// The sentence or two that a search result and a preview show under the title.
    pub fn description(self, locale: Locale) -> &'static str {
        match self {
            PublicPage::Front => locale.t("meta.landing.description"),
            PublicPage::Map => locale.t("meta.map.description"),
            PublicPage::Routes => locale.t("meta.routes.description"),
            PublicPage::Gpx => locale.t("meta.gpx.description"),
            PublicPage::About => locale.t("meta.about.description"),
            PublicPage::Sources => locale.t("meta.sources.description"),
            PublicPage::Changelog => locale.t("meta.changelog.description"),
            PublicPage::Privacy => locale.t("meta.privacy.description"),
            PublicPage::Terms => locale.t("meta.terms.description"),
            PublicPage::Accessibility => locale.t("meta.accessibility.description"),
        }
    }

    /// The page's whole head: title, description, canonical address, the other languages and the preview. A handler adds only
    /// what is its page's own.
    pub fn head(self, locale: Locale) -> Head {
        let head =
            preview(locale.head(self.path(), self.description(locale)), locale).meta("og:url", locale.url(self.path()));

        match self {
            // All four home pages name one site at the domain root and already include its name in the title.
            Self::Front => head
                .exact_title(self.title(locale))
                .schema(WebSite::new().name(SITE_NAME).url(Locale::Nb.url("/")))
                .schema(organization()),
            Self::About => head.title(self.title(locale)).schema(organization()),
            _ => head.title(self.title(locale)),
        }
    }
}

/// A link at the foot of a plain page: where it leads and what it says.
#[derive(Serialize)]
pub struct FootLink {
    href: String,
    label: &'static str,
}

/// The ways on from the foot of `page`, in the same order everywhere, so that each page can be found from every other (WCAG
/// 2.4.5 and 3.2.3). `/teknologi` is hidden on purpose and never here. The front page does not name the routes, which its
/// button leads to on the map: every page it links to does.
pub fn foot_links(page: PublicPage, locale: Locale) -> Vec<FootLink> {
    let mut links: Vec<FootLink> = [
        (PublicPage::Gpx, "nav.gpx"),
        (PublicPage::Routes, "route_page.heading"),
        (PublicPage::About, "nav.about"),
        (PublicPage::Changelog, "changelog.heading"),
        (PublicPage::Sources, "sources.heading"),
        (PublicPage::Privacy, "nav.about_privacy"),
        (PublicPage::Terms, "nav.about_terms"),
        (PublicPage::Accessibility, "nav.about_accessibility"),
    ]
    .into_iter()
    .filter(|(to, _)| page != PublicPage::Front || *to != PublicPage::Routes)
    .map(|(to, label)| FootLink {
        href: locale.path(to.path()),
        label: locale.t(label),
    })
    .collect();
    let config = laravel::config();
    let api = config.section::<PublicApi>();
    links.push(FootLink {
        href: api.url(&locale.path("/")),
        label: locale.t("nav.api"),
    });
    links
}

/// The name and logo shared by the front page and About.
fn organization() -> Organization {
    Organization::new()
        .name(SITE_NAME)
        .url(Locale::Nb.url("/"))
        .logo(format!("{SITE_URL}/icons/gpx-512.png"))
}

/// `head` with what X, Facebook, LinkedIn, Slack and the rest need to show a link as a card with a picture. The card's title and
/// text are the head's own title and description. For a page outside the list as well: a shared trip has it too.
///
/// X also wants `twitter:card`, and takes the rest from these. It stands in the views (`app.html`, `landing.html`,
/// `about.html`): set here, the framework would write the title, the text and the picture once more for X, and an
/// Inertia page has its head twice.
pub fn preview(head: Head, locale: Locale) -> Head {
    picture(head, locale, SHARE_IMAGE, locale.t("meta.share_image"))
}

/// Live maps have their own image-only URL. No viewing credential belongs in social metadata.
pub(crate) fn picture(head: Head, locale: Locale, image: &str, alt: &str) -> Head {
    sized_picture(head, locale, image, alt, 1200, 630)
}

/// Use the actual dimensions of each illustration in the share card.
pub(crate) fn sized_picture(head: Head, locale: Locale, image: &str, alt: &str, width: u32, height: u32) -> Head {
    head.og_type(OgType::Website)
        .og_site_name(SITE_NAME)
        .og_locale(locale.og_locale())
        .og_image(OgImage::new(format!("{SITE_URL}{image}")).size(width, height).alt(alt))
}
