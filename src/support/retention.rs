//! What is kept for a time and then forgotten: the queue worker's hourly tick takes the rows away (`src/app.rs`).
//!
//! Every read leaves such a row out by itself, so nothing depends on the tick being on time. It runs here and not in the
//! request that writes the next row, so that no person waits for it and so that an old row goes even when no next one comes.

use crate::models::{AdminAction, DeletedCredential, DeletedTrip, live_projection};

/// Forgets expired live displays, trip and account tombstones older than 90 days and administrator logs older than a year.
pub async fn forget_old() -> laravel::Result<()> {
    DeletedTrip::forget_old().await?;
    DeletedCredential::forget_old().await?;
    AdminAction::forget_old().await?;
    live_projection::forget_expired().await
}
