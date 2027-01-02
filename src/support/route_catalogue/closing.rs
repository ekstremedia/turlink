//! What a suspension closes (`docs/route-catalogue.md`, "Reviewed outings"), of an outing or of a marked route: **it
//! holds until it is lifted, whatever happens to what was suspended.** It is asked of the suspensions themselves and
//! never of what a publication serves, so that a review that lapsed, ran out, was replaced or was left out, or a route
//! that is now called another thing, opens nothing.
//!
//! The ground is kept: of every version of an outing's review (`route_review_ground`), and of the segments a marked
//! route had when it was suspended (`route_suspension_ground`). What is over it in a generation is
//! `route_ground_closes`, **one rule for both**, as the newest migration that states it has it: a segment is found by
//! its identity unless its line there no longer covers where it was, within 30 m. Closed are the routes over a found
//! one and over whatever lies on exactly the same line; everything within 30 m of an end a found one no longer reaches;
//! and everything within 30 m of where one that is not found was.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{self, Display, Formatter};

use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use super::SOURCE;
use super::outings::{self, Unfit};
use super::publish;
use super::review::{Code, is_reference};

/// What closes a route: a suspended outing, or a marked route that is suspended itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Closer {
    Outing(Uuid),
    Route(Uuid),
}

impl Closer {
    /// The one that a command named: an outing's id or a marked route's. The command's arguments let exactly one through.
    pub fn named(outing: Option<Uuid>, route: Option<Uuid>) -> Option<Self> {
        outing.map(Self::Outing).or(route.map(Self::Route))
    }

    fn new(is_route: bool, id: Uuid) -> Self {
        if is_route { Self::Route(id) } else { Self::Outing(id) }
    }
}

impl Display for Closer {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        match self {
            Self::Outing(id) => write!(out, "outing {id}"),
            Self::Route(id) => write!(out, "route {id}"),
        }
    }
}

/// The routes of a generation, by number, that are closed, each with the suspensions that close it. **What is closed
/// for a while is closed by whichever way it is followed.** Those are the routes over the ground of each suspension
/// (`route_ground_closes`), and the suspended route itself or the suspended outing's own route.
///
/// One statement over the suspensions: what takes geometry was worked out when it came about ([`work_out`]), and is
/// worked out here only where that has not happened.
pub(crate) async fn closed_in_part(generation: i64) -> laravel::Result<BTreeMap<i32, BTreeSet<Closer>>> {
    let rows = db::query!(
        "WITH held AS MATERIALIZED (
             SELECT false AS is_route, o.public_id AS closer, o.identity_id, r.id AS review_id,
                    NULL::bigint AS suspension_id
               FROM route_outings o
               JOIN route_reviews r ON r.outing_id = o.id
              WHERE (SELECT e.kind FROM route_outing_events e WHERE e.outing_id = o.id ORDER BY e.id DESC LIMIT 1)
                    = 'suspended'
              UNION ALL
             SELECT true, i.public_id, s.identity_id, NULL::bigint, s.id
               FROM route_suspensions_held s
               JOIN route_identities i ON i.id = s.identity_id
         )
         SELECT u.group_id, held.is_route, held.closer
           FROM held
           LEFT JOIN route_review_closures c ON c.generation_id = {generation} AND c.review_id = held.review_id
           LEFT JOIN route_suspension_closures k
             ON k.generation_id = {generation} AND k.suspension_id = held.suspension_id
          CROSS JOIN LATERAL unnest(coalesce(c.group_ids, k.group_ids,
                     route_ground_closes({generation}, held.review_id, held.suspension_id))) AS u (group_id)
          UNION
         SELECT g.id, held.is_route, held.closer
           FROM held
           JOIN route_groups g ON g.generation_id = {generation} AND g.identity_id = held.identity_id"
    )
    .select_as::<(i32, bool, Uuid)>()
    .await?;

    let mut closed: BTreeMap<i32, BTreeSet<Closer>> = BTreeMap::new();
    for (group, is_route, id) in rows {
        closed.entry(group).or_default().insert(Closer::new(is_route, id));
    }

    Ok(closed)
}

/// A route that is closed, as the operator is told of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ClosedRoute {
    pub route: Uuid,
    pub name: Option<String>,
    /// The number it is called by when it has no name.
    pub number: Option<String>,
}

