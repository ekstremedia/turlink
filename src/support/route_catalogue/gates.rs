//! What stands between a candidate and publication (`docs/route-catalogue.md`, "Held and refused"): [`Refusal`]s,
//! which nothing overrides, and [`Hold`]s, which a person may override for that candidate and those reasons.
//!
//! Everything is measured in the database, the candidate against the generation that is **active**.

use std::fmt::{self, Display, Formatter};

use laravel::db::{self, FromRow};
use laravel::str::Uuid;

use super::derive::DERIVATION_VERSION;
use super::gml::Family;
use super::stage::{PARSER_VERSION, said_against};
use super::tiles::TILES_VERSION;

/// When a loss is large enough for a person to look at it. A count below its floor is small enough to halve by
/// ordinary editing, and says nothing.
#[derive(Debug, Clone)]
pub struct Gates {
    /// An activity with at least this many routes may lose this share of them.
    pub activity_floor: i64,
    pub activity_drop: f64,
    /// A family with at least this many segment memberships may lose this share of them.
    pub memberships_floor: i64,
    pub memberships_drop: f64,
    /// When at least this many routes of the active generation are gone, however many came instead, and they are
    /// more than this share of it. A generation that another parser read is held for any.
    pub withdrawals_floor: i64,
    pub withdrawals_share: f64,
    /// A cell of [`CELL_METRES`] with at least this many metres of route-held line may lose this share of them.
    pub region_floor_m: f64,
    pub region_drop: f64,
}

impl Default for Gates {
    fn default() -> Self {
        Self {
            activity_floor: 20,
            activity_drop: 0.10,
            memberships_floor: 100,
            memberships_drop: 0.10,
            withdrawals_floor: 20,
            withdrawals_share: 0.10,
            region_floor_m: 50_000.0,
            region_drop: 0.25,
        }
    }
}

/// The side of the squares of EPSG:25833 that coverage is measured in. A segment counts where it starts.
pub const CELL_METRES: f64 = 100_000.0;

/// A reason that a candidate can never be published for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// Features were rejected while it was read, so routes may be missing parts.
    IncompleteParse,
    FamilyMissing(&'static str),
    /// Nothing in it can be found.
    CatalogueEmpty,
    /// It is not derived by this version of the rules, or was read by another version of the parser.
    NotDerived,
    PreviewsMissing,
    /// Its map tiles are not made, or were by other rules than this version's.
    TilesMissing,
    /// It was compared with another generation than the active one, so its identities do not continue from that one.
    BaselineNotActive,
    /// A published identity is neither a route nor a tombstone of it.
    IdentitiesUnknown,
}

impl Display for Refusal {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        match self {
            Self::IncompleteParse => out.write_str("incomplete_parse"),
            Self::FamilyMissing(family) => write!(out, "family_missing:{family}"),
            Self::CatalogueEmpty => out.write_str("catalogue_empty"),
            Self::NotDerived => out.write_str("not_derived"),
            Self::PreviewsMissing => out.write_str("previews_missing"),
            Self::TilesMissing => out.write_str("tiles_missing"),
            Self::BaselineNotActive => out.write_str("baseline_not_active"),
            Self::IdentitiesUnknown => out.write_str("identities_unknown"),
        }
    }
}

/// A reason that a candidate waits for a person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Hold {
    FirstPublication,
    /// Questions of identity about its routes that nobody has answered.
    IdentityQuestions(i64),
    /// Answers that were yes and whose routes got another identity.
    YesNotApplied(i64),
    /// Answers and corrections given against its baseline since it was staged.
    AnswersAfterStaging(i64),
    /// Routes with a correction that stands against its baseline, whatever each came to
    /// ([`super::questions::told`]).
    Corrections(i64),
    ActivityDrop(String),
    MembershipsDrop(&'static str),
    Withdrawals(i64),
    /// The cell whose south-west corner is at this many [`CELL_METRES`] east and north.
    RegionDrop {
        east: i32,
        north: i32,
    },
    /// An outing that may be followed now would not be.
    ReviewLost(Uuid),
    /// The source says it was made before what has been accepted.
    OlderPublication,
}

