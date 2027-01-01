//! Synthetic photos stay attached to their own plan, recording or explicitly chosen public route.
use std::io::Cursor;
use std::time::Instant;

use app::support::route_photo_storage;
use base64::{Engine, engine::general_purpose::STANDARD};
use exif::{In, Tag};
use image::{ImageFormat, RgbImage};
use laravel::storage;

use super::*;

/// Tests share the process-wide conversion limit, even with one database per test.
pub(super) static UPLOADS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A made-up PNG that is large enough to need a smaller thumbnail.
pub(super) fn upload(revision: &str) -> Value {
    let mut input = Cursor::new(Vec::new());
    RgbImage::new(480, 48).write_to(&mut input, ImageFormat::Png).unwrap();
    json!({"revision":revision, "image":STANDARD.encode(input.into_inner())})
}

async fn plan(site: &Site<'_>, owner: &Person) -> String {
    let response = site.post(owner, "/route-plans", json!({"route":route()})).await;
    response.assert_ok();
    response.json()["id"].as_str().unwrap().to_owned()
}

/// A new upload stores a reference to one pair of files, with no second copy in the photo row.
pub(super) async fn file_id(photo: &str) -> laravel::Result<String> {
    Ok(db::query!(
        "SELECT f.id::text FROM route_photos p JOIN route_photo_files f ON f.id=p.file_id
         WHERE p.id={photo}::uuid AND p.image IS NULL AND p.thumbnail IS NULL
           AND f.disk='local' AND f.links=1 AND f.purge_at IS NULL"
    )
    .scalar::<String>()
    .await?
    .expect("expected a new photo on the default disk"))
}

/// A cascade leaves no accessible photo URL. Running the collector must also remove both objects.
pub(super) async fn assert_cleaned(disk: &storage::FakeDisk, file: &str) -> laravel::Result<()> {
    route_photo_storage::clean().await?;
    for size in ["image", "thumbnail"] {
        disk.assert_missing(&format!("route-photos/{file}/{size}.avif")).await;
    }
    assert_eq!(
        db::query!("SELECT count(*) FROM route_photo_files WHERE id={file}::uuid")
            .scalar::<i64>()
            .await?,
        Some(0)
    );
    Ok(())
}

#[laravel::test]
async fn plans_and_recordings_are_private_even_with_a_trip_share_and_cascade_on_delete(
    app: Application,
) -> laravel::Result<()> {
    let disk = storage::fake("local")?;
    let _uploads = UPLOADS.lock().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("owner").await?;
        let friend = site.person("friend").await?;
        let plan = plan(&site, &owner).await;
        let trip = site.running_walk(&owner, 64).await;
        let walk = format!("/trips/{trip}");
        for (kind, id, revision) in [("plan", &plan, "1"), ("trip", &trip, "")] {
            let album = format!("/route-photos/for/{kind}/{id}");
            let data = upload(revision);
            site.post(&owner, &album, upload("stale")).await.assert_status(412);
            let mut public = data.clone();
            public["public"] = json!(true);
            site.post(&owner, &album, public).await.assert_status(422);

            let added = site.post(&owner, &album, data.clone()).await;
            added.assert_status(201);
            assert_private(&added, "photo receipt");
            let photo = added.json();
            let key = photo["id"].as_str().unwrap();
            let file = file_id(key).await?;
            assert_eq!(photo, json!({"id":key,"lat":null,"lon":null,"method":null}));
            let item = format!("/route-photos/{key}");
            let image = format!("{item}/image");
            let thumbnail = format!("{item}/thumbnail");
            for (method, path, body) in [
                (Method::Get, &album, None),
                (Method::Post, &album, Some(data.clone())),
                (Method::Get, &image, None),
                (Method::Put, &item, Some(json!({}))),
                (Method::Delete, &item, None),
            ] {
                site.send(None, method, path, body).await.assert_status(401);
            }

            if kind == "trip" {
                site.patch(&owner, &walk, json!({"ended_at_ms":T0+3_600_000}))
                    .await
                    .assert_ok();
                let pair = site.befriend(&owner, &friend).await;
                site.post(
                    &owner,
                    &format!("{walk}/shares"),
                    json!({"kind":"friend","friends":[pair],"hide_ends_m":200}),
                )
                .await
                .assert_status(201);
                site.get(&friend, &walk).await.assert_ok();
            }
            site.get(&friend, &album).await.assert_status(404);
            site.post(&friend, &album, data).await.assert_status(404);
            site.put(&friend, &item, json!({})).await.assert_status(404);
            site.delete(&friend, &item).await.assert_status(404);
            for size in ["image", "thumbnail"] {
                let url = format!("{item}/{size}");
                site.get(&friend, &url).await.assert_status(404);
                app.get(format!("/api/routes/photos/{key}/{size}"))
                    .await
                    .assert_status(404);
                let response = site.get(&owner, &url).await;
                response.assert_ok().assert_header("content-type", "image/avif");
                assert_private(&response, "private image");
                disk.assert_contents(&format!("route-photos/{file}/{size}.avif"), response.bytes())
                    .await;
            }
            let list = site.get(&owner, &album).await;
            assert_private(&list, "private album");
            assert_eq!(list.json(), json!({"photos":[photo]}));

            if kind == "plan" {
                site.send(
                    Some(&owner),
                    Method::Delete,
                    &format!("/route-plans/{id}"),
                    Some(json!({"revision":1})),
                )
                .await
                .assert_status(204);
            } else {
                site.delete(&owner, &walk).await.assert_status(204);
            }
            site.get(&owner, &image).await.assert_status(404);
            site.get(&owner, &thumbnail).await.assert_status(404);
            assert_cleaned(&disk, &file).await?;
        }
    }
    Ok(())
}

