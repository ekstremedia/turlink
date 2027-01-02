//! Public read-only REST API v1 on `api.turlink.no` (`api.localhost` in tests) and its developer pages.
//!
//! Covers all five `/v1/*` endpoints, filtering, cursor pagination + RFC 8288 `Link`, RFC 7946 GeoJSON,
//! GPX 1.1 metadata/credit, RFC 9457 `application/problem+json` errors, `ETag`/`304`, rate limiting (`429`),
//! scoped `GET`-only CORS, host isolation, privacy/moderation (pending, withdrawn, banned, anonymous, no `place`,
//! no `photos`), suspended route refusal (`409`), OpenAPI 3.2.1 contract verification, and the localized
//! developer pages + crawler discovery files.

mod support;
#[path = "support/trails.rs"]
#[allow(dead_code)]
mod trails;

use std::fs;

use app::http::handlers::api::v1::openapi::OPENAPI_JSON;
use app::support::Locale;
use app::support::route_catalogue::closing::suspend_route;
use app::support::route_catalogue::derive::derive;
use app::support::route_catalogue::draw::Ceilings;
use app::support::route_catalogue::gates::Gates;
use app::support::route_catalogue::publish::{self, Verdict};
use app::support::route_catalogue::stage::stage;
use app::support::route_catalogue::{Limits, SOURCE, Source};
use laravel::db;
use laravel::http::Method;
use laravel::str::Uuid;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use support::people::{Mount, Person, Site};
use trails::{CYCLE, FOOT, OTHER, SKI, on, zipped};

/// Sends a GET request to the public API host (`api.localhost`).
async fn api_get(app: &Application, path: &str) -> TestResponse {
    app.get(path).header("host", "api.localhost").await
}

/// Stages, derives and publishes a small synthetic Turrutebasen catalogue around Oslo (UTM33 ~262000, 6650000 -> ~10.74, 59.91).
async fn publish_synthetic_catalogue() -> laravel::Result<Vec<Uuid>> {
    let mut trail_a = on(FOOT, 1);
    trail_a.name = "Skogstien";
    trail_a.grade = "G";
    trail_a.course = vec![[262_100, 6_650_000], [262_400, 6_650_300], [262_900, 6_650_700]];

    let mut trail_b = on(SKI, 2);
    trail_b.name = "Vinterløypa";
    trail_b.grade = "R";
    trail_b.course = vec![[263_000, 6_650_000], [263_500, 6_650_500], [264_000, 6_651_000]];

    let mut trail_c = on(CYCLE, 3);
    trail_c.name = "Sykkelveien";
    trail_c.grade = "B";
    trail_c.course = vec![[280_000, 6_670_000], [280_500, 6_670_400]];

    let mut trail_d = on(OTHER, 4);
    trail_d.name = "Padleruta";
    trail_d.course = vec![[281_000, 6_670_000], [281_500, 6_670_400]];

    let dir = tempfile::tempdir()?;
    let archive = dir.path().join("synthetic.zip");
    fs::write(&archive, zipped(&[trail_a, trail_b, trail_c, trail_d]))?;

    let staged = stage(Source::File(archive), dir.path(), Limits::default(), None).await?;
    derive(staged.generation_id, Ceilings::default()).await?;
    let overridden = ["first_publication".to_owned()];
    let verdict = publish::publish(
        staged.generation_id,
        &overridden,
        "test-public-api",
        &Gates::default(),
        laravel::now().timestamp(),
    )
    .await?;
    assert!(
        matches!(verdict, Verdict::Published { .. }),
        "expected synthetic catalogue to publish, got {verdict:?}"
    );

    let ids = db::query!(
        "SELECT i.public_id
           FROM route_groups g
           JOIN route_identities i ON i.id = g.identity_id
          WHERE g.generation_id = (SELECT p.generation_id FROM route_publication_pointer h
                                     JOIN route_publications p ON p.id = h.publication_id
                                    WHERE h.source = {SOURCE})
          ORDER BY g.id"
    )
    .select_as::<Uuid>()
    .await?;
    assert_eq!(ids.len(), 4);
    Ok(ids)
}

