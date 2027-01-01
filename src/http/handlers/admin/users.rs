//! The users of `/admin`: the table of accounts, searched, filtered, sorted and paged by its address, one
//! account's own page, and making, editing and deleting an account. What an administrator sees of a person is
//! their name, username, email address, dates, status, counts and two settings: never a trip, a position, a
//! share or a token.
//!
//! **What may be changed.** You cannot change any administrator's account here, including your own. Each change
//! locks the account's row, checks that it may still be changed and logs only the field names in the same
//! transaction (`models::AdminAction`).
//!
//! **Autosave.** An edit sends one field and the value it replaces (`was`). If the account holds neither the new
//! value nor the old one, someone else changed it meanwhile: nothing is written and the answer is `409` with what
//! is there now.
//!
//! **A new password** is made here and answered once, in the JSON of the request that made it: it is never a
//! prop of a page (the browser's history keeps those), never flashed to the session and never logged.
//!
//! The table is read in two steps. The first finds the 25 numbers of the page along an index of the chosen
//! order. By name and by creation time that index holds the number (`…_add_admin_reporting_indexes`) and
//! answers alone, however far in the page is; by username and by address it is the column's unique index,
//! so each row passed on the way is read from the table. The second step reads those 25 rows, with their
//! trips and when they were last seen, which would cost too much to read for every account of every list.
//! Ordering by one of those, or by status, does work it out for every account that matches, and only when its
//! header is pressed. With 100,000 accounts: last seen 0.5 s, trips 0.2 s, status 0.03 s. With 1,000: under 10 ms
//! (2026-12-22).
//!
//! **Last seen** is the newest of what the server already notes when an account does something: a browser's
//! or an app's sign-in and its last use, a passkey's last use, the last look at the trips shared with it, and
//! the last change to one of its trips. Nothing is written for the panel's sake, so it is absent for an account
//! that left no such trace.

use std::collections::BTreeMap;

use hyper::Uri;
use laravel::db::{self, AssertSqlSafe, col};
use laravel::http::{HeaderMap, header};
use laravel::inertia::{self, Inertia, Page, props};
use laravel::prelude::*;
use laravel::time::Timestamp;
use laravel::validation::{Rule, Rules, Sometimes, ValidatesRequest, invalid};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::calendar;
use crate::http::handlers::registrations::Register;
use crate::models::{Action, AdminAction, SignIn as SignInModel, User};
use crate::rules::UsernameFormat;
use crate::support::Locale;
use crate::support::browser_names::described;
use crate::support::clashes::refuse_clash;
use crate::support::locale::text_key;

/// The table of accounts.
pub const PATH: &str = "/admin/brukere";

/// The form that makes an account.
pub const CREATE_PATH: &str = "/admin/brukere/ny";

/// How many characters of a search are used.
const SEARCH_LIMIT: usize = 100;

/// How many sign-ins an account's page lists, the most recently used first.
const SIGN_INS_SHOWN: u64 = 50;

/// Which accounts the table lists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum Filter {
    #[default]
    All,
    /// Made this week.
    New,
    /// Started a trip this week that has since ended, as the dashboard counts them.
    Active,
    Banned,
    Admins,
}

/// The columns the table can be ordered by. The fixed list is what keeps a request's words out of the SQL.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum Sort {
    Name,
    Username,
    Email,
    #[default]
    Created,
    LastSeen,
    Trips,
    Status,
}

/// When an account was last seen, for a row of `users`. Each subquery has an index on the account's number.
///
/// It is computed here and stored nowhere. Whatever ends sign-ins (`User::end_sign_ins`: ban, unban, "sign out
/// everywhere", a new password) removes the browser and app-token rows it reads, so the value can then move back or
/// be empty. That is accepted: a column of its own would be a write made only for the panel.
const LAST_SEEN: &str = "GREATEST(
    users.shared_seen_at,
    (SELECT max(last_used_at) FROM browser_sign_ins WHERE user_id = users.id),
    (SELECT max(COALESCE(last_used_at, created_at)) FROM api_tokens WHERE user_id = users.id),
    (SELECT max(last_used_at) FROM passkeys WHERE user_id = users.id),
    (SELECT max(updated_at) FROM trips WHERE user_id = users.id)
)";

/// How many trips an account has, for a row of `users`.
const TRIPS: &str = "(SELECT count(*) FROM trips WHERE user_id = users.id)";

