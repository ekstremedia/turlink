//! The updates queue and its independent recovery tick claim the same committed work.

use laravel::queue::{Queueable, job};
use laravel::{broadcast, db};
use serde_json::json;

use crate::config::updates::broker;
use crate::support::updates::scope;

/// A failed wakeup cannot undo a committed request. Report it without failing the caller's transaction.
pub(crate) async fn notify_after_commit(recipient: i64) -> laravel::Result<()> {
    db::after_commit(async move || {
        let queued = FriendsChanged { recipient }.dispatch().on_connection("database").await;
        if let Err(error) = queued {
            laravel::report(error);
        }
        Ok(())
    })
    .await
}

/// Queue only the recipient. Preparing a channel before the worker runs would outlive logout.
#[derive(Queueable)]
pub struct FriendsChanged {
    /// The account whose incoming list changed.
    pub recipient: i64,
}

#[job(queue = "updates", tries = 5, backoff = [1.seconds(), 2.seconds(), 5.seconds(), 10.seconds()])]
impl FriendsChanged {
    /// The request accelerator and recovery tick cannot both claim the same row.
    pub async fn handle(self) -> laravel::Result<()> {
        drain(Some(self.recipient)).await
    }
}

/// Tell whoever has one of these public routes open that a reviewer decided something about it. The hint names neither
/// the decision nor its sender, and the page reads what it may see. Sent once the decision is committed.
pub(crate) async fn route_decided(routes: impl IntoIterator<Item = laravel::str::Uuid>) -> laravel::Result<()> {
    if broker().is_none() {
        return Ok(());
    }
    let routes: std::collections::BTreeSet<_> = routes.into_iter().collect();
    db::after_commit(async move || {
        for route in routes {
            if let Err(error) = (RouteDecided { route }).dispatch().on_connection("database").await {
                laravel::report(error);
            }
        }
        Ok(())
    })
    .await
}

/// A hint on the channel of one public route (`routes::channels`).
#[derive(Queueable)]
pub struct RouteDecided {
    /// The route that a decision was about.
    pub route: laravel::str::Uuid,
}

#[job(queue = "updates", tries = 5, backoff = [1.seconds(), 2.seconds(), 5.seconds(), 10.seconds()])]
impl RouteDecided {
    /// A repeated hint makes a page read once more, and nothing else.
    pub async fn handle(self) -> laravel::Result<()> {
        if broker().is_none() {
            return Ok(());
        }
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            broadcast::private(format!("routes.{}", self.route)).send_now("changed", json!({})),
        )
        .await
        .map_err(|_| laravel::Error::msg("the broker did not answer"))??;
        Ok(())
    }
}

/// Recover lost dispatches, exhausted queue retries, cascades and time-driven expiry on the updates worker.
pub(crate) async fn relay() -> laravel::Result<()> {
    drain(None).await
}

/// Claim a bounded batch in one statement. No row lock survives a network send. A worker killed
/// between send and acknowledgement may repeat a hint, never an activity or an action.
async fn drain(recipient: Option<i64>) -> laravel::Result<()> {
    if broker().is_none() {
        return Ok(());
    }
    let token = laravel::str::uuid();
    // The periodic tick also retires a bounded page of finite grants. Their deferred trigger
    // snapshots today's viewers into the outbox for the next tick, including later friends.
    let claimed = db::query!(
        "WITH dirty AS (
             SELECT trip_id, projection_version FROM live_sources
              WHERE {recipient}::bigint IS NULL AND dirty_at IS NOT NULL
                AND least(source_until, grant_until) > statement_timestamp()
              ORDER BY dirty_at, trip_id LIMIT 16 FOR UPDATE SKIP LOCKED
         ), staged AS (
             UPDATE live_sources s SET dirty_at = NULL FROM dirty
              WHERE s.trip_id = dirty.trip_id AND s.projection_version = dirty.projection_version
         ), expired_live AS (
             UPDATE live_sources SET expiry_pending = false, dirty_at = NULL WHERE trip_id IN (
                 SELECT trip_id FROM live_sources WHERE {recipient}::bigint IS NULL AND expiry_pending
                    AND least(source_until, grant_until) <= statement_timestamp()
                 ORDER BY least(source_until, grant_until), trip_id LIMIT 16 FOR UPDATE SKIP LOCKED
             ) RETURNING trip_id
         ), expired AS (
             UPDATE trip_shares SET expiry_pending = false WHERE id IN (
                 SELECT id FROM trip_shares WHERE {recipient}::bigint IS NULL
                    AND expiry_pending AND expires_at <= statement_timestamp()
                 ORDER BY expires_at, id LIMIT 16 FOR UPDATE SKIP LOCKED
             )
         ), due AS (
             SELECT id FROM update_outbox WHERE due <= statement_timestamp() AND
             ({recipient}::bigint IS NULL OR (cardinality(recipients) = 1 AND recipients[1] = {recipient}))
             ORDER BY due, id LIMIT 32 FOR UPDATE SKIP LOCKED
         ), claimed AS (
             UPDATE update_outbox o SET lease = {token}, attempts = attempts + 1,
                    due = clock_timestamp() + interval '30 seconds'
             FROM due WHERE o.id = due.id RETURNING recipients
         )
         SELECT EXISTS(SELECT 1 FROM claimed)"
    )
    .scalar::<bool>()
    .await?;
    if claimed != Some(true) {
        return Ok(());
    }
    let result = publish(token).await;
    if let Ok(Some(cursor)) = &result {
        // Page a large batch across ticks. A reclaim cannot be advanced by the previous lease holder.
        db::query!(
            "UPDATE update_outbox SET lease = NULL, attempts = 0, due = clock_timestamp(),
                    after_session = GREATEST(after_session, {cursor})
              WHERE lease = {token}"
        )
        .update()
        .await?;
    } else if result.is_ok() {
        db::query!("DELETE FROM update_outbox WHERE lease = {token}")
            .delete()
            .await?;
    } else {
        db::query!(
            "UPDATE update_outbox SET lease = NULL, due = clock_timestamp() +
                     interval '1 second' * (1 << LEAST(attempts - 1, 5)) WHERE lease = {token}"
        )
        .update()
        .await?;
    }
    result.map(|_| ())
}

