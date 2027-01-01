//! The two trip pages: `/turer/{uuid}` for the owner (the `web` group: a session, never a redirect for
//! the wrong person but a `404`) and `/t/{code}` for a share code (outside the group: no session, no cookie).
//!
//! Both are Inertia pages that carry only what the server must decide (the names, the cut's size, whether the GPX is
//! allowed) and no point of the trip: the track is fetched by the browser from `GET /account/trips/{uuid}` and
//! `GET /api/shared/{code}`, the same two reads the policy already answers (`tests/sharing.rs` holds the matrix of
//! who reads what; the rows of the pages are in it too). What a withdrawn, an expired and an unknown code each answer is
//! one and the same translated page.

mod support;

use app::support::Locale;
use laravel::db;
use laravel::testing::prelude::*;
use laravel::time::ToSpan;
use serde_json::json;
use support::people::*;
use support::world::World;

/// The prefix of each language's addresses and the code it answers in.
const LANGUAGES: [(&str, &str); 4] = [("", "nb"), ("/nn", "nn"), ("/en", "en"), ("/es", "es")];

#[laravel::test]
async fn the_owner_opens_the_trip_page_in_every_language_and_no_cache_may_keep_it(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let ended = site.ended_walk(&owner, 30).await;
    site.patch(&owner, &format!("/trips/{ended}"), json!({ "name": "Storetoppen" }))
        .await
        .assert_ok();
    let running = site.running_walk(&owner, 30).await;

    for (prefix, lang) in LANGUAGES {
        let page = app.get(format!("{prefix}/turer/{ended}")).acting_as(&owner.user).await;
        page.assert_ok()
            .assert_header_contains("cache-control", "private")
            .assert_header_contains("cache-control", "no-store")
            // The trip's id is in the address: it stays out of the `Referer` of what the page asks for
            // (`routes::web`, `keep_private`).
            .assert_header("referrer-policy", "no-referrer")
            // The trip is private to its owner: a search engine keeps nothing of it.
            .assert_header_contains("x-robots-tag", "noindex")
            .assert_see(r#"name="robots""#);
        page.assert_inertia()
            .component("Trip")
            .equals("locale", lang)
            .equals("viewerId", owner.id())
            .equals(
                "trip",
                json!({ "uuid": ended, "name": "Storetoppen", "ended": true, "inStats": true }),
            )
            .has("tilesUrl")
            // The language switcher goes straight to the trip's own page in the other language.
            .equals("languages.0.href", format!("/turer/{ended}"))
            .equals("languages.2.href", format!("/en/turer/{ended}"))
            .has("messages");
        // The page carries no point and no number of the trip: the browser reads them from the account's own route.
        assert!(
            !page.text().contains(&lat_of(3).to_string()),
            "{prefix}: a latitude of the trip is in the page"
        );

        // A trip that is still being recorded opens too (the owner reads all of it), and says it has not ended: the
        // share button is not offered for it.
        app.get(format!("{prefix}/turer/{running}"))
            .acting_as(&owner.user)
            .await
            .assert_ok()
            .assert_inertia()
            .component("Trip")
            .equals("trip.ended", false);
    }

    Ok(())
}

#[laravel::test]
async fn a_guest_is_sent_to_the_login_page_of_the_language_and_sees_nothing_of_the_trip(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, 30).await;

    for (prefix, _) in LANGUAGES {
        app.get(format!("{prefix}/turer/{uuid}"))
            .await
            .assert_redirect_to(format!("{prefix}/logg-inn"));
    }

    Ok(())
}

