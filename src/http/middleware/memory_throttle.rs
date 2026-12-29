//! A limit counted in this process's own memory, for the route catalogue's tiles (`docs/route-catalogue.md`,
//! "Ceilings"). A map asks for a screenful of tiles at once, and the framework's `Throttle` counts in the
//! application's cache store: with the database one, each tile reads and writes its address's row, and tiles asked
//! at once wait for one another. **Each server process counts for itself.**

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use laravel::http::header::{HeaderValue, RETRY_AFTER};
use laravel::http::{Middleware, Next, Request, Response};

/// The addresses counted at one time at the most: under a megabyte.
const ADDRESSES: usize = 10_000;

/// So many requests a span from each address, counted as the framework's `Throttle` counts them (a bucket that gets
/// one back every span divided by the limit) and answered as it answers, with `429`, `Retry-After` and the
/// `X-RateLimit` headers.
#[derive(Debug, Clone)]
pub struct MemoryThrottle {
    max: u32,
    /// Nanoseconds, as every time here.
    interval: i64,
    span: i64,
    addresses: usize,
    /// When each address's bucket is full again, since 1970. One that is full already is as good as absent.
    full_at: Arc<Mutex<HashMap<IpAddr, i64>>>,
}

impl MemoryThrottle {
    /// Allow at most `max` requests a minute, with room for the usual number of networks.
    pub fn per_minute(max: u32) -> Self {
        Self::new(max, Duration::from_secs(60), ADDRESSES)
    }

    /// `max` requests a `span`, counting at most `addresses` addresses at once. `max` is over zero and `addresses`
    /// at least two.
    pub fn new(max: u32, span: Duration, addresses: usize) -> Self {
        let span = i64::try_from(span.as_nanos()).unwrap_or(i64::MAX);

        Self {
            max,
            interval: (span / i64::from(max)).max(1),
            span,
            addresses,
            full_at: Arc::default(),
        }
    }

    /// Counts one request made at `now`: how many the address has left, or how long until it has one again. A
    /// request that is refused costs nothing.
    pub fn take(&self, address: IpAddr, now: i64) -> Result<u32, Duration> {
        // Match the framework's IPv6 /64 without allocating a string for every tile.
        let address = match address.to_canonical() {
            IpAddr::V6(ip) => IpAddr::V6((ip.to_bits() & (u128::MAX << 64)).into()),
            v4 => v4,
        };
        let mut full_at = self.full_at.lock().unwrap_or_else(PoisonError::into_inner);
        let taken = full_at.get(&address).map_or(now, |&at| at.max(now)) + self.interval;
        let over = taken - now - self.span;
        if over > 0 {
            return Err(Duration::from_nanos(over.unsigned_abs()));
        }
        if full_at.len() >= self.addresses && !full_at.contains_key(&address) {
            make_room(&mut full_at, now, self.addresses / 2);
        }
        full_at.insert(address, taken);

        Ok(u32::try_from((self.span - (taken - now)) / self.interval).unwrap_or(self.max))
    }

    /// How many addresses are counted now.
    pub fn counted(&self) -> usize {
        self.full_at.lock().unwrap_or_else(PoisonError::into_inner).len()
    }
}

/// Forgets every address whose bucket is full again. Where that leaves more than `keep`, those that have used least
/// go too: so the next new addresses cost nothing, and those near the limit are still counted.
fn make_room(full_at: &mut HashMap<IpAddr, i64>, now: i64, keep: usize) {
    full_at.retain(|_, at| *at > now);
    if full_at.len() <= keep {
        return;
    }
    let mut times: Vec<i64> = full_at.values().copied().collect();
    let (_, &mut most_kept_out, _) = times.select_nth_unstable_by(keep, |a, b| b.cmp(a));
    full_at.retain(|_, at| *at > most_kept_out);
}

impl Middleware for MemoryThrottle {
    async fn handle(&self, request: Request, next: Next) -> laravel::Result<Response> {
        let now = i64::try_from(laravel::now().timestamp().as_nanosecond()).unwrap_or(i64::MAX);
        match self.take(request.ip(), now) {
            Ok(left) => {
                let mut response = next.run(request).await;
                let headers = response.headers_mut();
                headers.insert("x-ratelimit-limit", HeaderValue::from(self.max));
                headers.insert("x-ratelimit-remaining", HeaderValue::from(left));

                Ok(response)
            }
            Err(wait) => Err(laravel::abort(429)
                .with_header(RETRY_AFTER, wait.as_secs_f64().ceil().to_string())
                .with_header("x-ratelimit-limit", self.max.to_string())
                .with_header("x-ratelimit-remaining", "0")),
        }
    }
}
