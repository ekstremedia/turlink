//! The administrators' area: who reaches it, the door that asks for the password or a passkey again, the
//! commands that grant and revoke it and the log of what is changed there (`src/routes/admin.rs`,
//! `src/http/middleware/admin.rs`, `src/console/admins.rs`, `src/models/admin_action.rs`).
//!
//! [`ROUTES`] is every route of the panel. A route that is added and left out of it fails
//! `the_table_names_every_admin_route`, and every route in it is walked as every kind of visitor. Every
//! person and credential here is made up.

mod support;

use std::collections::BTreeSet;

use app::http::middleware::admin::admins_only;
use app::models::{Action, AdminAction, BrowserSignIn, Passkey, User};
use app::routes::admin::behind_the_door;
use app::support::Locale;
use app::support::passkeys::{self, NewCredential};
use laravel::db;
use laravel::prelude::*;
use laravel::testing::prelude::*;
use laravel::testing::{TestRequest, TestResponse};
use laravel::time::ToSpan;
use serde_json::{Map, Value, json};
use support::accounts::{account, administrator, other_password, test_password};
use support::{Authenticator, b64};

const RP_ID: &str = "turlink.no";
const ORIGIN: &str = "https://turlink.no";

/// What a route asks of an administrator beyond being one.
#[derive(Clone, Copy, PartialEq)]
enum Needs {
    /// The door handles its own challenges and refusals, including the password check for approval.
    Nothing,
    /// A confirmation of the last two hours.
    Confirmation,
    /// The same, and a developer's own site (`support::dev_site`): the test application is not one, so here the
    /// route is not there, confirmed or not. `tests/admin_mark.rs` walks these where they are.
    DevSite,
}

/// Every route of the panel, relative to `/admin` (and `/nn/admin`, `/en/admin`, `/es/admin`).
const ROUTES: &[(&str, &str, Needs)] = &[
    ("GET", "", Needs::Confirmation),
    ("GET", "/brukere", Needs::Confirmation),
    ("POST", "/users", Needs::Confirmation),
    ("DELETE", "/users", Needs::Confirmation),
    ("GET", "/brukere/ny", Needs::Confirmation),
    ("GET", "/brukere/{user}", Needs::Confirmation),
    ("PATCH", "/users/{user}", Needs::Confirmation),
    ("DELETE", "/users/{user}", Needs::Confirmation),
    ("POST", "/users/{user}/password", Needs::Confirmation),
    ("DELETE", "/users/{user}/sessions", Needs::Confirmation),
    ("POST", "/users/{user}/ban", Needs::Confirmation),
    ("DELETE", "/users/{user}/ban", Needs::Confirmation),
    ("GET", "/logg", Needs::Confirmation),
    ("PATCH", "/settings", Needs::Confirmation),
    ("PATCH", "/settings/routes", Needs::Confirmation),
    ("GET", "/turforslag", Needs::Confirmation),
    ("POST", "/reviews/details", Needs::Confirmation),
    ("POST", "/reviews/routes", Needs::Confirmation),
    ("GET", "/reviews/routes", Needs::Confirmation),
    ("GET", "/reviews/routes/{route}", Needs::Confirmation),
    ("POST", "/reviews/reports", Needs::Confirmation),
    ("GET", "/reviews/report-photos/{photo}/{size}", Needs::Confirmation),
    ("GET", "/reviews/photos/{photo}", Needs::Confirmation),
    ("GET", "/reviews/routes/{route}/photos", Needs::Confirmation),
    ("POST", "/reviews/photos", Needs::Confirmation),
    ("GET", "/mark", Needs::DevSite),
    ("POST", "/mark/setup", Needs::DevSite),
    ("POST", "/mark/driver", Needs::DevSite),
    ("DELETE", "/mark/driver", Needs::DevSite),
    ("DELETE", "/mark/walk", Needs::DevSite),
    ("DELETE", "/mark/sharing", Needs::DevSite),
    ("DELETE", "/mark/locks", Needs::DevSite),
    ("GET", "/mark/accounts", Needs::DevSite),
    ("POST", "/mark/friends", Needs::DevSite),
    ("PUT", "/mark/friends/{friendship}", Needs::DevSite),
    ("DELETE", "/mark/friends/{friendship}", Needs::DevSite),
    ("POST", "/mark/browser", Needs::DevSite),
    ("DELETE", "/mark/browser", Needs::DevSite),
    ("GET", "/bekreft", Needs::Nothing),
    ("POST", "/confirm", Needs::Nothing),
    ("POST", "/confirm/passkey/options", Needs::Nothing),
    ("POST", "/confirm/passkey", Needs::Nothing),
    ("POST", "/confirm/approve/options", Needs::Nothing),
    ("POST", "/confirm/approve", Needs::Nothing),
];

/// The pages of the panel that have moved, old and new, relative to `/admin` (`support::moved`). The old address is read
/// and nothing else: a write to it is still a row of [`ROUTES`].
const MOVED_PAGES: &[(&str, &str)] = &[
    ("/users", "/brukere"),
    ("/users/create", "/brukere/ny"),
    ("/users/{user}", "/brukere/{user}"),
    ("/actions", "/logg"),
    ("/reviews", "/turforslag"),
    ("/confirm", "/bekreft"),
];

/// Logs in with the password: the response holds the session.
async fn sign_in(app: &Application, user: &User) -> TestResponse {
    let response = app
        .post("/login")
        .form([("email", user.email.as_str()), ("password", test_password())])
        .await;
    response.assert_redirect_to("/profil");

    response
}

/// Confirms with `password` at the door, in the session of `session`.
async fn confirm_with(app: &Application, session: &TestResponse, password: &str) -> TestResponse {
    app.post("/admin/confirm")
        .with_cookies_from(session)
        .json(json!({ "password": password }))
        .await
}

/// A session of `user` whose door is open: the response holds it.
async fn open_door(app: &Application, user: &User) -> TestResponse {
    let session = sign_in(app, user).await;
    let opened = app
        .post("/admin/confirm")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await;
    opened.assert_redirect_to("/admin");

    opened
}

// ---------------------------------------------------------------------------------------------
// Every route, as every kind of visitor
// ---------------------------------------------------------------------------------------------

#[laravel::test]
fn the_table_names_every_admin_route(app: Application) {
    let registered: BTreeSet<(String, String)> = app
        .routes()
        .iter()
        // By its address or by where it was registered, so that a module under a wrong prefix is seen too.
        .filter(|route| route.uri.split('/').any(|part| part == "admin") || route.handler.contains("routes::admin"))
        .flat_map(|route| {
            route
                .methods
                .iter()
                .filter(|method| *method != "HEAD")
                .map(|method| (method.clone(), route.uri.clone()))
        })
        .collect();

    let table: BTreeSet<(String, String)> = Locale::ALL
        .into_iter()
        .flat_map(|locale| {
            ROUTES
                .iter()
                .map(|(method, path, _)| (*method, *path))
                .chain(MOVED_PAGES.iter().map(|(from, _)| ("GET", *from)))
                .map(move |(method, path)| (method.to_owned(), locale.path(&format!("/admin{path}"))))
        })
        .collect();

    assert_eq!(registered, table, "a route of the panel and ROUTES disagree");
}

