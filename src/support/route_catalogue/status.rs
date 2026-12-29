//! `routes:status`: what an operator needs to see at once (`docs/route-catalogue.md`, "Operating"). First what
//! needs somebody, then what a person has switched off, then the facts. It withdraws nothing and writes nothing.

use std::collections::BTreeSet;
use std::fmt::{self, Display, Formatter};

use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use super::SOURCE;
use super::closing::{SuspendedRoute, suspended_routes, without_ground};
use super::derive::DERIVATION_VERSION;
use super::gates::CELL_METRES;
use super::outings::called;
use super::publish::{Head, Publication, SetAside, active, head, is_readable, previous_good, set_aside};
use super::questions::{Told, told};
use super::review::day;
use super::stage::PARSER_VERSION;
use super::switches::{self, Off, Switch};
use super::sync::{MIN_FREE_BYTES, Returning, Space, returning};
use super::tiles::TILES_VERSION;

/// How far ahead an outing's review is told of as running out.
const EXPIRING_DAYS: i64 = 30;

/// The most reviews that are named one by one.
const EXPIRING_NAMED: usize = 20;

/// Without an answer about the source for this long, two daily checks have been missed: two days, and two hours for
/// a check that starts late or has to try again.
pub const CHECK_OVERDUE_HOURS: i64 = 50;

/// Kartverket publishes once a week. A file that is the same for two of its periods is for a person to look into.
pub const SOURCE_UNCHANGED_DAYS: i64 = 14;

/// A run of `routes:sync`.
#[derive(Debug, FromRow)]
pub struct Run {
    pub outcome: String,
    pub reason: Option<String>,
    pub generation_id: Option<i64>,
    pub started_at: Timestamp,
    pub finished_at: Option<Timestamp>,
}

/// A review a publication serves whose day to be looked at again is near or past.
#[derive(Debug, FromRow)]
pub struct Expiring {
    pub outing: Uuid,
    /// What the page calls it: its route's name in what is shown, or where the route is gone what was kept of its way.
    pub name: Option<String>,
    /// The number its route is called by when it has no name.
    pub number: Option<String>,
    /// `YYYY-MM-DD`, a day in Norway.
    pub recheck_on: String,
    /// Reviewing it again would change what may be followed: it is not suspended, its review holds in what is shown,
    /// and no newer one is stored.
    pub asks: bool,
}

/// How much of the country what is shown covers, and how much of that has been reviewed.
#[derive(Debug, Default, Clone, Copy)]
pub struct Coverage {
    /// Kilometres of line that is on a route.
    pub kilometres: f64,
    /// Squares of 100 km that have any of it.
    pub squares: i64,
    /// Routes that can be found.
    pub routes: i64,
    /// Those of them that have an outing that may be followed now, by its review.
    pub followable: i64,
}

/// The last file that was staged, and what that took.
#[derive(Debug, FromRow)]
pub struct Staging {
    pub started_at: Timestamp,
    pub finished_at: Option<Timestamp>,
    pub archive_bytes: Option<i64>,
}

/// A generation that has been held against what is shown.
#[derive(Debug, Clone, FromRow)]
pub struct Candidate {
    pub generation_id: i64,
    /// Both space separated, empty when there are none.
    pub refusals: String,
    pub holds: String,
}

/// The catalogue at one moment.
#[derive(Debug, Default)]
pub struct Status {
    /// When it was asked about.
    pub moment: Timestamp,
    /// The database that was asked, and the program's `APP_ENV`.
    pub database: String,
    pub environment: String,
    /// The switches that are off.
    pub imports_off: Option<Off>,
    pub follow_off: Option<Off>,
    /// What the pointer is on, also when the catalogue is closed.
    pub head: Option<Head>,
    /// What visitors are shown.
    pub shown: Option<Publication>,
    /// While pinned: the word and the time of the rollback that pinned it.
    pub pinned_by: Option<Off>,
    /// The generation a rollback would go to, when it is still there.
    pub previous: Option<i64>,
    /// What the next sync makes of the file that was rolled back from, where [`next_sync`] says it.
    pub returning: Option<Returning>,
    /// What people said against generations that have been rolled back from.
    pub set_aside: Vec<SetAside>,
    /// The one that waits, or else the newest that was held and never published.
    pub candidate: Option<Candidate>,
    /// What the standing corrections came to in the candidate.
    pub corrections: Vec<Told>,
    /// Routes of the active generation that a search can answer, by activity.
    pub activities: Vec<(String, i64)>,
    /// Its paths without a name or a number: drawn on the map, and in no search.
    pub paths: i64,
    /// Identities that were published and are not routes of it.
    pub withdrawn: i64,
    pub expiring: Vec<Expiring>,
    pub coverage: Coverage,
    /// Features that were left out of what is shown because they could not be read.
    pub rejected: i64,
    /// Runs of the last 30 days whose file was refused.
    pub refused_runs: i64,
    pub last_run: Option<Run>,
    /// The last run that reached an answer about the source.
    pub last_check: Option<Run>,
    /// On how many days in Norway a run failed since the source last gave an answer.
    pub failed_days: usize,
    /// The reason the newest of those gave.
    pub failed_reason: Option<String>,
    pub last_staging: Option<Staging>,
    /// Since when the source has had the file it had at the last check, without another in between.
    pub file_since: Option<Timestamp>,
    /// The candidate the newest check told of, not refused and not published since.
    pub waiting: Option<Candidate>,
    /// Outings with a stored review that no publication has served.
    pub unpublished: Vec<Uuid>,
    /// Routes of what is shown with a correction that no candidate has been staged with.
    pub untaken: Vec<Uuid>,
    /// Suspended outings of which no ground is kept for all their versions, so that their suspension closes less.
    pub groundless: Vec<Uuid>,
    /// The marked routes that a person has suspended.
    pub suspended_routes: Vec<SuspendedRoute>,
    /// What is shown has no map tiles of this program's version.
    pub tiles_missing: bool,
    /// By which rules what the pointer is on was made.
    pub rules: Rules,
}

