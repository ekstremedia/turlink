//! Mark's tools (`bin/agent`) as the administrators' panel runs them, in DEV only (`support::dev_site`). The
//! server does none of their work: it runs a fixed list of commands as child processes, without a shell, with a
//! time limit and a bare environment, and reads known fields of what they print. Nothing else of their output
//! reaches a page or a log.
//!
//! [`Tool`] is the commands that end by themselves. [`MarkDriver`] owns the one that does not: the foreground
//! driver that moves Mark while nobody is looking.

use std::ffi::OsString;
use std::sync::{Mutex, PoisonError};

use laravel::prelude::*;
use laravel::process::{Chunks, OutputKind, Process, ProcessResult, ProcessTimedOut, RunningProcess};
use laravel::str::Uuid;
use laravel::stream::StreamExt;
use laravel::task;
use laravel::time::ExactDuration;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::sync::{MutexGuard, oneshot, watch};

/// The tools read their settings from the checkout's `.env` themselves, so they get what a program needs to run
/// and to find Docker, and none of the server's own environment, which holds its secrets. The last two are the
/// Docker stack's: compose gives the app its address and listening port there, in place of `.env`'s, and the tools
/// follow them inside a container only (`bin/agent/session.mjs`).
const PASSED: [&str; 8] = [
    "PATH",
    "HOME",
    "TMPDIR",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "APP_URL",
    "SERVER_PORT",
];

/// The longest diagnostic of a tool that is passed on. Theirs are one sentence or two.
const DETAIL: usize = 300;

/// One command of `bin/agent/mark-panel.mjs`. The panel runs no other.
#[derive(Debug, Clone)]
pub enum Tool {
    Status,
    Setup,
    /// Ends the walk, pressed by this administrator.
    Finish(u64),
    /// Stops the live sharing of the walk on this trip, pressed by this administrator.
    StopSharing(Uuid, u64),
    /// Answers what was pressed and happened and is not in the log yet, and by whom, and strikes it off.
    Claim,
    Unlock,
    /// Signs in as Mark and answers which account that is, checked as every tool checks it.
    Account,
    /// One step of a friendship between Mark and another account.
    Friend(FriendStep, Peer),
    /// A friend request that offers the walk on this trip live to the same account, pressed by this administrator.
    RequestLive(Uuid, Peer, u64),
}

/// What Mark can do with a friendship from the panel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FriendStep {
    Request,
    Accept,
    Decline,
    Cancel,
}

/// The username of the account at the other end: 3 to 24 of `a-z`, `0-9` and `_`, so it can be neither an option
/// nor a path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peer(String);

impl std::str::FromStr for Peer {
    type Err = &'static str;

    fn from_str(name: &str) -> Result<Self, Self::Err> {
        let plain = (3..=24).contains(&name.len())
            && name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_');

        plain.then(|| Self(name.to_owned())).ok_or("not a username")
    }
}

/// The answer of `account`: the account the tools signed in to and verified as Mark's.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Verified {
    pub account_id: u64,
}

/// The answer of a friend command: what the tool confirmed.
#[derive(Deserialize)]
pub struct Befriended {
    pub outcome: Outcome,
}

/// What `bin/agent/mark-peer.mjs` and `mark-live.mjs` report they did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Requested,
    /// The request was there already, or they are friends.
    Unchanged,
    Accepted,
    Declined,
    Cancelled,
    /// A live offer was taken back instead of being confirmed.
    Withdrawn,
}

/// What `status` reads from Mark's private state, without signing in.
#[derive(Deserialize)]
pub struct Status {
    pub setup: bool,
    pub walk: Option<Walk>,
    /// The routes a walk can start on.
    pub routes: Vec<Word>,
    pub locks: Locks,
    /// Something was done that the log does not have yet ([`Tool::Claim`]).
    #[serde(default)]
    pub unlogged: bool,
}

/// The answer of `finish`: the walk afterwards, and whether this run is what ended it.
#[derive(Deserialize)]
pub struct Ended {
    pub walk: Walk,
    pub ended: bool,
}

