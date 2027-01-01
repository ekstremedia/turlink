//! What the pages of `/admin` show (`src/http/handlers/admin/`): the dashboard's figures and graphs by
//! Norwegian days, the users table's search, filters, orders and pages, one account's page and the log.
//! Who may reach them is `tests/admin.rs`. Every person, address and token here is made up.

use std::collections::BTreeSet;

use app::models::{Action, AdminAction, ApiToken, BrowserSignIn, User};
use app::support::Locale;
use app::support::browser_names::BrowserName;
use laravel::db;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use laravel::time::{Timestamp, ToSpan};
use serde_json::{Value, json};

/// A Tuesday after the clocks went back (25 October 2026), at 13:00 in Norway.
const NOW: &str = "2026-10-27T12:00:00Z";

fn at(time: &str) -> Timestamp {
    time.parse().expect("a time")
}

/// Stops the clock at `time`.
fn set_clock(app: &Application, time: &str) {
    app.travel_to(at(time).in_tz("UTC").expect("UTC"));
}

/// An account made when the clock says.
async fn account(name: &str, handle: &str) -> laravel::Result<User> {
    create!(User::factory() {
        name: name,
        username: handle,
        email: format!("{handle}@example.com"),
        password: "correct-horse",
    })
    .await
}

async fn administrator() -> laravel::Result<User> {
    let mut user = account("Mari Admin", "mari").await?;
    update!(user { is_admin: true }).await?;

    Ok(user)
}

async fn made(user: &User, time: &str) -> laravel::Result<()> {
    let (id, made) = (user.id as i64, at(time));
    db::query!("UPDATE users SET created_at = {made} WHERE id = {id}")
        .update()
        .await?;

    Ok(())
}

async fn ban(user: &User) -> laravel::Result<()> {
    let (id, now) = (user.id as i64, laravel::now().timestamp());
    db::query!("UPDATE users SET banned_at = {now} WHERE id = {id}")
        .update()
        .await?;

    Ok(())
}

/// Firefox on Windows signs in to `user`'s account, now.
async fn signed_in_browser(user: &User) -> laravel::Result<()> {
    let name = BrowserName {
        browser: Some("Firefox"),
        system: Some("Windows"),
    };
    BrowserSignIn::start(user, name, (None, None))
        .await?
        .expect("the account is open");

    Ok(())
}

/// A trip of `user` that began at `started`, `metres` long, ended or still being recorded.
async fn trip(user: &User, started: &str, metres: f64, ended: bool) -> laravel::Result<()> {
    let (id, started) = (user.id as i64, at(started));
    let ended = ended.then_some(started);
    db::query!(
        "INSERT INTO trips (uuid, user_id, started_at, ended_at, distance_m, created_at, updated_at)
         VALUES (gen_random_uuid(), {id}, {started}, {ended}, {metres}, {started}, {started})"
    )
    .statement()
    .await?;

    Ok(())
}

/// A page of the panel, asked for by an administrator who has just confirmed.
async fn open(app: &Application, admin: &User, path: &str) -> TestResponse {
    let now = laravel::now().timestamp().as_second();

    app.get(path)
        .acting_as(admin)
        .with_session(json!({ "admin_confirmed": { "user_id": admin.id, "at": now } }))
        .await
}

/// The props of a page that must be there.
async fn props(app: &Application, admin: &User, path: &str) -> Value {
    let response = open(app, admin, path).await;
    response.assert_ok();

    Value::Object(response.assert_inertia().page().props.clone())
}

/// The usernames of the rows of a users table, in its order.
fn usernames(props: &Value) -> Vec<String> {
    props["rows"]
        .as_array()
        .expect("rows")
        .iter()
        .map(|row| row["username"].as_str().expect("a username").to_owned())
        .collect()
}

async fn listed(app: &Application, admin: &User, query: &str) -> Vec<String> {
    usernames(&props(app, admin, &format!("/admin/brukere{query}")).await)
}

fn keys(value: &Value) -> BTreeSet<&str> {
    value
        .as_object()
        .expect("an object")
        .keys()
        .map(String::as_str)
        .collect()
}