#[laravel::test]
async fn public_photos_need_consent_and_the_current_route_and_disappear_with_it(
    app: Application,
) -> laravel::Result<()> {
    let disk = storage::fake("local")?;
    let _uploads = UPLOADS.lock().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let author = site.person("author").await?;
        let mut walker = site.person("walker").await?;
        let (id, revision) = approved(&site, &author).await?;
        let album = format!("/route-photos/for/route/{id}");
        let gallery = format!("/api/routes/{id}/photos");
        let public = format!("{gallery}?revision={revision}");
        app.get(&gallery).await.assert_status(422);
        app.get(format!("{gallery}?revision=stale")).await.assert_status(409);
        let mut data = upload(&revision);
        site.post(&walker, &album, data.clone()).await.assert_status(422);
        data["public"] = json!(true);
        data["revision"] = json!("stale");
        site.post(&walker, &album, data.clone()).await.assert_status(409);
        data["revision"] = json!(revision);
        data["gps"] = json!({"lat":60.0001,"lon":10.0001,"altitude":12.5});
        data["taken_at_ms"] = json!(i64::MAX);
        site.post(&walker, &album, data.clone()).await.assert_status(422);
        data["taken_at_ms"] = json!(1_700_000_000_000_i64);
        site.post(&walker, &album, data.clone()).await.assert_status(422);
        data["lon"] = json!(10.0);
        data["lat"] = json!(60.0);
        data["method"] = json!("gps");
        let mut distant = data.clone();
        distant["lon"] = json!(11.0);
        site.post(&walker, &album, distant).await.assert_status(422);
        let saved = site.post(&walker, &album, data).await;
        saved.assert_status(201);
        let photo = saved.json();
        let key = photo["id"].as_str().unwrap();
        let file = file_id(key).await?;
        let item = format!("/route-photos/{key}");
        let bytes = format!("/api/routes/photos/{key}");
        assert_eq!(photo["review"], "pending");
        assert_eq!(site.get(&walker, &album).await.json()["photos"][0]["review"], "pending");
        assert_eq!(app.get(&public).await.json(), json!({"photos":[]}));
        for size in ["thumbnail", "image"] {
            app.get(format!("{bytes}/{size}")).await.assert_status(404);
            site.get(&walker, &format!("{item}/{size}")).await.assert_ok();
            site.get(&author, &format!("{item}/{size}")).await.assert_status(404);
        }
        db::query!("UPDATE route_photos SET review='accepted' WHERE id={key}::uuid")
            .update()
            .await?;
        let list = app.get(&public).await;
        list.assert_ok().assert_header_missing("set-cookie");
        assert_private(&list, "gallery");
        assert_eq!(
            list.json(),
            json!({"photos":[{"id":key,"lon":10.0,"lat":60.0,"method":"gps","photographer":walker.username(),"taken_at_ms":1_700_000_000_000_i64}]})
        );
        let profile = format!("/ruter/{id}/forfatter?photo={key}");
        let page = author_page(&app, &id, &format!("?photo={key}")).await;
        assert_eq!(page["author"], walker.username());
        assert_eq!(page["stats"]["routes"], 0);
        assert_eq!(page["photos"][0]["route"], id);
        assert_eq!(page["photos"][0]["photo"], key);
        assert_eq!(page["photos"][0]["count"], 1);
        assert_eq!(author_page(&app, &id, "").await["photos"], json!([]));
        assert_eq!(site.get(&author, &album).await.json(), json!({"photos":[]}));
        site.delete(&author, &item).await.assert_status(404);
        site.put(&author, &item, json!({})).await.assert_status(404);
        app.get(format!("{bytes}/original")).await.assert_status(404);
        for (size, dimensions) in [("image", (480, 48)), ("thumbnail", (320, 32))] {
            let response = app.get(format!("{bytes}/{size}")).await;
            response
                .assert_ok()
                .assert_header("content-type", "image/avif")
                .assert_header("x-content-type-options", "nosniff");
            assert_private(&response, "public rendition");
            disk.assert_contents(&format!("route-photos/{file}/{size}.avif"), response.bytes())
                .await;
            let frame = avif_parse::read_avif(&mut Cursor::new(response.bytes()))
                .unwrap()
                .primary_item_metadata()
                .unwrap();
            assert_eq!((frame.max_frame_width.get(), frame.max_frame_height.get()), dimensions);
            let exif = exif::Reader::new()
                .read_from_container(&mut Cursor::new(response.bytes()))
                .unwrap();
            assert_eq!(exif.fields().count(), 7);
            assert!(exif.get_field(Tag::GPSLatitude, In::PRIMARY).is_some());
            assert!(exif.get_field(Tag::GPSLongitude, In::PRIMARY).is_some());
            assert!(exif.get_field(Tag::GPSAltitude, In::PRIMARY).is_some());
        }

        let original = app.get(format!("{bytes}/image")).await;
        site.put(&walker, &item, json!({"lon":null,"lat":null,"method":null}))
            .await
            .assert_status(422);
        site.put(&walker, &item, json!({"method":"manual","lon":11.0,"lat":60.002}))
            .await
            .assert_status(422);
        site.put(&walker, &item, json!({"method":"manual","lon":10.001,"lat":60.002}))
            .await
            .assert_ok();
        assert_eq!(app.get(&public).await.json()["photos"][0]["method"], "manual");
        assert_eq!(app.get(format!("{bytes}/image")).await.bytes(), original.bytes());

        walker.user.ban(None).await?;
        app.get(&profile).await.assert_status(404);
        assert_eq!(app.get(&public).await.json(), json!({"photos":[]}));
        app.get(format!("{bytes}/image")).await.assert_status(404);
        walker.user.unban().await?;
        app.get(format!("{bytes}/thumbnail")).await.assert_ok();
        site.post(
            &author,
            &format!("/contributed-routes/{id}/withdraw"),
            json!({"revision":1}),
        )
        .await
        .assert_ok();
        app.get(&public).await.assert_status(404);
        app.get(&profile).await.assert_status(404);
        for size in ["image", "thumbnail"] {
            app.get(format!("{bytes}/{size}")).await.assert_status(404);
        }
        walker.user.erase().await?;
        assert_cleaned(&disk, &file).await?;
        assert_eq!(
            db::query!("SELECT count(*) FROM route_photos WHERE id={key}::uuid")
                .scalar::<i64>()
                .await?,
            Some(0)
        );
    }
    Ok(())
}

