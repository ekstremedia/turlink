//! Simulated Mark's panel in `/admin`, DEV only: how the synthetic friend's setup, walk, friendships and browser
//! are doing, and what the other `mark_*` handlers share. Mark's tools do the work (`support::mark`); this page
//! shows what is his and nothing of anyone else's trips.
//!
//! The page asks for `mark` again every few seconds. That reads the driver's last report, or the private state
//! when no driver runs here, and the database. It never signs in as Mark: sign-in is limited.

use laravel::db;
use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::task;
use serde::Serialize;
use tokio::sync::oneshot;

use crate::models::{Action, AdminAction, Friendship, Trip, User};
use crate::support::Locale;
use crate::support::mark::{Claimed, Done, Failure, Lock, MarkDriver, Status, Tool, Walk, Word};
use crate::support::mark_browser;

/// Mark's handle (`markUsername` in `bin/agent/session.mjs`).
pub(crate) const MARK: &str = "mark_skog";

/// How many of Mark's friendships the page lists.
const FRIENDS_SHOWN: usize = 50;

/// Everything the page shows of Mark.
#[derive(Default, Serialize)]
struct Overview {
    /// His account and walks are prepared for this app.
    setup: bool,
    mover: Mover,
    walk: Option<Walk>,
    /// What the server holds of the walk's trip.
    stored: Option<Stored>,
    /// Who the walk is offered to live.
    audience: Vec<Viewer>,
    /// The routes a new walk can start on. Empty while the panel's driver runs.
    routes: Vec<Word>,
    lock: Option<Stuck>,
    failure: Option<Failure>,
    /// His friends and the requests that wait, newest first.
    friends: Vec<Friend>,
    /// A browser is signed in as him from the panel.
    browser: bool,
    /// A live offer is made and not in the log yet.
    #[serde(skip)]
    unlogged: bool,
}

#[derive(Serialize)]
struct Friend {
    id: i64,
    username: String,
    /// `incoming`, `outgoing` or `accepted`.
    state: &'static str,
}

/// Who moves Mark.
#[derive(Default, Serialize)]
#[serde(rename_all = "lowercase")]
enum Mover {
    Panel,
    /// Another driver holds the walk's lock.
    Terminal,
    #[default]
    Nobody,
}

/// A lock no running command is known to hold.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Stuck {
    /// Its process is gone: the panel may clear it.
    Stale,
    /// Nothing here can tell.
    Unproven,
}

#[derive(Serialize)]
struct Stored {
    fixes: i32,
    distance_m: f64,
}

#[derive(Serialize, db::FromRow)]
struct Viewer {
    username: String,
    /// Sees the walk now. Otherwise the offer still waits, or access has lapsed.
    now: bool,
}

/// The panel in `locale`.
pub async fn show(locale: Locale, driver: Inject<MarkDriver>) -> laravel::Result<Page> {
    super::title(locale, "admin.mark.title");
    let mark = overview(&driver).await?;

    Ok(inertia::render(
        "admin/Mark",
        props! {
            messages => locale.messages(&["admin.mark.", "admin.nav.", "admin.notice.mark_", "nav.", "common."]),
            languages => Locale::switcher("/admin/mark"),
            mark,
        },
    ))
}

/// What a press came to: the key of a notice to show, if any, or why nothing was done.
pub(super) type Pressed = laravel::Result<Result<Option<&'static str>, Failure>>;

/// A press with a notice to show, a `text_key`.
pub(super) fn done(notice: &'static str) -> Pressed {
    Ok(Ok(Some(notice)))
}

/// Runs what was pressed to its end though the request be dropped (a closed tab, a reload), so that what is done
/// to Mark is also cleaned up after and written in the log, with the driver's turn held until then. The server's
/// shutdown waits for it.
pub(super) async fn kept<T: Send + 'static>(
    action: impl Future<Output = laravel::Result<T>> + Send + 'static,
) -> laravel::Result<T> {
    let (done, outcome) = oneshot::channel();
    task::background(async move {
        // Nobody listens after a dropped request: an error is then this task's to report.
        if let Err(unheard) = done.send(action.await) {
            let _ = unheard?;
        }
        Ok(())
    })?;

    outcome
        .await
        .map_err(|_| laravel::Error::msg("Mark's press was cut off"))?
}

/// Does what was pressed ([`kept`]) and goes back to Mark's page in `locale`.
pub(super) async fn press(
    locale: Locale,
    action: impl Future<Output = Pressed> + Send + 'static,
) -> laravel::Result<Redirect> {
    match kept(action).await? {
        Ok(Some(notice)) => inertia::flash("notice", notice)?,
        Ok(None) => {}
        Err(failure) => inertia::flash("mark_failure", failure)?,
    }

    Ok(Redirect::to(locale.path("/admin/mark")))
}

/// Writes what was done to Mark in the log.
pub(super) async fn record(admin: &User, action: Action) -> laravel::Result<()> {
    db::transaction(async |_| {
        let mark = account().await?.map(|mark| mark.id);
        AdminAction::record(admin.id, action, mark, &[]).await
    })
    .await
}

