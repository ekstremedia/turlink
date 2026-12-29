//! Reviewed outings, without a database: the document a person writes, whether the source bears it out, and when an
//! approval no longer holds (`docs/route-catalogue.md`, "Reviewed outings").
//!
//! An outing is **one way through some segments of one route**, that a named register entry answers for. Everything it
//! says is held against the source ([`examine`]) and refused with a [`Code`] when it does not hold. Nothing is
//! repaired, and nothing is approved without a document, however simple the line.
//!
//! What the approval rests on is one [`fingerprint`]. A later generation either gives the same one or the approval has
//! lapsed there ([`judge`]). Whether it holds *now* is [`eligibility`], which adds what no stored answer can know: the
//! day, and whether the outing is suspended. Both can only take away.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fmt::{self, Display, Formatter};

use laravel::str::Uuid;
use laravel::time::civil::Date;
use laravel::time::{Timestamp, ToSpan};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use turlink_core::distance_between;

use super::assemble::{Assembly, Line, Run, Step, along, assemble, points};
use super::collect::{coordinate, text};
use super::derive::{RouteSource, SegmentSource};
use super::describe::{Activity, Description, Entry, Grade, describe};
use super::draw::{Ceilings, Path, Place, line_size};
use super::gml::Family;
use super::ground::{Contact, Kind, Position, Reach, goes_twice};
use super::identity::Content;
use super::projection::to_longitude_latitude;
use crate::support::hex;

/// The version of the document's format.
pub const FORMAT: u64 = 1;

/// How far a place in the document may be from the joint of the source it names. The listing gives places with six
/// decimals, and five of them still round to within 0.6 m. More than a metre away is another place: the ends of a
/// short path may be only a few metres apart, and the document must say which it means.
pub const PLACE_TOLERANCE_M: f64 = 1.0;

/// The longest an approval may stand before someone looks again: two years.
pub const RECHECK_WITHIN_DAYS: i32 = 731;

/// The days of a review are Norwegian, as the trails and those who look after them are.
pub const ZONE: &str = "Europe/Oslo";

/// How far along a segment something that was accepted may move and still be what was accepted: less than the source is
/// drawn to, so a small redrawing of another trail ends no approval.
const SAME_PLACE_M: f64 = 10.0;

/// The longest reference, in characters.
const REFERENCE_LETTERS: usize = 500;

/// The longest note to the operator, in characters.
const NOTE_LETTERS: usize = 4000;

/// Changes when the same approval would get another [`fingerprint`]. Every approval then lapses as `changed`, so
/// change it only when what an approval rests on does.
const FINGERPRINT: &str = "outing/1";

/// Whether a text can be a reference: something in it, not too long, and on one line. A control character has no place in
/// one: PostgreSQL holds no NUL, and a terminal acts on the others.
pub fn is_reference(text: &str) -> bool {
    !text.trim().is_empty() && text.chars().count() <= REFERENCE_LETTERS && !text.contains(char::is_control)
}

/// Whether a text can be a note, which may have lines and tabs.
fn is_note(text: &str) -> bool {
    text.chars().count() <= NOTE_LETTERS
        && !text.contains(|letter: char| letter.is_control() && !matches!(letter, '\n' | '\r' | '\t'))
}

/// The day it is in Norway at that moment.
pub fn day(moment: Timestamp) -> Date {
    moment.in_tz(ZONE).expect("the time zones are compiled in").date()
}

/// One review of one outing, as a person writes it. An unknown field is refused, and every field but `outing`,
/// `corrects`, `end` and `operator_note` must be there: what is not said is not guessed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Document {
    pub format: u64,
    /// The outing this is a new version of. Absent for a new one, which then gets an id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outing: Option<Uuid>,
    /// The version of that outing it was written from, which must still be the last. Only with `outing`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub corrects: Option<i32>,
    /// The public id of the route it belongs to.
    pub route: Uuid,
    pub activity: Activity,
    /// The way, in the order and direction it is gone. Out to the turning point when `finish` is `return_same_way`.
    pub segments: Vec<DirectedSegment>,
    pub finish: Finish,
    /// Where it starts: the first joint of the way. For a loop this is its anchor, where it also ends.
    pub start: Spot,
    /// Where a one-way outing ends. Only for one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<Spot>,
    /// Whether the way out, or round, goes over the same ground more than once and is meant to.
    pub repeats_ground: bool,
    pub start_evidence: Evidence<StartEvidence>,
    pub access: Evidence<Access>,
    pub restrictions: BTreeSet<Restriction>,
    /// The remarks on the segments used that the reviewer has looked at and accepts.
    pub accepted_remarks: BTreeSet<String>,
    /// Who answers for the review: an entry in a register of the operator's.
    pub reviewer: String,
    pub reviewed_on: Date,
    /// The day it has to be looked at again. From the start of that day the approval no longer holds.
    pub recheck_on: Date,
    /// Free text, for the operator alone and never served.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operator_note: Option<String>,
}

