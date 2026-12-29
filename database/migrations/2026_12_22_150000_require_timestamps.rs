//! `created_at` and `updated_at` become required. `table.timestamps()` makes them nullable, while the models
//! of these tables read them as required, so one row without a time made every read that met it answer 500.
//!
//! No code of ours writes such a row, so the fill is expected to change nothing. It is made for a live table: no
//! table is read in full under a lock that stops reads or writes. A check that is added `NOT VALID` is validated
//! beside them and then lets `SET NOT NULL` skip its scan. The locks that do stop them are for a change of the
//! catalogue alone, and are given up after two seconds of waiting, so that a long transaction cannot make every
//! later query queue behind this one. The queries that did queue run during a pause, the statement is then tried
//! again, and a migration that still cannot get its lock after all its tries fails and can be run again.

use std::time::Duration;

use laravel::db::{AssertSqlSafe, Connection, DatabaseError};

/// The tables, each with the best guess of a missing creation time that the row itself can make.
const TABLES: [(&str, &str); 6] = [
    ("users", "updated_at"),
    ("api_tokens", "LEAST(last_used_at, updated_at)"),
    ("passkeys", "LEAST(last_used_at, updated_at)"),
    ("trips", "LEAST(started_at, updated_at)"),
    ("trip_shares", "updated_at"),
    ("friendships", "LEAST(accepted_at, updated_at)"),
];

/// Times are stored in UTC, without a zone.
const NOW: &str = "(statement_timestamp() AT TIME ZONE 'UTC')";

pub async fn migrate(db: &Connection) -> laravel::Result<()> {
    for (table, known) in TABLES {
        let check = format!("{table}_times_present");
        // From here on no new row can lack a time.
        briefly(
            db,
            &[format!(
                "ALTER TABLE {table} DROP CONSTRAINT IF EXISTS {check}, ADD CONSTRAINT {check}
                     CHECK (created_at IS NOT NULL AND updated_at IS NOT NULL) NOT VALID"
            )],
        )
        .await?;
        // A filled `updated_at` is now: the row could not be read before, so no app has it.
        briefly(
            db,
            &[format!(
                "UPDATE {table} SET created_at = COALESCE(created_at, {known}, {NOW}),
                        updated_at = COALESCE(updated_at, {NOW})
                  WHERE created_at IS NULL OR updated_at IS NULL"
            )],
        )
        .await?;
        // Reads and writes go on while this reads the table.
        briefly(db, &[format!("ALTER TABLE {table} VALIDATE CONSTRAINT {check}")]).await?;
        // In this order: the check is what spares the second scan.
        briefly(
            db,
            &[
                format!("ALTER TABLE {table} ALTER created_at SET NOT NULL, ALTER updated_at SET NOT NULL"),
                format!("ALTER TABLE {table} DROP CONSTRAINT {check}"),
            ],
        )
        .await?;
    }

    Ok(())
}

/// How often a statement is tried, and the pause between two tries.
const TRIES: u32 = 5;
const PAUSE: Duration = Duration::from_secs(1);

/// One short transaction that does not wait long for a lock, tried again when it was not let in. The framework
/// repeats a deadlock and a serialization failure but not a lock timeout, so the tries are counted here.
async fn briefly(db: &Connection, statements: &[String]) -> laravel::Result<()> {
    let mut tried = 1;
    loop {
        let done = db
            .transaction(async |tx| {
                tx.query("SET LOCAL lock_timeout = '2s'").statement().await?;
                for statement in statements {
                    tx.query(AssertSqlSafe(statement.clone())).statement().await?;
                }
                Ok(())
            })
            .await;
        match done {
            Err(error) if tried < TRIES && another_may_succeed(&error) => {
                tried += 1;
                tokio::time::sleep(PAUSE).await;
            }
            done => return done,
        }
    }
}

/// A lock that was not had in time (`55P03`), or a transaction the server gave up for another's sake.
fn another_may_succeed(error: &laravel::Error) -> bool {
    error
        .downcast_ref::<DatabaseError>()
        .and_then(DatabaseError::as_server_error)
        .and_then(|server| server.code.as_deref())
        .is_some_and(|code| matches!(code, "55P03" | "40P01" | "40001"))
}
