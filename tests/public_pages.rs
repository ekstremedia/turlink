//! The rules for a page that people are to find and share (`docs/seo.md`), held against every page in the one list of them
//! (`support::public_pages`), and what is made from that list: `/sitemap.xml` and `/llms.txt`.
//!
//! A new page fails `every_page_is_public_or_says_why_not` until somebody has decided which it is.
//!
//! The documents of the public, signed-in and administrators' pages are also held to linking straight to a page.

mod support;

use std::collections::BTreeSet;

use app::config::developer::Developer;
use app::config::legal::VERSION;
use app::models::User;
use app::support::Locale;
use app::support::locale::SITE_URL;
use app::support::moved::{MOVED, Moved};
use app::support::public_pages::PublicPage;
use laravel::model::create;
use laravel::testing::prelude::*;
use support::accounts::{administrator, test_password};
use support::people::{Mount, Site};

/// Every address a GET answers that is not a public page, and why it is not in the sitemap. An address that ends in `/` covers
/// all under it. A page here that anyone can open must answer `noindex`, or be of no use to somebody who searches.
const NOT_LISTED: [(&str, &str); 59] = [
    ("/{fallback}", "the 404 of every address there is not"),
    ("/_workflow/", "the framework's own"),
    ("/api/", "the apps' JSON"),
    ("/v1/", "public REST API v1 on api.turlink.no"),
    (
        "/referanse",
        "interactive API reference on api.turlink.no, listed in api.turlink.no/sitemap.xml",
    ),
    ("/robots.txt", "crawler rules on api.turlink.no"),
    ("/account/", "the web map's JSON"),
    ("/admin", "the administrators' own"),
    ("/admin/", "the administrators' own"),
    ("/avatars/", "opted-in profile photos, noindex"),
    ("/broadcasting/", "the live connection's own"),
    ("/community-texts", "localized JSON loaded by the route library"),
    (
        "/ruter/{id}/forfatter",
        "a current public byline with viewer-specific friend actions, noindex",
    ),
    ("/map/", "texts the map fetches: JSON, not pages"),
    ("/.well-known/", "app associations and the public security contact"),
    ("/tiles/", "the map's files"),
    ("/examples/", "a GPX file"),
    // Not a redirect, unlike the rows below: an installed copy of the tool stays at its first address, and an iPhone
    // would open a move out of it in a browser sheet, perhaps without the projects saved in the app (docs/seo.md).
    (
        "/gpx",
        "the tool's first address: the same page, whose canonical address is /rediger-kart",
    ),
    ("/gpx.webmanifest", "for a browser that installs the tool"),
    ("/gpx-sw.js", "the tool's service worker"),
    ("/ruter/{code}/kart.png", "image of the currently published route"),
    ("/sitemap.xml", "the list itself"),
    ("/llms.txt", "the list itself"),
    ("/up", "the health check"),
    ("/updates", "the live connection of a developer's site"),
    ("/mark-browser", "a developer's site alone"),
    ("/w/", "optional live map picture and the viewer that names it, noindex"),
    ("/w", "per-walk link, noindex"),
    ("/live", "earlier per-walk links, noindex"),
    ("/t/", "a shared trip is for those who have its link: noindex"),
    ("/map", "permanent redirect to /kart"),
    ("/about", "permanent redirect to /om"),
    ("/changelog", "permanent redirect to /oppdateringer"),
    ("/privacy", "permanent redirect to /personvern"),
    ("/terms", "permanent redirect to /vilkar"),
    ("/tech-stack", "permanent redirect to /teknologi"),
    ("/sources", "permanent redirect to /kilder"),
    ("/routes/{id}/author", "permanent redirect to /ruter/{id}/forfatter"),
    ("/login", "permanent redirect to /logg-inn"),
    ("/register", "permanent redirect to /opprett-konto"),
    ("/forgot-password", "permanent redirect to /glemt-passord"),
    ("/reset-password/{token}", "permanent redirect to /nytt-passord/{token}"),
    ("/profile", "permanent redirect to /profil"),
    ("/profile/edit", "permanent redirect to /profil/rediger"),
    ("/stats", "permanent redirect to /statistikk"),
    ("/friends", "permanent redirect to /venner"),
    ("/trips/{uuid}", "permanent redirect to /turer/{uuid}"),
    ("/admin/users", "permanent redirect to /admin/brukere"),
    ("/admin/users/create", "permanent redirect to /admin/brukere/ny"),
    ("/admin/users/{user}", "permanent redirect to /admin/brukere/{user}"),
    ("/admin/actions", "permanent redirect to /admin/logg"),
    ("/admin/reviews", "permanent redirect to /admin/turforslag"),
    ("/admin/confirm", "permanent redirect to /admin/bekreft"),
    ("/teknologi", "hidden on purpose: noindex"),
    ("/logg-inn", "a form; nobody searches for it who does not know the site"),
    ("/opprett-konto", "a form, and closed at times"),
    ("/glemt-passord", "a form"),
    ("/nytt-passord/", "one person's link: noindex"),
    ("/vendor/", "the weather's icons"),
];

/// What only a signed-in person can open. A visitor and a robot are sent to log in.
// Statistics are the signed-in owner’s recordings.
const SIGNED_IN: [&str; 5] = ["/statistikk", "/profil", "/profil/", "/venner", "/turer/"];

/// What the longest `/om` may weigh, uncompressed: the measure and about 0.5 %, so that growth is a decision.
/// Measured on the Mac 20,235 / 20,238 / 20,347 / 20,473. The theme script that follows the device (decided 2026-12-24) adds
/// 156 bytes: 20,391 / 20,394 / 20,503 / 20,629.
/// With the same photo layers and colour fade as the front page, 23,609 / 23,612 / 23,721 / 23,847.
/// The shared language switch and synchronized theme colours bring this to 25,758 / 25,770 / 25,812 / 25,911.
/// Inlining the heart and removing the two ridge layers measures 35,598 / 35,610 / 35,652 / 35,751.
/// The shared header with inline flags and a check for the chosen language measures 36,715 / 36,721 / 36,921 / 36,784.
/// No photo is requested, even after a theme change (tests/browser/front-page.spec.ts).
/// The contribution question and its inline repository link bring this to 37,131 / 37,142 / 37,323 / 37,198.
/// The link past the header, the foot that leads to the other pages and a menu that closes with Escape bring this to
/// 39,477 / 39,518 / 39,708 / 39,621.
/// Room in the header for words set wide apart, dialog titles that break and a foot that shares its lines evenly:
/// 39,699 / 39,737 / 39,931 / 39,844.
const ABOUT_BYTES: usize = 40_130;