/// A failed session must not block later sessions or force already delivered hints to repeat.
/// Keep only its hashed position, and preserve the backoff on an existing retry. A hint that a grant ran out
/// stays bound to that grant, so that renewing or withdrawing it takes the retry away as well. One that
/// is owed whatever the grants say covers the others.
async fn retry_session(token: laravel::str::Uuid, owner: i64, position: &str) -> laravel::Result<()> {
    db::query!(
        "WITH delayed AS (
             UPDATE update_outbox SET lease = NULL, due = clock_timestamp() +
                    interval '1 second' * (1 << LEAST(attempts - 1, 5))
             WHERE lease = {token} AND retry_session = {position} AND recipients[1] = {owner}
             RETURNING expiry
         ), failed AS (
             SELECT expiry FROM update_outbox WHERE lease = {token} AND retry_session IS NULL
                AND {owner} = ANY(recipients) AND after_session < {position} FOR UPDATE
         )
         INSERT INTO update_outbox (recipients, retry_session, expiry, attempts, due)
         SELECT ARRAY[{owner}]::bigint[], {position}, f.expiry, 1, clock_timestamp() + interval '1 second'
           FROM (SELECT DISTINCT expiry FROM failed) f
          WHERE NOT EXISTS(SELECT 1 FROM delayed d WHERE d.expiry IS NULL OR d.expiry = f.expiry)
            AND (f.expiry IS NULL OR NOT EXISTS(SELECT 1 FROM failed other WHERE other.expiry IS NULL))"
    )
    .statement()
    .await?;
    Ok(())
}

/// Resolve active sessions once per batch. Check every later session again after waiting on the broker.
async fn publish(token: laravel::str::Uuid) -> laravel::Result<Option<String>> {
    #[derive(db::FromRow)]
    struct Session {
        id: String,
        owner: i64,
        position: String,
    }
    let since = laravel::now().timestamp() - *laravel::config().session.lifetime;
    let sessions = db::query!(
        "SELECT s.id, u.id AS owner, encode(sha256(convert_to(s.id, 'UTF8')), 'hex') AS position FROM (
            SELECT viewer AS id, min(o.after_session) FILTER (WHERE o.retry_session IS NULL) AS cursor,
                   array_agg(o.retry_session) FILTER (WHERE o.retry_session > o.after_session) AS retries
              FROM update_outbox o CROSS JOIN LATERAL unnest(o.recipients) viewer
            WHERE o.lease = {token} AND (o.expiry IS NULL OR EXISTS (
                SELECT 1 FROM trip_shares g WHERE g.id = o.expiry AND g.expires_at <= statement_timestamp()
                AND (viewer = g.owner_id OR EXISTS (
                    SELECT 1 FROM friends_of(viewer) f WHERE f.friend_id = g.owner_id
                    AND (g.kind = 'all_friends' OR g.friendship_id = f.friendship_id)
                ))
            )) GROUP BY viewer
         ) batch
         JOIN users u ON u.id = batch.id AND u.banned_at IS NULL JOIN sessions s ON s.user_id = u.id
         WHERE s.last_activity >= {since} AND (encode(sha256(convert_to(s.id, 'UTF8')), 'hex') > batch.cursor
            OR encode(sha256(convert_to(s.id, 'UTF8')), 'hex') = ANY(batch.retries)) ORDER BY position LIMIT 129"
    )
    .select_as::<Session>()
    .await?;
    let start = std::time::Instant::now();
    let mut cursor = None;
    for (
        index,
        Session {
            id: session,
            owner,
            position,
        },
    ) in sessions.into_iter().enumerate()
    {
        if index >= 128 || (index > 0 && start.elapsed().as_secs() >= 12) {
            return Ok(cursor);
        }
        // The broker can stall. Require enough time on this exact lease for one bounded send.
        let since = laravel::now().timestamp() - *laravel::config().session.lifetime;
        let live = db::query!(
            "SELECT EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id AND u.banned_at IS NULL
                  WHERE s.id = {session} AND s.user_id = {owner} AND s.last_activity >= {since})
             WHERE EXISTS(SELECT 1 FROM update_outbox WHERE lease = {token}
                AND {owner} = ANY(recipients) AND after_session < {position}
                AND (retry_session IS NULL OR retry_session = {position})
                AND due > clock_timestamp() + interval '6 seconds')"
        )
        .select_one_as::<bool>()
        .await?;
        let Some(live) = live else {
            return Err(laravel::Error::msg("update lease expired"));
        };
        if live {
            let sent = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                broadcast::private(format!("updates.{}", scope(owner, &session))).send_now("changed", json!({})),
            )
            .await;
            if !matches!(sent, Ok(Ok(_))) {
                retry_session(token, owner, &position).await?;
            }
        }
        // Never persist a session credential in delivery state.
        cursor = Some(position);
    }
    Ok(None)
}