fn walker_draft(title: &str, grade: &str, licence: &str, show_author: bool) -> Value {
    json!({
        "route": {
            "title": title,
            "description": "Synthetic ridge walk with pine views.",
            "source": "drawing",
            "segments": [[[10.74, 59.91, 180.0], [10.745, 59.915, 220.0], [10.752, 59.92, 260.0]]],
            "places": [{"kind": "parking", "name": "Toppen", "note": "Wide vista", "lon": 10.752, "lat": 59.92}]
        },
        "activity": "walking",
        "grade": grade,
        "finish": "one_way",
        "months": [6, 7],
        "suitable": ["children"],
        "access": "Bus",
        "show_author": show_author,
        "month": null,
        "walked_on": "2026-06-14",
        "duration_s": 1800,
        "licence": licence,
        "changes": "",
        "accepted": true,
        "walked": true,
        "locale": "nb",
        "terms": "2026-12-26-v2"
    })
}

async fn submit_and_approve(site: &Site<'_>, owner: &Person, draft: Value) -> laravel::Result<Uuid> {
    let sent = site.post(owner, "/contributed-routes", draft).await;
    sent.assert_ok();
    let id = sent.json()["id"].as_str().expect("route uuid").to_owned();
    db::query!("UPDATE contributed_route_versions SET status='accepted' WHERE route_id={id}::uuid")
        .statement()
        .await?;
    db::query!("UPDATE contributed_routes SET published_version=latest_version WHERE id={id}::uuid")
        .statement()
        .await?;
    Ok(Uuid::parse_str(&id).expect("uuid"))
}

/// Verifies a live JSON object has every required field declared by `schema_name` in `resources/openapi/v1.json`.
fn assert_matches_openapi_schema(spec: &Value, schema_name: &str, value: &Value) {
    let schema = &spec["components"]["schemas"][schema_name];
    let obj = value
        .as_object()
        .unwrap_or_else(|| panic!("{schema_name}: expected object, got {value}"));
    if let Some(required) = schema["required"].as_array() {
        for key in required {
            let key = key.as_str().expect("required key");
            assert!(
                obj.contains_key(key),
                "{schema_name} missing required key `{key}` in {value}"
            );
        }
    }
    if let Some(properties) = schema["properties"].as_object() {
        for key in obj.keys() {
            assert!(
                properties.contains_key(key),
                "{schema_name} returned undocumented key `{key}`"
            );
        }
    }
}

