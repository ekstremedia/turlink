//! Publishing a plan never publishes its whole album or exposes its private image addresses.
use super::*;

#[laravel::test]
async fn only_selected_photos_on_the_submitted_line_become_public_after_approval(
    app: Application,
) -> laravel::Result<()> {
    let disk = laravel::storage::fake("local")?;
    let _uploads = photos::UPLOADS.lock().await;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("photographer").await?;
    let plan = site
        .post(&owner, "/route-plans", json!({"route": route()}))
        .await
        .json();
    let plan_id = plan["id"].as_str().unwrap();
    let album = format!("/route-photos/for/plan/{plan_id}");
    let mut photos = Vec::new();
    for lon in [10.0, 10.0, 10.5] {
        let mut input = photos::upload("1");
        input["taken_at_ms"] = json!(1_700_000_000_000_i64);
        input["gps"] = json!({"lat":60.0003,"lon":10.0001,"altitude":75.0});
        input["lat"] = json!(60.0);
        input["lon"] = json!(lon);
        input["method"] = json!("manual");
        input["description"] = json!("En bro");
        let added = site.post(&owner, &album, input).await;
        added.assert_status(201);
        photos.push(added.json()["id"].as_str().unwrap().to_owned());
    }
    let own = site.get(&owner, &album).await.json();
    assert_eq!(own["photos"][0]["gps"], json!({"lat":60.0003,"lon":10.0001}));
    let file = photos::file_id(&photos[0]).await?;
    let mut draft = submission();
    draft["plan_id"] = json!(plan_id);
    draft["plan_revision"] = json!(1);
    let inbox = "/contributed-routes";
    let unplaced = site.post(&owner, &album, photos::upload("1")).await.json();
    for invalid in [
        json!([unplaced["id"]]),
        json!([plan_id]),
        json!([photos[0], photos[0]]),
        json!([photos[2]]),
    ] {
        draft["photo_ids"] = invalid;
        site.post(&owner, inbox, draft.clone()).await.assert_status(422);
    }
    assert_eq!(site.get(&owner, inbox).await.json()["routes"], json!([]));
    draft["photo_ids"] = json!([photos[0]]);
    let sent = site.post(&owner, inbox, draft.clone()).await;
    sent.assert_ok();
    let retry = site.post(&owner, inbox, draft.clone()).await;
    assert_eq!(sent.json(), retry.json());
    // A client that only sent photo ids never published the private text. Retrying after an edit is still the same request.
    let own = format!("/route-photos/{}", photos[0]);
    site.put(&owner, &own, json!({"description":"Ei elv"}))
        .await
        .assert_ok();
    let renamed = site.post(&owner, inbox, draft.clone()).await;
    renamed.assert_ok();
    assert_eq!(sent.json(), renamed.json());
    let route = sent.json()["id"].as_str().unwrap().to_owned();
    let words = db::query!("SELECT description FROM route_photos WHERE kind='route' AND subject={route}::uuid")
        .scalar::<Option<String>>()
        .await?;
    assert_eq!(words, Some(None));
    // The walker reads the words before sending, and may publish others or none. The album keeps its own.
    let chosen = photos[0].as_str();
    for refused in [
        json!({plan_id: "En foss"}),
        json!({chosen: "a\nb"}),
        json!({chosen: "x".repeat(301)}),
    ] {
        draft["photo_descriptions"] = refused;
        site.post(&owner, inbox, draft.clone()).await.assert_status(422);
    }
    for (given, public) in [(json!(" En foss "), Some("En foss")), (json!("Ei elv"), Some("Ei elv"))] {
        draft["photo_descriptions"] = json!({chosen: given});
        let sent = site.post(&owner, inbox, draft.clone()).await;
        sent.assert_ok();
        assert_eq!(sent.json(), site.post(&owner, inbox, draft.clone()).await.json());
        let id = sent.json()["id"].as_str().unwrap().to_owned();
        let copied = db::query!("SELECT description FROM route_photos WHERE kind='route' AND subject={id}::uuid")
            .scalar::<Option<String>>()
            .await?;
        assert_eq!(copied.flatten().as_deref(), public);
        site.send(
            Some(&owner),
            Method::Delete,
            &format!("/contributed-routes/{id}"),
            Some(json!({"revision":1})),
        )
        .await
        .assert_ok();
    }
    let kept = site.get(&owner, &album).await.json();
    let kept = kept["photos"]
        .as_array()
        .unwrap()
        .iter()
        .find(|photo| photo["id"] == chosen);
    assert_eq!(kept.unwrap()["description"], "Ei elv");
    draft["photo_descriptions"] = json!({chosen: null});
    assert_eq!(site.post(&owner, inbox, draft.clone()).await.json(), sent.json());
    draft.as_object_mut().unwrap().remove("photo_descriptions");
    draft["photo_ids"] = json!([]);
    let without = site.post(&owner, inbox, draft).await;
    without.assert_ok();
    assert_ne!(sent.json()["id"], without.json()["id"]);
    let route = sent.json()["id"].as_str().unwrap().to_owned();
    let copy = db::query!("SELECT id::text FROM route_photos WHERE kind='route' AND subject={route}::uuid")
        .scalar::<String>()
        .await?
        .unwrap();
    assert!(!photos.contains(&copy));
    assert_eq!(
        db::query!(
            "SELECT f.links FROM route_photos p JOIN route_photo_files f ON f.id=p.file_id
             WHERE p.id={copy}::uuid AND p.file_id={file}::uuid"
        )
        .scalar::<i32>()
        .await?,
        Some(2)
    );
    let image = format!("/api/routes/photos/{copy}/image");
    app.get(&image).await.assert_status(404);
    site.delete(&owner, &format!("/route-photos/{}", photos[0]))
        .await
        .assert_status(204);
    // The pending publication still needs both files, even before it has a public URL.
    app::support::route_photo_storage::clean().await?;
    assert_eq!(photos::file_id(&copy).await?, file);
    db::query!("UPDATE contributed_route_versions SET status='accepted' WHERE route_id={route}::uuid")
        .statement()
        .await?;
    let version = db::query!(
        "UPDATE contributed_routes SET published_version=latest_version WHERE id={route}::uuid RETURNING published_version"
    ).scalar::<i64>().await?.unwrap();
    let public = app.get(format!("/api/routes/{route}/photos?revision={version}")).await;
    public.assert_ok();
    assert_eq!(
        public.json()["photos"],
        json!([{"id":copy,"lon":10.0,"lat":60.0,"method":"manual","photographer":owner.username(),"taken_at_ms":1_700_000_000_000_i64}])
    );
    // It was read with the route. Other words have to be read on their own, and the sender is told in their language.
    let (review, locale) = db::query!("SELECT review,review_locale FROM route_photos WHERE id={copy}::uuid")
        .select_one_as::<(Option<String>, String)>()
        .await?
        .unwrap();
    assert_eq!((review.as_deref(), locale.as_str()), (None, "nb"));
    let gallery = format!("/api/routes/{route}/photos?revision={version}");
    let said = site
        .put(
            &owner,
            &format!("/route-photos/{copy}"),
            json!({"description":"En foss"}),
        )
        .await;
    said.assert_ok();
    assert_eq!(said.json()["review"], "pending");
    assert_eq!(app.get(&gallery).await.json()["photos"], json!([]));
    app.get(&image).await.assert_status(404);
    db::query!("UPDATE route_photos SET review='accepted' WHERE id={copy}::uuid")
        .update()
        .await?;
    assert_eq!(app.get(&gallery).await.json()["photos"][0]["description"], "En foss");
    for size in ["image", "thumbnail"] {
        let response = app.get(format!("/api/routes/photos/{copy}/{size}")).await;
        response.assert_ok().assert_header("content-type", "image/avif");
        disk.assert_contents(&format!("route-photos/{file}/{size}.avif"), response.bytes())
            .await;
    }
    app.get(format!("/api/routes/photos/{}/image", photos[1]))
        .await
        .assert_status(404);
    site.delete(&owner, &format!("/route-photos/{copy}"))
        .await
        .assert_status(204);
    app.get(&image).await.assert_status(404);
    photos::assert_cleaned(&disk, &file).await?;
    Ok(())
}

