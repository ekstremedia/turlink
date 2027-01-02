//! Texts the map screen fetches only when it needs them.
//!
//! The `/kart` document is the same for everyone and carries what every visitor's screen shows. The share sheet is for
//! an account that shares a trip, a small part of the visitors, and it needs about forty texts (nearly 2 kB in each
//! language), so its words are not in the document: the browser asks for them when the sheet is first opened, together
//! with the sheet's code (`resources/js/components/map/ShareHost.vue`). It is a separate handler, and not one more
//! `messages(...)` call of `map.rs`, so that `tests/i18n_keys.test.mjs` keeps saying that the `Map` page itself is sent
//! none of the sheet's keys.
//!
//! The finder's route views and the Friends panel bring their words the same way.

use std::collections::BTreeMap;

use laravel::prelude::*;

use crate::config::friend_mail::FriendMail;
use crate::support::Locale;

/// The answer of every handler here: `{"key": "text"}`.
pub type Texts = Json<BTreeMap<&'static str, &'static str>>;

/// `/map/share-texts` (and the three prefixed addresses): the share sheet's texts in `locale`, as `{"key": "text"}`.
pub fn share_sheet(locale: Locale) -> Texts {
    Json(locale.messages(&["share.sheet."]))
}

/// `/map/route-texts` (and the three prefixed addresses): the words of the finder's route views, fetched with their
/// code, most often before the finder is first opened (`resources/js/components/map/route-finder-source.ts`).
/// `catalogue.follow.` are the reasons a route cannot be followed, which the catalogue answers as text keys.
pub fn routes(locale: Locale) -> Texts {
    Json(locale.messages(&[
        "routes.",
        "gpx.edit.route.previous",
        "gpx.edit.route.next",
        "walk.up",
        "nav.new_tab",
        "catalogue.follow.",
        "trip.story.",
        "community.photos.photo",
        "community.photos.relief",
        "community.photos.zone",
        "community.photos.size",
        "community.photos.invalid",
        "community.editor.preview_zoom_",
        "community.editor.preview_fit",
    ]))
}

/// `/map/trim-texts` (and the three prefixed addresses): the trimmer's texts in `locale`, fetched with its code when a
/// trip is first cut, for the same reason as the share sheet's.
pub fn trim(locale: Locale) -> Texts {
    Json(locale.messages(&["trim."]))
}

/// The recording controls share the GPX dock. Only the commands available on a walk travel with it.
pub fn walk_edit(locale: Locale) -> Texts {
    let mut words = locale.messages(&["walk.edit.", "gpx.edit.nudge.", "gpx.edit.direction."]);
    for key in [
        "gpx.edit.step",
        "gpx.edit.step_change",
        "gpx.edit.done.move",
        "gpx.edit.done.nudge",
        "gpx.edit.done.undo",
        "gpx.edit.done.redo",
        "gpx.edit.on",
        "gpx.edit.off",
        "gpx.edit.map_tool",
        "gpx.edit.tool.pan",
        "gpx.edit.tool.select",
        "gpx.edit.tool.translate",
        "gpx.edit.group",
        "gpx.edit.trim_start",
        "gpx.edit.trim_end",
        "gpx.edit.delete",
        "gpx.edit.delete_selected",
        "gpx.edit.undo",
        "gpx.edit.redo",
        "gpx.edit.focus",
        "gpx.edit.panels",
        "gpx.edit.whole",
        "gpx.edit.more",
        "gpx.edit.search",
        "gpx.edit.hits",
        "gpx.edit.no_hits",
        "gpx.edit.cancel",
        "gpx.edit.point_number",
        "gpx.edit.selected_count",
        "gpx.edit.previous",
        "gpx.edit.next",
    ] {
        words.insert(key, locale.t(key));
    }
    Json(words)
}

/// `/map/weather-texts` (and the three prefixed addresses): the chip's words, fetched with its code when the map first
/// stops close enough for a forecast, on a site that has the weather switched on.
pub fn weather(locale: Locale) -> Texts {
    Json(locale.messages(&["weather.chip.", "weather.sym."]))
}

/// `/map/weather-box-texts` (and the three prefixed addresses): the forecast panel's words, fetched with its code once
/// the chip is about to be pressed, so that whoever only glances at the chip does not carry them. The radar's three words
/// for how heavy it is are the panel's too.
pub fn weather_box(locale: Locale) -> Texts {
    Json(locale.messages(&["weather.box.", "radar.key."]))
}

/// `/map/warning-texts` (and the three prefixed addresses): the words of the map's notes and of an opened warning,
/// fetched with the warnings' code the first time the layer is on or another part of the map needs it
/// (`resources/js/components/map/WarningsHost.vue`). The layers panel's and the credits' words are in the document
/// (`map.warnings.`).
pub fn warnings(locale: Locale) -> Texts {
    Json(locale.messages(&["warnings."]))
}

/// `/map/radar-texts` (and the three prefixed addresses): the words of the radar's strip, fetched with its code the
/// first time the layer is on or the forecast panel opens. The layers panel's and the credits' words are in the document
/// (`map.radar.`).
pub fn radar(locale: Locale) -> Texts {
    Json(locale.messages(&["radar."]))
}

/// Only the Friends panel's own words and the refusals its forms can receive. The words for inviting somebody by
/// email are added where that mail is switched on.
pub fn friends(locale: Locale) -> Texts {
    let mut words = locale.messages(&[
        "friends.",
        "api.error.friend_unavailable",
        "api.error.unauthenticated",
        "api.error.account_deleted",
        "account.error.username_",
        "account.error.throttled",
    ]);
    if laravel::config().section::<FriendMail>().enabled() {
        words.extend(locale.messages(&["friends_invite."]));
    }
    Json(words)
}

/// `/community-texts` (and the three prefixed addresses): the words of the account's routes and of the form that suggests
/// one to everybody, fetched when either is first opened (`resources/js/community.ts`).
pub fn community(locale: Locale) -> Texts {
    Json(locale.messages(&["community."]))
}
