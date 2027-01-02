//! Developer documentation pages and discovery files served on `api.turlink.no`:
//! - `/` (and `/nn`, `/en`, `/es`): the API introduction with live examples and mini-map
//! - `/referanse` (and `/nn|en|es/referanse`): the self-hosted Scalar OpenAPI 3.2.1 reference
//! - `/robots.txt`, `/sitemap.xml`, `/llms.txt`: host-specific crawler discovery for `api.turlink.no`

use std::fmt::Write;
use std::sync::LazyLock;

use laravel::head::{self, Head};
use laravel::http::Response;
use laravel::prelude::*;
use laravel::view::View;

use crate::config::public_api::PublicApi;
use crate::support::Locale;
use crate::support::design::{API_DOCS_CSS, CONTOUR_HEART, ICONS};
use crate::support::locale::{API_SITE_URL, SITE_URL};
use crate::support::public_pages::{PublicPage, REPOSITORY_URL, preview};

/// Canonical Bokmål paths for the two developer pages on `api.turlink.no`.
pub const INTRO_PATH: &str = "/";
pub const REFERENCE_PATH: &str = "/referanse";

/// Static sitemap for the eight localized developer documentation URLs on `api.turlink.no`.
static API_SITEMAP: LazyLock<String> = LazyLock::new(|| {
    let mut xml = String::from(concat!(
        r#"<?xml version="1.0" encoding="UTF-8"?>"#,
        "\n",
        r#"<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">"#,
        "\n",
    ));
    for path in [INTRO_PATH, REFERENCE_PATH] {
        let mut alternates = String::new();
        for (language, locale) in Locale::ALL
            .map(|locale| (locale.code(), locale))
            .into_iter()
            .chain([("x-default", Locale::Nb)])
        {
            let _ = write!(
                alternates,
                r#"<xhtml:link rel="alternate" hreflang="{language}" href="{}"/>"#,
                locale.api_url(path)
            );
        }
        for locale in Locale::ALL {
            let _ = writeln!(xml, "<url><loc>{}</loc>{alternates}</url>", locale.api_url(path));
        }
    }
    xml.push_str("</urlset>\n");
    xml
});

/// Static `llms.txt` for `api.turlink.no`.
static API_LLMS: LazyLock<String> = LazyLock::new(|| {
    let mut text = format!(
        "# TurLink Public Routes API\n\n> {}\n\n- [OpenAPI 3.2.1 specification]({API_SITE_URL}/v1/openapi.json)\n",
        Locale::En.t("meta.api_intro.description")
    );
    for locale in Locale::ALL {
        let _ = write!(text, "\n## {}\n\n", locale.name());
        let _ = writeln!(
            text,
            "- [{}]({}): {}",
            locale.t("meta.api_intro.title"),
            locale.api_url(INTRO_PATH),
            locale.t("meta.api_intro.description")
        );
        let _ = writeln!(
            text,
            "- [{}]({}): {}",
            locale.t("meta.api_reference.title"),
            locale.api_url(REFERENCE_PATH),
            locale.t("meta.api_reference.description")
        );
    }
    text
});

/// `GET /` (and `/nn`, `/en`, `/es`) on `api.turlink.no`: API introduction with live examples and mini-map.
pub fn intro(locale: Locale) -> View {
    head::merge(page_head(
        locale,
        INTRO_PATH,
        locale.t("meta.api_intro.title"),
        locale.t("meta.api_intro.description"),
    ));
    let config = laravel::config();
    let api_origin = config.section::<PublicApi>().origin();
    let site_origin = main_site_origin();
    view(
        "api_intro",
        data! {
            locale => locale.code(),
            t => locale.messages(&["api_docs.", "nav.", "common.", "landing.github"]),
            languages => Locale::switcher(INTRO_PATH),
            css => API_DOCS_CSS.as_str(),
            contours => CONTOUR_HEART,
            icons => &*ICONS,
            home_href => format!("{site_origin}{}", locale.path("/")),
            api_origin => api_origin.as_str(),
            reference_href => locale.path(REFERENCE_PATH),
            openapi_href => "/v1/openapi.json",
            sources_href => format!("{site_origin}{}", locale.path(PublicPage::Sources.path())),
            privacy_href => format!("{site_origin}{}", locale.path(PublicPage::Privacy.path())),
            repository_href => REPOSITORY_URL,
            foot => api_foot_links(locale, &site_origin),
        },
    )
}