/// Writes what the tools say was done and is not in the log yet, each line under the administrator who pressed for
/// it. A live offer, a stop and an end are logged from this alone: the tool keeps one until it is claimed, so that
/// one whose reply was lost, or whose tool was killed, is logged once, later. A claim that fails leaves them for
/// the next. Call it inside [`kept`]: what is claimed is not handed out again.
pub(super) async fn log_owed() -> laravel::Result<()> {
    let Ok(claimed) = Tool::Claim.run::<Claimed>().await else {
        return Ok(());
    };
    if claimed.owed.is_empty() {
        return Ok(());
    }

    db::transaction(async |_| {
        let mark = account().await?.map(|mark| mark.id);
        for line in &claimed.owed {
            let action = match line.action {
                Done::RequestLive => Action::MarkRequestLive,
                Done::StopSharing => Action::MarkStopSharing,
                Done::Finish => Action::MarkEnd,
            };
            AdminAction::record(line.by, action, mark, &[]).await?;
        }
        Ok(())
    })
    .await
}

/// The id of the trip Mark is on, from the running driver or else from the private state.
pub(super) async fn trip(driver: &MarkDriver) -> Result<Option<Uuid>, Failure> {
    let walk = match driver.running() {
        Some(heard) => heard.walk,
        None => Tool::Status.run::<Status>().await?.walk,
    };

    Ok(walk.and_then(|walk| walk.trip_id))
}

/// The account with Mark's handle. What may act as him is verified by his tools, never by this name.
pub(super) async fn account() -> laravel::Result<Option<User>> {
    User::query().filter(User::username.eq(MARK)).first().await
}

async fn friends(mark_id: u64) -> laravel::Result<Vec<Friend>> {
    Ok(Friendship::of(mark_id)
        .await?
        .iter()
        .take(FRIENDS_SHOWN)
        .map(|friendship| {
            let shown = friendship.json(mark_id);
            let state = if shown.state == "accepted" {
                "accepted"
            } else {
                shown.direction
            };

            Friend {
                id: shown.id,
                username: shown.user.username,
                state,
            }
        })
        .collect())
}

async fn overview(driver: &MarkDriver) -> laravel::Result<Overview> {
    let mut overview = match driver.running() {
        Some(heard) => Overview {
            setup: true,
            mover: Mover::Panel,
            unlogged: heard.walk.as_ref().is_some_and(|walk| walk.unlogged),
            walk: heard.walk,
            failure: heard.failure,
            ..Overview::default()
        },
        None => idle(driver).await,
    };
    if overview.unlogged {
        kept(log_owed()).await?;
    }
    let Some(mark) = account().await? else {
        return Ok(overview);
    };
    if overview.setup {
        overview.friends = friends(mark.id).await?;
        overview.browser = mark_browser::supported() && mark_browser::is_open(mark.id).await?;
    }
    let Some(uuid) = overview.walk.as_ref().and_then(|walk| walk.trip_id) else {
        return Ok(overview);
    };
    let Some(trip) = Trip::with_uuid(uuid).await? else {
        return Ok(overview);
    };
    if trip.user_id != mark.id {
        return Ok(overview);
    }
    overview.stored = Some(Stored {
        fixes: trip.point_count,
        distance_m: trip.distance_m,
    });
    let id = trip.id as i64;
    overview.audience = db::query!(
        "SELECT u.username, EXISTS(SELECT 1 FROM live_access(statement_timestamp()) a
                                    WHERE a.trip_id = g.trip_id AND a.viewer_id = g.viewer_id) AS now
           FROM live_grants g JOIN users u ON u.id = g.viewer_id
          WHERE g.trip_id = {id} ORDER BY u.username LIMIT 10"
    )
    .select_as::<Viewer>()
    .await?;

    Ok(overview)
}

/// What the private state says when the panel's driver does not run.
async fn idle(driver: &MarkDriver) -> Overview {
    let status = match Tool::Status.run::<Status>().await {
        Ok(status) => status,
        Err(failure) => {
            return Overview {
                failure: Some(failure),
                ..Overview::default()
            };
        }
    };
    let locks = [status.locks.driver, status.locks.state];
    let lock = if locks.contains(&Lock::Stale) {
        Some(Stuck::Stale)
    } else {
        locks.contains(&Lock::Unproven).then_some(Stuck::Unproven)
    };
    // A lock that cannot be judged here may well be a terminal's, on the machine that runs this container.
    let mover = match status.locks.driver {
        Lock::Running | Lock::Unproven => Mover::Terminal,
        Lock::Free | Lock::Stale => Mover::Nobody,
    };

    // Why the panel's own driver stopped is old news beside another that moves him, or may.
    let failure = match mover {
        Mover::Nobody => driver.failure(),
        Mover::Terminal | Mover::Panel => None,
    };

    Overview {
        setup: status.setup,
        mover,
        walk: status.walk,
        routes: status.routes,
        lock,
        failure,
        unlogged: status.unlogged,
        ..Overview::default()
    }
}