// ---------------------------------------------------------------------------------------------
// The dashboard
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_dashboard_counts_norwegian_days_around_midnight_and_the_clock_change(
    app: Application,
) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;
    made(&admin, "2024-01-01T12:00:00Z").await?;
    // This week began at midnight before 21 October: 22:00 UTC, in summer time.
    for (handle, time) in [
        ("before_week", "2026-10-20T21:59:59Z"),
        ("first_of_week", "2026-10-20T22:00:00Z"),
        ("early_25th", "2026-10-24T22:30:00Z"),
        ("late_25th", "2026-10-25T22:59:59Z"),
        ("on_26th", "2026-10-25T23:00:00Z"),
        // The twelve months begin with November 2025, in winter time.
        ("first_month", "2025-10-31T23:00:00Z"),
        ("too_old", "2025-10-31T22:59:59Z"),
    ] {
        made(&account("Ola Eksempel", handle).await?, time).await?;
    }
    let user = async |handle: &str| {
        User::query()
            .filter(User::username.eq(handle))
            .first()
            .await
            .map(|user| user.expect("made above"))
    };
    ban(&user("too_old").await?).await?;
    let walker = user("first_of_week").await?;
    trip(&walker, "2026-10-20T22:00:00Z", 1_500.0, true).await?;
    trip(&walker, "2026-10-21T10:00:00Z", 240.0, true).await?;
    // Last week, and one that has not ended: neither makes its account active.
    trip(&user("before_week").await?, "2026-10-20T21:59:59Z", 2_000.0, true).await?;
    trip(&user("on_26th").await?, "2026-10-26T12:00:00Z", 9_000.0, false).await?;
    // A device's clock a day ahead: the graph has no bar for tomorrow.
    trip(&walker, "2026-10-27T23:30:00Z", 5_000.0, true).await?;

    let props = props(&app, &admin, "/admin").await;

    assert_eq!(
        props["figures"],
        json!({ "accounts": 8, "new": 4, "active": 1, "banned": 1 })
    );
    let daily = &props["daily"];
    assert_eq!(daily["from"], "2026-09-28");
    let only = |days: &[(usize, f64)], length: usize| {
        let mut values = vec![0.0; length];
        for (index, value) in days {
            values[*index] = *value;
        }
        values
    };
    let numbers = |value: &Value| -> Vec<f64> {
        value
            .as_array()
            .expect("a series")
            .iter()
            .map(|number| number.as_f64().expect("a number"))
            .collect()
    };
    // Index 22 is 20 October, 27 is the day of the clock change, 29 is today.
    assert_eq!(
        numbers(&daily["accounts"]),
        only(&[(22, 1.0), (23, 1.0), (27, 2.0), (28, 1.0)], 30)
    );
    assert_eq!(numbers(&daily["trips"]), only(&[(22, 1.0), (23, 2.0)], 30));
    assert_eq!(numbers(&daily["km"]), only(&[(22, 2.0), (23, 1.7)], 30));
    let monthly = &props["monthly"];
    assert_eq!(monthly["from"], "2025-11-01");
    assert_eq!(numbers(&monthly["accounts"]), only(&[(0, 1.0), (11, 5.0)], 12));
    assert_eq!(numbers(&monthly["trips"]), only(&[(11, 3.0)], 12));
    assert_eq!(numbers(&monthly["km"]), only(&[(11, 3.7)], 12));
    assert_eq!(props["counted_at"], "2026-10-27T12:00:00.000Z");

    // Each account figure is the length of the list it opens.
    for (filter, figure) in [("all", 8), ("new", 4), ("active", 1), ("banned", 1)] {
        let list = self::props(&app, &admin, &format!("/admin/brukere?filter={filter}")).await;
        assert_eq!(list["total"], figure, "{filter}");
    }

    Ok(())
}

