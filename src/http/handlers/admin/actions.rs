//! The log of `/admin`: what administrators have changed, newest first (`models::AdminAction`). An account
//! that has since been deleted keeps its number and has no username.

use laravel::config::Section;
use laravel::db::{self, Json};
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use laravel::time::Timestamp;
use serde::Serialize;

use crate::config::tiles::Tiles;
use crate::models::AdminAction;
use crate::support::Locale;

/// The log's address. A page that is no number is dropped.
#[laravel::query]
pub struct Listing {
    page: Option<u64>,
}

/// One row of the log, with the usernames of the two accounts as they are now.
#[derive(Serialize, db::FromRow)]
struct Entry {
    id: i64,
    created_at: Timestamp,
    action: String,
    admin_id: i64,
    admin: Option<String>,
    user_id: Option<i64>,
    account: Option<String>,
    fields: Json<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    route_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<i64>,
}

/// The log in `locale`.
pub async fn index(locale: Locale, Query(listing): Query<Listing>, tiles: Section<Tiles>) -> laravel::Result<Page> {
    super::title(locale, "admin.log.title");

    let total = AdminAction::query().count().await?;
    let (page, pages) = super::page_within(total, listing.page);
    let (limit, offset) = (super::PER_PAGE as i64, ((page - 1) * super::PER_PAGE) as i64);
    // The ids grow with time, so the primary key is the order and its index.
    let rows = db::query!(
        "SELECT a.id, a.created_at, a.action, a.admin_id, admin.username AS admin,
                a.user_id, account.username AS account, a.fields, v.title AS route_title, v.revision
           FROM (SELECT * FROM admin_actions ORDER BY id DESC LIMIT {limit} OFFSET {offset}) a
           LEFT JOIN users admin ON admin.id = a.admin_id
           LEFT JOIN users account ON account.id = a.user_id
           LEFT JOIN visible_route_review_actions v ON v.action_id = a.id
          ORDER BY a.id DESC"
    )
    .select_as::<Entry>()
    .await?;
    let address = match page {
        1 => "/admin/actions".to_owned(),
        page => format!("/admin/actions?page={page}"),
    };

    let mut messages = locale.messages(&[
        "admin.nav.",
        "admin.log.",
        "admin.action.",
        "admin.table.",
        "account.field.",
        "nav.",
        "common.",
    ]);
    if rows.iter().any(|row| row.route_title.is_some()) {
        messages.extend(locale.messages(&[
            "admin.reviews.",
            "map.profile.",
            "trip.story.",
            "community.editor.activity.",
            "community.editor.grade.",
            "community.editor.finish.",
            "community.editor.suitable.",
            "community.editor.preview",
            "community.editor.places",
            "community.editor.title",
            "community.editor.description",
            "community.editor.date",
            "community.editor.time",
        ]));
    }
    // Only a developer's own site writes rows of Mark's, so a log without one on its page is not sent their
    // names. The rows decide and not the address: a developer's database keeps them under any host name.
    if !rows.iter().any(|row| row.action.starts_with("mark_")) {
        messages.retain(|key, _| !key.starts_with("admin.action.mark_"));
    }

    Ok(inertia::render(
        "admin/Actions",
        props! {
            messages,
            languages => Locale::switcher(&address),
            tilesUrl => tiles.url.as_str(),
            rows,
            total,
            page,
            pages,
        },
    ))
}
