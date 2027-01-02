//! How the application is put together: migrations, auth, routes and
//! middleware. `main.rs` runs it; tests build it through `crate::testing`.

use laravel::foundation::{ApplicationBuilder, Host};
use laravel::time::ToSpan;
use laravel::{Application, inertia};
use laravel_yr::{YrConfig, YrServiceProvider};

use crate::config::developer::{Developer, is_deployed};
use crate::config::mail::Smtp;
use crate::config::public_api::PublicApi;
use crate::config::tech_stack::TechStack;
use crate::http::errors::{api_error_keys, page_in_its_language};
use crate::http::guards::Accounts;
use crate::http::middleware::browser::keep_signed_in;
use crate::http::middleware::{
    HandleInertiaRequests, account_speaks_json, hold_marks_entry, isolate_api_host, keep_public_files,
    unremembered_reset_page, wait_for_rebuild,
};
use crate::models::SignIn;
use crate::routes;
use crate::support::smtp::{CatcherTransport, SmtpTransport};
use crate::support::{mark, mark_browser};

laravel::db::migrations!(fn migrations = "database/migrations");

/// The application's configuration, shared by the server, the console
/// commands and the tests.
pub fn configure() -> ApplicationBuilder {
    Application::configure()
        .with_migrations(migrations())
        .with_schema(laravel::db::schema!("database/schema"))
        // MET Norway's forecasts (`GET /api/weather`). The provider also serves the icons at `/vendor/yr/`, and
        // stops the start when the package is on without a `YR_USER_AGENT` that says how to reach us.
        .with_providers(|providers| {
            providers.add(YrServiceProvider);
        })
        .with_config(|config, env| {
            // A copied development setting must not expose request details or sign-in cookies on a public site.
            if is_deployed(&config.app.env) {
                config.app.debug = false;
                config.session.secure = Some(true);
                config.session.http_only = true;
            }

            // Off until `YR_ENABLED` says otherwise, so that every existing `.env` keeps starting and nothing is
            // sent to MET before a person has read its terms.
            config.section_mut::<YrConfig>().enabled = env.get("YR_ENABLED").unwrap_or(false);
        })
        .with_ticks(|ticks, _| {
            // Only its last run matters, the one at shutdown: the interval is a year so that there is no other.
            ticks
                .every(8_760.hours(), mark::halt_on_shutdown)
                .name("mark-driver")
                .when(Host::is_server)
                .run_on_shutdown();
            ticks
                .every(500.milliseconds(), crate::jobs::relay)
                .name("social-updates")
                .when(|host| works_on(host, "updates"));
            ticks
                .every(1.seconds(), crate::support::friend_mail::deliver)
                .name("friend-mail")
                .when(|host| works_on(host, "default"));
            ticks
                .every(1.minutes(), crate::support::route_photo_storage::clean)
                .name("route-photo-cleanup")
                .immediately()
                .when(|host| works_on(host, "default"));
            // Sign-ins nobody has used for 400 days are refused at once; this takes their rows away. At the
            // start too, so that a worker restarted more often than hourly still gets to it.
            ticks
                .every(1.hours(), SignIn::prune_unused)
                .name("unused-sign-ins")
                .immediately()
                .when(|host| works_on(host, "default"));
            ticks
                .every(1.hours(), crate::support::retention::forget_old)
                .name("old-records")
                .immediately()
                .when(|host| works_on(host, "default"));
        })
        .with_auth(|auth, _| {
            auth.session::<Accounts>();
        })
        .with_routing(|routing, config| {
            // `/teknologi` exists only when a lock word is configured or the environment is local.
            let tech_stack_enabled = config.section::<TechStack>().is_configured()
                || matches!(
                    config.section::<Developer>().environment.as_str(),
                    "local" | "development"
                );
            let api_host = config.section::<PublicApi>().host();
            // `public_api` (domain-scoped to `api.turlink.no`) and `pages` first: stateless, cacheable.
            routing
                .routes(move |route| {
                    routes::public_api::routes(route, &api_host);
                    routes::pages::routes(route, tech_stack_enabled);
                })
                .web(routes::web::routes)
                .api(routes::api::routes)
                .health("/up");
        })
        .with_services(|app| {
            app.singleton(async |_| Ok(mark::MarkDriver::default()));
            app.singleton(async |_| Ok(mark_browser::MarkLinks::default()));
            // The framework has no SMTP transport; `config/mail.rs` defines the `smtp` mailer that this
            // driver sends for (`MAIL_MAILER=smtp`).
            app.mail().extend("smtp", async |_app, mailer| {
                SmtpTransport::new(mailer.settings::<Smtp>()?)
            });
            app.mail().extend("friend-demo", async |_, _| Ok(CatcherTransport));
        })
        .with_errors(|errors, _| {
            // A signup proof belongs only to the current attempt, including on validation errors.
            errors.dont_flash(["altcha"]);
            errors.respond(api_error_keys);
            errors.respond(page_in_its_language);
        })
        .with_middleware(|middleware, config| {
            // Apache on the same host terminates TLS and proxies to us.
            middleware.trust_proxies(["127.0.0.1", "::1"]);
            // `/account` is JSON whatever the client's `Accept` says (`middleware::account_speaks_json`).
            middleware.prepend(account_speaks_json);
            // Keep `api.turlink.no` strictly isolated from main-site routes and sessions (after proxy/CORS).
            middleware.append(isolate_api_host);
            // Production keeps serving its cached views until the new server starts.
            if matches!(config.app.env.as_str(), "local" | "development") {
                middleware.append(wait_for_rebuild);
            }
            // Global because no route matches a file in `public/`.
            middleware.append(keep_public_files);
            // Global so that it runs before the session starts (`middleware::unremembered_reset_page`).
            middleware.append(unremembered_reset_page);
            middleware.web(|web| {
                // Outside the session's middleware, which stores the session on the way out.
                web.prepend(hold_marks_entry);
                // A browser is signed in or out (`middleware::browser`) before anything reads who it is.
                web.append(keep_signed_in);
                web.append(inertia::middleware(HandleInertiaRequests::web()));
            });
        })
}

/// Whether `host` is a worker that takes jobs from `queue`.
fn works_on(host: &Host, queue: &str) -> bool {
    matches!(host, Host::Worker { queues, .. } if queues.iter().any(|name| name == queue))
}
