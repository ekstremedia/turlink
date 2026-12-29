//! Reviewed outings in the database: held against a generation and stored, judged against later ones, suspended and
//! lifted, and read (`docs/route-catalogue.md`, "Reviewed outings"). The rules themselves are in [`super::review`].
//!
//! **Everything a person has said is only added to.** A corrected review is a new version of its outing, and lifting a
//! suspension is another event. What a review came to in a generation is worked out once and kept ([`settle`]); whether
//! it has expired and whether the outing is suspended is read each time and never kept with it.
//!
//! The current version of an outing is its last, also where an earlier one would still hold: a correction must not be
//! undone by going back to an older generation. **Which versions
//! visitors see is [`super::publish`]'s: the ones the active publication lists.** A publication
//! records the `review_id`s that [`outings`] gives it, and serves those with [`follow`], so that a review stored
//! afterwards changes nothing that is published.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt::{self, Display, Formatter, Write};
use std::path::Path as FilePath;

use laravel::db::{self, FromRow, Json};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use laravel::time::civil::Date;

use super::assemble::Line;
use super::closing::{self, Closer};
use super::collect::bytea;
use super::derive::{StepRow, crossing, laid_out, marking, pictures_of, read, require_derived, segment_length_m};
use super::draw::{Ceilings, Path, pictures};
use super::feature_key;
use super::review::{
    Code, DirectedSegment, Document, Examined, Facts, Finish, Lapse, Refusal, Remarks, Review, SegmentFacts, Standing,
    as_gone, day, eligibility, examine, fingerprint, is_reference, judge, told_of,
};
use super::stage::{failure, hold_alone};
use super::{Failure, Reason, SOURCE, blocking};

/// The largest document that is read, in bytes. The longest route of the national file has some hundreds of segments.
const DOCUMENT_BYTES: u64 = 1 << 20;

/// Why nothing was stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unfit {
    /// The document, or what was asked for, does not hold: every reason that was found.
    Refused(Vec<Refusal>),
    /// It could not be found out.
    Failed(Failure),
}

impl From<Failure> for Unfit {
    fn from(failure: Failure) -> Self {
        Self::Failed(failure)
    }
}

impl From<Vec<Refusal>> for Unfit {
    fn from(refusals: Vec<Refusal>) -> Self {
        Self::Refused(refusals)
    }
}

impl From<Code> for Unfit {
    fn from(code: Code) -> Self {
        Self::Refused(vec![code.into()])
    }
}

/// Out of a transaction again as what it was when it went in.
impl From<laravel::Error> for Unfit {
    fn from(error: laravel::Error) -> Self {
        match error.downcast_ref::<Self>() {
            Some(unfit) => unfit.clone(),
            None => Self::Failed(failure(error)),
        }
    }
}

impl Display for Unfit {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        match self {
            Self::Refused(refusals) => {
                out.write_str("refused")?;
                refusals.iter().try_for_each(|refusal| write!(out, "\n  {refusal}"))
            }
            Self::Failed(failure) => write!(out, "failed: {failure}"),
        }
    }
}

impl std::error::Error for Unfit {}

/// Reads a document from a file.
pub async fn open(file: &FilePath) -> Result<Document, Unfit> {
    let details = tokio::fs::metadata(file).await.map_err(Failure::from)?;
    if !details.is_file() {
        return Err(Failure::from(Reason::Storage).into());
    }
    if details.len() > DOCUMENT_BYTES {
        return Err(Failure::from(Reason::FileTooLarge).into());
    }
    let bytes = tokio::fs::read(file).await.map_err(Failure::from)?;

    Document::read(&bytes).map_err(|refusal| vec![refusal].into())
}

/// A document that holds against a generation.
#[derive(Debug, Clone)]
pub struct Checked {
    pub generation_id: i64,
    pub examined: Examined,
    /// The version it would be stored as.
    pub version: i32,
    finish: Finish,
    recheck_on: Date,
    identity_id: i64,
    outing_id: Option<i64>,
    facts: Facts,
}

#[derive(FromRow)]
struct OutingRow {
    id: i64,
    identity_id: i64,
    version: i32,
}

