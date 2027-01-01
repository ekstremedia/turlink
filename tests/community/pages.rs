//! Publication, redirects, search visibility and notification before the directory opens.
use app::mail::RouteSearchNotice;
use app::support::{Locale, map_link};
use laravel::mail;
use laravel::str::Uuid;

use super::*;

fn code(id: &str) -> String {
    map_link::code(Uuid::parse_str(id).unwrap())
}

fn detailed() -> Value {
    let mut draft = submission();
    draft["route"]["description"] = json!(
        "Take the footpath past the old bridge. Continue over the ridge and turn left at the fork to reach the viewpoint overlooking the valley."
    );
    draft["locale"] = json!("en");
    draft
}

#[laravel::test]
async fn the_route_is_readable_in_every_language_with_one_address_for_search(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?;
    let user = owner.id();
    let (id, version) = approve_draft(&site, &owner, detailed()).await?;
    let code = code(&id);
    let path = format!("/ruter/granlia-{code}");
    let picture = format!("/ruter/{code}/kart.png");
    let photo = db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,edition,image,thumbnail)
         VALUES ({user},'route',{id}::uuid,'community',{version}::bigint,''::bytea,''::bytea) RETURNING id::text"
    )
    .scalar::<String>()
    .await?
    .unwrap();
    let named = db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,edition,image,thumbnail,description,review_locale)
         VALUES ({user},'route',{id}::uuid,'community',{version}::bigint,''::bytea,''::bytea,'A \"bridge\" <here>','en')
         RETURNING id::text"
    )
    .scalar::<String>()
    .await?
    .unwrap();
    let canonical = Locale::En.url(&path);
    for locale in Locale::ALL {
        let page = locale.path(&path);
        app.get(locale.path("/om"))
            .await
            .assert_see_html(&format!("href=\"{}\"", locale.path("/ruter")));
        app.get(locale.path("/ruter"))
            .await
            .assert_ok()
            .assert_see_html(&format!("href=\"{page}\""))
            // A title is read aloud in the language it was written in, whatever the page is in.
            .assert_see_html(r#"<strong lang="en">"#);
        app.get(locale.path(&format!("/ruter/old-title-{code}")))
            .await
            .assert_status(301)
            .assert_header("location", &page);
        let response = app.get(&page).await;
        response
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header("cache-control", "public, no-cache");
        response
            .assert_head()
            .link("canonical", &canonical)
            .missing("robots")
            .schema("BreadcrumbList")
            .schema("TouristTrip");
        let html = response.text();
        let title = html.split_once("<title>").unwrap().1.split_once("</title>").unwrap().0;
        assert!(
            title.contains("Granlia") && title.contains("North") && title.contains(locale.t("route_page.hike")),
            "{title}"
        );
        let body = html.split_once("<body>").unwrap().1;
        for text in [
            "<h1 lang=\"en\">Granlia</h1>",
            "Take the footpath",
            "Near bridge",
            "North",
            locale.t("routes.grade.medium"),
            locale.t("routes.community.ascent"),
            locale.t("routes.community.time"),
            "CC-BY-4.0",
            "walker_api",
            &picture,
            "<polyline",
            &format!("/api/routes/photos/{photo}/thumbnail"),
            &format!("/api/routes/photos/{named}/thumbnail"),
            "lang=\"en\" alt=\"A &quot;bridge&quot; &lt;here&gt;\"",
            &format!("{}?r={id}", locale.path(map_link::BROWSER_MAP)),
        ] {
            assert!(body.contains(text), "Missing {text} on {page}");
        }
        assert!(!html.contains("2025-12") && !html.contains("walked_on") && !html.contains("trip_id"));
        assert!(html.contains(&format!("https://turlink.no{picture}")));
        app.get(&page)
            .header("if-none-match", response.header("etag").unwrap())
            .await
            .assert_status(304);
    }
    let xml = app.get("/sitemap.xml").await.text();
    assert_eq!(xml.matches(&code).count(), 1);
    assert!(xml.contains(&format!("<loc>{canonical}</loc>")));
    let image = app.get(&picture).await;
    image
        .assert_ok()
        .assert_header("content-type", "image/png")
        .assert_header_missing("set-cookie");
    assert!(image.bytes().starts_with(b"\x89PNG"));
    Ok(())
}

