//! Collaborative edits use only the visible, approved version. Private source material is never read.
use super::*;
use crate::http::handlers::api::route_answers::public_id;
use crate::support::community::present_changes;

/// Open the complete public geometry, including all heights and markers, in the GPX editor.
pub async fn edit(_user: Authenticated<User>, Params(id): Params<String>) -> laravel::Result<Response> {
    laravel::abort_if(
        !laravel::feature::active(crate::features::contributed_routes_open).await?,
        403,
    )?;
    let id = public_id(&id)?;
    let (body, pending) = db::query!(
        "SELECT jsonb_build_object('id', r.id, 'version_id', p.id::text, 'revision', p.revision,
                   'route', CASE WHEN p.metadata->'credit' IS NULL THEN p.snapshot - 'editor'
                       ELSE (p.snapshot - 'editor') || jsonb_build_object('credit', route_credit(p.metadata->'credit', true))
                   END), latest.status = 'pending'
           FROM public_contributed_routes p JOIN contributed_routes r ON r.id = p.route_id
           JOIN contributed_route_versions latest ON latest.id = r.latest_version
          WHERE r.id = {id}"
    )
    .select_one_as::<(Value, bool)>()
    .await?
    .or_abort(404)?;
    laravel::abort_if(pending, 409)?;
    Ok(private_json(StatusCode::OK, body))
}

/// Queue an attributed edit without changing the route's owner or its published pointer.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params(id): Params<String>,
    request: Request,
) -> laravel::Result<Response> {
    submit(user, Target::Amend(public_id(&id)?), body(&request)?).await
}

/// Fields that belong to the original walk are not editable by a contributor.
pub(super) struct Base {
    /// The published revision the contributor started from.
    pub(super) revision: i64,
    /// The published route, including the original walk’s details that the edit must preserve.
    pub(super) snapshot: Value,
}

impl Base {
    /// Serialize against approval, withdrawal and other submissions before reading the current pointers.
    pub(super) async fn resolve(input: &mut Submission, id: Uuid) -> laravel::Result<Self> {
        if input.changes.trim().is_empty()
            || !input.show_author
            || input.trip_id.is_some()
            || input.trip_revision.is_some()
            || input.plan_id.is_some()
            || input.plan_revision.is_some()
            || input.from_index.is_some()
            || input.to_index.is_some()
            || input.month.is_some()
            || input.walked_on.is_some()
            || input.duration_s.is_some()
        {
            invalid!("changes" => "api.error.invalid");
        }
        db::query!("SELECT id FROM contributed_routes WHERE id = {id} AND published_version IS NOT NULL FOR UPDATE")
            .scalar::<Uuid>()
            .await?
            .or_abort(404)?;
        let (revision, snapshot, pending) = db::query!(
            "SELECT p.revision, p.snapshot, latest.status = 'pending'
               FROM public_contributed_routes p JOIN contributed_routes r ON r.id = p.route_id
               JOIN contributed_route_versions latest ON latest.id = r.latest_version
              WHERE r.id = {id}"
        )
        .select_one_as::<(i64, Value, bool)>()
        .await?
        .or_abort(404)?;
        laravel::abort_if(input.revision.or_abort(422)? != revision, 412)?;
        laravel::abort_if(pending, 409)?;
        laravel::abort_if(snapshot["licence"] != input.licence, 422)?;
        let original = RouteData::deserialize(&snapshot)?;
        input.route.inherit(&original);
        input.route.validate()?;
        // GPX represents an omitted label as either an empty string or null. Keep unchanged places identical.
        for place in &mut input.route.places {
            if let Some(stored) = original.places.iter().find(|p| {
                place.kind == p.kind
                    && place.lat == p.lat
                    && place.lon == p.lon
                    && place.name.as_deref().unwrap_or_default() == p.name.as_deref().unwrap_or_default()
                    && place.note.as_deref().unwrap_or_default() == p.note.as_deref().unwrap_or_default()
            }) {
                place.name.clone_from(&stored.name);
                place.note.clone_from(&stored.note);
            }
        }
        input.changes = input.changes.trim().to_owned();
        Ok(Self { revision, snapshot })
    }

    /// Only a change confined to public places may be made without having walked the route.
    pub(super) fn apply(&self, snapshot: &mut Value, editor: &str, walked: bool) -> laravel::Result<()> {
        let route_fields = [
            "title",
            "description",
            "segments",
            "activity",
            "grade",
            "finish",
            "months",
            "suitable",
            "access",
        ];
        let route_changed = route_fields.iter().any(|key| self.snapshot[key] != snapshot[key]);
        if route_changed && !walked {
            invalid!("walked" => "api.error.invalid");
        }
        // Describing an edit alone must not earn a new byline.
        laravel::abort_if(!route_changed && self.snapshot["places"] == snapshot["places"], 409)?;
        for key in ["author", "month", "walked_on", "duration_s"] {
            snapshot[key] = self.snapshot[key].clone();
        }
        snapshot["editor"] = json!(editor);
        Ok(())
    }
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
                 'editor', CASE WHEN v.base_revision IS NOT NULL THEN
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
