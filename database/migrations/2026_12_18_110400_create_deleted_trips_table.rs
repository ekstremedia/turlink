//! What a deleted trip leaves behind so that the account's other devices remove it too (`docs/app-api.md`,
//! "Delete a trip", decision 24): the trip's `uuid`, the account it belonged to and the moment of the delete.
//!
//! The row answers three things. `GET trips?since=` lists the trips deleted since a device last asked, a `PUT`
//! of this `uuid` by this account is a `404` (a device that is still recording a deleted trip keeps its walk as
//! a new trip, it does not bring the old one back), and nothing else reads it. A row counts for 90 days
//! (`DeletedTrip::WINDOW`); the reading honours that by itself, and an account's old rows are removed when it
//! next deletes a trip, because the server has no scheduler. The rows go with the account.
//!
//! The unique index on `(user_id, uuid)` is the `PUT` check; the one on `(user_id, deleted_at)` serves the
//! sync and the removal of old rows. It holds the `uuid` and a time, never a name or a position.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("deleted_trips", |table| {
            table.id();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.uuid("uuid");
            table.timestamp("deleted_at").precision(3);

            table.unique(["user_id", "uuid"]);
            table.index(["user_id", "deleted_at"]);
        })
        .await
}
