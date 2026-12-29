//! Favourite routes: one row for each id of the route catalogue an account has saved
//! (`src/models/route_favourite.rs`).
//!
//! **No foreign key to the catalogue**: a publication replaces it whole, and a favourite that has left it is still the
//! person's, under the name it was saved under, until they remove it. The rows go with the account (`ON DELETE
//! CASCADE`). The primary key is also the index every read and write of an account's rows uses; an account has at most
//! a few hundred, so their order by time is sorted as they are read.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("route_favourites", |table| {
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.uuid("public_id");
            // What the catalogue called it when it was saved: a name, or a maintainer's number, or neither.
            table.text("name").nullable();
            table.text("number").nullable();
            // Required, as the model reads them.
            table.timestamp("created_at").precision(3);
            table.timestamp("updated_at").precision(3);

            table.primary(["user_id", "public_id"]);
        })
        .await
}