fn using_r2() -> Application {
    app::testing::configure()
        .with_envs([
            ("FILESYSTEM_DISK", "r2"),
            ("R2_BUCKET", "test"),
            ("R2_ENDPOINT", "http://127.0.0.1:1"),
            ("R2_ACCESS_KEY_ID", "test"),
            ("R2_SECRET_ACCESS_KEY", "test"),
        ])
        .create()
}

#[laravel::test(app = using_r2)]
async fn the_environment_alone_selects_the_upload_disk(app: Application) -> laravel::Result<()> {
    let local = storage::fake("local")?;
    let r2 = storage::fake("r2")?;
    let _uploads = UPLOADS.lock().await;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("photographer").await?;
    let plan = plan(&site, &owner).await;
    let added = site
        .post(&owner, &format!("/route-photos/for/plan/{plan}"), upload("1"))
        .await;
    added.assert_status(201);
    let id = added.json()["id"].as_str().unwrap().to_owned();
    let file = db::query!(
        "SELECT f.id::text FROM route_photos p JOIN route_photo_files f ON f.id=p.file_id
         WHERE p.id={id}::uuid AND f.disk='r2'"
    )
    .scalar::<String>()
    .await?
    .unwrap();
    for size in ["image", "thumbnail"] {
        let object = format!("route-photos/{file}/{size}.avif");
        local.assert_missing(&object).await;
        let result = site.get(&owner, &format!("/route-photos/{id}/{size}")).await;
        result.assert_ok().assert_header("content-type", "image/avif");
        r2.assert_contents(&object, result.bytes()).await;
    }
    Ok(())
}

