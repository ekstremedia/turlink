//! The public version, change summary and exact ground of a route a walker reported.
use std::borrow::Cow;

use laravel::db::{self, Json};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::Value;
use turlink_core::heights::{HeightFix, route_ascent};
use turlink_core::{Point, Segment, Trip};

use super::route_catalogue::{
    publish, rows,
    selection::{self, Selected},
};

/// The terms of a contributed route, on the map and on its reading page.
pub fn licence_url(licence: Option<&str>) -> &'static str {
    match licence {
        Some("CC0") => "https://creativecommons.org/publicdomain/zero/1.0/",
        Some("CC-BY-4.0") => "https://creativecommons.org/licenses/by/4.0/",
        _ => "",
    }
}

/// A route's lines as they were sent, for the core: positions and heights. No point has a time, because none was
/// sent, and the core then measures a planned line and not a recording (`turlink_core::smooth`).
pub(crate) fn untimed(segments: &[Vec<(f64, f64, Option<f64>)>]) -> Trip {
    let point = |&(lon, lat, ele): &(f64, f64, Option<f64>)| {
        let mut point = Point::new(lat, lon);
        point.ele = ele;
        point
    };
    Trip {
        segments: segments
            .iter()
            .map(|line| Segment {
                points: line.iter().map(point).collect(),
            })
            .collect(),
        ..Trip::default()
    }
}

/// The metres a route climbs when walked as its `finish` says, by the calculation the sender's dialog uses.
pub(crate) fn climb(trip: &Trip, finish: &str) -> Option<f64> {
    let runs: Vec<Vec<HeightFix>> = trip
        .segments
        .iter()
        .map(|segment| segment.points.iter().map(HeightFix::from).collect())
        .collect();
    route_ascent(runs.iter().map(Vec::as_slice), finish == "return_same_way")
}

/// The version of the path visible now. An empty revision asks for the current target when reviewing a report. The next
/// version is another target, also where it goes the same way: `reported_line` in the database says which ground one is.
pub async fn report_target(id: Uuid, revision: &str) -> laravel::Result<String> {
    if let Some(version) = db::query!("SELECT id FROM public_contributed_routes WHERE route_id = {id}::uuid")
        .scalar::<i64>()
        .await?
    {
        require_revision(revision, version)?;
        return Ok(format!("community:{version}"));
    }
    publish::read(laravel::now().timestamp(), async |publication| {
        let publication = publication.or_abort(404)?;
        let selected = selection::find(&publication, id).await?.or_abort(404)?;
        require_revision(revision, publication.sequence)?;
        match selected {
            Selected::Outing { review, .. } => Ok(format!("outing:{review}")),
            Selected::Route { group } => {
                let generation = publication.generation_id;
                let hash = db::query!(
                    "SELECT encode(content_hash, 'hex') FROM route_groups
                    WHERE generation_id = {generation} AND id = {group}"
                )
                .scalar::<String>()
                .await?
                .or_abort(404)?;
                Ok(format!("route:{hash}"))
            }
        }
    })
    .await
}

/// Whether the route still goes where a report was made for (`route_reports.line`). A `404` when it is not shown at all.
pub async fn has_line(id: Uuid, line: &str) -> laravel::Result<bool> {
    let target = report_target(id, "").await?;
    Ok(db::query!("SELECT reported_line({target}) = {line}")
        .scalar::<bool>()
        .await?
        .unwrap_or(false))
}

/// `[west, south, east, north]` around a route as it is public now, whichever source it is from. `None` when it is not
/// shown.
pub async fn bounds(id: Uuid) -> laravel::Result<Option<[f64; 4]>> {
    let walk = db::query!(
        "SELECT jsonb_build_array(ST_XMin(geom), ST_YMin(geom), ST_XMax(geom), ST_YMax(geom))
           FROM public_contributed_routes WHERE route_id = {id}::uuid"
    )
    .scalar::<Json<[f64; 4]>>()
    .await?;
    if let Some(Json(bounds)) = walk {
        return Ok(Some(bounds));
    }
    publish::read(laravel::now().timestamp(), async |publication| {
        let Some(publication) = publication else {
            return Ok(None);
        };
        let shown = rows::of(&publication, &[id]).await?.remove(&id);
        Ok(shown.map(|shown| shown.told.summary.bounds))
    })
    .await
}

fn require_revision(asked: &str, current: i64) -> laravel::Result<()> {
    if !asked.is_empty() && asked != current.to_string() {
        laravel::abort!(409);
    }
    Ok(())
}