/// [`closed_in_part`] the other way round: what each suspension closes of a generation, by public ids.
pub(super) async fn closes(generation: i64) -> laravel::Result<BTreeMap<Closer, Vec<ClosedRoute>>> {
    let closed = closed_in_part(generation).await?;
    let groups = serde_json::to_string(&closed.keys().collect::<Vec<_>>())?;
    let routes = db::query!(
        "SELECT g.id, i.public_id, s.name, s.number
           FROM route_groups g
           JOIN route_identities i ON i.id = g.identity_id
           LEFT JOIN route_summaries s ON s.generation_id = g.generation_id AND s.group_id = g.id
          WHERE g.generation_id = {generation}
            AND g.id IN (SELECT v::int FROM jsonb_array_elements_text({groups}::jsonb) AS t (v))
          ORDER BY i.public_id"
    )
    .select_as::<(i32, Uuid, Option<String>, Option<String>)>()
    .await?;

    let mut closes: BTreeMap<Closer, Vec<ClosedRoute>> = BTreeMap::new();
    for (group, route, name, number) in routes {
        for &closer in closed.get(&group).into_iter().flatten() {
            closes.entry(closer).or_default().push(ClosedRoute {
                route,
                name: name.clone(),
                number: number.clone(),
            });
        }
    }

    Ok(closes)
}

/// The suspended outings with a version of which no ground is kept: what only such a version went over is not closed.
/// The operator is told of them.
pub(super) async fn without_ground() -> laravel::Result<Vec<Uuid>> {
    db::query!(
        "SELECT o.public_id FROM route_outings o
          WHERE (SELECT e.kind FROM route_outing_events e WHERE e.outing_id = o.id ORDER BY e.id DESC LIMIT 1)
                = 'suspended'
            AND EXISTS (SELECT 1 FROM route_reviews r WHERE r.outing_id = o.id
                           AND NOT EXISTS (SELECT 1 FROM route_review_ground g WHERE g.review_id = r.id))
          ORDER BY o.public_id"
    )
    .select_as::<Uuid>()
    .await
}

/// Keeps what each suspension closes, in each derived generation where that is not kept. Called where something of it
/// can be new: a suspension, a generation that is judged, a review that is stored. It only spares [`closed_in_part`]
/// the work.
pub(super) async fn work_out() -> laravel::Result<()> {
    db::query!(
        "INSERT INTO route_review_closures (generation_id, review_id, group_ids)
         SELECT d.generation_id, r.id, route_ground_closes(d.generation_id, r.id, NULL)
           FROM route_derivations d
          CROSS JOIN route_outings o
           JOIN route_reviews r ON r.outing_id = o.id
          WHERE (SELECT e.kind FROM route_outing_events e WHERE e.outing_id = o.id ORDER BY e.id DESC LIMIT 1)
                = 'suspended'
            AND NOT EXISTS (SELECT 1 FROM route_review_closures c
                             WHERE c.generation_id = d.generation_id AND c.review_id = r.id)
         ON CONFLICT DO NOTHING"
    )
    .insert()
    .await?;
    db::query!(
        "INSERT INTO route_suspension_closures (generation_id, suspension_id, group_ids)
         SELECT d.generation_id, s.id, route_ground_closes(d.generation_id, NULL, s.id)
           FROM route_derivations d
          CROSS JOIN route_suspensions_held s
          WHERE NOT EXISTS (SELECT 1 FROM route_suspension_closures k
                             WHERE k.generation_id = d.generation_id AND k.suspension_id = s.id)
         ON CONFLICT DO NOTHING"
    )
    .insert()
    .await?;

    Ok(())
}

/// What suspending a marked route came to, for the operator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Suspension {
    /// It was suspended already, and nothing is added: what it closes is from then.
    Stood,
    Recorded {
        /// What is shown does not have it.
        is_withdrawn: bool,
        /// Some generation still told where it went. Without that only a route with its id is closed.
        has_ground: bool,
    },
}

/// Suspends a marked route in every generation at once, from the next read, as [`outings::suspend`] does an outing. It
/// waits for no import. `reference` says who decided and why, and is never served. The ground is that of every
/// generation that still has the route.
pub async fn suspend_route(route: Uuid, reference: &str) -> Result<Suspension, Unfit> {
    if !is_reference(reference) {
        return Err(Code::ReferenceInvalid.into());
    }

    let done = db::transaction(async |_| {
        let identity = locked(route).await?;
        if held(identity).await?.is_some() {
            return laravel::Result::Ok(Suspension::Stood);
        }
        let suspension = event(identity, "suspended", reference).await?;
        db::query!(
            "INSERT INTO route_suspension_ground (suspension_id, identity_hash, line)
             SELECT DISTINCT {suspension}::bigint, f.identity_hash, f.line_source
               FROM route_groups g
               JOIN route_edges e ON e.generation_id = g.generation_id AND e.group_id = g.id
               JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
              WHERE g.identity_id = {identity}"
        )
        .insert()
        .await?;
        let has_ground =
            db::query!("SELECT EXISTS (SELECT 1 FROM route_suspension_ground WHERE suspension_id = {suspension})")
                .scalar::<bool>()
                .await?
                == Some(true);
        let shown = publish::head().await?.and_then(|head| head.generation_id);
        let is_withdrawn = match shown {
            Some(generation) => {
                db::query!(
                    "SELECT EXISTS (SELECT 1 FROM route_groups
                                     WHERE generation_id = {generation} AND identity_id = {identity})"
                )
                .scalar::<bool>()
                .await?
                    != Some(true)
            }
            None => false,
        };

        Ok(Suspension::Recorded {
            is_withdrawn,
            has_ground,
        })
    })
    .await
    .map_err(Unfit::from)?;
    // After the suspension is recorded, which waits for nothing.
    outings::closing_worked_out().await;

    Ok(done)
}