#[laravel::test]
async fn anonymous_and_thin_routes_keep_their_privacy_and_escape_every_context(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("incognito").await?;
    let mut draft = submission();
    draft["show_author"] = json!(false);
    draft["route"]["title"] = json!("Åsen </script><img onerror=attack>");
    draft["route"]["description"] = json!(format!("{}{}", "a".repeat(99), " ".repeat(50)));
    draft["route"]["places"][0]["name"] = json!("</script><script>attack()</script>");
    draft["route"]["places"][0]["note"] = json!("<iframe>unsafe</iframe>");
    draft["duration_s"] = Value::Null;
    draft["route"]["segments"] = json!([[[10.0, 60.0, null], [10.01, 60.01, null]]]);
    let (id, _) = approve_draft(&site, &owner, draft).await?;
    let code = code(&id);
    let page = format!("/ruter/asen-script-img-onerror-attack-{code}");
    let response = app.get(&page).await;
    response
        .assert_ok()
        .assert_see_html("noindex")
        .assert_see_html("&lt;iframe")
        .assert_dont_see_html("<iframe>")
        .assert_dont_see_html("<script>attack()")
        .assert_dont_see_html("<img onerror")
        .assert_dont_see_html("incognito")
        .assert_dont_see_html("<polyline")
        .assert_see_html(Locale::Nb.t("routes.community.anonymous"));
    app.get("/ruter").await.assert_see_html(&page);
    app.get("/sitemap.xml").await.assert_dont_see_html(&code);
    db::query!("UPDATE contributed_route_versions SET snapshot=jsonb_set(snapshot,ARRAY['description'],to_jsonb(repeat('å',100))) WHERE route_id={id}::uuid")
        .update().await?;
    app.get("/sitemap.xml").await.assert_see_html(&page);
    app.get(&page).await.assert_head().missing("robots");
    Ok(())
}

#[laravel::test]
async fn the_canonical_name_survives_percent_encoding(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?;
    let mut draft = detailed();
    draft["route"]["title"] = json!("山 – Åsen");
    let (id, _) = approve_draft(&site, &owner, draft).await?;
    let path = format!("/en/ruter/%E5%B1%B1-asen-{}", code(&id));
    app.get(&path).await.assert_ok().assert_see_html("山 – Åsen");
    app.get("/sitemap.xml").await.assert_see_html(&path);
    Ok(())
}

#[laravel::test]
async fn every_public_surface_rechecks_visibility_even_with_a_previous_etag(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?;
    let (id, _) = approve_draft(&site, &owner, detailed()).await?;
    let code = code(&id);
    let page = format!("/ruter/granlia-{code}");
    let picture = format!("/ruter/{code}/kart.png");
    let stale = format!("/ruter/stale-{code}");
    let addresses = [&page[..], &picture, "/ruter", "/sitemap.xml"];
    let mut cached = Vec::new();
    for address in addresses {
        let response = app.get(address).await;
        response.assert_ok();
        cached.push(response.header("etag").unwrap().to_owned());
    }
    for state in [
        "pending",
        "rejected",
        "withdrawn",
        "removed",
        "deleted",
        "banned",
        "unnotified",
    ] {
        let status = match state {
            "pending" | "rejected" => state,
            _ => "accepted",
        };
        db::query!("UPDATE contributed_route_versions SET status={status} WHERE route_id={id}::uuid")
            .update()
            .await?;
        db::query!(
            "UPDATE contributed_routes SET withdrawn=({state}='withdrawn'),removed=({state}='removed'),
            deleted_at=CASE WHEN {state}='deleted' THEN now() END, awaiting_search_notice=({state}='unnotified')
            WHERE id={id}::uuid"
        )
        .update()
        .await?;
        let user = owner.id();
        db::query!("UPDATE users SET banned_at=CASE WHEN {state}='banned' THEN now() END WHERE id={user}")
            .update()
            .await?;
        for (address, etag) in addresses.iter().zip(&cached) {
            let response = app.get(*address).header("if-none-match", etag.as_str()).await;
            if *address == page || *address == picture {
                response.assert_status(404);
                // The error page is there in every language, at the address it was asked for, and knows no more of it.
                assert!(!response.text().replace(*address, "").contains(&code), "{address}");
            } else {
                response.assert_ok().assert_dont_see_html(&code);
            }
        }
        app.get(&stale)
            .await
            .assert_status(404)
            .assert_header_missing("location");
    }
    for missing in ["unknown", "7n42DGM5Tflk9n8mt7Fhc8", "0000000000000000000000"] {
        app.get(format!("/ruter/{missing}")).await.assert_status(404);
        app.get(format!("/ruter/{missing}/kart.png")).await.assert_status(404);
    }
    app.get("/ruter?after=bad").await.assert_status(404);
    app.command("routes:notify-search").await.assert_exit_code(1);
    app.get(&page).await.assert_status(404);
    Ok(())
}