/// A segment by the source's identity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DirectedSegment {
    pub namespace: String,
    pub local_id: String,
    pub direction: Direction,
}

/// Along the way the source drew a segment, or against it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Forward,
    Backward,
}

/// How an outing ends. A return is never assumed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Finish {
    /// Where it started, all ways of it listed.
    Loop,
    /// Somewhere else.
    OneWay,
    /// Where it started, back over everything that is listed.
    ReturnSameWay,
}

impl Finish {
    pub fn code(self) -> &'static str {
        match self {
            Self::Loop => "loop",
            Self::OneWay => "one_way",
            Self::ReturnSameWay => "return_same_way",
        }
    }
}

/// A place in degrees.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Spot {
    pub longitude: f64,
    pub latitude: f64,
}

/// A code a visitor may read, and where it can be looked up, which only the operator reads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Evidence<Kind> {
    pub code: Kind,
    pub reference: String,
}

/// How it is known that the outing starts there. A point of the source nearby is not among them: it says nothing of
/// where anyone should start.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StartEvidence {
    /// Someone has stood there.
    Visited,
    /// Whoever keeps the trail says so.
    Maintainer,
    /// A public authority says so.
    Authority,
}

/// How one may get to the start.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    PublicRoad,
    Parking,
    PublicTransport,
    Boat,
    /// Only on foot or skis, as to a cabin.
    AnotherTrail,
}

/// What a visitor has to know before going.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Restriction {
    SummerOnly,
    WinterOnly,
    ClosedInPeriods,
    OneWay,
    DogsOnLeash,
    NoDogs,
    Fee,
}