#[laravel::test]
async fn the_dashboards_totals_are_counted_at_most_every_ten_minutes(app: Application) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;
    assert_eq!(props(&app, &admin, "/admin").await["figures"]["accounts"], 1);
    account("Ola Eksempel", "ola").await?;

    app.travel(9.minutes().seconds(59));
    assert_eq!(props(&app, &admin, "/admin").await["figures"]["accounts"], 1);
    app.travel(1.seconds());
    let counted_again = props(&app, &admin, "/admin").await;

    assert_eq!(counted_again["figures"]["accounts"], 2);
    assert_eq!(counted_again["counted_at"], "2026-10-27T12:10:00.000Z");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The users table
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn a_row_holds_what_the_table_shows_and_nothing_else(app: Application) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;
    trip(&admin, "2026-10-01T10:00:00Z", 100.0, true).await?;
    trip(&admin, "2026-10-02T10:00:00Z", 100.0, false).await?;

    let props = props(&app, &admin, "/admin/brukere").await;

    assert_eq!(
        keys(&props["rows"][0]),
        BTreeSet::from([
            "created_at",
            "email",
            "id",
            "last_seen_at",
            "name",
            "status",
            "trips",
            "username"
        ])
    );
    assert_eq!(
        props["rows"][0],
        json!({
            "id": admin.id, "name": "Mari Admin", "username": "mari", "email": "mari@example.com",
            "created_at": NOW, "last_seen_at": "2026-10-02T10:00:00Z", "trips": 2, "status": "admin",
        })
    );
    assert_eq!(
        props["filters"],
        json!({ "q": "", "filter": "all", "sort": "created", "dir": "desc" })
    );
    assert_eq!(
        (&props["total"], &props["page"], &props["pages"]),
        (&json!(1), &json!(1), &json!(1))
    );

    Ok(())
}

#[laravel::test]
async fn search_matches_name_username_and_email_and_takes_wildcards_literally(app: Application) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;
    for (name, handle) in [
        ("Bjørg Østli", "bjorg"),
        ("Per 100% Sikker", "per"),
        ("Kari Nordmann", "kari_n"),
        ("Back\\slash", "back"),
        ("Kariannen", "karian"),
    ] {
        account(name, handle).await?;
    }

    for (search, found) in [
        // Any case, part of the name, the username or the address.
        ("%C3%98ST", vec!["bjorg"]),
        ("NORDMANN", vec!["kari_n"]),
        ("kari_n@example", vec!["kari_n"]),
        ("kari", vec!["karian", "kari_n"]),
        // `%`, `_` and `\` are those characters and not "anything".
        ("%25", vec!["per"]),
        ("_", vec!["kari_n"]),
        ("i_n", vec!["kari_n"]),
        ("%5C", vec!["back"]),
        // A username as the table writes it, with one `@` before it; an address keeps its own.
        ("%40KARI", vec!["karian", "kari_n"]),
        ("%40kari_n", vec!["kari_n"]),
        ("%40%40kari", vec![]),
        ("kari_n%40", vec!["kari_n"]),
        // Nothing that PostgreSQL would choke on.
        ("ka%00ri_", vec!["kari_n"]),
        ("%27%20OR%201=1--", vec![]),
    ] {
        assert_eq!(listed(&app, &admin, &format!("?q={search}")).await, found, "{search}");
    }

    // A very long search is cut, and is still a search.
    let long = "a".repeat(5_000);
    let props = props(&app, &admin, &format!("/admin/brukere?q={long}")).await;
    assert_eq!(props["filters"]["q"].as_str().map(str::len), Some(100));
    assert_eq!((&props["total"], &props["pages"]), (&json!(0), &json!(1)));

    Ok(())
}

