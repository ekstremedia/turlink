//! Script-free directory and route pages. All reads use the current public version, never a trip or a draft.

use laravel::db::{self, FromRow, Json as DbJson};
use laravel::head::{
    self, Head,
    schema::{Breadcrumbs, Thing},
};
use laravel::http::{Redirect, Response};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::view::View;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};
use turlink_core::heights::route_profile;

use super::{api::community_routes::FollowLine, profile, sessions};
use crate::community_mail::preview::{HEIGHT, Preview, WIDTH};
use crate::support::design::{CONTOUR_HEART, ICONS, ROUTES_CSS};
use crate::support::locale::SITE_URL;
use crate::support::public_pages::{PublicPage, REPOSITORY_URL, foot_links, sized_picture};
use crate::support::route_catalogue::fold::fold;
use crate::support::{Locale, community, map_link, place_names};

/// The name helps readers. Only the final, case-sensitive code identifies the route.
pub(crate) fn path(id: Uuid, title: &str) -> String {
    let slug = fold(title).replace(' ', "-");
    let name = if slug.is_empty() { "tur" } else { &slug };
    const ESCAPE: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC.remove(b'-');
    let name = utf8_percent_encode(name, ESCAPE);
    format!("/ruter/{name}-{}", map_link::code(id))
}

/// The last route of a directory page, independent of its name or later withdrawal.
#[laravel::query]
pub struct Directory {
    after: Option<String>,
}

/// Keyset pagination gives crawlers an ordinary link to every publication without a count query.
pub async fn index(locale: Locale, Query(query): Query<Directory>) -> laravel::Result<View> {
    let after = match &query.after {
        Some(code) => Some(map_link::route_id(code).or_abort(404)?),
        None => None,
    };
    const PAGE: usize = 40;
    let take = (PAGE + 1) as i64;
    let mut rows = db::query!(
        "SELECT route_id, title, locale, activity, (metadata->>'distance_m')::float8
           FROM public_route_pages WHERE {after}::uuid IS NULL OR route_id > {after}::uuid
          ORDER BY route_id LIMIT {take}"
    )
    .select_as::<(Uuid, String, String, String, f64)>()
    .await?;
    let page = PublicPage::Routes;
    let next = (rows.len() > PAGE).then(|| {
        format!(
            "{}?after={}",
            locale.path(page.path()),
            map_link::code(rows[PAGE - 1].0)
        )
    });
    rows.truncate(PAGE);
    let routes = rows
        .into_iter()
        .map(|(id, title, source, activity, metres)| {
            json!({"href":locale.path(&path(id, &title)), "title":title, "lang":source, "activity":activity_name(locale, &activity),
               "distance":distance(locale, metres)})
        })
        .collect::<Vec<_>>();
    let mut address = page.path().to_owned();
    let mut tags = page.head(locale);
    if let Some(code) = query.after {
        address.push_str(&format!("?after={code}"));
        tags = tags.hidden_from_robots();
    }
    head::merge(tags);
    Ok(reading(locale, &address, json!({"routes":routes, "next":next})))
}

/// Only public narrative and summary fields cross into the template. No dates, recording or account IDs.
#[derive(FromRow)]
struct Route {
    title: String,
    locale: String,
    indexable: bool,
    description: String,
    activity: String,
    grade: String,
    distance: f64,
    climb: Option<f64>,
    duration: Option<i64>,
    author: Option<String>,
    licence: String,
    credit: Option<DbJson<Value>>,
    places: DbJson<Vec<Value>>,
    photos: DbJson<Vec<Value>>,
    line: Option<FollowLine>,
    returning: bool,
    start: DbJson<[f64; 2]>,
}