/// Holds a document against a derived generation, at that moment, and stores nothing.
pub async fn check(
    document: &Document,
    generation: i64,
    ceilings: &Ceilings,
    moment: Timestamp,
) -> Result<Checked, Unfit> {
    require_derived(generation).await?;

    let mut refusals = document.refusals(day(moment));
    let public_id = document.route;
    let identity = db::query!("SELECT id FROM route_identities WHERE public_id = {public_id}")
        .scalar::<i64>()
        .await?;
    let facts = match identity {
        Some(identity) => facts(generation, identity).await?,
        None => None,
    };
    let (Some(identity_id), Some(facts)) = (identity, facts) else {
        refusals.push(Code::RouteMissing.into());
        return Err(refusals.into());
    };

    let outing = match document.outing {
        Some(public_id) => outing(public_id).await?,
        None => None,
    };
    match &outing {
        None if document.outing.is_some() => refusals.push(Code::OutingMissing.into()),
        Some(outing) if outing.identity_id != identity_id => refusals.push(Code::OutingOfAnotherRoute.into()),
        Some(outing) if document.corrects.is_some_and(|version| version != outing.version) => {
            refusals.push(Code::CorrectsNotLast.into());
        }
        None if goes_there_already(document, identity_id).await? => refusals.push(Code::OutingExists.into()),
        _ => {}
    }

    // The route goes along and comes back: it is not held twice.
    let (held, limits) = (document.clone(), ceilings.clone());
    let (examined, facts) = blocking(move || Ok((examine(&held, &facts, &limits), facts))).await?;
    let examined = match examined {
        Ok(examined) if refusals.is_empty() => examined,
        Ok(_) => return Err(refusals.into()),
        Err(mut found) => {
            found.retain(|refusal| refusal.code != Code::NoSegments);
            on_another_route(&mut found, document, generation).await?;
            refusals.extend(found);
            return Err(refusals.into());
        }
    };

    Ok(Checked {
        generation_id: generation,
        examined,
        version: outing.as_ref().map_or(1, |outing| outing.version + 1),
        finish: document.finish,
        recheck_on: document.recheck_on,
        identity_id,
        outing_id: outing.map(|outing| outing.id),
        facts,
    })
}

/// Tells the segments that are on another route from those that are nowhere, in one query: a document can name thousands.
async fn on_another_route(refusals: &mut [Refusal], document: &Document, generation: i64) -> laravel::Result<()> {
    let key = |refusal: &Refusal| {
        let number = refusal.segment.filter(|_| refusal.code == Code::SegmentMissing)?;
        let segment = &document.segments[number - 1];

        Some(bytea(&feature_key(&segment.namespace, &segment.local_id)))
    };
    let missing: BTreeSet<String> = refusals.iter().filter_map(key).collect();
    if missing.is_empty() {
        return Ok(());
    }
    let missing = serde_json::to_string(&missing)?;
    let there: HashSet<String> = db::query!(
        "SELECT '\\x' || encode(identity_hash, 'hex') FROM route_features
          WHERE generation_id = {generation}
            AND identity_hash IN (SELECT v::bytea FROM jsonb_array_elements_text({missing}::jsonb) v)"
    )
    .select_as::<String>()
    .await?
    .into_iter()
    .collect();

    for refusal in refusals {
        if key(refusal).is_some_and(|key| there.contains(&key)) {
            refusal.code = Code::SegmentOfAnotherRoute;
        }
    }

    Ok(())
}

/// An outing with the version of its last review.
async fn outing(public_id: Uuid) -> laravel::Result<Option<OutingRow>> {
    let found = db::query!(
        "SELECT o.id, o.identity_id, max(r.version) AS version
           FROM route_outings o JOIN route_reviews r ON r.outing_id = o.id
          WHERE o.public_id = {public_id} GROUP BY o.id"
    )
    .select_as::<OutingRow>()
    .await?
    .pop();

    Ok(found)
}

/// Whether an outing of the route goes exactly this way now, so that a document stored twice is not two outings.
async fn goes_there_already(document: &Document, identity_id: i64) -> laravel::Result<bool> {
    let current = db::query!(
        "SELECT DISTINCT ON (r.outing_id) r.document
           FROM route_outings o JOIN route_reviews r ON r.outing_id = o.id
          WHERE o.identity_id = {identity_id} ORDER BY r.outing_id, r.version DESC"
    )
    .select_as::<Json<Document>>()
    .await?;

    Ok(current
        .iter()
        .any(|there| there.0.segments == document.segments && there.0.finish == document.finish))
}

/// A review that was stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stored {
    pub outing: Uuid,
    pub version: i32,
    pub review_id: i64,
}

/// Stores a document as a new outing, or as a new version of the one it names, if it holds against that generation.
/// What it came to there is stored with it. No generation and no earlier version changes.
pub async fn store(
    document: &Document,
    generation: i64,
    ceilings: &Ceilings,
    moment: Timestamp,
) -> Result<Stored, Unfit> {
    let stored = db::transaction(async |_| {
        // The next version is counted, so two may not count at once.
        hold_alone().await?;
        let checked = check(document, generation, ceilings, moment).await?;

        add(document, &checked, ceilings).await
    })
    .await
    .map_err(Unfit::from)?;
    // A new version of a suspended outing closes its ground too.
    closing_worked_out().await;

    Ok(stored)
}