#[laravel::test]
async fn reads_and_purges_each_photo_on_its_own_disk_after_the_default_changes(
    app: Application,
) -> laravel::Result<()> {
    let local = storage::fake("local")?;
    let remotes = [("s3", storage::fake("s3")?), ("r2", storage::fake("r2")?)];
    let _uploads = UPLOADS.lock().await;
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("photographer").await?;
    let (route, revision) = approved(&site, &owner).await?;
    let album = format!("/route-photos/for/route/{route}");
    for (name, disk) in remotes {
        let mut data = upload(&revision);
        data["public"] = json!(true);
        data["lon"] = json!(10.0);
        data["lat"] = json!(60.0);
        data["method"] = json!("manual");
        let added = site.post(&owner, &album, data).await;
        added.assert_status(201);
        let photo = added.json();
        let id = photo["id"].as_str().unwrap();
        let file = file_id(id).await?;
        db::query!("UPDATE route_photos SET review='accepted' WHERE id={id}::uuid")
            .update()
            .await?;
        // Recreate a deployment that used this disk before switching its default back to local.
        for size in ["image", "thumbnail"] {
            let path = format!("route-photos/{file}/{size}.avif");
            local.move_to_disk(&disk, &path).await?;
            local.assert_missing(&path).await;
        }
        db::query!("UPDATE route_photo_files SET disk={name} WHERE id={file}::uuid")
            .update()
            .await?;
        for size in ["image", "thumbnail"] {
            let private = site.get(&owner, &format!("/route-photos/{id}/{size}")).await;
            let public = app.get(format!("/api/routes/photos/{id}/{size}")).await;
            private.assert_ok().assert_header("content-type", "image/avif");
            public.assert_ok().assert_header("content-type", "image/avif");
            assert_eq!(private.bytes(), public.bytes());
            disk.assert_contents(&format!("route-photos/{file}/{size}.avif"), public.bytes())
                .await;
        }
        // A missing rendition is a storage failure. Never silently return bytes from the current default.
        let path = format!("route-photos/{file}/image.avif");
        local.put(&path, "unrelated local file").await?;
        let original = disk.get(&path).await?;
        disk.delete(&path).await?;
        site.get(&owner, &format!("/route-photos/{id}/image"))
            .await
            .assert_status(503);
        app.get(format!("/api/routes/photos/{id}/image"))
            .await
            .assert_status(503);
        app.get(format!("/api/routes/photos/{id}/thumbnail")).await.assert_ok();
        disk.put(&path, original).await?;
        site.delete(&owner, &format!("/route-photos/{id}"))
            .await
            .assert_status(204);
        assert_cleaned(&disk, &file).await?;
        local.assert_contents(&path, "unrelated local file").await;
    }
    Ok(())
}

#[laravel::test]
async fn an_interrupted_upload_is_only_collected_after_its_reservation_expires(
    _app: Application,
) -> laravel::Result<()> {
    let disk = storage::fake("local")?;
    let file = db::query!("INSERT INTO route_photo_files(disk) VALUES ('local') RETURNING id::text")
        .scalar::<String>()
        .await?
        .unwrap();
    let image = format!("route-photos/{file}/image.avif");
    // The uploader may still be working on the thumbnail.
    disk.put(&image, "partial upload").await?;
    route_photo_storage::clean().await?;
    disk.assert_exists(&image).await;

    db::query!("UPDATE route_photo_files SET purge_at=now()-interval '1 minute' WHERE id={file}::uuid")
        .update()
        .await?;
    assert_cleaned(&disk, &file).await
}