/// The answer of `stop-sharing`: whether anyone could see the walk or was asked to.
#[derive(Deserialize)]
pub struct Sharing {
    pub stopped: bool,
}

/// The answer of `setup`: done, unless a driver holds Mark's walk, which it then leaves alone.
#[derive(Deserialize)]
pub struct SetUp {
    #[serde(default)]
    pub moving: bool,
}

/// The answer of `claim`: what the log is still owed.
#[derive(Deserialize)]
pub struct Claimed {
    pub owed: Vec<Owed>,
}

/// One thing that was pressed and is known to have happened, and the administrator who pressed it.
#[derive(Deserialize)]
pub struct Owed {
    pub action: Done,
    pub by: u64,
}

/// What the tools keep for the log until it is claimed, by the panel's command for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Done {
    RequestLive,
    StopSharing,
    Finish,
}

/// The answer of `unlock`: how many stale locks it removed.
#[derive(Deserialize)]
pub struct Unlocked {
    pub cleared: u32,
}

/// The two lock files of Mark's state: the one a command holds, and the one the driver holds.
#[derive(Deserialize)]
pub struct Locks {
    pub driver: Lock,
    pub state: Lock,
}

/// Who holds a lock (`bin/agent/mark-lock.mjs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Lock {
    Free,
    /// Its process is alive on this host.
    Running,
    /// Its process is proven gone, so the lock may be cleared.
    Stale,
    /// Written on another host, or not fully written: nothing here can tell.
    Unproven,
}

/// A walk as the tools describe it: state and progress, never a position.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all(deserialize = "camelCase"))]
pub struct Walk {
    pub status: WalkState,
    pub route: Option<Word>,
    /// Names Mark's own trip: the server reads it, and the page unticks a choice to share when it changes.
    pub trip_id: Option<Uuid>,
    pub progress_percent: Option<f64>,
    /// As [`Status::unlogged`], said by the driver, which the panel asks nothing while it runs. No page gets it.
    #[serde(default, skip_serializing)]
    pub unlogged: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WalkState {
    Idle,
    Walking,
    Paused,
    Finishing,
    Finished,
    Conflict,
}

/// A route's key: lower-case letters and nothing else, so it can be neither an option nor a path.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "String")]
pub struct Word(String);

impl TryFrom<String> for Word {
    type Error = &'static str;

    fn try_from(word: String) -> Result<Self, Self::Error> {
        let plain = (1..=32).contains(&word.len()) && word.bytes().all(|byte| byte.is_ascii_lowercase());

        plain.then_some(Self(word)).ok_or("not a route's key")
    }
}

/// Why a command did not do what was asked.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Failure {
    pub reason: Reason,
    /// The tool's own diagnostic, for [`Reason::Refused`]. They are fixed sentences without data.
    pub detail: Option<String>,
    /// What the tool says to do now, when it cannot tell whether its write was made.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// The tool said no, and why.
    Refused,
    TimedOut,
    Crashed,
    /// It answered something that is not one of the known fields.
    BadOutput,
    /// It could not be started: no `node`, or no checkout.
    Unavailable,
}

impl From<Reason> for Failure {
    fn from(reason: Reason) -> Self {
        Self {
            reason,
            detail: None,
            next: None,
        }
    }
}

/// A line with which a tool says why it failed.
#[derive(Deserialize)]
struct Refusal {
    error: String,
    next: Option<String>,
}

impl Refusal {
    fn failure(self) -> Failure {
        let unfit = |text: &str| text.len() > DETAIL || text.chars().any(char::is_control);
        if unfit(&self.error) || self.next.as_deref().is_some_and(unfit) {
            return Reason::BadOutput.into();
        }

        Failure {
            reason: Reason::Refused,
            detail: Some(self.error),
            next: self.next,
        }
    }
}