#[laravel::test]
async fn nobody_but_the_owner_opens_the_trip_page_and_every_refusal_is_the_same_404(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let world = World::build(&site).await?;
    let never = laravel::str::uuid().to_string();

    // A friend a trip is shared with reads the cut trip on the JSON routes, and still has no page of the owner's. Each
    // refusal is the page of a trip that was never there, to the byte (the address it names apart).
    for (who, label) in [
        (&world.f1, "a friend it is shared with"),
        (&world.f2, "a friend covered by the share with everyone"),
        (&world.former, "a former friend"),
        (&world.blocked, "a blocked account"),
        (&world.stranger, "a stranger"),
    ] {
        let nothing = app.get(format!("/turer/{never}")).acting_as(&who.user).await;
        assert_eq!(nothing.status().as_u16(), 404, "{label}");
        nothing
            .assert_header("referrer-policy", "no-referrer")
            .assert_header_contains("cache-control", "no-store");
        nothing.assert_inertia().component("Error").equals("error.status", 404);

        for trip in [&world.a, &world.b] {
            let page = app.get(format!("/turer/{trip}")).acting_as(&who.user).await;
            assert_eq!(page.status().as_u16(), 404, "{label}");
            assert_eq!(
                page.text().replace(trip.as_str(), "TRIP"),
                nothing.text().replace(&never, "TRIP"),
                "{label}: another account's trip is no different from none"
            );
        }
    }
    // A text that is not a uuid is the same refusal.
    for text in ["nope", "12345", "0b6f9a1e-5c3d-4e7a-9b21-7d4c8e2f1a6"] {
        let page = app.get(format!("/turer/{text}")).acting_as(&world.owner.user).await;
        assert_eq!(page.status().as_u16(), 404, "{text}");
    }
    // And a code is not a way in to the owner's page.
    let by_code = app
        .get(format!("/turer/{}", world.link))
        .acting_as(&world.stranger.user)
        .await;
    assert_eq!(by_code.status().as_u16(), 404);

    // The owner opens both.
    for trip in [&world.a, &world.b] {
        app.get(format!("/turer/{trip}"))
            .acting_as(&world.owner.user)
            .await
            .assert_ok();
    }

    Ok(())
}

#[laravel::test]
async fn a_deleted_trip_has_no_page(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, 30).await;
    app.get(format!("/turer/{uuid}"))
        .acting_as(&owner.user)
        .await
        .assert_ok();

    site.delete(&owner, &format!("/trips/{uuid}")).await.assert_status(204);

    assert_eq!(
        app.get(format!("/turer/{uuid}"))
            .acting_as(&owner.user)
            .await
            .status()
            .as_u16(),
        404
    );

    Ok(())
}

#[laravel::test]
async fn the_page_of_a_code_is_the_vue_page_with_what_the_server_decides_and_no_point(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;

    for (prefix, lang) in LANGUAGES {
        let page = site.page(&format!("{prefix}/t/{}", world.link)).await;
        page.assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_contains("x-robots-tag", "noindex")
            // The code is in the address: it must not travel in a `Referer` to the tile host the page's map asks, or to the
            // site's own logs.
            .assert_header_contains("referrer-policy", "no-referrer")
            .assert_header_contains("cache-control", "private")
            .assert_header_contains("cache-control", "no-store");
        page.assert_inertia()
            .component("SharedTrip")
            .equals("locale", lang)
            .equals("code", world.link.as_str())
            .equals("trip.owner", world.owner.user.name.as_str())
            .equals("trip.hidden_m", 200)
            .equals("trip.gpx", true)
            .equals("trip.too_short", false)
            // The page asks while it is open whether a link still reads, and takes the trip away when it does not.
            .equals("trip.own_view", false)
            .has("tilesUrl")
            .has("languages")
            .has("messages");
        // What the page says when a part of it is lost on the way, also for a trip without stops of its own.
        let messages = page.assert_inertia().page().props["messages"].clone();
        for key in ["share.page.failed", "trip.page.retry", "trip.story.failed"] {
            assert!(messages[key].is_string(), "{prefix}: {key}");
        }
        assert!(messages["trip.story.parking"].is_null(), "{prefix}");
        // The sharer's name and nothing else of them: no username, no email.
        assert!(!page.text().contains(&world.owner.user.email), "{prefix}");
        assert!(!page.text().contains(world.owner.username()), "{prefix}");
        // Not a point of the trip, hidden or not: the browser reads the cut track from the code's own route.
        // (Not point 0: its latitude is the whole number 60, which any random code or id may contain by chance. The page has no
        // column named for a coordinate at all.)
        assert!(
            !page.text().contains("\"lat\"") && !page.text().contains("\"lon\""),
            "{prefix}"
        );
        for index in [1, 50, 150] {
            assert!(
                !page.text().contains(&lat_of(index).to_string()),
                "{prefix}: point {index}"
            );
        }
    }

    // The link that hides more and has no GPX, and the view code that hides nothing.
    site.page(&format!("/t/{}", world.day_link))
        .await
        .assert_inertia()
        .equals("trip.hidden_m", 500)
        .equals("trip.gpx", false);
    site.page(&format!("/t/{}", world.view))
        .await
        .assert_inertia()
        .equals("trip.hidden_m", 0)
        .equals("trip.gpx", false)
        // The owner's own trip in an app stays on the screen when the ten minutes of the code are over.
        .equals("trip.own_view", true);

    Ok(())
}

