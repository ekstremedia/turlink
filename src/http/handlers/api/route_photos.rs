//! Private originals and thumbnails. Only explicit publication gives either rendition a public address.
use base64::{Engine, engine::general_purpose::STANDARD};
use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::validation::invalid;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};

use super::route_answers::public_id;
use super::route_plans::{body, lock, position};
use super::{no_content, private_json, trips::trip_uuid};
use crate::models::{Trip, TripPolicy, User};
use crate::support::community::{report_target, suggested_places};
use crate::support::route_photo_image::{self, Failure, Gps};
use crate::support::route_photo_storage::{self, Rendition};

#[derive(db::FromRow, Serialize)]
struct Photo {
    #[serde(skip_serializing_if = "Option::is_none")]
    place_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    place_id: Option<Uuid>,
    id: Uuid,
    lon: Option<f64>,
    lat: Option<f64>,
    method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    taken_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    photographer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    review: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Upload {
    place_id: Option<Uuid>,
    place_kind: Option<String>,
    image: String,
    revision: String,
    #[serde(default)]
    public: bool,
    locale: Option<String>,
    gps: Option<Gps>,
    taken_at_ms: Option<i64>,
    lon: Option<f64>,
    lat: Option<f64>,
    method: Option<String>,
    description: Option<String>,
}

/// The pin, the text, or both. A missing field is not the same as `null`: an app that knows nothing of descriptions
/// sends the pin alone, and must not wipe out the text. An empty object is how it removes a pin.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    #[serde(default, deserialize_with = "given")]
    lon: Option<Option<f64>>,
    #[serde(default, deserialize_with = "given")]
    lat: Option<Option<f64>>,
    #[serde(default, deserialize_with = "given")]
    method: Option<Option<String>>,
    #[serde(default, deserialize_with = "given")]
    description: Option<Option<String>>,
}

/// Runs only for a field that is there, so `null` comes through as an answer.
fn given<'de, D: Deserializer<'de>, T: Deserialize<'de>>(field: D) -> Result<Option<T>, D::Error> {
    T::deserialize(field).map(Some)
}

/// The most letters in a description. The column has the same limit.
const DESCRIPTION: usize = 300;

/// What the picture shows, in the walker's words, for those who cannot see it. It is one line, and blank is none.
pub(super) fn described(text: Option<String>) -> laravel::Result<Option<String>> {
    let text = text.map(|text| text.trim().to_owned()).filter(|text| !text.is_empty());
    if text.as_ref().is_some_and(|text| text.chars().count() > DESCRIPTION) {
        invalid!("description" => "api.error.out_of_range");
    }
    if text.as_ref().is_some_and(|text| text.contains(char::is_control)) {
        invalid!("description" => "api.error.invalid");
    }
    Ok(text)
}

fn validate(lon: Option<f64>, lat: Option<f64>, method: Option<&str>) -> laravel::Result<()> {
    match (lon, lat, method) {
        (None, None, None) => Ok(()),
        (Some(x), Some(y), Some("gps" | "time" | "manual")) if position(x, y) => Ok(()),
        _ => laravel::abort!(422),
    }
}

/// Check the relationship again on writes, under the same owner lock as plan saves.
/// Only an ended walk may contribute a private place key.
async fn authorize(user: &User, kind: &str, id: Uuid, revision: Option<&str>) -> laravel::Result<Option<u64>> {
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
            return Ok(trip.ended_at.map(|_| trip.id));
        }
        // The uploader can still remove a picture after the route is withdrawn.
        "route" => {}
        _ => laravel::abort!(404),
    }
    Ok(None)
}