#[laravel::test]
async fn endpoints_serve_mixed_routes_with_filters_paging_credits_geojson_and_gpx(
    app: Application,
) -> laravel::Result<()> {
    let spec: Value = serde_json::from_str(OPENAPI_JSON)?;
    let catalogue_ids = publish_synthetic_catalogue().await?;
    let site = Site::on(&app, Mount::Api);
    let walker = site.person("sigrid").await?;
    let walker_ccby =
        submit_and_approve(&site, &walker, walker_draft("Fjellrunden", "medium", "CC-BY-4.0", true)).await?;
    let walker_cc0 = submit_and_approve(&site, &walker, walker_draft("Skogsløypa", "easy", "CC0", false)).await?;

    // 1. List with bbox mixes catalogue + walkers, every route carrying its own credit, no internal map fields.
    let list = api_get(&app, "/v1/routes?bbox=10.6,59.85,10.9,60.0&limit=2").await;
    list.assert_ok()
        .assert_header_missing("set-cookie")
        .assert_header_present("etag")
        .assert_header_present("link")
        .assert_header("cache-control", "public, max-age=60");
    let body = list.json();
    assert_matches_openapi_schema(&spec, "RouteList", &body);
    assert_eq!(body["total"], 4);
    assert_eq!(body["routes"].as_array().unwrap().len(), 2);
    let cursor = body["next_cursor"].as_str().expect("next_cursor");
    assert!(list.header("link").unwrap().contains("rel=\"next\""));
    for route in body["routes"].as_array().unwrap() {
        assert_matches_openapi_schema(&spec, "RouteSummary", route);
        assert_matches_openapi_schema(&spec, "Credit", &route["credit"]);
        assert_matches_openapi_schema(&spec, "RouteLinks", &route["links"]);
        assert!(route.get("place").is_none());
        assert!(route.get("drawing").is_none());
        assert!(route.get("marker").is_none());
        assert!(route.get("part").is_none());
        assert!(route.get("photos").is_none());
    }

    // 2. Follow cursor to page 2 (no duplicates, complete set).
    let page2 = api_get(
        &app,
        &format!("/v1/routes?bbox=10.6,59.85,10.9,60.0&limit=2&cursor={cursor}"),
    )
    .await;
    page2.assert_ok().assert_header_missing("link");
    let body2 = page2.json();
    assert_eq!(body2["routes"].as_array().unwrap().len(), 2);
    assert!(body2.get("next_cursor").is_none());

    // 3. Conditional GET returns 304 Not Modified with empty body.
    let etag = list.header("etag").unwrap();
    let not_modified = app
        .get("/v1/routes?bbox=10.6,59.85,10.9,60.0&limit=2")
        .header("host", "api.localhost")
        .header("if-none-match", etag)
        .await;
    not_modified.assert_status(304);
    assert!(not_modified.text().is_empty());

    // 4. Filter by source, activity, grade and q.
    let only_ski = api_get(
        &app,
        "/v1/routes?bbox=10.6,59.85,10.9,60.0&activity=skiing&grade=demanding",
    )
    .await;
    only_ski.assert_ok();
    assert_eq!(only_ski.json()["total"], 1);
    assert_eq!(only_ski.json()["routes"][0]["name"], "Vinterløypa");

    let by_name = api_get(&app, "/v1/routes?q=Fjellrunden").await;
    by_name.assert_ok();
    assert_eq!(by_name.json()["total"], 1);
    assert_eq!(by_name.json()["routes"][0]["id"], walker_ccby.to_string());

    let only_walkers = api_get(&app, "/v1/routes?source=walkers&grade=easy").await;
    only_walkers.assert_ok();
    assert_eq!(only_walkers.json()["total"], 1);
    assert_eq!(only_walkers.json()["routes"][0]["id"], walker_cc0.to_string());
    assert_eq!(only_walkers.json()["routes"][0]["credit"]["attribution"], "Anonymous");
    assert_eq!(only_walkers.json()["routes"][0]["credit"]["licence"], "CC0-1.0");

    // 5. Route detail (walker + catalogue).
    let walker_name = walker.user.username.as_str();
    let detail_w = api_get(&app, &format!("/v1/routes/{walker_ccby}")).await;
    detail_w.assert_ok().assert_header_present("etag");
    let dw = detail_w.json();
    assert_matches_openapi_schema(&spec, "RouteDetail", &dw);
    assert_eq!(dw["name"], "Fjellrunden");
    assert_eq!(dw["description"], "Synthetic ridge walk with pine views.");
    assert_eq!(dw["credit"]["attribution"], walker_name);
    assert_eq!(dw["credit"]["licence"], "CC-BY-4.0");

    let detail_c = api_get(&app, &format!("/v1/routes/{}", catalogue_ids[0])).await;
    detail_c
        .assert_ok()
        .assert_header("cache-control", "public, max-age=300");
    let dc = detail_c.json();
    assert_matches_openapi_schema(&spec, "RouteDetail", &dc);
    assert_eq!(dc["credit"]["attribution"], "© Kartverket");
    assert_eq!(dc["credit"]["licence"], "CC-BY-4.0");
    assert_eq!(dc["credit"]["changes"], "Processed by TurLink");

    // 6. Geometry (RFC 7946 application/geo+json, longitude first, credit in properties).
    let geo = api_get(&app, &format!("/v1/routes/{walker_ccby}/geometry")).await;
    geo.assert_ok()
        .assert_header("content-type", "application/geo+json; charset=utf-8")
        .assert_header_present("etag");
    let gj = geo.json();
    assert_matches_openapi_schema(&spec, "GeoJsonFeature", &gj);
    assert_matches_openapi_schema(&spec, "GeoJsonProperties", &gj["properties"]);
    assert_eq!(gj["type"], "Feature");
    assert_eq!(gj["geometry"]["type"], "LineString");
    let first_pt = &gj["geometry"]["coordinates"][0];
    assert!(first_pt[0].as_f64().unwrap() < 20.0, "longitude first: {first_pt}");
    assert!(first_pt[1].as_f64().unwrap() > 55.0, "latitude second: {first_pt}");
    assert_eq!(gj["properties"]["credit"]["attribution"], walker_name);

    // 7. GPX 1.1 with credit & licence metadata (both walker and Kartverket).
    for (id, expected_attr, expected_licence) in [
        (walker_ccby, walker_name, "https://creativecommons.org/licenses/by/4.0/"),
        (
            catalogue_ids[0],
            "© Kartverket",
            "https://creativecommons.org/licenses/by/4.0/",
        ),
    ] {
        let gpx = api_get(&app, &format!("/v1/routes/{id}/gpx")).await;
        gpx.assert_ok()
            .assert_header("content-type", "application/gpx+xml; charset=utf-8")
            .assert_header_present("content-disposition")
            .assert_header_present("etag");
        let xml = gpx.text();
        assert!(
            xml.contains(&format!("<author><name>{expected_attr}</name></author>")),
            "{xml}"
        );
        assert!(
            xml.contains(&format!(
                "<copyright author=\"{expected_attr}\"><license>{expected_licence}</license></copyright>"
            )),
            "{xml}"
        );
        let parsed = turlink_core::parse_gpx(xml.as_bytes()).expect("valid GPX 1.1");
        assert!(!parsed.segments.is_empty());
    }

    // 8. OpenAPI 3.2.1 endpoint.
    let oa = api_get(&app, "/v1/openapi.json").await;
    oa.assert_ok()
        .assert_header("content-type", "application/json; charset=utf-8")
        .assert_header_present("etag");
    assert_eq!(oa.json()["openapi"], "3.2.1");

    Ok(())
}

