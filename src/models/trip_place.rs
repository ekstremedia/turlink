//! The owner's markers and the single projection used by readers, previews and waypoint downloads.

use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::task;
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;
use turlink_core::{
    Fix, Waypoint, distance_between,
    follow::{Route, RoutePoint},
};

use super::{Trip, TripPolicy};

/// A place anchored to a position, even when the recording changes underneath it.
#[derive(Debug, FromRow, Serialize, PartialEq)]
pub struct TripPlace {
    /// Device-assigned key, local to this trip.
    pub uuid: Uuid,
    /// A stable, untranslated icon name.
    pub kind: String,
    /// Latitude north.
    pub lat: f64,
    /// Longitude east.
    pub lon: f64,
    /// Optional label.
    pub name: Option<String>,
    /// Optional plain text directions or context.
    pub note: Option<String>,
    /// Where to mark the elevation graph.
    pub along_m: f64,
    /// Minimum distance to either original endpoint. Only the owner may see it.
    pub edge_m: f64,
    /// Minimum distance to the whole line at the last edit.
    #[serde(skip_serializing)]
    pub offset_m: f64,
    /// Always takes precedence over the end exception.
    pub only_for_me: bool,
    /// An explicit exception for this position.
    pub show_near_ends: bool,
}

impl TripPolicy {
    /// Filter before projecting onto the visible track. An empty cut shares no markers.
    pub fn visible_places(places: &mut Vec<TripPlace>, hide: i16, shown: &[Fix]) {
        places.retain(|p| !shown.is_empty() && p.visible_at(hide));
        // An along-distance measured from the owner's start would disclose the length of the hidden approach.
        TripPlace::measure(places, shown, false);
    }
}

impl TripPlace {
    /// A marker may cross a privacy boundary only if its own setting and the end mask both allow it.
    pub fn visible_at(&self, hide: i16) -> bool {
        !self.only_for_me && (self.show_near_ends || self.edge_m >= f64::from(hide))
    }

    /// At most fifty rows. Empty trips incur no query at all.
    pub async fn of(trip: &Trip) -> laravel::Result<Vec<Self>> {
        if !trip.has_places {
            return Ok(vec![]);
        }
        let id = trip.id;
        db::query!(
            "SELECT uuid, kind, lat, lon, name, note, along_m, edge_m, offset_m, only_for_me, show_near_ends
                    FROM trip_places WHERE trip_id = {id} ORDER BY along_m, uuid"
        )
        .select_as::<Self>()
        .await
    }

    /// Add story fields only to full reads, leaving old trips and list payloads unchanged.
    pub fn attach(trip: &Trip, places: &[Self], owner: bool, body: &mut Value) {
        if let Some(description) = &trip.description {
            body["description"] = json!(description);
        }
        if !places.is_empty() {
            body["places"] = if owner {
                json!(places)
            } else {
                Value::Array(
                    places
                        .iter()
                        .map(|p| {
                            json!({
                                "uuid": p.uuid, "kind": p.kind, "name": p.name, "note": p.note,
                                "lat": p.lat, "lon": p.lon, "along_m": p.along_m
                            })
                        })
                        .collect(),
                )
            };
        }
    }

    /// Locate all the markers with one spatial index, including on a multi-segment trip.
    fn measure(places: &mut [Self], fixes: &[Fix], protect: bool) {
        if places.is_empty() {
            return;
        }
        let route = Route::new(
            &fixes
                .iter()
                .map(|f| RoutePoint {
                    lat: f.lat,
                    lon: f.lon,
                    new_segment: f.new_segment,
                })
                .collect::<Vec<_>>(),
        );
        for place in places.iter_mut() {
            let at = (place.lat, place.lon);
            let location = route.as_ref().map(|r| r.locate(place.lat, place.lon, None));
            let offset = location.as_ref().map_or_else(
                || {
                    fixes
                        .iter()
                        .map(|f| distance_between(at, (f.lat, f.lon)))
                        .reduce(f64::min)
                        .unwrap_or(0.0)
                },
                |l| l.offset_m,
            );
            if protect && (fixes.is_empty() || offset > place.offset_m + 1e-6) {
                place.only_for_me = true;
                place.show_near_ends = false;
            }
            place.offset_m = offset;
            place.along_m = location.map_or(0.0, |l| l.along_m);
            place.edge_m = fixes
                .first()
                .into_iter()
                .chain(fixes.last())
                .map(|f| distance_between(at, (f.lat, f.lon)))
                .reduce(f64::min)
                .unwrap_or(0.0);
        }
        places.sort_by(|a, b| a.along_m.total_cmp(&b.along_m).then(a.uuid.cmp(&b.uuid)));
    }

