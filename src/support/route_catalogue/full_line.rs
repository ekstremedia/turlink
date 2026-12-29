//! The whole marked line of one route or outing, for when it has been chosen (`docs/app-api.md`, "The route
//! catalogue", "The whole line"): **all its marked segments as the source has them**, where a tile and a preview are
//! simplified pictures.
//!
//! Segments are joined where exactly two of them end in one place, and nowhere else: what the source does not join
//! stays apart. An outing's line is of the segments it uses, made from which those are and from nothing of the way it
//! is gone, so that it tells no start and no direction, a suspended one's neither.
//!
//! It is handed over as it is unless it would be over [`MAX_BYTES`], which a few very long routes are. Then points are
//! left out, those that matter least first and only as many as it takes, every line keeping its two ends, and the
//! answer says so.

use laravel::db::{self, Json};
use serde_json::value::RawValue;
use turlink_core::{Fix, importance};

use super::draw::{self, Place};
use super::publish::Publication;
use super::selection::Selected;
use super::stage::failure;
use super::{Failure, Reason, blocking};

/// The most bytes of the lines of one answer, before they are compressed.
pub const MAX_BYTES: usize = 1 << 20;

/// The most places that are thinned as one: choosing among n places can take the square of n. A longer line is cut
/// there, and keeps the places where it was.
const STRETCH_PLACES: usize = 2_000;

/// The lines of one route or outing.
#[derive(Debug)]
pub struct FullLine {
    /// The coordinates of a GeoJSON `MultiLineString`, to six decimals. The order of the lines and of their points
    /// means nothing.
    pub lines: Box<RawValue>,
    /// Whether every point of the source is there.
    pub exact: bool,
    /// Of a route that is in parts: how many of the lines each told part has, in the order of the parts. Their lines
    /// come first, part by part.
    pub section_lines: Option<Vec<usize>>,
}

/// The line of what was selected, in at most `max_bytes` unless the ends of its lines alone take more. Call it inside
/// the [`publish::read`](super::publish::read) that gave the publication.
pub async fn full_line(publication: &Publication, selected: Selected, max_bytes: usize) -> laravel::Result<FullLine> {
    let (group, review) = match selected {
        Selected::Route { group } => (group, None),
        Selected::Outing { review, group, .. } => (group, Some(review)),
    };
    let (lines, section_lines) = joined(publication.generation_id, group, review, draw::DECIMALS).await?;
    let lines = lines
        .and_then(|lines| RawValue::from_string(lines).ok())
        .ok_or_else(|| Failure::from(Reason::Database))?;

    if lines.get().len() <= max_bytes {
        return Ok(FullLine {
            lines,
            exact: true,
            section_lines,
        });
    }
    // Choosing among the points of a long line would hold up every other request of the thread.
    let lines = blocking(move || thinned(lines.get(), max_bytes)).await?;

    Ok(FullLine {
        lines,
        exact: false,
        section_lines,
    })
}

/// The lines of a marked route to be followed as they are, with every point to the decimals of a line that is followed,
/// and how many of them each told part has ([`FullLine::section_lines`]). `None` when there is no line.
pub(super) async fn followed_lines(
    generation: i64,
    group: i32,
) -> laravel::Result<Option<(Vec<Vec<Place>>, Option<Vec<usize>>)>> {
    let (lines, section_lines) = joined(generation, group, None, draw::FOLLOWED_DECIMALS).await?;
    let lines = lines.map(|lines| serde_json::from_str(&lines)).transpose()?;

    Ok(lines.map(|lines| (lines, section_lines)))
}