#[laravel::test]
async fn older_inline_photos_still_serve_both_jpegs_to_the_uploader_and_guests(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("local")?;
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("photographer").await?;
    let user = owner.id();
    let (route, revision) = approved(&site, &owner).await?;
    let jpeg = |width| {
        let mut bytes = Cursor::new(Vec::new());
        RgbImage::new(width, 16)
            .write_to(&mut bytes, ImageFormat::Jpeg)
            .unwrap();
        bytes.into_inner()
    };
    let (image, thumbnail) = (jpeg(480), jpeg(320));
    let id = db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,edition,image,thumbnail)
         VALUES ({user},'route',{route}::uuid,'community',{revision}::bigint,{image},{thumbnail})
         RETURNING id::text"
    )
    .scalar::<String>()
    .await?
    .unwrap();
    for (size, expected) in [("image", image), ("thumbnail", thumbnail)] {
        let private = site.get(&owner, &format!("/route-photos/{id}/{size}")).await;
        let public = app.get(format!("/api/routes/photos/{id}/{size}")).await;
        for response in [private, public] {
            response.assert_ok().assert_header("content-type", "image/jpeg");
            assert_eq!(response.bytes(), expected.as_slice());
        }
    }
    site.delete(&owner, &format!("/route-photos/{id}"))
        .await
        .assert_status(204);
    route_photo_storage::clean().await?;
    app.get(format!("/api/routes/photos/{id}/image"))
        .await
        .assert_status(404);
    Ok(())
}

#[laravel::test]
async fn malformed_photos_and_partial_pins_leave_the_album_unchanged(app: Application) -> laravel::Result<()> {
    let disk = storage::fake("local")?;
    let _uploads = UPLOADS.lock().await;
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let id = plan(&site, &owner).await;
    let album = format!("/route-photos/for/plan/{id}");
    let data = upload("1");
    for (field, value) in [
        ("image", json!("invalid!")),
        ("image", json!(STANDARD.encode(b"<svg/>"))),
        ("gps", json!({"lat":91.0,"lon":0.0})),
        ("gps", json!({"lat":0.0,"lon":0.0,"camera":"extra"})),
        ("lat", json!(60.0)),
        ("method", json!("gps")),
        ("extra", json!(true)),
    ] {
        let mut bad = data.clone();
        bad[field] = value;
        let refusal = site.post(&owner, &album, bad).await;
        refusal.assert_status(422);
        assert_private(&refusal, field);
    }
    assert_eq!(site.get(&owner, &album).await.json(), json!({"photos":[]}));
    let photo = site.post(&owner, &album, data).await;
    photo.assert_status(201);
    let file = file_id(photo.json()["id"].as_str().unwrap()).await?;
    let item = format!("/route-photos/{}", photo.json()["id"].as_str().unwrap());
    let pin = json!({"lon":10.0,"lat":60.0,"method":"time"});
    site.put(&owner, &item, pin.clone()).await.assert_ok();
    for (field, value) in [
        ("lon", json!(181.0)),
        ("lat", Value::Null),
        ("method", json!("guess")),
        ("gps", json!({})),
    ] {
        let mut bad = pin.clone();
        bad[field] = value;
        site.put(&owner, &item, bad).await.assert_status(422);
    }
    assert_eq!(site.get(&owner, &album).await.json()["photos"][0]["method"], "time");
    assert_eq!(site.put(&owner, &item, json!({})).await.json(), photo.json());
    site.delete(&owner, &item).await.assert_status(204);
    site.delete(&owner, &item).await.assert_status(404);
    site.get(&owner, &format!("{item}/image")).await.assert_status(404);
    assert_cleaned(&disk, &file).await?;
    Ok(())
}

