//! Only the signed-in viewer receives the calendar, under every language prefix.
mod support;
use laravel::testing::prelude::*;
use support::people::*;

#[laravel::test]
async fn guest_owner_and_other_account(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("walker").await?;
    let other = site.person("friend").await?;
    let uuid = site.ended_walk(&owner, 30).await;
    for prefix in ["", "/nn", "/en", "/es"] {
        let path = format!("{prefix}/statistikk");
        app.get(&path).await.assert_redirect_to(format!("{prefix}/logg-inn"));
        let page = app.get(&path).acting_as(&owner.user).await;
        page.assert_ok()
            .assert_header_contains("cache-control", "private")
            .assert_header_contains("cache-control", "no-store");
        page.assert_inertia()
            .component("account/Stats")
            .equals("viewerId", owner.id())
            .equals("detail.month", "2025-12")
            .equals("overview.records.distance.1", uuid.clone())
            .has("messages");
        app.get(&path)
            .acting_as(&other.user)
            .await
            .assert_inertia()
            .component("account/Stats")
            .equals("overview.days", serde_json::json!([]));
    }
    Ok(())
}
