//! Private, immutable route photo pairs. The caller checks access before any object is fetched.
use laravel::db;
use laravel::storage::{self, Bytes, Disk};
use laravel::str::Uuid;
use serde_json::json;

use super::route_photo_image::{MAX_BYTES, Photo};
use crate::config::filesystems;

fn private_disk(name: &str) -> laravel::Result<Disk> {
    // Even a misconfigured default must never put an account's photos on a mounted public disk.
    laravel::abort_if(!matches!(name, "local" | "s3" | "r2"), 503)?;
    storage::disk(name).map_err(|_| laravel::abort(503))
}

fn path(id: Uuid, thumb: bool) -> String {
    let size = if thumb { "thumbnail" } else { "image" };
    format!("route-photos/{id}/{size}.avif")
}

/// Reserve both names durably. A cancelled request, partial write or failed database transaction
/// leaves no visible photo, and the worker will reclaim both names after the reservation expires.
pub(crate) async fn store(photo: Photo) -> laravel::Result<Uuid> {
    let name = filesystems::selected();
    let disk = private_disk(&name)?;
    let id = db::query!("INSERT INTO route_photo_files(disk) VALUES({name}) RETURNING id")
        .scalar::<Uuid>()
        .await?
        .ok_or_else(|| laravel::abort(500))?;
    let image = path(id, false);
    let thumbnail = path(id, true);
    // Wait for both requests, even on a partial failure. Nothing holds a database lock across storage I/O.
    let (full, thumb) = tokio::join!(disk.put(&image, photo.full), disk.put(&thumbnail, photo.thumbnail));
    if full.is_err() || thumb.is_err() {
        tracing::warn!("Failed to store a route photo on the {name} disk");
        return Err(laravel::abort(503));
    }
    Ok(id)
}

/// A row selected through the owner's or public gallery's access rules. Older pairs live in PostgreSQL.
#[derive(db::FromRow)]
pub(crate) struct Rendition {
    file_id: Option<Uuid>,
    disk: Option<String>,
    inline_bytes: Option<Vec<u8>>,
}

impl Rendition {
    /// A report attachment always has both sizes on the same private disk.
    pub(crate) fn stored(id: Uuid, disk: String) -> Self {
        Self {
            file_id: Some(id),
            disk: Some(disk),
            inline_bytes: None,
        }
    }

    /// A thumbnail selected through the published gallery for its uploader.
    pub(crate) fn thumbnail(file_id: Option<Uuid>, disk: Option<String>, inline_bytes: Option<Vec<u8>>) -> Self {
        Self {
            file_id,
            disk,
            inline_bytes,
        }
    }

    /// Fetch only the requested size, using the disk it was saved to even after the default changes.
    pub(crate) async fn read(self, thumbnail: bool) -> laravel::Result<(&'static str, Bytes)> {
        if let Some(bytes) = self.inline_bytes {
            return Ok(("image/jpeg", bytes.into()));
        }
        let (Some(id), Some(name)) = (self.file_id, self.disk) else {
            return Err(laravel::abort(503));
        };
        private_disk(&name)?
            .get_with_limit(&path(id, thumbnail), MAX_BYTES as u64)
            .await
            .map(|bytes| ("image/avif", bytes))
            .map_err(|_| laravel::abort(503))
    }
}

/// The default queue worker reclaims unused pairs, including cascaded deletes and abandoned uploads.
/// A short lease prevents overlapping workers from processing the same batch. Both deletes are idempotent.
pub async fn clean() -> laravel::Result<()> {
    let due = db::query!(
        "WITH due AS (
            SELECT id FROM route_photo_files WHERE purge_at<=now()
            ORDER BY purge_at,id LIMIT 32 FOR UPDATE SKIP LOCKED
         )
         UPDATE route_photo_files f SET purge_at=now()+interval '5 minutes', updated_at=now()
         FROM due WHERE f.id=due.id RETURNING f.id,f.disk"
    )
    .select_as::<(Uuid, String)>()
    .await?;
    let mut deleted = Vec::new();
    for (id, name) in due {
        let Ok(disk) = private_disk(&name) else {
            tracing::warn!("Cannot reach the {name} disk for route photo cleanup");
            continue;
        };
        let image = path(id, false);
        let thumb = path(id, true);
        let (full, small) = tokio::join!(disk.delete(&image), disk.delete(&thumb));
        if full.is_ok() && small.is_ok() {
            deleted.push(id);
        } else {
            tracing::warn!("Route photo cleanup on the {name} disk will retry");
        }
    }
    if !deleted.is_empty() {
        let ids = json!(deleted);
        db::query!(
            "DELETE FROM route_photo_files WHERE links=0
             AND id IN (SELECT value::uuid FROM jsonb_array_elements_text({ids}::jsonb))"
        )
        .delete()
        .await?;
    }
    Ok(())
}
