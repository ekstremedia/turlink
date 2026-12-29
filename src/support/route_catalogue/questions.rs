//! What a person says about identity (`docs/route-catalogue.md`, "Identities"): answers to the questions of a
//! candidate, and the correction of an identity that is published. Neither changes a generation. Both count for the
//! next candidate staged against the same baseline, and a candidate staged before them is held.

use std::fmt::{self, Display, Formatter};

use laravel::db::{self, FromRow};
use laravel::str::Uuid;

use super::publish::{accountable, head};
use super::stage::{failure, hold_alone};
use super::{Failure, Reason, key};

/// A question about a route of a generation.
#[derive(Debug, FromRow)]
pub struct Question {
    pub id: i64,
    pub kind: String,
    /// The identity asked about.
    pub identity: Uuid,
    /// The route it is asked of, by the identity it has in the generation.
    pub route: Uuid,
    pub shared_features: i32,
    /// The last answer, or `None` when nobody has answered.
    pub same_route: Option<bool>,
}

impl Display for Question {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let answer = match self.same_route {
            None => "waiting",
            Some(true) => "yes",
            Some(false) => "no",
        };

        write!(
            out,
            "  {:<6} {:<19} route {} is identity {}? shared segments {}; {answer}",
            self.id, self.kind, self.route, self.identity, self.shared_features
        )
    }
}

/// The questions about a generation's routes, oldest first. A generation that is not there has none to tell of.
pub async fn questions(generation: i64) -> Result<Vec<Question>, Failure> {
    let there = db::query!("SELECT id FROM route_generations WHERE id = {generation}")
        .scalar::<i64>()
        .await
        .map_err(failure)?;
    if there.is_none() {
        return Err(Reason::GenerationMissing.into());
    }

    db::query!(
        "SELECT q.id, q.kind, asked.public_id AS identity, own.public_id AS route, q.shared_features,
                (SELECT a.same_route FROM route_identity_answers a
                  WHERE a.question_id = q.id ORDER BY a.id DESC LIMIT 1) AS same_route
           FROM route_generation_questions l
           JOIN route_identity_questions q ON q.id = l.question_id
           JOIN route_groups g ON g.generation_id = l.generation_id AND g.id = l.group_id
           JOIN route_identities asked ON asked.id = q.identity_id
           JOIN route_identities own ON own.id = g.identity_id
          WHERE l.generation_id = {generation}
          ORDER BY q.id"
    )
    .select_as::<Question>()
    .await
    .map_err(failure)
}

/// Answers a question. The last answer counts. **An answer that could count for nothing is refused**: it is about
/// one comparison, so the generation compared with must still be there, and be the active one once any is.
pub async fn answer(question: i64, same_route: bool, reference: &str) -> Result<(), Failure> {
    accountable(reference)?;

    db::transaction(async |_| {
        // Not between a candidate being held against the answers and being published.
        hold_alone().await?;
        let baseline = db::query!("SELECT baseline_id FROM route_identity_questions WHERE id = {question}")
            .scalar::<i64>()
            .await?
            .ok_or_else(|| Failure::from(Reason::QuestionMissing))?;
        let counts = match head().await?.and_then(|head| head.generation_id) {
            Some(active) => baseline == active,
            None => db::query!("SELECT id FROM route_generations WHERE id = {baseline}")
                .scalar::<i64>()
                .await?
                .is_some(),
        };
        if !counts {
            return Err(Failure::from(Reason::QuestionStale).into());
        }
        db::query!(
            "INSERT INTO route_identity_answers (question_id, same_route, reference)
             VALUES ({question}, {same_route}, {reference})"
        )
        .insert()
        .await?;

        Ok(())
    })
    .await
    .map_err(failure)
}

/// What a route of the active generation should have been known as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Correction {
    /// It is that published identity. The one it has takes back what was corrected.
    Is(Uuid),
    /// It is neither the one it has nor any that have been withdrawn as that route by now, but a route of its own.
    /// Withdrawn as that route is under its number and name, and for a real number that is one route under any name.
    Own,
}

