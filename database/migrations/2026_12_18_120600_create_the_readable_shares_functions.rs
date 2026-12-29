//! The policy of "who may read whose trip as a friend", in the one place the lists and the single reads share
//! (`docs/app-api.md`, "Reading a trip that someone else owns"; Rust side `TripPolicy::reading`).
//!
//! * `friends_of(viewer)` is every account `viewer` is **an accepted friend of**, with the friendship's id, and
//!   no account blocked in either direction. Two probes of the `(requester_id, state)` and `(addressee_id, state)`
//!   indexes, one for each way a friendship can point.
//! * `trip_shares_readable_by(viewer)` is every **finished** trip a friend of `viewer` has shared with them, once
//!   each, with the settings of the share that covers them: a `friend` share addressed to that friendship wins
//!   over an `all_friends` share of the same trip (the contract: the share for that friendship, not the broader
//!   one). `shared_at` is when the earliest of the shares that cover the viewer was made, so that a share
//!   changed in place, or an `all_friends` share added to a trip already shared, is not "new" again.
//!
//! The lists (`trips/shared`, ghost lines, heat) and the badge read the second function; a single trip is read by
//! the same rule written for one trip (`models::trip_share::TripShare::friend_reading`), cheaper than the set.
//! The tests of `tests/sharing.rs` run both against every kind of reader. Neither function is `SECURITY DEFINER`
//! and neither writes: they are only a name for a join.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE FUNCTION friends_of(viewer bigint) RETURNS TABLE (friend_id bigint, friendship_id bigint)
         LANGUAGE sql STABLE AS $$
             SELECT f.friend_id, f.friendship_id FROM (
                 SELECT addressee_id AS friend_id, id AS friendship_id FROM friendships
                  WHERE requester_id = viewer AND state = 'accepted'
                 UNION ALL
                 SELECT requester_id, id FROM friendships
                  WHERE addressee_id = viewer AND state = 'accepted'
             ) f
             WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = viewer AND blocked_id = f.friend_id)
               AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = f.friend_id AND blocked_id = viewer)
         $$",
    )
    .statement()
    .await?;

    tx.query(
        "CREATE FUNCTION trip_shares_readable_by(viewer bigint)
         RETURNS TABLE (trip_id bigint, share_id uuid, owner_id bigint, hide_ends_m smallint, gpx boolean, shared_at timestamp)
         LANGUAGE sql STABLE AS $$
             SELECT DISTINCT ON (c.trip_id)
                    c.trip_id, c.id, c.owner_id, c.hide_ends_m, c.gpx,
                    min(c.created_at) OVER (PARTITION BY c.trip_id)
               FROM (
                   SELECT s.trip_id, s.id, s.owner_id, s.hide_ends_m, s.gpx, s.created_at, 0 AS rank
                     FROM friends_of(viewer) f
                     JOIN trip_shares s ON s.friendship_id = f.friendship_id AND s.kind = 'friend'
                                       -- A friendship has two ends; only the friend's own shares are read, never the viewer's.
                                       AND s.owner_id = f.friend_id
                   UNION ALL
                   SELECT s.trip_id, s.id, s.owner_id, s.hide_ends_m, s.gpx, s.created_at, 1
                     FROM friends_of(viewer) f
                     JOIN trip_shares s ON s.owner_id = f.friend_id AND s.kind = 'all_friends'
               ) c
               JOIN trips t ON t.id = c.trip_id AND t.ended_at IS NOT NULL
              ORDER BY c.trip_id, c.rank
         $$",
    )
    .statement()
    .await?;

    Ok(())
}