/// The address of a route of the table in `locale`, with `user` for the account a path names.
fn address(locale: Locale, path: &str, user: u64) -> String {
    locale
        .path(&format!("/admin{path}"))
        .replace("{user}", &user.to_string())
        // Mark's routes are not there in the test application, whatever the number.
        .replace("{friendship}", "1")
        .replace("{size}", "thumbnail")
        .replace("{photo}", "00000000-0000-0000-0000-000000000001")
        .replace("{route}", "00000000-0000-0000-0000-000000000001")
}

/// A request of the table, with nothing on it yet.
fn request(app: &Application, method: &str, path: &str) -> TestRequest {
    match method {
        "GET" => app.get(path),
        "POST" => app.post(path),
        "PUT" => app.put(path),
        "PATCH" => app.patch(path),
        "DELETE" => app.delete(path),
        other => panic!("the table has a method the walk cannot send: {other}"),
    }
}

/// Sends one request of the table. A write is JSON with nothing in it: whatever answers it has passed
/// the guards and has nothing to act on.
async fn visit(
    app: &Application,
    method: &str,
    path: &str,
    who: Option<&User>,
    session: Option<&TestResponse>,
) -> TestResponse {
    let request = request(app, method, path);
    let request = match who {
        Some(user) => request.acting_as(user),
        None => request,
    };
    let request = match session {
        Some(session) => request.with_cookies_from(session),
        None => request,
    };
    if method == "GET" {
        request.await
    } else {
        request.json(json!({})).await
    }
}

/// What a route of the door answers an administrator, whether or not the door is open.
fn assert_door(response: &TestResponse, method: &str, path: &str, what: &str) {
    match (method, path) {
        ("GET", "/bekreft") => {
            response.assert_ok().assert_inertia().component("admin/Confirm");
        }
        ("POST", "/confirm") => {
            response.assert_invalid_messages(&[("password", "account.error.password_required")]);
        }
        // The walk's administrators have no passkey, so there is nothing to ask for or to check.
        ("POST", "/confirm/passkey/options" | "/confirm/passkey" | "/confirm/approve/options" | "/confirm/approve") => {
            response.assert_invalid_messages(&[("credential", "account.error.passkey")]);
        }
        _ => panic!("{what}: a route of the door the walk does not know"),
    }
}

/// Forgets the writes counted so far (`admins_only` allows sixty a minute): a walk of every route in every
/// language sends more. Not by moving the clock, which would expire the session's cookie.
async fn start_counting_again() {
    laravel::cache::flush().await.expect("the cache can be emptied");
}

/// Every route behind the door refuses, without doing anything, and every route of the door answers.
async fn assert_stopped_at_the_door(app: &Application, who: Option<&User>, session: Option<&TestResponse>) {
    for locale in Locale::ALL {
        start_counting_again().await;
        for (method, path, needs) in ROUTES {
            let address = address(locale, path, who.map_or(1, |user| user.id));
            let response = visit(app, method, &address, who, session).await;

            match needs {
                Needs::Nothing => assert_door(&response, method, path, &address),
                Needs::DevSite => {
                    response.assert_status(404);
                }
                Needs::Confirmation if *method == "GET" => {
                    response.assert_redirect_to(locale.path("/admin/bekreft"));
                }
                Needs::Confirmation => {
                    response.assert_status(423);
                }
            }
        }
    }
}