/// A private marker is identified by its own key. No other pin at the same spot may stand in for it.
#[laravel::test]
async fn a_walk_photo_can_only_be_submitted_with_its_own_visible_place(app: Application) -> laravel::Result<()> {
    let _disk = laravel::storage::fake("local")?;
    let _uploads = photos::UPLOADS.lock().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("walker").await?;
        let other = site.person("stranger").await?;
        let trip = site.ended_walk(&owner, 80).await;
        let album = format!("/route-photos/for/trip/{trip}");
        let read = format!("/trips/{trip}/corrections");
        let key = laravel::str::uuid();
        let place = format!("/trips/{trip}/places/{key}");
        // Far enough from the route that an ordinary pin could never be submitted.
        let spring = json!({"kind":"water","lat":lat_of(40),"lon":10.003,"name":"Spring","note":null});
        site.put(&owner, &place, spring.clone()).await.assert_ok();
        let walk = site.get(&owner, &read).await.json();
        let mut photo = photos::upload(walk["revision"].as_str().unwrap());
        photo["place_id"] = json!(key);
        photo["method"] = json!("manual");
        photo["lon"] = spring["lon"].clone();
        photo["lat"] = spring["lat"].clone();
        for (field, value) in [
            ("lon", json!(10.0)),
            ("method", json!("time")),
            ("place_id", json!(laravel::str::uuid())),
            ("revision", json!("")),
        ] {
            let mut wrong = photo.clone();
            wrong[field] = value;
            site.post(&owner, &album, wrong).await.assert_status(422);
        }
        site.post(&other, &album, photo.clone()).await.assert_status(404);
        let receipt = site.post(&owner, &album, photo.clone()).await;
        receipt.assert_status(201);
        let item = receipt.json();
        assert_eq!(item["place_id"], json!(key));
        assert_eq!(item["place_kind"], "water");
        assert_eq!(item["lon"], spring["lon"]);
        assert_eq!(item["lat"], spring["lat"]);
        assert_eq!(item["method"], "manual");
        assert_eq!(site.get(&owner, &album).await.json()["photos"], json!([item]));
        let pin = format!("/route-photos/{}", item["id"].as_str().unwrap());
        site.put(&owner, &pin, json!({"lat":null,"lon":null,"method":null}))
            .await
            .assert_status(422);
        // The pin belongs to the place. What the photo shows belongs to the walker.
        let said = site.put(&owner, &pin, json!({"description":"En kilde"})).await;
        said.assert_ok();
        let mut item = item;
        item["description"] = json!("En kilde");
        assert_eq!(said.json(), item);
        let mut draft = submission();
        draft["trip_id"] = json!(trip);
        draft["trip_revision"] = walk["revision"].clone();
        draft["from_index"] = json!(10);
        draft["to_index"] = json!(60);
        draft["route"]["source"] = json!("walk");
        draft["route"]["segments"] = json!([(10..=60)
            .map(|i| json!([10.0, lat_of(i), ele_of(i)]))
            .collect::<Vec<_>>()]);
        draft["route"]["places"] = json!([]);
        draft["photo_ids"] = json!([item["id"]]);
        draft["photo_descriptions"] = json!({(item["id"].as_str().unwrap()): "En kilde"});
        let inbox = "/contributed-routes";
        site.post(&owner, inbox, draft.clone()).await.assert_status(422);
        draft["route"]["places"] = json!([spring]);
        let sent = site.post(&owner, inbox, draft.clone()).await;
        sent.assert_ok();
        assert_eq!(sent.json(), site.post(&owner, inbox, draft.clone()).await.json());
        let route = sent.json()["id"].as_str().unwrap().to_owned();
        let copy = db::query!("SELECT id::text FROM route_photos WHERE kind='route' AND subject={route}::uuid")
            .scalar::<String>()
            .await?
            .unwrap();
        let image = format!("/api/routes/photos/{copy}/image");
        app.get(&image).await.assert_status(404);

        // Move to the line, change kind, then mark private. A second public place looks exactly the same.
        let marker = json!({"kind":"hut","lat":lat_of(40),"lon":10.0,"name":"Cabin","note":null});
        let mut hidden = marker.clone();
        hidden["only_for_me"] = json!(true);
        site.put(&owner, &place, hidden).await.assert_ok();
        site.put(
            &owner,
            &format!("/trips/{trip}/places/{}", laravel::str::uuid()),
            marker.clone(),
        )
        .await
        .assert_ok();
        site.post(&owner, &album, photo).await.assert_status(412);
        let moved = &site.get(&owner, &album).await.json()["photos"][0];
        assert_eq!(moved["lon"].as_f64(), marker["lon"].as_f64());
        assert_eq!(moved["place_kind"], "hut");
        draft["trip_revision"] = site.get(&owner, &read).await.json()["revision"].clone();
        draft["route"]["places"] = json!([marker]);
        site.post(&owner, inbox, draft).await.assert_status(422);

        site.delete(&owner, &place).await.assert_status(204);
        let detached = &site.get(&owner, &album).await.json()["photos"][0];
        assert_eq!(
            detached,
            &json!({"id":item["id"],"method":null,"lat":null,"lon":null,"description":"En kilde"})
        );
        // The independent copy goes public only on approval, still at the original marker.
        db::query!("UPDATE contributed_route_versions SET status='accepted' WHERE route_id={route}::uuid")
            .statement()
            .await?;
        let version = db::query!(
            "UPDATE contributed_routes SET published_version=latest_version WHERE id={route}::uuid RETURNING published_version"
        ).scalar::<i64>().await?.unwrap();
        let public = app.get(format!("/api/routes/{route}/photos?revision={version}")).await;
        public.assert_ok();
        assert_eq!(
            public.json()["photos"],
            json!([{
                "id":copy, "lon":spring["lon"],"lat":spring["lat"], "method":"manual", "place_kind":"water",
                "photographer":owner.username(), "description":"En kilde"
            }])
        );
        app.get(&image).await.assert_ok();
    }
    Ok(())
}
