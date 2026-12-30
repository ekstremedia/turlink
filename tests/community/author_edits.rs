//! The contributor page and the owner’s inbox see different parts of a route’s edit history.

use super::*;

#[laravel::test]
async fn author_edits_require_a_live_credit_and_an_approved_public_revision(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let editor = site.person("editor").await?;
    let owner = site.person("owner").await?;
    let (anchor, _) = approved(&site, &editor).await?;
    let mut public = submission();
    public["show_author"] = json!(false);
    let (id, _) = approve_draft(&site, &owner, public).await?;
    let mut edit = submission();
    edit["route"]["title"] = json!("New trail name");
    edit["changes"] = json!("• community.editor.amend_edited\n\nUpdated the name");
    edit["revision"] = json!(1);
    edit["month"] = Value::Null;
    edit["duration_s"] = Value::Null;
    site.post(&editor, &format!("/contributed-routes/{id}/revisions"), edit)
        .await
        .assert_ok();
    let pending = author_page(&app, &anchor, "").await;
    assert_eq!(pending["stats"]["edits"], 0);
    assert_eq!(pending["edits"], json!([]));

    db::query!(
        "UPDATE contributed_route_versions SET status='accepted', reviewed_at='2025-06-01', reason='private review'
         WHERE route_id={id}::uuid AND revision=2"
    )
    .statement()
    .await?;
    db::query!("UPDATE contributed_routes SET published_version=latest_version WHERE id={id}::uuid")
        .statement()
        .await?;
    let history = app.get(format!("/api/routes/{id}/history")).await.json();
    let current = author_page(&app, &anchor, "").await;
    assert_eq!(current["stats"]["edits"], 1);
    assert_eq!(history["revisions"][0]["editor"], editor.username());
    assert_eq!(history["revisions"][0]["changes"], "Updated the name");
    assert_eq!(
        current["edits"],
        json!([{"id":id,"title":"New trail name","revision":2,"published_at":"2025-06-01T00:00:00.000Z",
            "changes":history["revisions"][0]["changes"]}])
    );
    // Editing an anonymous route never creates a byline on that route.
    app.get(format!("/ruter/{id}/forfatter")).await.assert_status(404);
    let author = owner.id();
    db::query!("UPDATE users SET banned_at=now() WHERE id={author}")
        .statement()
        .await?;
    assert_eq!(author_page(&app, &anchor, "").await["stats"]["edits"], 0);
    db::query!("UPDATE users SET banned_at=NULL WHERE id={author}")
        .statement()
        .await?;
    db::query!("UPDATE contributed_routes SET withdrawn=true WHERE id={id}::uuid")
        .statement()
        .await?;
    assert_eq!(author_page(&app, &anchor, "").await["edits"], json!([]));
    Ok(())
}

#[laravel::test]
async fn author_edits_page_within_public_history_and_do_not_move_to_a_reused_name(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let editor = site.person("editor").await?;
    let owner = site.person("owner").await?;
    let (anchor, _) = approved(&site, &editor).await?;
    let (id, _) = approved(&site, &owner).await?;
    let user = editor.id();
    let name = editor.username();
    db::query!(
        "INSERT INTO contributed_route_versions
         (route_id,revision,snapshot,title,folded,activity,geom,preview,follow_line,status,locale,terms,
          submitted_by,base_revision,reviewed_at,created_at)
         SELECT v.route_id,n,v.snapshot || jsonb_build_object('editor',{name}::text),
                CASE WHEN n=24 THEN 'Current title' ELSE 'Old title' END,v.folded,
                v.activity,v.geom,v.preview,v.follow_line,CASE WHEN n=4 THEN 'rejected' ELSE 'accepted' END,
                v.locale,v.terms,{user},1,CASE WHEN n=5 THEN timestamp '2025-07-01' ELSE timestamp '2025-06-01' END,
                now()-interval '3 days'
           FROM contributed_route_versions v CROSS JOIN generate_series(2,25) n
          WHERE v.route_id={id}::uuid AND v.revision=1 ORDER BY n"
    )
    .statement()
    .await?;
    db::query!(
        "UPDATE contributed_routes SET published_version=v.id,latest_version=v.id,history_from=3
           FROM contributed_route_versions v
          WHERE contributed_routes.id=v.route_id AND v.route_id={id}::uuid AND v.revision=24"
    )
    .statement()
    .await?;
    let url = format!("/en/ruter/{anchor}/forfatter");
    let first = author_page(&app, &anchor, "").await;
    assert_eq!(first["stats"]["edits"], 21);
    assert_eq!(first["edits"].as_array().unwrap().len(), 20);
    assert_eq!(first["edits"][0]["revision"], 5);
    assert_eq!(first["edits"][0]["title"], "Current title");
    assert_eq!(first["edits"][1]["revision"], 24);
    assert_eq!(first["edits"][19]["revision"], 6);
    let next = author_page(&app, &anchor, "?edits_page=2").await;
    assert_eq!(next["edits"].as_array().unwrap().len(), 1);
    assert_eq!(next["edits"][0]["revision"], 3);
    let stale = author_page(&app, &anchor, "?edits_page=999").await;
    assert_eq!(stale["filters"]["edits_page"], 2);
    assert_eq!(stale["edits"], next["edits"]);

    db::query!("UPDATE users SET username='new_name' WHERE id={user}")
        .statement()
        .await?;
    app.get(&url).await.assert_status(404);
    let (fresh, _) = approved(&site, &editor).await?;
    assert_eq!(author_page(&app, &fresh, "").await["edits"], json!([]));
    let other = owner.id();
    db::query!("UPDATE users SET username={name} WHERE id={other}")
        .statement()
        .await?;
    let (borrowed, _) = approved(&site, &owner).await?;
    assert_eq!(author_page(&app, &borrowed, "").await["edits"], json!([]));
    Ok(())
}

#[laravel::test]
async fn an_owner_can_repeat_an_update_across_a_hidden_rejected_edit(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let owner = site.person("owner").await?;
    let editor = site.person("editor").await?;
    let (id, _) = approved(&site, &owner).await?;
    let path = format!("/contributed-routes/{id}");
    let mut proposal = submission();
    proposal["revision"] = json!(1);
    proposal["route"]["title"] = json!("Editor's suggestion");
    proposal["changes"] = json!("A clearer title");
    proposal["month"] = Value::Null;
    proposal["duration_s"] = Value::Null;
    site.post(&editor, &format!("{path}/revisions"), proposal)
        .await
        .assert_ok();

    let mut update = submission();
    update["revision"] = json!(1);
    update["from_index"] = json!(0);
    update["to_index"] = json!(2);
    update["route"]["title"] = json!("Owner's title");
    site.put(&owner, &path, update.clone()).await.assert_status(409);
    db::query!("UPDATE contributed_route_versions SET status='rejected' WHERE route_id={id}::uuid AND revision=2")
        .statement()
        .await?;
    assert_eq!(site.get(&owner, &path).await.json()["revision"], 1);
    let first = site.put(&owner, &path, update.clone()).await;
    first.assert_ok();
    assert_eq!(first.json()["revision"], 3);
    let again = site.put(&owner, &path, update.clone()).await;
    again.assert_ok();
    assert_eq!(again.json(), first.json());

    // The editor's private revision was never a valid starting point for the owner's update.
    update["revision"] = json!(2);
    site.put(&owner, &path, update).await.assert_status(412);
    Ok(())
}