#[laravel::test]
async fn an_expired_a_withdrawn_and_an_unknown_code_answer_one_translated_page_in_every_language(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let world = World::build(&site).await?;
    let unknown = "U".repeat(22);

    // The one-day link is good now, and two days later it is as dead as a code that never was.
    site.page(&format!("/t/{}", world.day_link)).await.assert_ok();
    app.travel(2.days());

    for (prefix, lang) in LANGUAGES {
        let never = site.page(&format!("{prefix}/t/{unknown}")).await;
        assert_eq!(never.status().as_u16(), 404, "{prefix}");
        never
            .assert_see(&format!("lang=\"{lang}\""))
            .assert_see("id=\"shared-unavailable\"")
            .assert_see(r#"href="/es/t/unavailable""#)
            .assert_see("class=\"walk-contours\"")
            .assert_see("id=\"heart\"")
            .assert_header_missing("set-cookie")
            .assert_header_contains("x-robots-tag", "noindex")
            .assert_header_contains("referrer-policy", "no-referrer")
            .assert_header_contains("cache-control", "no-store");

        assert!(!never.text().contains(&unknown));

        for (what, code) in [
            ("expired", &world.day_link),
            ("withdrawn", &world.withdrawn),
            ("a view code past its ten minutes", &world.view),
        ] {
            let dead = site.page(&format!("{prefix}/t/{code}")).await;
            assert_eq!(dead.status().as_u16(), 404, "{prefix} {what}");
            assert_eq!(dead.text(), never.text(), "{prefix}: {what} says nothing of why");
            dead.assert_header_missing("set-cookie")
                .assert_header_contains("x-robots-tag", "noindex");
        }
    }

    Ok(())
}

#[laravel::test]
async fn a_trip_the_cut_leaves_nothing_of_is_said_to_be_too_short_by_the_server(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("mari").await?;
    // Two points, a few metres: both ends of 200 m are all of it.
    let uuid = site.ended_walk(&owner, 2).await;
    let made = site
        .post(
            &owner,
            &format!("/trips/{uuid}/shares"),
            json!({ "kind": "link", "hide_ends_m": 200 }),
        )
        .await;
    made.assert_status(201);
    let code = made.json()["shares"][0]["code"].as_str().unwrap().to_owned();

    site.page(&format!("/t/{code}"))
        .await
        .assert_ok()
        .assert_inertia()
        .component("SharedTrip")
        .equals("trip.too_short", true);

    Ok(())
}

/// A trip the server holds is a recorded track, so neither of its pages can show what only a drawn route says
/// (`DRAWN_ROUTE_TEXTS` in `trip_pages.rs`; `tests/unit/server-trip.test.ts` pins that the track never opens as one). The
/// GPX tool, where one draws, is still sent them.
#[laravel::test]
async fn the_trip_pages_send_no_text_of_a_drawn_route(app: Application) -> laravel::Result<()> {
    const DRAWN: [&str; 3] = [
        "gpx.graph.computed_drawn",
        "gpx.graph.no_heights_drawn",
        "gpx.totals.heading_planned",
    ];
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, 30).await;
    let made = site
        .post(&owner, &format!("/trips/{uuid}/shares"), json!({ "kind": "link" }))
        .await;
    let code = made.json()["shares"][0]["code"].as_str().unwrap().to_owned();

    for (prefix, _) in LANGUAGES {
        let owned = app.get(format!("{prefix}/turer/{uuid}")).acting_as(&owner.user).await;
        owned.assert_ok();
        let shared = site.page(&format!("{prefix}/t/{code}")).await;
        shared.assert_ok();
        let tool = site.page(&format!("{prefix}/rediger-kart")).await;
        tool.assert_ok();

        for key in DRAWN {
            assert!(!owned.text().contains(key), "{prefix}: the owner's page sends {key}");
            assert!(!shared.text().contains(key), "{prefix}: the code's page sends {key}");
            assert!(tool.text().contains(key), "{prefix}: the GPX tool lost {key}");
        }
        // Their neighbours of the same prefixes are still there.
        for page in [owned.text(), shared.text()] {
            assert!(page.contains("gpx.graph.no_heights") && page.contains("gpx.totals.heading"));
        }
    }

    Ok(())
}