/// Every public page in every language: the page, the language and the address.
fn addresses() -> Vec<(PublicPage, Locale, String)> {
    PublicPage::ALL
        .into_iter()
        .flat_map(|page| Locale::ALL.map(|locale| (page, locale, locale.path(page.path()))))
        .collect()
}

/// The `content` of the one `<meta>` tag called `name`, as it stands in the HTML. The head that an Inertia page also carries as
/// data has its quotes escaped, so it is not found twice.
fn meta<'a>(html: &'a str, name: &str) -> &'a str {
    let found: Vec<&str> = [
        format!(r#"name="{name}" content=""#),
        format!(r#"property="{name}" content=""#),
    ]
    .iter()
    .flat_map(|start| html.split(start.as_str()).skip(1))
    .map(|rest| rest.split('"').next().unwrap_or_default())
    .collect();
    assert_eq!(found.len(), 1, "{name} is there {} times", found.len());
    found[0]
}

/// The text of the one `<title>`.
fn title(html: &str) -> &str {
    let found: Vec<&str> = html
        .split("<title")
        .skip(1)
        .filter_map(|rest| rest.split_once('>')?.1.split_once("</title>").map(|(text, _)| text))
        .collect();
    assert_eq!(found.len(), 1, "one title, not {found:?}");
    found[0]
}

#[laravel::test]
fn every_page_is_public_or_says_why_not(app: Application) {
    let mut undecided = BTreeSet::new();
    for route in app
        .routes()
        .iter()
        .filter(|route| route.methods.iter().any(|method| method == "GET"))
    {
        let locale = Locale::of_path(&route.uri);
        let page = match locale {
            Locale::Nb => route.uri.as_str(),
            _ => route
                .uri
                .strip_prefix(&format!("/{}", locale.code()))
                .unwrap_or_default(),
        };
        let page = if page.is_empty() { "/" } else { page };
        let covers = |address: &str| page == address || (address.ends_with('/') && page.starts_with(address));

        if page != PublicPage::ROUTE
            && !PublicPage::ALL.iter().any(|public| public.path() == page)
            && !NOT_LISTED.iter().any(|(address, _)| covers(address))
            && !SIGNED_IN.iter().any(|address| covers(address))
        {
            undecided.insert(page.to_owned());
        }
    }
    assert!(
        undecided.is_empty(),
        "{undecided:?}: add each to `PublicPage`, or to `NOT_LISTED` here with the reason (docs/seo.md)"
    );
}

/// A site with the lock word set, so that the hidden page and its old address are there.
fn with_tech_stack() -> Application {
    app::testing::configure()
        .with_envs([("TECH_STACK_PASSWORD", "synthetic-word")])
        .create()
}

/// `address` with something in each of its `{name}`s: escapes that decoding and encoding again would change.
fn filled(address: String) -> String {
    ["{id}", "{token}", "{uuid}", "{user}"]
        .into_iter()
        .fold(address, |address, name| address.replace(name, "a%20b%2Fc+d"))
}

/// The old addresses a form still posts to: what a person reads has moved, what is sent to stays.
const STILL_POSTED_TO: [&str; 5] = [
    "/login",
    "/register",
    "/forgot-password",
    "/admin/users",
    "/admin/confirm",
];

/// Old links never stop working (`docs/seo.md`). Each answers `301` to the new address in its own language, with what
/// stood in the address and the query as they were written, and without a session.
#[laravel::test(app = with_tech_stack)]
async fn every_old_address_moves_for_good_and_keeps_its_query(app: Application) {
    for Moved { from, to, private } in MOVED {
        for locale in Locale::ALL {
            let old = filled(locale.path(from));
            let new = filled(locale.path(to));
            for query in ["", "?r=X%2CY&y=1+2&page=2&empty="] {
                let response = app.get(format!("{old}{query}")).await;
                response
                    .assert_status(301)
                    .assert_header("location", &format!("{new}{query}"))
                    .assert_header_missing("set-cookie");
                if private {
                    response
                        .assert_header("cache-control", "private, no-store")
                        .assert_header("x-robots-tag", "noindex")
                        .assert_header("referrer-policy", "no-referrer");
                }
            }
        }
    }
}

/// A moved address answers only for reading: a form that posts to an address that stays is never sent elsewhere.
#[laravel::test(app = with_tech_stack)]
async fn an_old_address_redirects_nothing_but_reading(app: Application) {
    for Moved { from, .. } in MOVED {
        let response = app.post(filled(from.to_owned())).await;
        if STILL_POSTED_TO.contains(&from) {
            let status = response.status().as_u16();
            assert!(!matches!(status, 301 | 404 | 405), "{from}: {status}");
        } else {
            response.assert_status(405);
            assert!(response.header("location").is_none(), "{from}");
        }
    }
    // The profile is saved and deleted where it was: a guest meets the guard there, not the redirect of the page.
    app.put("/profile").await.assert_redirect_to("/logg-inn");
    app.delete("/profile").await.assert_redirect_to("/logg-inn");
    // And so is an account in the panel.
    app.patch("/admin/users/7").await.assert_redirect_to("/logg-inn");
    app.delete("/admin/users/7").await.assert_redirect_to("/logg-inn");
    app.delete("/admin/users").await.assert_redirect_to("/logg-inn");
}

/// Every row of the table is one of the redirects named above, and leads to an address that answers.
#[laravel::test(app = with_tech_stack)]
fn the_table_of_moved_addresses_has_every_old_address_and_leads_to_pages(app: Application) {
    let named: BTreeSet<(&str, &str)> = NOT_LISTED
        .iter()
        .filter_map(|(address, why)| Some((*address, why.strip_prefix("permanent redirect to ")?)))
        .collect();
    let moved: BTreeSet<(&str, &str)> = MOVED.iter().map(|row| (row.from, row.to)).collect();
    assert_eq!(moved, named);

    let routes = app.routes();
    for Moved { to, .. } in MOVED {
        for locale in Locale::ALL {
            let address = locale.path(to);
            assert!(
                routes
                    .iter()
                    .any(|route| route.uri == address && route.methods.iter().any(|method| method == "GET")),
                "{address}"
            );
        }
    }
}

/// A route selection, a tracking query or the browser-only slash must not become a new search result.
#[laravel::test]
async fn map_views_and_installed_tool_addresses_keep_their_public_canonical(app: Application) {
    for locale in Locale::ALL {
        for (path, page) in [
            ("/kart?r=example", PublicPage::Map),
            ("/kart/?source=example", PublicPage::Map),
            (FIRST_TOOL_ADDRESS, PublicPage::Gpx),
        ] {
            let canonical = locale.url(page.path());
            let response = app.get(locale.path(path)).await;
            response.assert_ok().assert_head().link("canonical", &canonical);
            assert_eq!(meta(&response.text(), "og:url"), canonical);
        }
    }
}

/// The tool's first address, which serves the page instead of redirecting and is not for our own links either.
const FIRST_TOOL_ADDRESS: &str = "/gpx";

/// Whether `path` is an old address in any language. A `{name}` in the table stands for any one segment.
fn has_moved(path: &str) -> bool {
    if Locale::ALL.iter().any(|locale| locale.path(FIRST_TOOL_ADDRESS) == path) {
        return true;
    }
    MOVED.iter().any(|row| {
        Locale::ALL.into_iter().any(|locale| {
            let old = locale.path(row.from);
            old.split('/').count() == path.split('/').count()
                && old
                    .split('/')
                    .zip(path.split('/'))
                    .all(|(expected, found)| expected == found || expected.starts_with('{'))
        })
    })
}

/// Where the document at `address` links and posts to on this site: in its HTML, and in the data an Inertia page carries.
/// A relative link is followed from the address, as a browser does.
fn own_links(address: &str, html: &str) -> Vec<String> {
    let (beside, _) = address.rsplit_once('/').expect("an address starts with `/`");
    let html = html.replace(r"\/", "/");
    [r#"href=""#, r#"href":""#, r#"action=""#]
        .iter()
        .flat_map(|start| html.split(start).skip(1))
        .filter_map(|rest| rest.split(['"', '\\']).next())
        .map(|link| link.strip_prefix(SITE_URL).unwrap_or(link))
        .map(|link| link.split(['?', '#']).next().unwrap_or_default())
        // Nothing is left of a link within the page; a colon marks another site, a mail or a picture in the link.
        .filter(|link| !link.is_empty() && !link.contains(':') && !link.contains("{{"))
        .map(|link| {
            if link.starts_with('/') {
                link.to_owned()
            } else {
                format!("{beside}/{link}")
            }
        })
        .collect()
}

/// The sitemap and `llms.txt` name the tool once, at the address it has now.
#[laravel::test]
async fn the_tools_first_address_is_in_no_list_of_pages(app: Application) {
    for list in ["/sitemap.xml", "/llms.txt"] {
        let text = app.get(list).await.text();
        assert!(text.contains("/rediger-kart"), "{list}");
        for locale in Locale::ALL {
            let first = locale.url(FIRST_TOOL_ADDRESS);
            assert!(
                !text
                    .split(['"', '<', '>', '(', ')', ' ', '\n'])
                    .any(|word| word == first),
                "{list}: {first}"
            );
        }
    }
}

/// Our own links go straight to a page, never by way of a redirect. What only a script draws is not in the document and
/// not looked at here.
#[laravel::test(app = with_tech_stack)]
async fn no_public_page_links_to_an_address_that_has_moved(app: Application) {
    let hidden = Locale::ALL.map(|locale| locale.path("/teknologi"));
    let mut old = BTreeSet::new();
    for address in addresses().into_iter().map(|(_, _, address)| address).chain(hidden) {
        let response = app.get(&address).await;
        response.assert_ok();
        let links = own_links(&address, &response.text());
        assert!(!links.is_empty(), "{address}: no link was found");
        old.extend(
            links
                .into_iter()
                .filter(|link| has_moved(link))
                .map(|link| format!("{address} -> {link}")),
        );
    }
    assert!(old.is_empty(), "{old:#?}");
}

/// The same of the account's pages, whose documents carry the language switcher's links as data.
#[laravel::test]
async fn no_account_page_links_to_an_address_that_has_moved(app: Application) -> laravel::Result<()> {
    let user = create!(User::factory() { username: "mari" }).await?;
    let mut old = BTreeSet::new();
    for locale in Locale::ALL {
        let guests = ["/logg-inn", "/opprett-konto", "/glemt-passord", "/nytt-passord/a-token"];
        let own = ["/profil", "/profil/rediger", "/statistikk", "/venner"];
        for (page, signed_in) in guests
            .into_iter()
            .map(|page| (page, false))
            .chain(own.map(|page| (page, true)))
        {
            let address = locale.path(page);
            let request = app.get(&address);
            let response = if signed_in {
                request.acting_as(&user).await
            } else {
                request.await
            };
            response.assert_ok();
            let links = own_links(&address, &response.text());
            assert!(!links.is_empty(), "{address}: no link was found");
            old.extend(
                links
                    .into_iter()
                    .filter(|link| has_moved(link))
                    .map(|link| format!("{address} -> {link}")),
            );
        }
    }
    assert!(old.is_empty(), "{old:#?}");

    Ok(())
}

/// And of a trip's own page and the panel's, which need something to show and an open door.
#[laravel::test]
async fn no_trip_or_admin_page_links_to_an_address_that_has_moved(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let trip = format!("/turer/{}", site.ended_walk(&owner, 30).await);

    let admin = administrator("admin").await?;
    let session = app
        .post("/login")
        .form([("email", admin.email.as_str()), ("password", test_password())])
        .await;
    let door = app
        .post("/admin/confirm")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await;
    door.assert_redirect_to("/admin");
    let account = format!("/admin/brukere/{}", owner.user.id);
    let panel = [
        "/admin",
        "/admin/brukere",
        "/admin/brukere/ny",
        &account,
        "/admin/logg",
        "/admin/turforslag",
        "/admin/bekreft",
    ];

    let mut old = BTreeSet::new();
    for locale in Locale::ALL {
        for (page, of_panel) in panel
            .into_iter()
            .map(|page| (page, true))
            .chain([(trip.as_str(), false)])
        {
            let address = locale.path(page);
            let request = app.get(&address);
            let response = if of_panel {
                request.with_cookies_from(&door).await
            } else {
                request.acting_as(&owner.user).await
            };
            response.assert_ok();
            let links = own_links(&address, &response.text());
            assert!(!links.is_empty(), "{address}: no link was found");
            old.extend(
                links
                    .into_iter()
                    .filter(|link| has_moved(link))
                    .map(|link| format!("{address} -> {link}")),
            );
        }
    }
    assert!(old.is_empty(), "{old:#?}");

    Ok(())
}

/// The fragment stays in the browser. Both generations of links open the same private viewer directly.
#[laravel::test]
async fn both_live_walk_addresses_serve_the_same_private_viewer(app: Application) {
    for locale in Locale::ALL {
        for path in ["/w", "/live"] {
            let response = app.get(locale.path(path)).await;
            response
                .assert_ok()
                .assert_header_missing("set-cookie")
                .assert_header("cache-control", "private, no-store")
                .assert_header("referrer-policy", "no-referrer")
                .assert_header("x-robots-tag", "noindex");
            response
                .assert_inertia()
                .component("PublicWalk")
                .equals("satelliteEnabled", false)
                .equals("locale", locale.code());
        }
    }
}

#[laravel::test]
async fn every_public_page_says_what_it_is_for(app: Application) {
    for (_, locale, address) in addresses() {
        let response = app.get(&address).await;
        response
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_missing("x-robots-tag");
        response
            .assert_head()
            .missing("robots")
            .link("canonical", &format!("https://turlink.no{address}"));
        let html = response.text();
        assert!(
            html.contains(&format!(r#"<html lang="{}""#, locale.code())),
            "{address}"
        );

        // What a search result has room for, and the site's name once: the framework puts it after the title.
        let title = title(&html);
        assert_eq!(title.matches("TurLink").count(), 1, "{address}: {title}");
        assert!((20..=65).contains(&title.chars().count()), "{address}: {title}");
        let description = meta(&html, "description");
        assert!(
            (50..=160).contains(&description.chars().count()),
            "{address}: {} characters: {description}",
            description.chars().count()
        );
    }
}

#[laravel::test]
async fn no_two_public_pages_of_a_language_say_the_same(app: Application) {
    for locale in Locale::ALL {
        let mut said = BTreeSet::new();
        for page in PublicPage::ALL {
            let html = app.get(locale.path(page.path())).await.text();
            assert!(
                said.insert(title(&html).to_owned()),
                "{page:?} in {locale:?}: the title"
            );
            assert!(
                said.insert(meta(&html, "description").to_owned()),
                "{page:?} in {locale:?}: the description"
            );
        }
    }
}

/// Only the JSON-LD in the document's head counts, even when Inertia also carries the tags as page data.
fn structured_data(html: &str) -> Vec<serde_json::Value> {
    let head = html.split_once("</head>").unwrap().0;
    head.split(r#"type="application/ld+json">"#)
        .skip(1)
        .map(|script| serde_json::from_str(script.split_once("</script>").unwrap().0).expect("valid JSON-LD"))
        .collect()
}

/// One site for all four languages. The tool describes the app a visitor can install, even at its first address.
#[laravel::test]
async fn structured_data_matches_the_site_and_the_localised_tool(app: Application) {
    let site = json!({
        "@context": "https://schema.org", "@type": "WebSite",
        "name": "TurLink", "url": "https://turlink.no/",
    });
    let organisation = json!({
        "@context": "https://schema.org", "@type": "Organization",
        "name": "TurLink", "url": "https://turlink.no/", "logo": "https://turlink.no/icons/gpx-512.png",
    });
    for locale in Locale::ALL {
        let home = structured_data(&app.get(locale.path("/")).await.text());
        assert_eq!(home.len(), 2);
        assert!(home.contains(&site) && home.contains(&organisation), "{home:?}");
        let about = structured_data(&app.get(locale.path("/om")).await.text());
        assert_eq!(about.as_slice(), std::slice::from_ref(&organisation));

        let manifest = app.get(locale.path("/gpx.webmanifest")).await.json();
        for path in [PublicPage::Gpx.path(), FIRST_TOOL_ADDRESS] {
            let html = app.get(format!("{}?example=1", locale.path(path))).await.text();
            assert_eq!(
                structured_data(&html),
                [json!({
                    "@context": "https://schema.org", "@type": "WebApplication",
                    "name": manifest["name"], "url": locale.url(PublicPage::Gpx.path()),
                    "inLanguage": locale.code(), "description": locale.t("gpx.intro"),
                })],
            );
        }
    }
}

/// The document without its scripts: what a robot that runs none of them reads.
fn without_scripts(html: &str) -> String {
    let mut parts = html.split("<script");
    let mut read = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        read.push_str(part.split_once("</script>").map_or("", |(_, rest)| rest));
    }
    read
}

/// Every reading page can be found from every other, and its first link leads past the header (WCAG 2.4.1 and 2.4.5). The
/// front page leaves the routes out, which would give its links a third row on a phone. The map and the GPX tool have menus.
#[laravel::test]
async fn the_reading_pages_lead_to_one_another_from_the_foot(app: Application) {
    for (page, locale, address) in addresses() {
        if matches!(page, PublicPage::Map | PublicPage::Gpx) {
            continue;
        }
        let html = app.get(&address).await.text();
        let first = html.find("<a ").expect("a link");
        let skip = format!(r##"<a class="skip" href="#main">{}</a>"##, locale.t("common.skip"));
        assert!(html[first..].starts_with(&skip), "{address}: the first link");
        assert!(html.contains(r#"<main id="main" tabindex="-1""#), "{address}");

        let foot = html
            .rsplit_once(r#"<footer class="quiet-foot wrap">"#)
            .expect("a foot")
            .1;
        for (to, label) in [
            (PublicPage::Gpx, "nav.gpx"),
            (PublicPage::Routes, "route_page.heading"),
            (PublicPage::About, "nav.about"),
            (PublicPage::Changelog, "changelog.heading"),
            (PublicPage::Sources, "sources.heading"),
            (PublicPage::Privacy, "nav.about_privacy"),
            (PublicPage::Terms, "nav.about_terms"),
            (PublicPage::Accessibility, "nav.about_accessibility"),
        ] {
            let link = format!(r#"<a href="{}">{}</a>"#, locale.path(to.path()), locale.t(label));
            let left_out = page == PublicPage::Front && to == PublicPage::Routes;
            assert_eq!(foot.contains(&link), !left_out, "{address}: {link}");
        }
        assert!(
            !foot.contains("/teknologi"),
            "{address}: the hidden page is never linked"
        );
    }
}

/// Most AI crawlers run no scripts, so the words must be in the HTML: one heading, and what the page is for.
#[laravel::test]
async fn every_public_page_can_be_read_without_scripts(app: Application) {
    for (page, locale, address) in addresses() {
        let html = without_scripts(&app.get(&address).await.text());
        let body = html.split_once("<body").expect("a body").1;

        assert_eq!(body.matches("<h1").count(), 1, "{address}: one heading");
        let words = match page {
            PublicPage::Front => ["landing.heading", "landing.intro"],
            PublicPage::Map => ["map.title", "meta.map.description"],
            PublicPage::Gpx => ["gpx.open.heading", "gpx.intro"],
            PublicPage::Changelog => ["changelog.heading", "changelog.intro"],
            PublicPage::Sources => ["sources.heading", "sources.intro"],
            PublicPage::About => ["about.heading", "about.intro"],
            PublicPage::Routes => ["route_page.heading", "route_page.intro"],
            PublicPage::Privacy => ["legal.privacy.heading", "legal.privacy.intro"],
            PublicPage::Terms => ["legal.terms.heading", "legal.terms.intro"],
            PublicPage::Accessibility => ["accessibility.heading", "accessibility.intro"],
        };
        for key in words {
            assert!(body.contains(&format!(">{}</", locale.t(key))), "{address}: {key}");
        }
    }
}

/// The interactive tools explain how to get started and lead to each other even before a script runs.
#[laravel::test]
async fn the_tools_share_their_help_and_link_to_one_another_in_each_language(app: Application) {
    for locale in Locale::ALL {
        for (page, other, label) in [
            (PublicPage::Map, PublicPage::Gpx.path(), "nav.about_tool.title"),
            (PublicPage::Gpx, app::support::map_link::BROWSER_MAP, "gpx.open.map"),
        ] {
            let address = locale.path(page.path());
            let html = without_scripts(&app.get(&address).await.text());
            let body = html.split_once("<body").unwrap().1;
            for key in ["nav.about_intro", "nav.about_tool.text"] {
                assert!(body.contains(&format!("<p>{}</p>", locale.t(key))), "{address}: {key}");
            }
            for (target, text) in [(other, label), (PublicPage::About.path(), "nav.about")] {
                let link = format!(r#"href="{}">{}</a>"#, locale.path(target), locale.t(text));
                assert!(body.contains(&link), "{address}: {link}");
            }
        }
    }
}

/// What a site says of itself before its notices are approved. No real operator details belong in a test.
const IDENTITY: [(&str, &str); 6] = [
    ("CONTACT_EMAIL", "service@example.org"),
    ("LEGAL_OPERATOR", "Example <Operator>"),
    ("LEGAL_HOSTING_NB", "Server <test> nb"),
    ("LEGAL_HOSTING_NN", "Server <test> nn"),
    ("LEGAL_HOSTING_EN", "Server <test> en"),
    ("LEGAL_HOSTING_ES", "Server <test> es"),
];

fn identified() -> Application {
    app::testing::configure().with_envs(IDENTITY).create()
}

/// Approval is a decision for each dated version.
fn notices(version: &'static str, spanish: &'static str, email: &'static str) -> Application {
    production_notices(version, spanish, email, "Transfer <test> nn", "Removal en")
}

fn production_notices(
    version: &'static str,
    spanish: &'static str,
    email: &'static str,
    transfer: &'static str,
    retention: &'static str,
) -> Application {
    app::testing::configure()
        .with_envs(IDENTITY)
        .with_envs([
            ("CONTACT_EMAIL", email),
            ("LEGAL_PROCESSING_NB", "Hosting nb"),
            ("LEGAL_PROCESSING_NN", "Hosting nn"),
            ("LEGAL_PROCESSING_EN", "Hosting en"),
            ("LEGAL_PROCESSING_ES", spanish),
            ("LEGAL_TRANSFERS_NB", "Transfer <test> nb"),
            ("LEGAL_TRANSFERS_NN", transfer),
            ("LEGAL_TRANSFERS_EN", "Transfer <test> en"),
            ("LEGAL_TRANSFERS_ES", "Transfer <test> es"),
            ("LEGAL_RETENTION_NB", "Removal nb"),
            ("LEGAL_RETENTION_NN", "Removal nn"),
            ("LEGAL_RETENTION_EN", retention),
            ("LEGAL_RETENTION_ES", "Removal es"),
            ("LEGAL_PUBLISHED_VERSION", version),
        ])
        .with_config(|config, _| config.section_mut::<Developer>().environment = "production".into())
        .create()
}

fn approved() -> Application {
    notices(VERSION, "Hosting es", "service@example.org")
}

fn stale_approval() -> Application {
    // The last approval predates the explanation of public live links.
    notices("2026-12-26", "Hosting es", "service@example.org")
}

fn missing_translation() -> Application {
    notices(VERSION, " ", "service@example.org")
}

fn missing_contact() -> Application {
    notices(VERSION, "Hosting es", " ")
}

fn pending_supplier_decisions() -> Application {
    production_notices(VERSION, "Hosting es", "service@example.org", "[[decision]]", "  ")
}

#[laravel::test(app = pending_supplier_decisions)]
async fn unfinished_transfer_and_retention_fields_hold_all_languages_and_both_signup_routes(app: Application) {
    app.command("privacy:check")
        .await
        .assert_exit_code(1)
        .assert_output_contains("LEGAL_TRANSFERS_NN")
        .assert_output_contains("LEGAL_RETENTION_EN")
        .assert_output_missing("LEGAL_PUBLISHED_VERSION")
        .assert_output_missing("[[decision]]");
    assert_unpublished(app, Some("service@example.org")).await;
}

fn partial_draft() -> Application {
    app::testing::configure()
        .with_envs([
            ("LEGAL_PROCESSING_NB", "Synthetic supplier"),
            ("LEGAL_TRANSFERS_NB", "Synthetic transfer"),
            ("LEGAL_RETENTION_NB", "  "),
        ])
        .create()
}

#[laravel::test(app = partial_draft)]
async fn the_reviewer_can_see_partial_local_facts_and_check_missing_settings_without_printing_values(app: Application) {
    app.get("/personvern")
        .await
        .assert_see("Synthetic supplier")
        .assert_see("Synthetic transfer")
        .assert_see(Locale::Nb.t("legal.shared.draft"));
    app.get("/vilkar").await.assert_dont_see("Synthetic supplier");
    app.command("privacy:check")
        .await
        .assert_exit_code(1)
        .assert_output_contains("LEGAL_RETENTION_NB")
        .assert_output_contains("LEGAL_TRANSFERS_ES")
        .assert_output_contains("LEGAL_PUBLISHED_VERSION")
        .assert_output_missing("LEGAL_PROCESSING_NB")
        .assert_output_missing("Synthetic supplier")
        .assert_error_output_missing("Synthetic supplier");
}

#[laravel::test(app = approved)]
async fn the_notice_check_accepts_all_four_languages_without_printing_the_notice(app: Application) {
    app.command("privacy:check")
        .await
        .assert_successful()
        .assert_output_contains(VERSION)
        .assert_output_missing("Hosting nb")
        .assert_output_missing("service@example.org");
}

#[laravel::test(app = approved)]
async fn both_dated_notices_are_readable_without_scripts_and_revalidate_on_every_visit(app: Application) {
    for locale in Locale::ALL {
        for (document, other) in [("/personvern", "/vilkar"), ("/vilkar", "/personvern")] {
            let path = locale.path(document);
            let response = app.get(&path).await;
            response
                .assert_ok()
                .assert_header_missing("set-cookie")
                .assert_header_contains("cache-control", "no-cache")
                .assert_header_present("etag")
                .assert_dont_see_html("<script src")
                .assert_dont_see_html(r#"rel="stylesheet""#)
                .assert_dont_see_html("<Operator>")
                .assert_see("Example <Operator>")
                .assert_see_html(r#"href="mailto:service@example.org""#)
                .assert_see_html(&format!(r#"<time datetime="{VERSION}">{VERSION}</time>"#))
                .assert_see_html(&format!(r#"href="{}""#, locale.path(other)))
                .assert_dont_see(locale.t("legal.shared.draft"));
            let html = response.text();
            assert_eq!(html.matches("<script").count(), 2);
            let words = without_scripts(&html);
            if document == "/personvern" {
                assert!(words.contains(&format!("Hosting {}", locale.code())));
                response.assert_see(&format!("Server <test> {}", locale.code()));
                response
                    .assert_see(&format!("Transfer <test> {}", locale.code()))
                    .assert_dont_see_html("<test>");
                assert!(words.contains(&format!("Removal {}", locale.code())));
                assert!(words.contains(locale.t("legal.privacy.objection_title")));
                assert!(words.contains(locale.t("legal.privacy.response")));
                assert!(words.contains(locale.t("legal.privacy.audience")));
                assert!(words.contains(locale.t("legal.privacy.live")));
                assert!(words.contains(locale.t("legal.privacy.others")));
                assert!(words.contains(locale.t("legal.privacy.satellite_title")));
                assert!(words.contains(locale.t("legal.privacy.satellite")));
                assert!(!words.contains(locale.t("legal.privacy.check_retention")));
                assert!(words.contains(locale.t("legal.privacy.security")));
                assert!(words.contains(locale.t("legal.privacy.rights_title")));
                assert!(!words.contains(locale.t("legal.terms.rules_title")));
            } else {
                assert!(!words.contains("Hosting "));
                assert!(!words.contains("Removal "));
                assert!(words.contains(locale.t("legal.terms.mediation")));
                assert!(words.contains(locale.t("legal.terms.changes")));
                assert!(words.contains(locale.t("legal.terms.rules_title")));
                assert!(!words.contains(locale.t("legal.privacy.rights_title")));
            }
            for other_locale in Locale::ALL {
                response.assert_head().link("alternate", &other_locale.url(document));
            }
            let etag = response.header("etag").expect("an ETag");
            app.get(&path).header("if-none-match", etag).await.assert_status(304);
        }
    }
}

#[laravel::test(app = identified)]
async fn local_previews_never_pass_for_an_approved_agreement(app: Application) {
    for path in ["/en/personvern", "/en/vilkar"] {
        app.get(path)
            .await
            .assert_see("Example <Operator>")
            .assert_see_html(r#"href="mailto:service@example.org""#)
            .assert_see(Locale::En.t("legal.shared.draft"))
            .assert_see(VERSION);
    }
}

fn unfinished_identity() -> Application {
    app::testing::configure()
        .with_envs([
            ("CONTACT_EMAIL", "[[address]]"),
            ("LEGAL_OPERATOR", "[[operator]]"),
            ("LEGAL_HOSTING_NB", "[[server]]"),
        ])
        .create()
}

/// Nobody else's name stands in for a site that has not said who runs it, and no heading is left without its answer.
async fn assert_unidentified(app: Application) {
    for locale in Locale::ALL {
        for document in ["/personvern", "/vilkar"] {
            app.get(locale.path(document))
                .await
                .assert_ok()
                .assert_dont_see(locale.t("legal.shared.operator"))
                .assert_dont_see(locale.t("legal.shared.contact"))
                .assert_dont_see_html("mailto:")
                .assert_dont_see("[[");
        }
    }
    app.get("/.well-known/security.txt").await.assert_status(404);
}

#[laravel::test]
async fn a_site_that_has_not_said_who_runs_it_names_nobody(app: Application) {
    assert_unidentified(app).await;
}

#[laravel::test(app = unfinished_identity)]
async fn an_unfinished_marker_is_never_shown_as_the_operator(app: Application) {
    assert_unidentified(app).await;
}

/// `contact` is the address the settings hold: people can reach the operator while the notices are in review.
async fn assert_unpublished(app: Application, contact: Option<&str>) {
    // The ordinary switch is open in this synthetic site. Missing approval closes both entry points.
    app.get("/opprett-konto").await.assert_inertia().equals("open", false);
    app.get("/logg-inn").await.assert_inertia().equals("canRegister", false);
    app.post("/register")
        .from("/opprett-konto")
        .form([("name", "Example")])
        .await
        .assert_redirect_back_with_errors(&["email"]);
    let refused = app.post("/api/auth/register").json(serde_json::json!({})).await;
    refused.assert_status(422);
    assert_eq!(refused.json()["message"], "account.error.registration_closed");
    for locale in Locale::ALL {
        let path = locale.path("/personvern");
        app.get(&path)
            .await
            .assert_see("Example <Operator>")
            .assert_see(&format!("Server <test> {}", locale.code()))
            .assert_see(locale.t("legal.privacy.interim"))
            .assert_see(locale.t("legal.privacy.guest"))
            .assert_see(locale.t("legal.privacy.audience"))
            .assert_see(locale.t("legal.privacy.live"))
            .assert_see_html(r#"id="satellite""#)
            .assert_see(locale.t("legal.privacy.satellite_title"))
            .assert_see(locale.t("legal.privacy.satellite"))
            .assert_see(locale.t("legal.privacy.rights_title"))
            .assert_see(locale.t("legal.privacy.objection_title"))
            .assert_dont_see("Hosting ")
            .assert_dont_see("Removal ")
            .assert_dont_see("Transfer ")
            .assert_dont_see("[[decision]]")
            .assert_dont_see(VERSION);
        app.get(locale.path("/vilkar"))
            .await
            .assert_see(locale.t("legal.shared.pending"))
            .assert_see("Example <Operator>")
            .assert_dont_see("Hosting en")
            .assert_dont_see(VERSION)
            .assert_dont_see(Locale::En.t("legal.privacy.rights_title"))
            .assert_dont_see(Locale::En.t("legal.terms.rules_title"));
        for document in ["/personvern", "/vilkar"] {
            let page = app.get(locale.path(document)).await;
            match contact {
                Some(address) => page.assert_see_html(&format!(r#"href="mailto:{address}""#)),
                None => page.assert_dont_see_html("mailto:"),
            };
        }
    }
}

#[laravel::test(app = stale_approval)]
async fn approval_of_a_different_version_cannot_publish_the_new_drafts(app: Application) {
    assert_unpublished(app, Some("service@example.org")).await;
}

#[laravel::test(app = missing_translation)]
async fn a_missing_local_notice_keeps_all_four_in_review(app: Application) {
    assert_unpublished(app, Some("service@example.org")).await;
}

#[laravel::test(app = missing_contact)]
async fn approving_a_version_without_a_contact_cannot_publish_it(app: Application) {
    assert_unpublished(app, None).await;
}

/// The words before the script are for the pages that send them: any other Vue page has an empty element, as Inertia writes it.
#[laravel::test]
async fn a_page_that_sends_no_opening_words_has_none(app: Application) {
    for address in ["/kart", "/logg-inn"] {
        app.get(address).await.assert_see_html(r#"<div id="app"></div>"#);
    }
    app.get("/rediger-kart")
        .await
        .assert_dont_see_html(r#"<div id="app"></div>"#);
    app.get("/logg-inn").await.assert_dont_see_html("<noscript><main");
}

/// Each question is a heading with its answer right under it, and the page leads on with real links.
#[laravel::test]
async fn the_questions_are_answered_in_every_language(app: Application) {
    for locale in Locale::ALL {
        let response = app.get(locale.path("/om")).await;
        response.assert_head().schema("Organization");
        for question in ["account", "open", "upload", "routes", "private"] {
            response.assert_see_html(&format!(
                "<h2>{}</h2>\n                <p>{}</p>",
                locale.t(&format!("about.{question}_q")),
                locale.t(&format!("about.{question}_a")),
            ));
        }
        let project = format!(
            r#"<a class="onward" href="https://github.com/ekstremedia/turlink" rel="noreferrer">{}</a>"#,
            locale.t("about.contribute_project"),
        );
        response.assert_see_html(&format!(
            "<h2>{}</h2>\n                <p>{}</p>",
            locale.t("about.contribute_q"),
            locale.t("about.contribute_a").replace("{project}", &project),
        ));
        for address in ["/", "/kart/", "/rediger-kart", "/logg-inn"] {
            response.assert_see_html(&format!(r#"href="{}""#, locale.path(address)));
        }
        // The front page is where people and robots come from.
        app.get(locale.path("/")).await.assert_see_html(&format!(
            r#"<a href="{}">{}</a>"#,
            locale.path("/om"),
            locale.t("nav.about")
        ));
    }
}

/// The questions page inlines the shared theme and language scripts alongside the facts for search engines.
#[laravel::test]
async fn the_questions_page_inlines_the_contour_heart_and_loads_only_fonts(app: Application) {
    for locale in Locale::ALL {
        let response = app.get(locale.path("/om")).await;
        response
            .assert_header("cache-control", "public, max-age=300")
            .assert_header_present("etag")
            .assert_dont_see_html("<script src")
            .assert_dont_see_html(r#"rel="stylesheet""#)
            .assert_see_html(r#"<div class="page-contours" aria-hidden="true">"#)
            .assert_see_html(include_str!("../resources/contour-heart.svg"))
            .assert_dont_see_html(r#"class="ridge "#)
            .assert_dont_see_html("<img");
        let html = response.text();
        assert_eq!(html.matches("<script").count(), 3, "theme, JSON-LD and language");
        assert!(html.len() < ABOUT_BYTES, "{locale:?}: {} bytes", html.len());
    }
}

/// X, Facebook, LinkedIn, Slack and the rest draw a card from these. The addresses are whole, because they are read from outside.
#[laravel::test]
async fn every_public_page_has_a_card_for_a_shared_link(app: Application) {
    for (_, locale, address) in addresses() {
        let html = app.get(&address).await.text();

        assert_eq!(meta(&html, "og:title"), title(&html), "{address}");
        assert_eq!(meta(&html, "og:description"), meta(&html, "description"), "{address}");
        for (name, content) in [
            ("og:url", format!("https://turlink.no{address}")),
            ("og:type", "website".to_owned()),
            ("og:site_name", "TurLink".to_owned()),
            ("og:locale", locale.og_locale().to_owned()),
            ("og:image", "https://turlink.no/images/share.jpg".to_owned()),
            ("og:image:width", "1200".to_owned()),
            ("og:image:height", "630".to_owned()),
            ("og:image:alt", locale.t("meta.share_image").to_owned()),
            ("twitter:card", "summary_large_image".to_owned()),
        ] {
            assert_eq!(meta(&html, name), content, "{address}: {name}");
        }
    }
}

/// The size the tags promise, and small enough for the services that give up on a slow picture.
#[laravel::test]
async fn the_picture_of_a_shared_link_is_as_the_tags_say(app: Application) {
    app.get("/images/share.jpg")
        .await
        .assert_ok()
        .assert_header("content-type", "image/jpeg");

    let bytes = std::fs::read("public/images/share.jpg").expect("npm run share-image");
    assert!(bytes.len() < 150_000, "{} bytes", bytes.len());
    // The frame header of a JPEG (`FFC0` or, progressive, `FFC2`): length, precision, height, width.
    let frame = bytes
        .windows(2)
        .position(|marker| marker == [0xFF, 0xC0] || marker == [0xFF, 0xC2])
        .expect("a JPEG has a frame");
    let number = |at: usize| u16::from_be_bytes([bytes[frame + at], bytes[frame + at + 1]]);
    assert_eq!((number(7), number(5)), (1200, 630));
}

#[laravel::test]
async fn the_sitemap_has_every_public_page_in_every_language_and_nothing_else(app: Application) {
    let response = app.get("/sitemap.xml").await;
    response
        .assert_ok()
        .assert_header("content-type", "application/xml; charset=utf-8")
        .assert_header_missing("set-cookie");
    let xml = response.text();

    let listed: Vec<&str> = xml
        .split("<loc>")
        .skip(1)
        .filter_map(|rest| rest.split("</loc>").next())
        .collect();
    let expected: Vec<String> = addresses()
        .into_iter()
        .map(|(_, _, address)| format!("https://turlink.no{address}"))
        .collect();
    assert_eq!(listed, expected);

    // Each entry names itself, the other three languages and the default.
    for entry in xml.split("<url>").skip(1) {
        // Includes both <loc> and every hreflang link. Map views and selected routes are not pages.
        assert!(!entry.contains(['?', '#']), "query or fragment in {entry}");
        assert_eq!(entry.matches(r#"<xhtml:link rel="alternate" hreflang=""#).count(), 5);
        assert_eq!(entry.matches(r#"hreflang="x-default""#).count(), 1);
        let own = entry.split("<loc>").nth(1).and_then(|rest| rest.split("</loc>").next());
        assert!(entry.contains(&format!(r#"href="{}""#, own.unwrap_or_default())));
    }
}

#[laravel::test]
async fn llms_txt_says_what_each_page_is_for_in_every_language(app: Application) {
    let response = app.get("/llms.txt").await;
    response
        .assert_ok()
        .assert_header("content-type", "text/plain; charset=utf-8")
        .assert_header_missing("set-cookie");
    let text = response.text();

    assert!(text.starts_with("# TurLink\n\n> "));
    for (page, locale, address) in addresses() {
        let line = format!(
            "- [{}](https://turlink.no{address}): {}\n",
            page.title(locale),
            page.description(locale)
        );
        assert!(text.contains(&line), "{line}");
    }
}

#[laravel::test]
async fn only_the_static_robot_list_can_wait_an_hour_before_revalidation(app: Application) {
    for address in ["/sitemap.xml", "/llms.txt"] {
        let first = app.get(address).await;
        first.assert_header(
            "cache-control",
            if address == "/sitemap.xml" {
                "public, no-cache"
            } else {
                "public, max-age=3600"
            },
        );
        let etag = first.header("etag").expect("an ETag");

        let again = app.get(address).header("if-none-match", etag).await;
        again.assert_status(304);
        assert!(again.text().is_empty(), "{address}: a 304 carries no body");
    }
}

/// Nobody is shut out, AI crawlers included: a page that is not to be found answers `noindex`, which a robot must be let in to read.
#[laravel::test]
async fn robots_txt_lets_everyone_in_and_names_the_sitemap(app: Application) {
    let response = app.get("/robots.txt").await;
    let text = response.assert_ok().text();
    let rules: Vec<&str> = text
        .lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .collect();

    assert_eq!(
        rules,
        [
            "User-agent: *",
            "Allow: /",
            &format!("Sitemap: {}/sitemap.xml", app::support::locale::SITE_URL)
        ]
    );
}

#[laravel::test(app = identified)]
async fn reporting_does_not_require_an_account_or_the_publication_of_terms(app: Application) {
    let path = "/.well-known/security.txt";
    let contact = app.get(path).await;
    contact
        .assert_ok()
        .assert_header_missing("set-cookie")
        .assert_header_contains("content-type", "text/plain; charset=utf-8")
        .assert_header_contains("cache-control", "public");
    assert_eq!(
        contact.text(),
        "Contact: mailto:service@example.org\nExpires: 2027-12-01T00:00:00Z\nCanonical: https://turlink.no/.well-known/security.txt\n"
    );
    app.get(path)
        .header("if-none-match", contact.header("etag").unwrap())
        .await
        .assert_status(304);
}

/// All four guest pages and app feeds carry identical public copy in order and no pending bullets.
#[laravel::test]
async fn the_public_history_is_the_same_on_the_home_page_and_in_settings(app: Application) {
    for locale in Locale::ALL {
        let path = locale.path("/oppdateringer");
        app.get(locale.path("/"))
            .await
            .assert_see_html(&format!("href=\"{path}\""));
        let api = format!("/api/changelog/{}", locale.code());
        let page = app.get(&path).await;
        let feed = app.get(&api).await;
        for (url, response) in [(&path, &page), (&api, &feed)] {
            response
                .assert_ok()
                .assert_header_missing("set-cookie")
                .assert_header_contains("cache-control", "public")
                .assert_header_contains("cache-control", "no-cache");
            app.get(url)
                .header("if-none-match", response.header("etag").unwrap())
                .await
                .assert_status(304);
        }
        let body = page.text();
        let mut rest = body.as_str();
        let json = feed.json();
        let releases = json["releases"].as_array().unwrap();
        assert!(!releases.is_empty());
        let mut previous = "9999-12-31";
        for release in releases {
            let date = release["date"].as_str().unwrap();
            assert!(date <= previous);
            previous = date;
            for label in ["platform", "version", "date"] {
                rest = rest.split_once(release[label].as_str().unwrap()).unwrap().1;
            }
            for note in release["notes"].as_array().unwrap() {
                rest = rest
                    .split_once(note.as_str().unwrap())
                    .expect("the app's bullet in the HTML")
                    .1;
            }
        }
        assert!(body.contains(locale.t("changelog.note.layers")));
        assert!(!body.contains("changelog.note."));
        assert!(!feed.text().contains("changelog.note."));
    }
    app.get("/api/changelog/fr").await.assert_status(404);
}

/// Readers can bookmark any entry in any language without running the search or the illustration.
#[laravel::test]
async fn sources_are_public_cacheable_and_have_the_same_permalinks_in_every_language(app: Application) {
    let mut first = None;
    for locale in Locale::ALL {
        let path = locale.path("/kilder");
        app.get(locale.path("/sources"))
            .await
            .assert_status(301)
            .assert_header("location", &path);
        app.get(locale.path("/"))
            .await
            .assert_see_html(&format!(r#"href="{path}""#));
        let page = app.get(&path).await;
        page.assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header("cache-control", "public, no-cache")
            .assert_dont_see_html("/teknologi")
            .assert_dont_see_html("php.net")
            .assert_dont_see_html("<iframe");
        app.get(&path)
            .header("if-none-match", page.header("etag").unwrap())
            .await
            .assert_status(304);

        let html = without_scripts(&page.text());
        let intro = html.split_once(r#"class="guide-search control""#).unwrap().0;
        assert!(intro.contains(locale.t("sources.open_source")));
        assert!(intro.contains(r#"href="https://github.com/ekstremedia/turlink" rel="noreferrer""#));
        assert!(intro.contains(locale.t("sources.github")));

        let mut ids = BTreeSet::new();
        for part in html.split(r#"<article id=""#).skip(1) {
            let (id, content) = part.split_once('"').unwrap();
            let entry = content.split_once("</article>").unwrap().0;
            assert!(ids.insert(id.to_owned()), "duplicate #{id}");
            assert!(entry.contains(&format!(r##"href="#{id}""##)), "{id}");
            assert!(entry.contains(locale.t(&format!("sources.{id}.text"))), "{id}");
            assert!(entry.contains("class=\"reading\""), "{id}");
        }
        for id in [
            "openstreetmap",
            "openmaptiles",
            "mapterhorn",
            "satellite",
            "yr",
            "varsom",
            "laravel-rust",
            "rust",
            "gsap",
        ] {
            assert!(ids.contains(id), "missing #{id}");
        }
        assert_eq!(first.get_or_insert_with(|| ids.clone()), &ids);
    }
    app.get("/fr/kilder").await.assert_status(404);
}
