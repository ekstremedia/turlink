//! A marked route that branches, or lies in loose parts, is followed as all of its lines. Whether it is short
//! enough for that is told in every list, so it is stored beside the route's other measurements. New previews get it
//! when they are derived.

use laravel::db::Transaction;

/// The same function with `line_points` and `line_m`, for the routes with no one way through: a line or a loop has its
/// own numbers in `route_traversals` and `route_summaries`. What it gave already is as it was.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    // A reversed copy has the same line hash. `VV` is a boat crossing only on foot and on wheels, `BV` a car
    // road. Measure the pieces on the trip core's sphere, without drawing a straight line over any gaps. The lines have
    // the boats in them, which `mapped_m` leaves out, and the piece after another begins with the other's last point.
    tx.query(
        "CREATE OR REPLACE FUNCTION route_mapped_facts(of_generation bigint, of_group integer, activity text, shape text)
         RETURNS jsonb LANGUAGE sql STABLE AS $$
             WITH segments AS (
                 SELECT min(f.id) AS id, bool_or(btrim(f.follows) = 'VV') IS TRUE AS water,
                        bool_or(btrim(f.follows) = 'BV') IS TRUE AS road
                   FROM route_edges e
                   JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
                  WHERE e.generation_id = of_generation AND e.group_id = of_group
                  GROUP BY f.line_hash)
             SELECT jsonb_build_object(
                        'segment_count', CASE WHEN bool_and(d.water) AND activity IN ('walking', 'cycling')
                                              THEN NULL ELSE nullif(count(*), 0) END,
                        'over_water', coalesce(bool_or(d.water), false),
                        'mapped_m', sum(l.metres) FILTER (WHERE shape NOT IN ('line', 'loop')
                                                            AND NOT (d.water AND activity IN ('walking', 'cycling'))),
                        'road_m', sum(l.metres) FILTER (WHERE d.road AND NOT d.water AND activity = 'walking'),
                        'line_points', sum(l.points) FILTER (WHERE shape NOT IN ('line', 'loop')),
                        'line_m', sum(l.metres) FILTER (WHERE shape NOT IN ('line', 'loop')))
               FROM segments d
              CROSS JOIN LATERAL (
                  SELECT sum(ST_Length(p.line::geography, false)) AS metres,
                         sum(ST_NPoints(p.line)) - count(*) + 1 AS points
                    FROM route_parts p
                   WHERE p.generation_id = of_generation AND p.feature_id = d.id
                     AND (shape NOT IN ('line', 'loop') OR (d.road AND NOT d.water AND activity = 'walking'))
              ) l
         $$",
    )
    .statement()
    .await?;

    Ok(())
}