/// Corrects the identity of the route that is published as `route`. **It replaces what was said of that route
/// before**, though every word is kept. A correction is of a key, so a stretch, which has none, is refused.
pub async fn correct(route: Uuid, correction: Correction, reference: &str) -> Result<(), Failure> {
    accountable(reference)?;

    db::transaction(async |_| {
        hold_alone().await?;
        let Some(baseline) = head().await?.and_then(|head| head.generation_id) else {
            return Err(Failure::from(Reason::NothingPublished).into());
        };
        let current = db::query!(
            "SELECT g.identity_id FROM route_identities i
               JOIN route_groups g ON g.identity_id = i.id AND g.generation_id = {baseline}
              WHERE i.public_id = {route}"
        )
        .scalar::<i64>()
        .await?
        .ok_or_else(|| Failure::from(Reason::RouteMissing))?;
        let is_stretch = db::query!(
            "SELECT count(*) FROM route_groups
              WHERE generation_id = {baseline} AND identity_id = {current} AND is_stretch"
        )
        .scalar::<i64>()
        .await?;
        if is_stretch.unwrap_or_default() > 0 {
            return Err(Failure::from(Reason::RouteWithoutKey).into());
        }
        let (identity, same_route) = match correction {
            Correction::Own => (current, false),
            Correction::Is(other) => {
                let other = db::query!(
                    "SELECT i.id FROM route_identities i
                       JOIN route_published_identities p ON p.identity_id = i.id
                      WHERE i.public_id = {other}"
                )
                .scalar::<i64>()
                .await?
                .ok_or_else(|| Failure::from(Reason::IdentityMissing))?;
                // Naming what it has says something only when there is a correction to take back.
                if other == current && !stands_corrected(baseline, current).await? {
                    return Err(Failure::from(Reason::IdentityUnchanged).into());
                }

                (other, true)
            }
        };
        let takes_back = same_route && identity == current;
        // A real number that is one route is that route under whatever name it has had.
        let alone = db::query!(
            "SELECT g.number_key FROM route_groups g
              WHERE g.generation_id = {baseline} AND g.identity_id = {current}
                AND 1 = (SELECT count(*) FROM route_groups o
                          WHERE o.generation_id = g.generation_id AND o.family = g.family
                            AND o.maintainer_key = g.maintainer_key AND o.number_key = g.number_key)"
        )
        .scalar::<String>()
        .await?
        .is_some_and(|number| !key::is_made_up(&number));
        // What an identity of its own is not is settled here, from what has been withdrawn as the route by now.
        db::query!(
            "INSERT INTO route_identity_corrections (baseline_id, identity_id, family, key_hash, maintainer_key,
                    number_key, name_key, same_route, denied, takes_back, reference)
             SELECT {baseline}::bigint, {identity}::bigint, g.family, g.key_hash, g.maintainer_key, g.number_key,
                    g.name_key, {same_route}::boolean,
                    CASE WHEN {same_route}::boolean THEN ARRAY[]::bigint[]
                         ELSE ARRAY(SELECT {current}::bigint
                                    UNION
                                    SELECT w.identity_id FROM route_withdrawn_before({baseline}) w
                                     WHERE w.family = g.family AND w.maintainer_key = g.maintainer_key
                                       AND w.number_key = g.number_key
                                       AND (w.name_key IS NOT DISTINCT FROM g.name_key OR {alone}::boolean)
                                       AND NOT w.is_stretch)
                     END,
                    {takes_back}::boolean, {reference}::text
               FROM route_groups g WHERE g.generation_id = {baseline} AND g.identity_id = {current}"
        )
        .insert()
        .await?;

        Ok(())
    })
    .await
    .map_err(failure)
}

/// What a standing correction came to in a candidate, for the person who looks at its hold: by public ids alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Told {
    /// The route that was corrected, by the identity it had when that was said.
    pub route: Uuid,
    pub said: Correction,
    /// **The identity of the candidate's route that the correction is of**, whatever it came to: the fact beside the
    /// judgement. `None` when there is no such route.
    pub here: Option<Uuid>,
    pub came: Came,
}