/// Only the signed-in person's own pictures are editable, including on public routes.
pub async fn index(
    Authenticated(user): Authenticated<User>,
    Params((kind, id)): Params<(String, String)>,
) -> laravel::Result<Response> {
    let (id, owner) = (public_id(&id)?, user.id);
    authorize(&user, &kind, id, None).await?;
    let username = &user.username;
    // A private draft can be published from a different device with different hidden zones.
    // Return its original GPS to its owner without loading or parsing any images.
    let photos = db::query!(
        "SELECT jsonb_build_object('id',f.id,'lon',coalesce(p.lon,f.lon),'lat',coalesce(p.lat,f.lat),
                   'method',CASE WHEN p.uuid IS NULL THEN f.method ELSE 'manual' END)
                || jsonb_strip_nulls(jsonb_build_object('place_id',p.uuid,'place_kind',coalesce(p.kind,f.place_kind),
                    'review',f.review,'taken_at_ms',f.taken_at_ms,'description',f.description,'photographer',
                    CASE WHEN f.photographer={username} THEN f.photographer END))
                || CASE WHEN f.camera IS NULL THEN jsonb_build_object() ELSE jsonb_build_object('gps',f.camera) END
           FROM route_photos f LEFT JOIN trip_places p ON (p.trip_id,p.uuid)=(f.place_trip_id,f.place_id)
          WHERE f.owner_id={owner} AND f.kind={kind} AND f.subject={id}
         ORDER BY f.created_at, f.id"
    )
    .select_as::<serde_json::Value>()
    .await?;
    let mut answer = json!({"photos":photos});
    // The map asks for this list as it opens a route. What the person has suggested there comes along, without a request more.
    if kind == "route" {
        let places = suggested_places(id, Some(owner as i64)).await?;
        if !places.is_empty() {
            answer["places"] = json!(places);
        }
    }
    Ok(private_json(StatusCode::OK, answer))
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

/// Decode, limit and re-encode both photo sizes before reserving them on private storage.
pub(super) async fn store_pair(image: String, gps: Option<Gps>) -> laravel::Result<Uuid> {
    let data = STANDARD.decode(image).ok().or_abort(422)?;
    let photo = route_photo_image::process(data, gps).await.map_err(|error| {
        laravel::abort(match error {
            Failure::Invalid => 422,
            Failure::Busy => 503,
        })
    })?;
    route_photo_storage::store(photo).await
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
        place_id,
        place_kind,
        revision,
        public,
        locale,
        gps,
        taken_at_ms,
        lon,
        lat,
        method,
        description,
    } = body(&request)?;
    validate(lon, lat, method.as_deref())?;
    let description = described(description)?;
    let latest = laravel::now().timestamp().as_millisecond() + 86_400_000;
    laravel::abort_if(
        taken_at_ms.is_some_and(|ms| !(-5_364_662_400_000..=latest).contains(&ms)),
        422,
    )?;
    let locale = locale
        .as_deref()
        .and_then(crate::support::Locale::from_code)
        .unwrap_or(crate::support::Locale::Nb)
        .code();
    let photographer = public.then(|| user.username.clone());
    laravel::abort_if(public != (kind == "route") || revision.len() > 128, 422)?;
    if place_id.is_some() {
        laravel::abort_if(
            kind != "trip" || revision.is_empty() || method.as_deref() != Some("manual"),
            422,
        )?;
    }
    let target = if public {
        laravel::abort_if(revision.is_empty(), 422)?;
        let current = target(id, &revision).await?;
        laravel::abort_if(lon.is_none(), 422)?;
        Some(current)
    } else {
        authorize(&user, &kind, id, Some(&revision)).await?;
        None
    };
    if let Some(kind) = &place_kind {
        laravel::abort_if(
            target.as_deref() != Some("community")
                || method.as_deref() != Some("manual")
                || kind.is_empty()
                || kind.len() > 64,
            422,
        )?;
    }
    let camera = gps
        .as_ref()
        .filter(|_| !public)
        .map(|g| json!({"lat":g.lat, "lon":g.lon}));
    let file = store_pair(image, gps).await?;
    db::transaction(async |_| {
        lock(&user).await?;
        let ended = authorize(&user, &kind, id, Some(&revision)).await?;
        // The owner's lock also excludes marker edits. Never trust a pin the device selected before conversion.
        let (place_trip_id, attached_kind) = if let Some(key) = place_id {
            let trip = ended.or_abort(422)?;
            let attached = db::query!(
                "SELECT kind FROM trip_places WHERE trip_id={trip} AND uuid={key} AND lon={lon} AND lat={lat}"
            ).scalar::<String>().await?.or_abort(422)?;
            (Some(trip), Some(attached))
        } else {
            (None, None)
        };
        // A withdrawal or another review can finish during conversion. Pin the current public
        // version until the insert, so deleting it also deletes uploads made by other walkers.
        let edition = if target.as_deref() == Some("community") {
            let (current, near) = db::query!(
                "SELECT r.id,
                    CASE WHEN {place_kind}::text IS NOT NULL THEN route_has_place(r.metadata,{place_kind},{lon},{lat})
                    ELSE ST_DWithin(r.geom::geography,ST_SetSRID(ST_Point({lon},{lat}),4326)::geography,100) END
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
            invalid!("photos" => "api.error.out_of_range");
        }
        // Only an independent pin has coordinates of its own. An attached pin reads them from the place.
        let pin_lon = lon.filter(|_| place_id.is_none());
        let pin_lat = lat.filter(|_| place_id.is_none());
        let pin_method = method.as_deref().filter(|_| place_id.is_none());
        let saved = db::query!(
            "INSERT INTO route_photos(owner_id,kind,subject,target,edition,lon,lat,method,camera,file_id,taken_at_ms,photographer,
                                      review,review_locale,place_kind,place_trip_id,place_id,description)
             VALUES({owner},{kind},{id},{target},{edition},{pin_lon},{pin_lat},{pin_method},{camera}::jsonb,{file},{taken_at_ms},
                    {photographer},CASE WHEN {public} THEN 'pending' END,{locale},{place_kind},{place_trip_id},{place_id},
                    {description})
             RETURNING id,{lon}::float8 AS lon,{lat}::float8 AS lat,{method}::text AS method,
                       coalesce(place_kind,{attached_kind}) AS place_kind,place_id,taken_at_ms,review,photographer,
                       description"
        )
        .select_one_as::<Photo>()
        .await?
        .or_abort(500)?;
        Ok(private_json(StatusCode::CREATED, saved))
    })
    .await
}

