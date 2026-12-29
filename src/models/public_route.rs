//! Only the lines the recorder elected to show belong in a live plan. No names,
//! source IDs, timestamps, elevations or sharing credentials leave with them.
use laravel::prelude::*;
use serde_json::{Value, json};

/// Validate a bounded set of GeoJSON lines before it enters the authorized display.
pub(super) fn validated(encoded: Option<&str>) -> laravel::Result<Option<Value>> {
    let Some(encoded) = encoded else {
        return Ok(None);
    };
    laravel::abort_if(encoded.len() > 256_000, 422)?;
    let lines = serde_json::from_str::<Vec<Vec<[f64; 2]>>>(encoded).ok().or_abort(422)?;
    laravel::abort_if(
        lines.is_empty()
            || lines.iter().map(Vec::len).sum::<usize>() > 8_000
            || lines.iter().any(|line| {
                line.len() < 2
                    || line
                        .iter()
                        .any(|[lon, lat]| !(-180.0..=180.0).contains(lon) || !(-90.0..=90.0).contains(lat))
            }),
        422,
    )?;
    Ok(Some(json!(lines)))
}