/// The rules (parser and derivation versions) of what the pointer is on, beside this program's.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Rules {
    /// This program's, or nothing is published.
    #[default]
    Current,
    /// Older ones that are still read (`publish::READABLE_DERIVATIONS`): it is shown, and nothing is wrong.
    Older,
    /// Ones that are not read: it is not shown.
    Unreadable,
}

/// What `routes:status` and `routes:resume` say of the file that was rolled back from, while the next sync would
/// publish it ([`super::sync::returning`]).
pub fn returns(returning: &Returning, pinned: bool) -> String {
    let once = if pinned { ", once resumed," } else { "" };
    let source = "if the source still has its file";
    let (what, generation) = match returning {
        Returning::Generation(generation) => (
            format!("shows generation {generation} again{once} {source}"),
            generation,
        ),
        // Not a promise of a hold: a reason may be gone by then, as when an outing has been suspended since.
        Returning::HeldAgain(generation, overridden) => (
            format!(
                "takes generation {generation} up again{once} {source}; it was published over {}, and is held for \
                 those of these that still stand",
                overridden.join(" ")
            ),
            generation,
        ),
        Returning::File(generation) => (
            format!("stages the file of generation {generation} anew{once} {source}"),
            generation,
        ),
    };

    format!("  next sync    {what}: generation {generation} was rolled back from")
}

/// The outcomes of a run that reached an answer about the source.
const ANSWERED: [&str; 5] = ["published", "unchanged", "held", "pinned", "refused"];

/// What there is to say of the next sync, to `routes:status` and `routes:resume` alike ([`returns`]).
pub async fn next_sync() -> laravel::Result<Option<Returning>> {
    let served = head().await?.and_then(|head| head.generation_id);
    let waiting = told_of(run(&ANSWERED).await?.as_ref(), served).await?;

    Ok(unless_held(returning().await?, waiting.as_ref()))
}

/// Nothing when the generation that was rolled back from waits and is held: what holds it is told by
/// `routes:status`, and is what a resume leads to.
fn unless_held(returning: Option<Returning>, waiting: Option<&Candidate>) -> Option<Returning> {
    returning.filter(|returning| {
        !waiting.is_some_and(|waiting| {
            !waiting.holds.is_empty()
                && matches!(returning, Returning::Generation(it) | Returning::HeldAgain(it, _)
                    if *it == waiting.generation_id)
        })
    })
}

/// What `routes:status` and `routes:rollback` say of what people said against a generation that was rolled back
/// from ([`super::publish::set_aside`]).
pub fn aside(said: SetAside) -> String {
    let counted = |count: i64, one: &str, many: &str| match count {
        1 => format!("1 {one}"),
        _ => format!("{count} {many}"),
    };
    let fate = if said.pruned {
        "it has been pruned, so they count no more"
    } else {
        "they count again if it is shown again, and are lost when another is published"
    };

    format!(
        "  set aside    against generation {}: {}, {}: {fate}",
        said.generation_id,
        counted(said.answers, "answered question", "answered questions"),
        counted(said.corrections, "correction", "corrections"),
    )
}