impl Tool {
    /// Runs the command to its end. It goes on if the request is dropped: a tool killed halfway would leave
    /// Mark's state locked. One that was killed or crashed all the same may have left that lock, on which the
    /// panel's driver would wait and give up, so a lock whose process is gone is cleared at once. That clearing
    /// is the caller's future: a command that takes the lock is run inside a kept task (`handlers::admin::mark`).
    pub async fn run<T: DeserializeOwned + Send + 'static>(self) -> Result<T, Failure> {
        let locks = !matches!(self, Self::Status | Self::Unlock);
        let outcome = self.execute().await;
        if locks
            && outcome
                .as_ref()
                .is_err_and(|failure| matches!(failure.reason, Reason::TimedOut | Reason::Crashed))
        {
            let _ = Self::Unlock.execute::<Unlocked>().await;
        }

        outcome
    }

    async fn execute<T: DeserializeOwned + Send + 'static>(self) -> Result<T, Failure> {
        let mut arguments = vec![self.name().to_owned(), format!("--origin={}", origin())];
        match &self {
            Self::Finish(by) => arguments.push(format!("--by={by}")),
            Self::StopSharing(trip, by) => {
                arguments.extend([format!("--trip-id={trip}"), format!("--by={by}")]);
            }
            Self::Friend(_, peer) => arguments.push(format!("--peer={}", peer.0)),
            Self::RequestLive(trip, peer, by) => {
                arguments.extend([
                    format!("--peer={}", peer.0),
                    format!("--trip-id={trip}"),
                    format!("--by={by}"),
                ]);
            }
            Self::Status | Self::Setup | Self::Claim | Self::Unlock | Self::Account => {}
        }
        let process = node("bin/agent/mark-panel.mjs", arguments).timeout(self.time_limit());
        let outcome = match task::spawn(process.run()).await {
            Ok(Ok(result)) => read(&result),
            Ok(Err(error)) if error.downcast_ref::<ProcessTimedOut>().is_some() => Err(Reason::TimedOut.into()),
            Ok(Err(_)) => Err(Reason::Unavailable.into()),
            Err(_) => Err(Reason::Crashed.into()),
        };
        if let Err(failure) = &outcome {
            tracing::warn!(command = self.name(), reason = ?failure.reason, "Mark's tool failed");
        }

        outcome
    }

    fn name(&self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::Setup => "setup",
            Self::Finish(_) => "finish",
            Self::StopSharing(..) => "stop-sharing",
            Self::Claim => "claim",
            Self::Unlock => "unlock",
            Self::Account => "account",
            Self::Friend(FriendStep::Request, _) => "request",
            Self::Friend(FriendStep::Accept, _) => "accept",
            Self::Friend(FriendStep::Decline, _) => "decline",
            Self::Friend(FriendStep::Cancel, _) => "cancel",
            Self::RequestLive(..) => "request-live",
        }
    }

    /// Setting Mark up uploads three walks; the rest are a few requests. All but setup, which is refused while
    /// anyone moves Mark, end well before a driver gives up on the state lock (`driverPatience`).
    fn time_limit(&self) -> ExactDuration {
        match self {
            Self::Status | Self::Claim | Self::Unlock => 20.seconds(),
            Self::Finish(_) | Self::StopSharing(..) | Self::Account | Self::Friend(..) | Self::RequestLive(..) => {
                60.seconds()
            }
            Self::Setup => 180.seconds(),
        }
        .into()
    }
}

/// The last line a command printed: the answer it was asked for, or why there is none.
fn read<T: DeserializeOwned>(result: &ProcessResult) -> Result<T, Failure> {
    let output = result.output();
    let line = output.lines().rev().find(|line| !line.trim().is_empty());
    let line = line.unwrap_or_default();
    if result.successful() {
        return serde_json::from_str(line).map_err(|_| Reason::BadOutput.into());
    }

    Err(serde_json::from_str::<Refusal>(line).map_or_else(|_| Reason::Crashed.into(), Refusal::failure))
}

/// This app's address, which the tools check against the one they read in `.env`.
fn origin() -> String {
    let url = &laravel::config().app.url;

    url.strip_suffix('/').unwrap_or(url).to_owned()
}