macro_rules! codes {
    ($($(#[$doc:meta])* $variant:ident => $code:literal,)*) => {
        /// Why a document is refused.
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum Code {
            $($(#[$doc])* $variant,)*
        }

        impl Code {
            pub fn code(self) -> &'static str {
                match self {
                    $(Self::$variant => $code,)*
                }
            }
        }
    };
}

codes! {
    /// Not JSON, or not the fields and codes of the format.
    DocumentInvalid => "document_invalid",
    FormatUnknown => "format_unknown",
    /// A reference is blank, too long or has a control character in it.
    ReferenceInvalid => "reference_invalid",
    /// The note is too long, or has a control character other than a new line or a tab.
    NoteInvalid => "note_invalid",
    /// The generation has no route of that id.
    RouteMissing => "route_missing",
    OutingMissing => "outing_missing",
    OutingOfAnotherRoute => "outing_of_another_route",
    /// A new outing goes exactly the way of one that is there: name that one, or go another way.
    OutingExists => "outing_exists",
    /// It names an outing, and not the version it corrects.
    CorrectsMissing => "corrects_missing",
    /// A new outing corrects nothing.
    CorrectsNotExpected => "corrects_not_expected",
    /// The version it corrects is not the last: someone has corrected it since, and that would be undone unseen.
    CorrectsNotLast => "corrects_not_last",
    ActivityMismatch => "activity_mismatch",
    NoSegments => "no_segments",
    SegmentMissing => "segment_missing",
    SegmentOfAnotherRoute => "segment_of_another_route",
    SegmentWithoutLength => "segment_without_length",
    /// The segment does not begin exactly where the one before it ends.
    JoinBroken => "join_broken",
    StartElsewhere => "start_elsewhere",
    EndElsewhere => "end_elsewhere",
    EndMissing => "end_missing",
    /// Only a one-way outing says where it ends.
    EndNotExpected => "end_not_expected",
    LoopOpen => "loop_open",
    /// It is said to end elsewhere or to turn, and comes back to its start by itself.
    ClosesOnItself => "closes_on_itself",
    RepeatUndeclared => "repeat_undeclared",
    RepeatNotThere => "repeat_not_there",
    /// A one-way segment is used both ways, so once against its direction, whichever that is.
    AgainstOneWay => "against_one_way",
    RestrictionConflict => "restriction_conflict",
    RemarkNotAccepted => "remark_not_accepted",
    /// Accepted beforehand, it would hide the remark if it came later.
    RemarkNotThere => "remark_not_there",
    OverLimit => "over_limit",
    /// The ground of the route, or of the way, is more than is looked at, so nobody can say what there is to accept.
    GroundNotExamined => "ground_not_examined",
    ReviewedInFuture => "reviewed_in_future",
    RecheckBeforeReview => "recheck_before_review",
    RecheckPassed => "recheck_passed",
    RecheckTooFar => "recheck_too_far",
    /// There is nothing to lift.
    NotSuspended => "not_suspended",
}

/// One reason a document is refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: Code,
    /// The place of the segment in the document, from 1.
    pub segment: Option<usize>,
    /// Which remark, or where in the document. Never a value out of it.
    pub about: Option<String>,
}

impl From<Code> for Refusal {
    fn from(code: Code) -> Self {
        Self {
            code,
            segment: None,
            about: None,
        }
    }
}

impl Refusal {
    fn at(code: Code, segment: usize) -> Self {
        Self {
            segment: Some(segment),
            ..code.into()
        }
    }

    fn about(code: Code, about: impl Into<String>) -> Self {
        Self {
            about: Some(about.into()),
            ..code.into()
        }
    }
}

impl Display for Refusal {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        out.write_str(self.code.code())?;
        if let Some(segment) = self.segment {
            write!(out, " at segment {segment}")?;
        }
        if let Some(about) = &self.about {
            write!(out, ": {about}")?;
        }

        Ok(())
    }
}

impl Document {
    pub fn read(bytes: &[u8]) -> Result<Self, Refusal> {
        let invalid = |error: serde_json::Error| {
            Refusal::about(
                Code::DocumentInvalid,
                format!("line {} column {}", error.line(), error.column()),
            )
        };
        // Another format has other fields, and is told apart before they are looked at.
        let any: serde_json::Value = serde_json::from_slice(bytes).map_err(invalid)?;
        match any.get("format").map(serde_json::Value::as_u64) {
            None | Some(Some(FORMAT)) => serde_json::from_slice(bytes).map_err(invalid),
            Some(_) => Err(Code::FormatUnknown.into()),
        }
    }

    /// What can be said of the document alone, on that day.
    pub fn refusals(&self, today: Date) -> Vec<Refusal> {
        let last_recheck = self.reviewed_on.checked_add(RECHECK_WITHIN_DAYS.days());
        let has = |restriction| self.restrictions.contains(&restriction);

        let mut refusals: Vec<Refusal> = [
            ("reviewer", &self.reviewer),
            ("start_evidence", &self.start_evidence.reference),
            ("access", &self.access.reference),
        ]
        .into_iter()
        .filter(|(_, text)| !is_reference(text))
        .map(|(field, _)| Refusal::about(Code::ReferenceInvalid, field))
        .collect();
        for (code, applies) in [
            (
                Code::NoteInvalid,
                self.operator_note.as_deref().is_some_and(|note| !is_note(note)),
            ),
            (Code::CorrectsMissing, self.outing.is_some() && self.corrects.is_none()),
            (
                Code::CorrectsNotExpected,
                self.outing.is_none() && self.corrects.is_some(),
            ),
            (Code::NoSegments, self.segments.is_empty()),
            (Code::EndMissing, self.finish == Finish::OneWay && self.end.is_none()),
            (
                Code::EndNotExpected,
                self.finish != Finish::OneWay && self.end.is_some(),
            ),
            (
                Code::RestrictionConflict,
                (has(Restriction::SummerOnly) && has(Restriction::WinterOnly))
                    || (has(Restriction::NoDogs) && has(Restriction::DogsOnLeash))
                    || (has(Restriction::OneWay) && self.finish == Finish::ReturnSameWay),
            ),
            (Code::ReviewedInFuture, self.reviewed_on > today),
            (Code::RecheckBeforeReview, self.recheck_on <= self.reviewed_on),
            (Code::RecheckPassed, self.recheck_on <= today),
            (
                Code::RecheckTooFar,
                last_recheck.is_ok_and(|last| self.recheck_on > last),
            ),
        ] {
            if applies {
                refusals.push(code.into());
            }
        }

        refusals
    }
}

/// What a generation holds of one route, for a review to be held against.
#[derive(Debug, Clone)]
pub struct Facts {
    pub source: RouteSource,
    /// The same segments in the same order.
    pub segments: Vec<SegmentFacts>,
}

/// What a segment is known by and all it says, beside its line.
#[derive(Debug, Clone)]
pub struct SegmentFacts {
    pub namespace: String,
    pub local_id: String,
    /// The published attributes in a fixed order. Not its version or dates: a segment that is only stamped anew is the
    /// same segment.
    pub attributes: Vec<Option<String>>,
    /// Its entries for this route: name, special type, grade, route type, significance and adaptation. Each once, as an
    /// entry that is there twice says nothing more. Not the maintainer or number: which route it is, its identity says.
    pub entries: BTreeSet<Vec<Option<String>>>,
}

/// An outing that the source bears out.
#[derive(Debug, Clone)]
pub struct Examined {
    /// The way as listed, by the places of the segments in the route.
    pub steps: Vec<Step>,
    /// What touches the segments used.
    pub remarks: Remarks,
    /// What the entries of the segments used say. The rest of the route may be called otherwise.
    pub description: Description,
    /// The way as listed.
    pub way: Path,
    /// All of it as it is gone, the way back included when that is part of it.
    pub whole: Path,
    pub line_bytes: usize,
}

impl Examined {
    /// Metres from the start to the other end: only where there is one.
    pub fn one_way_m(&self, finish: Finish) -> Option<f64> {
        (finish != Finish::Loop).then(|| self.way.length_m())
    }

    /// Metres of all of it as it is gone, measured and not doubled.
    pub fn total_m(&self) -> f64 {
        self.whole.length_m()
    }
}

/// The way as it is gone: with the way back when the document says so, and not otherwise.
pub fn as_gone(way: &Path, finish: Finish) -> Path {
    let mut places = way.places.clone();
    if finish == Finish::ReturnSameWay {
        places.extend(way.places.iter().rev().skip(1));
    }

    Path {
        places,
        closed: finish == Finish::Loop,
    }
}

/// Holds a document against the route it names. Answers every refusal it can find.
pub fn examine(document: &Document, facts: &Facts, ceilings: &Ceilings) -> Result<Examined, Vec<Refusal>> {
    look(document, facts, ceilings)?.examined()
}

/// The way of a document on the ground, and what there is against it.
struct Looked {
    steps: Vec<Step>,
    remarks: Remarks,
    description: Description,
    /// The way as listed, as it is gone, and the bytes of that. `None` when it has too many points to lay out, which is
    /// refused.
    laid: Option<(Path, Path, usize)>,
    refusals: Vec<Refusal>,
}

impl Looked {
    fn examined(self) -> Result<Examined, Vec<Refusal>> {
        match self.laid {
            Some((way, whole, line_bytes)) if self.refusals.is_empty() => Ok(Examined {
                steps: self.steps,
                remarks: self.remarks,
                description: self.description,
                way,
                whole,
                line_bytes,
            }),
            _ => Err(self.refusals),
        }
    }
}

/// Where the way itself does not hold together nothing more can be said of it, and that is the error.
fn look(document: &Document, facts: &Facts, ceilings: &Ceilings) -> Result<Looked, Vec<Refusal>> {
    let steps = steps(document, facts)?;
    let lines: Vec<&Line> = facts.source.segments.iter().map(|segment| &segment.line).collect();
    let ends = {
        let [from, to] = [steps[0], steps[steps.len() - 1]];
        [lines[from.line].at(from.reversed)[0], lines[to.line].at(to.reversed)[1]]
    };
    let is_closed = ends[0] == ends[1];
    let run = Run {
        steps,
        closed: is_closed,
    };
    // Counted before it is laid out: a document can list a long segment thousands of times.
    let out = points(&run, |at| lines[at].positions.len());
    let is_long = match document.finish {
        Finish::ReturnSameWay => 2 * out - 1 > ceilings.line_points,
        Finish::Loop | Finish::OneWay => out > ceilings.line_points,
    };
    let positions: Option<Vec<Position>> = (!is_long).then(|| along(&run, |at| &lines[at].positions[..]).collect());
    let steps = run.steps;

    let mut refusals = Vec::new();
    match document.finish {
        Finish::Loop if !is_closed => refusals.push(Code::LoopOpen.into()),
        Finish::OneWay | Finish::ReturnSameWay if is_closed => refusals.push(Code::ClosesOnItself.into()),
        _ => {}
    }
    let is_at = |spot: Spot, [longitude, latitude]: Place| {
        // Not the other way round: a number that is no number is at no place.
        distance_between((spot.latitude, spot.longitude), (latitude, longitude)) <= PLACE_TOLERANCE_M
    };
    let [first, last] = ends.map(to_longitude_latitude);
    if !is_at(document.start, first) {
        refusals.push(Code::StartElsewhere.into());
    }
    if document.end.is_some_and(|end| !is_at(end, last)) {
        refusals.push(Code::EndElsewhere.into());
    }

    let used: BTreeSet<usize> = steps.iter().map(|step| step.line).collect();
    let assembly = assemble(&lines, ceilings.ground);
    let is_repeated = is_repeated(&steps, &used, &assembly, positions.as_deref(), ceilings);
    // Of ground that nobody has examined it cannot be said that there is nothing to look at.
    let is_examined = assembly.ground.is_some() && (is_repeated.is_some() || is_long);
    if !is_examined {
        refusals.push(Code::GroundNotExamined.into());
    }
    match (is_repeated, document.repeats_ground) {
        (Some(true), false) => refusals.push(Code::RepeatUndeclared.into()),
        (Some(false), true) => refusals.push(Code::RepeatNotThere.into()),
        _ => {}
    }
    refusals.extend(against_one_way(document, facts, &steps));

    let entries: Vec<&[Entry]> = used.iter().map(|&at| &facts.source.segments[at].entries[..]).collect();
    let description = describe(facts.source.family, &entries);
    if description.activity != document.activity {
        refusals.push(Code::ActivityMismatch.into());
    }
    let remarks = remarks(facts, &assembly, &used, &description);
    for remark in remarks
        .keys()
        .filter(|remark| !document.accepted_remarks.contains(*remark))
    {
        refusals.push(Refusal::about(Code::RemarkNotAccepted, remark));
    }
    // The text is the document's own, so it is only told which when it is a code of ours.
    let is_there = |remark: &&String| remarks.contains_key(*remark);
    if is_examined && document.accepted_remarks.iter().any(|remark| !is_there(&remark)) {
        refusals.push(Code::RemarkNotThere.into());
    }

    let laid = positions.map(|positions| {
        let way = Path {
            places: positions.into_iter().map(to_longitude_latitude).collect(),
            closed: is_closed,
        };
        let whole = as_gone(&way, document.finish);
        let (_, bytes) = line_size(whole.places.iter().copied());

        (way, whole, bytes)
    });
    if laid.as_ref().is_none_or(|(_, _, bytes)| *bytes > ceilings.line_bytes) {
        refusals.push(Code::OverLimit.into());
    }

    Ok(Looked {
        steps,
        remarks,
        description,
        laid,
        refusals,
    })
}

/// Whether the way goes over the same ground more than once. `None` when nobody can say. A segment that is listed twice
/// is, however short, and so are two that lie on each other by the rule of the route's own remark. What is left is
/// where one leads on to the next.
fn is_repeated(
    steps: &[Step],
    used: &BTreeSet<usize>,
    assembly: &Assembly,
    positions: Option<&[Position]>,
    ceilings: &Ceilings,
) -> Option<bool> {
    let lie_on_each_other = |contact: &&Contact| {
        contact.kind == Kind::RepeatedGround && contact.reaches.iter().all(|reach| used.contains(&reach.line))
    };
    let contacts = assembly.ground.iter().flat_map(|ground| ground.touching(used));

    if steps.len() > used.len() || contacts.filter(lie_on_each_other).count() > 0 {
        return Some(true);
    }

    goes_twice(positions?, ceilings.ground)
}

/// The segments of the document in the route, each beginning exactly where the one before it ends.
fn steps(document: &Document, facts: &Facts) -> Result<Vec<Step>, Vec<Refusal>> {
    let at: HashMap<(&str, &str), usize> = facts
        .segments
        .iter()
        .enumerate()
        .map(|(at, segment)| ((segment.namespace.as_str(), segment.local_id.as_str()), at))
        .collect();
    if document.segments.is_empty() {
        return Err(vec![Code::NoSegments.into()]);
    }

    let mut steps = Vec::with_capacity(document.segments.len());
    let mut refusals = Vec::new();
    for (segment, number) in document.segments.iter().zip(1..) {
        match at.get(&(segment.namespace.as_str(), segment.local_id.as_str())) {
            None => refusals.push(Refusal::at(Code::SegmentMissing, number)),
            Some(&line) if facts.source.segments[line].line.is_degenerate() => {
                refusals.push(Refusal::at(Code::SegmentWithoutLength, number));
            }
            Some(&line) => steps.push(Step {
                line,
                reversed: segment.direction == Direction::Backward,
            }),
        }
    }
    if !refusals.is_empty() {
        return Err(refusals);
    }

    let ends = |step: Step| facts.source.segments[step.line].line.at(step.reversed);
    let broken: Vec<Refusal> = steps
        .windows(2)
        .zip(2..)
        .filter(|(pair, _)| ends(pair[0])[1] != ends(pair[1])[0])
        .map(|(_, number)| Refusal::at(Code::JoinBroken, number))
        .collect();

    match broken.is_empty() {
        true => Ok(steps),
        false => Err(broken),
    }
}

/// The source says of some ski tracks that they are one way, and never which way. Gone both ways, one of them is wrong.
fn against_one_way(document: &Document, facts: &Facts, steps: &[Step]) -> Option<Refusal> {
    let turns = document.finish == Finish::ReturnSameWay;
    let gone: HashSet<(usize, bool)> = steps.iter().map(|step| (step.line, step.reversed)).collect();

    steps
        .iter()
        .zip(1..)
        .filter(|(step, _)| facts.source.segments[step.line].is_one_way(facts.source.family))
        .find(|(step, _)| turns || gone.contains(&(step.line, !step.reversed)))
        .map(|(_, number)| Refusal::at(Code::AgainstOneWay, number))
}

/// What there is to look at on the segments used: for each remark every place it was found. So a place that is new is
/// told from one that was accepted, also when there are as many as before.
pub type Remarks = BTreeMap<String, Vec<Sight>>;

/// One place a remark is about. The segments that are used are in the [`fingerprint`] with their exact lines, so metres
/// along them mean the same for as long as the approval stands.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Sight {
    /// The segments that meet there, as one hash of their source identities.
    pub segments: String,
    /// Where it is on those of them that are used, each `[from, to]` in metres from where the source begins the segment.
    /// Of the others nothing is kept. Empty when the remark is about the segments as such.
    pub at: Vec<[f64; 2]>,
}

