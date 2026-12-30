//! Live sharing of one walk while it is recorded, from the web's recorder or the app's: who may watch, for how long,
//! and how the owner stops it. [`live_projection`] makes what the viewers see.
//!
//! A row of `live_sources` holds the sharing of one walk, and a row of `live_grants` lets one friend watch it. Each
//! new decision of the owner, and each stop, begins a new **epoch**. A decision or a stop that names an older epoch
//! changes nothing. The saved shares of a trip (`trip_shares`) and the revision its uploads name are never changed
//! here.
//!
//! Every writer takes its locks in the same order, so that no two of them wait for each other: the users, the app's
//! sign-in, the trip, the friendships in ascending order, and then the source.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use laravel::cache;
use laravel::db::{self, FromRow};
use laravel::hash::PasswordHash;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::validation::invalid;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::friendship::lock_named_pair;
use super::{ApiToken, Asked, Friendship, RequestExpectation, Trip, TripPolicy, User};
use super::{live_projection, public_walk};

/// Registers the recorder's secret, as a hash, for a new trip. The request that creates the trip calls this in the same
/// transaction. Nothing else can register or replace a secret, so only the device that began a walk can share it live.
pub(crate) async fn bind(trip: &Trip, secret: &str) -> laravel::Result<()> {
    let (id, hash) = (trip.id, ApiToken::hash(secret));
    db::query!("INSERT INTO live_sources (trip_id, credential_hash) VALUES ({id}, {hash})")
        .insert()
        .await?;
    Ok(())
}

/// Whether the walk is shared live with anybody, also through a grant that is pending or suspended. A deletion that
/// must not take a shared trip away asks this. An upload of points does not.
pub(crate) async fn outstanding(trip: &Trip) -> laravel::Result<bool> {
    let id = trip.id;
    Ok(db::query!(
        "SELECT EXISTS(SELECT 1 FROM live_grants WHERE trip_id = {id})
             OR EXISTS(SELECT 1 FROM live_sources WHERE trip_id = {id} AND public_mask <> 0)"
    )
    .scalar::<bool>()
    .await?
    .unwrap_or(true))
}

/// A friend's live walk as the viewer gets it: only what the recorder has verified for display. Who else may watch is
/// told to the owner alone.
#[derive(FromRow, Serialize)]
pub(crate) struct LiveWalk {
    friendship_id: i64,
    uuid: Uuid,
    source: Uuid,
    name: String,
    username: String,
    epoch: i64,
    projection_version: i64,
    valid_until_ms: i64,
    server_ms: i64,
    position: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chunks: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reset: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    replace_last: Option<bool>,
}

/// The live walk that an accepted friendship opened, so that the new friend's map can go to it. It says which walk it
/// is. It holds no position and gives no permission.
#[derive(FromRow, Serialize)]
pub(crate) struct LiveOffer {
    friendship_id: i64,
    uuid: Uuid,
    source: Uuid,
    epoch: i64,
}

impl TripPolicy {
    /// The live walk offered with the friendship `id`, which has just been accepted, if there is exactly one. The
    /// accepting transaction reads it while it holds the friendship, so a grant made later cannot move the viewer's
    /// map. The viewer still needs permission each time the walk is shown.
    pub(crate) async fn accepted_offer(viewer: u64, id: i64) -> laravel::Result<Option<LiveOffer>> {
        let mut rows = db::query!(
            "SELECT g.friendship_id, t.uuid, s.display_id AS source, a.epoch
             FROM live_access(statement_timestamp()) a
             JOIN live_grants g ON g.trip_id = a.trip_id AND g.viewer_id = a.viewer_id AND g.epoch = a.epoch
             JOIN trips t ON t.id = a.trip_id JOIN live_sources s ON s.trip_id = a.trip_id
             WHERE a.viewer_id = {viewer} AND g.friendship_id = {id} LIMIT 2"
        )
        .select_as::<LiveOffer>()
        .await?;
        Ok(if rows.len() == 1 { rows.pop() } else { None })
    }