/// A script of this checkout under `node`: arguments as they are, no shell, a bare environment.
fn node(script: &str, arguments: Vec<String>) -> Process {
    let environment: Vec<(OsString, OsString)> = PASSED
        .iter()
        .filter_map(|name| std::env::var_os(name).map(|value| (OsString::from(name), value)))
        .collect();

    Process::new(["node".to_owned(), script.to_owned()].into_iter().chain(arguments))
        .without_inheriting_env()
        .envs(environment)
}

/// Where a new walk starts.
#[derive(Debug, Clone, Copy)]
pub enum StartPoint {
    /// This far along the route, 0 to 99 percent.
    Percent(f64),
    /// Where Mark would be after walking this long.
    Minutes(f64),
}

/// What the driver has said so far.
#[derive(Debug, Clone, Default)]
pub struct Heard {
    /// Its latest report of the walk.
    pub walk: Option<Walk>,
    /// Why it stopped, when it was not asked to.
    pub failure: Option<Failure>,
    /// The process has ended.
    pub over: bool,
}

impl Heard {
    fn walking(&self) -> bool {
        self.walk.as_ref().is_some_and(|walk| walk.status == WalkState::Walking)
    }
}

/// The one foreground driver this server runs (`node bin/agent/mark-walk-cli.mjs run`), a service of the
/// application. Stopping it sends `SIGTERM`, on which it pauses the walk; the server's shutdown stops it
/// (`halt_on_shutdown`), and it stops by itself if the server dies without doing so. An ended driver stays
/// until the next one starts or an action succeeds, so that the page can say why it ended.
pub struct MarkDriver {
    turn: tokio::sync::Mutex<()>,
    drive: Mutex<Option<Drive>>,
    /// How long a started driver has to report a walk before it is taken for stuck.
    first_word: ExactDuration,
    /// How long a stopped driver has to pause the walk before it is killed.
    stop_grace: ExactDuration,
}

impl Default for MarkDriver {
    fn default() -> Self {
        Self::with_limits(FIRST_WORD.seconds().into(), STOP_GRACE.seconds().into())
    }
}

struct Drive {
    /// Taken by the first to stop the driver.
    stop: Option<oneshot::Sender<()>>,
    heard: watch::Receiver<Heard>,
}

/// The first report follows a wait for Mark's state, which another command may hold for as long as it may run
/// (`driverPatience.start`), then a sign-in and, on a new walk, the upload of everything before the starting
/// point. Those are about ten requests, of 15 seconds at most each (`bin/agent/session.mjs`): a minute of each
/// is allowed. `tests/mark_panel.test.mjs` pins the order.
const FIRST_WORD: i64 = 120;
/// Below the server's `SERVER_SHUTDOWN_TIMEOUT` (20 s), which also covers the requests still being answered when a
/// restart stops the driver, and above what a stopped driver that has taken its walk needs to pause it: its
/// requests, its waits and its questions to Docker and `lsof` are cut off in time (`driverPatience` in
/// `bin/agent/dev-friend.mjs`). One still signing in has nothing to pause and ends at once.
/// `tests/mark_panel.test.mjs` pins the order.
const STOP_GRACE: i64 = 15;

impl MarkDriver {
    /// A driver with other time limits than the server's own: tests need short ones.
    pub fn with_limits(first_word: ExactDuration, stop_grace: ExactDuration) -> Self {
        Self {
            turn: tokio::sync::Mutex::default(),
            drive: Mutex::default(),
            first_word,
            stop_grace,
        }
    }