/// [`closing::work_out`] after a step that stands whether or not this succeeds: a read works out what is not kept. It
/// has a transaction of its own, which inside a publication's is a savepoint: what fails here aborts nothing else.
pub(super) async fn closing_worked_out() {
    if let Err(error) = db::transaction(async |_| closing::work_out().await).await {
        // The cause as its code: never the statement or the database's words.
        let cause = failure(error);
        tracing::warn!(%cause, "what the suspensions close was not kept, and is worked out as it is read");
    }
}

async fn add(document: &Document, checked: &Checked, ceilings: &Ceilings) -> laravel::Result<Stored> {
    let outing = document.outing.unwrap_or_else(Uuid::new_v4);
    let identity_id = checked.identity_id;
    let outing_id = match checked.outing_id {
        Some(id) => id,
        None => db::query!(
            "INSERT INTO route_outings (public_id, identity_id) VALUES ({outing}, {identity_id}) RETURNING id"
        )
        .insert_returning_id()
        .await?
        .ok_or(Reason::Database)
        .map_err(Failure::from)?,
    };

    let document = Document {
        outing: Some(outing),
        ..document.clone()
    };
    let (version, examined) = (checked.version, &checked.examined);
    let hash = fingerprint(outing, version, &document, &checked.facts, &examined.steps).to_vec();
    let (text, remarks) = (
        serde_json::to_string(&document)?,
        serde_json::to_string(&examined.remarks)?,
    );
    let (recheck_on, generation) = (document.recheck_on, checked.generation_id);
    let review_id = db::query!(
        "INSERT INTO route_reviews (outing_id, version, document, remarks, fingerprint, recheck_on, generation_id)
         VALUES ({outing_id}, {version}, {text}::jsonb, {remarks}::jsonb, {hash}, {recheck_on}, {generation})
         RETURNING id"
    )
    .insert_returning_id()
    .await?
    .ok_or(Reason::Database)
    .map_err(Failure::from)?;
    keep(
        generation,
        review_id,
        document.finish,
        examined,
        &checked.facts,
        ceilings,
    )
    .await?;

    Ok(Stored {
        outing,
        version,
        review_id,
    })
}

/// What a generation has of a route, or `None` when it does not have it.
pub(super) async fn facts(generation: i64, identity_id: i64) -> laravel::Result<Option<Facts>> {
    #[derive(FromRow)]
    struct FactRow {
        feature_id: i32,
        namespace: String,
        local_id: String,
        attributes: Json<Vec<Option<String>>>,
        entries: Json<Vec<Vec<Option<String>>>>,
    }

    let group =
        db::query!("SELECT id FROM route_groups WHERE generation_id = {generation} AND identity_id = {identity_id}")
            .scalar::<i32>()
            .await?;
    let Some(group) = group else {
        return Ok(None);
    };
    let Some(source) = read(generation, group, group).await?.pop() else {
        return Ok(None);
    };
    let rows = db::query!(
        "SELECT f.id AS feature_id, f.namespace, f.local_id,
                jsonb_build_array(f.marking, f.signposted::text, f.follows, f.surface, f.width, f.traffic, f.lit::text,
                    f.season, f.facility_number, f.accessibility_id, f.grooming, f.ski_tracks, f.skating_lane::text,
                    f.cleared_width) AS attributes,
                (SELECT jsonb_agg(jsonb_build_array(m.name, m.special_type, m.grade, m.route_type, m.significance,
                            m.adaptation))
                   FROM route_memberships m
                  WHERE m.generation_id = e.generation_id AND m.feature_id = e.feature_id
                    AND m.group_id = e.group_id) AS entries
           FROM route_edges e
           JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
          WHERE e.generation_id = {generation} AND e.group_id = {group}
          ORDER BY f.identity_hash"
    )
    .select_as::<FactRow>()
    .await?;

    // Both reads are in one order, and a generation does not change between them.
    debug_assert!(
        rows.iter()
            .map(|row| row.feature_id)
            .eq(source.segments.iter().map(|segment| segment.feature_id))
    );
    let segments = rows
        .into_iter()
        .map(|row| SegmentFacts {
            namespace: row.namespace,
            local_id: row.local_id,
            attributes: row.attributes.0,
            entries: row.entries.0.into_iter().collect(),
        })
        .collect();

    Ok(Some(Facts { source, segments }))
}

