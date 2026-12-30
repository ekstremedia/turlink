//! Friend actions from the public route page stay attached to the byline that the visitor saw.

use super::*;

const ASK: &str = "/friends/conditional";

#[laravel::test]
async fn an_unavailable_byline_cannot_send_a_request_or_distinguish_the_username(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("author").await?;
        let visitor = site.person("visitor").await?;
        let other = site.person("other").await?;
        let (route, _) = approved(&site, &owner).await?;
        let (foreign, _) = approved(&site, &other).await?;
        let (removed, _) = approved(&site, &owner).await?;
        db::query!("UPDATE contributed_routes SET removed=true WHERE id={removed}::uuid")
            .statement()
            .await?;
        let mut anonymous = submission();
        anonymous["show_author"] = json!(false);
        let (unnamed, _) = approve_draft(&site, &owner, anonymous).await?;
        let denied = site.post(&visitor, ASK, json!({"username":"unknown_peer"})).await;
        denied.assert_status(422);
        let username = owner.username();
        for byline in [
            Value::Null,
            json!(""),
            json!("not-a-uuid"),
            json!(42),
            json!({}),
            json!(laravel::str::Uuid::nil()),
            json!(foreign),
            json!(unnamed),
            json!(removed),
        ] {
            let answer = site
                .post(&visitor, ASK, json!({ "username": username, "byline": byline }))
                .await;
            answer.assert_status(422);
            assert_eq!(answer.json(), denied.json());
        }

        let request = json!({ "username": username, "byline": route });
        // A different account takes the username after the page was loaded.
        let renamed = format!("renamed_{}", mount.tag());
        site.patch(&owner, "/me", json!({"username": renamed}))
            .await
            .assert_ok();
        site.patch(&other, "/me", json!({"username": username}))
            .await
            .assert_ok();
        let stale = site.post(&visitor, ASK, request).await;
        stale.assert_status(422);
        assert_eq!(stale.json(), denied.json());
        assert_eq!(site.get(&visitor, "/friends").await.json()["friendships"], json!([]));
    }
    Ok(())
}

#[laravel::test]
async fn a_byline_can_only_send_a_new_request_and_never_accept_an_incoming_one(
    app: Application,
) -> laravel::Result<()> {
    for mount in MOUNTS {
        let site = Site::on(&app, mount);
        let owner = site.person("owner").await?;
        let visitor = site.person("reader").await?;
        let (id, _) = approved(&site, &owner).await?;
        let request = json!({"username":owner.username(),"byline":id});
        let incoming = site
            .post(&owner, "/friends", json!({"username": visitor.username()}))
            .await;
        incoming.assert_status(201);
        let mut crossed = request.clone();
        crossed["incoming_id"] = incoming.json()["friendship"]["id"].clone();
        site.post(&visitor, ASK, crossed).await.assert_status(422);
        site.post(&visitor, ASK, request.clone()).await.assert_status(412);
        assert_eq!(
            site.get(&visitor, "/friends").await.json()["friendships"][0]["state"],
            "pending"
        );

        let other = site.person("second").await?;
        let sent = site.post(&other, ASK, request.clone()).await;
        sent.assert_status(201);
        let pair = &sent.json()["friendship"];
        assert_eq!(pair["state"], "pending");
        assert_eq!(pair["direction"], "outgoing");
        assert_eq!(pair["user"]["username"], owner.username());
        site.post(&other, ASK, request).await.assert_status(412);
    }
    Ok(())
}

async fn action(app: &Application, url: &str, viewer: Option<&Person>) -> Value {
    let request = app.get(url);
    let answer = match viewer {
        Some(person) => request.acting_as(&person.user).await,
        None => request.await,
    };
    answer.assert_ok();
    assert_private(&answer, "the visitor's relationship to the author");
    answer.assert_inertia().page().props["friend"].clone()
}

#[laravel::test]
async fn only_a_signed_in_visitor_sees_their_own_relationship_with_the_author(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Account);
    let owner = site.person("author").await?;
    let visitor = site.person("visitor").await?;
    let (id, _) = approved(&site, &owner).await?;
    let (other, _) = approved(&site, &visitor).await?;
    let url = format!("/ruter/{id}/forfatter");
    let second = format!("/ruter/{other}/forfatter");
    assert_eq!(action(&app, &url, None).await, Value::Null);
    assert_eq!(action(&app, &url, Some(&owner)).await, Value::Null);
    let request = json!({"username":owner.username(),"byline":id});
    for enabled in [false, true] {
        site.patch(&owner, "/me", json!({"settings":{"accept_friend_requests":enabled}}))
            .await
            .assert_ok();
        if !enabled {
            assert_eq!(action(&app, &url, Some(&visitor)).await, Value::Null);
            site.post(&visitor, ASK, request.clone()).await.assert_status(422);
        }
    }
    assert_eq!(action(&app, &url, Some(&visitor)).await, "ask");
    site.post(&visitor, ASK, request).await.assert_status(201);
    assert_eq!(action(&app, &url, Some(&visitor)).await, "sent");
    assert_eq!(action(&app, &second, Some(&owner)).await, "received");
    site.post(&owner, "/friends", json!({"username":visitor.username()}))
        .await
        .assert_status(201);
    assert_eq!(action(&app, &url, Some(&visitor)).await, "friends");
    site.post(&visitor, "/blocks", json!({"username":owner.username()}))
        .await
        .assert_status(201);
    assert_eq!(action(&app, &url, Some(&visitor)).await, Value::Null);
    // Only the person who made the block may see it. Asking still fails in the other direction.
    assert_eq!(action(&app, &second, Some(&owner)).await, "ask");
    site.post(&owner, ASK, json!({"username": visitor.username(),"byline":other}))
        .await
        .assert_status(422);
    Ok(())
}