    /// The live walks `user` may watch now: all of them, or with `uuid` one of them and its trail. `source`, `epoch`
    /// and `since` say what the viewer already has, so that only what is new is sent. The permission comes from
    /// `live_access` in the database, which builds on the function that finds whom to tell of a change
    /// (`live_audience`).
    pub(crate) async fn live(
        user: &User,
        uuid: Option<Uuid>,
        source: Option<String>,
        epoch: Option<i64>,
        since: Option<i64>,
    ) -> laravel::Result<Vec<LiveWalk>> {
        let viewer = user.id;
        db::query!(
            "SELECT g.friendship_id, t.uuid, s.display_id AS source, u.name, u.username, a.epoch, a.projection_version,
                    s.position,
                    floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS server_ms,
                    CASE WHEN {uuid}::uuid IS NOT NULL THEN NOT (d.same OR d.delta) END AS reset,
                    CASE WHEN {uuid}::uuid IS NOT NULL THEN d.delta AND s.replace_last END AS replace_last,
                    CASE WHEN {uuid}::uuid IS NOT NULL THEN coalesce((
                        SELECT jsonb_agg(c.display ORDER BY c.part) FROM live_chunks c
                         WHERE c.trip_id = a.trip_id AND NOT d.same
                           AND c.part >= CASE WHEN d.delta THEN s.delta_part ELSE 0 END
                    ), '[]'::jsonb) END AS chunks,
                    floor(extract(epoch FROM least(a.deadline,
                        statement_timestamp() + interval '30 seconds')) * 1000)::bigint AS valid_until_ms
               FROM live_access(statement_timestamp()) a
               JOIN live_grants g ON g.trip_id = a.trip_id AND g.viewer_id = a.viewer_id AND g.epoch = a.epoch
               JOIN trips t ON t.id = a.trip_id JOIN users u ON u.id = a.owner_id
               JOIN live_sources s ON s.trip_id = a.trip_id
               CROSS JOIN LATERAL (
                   SELECT (s.display_id::text = {source} AND {epoch}::bigint = a.epoch
                           AND {since}::bigint = a.projection_version) IS TRUE AS same,
                          (s.display_id::text = {source} AND {epoch}::bigint = a.epoch
                           AND {since}::bigint = a.projection_version - 1 AND s.delta_part IS NOT NULL) IS TRUE AS delta
               ) d
              WHERE a.viewer_id = {viewer} AND ({uuid}::uuid IS NULL OR t.uuid = {uuid})
              ORDER BY a.trip_id DESC LIMIT 100"
        )
        .select_as::<LiveWalk>()
        .await
    }
}

/// What the recording device sends when it starts, changes or renews live sharing. It shows that the request comes from
/// the device that began the walk, that this device has checked exactly the points the server holds, and that it
/// decides on the state there is now. Anything out of date is refused (`412`). A stop needs no proof.
pub(crate) struct Proof {
    /// The secret only this device has, registered when the trip was created ([`bind`]).
    pub(crate) secret: String,
    /// What the public link shows: a sum of the bits in [`public_walk`]. A renewal or a change of friends must name the
    /// sum there is, and leaves it out when there is no link.
    pub(crate) public_mask: Option<i32>,
    /// The planned route to show with the public link. Only the request that saves the link reads it. An offer or a
    /// renewal leaves the stored route alone.
    pub(crate) public_route: Option<String>,
    /// Keep the link for a while when the recorder goes silent, and tell the viewers.
    pub(crate) waits: bool,
    /// Which stored trip the device means ([`Trip::upload_generation`]).
    pub(crate) generation: String,
    /// The trip's [`Trip::revision`] as the server last told this device.
    pub(crate) revision: String,
    /// One past the number of the last point the device has checked.
    pub(crate) next_seq: i32,
    /// The epoch the device last saw. After another decision or a stop the walk has a newer one.
    pub(crate) epoch: i64,
    /// The `Source::version` the device last saw. It also changes when a friendship is accepted or ends, which leaves
    /// the epoch as it was.
    pub(crate) version: String,
    /// The points that may be shown, as the device has checked them against its hidden zones: `0-3,8-9`, or `-` for
    /// none.
    pub(crate) eligible: Option<String>,
    /// A UUID the device makes for each decision. If the answer is lost, a stop that names it ends that decision and no
    /// later one.
    pub(crate) confirmation: Option<Uuid>,
    /// The app's token the request came with: the sharing ends when that sign-in ends. `None` from the web.
    pub(crate) bearer: Option<String>,
}

/// The app sign-in that affirms a publication, held so that it cannot end before this transaction does. A token
/// that has ended since the request was let in affirms nothing (`401`). Call it after the owner's lock and before
/// the trip's: a sign-in that ends takes its token's row, then the walks (`retire_signed_out_walks`, a trigger).
async fn hold_sign_in(owner: u64, proof: &Proof) -> laravel::Result<Option<i64>> {
    let Some(bearer) = &proof.bearer else { return Ok(None) };
    db::query!("SELECT id FROM users WHERE id = {owner} FOR SHARE")
        .select_one_as::<i64>()
        .await?;
    let hash = ApiToken::hash(bearer);
    db::query!("SELECT id FROM api_tokens WHERE token_hash = {hash} AND user_id = {owner} FOR KEY SHARE")
        .select_one_as::<i64>()
        .await?
        .or_abort(401)
        .map(Some)
}