impl Status {
    /// What a person has switched off or holds still, in plain words. None of it is a fault, so none of it is in
    /// [`Status::needs`].
    pub fn held_back(&self) -> Vec<String> {
        let mut lines = Vec::new();
        if let Some(head) = &self.head {
            if head.is_closed() {
                let rules = match self.rules {
                    Rules::Current => "",
                    Rules::Older => {
                        " It was made by older rules than this program's: after routes:reopen, run routes:sync when \
                         you can."
                    }
                    Rules::Unreadable => {
                        " It was made by other rules than this program's: after routes:reopen, run routes:sync."
                    }
                };
                lines.push(format!(
                    "The catalogue is closed since {}: {}. Visitors see nothing, and nothing is fetched. \
                     routes:reopen shows it again.{rules}",
                    head.activated_at, head.reference
                ));
            } else if let Some(rollback) = &self.pinned_by {
                lines.push(format!(
                    "A rollback holds what is shown since {}: {}. No sync publishes until routes:resume.",
                    rollback.made_at, rollback.reference
                ));
            }
        }
        if let Some(off) = &self.imports_off {
            lines.push(format!(
                "Imports are off since {}: {}. Nothing is fetched. routes:imports on takes it back.",
                off.made_at, off.reference
            ));
        }
        if let Some(off) = &self.follow_off {
            lines.push(format!(
                "Follow is off since {}: {}. No outing can be started. routes:follow on takes it back.",
                off.made_at, off.reference
            ));
        }
        for suspended in self.suspended_routes.iter().take(EXPIRING_NAMED) {
            let SuspendedRoute {
                route,
                reference,
                made_at,
                ..
            } = suspended;
            let called = match (&suspended.name, &suspended.number) {
                (None, None) => String::new(),
                (name, number) => {
                    let called = called(name.as_deref(), number.as_deref());
                    format!(" {}", called.replace(char::is_control, "\u{fffd}"))
                }
            };
            let without = if suspended.has_ground {
                ""
            } else {
                " No ground is kept of it, so only a route with this id is closed."
            };
            lines.push(format!(
                "Route {route}{called} is suspended since {made_at}: {reference}. \
                 routes:lift --route={route} takes it back.{without}"
            ));
        }
        let more = self.suspended_routes.len().saturating_sub(EXPIRING_NAMED);
        if more > 0 {
            lines.push(format!(
                "And {more} more suspended routes: routes:report names what each closes."
            ));
        }
        // Nobody can end this but by opening the ground, which is not what to do: it is said, and no watcher is told.
        for outing in self.groundless.iter().take(EXPIRING_NAMED) {
            lines.push(format!(
                "Outing {outing} is suspended and no ground is kept of a version of it, so not all it went over is \
                 closed: see the runbook, \"10. Stop one outing, and let it go again\"."
            ));
        }

        lines
    }