impl Sight {
    /// Whether having accepted this is having accepted the other, which is about the same segments: it is no more than
    /// [`SAME_PLACE_M`] from where it was.
    fn covers(&self, other: &Self) -> bool {
        self.at.len() == other.at.len()
            && self.at.iter().zip(&other.at).all(|(accepted, found)| {
                found[0] >= accepted[0] - SAME_PLACE_M && found[1] <= accepted[1] + SAME_PLACE_M
            })
    }

    /// Whether this ends too long before the other begins to cover it.
    fn is_before(&self, other: &Self) -> bool {
        self.at
            .first()
            .zip(other.at.first())
            .is_some_and(|(known, found)| known[1] + SAME_PLACE_M < found[0])
    }
}

/// What a segment says that whoever goes there is told: its marking, its grade by this route's entries, and water or
/// ice. For the person who reviews a way, segment by segment.
pub fn told_of(family: Family, segment: &SegmentSource) -> String {
    let marking = match segment.marking.as_deref() {
        Some("JA") => "marked",
        Some("SM") => "marked in season",
        Some("NEI") => "not marked",
        _ => "marking not said",
    };
    let stated = || segment.entries.iter().filter_map(|entry| entry.grade.as_deref());
    let grade = match stated().filter_map(Grade::from_source).max() {
        Some((_, hardest)) => hardest,
        None if stated().any(|code| code != "I") => "grade not understood",
        None if stated().next().is_some() => "not graded",
        None => "grade not said",
    };
    let water = match family {
        _ if segment.is_over_water(family) => ", by boat",
        Family::Ski if segment.follows.as_deref() == Some("VV") => ", over water or ice",
        _ => "",
    };

    format!("{marking}, {grade}{water}")
}

