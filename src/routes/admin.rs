//! The administrators' area: `/admin`, and the same under `/nn`, `/en` and `/es`. It is part of the
//! `web` group (`web::routes` calls [`routes`]): sessions, CSRF protection and Inertia.
//!
//! Add new panel routes in `modules` so they inherit the group's guards. `tests/admin.rs` walks every admin
//! route as every kind of visitor and fails when a route is missing from its table.

use crate::config::tiles::Tiles;
use laravel::config::Section;
use laravel::http::HeaderMap;
use laravel::http::middleware::Timeout;
use laravel::inertia::Inertia;
use laravel::prelude::*;
use laravel::time::ToSpan;
use laravel::validation::ValidRequest;

use crate::http::handlers::admin::passkey_confirmations::Purpose;
use crate::http::handlers::admin::{
    actions, confirmations, dashboard, mark, mark_accounts, mark_browsers, mark_drivers, mark_friends, mark_locks,
    mark_setups, mark_sharing, mark_walks, passkey_confirmations, reviews, settings, user_bans, user_passwords,
    user_selections, user_sessions, users,
};
use crate::http::handlers::confirmations::ConfirmPassword;
use crate::http::middleware::admin::{admins_only, confirmed_only, developer_site_only};
use crate::models::User;
use crate::support::Locale;
use crate::support::mark::MarkDriver;
use crate::support::mark_browser::MarkLinks;

/// The seconds a press on Mark's panel may take. Setting him up takes three minutes at most, and a press waits
/// for the one before it; an ordinary request is cut off after 30 seconds, while the press would go on unheard.
/// `tests/mark_panel.test.mjs` pins the order.
const PRESS_LIMIT: i64 = 600;

/// The panel in every language.
pub fn routes(route: &mut Router) {
    for locale in Locale::ALL {
        route
            .prefix(&locale.path("/admin"))
            .middleware(admins_only(locale))
            .group(|route| {
                door(route, locale);
                behind_the_door(route, locale, |route| modules(route, locale));
                // Before the door, so that it is not there elsewhere, confirmed or not.
                let mark_only = (developer_site_only, Timeout::after(PRESS_LIMIT.seconds()));
                route.middleware(mark_only).group(|route| {
                    behind_the_door(route, locale, |route| mark_module(route, locale));
                });
            });
    }
}

/// A page's address as the routes of the group write theirs: without `/admin`. What a form posts to is written out below:
/// those addresses are no pages and are not Norwegian.
fn below(page: &str) -> &str {
    page.strip_prefix("/admin").unwrap_or(page)
}

/// Every module of the panel, with paths relative to `/admin`. Outside local development the
/// administrator must have confirmed within the last two hours.
fn modules(route: &mut Router, locale: Locale) {
    route.get("/", async move || dashboard::show(locale).await);
    route.get(
        below(users::PATH),
        async move |query: Query<users::Listing>, request: Request| users::index(locale, query, request).await,
    );
    // `ny` is a fixed segment, so it wins over the `{user}` of the account's page below, whatever the order.
    route.get(below(users::CREATE_PATH), async move || users::create(locale).await);
    route.post("/users", async move |admin: Authenticated<User>, request: Request| {
        users::store(admin, request).await
    });
    route.delete(
        "/users",
        async move |headers: HeaderMap,
                    inertia: Inertia,
                    admin: Authenticated<User>,
                    form: Valid<user_selections::DeleteSelection>| {
            user_selections::destroy(locale, headers, inertia, admin, form).await
        },
    );
    route.get(
        &format!("{}/{{user}}", below(users::PATH)),
        async move |admin: Authenticated<User>, id: Params<i64>| users::show(locale, admin, id).await,
    );
    route.patch(
        "/users/{user}",
        async move |admin: Authenticated<User>, id: Params<i64>, form: Valid<users::UpdateAccount>| {
            users::update(admin, id, form).await
        },
    );
    route.delete(
        "/users/{user}",
        async move |headers: HeaderMap,
                    inertia: Inertia,
                    admin: Authenticated<User>,
                    id: Params<i64>,
                    form: Valid<users::DeleteAccount>| {
            users::destroy(locale, headers, inertia, admin, id, form).await
        },
    );
    route.post(
        "/users/{user}/ban",
        async move |headers: HeaderMap, admin: Authenticated<User>, id: Params<i64>, form: Valid<user_bans::Ban>| {
            user_bans::store(locale, headers, admin, id, form).await
        },
    );
    route.delete(
        "/users/{user}/ban",
        async move |headers: HeaderMap, admin: Authenticated<User>, id: Params<i64>| {
            user_bans::destroy(locale, headers, admin, id).await
        },
    );
    route.post(
        "/users/{user}/password",
        async move |admin: Authenticated<User>, id: Params<i64>| user_passwords::store(admin, id).await,
    );
    route.delete(
        "/users/{user}/sessions",
        async move |headers: HeaderMap, admin: Authenticated<User>, id: Params<i64>| {
            user_sessions::destroy(locale, headers, admin, id).await
        },
    );
    route.get(
        below(actions::PATH),
        async move |query: Query<actions::Listing>, tiles: Section<Tiles>| actions::index(locale, query, tiles).await,
    );
    route.patch("/settings", settings::update);
    route.patch("/settings/routes", settings::routes);
    route.get(
        below(reviews::PATH),
        async move |admin: Authenticated<User>,
                    query: Query<reviews::Listing>,
                    tiles: Section<Tiles>,
                    request: Request| { reviews::index(locale, admin, query, request, tiles).await },
    );
    route.post("/reviews/details", reviews::details);
    route.post("/reviews/routes", reviews::decide);
    route.post("/reviews/reports", reviews::moderate);
    route.get("/reviews/routes", reviews::routes);
    route.get("/reviews/routes/{route}", reviews::route);
    route.get("/reviews/routes/{route}/photos", reviews::route_photos);
    route.get(
        "/reviews/report-photos/{photo}/{size}",
        crate::http::handlers::api::report_photos::review,
    );
    route.get("/reviews/photos/{photo}", reviews::photo);
    route.post("/reviews/photos", reviews::moderate_photo);
}