#[laravel::test]
async fn every_order_runs_both_ways_and_the_number_decides_between_equals(app: Application) -> laravel::Result<()> {
    set_clock(&app, "2026-10-01T10:00:00Z");
    let admin = administrator().await?;
    // Two of the same name, and made at the same moment.
    let first = account("Nils Lik", "zulu").await?;
    let second = account("Nils Lik", "alfa").await?;
    set_clock(&app, "2026-10-02T10:00:00Z");
    let third = account("Anne Aas", "mike").await?;
    set_clock(&app, NOW);
    for (user, email) in [(&admin, "d"), (&first, "a"), (&second, "c"), (&third, "b")] {
        let (id, email) = (user.id as i64, format!("{email}@example.com"));
        db::query!("UPDATE users SET email = {email} WHERE id = {id}")
            .update()
            .await?;
    }
    trip(&first, "2026-10-03T10:00:00Z", 100.0, true).await?;
    trip(&first, "2026-10-04T10:00:00Z", 100.0, false).await?;
    trip(&second, "2026-10-05T10:00:00Z", 100.0, true).await?;
    ban(&third).await?;

    for (sort, ascending) in [
        ("name", ["mike", "mari", "zulu", "alfa"]),
        ("username", ["alfa", "mari", "mike", "zulu"]),
        ("email", ["zulu", "mike", "alfa", "mari"]),
        ("created", ["mari", "zulu", "alfa", "mike"]),
        // Never seen is before everyone who was, and so last from the newest.
        ("last_seen", ["mari", "mike", "zulu", "alfa"]),
        ("trips", ["mari", "mike", "alfa", "zulu"]),
        // Administrators, banned, open.
        ("status", ["mari", "mike", "zulu", "alfa"]),
    ] {
        let mut descending = ascending;
        descending.reverse();

        assert_eq!(listed(&app, &admin, &format!("?sort={sort}&dir=asc")).await, ascending);
        assert_eq!(
            listed(&app, &admin, &format!("?sort={sort}&dir=desc")).await,
            descending
        );
        // Without a direction, names run from A, dates from the newest and counts from the most.
        let natural = if ["created", "last_seen", "trips"].contains(&sort) {
            descending
        } else {
            ascending
        };
        assert_eq!(listed(&app, &admin, &format!("?sort={sort}")).await, natural);
    }

    Ok(())
}

#[laravel::test]
async fn each_filter_lists_its_accounts_and_an_unknown_value_is_dropped(app: Application) -> laravel::Result<()> {
    set_clock(&app, "2026-09-01T10:00:00Z");
    let admin = administrator().await?;
    let walker = account("Gunn Eksempel", "walker").await?;
    let banned = account("Bo Eksempel", "banned").await?;
    set_clock(&app, NOW);
    account("Ny Eksempel", "newcomer").await?;
    ban(&banned).await?;
    trip(&walker, "2026-10-26T10:00:00Z", 100.0, true).await?;
    trip(&banned, "2026-10-01T10:00:00Z", 100.0, true).await?;

    for (query, found) in [
        ("?filter=new", vec!["newcomer"]),
        ("?filter=active", vec!["walker"]),
        ("?filter=banned", vec!["banned"]),
        ("?filter=admins", vec!["mari"]),
        ("?filter=all", vec!["newcomer", "banned", "walker", "mari"]),
        ("?filter=banned&q=eksempel", vec!["banned"]),
        ("?filter=banned&q=gunn", vec![]),
        // Anything else is as if it were not there, so that an old link still opens.
        (
            "?filter=nobody&sort=password&dir=sideways&page=abc&q=&shoe=43",
            vec!["newcomer", "banned", "walker", "mari"],
        ),
    ] {
        assert_eq!(listed(&app, &admin, query).await, found, "{query}");
    }
    let rows = props(&app, &admin, "/admin/brukere?filter=banned").await;
    assert_eq!(rows["rows"][0]["status"], "banned");

    Ok(())
}

#[laravel::test]
async fn a_page_holds_twenty_five_and_is_never_outside_the_list(app: Application) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;
    for index in 1..60 {
        account("Ola Eksempel", &format!("ola{index:02}")).await?;
    }

    for (query, page, rows) in [
        ("", 1, 25),
        ("?page=2", 2, 25),
        ("?page=3", 3, 10),
        ("?page=4", 3, 10),
        ("?page=999999999999", 3, 10),
        ("?page=0", 1, 25),
        ("?page=-1", 1, 25),
    ] {
        let props = props(&app, &admin, &format!("/admin/brukere{query}")).await;

        assert_eq!(
            (props["page"].as_u64(), props["pages"].as_u64(), props["total"].as_u64()),
            (Some(page), Some(3), Some(60)),
            "{query}"
        );
        assert_eq!(usernames(&props).len(), rows, "{query}");
    }
    // The pages hold every account once, equals and all.
    let mut seen = BTreeSet::new();
    for page in 1..=3 {
        seen.extend(listed(&app, &admin, &format!("?sort=name&page={page}")).await);
    }
    assert_eq!(seen.len(), 60);

    Ok(())
}