/// The remarks of the route ([`super::derive`]) that touch the segments used, and a grade those segments do not agree
/// on. A remark on the rest of the route is not among them.
pub fn remarks(facts: &Facts, assembly: &Assembly, used: &BTreeSet<usize>, description: &Description) -> Remarks {
    let (family, segments) = (facts.source.family, &facts.source.segments);
    let mut found = Remarks::new();
    for contact in assembly.ground.iter().flat_map(|ground| ground.touching(used)) {
        let lines = contact.reaches.iter().map(|reach| reach.line).collect();
        let is_used = |reach: &&Reach| used.contains(&reach.line);
        found.entry(contact.kind.code().to_owned()).or_default().push(Sight {
            segments: together(segments, &lines),
            at: contact.reaches.iter().filter(is_used).map(to_the_centimetre).collect(),
        });
    }

    let of = |lines: &BTreeSet<usize>| Sight {
        segments: together(segments, lines),
        at: Vec::new(),
    };
    let each = |applies: &dyn Fn(&SegmentSource) -> bool| -> Vec<Sight> {
        used.iter()
            .filter(|&&at| applies(&segments[at]))
            .map(|&at| of(&BTreeSet::from([at])))
            .collect()
    };
    // Said of the segments used together.
    let all = |applies: bool| if applies { vec![of(used)] } else { Vec::new() };
    let seasons: BTreeSet<&str> = used.iter().filter_map(|&at| segments[at].season.as_deref()).collect();
    let codes: BTreeSet<&str> = used
        .iter()
        .flat_map(|&at| &segments[at].entries)
        .filter_map(|entry| entry.grade.as_deref())
        .collect();
    let is_understood = codes
        .iter()
        .all(|&code| code == "I" || Grade::from_source(code).is_some());
    let said = [
        ("season_differs", all(seasons.len() > 1)),
        ("one_way", each(&|segment| segment.is_one_way(family))),
        ("over_water", each(&|segment| segment.is_over_water(family))),
        // By the codes as they stand: an approval that was given with these remarks holds with them.
        ("grade_mixed", all(codes.len() > 1 && is_understood)),
        ("grade_not_understood", all(!is_understood)),
    ];
    let entries = description.remarks.iter().map(|remark| (remark.code(), all(true)));
    found.extend(
        said.into_iter()
            .chain(entries)
            .filter(|(_, places)| !places.is_empty())
            .map(|(code, places)| (code.to_owned(), places)),
    );

    found
}