/// An account's status, for a row of `users`. The words are in the order the table sorts them.
const STATUS: &str =
    "CASE WHEN users.banned_at IS NOT NULL THEN 'banned' WHEN users.is_admin THEN 'admin' ELSE 'open' END";

impl Sort {
    fn value(self) -> db::Expr {
        match self {
            Sort::Name => col("name"),
            Sort::Username => col("username"),
            Sort::Email => col("email"),
            Sort::Created => col("created_at"),
            // Never seen is before everyone who was, not after as PostgreSQL has a NULL.
            Sort::LastSeen => db::expr(db::raw!(AssertSqlSafe(format!("COALESCE({LAST_SEEN}, '-infinity')")))),
            Sort::Trips => db::expr(db::raw!(AssertSqlSafe(TRIPS))),
            Sort::Status => db::expr(db::raw!(AssertSqlSafe(STATUS))),
        }
    }

    /// Whether two accounts can hold the same value, so that the account's number must decide between them. A username
    /// and an address are unique: each is a whole order by itself, served by the index that keeps it so.
    fn has_equals(self) -> bool {
        !matches!(self, Sort::Username | Sort::Email)
    }

    /// The direction a column starts in: names from A, dates from the newest, counts from the most.
    fn natural(self) -> Direction {
        match self {
            Sort::Created | Sort::LastSeen | Sort::Trips => Direction::Desc,
            _ => Direction::Asc,
        }
    }
}

/// Which way the chosen column runs: from the lowest value or from the highest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Asc,
    Desc,
}

/// The table's address. A value that is not one of these is dropped, so that an old link still opens.
#[laravel::query]
pub struct Listing {
    q: Option<String>,
    filter: Option<Filter>,
    sort: Option<Sort>,
    dir: Option<Direction>,
    page: Option<u64>,
}

/// What the address asked for, with every gap filled: what the page shows as chosen.
#[derive(Serialize)]
struct Filters {
    q: String,
    filter: Filter,
    sort: Sort,
    dir: Direction,
}

/// An account as a row of the table and as the head of its own page.
#[derive(Serialize, db::FromRow)]
struct Account {
    id: i64,
    name: String,
    username: String,
    email: String,
    created_at: Timestamp,
    last_seen_at: Option<Timestamp>,
    trips: i64,
    /// `banned`, `admin` or `open`.
    status: String,
}

/// One app or browser signed in to an account: what the app called the device or what kind of browser it is,
/// and when. Never a token or its hash.
#[derive(Serialize, db::FromRow)]
struct SignIn {
    name: Option<String>,
    /// A browser's kind and system, which become its `name` here and are not sent.
    #[serde(skip)]
    browser: Option<String>,
    #[serde(skip)]
    system: Option<String>,
    #[serde(skip)]
    is_browser: bool,
    created_at: Timestamp,
    last_used_at: Option<Timestamp>,
}

/// What an account has, counted.
#[derive(Serialize, db::FromRow)]
struct Counts {
    friends: i64,
    passkeys: i64,
    sign_ins: i64,
}

/// What is searched for, of what the address says: a control character is no part of a name or an address, and
/// PostgreSQL refuses a NUL outright.
fn search_text(q: Option<String>) -> String {
    q.unwrap_or_default()
        .chars()
        .filter(|character| !character.is_control())
        .take(SEARCH_LIMIT)
        .collect()
}

/// An account as a page that picks one is told of it.
#[derive(Serialize, db::FromRow)]
pub(super) struct Found {
    id: i64,
    username: String,
    name: String,
}

/// The first `limit` accounts by username that the table's search finds for `q`, without the account `except`;
/// none for an empty search.
pub(super) async fn find(q: Option<String>, except: &str, limit: u64) -> laravel::Result<Vec<Found>> {
    let filters = Filters {
        q: search_text(q),
        filter: Filter::All,
        sort: Sort::Username,
        dir: Direction::Asc,
    };
    if filters.q.is_empty() {
        return Ok(Vec::new());
    }
    let ids = ordered(matching(&filters, calendar::week_start()?), &filters)
        .filter(col("username").ne(except))
        .limit(limit)
        .pluck::<i64>("id")
        .await?;
    if ids.is_empty() {
        return Ok(Vec::new());
    }

    db::query!("SELECT id, username, name FROM users WHERE id IN ({...ids}) ORDER BY username")
        .select_as::<Found>()
        .await
}

/// The table and an account's page send every notice that a change to an account can leave there. Mark's land on
/// his own panel alone (`mark::press`), and are taken out again.
fn without_marks_notices(mut messages: BTreeMap<&'static str, &'static str>) -> BTreeMap<&'static str, &'static str> {
    messages.retain(|key, _| !key.starts_with("admin.notice.mark_"));
    messages
}