/// What a generation came to for the current versions.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Settled {
    pub hold: usize,
    pub lapsed: BTreeMap<Lapse, usize>,
}

/// Judges the current version of every outing against a derived generation, where that is not done, and keeps what it
/// came to. What is kept never changes, so doing it again does nothing.
///
/// **It can make a review followable** that was `not_judged` there, so nothing that only reads calls it: a generation is
/// settled when it is derived, and by a publication before it records any review.
pub async fn settle(generation: i64, ceilings: &Ceilings) -> Result<Settled, Failure> {
    #[derive(FromRow)]
    struct ReviewRow {
        id: i64,
        outing: Uuid,
        identity_id: i64,
        version: i32,
        document: Json<Document>,
        remarks: Json<Remarks>,
        fingerprint: Vec<u8>,
        is_judged: bool,
        lapse: Option<String>,
    }

    require_derived(generation).await?;
    let rows = db::query!(
        "SELECT r.id, o.public_id AS outing, o.identity_id, r.version, r.document, r.remarks, r.fingerprint,
                c.review_id IS NOT NULL AS is_judged, c.lapse
           FROM route_outings o
           JOIN LATERAL (SELECT * FROM route_reviews r WHERE r.outing_id = o.id ORDER BY r.version DESC LIMIT 1) r
                ON true
           LEFT JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id
          ORDER BY o.id"
    )
    .select_as::<ReviewRow>()
    .await
    .map_err(failure)?;

    let mut settled = Settled::default();
    for row in rows {
        let lapse = if row.is_judged {
            judged(true, row.lapse.as_deref()).err()
        } else {
            let facts = facts(generation, row.identity_id).await.map_err(failure)?;
            let review = Review {
                outing: row.outing,
                version: row.version,
                document: row.document.0,
                remarks: row.remarks.0,
                fingerprint: row.fingerprint,
            };
            let finish = review.document.finish;
            let limits = ceilings.clone();
            let (outcome, facts) = blocking(move || Ok((judge(&review, facts.as_ref(), &limits), facts))).await?;
            match (&outcome, &facts) {
                (Ok(examined), Some(facts)) => keep(generation, row.id, finish, examined, facts, ceilings).await,
                (outcome, _) => {
                    let lapse = outcome.as_ref().err().copied().unwrap_or(Lapse::Withdrawn);
                    keep_lapse(generation, row.id, lapse).await
                }
            }
            .map_err(failure)?;
            outcome.err()
        };
        match lapse {
            None => settled.hold += 1,
            Some(lapse) => *settled.lapsed.entry(lapse).or_default() += 1,
        }
    }
    closing_worked_out().await;

    Ok(settled)
}

