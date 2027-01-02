//! Suggested changes to a published route: what a person sends, sees and takes back, and what an approval publishes. What
//! changed, and how it stands now, is worked out in `support::route_changes`.
use super::*;
use crate::support::route_changes::{Change, Field, Take, between};
use crate::support::route_suggestions::{Held, Read, find, own_words, published};
use crate::support::time::iso;

/// How many suggestions one person can have waiting for one route.
const MOST_WAITING: i64 = 5;

/// Whose suggestion it is, which decides what it can change.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Sender {
    /// The owner's new version: a piece of the line, and also what only an owner decides.
    Owner,
    /// An edit that is signed with the sender's name, also when the owner makes it.
    Anybody,
}

impl Submission {
    /// An edit says nothing of a walk or a plan, which belong to the original, and is never anonymous.
    fn is_edit(&self) -> bool {
        !self.changes.trim().is_empty()
            && self.show_author
            && self.trip_id.is_none()
            && self.trip_revision.is_none()
            && self.plan_id.is_none()
            && self.plan_revision.is_none()
            && self.from_index.is_none()
            && self.to_index.is_none()
            && self.month.is_none()
            && self.walked_on.is_none()
            && self.duration_s.is_none()
    }
}

/// Store what the sent route changes. It may be made from any published revision that the history still has, so that a page
/// that was open for a while can be sent. With `instead`, that suggestion is taken back and this one is made in its place.
/// The caller has the transaction and the account's lock.
pub(super) async fn send(
    user: &User,
    mut input: Submission,
    id: Uuid,
    sender: Sender,
    instead: Option<i64>,
) -> laravel::Result<Response> {
    if sender == Sender::Anybody && !input.is_edit() {
        invalid!("changes" => "api.error.invalid");
    }
    laravel::abort_if(!lock_if_public(id).await?, 404)?;
    let revision = input.revision.or_abort(422)?;
    let base = published(id, revision).await?.or_abort(412)?;
    let original = RouteData::deserialize(&base)?;
    let fields = match sender {
        Sender::Owner => {
            input.shorten(&original)?;
            input.credited()?;
            Field::all()
        }
        Sender::Anybody => {
            laravel::abort_if(base["licence"] != input.licence, 422)?;
            input.route.inherit(&original);
            input.route.validate()?;
            Field::SHARED.to_vec()
        }
    };
    let content = input.content(user)?;
    let changes = between(&base, &content, &fields)?;
    // Describing an edit alone must not earn a new byline.
    laravel::abort_if(changes.is_empty(), 409)?;
    let redrawn = changes.iter().any(|change| matches!(change, Change::Line { .. }));
    if redrawn && !input.walked {
        invalid!("walked" => "api.error.invalid");
    }
    let new = New {
        sender: user.id,
        route: id,
        revision,
        changes: serde_json::to_value(&changes)?,
        editor: (sender == Sender::Anybody).then(|| user.username.clone()),
        note: own_words(&input.changes),
        locale: input.locale,
        terms: input.terms,
    };
    let same = new.repeated().await?;
    if let Some(old) = instead.filter(|&old| same != Some(old)) {
        let taken_back = take_back(user.id, id, old).await?;
        laravel::abort_if(same.is_none() && !taken_back, 409)?;
    }
    let suggestion = match same {
        Some(same) => same,
        None => {
            new.require_room().await?;
            require_allowance(user.id).await?;
            let overview = if redrawn || base["finish"] != content["finish"] {
                Some(overview(content, base).await?)
            } else {
                None
            };
            new.store(overview).await?
        }
    };
    Ok(private_json(
        StatusCode::OK,
        json!({"id":id, "revision":revision, "suggestion":suggestion}),
    ))
}

/// The numbers and the small picture of a new line, which lists show without reading the line.
async fn overview(content: Value, base: Value) -> laravel::Result<Value> {
    let Prepared { snapshot, preview, .. } = measured(content, base).await?;
    Ok(json!({
        "preview": serde_json::from_str::<Value>(&preview)?, "distance_m": snapshot["distance_m"],
        "ascent_m": snapshot["ascent_m"], "checks": snapshot["checks"],
    }))
}