/// What the walker sends of their own with a route.
pub(super) struct Chosen<'a> {
    /// The pictures.
    pub photos: &'a [Uuid],
    /// The words sent with a picture, by its id. One that is not in it keeps its own.
    pub descriptions: &'a Value,
    /// The places that are shown, which a picture may belong to.
    pub places: &'a [Uuid],
}

/// Only the selected pictures on this particular submission can become public. Keep an independent
/// copy so an edit or deletion of a draft cannot change a publication. Never carry a cut pin across.
pub(super) async fn submit(
    owner: u64,
    kind: &str,
    subject: Uuid,
    route: Uuid,
    edition: i64,
    chosen: Chosen<'_>,
) -> laravel::Result<()> {
    let Chosen {
        photos: selected,
        descriptions,
        places,
    } = chosen;
    let ids = json!(selected);
    let visible = json!(places);
    let copied = db::query!(
        "INSERT INTO route_photos(owner_id,kind,subject,target,edition,source_photo,lon,lat,method,file_id,image,thumbnail,taken_at_ms,photographer,place_kind,
                                  description,review_locale)
         SELECT f.owner_id,'route',{route},'community',{edition},f.id,coalesce(p.lon,f.lon),coalesce(p.lat,f.lat),
                CASE WHEN p.uuid IS NULL THEN f.method ELSE 'manual' END,f.file_id,f.image,f.thumbnail,
                f.taken_at_ms,v.metadata->>'author',p.kind,
                CASE WHEN jsonb_exists({descriptions}::jsonb,f.id::text)
                     THEN {descriptions}::jsonb->>f.id::text ELSE f.description END,v.locale
           FROM route_photos f JOIN contributed_route_versions v ON v.id={edition}
           LEFT JOIN trip_places p ON (p.trip_id,p.uuid)=(f.place_trip_id,f.place_id)
          WHERE f.owner_id={owner} AND f.kind={kind} AND f.subject={subject}
            AND f.id IN (SELECT value::uuid FROM jsonb_array_elements_text({ids}::jsonb))
            AND CASE WHEN f.place_id IS NULL THEN
                f.lon IS NOT NULL AND ST_DWithin(v.geom::geography,ST_SetSRID(ST_Point(f.lon,f.lat),4326)::geography,2)
                ELSE p.uuid IN (SELECT value::uuid FROM jsonb_array_elements_text({visible}::jsonb)) END
            AND (SELECT count(*) FROM route_photos WHERE owner_id={owner}) + jsonb_array_length({ids}::jsonb) <= 1000
          FOR SHARE OF f
          RETURNING id"
    )
    .select_as::<Uuid>()
    .await?;
    laravel::abort_if(copied.len() != selected.len(), 422)?;
    Ok(())
}

