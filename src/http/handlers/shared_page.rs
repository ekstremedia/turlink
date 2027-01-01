//! The page of a share code, `/t/{code}`, in every language (`docs/app-api.md`, "By link or view code (no account)";
//! ids from `docs/map-screen.md`, "The page of a share link").
//!
//! **What the server decides, and nothing more.** The policy check is `TripPolicy::reading_by_code`, the same one
//! `GET /api/shared/{code}` uses, and the headers (`private, no-store` and `noindex`: a withdrawn share must die at
//! once and a code is never indexed) are set by the route's `keep_private`, so a refusal has them too. The route is in
//! `routes::pages`, outside the `web` group: no session and no cookie.
//!
//! * A code that reads nothing (unknown, withdrawn, expired, or of a trip that is not finished) is the translated "no
//!   longer available" page, a plain server-rendered view with status `404`. It is the same page for every one of them,
//!   and needs no script.
//! * A valid code is the Vue page `SharedTrip`, handed the sharer's name, the trip's name, how much of each end the share
//!   hides, whether the GPX is allowed and whether nothing is left to show after the cut: what the page's own words are
//!   made of. **It carries no point and no number of the trip**, so nothing of a hidden end can be in the document. The
//!   browser reads the cut track from `GET /api/shared/{code}` (the one policy again) and draws the trip's view from it;
//!   a code that is withdrawn while the page is open answers that read with `404`, and the page then says what the
//!   server's page says.

use laravel::config::Section;
use laravel::head::{self, Head};
use laravel::http::{Response, StatusCode};
use laravel::inertia::{self, props};
use laravel::prelude::*;
use serde_json::json;

use crate::config::tiles::Tiles;
use crate::http::handlers::trip_pages::without_drawn_route_texts;
use crate::models::{TripPolicy, User, leaves_nothing};
use crate::support::Locale;
use crate::support::design::{CONTOUR_HEART, ICONS, UNAVAILABLE_CSS};
use crate::support::public_pages::preview;

/// Shows `/t/{code}` in `locale`.
pub async fn show(locale: Locale, code: String, tiles: Section<Tiles>) -> laravel::Result<Response> {
    let Some((trip, sharing)) = TripPolicy::reading_by_code(&code).await? else {
        return Ok(unavailable(locale));
    };

    // A trip whose owner is gone reads as nothing, like any other dead code: the generic error page would say more than the
    // "no longer available" page does (the foreign key removes a deleted account's trips, so this is only a race).
    let Some(owner) = User::find(trip.user_id).await? else {
        return Ok(unavailable(locale));
    };
    // "Too short" is decided by the rule that cuts what `GET /api/shared/{code}` answers with, so the page and the API
    // cannot disagree, and no stored total of the whole trip is read.
    let too_short = leaves_nothing(&trip, sharing.hide_ends_m).await?;

    // The link is made to be sent, so it has a preview like the public pages. It says nothing of this trip, not even its name:
    // the services keep a preview for as long as they like, and a withdrawn share must die at once.
    head::merge(preview(
        Head::new()
            .title(locale.t("share.page.title"))
            .description(locale.t("meta.shared.description"))
            .hidden_from_robots(),
        locale,
    ));

    Ok(inertia::render(
        "SharedTrip",
        props! {
            locale => locale.code(),
            // Only what a READ-ONLY trip view shows (see `trip_pages.rs`: the same `gpx.` families, none of the editor's,
            // the kept copy's or the export's), `trip.page.empty`, `.retry` and `.simplified` which the stage says,
            // `trip.story.failed` for a trip that has a description alone, and `nav.` only what the page's bar shows (the
            // brand's name and the theme switch). `tests/components/TripPages.test.ts` keeps this list honest.
            messages => without_drawn_route_texts(locale.messages(&[
                "share.page.", "trip.page.empty", "trip.page.retry", "trip.page.simplified", "gpx.details.", "gpx.graph.",
                "gpx.totals.", "gpx.places.", if trip.has_places { "trip.story." } else { "trip.story.failed" }, "gpx.map.",
                "gpx.trip.", "gpx.speed_style.", "map.pad.", "map.tools.zoom_", "units.", "common.",
                "nav.home_label", "nav.theme_", "nav.close",
            ])),
            languages => Locale::switcher(&format!("/t/{code}")),
            tilesUrl => tiles.url.as_str(),
            code => code,
            // The sharer's name is all a code is told of them (`Owner::for_code`), and the trip's name was looked up on the
            // track without its first and last metres (`docs/app-api.md`, "Rename and end").
            trip => json!({
                "name": trip.name,
                "owner": owner.name,
                "hidden_m": sharing.hide_ends_m,
                "gpx": sharing.gpx,
                "too_short": too_short,
                "own_view": sharing.own_view,
            }),
        },
    )
    .with_view_data("lang", locale.code())
    .into_response())
}