/// `GET /referanse` (and `/nn|en|es/referanse`) on `api.turlink.no`: self-hosted Scalar OpenAPI 3.2.1 viewer.
pub fn reference(locale: Locale) -> View {
    head::merge(page_head(
        locale,
        REFERENCE_PATH,
        locale.t("meta.api_reference.title"),
        locale.t("meta.api_reference.description"),
    ));
    let site_origin = main_site_origin();
    view(
        "api_reference",
        data! {
            locale => locale.code(),
            t => locale.messages(&["api_docs.", "nav.", "common.", "landing.github"]),
            languages => Locale::switcher(REFERENCE_PATH),
            css => API_DOCS_CSS.as_str(),
            contours => CONTOUR_HEART,
            icons => &*ICONS,
            home_href => format!("{site_origin}{}", locale.path("/")),
            intro_href => locale.path(INTRO_PATH),
            openapi_href => "/v1/openapi.json",
            repository_href => REPOSITORY_URL,
            foot => api_foot_links(locale, &site_origin),
        },
    )
}

/// `GET /robots.txt` on `api.turlink.no`.
pub async fn robots() -> Response {
    let body = format!(
        "# Everyone is welcome here, AI crawlers too.\n\
         # OpenAPI 3.2.1 specification: {API_SITE_URL}/v1/openapi.json\n\
         User-agent: *\n\
         Allow: /\n\n\
         Sitemap: {API_SITE_URL}/sitemap.xml\n"
    );
    Response::new(body).with_header("content-type", "text/plain; charset=utf-8")
}

/// `GET /sitemap.xml` on `api.turlink.no`.
pub async fn sitemap() -> Response {
    Response::new(API_SITEMAP.as_str()).with_header("content-type", "application/xml; charset=utf-8")
}

/// `GET /llms.txt` on `api.turlink.no`.
pub async fn llms() -> Response {
    Response::new(API_LLMS.as_str()).with_header("content-type", "text/plain; charset=utf-8")
}

fn page_head(locale: Locale, path: &str, title: &str, description: &str) -> Head {
    preview(locale.api_head(path, description), locale)
        .meta("og:url", locale.api_url(path))
        .title(title)
}

/// Uses `APP_URL` in local/testing environments so clicking back to the website stays on localhost; uses
/// [`SITE_URL`] in production.
fn main_site_origin() -> String {
    let config = laravel::config();
    let app_url = config.app.url.trim_end_matches('/');
    if app_url.is_empty() {
        SITE_URL.to_owned()
    } else {
        app_url.to_owned()
    }
}

#[derive(serde::Serialize)]
struct ApiFootLink {
    href: String,
    label: &'static str,
}

fn api_foot_links(locale: Locale, site_origin: &str) -> Vec<ApiFootLink> {
    let mut links = vec![
        ApiFootLink {
            href: locale.path(INTRO_PATH),
            label: locale.t("nav.api"),
        },
        ApiFootLink {
            href: locale.path(REFERENCE_PATH),
            label: locale.t("api_docs.nav.reference"),
        },
        ApiFootLink {
            href: "/v1/openapi.json".to_owned(),
            label: locale.t("api_docs.nav.openapi"),
        },
    ];
    for (page, label) in [
        (PublicPage::Front, "nav.home"),
        (PublicPage::About, "nav.about"),
        (PublicPage::Sources, "sources.heading"),
        (PublicPage::Privacy, "nav.about_privacy"),
        (PublicPage::Terms, "nav.about_terms"),
        (PublicPage::Accessibility, "nav.about_accessibility"),
    ] {
        links.push(ApiFootLink {
            href: format!("{site_origin}{}", locale.path(page.path())),
            label: locale.t(label),
        });
    }
    links
}
