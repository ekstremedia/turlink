//! What the friends' shares need of the share table (`docs/app-api.md`, "Sharing"): who the trip's owner is, and
//! which friendship a `friend` share is addressed to.
//!
//! * `owner_id` is `trips.user_id`, kept on the share so that the shares an account may read are found **from
//!   the friendships** (an `all_friends` share is the owner's, whichever trip it is on) with one index probe per
//!   friend, and not by walking every trip of every friend. It is never changed: a trip has one owner for life.
//! * `friendship_id` is the friendship a `friend` share is addressed to, and `NULL` for every other kind. The
//!   cascade is the rule that **ending a friendship, or blocking, ends the shares between the two** (a block
//!   deletes the friendship): no handler has to remember it, and an account's deletion takes the friendships and
//!   so the shares with it.
//!
//! The unique indexes are the contract's "sharing again replaces": one `friend` share per trip and friendship,
//! one `all_friends` share per trip, decided by the database, so that two requests at once cannot make two.
//! The indexes on `friendship_id` and `owner_id` where the kind is `all_friends` are the two probes of the policy
//! (`2026_12_18_120600_create_the_readable_shares_functions`); `(trip_id)` was made with the table. The full index
//! on `owner_id` is for the foreign key's cascade (an account's deletion), which a partial one cannot serve.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    // The rows that exist are Phase 3's `view` codes: their owner is the trip's.
    for statement in [
        "ALTER TABLE trip_shares ADD COLUMN owner_id bigint, ADD COLUMN friendship_id bigint",
        "UPDATE trip_shares s SET owner_id = t.user_id FROM trips t WHERE t.id = s.trip_id",
        "ALTER TABLE trip_shares ALTER COLUMN owner_id SET NOT NULL",
        "ALTER TABLE trip_shares ADD CONSTRAINT trip_shares_owner_id_foreign FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE",
        "ALTER TABLE trip_shares ADD CONSTRAINT trip_shares_friendship_id_foreign FOREIGN KEY (friendship_id) REFERENCES friendships (id) ON DELETE CASCADE",
        // A `friend` share has its friendship, and nothing else has one.
        "ALTER TABLE trip_shares ADD CONSTRAINT trip_shares_friendship_only_for_friend CHECK ((kind = 'friend') = (friendship_id IS NOT NULL))",
        "CREATE UNIQUE INDEX trip_shares_one_per_friend ON trip_shares (trip_id, friendship_id) WHERE kind = 'friend'",
        "CREATE UNIQUE INDEX trip_shares_one_for_all_friends ON trip_shares (trip_id) WHERE kind = 'all_friends'",
        "CREATE INDEX trip_shares_friendship_id ON trip_shares (friendship_id) WHERE friendship_id IS NOT NULL",
        "CREATE INDEX trip_shares_all_friends_owner ON trip_shares (owner_id) WHERE kind = 'all_friends'",
        // The cascade of the `owner_id` foreign key finds an account's shares by it when the account is deleted,
        // and a partial index cannot serve that: without this one the deletion reads every share of everyone.
        "CREATE INDEX trip_shares_owner_id ON trip_shares (owner_id)",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