/// Keeps what an outing is in a generation where its review holds. What is there already stays.
async fn keep(
    generation: i64,
    review_id: i64,
    finish: Finish,
    examined: &Examined,
    facts: &Facts,
    ceilings: &Ceilings,
) -> laravel::Result<()> {
    let extent = examined.way.extent();
    let feature = |line: usize| facts.source.segments[line].feature_id;
    let feature_ids = serde_json::to_string(&examined.steps.iter().map(|step| feature(step.line)).collect::<Vec<_>>())?;
    let reversed = serde_json::to_string(&examined.steps.iter().map(|step| step.reversed).collect::<Vec<_>>())?;
    let special_types = serde_json::to_string(&examined.description.special_types)?;
    let (label, name) = (examined.description.label.code(), examined.description.name());
    let (grade_state, grade) = (examined.description.grade.code(), examined.description.grade.grade());
    let (one_way_m, total_m) = (examined.one_way_m(finish), examined.total_m());
    let family = facts.source.family;
    let gone = || examined.steps.iter().map(|step| &facts.source.segments[step.line]);
    let (marked_as, crossed) = (marking(gone()), crossing(family, gone()));
    let out_m: f64 = gone()
        .filter(|segment| segment.is_over_water(family))
        .map(segment_length_m)
        .sum();
    // Of the way as it is gone, as the total is: there and back crosses twice.
    let times = if finish == Finish::ReturnSameWay { 2.0 } else { 1.0 };
    let crossing_m = (out_m > 0.0).then_some(out_m * times);
    let points = i32::try_from(examined.whole.places.len())?;
    let bytes = i32::try_from(examined.line_bytes)?;
    let [west, south, east, north] = extent.bounds;
    // The way is within the ceiling of a line, so there is little to choose among.
    let drawn = pictures(&[extent], |_| examined.way.places.clone(), ceilings);
    let (drawing, preview) = (drawn.drawing, drawn.preview.lines);
    // What is shown while it is suspended: made from **which segments it uses**, in their own order, and from nothing
    // about how it goes over them. They have no more points between them than the way has.
    let used: BTreeSet<usize> = examined.steps.iter().map(|step| step.line).collect();
    let segments: Vec<&Line> = used.iter().map(|&at| &facts.source.segments[at].line).collect();
    let marked = pictures_of(&segments, ceilings);
    let is_marked_partial = marked.preview.shown < marked.preview.runs;
    let (marked_drawing, marked_preview) = (marked.drawing, marked.preview.lines);

    db::query!(
        "INSERT INTO route_outing_outcomes (generation_id, review_id, feature_ids, reversed, label, name, special_types,
                grade_state, grade, one_way_m, total_m, point_count, line_bytes, west, south, east, north, drawing,
                preview, marked_drawing, marked_preview, marked_partial, marking, crossing, crossing_m)
         VALUES ({generation}, {review_id},
                ARRAY(SELECT v::int FROM jsonb_array_elements_text({feature_ids}::jsonb) WITH ORDINALITY t (v, nth)
                       ORDER BY nth),
                ARRAY(SELECT v::boolean FROM jsonb_array_elements_text({reversed}::jsonb) WITH ORDINALITY t (v, nth)
                       ORDER BY nth),
                {label}, {name}, ARRAY(SELECT jsonb_array_elements_text({special_types}::jsonb)), {grade_state}, {grade},
                {one_way_m}, {total_m}, {points}, {bytes}, {west}, {south}, {east}, {north}, {drawing}::json,
                {preview}::json, {marked_drawing}::json, {marked_preview}::json, {is_marked_partial}, {marked_as},
                {crossed}, {crossing_m})
         ON CONFLICT DO NOTHING"
    )
    .insert()
    .await?;
    // Where it goes is kept apart and longer: a suspension closes it also when no generation tells of it any more.
    db::query!(
        "INSERT INTO route_review_ground (review_id, identity_hash, line)
         SELECT {review_id}, f.identity_hash, f.line_source
           FROM route_features f
          WHERE f.generation_id = {generation}
            AND f.id IN (SELECT v::int FROM jsonb_array_elements_text({feature_ids}::jsonb) AS t (v))
         ON CONFLICT DO NOTHING"
    )
    .insert()
    .await?;

    Ok(())
}

/// Keeps why a review does not hold in a generation.
async fn keep_lapse(generation: i64, review_id: i64, lapse: Lapse) -> laravel::Result<()> {
    let lapse = lapse.code();
    db::query!(
        "INSERT INTO route_outing_outcomes (generation_id, review_id, lapse)
         VALUES ({generation}, {review_id}, {lapse}) ON CONFLICT DO NOTHING"
    )
    .insert()
    .await?;

    Ok(())
}

/// Stops an outing in every generation at once, from the next read. It waits for no import. `reference` says who
/// decided and why, and is never served.
pub async fn suspend(outing: Uuid, reference: &str) -> Result<(), Unfit> {
    record(outing, "suspended", reference).await?;
    // After the suspension is recorded, which waits for nothing.
    closing_worked_out().await;

    Ok(())
}

/// Takes a suspension back, however many times the outing was suspended. It approves nothing: what else stops the outing
/// still does. Refused when there is none, so that a mistaken id is noticed.
pub async fn lift(outing: Uuid, reference: &str) -> Result<(), Unfit> {
    record(outing, "lifted", reference).await
}

/// An outing whose reviewed way has segments of what is suspended or lifted: after a correction, say, the same way
/// under a new id.
#[derive(Debug, Clone, FromRow)]
pub struct Shared {
    pub outing: Uuid,
    /// What the page calls it: its route's name in what is published, or else the name a generation last kept of its
    /// way.
    pub name: Option<String>,
    /// The number its route is called by there when it has no name.
    pub number: Option<String>,
    pub is_suspended: bool,
}

/// An outing or a route as an operator's lists name it (`docs/route-catalogue.md`, "Operating").
pub fn called(name: Option<&str>, number: Option<&str>) -> String {
    match (name, number) {
        (Some(name), _) => format!("\"{name}\""),
        (None, Some(number)) => format!("called by its number \"{number}\""),
        (None, None) => "no name".to_owned(),
    }
}

