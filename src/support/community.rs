//! Resolving a public route to the exact ground a walker reported. A catalogue identity may survive a reroute.
use laravel::db;
use laravel::prelude::*;
use laravel::str::Uuid;

use super::route_catalogue::{
    publish,
    selection::{self, Selected},
};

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

fn require_revision(asked: &str, current: i64) -> laravel::Result<()> {
    if !asked.is_empty() && asked != current.to_string() {
        laravel::abort!(409);
    }
    Ok(())
}