fn to_the_centimetre(reach: &Reach) -> [f64; 2] {
    [reach.from_m, reach.to_m].map(|metres| (metres * 100.0).round() / 100.0)
}

/// Some segments as one hash of their source identities, whatever their order.
fn together(segments: &[SegmentSource], lines: &BTreeSet<usize>) -> String {
    let identities: BTreeSet<_> = lines.iter().map(|&at| segments[at].line.identity).collect();
    let digest: Content = identities
        .iter()
        .fold(Sha256::new(), Digest::chain_update)
        .finalize()
        .into();

    hex::encode(&digest[..16])
}

/// Whether there is a place among the remarks that was not there when they were accepted.
fn has_new(remarks: &Remarks, accepted: &Remarks) -> bool {
    // In order along the segments, so that places that all moved a little find each other again.
    let by_segments = |places: &[Sight]| {
        let mut found: BTreeMap<String, VecDeque<Sight>> = BTreeMap::new();
        for place in places {
            found
                .entry(place.segments.clone())
                .or_default()
                .push_back(place.clone());
        }
        for places in found.values_mut() {
            places.make_contiguous().sort_by(|a, b| {
                let numbers = |sight: &Sight| sight.at.concat();
                numbers(a).partial_cmp(&numbers(b)).unwrap_or(Ordering::Equal)
            });
        }

        found
    };

    remarks.iter().any(|(code, places)| {
        let mut accepted = by_segments(accepted.get(code).map_or(&[], Vec::as_slice));

        // Each accepted place answers for one, so that a second crossing of the same two trails is new.
        by_segments(places).iter().any(|(segments, places)| {
            let left = accepted.entry(segments.clone()).or_default();

            places.iter().any(|place| {
                // Those that lie before this one lie before all that come after it, and need not be asked again.
                while left.front().is_some_and(|known| known.is_before(place)) {
                    left.pop_front();
                }

                match left.iter().position(|known| known.covers(place)) {
                    Some(at) => {
                        left.remove(at);
                        false
                    }
                    None => true,
                }
            })
        })
    })
}