#[laravel::test]
async fn last_seen_is_the_newest_trace_an_account_left(app: Application) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;
    let user = account("Ola Eksempel", "ola").await?;
    let id = user.id as i64;
    let seen = async || props(&app, &admin, "/admin/brukere?q=ola").await["rows"][0]["last_seen_at"].clone();
    assert_eq!(seen().await, Value::Null, "an account that did nothing but exist");

    // A browser that signed in, and then was used.
    set_clock(&app, "2026-10-01T10:00:00Z");
    signed_in_browser(&user).await?;
    set_clock(&app, NOW);
    assert_eq!(seen().await, "2026-10-01T10:00:00Z", "a browser's sign-in");
    let newer = at("2026-10-02T10:00:00Z");
    db::query!("UPDATE browser_sign_ins SET last_used_at = {newer} WHERE user_id = {id}")
        .update()
        .await?;
    assert_eq!(seen().await, "2026-10-02T10:00:00Z", "a browser's last use");

    // An app that signed in and has not been used since: the sign-in itself.
    set_clock(&app, "2026-10-03T10:00:00Z");
    ApiToken::issue(&user, Some("Pixel 9")).await?;
    set_clock(&app, NOW);
    assert_eq!(seen().await, "2026-10-03T10:00:00Z", "an app sign-in");
    let used = at("2026-10-04T10:00:00Z");
    db::query!("UPDATE api_tokens SET last_used_at = {used} WHERE user_id = {id}")
        .update()
        .await?;
    assert_eq!(seen().await, "2026-10-04T10:00:00Z", "an app's last use");

    let passkey = at("2026-10-05T10:00:00Z");
    db::query!(
        "INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, last_used_at, created_at, updated_at)
         VALUES ({id}, gen_random_uuid(), decode('01', 'hex'), '{{}}', 'Nøkkel', {passkey}, {passkey}, {passkey})"
    )
    .statement()
    .await?;
    assert_eq!(seen().await, "2026-10-05T10:00:00Z", "a passkey");

    let looked = at("2026-10-06T10:00:00Z");
    db::query!("UPDATE users SET shared_seen_at = {looked} WHERE id = {id}")
        .update()
        .await?;
    assert_eq!(seen().await, "2026-10-06T10:00:00Z", "a look at what was shared");

    trip(&user, "2026-10-07T10:00:00Z", 100.0, false).await?;
    assert_eq!(seen().await, "2026-10-07T10:00:00Z", "a trip");

    Ok(())
}

