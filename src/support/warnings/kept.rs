//! The copy of what a source last answered, and the rules for asking again, as `laravel-yr` has them for MET's
//! forecasts: nothing is asked while the copy is current, one request asks under a cache lock while the others
//! take the copy, and a source that failed is left alone for a minute. Nobody looking means nothing is asked.
//!
//! A copy is kept in two parts: the **head**, small, which every request reads, and the **rest**, which only the
//! requests that answer with it read. The two of one writing carry the same stamp, and a head is **never answered
//! with another's rest**: with its own gone or replaced, it is no copy to a request that needs both. All of it is
//! in the application's cache, so the rules hold only with a store that every process shares.

use laravel::cache::{self, LockTimeout};
use laravel::str::Uuid;
use laravel::task;
use laravel::time::{SignedDuration, Timestamp};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

/// A lock outlives the request to the source that it guards, and frees itself if its holder dies.
const LOCK: SignedDuration = SignedDuration::from_secs(30);
/// A request with no copy to answer with waits this long for another's: a little past a source's timeout.
const WAIT: SignedDuration = SignedDuration::from_secs(12);
/// How long a source that failed is left alone, so that those who waited, and every reload, do not repeat it.
const HOLD: SignedDuration = SignedDuration::from_mins(1);

/// Where one answer of a source is kept, and for how long.
pub struct Kept {
    /// The head's key in the cache; the rest, the lock and the hold have keys made from it.
    pub key: String,
    /// How long a copy is current before the source is asked again.
    pub fresh_for: SignedDuration,
    /// How long the cache holds it, to answer with while the source fails.
    pub kept_for: SignedDuration,
}

/// A copy that will do.
pub struct Found<T> {
    /// What the request reads of it: the head, or what was made of the copy.
    pub head: T,
    /// When the source gave it.
    pub fetched: Timestamp,
    /// Whether it is within `fresh_for`.
    pub current: bool,
}

impl<T> Found<T> {
    /// The same copy, as something made of what was read of it.
    pub fn map<U>(self, make: impl FnOnce(T) -> U) -> Found<U> {
        Found {
            head: make(self.head),
            fetched: self.fetched,
            current: self.current,
        }
    }
}

/// Whether a copy will do, asked of its head and of whether it is current. A source whose empty answer says
/// something believes it only while it is current.
pub type Usable<H> = fn(&H, bool) -> bool;

/// A head as it is kept, and the stamp of the writing.
#[derive(Serialize, Deserialize)]
struct Head<H> {
    head: H,
    fetched: Timestamp,
    stamp: Uuid,
}

/// A rest as it is kept, with the stamp of the head it was written with.
#[derive(Serialize, Deserialize)]
struct Rest<R> {
    stamp: Uuid,
    rest: R,
}

/// The head of a copy, and its rest when the request reads it.
type Parts<H, R> = (H, Option<R>);

impl Kept {
    /// The head of the copy, asked for again when it is older than `fresh_for`. `None` when there is nothing to
    /// answer with: no copy that `usable` accepts, and the source could not be asked.
    ///
    /// The source is asked in a task of its own, which goes on if the client goes away: what it answers is kept
    /// all the same, so that requests that are given up do not reach the source one by one.
    pub async fn head<H, R>(
        self,
        usable: Usable<H>,
        ask: impl Future<Output = laravel::Result<(H, R)>> + Send + 'static,
    ) -> laravel::Result<Option<Found<H>>>
    where
        H: Serialize + DeserializeOwned + Send + Sync + 'static,
        R: Serialize + DeserializeOwned + Send + Sync + 'static,
    {
        let found = self.copy(false, usable, ask).await?;

        Ok(found.map(|found| found.map(|(head, _)| head)))
    }

    /// The head and the rest of one and the same copy, as [`head`](Self::head) has it. A head whose rest is gone,
    /// unreadable or of another writing counts as no copy, and the source may be asked again.
    pub async fn whole<H, R>(
        self,
        usable: Usable<H>,
        ask: impl Future<Output = laravel::Result<(H, R)>> + Send + 'static,
    ) -> laravel::Result<Option<Found<(H, R)>>>
    where
        H: Serialize + DeserializeOwned + Send + Sync + 'static,
        R: Serialize + DeserializeOwned + Send + Sync + 'static,
    {
        let found = self.copy(true, usable, ask).await?;

        Ok(found.and_then(|found| {
            let Found {
                head: (head, rest),
                fetched,
                current,
            } = found;

            rest.map(|rest| Found {
                head: (head, rest),
                fetched,
                current,
            })
        }))
    }

