//! What a deleted trip leaves behind so that the account's other devices remove it too
//! (`docs/app-api.md`, "Delete a trip").

use laravel::db;
use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::{Timestamp, ToSpan};

/// A trip the account deleted: its `uuid` and the moment. `GET trips?since=` lists the ones deleted since a
/// device last asked, and `PUT trips/{uuid}` of one is a `404` (a device still recording it keeps its walk as
/// a new trip). A row counts for [`WINDOW`](Self::WINDOW) days; the reading honours that by itself, and the
/// queue worker's hourly tick removes the old ones ([`forget_old`](Self::forget_old)).
/// The table holds no name and no position, and the rows go with the account.
#[model]
pub struct DeletedTrip {
    pub id: u64,
    pub user_id: u64,
    pub uuid: Uuid,
    pub deleted_at: Timestamp,
}

impl DeletedTrip {
    /// How long a device may come back and still be told (the contract's choice, as long as a deleted
    /// account's credentials are kept).
    pub const WINDOW: i64 = 90;

    /// Writes the tombstone of `uuid` for `user_id`. In the delete's own transaction: a trip is never gone
    /// without it. Writing one twice changes nothing.
    pub async fn keep(user_id: u64, uuid: Uuid) -> laravel::Result<()> {
        let now = laravel::now().timestamp();

        db::query!(
            "INSERT INTO deleted_trips (user_id, uuid, deleted_at) VALUES ({user_id}, {uuid}, {now})
             ON CONFLICT (user_id, uuid) DO NOTHING"
        )
        .insert()
        .await?;

        Ok(())
    }

    /// Whether `user_id` deleted the trip `uuid` less than [`WINDOW`](Self::WINDOW) days ago.
    pub async fn exists_for(user_id: u64, uuid: Uuid) -> laravel::Result<bool> {
        DeletedTrip::query()
            .filter(DeletedTrip::user_id.eq(user_id))
            .filter(DeletedTrip::uuid.eq(uuid))
            .filter(DeletedTrip::deleted_at.gt(Self::oldest()))
            .exists()
            .await
    }

    /// The account's tombstones from `since` on, newest first, within the window.
    pub async fn since(user_id: u64, since: Timestamp) -> laravel::Result<Vec<DeletedTrip>> {
        DeletedTrip::query()
            .filter(DeletedTrip::user_id.eq(user_id))
            .filter(DeletedTrip::deleted_at.gt(since.max(Self::oldest())))
            .order_by(DeletedTrip::deleted_at.desc())
            .get()
            .await
    }

    /// Removes every account's rows that are older than the window (`support::retention`).
    pub async fn forget_old() -> laravel::Result<()> {
        DeletedTrip::query()
            .filter(DeletedTrip::deleted_at.le(Self::oldest()))
            .delete()
            .await?;

        Ok(())
    }

    /// The moment before which a row no longer counts.
    pub fn oldest() -> Timestamp {
        laravel::now().timestamp() - (Self::WINDOW * 24).hours()
    }
}