impl Display for Hold {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        match self {
            Self::FirstPublication => out.write_str("first_publication"),
            Self::IdentityQuestions(count) => write!(out, "identity_questions={count}"),
            Self::YesNotApplied(count) => write!(out, "yes_not_applied={count}"),
            Self::AnswersAfterStaging(count) => write!(out, "answers_after_staging={count}"),
            Self::Corrections(count) => write!(out, "corrections={count}"),
            Self::ActivityDrop(activity) => write!(out, "activity_drop:{activity}"),
            Self::MembershipsDrop(family) => write!(out, "memberships_drop:{family}"),
            Self::Withdrawals(count) => write!(out, "withdrawals={count}"),
            Self::RegionDrop { east, north } => write!(out, "region_drop:{east}E{north}N"),
            Self::ReviewLost(outing) => write!(out, "review_lost:{outing}"),
            Self::OlderPublication => out.write_str("older_publication"),
        }
    }
}

/// What a candidate is held against.
#[derive(Debug, Default)]
pub struct Against {
    pub generation_id: i64,
    /// The outings that may be followed in the active publication now.
    pub followable: Vec<Uuid>,
    /// The newest time the source has given to anything that was accepted.
    pub source_updated: Option<String>,
}

/// Everything that stands against a candidate.
#[derive(Debug, Default)]
pub struct Assessment {
    pub refusals: Vec<Refusal>,
    pub holds: Vec<Hold>,
}

#[derive(FromRow)]
struct CandidateRow {
    baseline_id: Option<i64>,
    parser_version: i32,
    rejected_count: i32,
    derivation_version: Option<i32>,
    answers_seen: i64,
}

/// Holds a candidate against what is active. `against` is `None` when nothing has been published. Outings are
/// judged before: the caller settles them.
pub async fn assess(
    candidate: i64,
    against: Option<&Against>,
    source_updated: Option<&str>,
    gates: &Gates,
) -> laravel::Result<Assessment> {
    let Some(row) = db::query!(
        "SELECT g.baseline_id, g.parser_version, g.rejected_count, d.version AS derivation_version,
                coalesce(c.answers_seen, 0) AS answers_seen
           FROM route_generations g
           LEFT JOIN route_derivations d ON d.generation_id = g.id
           LEFT JOIN route_candidates c ON c.generation_id = g.id
          WHERE g.id = {candidate}"
    )
    .select_as::<CandidateRow>()
    .await?
    .pop() else {
        return Err(super::Failure::from(super::Reason::GenerationMissing).into());
    };

    let mut assessment = Assessment::default();
    refusals(candidate, &row, against, &mut assessment.refusals).await?;
    identity_holds(candidate, &row, &mut assessment.holds).await?;

    let Some(against) = against else {
        assessment.holds.insert(0, Hold::FirstPublication);

        return Ok(assessment);
    };
    loss_holds(candidate, against, gates, &mut assessment.holds).await?;
    let older = source_updated
        .zip(against.source_updated.as_deref())
        .is_some_and(|(candidate, accepted)| candidate < accepted);
    if older {
        assessment.holds.push(Hold::OlderPublication);
    }

    Ok(assessment)
}

