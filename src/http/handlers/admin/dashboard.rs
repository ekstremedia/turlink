//! The first page of `/admin`: four figures and three graphs, totals only and up to ten minutes old.
//! They count what exists now, so they shrink when an account or a trip is deleted.
//!
//! Above the graphs is the switch that opens and closes registration (`settings`), read fresh each time.
//!
//! Everything is computed together and cached as one value. A trip counts once it has ended, by the day it
//! started; the days are Norwegian (`calendar`).

use laravel::cache;
use laravel::db;
use laravel::feature;
use laravel::inertia::{self, Page, props};
use laravel::time::ToSpan;
use laravel::time::civil::Date;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::calendar;
use crate::features;
use crate::support::Locale;
use crate::support::time::iso;

/// The cache key of [`Totals`]. A value of another shape, left by an older binary, counts as a miss.
const CACHE_KEY: &str = "admin:dashboard";

/// The days of the daily graphs.
const DAYS: usize = 30;

/// The months of the monthly graphs.
const MONTHS: usize = 12;

/// What the dashboard shows, counted at one moment.
#[derive(Serialize, Deserialize)]
struct Totals {
    figures: Figures,
    daily: Series,
    monthly: Series,
    counted_at: String,
}

/// The four numbers at the top. Each account figure is the size of the users table under the same filter.
#[derive(Serialize, Deserialize, db::FromRow)]
struct Figures {
    accounts: i64,
    /// Made this week.
    new: i64,
    /// Accounts that started a trip this week that has since ended.
    active: i64,
    banned: i64,
}

/// One value for each day, or month, from `from` to now; a bucket with nothing holds a zero.
#[derive(Serialize, Deserialize)]
struct Series {
    /// The first bucket's first day, `YYYY-MM-DD`.
    from: String,
    accounts: Vec<i64>,
    trips: Vec<i64>,
    km: Vec<f64>,
}

/// One Norwegian day that had something.
#[derive(db::FromRow)]
struct Day {
    day: String,
    count: i64,
    metres: f64,
}

/// The panel's front page in `locale`.
pub async fn show(locale: Locale) -> laravel::Result<Page> {
    super::title(locale, "admin.title");
    let totals: Totals = cache::remember(CACHE_KEY, 10.minutes(), count).await?;

    Ok(inertia::render(
        "admin/Dashboard",
        props! {
            messages => locale.messages(&[
                "admin.title",
                "admin.nav.",
                "admin.overview.",
                "admin.figure.",
                "admin.graph.",
                "admin.settings.",
                // What a control that saves itself says.
                "admin.user.saved",
                "admin.user.undo",
                "admin.user.failed",
                "nav.",
                "common.",
            ]),
            languages => Locale::switcher("/admin"),
            figures => totals.figures,
            daily => totals.daily,
            monthly => totals.monthly,
            counted_at => totals.counted_at,
            settings => json!({
                "registration_open": feature::active(features::registration_open).await?,
                "notices_pending": !crate::config::legal::permits_signup(),
                "contributed_routes_open": feature::active(features::contributed_routes_open).await?,
            }),
        },
    ))
}

/// Counts everything, in three reads that each have an index (`…_add_admin_reporting_indexes`).
async fn count() -> laravel::Result<Totals> {
    let today = calendar::today()?;
    let first_day = today.checked_sub((DAYS as i64 - 1).days())?;
    let first_month = today.first_of_month().checked_sub((MONTHS as i64 - 1).months())?;

    let zone = calendar::ZONE;
    let week = calendar::week_start()?;
    // The year of the monthly graph holds the days of the daily one.
    let since = calendar::start_of(first_month)?;
    let until = calendar::start_of(today.checked_add(1.days())?)?;

    let figures = db::query!(
        "SELECT (SELECT count(*) FROM users) AS accounts,
                (SELECT count(*) FROM users WHERE created_at >= {week}) AS new,
                (SELECT count(DISTINCT user_id) FROM trips
                  WHERE ended_at IS NOT NULL AND started_at >= {week}) AS active,
                (SELECT count(*) FROM users WHERE banned_at IS NOT NULL) AS banned"
    )
    .select_one_as::<Figures>()
    .await?
    .expect("a count is a row");

    // The columns hold UTC with no zone, which has to be said before the moment can be moved to Oslo.
    let accounts = db::query!(
        "SELECT (created_at AT TIME ZONE 'UTC' AT TIME ZONE {zone})::date::text AS day, count(*) AS count,
                0::float8 AS metres
           FROM users WHERE created_at >= {since} AND created_at < {until} GROUP BY 1"
    )
    .select_as::<Day>()
    .await?;

    let trips = db::query!(
        "SELECT (started_at AT TIME ZONE 'UTC' AT TIME ZONE {zone})::date::text AS day, count(*) AS count,
                sum(distance_m) AS metres
           FROM trips WHERE ended_at IS NOT NULL AND started_at >= {since} AND started_at < {until} GROUP BY 1"
    )
    .select_as::<Day>()
    .await?;

    let daily = Series::of(first_day, DAYS, &accounts, &trips, |day| {
        usize::try_from((day - first_day).get_days()).ok()
    })?;
    let month = |day: Date| i32::from(day.year()) * 12 + i32::from(day.month());
    let monthly = Series::of(first_month, MONTHS, &accounts, &trips, |day| {
        usize::try_from(month(day) - month(first_month)).ok()
    })?;

    Ok(Totals {
        figures,
        daily,
        monthly,
        counted_at: iso(laravel::now().timestamp()),
    })
}

impl Series {
    /// Adds the days into `buckets` buckets; `slot` says which one a day belongs to, if any.
    fn of(
        from: Date,
        buckets: usize,
        accounts: &[Day],
        trips: &[Day],
        slot: impl Fn(Date) -> Option<usize>,
    ) -> laravel::Result<Self> {
        let mut series = Series {
            from: from.to_string(),
            accounts: vec![0; buckets],
            trips: vec![0; buckets],
            km: vec![0.0; buckets],
        };
        let place = |day: &Day| -> laravel::Result<Option<usize>> {
            Ok(slot(day.day.parse()?).filter(|index| *index < buckets))
        };

        for day in accounts {
            if let Some(index) = place(day)? {
                series.accounts[index] += day.count;
            }
        }
        for day in trips {
            if let Some(index) = place(day)? {
                series.trips[index] += day.count;
                series.km[index] += day.metres / 1000.0;
            }
        }
        // One decimal is what a graph can show, and keeps the page small.
        for km in &mut series.km {
            *km = (*km * 10.0).round() / 10.0;
        }

        Ok(series)
    }
}
