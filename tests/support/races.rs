//! Two requests at the same time, each in a database transaction of its own.
//!
//! A test's own connection is one transaction that is never committed. These serve the requests from a second application,
//! on connections that commit to the same throwaway database. Whoever uses it removes what was made ([`caught`]).

use std::future::poll_fn;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::pin::pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::Poll;
use std::time::Duration;

use laravel::config::database::Source;
use laravel::db;
use laravel::testing::prelude::*;

/// The application on connections that commit, pointed at this test's own copy of the database.
pub async fn committing() -> laravel::Result<Application> {
    let database = db::query!("SELECT current_database()::text")
        .select_one_as::<String>()
        .await?
        .expect("a database has a name");
    let Source::Url(configured) = db::manager().configuration("postgres")?.source else {
        panic!("the tests' database is named by a URL");
    };
    let (base, options) = configured.split_at(configured.find('?').unwrap_or(configured.len()));
    let (server, _) = base.rsplit_once('/').expect("the URL names a database");
    let url = format!("{server}/{database}{options}");

    Ok(app::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", "testing"),
            ("APP_DEBUG", "false"),
            ("BCRYPT_ROUNDS", "4"),
            ("BROADCAST_CONNECTION", "discard"),
            ("CACHE_STORE", "memory"),
            ("FEATURE_STORE", "memory"),
            ("INERTIA_SSR", "false"),
            ("MAIL_MAILER", "log"),
            ("OTEL_SDK_DISABLED", "true"),
            ("QUEUE_CONNECTION", "sync"),
            ("SESSION_DRIVER", "memory"),
            ("WORKFLOW_STORE", "memory"),
        ])
        .with_config(move |config, _| {
            let connection = config.database.connections.get_mut("postgres").expect("configured");
            connection.source = Source::Url(url);
        })
        .create())
}

/// How many backends of this database wait for a lock.
pub async fn blocked(monitor: &db::Connection) -> i64 {
    monitor
        .query(
            "SELECT count(*) FROM pg_stat_activity
              WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0",
        )
        .scalar::<i64>()
        .await
        .expect("the activity")
        .unwrap_or(0)
}

/// Until `count` backends of this database wait for a lock, at most ten seconds. Whether they did.
pub async fn until_blocked(monitor: &db::Connection, count: i64) -> bool {
    for _ in 0..500 {
        if blocked(monitor).await >= count {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

/// Run the two at once while another connection holds what `hold` locks: the first waits for a lock, then the second
/// starts, and the lock is let go when the second waits too or is done. So the order is the one named and not the
/// scheduler's. Also whether both waited.
pub async fn in_order<A, B>(
    app: &Application,
    hold: String,
    first: impl Future<Output = A>,
    second: impl Future<Output = B>,
) -> laravel::Result<(A, B, bool)> {
    let apart = app.scope(async || db::default_connection()).await?;
    let mut holder = apart.begin().await?;
    holder.query(db::AssertSqlSafe(hold)).statement().await?;
    let done = AtomicBool::new(false);
    let second = async {
        assert!(until_blocked(&apart, 1).await, "the first never waited");
        let out = second.await;
        done.store(true, Ordering::Relaxed);
        out
    };
    let release = async {
        let mut both = false;
        for _ in 0..500 {
            both = blocked(&apart).await >= 2;
            if both || done.load(Ordering::Relaxed) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        holder.commit().await.map(|()| both)
    };
    let (first, second, both) = tokio::join!(first, second, release);

    Ok((first, second, both?))
}

/// The future's output, or the panic that stopped it, so that the committed rows are removed either way.
pub async fn caught<T>(future: impl Future<Output = T>) -> std::thread::Result<T> {
    let mut future = pin!(future);
    poll_fn(
        |context| match catch_unwind(AssertUnwindSafe(|| future.as_mut().poll(context))) {
            Ok(poll) => poll.map(Ok),
            Err(panic) => Poll::Ready(Err(panic)),
        },
    )
    .await
}
