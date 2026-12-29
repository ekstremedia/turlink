//! Synthetic submissions and a non-logging mailer for the moderation and ban tests.
use crate::support::people::{Person, Site};
use laravel::db;
use laravel::testing::prelude::*;
use serde_json::{Value, json};

/// The real non-logging branch. A fake is installed before any request can queue mail.
pub fn mail_app() -> Application {
    app::testing::configure()
        .with_envs([
            ("MAIL_MAILER", "smtp"),
            ("MAIL_HOST", "127.0.0.1"),
            ("MAIL_PORT", "1"),
            // Docker's demo diverts friend requests before the ban test can inspect the queued jobs.
            ("FRIEND_MAIL_DEMO", "false"),
        ])
        .create()
}

/// A private byline and a place note distinguish review metadata from what may appear in mail.
pub fn draft(title: &str) -> Value {
    json!({"route":{"title":title,"description":"Synthetic review text","source":"gpx",
        "segments":[[[10.0,60.0,22.0],[10.001,60.002,23.5],[10.01,60.01,25.0]]],
        "places":[{"kind":"parking","name":"North","note":"Note for preview","lon":10.001,"lat":60.002}]},
        "activity":"walking","grade":"medium","finish":"one_way","months":[5,6],
        "suitable":["children"],"access":"Bus","show_author":false,"month":null,"duration_s":null,
        "licence":"CC-BY-4.0","changes":"","accepted":true,"walked":true,"locale":"es","terms":"2026-12-26-v2"})
}

/// Submit through the account guard and look up the version the queue references.
pub async fn submit(site: &Site<'_>, owner: &Person, title: &str) -> laravel::Result<(String, i64)> {
    let sent = site.post(owner, "/contributed-routes", draft(title)).await;
    sent.assert_ok();
    let id = sent.json()["id"].as_str().unwrap().to_owned();
    let version = db::query!("SELECT latest_version FROM contributed_routes WHERE id={id}::uuid")
        .scalar::<i64>()
        .await?
        .unwrap();
    Ok((id, version))
}