/// Every other outing that goes over some of the segments this one has been reviewed over, or that a marked route has
/// in some generation, in the order they were made. Of the others, the last version of the review, which is the one
/// that can be served. Suspending or lifting one thing decides nothing about the others: a person is told of them.
pub async fn sharing(of: Closer) -> laravel::Result<Vec<Shared>> {
    let (outing, route) = match of {
        Closer::Outing(id) => (Some(id), None),
        Closer::Route(id) => (None, Some(id)),
    };
    db::query!(
        "WITH own AS (
             SELECT s.segment ->> 'namespace' AS namespace, s.segment ->> 'local_id' AS local_id
               FROM route_outings o
               JOIN route_reviews r ON r.outing_id = o.id
              CROSS JOIN LATERAL jsonb_array_elements(r.document -> 'segments') AS s (segment)
              WHERE o.public_id = {outing}
              UNION
             SELECT f.namespace, f.local_id
               FROM route_identities i
               JOIN route_groups g ON g.identity_id = i.id
               JOIN route_edges e ON e.generation_id = g.generation_id AND e.group_id = g.id
               JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
              WHERE i.public_id = {route})
         SELECT o.public_id AS outing,
                -- Its route's name or number in what is published, or else what was last kept of its way.
                CASE WHEN shown.group_id IS NOT NULL THEN shown.name
                     ELSE (SELECT c.name FROM route_reviews v JOIN route_outing_outcomes c ON c.review_id = v.id
                            WHERE v.outing_id = o.id AND c.name IS NOT NULL
                            ORDER BY c.generation_id DESC, v.version DESC LIMIT 1)
                END AS name,
                shown.number,
                coalesce((SELECT e.kind = 'suspended' FROM route_outing_events e
                           WHERE e.outing_id = o.id ORDER BY e.id DESC LIMIT 1), false) AS is_suspended
           FROM route_outings o
           JOIN LATERAL (SELECT document FROM route_reviews r WHERE r.outing_id = o.id ORDER BY r.version DESC LIMIT 1) r
                ON true
           LEFT JOIN LATERAL (
                 SELECT s.group_id, s.name, s.number
                   FROM route_publication_pointer h
                   JOIN route_publications p ON p.id = h.publication_id
                   JOIN route_groups g ON g.generation_id = p.generation_id AND g.identity_id = o.identity_id
                   JOIN route_summaries s ON s.generation_id = g.generation_id AND s.group_id = g.id
                  WHERE h.source = {SOURCE}) AS shown ON true
          WHERE o.public_id IS DISTINCT FROM {outing}
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.document -> 'segments') AS s (segment)
                         JOIN own ON own.namespace = s.segment ->> 'namespace'
                                 AND own.local_id = s.segment ->> 'local_id')
          ORDER BY o.id"
    )
    .select_as::<Shared>()
    .await
}

async fn record(outing: Uuid, kind: &'static str, reference: &str) -> Result<(), Unfit> {
    if !is_reference(reference) {
        return Err(Code::ReferenceInvalid.into());
    }

    db::transaction(async |_| {
        // Locked, so that the last event is still the last when this one is added.
        let id = db::query!("SELECT id FROM route_outings WHERE public_id = {outing} FOR NO KEY UPDATE")
            .scalar::<i64>()
            .await?
            .ok_or_else(|| Unfit::from(Code::OutingMissing))?;
        let last = db::query!("SELECT kind FROM route_outing_events WHERE outing_id = {id} ORDER BY id DESC LIMIT 1")
            .scalar::<String>()
            .await?;
        if kind == "lifted" && last.as_deref() != Some("suspended") {
            return Err(Unfit::from(Code::NotSuspended).into());
        }
        db::query!("INSERT INTO route_outing_events (outing_id, kind, reference) VALUES ({id}, {kind}, {reference})")
            .insert()
            .await?;

        laravel::Result::Ok(())
    })
    .await
    .map_err(Unfit::from)
}

/// The current version of an outing, and what it is in a generation at a moment.
#[derive(Debug, Clone, PartialEq)]
pub struct Outing {
    pub outing: Uuid,
    pub route: Uuid,
    /// What the page calls it: its route's name in this generation, or where the route is gone the name a generation
    /// last kept of its way.
    pub name: Option<String>,
    /// The number its route is called by there when it has no name.
    pub number: Option<String>,
    /// Its number in the generation, if the generation has the route.
    pub group_id: Option<i32>,
    /// What a publication records.
    pub review_id: i64,
    pub version: i32,
    pub activity: String,
    pub finish: String,
    pub recheck_on: Date,
    /// Only one way: for one that ends elsewhere, or turns.
    pub one_way_m: Option<f64>,
    /// As it is gone. `None` when the review does not hold here.
    pub total_m: Option<f64>,
    pub eligibility: Result<(), Lapse>,
    /// Told also when another reason goes before it in `eligibility`: a route that is gone.
    pub is_suspended: bool,
}

