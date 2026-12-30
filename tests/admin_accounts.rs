//! What an administrator changes in `/admin` (`src/http/handlers/admin/`): making an account, saving one field
//! at a time, a new password, signing out everywhere and deleting. Each with its refusals, what it leaves in
//! the log and what the person's own devices are told afterwards. Who reaches the routes at all is
//! `tests/admin.rs`. Every person, address and password here is made up.

mod support;

use app::models::{Action, AdminAction, User};
use laravel::db;
use laravel::model::update;
use laravel::prelude::*;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use support::accounts::{account, administrator, app_with_database_sessions, test_password};
use support::rival;

async fn reload(user: &User) -> User {
    User::find(user.id)
        .await
        .expect("the account can be read")
        .expect("the account is there")
}

/// Logs in on the site: the response holds the browser's session and its own cookie.
async fn browser(app: &Application, user: &User) -> TestResponse {
    let response = app
        .post("/login")
        .form([("email", user.email.as_str()), ("password", test_password())])
        .await;
    response.assert_redirect_to("/profil");

    response
}

/// Logs in as the app does, and returns its token.
async fn token(app: &Application, user: &User) -> String {
    let response = app
        .post("/api/auth/login")
        .json(json!({ "email": user.email, "password": test_password() }))
        .await;
    response.assert_ok();

    response.json()["token"].as_str().expect("a token").to_owned()
}

async fn login_status(app: &Application, email: &str, password: &str) -> u16 {
    app.post("/api/auth/login")
        .json(json!({ "email": email, "password": password }))
        .await
        .status()
        .as_u16()
}

/// An administrator signed in, with the door of `/admin` open.
async fn door(app: &Application, admin: &User) -> TestResponse {
    let session = browser(app, admin).await;
    let opened = app
        .post("/admin/confirm")
        .with_cookies_from(&session)
        .form([("password", test_password())])
        .await;
    opened.assert_redirect_to("/admin");

    opened
}

async fn patch(app: &Application, door: &TestResponse, id: u64, body: Value) -> TestResponse {
    app.patch(format!("/admin/users/{id}").as_str())
        .with_cookies_from(door)
        .json(body)
        .await
}

/// The dialog's delete, as the page's form sends it.
async fn delete(app: &Application, door: &TestResponse, id: u64, username: &str) -> TestResponse {
    app.delete(format!("/admin/users/{id}").as_str())
        .with_cookies_from(door)
        .from(format!("/admin/brukere/{id}").as_str())
        .form([("username", username)])
        .await
}

async fn new_password(app: &Application, door: &TestResponse, id: u64) -> TestResponse {
    app.post(format!("/admin/users/{id}/password").as_str())
        .with_cookies_from(door)
        .json(json!({}))
        .await
}

async fn sign_out(app: &Application, door: &TestResponse, id: u64) -> TestResponse {
    app.delete(format!("/admin/users/{id}/sessions").as_str())
        .with_cookies_from(door)
        .from(format!("/admin/brukere/{id}").as_str())
        .await
}

/// The log as `(action, account, fields)`, oldest first.
async fn logged() -> Vec<(String, Option<u64>, Vec<String>)> {
    AdminAction::query()
        .order_by(AdminAction::id.asc())
        .get()
        .await
        .expect("the log can be read")
        .into_iter()
        .map(|row| (row.action, row.user_id, row.fields.0))
        .collect()
}

fn entry(action: Action, user: &User, fields: &[&str]) -> (String, Option<u64>, Vec<String>) {
    let fields = fields.iter().map(|field| (*field).to_owned()).collect();

    (action.as_str().to_owned(), Some(user.id), fields)
}

/// The message of the `401` that the app's token and the web's session get now.
async fn refusals(app: &Application, token: &str, session: &TestResponse) -> (Value, Value) {
    let by_token = app
        .get("/api/me")
        .header("authorization", format!("Bearer {token}").as_str())
        .await;
    by_token.assert_status(401);
    let by_session = app
        .get("/account/me")
        .header("accept", "application/json")
        .with_cookies_from(session)
        .await;
    by_session.assert_status(401);

    (by_token.json()["message"].clone(), by_session.json()["message"].clone())
}

async fn rows(table: &'static str, user: &User) -> i64 {
    db::table(table)
        .filter(db::col("user_id").eq(user.id as i64))
        .count()
        .await
        .expect("the rows can be counted") as i64
}