/// Resolve visibility before redirecting even an obsolete name.
pub async fn show(locale: Locale, Params(slug): Params<String>) -> laravel::Result<Response> {
    let code = slug.rsplit('-').next().unwrap_or_default();
    let id = map_link::route_id(code).or_abort(404)?;
    let route = db::query!(
        "SELECT title, locale, indexable, coalesce(metadata->>'description', '') AS description, activity,
                metadata->>'grade' AS grade, (metadata->>'distance_m')::float8 AS distance,
                (metadata->>'ascent_m')::float8 AS climb, (metadata->>'duration_s')::bigint AS duration,
                CASE WHEN can_contact THEN metadata->>'author' END AS author, metadata->>'licence' AS licence,
                route_credit(metadata->'credit', true) AS credit, metadata->'places' AS places, preview->0 AS start,
                CASE WHEN metadata->>'ascent_m' IS NOT NULL THEN follow_line END AS line,
                metadata->>'finish'='return_same_way' AS returning,
                to_jsonb(ARRAY(SELECT jsonb_build_object('id',p.id,'lang',p.review_locale,'description',p.description)
                                 FROM published_route_photos v JOIN route_photos p ON p.id=v.id
                                WHERE v.subject={id} AND v.target='community'
                                ORDER BY v.created_at DESC,v.id LIMIT 100)) AS photos
           FROM public_route_pages WHERE route_id={id}"
    )
    .select_one_as::<Route>()
    .await?
    .or_abort(404)?;
    let address = path(id, &route.title);
    if percent_encoding::percent_decode_str(&address).decode_utf8_lossy() != format!("/ruter/{slug}") {
        return Ok(Redirect::to(locale.path(&address))
            .status(301)
            .into_response()
            .with_header("cache-control", "no-store"));
    }
    let source = Locale::from_code(&route.locale).unwrap_or(Locale::Nb);
    let area = route.area().await;
    let activity = activity_name(locale, &route.activity);
    let kind = match &area {
        Some(name) => locale
            .t("route_page.near")
            .replace("{activity}", &activity)
            .replace("{area}", name),
        None => activity,
    };
    let image = format!("/ruter/{code}/kart.png");
    let length = distance(locale, route.distance);
    let climb = route.climb.map(|n| metres(locale, n));
    let description = route.summary(locale, &length, climb.as_deref());
    let canonical = source.url(&address);
    let licence = community::licence_url(Some(&route.licence));
    let mut trip = Thing::new("TouristTrip")
        .set("name", &route.title)
        .set("url", &canonical)
        .set("description", &description)
        .set("image", format!("{SITE_URL}{image}"));
    if let Some(area) = area {
        trip = trip.set("itinerary", json!({"@type":"Place","name":area}));
    }
    let crumbs = Breadcrumbs::new()
        .item("TurLink", locale.url("/"))
        .item(locale.t("route_page.heading"), locale.url(PublicPage::Routes.path()))
        .item(&route.title, &canonical);
    let mut tags = Head::new()
        .title(format!("{} – {kind}", route.title))
        .description(description)
        .canonical_url(&canonical)
        .meta("og:url", &canonical)
        .schema(crumbs)
        .schema(trip);
    if !route.indexable {
        tags = tags.hidden_from_robots();
    }
    head::merge(sized_picture(
        tags,
        locale,
        &image,
        locale.t("route_page.map"),
        WIDTH as u32,
        HEIGHT as u32,
    ));
    let data = json!({
        "title":route.title, "kind":kind, "lang":source.code(), "description":route.description,
        "grade":locale.t(&format!("routes.grade.{}", route.grade)), "length":length, "climb":climb,
        "duration":route.duration.map(|s| duration(locale,s)), "author":route.author, "licence":route.licence,
        "terms":licence, "sources":route.sources(locale), "image":image, "places":route.places.0, "photos":route.photos.0,
        "profile":route.profile(locale), "map":format!("{}?r={id}", locale.path(map_link::BROWSER_MAP)),
    });
    Ok(reading(locale, &address, data).into_response())
}

/// A standalone share card is checked afresh too. Neither names nor camera metadata enter the PNG.
pub async fn picture(Params(code): Params<String>) -> laravel::Result<Response> {
    let id = map_link::route_id(&code).or_abort(404)?;
    let DbJson(preview) = db::query!(
        "SELECT jsonb_build_object('line',preview,
            'places', ARRAY(SELECT jsonb_build_array(place->'lon',place->'lat',place->'kind','changed')
                              FROM jsonb_array_elements(metadata->'places') place),
            'photos', ARRAY(SELECT jsonb_build_array(lon,lat,true) FROM published_route_photos
                             WHERE subject={id} AND target='community' AND lon IS NOT NULL
                             ORDER BY created_at DESC,id LIMIT 100))
           FROM public_route_pages WHERE route_id={id}"
    )
    .scalar::<DbJson<Preview>>()
    .await?
    .or_abort(404)?;
    let bytes = laravel::task::spawn_blocking(move || preview.render(true)).await??;
    Ok(Response::new(bytes)
        .with_header("content-type", "image/png")
        .with_header("x-content-type-options", "nosniff"))
}

