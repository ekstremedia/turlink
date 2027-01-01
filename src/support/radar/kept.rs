//! The last hour's pictures, and the rules for asking MET. **Nobody looking means nothing is asked**: a request finds what
//! is held and starts the fetching of what is missing, the newest first, and the first request after a quiet time waits
//! for that newest one. Files are asked for one at a time under one lock for all processes, as MET asks of those who read
//! its server, and after a failure it is left alone for a minute. A file that cannot be read is then passed by.
//!
//! All of it is in the application's cache, so the rules hold only with a store that every process shares: a list of what
//! has been asked for, which every request reads, and each picture under its own time.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use laravel::cache::{self, LockTimeout};
use laravel::task;
use laravel::time::{SignedDuration, Timestamp};
use serde::{Deserialize, Serialize};

use super::grid::{self, Unreadable};
use super::{Out, out, picture, strangers};

/// MET has a file for every fifth minute.
const STEP: SignedDuration = SignedDuration::from_mins(5);
/// An hour, both ends counted.
pub const PICTURES: i32 = 13;
/// A file was there 5 minutes and 42 seconds after its time (2026-12-25), so a new one is not asked for before this.
const READY: SignedDuration = SignedDuration::from_mins(6);
/// Longer than the hour, so that one which MET falls behind with is still there to be shown as old.
const KEPT: SignedDuration = SignedDuration::from_hours(2);
/// The newest picture is current until it is this old, and old until it is this old; then it says nothing of now.
const CURRENT: SignedDuration = SignedDuration::from_mins(20);
const OLD: SignedDuration = SignedDuration::from_mins(40);

/// The longest one file may take, and the lock that outlives it.
const FILE: SignedDuration = SignedDuration::from_secs(30);
const LOCK: SignedDuration = SignedDuration::from_secs(45);
/// How long a request with nothing current to show waits for the newest picture.
const WAIT: SignedDuration = SignedDuration::from_secs(5);
/// How long MET is left alone after a failure.
const HOLD: SignedDuration = SignedDuration::from_mins(1);
/// When a time MET had no file for is asked for again: soon for a new one, which is late, and seldom for an old one and for
/// one whose file could not be read.
const LATE_AGAIN: SignedDuration = SignedDuration::from_secs(30);
const GONE_AGAIN: SignedDuration = SignedDuration::from_mins(10);
/// When a client is told to ask again while the hour is being fetched.
const SOON: SignedDuration = SignedDuration::from_secs(2);

/// In the keys, so that pictures drawn in another way are never mixed with these: count it up when a pixel, a colour or the
/// mask changes.
const DRAWN: u8 = 6;

/// How new the newest picture is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Ok,
    Old,
    /// Nothing that says anything of now. It is never the same as no rain.
    Unavailable,
}

/// What there is to show.
#[derive(Debug)]
pub struct Hour {
    pub state: State,
    /// The times there are pictures of, oldest first. A time MET lacks is not among them.
    pub times: Vec<Timestamp>,
    /// The Norwegian radars missing in the newest picture.
    pub out: Vec<Out>,
    /// When it is worth asking again.
    pub next: Timestamp,
}

/// A time MET has been asked about.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Asked {
    time: Timestamp,
    /// The radars missing in its picture; `None` where there is no picture.
    missing: Option<Vec<String>>,
    /// When it is asked for again, without a picture.
    again: Timestamp,
}

/// The last hour as it is held, after waiting for the newest picture if none is current. What is missing is fetched in a task
/// of its own, which goes on when the client goes away.
pub async fn hour(user_agent: &str) -> laravel::Result<Hour> {
    if !is_current(&asked().await?) {
        let user_agent = user_agent.to_owned();
        let newest = task::spawn(async move { report(newest(&user_agent).await) });
        // One that takes longer is there for the next request.
        let _ = tokio::time::timeout(WAIT.unsigned_abs(), newest).await;
    }

    let asked = asked().await?;
    let held_off: Option<Timestamp> = cache::get(&key("hold")).await?;
    let wanted = wanted(&asked);
    if wanted.is_some() && held_off.is_none() {
        let user_agent = user_agent.to_owned();
        task::spawn(async move { report(rest(&user_agent).await) });
    }

    let newest = asked
        .iter()
        .filter(|one| one.missing.is_some())
        .max_by_key(|one| one.time);
    let state = State::of(newest);
    let shown = newest.filter(|_| state != State::Unavailable);
    let mut times: Vec<Timestamp> = shown.map_or_else(Vec::new, |newest| {
        let first = newest.time - STEP * (PICTURES - 1);
        asked
            .iter()
            .filter(|one| one.missing.is_some() && one.time >= first)
            .map(|one| one.time)
            .collect()
    });
    times.sort();

    Ok(Hour {
        state,
        times,
        out: shown
            .and_then(|newest| newest.missing.as_deref())
            .map_or_else(Vec::new, out),
        next: match (held_off, wanted) {
            (Some(until), _) => until.max(now() + SOON),
            (None, Some(_)) => now() + SOON,
            (None, None) => next(&asked),
        },
    })
}

/// The picture of a time, if it is held. MET is never asked for it here.
pub async fn picture(time: Timestamp) -> laravel::Result<Option<Vec<u8>>> {
    let kept: Option<String> = cache::get(&picture_key(time)).await?;

    Ok(kept.and_then(|text| BASE64.decode(text).ok()))
}

impl State {
    fn of(newest: Option<&Asked>) -> Self {
        match newest.map(|newest| now().duration_since(newest.time)) {
            Some(age) if age <= CURRENT => Self::Ok,
            Some(age) if age <= OLD => Self::Old,
            _ => Self::Unavailable,
        }
    }
}