    /// What needs somebody now, in plain words and each with what to do. `room` is what
    /// [`space`](super::sync::space) measured.
    pub fn needs(&self, room: Option<Space>) -> Vec<String> {
        let mut lines = Vec::new();
        let head = self.head.as_ref();
        let closed = head.is_some_and(Head::is_closed);
        let pinned = head.is_some_and(|head| head.pinned);
        // Nobody is meant to look at the source while the catalogue is closed or imports are off.
        let imports_off = self.imports_off.is_some();
        let looking = !closed && !imports_off;
        let generation = head.and_then(|head| head.generation_id);
        // While the catalogue is closed or pinned, a person has said that nothing new is to be shown: what waits for
        // a publication is a fact then, and **no line here says to take their word back**.
        let held = closed || pinned;
        let fetching = if imports_off { "routes:imports on, then " } else { "" };

        if self.rules == Rules::Unreadable && !closed {
            lines.push(if pinned {
                "What is published was made by other rules than this program's and is not shown, and no sync publishes \
                 while a rollback holds it: see \"held back by a person\"."
                    .to_owned()
            } else {
                format!(
                    "What is published was made by other rules than this program's and is not shown: run \
                     {fetching}routes:sync."
                )
            });
        }
        // Held for reasons, a candidate can be published by hand also while imports are off. Without any it needs a
        // sync, which fetches nothing then.
        if let Some(candidate) = &self.waiting
            && !held
            && (!candidate.holds.is_empty() || !imports_off)
        {
            let number = candidate.generation_id;
            lines.push(match candidate.holds.as_str() {
                "" => format!("Candidate generation {number} waits to be published: run routes:sync."),
                holds => format!(
                    "Candidate generation {number} waits for a person, held for: {holds}. See the runbook, \
                     \"9. A held file\"."
                ),
            });
        }
        if generation.is_none() && self.waiting.is_none() && !closed {
            lines.push(format!(
                "Nothing has been published: run {fetching}routes:sync, and publish the candidate it holds."
            ));
        }
        // Reviews are published also while imports are off. A correction waits for a sync that stages.
        if generation.is_some() && !held {
            for outing in self.unpublished.iter().take(EXPIRING_NAMED) {
                lines.push(format!(
                    "A stored review of outing {outing} is not published: run routes:sync."
                ));
            }
            for route in self.untaken.iter().take(EXPIRING_NAMED).filter(|_| !imports_off) {
                lines.push(format!(
                    "A correction of route {route} is not taken up: run routes:sync."
                ));
            }
        }
        if looking {
            if let Some(check) = &self.last_check
                && check.outcome == "refused"
            {
                lines.push(format!(
                    "The last check refused the source's file ({}). What is shown is as before.",
                    check.reason.as_deref().unwrap_or_default()
                ));
            }
            if self.failed_days >= 2 {
                lines.push(format!(
                    "Runs have failed on {} days since the source last answered ({}). Nothing public has changed: \
                     run routes:sync, and look the reason up in the runbook, \"8. A refused or failed file\".",
                    self.failed_days,
                    self.failed_reason.as_deref().unwrap_or("no reason")
                ));
            }
            let checked = self
                .last_check
                .as_ref()
                .map(|run| run.started_at)
                .or_else(|| head.filter(|_| generation.is_some()).map(|head| head.activated_at));
            if let Some(checked) = checked {
                let hours = (self.moment.as_second() - checked.as_second()) / 3600;
                if hours >= CHECK_OVERDUE_HOURS {
                    lines.push(format!(
                        "No run has had an answer about the source for {hours} hours, so two daily checks are \
                         missed: run routes:sync, and see that the daily check runs."
                    ));
                }
            }
            // Measured to the last check, not to now: nothing is known of the file since.
            if let (Some(since), Some(check)) = (self.file_since, &self.last_check) {
                let days = (check.started_at.as_second() - since.as_second()) / 86_400;
                if days >= SOURCE_UNCHANGED_DAYS {
                    lines.push(format!(
                        "The source's file had been the same for {days} days at the last check, since {}, though \
                         Kartverket publishes weekly: look into it. Nothing is withdrawn for it.",
                        day(since)
                    ));
                }
            }
        }
        let today = day(self.moment).to_string();
        // Closed, nobody can follow anything: a review that runs out is a fact then. Under a pin it still can, and
        // the work of a new review can be done, though it is not shown yet.
        let asking: Vec<&Expiring> = self.expiring.iter().filter(|review| review.asks && !closed).collect();
        let shown_once = if pinned {
            " A new review is shown only once the pin of the rollback is lifted."
        } else {
            ""
        };
        for review in asking.iter().take(EXPIRING_NAMED) {
            let ran_out = review.recheck_on <= today;
            lines.push(format!(
                "The review of {} {}: {}{shown_once}",
                outing_named(review),
                if ran_out {
                    format!("ran out on {}", review.recheck_on)
                } else {
                    format!("runs out on {}", review.recheck_on)
                },
                match (ran_out, pinned) {
                    (true, false) => "it cannot be followed until it is reviewed again.",
                    (true, true) => "it cannot be followed.",
                    (false, _) => "review it again before that day.",
                }
            ));
        }
        if let Some(more) = asking.len().checked_sub(EXPIRING_NAMED).filter(|more| *more > 0) {
            lines.push(format!("{more} more reviews run out: routes:outings lists them."));
        }
        if let Some(room) = room
            && room.free_bytes < MIN_FREE_BYTES
        {
            lines.push(format!(
                "Only {} MiB are free where downloads go, and a run needs {} MiB.",
                room.free_bytes >> 20,
                MIN_FREE_BYTES >> 20
            ));
        }
        if self.tiles_missing {
            lines.push("The map has no paths of this version for what is published: run routes:tiles.".to_owned());
        }

        lines
    }
}

/// An outing by its public id, and by what the page calls it when that is anything.
fn outing_named(review: &Expiring) -> String {
    match (&review.name, &review.number) {
        (None, None) => format!("outing {}", review.outing),
        (name, number) => format!(
            "outing {} ({})",
            review.outing,
            called(name.as_deref(), number.as_deref())
        ),
    }
}

/// Whether the database has the catalogue's tables. The newest of them stands for them all: without it, the migrations
/// have not run here, or not since the last upgrade.
pub async fn migrated() -> laravel::Result<bool> {
    Ok(db::query!("SELECT to_regclass('route_switch_events') IS NOT NULL")
        .scalar::<bool>()
        .await?
        .unwrap_or_default())
}