/// What became of the candidate's route that the correction is of: the one with the corrected route's number and
/// name, or for a name under made-up numbers the one that was compared with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Came {
    Followed,
    /// Followed, on a route that shares no segment with the one that was corrected.
    OtherGround,
    /// No route of the candidate is the corrected one.
    Missing,
    /// Not followed: the candidate was staged before it was said.
    Unheard,
    /// Not followed: something said later goes before it.
    Overruled,
    /// Not a route of its own: it has its identity through this question, whose last answer is yes. A yes goes before
    /// an `--own`, whichever was said first.
    Yes(i64),
    /// Not a route of its own: it has its identity through this question, and the no to it came after the candidate
    /// was staged.
    Stale(i64),
}

impl Display for Told {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        write!(out, "  {:<12} route {} is ", "correction", self.route)?;
        match self.said {
            Correction::Is(identity) => write!(out, "{identity}: ")?,
            Correction::Own => write!(out, "a route of its own: ")?,
        }
        if let Some(here) = self.here {
            write!(out, "here it is {here}, ")?;
        }
        match self.came {
            Came::Followed => write!(out, "followed"),
            Came::OtherGround => write!(
                out,
                "followed, but its number is on other ground than the route it was said about"
            ),
            Came::Missing => write!(out, "its route is not in the file"),
            Came::Unheard => write!(out, "not followed, it was said after this generation was staged"),
            Came::Overruled => write!(out, "not followed, something said later goes before it"),
            Came::Yes(question) => write!(
                out,
                "not followed: a yes goes before it, take it back with routes:answer {question} no"
            ),
            Came::Stale(question) => write!(
                out,
                "not followed, this generation was staged before the no to question {question}"
            ),
        }
    }
}

#[derive(FromRow)]
struct ToldRow {
    route: Uuid,
    /// The identity it was said to be, or `None` for one of its own.
    identity: Option<Uuid>,
    /// The identity of the route the correction is of, or `None` when there is none.
    now: Option<Uuid>,
    followed: bool,
    shares: bool,
    unheard: bool,
    /// Something has been published as the identity the number has.
    published: bool,
    /// The answered question the route's identity is that of, if it has one here, and its last answer.
    question: Option<i64>,
    yes: Option<bool>,
}