/// The live sharing of a walk as its owner may read it. The query compares the stored hash of the recorder's secret and
/// never selects it, so that it cannot end up in an answer.
#[derive(FromRow, Serialize)]
struct Source {
    epoch: i64,
    consent_epoch: i64,
    #[serde(skip)]
    confirmation: Option<Uuid>,
    pulse: i64,
    server_ms: i64,
    grant_until_ms: Option<i64>,
    source_until_ms: Option<i64>,
    audience: Value,
    public_mask: i32,
    public_has_route: bool,
    public_protected: bool,
    public_waits: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    public_preview: Option<String>,
    #[serde(skip)]
    public_nonce: Option<String>,
    #[serde(skip)]
    authorized: bool,
    #[serde(skip)]
    active: bool,
    #[serde(skip)]
    source_open: bool,
    #[serde(skip)]
    grant_open: bool,
}

impl Source {
    fn version(&self) -> String {
        // The audience is part of the hash. A friendship that is accepted or deleted therefore changes the version by
        // itself, and no trigger on friendships has to lock the trip to do it.
        Trip::version_hash(json!([
            self.epoch,
            self.audience,
            self.public_mask,
            self.source_open,
            self.grant_open
        ]))
    }

    /// Refuses (`412`) when a deadline has passed since the proof was checked. A slow trigger or a wait for a lock can
    /// take longer than what was left of it.
    async fn check_deadlines(&self) -> laravel::Result<()> {
        let next = [
            self.source_until_ms.filter(|_| self.source_open),
            self.grant_until_ms.filter(|_| self.grant_open),
        ]
        .into_iter()
        .flatten()
        .min();
        if let Some(until) = next {
            let valid = db::query!("SELECT extract(epoch FROM clock_timestamp()) * 1000 < {until}::bigint")
                .scalar::<bool>()
                .await?;
            laravel::abort_if(valid != Some(true), 412)?;
        }
        Ok(())
    }

    fn answer(&self, trip: &Trip) -> Value {
        let mut answer = json!(self);
        if self.public_mask == 0 {
            answer["public_protected"] = json!(false);
        }
        answer["version"] = json!(self.version());
        answer["generation"] = json!(trip.upload_generation());
        answer["active"] = json!(self.active && !self.empty());
        answer
    }

    fn empty(&self) -> bool {
        self.public_mask == 0 && self.audience.as_array().is_none_or(Vec::is_empty)
    }

    fn verify(&self, trip: &Trip, proof: &Proof) -> laravel::Result<()> {
        laravel::abort_if(
            !self.authorized
                || trip.upload_generation() != proof.generation
                || trip.revision() != proof.revision
                || proof.next_seq != trip.next_seq
                || proof.epoch != self.epoch
                || proof.version != self.version(),
            412,
        )
    }
}

/// The live sharing of `trip` as it is now. `authorized` is true only with a `proof` that holds the recorder's secret,
/// and only while every point of the walk has come from that recorder.
async fn read(trip: &Trip, proof: Option<&Proof>) -> laravel::Result<Source> {
    let (id, digest) = (trip.id, proof.map(|p| ApiToken::hash(&p.secret)));
    // 64 is `public_walk::PICTURE`.
    db::query!(
        "SELECT CASE WHEN s.source_until > statement_timestamp() AND s.grant_until > statement_timestamp()
                    AND s.verified_next_seq = t.next_seq THEN s.public_mask ELSE 0 END AS public_mask,
                s.public_password_hash IS NOT NULL AS public_protected, s.public_waits,
                (s.public_route IS NOT NULL AND s.public_mask <> 0 AND s.source_until > statement_timestamp()
                    AND s.grant_until > statement_timestamp()
                    AND s.verified_next_seq = t.next_seq) IS TRUE AS public_has_route,
                CASE WHEN (s.public_mask & 64) <> 0 AND s.source_until > statement_timestamp()
                    AND s.grant_until > statement_timestamp()
                    AND s.verified_next_seq = t.next_seq THEN s.public_preview END AS public_preview,
                s.public_nonce, s.epoch, s.consent_epoch, s.confirmation, s.pulse,
                s.credential_hash IS NOT DISTINCT FROM {digest} AND s.recorder_next = t.next_seq AS authorized,
                floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS server_ms,
                floor(extract(epoch FROM s.grant_until) * 1000)::bigint AS grant_until_ms,
                floor(extract(epoch FROM s.source_until) * 1000)::bigint AS source_until_ms,
                (s.source_until > statement_timestamp()) IS TRUE AS source_open,
                (s.grant_until > statement_timestamp()) IS TRUE AS grant_open,
                (s.grant_until > statement_timestamp() AND s.source_until > statement_timestamp()
                    AND s.verified_next_seq = t.next_seq) IS TRUE AS active,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('id', f.id, 'state', f.state) ORDER BY f.id)
                    FROM live_grants g JOIN friendships f ON f.id = g.friendship_id
                    WHERE g.trip_id = s.trip_id AND g.epoch = s.epoch), '[]'::jsonb) AS audience
           FROM live_sources s JOIN trips t ON t.id = s.trip_id
          WHERE s.trip_id = {id} AND t.ended_at IS NULL"
    )
    .select_one_as::<Source>()
    .await?
    .or_abort(412)
}

