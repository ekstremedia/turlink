//! What a public id is in a publication: a route the source marks, or an outing a review made (`docs/app-api.md`,
//! "The route catalogue"). Ids of trips and share codes are in other tables, which nothing here reads, so they are
//! unknown here like any other.

use laravel::db;
use laravel::str::Uuid;

use super::publish::Publication;
use super::review::Lapse;
use super::stage::failure;

/// Something a publication has to show.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Selected {
    Route {
        /// Its number in the generation.
        group: i32,
    },
    Outing {
        review: i64,
        /// Its route's number in the generation.
        group: i32,
        /// Whether it may be followed. One that may not is shown only when its day has passed or it is suspended.
        state: Result<(), Lapse>,
    },
}

/// What `id` is, or `None` when there is nothing to show of it: unknown, withdrawn, left out of what can be found,
/// or a review that lapsed for another reason than its day or a suspension. Call it inside the
/// [`publish::read`](super::publish::read) that gave the publication.
pub async fn find(publication: &Publication, id: Uuid) -> laravel::Result<Option<Selected>> {
    let generation = publication.generation_id;

    if let Some(review) = publication.reviews.iter().find(|review| review.outing == id) {
        let state = review.eligibility;
        if !matches!(state, Ok(()) | Err(Lapse::Expired | Lapse::Suspended)) {
            return Ok(None);
        }
        let review = review.review_id;
        // One that is suspended may also have lapsed in this generation, and then holds nothing.
        let group = db::query!(
            "SELECT g.id
               FROM route_reviews r
               JOIN route_outings o ON o.id = r.outing_id
               JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id AND c.lapse IS NULL
               JOIN route_groups g ON g.generation_id = {generation} AND g.identity_id = o.identity_id
              WHERE r.id = {review}"
        )
        .scalar::<i32>()
        .await
        .map_err(failure)?;

        return Ok(group.map(|group| Selected::Outing { review, group, state }));
    }

    let group = db::query!(
        "SELECT g.id
           FROM route_identities i
           JOIN route_groups g ON g.generation_id = {generation} AND g.identity_id = i.id
           JOIN route_summaries s ON s.generation_id = g.generation_id AND s.group_id = g.id
          WHERE i.public_id = {id}::uuid"
    )
    .scalar::<i32>()
    .await
    .map_err(failure)?;

    Ok(group.map(|group| Selected::Route { group }))
}
