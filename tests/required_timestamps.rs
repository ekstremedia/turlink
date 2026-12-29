//! The times the models read as required (`created_at`, `updated_at`) are required in the database too: a row
//! without one made the reads that meet it answer 500. Synthetic rows only.

#[path = "../database/migrations/2026_12_22_150000_require_timestamps.rs"]
mod require_timestamps;
mod support;

use std::time::{Duration, Instant};

use laravel::db;
use laravel::testing::prelude::*;
use support::people::*;

/// The tables whose rows a model or a row struct reads with a time that is not an `Option`.
const TABLES: [&str; 6] = ["users", "api_tokens", "passkeys", "trips", "trip_shares", "friendships"];

/// The state before the migration: nullable columns, and in every table a row that lacks its times.
#[laravel::test]
async fn the_migration_fills_the_missing_times_and_requires_them(app: Application) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);
    let (m, o) = (mari.id() as i64, ola.id() as i64);
    let connection = db::default_connection()?;
    for statement in [
        format!(
            "INSERT INTO api_tokens (user_id, token_hash, created_at, updated_at) VALUES ({m}, 'synthetic', now(), now())"
        ),
        format!(
            "INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, created_at, updated_at)
             VALUES ({m}, gen_random_uuid(), '\\x01', '{{}}', 'synthetic', now(), now())"
        ),
        format!(
            "INSERT INTO trips (uuid, user_id, started_at, created_at, updated_at)
             VALUES (gen_random_uuid(), {m}, '2026-01-02 10:00', now(), now())"
        ),
        "INSERT INTO trip_shares (id, trip_id, owner_id, kind, code, hide_ends_m, created_at, updated_at)
         SELECT gen_random_uuid(), id, user_id, 'link', 'synthetic', 200, now(), now() FROM trips"
            .to_owned(),
        format!(
            "INSERT INTO friendships (requester_id, addressee_id, state, accepted_at, created_at, updated_at)
             VALUES ({m}, {o}, 'accepted', '2026-01-03 12:00', now(), now())"
        ),
        // What deferred triggers have waiting keeps a table from being altered in this test's one transaction.
        "SET CONSTRAINTS ALL IMMEDIATE".to_owned(),
    ] {
        connection.query(db::AssertSqlSafe(statement)).statement().await?;
    }
    for table in TABLES {
        let without = format!("ALTER TABLE {table} ALTER created_at DROP NOT NULL, ALTER updated_at DROP NOT NULL");
        connection.query(db::AssertSqlSafe(without)).statement().await?;
        let emptied = format!("UPDATE {table} SET created_at = NULL, updated_at = NULL");
        connection.query(db::AssertSqlSafe(emptied)).statement().await?;
    }

    require_timestamps::migrate(&connection).await?;

    no_time_accepts_null().await?;
    for table in TABLES {
        let filled = format!("SELECT count(*) FROM {table} WHERE created_at <= updated_at");
        let rows = connection.query(db::AssertSqlSafe(filled)).scalar::<i64>().await?;
        assert!(rows >= Some(1), "{table}: {rows:?}");
    }
    let accepted = db::query!("SELECT created_at = '2026-01-03 12:00' FROM friendships")
        .scalar::<bool>()
        .await?;
    assert_eq!(accepted, Some(true), "a friendship is as old as what is known of it");
    let walked = db::query!("SELECT created_at = '2026-01-02 10:00' FROM trips")
        .scalar::<bool>()
        .await?;
    assert_eq!(walked, Some(true));
    site.get(&mari, "/friends").await.assert_ok();

    Ok(())
}

#[laravel::test]
async fn a_friendship_row_without_its_time_is_refused_instead_of_breaking_the_friends_reads(
    app: Application,
) -> laravel::Result<()> {
    let site = Site::on(&app, Mount::Api);
    let (mari, ola) = (site.person("mari").await?, site.person("ola").await?);
    let (m, o) = (mari.id() as i64, ola.id() as i64);

    let written = db::transaction(async |_| {
        db::query!("INSERT INTO friendships (requester_id, addressee_id) VALUES ({m}, {o})")
            .statement()
            .await
    })
    .await;

    assert!(written.is_err(), "a friendship without its times was stored");
    site.get(&mari, "/friends").await.assert_ok();

    Ok(())
}

/// The migration runs on the live database, where a long transaction may hold a table as it comes to it. The test's
/// transaction is that other connection; the migration runs outside it, as `migrate` does. What it changes is left in
/// the test's copy of the database, whose schema it already is.
#[laravel::test]
async fn the_migration_tries_again_while_a_table_is_held(_app: Application) -> laravel::Result<()> {
    let held = db::default_connection()?;
    let apart = held.clone().outside_transaction();
    let mut holder = held.begin().await?;
    holder
        .query("LOCK TABLE users IN ACCESS SHARE MODE")
        .statement()
        .await?;
    // Longer than one wait for a lock, shorter than all the tries.
    let release = async {
        tokio::time::sleep(Duration::from_secs(3)).await;
        holder.rollback().await
    };

    let (migrated, released) = tokio::join!(require_timestamps::migrate(&apart), release);

    released?;
    migrated?;
    no_time_accepts_null().await
}

#[laravel::test]
async fn the_migration_gives_up_on_a_table_that_stays_held(_app: Application) -> laravel::Result<()> {
    let held = db::default_connection()?;
    let apart = held.clone().outside_transaction();
    let mut holder = held.begin().await?;
    holder
        .query("LOCK TABLE users IN ACCESS SHARE MODE")
        .statement()
        .await?;
    let began = Instant::now();

    let migrated = tokio::time::timeout(Duration::from_secs(60), require_timestamps::migrate(&apart)).await;

    holder.rollback().await?;
    let why = migrated
        .expect("the tries are bounded")
        .expect_err("the table was held all along");
    assert!(why.to_string().contains("lock timeout"), "{why}");
    assert!(began.elapsed() >= Duration::from_secs(10), "{:?}", began.elapsed());

    Ok(())
}

/// Every table of our own with these columns, so that one added with `table.timestamps()`, which makes them
/// nullable, is noticed. The framework's own tables are left as the framework makes them.
#[laravel::test]
async fn no_time_of_our_own_tables_accepts_null(_app: Application) -> laravel::Result<()> {
    no_time_accepts_null().await
}

async fn no_time_accepts_null() -> laravel::Result<()> {
    // PostgreSQL reports a view's columns as nullable even when their source columns are required.
    let nullable = db::query!(
        "SELECT table_name || '.' || column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND column_name IN ('created_at', 'updated_at')
            AND is_nullable = 'YES' AND table_name NOT IN ('features', 'job_batches')
            AND table_name IN (SELECT tablename FROM pg_tables WHERE schemaname = current_schema())
          ORDER BY 1"
    )
    .select_as::<String>()
    .await?;

    assert_eq!(nullable, Vec::<String>::new());

    Ok(())
}