/// The state of the live sharing for its owner. Every device of the account may read it and stop the sharing, but only
/// the recorder can start or renew it.
pub(crate) async fn audience(user: &User, uuid: Uuid) -> laravel::Result<Value> {
    let trip = Trip::with_uuid(uuid).await?.or_abort(404)?;
    user.authorize(TripPolicy::update, &trip).await?;
    let source = read(&trip, None).await?;
    let mut answer = source.answer(&trip);
    if source.public_mask != 0
        && let Some(nonce) = source.public_nonce.as_deref()
        && let Some(count) = public_walk::viewers(nonce, None).await
    {
        answer["public_viewers"] = json!(count);
    }
    Ok(answer)
}

async fn lock_trip(user: &User, uuid: Uuid) -> laravel::Result<Trip> {
    let trip = Trip::lock(uuid).await?.or_abort(404)?;
    user.authorize(TripPolicy::update, &trip).await?;
    laravel::abort_if(trip.ended_at.is_some(), 412)?;
    Ok(trip)
}

/// Locks the friendships the walk is granted to together with those in `new`, and then the source. A `proof` is checked
/// against what the source holds under that lock.
async fn lock_source(trip: &Trip, proof: Option<&Proof>, new: &[i64]) -> laravel::Result<Source> {
    let (id, owner) = (trip.id, trip.user_id);
    // The friendships are locked before the version is read. Ending a friendship locks no trip, so these rows are what
    // keeps one from ending in between.
    let ids = serde_json::to_string(new).expect("integer IDs are JSON");
    db::query!(
        "SELECT f.id FROM friendships f WHERE (f.requester_id = {owner} OR f.addressee_id = {owner})
           AND f.id IN (SELECT friendship_id FROM live_grants WHERE trip_id = {id}
                        UNION SELECT jsonb_array_elements_text({ids}::jsonb)::bigint)
         ORDER BY f.id FOR SHARE OF f"
    )
    .select_as::<i64>()
    .await?;
    db::query!("SELECT trip_id FROM live_sources WHERE trip_id = {id} FOR UPDATE")
        .select_one_as::<i64>()
        .await?
        .or_abort(412)?;
    let source = read(trip, proof).await?;
    if let Some(proof) = proof {
        source.verify(trip, proof)?;
    }
    Ok(source)
}

/// Tells the owner and everybody who may watch that the walk has changed, if this server sends such notices.
async fn wake(id: u64) -> laravel::Result<()> {
    db::query!("SELECT wake_live({id}, statement_timestamp())")
        .statement()
        .await?;
    Ok(())
}

/// How the recorder chose the confirmed friendships.
pub(crate) enum Audience {
    /// Only the friendships the person ticked.
    Selected,
    /// Every currently accepted friendship, with no later additions.
    All,
    /// Only friends whose map checked for live walks in the last 30 seconds.
    Online,
}

fn presence_key(user: u64) -> String {
    format!("live-map:{user}")
}

/// Remember only that this account's map checked recently. A cache outage must never hide a friend's walk.
pub(crate) async fn map_checked(user: u64) {
    let _ = cache::put(&presence_key(user), true, 30.seconds()).await;
}

/// Verify the list the owner saw before narrowing it. One cache read covers every accepted friend.
async fn confirmed(owner: u64, ids: &[i64], audience: Audience) -> laravel::Result<String> {
    #[derive(FromRow)]
    struct Friend {
        friendship_id: i64,
        friend_id: u64,
    }
    let all = !matches!(audience, Audience::Selected);
    let selected = serde_json::to_string(ids).expect("integer IDs are JSON");
    let accepted = db::query!(
        "SELECT friendship_id, friend_id FROM friends_of({owner})
          WHERE {all} OR friendship_id IN (SELECT jsonb_array_elements_text({selected}::jsonb)::bigint)
          ORDER BY friendship_id"
    )
    .select_as::<Friend>()
    .await?;
    laravel::abort_if(accepted.iter().map(|f| f.friendship_id).ne(ids.iter().copied()), 412)?;
    if !matches!(audience, Audience::Online) {
        return Ok(selected);
    }
    let recent: Vec<Option<bool>> = cache::many(accepted.iter().map(|f| presence_key(f.friend_id))).await?;
    let online: Vec<_> = accepted
        .iter()
        .zip(recent)
        .filter_map(|(friend, here)| (here == Some(true)).then_some(friend.friendship_id))
        .collect();
    laravel::abort_if(online.is_empty(), 409)?;
    Ok(serde_json::to_string(&online).expect("integer IDs are JSON"))
}