/// The users table in `locale`.
pub async fn index(locale: Locale, Query(listing): Query<Listing>, request: Request) -> laravel::Result<Page> {
    super::title(locale, "admin.users.title");

    let sort = listing.sort.unwrap_or_default();
    let filters = Filters {
        q: search_text(listing.q),
        filter: listing.filter.unwrap_or_default(),
        sort,
        dir: listing.dir.unwrap_or_else(|| sort.natural()),
    };

    let week = calendar::week_start()?;
    let total = matching(&filters, week).count().await?;
    let (page, pages) = super::page_within(total, listing.page);
    let ids = ordered(matching(&filters, week), &filters)
        .for_page(page, super::PER_PAGE)
        .pluck::<i64>("id")
        .await?;
    // The switcher keeps the search and the page, so that changing language does not lose the place.
    let address = match request.uri().query() {
        Some(query) => format!("{PATH}?{query}"),
        None => PATH.to_owned(),
    };

    Ok(inertia::render(
        "admin/Users",
        props! {
            messages => without_marks_notices(locale.messages(&[
                "admin.nav.",
                "admin.notice.",
                "admin.users.",
                // The menu of a row and its dialogs (`AccountActions.vue`).
                "admin.password.",
                "admin.user.actions",
                "admin.user.view",
                "admin.user.new_password",
                "admin.user.password_unknown",
                "admin.user.sign_out",
                "admin.user.ban",
                "admin.user.unban",
                "admin.user.delete",
                "admin.user.failed",
                "admin.user.cancel",
                "admin.user.close",
                "account.error.username_required",
                "admin.filter.",
                "admin.status.",
                "admin.table.",
                "account.field.",
                "nav.",
                "common.",
            ])),
            languages => Locale::switcher(&address),
            rows => accounts(&ids).await?,
            total,
            page,
            pages,
            filters,
        },
    ))
}

/// One account's page in `locale`, as `admin` sees it.
///
/// The number is taken as PostgreSQL holds it, an `i64`, and not through the `User` model: its key is a `u64`, and a
/// number past `i64::MAX` in the address then answered `500` instead of `404`.
pub async fn show(
    locale: Locale,
    Authenticated(admin): Authenticated<User>,
    Params(id): Params<i64>,
) -> laravel::Result<Page> {
    let Some(account) = accounts(&[id]).await?.pop() else {
        laravel::abort!(404);
    };
    // Two accounts are often open side by side, so each tab says whose it is.
    super::titled(&format!("@{} – {}", account.username, locale.t("admin.user.title")));
    // There is a row, so the number is one a `User` can hold.
    let user = User::find(id as u64).await?.or_abort(404)?;
    // A sign-in that has run out is none, whether or not the hourly prune has taken its row.
    let oldest_use = SignInModel::oldest_use();
    let counts = db::query!(
        "SELECT (SELECT count(*) FROM friendships WHERE requester_id = {id} AND state = 'accepted')
              + (SELECT count(*) FROM friendships WHERE addressee_id = {id} AND state = 'accepted') AS friends,
                (SELECT count(*) FROM passkeys WHERE user_id = {id}) AS passkeys,
                (SELECT count(*) FROM api_tokens
                  WHERE user_id = {id} AND COALESCE(last_used_at, created_at) > {oldest_use})
              + (SELECT count(*) FROM browser_sign_ins
                  WHERE user_id = {id} AND last_used_at > {oldest_use}) AS sign_ins"
    )
    .select_one_as::<Counts>()
    .await?
    .expect("a count is a row");
    let shown = SIGN_INS_SHOWN as i64;
    let sign_ins = db::query!(
        "SELECT name, browser, system, is_browser, created_at, last_used_at FROM (
            SELECT name, NULL AS browser, NULL AS system, false AS is_browser, created_at, last_used_at, id
              FROM api_tokens
             WHERE user_id = {id} AND COALESCE(last_used_at, created_at) > {oldest_use}
             UNION ALL
            SELECT NULL, browser, system, true, created_at, last_used_at, id
              FROM browser_sign_ins
             WHERE user_id = {id} AND last_used_at > {oldest_use}
         ) AS signed_in
          ORDER BY COALESCE(last_used_at, created_at) DESC, id DESC LIMIT {shown}"
    )
    .select_as::<SignIn>()
    .await?
    .into_iter()
    .map(|mut sign_in| {
        if sign_in.is_browser {
            let name = described(sign_in.browser.as_deref(), sign_in.system.as_deref(), locale);
            sign_in.name = Some(name);
        }
        sign_in
    })
    .collect::<Vec<_>>();

    Ok(inertia::render(
        "admin/User",
        props! {
            messages => without_marks_notices(locale.messages(&[
                "admin.nav.",
                "admin.notice.",
                "admin.password.",
                "admin.users.",
                "admin.status.",
                "admin.user.",
                "account.field.",
                "account.error.",
                "account.password.",
                "nav.",
                "common.",
            ])),
            languages => Locale::switcher(&format!("{PATH}/{id}")),
            account,
            counts,
            sign_ins,
            // Whether the page offers to change anything; every write checks again (`editable`).
            editable => !is_protected(&user, &admin),
            settings => json!({
                "accept_friend_requests": user.accept_friend_requests,
                "share_gpx": user.share_gpx,
            }),
            // Only here, and only while the account is banned: unbanning erases it.
            ban_note => user.ban_note,
        },
    ))
}