#[laravel::test]
async fn pending_withdrawn_banned_and_suspended_routes_follow_privacy_and_safety_rules(
    app: Application,
) -> laravel::Result<()> {
    let catalogue_ids = publish_synthetic_catalogue().await?;
    let site = Site::on(&app, Mount::Api);
    let alice = site.person("alice").await?;
    let bob = site.person("bob").await?;

    // Pending submission stays out completely.
    let pending_res = site
        .post(
            &alice,
            "/contributed-routes",
            walker_draft("Pending Trail", "easy", "CC-BY-4.0", true),
        )
        .await;
    pending_res.assert_ok();
    let pending_id = pending_res.json()["id"].as_str().unwrap().to_owned();
    api_get(&app, &format!("/v1/routes/{pending_id}"))
        .await
        .assert_status(404);

    // Approved then withdrawn disappears immediately.
    let withdrawn_id = submit_and_approve(
        &site,
        &alice,
        walker_draft("Withdrawn Trail", "easy", "CC-BY-4.0", true),
    )
    .await?;
    api_get(&app, &format!("/v1/routes/{withdrawn_id}")).await.assert_ok();
    db::query!("UPDATE contributed_routes SET withdrawn=true WHERE id={withdrawn_id}::uuid")
        .statement()
        .await?;
    api_get(&app, &format!("/v1/routes/{withdrawn_id}"))
        .await
        .assert_status(404);
    api_get(&app, &format!("/v1/routes/{withdrawn_id}/geometry"))
        .await
        .assert_status(404);
    api_get(&app, &format!("/v1/routes/{withdrawn_id}/gpx"))
        .await
        .assert_status(404);

    // Approved then author banned disappears immediately.
    let banned_id = submit_and_approve(
        &site,
        &bob,
        walker_draft("Banned Author Trail", "easy", "CC-BY-4.0", true),
    )
    .await?;
    api_get(&app, &format!("/v1/routes/{banned_id}")).await.assert_ok();
    let bob_id = bob.user.id;
    db::query!("UPDATE users SET banned_at=now() WHERE id={bob_id}")
        .statement()
        .await?;
    api_get(&app, &format!("/v1/routes/{banned_id}"))
        .await
        .assert_status(404);
    let list = api_get(&app, "/v1/routes?source=walkers").await.json();
    assert_eq!(list["total"], 0);

    // Suspended catalogue route: visible in detail with suspended=true, refused (409) on geometry & gpx.
    suspend_route(catalogue_ids[0], "test-suspension")
        .await
        .expect("suspended");
    let detail = api_get(&app, &format!("/v1/routes/{}", catalogue_ids[0])).await;
    detail.assert_ok();
    assert_eq!(detail.json()["suspended"], true);

    for suffix in ["geometry", "gpx"] {
        let refused = api_get(&app, &format!("/v1/routes/{}/{suffix}", catalogue_ids[0])).await;
        refused
            .assert_status(409)
            .assert_header("content-type", "application/problem+json");
        assert_eq!(refused.json()["status"], 409);
    }

    Ok(())
}