/// The current version of every outing against a derived generation, in the order they were made, with whether it may
/// be followed at that moment. One that [`settle`] has not reached is `not_judged`.
pub async fn outings(generation: i64, moment: Timestamp) -> Result<Vec<Outing>, Failure> {
    #[derive(FromRow)]
    struct Row {
        outing: Uuid,
        route: Uuid,
        name: Option<String>,
        number: Option<String>,
        group_id: Option<i32>,
        review_id: i64,
        version: i32,
        activity: String,
        finish: String,
        recheck_on: Date,
        is_judged: bool,
        lapse: Option<String>,
        is_suspended: bool,
        one_way_m: Option<f64>,
        total_m: Option<f64>,
    }

    require_derived(generation).await?;
    let rows = db::query!(
        "SELECT o.public_id AS outing, i.public_id AS route, g.id AS group_id, r.id AS review_id, r.version,
                CASE WHEN s.group_id IS NOT NULL THEN s.name
                     ELSE coalesce(c.name,
                                   (SELECT n.name FROM route_reviews v
                                      JOIN route_outing_outcomes n ON n.review_id = v.id
                                     WHERE v.outing_id = o.id AND n.name IS NOT NULL
                                     ORDER BY n.generation_id DESC, v.version DESC LIMIT 1))
                END AS name,
                s.number,
                r.document ->> 'activity' AS activity, r.document ->> 'finish' AS finish, r.recheck_on,
                c.review_id IS NOT NULL AS is_judged, c.lapse, c.one_way_m, c.total_m,
                coalesce((SELECT e.kind = 'suspended' FROM route_outing_events e
                           WHERE e.outing_id = o.id ORDER BY e.id DESC LIMIT 1), false) AS is_suspended
           FROM route_outings o
           JOIN route_identities i ON i.id = o.identity_id
           JOIN LATERAL (SELECT * FROM route_reviews r WHERE r.outing_id = o.id ORDER BY r.version DESC LIMIT 1) r
                ON true
           LEFT JOIN route_groups g ON g.generation_id = {generation} AND g.identity_id = o.identity_id
           LEFT JOIN route_summaries s ON s.generation_id = g.generation_id AND s.group_id = g.id
           LEFT JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id
          ORDER BY o.id"
    )
    .select_as::<Row>()
    .await
    .map_err(failure)?;
    let today = day(moment);

    Ok(rows
        .into_iter()
        .map(|row| Outing {
            eligibility: eligibility(
                judged(row.is_judged, row.lapse.as_deref()),
                Standing {
                    recheck_on: row.recheck_on,
                    is_suspended: row.is_suspended,
                },
                today,
            ),
            outing: row.outing,
            route: row.route,
            name: row.name,
            number: row.number,
            group_id: row.group_id,
            review_id: row.review_id,
            version: row.version,
            activity: row.activity,
            finish: row.finish,
            recheck_on: row.recheck_on,
            one_way_m: row.one_way_m,
            total_m: row.total_m,
            is_suspended: row.is_suspended,
        })
        .collect())
}

/// What was kept of a review. A code this version does not know is not an approval.
fn judged(is_judged: bool, lapse: Option<&str>) -> Result<(), Lapse> {
    match (is_judged, lapse) {
        (true, None) => Ok(()),
        (true, Some(lapse)) => Err(Lapse::from_code(lapse).unwrap_or(Lapse::NotJudged)),
        (false, _) => Err(Lapse::NotJudged),
    }
}

/// The exact line of an outing, as it is gone.
#[derive(Debug, Clone)]
pub struct Itinerary {
    /// Every point of the source, the way back included when it is part of the outing.
    pub line: Path,
    /// The point where it turns, for an outing that goes back the same way.
    pub turns_at: Option<usize>,
}