/// The size of each trip page's document in each language. A pin is what was measured plus about 0.5 %, so a bigger
/// number is a decision with its reason here, never drift (`docs/performance.md`, "The size pins"). What is in them: the
/// shell with the build's asset tags and the head, the language switcher's links, the page's few props (names, the uuid
/// or the code, the hidden metres) and **the texts a read-only trip view shows**: `gpx.details.`, `.graph.`, `.totals.`,
/// `.places.`, `.map.`, `.trip.` and `.speed_style.`, the units, `share.sheet.` (the owner's page only: the sheet is its
/// dialog) or `share.page.` (the code's page), the page's own `trip.page.` and the three `nav.` texts of its bar. The
/// editor's, the kept copy's, the export's and the file picker's texts are not sent: the whole `gpx.` family is about
/// 16.7 kB in Bokmål and these pages carry about a quarter of it (`tests/components/TripPages.test.ts` mounts each page
/// with exactly what is sent and fails on a text it asks for that is not).
///
/// The owner's page is the larger: it carries the share sheet's texts, the statistics choice and the summary after a
/// walk. The code's page has the card its link is posted with (title, text and picture, in the tags and in the page's
/// data), and a stylesheet of its own, whose rules must be there before the trip view's chunk (which a track that is all
/// hidden end never fetches).
#[laravel::test]
async fn the_trip_pages_stay_small_in_every_language(app: Application) -> laravel::Result<()> {
    // Both pages carry the retry and failure messages for the view and story, even when the view never loads.
    // Measured after `npm run build`: 17,739 / 17,736 / 17,664 / 18,750 bytes for the owner's page and
    // 10,872 / 10,876 / 10,938 / 11,471 for the code's; each pin is that and half a per cent.
    // Both were some 400 bytes less. They grew by the names of the buttons that move, turn and zoom the map (`map.pad.`,
    // `map.tools.zoom_`), and the owner's page also by what is said of a missing name, of a place and of a link that is withdrawn.
    const PINS: [(&str, usize, usize); 4] = [
        ("", 17_828, 10_926),
        ("/nn", 17_825, 10_930),
        ("/en", 17_752, 10_992),
        ("/es", 18_844, 11_528),
    ];
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, 30).await;
    site.patch(&owner, &format!("/trips/{uuid}"), json!({ "name": "Storetoppen" }))
        .await
        .assert_ok();
    let made = site
        .post(&owner, &format!("/trips/{uuid}/shares"), json!({ "kind": "link" }))
        .await;
    let code = made.json()["shares"][0]["code"].as_str().unwrap().to_owned();

    let mut sizes = Vec::new();
    for (prefix, owner_pin, code_pin) in PINS {
        let owned = app.get(format!("{prefix}/turer/{uuid}")).acting_as(&owner.user).await;
        owned.assert_ok();
        let shared = site.page(&format!("{prefix}/t/{code}")).await;
        shared.assert_ok();
        sizes.push((prefix, owned.text().len(), owner_pin, shared.text().len(), code_pin));
    }

    assert!(
        sizes
            .iter()
            .all(|(_, owned, owner_pin, shared, code_pin)| owned < owner_pin && shared < code_pin),
        "the documents are {sizes:?} bytes (prefix, owner's page, its pin, code's page, its pin)"
    );

    Ok(())
}

