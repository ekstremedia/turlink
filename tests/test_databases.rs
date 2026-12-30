//! The PostgreSQL server must have room for the locks of the tests themselves.
//!
//! The framework gives each running test a database of its own and, after a recompile, wipes it in one transaction,
//! which holds a lock on every table, index and sequence until it ends. All the threads do so in the same moment, and
//! the lock table is one for the whole server. When it is full the tests fail with "out of shared memory", which says
//! nothing of the cause. This one does, before the schema outgrows the setting.

use std::env;
use std::thread::available_parallelism;

use laravel::db;
use laravel::testing::prelude::*;

/// Every table and view of ours, dropped in one statement as the framework does it. PostGIS keeps its own. A view that
/// went with the one it reads has no name to look up any more, so the names are read first.
const WIPE: &str = "DO $$ DECLARE doomed record; BEGIN
    FOR doomed IN
        SELECT quote_ident(c.relname) AS name, CASE c.relkind WHEN 'v' THEN 'VIEW' ELSE 'TABLE' END AS kind
          FROM pg_class c
         WHERE c.relkind IN ('r', 'p', 'v') AND c.relnamespace = current_schema()::regnamespace
           AND NOT EXISTS (SELECT 1 FROM pg_depend d
                            WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
         ORDER BY c.relkind = 'v' DESC
    LOOP
        EXECUTE format('DROP %s IF EXISTS %s CASCADE', doomed.kind, doomed.name);
    END LOOP;
END $$";

#[laravel::test]
async fn the_server_has_room_for_every_test_thread_to_wipe_its_database(_app: Application) -> laravel::Result<()> {
    // The test's own transaction, so the tables are back when it ends.
    let connection = db::default_connection()?;
    connection.query(WIPE).statement().await?;
    // A lock on the fast path is kept with its connection and takes no room in the shared table.
    let (held, each, connections) = db::query!(
        "SELECT (SELECT count(*) FROM pg_locks WHERE pid = pg_backend_pid() AND NOT fastpath),
                current_setting('max_locks_per_transaction')::bigint,
                current_setting('max_connections')::bigint"
    )
    .select_one_as::<(i64, i64, i64)>()
    .await?
    .expect("one row");
    let (threads, room) = (test_threads(), each * connections);

    // Fewer would mean that the wipe above no longer drops what the framework's does.
    assert!(held > 500, "one wipe held {held} locks");
    assert!(
        held * threads <= room,
        "{threads} test threads that wipe their databases at once need {} locks ({held} each) and the PostgreSQL \
         server has room for {room} (max_locks_per_transaction = {each}, for {connections} connections). Tests can \
         fail with \"out of shared memory\". Recreate the container from the main checkout with `docker compose up -d \
         --build postgres` (its image sets the limit, docker/postgres/Dockerfile), or run fewer tests at once with \
         RUST_TEST_THREADS={} (`cargo test` and bin/rust-tests.sh read it).",
        held * threads,
        (room / held).max(1),
    );

    Ok(())
}

/// How many tests run beside each other: what the command says, else nextest or the variable, else one for each core.
fn test_threads() -> i64 {
    let mut arguments = env::args().skip_while(|argument| !argument.starts_with("--test-threads"));
    let said = arguments.next().and_then(|argument| match argument.split_once('=') {
        Some((_, number)) => Some(number.to_owned()),
        None => arguments.next(),
    });

    said.or_else(|| env::var("NEXTEST_TEST_THREADS").ok())
        .or_else(|| env::var("RUST_TEST_THREADS").ok())
        .and_then(|number| number.parse().ok())
        .unwrap_or_else(|| available_parallelism().map_or(1, |cores| cores.get() as i64))
}