/// Replace the grants with the accepted friendships approved by the recorder.
pub(crate) async fn replace(
    user: &User,
    uuid: Uuid,
    proof: Proof,
    mut ids: Vec<i64>,
    audience: Audience,
) -> laravel::Result<Value> {
    ids.sort_unstable();
    db::transaction(async |_| {
        let sign_in = hold_sign_in(user.id, &proof).await?;
        let trip = lock_trip(user, uuid).await?;
        let (id, owner) = (trip.id, trip.user_id);
        let source = lock_source(&trip, Some(&proof), &ids).await?;
        // A client that names another mask, or none, does not know of the link there is, and must not renew it.
        laravel::abort_if(
            source.public_mask != proof.public_mask.unwrap_or(0)
                || (source.public_mask != 0
                    && (source.public_protected || source.public_waits || matches!(audience, Audience::Online))),
            412,
        )?;
        if source.public_mask == 0 {
            clear_public(id).await?;
        }
        let eligible = live_projection::ranges(trip.next_seq, proof.eligible.as_deref()).or_abort(412)?;
        let selected = confirmed(owner, &ids, audience).await?;
        if !source.empty() {
            wake(id).await?;
        }
        db::query!("DELETE FROM live_grants WHERE trip_id = {id}")
            .delete()
            .await?;
        start_epoch(&trip, &eligible, proof.confirmation, sign_in, source.public_mask == 0).await?;
        db::query!(
            "INSERT INTO live_grants (trip_id, friendship_id, viewer_id, epoch)
             SELECT {id}, f.friendship_id, f.friend_id, s.epoch FROM friends_of({owner}) f
             JOIN live_sources s ON s.trip_id = {id}
             WHERE f.friendship_id IN (SELECT jsonb_array_elements_text({selected}::jsonb)::bigint)"
        )
        .insert()
        .await?;
        wake(id).await?;
        let answer = read(&trip, None).await?.answer(&trip);
        source.check_deadlines().await?;
        Ok(answer)
    })
    .await
}

/// Begins a new epoch and builds its display. `fresh` starts the eight hours the sharing can last. Otherwise the walk
/// must still be shared and that deadline stays, because it belongs to everybody the owner confirmed: one more offer
/// never makes the sharing last longer.
async fn start_epoch(
    trip: &Trip,
    eligible: &str,
    confirmation: Option<Uuid>,
    sign_in: Option<i64>,
    fresh: bool,
) -> laravel::Result<()> {
    let id = trip.id;
    let changed = db::query!(
        "UPDATE live_sources SET epoch = epoch + 1, consent_epoch = epoch + 1, confirmation = {confirmation},
             pulse = 0, dirty_at = NULL, suspended_at = NULL,
             projection_version = projection_version + 1, api_token_id = {sign_in},
             source_until = statement_timestamp()
                + CASE WHEN public_waits THEN interval '30 minutes' ELSE interval '60 seconds' END,
             expiry_pending = true,
             grant_until = CASE WHEN {fresh} THEN statement_timestamp() + interval '8 hours' ELSE grant_until END
          WHERE trip_id = {id} AND ({fresh} OR
                (grant_until > statement_timestamp() AND source_until > statement_timestamp()))"
    )
    .update()
    .await?;
    laravel::abort_if(changed != 1, 412)?;
    live_projection::seed(trip, eligible).await
}

/// The stored outcome of an offer to somebody who is not a friend yet. It is written before the attempt itself, which
/// runs in a savepoint, so that a repeat of a refused attempt is refused again and never taken for a new consent.
#[derive(FromRow)]
struct Receipt {
    friendship_id: Option<i64>,
    intent_hash: String,
    status: i16,
}

impl Receipt {
    async fn find(owner: u64, operation: Uuid) -> laravel::Result<Option<Self>> {
        db::query!(
            "SELECT friendship_id, intent_hash, status FROM live_request_receipts
              WHERE owner_id = {owner} AND operation = {operation}"
        )
        .select_one_as::<Self>()
        .await
    }

    /// The same answer as the first time. A repeat that asks for something else is refused.
    fn replay(self, intent: &str) -> laravel::Result<i64> {
        laravel::abort_if(self.intent_hash != intent, 412)?;
        if self.status == 422 {
            invalid!("username" => "api.error.friend_unavailable");
        }
        self.friendship_id.or_abort(412)
    }
}