#[laravel::test]
async fn the_language_links_keep_the_search_and_the_page(app: Application) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;

    let props = props(&app, &admin, "/en/admin/brukere?q=mari&sort=name").await;

    assert_eq!(props["languages"][1]["href"], "/nn/admin/brukere?q=mari&sort=name");
    assert_eq!(props["locale"], "en");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// One account
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn an_accounts_page_counts_what_it_has_and_never_shows_a_token(app: Application) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;
    let user = account("Ola Eksempel", "ola").await?;
    let friend = account("Kari Eksempel", "kari").await?;
    let asked = account("Per Eksempel", "per").await?;
    let (id, friend_id, asked_id) = (user.id as i64, friend.id as i64, asked.id as i64);
    let now = at(NOW);
    for (requester, addressee, state) in [(friend_id, id, "accepted"), (id, asked_id, "pending")] {
        db::query!(
            "INSERT INTO friendships (requester_id, addressee_id, state, created_at, updated_at)
             VALUES ({requester}, {addressee}, {state}, {now}, {now})"
        )
        .statement()
        .await?;
    }
    trip(&user, "2026-10-01T10:00:00Z", 1_000.0, true).await?;
    let token = ApiToken::issue(&user, Some("Pixel 9")).await?;
    set_clock(&app, "2026-10-27T13:00:00Z");
    ApiToken::issue(&user, None).await?;
    set_clock(&app, "2026-10-26T13:00:00Z");
    signed_in_browser(&user).await?;
    set_clock(&app, "2026-10-27T13:00:00Z");

    let response = open(&app, &admin, &format!("/admin/brukere/{id}")).await;

    response.assert_ok().assert_inertia().component("admin/User");
    response.assert_see_html("<title data-inertia=\"title\">@ola – Konto · TurLink</title>");
    let body = response.text();
    assert!(!body.contains(&token) && !body.contains(&ApiToken::hash(&token)));
    let props = Value::Object(response.assert_inertia().page().props.clone());
    assert_eq!(
        props["account"],
        json!({
            "id": id, "name": "Ola Eksempel", "username": "ola", "email": "ola@example.com",
            "created_at": NOW, "last_seen_at": "2026-10-27T13:00:00Z", "trips": 1, "status": "open",
        })
    );
    assert_eq!(props["counts"], json!({ "friends": 1, "passkeys": 0, "sign_ins": 3 }));
    assert_eq!(
        props["sign_ins"],
        json!([
            { "name": null, "created_at": "2026-10-27T13:00:00Z", "last_used_at": null },
            { "name": "Pixel 9", "created_at": NOW, "last_used_at": null },
            {
                "name": "Firefox på Windows",
                "created_at": "2026-10-26T13:00:00Z", "last_used_at": "2026-10-26T13:00:00Z",
            },
        ])
    );

    // Only the fifty most recent are listed; the count says how many there are.
    for _ in 0..50 {
        ApiToken::issue(&user, None).await?;
    }
    let props = self::props(&app, &admin, &format!("/admin/brukere/{id}")).await;
    assert_eq!(props["sign_ins"].as_array().map(Vec::len), Some(50));
    assert_eq!(props["counts"]["sign_ins"], 53);

    Ok(())
}

/// A sign-in nobody has used for 400 days is dead (`SignIn`): the page neither counts nor lists it, also before the
/// hourly prune has taken its row. When the account was last seen still says when it was made.
#[laravel::test]
async fn an_accounts_page_leaves_out_a_sign_in_that_has_run_out(app: Application) -> laravel::Result<()> {
    let long_ago = "2025-09-01T12:00:00Z";
    set_clock(&app, long_ago);
    let user = account("Ola Eksempel", "ola").await?;
    let id = user.id;
    ApiToken::issue(&user, Some("Old phone")).await?;
    signed_in_browser(&user).await?;
    set_clock(&app, NOW);
    let admin = administrator().await?;

    let props = self::props(&app, &admin, &format!("/admin/brukere/{id}")).await;

    assert_eq!(props["counts"]["sign_ins"], 0);
    assert_eq!(props["sign_ins"], json!([]));
    assert_eq!(props["account"]["last_seen_at"], long_ago);

    ApiToken::issue(&user, Some("Pixel 9")).await?;
    let props = self::props(&app, &admin, &format!("/admin/brukere/{id}")).await;
    assert_eq!(props["counts"]["sign_ins"], 1);
    assert_eq!(props["sign_ins"][0]["name"], "Pixel 9");
    assert_eq!(props["sign_ins"].as_array().map(Vec::len), Some(1));

    Ok(())
}

