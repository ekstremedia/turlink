//! Private originals and thumbnails. Only explicit publication gives either rendition a public address.
use base64::{Engine, engine::general_purpose::STANDARD};
use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::route_answers::public_id;
use super::route_plans::{body, lock, position};
use super::{no_content, private_json, trips::trip_uuid};
use crate::models::{Trip, TripPolicy, User};
use crate::support::community::report_target;
use crate::support::route_photo_image::{self, Failure, Gps};
use crate::support::route_photo_storage::{self, Rendition};

#[derive(db::FromRow, Serialize)]
struct Photo {
    id: Uuid,
    lon: Option<f64>,
    lat: Option<f64>,
    method: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Upload {
    image: String,
    revision: String,
    #[serde(default)]
    public: bool,
    gps: Option<Gps>,
    lon: Option<f64>,
    lat: Option<f64>,
    method: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pin {
    lon: Option<f64>,
    lat: Option<f64>,
    method: Option<String>,
}

fn validate(lon: Option<f64>, lat: Option<f64>, method: Option<&str>) -> laravel::Result<()> {
    match (lon, lat, method) {
        (None, None, None) => Ok(()),
        (Some(x), Some(y), Some("gps" | "time" | "manual")) if position(x, y) => Ok(()),
        _ => laravel::abort!(422),
    }
}

/// Check the relationship again on writes, under the same owner lock as plan saves.
async fn authorize(user: &User, kind: &str, id: Uuid, revision: Option<&str>) -> laravel::Result<()> {
    match kind {
        "plan" => {
            let owner = user.id;
            let current = db::query!("SELECT revision FROM route_plans WHERE id={id} AND owner_id={owner}")
                .scalar::<i64>()
                .await?
                .or_abort(404)?;
            laravel::abort_if(revision.is_some_and(|r| r != current.to_string()), 412)?;
        }
        "trip" => {
            let trip = Trip::with_uuid(id).await?.or_abort(404)?;
            user.authorize(TripPolicy::view, &trip).await?;
            laravel::abort_if(revision.is_some_and(|r| !r.is_empty() && r != trip.revision()), 412)?;
        }
        // The uploader can still remove a picture after the route is withdrawn.
        "route" => {}
        _ => laravel::abort!(404),
    }
    Ok(())
}

/// Only the signed-in person's own pictures are editable, including on public routes.
pub async fn index(
    Authenticated(user): Authenticated<User>,
    Params((kind, id)): Params<(String, String)>,
) -> laravel::Result<Response> {
    let (id, owner) = (public_id(&id)?, user.id);
    authorize(&user, &kind, id, None).await?;
    // A private draft can be published from a different device with different hidden zones.
    // Return its original GPS to its owner without loading or parsing any images.
    let photos = db::query!(
        "SELECT jsonb_build_object('id',id,'lon',lon,'lat',lat,'method',method)
                || CASE WHEN camera IS NULL THEN jsonb_build_object() ELSE jsonb_build_object('gps',camera) END
           FROM route_photos WHERE owner_id={owner} AND kind={kind} AND subject={id}
         ORDER BY created_at, id"
    )
    .select_as::<serde_json::Value>()
    .await?;
    Ok(private_json(StatusCode::OK, json!({"photos":photos})))
}

/// Check the version of the route the uploader saw. An outing can change when the catalogue is replaced.
async fn target(id: Uuid, revision: &str) -> laravel::Result<String> {
    let current = report_target(id, revision).await?;
    // A reviewed text change can leave the same path. The view checks the current line on later editions.
    Ok(if current.starts_with("community:") {
        "community".to_owned()
    } else {
        current
    })
}

/// Publish a photo row only once both private AVIF objects have been stored.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params((kind, id)): Params<(String, String)>,
    request: Request,
) -> laravel::Result<Response> {
    let (id, owner) = (public_id(&id)?, user.id);
    let Upload {
        image,
        revision,
        public,
        gps,
        lon,
        lat,
        method,
    } = body(&request)?;
    validate(lon, lat, method.as_deref())?;
    laravel::abort_if(public != (kind == "route") || revision.len() > 128, 422)?;
    let target = if public {
        laravel::abort_if(revision.is_empty(), 422)?;
        Some(target(id, &revision).await?)
    } else {
        authorize(&user, &kind, id, Some(&revision)).await?;
        None
    };
    let camera = gps
        .as_ref()
        .filter(|_| !public)
        .map(|g| json!({"lat":g.lat, "lon":g.lon}));
    let data = STANDARD.decode(image).ok().or_abort(422)?;
    let photo = route_photo_image::process(data, gps).await.map_err(|error| {
        laravel::abort(match error {
            Failure::Invalid => 422,
            Failure::Busy => 503,
        })
    })?;
    let file = route_photo_storage::store(photo).await?;
    db::transaction(async |_| {
        lock(&user).await?;
        authorize(&user, &kind, id, Some(&revision)).await?;
        // A withdrawal or another review can finish during conversion. Pin the current public
        // version until the insert, so deleting it also deletes uploads made by other walkers.
        let edition = if target.as_deref() == Some("community") {
            let (current, near) = db::query!(
                "SELECT r.id, {lon}::float8 IS NULL OR
                    ST_DWithin(r.geom::geography,ST_SetSRID(ST_Point({lon},{lat}),4326)::geography,100)
                 FROM contributed_routes c JOIN public_contributed_routes r ON r.id=c.published_version
                 WHERE c.id={id} FOR SHARE OF c"
            )
            .select_one_as::<(i64, bool)>()
            .await?
            .or_abort(409)?;
            laravel::abort_if(current.to_string() != revision, 409)?;
            laravel::abort_if(!near, 422)?;
            Some(current)
        } else {
            None
        };
        let (count, total) = db::query!(
            "SELECT count(*) FILTER (WHERE kind={kind} AND subject={id}),count(*)
             FROM route_photos WHERE owner_id={owner}"
        )
        .select_one_as::<(i64, i64)>()
        .await?
        .or_abort(500)?;
        if count >= 30 || total >= 1000 {
            laravel::validation::invalid!("photos" => "api.error.out_of_range");
        }
        let saved = db::query!(
            "INSERT INTO route_photos(owner_id,kind,subject,target,edition,lon,lat,method,camera,file_id)
             VALUES({owner},{kind},{id},{target},{edition},{lon},{lat},{method},{camera}::jsonb,{file})
             RETURNING id,lon,lat,method"
        )
        .select_one_as::<Photo>()
        .await?
        .or_abort(500)?;
        Ok(private_json(StatusCode::CREATED, saved))
    })
    .await
}

/// Only the selected pictures on this particular submission can become public. Keep an independent
/// copy so an edit or deletion of a draft cannot change a publication. Never carry a cut pin across.
pub(super) async fn submit(
    owner: u64,
    kind: &str,
    subject: Uuid,
    route: Uuid,
    edition: i64,
    selected: &[Uuid],
) -> laravel::Result<()> {
    let ids = json!(selected);
    let copied = db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,edition,source_photo,lon,lat,method,file_id,image,thumbnail)
         SELECT f.owner_id,'route',{route},'community',{edition},f.id,f.lon,f.lat,f.method,f.file_id,f.image,f.thumbnail
           FROM route_photos f JOIN contributed_route_versions v ON v.id={edition}
          WHERE f.owner_id={owner} AND f.kind={kind} AND f.subject={subject}
            AND f.id IN (SELECT value::uuid FROM jsonb_array_elements_text({ids}::jsonb))
            AND (f.lon IS NULL OR ST_DWithin(v.geom::geography,ST_SetSRID(ST_Point(f.lon,f.lat),4326)::geography,2))
            AND (SELECT count(*) FROM route_photos WHERE owner_id={owner}) + jsonb_array_length({ids}::jsonb) <= 1000
          FOR SHARE OF f
          RETURNING id"
    )
    .select_as::<Uuid>()
    .await?;
    laravel::abort_if(copied.len() != selected.len(), 422)?;
    Ok(())
}