async fn measured(route: Value, previous: Value) -> laravel::Result<Prepared> {
    let segments: Vec<Vec<(f64, f64, Option<f64>)>> = Deserialize::deserialize(&route["segments"])?;
    laravel::task::spawn_blocking(move || prepare(untimed(&segments), route, Some(previous)))
        .await?
        .or_abort(422)
}

/// A suggestion on its way into the database.
struct New {
    sender: u64,
    route: Uuid,
    revision: i64,
    changes: Value,
    editor: Option<String>,
    note: String,
    locale: String,
    terms: String,
}

impl New {
    /// On a mountain it is the answer that gets lost, and the walker presses Send again. The same changes are then the
    /// suggestion that is already here, also when all of it was approved in the meantime.
    async fn repeated(&self) -> laravel::Result<Option<i64>> {
        let Self {
            sender,
            route,
            revision,
            changes,
            editor,
            note,
            locale,
            terms,
        } = self;
        db::query!(
            "SELECT id FROM route_suggestions
              WHERE route_id = {route} AND status IN ('pending', 'accepted', 'done') AND left_out = '[]'
                AND submitted_by = {sender} AND base_revision = {revision}
                AND (editor IS NULL) = ({editor}::text IS NULL) AND note = {note} AND locale = {locale} AND terms = {terms}
                AND changes = {changes}::jsonb
              ORDER BY id DESC LIMIT 1"
        )
        .scalar::<i64>()
        .await
    }

    /// Nobody can fill the queue with one route.
    async fn require_room(&self) -> laravel::Result<()> {
        let (sender, route) = (self.sender, self.route);
        let waiting = db::query!(
            "SELECT count(*) FROM route_suggestions
              WHERE route_id = {route} AND status = 'pending' AND submitted_by = {sender}"
        )
        .scalar::<i64>()
        .await?
        .unwrap_or_default();
        if waiting >= MOST_WAITING {
            invalid!("suggestions" => "api.error.suggestions_full");
        }
        Ok(())
    }

    async fn store(self, overview: Option<Value>) -> laravel::Result<i64> {
        let Self {
            sender,
            route,
            revision,
            changes,
            editor,
            note,
            locale,
            terms,
        } = self;
        let owned = editor.is_none();
        let id = db::query!(
            "INSERT INTO route_suggestions
                    (subject, kind, submitted_by, base_revision, changes, overview, editor, note, locale, terms)
             VALUES ({route}, 'walker', {sender}, {revision}, {changes}::jsonb, {overview}::jsonb, {editor}, {note},
                     {locale}, {terms}) RETURNING id"
        )
        .scalar::<i64>()
        .await?
        .or_abort(500)?;
        // The owner's list has what they sent last at the top. Of other people's it says nothing.
        if owned {
            db::query!("UPDATE contributed_routes SET updated_at = now() WHERE id = {route}")
                .statement()
                .await?;
        }
        crate::community_mail::submitted(id).await?;
        Ok(id)
    }
}

/// Take back one that waits. Says whether it did wait.
async fn take_back(sender: u64, route: Uuid, id: i64) -> laravel::Result<bool> {
    Ok(db::query!(
        "UPDATE route_suggestions SET status = 'withdrawn', updated_at = now()
          WHERE id = {id} AND route_id = {route} AND submitted_by = {sender} AND status = 'pending' RETURNING id"
    )
    .scalar::<i64>()
    .await?
    .is_some())
}

