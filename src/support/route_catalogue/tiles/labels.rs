//! The labels shared by the tile, list and preview. Making them with the tiles keeps the published derivation intact.

use laravel::db::{self, FromRow, Json};
use serde::Serialize;

use crate::support::route_catalogue::{blocking, fold::fold};
use crate::support::{Locale, place_names};

/// Orders the parts along the longest axis of the route in projected metres. A part keeps its section for every
/// geometry request. Where the route spreads out in all directions or two centres coincide there is no clear strip.
pub(super) async fn order(generation: i64) -> laravel::Result<()> {
    db::query!(
        "INSERT INTO route_tile_labels (generation_id, group_id, positions, axis)
         WITH outlines AS (
             SELECT group_id, ST_ConvexHull(ST_Collect(ST_ConvexHull(line))) AS hull
               FROM route_tile_lines WHERE part IS NOT NULL GROUP BY group_id),
         axes AS MATERIALIZED (
             SELECT group_id, ST_LongestLine(hull, hull) AS axis, ST_Area(hull) AS area FROM outlines),
         along AS (
             SELECT l.group_id, l.part,
                    CASE WHEN abs(dx) > abs(dy) THEN 'we' ELSE 'ns' END AS axis,
                    ST_LineLocatePoint(a.axis, ST_Centroid(l.line)) *
                      CASE WHEN abs(dx) > abs(dy) THEN dx ELSE dy END AS projection
               FROM route_tile_lines l JOIN axes a USING (group_id)
              CROSS JOIN LATERAL (
                    SELECT ST_X(ST_EndPoint(a.axis)) - ST_X(ST_StartPoint(a.axis)) AS dx,
                           ST_Y(ST_EndPoint(a.axis)) - ST_Y(ST_StartPoint(a.axis)) AS dy) d
              WHERE l.part IS NOT NULL AND a.area < 0.4 * ST_Length(a.axis)^2),
         ranked AS (
             SELECT group_id, axis, part,
                    row_number() OVER (PARTITION BY group_id ORDER BY projection, part)::int AS position,
                    projection - lag(projection) OVER (PARTITION BY group_id ORDER BY projection, part) AS gap
               FROM along)
         SELECT {generation}, group_id, array_agg(position ORDER BY part), axis FROM ranked
          GROUP BY group_id, axis HAVING min(gap) >= 1"
    )
    .insert()
    .await?;
    Ok(())
}

#[derive(FromRow)]
struct Path {
    group_id: i32,
    lines: Json<Vec<Vec<[f64; 2]>>>,
    feature_count: i32,
}

#[derive(Serialize)]
struct Label {
    group_id: i32,
    feature_count: i32,
    place: String,
    folded: String,
}

/// The nearest peak or place to an unnamed path's preview, from the same local archive as trip names. One bounded
/// batch of pictures at a time. When the map is missing the path simply has no place name.
pub(super) async fn places(generation: i64) -> laravel::Result<()> {
    let mut after = -1_i32;
    loop {
        let batch = db::query!(
            "SELECT s.group_id, p.lines,
                    (SELECT count(*)::int FROM route_edges e
                      WHERE e.generation_id = s.generation_id AND e.group_id = s.group_id) AS feature_count
               FROM route_summaries s JOIN route_previews p USING (generation_id, group_id)
              WHERE s.generation_id = {generation} AND s.label = 'unnamed' AND s.group_id > {after}
                AND s.crossing IS DISTINCT FROM 'all'
              ORDER BY s.group_id LIMIT 128"
        )
        .select_as::<Path>()
        .await?;
        let Some(last) = batch.last() else { return Ok(()) };
        after = last.group_id;
        let directory = place_names::tiles_directory();
        let labels: Vec<_> = blocking(move || {
            Ok(batch
                .into_iter()
                .filter_map(|path| {
                    let lines: Vec<_> = path
                        .lines
                        .0
                        .into_iter()
                        .map(|line| line.into_iter().map(|[lon, lat]| (lat, lon)).collect())
                        .collect();
                    let place = place_names::nearest_in(&directory, &lines, Locale::Nb).ok()??;
                    Some(Label {
                        group_id: path.group_id,
                        feature_count: path.feature_count,
                        folded: fold(&place),
                        place,
                    })
                })
                .collect())
        })
        .await?;
        if labels.is_empty() {
            continue;
        }
        let labels = serde_json::to_string(&labels)?;
        db::query!(
            "INSERT INTO route_tile_labels (generation_id, group_id, place, folded, feature_count)
             SELECT {generation}, group_id, place, folded, feature_count
               FROM jsonb_to_recordset({labels}::jsonb) AS n (group_id int, place text, folded text, feature_count int)
             ON CONFLICT (generation_id, group_id) DO UPDATE
                SET place = excluded.place, folded = excluded.folded, feature_count = excluded.feature_count"
        )
        .insert()
        .await?;
    }
}
