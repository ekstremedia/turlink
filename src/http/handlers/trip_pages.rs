//! The owner's page of one of their trips, `/turer/{uuid}` (and `/nn/…`, `/en/…`, `/es/…`): the trip view
//! (numbers, graphs, the map with its 3D flyover) read from the server, with the share sheet and the GPX.
//!
//! It is in the `web` group behind `account_only`, so a guest is sent to the login page of the language, and every
//! answer that is not an error is `private, no-store` (the group's `CacheHeaders`). **It is the owner's page and
//! nobody else's**: `TripPolicy::reading` is asked, and only `Reading::Owner` opens it. A friend a trip is shared with
//! reads the cut trip through the JSON routes and has no page of it here, a code
//! has `/t/{code}` (`shared_page`), and everything else, a trip that is another account's, deleted, or no `uuid` at all,
//! is the one `404` of a trip that is not there.
//!
//! Like the shared page it carries **no point and no number**: the browser reads the track from
//! `GET /account/trips/{uuid}` (the same policy again) and the page's own words are made of what is here: the trip's
//! name, and whether it has ended (a trip still being recorded cannot be shared).

use std::collections::BTreeMap;

use laravel::config::Section;
use laravel::head::{self, Head};
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use serde_json::json;

use crate::config::tiles::Tiles;
use crate::http::handlers::api::trips::trip_uuid;
use crate::models::{Reading, Trip, TripPolicy, User};
use crate::support::Locale;

/// The page's address, without the language's prefix.
pub const PATH: &str = "/turer/{uuid}";

/// The trip view's texts that only a route drawn on the map can show (`gpx.totals.heading_planned` a planned one too).
/// The pages of a trip the server holds, this one and `shared_page`, never have either: the browser opens a recorded
/// track (`gpxFromTrack` in `resources/js/trips/server-trip.ts` writes a `<trk>`, no `<rte>` and not the blank document
/// a drawing starts from). The `gpx.graph.` and `gpx.totals.` prefixes would send them anyway, as bytes nobody reads;
/// the GPX tool, where one draws, still gets them.
const DRAWN_ROUTE_TEXTS: [&str; 3] = [
    "gpx.graph.computed_drawn",
    "gpx.graph.no_heights_drawn",
    "gpx.totals.heading_planned",
];

/// `texts` without `DRAWN_ROUTE_TEXTS`, for the two pages of a trip the server holds.
pub(super) fn without_drawn_route_texts(
    mut texts: BTreeMap<&'static str, &'static str>,
) -> BTreeMap<&'static str, &'static str> {
    texts.retain(|key, _| !DRAWN_ROUTE_TEXTS.contains(key));
    texts
}

/// Shows `/turer/{uuid}` in `locale` to `user`, who must own the trip.
pub async fn show(
    locale: Locale,
    Authenticated(user): Authenticated<User>,
    uuid: String,
    tiles: Section<Tiles>,
) -> laravel::Result<Page> {
    // A text that is no trip's `uuid` is the same `404` as a trip that is not there.
    let trip = Trip::with_uuid(trip_uuid(&uuid)?).await?.or_abort(404)?;
    let reading = TripPolicy::reading(&user, &trip).await?;
    (reading == Some(Reading::Owner)).then_some(()).or_abort(404)?;

    // The walk's own name, so that several open walks can be told apart. Only its owner comes this far: the page of a
    // share code never says a name in its title (`shared_page`).
    let title = trip.name.as_deref().unwrap_or(locale.t("trip.page.title"));
    head::merge(Head::new().title(title).hidden_from_robots());

    Ok(inertia::render(
        "Trip",
        props! {
            // Only what a READ-ONLY trip view shows, not the tool's 250 `gpx.` texts (the editor's, the kept copy's, the
            // export's, the file picker's): `gpx.details.`, `.graph.`, `.totals.`, `.places.`, `.map.`, `.trip.` and
            // `.speed_style.` are the numbers, graphs, places and the map's notes. `map.pad.` and the zoom are the buttons that
            // move the map with single presses. `units.` writes the numbers,
            // `share.sheet.` is the share sheet, `share.page.gpx` and `.home` the bar's download and the way home, and
            // `trip.page.` the page's own. `nav.` only what the bar shows. `tests/components/TripPages.test.ts` mounts the
            // page with exactly these and fails on a text it asks for that is not here (the key check does not follow the
            // lazy view).
            messages => without_drawn_route_texts(locale.messages(&[
                "trip.page.", "gpx.picture.", "share.sheet.", "share.page.gpx", "share.page.home", "gpx.details.", "gpx.graph.",
                "gpx.totals.", "gpx.places.", "trip.story.", "gpx.map.", "gpx.trip.", "gpx.speed_style.", "map.pad.", "map.tools.zoom_",
                "units.", "common.", "photos.", "nav.home_label", "nav.theme_", "nav.close", "nav.stats",
                "stats.walked", "stats.time", "stats.steps", "stats.climb", "stats.calories", "stats.kcal", "stats.unknown",
                "stats.add_weight",
            ])),
            languages => Locale::switcher(&PATH.replace("{uuid}", &trip.uuid.to_string())),
            tilesUrl => tiles.url.as_str(),
            viewerId => user.id,
            hideEndsM => user.share_hide_ends_m,
            trip => json!({
                "uuid": trip.uuid.to_string(),
                "name": trip.name,
                "ended": trip.ended_at.is_some(),
                "inStats": trip.in_stats,
            }),
        },
    ))
}