/// The page of a code that reads nothing, in `locale`: `404`, and the same bytes whatever the reason.
fn unavailable(locale: Locale) -> Response {
    head::merge(
        Head::new()
            .exact_title(locale.t("share.page.unavailable_title"))
            .hidden_from_robots(),
    );

    view(
        "shared_trip",
        data! {
            locale => locale.code(),
            t => locale.messages(&["share.page.", "nav.home_label", "nav.theme_", "common."]),
            // A share code is 22 characters. Every language link stays unavailable and reveals no code.
            languages => Locale::switcher("/t/unavailable"),
            css => UNAVAILABLE_CSS.as_str(),
            contours => CONTOUR_HEART,
            icons => &*ICONS,
            home_href => locale.path("/"),
        },
    )
    .with_status(StatusCode::NOT_FOUND)
    .into_response()
}

fn card_id(id: &str) -> bool {
    id.len() == 24 && id.bytes().all(|c| c.is_ascii_alphanumeric())
}

/// A public illustration has no access to the walker's name or the credentials for watching.
pub async fn picture(Params(id): Params<String>) -> laravel::Result<Response> {
    let image = if card_id(&id)
        && let Some(card) = TripPolicy::walk_card(&id).await?
    {
        laravel::task::spawn_blocking(move || card.render()).await?
    } else {
        None
    };
    let response = match image {
        Some(png) => Response::new(png).with_header("content-type", "image/png"),
        None => Response::new(()).with_status(StatusCode::NOT_FOUND),
    };
    Ok(response.with_header("x-content-type-options", "nosniff"))
}

/// The generic shell never contains walk data. Only the separate preview address names a map image.
pub async fn live(locale: Locale, tiles: Section<Tiles>, card: Option<String>) -> laravel::Result<Response> {
    let head = Head::new()
        .title(locale.t("walk.title"))
        .description(locale.t("meta.shared.description"))
        .hidden_from_robots();
    head::merge(match card {
        Some(id) if card_id(&id) => {
            crate::support::public_pages::picture(head, locale, &format!("/w/{id}/map.png"), locale.t("meta.walk_card"))
        }
        Some(_) => laravel::abort!(404),
        None => preview(head, locale),
    });
    let mut messages = locale.messages(&[
        "walk.",
        "map.live.place.",
        "map.tools.zoom_",
        "map.pad.",
        "routes.community.add_friend",
        "friends.explain",
        "nav.register",
        "nav.login",
        "landing.cta",
        "friends.confirm_no",
        "friends.loading",
        "friends.request_sent",
        "friends.already",
        "friends.now_friends",
        "friends.failed",
        "friends.changed",
        "api.error.friend_unavailable",
        "account.error.throttled",
        "nav.home_label",
        "nav.theme_",
        "nav.close",
        "share.page.",
        "common.",
    ]);
    if tiles.satellite_enabled {
        messages.extend(locale.messages(&["map.layers.outdoor", "map.layers.satellite", "map.credits."]));
    }
    Ok(inertia::render(
        "PublicWalk",
        props! {
            locale => locale.code(),
            messages => messages,
            languages => Locale::switcher("/w"),
            tilesUrl => tiles.url.as_str(),
            satelliteEnabled => tiles.satellite_enabled,
        },
    )
    .with_view_data("lang", locale.code())
    .into_response())
}