/// The form that makes an account, in `locale`.
pub async fn create(locale: Locale) -> laravel::Result<Page> {
    // Not the heading's words, which are also the title of the public page for a new account.
    super::titled(locale.t("admin.create.page_title"));

    Ok(inertia::render(
        "admin/UserCreate",
        props! {
            messages => locale.messages(&[
                "admin.nav.",
                "admin.create.",
                "admin.password.",
                "account.field.",
                "account.placeholder.",
                "account.password.",
                "account.error.",
                "nav.",
                "common.",
            ]),
            languages => Locale::switcher(CREATE_PATH),
        },
    ))
}

/// Makes an account by the rules of the register form (`registrations::Register`), with a password made here
/// that the answer carries once. The administrator stays signed in as themself.
///
/// JSON: `201 { id, username, password }`, or `422` with the form's text keys.
pub async fn store(Authenticated(admin): Authenticated<User>, mut request: Request) -> laravel::Result<Response> {
    let password = User::new_password();
    let given = password.clone();
    // The server's password takes the place of whatever the request may hold, before the rules read it.
    request.transform_input(move |input| {
        input.insert("password".to_owned(), Value::String(given.clone()));
    });
    let form: Register = request.validate().await?;

    let user = db::transaction(async |_| {
        let user = form.create_user().await?;
        AdminAction::record(admin.id, Action::Create, Some(user.id), &[]).await?;
        Ok(user)
    })
    .await?;

    let body = json!({ "id": user.id, "username": user.username, "password": password });
    Ok((StatusCode::CREATED, Json(body)).into_response())
}

/// One autosave: the one field that changes, with the rules of a new account, and in `was` the value the page
/// saw in it. The two switches are the account's own settings (`profile::UpdateSettings`).
#[laravel::input]
pub struct UpdateAccount {
    #[validate(
        required.message("account.error.name_required"),
        max_length(95).message("account.error.name_long"),
        regex(r"\A[^\p{Cc}]*\z").message("account.error.name_chars")
    )]
    name: Sometimes<String>,
    #[transform(lowercase)]
    #[validate(
        bail,
        required.message("account.error.username_required"),
        UsernameFormat
    )]
    username: Sometimes<String>,
    #[transform(lowercase)]
    #[validate(
        bail,
        required.message("account.error.email_required"),
        email.message("account.error.email_format"),
        max_length(255).message("account.error.email_format")
    )]
    email: Sometimes<String>,
    #[validate(required.message("api.error.required"))]
    accept_friend_requests: Sometimes<bool>,
    #[validate(required.message("api.error.required"))]
    share_gpx: Sometimes<bool>,
    was: Was,
}

/// The value an autosave replaces, under the field's own name.
#[laravel::input]
pub struct Was {
    name: Sometimes<String>,
    #[transform(lowercase)]
    username: Sometimes<String>,
    #[transform(lowercase)]
    email: Sometimes<String>,
    accept_friend_requests: Sometimes<bool>,
    share_gpx: Sometimes<bool>,
}

impl ValidatesRequest for UpdateAccount {
    async fn authorize(request: &Request) -> laravel::Result<bool> {
        request.authenticated().await
    }

