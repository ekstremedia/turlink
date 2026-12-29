//! The old trips drawn on the map (`docs/app-api.md`, "Ghost lines"): the simplified lines of the finished trips an
//! account may see that cross a view, as the features of a GeoJSON collection.
//!
//! **Whose line, and how much of it.** An account's own trips are read from `trip_lines`, the owner's whole line. A
//! friend's trips are read from `trip_cuts`, the line **of the cut** a share leaves (`models::trip_cut`), joined to
//! the shares the viewer may read (`trip_shares_readable_by`): `trip_lines` is never joined to a share, so a hidden
//! end cannot be drawn. Each side asks for one more than the limit, and the two are merged newest first.
//!
//! **Speed.** The own read is driven from the account's trips by the index `(user_id, started_at, uuid)`, newest
//! first, and stops when the page is full; a trip's box (`west`..`north`, on its row) is checked before its line is
//! read, and the exact test is `ST_Intersects` on the line. The friends' read first reads the keys of the cuts
//! the viewer may read (`trip_cut::readable_keys`, from the friendships and not from any trip) and then the
//! `trip_cuts` rows of exactly those trips, by the key index or the GiST index of the lines, whichever the planner
//! finds smaller; the box on the cut's row is checked before the line is read, and then `ST_Intersects` tests it.

use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::models::trip_cut;

/// The features of one answer, and whether more were left out.
pub struct GhostLines {
    /// Newest first, at most the limit asked for.
    pub features: Vec<Feature>,
    /// More lines crossed the view than the limit let through.
    pub truncated: bool,
}

/// One GeoJSON feature: a trip's line and what the map labels it with.
#[derive(Debug, Serialize)]
pub struct Feature {
    #[serde(rename = "type")]
    kind: &'static str,
    properties: Properties,
    geometry: Geometry,
    #[serde(skip)]
    order: (i64, String),
}

/// What a style or a tap on a line needs. **Everything is a flat string or number, and in `properties`**: MapLibre
/// keeps nothing beside `properties` when a GeoJSON source is tiled, and turns a nested object into a string.
#[derive(Debug, Serialize)]
struct Properties {
    uuid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    started_at_ms: i64,
    distance_m: f64,
    /// The sharer's display name and username, for the card and for a style that draws a friend's line in another
    /// colour (`["has", "owner_username"]`). Both are left out for an account's own.
    #[serde(skip_serializing_if = "Option::is_none")]
    owner_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner_username: Option<String>,
}

/// PostGIS writes `{"type":"MultiLineString","coordinates":[…]}`; read and written again so that every number is a
/// number with a decimal point, as the contract's example and the apps' parsers have it.
#[derive(Debug, Serialize, Deserialize)]
struct Geometry {
    #[serde(rename = "type")]
    kind: String,
    coordinates: Vec<Vec<[f64; 2]>>,
}

#[derive(FromRow)]
struct OwnRow {
    uuid: Uuid,
    name: Option<String>,
    started_at: Timestamp,
    distance_m: f64,
    geometry: String,
}

#[derive(FromRow)]
struct FriendRow {
    uuid: Uuid,
    name: Option<String>,
    started_at_ms: i64,
    distance_m: f64,
    geometry: String,
    owner_name: String,
    owner_username: String,
}

fn geometry(text: &str) -> laravel::Result<Geometry> {
    Ok(serde_json::from_str(text).expect("PostGIS writes GeoJSON"))
}

/// The lines inside `bbox` (`[west, south, east, north]`) that `viewer` may see: their own finished trips and, with
/// `friends`, the cut lines of the trips friends shared with them. At most `limit`, newest first.
pub async fn ghost_lines(viewer: u64, bbox: [f64; 4], friends: bool, limit: usize) -> laravel::Result<GhostLines> {
    let [west, south, east, north] = bbox;
    let ask = i64::try_from(limit + 1).expect("a small limit");

    let own = db::query!(
        "SELECT t.uuid, t.name, t.started_at, t.distance_m, ST_AsGeoJSON(l.line, 5) AS geometry
           FROM trips t
           JOIN trip_lines l ON l.trip_id = t.id
          WHERE t.user_id = {viewer} AND t.ended_at IS NOT NULL
            AND t.west <= {east} AND t.east >= {west} AND t.south <= {north} AND t.north >= {south}
            AND ST_Intersects(l.line, ST_MakeEnvelope({west}, {south}, {east}, {north}, 4326))
          ORDER BY t.started_at DESC, t.uuid DESC
          LIMIT {ask}"
    )
    .select_as::<OwnRow>()
    .await?;
    let mut features = Vec::with_capacity(own.len());
    for row in own {
        let started_at_ms = row.started_at.as_millisecond();
        features.push(Feature {
            kind: "Feature",
            order: (started_at_ms, row.uuid.to_string()),
            properties: Properties {
                uuid: row.uuid.to_string(),
                name: row.name,
                started_at_ms,
                distance_m: row.distance_m,
                owner_name: None,
                owner_username: None,
            },
            geometry: geometry(&row.geometry)?,
        });
    }

    if friends {
        // The shares are read by themselves and the cuts filtered by their keys, never joined to the function in SQL
        // (`trip_cut::readable_keys`): the planner's nested loop for the join took 41 ms for a street, 1 ms this way.
        let theirs = trip_cut::read_with_keys(viewer, move |keys| async move {
            let (keys, trips) = trip_cut::key_texts(&keys);
            db::query!(
                "SELECT t.uuid, t.name, c.started_at_ms, (c.totals ->> 'distance_m')::float8 AS distance_m,
                        ST_AsGeoJSON(c.line, 5) AS geometry, u.name AS owner_name, u.username AS owner_username
                   FROM trip_cuts c
                   JOIN trips t ON t.id = c.trip_id
                   JOIN users u ON u.id = t.user_id
                  WHERE c.trip_id = ANY (string_to_array({trips}, ',')::bigint[])
                    AND c.trip_id * 65536 + c.hide_ends_m = ANY (string_to_array({keys}, ',')::bigint[])
                    AND c.line IS NOT NULL
                    AND c.west <= {east} AND c.east >= {west} AND c.south <= {north} AND c.north >= {south}
                    AND ST_Intersects(c.line, ST_MakeEnvelope({west}, {south}, {east}, {north}, 4326))
                  ORDER BY c.started_at_ms DESC, t.uuid DESC
                  LIMIT {ask}"
            )
            .select_as::<FriendRow>()
            .await
        })
        .await?;
        for row in theirs {
            features.push(Feature {
                kind: "Feature",
                order: (row.started_at_ms, row.uuid.to_string()),
                properties: Properties {
                    uuid: row.uuid.to_string(),
                    name: row.name,
                    started_at_ms: row.started_at_ms,
                    distance_m: row.distance_m,
                    owner_name: Some(row.owner_name),
                    owner_username: Some(row.owner_username),
                },
                geometry: geometry(&row.geometry)?,
            });
        }
    }

    features.sort_by(|a, b| b.order.cmp(&a.order));
    let truncated = features.len() > limit;
    features.truncate(limit);

    Ok(GhostLines { features, truncated })
}