fn reading(locale: Locale, address: &str, page: Value) -> View {
    view(
        "route_pages",
        data! {
            locale => locale.code(), languages => Locale::switcher(address),
            t => locale.messages(&["nav.", "common.", "landing.github", "route_page.", "trip.story.", "routes.details.length",
                "routes.community.", "gpx.graph.elevation.heading", "community.editor.grade"]),
            css => ROUTES_CSS.as_str(), contours => CONTOUR_HEART, icons => &*ICONS,
            home_href => locale.path("/"), login_href => locale.path(sessions::PATH),
            profile_href => locale.path(profile::PATH), directory => locale.path(PublicPage::Routes.path()),
            foot => foot_links(PublicPage::Routes, locale), repository_href => REPOSITORY_URL,
            page => page,
        },
    )
}

impl Route {
    /// Prefer a local map name near the public start. A named stop is useful outside the basemap.
    async fn area(&self) -> Option<String> {
        let [lon, lat] = self.start.0;
        let directory = place_names::tiles_directory();
        place_names::within(place_names::BUDGET, move || {
            let archive = place_names::newest_archive(&directory, "basemap").ok_or(place_names::Unread)?;
            place_names::around(&archive, (lat, lon), 5000.)
        })
        .await
        .ok()
        .flatten()
        .map(|names| names.name)
        .or_else(|| {
            self.places.0.iter().find_map(|place| {
                place["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned)
            })
        })
    }

    /// Resolve copied work just as on the map. Only credit text and licence links belong on the page.
    fn sources(&self, locale: Locale) -> Vec<Value> {
        let mut sources = Vec::new();
        let mut item = self.credit.as_ref().map(|credit| &credit.0);
        while let Some(credit) = item.filter(|value| value.is_object()) {
            let licence = credit["licence"].as_str();
            sources.push(json!({
                "title": locale.t("routes.community.original").replace("{title}", credit["title"].as_str().unwrap_or_default()),
                "author": credit["author"], "licence": licence, "terms": community::licence_url(licence),
            }));
            item = credit.get("original");
        }
        sources
    }

    fn summary(&self, locale: Locale, length: &str, climb: Option<&str>) -> String {
        let mut stats = length.to_owned();
        if let Some(climb) = climb {
            stats.push_str(&format!(" · {} {climb}", locale.t("routes.community.ascent")));
        }
        let words = self.description.split_whitespace().collect::<Vec<_>>().join(" ");
        let limit = 156usize.saturating_sub(stats.chars().count());
        let mut excerpt: String = words.chars().take(limit).collect();
        if words.chars().count() > limit {
            excerpt.push('…');
        }
        if excerpt.is_empty() {
            stats
        } else {
            format!("{excerpt} · {stats}")
        }
    }

    /// Fit the same distance samples as the interactive profile into a fixed drawing, including flat walks.
    fn profile(&self, locale: Locale) -> Option<Value> {
        let samples = route_profile(&self.line.as_ref()?.0, self.distance.round(), self.returning);
        let low = samples.iter().map(|s| s[1]).reduce(f64::min)?;
        let high = samples.iter().map(|s| s[1]).reduce(f64::max)?;
        let points = samples
            .iter()
            .map(|[at, height]| {
                let x = at / self.distance.round() * 600.;
                let y = 120. - (height - low) / (high - low).max(1.) * 110.;
                format!("{x:.1},{y:.1}")
            })
            .collect::<Vec<_>>()
            .join(" ");
        Some(json!({"points":points, "low":metres(locale,low), "high":metres(locale,high)}))
    }
}

fn activity_name(locale: Locale, activity: &str) -> String {
    if activity == "walking" {
        locale.t("route_page.hike").to_owned()
    } else {
        locale.t(&format!("routes.activity.{activity}")).to_owned()
    }
}

fn distance(locale: Locale, length: f64) -> String {
    if length < 1000. {
        return metres(locale, length);
    }
    let mut value = format!("{:.1}", length / 1000.);
    if locale != Locale::En {
        value = value.replace('.', ",");
    }
    locale.t("units.kilometres").replace("{value}", &value)
}

fn metres(locale: Locale, n: f64) -> String {
    locale.t("units.metres").replace("{value}", &format!("{n:.0}"))
}

fn duration(locale: Locale, seconds: i64) -> String {
    let minutes = (seconds + 30) / 60;
    if minutes == 0 {
        return locale
            .t("units.duration_seconds")
            .replace("{seconds}", &seconds.to_string());
    }
    if minutes < 60 {
        return locale
            .t("units.duration_minutes")
            .replace("{minutes}", &minutes.to_string());
    }
    locale
        .t("units.duration_hours")
        .replace("{hours}", &(minutes / 60).to_string())
        .replace("{minutes}", &(minutes % 60).to_string())
}
