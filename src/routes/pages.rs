//! Public pages that look the same to every visitor.
//!
//! These routes run outside the `web` middleware group: no session, no
//! cookies and no CSRF token. That keeps them fast (no session read or write
//! per request) and lets browsers cache them, which the `web` group's cookies
//! would forbid. A page that needs a signed-in user or a form belongs in
//! `web.rs` instead.

use laravel::config::Section;
use laravel::http::Redirect;
use laravel::http::middleware::{CacheHeaders, Throttle};
use laravel::inertia;
use laravel::prelude::*;
use laravel_yr::YrConfig;

use crate::config::radar::Radar;
use crate::config::tech_stack::TechStack;
use crate::config::tiles::Tiles;
use crate::config::warnings::Warnings;
use crate::http::handlers::map_texts::Texts;
use crate::http::handlers::{
    about, accessibility, changelog, examples, gpx, gravatars, landing, legal, map, map_texts, route_pages,
    shared_page, sitemap, sources, tech_stack, tiles, updates, well_known, worker,
};
use crate::http::middleware::{HandleInertiaRequests, MemoryThrottle, keep_private, keep_tiles};
use crate::support::Locale;
use crate::support::moved::MOVED;
use crate::support::public_pages::PublicPage;

/// Registers each page once per language: `/` and `/kart` in Bokmål, `/nn`, `/en`, `/es` and
/// `/nn/kart`, `/en/kart`, `/es/kart` in the others. The routes are spelled out (not a
/// `/{locale}` parameter) because a parameter would also match `/favicon.ico`, `/robots.txt`
/// and every other file in `public/`, which Laravel serves only after routing; this way
/// `/nb`, `/fr` and the rest are plain unknown addresses and answer 404.
pub fn routes(route: &mut Router, tech_stack_enabled: bool) {
    // Shared across all four locales of this application instance so rotating language prefixes
    // cannot multiply the 10-tries-per-minute budget.
    let tech_stack_limit = MemoryThrottle::per_minute(10);
    // Only on a developer's own site: the WebSocket to the local broker, which tells a page to read again. It is a
    // `404` everywhere else (`config::updates::broker`).
    route.get("/updates", updates::show);
    route.get("/avatars/{uuid}", gravatars::show).middleware(keep_private);
    route
        .get("/w/{preview}/map.png", shared_page::picture)
        .middleware((keep_private, Throttle::per_minute(60).bucket("live-picture")));
    route.get("/ruter/{code}/kart.png", route_pages::picture).middleware((
        CacheHeaders::new().public().no_cache().etag(),
        Throttle::per_minute(60).bucket("route-picture"),
    ));
    for locale in Locale::ALL {
        // Even a cached copy must pass the current publication and ban checks.
        route
            .get(&locale.path(PublicPage::Routes.path()), async move |query| {
                route_pages::index(locale, query).await
            })
            .middleware(CacheHeaders::new().public().no_cache().etag());
        route
            .get(&locale.path(PublicPage::ROUTE), async move |params| {
                route_pages::show(locale, params).await
            })
            .middleware(CacheHeaders::new().public().no_cache().etag());

        // The landing page. Five minutes in the browser keeps repeat visits free; the
        // ETag turns a revalidation into an empty 304.
        route
            .get(&locale.path("/"), async move || landing::show(locale))
            .middleware(CacheHeaders::new().public().max_age(5.minutes()).etag());

        // Where pages used to be: for reading only, with the query kept, and no session (`support::moved`).
        for row in MOVED {
            // Without the hidden page, its old address would give away that there is one.
            if row.to == tech_stack::PATH && !tech_stack_enabled {
                continue;
            }
            let redirect = route.get(&locale.path(row.from), async move |request: Request| {
                let uri = request.uri();
                Redirect::to(row.destination(locale, uri.path(), uri.query())).status(301)
            });
            if row.private {
                redirect.middleware(keep_private);
            }
        }

        // The common questions with their answers: a plain page like the front page, and kept as long.
        route
            .get(&locale.path(PublicPage::About.path()), async move || {
                about::show(locale)
            })
            .middleware(CacheHeaders::new().public().max_age(5.minutes()).etag());

        // Revalidate the guide so links and licence changes reach returning readers.
        route
            .get(&locale.path(PublicPage::Sources.path()), async move || {
                sources::show(locale)
            })
            .middleware(CacheHeaders::new().public().no_cache().etag());

        // What is new, on the page as soon as a release has published it.
        route
            .get(&locale.path(PublicPage::Changelog.path()), async move || {
                changelog::show(locale).await
            })
            .middleware(CacheHeaders::new().public().no_cache().etag());

        // A new agreement must be visible on the next visit, including from an open registration form.
        for page in [PublicPage::Privacy, PublicPage::Terms] {
            route
                .get(&locale.path(page.path()), async move || legal::show(page, locale))
                .middleware(CacheHeaders::new().public().no_cache().etag());
        }

        // Revalidated, so that a fault that is mended, or a new one, is told at the next visit.
        route
            .get(&locale.path(PublicPage::Accessibility.path()), async move || {
                accessibility::show(locale)
            })
            .middleware(CacheHeaders::new().public().no_cache().etag());

        // The GPX tool: an Inertia page, but the same for every visitor and with no
        // server state (the file never leaves the browser). Inertia normally runs only
        // in the `web` group, so the middleware is attached here by hand; it reads the
        // session only if one exists, so no cookie is set and the page stays cacheable.
        // `no-cache` makes the browser revalidate on every visit (one empty 304 while
        // nothing changed): the document names content-hashed assets, and a build
        // deletes the old ones. The live site keeps them a week for the pages that
        // are open (`bin/keep-assets.sh`), but a document kept by a browser or a
        // proxy could point at files that no longer exist.
        // Its first address answers with the page too, and not with a redirect, which would take a copy installed there
        // out of its scope (`docs/seo.md`). The canonical link is the new one.
        for path in [PublicPage::Gpx.path(), gpx::FIRST_PATH] {
            route
                .get(&locale.path(path), async move |tiles: Section<Tiles>| {
                    gpx::show(locale, tiles)
                })
                .middleware((
                    inertia::middleware(HandleInertiaRequests::public_page()),
                    CacheHeaders::new().public().no_cache().etag(),
                ));
        }

        // The map and recording page: the same document for everyone, like the GPX tool above, so it has no session and
        // sets no cookie. Whose map it is, is found out in the browser from the device's own hint, and a guest asks the
        // account nothing. `no-cache` and an ETag for the reason the tool has them: the document names hashed assets.
        route
            .get(
                &locale.path(PublicPage::Map.path()),
                async move |tiles: Section<Tiles>,
                            yr: Section<YrConfig>,
                            warnings: Section<Warnings>,
                            radar: Section<Radar>| { map::show(locale, tiles, yr, warnings, radar) },
            )
            .middleware((
                inertia::middleware(HandleInertiaRequests::public_page()),
                CacheHeaders::new().public().no_cache().etag(),
            ));

        // The texts that the browser fetches only when it needs them, so that the pages above do not carry them for
        // everyone. They hold nothing of an account, so they need no session, and they are revalidated like the pages.
        let mut texts = |path: &str, handler: fn(Locale) -> Texts| {
            route
                .get(&locale.path(path), async move || handler(locale))
                .middleware(CacheHeaders::new().public().no_cache().etag());
        };
        // When the share sheet is first opened, which a guest never does.
        texts("/map/share-texts", map_texts::share_sheet);
        // With the code of the finder's route views, most often before the finder is first opened.
        texts("/map/route-texts", map_texts::routes);
        // When the account's routes, or the form that suggests one to everybody, are first opened.
        texts("/community-texts", map_texts::community);
        // When a trip is first cut.
        texts("/map/trim-texts", map_texts::trim);
        // When the owner chooses to correct a saved walk.
        texts("/map/walk-edit-texts", map_texts::walk_edit);
        // With the weather chip, only where the weather is switched on, and with the forecast panel that the chip opens.
        texts("/map/weather-texts", map_texts::weather);
        texts("/map/weather-box-texts", map_texts::weather_box);
        // With the code of each layer, the first time the layer is on or another part of the map needs it.
        texts("/map/warning-texts", map_texts::warnings);
        texts("/map/radar-texts", map_texts::radar);
        // When a signed-in person opens the Friends panel.
        texts("/map/friends-texts", map_texts::friends);

        // An opted-in picture has an independent ID. The viewer code remains in the fragment.
        route
            .get(
                &locale.path("/w/{preview}"),
                async move |Params(id): Params<String>, tiles: Section<Tiles>| {
                    shared_page::live(locale, tiles, Some(id)).await
                },
            )
            .middleware((
                keep_private,
                Throttle::per_minute(60).bucket("live-page"),
                inertia::middleware(HandleInertiaRequests::public_page()),
            ));

        // New links use /w. Serve earlier /live links directly too, with the same privacy and rate limit.
        for path in ["/w", "/live"] {
            route
                .get(&locale.path(path), async move |tiles: Section<Tiles>| {
                    shared_page::live(locale, tiles, None).await
                })
                .middleware((
                    keep_private,
                    Throttle::per_minute(60).bucket("live-page"),
                    inertia::middleware(HandleInertiaRequests::public_page()),
                ));
        }

        // The page of a share code: the same for nobody (what it shows is whatever the code reads right now), so
        // it is never cached and never indexed, and it needs no session, which is what keeps a withdrawn share
        // dead at once and sets no cookie. Counted per address like the JSON a code reads (`shared-page`); the
        // headers are set outside the throttle so that its refusal is never kept or indexed either.
        route
            .get(
                &locale.path("/t/{code}"),
                async move |Params(code): Params<String>, tiles: Section<Tiles>| {
                    shared_page::show(locale, code, tiles).await
                },
            )
            .middleware((
                keep_private,
                Throttle::per_minute(60).bucket("shared-page"),
                // A valid code is an Inertia page, which needs this middleware and not the `web` group (see the tool).
                inertia::middleware(HandleInertiaRequests::public_page()),
            ));

        // The tool's web app manifest, one per language (its name, description and start address differ). Revalidated
        // like the page that links to it, so a change of text reaches an installed app's next update check.
        route
            .get(&locale.path("/gpx.webmanifest"), async move || gpx::manifest(locale))
            .middleware(CacheHeaders::new().public().no_cache().etag());

        // The hidden `/teknologi` page: registered only when `TECH_STACK_PASSWORD` is configured or
        // the environment is local, so production without a word answers the site's
        // ordinary 404. `cache_locked` applies `public, max-age=300` + `ETag`/`304` only to locked
        // `GET` responses (never dev-site open responses); `keep_private` covers every `POST`.
        if tech_stack_enabled {
            route
                .get(&locale.path(tech_stack::PATH), async move |request: Request| {
                    tech_stack::show(locale, request).await
                })
                .middleware(tech_stack::cache_locked);

            let limit = tech_stack_limit.clone();
            route
                .post(
                    &locale.path(tech_stack::PATH),
                    async move |config: Section<TechStack>, request: Request| {
                        tech_stack::unlock(locale, config, limit.clone(), request).await
                    },
                )
                .middleware(keep_private);
        }
    }

    // Only the sitemap includes individual routes, so recheck it on every visit.
    route
        .get("/sitemap.xml", sitemap::show)
        .middleware(CacheHeaders::new().public().no_cache().etag());
    route
        .get("/llms.txt", sitemap::llms)
        .middleware(CacheHeaders::new().public().max_age(1.hour()).etag());

    // The private reporting channel is discoverable without an account or tracking cookie.
    route
        .get("/.well-known/security.txt", well_known::security)
        .middleware(CacheHeaders::new().public().max_age(1.hour()).etag());

    // What lets a mobile app use this site's passkeys (`docs/passkeys.md`): from configuration, 404 until set.
    // Cached an hour, and the ETag turns a revalidation into an empty 304.
    route
        .get("/.well-known/assetlinks.json", well_known::asset_links)
        .middleware(CacheHeaders::new().public().max_age(1.hour()).etag());
    route
        .get(
            "/.well-known/apple-app-site-association",
            well_known::app_site_association,
        )
        .middleware(CacheHeaders::new().public().max_age(1.hour()).etag());

    // The tool's service worker, built into `public/build/`. At the root so that it may control the tool at both of its
    // addresses; `no-cache` because the browser finds a new version of the tool by fetching this address again. No cookie,
    // no session.
    route
        .get("/gpx-sw.js", worker::show)
        .middleware(CacheHeaders::new().public().no_cache());

    // The example trip: one file for every language, revalidated like the page that fetches it
    // (a deploy may replace it). A route because it sends the type of a GPX file; the policy is the one
    // `keep_public_files` would give it.
    route
        .get("/examples/trollstien.gpx", examples::show)
        .middleware(CacheHeaders::new().public().no_cache());

    // The map's own tile files, the same for every visitor. `File` answers the byte ranges a PMTiles
    // reader sends; the middleware sets the cache policy (a year for a versioned name) by status.
    route.get("/tiles/{name}", tiles::show).middleware(keep_tiles);

    // Every address no route and no file answers. Here and not in the `web` group, whose session would be read
    // and written for each probe of `/wp-login.php`, and would turn the 404 into a 500 without a database.
    route
        .fallback(async || laravel::abort(404))
        .middleware(inertia::middleware(HandleInertiaRequests::unknown_address()));
}
