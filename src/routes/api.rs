//! Stateless JSON API for the mobile apps, served under `/api` (`docs/app-api.md` is the contract).
//!
//! These routes run in the `api` middleware group: no session, no cookie, no CSRF token (the app is no
//! browser, and a token in a header cannot be sent by another site's page). Public reads, shared links and
//! sign-in have their own limits. The account group requires a bearer token and counts requests per account.

use laravel::auth::Authenticate;
use laravel::http::middleware::{CacheHeaders, LimitBody, LimitUploads, Throttle};
use laravel::prelude::*;

use crate::http::guards::ApiTokens;
use crate::http::handlers::api::{
    live_walks, me, passkey_sessions, passkeys, radar, radar_pictures, registration_challenges, registration_usernames,
    registrations, route_geometry, route_lines, route_maps, route_previews, route_searches, route_tiles, sessions,
    shared, shared_gpx, shared_status, sign_ins, tokens, warning_shapes, warning_texts, warnings, weather,
    weather_rain,
};
use crate::http::handlers::changelog;
use crate::http::middleware::{
    MemoryThrottle, count_dead_codes, drop_the_count, json_body_only, keep_private, tell_deleted_accounts,
    while_registration_is_open,
};
use crate::support::Locale;

/// Register public endpoints and the authenticated account routes under `/api`.
pub fn routes(route: &mut Router) {
    super::community_public::routes(route);
    route.get("/public-walk", live_walks::watch).middleware((
        keep_private,
        Throttle::per_minute(300).bucket("public-walk"),
        count_dead_codes,
    ));
    route.post("/public-walk/unlock", live_walks::unlock).middleware((
        keep_private,
        Throttle::per_minute(10).bucket("live-unlock"),
        count_dead_codes,
        json_body_only,
    ));
    // What is new is the same for everyone, so the languages are spelled out as they are for the page (`routes::pages`).
    for locale in Locale::ALL {
        route
            .get(&format!("/changelog/{}", locale.code()), async move || {
                changelog::index(locale).await
            })
            .middleware(CacheHeaders::new().public().no_cache().etag());
    }
    route.get("/auth/terms", registrations::terms);
    route
        .get("/auth/altcha", registration_challenges::show)
        .middleware(Throttle::per_minute(10).bucket("registration-challenge"));
    // Asking whether a candidate is free costs a registration attempt and a separate single-use proof.
    route.post("/auth/username", registration_usernames::store).middleware((
        keep_private,
        Throttle::per_hour(20).bucket("register"),
        LimitBody::bytes(8192),
        LimitUploads::bytes(8192),
        json_body_only,
        while_registration_is_open,
    ));
    // The ways of getting a token. A real login takes two requests at most; the ceilings are per
    // address (the guard has no account yet), and the password login also counts wrong passwords per email.
    // Registering is counted with the site's own form, in the one bucket `register` (`routes::web`): tries on
    // the form and in the app add up.
    route
        .post("/auth/register", registrations::store)
        .middleware((Throttle::per_hour(20).bucket("register"), while_registration_is_open));
    route
        .post("/auth/login", sessions::store)
        .middleware(Throttle::per_minute(30).bucket("api-login"));
    route
        .post("/auth/passkey/options", passkey_sessions::options)
        .middleware(Throttle::per_minute(60).bucket("api-passkey-login-options"));
    route
        .post("/auth/passkey", passkey_sessions::store)
        .middleware(Throttle::per_minute(10).bucket("api-passkey-login"));

    // The weather where the map looks: public, the same for everyone, and cacheable until MET's copy expires (the
    // handler says how long; `CacheHeaders` adds the ETag and answers the `304`). Counted per address, because a
    // cell nobody has asked for yet becomes a request to MET. `drop_the_count` is outside the throttle: what a
    // shared cache keeps says nothing about how often one address has asked.
    route.get("/weather", weather::show).middleware((
        drop_the_count,
        Throttle::per_minute(60).bucket("weather"),
        CacheHeaders::new().etag(),
    ));
    // The rain of the next two hours at the same cell, on a route of its own because it is current for minutes
    // and the forecast for half an hour. Its count is its own too: asking for one takes nothing from the other.
    route.get("/weather/rain", weather_rain::show).middleware((
        drop_the_count,
        Throttle::per_minute(60).bucket("weather-rain"),
        CacheHeaders::new().etag(),
    ));

    // The danger warnings: the whole country in every answer, the same for everyone, and no request names a place
    // (the handlers say how long a cache may keep each). One count per address for the three, outside which
    // `drop_the_count` stands as for the weather.
    let warnings_guards = || {
        (
            drop_the_count,
            Throttle::per_minute(60).bucket("warnings"),
            CacheHeaders::new().etag(),
        )
    };
    route.get("/warnings", warnings::show).middleware(warnings_guards());
    route
        .get("/warnings/shapes/{hash}", warning_shapes::show)
        .middleware(warnings_guards());
    route
        .get("/warnings/texts/{source}/{lang}", warning_texts::show)
        .middleware(warnings_guards());

    // The last hour's rain on the map: the whole of mainland Norway in every picture, the same for everyone, and no request
    // names a place. A client asks for the list every two seconds while the hour is being fetched. The pictures come 13 at a
    // time and never change, so they are counted in memory, as the route tiles are.
    route.get("/radar", radar::show).middleware((
        drop_the_count,
        Throttle::per_minute(60).bucket("radar"),
        CacheHeaders::new().etag(),
    ));
    route
        .get("/radar/{picture}", radar_pictures::show)
        .middleware(MemoryThrottle::per_minute(300));

    // A trip read by its code: no token, no cookie, and the answer is `private, no-store` because a withdrawn
    // share must die at once. Counted per address (there is no account), the file apart from the page's data.
    route.get("/shared/{code}", shared::show).middleware((
        keep_private,
        Throttle::per_minute(60).bucket("shared-read"),
        count_dead_codes,
    ));
    // Open pages check the status once a minute without spending a read. A failed lookup counts across
    // the read, the status, the file and the live link. Keep the limits' 429 responses private too.
    route.get("/shared/{code}/status", shared_status::show).middleware((
        keep_private,
        Throttle::per_minute(300).bucket("shared-status"),
        count_dead_codes,
    ));
    route.get("/shared/{code}/gpx", shared_gpx::show).middleware((
        keep_private,
        Throttle::per_minute(60).bucket("shared-gpx"),
        count_dead_codes,
    ));

    // The route catalogue is the same for everyone: no token is read, so a guest and an account get the same.
    // A search is a `POST` to keep the area and the text out of addresses, and the body is small (both limits,
    // or a multipart one would be let in as an upload). Counted per address.
    route.post("/routes/search", route_searches::store).middleware((
        Throttle::per_minute(180).bucket("api-route-search"),
        LimitBody::bytes(route_searches::MAX_BODY_BYTES),
        LimitUploads::bytes(route_searches::MAX_BODY_BYTES),
        json_body_only,
    ));
    // Where the tiles of every route's path are. Not kept: it is how a client learns of a new publication.
    route.get("/routes/map", route_maps::show).middleware((
        Throttle::per_minute(120).bucket("api-route-map"),
        CacheHeaders::new().private().no_store(),
    ));
    // A tile never changes at its address. A large screen shows some twenty-four of them, and panning and zooming
    // ask for new screenfuls faster than one a second. Counted in memory, so that none waits for the cache store.
    route
        .get("/routes/map/{version}/{z}/{x}/{y}", route_tiles::show)
        .middleware(MemoryThrottle::per_minute(3_000));
    // Not kept by any cache either: a review can be suspended or expire at any moment.
    route.get("/routes/{id}", route_previews::show).middleware((
        Throttle::per_minute(120).bucket("api-route-preview"),
        CacheHeaders::new().private().no_store(),
    ));
    // The whole marked line of a chosen one. It sets its own header where a browser may keep it.
    route.get("/routes/{id}/line", route_lines::show).middleware((
        Throttle::per_minute(60).bucket("api-route-line"),
        CacheHeaders::new().private().no_store(),
    ));
    route.get("/routes/{id}/geometry", route_geometry::show).middleware((
        Throttle::per_minute(30).bucket("api-route-geometry"),
        CacheHeaders::new().private().no_store(),
    ));

    // `tell_deleted_accounts` wraps the guard, to tell a token of a deleted account from one a logout revoked.
    // `Throttle` comes after the guard so that it counts the account and not the address. `CacheHeaders` is
    // last: what these answer (the email, the passkey list) is `private, no-store`, and a 401 or 429 never
    // reaches it, as it touches only a successful GET: a handler that answers anything else with a body sets
    // the header itself (`handlers::api::private_json`).
    route
        .middleware((
            tell_deleted_accounts,
            Authenticate::via::<ApiTokens>(),
            Throttle::per_minute(120).bucket("api"),
            CacheHeaders::new().private().no_store(),
        ))
        .group(|route| {
            // `me` is also mounted under `/account` for the web (`routes::web`); deleting is the app's only.
            route.get("/me", me::show);
            route.patch("/me", me::update);
            // Counted with the site's own delete, in the one bucket `profile-delete`.
            route
                .delete("/me", me::destroy)
                .middleware(Throttle::per_minute(10).bucket("profile-delete"));
            route.delete("/auth/token", tokens::destroy);

            // Where the account is signed in. Neither delete asks for the password: they only take access away.
            route.get("/sign-ins", sign_ins::index);
            route
                .delete("/sign-ins", sign_ins::destroy_others)
                .middleware(Throttle::per_minute(10).bucket("api-sign-ins-end-others"));
            route
                .delete("/sign-ins/{id}", sign_ins::destroy)
                .middleware(Throttle::per_minute(30).bucket("api-sign-ins-end"));

            route.get("/passkeys", passkeys::index);
            route.patch("/passkeys/{id}", passkeys::update);
            route
                .post("/passkeys/options", passkeys::options)
                .middleware(Throttle::per_minute(20).bucket("api-passkey-add-options"));
            route
                .post("/passkeys", passkeys::store)
                .middleware(Throttle::per_minute(10).bucket("api-passkey-add"));
            route.delete("/passkeys/{id}", passkeys::destroy);

            super::community::routes(route, "api");
            super::favourites::routes(route, "api");
            super::live::routes(route, "api");
            super::trips::routes(route, "api");
        });
}