/// What an approval rests on, as one hash: which review it is, how the outing goes and, for each segment of it in
/// order, its identity, direction, attributes, exact line and what its entries say of the route.
///
/// The numbering of rows and the order of the file are not in it, nor is **anything of the rest of the route**. What
/// happens there reaches the approval in one way only: when it puts a new remark on a segment that is used.
pub fn fingerprint(outing: Uuid, version: i32, document: &Document, facts: &Facts, steps: &[Step]) -> Content {
    let mut digest = Sha256::new();
    text(&mut digest, Some(FINGERPRINT));
    digest.update(outing.as_bytes());
    digest.update(version.to_le_bytes());
    digest.update([facts.source.family as u8]);
    text(&mut digest, Some(document.activity.code()));
    text(&mut digest, Some(document.finish.code()));
    digest.update((steps.len() as u64).to_le_bytes());
    // Each segment is gone through once, however many times it is listed.
    let mut segments: HashMap<usize, Content> = HashMap::new();
    for step in steps {
        digest.update([u8::from(step.reversed)]);
        digest.update(segments.entry(step.line).or_insert_with(|| segment(facts, step.line)));
    }

    digest.finalize().into()
}

/// All that a segment is and says of the route, as one hash.
fn segment(facts: &Facts, at: usize) -> Content {
    let (source, segment) = (&facts.source.segments[at], &facts.segments[at]);
    let mut digest = Sha256::new();
    text(&mut digest, Some(&segment.namespace));
    text(&mut digest, Some(&segment.local_id));
    for attribute in &segment.attributes {
        text(&mut digest, attribute.as_deref());
    }
    digest.update((source.line.positions.len() as u64).to_le_bytes());
    for position in &source.line.positions {
        coordinate(&mut digest, *position);
    }
    digest.update((segment.entries.len() as u64).to_le_bytes());
    for field in segment.entries.iter().flatten() {
        text(&mut digest, field.as_deref());
    }

    digest.finalize().into()
}