/// [`Told`] for every correction that stands against what the candidate was compared with, oldest first. A segment
/// is shared by the source's identifier or by its ground.
///
/// The route a correction is of is the one staging gave it: of a name under made-up numbers the route that was
/// compared with the corrected one, and no other.
pub async fn told(candidate: i64) -> laravel::Result<Vec<Told>> {
    // The corrected numbers that are real: such a one that is one route is followed under whatever name it has now.
    let numbers = db::query!(
        "SELECT DISTINCT c.number_key
           FROM route_generations g
          CROSS JOIN LATERAL route_corrections_standing(g.baseline_id) c
          WHERE g.id = {candidate}"
    )
    .select_as::<String>()
    .await?;
    let real: Vec<String> = numbers.into_iter().filter(|number| !key::is_made_up(number)).collect();
    let real = serde_json::to_string(&real)?;
    let rows = db::query!(
        "WITH standing AS (
             SELECT g.baseline_id, coalesce(k.answers_seen, 0) AS answers_seen, c.id, c.family, c.key_hash,
                    c.same_route, array_agg(c.identity_id) AS identities
               FROM route_generations g
               LEFT JOIN route_candidates k ON k.generation_id = g.id
              CROSS JOIN LATERAL route_corrections_standing(g.baseline_id) c
              WHERE g.id = {candidate}
              GROUP BY 1, 2, 3, 4, 5, 6)
         SELECT asked.public_id AS route, said.public_id AS identity, own.public_id AS now,
                coalesce((g.identity_id = ANY (s.identities)) = s.same_route, false) AS followed,
                EXISTS (SELECT 1
                          FROM (SELECT f.identity_hash, f.line_hash FROM route_edges e
                                  JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
                                 WHERE e.generation_id = g.generation_id AND e.group_id = g.id) has
                          JOIN (SELECT f.identity_hash, f.line_hash FROM route_edges e
                                  JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
                                 WHERE e.generation_id = was.generation_id AND e.group_id = was.id) had
                            ON has.identity_hash = had.identity_hash OR has.line_hash = had.line_hash) AS shares,
                (SELECT count(*) FROM route_identity_questions q
                   JOIN route_identity_answers a ON a.question_id = q.id
                  WHERE q.baseline_id = s.baseline_id AND a.id <= s.id)
              + (SELECT count(*) FROM route_identity_corrections x
                  WHERE x.baseline_id = s.baseline_id AND x.id <= s.id) > s.answers_seen AS unheard,
                EXISTS (SELECT 1 FROM route_published_identities p WHERE p.identity_id = g.identity_id) AS published,
                asked_here.id AS question, asked_here.yes
           FROM standing s
           JOIN route_groups was
             ON was.generation_id = s.baseline_id AND was.family = s.family AND was.key_hash = s.key_hash
           JOIN route_identities asked ON asked.id = was.identity_id
           LEFT JOIN route_identities said ON s.same_route AND said.id = s.identities[1]
           LEFT JOIN route_groups g
             ON g.generation_id = {candidate} AND g.family = s.family
            AND CASE
                -- A name under a made-up number: by the pairing that staging made, and nothing else.
                WHEN was.name_key IS NOT NULL
                     AND was.number_key NOT IN (SELECT jsonb_array_elements_text({real}::jsonb))
                THEN g.compared_identity_id = was.identity_id
                ELSE g.key_hash = s.key_hash
                     OR (was.number_key IN (SELECT jsonb_array_elements_text({real}::jsonb))
                         AND g.maintainer_key = was.maintainer_key AND g.number_key = was.number_key
                         AND NOT g.is_stretch AND NOT was.is_stretch
                         AND 1 = (SELECT count(*) FROM route_groups o
                                   WHERE o.generation_id = g.generation_id AND o.family = g.family
                                     AND o.maintainer_key = g.maintainer_key AND o.number_key = g.number_key)
                         AND 1 = (SELECT count(*) FROM route_groups o
                                   WHERE o.generation_id = was.generation_id AND o.family = was.family
                                     AND o.maintainer_key = was.maintainer_key AND o.number_key = was.number_key))
                END
           LEFT JOIN route_identities own ON own.id = g.identity_id
           LEFT JOIN LATERAL (
                SELECT q.id, a.same_route AS yes
                  FROM route_generation_questions l
                  JOIN route_identity_questions q ON q.id = l.question_id
                  JOIN LATERAL (SELECT id, same_route FROM route_identity_answers
                                 WHERE question_id = q.id ORDER BY id DESC LIMIT 1) a ON true
                 WHERE l.generation_id = g.generation_id AND l.group_id = g.id AND q.identity_id = g.identity_id
                 ORDER BY a.same_route DESC, a.id DESC
                 LIMIT 1) asked_here ON true
          ORDER BY s.id"
    )
    .select_as::<ToldRow>()
    .await?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let said = row.identity.map_or(Correction::Own, Correction::Is);
            // For an `--own`, to have an identity that is not denied is not yet to be a route of its own. One that was
            // asked about is a published one. And what was staged before the word was said may have any published
            // one, by an earlier word: only an identity that nothing was published as is then surely its own.
            let asked = (said == Correction::Own).then_some(row.question.zip(row.yes)).flatten();
            let by_luck = said == Correction::Own && row.unheard && row.published;
            let came = match (row.now, asked) {
                (None, _) => Came::Missing,
                (Some(_), Some((question, true))) => Came::Yes(question),
                (Some(_), Some((question, false))) => Came::Stale(question),
                (Some(_), None) if by_luck => Came::Unheard,
                (Some(_), None) if row.followed && row.shares => Came::Followed,
                (Some(_), None) if row.followed => Came::OtherGround,
                (Some(_), None) if row.unheard => Came::Unheard,
                (Some(_), None) => Came::Overruled,
            };

            Told {
                route: row.route,
                said,
                here: row.now,
                came,
            }
        })
        .collect())
}

/// Whether something that was said of the route that `identity` names still stands.
async fn stands_corrected(baseline: i64, identity: i64) -> laravel::Result<bool> {
    let standing = db::query!(
        "SELECT count(*) FROM route_corrections_standing({baseline}) c
           JOIN route_groups g
             ON g.generation_id = {baseline} AND g.family = c.family AND g.key_hash = c.key_hash
          WHERE g.identity_id = {identity}"
    )
    .scalar::<i64>()
    .await?;

    Ok(standing.unwrap_or_default() > 0)
}
