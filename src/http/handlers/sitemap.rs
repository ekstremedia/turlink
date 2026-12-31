//! What tells a robot which pages there are: `/sitemap.xml` for search engines and `/llms.txt` for AI assistants. Both are made
//! from the list of public pages (`support::public_pages`) and are the same for everyone.

use std::fmt::Write;
use std::sync::LazyLock;

use laravel::db;
use laravel::http::Response;
use laravel::str::Uuid;

use super::route_pages;
use crate::support::Locale;
use crate::support::public_pages::PublicPage;

/// Each fixed address in every language, each with its address in the others, as `Locale::head` also says it. No `lastmod`: a date
/// that is not true teaches a search engine to ignore it. An address of ours has nothing to escape in XML.
static SITEMAP: LazyLock<String> = LazyLock::new(|| {
    let mut xml = String::from(concat!(
        r#"<?xml version="1.0" encoding="UTF-8"?>"#,
        "\n",
        r#"<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">"#,
        "\n",
    ));
    for page in PublicPage::ALL {
        let mut alternates = String::new();
        for (language, locale) in Locale::ALL
            .map(|locale| (locale.code(), locale))
            .into_iter()
            .chain([("x-default", Locale::Nb)])
        {
            let _ = write!(
                alternates,
                r#"<xhtml:link rel="alternate" hreflang="{language}" href="{}"/>"#,
                locale.url(page.path())
            );
        }
        for locale in Locale::ALL {
            let _ = writeln!(xml, "<url><loc>{}</loc>{alternates}</url>", locale.url(page.path()));
        }
    }
    xml
});

/// The public pages with their titles and descriptions, one list for each language, in the shape of <https://llmstxt.org>. Google
/// says it does not read such a file; it is here for the assistants that do.
static LLMS: LazyLock<String> = LazyLock::new(|| {
    let mut text = format!("# TurLink\n\n> {}\n", PublicPage::Front.description(Locale::En));
    for locale in Locale::ALL {
        let _ = write!(text, "\n## {}\n\n", locale.name());
        for page in PublicPage::ALL {
            let _ = writeln!(
                text,
                "- [{}]({}): {}",
                page.title(locale),
                locale.url(page.path()),
                page.description(locale)
            );
        }
    }
    text
});

/// `/sitemap.xml`.
pub async fn show() -> laravel::Result<Response> {
    // Cache the fixed section. Revalidate the dynamic part against the live view even for a conditional GET.
    let routes = db::query!("SELECT route_id, title, locale FROM public_route_pages WHERE indexable ORDER BY route_id")
        .select_as::<(Uuid, String, String)>()
        .await?;
    let mut xml = SITEMAP.clone();
    for (id, title, language) in routes {
        let locale = Locale::from_code(&language).unwrap_or(Locale::Nb);
        let address = locale.url(&route_pages::path(id, &title));
        let _ = writeln!(xml, "<url><loc>{address}</loc></url>");
    }
    xml.push_str("</urlset>\n");
    Ok(Response::new(xml).with_header("content-type", "application/xml; charset=utf-8"))
}

/// `/llms.txt`.
pub async fn llms() -> Response {
    Response::new(LLMS.as_str()).with_header("content-type", "text/plain; charset=utf-8")
}
