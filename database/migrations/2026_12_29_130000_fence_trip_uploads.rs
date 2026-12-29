//! A recorder only advances this counter when it must renumber points after an uncertain upload.

use laravel::db::Transaction;

/// Old recorders and trips start at zero. A checkpoint must survive a server restart.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE trips ADD COLUMN upload_epoch integer NOT NULL DEFAULT 0 CHECK (upload_epoch >= 0)")
        .statement()
        .await?;
    Ok(())
}
