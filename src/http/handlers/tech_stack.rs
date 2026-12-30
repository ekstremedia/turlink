//! The hidden `/teknologi` page and its word lock, in every language.
//!
//! Plain server-rendered views routed outside the `web` group (`src/routes/pages.rs`): no session,
//! no cookies, no script files, no stylesheet files and nothing from other hosts.
//!
//! - `GET` returns the locked view (`public, max-age=300`, ETag, `X-Robots-Tag: noindex`) without
//!   ever calling `tech_stack::build_layers()` or passing any open-page text. On a developer's own site
//!   (`dev_site::serves(host)`), `GET` opens directly with `keep_private` headers unless `?locked`
//!   is in the query string.
//! - `POST` counts the attempt in memory (10 tries per 60 s per IPv4 address or IPv6 `/64`) BEFORE
//!   looking at the word, so it works even when the database is down. Every `POST` response (`200`,
//!   `422`, `429`) renders our own view and carries `keep_private` headers from the route middleware.

use laravel::config::Section;
use laravel::head::{self, Head, OgType};
use laravel::http::header::RETRY_AFTER;
use laravel::http::middleware::CacheHeaders;
use laravel::http::{Next, Request, Response, StatusCode, middleware};
use laravel::prelude::*;

use crate::config::tech_stack::TechStack;
use crate::http::middleware::MemoryThrottle;
use crate::support::design::{CONTOUR_HEART, ICONS, TECH_STACK_CSS};
use crate::support::{Locale, dev_site, tech_stack};

/// The page's address in Bokmål. Hidden, so it is not in `PublicPage`.
pub const PATH: &str = "/teknologi";

/// Form body submitted to `POST /teknologi`. Kept optional so a missing field is handled as a
/// wrong word (`422` with our locked view) rather than a generic validation error.
#[laravel::input]
#[validate(anyone)]
struct UnlockInput {
    word: Option<String>,
}

/// Applies `public, max-age=300` and `ETag`/`304` to locked `GET /teknologi` responses, while
/// letting developer-site open responses pass through untouched (`private, no-store`, no `ETag`).
#[middleware]
pub async fn cache_locked(request: Request, next: Next) -> laravel::Result<Response> {
    if is_dev_open(&request) {
        return Ok(next.run(request).await);
    }
    CacheHeaders::new()
        .public()
        .max_age(5.minutes())
        .etag()
        .handle(request, next)
        .await
}

/// Shows `/teknologi` on `GET`: the open page on a developer's own site (unless `?locked` is
/// requested), and the cacheable locked page everywhere else.
pub async fn show(locale: Locale, request: Request) -> Response {
    if is_dev_open(&request) {
        return open_page(locale, false)
            .with_header("cache-control", "private, no-store")
            .with_header("x-robots-tag", "noindex")
            .with_header("referrer-policy", "no-referrer");
    }

    locked_page(locale, StatusCode::OK, None, false).with_header("x-robots-tag", "noindex")
}

/// Checks the submitted word on `POST /teknologi`:
/// - 11th try in 60 s from the same IPv4 address or IPv6 `/64` -> `429` + `Retry-After`
/// - right word -> `200` with the open page and language links back to the translated lock
/// - wrong, empty, missing or overlong word -> `422` with the locked page (`aria-invalid` + `autofocus`)
pub async fn unlock(
    locale: Locale,
    config: Section<TechStack>,
    throttle: MemoryThrottle,
    request: Request,
) -> Response {
    // Count every POST before reading or checking the word.
    let now = i64::try_from(laravel::now().timestamp().as_nanosecond()).unwrap_or(i64::MAX);
    if let Err(wait) = throttle.take(request.ip(), now) {
        let retry_after = (wait.as_secs_f64().ceil() as u64).max(1);
        return locked_page(locale, StatusCode::TOO_MANY_REQUESTS, Some("too_many"), false)
            .with_header(RETRY_AFTER, retry_after.to_string());
    }

    let submitted = match request.validate::<UnlockInput>().await {
        Ok(form) => form.word,
        Err(_) => None,
    };

    if submitted.as_deref().is_some_and(|word| config.matches(word)) {
        return open_page(locale, true);
    }

    locked_page(locale, StatusCode::UNPROCESSABLE_ENTITY, Some("wrong"), true)
}

/// Renders the locked view. Never calls `tech_stack::build_layers()` and passes only `tech_stack.lock.*`
/// (plus the minimal chrome labels for the brand, language switcher and theme toggle).
fn locked_page(locale: Locale, status: StatusCode, error: Option<&str>, invalid: bool) -> Response {
    head::merge(
        Head::new()
            .exact_title(locale.t("tech_stack.lock.title"))
            .description(locale.t("tech_stack.lock.description"))
            .hidden_from_robots()
            .og_type(OgType::Website)
            .og_site_name("TurLink")
            .og_locale(locale.og_locale())
            .og_title(locale.t("tech_stack.lock.title"))
            .og_description(locale.t("tech_stack.lock.description")),
    );

    view(
        "tech_stack_locked",
        data! {
            locale => locale.code(),
            t => locale.messages(&["tech_stack.lock.", "nav.home_label", "nav.theme_", "common.language"]),
            languages => Locale::switcher(&locked_address()),
            css => TECH_STACK_CSS.as_str(),
            contours => CONTOUR_HEART,
            icons => &*ICONS,
            home_href => locale.path("/"),
            form_action => locale.path(PATH),
            error => error.unwrap_or(""),
            invalid => invalid,
            shake => error == Some("wrong"),
        },
    )
    .with_status(status)
    .into_response()
}

/// Renders the open `/teknologi` view with an optional latest-release line.
///
/// A successful POST gets the reveal and ordinary links back to a fresh lock in each language.
/// Only a developer's GET can translate the open page in place.
fn open_page(locale: Locale, animate_open: bool) -> Response {
    let redis_enabled = tech_stack::uses_redis(&laravel::config());
    let deployed = tech_stack::deployed_info();
    let layers = tech_stack::build_layers(locale, redis_enabled);
    let (release_tag, release_date) = deployed
        .as_ref()
        .and_then(tech_stack::Deployed::release)
        .map_or(("", ""), |(tag, date)| (tag, date));

    head::merge(
        Head::new()
            .exact_title(locale.t("tech_stack.open.title"))
            .description(locale.t("tech_stack.open.description"))
            .hidden_from_robots(),
    );

    view(
        "tech_stack",
        data! {
            locale => locale.code(),
            t => locale.messages(&["tech_stack.open.", "nav.home_label", "nav.theme_", "common.language"]),
            languages => Locale::switcher(&if animate_open { locked_address() } else { PATH.to_owned() }),
            animate_open => animate_open,
            css => TECH_STACK_CSS.as_str(),
            contours => CONTOUR_HEART,
            icons => &*ICONS,
            home_href => locale.path("/"),
            layers => layers,
            release_tag => release_tag,
            release_date => release_date,
        },
    )
    .into_response()
}

/// The address that shows the lock on a developer's own site too.
fn locked_address() -> String {
    format!("{PATH}?locked")
}

/// Returns `true` when this request should render the developer-site open page on `GET`.
fn is_dev_open(request: &Request) -> bool {
    dev_site::serves(request.header("host")) && !wants_locked(request.uri().query())
}

/// Returns `true` when the query string includes a `locked` parameter (`?locked` or `?locked=...`).
fn wants_locked(query: Option<&str>) -> bool {
    query.is_some_and(|q| q.split('&').any(|pair| pair == "locked" || pair.starts_with("locked=")))
}