/// The line to follow of one review in one generation, **or why it may not be followed at that moment**. The review is
/// the one a publication recorded, whether or not the outing has a newer one. Everything is read in one statement but
/// the line itself, which cannot change.
pub async fn follow(generation: i64, review_id: i64, moment: Timestamp) -> Result<Result<Itinerary, Lapse>, Failure> {
    #[derive(FromRow)]
    struct Row {
        finish: String,
        recheck_on: Date,
        is_judged: bool,
        lapse: Option<String>,
        is_suspended: bool,
    }

    let row = db::query!(
        "SELECT r.document ->> 'finish' AS finish, r.recheck_on, c.review_id IS NOT NULL AS is_judged, c.lapse,
                coalesce((SELECT e.kind = 'suspended' FROM route_outing_events e
                           WHERE e.outing_id = r.outing_id ORDER BY e.id DESC LIMIT 1), false) AS is_suspended
           FROM route_reviews r
           LEFT JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id
          WHERE r.id = {review_id}"
    )
    .select_as::<Row>()
    .await
    .map_err(failure)?
    .pop();
    let Some(row) = row else {
        return Ok(Err(Lapse::NotJudged));
    };
    let standing = Standing {
        recheck_on: row.recheck_on,
        is_suspended: row.is_suspended,
    };
    if let Err(lapse) = eligibility(judged(row.is_judged, row.lapse.as_deref()), standing, day(moment)) {
        return Ok(Err(lapse));
    }

    let finish = [Finish::Loop, Finish::OneWay, Finish::ReturnSameWay]
        .into_iter()
        .find(|finish| finish.code() == row.finish)
        .ok_or(Reason::Database)?;
    let is_loop = finish == Finish::Loop;
    let steps = db::query!(
        "SELECT ST_AsBinary(f.line_source, 'NDR') AS line, s.reversed, {is_loop} AS closed
           FROM route_outing_outcomes c
          CROSS JOIN LATERAL unnest(c.feature_ids, c.reversed) WITH ORDINALITY AS s (feature_id, reversed, ordinal)
           JOIN route_features f ON f.generation_id = c.generation_id AND f.id = s.feature_id
          WHERE c.generation_id = {generation} AND c.review_id = {review_id}
          ORDER BY s.ordinal"
    )
    .select_as::<StepRow>()
    .await
    .map_err(failure)?;
    let way = laid_out(&steps).ok_or(Reason::Database)?;

    Ok(Ok(Itinerary {
        turns_at: (finish == Finish::ReturnSameWay).then(|| way.places.len() - 1),
        line: as_gone(&way, finish),
    }))
}

impl Display for Checked {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let examined = &self.examined;

        writeln!(out, "  generation   {}", self.generation_id)?;
        writeln!(out, "  version      {}", self.version)?;
        writeln!(out, "  activity     {}", examined.description.activity.code())?;
        writeln!(out, "  finish       {}", self.finish.code())?;
        writeln!(out, "  segments     {}", examined.steps.len())?;
        if let Some(metres) = examined.one_way_m(self.finish) {
            writeln!(out, "  one way      {metres:.0} m")?;
        }
        writeln!(out, "  in total     {:.0} m", examined.total_m())?;
        writeln!(out, "  points       {}", examined.whole.places.len())?;
        // The way out, by what a person is told of it: segments that say the same after one another as one.
        let mut parts: Vec<(String, f64)> = Vec::new();
        for step in &examined.steps {
            let segment = &self.facts.source.segments[step.line];
            let (told, metres) = (told_of(self.facts.source.family, segment), segment_length_m(segment));
            match parts.last_mut().filter(|(last, _)| *last == told) {
                Some((_, length)) => *length += metres,
                None => parts.push((told, metres)),
            }
        }
        for (told, metres) in parts {
            writeln!(out, "  along        {metres:.0} m: {told}")?;
        }
        for (remark, places) in &examined.remarks {
            writeln!(out, "  accepted     {remark} {}", places.len())?;
        }
        write!(out, "  holds until  {}", self.recheck_on)
    }
}

impl Display for Settled {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        write!(out, "outings\n  hold here    {}", self.hold)?;

        self.lapsed
            .iter()
            .try_for_each(|(lapse, count)| write!(out, "\n  {:<13}{count}", lapse.code()))
    }
}

impl Display for Outing {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let state = self.eligibility.map_or_else(Lapse::code, |()| "followable");

        write!(out, "{}  version {}  route {}  ", self.outing, self.version, self.route)?;
        out.write_str(&called(self.name.as_deref(), self.number.as_deref()))?;
        let also = match self.is_suspended && self.eligibility != Err(Lapse::Suspended) {
            true => ", suspended",
            false => "",
        };
        write!(
            out,
            "\n  {}, {}, {state}{also}, holds until {}",
            self.activity, self.finish, self.recheck_on
        )?;
        if let Some(metres) = self.one_way_m {
            write!(out, ", {metres:.0} m one way")?;
        }
        if let Some(metres) = self.total_m {
            write!(out, ", {metres:.0} m in total")?;
        }

        Ok(())
    }
}

impl Display for DirectedSegment {
    /// As a document has it, without what a terminal would act on: JSON itself only escapes the older control characters.
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let text = serde_json::to_string(self).map_err(|_| fmt::Error)?;

        text.chars().try_for_each(|letter| match letter.is_control() {
            true => write!(out, "\\u{:04x}", u32::from(letter)),
            false => out.write_char(letter),
        })
    }
}
