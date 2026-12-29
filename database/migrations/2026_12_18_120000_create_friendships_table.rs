//! Friendships (`docs/app-api.md`, "Friends and blocks"): a request from one account to another, and the friendship
//! it becomes when the asked account accepts. One row for the pair, whoever asked first (`requester_id`), so that
//! "who asked first" is kept for the answer and a request made both ways is one row, not two.
//!
//! The rows go with either account (`ON DELETE CASCADE`), and so do the `friend` shares addressed to the
//! friendship (`2026_12_18_120200_add_friends_to_trip_shares`): ending a friendship ends them in the same
//! statement, with nothing for a handler to forget.
//!
//! Indexes: the unique one on the **unordered** pair is what makes "asked twice" and "asked each other" one row,
//! decided by the database and not by a look first; the two `state` indexes serve the list of an account's
//! friendships (as the asker, as the asked) and, being by `state`, the count of requests waiting for it.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("friendships", |table| {
            table.id();
            table.foreign_id("requester_id").references("users").cascade_on_delete();
            table.foreign_id("addressee_id").references("users").cascade_on_delete();
            // `pending` until the asked account accepts, then `accepted` (a check below, as for the share kinds).
            table.string("state").length(8).default("pending");
            table.timestamp("accepted_at").precision(3).nullable();
            table.timestamps();

            table.index(["requester_id", "state"]);
            table.index(["addressee_id", "state"]);
        })
        .await?;

    tx.query("ALTER TABLE friendships ADD CONSTRAINT friendships_state_known CHECK (state IN ('pending', 'accepted'))")
        .statement()
        .await?;
    tx.query("ALTER TABLE friendships ADD CONSTRAINT friendships_not_oneself CHECK (requester_id <> addressee_id)")
        .statement()
        .await?;
    tx.query(
        "CREATE UNIQUE INDEX friendships_pair_unique ON friendships (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id))",
    )
    .statement()
    .await?;

    Ok(())
}