    /// Apply one PUT or the editor's full diff under the trip lock. All moved places share one route index.
    pub async fn apply(
        trip: &Trip,
        mut changed: Vec<Self>,
        moved: bool,
        removed: Vec<Uuid>,
    ) -> laravel::Result<Vec<Self>> {
        if changed.is_empty() && removed.is_empty() {
            return Ok(changed);
        }
        let id = trip.id;
        if moved {
            let fixes = trip.fixes().await?;
            changed = task::spawn_blocking(move || {
                Self::measure(&mut changed, &fixes, false);
                changed
            })
            .await?;
        }
        if !removed.is_empty() {
            db::query!("DELETE FROM trip_places WHERE trip_id = {id} AND uuid IN ({...removed})")
                .delete()
                .await?;
        }
        let now = laravel::now().timestamp();
        if !changed.is_empty() {
            db::query!(
                "INSERT INTO trip_places (trip_id, uuid, kind, lat, lon, name, note, along_m, offset_m, edge_m,
                                          only_for_me, show_near_ends, created_at, updated_at)
                 SELECT {id}, v.*, {now}, {now}
                   FROM (VALUES {...changed(
                       uuid, kind, lat, lon, name, note, along_m, offset_m, edge_m, only_for_me, show_near_ends
                   )}) v
                 ON CONFLICT (trip_id, uuid) DO UPDATE SET
                     kind = excluded.kind, lat = excluded.lat, lon = excluded.lon, name = excluded.name,
                     note = excluded.note, along_m = excluded.along_m, offset_m = excluded.offset_m,
                     edge_m = excluded.edge_m, only_for_me = excluded.only_for_me,
                     show_near_ends = excluded.show_near_ends, updated_at = excluded.updated_at"
            )
            .insert()
            .await?;
        }
        db::query!(
            "UPDATE trips SET has_places = EXISTS(SELECT 1 FROM trip_places WHERE trip_id = {id}), updated_at = {now}
              WHERE id = {id}"
        )
        .update()
        .await?;
        Ok(changed)
    }

    /// Remove a marker idempotently. Keep the empty-trip flag in the same transaction.
    pub async fn remove(id: u64, uuid: Uuid) -> laravel::Result<()> {
        if db::query!("DELETE FROM trip_places WHERE trip_id = {id} AND uuid = {uuid}")
            .delete()
            .await?
            > 0
        {
            let now = laravel::now().timestamp();
            db::query!(
                "UPDATE trips SET updated_at = {now},
                        has_places = EXISTS(SELECT 1 FROM trip_places WHERE trip_id = {id})
                  WHERE id = {id}"
            )
            .update()
            .await?;
        }
        Ok(())
    }

    /// Recompute in the same transaction as a trim, deletion or late upload, with one batch write.
    pub async fn refresh(trip: &Trip, fixes: Arc<[Fix]>) -> laravel::Result<()> {
        let mut places = Self::of(trip).await?;
        if places.is_empty() {
            return Ok(());
        }
        let rows = task::spawn_blocking(move || {
            Self::measure(&mut places, &fixes, true);
            places
                .iter()
                .map(|p| json!([p.uuid, p.along_m, p.offset_m, p.edge_m, p.only_for_me, p.show_near_ends]))
                .collect::<Vec<_>>()
        })
        .await?;
        let data = serde_json::to_string(&rows)?;
        let id = trip.id;
        let now = laravel::now().timestamp();
        db::query!(
            "UPDATE trip_places p SET along_m = (v->>1)::float8, offset_m = (v->>2)::float8, edge_m = (v->>3)::float8,
                     only_for_me = (v->>4)::boolean, show_near_ends = (v->>5)::boolean, updated_at = {now}
                    FROM jsonb_array_elements({data}::jsonb) v WHERE p.trip_id = {id} AND p.uuid = (v->>0)::uuid"
        )
        .update()
        .await?;
        Ok(())
    }
}

impl From<TripPlace> for Waypoint {
    fn from(p: TripPlace) -> Self {
        Self {
            lat: p.lat,
            lon: p.lon,
            ele: None,
            name: p.name,
            desc: p.note,
            sym: Some(p.kind),
        }
    }
}