/// An old address tells nobody whether the panel is there: a guest, an ordinary account and an administrator, with the
/// door open or not, get the very same answer. Who gets in is decided at the new address, as the walks below show.
#[laravel::test]
async fn an_old_address_of_a_page_answers_everyone_alike(app: Application) -> laravel::Result<()> {
    let user = account("ola").await?;
    let admin = administrator("mari").await?;
    let session = open_door(&app, &admin).await;

    for locale in Locale::ALL {
        for (from, to) in MOVED_PAGES {
            let old = format!("{}?q=ola&page=2", address(locale, from, user.id));
            let new = format!("{}?q=ola&page=2", address(locale, to, user.id));
            for response in [
                app.get(old.as_str()).await,
                app.get(old.as_str()).acting_as(&user).await,
                app.get(old.as_str()).acting_as(&admin).await,
                app.get(old.as_str()).with_cookies_from(&session).await,
            ] {
                response
                    .assert_status(301)
                    .assert_header("location", &new)
                    .assert_header("cache-control", "private, no-store")
                    .assert_header("x-robots-tag", "noindex")
                    .assert_header("referrer-policy", "no-referrer")
                    .assert_header_missing("set-cookie");
            }
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_guest_is_sent_to_log_in_from_every_admin_route(app: Application) {
    for locale in Locale::ALL {
        for (method, path, _) in ROUTES {
            let address = address(locale, path, 1);

            if *method == "GET" {
                visit(&app, method, &address, None, None)
                    .await
                    .assert_redirect_to(locale.path("/logg-inn"));
            } else {
                // A form gets the page, and a script a 401.
                request(&app, method, &address)
                    .await
                    .assert_redirect_to(locale.path("/logg-inn"));
                visit(&app, method, &address, None, None).await.assert_status(401);
            }
        }
    }
}

#[laravel::test]
async fn anyone_else_signed_in_gets_the_ordinary_404_on_every_admin_route(app: Application) -> laravel::Result<()> {
    let user = account("ola").await?;

    for locale in Locale::ALL {
        for (method, path, _) in ROUTES {
            // An account that is there: the refusal must not differ from one for an account that is not.
            let page = address(Locale::Nb, path, user.id);
            let address = locale.path(&page);
            let response = visit(&app, method, &address, Some(&user), None).await;
            let nowhere = locale.path("/no-such-page");
            let unknown = visit(&app, method, &nowhere, Some(&user), None).await;

            response.assert_status(404);
            // No header says that there is something here to keep out of caches and search engines.
            for header in ["cache-control", "x-robots-tag"] {
                assert_eq!(response.header(header), unknown.header(header), "{address}: {header}");
            }
            if *method == "GET" {
                response.assert_inertia().component("Error").equals("error.status", 404);
                // The page is the one a signed-in person gets for a trip that is not theirs, head and props, once each
                // one's own address is taken out. An address no route matches never asks who is visiting
                // (`routes::pages`), so its page has no account in it to compare with.
                let trip = "/turer/0b6f9a1e-5c3d-4e7a-9b21-7d4c8e2f1a60";
                let refused = visit(&app, method, &locale.path(trip), Some(&user), None).await;
                refused.assert_status(404);
                assert_eq!(
                    without_address(&response, &page),
                    without_address(&refused, trip),
                    "{address}"
                );
            }
        }
    }

    Ok(())
}

/// Blank the unprefixed path in tags and JSON. Keep the language prefixes so the switcher's links
/// must still agree in every language.
fn without_address(response: &TestResponse, address: &str) -> String {
    // The language switcher links to this same address in every locale.
    let address = ["/nn/", "/en/", "/es/"]
        .into_iter()
        .find_map(|prefix| address.strip_prefix(prefix).map(|rest| format!("/{rest}")))
        .unwrap_or_else(|| address.to_owned());
    let address = address.as_str();
    response
        .text()
        .replace(&address.replace('/', "\\/"), "ADDRESS")
        .replace(address, "ADDRESS")
}

#[laravel::test]
async fn an_administrator_who_has_not_confirmed_gets_only_the_door(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;

    assert_stopped_at_the_door(&app, Some(&admin), None).await;

    Ok(())
}

#[laravel::test]
async fn a_confirmed_administrator_reaches_every_admin_route(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let session = open_door(&app, &admin).await;

    for locale in Locale::ALL {
        start_counting_again().await;
        for (method, path, needs) in ROUTES {
            let address = address(locale, path, admin.id);
            let response = visit(&app, method, &address, None, Some(&session)).await;

            if *needs == Needs::Nothing {
                assert_door(&response, method, path, &address);
            } else if *needs == Needs::DevSite {
                response.assert_status(404);
            } else if *path == "/reviews/routes" && *method == "GET" {
                response
                    .assert_ok()
                    .assert_header("cache-control", "private, no-store")
                    .assert_see(r#""routes":[]"#);
            } else if *path == "/reviews/routes/{route}/photos" {
                response
                    .assert_ok()
                    .assert_header("cache-control", "private, no-store")
                    .assert_see(r#""photos":[]"#);
            } else if [
                "/reviews/report-photos/{photo}/{size}",
                "/reviews/photos/{photo}",
                "/reviews/routes/{route}",
            ]
            .contains(path)
            {
                // Passing the door cannot make a nonexistent contribution visible.
                response.assert_status(404);
            } else if *method != "GET" {
                // Past the guards, with nothing to act on: the input is refused, or the account is one's own.
                let refused = if ["/password", "/sessions", "/ban"].iter().any(|end| path.ends_with(end)) {
                    403
                } else {
                    422
                };
                response
                    .assert_status(refused)
                    .assert_header("cache-control", "private, no-store")
                    .assert_header("x-robots-tag", "noindex");
            } else {
                response
                    .assert_ok()
                    .assert_header("cache-control", "private, no-store")
                    .assert_header("x-robots-tag", "noindex")
                    .assert_see("noindex")
                    .assert_inertia()
                    .equals("locale", locale.code());
            }
        }
    }

    Ok(())
}

#[laravel::test]
async fn an_expired_confirmation_counts_for_nothing(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    app.travel_to(laravel::now());
    let session = open_door(&app, &admin).await;

    // The session is used now and then, so it is the confirmation that runs out and not the session.
    app.travel(1.hours());
    app.get("/admin").with_cookies_from(&session).await.assert_ok();
    app.travel(59.minutes().seconds(59));
    app.get("/admin").with_cookies_from(&session).await.assert_ok();
    app.travel(1.seconds());

    assert_stopped_at_the_door(&app, None, Some(&session)).await;

    Ok(())
}

#[laravel::test]
async fn a_confirmation_belongs_to_the_account_that_made_it(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let other = administrator("kari").await?;
    let now = laravel::now().timestamp().as_second();

    for (confirmed, status) in [(admin.id, 200), (other.id, 302)] {
        app.get("/admin")
            .acting_as(&admin)
            .with_session(json!({ "admin_confirmed": { "user_id": confirmed, "at": now } }))
            .await
            .assert_status(status);
    }

    Ok(())
}

#[laravel::test]
async fn a_revoke_counts_from_the_next_request(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let session = open_door(&app, &admin).await;
    app.get("/admin").with_cookies_from(&session).await.assert_ok();

    app.command("admin:revoke mari").await.assert_successful();

    app.get("/admin").with_cookies_from(&session).await.assert_status(404);

    Ok(())
}

#[laravel::test]
async fn a_revoke_ends_what_the_accounts_passkeys_could_open_for_good(app: Application) -> laravel::Result<()> {
    let mari = administrator("mari").await?;
    let kari = administrator("kari").await?;
    let mut maris = Authenticator::new(1);
    let mut karis = Authenticator::new(2);
    enrol_for_the_door(&app, &mari, &mut maris).await;
    enrol_for_the_door(&app, &kari, &mut karis).await;

    app.command("admin:revoke mari").await.assert_successful();
    app.command("admin:grant mari").await.assert_successful();

    let session = sign_in(&app, &mari).await;
    offers(&app, &session, false, true).await;
    app.post("/admin/confirm/passkey/options")
        .with_cookies_from(&session)
        .json(json!({}))
        .await
        .assert_invalid_messages(&[("credential", "account.error.passkey")]);
    // The other administrator's are as they were.
    let session = sign_in(&app, &kari).await;
    confirm_with_passkey(&app, &session, &karis).await.assert_ok();

    Ok(())
}

/// The request that adds a passkey reads the account and finds its door open, and `admin:revoke` runs before the
/// passkey is stored: the revoke has already cleared the passkeys it could see. A test has one connection, so the
/// request is stood in for by `passkeys::keep` with the account as it was read before the revoke.
#[laravel::test]
async fn a_passkey_stored_after_a_revoke_does_not_open_the_door(app: Application) -> laravel::Result<()> {
    let read_before = administrator("mari").await?;
    add_app_passkey(&app, &read_before, &mut Authenticator::new(1)).await;
    let made = Passkey::of(read_before.id).await?.remove(0);
    let (user_handle, credential) = (made.user_handle, made.credential.0.clone());
    made.delete().await?;
    let new = || NewCredential {
        handle: user_handle,
        credential: credential.clone(),
    };

    // While the account is an administrator the flag is kept as asked.
    let stored = passkeys::keep(&read_before, new(), None, Locale::Nb, true).await?;
    assert!(stored.opens_admin);
    stored.delete().await?;

    app.command("admin:revoke mari").await.assert_successful();
    let late = passkeys::keep(&read_before, new(), None, Locale::Nb, true).await?;

    assert!(!late.opens_admin);
    app.command("admin:grant mari").await.assert_successful();
    offers(&app, &sign_in(&app, &read_before).await, false, true).await;

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A write behind the door
// ---------------------------------------------------------------------------------------------

/// A route that changes something, put behind the same guards as the panel's modules, so that the door's rule
/// for writes is tested apart from what any one module does. Each run logs a row.
fn probe(route: &mut Router) {
    route
        .prefix("/admin")
        .middleware(admins_only(Locale::Nb))
        .group(|route| {
            behind_the_door(route, Locale::Nb, |route| {
                route.post("/probe", async |user: Authenticated<User>| {
                    AdminAction::record(user.id, Action::Update, None, &["name"]).await?;
                    Ok::<_, laravel::Error>(StatusCode::NO_CONTENT)
                });
            });
        });
}

fn app_with_a_probe() -> Application {
    app::testing::configure()
        .with_routing(|routing, _| {
            routing.web(probe);
        })
        .create()
}

async fn logged() -> Vec<AdminAction> {
    AdminAction::query()
        .order_by(AdminAction::id.asc())
        .get()
        .await
        .expect("the log can be read")
}

#[laravel::test(app = app_with_a_probe)]
async fn a_write_without_a_confirmation_does_nothing_and_asks_again(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    app.travel_to(laravel::now());
    let session = open_door(&app, &admin).await;
    app.post("/admin/probe")
        .with_cookies_from(&session)
        .await
        .assert_status(204);
    app.travel(1.hours());
    app.get("/admin").with_cookies_from(&session).await.assert_ok();
    app.travel(1.hours());

    // A form visit: the confirm page, with a notice.
    let stopped = app
        .post("/admin/probe")
        .with_cookies_from(&session)
        .from("/admin/brukere?page=2")
        .await;
    stopped.assert_redirect_to("/admin/bekreft");
    let door = app.get("/admin/bekreft").with_cookies_from(&stopped).await;
    door.assert_ok().assert_see("admin.confirm.again");
    assert_eq!(logged().await.len(), 1, "nothing was done");

    // Confirmed again: back to where it was, and the write goes through.
    let opened = app
        .post("/admin/confirm")
        .with_cookies_from(&door)
        .form([("password", test_password())])
        .await;
    opened.assert_redirect_to("/admin/brukere?page=2");
    app.post("/admin/probe")
        .with_cookies_from(&opened)
        .await
        .assert_status(204);
    assert_eq!(logged().await.len(), 2);

    Ok(())
}

#[laravel::test(app = app_with_a_probe)]
async fn a_script_is_told_to_confirm_again_and_the_door_still_knows_the_page(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let session = sign_in(&app, &admin).await;

    let stopped = app
        .post("/admin/probe")
        .with_cookies_from(&session)
        .from("https://turlink.no/admin/brukere/7")
        .json(json!({}))
        .await;

    stopped.assert_status(423);
    assert_eq!(
        stopped.json(),
        json!({ "message": "admin.confirm.again", "confirm": "/admin/bekreft" })
    );
    assert!(logged().await.is_empty());
    // The script goes to the confirm page, which says why.
    let door = app.get("/admin/bekreft").with_cookies_from(&stopped).await;
    door.assert_ok().assert_see("admin.confirm.again");
    confirm_with(&app, &door, test_password())
        .await
        .assert_redirect_to("/admin/brukere/7");

    Ok(())
}

#[laravel::test(app = app_with_a_probe)]
async fn an_inertia_form_is_a_page_visit_and_not_a_script(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;

    // What `useForm` sends: the panel's forms come back to the confirm page, never to a bare `423`.
    let stopped = app
        .post("/admin/probe")
        .acting_as(&admin)
        .header("x-inertia", "true")
        .header("x-requested-with", "XMLHttpRequest")
        .header("accept", "text/html, application/xhtml+xml")
        .await;

    stopped.assert_redirect_to("/admin/bekreft");
    assert!(logged().await.is_empty());

    Ok(())
}

#[laravel::test(app = app_with_a_probe)]
async fn a_write_from_another_site_is_refused_without_a_token(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let session = open_door(&app, &admin).await;

    for path in [
        "/admin/probe",
        "/admin/confirm",
        "/admin/confirm/passkey/options",
        "/admin/confirm/approve/options",
        "/admin/confirm/approve",
    ] {
        let response = app
            .post(path)
            .header("sec-fetch-site", "cross-site")
            .with_cookies_from(&session)
            .await;

        response.assert_status(403);
        assert_eq!(response.header("x-csrf-error"), Some("token-mismatch"), "{path}");
    }
    assert!(logged().await.is_empty());

    Ok(())
}

#[laravel::test(app = app_with_a_probe)]
async fn writes_are_limited_per_administrator_and_reads_are_not(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let other = administrator("kari").await?;
    app.travel_to(laravel::now());

    for _ in 0..60 {
        app.post("/admin/confirm/passkey/options")
            .acting_as(&admin)
            .json(json!({}))
            .await
            .assert_status(422);
    }
    // The count covers the door and the modules together.
    for path in [
        "/admin/confirm/passkey/options",
        "/admin/confirm/approve",
        "/admin/probe",
    ] {
        app.post(path)
            .acting_as(&admin)
            .await
            .assert_status(429)
            .assert_header("cache-control", "private, no-store")
            .assert_header("x-robots-tag", "noindex");
    }
    app.get("/admin/bekreft").acting_as(&admin).await.assert_ok();
    app.post("/admin/confirm/passkey/options")
        .acting_as(&other)
        .json(json!({}))
        .await
        .assert_status(422);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The door: the password and the passkey
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn only_the_accounts_password_opens_the_door(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let session = sign_in(&app, &admin).await;

    let refused = confirm_with(&app, &session, other_password()).await;
    refused.assert_invalid_messages(&[("password", "account.error.password_wrong")]);
    app.get("/admin")
        .with_cookies_from(&refused)
        .await
        .assert_redirect_to("/admin/bekreft");

    let stopped = app.get("/admin").with_cookies_from(&refused).await;
    let opened = confirm_with(&app, &stopped, test_password()).await;
    opened.assert_redirect_to("/admin");
    app.get("/admin").with_cookies_from(&opened).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn the_door_and_the_login_share_one_count_of_wrong_passwords(app: Application) -> laravel::Result<()> {
    let mari = administrator("mari").await?;
    let kari = administrator("kari").await?;
    app.travel_to(laravel::now());

    // Wrong at the login form, then refused at the door with the right password.
    for _ in 0..5 {
        app.post("/login")
            .form([("email", mari.email.as_str()), ("password", other_password())])
            .await;
    }
    app.post("/admin/confirm")
        .acting_as(&mari)
        .json(json!({ "password": test_password() }))
        .await
        .assert_invalid_messages(&[("password", "account.error.throttled")]);

    // And the other way round.
    for _ in 0..5 {
        app.post("/admin/confirm")
            .acting_as(&kari)
            .json(json!({ "password": other_password() }))
            .await
            .assert_invalid_messages(&[("password", "account.error.password_wrong")]);
    }
    app.post("/login")
        .json(json!({ "email": kari.email, "password": test_password() }))
        .await
        .assert_invalid_messages(&[("email", "account.error.throttled")]);

    Ok(())
}

/// The account of `session` adds `device` as a passkey.
async fn add_passkey(app: &Application, session: &TestResponse, device: &mut Authenticator) {
    let started = app.post("/profile/passkeys/options").with_cookies_from(session).await;
    let credential = device.create(&started.json()["publicKey"], ORIGIN, RP_ID);

    app.post("/profile/passkeys")
        .with_cookies_from(&started)
        .json(json!({ "credential": credential }))
        .await
        .assert_status(201);
}

/// The app adds `device` as a passkey of `user`, with a token from the password.
async fn add_app_passkey(app: &Application, user: &User, device: &mut Authenticator) {
    let token = app
        .post("/api/auth/login")
        .json(json!({ "email": user.email, "password": test_password(), "device": "Pixel 9" }))
        .await
        .json()["token"]
        .as_str()
        .expect("a token")
        .to_owned();
    let started = app.post("/api/passkeys/options").token(&token).await;
    let credential = device.create(&started.json()["publicKey"], ORIGIN, RP_ID);

    app.post("/api/passkeys")
        .token(&token)
        .json(json!({ "ceremony": started.json()["ceremony"], "credential": credential }))
        .await
        .assert_status(201);
}

/// Adds `device` to `user` on the site while the door is open, so it can open it again.
async fn enrol_for_the_door(app: &Application, user: &User, device: &mut Authenticator) {
    let opened = open_door(app, user).await;
    add_passkey(app, &opened, device).await;
}

/// The door's second request: `device` answers the options of `started`, in the session of `started`.
async fn answer(app: &Application, started: &TestResponse, device: &Authenticator) -> TestResponse {
    let credential = device.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);

    app.post("/admin/confirm/passkey")
        .with_cookies_from(started)
        .json(json!({ "credential": credential }))
        .await
}

/// The door's two requests with `device`, in the session of `session`: the second one's answer.
async fn confirm_with_passkey(app: &Application, session: &TestResponse, device: &Authenticator) -> TestResponse {
    let started = app
        .post("/admin/confirm/passkey/options")
        .with_cookies_from(session)
        .await;

    answer(app, &started, device).await
}

/// What the confirm page says about passkeys: whether one can open the door, and whether one can be approved.
async fn offers(app: &Application, session: &TestResponse, passkeys: bool, can_approve: bool) {
    app.get("/admin/bekreft")
        .with_cookies_from(session)
        .await
        .assert_inertia()
        .equals("passkeys", passkeys)
        .equals("canApprove", can_approve);
}

/// A passkey is added with no password, from a signed-in device or with the app's token, so by itself
/// it proves no more than the device does.
#[laravel::test]
async fn a_passkey_added_without_a_confirmation_does_not_open_the_door(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    app.travel_to(laravel::now());
    let session = sign_in(&app, &admin).await;
    offers(&app, &session, false, false).await;

    // From a site session that never confirmed, from the app, and after a confirmation ran out.
    let mut browser = Authenticator::new(1);
    let mut phone = Authenticator::new(2);
    let mut late = Authenticator::new(3);
    add_passkey(&app, &session, &mut browser).await;
    add_app_passkey(&app, &admin, &mut phone).await;
    let opened = open_door(&app, &admin).await;
    app.travel(1.hours());
    app.get("/admin").with_cookies_from(&opened).await.assert_ok();
    app.travel(1.hours());
    // Adding asks for the password again by now, which is not the door's confirmation.
    let again = app
        .post("/profile/confirm")
        .with_cookies_from(&opened)
        .json(json!({ "password": test_password() }))
        .await;
    again.assert_status(204);
    add_passkey(&app, &again, &mut late).await;

    let session = sign_in(&app, &admin).await;
    offers(&app, &session, false, true).await;
    let refused = app
        .post("/admin/confirm/passkey/options")
        .with_cookies_from(&session)
        .json(json!({}))
        .await;
    refused.assert_invalid_messages(&[("credential", "account.error.passkey")]);
    app.get("/admin")
        .with_cookies_from(&refused)
        .await
        .assert_redirect_to("/admin/bekreft");

    // They are passkeys all the same: each one logs in.
    for device in [&browser, &phone, &late] {
        let started = app.post("/login/passkey/options").await;
        let credential = device.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
        app.post("/login/passkey")
            .with_cookies_from(&started)
            .json(json!({ "credential": credential }))
            .await
            .assert_ok();
    }

    Ok(())
}

/// Ask specifically to approve an existing passkey, never to open the door.
async fn approval_options(app: &Application, session: &TestResponse) -> TestResponse {
    app.post("/admin/confirm/approve/options")
        .with_cookies_from(session)
        .json(json!({}))
        .await
}

/// Send an assertion to the approval ceremony, whether or not that is where it came from.
async fn approve(app: &Application, session: &TestResponse, credential: &Value) -> TestResponse {
    app.post("/admin/confirm/approve")
        .with_cookies_from(session)
        .json(json!({ "credential": credential }))
        .await
}

fn refused_passkey(response: &TestResponse) {
    response.assert_invalid_messages(&[("credential", "account.error.passkey")]);
}

#[laravel::test]
async fn the_password_offers_approval_and_only_the_passkey_that_answers_gets_it(
    app: Application,
) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let mut first = Authenticator::new(1);
    let mut second = Authenticator::new(2);
    let session = sign_in(&app, &admin).await;
    add_passkey(&app, &session, &mut first).await;
    add_app_passkey(&app, &admin, &mut second).await;

    let stopped = app.get("/en/admin/brukere?page=2").with_cookies_from(&session).await;
    let opened = app
        .post("/en/admin/confirm")
        .with_cookies_from(&stopped)
        .json(json!({ "password": test_password(), "offer_passkey": true }))
        .await;
    opened.assert_redirect_to("/en/admin/bekreft");
    app.get("/en/admin/bekreft")
        .with_cookies_from(&opened)
        .await
        .assert_inertia()
        .flash("admin_continue", "/en/admin/brukere?page=2");
    let started = approval_options(&app, &opened).await;
    started.assert_ok();
    let options = &started.json()["publicKey"];
    assert_eq!(options["userVerification"], "required");
    assert_eq!(options["allowCredentials"].as_array().unwrap().len(), 2);
    let signed = second.get(options, ORIGIN, RP_ID, 1);
    let done = approve(&app, &started, &signed).await;
    done.assert_ok();
    refused_passkey(&approve(&app, &done, &signed).await);
    let keys = Passkey::of(admin.id).await?;
    assert!(!keys[0].opens_admin && keys[0].last_used_at.is_none());
    assert!(keys[1].opens_admin && keys[1].last_used_at.is_some());
    let remaining = approval_options(&app, &done).await;
    assert_eq!(
        remaining.json()["publicKey"]["allowCredentials"],
        json!([{ "type": "public-key", "id": b64(&first.id) }])
    );

    let fresh = sign_in(&app, &admin).await;
    offers(&app, &fresh, true, true).await;
    let door = app
        .post("/admin/confirm/passkey/options")
        .with_cookies_from(&fresh)
        .await;
    let answer = second.get(&door.json()["publicKey"], ORIGIN, RP_ID, 2);
    let confirmed = app
        .post("/admin/confirm/passkey")
        .with_cookies_from(&door)
        .json(json!({ "credential": answer }))
        .await;
    confirmed.assert_ok();
    app.get("/admin").with_cookies_from(&confirmed).await.assert_ok();
    refused_passkey(&approval_options(&app, &confirmed).await);

    app.command("admin:revoke mari").await.assert_successful();
    app.command("admin:grant mari").await.assert_successful();
    offers(&app, &sign_in(&app, &admin).await, false, true).await;
    Ok(())
}

#[laravel::test]
async fn approval_requires_this_sessions_admin_password_at_both_steps(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    app.travel_to(laravel::now());
    let mut key = Authenticator::new(1);
    let session = sign_in(&app, &admin).await;
    add_passkey(&app, &session, &mut key).await;
    let profile = app
        .post("/profile/confirm")
        .with_cookies_from(&session)
        .json(json!({"password": test_password()}))
        .await;
    profile.assert_status(204);
    refused_passkey(&approval_options(&app, &profile).await);
    let opened = open_door(&app, &admin).await;
    refused_passkey(&approval_options(&app, &session).await);

    // An assertion can still be within its five minutes when the two hours end.
    app.travel(119.minutes());
    let started = approval_options(&app, &opened).await;
    started.assert_ok();
    let signed = key.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
    app.travel(1.minutes());
    refused_passkey(&approve(&app, &started, &signed).await);
    refused_passkey(&approval_options(&app, &opened).await);
    assert!(!Passkey::of(admin.id).await?[0].opens_admin);
    Ok(())
}

#[laravel::test]
async fn a_new_password_confirmation_discards_an_unfinished_approval(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let mut key = Authenticator::new(1);
    add_app_passkey(&app, &admin, &mut key).await;
    let opened = open_door(&app, &admin).await;
    let started = approval_options(&app, &opened).await;
    let signed = key.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
    let again = confirm_with(&app, &started, test_password()).await;
    again.assert_redirect_to("/admin");
    refused_passkey(&approve(&app, &again, &signed).await);
    assert!(!Passkey::of(admin.id).await?[0].opens_admin);
    Ok(())
}

/// Stand in for a request whose administrator was read before the command took the account lock.
#[laravel::test]
async fn a_revoke_during_approval_wins_even_with_a_valid_assertion(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let mut key = Authenticator::new(1);
    add_app_passkey(&app, &admin, &mut key).await;
    let purpose = passkeys::Confirming::AdminApproval;
    let (options, state) = passkeys::start_confirmation(&admin, purpose).await?.unwrap();
    let signed = serde_json::from_value(key.get(&options, ORIGIN, RP_ID, 1))?;
    app.command("admin:revoke mari").await.assert_successful();
    assert!(
        passkeys::finish_confirmation(&admin, purpose, &signed, state)
            .await?
            .is_none()
    );
    let stored = Passkey::of(admin.id).await?.remove(0);
    assert!(!stored.opens_admin && stored.last_used_at.is_none());
    Ok(())
}

#[laravel::test]
async fn approval_rejects_another_account_another_challenge_and_an_unverified_answer(
    app: Application,
) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let other = administrator("kari").await?;
    let mut key = Authenticator::new(1);
    let mut theirs = Authenticator::new(2);
    add_app_passkey(&app, &admin, &mut key).await;
    add_app_passkey(&app, &other, &mut theirs).await;
    let opened = open_door(&app, &admin).await;
    let profile = app
        .post("/profile/confirm/passkey/options")
        .with_cookies_from(&opened)
        .await;
    let wrong = key.get(&profile.json()["publicKey"], ORIGIN, RP_ID, 1);
    refused_passkey(&approve(&app, &profile, &wrong).await);

    let started = approval_options(&app, &opened).await;
    let signed = theirs.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
    refused_passkey(&approve(&app, &started, &signed).await);
    let signed = key.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
    refused_passkey(&approve(&app, &started, &signed).await);

    let started = approval_options(&app, &opened).await;
    let signed = key
        .without_user_verification()
        .get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
    refused_passkey(&approve(&app, &started, &signed).await);
    for user in [admin, other] {
        let stored = Passkey::of(user.id).await?.remove(0);
        assert!(!stored.opens_admin && stored.last_used_at.is_none());
    }
    Ok(())
}

#[laravel::test]
async fn a_passkey_added_while_confirmed_opens_the_door(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let mut other = Authenticator::new(1);
    add_app_passkey(&app, &admin, &mut other).await;
    let mut key = Authenticator::new(2);
    enrol_for_the_door(&app, &admin, &mut key).await;
    let session = sign_in(&app, &admin).await;
    offers(&app, &session, true, true).await;

    // The browser is asked for the passkeys that qualify and no other.
    let started = app
        .post("/admin/confirm/passkey/options")
        .with_cookies_from(&session)
        .await;
    let options = &started.json()["publicKey"];
    assert_eq!(
        options["allowCredentials"],
        json!([{ "type": "public-key", "id": b64(&key.id) }])
    );
    assert_eq!(options["userVerification"], "required");
    // One that answers anyway is refused.
    let refused = answer(&app, &started, &other).await;
    refused.assert_invalid_messages(&[("credential", "account.error.passkey")]);

    let stopped = app.get("/admin").with_cookies_from(&refused).await;
    stopped.assert_redirect_to("/admin/bekreft");
    let opened = confirm_with_passkey(&app, &stopped, &key).await;

    opened.assert_ok();
    assert_eq!(opened.json(), json!({ "redirect": "/admin" }));
    app.get("/admin").with_cookies_from(&opened).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn a_passkey_that_stops_qualifying_during_the_ceremony_is_refused(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let mut key = Authenticator::new(1);
    enrol_for_the_door(&app, &admin, &mut key).await;
    let session = sign_in(&app, &admin).await;
    let started = app
        .post("/admin/confirm/passkey/options")
        .with_cookies_from(&session)
        .await;
    started.assert_ok();

    db::query!("UPDATE passkeys SET opens_admin = false").update().await?;

    answer(&app, &started, &key)
        .await
        .assert_invalid_messages(&[("credential", "account.error.passkey")]);

    Ok(())
}

#[laravel::test]
async fn a_passkey_answer_without_user_verification_is_refused_at_the_door(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let mut key = Authenticator::new(1);
    enrol_for_the_door(&app, &admin, &mut key).await;
    let session = sign_in(&app, &admin).await;

    // The same key, asked for without the fingerprint or PIN.
    let refused = confirm_with_passkey(&app, &session, &key.without_user_verification()).await;

    refused.assert_invalid_messages(&[("credential", "account.error.passkey")]);
    app.get("/admin")
        .with_cookies_from(&refused)
        .await
        .assert_redirect_to("/admin/bekreft");

    Ok(())
}

#[laravel::test]
async fn a_confirmation_challenge_runs_out_after_five_minutes(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let mut key = Authenticator::new(1);
    enrol_for_the_door(&app, &admin, &mut key).await;
    app.travel_to(laravel::now());
    let session = sign_in(&app, &admin).await;

    for (wait, status) in [(5.minutes().seconds(1), 422), (4.minutes().seconds(59), 200)] {
        let started = app
            .post("/admin/confirm/passkey/options")
            .with_cookies_from(&session)
            .await;
        app.travel(wait);

        answer(&app, &started, &key).await.assert_status(status);
    }

    Ok(())
}

#[laravel::test]
async fn a_confirmation_started_for_one_account_does_not_finish_for_another(app: Application) -> laravel::Result<()> {
    let mari = administrator("mari").await?;
    let kari = administrator("kari").await?;
    let mut maris = Authenticator::new(1);
    let mut karis = Authenticator::new(2);
    enrol_for_the_door(&app, &mari, &mut maris).await;
    enrol_for_the_door(&app, &kari, &mut karis).await;
    let session = sign_in(&app, &mari).await;

    // The session changes hands between the two requests; neither account's key finishes it.
    for device in [&maris, &karis] {
        let started = app
            .post("/admin/confirm/passkey/options")
            .with_cookies_from(&session)
            .await;
        let credential = device.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
        let refused = app
            .post("/admin/confirm/passkey")
            .acting_as(&kari)
            .with_cookies_from(&started)
            .json(json!({ "credential": credential }))
            .await;

        refused.assert_invalid_messages(&[("credential", "account.error.passkey")]);
        app.get("/admin")
            .acting_as(&kari)
            .with_cookies_from(&refused)
            .await
            .assert_redirect_to("/admin/bekreft");
    }

    Ok(())
}

#[laravel::test]
async fn logging_out_closes_the_door(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let opened = open_door(&app, &admin).await;

    let gone = app.post("/logout").with_cookies_from(&opened).await;
    app.get("/admin")
        .with_cookies_from(&gone)
        .await
        .assert_redirect_to("/logg-inn");
    // The same browser, logged in again.
    let again = app
        .post("/login")
        .with_cookies_from(&gone)
        .form([("email", admin.email.as_str()), ("password", test_password())])
        .await;
    again.assert_redirect_to("/profil");

    app.get("/admin")
        .with_cookies_from(&again)
        .await
        .assert_redirect_to("/admin/bekreft");

    Ok(())
}

/// Ending one browser takes nothing from the others: not their sign-in, their session or the door they have open.
#[laravel::test]
async fn ending_another_browser_leaves_this_ones_door_open(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let here = open_door(&app, &admin).await;
    let there = open_door(&app, &admin).await;
    let theirs = BrowserSignIn::query()
        .order_by(BrowserSignIn::id.desc())
        .first()
        .await?
        .expect("its sign-in")
        .id;

    app.delete(format!("/profile/sign-ins/browser-{theirs}"))
        .with_cookies_from(&here)
        .await
        .assert_redirect_to("/profil");

    app.get("/admin").with_cookies_from(&here).await.assert_ok();
    app.get("/admin")
        .with_cookies_from(&there)
        .await
        .assert_redirect_to("/logg-inn");
    // "Log out everywhere else" keeps the session it is asked in, and so the door.
    app.delete("/profile/sign-ins")
        .with_cookies_from(&here)
        .await
        .assert_redirect_to("/profil");
    app.get("/admin").with_cookies_from(&here).await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn the_browsers_cookie_alone_meets_a_closed_door(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let session = sign_in(&app, &admin).await;
    let kept = session
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find(|cookie| cookie.starts_with("turlink_browser="))
        .and_then(|cookie| cookie.split(';').next())
        .expect("the browser's cookie")
        .to_owned();
    confirm_with(&app, &session, test_password())
        .await
        .assert_redirect_to("/admin");

    // Signed in by the cookie, so it is the door that answers and not the login form.
    app.get("/admin")
        .header("cookie", &kept)
        .await
        .assert_redirect_to("/admin/bekreft");

    Ok(())
}

#[laravel::test(app = app_with_a_probe)]
async fn the_door_is_never_kept_or_indexed(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;

    let page = app.get("/admin/bekreft").acting_as(&admin).await;
    page.assert_ok().assert_see("noindex");
    let redirect = app.get("/admin").acting_as(&admin).await;
    redirect.assert_redirect_to("/admin/bekreft");
    let locked = app.post("/admin/probe").acting_as(&admin).json(json!({})).await;
    locked.assert_status(423);

    for response in [page, redirect, locked] {
        response
            .assert_header("cache-control", "private, no-store")
            .assert_header("x-robots-tag", "noindex");
    }

    Ok(())
}

#[laravel::test]
async fn another_accounts_passkey_is_refused_at_the_door(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    // Another administrator's, added the right way: it is the account that refuses it here.
    let kari = administrator("kari").await?;
    let mut karis = Authenticator::new(2);
    enrol_for_the_door(&app, &kari, &mut karis).await;
    enrol_for_the_door(&app, &admin, &mut Authenticator::new(1)).await;
    let session = sign_in(&app, &admin).await;

    // The options name the administrator's own; a browser that answers with another is refused.
    let refused = confirm_with_passkey(&app, &session, &karis).await;

    refused.assert_invalid_messages(&[("credential", "account.error.passkey")]);
    app.get("/admin")
        .with_cookies_from(&refused)
        .await
        .assert_redirect_to("/admin/bekreft");
    // Refused before anything of the other account's passkey was written.
    assert_eq!(Passkey::of(kari.id).await?[0].last_used_at, None);

    Ok(())
}

#[laravel::test]
async fn a_passkey_answer_is_used_once(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let mut phone = Authenticator::new(1);
    enrol_for_the_door(&app, &admin, &mut phone).await;
    let session = sign_in(&app, &admin).await;

    let started = app
        .post("/admin/confirm/passkey/options")
        .with_cookies_from(&session)
        .await;
    let body = json!({ "credential": phone.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1) });
    let first = app
        .post("/admin/confirm/passkey")
        .with_cookies_from(&started)
        .json(body.clone())
        .await;
    first.assert_ok();

    app.post("/admin/confirm/passkey")
        .with_cookies_from(&first)
        .json(body)
        .await
        .assert_invalid_messages(&[("credential", "account.error.passkey")]);

    Ok(())
}

#[laravel::test]
async fn the_door_speaks_the_language_of_its_address(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;

    for locale in Locale::ALL {
        app.get(locale.path("/admin/bekreft"))
            .acting_as(&admin)
            .await
            .assert_ok()
            .assert_inertia()
            .satisfies("messages", |messages: Map<String, Value>| {
                messages.get("admin.confirm.title").and_then(Value::as_str) == Some(locale.t("admin.confirm.title"))
            })
            .has("languages");
    }
    // The password form comes back to the panel in the same language.
    let session = sign_in(&app, &admin).await;
    app.post("/en/admin/confirm")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await
        .assert_redirect_to("/en/admin");

    Ok(())
}

/// The door is shown before the confirmation, so it is sent the texts of the door and of its frame and none
/// of the panel's.
#[laravel::test]
async fn the_door_is_sent_only_the_texts_it_shows(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;

    app.get("/admin/bekreft")
        .acting_as(&admin)
        .await
        .assert_ok()
        .assert_inertia()
        .satisfies("messages", |messages: Map<String, Value>| {
            // The header, the language links and the server's refusals are families of their own.
            let own: BTreeSet<&str> = messages
                .keys()
                .map(String::as_str)
                .filter(|key| !["nav.", "common.", "account.error."].iter().any(|p| key.starts_with(p)))
                .collect();
            own == BTreeSet::from([
                "account.field.email",
                "account.field.password",
                "account.forgot.sent_own",
                "account.forgot.title",
                "account.password.hide",
                "account.password.show",
                "account.placeholder.password",
                "admin.confirm.again",
                "admin.confirm.intro",
                "admin.confirm.passkey",
                "admin.confirm.hint",
                "admin.confirm.offer",
                "admin.confirm.choice",
                "admin.confirm.approve",
                "admin.confirm.approved",
                "admin.confirm.continue",
                "admin.confirm.skip",
                "admin.confirm.submit",
                "admin.confirm.title",
                "error.generic",
            ])
        });

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The door and the profile's recent sign-in: the door gives one, and one never opens the door
// ---------------------------------------------------------------------------------------------

/// Whether the session of `session` may start adding a passkey.
async fn may_add(app: &Application, session: &TestResponse) -> u16 {
    app.post("/profile/passkeys/options")
        .with_cookies_from(session)
        .await
        .status()
        .as_u16()
}

/// The profile's two passkey requests, in the session of `session`: the second one's answer.
async fn confirm_on_the_profile(app: &Application, session: &TestResponse, device: &Authenticator) -> TestResponse {
    let started = app
        .post("/profile/confirm/passkey/options")
        .with_cookies_from(session)
        .await;
    let credential = device.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);

    app.post("/profile/confirm/passkey")
        .with_cookies_from(&started)
        .json(json!({ "credential": credential }))
        .await
}

#[laravel::test]
async fn the_door_gives_a_recent_sign_in_by_password_and_by_passkey(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let admin = administrator("mari").await?;
    let mut phone = Authenticator::new(1);
    enrol_for_the_door(&app, &admin, &mut phone).await;

    for with_passkey in [false, true] {
        let session = sign_in(&app, &admin).await;
        app.travel(11.minutes());
        assert_eq!(may_add(&app, &session).await, 423);

        let opened = if with_passkey {
            confirm_with_passkey(&app, &session, &phone).await
        } else {
            confirm_with(&app, &session, test_password()).await
        };

        assert_eq!(may_add(&app, &opened).await, 200, "passkey: {with_passkey}");
    }

    Ok(())
}

#[laravel::test]
async fn confirming_on_the_profile_does_not_open_the_door(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let admin = administrator("mari").await?;
    // Added without the door open, so it may not open it.
    let mut phone = Authenticator::new(1);
    add_passkey(&app, &sign_in(&app, &admin).await, &mut phone).await;
    let session = sign_in(&app, &admin).await;
    app.travel(11.minutes());

    let by_password = app
        .post("/profile/confirm")
        .with_cookies_from(&session)
        .json(json!({ "password": test_password() }))
        .await;
    by_password.assert_status(204);
    let stopped = app.get("/admin").with_cookies_from(&by_password).await;
    stopped.assert_redirect_to("/admin/bekreft");
    let by_passkey = confirm_on_the_profile(&app, &stopped, &phone).await;
    by_passkey.assert_ok();

    app.get("/admin")
        .with_cookies_from(&by_passkey)
        .await
        .assert_redirect_to("/admin/bekreft");
    assert_eq!(may_add(&app, &by_passkey).await, 200);
    // And the door still takes no passkey that may not open it.
    app.post("/admin/confirm/passkey/options")
        .with_cookies_from(&by_passkey)
        .json(json!({}))
        .await
        .assert_invalid_messages(&[("credential", "account.error.passkey")]);

    Ok(())
}

/// One passkey that may answer both, so that only the separate states keep the two ceremonies apart.
#[laravel::test]
async fn an_answer_to_one_of_the_two_ceremonies_does_not_finish_the_other(app: Application) -> laravel::Result<()> {
    app.freeze_time();
    let admin = administrator("mari").await?;
    let mut phone = Authenticator::new(1);
    enrol_for_the_door(&app, &admin, &mut phone).await;
    let session = sign_in(&app, &admin).await;
    app.travel(11.minutes());

    // The profile's ceremony, answered at the door.
    let started = app
        .post("/profile/confirm/passkey/options")
        .with_cookies_from(&session)
        .await;
    let refused = answer(&app, &started, &phone).await;
    refused.assert_invalid_messages(&[("credential", "account.error.passkey")]);
    app.get("/admin")
        .with_cookies_from(&refused)
        .await
        .assert_redirect_to("/admin/bekreft");

    // The door's ceremony, answered on the profile.
    let session = sign_in(&app, &admin).await;
    app.travel(11.minutes());
    let started = app
        .post("/admin/confirm/passkey/options")
        .with_cookies_from(&session)
        .await;
    let credential = phone.get(&started.json()["publicKey"], ORIGIN, RP_ID, 1);
    let refused = app
        .post("/profile/confirm/passkey")
        .with_cookies_from(&started)
        .json(json!({ "credential": credential }))
        .await;
    refused.assert_invalid_messages(&[("credential", "account.error.passkey")]);
    assert_eq!(may_add(&app, &refused).await, 423);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Who is an administrator
// ---------------------------------------------------------------------------------------------

async fn is_admin(user: &User) -> bool {
    User::find(user.id)
        .await
        .expect("the account can be read")
        .expect("the account is there")
        .is_admin
}

#[laravel::test]
async fn the_commands_grant_and_revoke(app: Application) -> laravel::Result<()> {
    let mari = account("mari").await?;
    let kari = account("kari").await?;
    assert!(!is_admin(&mari).await, "nobody is one to begin with");

    // Usernames are stored lower-case; granting twice changes nothing.
    for command in ["admin:grant Mari", "admin:grant mari"] {
        app.command(command)
            .await
            .assert_successful()
            .assert_error_output_contains("`mari` is an administrator.");
    }
    assert!(is_admin(&mari).await);
    assert!(!is_admin(&kari).await);

    app.command("admin:revoke mari")
        .await
        .assert_successful()
        .assert_error_output_contains("`mari` is not an administrator.");
    assert!(!is_admin(&mari).await);

    for command in ["admin:grant nobody", "admin:revoke nobody"] {
        app.command(command)
            .await
            .assert_exit_code(1)
            .assert_error_output_contains("No account has the username `nobody`.");
    }

    Ok(())
}

#[laravel::test]
async fn no_form_and_no_api_can_make_an_administrator(app: Application) -> laravel::Result<()> {
    app.post("/register")
        .form([
            ("name", "Ola Eksempel"),
            ("username", "ola"),
            ("email", "ola@example.com"),
            ("password", test_password()),
            ("is_admin", "true"),
        ])
        .await
        .assert_redirect_to("/profil");
    app.post("/api/auth/register")
        .json(json!({
            "name": "Per Eksempel", "username": "per", "email": "per@example.com",
            "password": test_password(), "is_admin": true,
        }))
        .await
        .assert_status(201);
    let mari = account("mari").await?;
    app.put("/profile")
        .acting_as(&mari)
        .form([("name", "Mari"), ("is_admin", "true")])
        .await
        .assert_redirect_to("/profil");
    let patched = app
        .patch("/account/me")
        .acting_as(&mari)
        .json(json!({ "is_admin": true, "settings": { "is_admin": true } }))
        .await;
    patched.assert_ok();
    assert!(!patched.json().to_string().contains("is_admin"), "{}", patched.json());

    assert_eq!(User::query().count().await?, 3);
    assert_eq!(User::query().filter(User::is_admin.eq(true)).count().await?, 0);

    Ok(())
}

#[laravel::test]
async fn only_an_administrators_profile_offers_the_way_in(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let user = account("kari").await?;

    for (who, offered) in [(&admin, true), (&user, false)] {
        app.get("/profil")
            .acting_as(who)
            .await
            .assert_inertia()
            .equals("admin", offered);
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The action log
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_row_names_who_what_whom_and_the_fields_and_outlives_the_account(_app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let user = account("kari").await?;
    let user_id = user.id;

    AdminAction::record(admin.id, Action::Update, Some(user_id), &["email", "name"]).await?;
    user.erase().await?;

    let rows = logged().await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].admin_id, admin.id);
    assert_eq!(rows[0].action, "update");
    assert_eq!(rows[0].user_id, Some(user_id));
    assert_eq!(rows[0].fields.0, ["email", "name"]);
    // These columns and no other: there is nowhere to put a value a person typed.
    let columns = db::query!(
        "SELECT string_agg(column_name, ',' ORDER BY column_name) FROM information_schema.columns
          WHERE table_name = 'admin_actions' AND table_schema = current_schema()"
    )
    .scalar::<String>()
    .await?;
    assert_eq!(columns.as_deref(), Some("action,admin_id,created_at,fields,id,user_id"));

    Ok(())
}

#[laravel::test]
async fn a_row_is_kept_for_twelve_months(app: Application) -> laravel::Result<()> {
    let actions = async || logged().await.into_iter().map(|row| row.action).collect::<Vec<_>>();
    app.travel_to(laravel::now());
    AdminAction::record(1, Action::Create, Some(2), &[]).await?;

    app.travel(12.months());
    AdminAction::record(1, Action::Ban, Some(2), &[]).await?;
    app.tick("old-records").await?;
    assert_eq!(actions().await, ["create", "ban"]);

    app.travel(1.days());
    app.tick("old-records").await?;
    assert_eq!(actions().await, ["ban"], "the worker removes it, with no new action");

    Ok(())
}

#[laravel::test]
async fn a_row_is_written_with_its_change_or_not_at_all(_app: Application) -> laravel::Result<()> {
    let failed: laravel::Result<()> = db::transaction(async |_| {
        AdminAction::record(1, Action::Delete, Some(2), &[]).await?;
        Err(laravel::Error::msg("the change failed"))
    })
    .await;

    assert!(failed.is_err());
    assert!(logged().await.is_empty());

    Ok(())
}