async fn give_a_passkey(user: &User) -> laravel::Result<()> {
    let (id, now) = (user.id as i64, laravel::now().timestamp());
    db::query!(
        "INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, created_at, updated_at)
         VALUES ({id}, gen_random_uuid(), decode('01', 'hex'), '{{}}', 'Nøkkel', {now}, {now})"
    )
    .statement()
    .await?;

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = app_with_database_sessions)]
async fn a_created_account_gets_a_password_that_is_answered_once_and_kept_nowhere(
    app: Application,
) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;

    let requested = User::new_password();
    let response = app
        .post("/admin/users")
        .with_cookies_from(&door)
        .json(json!({
            "name": "  Ny Person ", "username": "Ny_Person", "email": "NY@Example.com",
            // What a request says about the password counts for nothing.
            "password": requested,
        }))
        .await;

    response
        .assert_status(201)
        .assert_header("cache-control", "private, no-store");
    let body = response.json();
    let password = body["password"].as_str().expect("a password").to_owned();
    assert_eq!(password.len(), 16);
    let made = User::first_where(User::username.eq("ny_person")).await?.expect("made");
    assert_eq!(body["id"], made.id);
    assert_eq!(
        (made.name.as_str(), made.email.as_str()),
        ("Ny Person", "ny@example.com")
    );
    assert!(made.email_verified_at.is_none() && !made.is_admin);

    assert_eq!(login_status(&app, "ny@example.com", &password).await, 200);
    assert_eq!(login_status(&app, "ny@example.com", &requested).await, 422);
    // Still the administrator, not the new person.
    let me = app
        .get("/account/me")
        .header("accept", "application/json")
        .with_cookies_from(&door)
        .await;
    assert_eq!(me.json()["user"]["username"], "mari");

    assert_eq!(logged().await, [entry(Action::Create, &made, &[])]);
    // Not in a flash, a session or a page.
    let payloads = db::query!("SELECT payload FROM sessions").select_as::<String>().await?;
    assert!(payloads.iter().all(|payload| !payload.contains(&password)));
    let page = app.get("/admin/brukere/ny").with_cookies_from(&door).await;
    page.assert_ok().assert_inertia().component("admin/UserCreate");
    assert!(!page.text().contains(&password));

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn an_account_is_made_by_the_rules_of_the_register_form(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    account("ola").await?;
    let door = door(&app, &admin).await;
    let create = async |body: Value| app.post("/admin/users").with_cookies_from(&door).json(body).await;

    create(json!({})).await.assert_invalid_messages(&[
        ("name", "account.error.name_required"),
        ("username", "account.error.username_required"),
        ("email", "account.error.email_required"),
    ]);
    create(json!({ "name": "Ola To", "username": "OLA", "email": "Ola@Example.com" }))
        .await
        .assert_invalid_messages(&[
            ("username", "account.error.username_taken"),
            ("email", "account.error.email_taken"),
        ]);
    create(json!({ "name": "A\u{0}B", "username": "no", "email": "nobody" }))
        .await
        .assert_invalid_messages(&[
            ("name", "account.error.name_chars"),
            ("username", "account.error.username_format"),
            ("email", "account.error.email_format"),
        ]);

    assert_eq!(User::query().count().await?, 2);
    assert!(logged().await.is_empty());

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Autosave
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = app_with_database_sessions)]
async fn each_field_is_saved_alone_and_logged_by_its_name(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let mut ola = account("ola").await?;
    update!(ola {
        email_verified_at: laravel::now()
    })
    .await?;
    let door = door(&app, &admin).await;
    let theirs = browser(&app, &ola).await;

    for (field, value, was, saved) in [
        ("name", json!("Ola Ny"), json!("ola Eksempel"), json!("Ola Ny")),
        ("username", json!("Ola_Ny"), json!("ola"), json!("ola_ny")),
        (
            "email",
            json!("Ny@Example.com"),
            json!("OLA@example.com"),
            json!("ny@example.com"),
        ),
        ("accept_friend_requests", json!(false), json!(true), json!(false)),
        ("share_gpx", json!(false), json!(true), json!(false)),
    ] {
        let current = reload(&ola).await;
        // Whatever the account's defaults are, the switches start from what they hold.
        let was = match field {
            "accept_friend_requests" => json!(current.accept_friend_requests),
            "share_gpx" => json!(current.share_gpx),
            _ => was,
        };
        let value = if value.is_boolean() {
            json!(!was.as_bool().expect("a switch"))
        } else {
            value
        };
        let saved = if value.is_boolean() { value.clone() } else { saved };

        let response = patch(&app, &door, ola.id, json!({ field: value, "was": { field: was } })).await;

        response.assert_ok();
        assert_eq!(response.json(), json!({ "value": saved }), "{field}");
    }

    let after = reload(&ola).await;
    assert_eq!(
        (after.name.as_str(), after.username.as_str(), after.email.as_str()),
        ("Ola Ny", "ola_ny", "ny@example.com")
    );
    assert!(after.email_verified_at.is_none(), "nobody has verified the new address");
    assert_eq!(after.accept_friend_requests, !ola.accept_friend_requests);
    assert_eq!(after.share_gpx, !ola.share_gpx);
    let fields = ["name", "username", "email", "accept_friend_requests", "share_gpx"];
    assert_eq!(
        logged().await,
        fields.map(|field| entry(Action::Update, &ola, &[field]))
    );
    // An edit signs nobody out.
    app.get("/profil").with_cookies_from(&theirs).await.assert_ok();

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn two_administrators_cannot_write_over_each_other(app: Application) -> laravel::Result<()> {
    let mari = administrator("mari").await?;
    let kari = administrator("kari").await?;
    let ola = account("ola").await?;
    let maris = door(&app, &mari).await;
    let karis = door(&app, &kari).await;
    let was = json!({ "name": "ola Eksempel" });

    patch(&app, &maris, ola.id, json!({ "name": "Maris", "was": was }))
        .await
        .assert_ok();

    // Kari still sees the old name: nothing is overwritten, and she is told what is there.
    let late = patch(&app, &karis, ola.id, json!({ "name": "Karis", "was": was })).await;
    late.assert_status(409);
    assert_eq!(
        late.json(),
        json!({ "message": "admin.user.conflict", "current": "Maris" })
    );
    assert_eq!(reload(&ola).await.name, "Maris");

    // Asking for what is already there is no conflict, and changes and logs nothing.
    let same = patch(&app, &karis, ola.id, json!({ "name": "Maris", "was": was })).await;
    assert_eq!(same.json(), json!({ "value": "Maris" }));
    assert_eq!(logged().await, [entry(Action::Update, &ola, &["name"])]);

    // Undo is the same rule: the old value back, replacing what was saved.
    patch(
        &app,
        &maris,
        ola.id,
        json!({ "name": "ola Eksempel", "was": { "name": "Maris" } }),
    )
    .await
    .assert_ok();
    assert_eq!(reload(&ola).await.name, "ola Eksempel");

    Ok(())
}

/// A username or an address that somebody took after the form's check had passed is the form's own refusal, and
/// neither the account nor the log has a trace of the change.
#[laravel::test(app = app_with_database_sessions)]
async fn a_username_or_an_email_taken_during_the_write_is_refused_as_the_form_does(
    app: Application,
) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let ola = account("ola").await?;
    let door = door(&app, &admin).await;

    for (field, value, was, key) in [
        ("username", "kari", "ola", "account.error.username_taken"),
        (
            "email",
            "kari@example.com",
            "ola@example.com",
            "account.error.email_taken",
        ),
    ] {
        match field {
            "username" => rival::takes_the_username().await?,
            _ => rival::takes_the_email().await?,
        }

        patch(&app, &door, ola.id, json!({ field: value, "was": { field: was } }))
            .await
            .assert_invalid_messages(&[(field, key)]);

        rival::leaves_the_accounts().await?;
    }

    let after = reload(&ola).await;
    assert_eq!((after.username, after.email), (ola.username, ola.email));
    app.assert_database_count("users", 2).await;
    app.assert_database_count("admin_actions", 0).await;

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_refused_value_is_not_saved(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let ola = account("ola").await?;
    account("per").await?;
    let door = door(&app, &admin).await;

    for (field, value, key) in [
        ("name", json!(""), "account.error.name_required"),
        ("name", json!("a".repeat(96)), "account.error.name_long"),
        ("username", json!("PER"), "account.error.username_taken"),
        ("username", json!("æøå"), "account.error.username_format"),
        ("email", json!("per@example.com"), "account.error.email_taken"),
        ("email", json!("nobody"), "account.error.email_format"),
    ] {
        patch(
            &app,
            &door,
            ola.id,
            json!({ field: value, "was": { field: "whatever" } }),
        )
        .await
        .assert_invalid_messages(&[(field, key)]);
    }
    // Exactly one field, with what it replaces.
    for body in [
        json!({ "was": {} }),
        json!({ "name": "Ola Ny" }),
        json!({ "name": "Ola Ny", "was": { "username": "ola" } }),
        json!({ "name": "Ola Ny", "share_gpx": true, "was": { "name": "ola Eksempel", "share_gpx": false } }),
        // Nothing else of the account can be named.
        json!({ "is_admin": true, "was": { "is_admin": false } }),
    ] {
        patch(&app, &door, ola.id, body.clone()).await.assert_status(422);
    }

    let after = reload(&ola).await;
    assert_eq!(
        (after.name, after.username, after.email, after.is_admin, after.share_gpx),
        (ola.name, ola.username, ola.email, false, ola.share_gpx)
    );
    assert!(logged().await.is_empty());

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Who cannot be changed
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = app_with_database_sessions)]
async fn an_administrators_account_and_ones_own_cannot_be_changed(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let other = administrator("kari").await?;
    let ola = account("ola").await?;
    let door = door(&app, &admin).await;
    let theirs = browser(&app, &other).await;

    for target in [&admin, &other] {
        let id = target.id;
        let answers = [
            patch(&app, &door, id, json!({ "name": "Ny", "was": { "name": target.name } })).await,
            delete(&app, &door, id, &target.username).await,
            new_password(&app, &door, id).await,
            sign_out(&app, &door, id).await,
        ];
        for response in answers {
            response.assert_status(403);
        }
        let after = reload(target).await;
        assert_eq!(after.name, target.name);
        assert_eq!(login_status(&app, &target.email, test_password()).await, 200);

        let page = app
            .get(format!("/admin/brukere/{id}").as_str())
            .with_cookies_from(&door)
            .await;
        page.assert_inertia().equals("editable", false);
    }
    app.get("/profil").with_cookies_from(&theirs).await.assert_ok();
    assert!(logged().await.is_empty());

    app.get(format!("/admin/brukere/{}", ola.id).as_str())
        .with_cookies_from(&door)
        .await
        .assert_inertia()
        .equals("editable", true)
        .equals("settings.accept_friend_requests", ola.accept_friend_requests)
        .equals("settings.share_gpx", ola.share_gpx);

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_change_to_an_account_that_is_not_there_is_not_found(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let door = door(&app, &admin).await;

    // The last is one past the largest number the database holds.
    for id in ["999999", "-1", "nobody", "9223372036854775808"] {
        let user = format!("/admin/users/{id}");
        let statuses = [
            app.patch(user.as_str())
                .with_cookies_from(&door)
                .json(json!({ "name": "Ny", "was": { "name": "Gammel" } }))
                .await,
            app.delete(user.as_str())
                .with_cookies_from(&door)
                .form([("username", "nobody")])
                .await,
            app.post(format!("{user}/password").as_str())
                .with_cookies_from(&door)
                .json(json!({}))
                .await,
            app.delete(format!("{user}/sessions").as_str())
                .with_cookies_from(&door)
                .await,
        ];
        for response in statuses {
            response.assert_status(404);
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// A new password, and signing out
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = app_with_database_sessions)]
async fn a_new_password_signs_the_person_out_everywhere(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let ola = account("ola").await?;
    give_a_passkey(&ola).await?;
    let door = door(&app, &admin).await;
    let theirs = browser(&app, &ola).await;
    let token = token(&app, &ola).await;

    let response = new_password(&app, &door, ola.id).await;

    response.assert_ok().assert_header("cache-control", "private, no-store");
    let password = response.json()["password"].as_str().expect("a password").to_owned();
    assert_eq!(password.len(), 16);
    let unauthenticated = json!("api.error.unauthenticated");
    assert_eq!(
        refusals(&app, &token, &theirs).await,
        (unauthenticated.clone(), unauthenticated),
        "signed out, never told the account is gone"
    );
    assert_eq!((rows("api_tokens", &ola).await, rows("sessions", &ola).await), (0, 0));
    assert_eq!(rows("browser_sign_ins", &ola).await, 0);
    assert!(reload(&ola).await.remember_token.is_none());
    assert_eq!(rows("passkeys", &ola).await, 1, "passkeys stay");
    assert_eq!(login_status(&app, &ola.email, test_password()).await, 422);
    assert_eq!(login_status(&app, &ola.email, &password).await, 200);
    assert_eq!(logged().await, [entry(Action::SetPassword, &ola, &[])]);
    // The administrator is as signed in as before.
    app.get("/admin").with_cookies_from(&door).await.assert_ok();

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn signing_out_everywhere_ends_sessions_cookies_and_tokens_and_nothing_else(
    app: Application,
) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let ola = account("ola").await?;
    let per = account("per").await?;
    let door = door(&app, &admin).await;
    let theirs = browser(&app, &ola).await;
    // A browser that has only its own cookie left: its session has run out.
    let idle = browser(&app, &ola).await;
    let kept = idle.cookie("turlink_browser").expect("the browser's cookie");
    let token = token(&app, &ola).await;
    let pers = browser(&app, &per).await;

    let response = sign_out(&app, &door, ola.id).await;

    response.assert_redirect_to(format!("/admin/brukere/{}", ola.id).as_str());
    app.get(format!("/admin/brukere/{}", ola.id).as_str())
        .with_cookies_from(&response)
        .await
        .assert_ok()
        .assert_see("admin.notice.signed_out");
    let unauthenticated = json!("api.error.unauthenticated");
    assert_eq!(
        refusals(&app, &token, &theirs).await,
        (unauthenticated.clone(), unauthenticated.clone())
    );
    app.get("/profil")
        .cookie("turlink_browser", &kept)
        .await
        .assert_redirect_to("/logg-inn");
    app.get("/profil").with_cookies_from(&pers).await.assert_ok();
    assert_eq!(
        login_status(&app, &ola.email, test_password()).await,
        200,
        "the same password"
    );
    assert_eq!(logged().await, [entry(Action::SignOut, &ola, &[])]);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------------------------

#[laravel::test(app = app_with_database_sessions)]
async fn a_delete_asks_for_the_persons_username(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let ola = account("ola").await?;
    let door = door(&app, &admin).await;

    for (typed, key) in [
        ("", "account.error.username_required"),
        ("mari", "admin.user.delete_mismatch"),
        ("ola2", "admin.user.delete_mismatch"),
        (test_password(), "admin.user.delete_mismatch"),
    ] {
        delete(&app, &door, ola.id, typed)
            .await
            .assert_invalid_messages(&[("username", key)]);
    }

    assert!(User::find(ola.id).await?.is_some());
    assert!(logged().await.is_empty());

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_deleted_account_is_gone_its_devices_are_told_and_the_log_remains(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let ola = account("ola").await?;
    let per = account("per").await?;
    give_a_passkey(&ola).await?;
    let door = door(&app, &admin).await;
    patch(
        &app,
        &door,
        ola.id,
        json!({ "name": "Ola", "was": { "name": "ola Eksempel" } }),
    )
    .await
    .assert_ok();
    let theirs = browser(&app, &ola).await;
    let token = token(&app, &ola).await;
    let pers = browser(&app, &per).await;

    // As it is written on the pages, with its `@` and whatever the case.
    let response = delete(&app, &door, ola.id, " @OLA ").await;

    response.assert_redirect_to("/admin/brukere");
    app.get("/admin/brukere")
        .with_cookies_from(&response)
        .await
        .assert_ok()
        .assert_see("admin.notice.deleted");
    assert!(User::find(ola.id).await?.is_none());
    for table in ["sessions", "api_tokens", "passkeys"] {
        assert_eq!(rows(table, &ola).await, 0, "{table}");
    }
    let deleted = json!("api.error.account_deleted");
    assert_eq!(refusals(&app, &token, &theirs).await, (deleted.clone(), deleted));
    app.get("/profil").with_cookies_from(&pers).await.assert_ok();
    assert_eq!(
        logged().await,
        [entry(Action::Update, &ola, &["name"]), entry(Action::Delete, &ola, &[]),]
    );
    let page = app.get("/admin/logg").with_cookies_from(&door).await;
    assert_eq!(page.assert_inertia().page().props["rows"][0]["account"], Value::Null);

    Ok(())
}

// ---------------------------------------------------------------------------------------------
// From the table: several at once, and back to the list as it was
// ---------------------------------------------------------------------------------------------

/// A list an administrator has searched, sorted and paged in.
const LIST: &str = "/admin/brukere?q=eksempel&sort=name&page=2";

/// The table's delete of the selected accounts, as its dialog sends it.
async fn delete_selected(app: &Application, door: &TestResponse, ids: &[u64], count: &str) -> TestResponse {
    app.delete("/admin/users")
        .with_cookies_from(door)
        .from(LIST)
        .json(json!({ "ids": ids, "count": count }))
        .await
}

#[laravel::test(app = app_with_database_sessions)]
async fn the_selected_accounts_are_deleted_together_and_the_list_is_shown_again(
    app: Application,
) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let (ola, per, eva) = (account("ola").await?, account("per").await?, account("eva").await?);
    let door = door(&app, &admin).await;
    let theirs = browser(&app, &ola).await;
    let token = token(&app, &ola).await;

    let response = delete_selected(&app, &door, &[per.id, ola.id], " 2 ").await;

    response.assert_redirect_to(LIST);
    app.get("/admin/brukere")
        .with_cookies_from(&response)
        .await
        .assert_ok()
        .assert_see("admin.notice.deleted_selected");
    assert!(User::find(ola.id).await?.is_none());
    assert!(User::find(per.id).await?.is_none());
    assert!(User::find(eva.id).await?.is_some());
    // As when one is deleted: the devices are told, and the log has a row for each.
    let deleted = json!("api.error.account_deleted");
    assert_eq!(refusals(&app, &token, &theirs).await, (deleted.clone(), deleted));
    assert_eq!(
        logged().await,
        [entry(Action::Delete, &ola, &[]), entry(Action::Delete, &per, &[])]
    );

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_selection_is_deleted_only_when_its_number_is_typed(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let (ola, per) = (account("ola").await?, account("per").await?);
    let door = door(&app, &admin).await;
    let both = [ola.id, per.id];

    for (ids, typed, key) in [
        (&both[..], "", "admin.users.count_required"),
        (&both[..], "1", "admin.users.count_mismatch"),
        (&both[..], "3", "admin.users.count_mismatch"),
        (&both[..], "ola", "admin.users.count_mismatch"),
        // The same account twice is one account.
        (&[ola.id, ola.id][..], "2", "admin.users.count_mismatch"),
    ] {
        let refused = delete_selected(&app, &door, ids, typed).await;
        refused.assert_status(422);
        assert_eq!(refused.json()["errors"], json!({ "count": [key] }), "{typed}");
    }
    // A page of the table is the most that can be selected.
    let too_many: Vec<u64> = (1..=26).map(|number| 1_000_000 + number).collect();
    delete_selected(&app, &door, &too_many, "26").await.assert_status(422);
    delete_selected(&app, &door, &[], "0").await.assert_status(422);

    assert!(User::find(ola.id).await?.is_some());
    assert!(User::find(per.id).await?.is_some());
    assert!(logged().await.is_empty());

    Ok(())
}

#[laravel::test(app = app_with_database_sessions)]
async fn a_selection_with_a_protected_account_deletes_nobody(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let other = administrator("siri").await?;
    let ola = account("ola").await?;
    let door = door(&app, &admin).await;

    for protected in [&admin, &other] {
        delete_selected(&app, &door, &[ola.id, protected.id], "2")
            .await
            .assert_forbidden();
    }

    for user in [&admin, &other, &ola] {
        assert!(
            User::find(user.id).await?.is_some(),
            "protected selection deleted an account"
        );
    }
    assert!(logged().await.is_empty());

    Ok(())
}

/// Another administrator, or the person, was quicker: what was asked for is already so.
#[laravel::test(app = app_with_database_sessions)]
async fn an_account_of_the_selection_that_is_already_gone_is_passed_over(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let (ola, per) = (account("ola").await?, account("per").await?);
    let door = door(&app, &admin).await;
    delete(&app, &door, per.id, "per").await;

    delete_selected(&app, &door, &[ola.id, per.id], "2")
        .await
        .assert_redirect_to(LIST);

    assert!(User::find(ola.id).await?.is_none());
    assert_eq!(
        logged().await,
        [entry(Action::Delete, &per, &[]), entry(Action::Delete, &ola, &[])]
    );

    Ok(())
}

/// The menu of a row does what the account's own page does (the tests above, from there), and stays on the list.
#[laravel::test(app = app_with_database_sessions)]
async fn a_change_made_in_the_table_goes_back_to_the_list_as_it_was(app: Application) -> laravel::Result<()> {
    let admin = administrator("mari").await?;
    let ola = account("ola").await?;
    let door = door(&app, &admin).await;
    let one = format!("/admin/users/{}", ola.id);

    for (method, path, body) in [
        ("DELETE", format!("{one}/sessions"), json!({})),
        ("POST", format!("{one}/ban"), json!({ "note": "" })),
        ("DELETE", format!("{one}/ban"), json!({})),
        ("DELETE", one.clone(), json!({ "username": "ola" })),
    ] {
        let request = match method {
            "POST" => app.post(path.as_str()),
            _ => app.delete(path.as_str()),
        };
        let response = request.with_cookies_from(&door).from(LIST).json(body).await;
        response.assert_redirect_to(LIST);
    }
    assert!(User::find(ola.id).await?.is_none());

    Ok(())
}