/// Simulated Mark's panel, which only a developer's own site has (`support::dev_site`).
fn mark_module(route: &mut Router, locale: Locale) {
    route.get("/mark", async move |driver: Inject<MarkDriver>| {
        mark::show(locale, driver).await
    });
    route.post(
        "/mark/setup",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>| {
            mark_setups::store(locale, admin, driver).await
        },
    );
    route.post(
        "/mark/driver",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>, form: Valid<mark_drivers::Start>| {
            mark_drivers::store(locale, admin, driver, form).await
        },
    );
    route.delete(
        "/mark/driver",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>| {
            mark_drivers::destroy(locale, admin, driver).await
        },
    );
    route.delete(
        "/mark/walk",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>| {
            mark_walks::destroy(locale, admin, driver).await
        },
    );
    route.delete(
        "/mark/sharing",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>| {
            mark_sharing::destroy(locale, admin, driver).await
        },
    );
    route.delete(
        "/mark/locks",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>| {
            mark_locks::destroy(locale, admin, driver).await
        },
    );
    route.get("/mark/accounts", async move |search: Query<mark_accounts::Search>| {
        mark_accounts::index(search).await
    });
    route.post(
        "/mark/friends",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>, form: Valid<mark_friends::Send>| {
            mark_friends::store(locale, admin, driver, form).await
        },
    );
    route.put(
        "/mark/friends/{friendship}",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>, id: Params<i64>| {
            mark_friends::update(locale, admin, driver, id).await
        },
    );
    route.delete(
        "/mark/friends/{friendship}",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>, id: Params<i64>| {
            mark_friends::destroy(locale, admin, driver, id).await
        },
    );
    route.post(
        "/mark/browser",
        async move |admin: Authenticated<User>,
                    driver: Inject<MarkDriver>,
                    links: Inject<MarkLinks>,
                    request: Request| { mark_browsers::store(locale, admin, driver, links, request).await },
    );
    route.delete(
        "/mark/browser",
        async move |admin: Authenticated<User>, driver: Inject<MarkDriver>, links: Inject<MarkLinks>| {
            mark_browsers::destroy(locale, admin, driver, links).await
        },
    );
}

/// The routes that also need a live confirmation. Public so that `tests/admin.rs` can put a probe
/// behind the same door.
pub fn behind_the_door(route: &mut Router, locale: Locale, routes: impl FnOnce(&mut Router)) {
    route.middleware(confirmed_only(locale)).group(routes);
}

/// The door checks its own proofs. Approving an existing passkey requires the admin password on both requests.
fn door(route: &mut Router, locale: Locale) {
    route.get(below(confirmations::PATH), async move |user: Authenticated<User>| {
        confirmations::create(locale, user).await
    });
    route.post(
        "/confirm",
        async move |session: Session, user: Authenticated<User>, form: ValidRequest<ConfirmPassword>| {
            confirmations::store(locale, session, user, form).await
        },
    );
    for (path, purpose) in [
        ("/confirm/passkey", Purpose::Open),
        ("/confirm/approve", Purpose::Approve),
    ] {
        route.post(
            &format!("{path}/options"),
            async move |session: Session, user: Authenticated<User>| {
                passkey_confirmations::options(purpose, session, user).await
            },
        );
        route.post(
            path,
            async move |session: Session, user: Authenticated<User>, request: Request| {
                passkey_confirmations::store(purpose, locale, session, user, request).await
            },
        );
    }
}
