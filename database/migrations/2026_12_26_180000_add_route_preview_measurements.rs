//! Measurements of one marked route from all of its source segments. New previews store them at derivation.
//! Older catalogues copied after the backfill can use the same function when a preview opens.

use laravel::db::Transaction;

/// Keep full geometry out of the preview read once a generation has stored these measurements.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE route_previews ADD COLUMN measurements jsonb")
        .statement()
        .await?;

    // A reversed copy has the same line hash. `VV` is a boat crossing only on foot and on wheels, `BV` a car
    // road. Measure the pieces on the trip core's sphere, without drawing a straight line over any gaps.
    tx.query(
        "CREATE FUNCTION route_mapped_facts(of_generation bigint, of_group integer, activity text, shape text)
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
                        'mapped_m', sum(l.metres) FILTER (WHERE shape NOT IN ('line', 'loop')),
                        'road_m', sum(l.metres) FILTER (WHERE d.road AND activity = 'walking'))
               FROM segments d
              CROSS JOIN LATERAL (
                  SELECT sum(ST_Length(p.line::geography, false)) AS metres
                    FROM route_parts p
                   WHERE p.generation_id = of_generation AND p.feature_id = d.id
                     AND (shape NOT IN ('line', 'loop') OR (d.road AND activity = 'walking'))
                     AND NOT (d.water AND activity IN ('walking', 'cycling'))
              ) l
         $$",
    )
    .statement()
    .await?;

    Ok(())
}
