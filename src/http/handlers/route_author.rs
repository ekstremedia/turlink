//! The publications and publicly credited edits behind a route byline. There is no account lookup by name.

use laravel::db;
use laravel::head::{self, Head};
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::json;

use super::api::community_routes::author;
use crate::models::User;
use crate::support::Locale;

/// The page's address in Bokmål. It is nobody's public page, so it is not in `PublicPage`.
pub const PATH: &str = "/ruter/{id}/forfatter";

/// Independent pages let the route search stay in place while reading older edits.
#[laravel::query]
pub struct Listing {
    photo: Option<String>,
    q: Option<String>,
    sort: Option<String>,
    dir: Option<String>,
    page: Option<i64>,
    edits_page: Option<i64>,
}

/// Render only current public credits and publication totals, never the account's trip statistics.
pub async fn show(
    locale: Locale,
    Params(id): Params<String>,
    Query(list): Query<Listing>,
    request: Request,
) -> laravel::Result<Page> {
    let id = Uuid::parse_str(&id).ok().or_abort(404)?;
    let q: String = list.q.as_deref().unwrap_or_default().trim().chars().take(120).collect();
    let sort = list
        .sort
        .as_deref()
        .filter(|key| matches!(*key, "title" | "distance" | "ascent" | "grade" | "activity"))
        .unwrap_or("date");
    let dir = match list.dir.as_deref() {
        Some(d @ ("asc" | "desc")) => d,
        _ if matches!(sort, "title" | "activity" | "grade") => "asc",
        _ => "desc",
    };
    let page = list.page.unwrap_or(1).max(1);
    let edits_page = list.edits_page.unwrap_or(1).max(1);
    let photo = list
        .photo
        .as_deref()
        .map(Uuid::parse_str)
        .transpose()
        .ok()
        .or_abort(404)?;
    if let Some(key) = photo {
        let target = db::query!("SELECT target FROM published_route_photos WHERE id={key} AND subject={id}")
            .scalar::<String>()
            .await?
            .or_abort(404)?;
        if target != "community" {
            laravel::abort_if(crate::support::community::report_target(id, "").await? != target, 404)?;
        }
    }
    let info = author::overview(id, photo, &q, sort, dir, page).await?;
    let edits = author::edits::index(info.owner_id, &info.author, edits_page).await?;
    let photos = recent_photos(info.owner_id, &info.author).await?;
    // A withdrawal can shorten either list. The queries return the last available page for a stale link.
    let page = page.min(1 + (info.matched - 1) / author::PAGE);
    let edits_page = edits_page.min(1 + (edits.total - 1) / author::PAGE);
    let viewer: Option<User> = request.user().await?;
    let friend = match &viewer {
        Some(user) if photo.is_none() && user.id != info.owner_id as u64 => {
            relationship(user.id, info.owner_id).await?
        }
        _ => None,
    };

    let mut address = PATH.replace("{id}", &id.to_string());
    if let Some(query) = request.uri().query() {
        address.push('?');
        address.push_str(query);
    }
    head::merge(
        Head::new()
            .title(locale.t("routes.author.title").replace("{name}", &info.author))
            .hidden_from_robots(),
    );
    Ok(inertia::render(
        "RouteAuthor",
        props! {
            messages => locale.messages(&[
                "nav.", "common.", "contributor.", "routes.activity.", "routes.grade.", "routes.author.title",
                "routes.community.add_friend", "friends.failed", "api.error.friend_unavailable", "account.error.throttled",
            ]),
            languages => Locale::switcher(&address),
            anchor => id,
            photoAnchor => photo,
            photos => photos,
            author => info.author,
            gravatar => info.gravatar,
            friend => friend,
            viewerId => viewer.map(|user| user.id),
            stats => json!({"routes": info.total, "distance_m": info.distance_m, "ascent_m": info.ascent_m, "edits": edits.total}),
            filters => json!({"q": q, "sort": sort, "dir": dir, "page": page, "edits_page": edits_page}),
            routes => info.routes,
            matched => info.matched,
            edits => edits.edits,
            perPage => author::PAGE,
        },
    ))
}

/// Offer a request only when allowed. Existing relationships are the visitor's own, and blocks have no public label.
async fn relationship(viewer: u64, owner: i64) -> laravel::Result<Option<String>> {
    db::query!(
        "SELECT CASE WHEN f.state = 'accepted' THEN 'friends'
                     WHEN f.requester_id = {viewer} THEN 'sent'
                     WHEN f.addressee_id = {viewer} THEN 'received'
                     ELSE 'ask' END
           FROM users u LEFT JOIN friendships f ON
                least(f.requester_id,f.addressee_id) = least({viewer}::bigint,{owner})
            AND greatest(f.requester_id,f.addressee_id) = greatest({viewer}::bigint,{owner})
          WHERE u.id = {owner} AND u.banned_at IS NULL
            AND (f.id IS NOT NULL OR u.accept_friend_requests)
            AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = {viewer} AND blocked_id = {owner})"
    )
    .scalar::<String>()
    .await
}

/// Keep each day's uploads together. The same catalogue generation and eligible outings govern every row.
async fn recent_photos(owner: i64, username: &str) -> laravel::Result<Vec<serde_json::Value>> {
    use crate::support::route_catalogue::{publish, review::Lapse};
    publish::read(laravel::now().timestamp(), async |publication| {
        let generation = publication.as_ref().map(|p| p.generation_id);
        let reviews = json!(
            publication
                .iter()
                .flat_map(|p| p.reviews.iter())
                .filter(|r| matches!(r.eligibility, Ok(()) | Err(Lapse::Expired | Lapse::Suspended)))
                .map(|r| r.review_id)
                .collect::<Vec<_>>()
        );
        db::query!(
            "WITH credited AS MATERIALIZED (
                SELECT f.subject,f.id,f.target,f.created_at
                  FROM route_photos f JOIN published_route_photos p ON p.id=f.id
                 WHERE f.kind='route' AND f.owner_id={owner} AND f.photographer={username}
             ), live AS (
                SELECT f.*,p.title FROM credited f JOIN public_contributed_routes p ON p.route_id=f.subject
                 WHERE f.target='community'
                UNION ALL
                SELECT f.*,s.name FROM credited f JOIN route_identities i ON i.public_id=f.subject
                  JOIN route_groups g ON g.generation_id={generation} AND g.identity_id=i.id
                  JOIN route_summaries s ON s.generation_id=g.generation_id AND s.group_id=g.id
                 WHERE f.target='route:'||encode(g.content_hash,'hex')
                UNION ALL
                SELECT f.*,r.document->>'title' FROM credited f JOIN route_outings o ON o.public_id=f.subject
                  JOIN route_reviews r ON r.outing_id=o.id AND f.target='outing:'||r.id::text
                  JOIN route_outing_outcomes c ON c.review_id=r.id AND c.generation_id={generation} AND c.lapse IS NULL
                  JOIN route_groups g ON g.identity_id=o.identity_id AND g.generation_id=c.generation_id
                 WHERE r.id IN (SELECT value::bigint FROM jsonb_array_elements_text({reviews}::jsonb))
             )
             SELECT jsonb_build_object('route',subject,'title',title,'count',count(*),
                    'photo',(array_agg(id ORDER BY created_at DESC,id))[1],
                    'date',created_at::date)
             FROM live GROUP BY subject,title,created_at::date ORDER BY max(created_at) DESC,subject LIMIT 20"
        )
        .select_as::<serde_json::Value>()
        .await
    })
    .await
}