    /// Held by an action that changes the walk, so that two presses never make two drivers.
    pub async fn turn(&self) -> MutexGuard<'_, ()> {
        self.turn.lock().await
    }

    /// What the driver last said, while it runs.
    pub fn running(&self) -> Option<Heard> {
        self.heard().filter(|heard| !heard.over)
    }

    /// Why the last driver stopped, when it ended badly.
    pub fn failure(&self) -> Option<Failure> {
        self.heard().filter(|heard| heard.over).and_then(|heard| heard.failure)
    }

    /// Lets go of an ended driver and its failure: an action has succeeded since.
    pub fn forget_failure(&self) {
        let mut drive = self.drive.lock().unwrap_or_else(PoisonError::into_inner);
        if drive.as_ref().is_some_and(|drive| drive.heard.borrow().over) {
            *drive = None;
        }
    }

    /// Starts the driver, on a new walk on a route or (with `None`) the saved one, and answers as
    /// [`follow`](Self::follow) does. Call it with the [`turn`](Self::turn) held and no driver running.
    pub async fn start(&self, walk: Option<(Word, StartPoint)>) -> Result<Walk, Failure> {
        let mut arguments = vec![
            "run".to_owned(),
            format!("--parent={}", std::process::id()),
            format!("--origin={}", origin()),
        ];
        if let Some((route, point)) = walk {
            arguments.push(format!("--route={}", route.0));
            arguments.push(match point {
                StartPoint::Percent(percent) => format!("--at-percent={percent}"),
                StartPoint::Minutes(minutes) => format!("--minutes={minutes}"),
            });
        }
        // The longest route takes under three hours at Mark's pace.
        let driver = node("bin/agent/mark-walk-cli.mjs", arguments)
            .timeout(4.hours())
            .quietly();

        self.follow(driver).await
    }

    /// Starts `driver` and listens to it until it ends or is stopped. Answers once it reports a walking walk, which
    /// is a start; a driver that does not get that far is waited out, and answers with its failure, or with the
    /// state it left the walk in (a finished walk, a conflict).
    pub async fn follow(&self, driver: Process) -> Result<Walk, Failure> {
        let driver = driver.start().map_err(|_| Failure::from(Reason::Unavailable))?;
        let (stop, stopped) = oneshot::channel();
        let (says, mut heard) = watch::channel(Heard::default());
        *self.drive.lock().unwrap_or_else(PoisonError::into_inner) = Some(Drive {
            stop: Some(stop),
            heard: heard.clone(),
        });
        drop(task::spawn(listen(driver, stopped, says, self.stop_grace)));

        let first = task::timeout(self.first_word, heard.wait_for(|heard| heard.walking() || heard.over)).await;
        let Ok(Ok(first)) = first.map(|first| first.map(|heard| heard.clone())) else {
            self.halt().await;
            return Err(Reason::TimedOut.into());
        };

        let walking = first.walking();
        match first {
            Heard { walk: Some(walk), .. } if walking => Ok(walk),
            Heard {
                failure: Some(failure), ..
            } => Err(failure),
            Heard { walk, .. } => walk.ok_or_else(|| Reason::Crashed.into()),
        }
    }

    /// Stops the running driver, waits until it has ended and answers with all it said; `None` when none was
    /// running. It is the panel's driver until then, and whoever else asks meanwhile (another tab, the server's
    /// shutdown) waits for the same end. Being stopped is not being paused: the last report says which.
    pub async fn halt(&self) -> Option<Heard> {
        let (mut heard, was_running) = {
            let mut drive = self.drive.lock().unwrap_or_else(PoisonError::into_inner);
            let drive = drive.as_mut()?;
            if let Some(stop) = drive.stop.take() {
                // A driver that already ended has dropped its end.
                let _ = stop.send(());
            }
            let was_running = !drive.heard.borrow().over;

            (drive.heard.clone(), was_running)
        };
        let _ = heard.wait_for(|heard| heard.over).await;
        let said = heard.borrow().clone();

        was_running.then_some(said)
    }

    fn heard(&self) -> Option<Heard> {
        let drive = self.drive.lock().unwrap_or_else(PoisonError::into_inner);

        drive.as_ref().map(|drive| drive.heard.borrow().clone())
    }
}

/// The server's shutdown: a restart leaves the walk paused. Without this the process would be killed with
/// the server, halfway through whatever it was doing.
pub async fn halt_on_shutdown(driver: Inject<MarkDriver>) {
    driver.halt().await;
}

/// The driver's output, one JSON object a line.
struct Lines {
    chunks: Chunks,
    partial: Vec<u8>,
}