#[laravel::test]
async fn errors_cors_host_isolation_and_rate_limiting_follow_standards(app: Application) -> laravel::Result<()> {
    let spec: Value = serde_json::from_str(OPENAPI_JSON)?;
    let origin = "https://other-site.example";

    // Bad input returns RFC 9457 application/problem+json naming the field.
    for (url, expected_field) in [
        ("/v1/routes", "bbox"),
        ("/v1/routes?bbox=not-a-box", "bbox"),
        ("/v1/routes?bbox=5,59,15,65", "bbox"),
        ("/v1/routes?bbox=10.5,59.8,10.9,60.1&limit=500", "limit"),
        ("/v1/routes?bbox=10.5,59.8,10.9,60.1&activity=flying", "activity"),
        ("/v1/routes?bbox=10.5,59.8,10.9,60.1&grade=impossible", "grade"),
        ("/v1/routes?bbox=10.5,59.8,10.9,60.1&source=secret", "source"),
        ("/v1/routes?bbox=10.5,59.8,10.9,60.1&bogus=1", "bogus"),
        ("/v1/routes?source=walkers&cursor=not-a-valid-cursor", "cursor"),
    ] {
        let res = api_get(&app, url).await;
        res.assert_status(422)
            .assert_header("content-type", "application/problem+json")
            .assert_header("cache-control", "no-store");
        let problem = res.json();
        assert_matches_openapi_schema(&spec, "Problem", &problem);
        let fields: Vec<&str> = problem["errors"]
            .as_array()
            .expect("errors array")
            .iter()
            .filter_map(|e| e["field"].as_str())
            .collect();
        assert!(
            fields.contains(&expected_field),
            "{url}: expected `{expected_field}` in {fields:?}"
        );
    }

    // 404 on unknown route and unknown endpoint.
    for url in ["/v1/routes/not-a-uuid", "/v1/does-not-exist"] {
        let res = api_get(&app, url).await;
        res.assert_status(404)
            .assert_header("content-type", "application/problem+json");
        assert_matches_openapi_schema(&spec, "Problem", &res.json());
    }

    // 405 on write methods under /v1/.
    let post = app
        .post("/v1/routes")
        .header("host", "api.localhost")
        .json(json!({}))
        .await;
    post.assert_status(405)
        .assert_header("content-type", "application/problem+json")
        .assert_header("allow", "GET, HEAD");
    assert_matches_openapi_schema(&spec, "Problem", &post.json());

    // CORS works on api.localhost/v1/* (GET only, no credentials, exposed headers).
    let cors_get = app
        .get("/v1/openapi.json")
        .header("host", "api.localhost")
        .header("origin", origin)
        .await;
    cors_get
        .assert_ok()
        .assert_header("access-control-allow-origin", "*")
        .assert_header_missing("access-control-allow-credentials");
    let exposed = cors_get
        .header("access-control-expose-headers")
        .expect("exposed headers")
        .to_ascii_lowercase();
    assert!(exposed.contains("etag") && exposed.contains("link") && exposed.contains("retry-after"));

    let preflight = app
        .request(Method::OPTIONS, "/v1/routes")
        .header("host", "api.localhost")
        .header("origin", origin)
        .header("access-control-request-method", "GET")
        .await;
    preflight
        .assert_ok()
        .assert_header("access-control-allow-origin", "*")
        .assert_header("access-control-allow-methods", "GET")
        .assert_header_missing("access-control-allow-credentials");

    // Main site /api/* still emits zero CORS headers, and /v1/* is 404 on the main host.
    let main_api = app.get("/api/auth/terms").header("origin", origin).await;
    main_api
        .assert_ok()
        .assert_header_missing("access-control-allow-origin");
    app.get("/v1/openapi.json").await.assert_status(404);

    // Host isolation: main site routes are unreachable on api.localhost with zero cookies.
    for blocked in [
        "/logg-inn",
        "/opprett-konto",
        "/api/me",
        "/account/me",
        "/admin",
        "/kart",
        "/om",
    ] {
        app.get(blocked)
            .header("host", "api.localhost")
            .await
            .assert_status(404)
            .assert_header_missing("set-cookie");
    }

    // Rate limiting: without a published catalogue, unknown UUID returns 503 problem+json; 31st hits 429 + Retry-After.
    for _ in 0..30 {
        let res = api_get(&app, "/v1/routes/00000000-0000-4000-8000-000000000001/gpx").await;
        res.assert_status(503)
            .assert_header("content-type", "application/problem+json");
    }
    let throttled = api_get(&app, "/v1/routes/00000000-0000-4000-8000-000000000001/gpx").await;
    throttled
        .assert_status(429)
        .assert_header("content-type", "application/problem+json")
        .assert_header_present("retry-after");
    assert_matches_openapi_schema(&spec, "Problem", &throttled.json());

    Ok(())
}