async fn refusals(
    candidate: i64,
    row: &CandidateRow,
    against: Option<&Against>,
    refusals: &mut Vec<Refusal>,
) -> laravel::Result<()> {
    if row.rejected_count > 0 {
        refusals.push(Refusal::IncompleteParse);
    }
    let families = db::query!("SELECT DISTINCT family FROM route_groups WHERE generation_id = {candidate}")
        .select_as::<i16>()
        .await?;
    for family in Family::ALL {
        if !families.contains(&(family as i16)) {
            refusals.push(Refusal::FamilyMissing(family.name()));
        }
    }
    if row.parser_version != PARSER_VERSION || row.derivation_version != Some(DERIVATION_VERSION) {
        refusals.push(Refusal::NotDerived);
    } else {
        let (findable, without_preview) = (
            db::query!(
                "SELECT count(*) FROM route_summaries
                  WHERE generation_id = {candidate} AND label <> 'unnamed' AND crossing IS DISTINCT FROM 'all'"
            )
            .scalar::<i64>()
            .await?
            .unwrap_or_default(),
            db::query!(
                "SELECT count(*) FROM route_summaries s
                  WHERE s.generation_id = {candidate}
                    AND NOT EXISTS (SELECT 1 FROM route_previews p
                                     WHERE p.generation_id = s.generation_id AND p.group_id = s.group_id)"
            )
            .scalar::<i64>()
            .await?
            .unwrap_or_default(),
        );
        if findable == 0 {
            refusals.push(Refusal::CatalogueEmpty);
        }
        if without_preview > 0 {
            refusals.push(Refusal::PreviewsMissing);
        }
        let drawn = db::query!(
            "SELECT count(*) FROM route_tile_sets
              WHERE generation_id = {candidate} AND version = {TILES_VERSION}"
        )
        .scalar::<i64>()
        .await?;
        if drawn != Some(1) {
            refusals.push(Refusal::TilesMissing);
        }
    }
    // Before anything is published, no identity is final and there is nothing to continue from.
    if against.is_some_and(|against| row.baseline_id != Some(against.generation_id)) {
        refusals.push(Refusal::BaselineNotActive);
    }
    let unknown = db::query!(
        "SELECT count(*) FROM route_published_identities p
          WHERE NOT EXISTS (SELECT 1 FROM route_groups g
                             WHERE g.generation_id = {candidate} AND g.identity_id = p.identity_id)
            AND NOT EXISTS (SELECT 1 FROM route_tombstones t
                             WHERE t.generation_id = {candidate} AND t.identity_id = p.identity_id)"
    )
    .scalar::<i64>()
    .await?;
    if unknown.unwrap_or_default() > 0 {
        refusals.push(Refusal::IdentitiesUnknown);
    }

    Ok(())
}

/// The one row of a query of two counts.
async fn counts(query: db::Query<'_>) -> laravel::Result<(i64, i64)> {
    let Some(row) = query.select_one().await? else {
        return Ok((0, 0));
    };

    Ok((row.try_get(0)?, row.try_get(1)?))
}

/// What is unsettled about who is who. It holds a first publication too: publishing makes the identities final.
async fn identity_holds(candidate: i64, row: &CandidateRow, holds: &mut Vec<Hold>) -> laravel::Result<()> {
    let (waiting, unapplied) = counts(db::query!(
        "SELECT count(*) FILTER (WHERE a.same_route IS NULL),
                count(*) FILTER (WHERE a.same_route AND g.identity_id <> q.identity_id)
           FROM route_generation_questions l
           JOIN route_identity_questions q ON q.id = l.question_id
           JOIN route_groups g ON g.generation_id = l.generation_id AND g.id = l.group_id
           LEFT JOIN LATERAL (SELECT same_route FROM route_identity_answers a
                               WHERE a.question_id = q.id ORDER BY a.id DESC LIMIT 1) a ON true
          WHERE l.generation_id = {candidate}"
    ))
    .await?;
    if waiting > 0 {
        holds.push(Hold::IdentityQuestions(waiting));
    }
    if unapplied > 0 {
        holds.push(Hold::YesNotApplied(unapplied));
    }

    let Some(baseline) = row.baseline_id else {
        return Ok(());
    };
    // By baseline: an answer to a question the candidate does not link to counts too.
    let since = said_against(baseline).await? - row.answers_seen;
    if since > 0 {
        holds.push(Hold::AnswersAfterStaging(since));
    }
    // A correction finds its route by number, and what a number stands for changes. So none is published without a
    // person, who is told what each came to.
    let corrected = db::query!("SELECT count(DISTINCT (family, key_hash)) FROM route_corrections_standing({baseline})")
        .scalar::<i64>()
        .await?
        .unwrap_or_default();
    if corrected > 0 {
        holds.push(Hold::Corrections(corrected));
    }

    Ok(())
}