#[laravel::test]
async fn an_account_that_is_not_there_is_not_found(app: Application) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;

    // The last is one past the largest number the database holds.
    for path in [
        "/admin/brukere/999999",
        "/admin/brukere/nobody",
        "/admin/brukere/-1",
        "/admin/brukere/9223372036854775808",
    ] {
        open(&app, &admin, path).await.assert_status(404);
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// The log
// ---------------------------------------------------------------------------------------------

#[laravel::test]
async fn the_log_lists_the_newest_first_and_names_a_deleted_account_by_its_number(
    app: Application,
) -> laravel::Result<()> {
    set_clock(&app, NOW);
    let admin = administrator().await?;
    let user = account("Ola Eksempel", "ola").await?;
    let gone = account("Kari Eksempel", "kari").await?;
    let gone_id = gone.id;
    AdminAction::record(admin.id, Action::Update, Some(user.id), &["email", "name"]).await?;
    AdminAction::record(admin.id, Action::Delete, Some(gone_id), &[]).await?;
    gone.erase().await?;

    let props = props(&app, &admin, "/admin/logg").await;

    assert_eq!(props["total"], 2);
    let rows = props["rows"].as_array().expect("rows");
    assert_eq!(
        keys(&rows[0]),
        BTreeSet::from([
            "account",
            "action",
            "admin",
            "admin_id",
            "created_at",
            "fields",
            "id",
            "user_id"
        ])
    );
    assert_eq!(
        (&rows[0]["action"], &rows[0]["user_id"], &rows[0]["account"]),
        (&json!("delete"), &json!(gone_id), &Value::Null)
    );
    assert_eq!(
        (&rows[1]["admin"], &rows[1]["account"], &rows[1]["fields"]),
        (&json!("mari"), &json!("ola"), &json!(["email", "name"]))
    );

    for _ in 0..30 {
        AdminAction::record(admin.id, Action::SignOut, Some(user.id), &[]).await?;
    }
    let second = self::props(&app, &admin, "/admin/logg?page=9").await;
    assert_eq!(
        (&second["page"], &second["pages"], &second["total"]),
        (&json!(2), &json!(2), &json!(32))
    );
    assert_eq!(second["rows"].as_array().map(Vec::len), Some(7));
    assert_eq!(second["languages"][2]["href"], "/en/admin/logg?page=2");

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Size
// ---------------------------------------------------------------------------------------------

/// The props of the dashboard and of a full users table as bytes of JSON, measured with the accounts of
/// [`the_pages_stay_small_in_every_language`]: the texts and the data, which is what grows. A bigger number
/// is a decision with its reason here, never drift.
///
/// The users table holds the texts of its dialogs too, because it asks for nothing when one opens. The dashboard has the
/// switches for registration and submissions, and why registration stays closed. Measured with both review queues empty.
/// The header's About dialog explains how to find a route and edit a GPX file, and links to the questions: 64 to 104 bytes.
/// The link past the menu to the content has a text: 32 to 36 bytes. So have the menu's link to the accessibility statement
/// and the words that say a link opens a new tab: 64 to 75 bytes.
const MEASURED: [(Locale, usize, usize); 4] = [
    (Locale::Nb, 3_820, 10_947),
    (Locale::Nn, 3_812, 10_964),
    (Locale::En, 3_825, 11_047),
    (Locale::Es, 4_019, 11_562),
];

#[laravel::test]
async fn the_pages_stay_small_in_every_language(app: Application) -> laravel::Result<()> {
    set_clock(&app, NOW);
    // Numbers of one length, whatever ran before.
    db::query!("ALTER SEQUENCE users_id_seq RESTART WITH 1000")
        .statement()
        .await?;
    let admin = administrator().await?;
    for index in 10..40 {
        let user = account("Ola Nordmann Eksempel", &format!("ola_nordmann_{index}")).await?;
        trip(&user, "2026-10-26T10:00:00Z", 12_345.0, true).await?;
    }

    let mut too_big = Vec::new();
    for (locale, dashboard, users) in MEASURED {
        for (path, measured) in [("/admin", dashboard), ("/admin/brukere", users)] {
            let path = locale.path(path);
            let size = props(&app, &admin, &path).await.to_string().len();
            let limit = measured + measured / 200;

            if size > limit {
                too_big.push(format!(
                    "{path} sends {size} bytes: more than the {measured} it was measured at plus 0.5 % ({limit})"
                ));
            }
        }
    }
    assert!(too_big.is_empty(), "{too_big:#?}");

    Ok(())
}
