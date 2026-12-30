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
    let info = author::overview(id, &q, sort, dir, page).await?;
    let edits = author::edits::index(id, edits_page).await?;
    // A withdrawal can shorten either list. The queries return the last available page for a stale link.
    let page = page.min(1 + (info.matched - 1) / author::PAGE);
    let edits_page = edits_page.min(1 + (edits.total - 1) / author::PAGE);
    let viewer: Option<User> = request.user().await?;
    let friend = match &viewer {
        Some(user) if user.id != info.owner_id as u64 => relationship(user.id, info.owner_id).await?,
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