/// The marked lines of a route, or of the segments an outing of it uses, as the coordinates of a GeoJSON
/// `MultiLineString`, and [`FullLine::section_lines`].
async fn joined(
    generation: i64,
    group: i32,
    review: Option<i64>,
    decimals: usize,
) -> laravel::Result<(Option<String>, Option<Vec<usize>>)> {
    let is_route = review.is_none();
    let review = review.unwrap_or_default();
    let decimals = i32::try_from(decimals)?;
    // Each segment's pieces are one line again, the same line twice is told once, and then they are joined. `OFFSET 0`
    // looks each segment's pieces up by their key.
    let (lines, counts) = db::query!(
        "WITH segments AS (
             SELECT feature_id FROM route_edges
              WHERE {is_route} AND generation_id = {generation} AND group_id = {group}
             UNION
             SELECT unnest(feature_ids) FROM route_outing_outcomes
              WHERE generation_id = {generation} AND review_id = {review}),
         whole AS (
             SELECT s.feature_id, ST_MakeLine(p.line ORDER BY p.part) AS line
               FROM segments s
              CROSS JOIN LATERAL (SELECT part, line FROM route_parts
                                   WHERE generation_id = {generation} AND feature_id = s.feature_id
                                  OFFSET 0) p
              GROUP BY s.feature_id),
         once AS (
             SELECT DISTINCT ON (ST_Normalize(line)) feature_id, line
               FROM whole
              ORDER BY ST_Normalize(line), feature_id),
         -- Which told part each segment is of, for a route that is in parts.
         told AS (
             SELECT s.nth, f.id::int AS feature_id
               FROM route_previews p
              CROSS JOIN LATERAL jsonb_array_elements(p.sections) WITH ORDINALITY AS s (part, nth)
              CROSS JOIN LATERAL jsonb_array_elements_text(s.part -> 'feature_ids') AS f (id)
              WHERE {is_route} AND p.generation_id = {generation} AND p.group_id = {group}),
         merged AS (
             SELECT t.nth, ST_CollectionExtract(ST_LineMerge(ST_Collect(o.line ORDER BY o.feature_id)), 2) AS lines
               FROM once o
               LEFT JOIN told t ON t.feature_id = o.feature_id
              GROUP BY t.nth),
         apart AS (
             SELECT m.nth, d.path, d.geom FROM merged m CROSS JOIN LATERAL ST_Dump(m.lines) d)
         SELECT ST_AsGeoJSON(ST_Multi(ST_Collect(geom ORDER BY nth, path)), {decimals}::int)::json ->> 'coordinates',
                (SELECT jsonb_agg(n ORDER BY nth)
                   FROM (SELECT nth, count(*) AS n FROM apart WHERE nth IS NOT NULL GROUP BY nth) c)
           FROM apart"
    )
    .select_as::<(Option<String>, Option<Json<Vec<usize>>>)>()
    .await
    .map_err(failure)?
    .pop()
    .ok_or_else(|| Failure::from(Reason::Database))?;

    Ok((lines, counts.map(|counts| counts.0)))
}

/// The lines with as many of their places as `max_bytes` hold, those that matter most.
fn thinned(lines: &str, max_bytes: usize) -> Result<Box<RawValue>, Failure> {
    let broken = || Failure::from(Reason::Database);
    let lines: Vec<Vec<Place>> = serde_json::from_str(lines).map_err(|_| broken())?;
    let fixes: Vec<Fix> = lines
        .iter()
        .flat_map(|line| line.iter().enumerate())
        .map(|(at, &[lon, lat])| Fix {
            lat,
            lon,
            ele: None,
            time_ms: 0,
            new_segment: at % STRETCH_PLACES == 0,
        })
        .collect();
    let weights = importance(&fixes);
    // What each place takes in the answer, its comma included.
    let mut one = String::new();
    let takes: Vec<usize> = fixes
        .iter()
        .map(|fix| {
            one.clear();
            draw::encode_place(&mut one, [fix.lon, fix.lat]);
            one.len() + 1
        })
        .collect();

    // The ends are kept whatever they take; the rest fill what room is left, the heaviest first.
    let mut kept: Vec<bool> = weights.iter().map(|weight| weight.is_infinite()).collect();
    let ends: usize = takes.iter().zip(&kept).filter(|(_, kept)| **kept).map(|(n, _)| n).sum();
    let mut bytes = 2 + 3 * lines.len() + ends;
    let mut others: Vec<usize> = (0..weights.len()).filter(|&at| !kept[at]).collect();
    others.sort_by(|&a, &b| weights[b].total_cmp(&weights[a]));
    for at in others {
        bytes += takes[at];
        if bytes > max_bytes {
            break;
        }
        kept[at] = true;
    }

    let mut kept = kept.into_iter();
    let lines: Vec<Vec<Place>> = lines
        .iter()
        .map(|line| {
            line.iter()
                .zip(kept.by_ref())
                .filter(|(_, kept)| *kept)
                .map(|(place, _)| *place)
                .collect()
        })
        .collect();

    RawValue::from_string(draw::encode(&lines)).map_err(|_| broken())
}