async fn loss_holds(candidate: i64, against: &Against, gates: &Gates, holds: &mut Vec<Hold>) -> laravel::Result<()> {
    let active = against.generation_id;
    let (floor, share) = (gates.activity_floor, gates.activity_drop);
    // What can be found: names may vanish and leave the ground, and then a path is all that is there.
    let activities = db::query!(
        "SELECT a.activity
           FROM (SELECT activity, count(*) AS routes FROM route_summaries
                  WHERE generation_id = {active} AND label <> 'unnamed' AND crossing IS DISTINCT FROM 'all'
                  GROUP BY activity) a
           LEFT JOIN (SELECT activity, count(*) AS routes FROM route_summaries
                       WHERE generation_id = {candidate} AND label <> 'unnamed' AND crossing IS DISTINCT FROM 'all'
                       GROUP BY activity) c
                  USING (activity)
          WHERE a.routes >= {floor} AND a.routes - coalesce(c.routes, 0) > a.routes * {share}::float8
          ORDER BY a.activity"
    )
    .select_as::<String>()
    .await?;
    holds.extend(activities.into_iter().map(Hold::ActivityDrop));

    let (floor, share) = (gates.memberships_floor, gates.memberships_drop);
    let memberships = db::query!(
        "WITH held AS (
             SELECT e.generation_id, g.family, count(*) AS segments
               FROM route_edges e
               JOIN route_groups g ON g.generation_id = e.generation_id AND g.id = e.group_id
              WHERE e.generation_id IN ({active}, {candidate})
              GROUP BY e.generation_id, g.family)
         SELECT a.family
           FROM held a
           LEFT JOIN held c ON c.generation_id = {candidate} AND c.family = a.family
          WHERE a.generation_id = {active} AND a.segments >= {floor}
            AND a.segments - coalesce(c.segments, 0) > a.segments * {share}::float8
          ORDER BY a.family"
    )
    .select_as::<i16>()
    .await?;
    for family in memberships {
        if let Some(family) = Family::ALL.into_iter().find(|known| *known as i16 == family) {
            holds.push(Hold::MembershipsDrop(family.name()));
        }
    }

    let (routes, gone) = counts(db::query!(
        "SELECT count(*),
                count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM route_groups c
                                                    WHERE c.generation_id = {candidate}
                                                      AND c.identity_id = a.identity_id))
           FROM route_groups a WHERE a.generation_id = {active}"
    ))
    .await?;
    // What another parser read told its routes apart by other rules, so none of its identities goes on: a person is
    // told of that whatever the count.
    let other_rules =
        db::query!("SELECT parser_version <> {PARSER_VERSION} FROM route_generations WHERE id = {active}")
            .scalar::<bool>()
            .await?
            .unwrap_or_default();
    let is_large = gone >= gates.withdrawals_floor && gone as f64 > routes as f64 * gates.withdrawals_share;
    if gone > 0 && (other_rules || is_large) {
        holds.push(Hold::Withdrawals(gone));
    }

    region_holds(candidate, active, gates, holds).await?;

    for outing in &against.followable {
        let kept = db::query!(
            "SELECT count(*) FROM route_outings o
               JOIN LATERAL (SELECT id FROM route_reviews r
                              WHERE r.outing_id = o.id ORDER BY r.version DESC LIMIT 1) r ON true
               JOIN route_outing_outcomes c ON c.generation_id = {candidate} AND c.review_id = r.id
              WHERE o.public_id = {outing} AND c.lapse IS NULL"
        )
        .scalar::<i64>()
        .await?;
        if kept.unwrap_or_default() == 0 {
            holds.push(Hold::ReviewLost(*outing));
        }
    }

    Ok(())
}

/// Where the line that routes are on has become much shorter.
async fn region_holds(candidate: i64, active: i64, gates: &Gates, holds: &mut Vec<Hold>) -> laravel::Result<()> {
    let (floor, share) = (gates.region_floor_m, gates.region_drop);
    let cells = db::query!(
        "WITH cells AS (
             SELECT f.generation_id,
                    floor(ST_X(ST_StartPoint(f.line_source)) / {CELL_METRES}::float8)::integer AS east,
                    floor(ST_Y(ST_StartPoint(f.line_source)) / {CELL_METRES}::float8)::integer AS north,
                    sum(ST_Length(f.line_source)) AS metres
               FROM route_features f
              WHERE f.generation_id IN ({active}, {candidate})
                AND EXISTS (SELECT 1 FROM route_edges e
                             WHERE e.generation_id = f.generation_id AND e.feature_id = f.id)
              GROUP BY 1, 2, 3)
         SELECT a.east, a.north
           FROM cells a
           LEFT JOIN cells c ON c.generation_id = {candidate} AND c.east = a.east AND c.north = a.north
          WHERE a.generation_id = {active} AND a.metres >= {floor}
            AND a.metres - coalesce(c.metres, 0) > a.metres * {share}::float8
          ORDER BY a.east, a.north"
    )
    .select()
    .await?;
    for cell in cells {
        holds.push(Hold::RegionDrop {
            east: cell.try_get(0)?,
            north: cell.try_get(1)?,
        });
    }

    Ok(())
}
