//! What a second session changes between a request's read of an account and its locked read of it
//! (`User::standing`). A test has one connection, so no second session can do it; this is what that gap looks like
//! from the server.

use laravel::db;

/// Makes `users` a view whose `column` reads as `later` from its second read on. The table itself is then
/// `accounts_behind`, which a test reads to see what was written.
pub async fn change_after_the_first_read(column: &str, later: &str) -> laravel::Result<()> {
    let columns = db::query!(
        "SELECT column_name::text FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'users' ORDER BY ordinal_position"
    )
    .select_as::<String>()
    .await?
    .into_iter()
    .map(|name| match name == column {
        true => format!("(CASE WHEN nextval('reads') > 1 THEN {later} ELSE {column} END) AS {column}"),
        false => name,
    })
    .collect::<Vec<_>>()
    .join(", ");

    let view = format!(
        "CREATE SEQUENCE reads;
         ALTER TABLE users RENAME TO accounts_behind;
         CREATE VIEW users AS SELECT {columns} FROM accounts_behind"
    );
    db::transaction(async |tx| {
        tx.query(db::AssertSqlSafe(view)).unprepared().await?;
        Ok(())
    })
    .await
}
