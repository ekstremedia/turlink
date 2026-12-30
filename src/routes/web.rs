//! Routes that run in the `web` middleware group: sessions, encrypted
//! cookies and CSRF protection. Stateless public pages live in `pages.rs`.

use laravel::auth::{Auth, Passwords};
use laravel::config::Section;
use laravel::http::middleware::{CacheHeaders, Throttle};
use laravel::inertia::Inertia;
use laravel::prelude::*;
use laravel::validation::ValidRequest;

use crate::config::tiles::Tiles;
use crate::http::handlers::api::me;
use crate::http::handlers::{
    confirmations, email_verifications, friend_invitations, friends, gravatars, local_sessions, passkey_confirmations,
    passkey_sessions, passkeys, password, password_links, password_resets, profile, registrations, route_author,
    sessions, sign_ins, statistics, trip_pages,
};
use crate::http::middleware::browser::ThisBrowser;
use crate::http::middleware::recent_sign_in::recently_signed_in;
use crate::http::middleware::{
    account_only, account_session, guests_only, keep_private, tell_deleted_accounts, while_registration_is_open,
    while_reset_by_email_is_offered,
};
use crate::models::User;
use crate::support::Locale;

/// The account pages, once per language like the public pages (`pages.rs` says why the
/// addresses are spelled out): `/opprett-konto`, `/logg-inn`, `/glemt-passord`, `/nytt-passord/{token}`,
/// `/profil` and `/profil/rediger` in Bokmål, and the same under `/nn`, `/en` and `/es`. A handler is
/// given the language of its route, so every redirect stays in it. Their forms post to the addresses the
/// pages had before (`/login`, `/profile`, ...), which stay; reading those redirects (`support::moved`).
pub fn routes(route: &mut Router) {
    for locale in Locale::ALL {
        let at = |page: &str| locale.path(page);

        // A live byline is public, but the friend action belongs to this visitor.
        route
            .get(
                &at(route_author::PATH),
                async move |id: Params<String>, query: Query<route_author::Listing>, request: Request| {
                    route_author::show(locale, id, query, request).await
                },
            )
            .middleware((keep_private, Throttle::per_minute(120).bucket("route-author")));

        route.middleware(guests_only(locale)).group(|route| {
            route.get(&at(registrations::PATH), async move || {
                registrations::create(locale).await
            });
            // Twenty accounts an hour from one address is a household; more is a script.
            route
                .post(
                    &at("/register"),
                    async move |auth: Auth<User>,
                                session: Session,
                                browser: ThisBrowser,
                                form: Valid<registrations::Register>| {
                        registrations::store(locale, auth, session, browser, form).await
                    },
                )
                .middleware((Throttle::per_hour(20).bucket("register"), while_registration_is_open));

            route.get(&at(sessions::PATH), async move |request: Request| {
                sessions::create(locale, request).await
            });
            for (path, panel) in [("/login/local", false), ("/login/local-panel", true)] {
                route
                    .post(
                        &at(path),
                        async move |auth: Auth<User>, session: Session, browser: ThisBrowser, request: Request| {
                            local_sessions::store(locale, panel, auth, session, browser, request).await
                        },
                    )
                    .middleware((keep_private, Throttle::per_minute(10).bucket("local-login")));
            }

            // Beside the handler's own count of wrong passwords per email address: a ceiling
            // on one address trying many email addresses.
            route
                .post(
                    &at("/login"),
                    async move |auth: Auth<User>,
                                session: Session,
                                browser: ThisBrowser,
                                form: ValidRequest<sessions::Login>| {
                        sessions::store(locale, auth, session, browser, form).await
                    },
                )
                .middleware(Throttle::per_minute(30).bucket("login"));

            // The two requests of logging in with a passkey: JSON, under the page's language like the form
            // above. A real login takes two requests a minute at most; these ceilings are per address. The
            // options request is also made by every visit to the login page (the autofill waits for it), and
            // the browser suite, which is one address, makes more than thirty of those in its first seconds.
            route
                .post(&at("/login/passkey/options"), async move |session: Session| {
                    passkey_sessions::options(session).await
                })
                .middleware(Throttle::per_minute(60).bucket("passkey-login-options"));
            route
                .post(
                    &at("/login/passkey"),
                    async move |auth: Auth<User>, session: Session, browser: ThisBrowser, request: Request| {
                        passkey_sessions::store(locale, auth, session, browser, request).await
                    },
                )
                .middleware(Throttle::per_minute(10).bucket("passkey-login"));
        });

        // A forgotten password. Outside `guests_only`: the emailed link must work in whatever browser opens it, and
        // the page of a dead link leads back to the form. Nowhere while production's mail only goes to the log.
        route.middleware(while_reset_by_email_is_offered).group(|route| {
            route.get(&at(password_resets::PATH), async move || {
                password_resets::create(locale).await
            });
            // Twenty an hour from one address, as for registering; the handler counts each email address too.
            route
                .post(
                    &at("/forgot-password"),
                    async move |passwords: Passwords<User>, form: Valid<password_resets::ForgotPassword>| {
                        password_resets::store(locale, passwords, form).await
                    },
                )
                .middleware(Throttle::per_hour(20).bucket("password-link"));
            // The same link, asked for where a signed-in person is asked for the password: to their own address,
            // counted by account.
            route
                .post(
                    &at("/profile/password-link"),
                    async move |passwords: Passwords<User>, user: Authenticated<User>| {
                        password_links::store(locale, passwords, user).await
                    },
                )
                .middleware((account_only(locale), Throttle::per_hour(20).bucket("password-link")));

            // The token and the email address are in the reset page's address: `keep_private` keeps the page out of
            // every cache and index, and the address out of the `Referer` of what it asks for. It stands outside the
            // throttle so that a `429` carries the headers too.
            route
                .get(
                    &at(&format!("{}/{{token}}", password_resets::RESET_PATH)),
                    async move |auth: Auth<User>,
                                passwords: Passwords<User>,
                                Params(token): Params<String>,
                                Query(link): Query<password_resets::ResetLink>| {
                        password_resets::edit(locale, auth, passwords, token, link).await
                    },
                )
                .middleware(keep_private);
            route
                .post(
                    &at("/reset-password"),
                    async move |auth: Auth<User>,
                                session: Session,
                                passwords: Passwords<User>,
                                inertia: Inertia,
                                browser: ThisBrowser,
                                request: Request| {
                        password_resets::update(locale, auth, session, passwords, inertia, browser, request).await
                    },
                )
                .middleware((keep_private, Throttle::per_minute(10).bucket("password-reset")));
        });

        // The profile pages carry the person's email and passkey list: `private, no-store` keeps them out of
        // every cache, the browser's back button after a logout included. `CacheHeaders` comes after the
        // guard and touches only a successful GET, so the redirect to the login page is left alone.
        route
            .middleware((account_only(locale), CacheHeaders::new().private().no_store()))
            .group(|route| {
                // After the usual page guard, check the map's optional account precondition before ending any sign-in.
                route
                    .post(
                        &at("/logout"),
                        async move |auth: Auth<User>, session: Session, browser: ThisBrowser, inertia: Inertia| {
                            sessions::destroy(locale, auth, session, browser, inertia).await
                        },
                    )
                    .middleware(account_session);

                route.get(
                    &at(profile::PATH),
                    async move |session: Session, user: Authenticated<User>| profile::show(locale, session, user).await,
                );
                route.get(&at(profile::EDIT_PATH), async move || profile::edit(locale));

                // Verification and recovery both require a working mail transport.
                route
                    .post(
                        &at("/profile/email-code"),
                        async move |session: Session, user: Authenticated<User>| {
                            email_verifications::store(locale, session, user).await
                        },
                    )
                    .middleware((
                        account_session,
                        while_reset_by_email_is_offered,
                        Throttle::per_hour(5).bucket("send-email-code"),
                    ));
                route
                    .post(
                        &at("/profile/email-verification"),
                        async move |session: Session,
                                    user: Authenticated<User>,
                                    form: Valid<email_verifications::Confirmation>| {
                            email_verifications::update(locale, session, user, form).await
                        },
                    )
                    .middleware((
                        account_session,
                        while_reset_by_email_is_offered,
                        Throttle::per_hour(20).bucket("confirm-email-code"),
                    ));

                // A stale profile tab must never opt the new account into a third-party lookup.
                route
                    .post(&at("/profile/gravatar"), async move |user: Authenticated<User>| {
                        gravatars::store(locale, user).await
                    })
                    .middleware((account_session, Throttle::per_hour(10).bucket("gravatar-import")));
                route
                    .delete(&at("/profile/gravatar"), async move |user: Authenticated<User>| {
                        gravatars::destroy(locale, user).await
                    })
                    .middleware((account_session, Throttle::per_minute(10).bucket("gravatar-remove")));

                route.get(&at(statistics::PATH), async move |user: Authenticated<User>| {
                    statistics::show(locale, user).await
                });

                // The friends page: the two lists it starts from. What it does goes to `/account/friends`
                // and `/account/blocks`, which are the same handlers as the app's.
                route.get(&at(friends::PATH), async move |user: Authenticated<User>| {
                    friends::show(locale, user).await
                });

                // The owner's page of one of their trips: the trip view, the share sheet and the GPX. A trip
                // of another account is a `404` whoever asks (`trip_pages` says why). The trip's id is in the address, so
                // `keep_private` keeps it out of the `Referer` of what the page asks for.
                route
                    .get(
                        &at(trip_pages::PATH),
                        async move |user: Authenticated<User>, Params(uuid): Params<String>, tiles: Section<Tiles>| {
                            trip_pages::show(locale, user, uuid, tiles).await
                        },
                    )
                    .middleware(keep_private);
                route.put(
                    &at("/profile"),
                    async move |user: Authenticated<User>, form: Valid<profile::UpdateProfile>| {
                        profile::update(locale, user, form).await
                    },
                );
                // The password is checked on each try; ten a minute is room for typing errors only.
                route
                    .delete(
                        &at("/profile"),
                        async move |auth: Auth<User>,
                                    inertia: Inertia,
                                    user: Authenticated<User>,
                                    form: Valid<profile::DeleteProfile>| {
                            profile::destroy(locale, auth, inertia, user, form).await
                        },
                    )
                    .middleware(Throttle::per_minute(10).bucket("profile-delete"));
                // Changing the password checks the current one too, and is limited like deleting.
                route
                    .put(
                        &at("/profile/password"),
                        async move |auth: Auth<User>,
                                    session: Session,
                                    browser: ThisBrowser,
                                    user: Authenticated<User>,
                                    form: Valid<password::ChangePassword>| {
                            password::update(locale, auth, session, browser, user, form).await
                        },
                    )
                    .middleware(Throttle::per_minute(10).bucket("password-change"));

                // The account's passkeys: adding one is a two-request ceremony in JSON, renaming and removing
                // are form visits that come back to the profile. `Throttle` counts a signed-in request by
                // account, not by address (the login routes above are a guest's, so by address). Only the first
                // request of adding asks for a recent sign-in: the second needs the state the first left.
                route
                    .post(
                        &at("/profile/passkeys/options"),
                        async move |session: Session, user: Authenticated<User>| passkeys::options(session, user).await,
                    )
                    .middleware((
                        Throttle::per_minute(20).bucket("passkey-add-options"),
                        recently_signed_in,
                    ));

                // Giving that sign-in again, with the password or one of the account's passkeys, in JSON for the
                // profile's dialog. Wrong passwords are also counted with the login's (`handlers::confirmations`).
                route
                    .post(
                        &at("/profile/confirm"),
                        async move |session: Session,
                                    user: Authenticated<User>,
                                    form: ValidRequest<confirmations::ConfirmPassword>| {
                            confirmations::store(session, user, form).await
                        },
                    )
                    .middleware(Throttle::per_minute(10).bucket("confirm"));
                route
                    .post(
                        &at("/profile/confirm/passkey/options"),
                        async move |session: Session, user: Authenticated<User>| {
                            passkey_confirmations::options(session, user).await
                        },
                    )
                    .middleware(Throttle::per_minute(20).bucket("confirm-passkey-options"));
                route
                    .post(
                        &at("/profile/confirm/passkey"),
                        async move |session: Session, user: Authenticated<User>, request: Request| {
                            passkey_confirmations::store(session, user, request).await
                        },
                    )
                    .middleware(Throttle::per_minute(10).bucket("confirm-passkey"));
                route
                    .post(
                        &at("/profile/passkeys"),
                        async move |session: Session, user: Authenticated<User>, request: Request| {
                            passkeys::store(locale, session, user, request).await
                        },
                    )
                    .middleware(Throttle::per_minute(10).bucket("passkey-add"));
                route.put(
                    &at("/profile/passkeys/{id}"),
                    async move |id: Params<u64>, user: Authenticated<User>, form: Valid<passkeys::Rename>| {
                        passkeys::update(locale, id, user, form).await
                    },
                );
                route.delete(
                    &at("/profile/passkeys/{id}"),
                    async move |id: Params<u64>, user: Authenticated<User>| passkeys::destroy(locale, id, user).await,
                );

                // "Logg ut" on the list of sign-ins, one row or every other place (`handlers::sign_ins`). Counted
                // by account.
                route
                    .delete(
                        &at("/profile/sign-ins"),
                        async move |session: Session, user: Authenticated<User>| {
                            sign_ins::destroy_others(locale, session, user).await
                        },
                    )
                    .middleware(Throttle::per_minute(10).bucket("sign-ins-end-others"));
                route
                    .delete(
                        &at("/profile/sign-ins/{id}"),
                        async move |id: Params<String>, user: Authenticated<User>| {
                            sign_ins::destroy(locale, id, user).await
                        },
                    )
                    .middleware(Throttle::per_minute(30).bucket("sign-ins-end"));
            });
    }

    // The account as JSON for the web map, under the site's session (`docs/app-api.md`, "Two mounts, one set of
    // handlers"): the shared handlers mounted again, plus web-only updates and the DEV invitation.
    // There is no language prefix. Only the invitation preview renders localized copy. A guest gets a 401.
    // `tell_deleted_accounts` comes first so that it sees the guard's 401; `Throttle` after the guard counts the
    // account and not the address; `CacheHeaders` keeps what a GET answers out of every cache (a handler sets it
    // itself on the rest).
    route
        .prefix("/account")
        .middleware((
            tell_deleted_accounts,
            account_session,
            Throttle::per_minute(120).bucket("account"),
            CacheHeaders::new().private().no_store(),
        ))
        .group(|route| {
            route.get("/me", me::show);
            route.patch("/me", me::update);

            route.get("/friend-invitation/{language}", friend_invitations::show);
            route
                .post("/friend-invitation/{language}", friend_invitations::store)
                .middleware(Throttle::per_hour(10).bucket("account-friend-invitation"));

            super::channels::routes(route);
            super::community::routes(route, "account");
            super::favourites::routes(route, "account");
            super::live::routes(route, "account");
            super::trips::routes(route, "account");
        });

    super::admin::routes(route);
    super::mark::routes(route);
}