/// Sends a friend request together with an offer to watch the walk, so that nobody sees one without the other. If the
/// answer is lost, a repeat with the same `operation` gets the outcome of the first and does nothing more.
pub(crate) async fn request(
    user: &User,
    uuid: Uuid,
    proof: Proof,
    username: String,
    operation: Uuid,
) -> laravel::Result<i64> {
    let owner = user.id;
    let intent = Trip::version_hash(json!([
        uuid,
        username,
        proof.generation,
        proof.revision,
        proof.next_seq,
        proof.epoch,
        proof.version,
        ApiToken::hash(&proof.secret)
    ]));
    // The next two are hashed only when they are sent, so that receipts from before they existed still match.
    let intent = match &proof.eligible {
        Some(ranges) => Trip::version_hash(json!([intent, ranges])),
        None => intent,
    };
    let intent = match proof.confirmation {
        Some(id) => Trip::version_hash(json!([intent, id])),
        None => intent,
    };
    let result = db::transaction(async |_| {
        // A repeat is answered here, also when the walk or the person is gone by now. The username is not looked up
        // again, because somebody else may have it today.
        if let Some(receipt) = Receipt::find(owner, operation).await? {
            return Ok(receipt.replay(&intent));
        }
        let observed = Trip::with_uuid(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &observed).await?;
        let peer = lock_named_pair(owner, &username).await?;
        // The owner is locked before the receipt is written, also when nobody has the name. Otherwise a repeat at the
        // same time, which finds the name by now, could hold the owner and wait for this receipt while this request
        // waits for the owner.
        let sign_in = hold_sign_in(owner, &proof).await?;
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        let inserted = db::query!(
            "INSERT INTO live_request_receipts (owner_id, operation, intent_hash, status)
             SELECT id, {operation}, {intent}, 412 FROM users WHERE id = {owner} ON CONFLICT DO NOTHING"
        )
        .insert()
        .await?
        .rows_affected();
        if inserted == 0 {
            return Ok(Receipt::find(owner, operation).await?.or_abort(412)?.replay(&intent));
        }
        // This savepoint undoes the friendship, its activity, the notification and the grants together. A final refusal
        // is then kept on the receipt. Any other error undoes the receipt too, so that the device can try again.
        let result = db::transaction(async |_| {
            laravel::abort_if(trip.ended_at.is_some(), 412)?;
            let id = trip.id;
            let eligible = live_projection::ranges(trip.next_seq, proof.eligible.as_deref()).or_abort(412)?;
            // `ask_locked` locks the friendship of these two, which may have a higher number than those the walk is
            // granted to. A sign-out locks the latter without locking the users. So all of them are locked here first,
            // in one statement and in ascending order.
            if let Some(peer) = peer {
                db::query!(
                    "SELECT f.id FROM friendships f WHERE (f.requester_id = {owner} OR f.addressee_id = {owner})
                       AND (f.requester_id = {peer} OR f.addressee_id = {peer}
                            OR f.id IN (SELECT friendship_id FROM live_grants WHERE trip_id = {id}))
                     ORDER BY f.id FOR UPDATE OF f"
                )
                .select_as::<i64>()
                .await?;
            }
            // The friendship comes before the source in the lock order, so the friend request is made before the proof
            // can be checked. Its result is kept until then, so that an outdated proof gets the same answer whether or
            // not somebody has the name.
            let asked = match peer {
                Some(peer) => Friendship::ask_locked(user, peer, Some(RequestExpectation::Absent)).await,
                None => Ok(Asked::Unavailable),
            };
            let source = lock_source(&trip, Some(&proof), &[]).await?;
            laravel::abort_if(
                (!source.empty() && !source.active)
                    || source.public_mask != proof.public_mask.unwrap_or(0)
                    || (source.public_mask != 0 && (source.public_protected || source.public_waits)),
                412,
            )?;
            if source.public_mask == 0 {
                clear_public(id).await?;
            }
            let Asked::Made(friendship) = asked? else {
                invalid!("username" => "api.error.friend_unavailable");
            };
            let pair = friendship.id;
            let peer = peer.or_abort(412)?;
            start_epoch(&trip, &eligible, proof.confirmation, sign_in, source.empty()).await?;
            db::query!("UPDATE live_grants SET epoch = epoch + 1 WHERE trip_id = {id}")
                .update()
                .await?;
            db::query!(
                "INSERT INTO live_grants (trip_id, friendship_id, viewer_id, epoch)
                 SELECT {id}, {pair}, {peer}, epoch FROM live_sources WHERE trip_id = {id}"
            )
            .insert()
            .await?;
            db::query!(
                "UPDATE live_request_receipts SET status = 201, friendship_id = {pair}
                  WHERE owner_id = {owner} AND operation = {operation}"
            )
            .update()
            .await?;
            if !source.empty() {
                wake(id).await?;
            }
            source.check_deadlines().await?;
            Ok(pair)
        })
        .await;
        match result {
            Ok(pair) => Ok(Ok(pair)),
            Err(error) => {
                match error.status().as_u16() {
                    412 => {}
                    422 => {
                        db::query!(
                            "UPDATE live_request_receipts SET status = 422
                              WHERE owner_id = {owner} AND operation = {operation}"
                        )
                        .update()
                        .await?;
                    }
                    _ => return Err(error),
                }
                Ok(Err(error))
            }
        }
    })
    .await;
    match result {
        // This may be a repeat of a request that was stored, whose walk was deleted while the repeat waited. The
        // receipt of the first is then the answer.
        Err(error) if error.status().as_u16() == 404 => match Receipt::find(owner, operation).await? {
            Some(receipt) => receipt.replay(&intent),
            None => Err(error),
        },
        other => other?,
    }
}

