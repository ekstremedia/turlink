//! Approval cards use only this decision's still-public thumbnails and the current public route.
use super::{Event, preview};
use crate::support::{community, route_photo_storage::Rendition};
use laravel::{db, mail::Attachment, str::Uuid};

/// A thumbnail paired with its pin and distance on the public route.
pub(super) struct Card {
    pub image: Attachment,
    pub map: Option<Attachment>,
    pub metres: Option<f64>,
    /// What the photo shows, as the walker put it and the reviewer read it.
    pub description: Option<String>,
}

/// Strip the optional camera EXIF without decoding the AV1 pixels or touching the full image.
fn without_camera(bytes: &[u8]) -> laravel::Result<Vec<u8>> {
    let data = avif_parse::read_avif(&mut &bytes[..]).map_err(|e| laravel::Error::new(500, e))?;
    let info = data.primary_item_metadata().map_err(|e| laravel::Error::new(500, e))?;
    Ok(avif_serialize::Aviffy::new()
        .matrix_coefficients(avif_serialize::constants::MatrixCoefficients::Bt601)
        .to_vec(
            &data.primary_item,
            None,
            info.max_frame_width.get(),
            info.max_frame_height.get(),
            info.bit_depth,
        ))
}

/// Recheck visibility at delivery time and order approved photos from start to finish.
pub(super) async fn cards(event: &mut Event, owner: i64, photos: &[Uuid]) -> laravel::Result<Vec<Card>> {
    let ids = serde_json::json!(photos).to_string();
    let route = event.route_id;
    let rows = db::query!(
        "SELECT p.target,p.lon,p.lat,p.file_id,f.disk,p.thumbnail,p.description
         FROM published_route_photos v JOIN route_photos p ON p.id=v.id
         LEFT JOIN route_photo_files f ON f.id=p.file_id
         WHERE p.owner_id={owner} AND p.subject={route} AND p.review='accepted'
           AND p.id IN (SELECT value::uuid FROM jsonb_array_elements_text({ids}::jsonb))
         ORDER BY p.created_at,p.id"
    )
    .select_as::<(
        String,
        Option<f64>,
        Option<f64>,
        Option<Uuid>,
        Option<String>,
        Option<Vec<u8>>,
        Option<String>,
    )>()
    .await?;
    let Some((target, ..)) = rows.first() else {
        return Ok(vec![]);
    };
    let lines: Vec<Vec<[f64; 2]>> = if target == "community" {
        let Some(lines) = db::query!("SELECT ST_AsGeoJSON(ST_Multi(ST_Force2D(geom)),6)::jsonb->'coordinates' FROM public_contributed_routes WHERE route_id={route}")
            .scalar::<serde_json::Value>().await? else {return Ok(vec![])};
        serde_json::from_value(lines)?
    } else {
        let current = community::catalogue_photo_route(route, target).await?;
        event.title = current.result.summary.name;
        serde_json::from_str(current.picture.lines.get())?
    };
    let mut items = vec![];
    let target = target.clone();
    for (source, lon, lat, id, disk, inline, description) in rows {
        if source != target {
            continue;
        }
        let (mime, bytes) = Rendition::thumbnail(id, disk, inline).read(true).await?;
        let image = if mime == "image/avif" {
            Attachment::from_bytes(without_camera(&bytes)?, "photo.avif").content_type(mime)
        } else {
            Attachment::from_bytes(bytes.to_vec(), "photo.jpg")
        };
        items.push((image, lon.zip(lat), description));
    }
    laravel::task::spawn_blocking(move || {
        let guide = community::photo_guide(&lines);
        let mut cards = Vec::new();
        for (image, pin, description) in items {
            let metres = pin.and_then(|(lon, lat)| guide.as_ref()?.project(lat, lon).map(|p| p.0));
            let map = pin
                .filter(|_| guide.is_some())
                .map(|point| preview::inset(&lines, point))
                .transpose()?
                .map(|bytes| Attachment::from_bytes(bytes, "route.png"));
            cards.push(Card {
                image,
                map,
                metres,
                description,
            });
        }
        cards.sort_by(|a, b| {
            a.metres
                .unwrap_or(f64::INFINITY)
                .total_cmp(&b.metres.unwrap_or(f64::INFINITY))
        });
        Ok(cards)
    })
    .await?
}