/// A marker correction never rewrites the camera's original GPS tags.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    let (id, owner) = (trip_uuid(&id)?, user.id);
    let Pin { lon, lat, method } = body(&request)?;
    validate(lon, lat, method.as_deref())?;
    if let Some(lon) = lon {
        let valid = db::query!(
            "SELECT f.target IS DISTINCT FROM 'community' OR EXISTS (
                SELECT 1 FROM public_contributed_routes r WHERE r.route_id=f.subject
                  AND ST_DWithin(r.geom::geography,ST_SetSRID(ST_Point({lon},{lat}),4326)::geography,100))
             FROM route_photos f WHERE f.id={id} AND f.owner_id={owner}"
        )
        .scalar::<bool>()
        .await?
        .or_abort(404)?;
        laravel::abort_if(!valid, 422)?;
    }
    let photo = db::query!(
        "UPDATE route_photos SET lon={lon},lat={lat},method={method},updated_at=now()
         WHERE id={id} AND owner_id={owner} RETURNING id,lon,lat,method"
    )
    .select_one_as::<Photo>()
    .await?
    .or_abort(404)?;
    Ok(private_json(StatusCode::OK, photo))
}

/// Revoke both sizes at once.
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
) -> laravel::Result<Response> {
    let (id, owner) = (trip_uuid(&id)?, user.id);
    let deleted = db::query!("DELETE FROM route_photos WHERE id={id} AND owner_id={owner}")
        .delete()
        .await?;
    laravel::abort_if(deleted == 0, 404)?;
    Ok(no_content())
}