/// Keeps the sharing alive for another 60 seconds, or 30 minutes for a link that waits, if it has not run out. The request names the `pulse` of the state it
/// saw and each renewal raises it, so that a repeated request cannot keep a silent recorder's walk alive.
pub(crate) async fn renew(user: &User, uuid: Uuid, proof: Proof, pulse: i64) -> laravel::Result<Value> {
    db::transaction(async |_| {
        let sign_in = hold_sign_in(user.id, &proof).await?;
        let trip = lock_trip(user, uuid).await?;
        let source = lock_source(&trip, Some(&proof), &[]).await?;
        laravel::abort_if(
            !source.active
                || source.empty()
                || source.pulse != pulse
                || source.public_mask != proof.public_mask.unwrap_or(0),
            412,
        )?;
        let id = trip.id;
        let changed = db::query!(
            "UPDATE live_sources SET pulse = pulse + 1, api_token_id = {sign_in},
                    source_until = statement_timestamp()
                        + CASE WHEN public_waits THEN interval '30 minutes' ELSE interval '60 seconds' END
              WHERE trip_id = {id} AND source_until > statement_timestamp() AND grant_until > statement_timestamp()"
        )
        .update()
        .await?;
        laravel::abort_if(changed != 1, 412)?;
        let answer = read(&trip, None).await?.answer(&trip);
        source.check_deadlines().await?;
        Ok(answer)
    })
    .await
}

/// Takes back one grant (`one`: the friendship and the version the device saw), or stops the sharing for everybody. A
/// repeat of an old stop never ends sharing that was confirmed after it.
pub(crate) async fn withdraw(
    user: &User,
    uuid: Uuid,
    generation: String,
    epoch: i64,
    confirmation: Option<Uuid>,
    one: Option<(i64, String)>,
) -> laravel::Result<()> {
    db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        let id = trip.id;
        laravel::abort_if(trip.upload_generation() != generation, 412)?;
        // A walk that has ended, perhaps on another device, has no source any more. That is what a stop for everybody
        // asked for, so it succeeds, also when it is repeated.
        if one.is_none()
            && (trip.ended_at.is_some()
                || db::query!("SELECT true FROM live_sources WHERE trip_id = {id}")
                    .scalar::<bool>()
                    .await?
                    != Some(true))
        {
            return Ok(());
        }
        let source = lock_source(&trip, None, &[]).await?;
        if one.is_none() && source.empty() && source.epoch > epoch {
            return Ok(());
        }
        laravel::abort_if(
            source.epoch != epoch || (confirmation.is_some() && confirmation != source.confirmation),
            412,
        )?;
        wake(id).await?;
        if one.is_none() {
            clear_public(id).await?;
        }
        if let Some((pair, version)) = one {
            laravel::abort_if(version != source.version(), 412)?;
            let removed = db::query!("DELETE FROM live_grants WHERE trip_id = {id} AND friendship_id = {pair}")
                .delete()
                .await?;
            laravel::abort_if(removed != 1, 412)?;
        } else {
            db::query!("DELETE FROM live_grants WHERE trip_id = {id}")
                .delete()
                .await?;
        }

        if outstanding(&trip).await? {
            db::query!("UPDATE live_grants SET epoch = epoch + 1 WHERE trip_id = {id}")
                .update()
                .await?;
            db::query!("UPDATE live_sources SET epoch = epoch + 1 WHERE trip_id = {id}")
                .update()
                .await?;
        } else {
            retire_source(id).await?;
        }
        Ok(())
    })
    .await
}

/// Empties the source of a walk that nobody may watch any more: it gets a new epoch, so that no earlier proof holds,
/// and its display is deleted. The rule is a function in the database, because an app sign-in that ends applies it too.
async fn retire_source(id: u64) -> laravel::Result<()> {
    db::query!("SELECT retire_live_source({id})").statement().await?;
    Ok(())
}

/// Ends the live sharing of every walk of `owner`, for a ban. What the account's own "Stop" does for one walk,
/// without its proof: viewers are woken and lose the walk, and every source gets a new epoch, so that a consent
/// a device was about to confirm is refused.
///
/// Call it inside a transaction that holds the owner's row `FOR UPDATE`, which keeps new walks and new
/// consents out; the locks then follow this module's order across all the walks.
pub(crate) async fn stop_all(owner: u64) -> laravel::Result<()> {
    let walks = db::query!(
        "SELECT t.id FROM trips t JOIN live_sources s ON s.trip_id = t.id
          WHERE t.user_id = {owner} ORDER BY t.id FOR UPDATE OF t"
    )
    .select_as::<i64>()
    .await?;
    if walks.is_empty() {
        return Ok(());
    }
    db::query!(
        "SELECT f.id FROM friendships f WHERE (f.requester_id = {owner} OR f.addressee_id = {owner})
           AND f.id IN (SELECT friendship_id FROM live_grants WHERE trip_id IN ({...walks}))
         ORDER BY f.id FOR SHARE OF f"
    )
    .select_as::<i64>()
    .await?;
    db::query!("SELECT trip_id FROM live_sources WHERE trip_id IN ({...walks}) ORDER BY trip_id FOR UPDATE")
        .select_as::<i64>()
        .await?;
    for id in walks {
        let id = u64::try_from(id).expect("a row number is not negative");
        wake(id).await?;
        db::query!("DELETE FROM live_grants WHERE trip_id = {id}")
            .delete()
            .await?;
        retire_source(id).await?;
    }
    Ok(())
}