/// A review as it was stored.
#[derive(Debug, Clone)]
pub struct Review {
    pub outing: Uuid,
    pub version: i32,
    pub document: Document,
    /// What touched its segments then.
    pub remarks: Remarks,
    pub fingerprint: Vec<u8>,
}

/// Why an outing may not be followed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Lapse {
    /// The generation does not have the route.
    Withdrawn,
    /// The operator has stopped it.
    Suspended,
    /// What the approval rests on is not as it was.
    Changed,
    /// Something new touches it that nobody has looked at.
    Conflict,
    /// There is too much of it: the line is longer than may be followed, or the ground of the route more than is looked at.
    OverLimit,
    /// The day to look at it again has come.
    Expired,
    /// The review has not been held against this generation.
    NotJudged,
}

impl Lapse {
    pub const ALL: [Self; 7] = [
        Self::Withdrawn,
        Self::Suspended,
        Self::Changed,
        Self::Conflict,
        Self::OverLimit,
        Self::Expired,
        Self::NotJudged,
    ];

    pub fn code(self) -> &'static str {
        match self {
            Self::Withdrawn => "withdrawn",
            Self::Suspended => "suspended",
            Self::Changed => "changed",
            Self::Conflict => "conflict",
            Self::OverLimit => "over_limit",
            Self::Expired => "expired",
            Self::NotJudged => "not_judged",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|lapse| lapse.code() == code)
    }
}

/// Whether an approval holds in a generation, by what the generation has of the route (`None`: not the route). The same
/// answer whenever it is asked, so it can be stored.
pub fn judge(review: &Review, facts: Option<&Facts>, ceilings: &Ceilings) -> Result<Examined, Lapse> {
    let facts = facts.ok_or(Lapse::Withdrawn)?;
    let steps = steps(&review.document, facts).map_err(|_| Lapse::Changed)?;
    if fingerprint(review.outing, review.version, &review.document, facts, &steps)[..] != review.fingerprint[..] {
        return Err(Lapse::Changed);
    }

    let mut looked = look(&review.document, facts, ceilings).map_err(|_| Lapse::Changed)?;
    // A remark that was accepted and is gone leaves nothing to look at.
    looked.refusals.retain(|refusal| refusal.code != Code::RemarkNotThere);
    let is_too_much = |refusal: &Refusal| matches!(refusal.code, Code::OverLimit | Code::GroundNotExamined);
    if has_new(&looked.remarks, &review.remarks) || !looked.refusals.iter().all(is_too_much) {
        return Err(Lapse::Conflict);
    }

    looked.examined().map_err(|_| Lapse::OverLimit)
}

/// What is true of a review now, whatever generation is asked about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Standing {
    pub recheck_on: Date,
    pub is_suspended: bool,
}

/// Whether an outing may be followed on that day in Norway ([`day`]), and if not the one reason that is told. `judged`
/// is what was stored for the generation. The day and a suspension are never stored with it, so they count also in a
/// generation that was published before them, and **neither can make an outing followable**.
pub fn eligibility(judged: Result<(), Lapse>, standing: Standing, today: Date) -> Result<(), Lapse> {
    // The order of `Lapse`: a route that is gone, then what the operator has said, then the rest.
    [
        judged.err(),
        standing.is_suspended.then_some(Lapse::Suspended),
        (today >= standing.recheck_on).then_some(Lapse::Expired),
    ]
    .into_iter()
    .flatten()
    .min()
    .map_or(Ok(()), Err)
}