async fn picture(photo: Rendition, thumb: bool) -> laravel::Result<Response> {
    let (mime, bytes) = photo.read(thumb).await?;
    Ok(Response::new(bytes)
        .with_header("content-type", mime)
        .with_header("x-content-type-options", "nosniff")
        .with_header("cache-control", "private, no-store"))
}

/// Load just the requested rendition, with the viewer check in the same query as the bytes.
pub async fn show(
    Authenticated(user): Authenticated<User>,
    Params((id, size)): Params<(String, String)>,
) -> laravel::Result<Response> {
    let (id, owner) = (trip_uuid(&id)?, user.id);
    laravel::abort_if(!matches!(size.as_str(), "image" | "thumbnail"), 404)?;
    let thumb = size == "thumbnail";
    let photo = db::query!(
        "SELECT p.file_id,f.disk,CASE WHEN {thumb} THEN p.thumbnail ELSE p.image END AS inline_bytes
           FROM route_photos p LEFT JOIN route_photo_files f ON f.id=p.file_id
          WHERE p.id={id} AND p.owner_id={owner}"
    )
    .select_one_as::<Rendition>()
    .await?
    .or_abort(404)?;
    picture(photo, thumb).await
}

/// Guests and account holders get the same gallery. Nothing here reads a trip, a plan or a session.
pub mod published {
    use super::*;

    /// The preview the visitor is looking at.
    #[laravel::query]
    pub struct Preview {
        revision: Option<String>,
    }

    /// Metadata first. No image or uploader identity travels with the list.
    pub async fn index(Params(id): Params<String>, Query(query): Query<Preview>) -> laravel::Result<Response> {
        let id = public_id(&id)?;
        let revision = query.revision.filter(|v| !v.is_empty()).or_abort(422)?;
        let target = target(id, &revision).await?;
        let photos = db::query!(
            "SELECT id,lon,lat,method FROM published_route_photos WHERE subject={id} AND target={target}
             ORDER BY created_at DESC,id LIMIT 100"
        )
        .select_as::<Photo>()
        .await?;
        Ok(private_json(StatusCode::OK, json!({"photos":photos})))
    }

    /// A saved URL must stop working as soon as the route or the uploader goes away.
    pub async fn show(Params((id, size)): Params<(String, String)>) -> laravel::Result<Response> {
        let id = trip_uuid(&id)?;
        laravel::abort_if(!matches!(size.as_str(), "image" | "thumbnail"), 404)?;
        let thumb = size == "thumbnail";
        let (subject, key) = db::query!("SELECT subject,target FROM route_photos WHERE id={id} AND kind='route'")
            .select_one_as::<(Uuid, String)>()
            .await?
            .or_abort(404)?;
        if key != "community" {
            laravel::abort_if(target(subject, "").await? != key, 404)?;
        }
        let photo = db::query!(
            "SELECT p.file_id,f.disk,CASE WHEN {thumb} THEN p.thumbnail ELSE p.image END AS inline_bytes
               FROM published_route_photos visible JOIN route_photos p ON p.id=visible.id
               LEFT JOIN route_photo_files f ON f.id=p.file_id
              WHERE visible.id={id}"
        )
        .select_one_as::<Rendition>()
        .await?
        .or_abort(404)?;
        picture(photo, thumb).await
    }
}
