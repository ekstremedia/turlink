//! A published route opened for a change, and the public history of it. Private source material is never read.
use super::*;
use crate::http::handlers::api::route_answers::public_id;
use crate::support::community::present_changes;

/// Open the complete public geometry, including all heights and markers, in the GPX editor. What the person already
/// suggested and nobody has looked at comes along, so that it is not suggested twice.
pub async fn edit(Authenticated(user): Authenticated<User>, Params(id): Params<String>) -> laravel::Result<Response> {
    require_open().await?;
    let id = public_id(&id)?;
    let sender = user.id;
    let body = db::query!(
        "SELECT jsonb_build_object('id', p.route_id, 'version_id', p.id::text, 'revision', p.revision,
                   'route', CASE WHEN p.metadata->'credit' IS NULL THEN p.snapshot - 'editor'
                       ELSE (p.snapshot - 'editor') || jsonb_build_object('credit', route_credit(p.metadata->'credit', true))
                   END,
                   'suggestions', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id,
                           'created_at', s.created_at AT TIME ZONE 'UTC', 'changes', s.outline) ORDER BY s.id), '[]')
                       FROM route_suggestions s
                      WHERE s.route_id = p.route_id AND s.status = 'pending' AND s.submitted_by = {sender}))
           FROM public_contributed_routes p WHERE p.route_id = {id}"
    )
    .scalar::<Value>()
    .await?
    .or_abort(404)?;
    Ok(private_json(StatusCode::OK, body))
}

/// Suggest a change to anybody's published route. It changes neither the route nor its owner until it is approved.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    let (id, mut input) = (public_id(&id)?, body::<Submission>(&request)?);
    require_open().await?;
    input.validate(true)?;
    db::transaction(async |_| {
        lock(&user).await?;
        suggestions::send(&user, input, id, suggestions::Sender::Anybody, None).await
    })
    .await
}

/// The next page starts strictly before the last ordinal already seen.
#[laravel::query]
pub struct History {
    before: Option<i64>,
}

/// Only approval summaries are public. No stored line, moderation reason or earlier private byline leaves here.
pub async fn index(Params(id): Params<String>, Query(query): Query<History>) -> laravel::Result<Response> {
    let id = public_id(&id)?;
    let before = query.before.unwrap_or(i64::MAX);
    let mut rows = db::query!(
        "SELECT jsonb_build_object('revision', v.revision,
                 'published_at', coalesce(v.reviewed_at, v.updated_at) AT TIME ZONE 'UTC',
                 'editor', CASE WHEN v.base_revision IS NOT NULL
                                AND (v.metadata->'editor' IS NOT NULL OR v.submitted_by IS DISTINCT FROM r.owner_id) THEN
                                 CASE WHEN e.banned_at IS NULL THEN v.metadata->>'editor' END
                               WHEN p.metadata->>'author' = v.metadata->>'author' THEN v.metadata->>'author' END,
                 'changes', coalesce(v.metadata->>'changes', ''), 'locale', v.locale)
           FROM public_contributed_routes p JOIN contributed_routes r ON r.id = p.route_id
           JOIN contributed_route_versions v ON v.route_id = r.id
           LEFT JOIN users e ON e.id = v.submitted_by
          WHERE r.id = {id} AND v.status = 'accepted' AND v.revision >= r.history_from
            AND v.revision <= p.revision AND v.revision < {before}
          ORDER BY v.revision DESC LIMIT 51"
    )
    .select_as::<Value>()
    .await?;
    if rows.is_empty()
        && (query.before.is_none()
            || db::query!("SELECT id FROM public_contributed_routes WHERE route_id = {id}")
                .scalar::<i64>()
                .await?
                .is_none())
    {
        laravel::abort!(404);
    }
    let more = rows.len() > 50;
    rows.truncate(50);
    rows.iter_mut().for_each(present_changes);
    Ok(private_json(StatusCode::OK, json!({"revisions":rows, "more":more})))
}