/// Takes a route's suspension back. It opens what that suspension closed and nothing that another one still does.
/// Answers the other suspended routes over some of the same segments. Refused when there is none to lift.
pub async fn lift_route(route: Uuid, reference: &str) -> Result<Vec<SuspendedRoute>, Unfit> {
    if !is_reference(reference) {
        return Err(Code::ReferenceInvalid.into());
    }

    let lifted = db::transaction(async |_| {
        let identity = locked(route).await?;
        let lifted = held(identity).await?.ok_or_else(|| Unfit::from(Code::NotSuspended))?;
        event(identity, "lifted", reference).await?;

        laravel::Result::Ok(lifted)
    })
    .await
    .map_err(Unfit::from)?;
    let sharing = db::query!(
        "SELECT DISTINCT s.id
           FROM route_suspensions_held s
           JOIN route_suspension_ground theirs ON theirs.suspension_id = s.id
           JOIN route_suspension_ground own ON own.identity_hash = theirs.identity_hash
          WHERE own.suspension_id = {lifted}"
    )
    .select_as::<i64>()
    .await
    .map_err(Unfit::from)?;

    Ok(suspended_routes()
        .await
        .map_err(Unfit::from)?
        .into_iter()
        .filter(|other| sharing.contains(&other.suspension))
        .collect())
}

/// The identity of a route that there is or has been, held until the transaction ends, so that the last event is still
/// the last when one is added.
async fn locked(route: Uuid) -> laravel::Result<i64> {
    db::query!(
        "SELECT i.id FROM route_identities i
          WHERE i.public_id = {route}
            AND (EXISTS (SELECT 1 FROM route_published_identities p WHERE p.identity_id = i.id)
                 OR EXISTS (SELECT 1 FROM route_groups g WHERE g.identity_id = i.id))
            FOR NO KEY UPDATE"
    )
    .scalar::<i64>()
    .await?
    .ok_or_else(|| Unfit::from(Code::RouteMissing).into())
}

/// The suspension of a route that is not lifted.
async fn held(identity: i64) -> laravel::Result<Option<i64>> {
    db::query!("SELECT id FROM route_suspensions_held WHERE identity_id = {identity}")
        .scalar::<i64>()
        .await
}

async fn event(identity: i64, kind: &'static str, reference: &str) -> laravel::Result<i64> {
    db::query!(
        "INSERT INTO route_suspension_events (identity_id, kind, reference) VALUES ({identity}, {kind}, {reference}) RETURNING id"
    )
    .insert_returning_id()
    .await?
    .ok_or_else(|| Unfit::from(super::Failure::from(super::Reason::Database)).into())
}

/// A marked route that is suspended, as the operator is told of it.
#[derive(Debug, Clone, FromRow)]
pub struct SuspendedRoute {
    pub suspension: i64,
    pub route: Uuid,
    /// As what is shown calls it, or else the newest generation that still has it.
    pub name: Option<String>,
    pub number: Option<String>,
    pub reference: String,
    pub made_at: Timestamp,
    pub has_ground: bool,
}

/// Every marked route that is suspended, in the order they were.
pub(super) async fn suspended_routes() -> laravel::Result<Vec<SuspendedRoute>> {
    db::query!(
        "SELECT s.id AS suspension, i.public_id AS route, called.name, called.number, s.reference,
                s.recorded_at AS made_at,
                EXISTS (SELECT 1 FROM route_suspension_ground a WHERE a.suspension_id = s.id) AS has_ground
           FROM route_suspensions_held s
           JOIN route_identities i ON i.id = s.identity_id
           LEFT JOIN LATERAL (
                 SELECT m.name, m.number
                   FROM route_groups g
                   JOIN route_summaries m ON m.generation_id = g.generation_id AND m.group_id = g.id
                  WHERE g.identity_id = s.identity_id
                  ORDER BY g.generation_id IS NOT DISTINCT FROM (
                               SELECT p.generation_id FROM route_publication_pointer h
                                 JOIN route_publications p ON p.id = h.publication_id
                                WHERE h.source = {SOURCE}) DESC,
                           g.generation_id DESC
                  LIMIT 1) AS called ON true
          ORDER BY s.id"
    )
    .select_as::<SuspendedRoute>()
    .await
}