#[laravel::test]
async fn the_trip_pages_of_the_four_languages_name_themselves_in_the_head(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("mari").await?;
    let uuid = site.ended_walk(&owner, 30).await;
    site.patch(
        &owner,
        &format!("/trips/{uuid}"),
        json!({ "name": "Over <Storetoppen>" }),
    )
    .await
    .assert_ok();
    let made = site
        .post(&owner, &format!("/trips/{uuid}/shares"), json!({ "kind": "link" }))
        .await;
    let code = made.json()["shares"][0]["code"].as_str().unwrap().to_owned();

    for (prefix, lang) in LANGUAGES {
        // The walk's name tells the owner's open walks apart. It is nobody else's to read in a tab or a history.
        let owned = app.get(format!("{prefix}/turer/{uuid}")).acting_as(&owner.user).await;
        owned.assert_see_html(&format!(r#"<html lang="{lang}" data-theme="dark">"#));
        owned.assert_see_html("<title data-inertia=\"title\">Over &lt;Storetoppen&gt; · TurLink</title>");
        let shared = site.page(&format!("{prefix}/t/{code}")).await;
        shared.assert_see_html(&format!(r#"<html lang="{lang}" data-theme="dark">"#));
        let title = Locale::from_code(lang).unwrap().t("share.page.title");
        shared.assert_see_html(&format!("<title data-inertia=\"title\">{title} · TurLink</title>"));
    }

    // Without a name it says what it is.
    db::query!("UPDATE trips SET name = NULL WHERE uuid = {uuid}::uuid")
        .update()
        .await?;
    app.get(format!("/en/turer/{uuid}"))
        .acting_as(&owner.user)
        .await
        .assert_see_html("<title data-inertia=\"title\">Trip · TurLink</title>");

    Ok(())
}

/// A walk editor loads just its words. The public catalogue contains no owner or drawing data.
#[laravel::test]
async fn walk_tools_have_their_own_cacheable_texts(app: Application) -> laravel::Result<()> {
    for (prefix, code) in LANGUAGES {
        let url = format!("{prefix}/map/walk-edit-texts");
        let response = app.get(url.clone()).await;
        response
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_contains("cache-control", "public")
            .assert_header_present("etag");
        let words = response.json();
        let all: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(format!("lang/{code}.json")).unwrap()).unwrap();
        for key in [
            "walk.edit.save",
            "walk.edit.pick",
            "walk.edit.apply_first",
            "walk.edit.flat",
            "gpx.edit.tool.select",
            "gpx.edit.tool.translate",
            "walk.edit.translate",
            "gpx.edit.trim_end",
            "gpx.edit.undo",
            "gpx.edit.step_change",
            "gpx.edit.nudge.north",
            "gpx.edit.done.nudge",
            "gpx.edit.direction.west",
        ] {
            assert!(words[key].is_string());
            assert_eq!(words[key], all[key]);
        }
        assert!(words.get("gpx.edit.tool.draw").is_none());
        assert!(words.get("gpx.edit.tool.freehand").is_none());
        // 300 bytes more than before the keys and the buttons that move a point, and what is said when it has moved.
        assert!(response.text().len() < 3100);
    }
    Ok(())
}