/// Correct the pin or say what the photo shows. Neither rewrites the camera's original GPS tags.
///
/// A new text on a public photo waits for a reviewer, and the photo waits with it. That holds for one that was reviewed
/// with its route too. To take a text away needs no approval, and a declined photo stays declined.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    let (id, owner) = (trip_uuid(&id)?, user.id);
    let change: Change = body(&request)?;
    let describes = change.description.is_some();
    let moves = !describes || change.lon.is_some() || change.lat.is_some() || change.method.is_some();
    let description = described(change.description.flatten())?;
    let (lon, lat, method) = (change.lon.flatten(), change.lat.flatten(), change.method.flatten());
    validate(lon, lat, method.as_deref())?;
    if moves {
        let valid = db::query!(
            "SELECT f.place_id IS NULL AND f.place_kind IS NULL AND CASE WHEN {lon}::float8 IS NULL THEN f.kind <> 'route' ELSE f.target IS DISTINCT FROM 'community' OR EXISTS (
                SELECT 1 FROM public_contributed_routes r WHERE r.route_id=f.subject
                  AND ST_DWithin(r.geom::geography,ST_SetSRID(ST_Point({lon},{lat}),4326)::geography,100)) END
             FROM route_photos f WHERE f.id={id} AND f.owner_id={owner}"
        )
        .scalar::<bool>()
        .await?
        .or_abort(404)?;
        laravel::abort_if(!valid, 422)?;
    }
    // The review and the text change in one statement, so a decision in between sees either both or neither.
    let photo = db::query!(
        "WITH changed AS (
            UPDATE route_photos SET
                lon=CASE WHEN {moves} THEN {lon}::float8 ELSE lon END,
                lat=CASE WHEN {moves} THEN {lat}::float8 ELSE lat END,
                method=CASE WHEN {moves} THEN {method}::text ELSE method END,
                description=CASE WHEN {describes} THEN {description}::text ELSE description END,
                review=CASE WHEN {describes} AND kind='route' AND review IS DISTINCT FROM 'rejected'
                             AND {description}::text IS NOT NULL AND description IS DISTINCT FROM {description}::text
                            THEN 'pending' ELSE review END,
                updated_at=now()
             WHERE id={id} AND owner_id={owner} AND (NOT {moves} OR place_kind IS NULL AND place_id IS NULL)
             RETURNING id,owner_id,lon,lat,method,place_trip_id,place_id,place_kind,taken_at_ms,review,description,photographer)
         SELECT f.id,coalesce(p.lon,f.lon) AS lon,coalesce(p.lat,f.lat) AS lat,
                CASE WHEN p.uuid IS NULL THEN f.method ELSE 'manual' END AS method,
                coalesce(p.kind,f.place_kind) AS place_kind,f.place_id,f.taken_at_ms,f.review,f.description,
                CASE WHEN f.photographer=u.username THEN f.photographer END AS photographer
           FROM changed f JOIN users u ON u.id=f.owner_id
           LEFT JOIN trip_places p ON (p.trip_id,p.uuid)=(f.place_trip_id,f.place_id)"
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

pub(crate) async fn picture(photo: Rendition, thumb: bool) -> laravel::Result<Response> {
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

    /// Metadata first. Credit only the account that still holds the published name.
    pub async fn index(Params(id): Params<String>, Query(query): Query<Preview>) -> laravel::Result<Response> {
        let id = public_id(&id)?;
        let revision = query.revision.filter(|v| !v.is_empty()).or_abort(422)?;
        let target = target(id, &revision).await?;
        let photos = db::query!(
            "SELECT p.id,p.lon,p.lat,p.method,p.place_kind,NULL::uuid AS place_id,p.taken_at_ms,NULL::text AS review,p.description,
                    CASE WHEN p.photographer=u.username THEN p.photographer END AS photographer
               FROM published_route_photos v JOIN route_photos p ON p.id=v.id
               JOIN users u ON u.id=p.owner_id WHERE v.subject={id} AND v.target={target}
             ORDER BY v.created_at DESC,v.id LIMIT 100"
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