/// What a person suggested for other people's routes, newest first. Those for their own are told of with the route.
pub(super) async fn of(sender: u64) -> laravel::Result<Vec<Value>> {
    db::query!(
        "SELECT jsonb_build_object('id', s.id, 'route_id', s.route_id, 'title', p.title, 'status', s.status,
                   'reason', s.reason, 'base_revision', s.base_revision, 'revision', s.result,
                   'changes', s.outline, 'left_out', s.left_out, 'created_at', s.created_at AT TIME ZONE 'UTC',
                   'reviewed_at', s.reviewed_at AT TIME ZONE 'UTC')
           FROM route_suggestions s JOIN public_contributed_routes p ON p.route_id = s.route_id
           JOIN contributed_routes r ON r.id = s.route_id
          WHERE s.submitted_by = {sender} AND r.owner_id IS DISTINCT FROM {sender} AND s.status <> 'withdrawn'
          ORDER BY s.created_at DESC, s.id DESC LIMIT 100"
    )
    .select_as::<Value>()
    .await
}

/// The person's own suggestion, as the route it would give. When all of it still fits, that is the published route with
/// the changes made. Otherwise it is the revision it was made from, so that nothing of it is lost. `revision` says which, and
/// is what a changed suggestion names as its base.
pub async fn show(
    Authenticated(user): Authenticated<User>,
    Params((id, suggestion)): Params<(String, i64)>,
) -> laravel::Result<Response> {
    let id = trip_uuid(&id)?;
    let held = find(suggestion, Read::Whole)
        .await?
        .filter(|held| held.route == id && held.sender == Some(user.id as i64) && held.status != "withdrawn")
        .or_abort(404)?;
    let stands = json!(held.stands);
    let held = if held.all_fits() { held } else { held.on_base().await? };
    let mut route = held.as_suggested()?;
    route["changes"] = json!(held.note);
    if let Some(fields) = route.as_object_mut() {
        for private in ["editor", "checks"] {
            fields.remove(private);
        }
    }
    if let Some(credit) = route.get("credit").cloned() {
        route["credit"] = db::query!("SELECT route_credit({credit}::jsonb, true)")
            .scalar::<Value>()
            .await?
            .into();
    }
    Ok(private_json(
        StatusCode::OK,
        json!({
            "id":suggestion, "route_id":id, "revision":held.revision, "base_revision":held.base_revision,
            "status":held.status, "reason":held.reason, "note":held.note, "locale":held.locale,
            "created_at":iso(held.created_at), "route":route, "changes":held.outline, "stands":stands,
        }),
    ))
}

/// Change what waits. An administrator who has the old one open is then told that it is gone.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    Params((id, suggestion)): Params<(String, i64)>,
    request: Request,
) -> laravel::Result<Response> {
    let (id, account, mut input) = (trip_uuid(&id)?, user.id, body::<Submission>(&request)?);
    require_open().await?;
    let owned = db::query!(
        "SELECT editor IS NULL FROM route_suggestions
          WHERE id = {suggestion} AND route_id = {id} AND submitted_by = {account}"
    )
    .scalar::<bool>()
    .await?
    .or_abort(404)?;
    let sender = if owned { Sender::Owner } else { Sender::Anybody };
    input.validate(sender == Sender::Anybody)?;
    db::transaction(async |_| {
        lock(&user).await?;
        send(&user, input, id, sender, Some(suggestion)).await
    })
    .await
}

/// Take back what waits. Saying it again changes nothing, and what is decided stays decided.
pub async fn withdraw(
    Authenticated(user): Authenticated<User>,
    Params((id, suggestion)): Params<(String, i64)>,
) -> laravel::Result<Response> {
    let (id, sender) = (trip_uuid(&id)?, user.id);
    db::transaction(async |_| {
        lock(&user).await?;
        lock_if_public(id).await?;
        if !take_back(sender, id, suggestion).await? {
            let status = db::query!(
                "SELECT status FROM route_suggestions
                  WHERE id = {suggestion} AND route_id = {id} AND submitted_by = {sender}"
            )
            .scalar::<String>()
            .await?
            .or_abort(404)?;
            laravel::abort_if(status != "withdrawn", 409)?;
        }
        Ok(private_json(
            StatusCode::OK,
            json!({"id":id, "suggestion":suggestion, "status":"withdrawn"}),
        ))
    })
    .await
}