    /// A username and an address are unique among the *other* accounts: the one the address names keeps its own.
    async fn rules(&self, request: &Request, rules: Rules) -> laravel::Result<Rules> {
        let id: i64 = request.route("user").and_then(|id| id.parse().ok()).or_abort(404)?;

        Ok(rules
            .field(
                "username",
                [Rule::unique(User::username)
                    .ignore(id)
                    .message("account.error.username_taken")],
            )
            .field(
                "email",
                [Rule::unique(User::email)
                    .ignore(id)
                    .message("account.error.email_taken")],
            ))
    }
}

impl UpdateAccount {
    /// The one field sent, its new value and the value it replaces. `None` unless there is exactly one field
    /// and `was` holds the same one.
    fn change(&self) -> Option<(&'static str, Value, Value)> {
        fn value<T: Serialize>(sent: &Sometimes<T>) -> Option<Value> {
            sent.present().map(|value| json!(value))
        }
        let mut sent = [
            ("name", value(&self.name), value(&self.was.name)),
            ("username", value(&self.username), value(&self.was.username)),
            ("email", value(&self.email), value(&self.was.email)),
            (
                "accept_friend_requests",
                value(&self.accept_friend_requests),
                value(&self.was.accept_friend_requests),
            ),
            ("share_gpx", value(&self.share_gpx), value(&self.was.share_gpx)),
        ]
        .into_iter()
        .filter(|(_, new, _)| new.is_some());

        match (sent.next(), sent.next()) {
            (Some((field, Some(new), Some(was))), None) => Some((field, new, was)),
            _ => None,
        }
    }
}

/// Saves one field. A new email address has been verified by nobody. JSON: `200 { value }` with what the
/// account now holds, `409 { message, current }` when someone else got there first, `403` for a protected
/// account and `422` with the form's text keys. Saving what is already there changes and logs nothing.
pub async fn update(
    Authenticated(admin): Authenticated<User>,
    Params(id): Params<i64>,
    Valid(form): Valid<UpdateAccount>,
) -> laravel::Result<Response> {
    let Some((field, new, was)) = form.change() else {
        laravel::abort!(422);
    };

    db::transaction(async |_| {
        let mut user = editable(&admin, id).await?;
        let current = match field {
            "name" => json!(user.name),
            "username" => json!(user.username),
            "email" => json!(user.email),
            "accept_friend_requests" => json!(user.accept_friend_requests),
            _ => json!(user.share_gpx),
        };
        if current == new {
            return Ok(Json(json!({ "value": current })).into_response());
        }
        if current != was {
            let body = json!({ "message": text_key("admin.user.conflict"), "current": current });
            return Ok((StatusCode::CONFLICT, Json(body)).into_response());
        }

        let mut update = user.update();
        if let Some(name) = form.name.present() {
            update = update.name(name.as_str());
        }
        if let Some(username) = form.username.present() {
            update = update.username(username.as_str());
        }
        if let Some(email) = form.email.present() {
            update = update.email(email.as_str()).email_verified_at(None::<Timestamp>);
        }
        if let Some(accept) = form.accept_friend_requests.present() {
            update = update.accept_friend_requests(*accept);
        }
        if let Some(gpx) = form.share_gpx.present() {
            update = update.share_gpx(*gpx);
        }
        refuse_clash(async move || update.await).await?;
        AdminAction::record(admin.id, Action::Update, Some(user.id), &[field]).await?;

        Ok(Json(json!({ "value": new })).into_response())
    })
    .await
}

/// The confirmation of a delete: the person's username, typed, with or without its `@`.
#[laravel::input]
#[validate(authenticated)]
pub struct DeleteAccount {
    #[validate(required.message("account.error.username_required"))]
    username: String,
}

/// Deletes the account for good (`User::erase`), once its username has been typed, and goes to the table, as it was if
/// it was asked for there. The account's signed-in devices are told it is gone, as after the person's own delete.
pub async fn destroy(
    locale: Locale,
    headers: HeaderMap,
    inertia: Inertia,
    Authenticated(admin): Authenticated<User>,
    Params(id): Params<i64>,
    Valid(form): Valid<DeleteAccount>,
) -> laravel::Result<Redirect> {
    db::transaction(async |_| {
        User::lock_before_erase().await?;
        let user = editable(&admin, id).await?;
        if form.username.trim_start_matches('@').to_lowercase() != user.username {
            invalid!(username => "admin.user.delete_mismatch");
        }
        erase(&admin, user).await
    })
    .await?;

    // Back must not show the account's page again from the browser's history.
    inertia.clear_history();
    inertia::flash("notice", "admin.notice.deleted")?;

    Ok(back_to_table_or(locale, &headers, PATH))
}