#[laravel::test]
async fn galleries_use_indexed_metadata_only_and_respect_album_and_account_limits(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("local")?;
    let _uploads = UPLOADS.lock().await;
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let filler = site.person("filler").await?.id();
    let user = owner.id();
    let plan = plan(&site, &owner).await;
    let (route, revision) = approved(&site, &owner).await?;
    // Five thousand unrelated subjects plus a full private album and one public photo.
    db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,image,thumbnail)
         SELECT {filler},'route',gen_random_uuid(),'route:fixture',''::bytea,''::bytea FROM generate_series(1,5000)"
    )
    .statement()
    .await?;
    db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,image,thumbnail)
         SELECT {user},'plan',{plan}::uuid,''::bytea,''::bytea FROM generate_series(1,30)"
    )
    .statement()
    .await?;
    db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,edition,image,thumbnail)
         VALUES ({user},'route',{route}::uuid,'community',{revision}::bigint,''::bytea,''::bytea)"
    )
    .statement()
    .await?;
    db::query!("ANALYZE route_photos").statement().await?;
    let private = db::query!(
        "EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) SELECT f.id,coalesce(p.lon,f.lon),coalesce(p.lat,f.lat),p.kind
           FROM route_photos f LEFT JOIN trip_places p ON (p.trip_id,p.uuid)=(f.place_trip_id,f.place_id)
          WHERE f.owner_id={user} AND f.kind='plan' AND f.subject={plan}::uuid ORDER BY f.created_at,f.id"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    let public = db::query!(
        "EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) SELECT id,lon,lat,method FROM published_route_photos
         WHERE subject={route}::uuid AND target='community' ORDER BY created_at DESC,id LIMIT 100"
    )
    .select_as::<String>()
    .await?
    .join("\n");
    assert!(private.contains("route_photos_album"), "{private}");
    assert!(public.contains("route_photos_public"), "{public}");

    let album = format!("/route-photos/for/plan/{plan}");
    let gallery = format!("/api/routes/{route}/photos?revision={revision}");
    let before = Instant::now();
    let mine = site.get(&owner, &album).await;
    let private_time = before.elapsed();
    let before = Instant::now();
    let visitors = app.get(&gallery).await;
    println!(
        "5,031 photos. Account list {private_time:?}, {} bytes. Public list {:?}, {} bytes.",
        mine.bytes().len(),
        before.elapsed(),
        visitors.bytes().len()
    );
    assert_eq!(mine.json()["photos"].as_array().unwrap().len(), 30);
    assert_eq!(visitors.json()["photos"].as_array().unwrap().len(), 1);
    site.post(&owner, &album, upload("1")).await.assert_status(422);
    db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,image,thumbnail)
         SELECT {user},'route',gen_random_uuid(),'route:fixture',''::bytea,''::bytea FROM generate_series(1,969)"
    )
    .statement()
    .await?;
    let mut data = upload(&revision);
    data["public"] = json!(true);
    data["lon"] = json!(10.0);
    data["lat"] = json!(60.0);
    data["method"] = json!("manual");
    site.post(&owner, &format!("/route-photos/for/route/{route}"), data)
        .await
        .assert_status(422);
    Ok(())
}

/// An app from before descriptions sends the pin alone. It must get its answer and leave the words in peace.
#[laravel::test]
async fn a_walker_can_say_what_a_photo_shows_and_an_older_app_keeps_it(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("local")?;
    let _uploads = UPLOADS.lock().await;
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("owner").await?;
        let other = site.person("other").await?;
        let plan = plan(&site, &owner).await;
        let album = format!("/route-photos/for/plan/{plan}");
        let mut data = upload("1");
        data["description"] = json!("  En bro over elva \u{1F332} ");
        let added = site.post(&owner, &album, data.clone()).await;
        added.assert_status(201);
        let photo = added.json();
        let shows = "En bro over elva \u{1F332}";
        assert_eq!(photo["description"], shows);
        let list = async || site.get(&owner, &album).await.json()["photos"][0].clone();
        assert_eq!(list().await["description"], shows);

        let item = format!("/route-photos/{}", photo["id"].as_str().unwrap());
        let moved = site
            .put(&owner, &item, json!({"lon":10.0,"lat":60.0,"method":"manual"}))
            .await;
        moved.assert_ok();
        assert_eq!(moved.json()["description"], shows);
        // The words alone leave the pin where it is.
        let longest = "å".repeat(300);
        let said = site.put(&owner, &item, json!({"description":longest})).await;
        said.assert_ok();
        assert_eq!(said.json()["description"], longest);
        assert_eq!(said.json()["lon"], 10.0);
        assert_eq!(said.json()["method"], "manual");
        // Nothing here is public, so nobody has to approve it.
        assert!(said.json().get("review").is_none());
        // An empty object has always been how a pin is removed.
        let unpinned = site.put(&owner, &item, json!({})).await.json();
        assert_eq!(unpinned["lon"], json!(null));
        assert_eq!(unpinned["description"], longest);

        for (wrong, key) in [
            (json!("å".repeat(301)), "api.error.out_of_range"),
            (json!("To\nlinjer"), "api.error.invalid"),
            (json!("Bjelle\u{7}"), "api.error.invalid"),
        ] {
            let refused = site.put(&owner, &item, json!({"description":wrong})).await;
            refused.assert_status(422);
            assert!(refused.text().contains(key), "{}", refused.text());
            data["description"] = wrong;
            site.post(&owner, &album, data.clone()).await.assert_status(422);
        }
        site.put(&owner, &item, json!({"description":7}))
            .await
            .assert_status(422);
        site.put(&other, &item, json!({"description":"Not mine"}))
            .await
            .assert_status(404);
        assert_eq!(list().await["description"], longest);

        for none in [json!("   "), json!(null)] {
            site.put(&owner, &item, json!({"description":"En bro"}))
                .await
                .assert_ok();
            let cleared = site.put(&owner, &item, json!({"description":none})).await;
            cleared.assert_ok();
            assert!(cleared.json().get("description").is_none());
            assert!(list().await.get("description").is_none());
        }
    }
    Ok(())
}