#[laravel::test]
async fn developer_pages_and_discovery_files_work_in_all_four_languages(app: Application) {
    for locale in Locale::ALL {
        let intro_path = locale.path("/");
        let intro = api_get(&app, &intro_path).await;
        intro
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_present("etag");
        let html = intro.text();
        assert_eq!(html.matches("<h1").count(), 1, "{intro_path}");
        assert!(html.contains(locale.t("api_docs.intro.heading")), "{intro_path}");
        assert!(html.contains("/build/api-intro.js"), "{intro_path}");
        assert!(
            !html.contains("scalar-standalone.js"),
            "{intro_path}: Scalar must not load on intro"
        );
        assert!(
            html.contains(&format!(r#"rel="canonical" href="{}""#, locale.api_url("/"))),
            "{intro_path}"
        );

        let ref_path = locale.path("/referanse");
        let reference = api_get(&app, &ref_path).await;
        reference
            .assert_ok()
            .assert_header_missing("set-cookie")
            .assert_header_present("etag");
        let rhtml = reference.text();
        assert_eq!(rhtml.matches("<h1").count(), 1, "{ref_path}");
        assert!(rhtml.contains(locale.t("api_docs.reference.heading")), "{ref_path}");
        assert!(rhtml.contains("/build/scalar-standalone.js"), "{ref_path}");
        assert!(rhtml.contains("/build/api-reference.js"), "{ref_path}");
        assert!(
            rhtml.contains(&format!(r#"rel="canonical" href="{}""#, locale.api_url("/referanse"))),
            "{ref_path}"
        );
    }

    // Discovery files on api.localhost name https://api.turlink.no.
    let robots = api_get(&app, "/robots.txt").await;
    robots.assert_ok();
    assert!(robots.text().contains("Sitemap: https://api.turlink.no/sitemap.xml"));

    let sitemap = api_get(&app, "/sitemap.xml").await;
    sitemap.assert_ok();
    let xml = sitemap.text();
    assert!(xml.contains("<loc>https://api.turlink.no/</loc>"));
    assert!(xml.contains("<loc>https://api.turlink.no/en/referanse</loc>"));

    let llms = api_get(&app, "/llms.txt").await;
    llms.assert_ok();
    assert!(llms.text().contains("https://api.turlink.no/v1/openapi.json"));
}