    /// The copy, asked for again when it is not current; `with_rest` says whether the request reads the rest.
    async fn copy<H, R>(
        self,
        with_rest: bool,
        usable: Usable<H>,
        ask: impl Future<Output = laravel::Result<(H, R)>> + Send + 'static,
    ) -> laravel::Result<Option<Found<Parts<H, R>>>>
    where
        H: Serialize + DeserializeOwned + Send + Sync + 'static,
        R: Serialize + DeserializeOwned + Send + Sync + 'static,
    {
        let old = match self.found(with_rest, usable).await? {
            Some(found) if found.current => return Ok(Some(found)),
            found => found,
        };
        let update = task::spawn(async move { self.update(with_rest, usable, old, ask).await });

        match update.await {
            Ok(found) => found,
            Err(failed) if failed.is_panic() => std::panic::resume_unwind(failed.into_panic()),
            // Nothing cancels the task but the end of the runtime.
            Err(_) => Ok(None),
        }
    }

    /// Bring the copy up to date, one request at a time. `old` will do while another is at it.
    async fn update<H, R>(
        &self,
        with_rest: bool,
        usable: Usable<H>,
        old: Option<Found<Parts<H, R>>>,
        ask: impl Future<Output = laravel::Result<(H, R)>>,
    ) -> laravel::Result<Option<Found<Parts<H, R>>>>
    where
        H: Serialize + DeserializeOwned + Send + Sync,
        R: Serialize + DeserializeOwned + Send + Sync,
    {
        let lock = cache::lock(&format!("{}:lock", self.key), LOCK)?;
        let refresh = || self.refresh(with_rest, usable, ask);

        match old {
            Some(old) => Ok(lock.get(refresh).await?.unwrap_or(Some(old))),
            None => match lock.block(WAIT).get(refresh).await {
                Err(error) if error.is::<LockTimeout>() => Ok(None),
                waited => waited,
            },
        }
    }

    /// Ask the source and keep what it says. The caller holds the lock.
    async fn refresh<H, R>(
        &self,
        with_rest: bool,
        usable: Usable<H>,
        ask: impl Future<Output = laravel::Result<(H, R)>>,
    ) -> laravel::Result<Option<Found<Parts<H, R>>>>
    where
        H: Serialize + DeserializeOwned + Send + Sync,
        R: Serialize + DeserializeOwned + Send + Sync,
    {
        // Whoever held the lock before may have just asked.
        let kept = self.found(with_rest, usable).await?;
        if kept.as_ref().is_some_and(|found| found.current) {
            return Ok(kept);
        }

        let hold = format!("{}:hold", self.key);
        if !cache::has(&hold).await? {
            match ask.await {
                Ok((head, rest)) => return self.keep(head, rest).await.map(Some),
                Err(error) => {
                    tracing::error!(source = %self.key, %error, "A source of warnings could not be read");
                    cache::put(&hold, true, HOLD).await?;
                }
            }
        }

        Ok(kept)
    }

    /// Write a new copy: the rest first, so that a new head always finds its own.
    async fn keep<H, R>(&self, head: H, rest: R) -> laravel::Result<Found<Parts<H, R>>>
    where
        H: Serialize + Send + Sync,
        R: Serialize + Send + Sync,
    {
        let (fetched, stamp) = (now(), laravel::str::uuid());
        cache::put(&self.rest_key(), &Rest { stamp, rest: &rest }, self.kept_for).await?;
        let written = Head {
            head: &head,
            fetched,
            stamp,
        };
        cache::put(&self.key, &written, self.kept_for).await?;

        Ok(Found {
            head: (head, Some(rest)),
            fetched,
            current: true,
        })
    }

    /// The copy in the cache, if it will do: one that `usable` accepts and, `with_rest`, one whose rest is there.
    async fn found<H, R>(&self, with_rest: bool, usable: Usable<H>) -> laravel::Result<Option<Found<Parts<H, R>>>>
    where
        H: DeserializeOwned,
        R: DeserializeOwned,
    {
        let current = |copy: &Head<H>| now() < copy.fetched + self.fresh_for;
        let Some(copy) = read::<Head<H>>(&self.key)
            .await?
            .filter(|copy| usable(&copy.head, current(copy)))
        else {
            return Ok(None);
        };
        let rest = if with_rest {
            match read::<Rest<R>>(&self.rest_key()).await? {
                Some(rest) if rest.stamp == copy.stamp => Some(rest.rest),
                _ => return Ok(None),
            }
        } else {
            None
        };

        Ok(Some(Found {
            current: current(&copy),
            head: (copy.head, rest),
            fetched: copy.fetched,
        }))
    }

    fn rest_key(&self) -> String {
        format!("{}:rest", self.key)
    }
}

/// What is kept under `key`. A copy in another shape, from before a deploy, counts as none.
async fn read<T: DeserializeOwned>(key: &str) -> laravel::Result<Option<T>> {
    let stored: Option<Box<RawValue>> = cache::get(key).await?;

    Ok(stored.and_then(|stored| serde_json::from_str(stored.get()).ok()))
}

/// The application's clock, which tests can move.
fn now() -> Timestamp {
    laravel::now().timestamp()
}