/// Reads [`Status`], with the outings' days counted from `moment`.
pub async fn status(moment: Timestamp) -> laravel::Result<Status> {
    let head = head().await?;
    let shown = active(moment).await?;
    let previous = match &head {
        Some(head) => previous_good(head).await?.and_then(|previous| previous.generation_id),
        None => None,
    };
    // Pruning may have taken it since: a rollback would say `generation_missing`.
    let previous = db::query!("SELECT id FROM route_generations WHERE id = {previous}")
        .scalar::<i64>()
        .await?;
    let served = head.as_ref().and_then(|head| head.generation_id);
    let last_check = run(&ANSWERED).await?;
    let waiting = told_of(last_check.as_ref(), served).await?;
    let candidate = match &waiting {
        Some(waiting) => Some(waiting.clone()),
        None => db::query!(
            "SELECT c.generation_id, array_to_string(c.refusals, ' ') AS refusals,
                    array_to_string(c.holds, ' ') AS holds
               FROM route_candidates c
               JOIN route_generations g ON g.id = c.generation_id
              WHERE g.source = {SOURCE} AND c.assessed_at IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM route_publications p WHERE p.generation_id = c.generation_id)
              ORDER BY c.generation_id DESC LIMIT 1"
        )
        .select_as::<Candidate>()
        .await?
        .pop(),
    };
    let pinned_by = match head.as_ref().is_some_and(|head| head.pinned) {
        // Closing and reopening add publications of their own, which keep the pin.
        true => db::query!(
            "SELECT reference, activated_at AS made_at FROM route_publications
              WHERE source = {SOURCE} AND kind = 'rolled_back' ORDER BY id DESC LIMIT 1"
        )
        .select_as::<Off>()
        .await?
        .pop(),
        false => None,
    };
    let activities = db::query!(
        "SELECT activity, count(*) AS routes FROM route_summaries
          WHERE generation_id = {served} AND label <> 'unnamed' AND crossing IS DISTINCT FROM 'all'
          GROUP BY activity ORDER BY activity"
    )
    .select()
    .await?
    .iter()
    .map(|row| Ok((row.try_get(0)?, row.try_get(1)?)))
    .collect::<laravel::Result<_>>()?;
    let paths = db::query!("SELECT count(*) FROM route_summaries WHERE generation_id = {served} AND label = 'unnamed'")
        .scalar::<i64>()
        .await?
        .unwrap_or_default();
    let withdrawn = db::query!(
        "SELECT count(*) FROM route_published_identities p
          WHERE NOT EXISTS (SELECT 1 FROM route_groups g
                             WHERE g.generation_id = {served} AND g.identity_id = p.identity_id)"
    )
    .scalar::<i64>()
    .await?
    .unwrap_or_default();
    let today = day(moment);
    let ids = serde_json::to_string(head.as_ref().map_or(&[][..], Head::review_ids))?;
    let expiring = db::query!(
        "SELECT o.public_id AS outing,
                CASE WHEN s.group_id IS NOT NULL THEN s.name ELSE c.name END AS name, s.number,
                r.recheck_on::text AS recheck_on,
                c.review_id IS NOT NULL AND c.lapse IS NULL
                AND NOT coalesce((SELECT e.kind = 'suspended' FROM route_outing_events e
                                   WHERE e.outing_id = o.id ORDER BY e.id DESC LIMIT 1), false)
                AND NOT EXISTS (SELECT 1 FROM route_reviews n
                                 WHERE n.outing_id = r.outing_id AND n.version > r.version) AS asks
           FROM jsonb_array_elements_text({ids}::jsonb) AS listed (id)
           JOIN route_reviews r ON r.id = listed.id::bigint
           JOIN route_outings o ON o.id = r.outing_id
           LEFT JOIN route_outing_outcomes c ON c.generation_id = {served} AND c.review_id = r.id
           LEFT JOIN route_groups g ON g.generation_id = {served} AND g.identity_id = o.identity_id
           LEFT JOIN route_summaries s ON s.generation_id = g.generation_id AND s.group_id = g.id
          WHERE r.recheck_on <={today}::date + {EXPIRING_DAYS}::integer
          ORDER BY r.recheck_on, o.id"
    )
    .select_as::<Expiring>()
    .await?;
    // The last version of each outing's review that no publication has ever served.
    let unpublished = db::query!(
        "SELECT o.public_id
           FROM route_outings o
           JOIN LATERAL (SELECT id FROM route_reviews r WHERE r.outing_id = o.id ORDER BY r.version DESC LIMIT 1) r
                ON true
          WHERE NOT EXISTS (SELECT 1 FROM route_publications p
                             WHERE p.source = {SOURCE} AND r.id = ANY(p.review_ids))
          ORDER BY o.id"
    )
    .select_as::<Uuid>()
    .await?;
    // Standing corrections that no candidate compared with what is shown has heard of: by the count of what had been
    // said against it when the candidate was staged.
    let untaken = db::query!(
        "SELECT DISTINCT i.public_id
           FROM route_corrections_standing({served}) c
           JOIN route_groups g ON g.generation_id = {served} AND g.family = c.family AND g.key_hash = c.key_hash
           JOIN route_identities i ON i.id = g.identity_id
          WHERE NOT EXISTS (
                SELECT 1 FROM route_candidates k JOIN route_generations n ON n.id = k.generation_id
                 WHERE n.baseline_id = {served}
                   AND k.answers_seen >=
                       (SELECT count(*) FROM route_identity_questions q
                          JOIN route_identity_answers a ON a.question_id = q.id
                         WHERE q.baseline_id = {served} AND a.id <= c.id)
                     + (SELECT count(*) FROM route_identity_corrections x
                         WHERE x.baseline_id = {served} AND x.id <= c.id))
          ORDER BY i.public_id"
    )
    .select_as::<Uuid>()
    .await?;
    let followable: Vec<i64> = shown
        .iter()
        .flat_map(|shown| &shown.reviews)
        .filter(|review| review.eligibility.is_ok())
        .map(|review| review.review_id)
        .collect();
    let (failed_days, failed_reason) = failed_days().await?;
    let tiles_missing = match shown.as_ref() {
        Some(shown) => {
            let generation = shown.generation_id;
            db::query!(
                "SELECT count(*) FROM route_tile_sets
                  WHERE generation_id = {generation} AND version = {TILES_VERSION}"
            )
            .scalar::<i64>()
            .await?
                != Some(1)
        }
        None => false,
    };
    let published = head.as_ref().filter(|head| head.generation_id.is_some());
    let rules = match published.map(|head| (head.parser_version, head.derivation_version)) {
        None | Some((Some(PARSER_VERSION), Some(DERIVATION_VERSION))) => Rules::Current,
        Some((Some(parser), Some(derivation))) if is_readable(parser, derivation) => Rules::Older,
        Some(_) => Rules::Unreadable,
    };
    let database = db::query!("SELECT current_database()::text")
        .scalar::<String>()
        .await?
        .unwrap_or_default();
    let file_since = file_since().await?;

    Ok(Status {
        moment,
        database,
        environment: laravel::config().app.env.as_str().to_owned(),
        imports_off: switches::off(Switch::Imports).await?,
        follow_off: switches::off(Switch::Follow).await?,
        coverage: coverage(served, &followable).await?,
        rejected: db::query!("SELECT rejected_count::bigint FROM route_generations WHERE id = {served}")
            .scalar::<i64>()
            .await?
            .unwrap_or_default(),
        refused_runs: db::query!(
            "SELECT count(*) FROM route_sync_runs
              WHERE source = {SOURCE} AND outcome = 'refused' AND started_at > {moment} - interval '30 days'"
        )
        .scalar::<i64>()
        .await?
        .unwrap_or_default(),
        failed_days,
        failed_reason,
        last_staging: db::query!(
            "SELECT started_at, finished_at, archive_bytes FROM route_import_attempts
              WHERE source = {SOURCE} AND outcome = 'staged' ORDER BY id DESC LIMIT 1"
        )
        .select_as::<Staging>()
        .await?
        .pop(),
        file_since,
        returning: unless_held(returning().await?, waiting.as_ref()),
        waiting,
        unpublished,
        untaken,
        tiles_missing,
        rules,
        groundless: without_ground().await?,
        suspended_routes: suspended_routes().await?,
        head,
        shown,
        pinned_by,
        previous,
        set_aside: set_aside().await?,
        corrections: match &candidate {
            Some(candidate) => told(candidate.generation_id).await?,
            None => Vec::new(),
        },
        candidate,
        activities,
        paths,
        withdrawn,
        expiring,
        last_run: run(&[
            "running",
            "published",
            "unchanged",
            "held",
            "pinned",
            "closed",
            "refused",
            "failed",
        ])
        .await?,
        last_check,
    })
}

