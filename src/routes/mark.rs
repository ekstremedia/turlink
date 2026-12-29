//! Where simulated Mark's browser uses the link his panel made (`handlers::admin::mark_entries`), DEV only. It
//! has no session of an administrator, so it is not a route of the panel: it is outside the panel's guards and
//! takes no CSRF token, the link's one-use secret being all it trusts. It is there on a developer's own site
//! alone. Part of the `web` group (`web::routes` calls [`routes`]), for the session it makes.

use laravel::auth::Auth;
use laravel::http::middleware::PreventRequestForgery;
use laravel::prelude::*;
use laravel::validation::ValidRequest;

use crate::http::handlers::admin::mark_entries;
use crate::http::middleware::admin::developer_site_only;
use crate::http::middleware::browser::ThisBrowser;
use crate::http::middleware::keep_private;
use crate::models::User;
use crate::support::Locale;
use crate::support::mark_browser::MarkLinks;

/// The entry in every language.
pub fn routes(route: &mut Router) {
    for locale in Locale::ALL {
        // `keep_private` is outside, so that a refusal is not kept either.
        route.middleware((keep_private, developer_site_only)).group(|route| {
            route
                .post(
                    &locale.path("/mark-browser"),
                    async move |auth: Auth<User>,
                                session: Session,
                                browser: ThisBrowser,
                                links: Inject<MarkLinks>,
                                entry: ValidRequest<mark_entries::Entry>| {
                        mark_entries::store(locale, auth, session, browser, links, entry).await
                    },
                )
                .without_middleware::<PreventRequestForgery>();
        });
    }
}
