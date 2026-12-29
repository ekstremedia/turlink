//! Optional body measurements. Existing accounts have neither until the person enters them.

use laravel::db::Transaction;

/// Keep the same ranges and precision as a profile edit.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "ALTER TABLE users
            ADD COLUMN weight_kg double precision
                CHECK (weight_kg BETWEEN 10 AND 500 AND weight_kg * 10 = round(weight_kg * 10)),
            ADD COLUMN height_cm integer CHECK (height_cm BETWEEN 50 AND 280)",
    )
    .statement()
    .await?;

    Ok(())
}
