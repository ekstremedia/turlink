//! Only a new registration against published documents records agreement. Never infer it for older accounts.

use laravel::db::Transaction;

/// Keep the three facts together and let deletion of the account erase them.
pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.query(
        "ALTER TABLE users ADD COLUMN terms_version text,
             ADD COLUMN terms_locale text, ADD COLUMN terms_accepted_at timestamptz,
             ADD CONSTRAINT registration_terms_complete
                 CHECK (num_nonnulls(terms_version, terms_locale, terms_accepted_at) IN (0,3))",
    )
    .statement()
    .await?;
    Ok(())
}