/// New words take a published photo back to the reviewer. Nothing unread is ever shown beside it.
#[laravel::test]
async fn words_on_a_public_photo_wait_for_a_reviewer_with_the_picture(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("local")?;
    let _uploads = UPLOADS.lock().await;
    let site = Site::on(&app, Mount::Account);
    let author = site.person("author").await?;
    let walker = site.person("walker").await?;
    let (id, revision) = approved(&site, &author).await?;
    let album = format!("/route-photos/for/route/{id}");
    let public = format!("/api/routes/{id}/photos?revision={revision}");
    let gallery = async || app.get(&public).await.json()["photos"].clone();
    let mut data = upload(&revision);
    for (key, value) in [
        ("public", json!(true)),
        ("lon", json!(10.0)),
        ("lat", json!(60.0)),
        ("method", json!("manual")),
        ("description", json!("En bro")),
    ] {
        data[key] = value;
    }
    let photo = site.post(&walker, &album, data).await.json();
    let key = photo["id"].as_str().unwrap();
    let item = format!("/route-photos/{key}");
    let say = async |words: Value| {
        let answer = site.put(&walker, &item, json!({"description":words})).await;
        answer.assert_ok();
        answer.json()
    };
    let decide = async |review: &str| {
        db::query!("UPDATE route_photos SET review={review} WHERE id={key}::uuid")
            .update()
            .await
    };
    assert_eq!(photo["review"], "pending");
    assert_eq!(gallery().await, json!([]));
    assert!(site.get(&author, &album).await.json()["photos"] == json!([]));

    decide("accepted").await?;
    assert_eq!(gallery().await[0]["description"], "En bro");

    // The same words again, or a pin, change nothing that has to be read.
    assert_eq!(say(json!("En bro ")).await["review"], "accepted");
    site.put(&walker, &item, json!({"lon":10.0001,"lat":60.0,"method":"manual"}))
        .await
        .assert_ok();
    assert_eq!(gallery().await.as_array().unwrap().len(), 1);

    assert_eq!(say(json!("En ny bro")).await["review"], "pending");
    assert_eq!(gallery().await, json!([]));
    for size in ["image", "thumbnail"] {
        app.get(format!("/api/routes/photos/{key}/{size}"))
            .await
            .assert_status(404);
    }
    // To take the words away is not to publish any.
    decide("accepted").await?;
    assert_eq!(say(json!(null)).await["review"], "accepted");
    assert!(gallery().await[0].get("description").is_none());
    // A photo from before the queue has no review, and its first words need one all the same.
    db::query!("UPDATE route_photos SET review=NULL WHERE id={key}::uuid")
        .update()
        .await?;
    assert_eq!(say(json!("En bro")).await["review"], "pending");
    // New words are no way round a refusal.
    decide("rejected").await?;
    assert_eq!(say(json!("En annen bro")).await["review"], "rejected");
    assert_eq!(gallery().await, json!([]));

    decide("accepted").await?;
    site.post(
        &author,
        &format!("/contributed-routes/{id}/withdraw"),
        json!({"revision":1}),
    )
    .await
    .assert_ok();
    app.get(&public).await.assert_status(404);
    site.delete(&walker, &item).await.assert_status(204);
    assert!(site.get(&walker, &album).await.json()["photos"] == json!([]));
    Ok(())
}