impl Lines {
    /// Reads until the output closes. It may be dropped and called again without losing a line.
    async fn listen(&mut self, says: &watch::Sender<Heard>) {
        while let Some(chunk) = self.chunks.next().await {
            if chunk.kind() != OutputKind::Stdout {
                continue;
            }
            self.partial.extend_from_slice(chunk.bytes());
            while let Some(end) = self.partial.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = self.partial.drain(..=end).collect();
                hear(&line, says);
            }
            // A walk's report is a few hundred bytes. More than this without a line end is not one.
            if self.partial.len() > 64 * 1024 {
                self.partial.clear();
                says.send_modify(|heard| heard.failure = Some(Reason::BadOutput.into()));
            }
        }
        // A last line that lacks its newline.
        hear(&std::mem::take(&mut self.partial), says);
    }
}

fn hear(line: &[u8], says: &watch::Sender<Heard>) {
    if line.trim_ascii().is_empty() {
        return;
    }
    if let Ok(refusal) = serde_json::from_slice::<Refusal>(line) {
        says.send_modify(|heard| heard.failure = Some(refusal.failure()));
        return;
    }
    match serde_json::from_slice::<Walk>(line) {
        Ok(walk) => says.send_modify(|heard| heard.walk = Some(walk)),
        Err(_) => says.send_modify(|heard| heard.failure = Some(Reason::BadOutput.into())),
    }
}

/// Follows one driver to its end. A stop, and a [`MarkDriver`] that is dropped, end it with `SIGTERM`.
async fn listen(
    mut driver: RunningProcess,
    stop: oneshot::Receiver<()>,
    says: watch::Sender<Heard>,
    stop_grace: ExactDuration,
) {
    let mut lines = Lines {
        chunks: driver.chunks(),
        partial: Vec::new(),
    };
    let stopped = tokio::select! {
        () = lines.listen(&says) => false,
        _ = stop => true,
    };
    let result = if stopped {
        task::join!(driver.stop(stop_grace), lines.listen(&says)).0
    } else {
        driver.wait().await
    };

    says.send_modify(|heard| {
        heard.over = true;
        // A conflict is in the report already.
        let conflict = heard
            .walk
            .as_ref()
            .is_some_and(|walk| walk.status == WalkState::Conflict);
        let failed = match &result {
            Ok(result) => result.failed().then_some(Reason::Crashed),
            Err(error) if error.downcast_ref::<ProcessTimedOut>().is_some() => Some(Reason::TimedOut),
            Err(_) => Some(Reason::Crashed),
        };
        if let Some(reason) = failed.filter(|_| !conflict && heard.failure.is_none()) {
            heard.failure = Some(reason.into());
        }
        if let Some(failure) = &heard.failure {
            tracing::warn!(command = "run", reason = ?failure.reason, "Mark's driver stopped");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{PASSED, Peer};

    /// The panel passes the whole username as one argument, without trimming or normalising it.
    #[test]
    fn a_peer_is_a_plain_username_of_three_to_twenty_four_bytes() {
        for name in ["a_1", "abcdefghijklmnopqrstuvwx"] {
            assert_eq!(name.parse::<Peer>().unwrap().0, name);
        }
        for name in [
            "ab",
            "abcdefghijklmnopqrstuvwxy",
            "Kari",
            "kari ",
            "a/b",
            "--peer",
            "æra",
        ] {
            assert!(name.parse::<Peer>().is_err(), "{name}");
        }
    }

    /// In the Docker stack the tools need the two settings compose gives the app. Nothing that names a secret.
    #[test]
    fn the_tools_get_the_stacks_address_and_port_and_no_secret() {
        assert!(PASSED.contains(&"APP_URL") && PASSED.contains(&"SERVER_PORT"));
        for secret in ["KEY", "SECRET", "PASSWORD", "TOKEN", "DATABASE", "REDIS"] {
            assert!(
                PASSED.iter().all(|name| !name.contains(secret)),
                "a private setting was passed to Mark"
            );
        }
    }
}