/// The candidate the newest check told of, with what holds it. **Also one that was published before**: a run takes up
/// a generation that was rolled back from, and may hold it. It waits for nobody when it is what is shown, when it has
/// been published since that run, or when a later check passed it over: the source has what is shown again, or a
/// file that is refused, and no run would take it up.
async fn told_of(last_check: Option<&Run>, served: Option<i64>) -> laravel::Result<Option<Candidate>> {
    let told = last_check
        .filter(|run| matches!(run.outcome.as_str(), "held" | "pinned"))
        .and_then(|run| Some((run.generation_id?, run.finished_at.unwrap_or(run.started_at))));
    let Some((generation, told_at)) = told.filter(|(generation, _)| Some(*generation) != served) else {
        return Ok(None);
    };

    Ok(db::query!(
        "SELECT generation_id, array_to_string(refusals, ' ') AS refusals, array_to_string(holds, ' ') AS holds
           FROM route_candidates c
          WHERE generation_id = {generation} AND cardinality(refusals) = 0
            AND NOT EXISTS (SELECT 1 FROM route_publications p
                             WHERE p.generation_id = c.generation_id AND p.kind = 'published'
                               AND p.activated_at >= {told_at})"
    )
    .select_as::<Candidate>()
    .await?
    .pop())
}

