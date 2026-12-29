//! An app's sign-in that ends takes the live share it keeps alive with it, at once: a logout, "Log out" on the list of
//! sign-ins, a new password, a ban, the deletion of the account and the pruning of unused tokens. A trigger on the
//! tokens, because each of those deletes them in its own way (`models::live_walk`, `docs/app-api.md`).
//!
//! A browser's share has no token: it lapses with its lease.
//!
//! It runs on the live database, where `pg_dump` and other long transactions hold tables. A lock is therefore given
//! up after two seconds of waiting, so that point uploads and live reads do not queue behind the migration, and the
//! step is tried again. Each step can be run again, and each table is held for its own step alone.

use std::time::Duration;

use laravel::db::{AssertSqlSafe, Connection, DatabaseError};

/// Remembers which app sign-in keeps a publication alive.
const COLUMN: [&str; 2] = [
    // No foreign key: the trigger below is what follows a token's deletion, and it must see the row first.
    "ALTER TABLE live_sources ADD COLUMN IF NOT EXISTS api_token_id bigint",
    "CREATE INDEX IF NOT EXISTS live_sign_in ON live_sources(api_token_id) WHERE api_token_id IS NOT NULL",
];

/// Retires that publication when the token goes.
const TRIGGER: [&str; 4] = [
    // One place says what an ended publication keeps: nothing to show, and an epoch no earlier proof names.
    "CREATE OR REPLACE FUNCTION retire_live_source(walk bigint) RETURNS void LANGUAGE sql AS $$
         UPDATE live_sources SET epoch=epoch+1,pulse=0,verified_next_seq=NULL,grant_until=NULL,
                source_until=NULL,expiry_pending=false,eligible=NULL,eligible_tail=NULL,position=NULL,
                dirty_at=NULL,suspended_at=NULL,api_token_id=NULL WHERE trip_id=walk;
         DELETE FROM live_chunks WHERE trip_id=walk;
     $$",
    // Everything the retiring of these sign-ins' walks takes, in the lock order (`models::friendship`), before the
    // first row is changed: every walk, then every friendship one of them is granted to (removing a friendship takes
    // its grants in an order of its own), then every source. The tokens are locked before this.
    "CREATE OR REPLACE FUNCTION lock_signed_out_walks(tokens bigint[]) RETURNS bigint[] LANGUAGE plpgsql AS $$
     DECLARE walks bigint[];
     BEGIN
         SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO walks FROM (
             SELECT t.id FROM trips t JOIN live_sources s ON s.trip_id=t.id
              WHERE s.api_token_id=ANY(tokens) ORDER BY t.id FOR UPDATE OF t
         ) held;
         PERFORM 1 FROM friendships
          WHERE id IN (SELECT friendship_id FROM live_grants WHERE trip_id=ANY(walks)) ORDER BY id FOR SHARE;
         PERFORM 1 FROM live_sources WHERE trip_id=ANY(walks) ORDER BY trip_id FOR UPDATE;
         RETURN walks;
     END $$",
    // The token's row is locked before this runs: the order a confirmation or a renewal takes it in too, so that
    // neither can slip past the other.
    "CREATE OR REPLACE FUNCTION retire_signed_out_walks() RETURNS trigger LANGUAGE plpgsql AS $$
     DECLARE walk bigint;
     BEGIN
         FOREACH walk IN ARRAY lock_signed_out_walks(ARRAY[OLD.id]) LOOP
             IF EXISTS(SELECT 1 FROM live_sources WHERE trip_id=walk AND api_token_id=OLD.id) THEN
                 IF EXISTS(SELECT 1 FROM live_grants WHERE trip_id=walk) THEN
                     PERFORM wake_live(walk,statement_timestamp());
                     DELETE FROM live_grants WHERE trip_id=walk;
                 END IF;
                 PERFORM retire_live_source(walk);
             END IF;
         END LOOP;
         RETURN OLD;
     END $$",
    "CREATE OR REPLACE TRIGGER retire_signed_out_walk BEFORE DELETE ON api_tokens
     FOR EACH ROW EXECUTE FUNCTION retire_signed_out_walks()",
];

pub async fn migrate(db: &Connection) -> laravel::Result<()> {
    briefly(db, &COLUMN).await?;
    briefly(db, &TRIGGER).await
}

/// How often a step is tried, and the pause between two tries.
const TRIES: u32 = 5;
const PAUSE: Duration = Duration::from_secs(1);

/// One short transaction that does not wait long for a lock, tried again when it was not let in. The framework
/// repeats a deadlock and a serialization failure but not a lock timeout, so the tries are counted here.
async fn briefly(db: &Connection, statements: &[&'static str]) -> laravel::Result<()> {
    let mut tried = 1;
    loop {
        let done = db
            .transaction(async |tx| {
                tx.query("SET LOCAL lock_timeout = '2s'").statement().await?;
                for statement in statements {
                    tx.query(AssertSqlSafe(*statement)).statement().await?;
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