/// Deletes an account that [`editable`] gave, and logs it. The transaction and its first lock
/// (`User::lock_before_erase`) are the caller's.
pub(super) async fn erase(admin: &User, user: User) -> laravel::Result<()> {
    let gone = user.id;
    user.erase().await?;

    AdminAction::record(admin.id, Action::Delete, Some(gone), &[]).await
}

/// Where a change goes when it is done: back to the table with its search, order and page if it was made there, and
/// otherwise to `page` of the panel.
pub(super) fn back_to_table_or(locale: Locale, headers: &HeaderMap, page: &str) -> Redirect {
    let table = headers
        .get(header::REFERER)
        .and_then(|referer| referer.to_str().ok()?.parse::<Uri>().ok())
        .filter(|from| from.path() == locale.path(PATH))
        // The path and the query alone: another host's address is only ever a page of ours.
        .and_then(|from| Some(from.path_and_query()?.to_string()));

    Redirect::to(table.unwrap_or_else(|| locale.path(page)))
}

/// The account `id` with its row locked until the transaction ends, for a change `admin` is about to make to
/// it: `404` when there is none, `403` when it is protected ([`is_protected`]).
pub(super) async fn editable(admin: &User, id: i64) -> laravel::Result<User> {
    editable_if_there(admin, id).await?.or_abort(404)
}

/// As [`editable`], with `None` for an account that is not there.
pub(super) async fn editable_if_there(admin: &User, id: i64) -> laravel::Result<Option<User>> {
    let found = db::query!("SELECT id FROM users WHERE id = {id} FOR UPDATE")
        .select_one_as::<i64>()
        .await?;
    if found.is_none() {
        return Ok(None);
    }
    // Read after the lock, so that a grant of admin rights made meanwhile is seen.
    let user = User::find(id as u64).await?.or_abort(404)?;
    if is_protected(&user, admin) {
        laravel::abort!(403, text_key("admin.user.protected"));
    }

    Ok(Some(user))
}

/// Whether the panel may not change `user`: an administrator's account, `admin`'s own included.
fn is_protected(user: &User, admin: &User) -> bool {
    user.is_admin || user.id == admin.id
}

/// The accounts that `filters` asks for, in no order.
fn matching(filters: &Filters, week: Timestamp) -> db::Builder {
    // The table writes a username as `@name`, so that is searched for too. No username holds an `@`, and an address
    // is searched for as typed.
    let username = filters.q.strip_prefix('@').unwrap_or(&filters.q);
    let users = db::table("users").when(!filters.q.is_empty(), |query| {
        // `contains` escapes `%`, `_` and `\`, and is `ILIKE` on PostgreSQL: the trigram index serves it.
        query.filter(
            col("name").contains(&filters.q) | col("username").contains(username) | col("email").contains(&filters.q),
        )
    });

    match filters.filter {
        Filter::All => users,
        Filter::New => users.filter(col("created_at").ge(week)),
        Filter::Active => users.filter(
            col("id").is_in(
                db::table("trips")
                    .select(["user_id"])
                    .filter(!col("ended_at").is_null() & col("started_at").ge(week)),
            ),
        ),
        Filter::Banned => users.filter(!col("banned_at").is_null()),
        Filter::Admins => users.filter(col("is_admin").eq(true)),
    }
}

/// `users` in the chosen order, with `id` in the same direction to decide between equals.
fn ordered(users: db::Builder, filters: &Filters) -> db::Builder {
    let value = filters.sort.value();
    let equals = filters.sort.has_equals();

    match filters.dir {
        Direction::Asc => users
            .order_by(value.asc())
            .when(equals, |users| users.order_by(col("id").asc())),
        Direction::Desc => users
            .order_by(value.desc())
            .when(equals, |users| users.order_by(col("id").desc())),
    }
}

/// The accounts with these numbers, in this order.
async fn accounts(ids: &[i64]) -> laravel::Result<Vec<Account>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut found = db::table("users")
        .select(["id", "name", "username", "email", "created_at"])
        .add_select([
            db::raw!(AssertSqlSafe(LAST_SEEN)).alias("last_seen_at"),
            db::raw!(AssertSqlSafe(TRIPS)).alias("trips"),
            db::raw!(AssertSqlSafe(STATUS)).alias("status"),
        ])
        .filter(col("id").is_in(ids.to_vec()))
        .get::<Account>()
        .await?;
    found.sort_by_key(|account| ids.iter().position(|id| *id == account.id));

    Ok(found)
}
