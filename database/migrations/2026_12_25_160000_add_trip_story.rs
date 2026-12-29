//! The story is optional. The flag keeps empty walks on the original read path.
use laravel::db::Transaction;

/// Add the text and the fast path for trips without markers.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("trips", |table| {
            table.text("description").nullable();
            table.boolean("has_places").default(false);
        })
        .await
}