/// Since when the source has had the file it had at the last check. **The present unbroken stretch** of checks that
/// saw it: a file that went and came back counts from when it came back. A check that names a generation saw that
/// generation's file, staged then or before; one that names none found that the source has what was shown then.
async fn file_since() -> laravel::Result<Option<Timestamp>> {
    Ok(db::query!(
        "WITH seen AS (
             SELECT r.id, r.started_at,
                    CASE WHEN r.generation_id IS NULL
                         THEN (SELECT p.sha256 FROM route_publications p
                                WHERE p.source = r.source
                                  AND p.activated_at <= coalesce(r.finished_at, r.started_at)
                                ORDER BY p.id DESC LIMIT 1)
                         -- Its staging is kept when the generation has been removed.
                         ELSE coalesce(
                              (SELECT g.sha256 FROM route_generations g WHERE g.id = r.generation_id),
                              (SELECT a.sha256 FROM route_import_attempts a
                                WHERE a.generation_id = r.generation_id LIMIT 1))
                    END AS sha256
               FROM route_sync_runs r
              WHERE r.source = {SOURCE} AND r.outcome IN ('published', 'unchanged', 'held', 'pinned', 'refused')),
         present AS (SELECT sha256 FROM seen ORDER BY id DESC LIMIT 1)
         SELECT min(s.started_at) FROM seen s, present n
          WHERE s.sha256 = n.sha256
            AND s.id > coalesce((SELECT max(o.id) FROM seen o, present m WHERE o.sha256 <> m.sha256), 0)"
    )
    .scalar::<Option<Timestamp>>()
    .await?
    .flatten())
}

async fn coverage(served: Option<i64>, followable: &[i64]) -> laravel::Result<Coverage> {
    let Some(lines) = db::query!(
        "SELECT coalesce(sum(ST_Length(line_source)), 0)::float8 / 1000,
                count(DISTINCT (floor(ST_X(ST_StartPoint(line_source)) / {CELL_METRES}::float8),
                                floor(ST_Y(ST_StartPoint(line_source)) / {CELL_METRES}::float8)))
           FROM route_features f
          WHERE generation_id = {served}
            AND EXISTS (SELECT 1 FROM route_edges e
                         WHERE e.generation_id = f.generation_id AND e.feature_id = f.id)"
    )
    .select_one()
    .await?
    else {
        return Ok(Coverage::default());
    };
    let ids = serde_json::to_string(followable)?;

    Ok(Coverage {
        kilometres: lines.try_get(0)?,
        squares: lines.try_get(1)?,
        routes: db::query!(
            "SELECT count(*) FROM route_summaries
              WHERE generation_id = {served} AND label <> 'unnamed' AND crossing IS DISTINCT FROM 'all'"
        )
        .scalar::<i64>()
        .await?
        .unwrap_or_default(),
        followable: db::query!(
            "SELECT count(DISTINCT o.identity_id) FROM jsonb_array_elements_text({ids}::jsonb) AS listed (id)
               JOIN route_reviews r ON r.id = listed.id::bigint
               JOIN route_outings o ON o.id = r.outing_id
              WHERE NOT EXISTS (SELECT 1 FROM route_groups g
                                  JOIN route_summaries s ON s.generation_id = g.generation_id AND s.group_id = g.id
                                 WHERE g.generation_id = {served} AND g.identity_id = o.identity_id
                                   AND s.label = 'unnamed')"
        )
        .scalar::<i64>()
        .await?
        .unwrap_or_default(),
    })
}

/// On how many days in Norway a run has failed since the last answer about the source, and why the newest did. Two
/// runs of one bad hour are one day.
async fn failed_days() -> laravel::Result<(usize, Option<String>)> {
    let runs = db::query!(
        "SELECT outcome, reason, generation_id, started_at, finished_at FROM route_sync_runs
          WHERE source = {SOURCE} AND outcome = 'failed'
            AND id > coalesce((SELECT max(id) FROM route_sync_runs
                                WHERE source = {SOURCE}
                                  AND outcome IN ('published', 'unchanged', 'held', 'pinned', 'refused')), 0)
          ORDER BY id DESC"
    )
    .select_as::<Run>()
    .await?;
    let days: BTreeSet<String> = runs.iter().map(|run| day(run.started_at).to_string()).collect();

    Ok((days.len(), runs.first().and_then(|run| run.reason.clone())))
}

async fn run(outcomes: &[&str]) -> laravel::Result<Option<Run>> {
    let outcomes = serde_json::to_string(outcomes)?;
    let run = db::query!(
        "SELECT outcome, reason, generation_id, started_at, finished_at FROM route_sync_runs
          WHERE source = {SOURCE}
            AND outcome IN (SELECT jsonb_array_elements_text({outcomes}::jsonb))
          ORDER BY id DESC LIMIT 1"
    )
    .select_as::<Run>()
    .await?
    .pop();

    Ok(run)
}