/// Fetch until there is a current picture, or no more to try. A request that finds another at it waits for that one.
async fn newest(user_agent: &str) -> laravel::Result<()> {
    loop {
        let step = async || match is_current(&asked().await?) {
            true => Ok(false),
            false => one(user_agent).await,
        };
        match lock()?.block(WAIT).get(step).await {
            Ok(true) => {}
            Ok(false) => return Ok(()),
            Err(error) if error.is::<LockTimeout>() => return Ok(()),
            Err(error) => return Err(error),
        }
    }
}

/// Fetch what is missing of the hour, unless somebody else is: they go on with it.
async fn rest(user_agent: &str) -> laravel::Result<()> {
    while lock()?.get(|| one(user_agent)).await?.unwrap_or(false) {}

    Ok(())
}

/// Fetch and keep the newest picture that is missing. Whether there may be more to fetch. The caller holds the lock.
async fn one(user_agent: &str) -> laravel::Result<bool> {
    let mut asked = asked().await?;
    let Some(time) = wanted(&asked) else {
        return Ok(false);
    };
    if cache::has(&key("hold")).await? {
        return Ok(false);
    }

    let got = match tokio::time::timeout(FILE.unsigned_abs(), drawn(time, user_agent)).await {
        Ok(got) => got,
        Err(_) => Err(laravel::Error::msg("it took too long")),
    };
    let (missing, again) = match &got {
        Ok(Some((picture, missing))) => {
            cache::put(&picture_key(time), BASE64.encode(picture), KEPT).await?;
            (Some(missing.clone()), now())
        }
        Ok(None) if now().duration_since(time) < READY + STEP => (None, now() + LATE_AGAIN),
        Ok(None) => (None, now() + GONE_AGAIN),
        Err(error) => {
            tracing::error!(%time, %error, "MET's radar could not be read");
            cache::put(&key("hold"), now() + HOLD, HOLD).await?;
            // One bad file must not stand in the way of the older ones. Of any other failure this time is as good as the next.
            if !error.downcast_ref::<Unreadable>().is_some_and(Unreadable::is_the_files) {
                return Ok(false);
            }
            (None, now() + GONE_AGAIN)
        }
    };

    asked.retain(|one| one.time != time && now().duration_since(one.time) < KEPT);
    asked.push(Asked { time, missing, again });
    // Written after the picture, so that a time in the list always has one.
    cache::put(&key("asked"), &asked, KEPT).await?;

    Ok(got.is_ok())
}

/// The picture of a time and the radars missing in it, `None` where MET has no file.
async fn drawn(time: Timestamp, user_agent: &str) -> laravel::Result<Option<(Vec<u8>, Vec<String>)>> {
    let Some(rain) = grid::fetch(time, user_agent).await? else {
        return Ok(None);
    };
    let strangers = strangers(&rain.used, &rain.missing);
    if !strangers.is_empty() && cache::add(&key("strangers"), true, SignedDuration::from_hours(24)).await? {
        tracing::warn!(
            radars = strangers.join(","),
            "MET's set of radars has changed: make the mask again (bin/radar-mask.mjs)"
        );
    }
    let picture = task::spawn_blocking(move || picture::draw(&rain.rates)).await??;

    Ok(Some((picture, rain.missing)))
}

/// The newest time that is to be asked for: of the hour, not held, and not one MET just said it has no file for.
fn wanted(asked: &[Asked]) -> Option<Timestamp> {
    (0..PICTURES)
        .map(|back| last() - STEP * back)
        .find(|time| match asked.iter().find(|one| one.time == *time) {
            Some(one) => one.missing.is_none() && one.again <= now(),
            None => true,
        })
}

/// When there is something to ask for, with nothing wanted now: the next file, or one that was not there.
fn next(asked: &[Asked]) -> Timestamp {
    let first = last() - STEP * (PICTURES - 1);
    let coming = last() + STEP + READY;

    asked
        .iter()
        .filter(|one| one.missing.is_none() && one.time >= first)
        .map(|one| one.again)
        .fold(coming, Timestamp::min)
}

/// The newest time MET should have a file for.
fn last() -> Timestamp {
    let ready = (now() - READY).as_second();

    Timestamp::from_second(ready - ready.rem_euclid(STEP.as_secs())).expect("a time a little before now")
}

fn is_current(asked: &[Asked]) -> bool {
    let newest = asked
        .iter()
        .filter(|one| one.missing.is_some())
        .max_by_key(|one| one.time);

    State::of(newest) == State::Ok
}

/// What has been asked for. A list in another shape, from before a deploy, counts as none.
async fn asked() -> laravel::Result<Vec<Asked>> {
    let kept: Option<serde_json::Value> = cache::get(&key("asked")).await?;

    Ok(kept
        .and_then(|kept| serde_json::from_value(kept).ok())
        .unwrap_or_default())
}

fn lock() -> laravel::Result<cache::Lock> {
    cache::lock(&key("lock"), LOCK)
}

fn key(name: &str) -> String {
    format!("radar:{DRAWN}:{name}")
}

fn picture_key(time: Timestamp) -> String {
    key(&time.as_second().to_string())
}

/// A failure of the cache in a task nobody waits for.
fn report(done: laravel::Result<()>) {
    if let Err(error) = done {
        tracing::error!(%error, "The radar's pictures could not be kept");
    }
}

/// The application's clock, which tests can move.
fn now() -> Timestamp {
    laravel::now().timestamp()
}