/// What an owner has waiting for their own route is their draft of it once the route is off the map: the newest becomes a
/// version again, as before the route was public. The caller holds the route's lock and takes the route down.
pub(super) async fn keep_draft(owner: u64, route: Uuid) -> laravel::Result<Option<i64>> {
    let newest = db::query!(
        "SELECT id FROM route_suggestions WHERE route_id = {route} AND status = 'pending' AND submitted_by = {owner}
          ORDER BY id DESC LIMIT 1"
    )
    .scalar::<i64>()
    .await?;
    let Some(id) = newest else { return Ok(None) };
    // Nothing of a banned account or a route that is hidden already.
    let Some(held) = find(id, Read::Whole).await? else {
        return Ok(None);
    };
    let mut draft = held.as_suggested()?;
    draft["changes"] = json!(held.note);
    if let Some(fields) = draft.as_object_mut() {
        fields.remove("editor");
    }
    let revision = next_revision(route).await?;
    let new = measured(draft, held.now).await?;
    let version = store_version(route, revision, new, owner, &held.locale, &held.terms).await?;
    db::query!(
        "UPDATE route_suggestions SET status = 'withdrawn', result = {revision}, updated_at = now() WHERE id = {id}"
    )
    .statement()
    .await?;
    Ok(Some(version))
}

/// Make the chosen changes the next revision of the route, and answer its version. The caller holds the route's lock, and
/// read the suggestion after it had it.
pub(crate) async fn publish(held: &Held, take: &[Take], admin: i64, reason: Option<&str>) -> laravel::Result<i64> {
    let made = held.with(take)?.or_abort(409)?;
    // A new revision with nothing new in it would only confuse.
    laravel::abort_if(between(&held.now, &made, &Field::all())?.is_empty(), 422)?;
    let mut route = RouteData::deserialize(&made)?;
    route.validate()?;
    let facts = Facts::deserialize(&made)?;
    facts.check(&route)?;

    let (id, published, from, made_from) = (held.id, held.version, held.revision, held.route);
    let revision = next_revision(made_from).await?;
    // The line is long, and everything made from it is the same when it is.
    let same_way = ["segments", "finish"].iter().all(|key| made[*key] == held.now[*key]);
    let (snapshot, geom, preview, follow) = if same_way {
        (made, None, None, None)
    } else {
        let new = measured(made, held.now.clone()).await?;
        (new.snapshot, Some(new.geom), Some(new.preview), Some(new.follow))
    };
    let (title, folded, activity) = (&route.title, fold(&route.title), &facts.activity);
    let version = db::query!(
        "INSERT INTO contributed_route_versions
                (route_id, revision, snapshot, title, folded, activity, geom, preview, follow_line, status, locale, terms,
                 accepted_at, submitted_by, base_revision, reviewed_by, reviewed_at, created_at)
         SELECT v.route_id, {revision}, {snapshot}::jsonb, {title}, {folded}, {activity},
                coalesce(ST_SetSRID(ST_GeomFromGeoJSON({geom}::text), 4326), v.geom),
                coalesce({preview}::jsonb, v.preview), coalesce({follow}::jsonb, v.follow_line), 'accepted', s.locale, s.terms,
                s.accepted_at, s.submitted_by, {from}, {admin}, now(), s.created_at
           FROM contributed_route_versions v CROSS JOIN route_suggestions s
          WHERE v.id = {published} AND s.id = {id} RETURNING id"
    )
    .scalar::<i64>()
    .await?
    .or_abort(409)?;
    // A version that the program before this one accepted during the deploy is not lost: `adopt` finds it there.
    db::query!(
        "UPDATE contributed_routes SET published_version = {version}, updated_at = now(),
                latest_version = CASE WHEN latest_version = {published} THEN {version} ELSE latest_version END
          WHERE id = {made_from}"
    )
    .statement()
    .await?;
    let left_out = json!(held.left_out(take));
    db::query!(
        "UPDATE route_suggestions SET status = 'accepted', result = {revision}, left_out = {left_out}::jsonb,
                reason = {reason}, reviewed_by = {admin}, reviewed_at = now(), updated_at = now() WHERE id = {id}"
    )
    .statement()
    .await?;
    Ok(version)
}