#[laravel::test]
async fn the_directory_links_to_the_next_page_in_the_same_language(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("hiker").await?;
    let (id, _) = approved(&site, &owner).await?;
    let user = owner.id();
    db::query!(
        "WITH added AS (
            INSERT INTO contributed_routes(id,owner_id) SELECT gen_random_uuid(),{user} FROM generate_series(1,40)
            RETURNING id
        )
        INSERT INTO contributed_route_versions(route_id,revision,snapshot,title,folded,activity,geom,preview,follow_line,status,locale,terms)
        SELECT added.id,1,snapshot,title,folded,activity,geom,preview,follow_line,status,locale,terms
          FROM added CROSS JOIN contributed_route_versions v WHERE v.route_id={id}::uuid"
    ).statement().await?;
    db::query!(
        "UPDATE contributed_routes r SET published_version=v.id FROM contributed_route_versions v WHERE v.route_id=r.id"
    )
    .update()
    .await?;
    let first = app.get("/es/ruter").await.text();
    assert_eq!(first.matches("href=\"/es/ruter/granlia-").count(), 40);
    let after = first
        .split_once("href=\"/es/ruter?after=")
        .unwrap()
        .1
        .split('"')
        .next()
        .unwrap();
    let second = app.get(format!("/es/ruter?after={after}")).await;
    second
        .assert_ok()
        .assert_see_html("noindex")
        .assert_see_html(&format!("/en/ruter?after={after}"));
    assert_eq!(second.text().matches("href=\"/es/ruter/granlia-").count(), 1);
    assert!(!second.text().contains(&format!("granlia-{after}")));
    app.get("/sitemap.xml").await.assert_dont_see_html("?after=");
    Ok(())
}

fn mail_app() -> Application {
    app::testing::configure()
        .with_envs([("MAIL_MAILER", "smtp"), ("MAIL_HOST", "127.0.0.1"), ("MAIL_PORT", "1")])
        .create()
}

#[laravel::test(app=mail_app)]
async fn one_notice_per_current_uploader_unlocks_earlier_pages_once(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let _queue = laravel::queue::fake();
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("walker").await?;
    let banned = site.person("banned").await?;
    let (id, version) = approve_draft(&site, &owner, detailed()).await?;
    approve_draft(&site, &owner, numbered(2)).await?;
    approved(&site, &banned).await?;
    let blocked = banned.id();
    db::query!("UPDATE users SET banned_at=now() WHERE id={blocked}")
        .update()
        .await?;
    db::query!("UPDATE contributed_routes SET awaiting_search_notice=true")
        .update()
        .await?;
    let path = format!("/ruter/granlia-{}", code(&id));
    let api = format!("/api/routes/{id}?revision={version}");
    app.get(&path).await.assert_status(404);
    assert!(app.get(&api).await.json()["community"].get("page").is_none());
    for _ in 0..2 {
        app.command("routes:notify-search").await.assert_successful();
        mail.assert_sent_times::<RouteSearchNotice>(1);
        mail.assert_sent_where::<RouteSearchNotice>(|notice| {
            let text = notice.text().unwrap();
            notice.has_to("walker_api@example.com")
                && text.contains("/rediger-kart#submissions")
                && text.contains(Locale::Nb.t("community.editor.withdraw"))
                && !text.contains("Granlia")
        });
        app.get(&path).await.assert_ok();
        assert_eq!(app.get(&api).await.json()["community"]["page"], path);
    }
    Ok(())
}