/// Removes the public link of a walk. Its friends keep watching.
async fn clear_public(id: u64) -> laravel::Result<()> {
    db::query!(
        "UPDATE live_sources SET public_mask = 0, public_digest = NULL, public_short_digest = NULL,
                public_nonce = NULL, public_route = NULL, public_preview = NULL, public_password_hash = NULL,
                public_waits = false
          WHERE trip_id = {id} AND public_mask <> 0"
    )
    .update()
    .await?;
    Ok(())
}

/// Makes, changes or removes the public link of a walk, as its owner has just confirmed. It never adds a friendship,
/// accepts a waiting request or brings an expired grant back.
pub(crate) async fn public(
    user: &User,
    uuid: Uuid,
    proof: Proof,
    password: Option<PasswordHash>,
) -> laravel::Result<Value> {
    let mask = proof.public_mask.or_abort(422)?;
    laravel::abort_if(
        mask & !public_walk::ALL != 0
            || (mask != 0 && mask & public_walk::WALK == 0)
            || (mask & public_walk::PICTURE != 0 && mask & public_walk::TRAIL == 0)
            || (password.is_some() && (mask == 0 || mask & public_walk::PICTURE != 0))
            || proof.confirmation.is_none(),
        422,
    )?;
    db::transaction(async |_| {
        let sign_in = hold_sign_in(user.id, &proof).await?;
        let trip = lock_trip(user, uuid).await?;
        let id = trip.id;
        let source = lock_source(&trip, Some(&proof), &[]).await?;
        let eligible = live_projection::ranges(trip.next_seq, proof.eligible.as_deref()).or_abort(412)?;
        let friends = source.audience.as_array().is_some_and(|a| !a.is_empty());
        // Never reuse an open code for a password link, change protection silently or add an unprotected audience.
        laravel::abort_if(
            (password.is_some() && !source.empty()) || (source.public_mask != 0 && source.public_protected),
            412,
        )?;
        // A mask of 0 removes the link while friends keep watching. If nobody but the link is left, the device sends an
        // ordinary stop instead.
        laravel::abort_if(mask == 0 && (!friends || source.public_mask == 0), 412)?;
        laravel::abort_if(friends && !source.active, 412)?;
        // Friends and a link share one lease, and friends are promised that a silent walk is hidden within the minute.
        let waits = proof.waits && mask != 0;
        laravel::abort_if(friends && waits, 412)?;
        let codes = if mask == 0 {
            clear_public(id).await?;
            None
        } else {
            let route = super::public_route::validated(proof.public_route.as_deref())?.map(|lines| lines.to_string());
            let nonce = if source.public_mask > 0 {
                source.public_nonce.clone().or_abort(412)?
            } else {
                laravel::str::random(32)
            };
            // Both codes are made from the recorder's secret, so only the recorder can make them again. They are hashed
            // with different prefixes, so that nobody can work out one from the other or from its stored digest.
            let code = Trip::version_hash(json!(["public-walk-v1", proof.secret, nonce]));
            let bytes = Sha256::digest(json!(["public-walk-short-v1", proof.secret, nonce]).to_string());
            let short = URL_SAFE_NO_PAD.encode(&bytes[..16]);
            // The address of the preview picture is random and new after every save. It tells nothing about the codes.
            let preview = (mask & public_walk::PICTURE != 0).then(|| laravel::str::random(24));
            let digest = public_walk::link_digest(&code, password.is_some());
            let short_digest = public_walk::link_digest(&short, password.is_some());
            db::query!(
                "UPDATE live_sources SET public_mask = {mask}, public_digest = {digest},
                    public_short_digest = {short_digest}, public_nonce = {nonce}, public_preview = {preview},
                    public_password_hash = {password}, public_route = {route}::jsonb,
                    public_waits = {waits}
                  WHERE trip_id = {id}"
            )
            .update()
            .await?;
            Some((code, short))
        };
        start_epoch(&trip, &eligible, proof.confirmation, sign_in, source.empty()).await?;
        db::query!("UPDATE live_grants SET epoch = epoch + 1 WHERE trip_id = {id}")
            .update()
            .await?;
        wake(id).await?;
        let mut answer = read(&trip, None).await?.answer(&trip);
        source.check_deadlines().await?;
        if let Some((code, short)) = codes {
            answer["public_code"] = json!(code);
            answer["public_short_code"] = json!(short);
        }
        Ok(answer)
    })
    .await
}
