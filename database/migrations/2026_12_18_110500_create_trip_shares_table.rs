//! The share table of `docs/app-api.md`, "Sharing": the ways someone other than the owner may read a trip.
//! Phase 3 builds it for the one kind it needs, the ten-minute `view` code of `POST trips/{uuid}/view`; the
//! friends' `friend` and `all_friends` kinds and the `link` routes arrive with Phase 4, which adds what they
//! need (a friendship) in a migration of its own. The shape of a `link` and of a `view` row is final here.
//!
//! `code` is 22 letters and digits from a CSPRNG, kept as it is (a link's code is listed to its owner, so a
//! hash would not do) and unique: that index is the lookup of every read by code. It is `NULL` for the kinds
//! that have none. `expires_at` is `NULL` for a share that never expires. `hide_ends_m` is how much of each
//! end the share cuts (a `view` code is the owner's own and hides nothing), checked here as in the account's
//! settings. The rows go with the trip, and so with the account.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("trip_shares", |table| {
            table.uuid("id").primary();
            table.foreign_id("trip_id").constrained().cascade_on_delete();
            // `link`, `friend`, `all_friends` or `view` (a check below, not an enum type, so Phase 4 and
            // later can add a kind with one statement).
            table.string("kind").length(12);
            table.string("code").length(22).nullable().unique();
            table.small_integer("hide_ends_m").default(200);
            table.boolean("gpx").default(false);
            table.timestamp("expires_at").precision(3).nullable();
            table.timestamps();

            // Deleting a trip and listing its shares find them by this.
            table.index(["trip_id"]);
        })
        .await?;

    tx.query("ALTER TABLE trip_shares ADD CONSTRAINT trip_shares_kind_known CHECK (kind IN ('link', 'friend', 'all_friends', 'view'))")
        .statement()
        .await?;
    tx.query("ALTER TABLE trip_shares ADD CONSTRAINT trip_shares_hide_ends_m_range CHECK (hide_ends_m BETWEEN 0 AND 2000)")
        .statement()
        .await?;

    Ok(())
}