impl Display for Status {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        writeln!(out, "catalogue")?;
        writeln!(out, "  database     {}, APP_ENV {}", self.database, self.environment)?;
        match &self.head {
            None => writeln!(out, "  state        nothing published")?,
            Some(head) => {
                let state = match (head.is_closed(), &self.shown) {
                    (true, _) => "closed",
                    // Closed and reopened before there was anything to show.
                    (false, None) if head.generation_id.is_none() => "nothing published",
                    (false, None) => "not readable by this version",
                    (false, Some(_)) if head.pinned => "pinned",
                    (false, Some(_)) => "published",
                };
                writeln!(out, "  state        {state}")?;
                writeln!(out, "  sequence     {}", head.sequence)?;
                writeln!(out, "  last change  {} at {}", head.kind, head.activated_at)?;
                writeln!(out, "  reference    {}", head.reference)?;
                if let Some(generation) = head.generation_id {
                    writeln!(out, "  generation   {generation}")?;
                }
                if let Some(updated) = &head.source_updated {
                    writeln!(out, "  source made  {updated}")?;
                }
                // A note among the facts: of a closed one, `held_back` says it.
                if self.rules == Rules::Older && !head.is_closed() {
                    let fetching = match self.imports_off {
                        Some(_) => "routes:imports on, then ",
                        None => "",
                    };
                    let next = if head.pinned {
                        "a rollback holds it, which is no reason to lift it".to_owned()
                    } else {
                        format!("run {fetching}routes:sync when you can")
                    };
                    writeln!(
                        out,
                        "  rules        made by older rules than this program's and is shown: {next}."
                    )?;
                }
            }
        }
        if let Some(previous) = self.previous {
            writeln!(out, "  previous     {previous}")?;
        }
        if let Some(returning) = &self.returning {
            let pinned = self.head.as_ref().is_some_and(|head| head.pinned);
            writeln!(out, "{}", returns(returning, pinned))?;
        }
        for &said in &self.set_aside {
            writeln!(out, "{}", aside(said))?;
        }
        if let Some(shown) = &self.shown {
            let followable = shown.reviews.iter().filter(|review| review.eligibility.is_ok()).count();
            write!(
                out,
                "  reviews      {} listed, {followable} followable",
                shown.reviews.len()
            )?;
            match &self.follow_off {
                Some(_) => writeln!(out, " by their reviews, none while Follow is off")?,
                None => writeln!(out)?,
            }
            writeln!(
                out,
                "  expiring     {} within {EXPIRING_DAYS} days or past",
                self.expiring.len()
            )?;
            let coverage = self.coverage;
            writeln!(
                out,
                "  coverage     {:.0} km of line in {} squares of 100 km",
                coverage.kilometres, coverage.squares
            )?;
            writeln!(
                out,
                "  reviewed     {} of {} routes have an outing that may be followed",
                coverage.followable, coverage.routes
            )?;
        }
        for (activity, routes) in &self.activities {
            writeln!(out, "  {activity:<12} {routes}")?;
        }
        if self.shown.is_some() {
            writeln!(out, "  paths        {}", self.paths)?;
        }
        writeln!(out, "  withdrawn    {}", self.withdrawn)?;
        writeln!(
            out,
            "  rejected     {} features left out of what is shown, {} runs refused in 30 days",
            self.rejected, self.refused_runs
        )?;
        for outing in self.unpublished.iter().take(EXPIRING_NAMED) {
            writeln!(out, "  not synced   review of outing {outing}")?;
        }
        for route in self.untaken.iter().take(EXPIRING_NAMED) {
            writeln!(out, "  not synced   correction of route {route}")?;
        }
        if let Some(candidate) = &self.candidate {
            writeln!(out, "  candidate    {}", candidate.generation_id)?;
            for (label, reasons) in [("refused for", &candidate.refusals), ("held for", &candidate.holds)] {
                reasons
                    .split_whitespace()
                    .try_for_each(|reason| writeln!(out, "  {label:<12} {reason}"))?;
            }
        }
        for told in &self.corrections {
            writeln!(out, "{told}")?;
        }
        for (label, run) in [("last run", &self.last_run), ("last check", &self.last_check)] {
            if let Some(run) = run {
                write!(out, "  {label:<12} {} at {}", run.outcome, run.started_at)?;
                if let Some(finished) = run.finished_at {
                    write!(out, ", took {} s", finished.as_second() - run.started_at.as_second())?;
                }
                match &run.reason {
                    Some(reason) => writeln!(out, " ({reason})")?,
                    None => writeln!(out)?,
                }
            }
        }
        if let Some(staging) = &self.last_staging {
            write!(out, "  last file    staged at {}", staging.started_at)?;
            if let Some(finished) = staging.finished_at {
                write!(out, " in {} s", finished.as_second() - staging.started_at.as_second())?;
            }
            match staging.archive_bytes {
                Some(bytes) => writeln!(out, ", archive {} KiB", bytes >> 10)?,
                None => writeln!(out)?,
            }
        }

        Ok(())
    }
}