/// The places a version in review adds to a public route, or puts somewhere new. With an account, only what that person sent
/// in: nobody but the sender and an administrator may know of them.
pub(crate) async fn suggested_places(route: Uuid, sender: Option<i64>) -> laravel::Result<Vec<Value>> {
    db::query!(
        "SELECT jsonb_build_object('kind', s.place->'kind', 'name', s.place->'name', 'note', s.place->'note',
                                   'lon', s.place->'lon', 'lat', s.place->'lat')
           FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
           JOIN public_contributed_routes p ON p.route_id = r.id
           LEFT JOIN users e ON e.id = v.submitted_by
          CROSS JOIN LATERAL jsonb_array_elements(v.metadata->'places') WITH ORDINALITY s(place, position)
          WHERE r.id = {route} AND v.status = 'pending' AND e.banned_at IS NULL
            AND (v.base_revision IS NULL OR v.submitted_by IS NOT NULL)
            AND ({sender}::bigint IS NULL OR coalesce(v.submitted_by, r.owner_id) = {sender})
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.metadata->'places') o(place)
                             WHERE o.place->'lon' = s.place->'lon' AND o.place->'lat' = s.place->'lat')
          ORDER BY s.position"
    )
    .select_as::<Value>()
    .await
}

/// Remove missing labels in a response copy only, keeping the submitted snapshot intact.
pub(crate) fn present_changes(route: &mut Value) {
    if let Some(Value::String(text)) = route.get_mut("changes")
        && let Cow::Owned(summary) = change_summary(text)
    {
        *text = summary;
    }
}

/// Older editors could save a translation key in place of an automatic bullet. Its arguments were
/// lost. Only remove exact fallback lines before the blank line separating the editor's own note.
pub(crate) fn change_summary(text: &str) -> Cow<'_, str> {
    let (list, note) = text.split_once("\n\n").unwrap_or((text, ""));
    if !list.starts_with("• ") || !list.contains("community.editor.amend_") {
        return Cow::Borrowed(text);
    }
    let missing = |line: &str| {
        matches!(
            line,
            "• community.editor.amend_added"
                | "• community.editor.amend_edited"
                | "• community.editor.amend_moved"
                | "• community.editor.amend_removed"
                | "• community.editor.amend_none"
                | "community.editor.amend_more"
        )
    };
    if !list.split('\n').any(missing) {
        return Cow::Borrowed(text);
    }
    let mut summary = list
        .split('\n')
        .filter(|line| !missing(line))
        .collect::<Vec<_>>()
        .join("\n");
    if !note.is_empty() {
        if !summary.is_empty() {
            summary.push_str("\n\n");
        }
        summary.push_str(note);
    }
    Cow::Owned(summary)
}

/// Resolve only the catalogue publication against which the photo was placed.
pub(crate) async fn catalogue_photo_route(
    subject: Uuid,
    target: &str,
) -> laravel::Result<super::route_catalogue::preview::Preview> {
    use crate::support::route_catalogue::{preview, publish, selection};
    laravel::abort_if(report_target(subject, "").await? != target, 404)?;
    let route = publish::read(laravel::now().timestamp(), async |publication| {
        let publication = publication.or_abort(404)?;
        let selected = selection::find(&publication, subject).await?.or_abort(404)?;
        preview::preview(&publication, subject, selected, None)
            .await?
            .or_abort(404)
    })
    .await?;

    Ok(route)
}

/// The same distances along the segmented route for the review slider and confirmation email.
pub(crate) fn photo_guide(lines: &[Vec<[f64; 2]>]) -> Option<turlink_core::guide::Guide> {
    use turlink_core::follow::{Route, RoutePoint};
    use turlink_core::guide::Guide;
    let points: Vec<_> = lines
        .iter()
        .flat_map(|line| {
            line.iter().enumerate().map(|(i, &[lon, lat])| RoutePoint {
                lat,
                lon,
                new_segment: i == 0,
            })
        })
        .collect();
    Route::new(&points).map(Guide::new)
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_labels_leave_the_editors_note_and_valid_bullets_intact() {
        let note = "Added a bench.\n\n<text> & • community.editor.amend_edited\n• community.editor.amend_added";
        let mut row = json!({"changes":format!("• community.editor.amend_added\n\n{note}")});
        present_changes(&mut row);
        assert_eq!(row["changes"], note);

        let list = "• Added a bench.\n• community.editor.amend_moved\n• Moved a cabin.\ncommunity.editor.amend_more";
        let text = format!("{list}\n\n{note}");
        assert_eq!(
            change_summary(&text),
            format!("• Added a bench.\n• Moved a cabin.\n\n{note}")
        );
        assert_eq!(
            change_summary("• community.editor.amend_removed\n• community.editor.amend_edited"),
            ""
        );
    }

    #[test]
    fn ordinary_text_and_complete_summaries_are_returned_as_written() {
        for text in [
            "I saw • community.editor.amend_added",
            "community.editor.amend_added",
            "Editor note\n• community.editor.amend_removed",
            "• community.editor.amend_edited the marker",
            "• community.editor.amend_unknown",
            "• Added a bench.\n\n• community.editor.amend_moved",
            "• Parken er åpen.\n• Flyttet en benk.\n\nMore information.",
        ] {
            assert_eq!(change_summary(text), text);
        }
        let mut absent = Value::Null;
        present_changes(&mut absent);
        assert_eq!(absent, Value::Null);
    }
}
