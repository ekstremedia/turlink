//! Finding routes and reviewed outings, in an area or by name (`docs/route-catalogue.md`, "Finding routes"; the answer is
//! `docs/app-api.md`, "The route catalogue").
//!
//! It reads the catalogue's tables and nothing else: no account, trip or share. **The generation and the reviews are
//! the publication's** ([`super::publish`]), and the caller asks for both and for this inside one [`publish::read`],
//! so that a result is of one moment.
//!
//! **A path with neither a name nor a number** comes last when requested, under its nearby place if there is one.
//! Older clients leave those paths out. A **boat crossing** on foot or on wheels is never listed by itself.
//! An outing over one is a result as any outing is.
//!
//! The search is one statement. It finds the parts of line that cross the area, takes each route and each outing
//! once, at its part nearest the middle, counts and orders all of them and cuts the page. **A name is looked for in
//! the whole catalogue** and the area only says what is near ([`Found::in_area`]), unless the text is too short or
//! its matches too many for that ([`Bounds::nationwide`]). **What it looks at is bounded by [`Bounds`] and not by the
//! size of the page**, and over a bound it says so and lists nothing: a part of the candidates would be told as the
//! nearest ones.
//!
//! [`publish::read`]: super::publish::read

use std::time::Duration;

use laravel::db::{self, FromRow};
use laravel::str::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::closing::closed_in_part;
use super::describe::Activity;
use super::draw::Ceilings;
use super::publish::{Publication, STATEMENT_TIME};
use super::review::Lapse;
use super::rows::{Facts, Told};
use super::stage::failure;
use super::{Failure, Reason};
use crate::support::locale::text_key;

/// The longest side of an area that is searched, in metres.
pub const MAX_SIDE_M: f64 = 200_000.0;

/// What a side may be over that: rounding of whoever worked out the corners.
const SIDE_GRACE_M: f64 = 1.0;

/// Metres to a degree of latitude, on a sphere of the Earth's mean radius. Distances are measured flat, a degree of
/// longitude shortened as at the middle of the area: at the northern and southern edges of one of 200 km that is 3 %
/// off at 60 degrees north and 9 % at 80, which decides an order and no walking distance.
pub const DEGREE_M: f64 = 111_195.08;

/// A marked line or loop shorter than this is listed after everything else that matches as well: much of a town's
/// first page was path pieces, down to a few metres, that are no walk and pushed real ones off it.
const SHORT_LINE_M: f64 = 500.0;

/// A name carried by no more segments than this is looked up by the name without asking what the area holds
/// ([`Bounds::few_segments`]).
const FEW_SEGMENTS: i64 = 1_000;

/// The most segments the routes a text matches may have for the whole catalogue to be looked in
/// ([`Bounds::nationwide`]).
const NATIONWIDE_SEGMENTS: i64 = 10_000;

/// The fewest letters a text is looked for with inside a name and in the whole catalogue. A shorter one is looked for
/// at the beginning of the names in the area.
const LETTERS_WITHIN: usize = 3;

/// The fewest letters of a word that a name may hold something merely like ([`Word`]).
const LETTERS_LIKE: usize = 4;

/// How like, by `word_similarity` of `pg_trgm`, a part of a name has to be to a word that is not a part of it. Measured
/// on the national file: 0.65 loses a letter or two too many in long
/// words, and 0.6 takes every name with its first three letters for a word of four.
const LIKE: f64 = 0.6;
const LIKE_FOUR: f64 = 0.65;

/// PostgreSQL's `query_canceled`, which is what the time limit of a statement ends in.
const OUT_OF_TIME: &str = "57014";

/// An area in degrees, west to east and south to north, no side over [`MAX_SIDE_M`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Area {
    pub west: f64,
    pub south: f64,
    pub east: f64,
    pub north: f64,
}

/// Why four numbers are no area.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotAnArea {
    /// Not finite, outside the globe, or not in order.
    Invalid,
    /// A side is over [`MAX_SIDE_M`].
    TooLarge,
}

impl Area {
    /// `[west, south, east, north]`. The width is measured where the area is widest on the ground, which is on its
    /// side nearest the equator.
    pub fn new([west, south, east, north]: [f64; 4]) -> Result<Self, NotAnArea> {
        let is_on_the_globe = [west, south, east, north].iter().all(|number| number.is_finite())
            && (-180.0..=180.0).contains(&west)
            && (-180.0..=180.0).contains(&east)
            && (-90.0..=90.0).contains(&south)
            && (-90.0..=90.0).contains(&north);
        if !is_on_the_globe || west >= east || south >= north {
            return Err(NotAnArea::Invalid);
        }

        let nearest_the_equator = if south <= 0.0 && north >= 0.0 {
            0.0
        } else {
            south.abs().min(north.abs())
        };
        let height = (north - south) * DEGREE_M;
        let width = (east - west) * DEGREE_M * nearest_the_equator.to_radians().cos();
        if height.max(width) > MAX_SIDE_M + SIDE_GRACE_M {
            return Err(NotAnArea::TooLarge);
        }

        Ok(Self {
            west,
            south,
            east,
            north,
        })
    }

    /// The whole globe, far over [`MAX_SIDE_M`]: no visitor can ask for it. For the operator's look for a route by its
    /// name (`routes:find`), where what nearness orders matters little.
    pub const EVERYWHERE: Self = Self {
        west: -180.0,
        south: -90.0,
        east: 180.0,
        north: 90.0,
    };

    /// `[longitude, latitude]` of the middle.
    pub fn centre(self) -> [f64; 2] {
        [
            f64::midpoint(self.west, self.east),
            f64::midpoint(self.south, self.north),
        ]
    }

    /// A degree of longitude as a part of one of latitude, at the middle.
    fn narrowing(self) -> f64 {
        self.centre()[1].to_radians().cos()
    }
}

/// What is searched for.
#[derive(Debug, Clone, PartialEq)]
pub struct Search {
    pub area: Area,
    /// In the form of [`super::fold::fold`]. `None` finds every name; an empty one is no text and no name has it.
    pub text: Option<String>,
    /// Any of these, each once. None of them finds nothing.
    pub activities: Vec<Activity>,
    /// Optional difficulty grades (`easy`, `medium`, `demanding`, `expert`). Empty means all grades.
    pub grades: Vec<String>,
    /// Include unnamed paths, and look for them by nearby place.
    pub paths: bool,
}

/// What one search may look at. Over any of them it is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Bounds {
    /// Parts of line: those of the routes whose names match, or else those that cross the area.
    pub parts: i64,
    /// Routes and outings that match, before the page is cut.
    pub candidates: i64,
    /// Not a bound but where the search looks: the whole catalogue for a text whose routes have no more segments than
    /// this, nor more than [`Bounds::parts`], and are no more than [`Bounds::candidates`]; the area alone for any other.
    pub nationwide: i64,
    /// The longest the statement may run.
    pub time: Duration,
    /// Not a bound but where the search begins: a name carried by no more segments than this is looked up by the
    /// name, wherever the area is. The answer is the same either way, which the tests hold both ways to.
    pub few_segments: i64,
}

impl Default for Bounds {
    fn default() -> Self {
        Self {
            // The densest 200 km box of the national file (round Oslo) holds 62,300 parts and 5,900 results.
            parts: 100_000,
            candidates: 10_000,
            time: STATEMENT_TIME,
            nationwide: NATIONWIDE_SEGMENTS,
            few_segments: FEW_SEGMENTS,
        }
    }
}

/// Where a result stands in the order, and so where the page after it begins. The order is by these five in turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Position {
    /// No line of it is in the area: after every result that has one. `false` where the area alone was looked in.
    pub elsewhere: bool,
    /// How the name matches: 0 all of it, 1 its beginning, 2 every word is a part of it, 3 every word is a part of it
    /// or like one. 0 without a text. Unnamed paths always use 3, even when their nearby place matches exactly.
    pub rank: i32,
    /// 0 a followable outing that starts inside, 1 another outing whose start is shown and inside, 2 the rest,
    /// 3 an unnamed path, or in the original search a marked line or loop shorter than 500 m excluding boat crossings.
    pub tier: i32,
    /// From the middle of the area to the start, for tiers 0 and 1, otherwise to the line. Unnamed paths use
    /// the reverse length here so the longest ones come first.
    pub metres: i64,
    pub id: Uuid,
}

/// Why a result cannot be followed at all or can only be followed as [separate lines](super::itinerary::Course::Lines).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoFollow {
    /// A marked route with branches: there is no one way through it.
    Network,
    /// A marked route in parts that are not joined.
    Sections,
    /// A marked route of which it is not clear how it hangs together.
    Unclear,
    /// One marked line, over what may be sent to be followed ([`Ceilings::line_points`], [`Ceilings::line_bytes`]), or
    /// a part that branches of a route that is over it in all its lines.
    TooLong,
    /// A [suspension](super::closing) closes at least part of the marked route.
    PartClosed,
    /// Under half a metre of marked line, which is told as none.
    TooShort,
    /// A marked route that is a boat crossing from end to end.
    Boat,
    Expired,
    Suspended,
    /// The operator has switched off new starts of Follow.
    Off,
    /// A walker's route that no reviewer has approved yet.
    InReview,
}

/// How a result can be followed now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Follow {
    /// As one line: a reviewed outing, or a marked route that is one line or loop.
    Line,
    /// As the lines it is made of, a marked route that is no one line. The reason is why it is none, which is told all
    /// the same: an app that follows one line alone has nothing else to say of it.
    Lines(NoFollow),
    /// Not at all. The reason is one of [`NoFollow::NO_ONE_LINE`] only where all its lines together have too many points.
    No(NoFollow),
}

/// What is stored of a marked route, or of one part of it, that [`Follow::of_route`] judges it by.
pub(super) struct Marked<'a> {
    /// How much of it is by boat.
    pub crossing: Option<&'a str>,
    pub shape: &'a str,
    /// Whether the one way through it is within the limits of a line. Only one line or loop has a way.
    pub within_limits: Option<bool>,
    /// Of that way, and of a part without one the ground it has.
    pub length_m: Option<f64>,
    /// Of all the lines of the route, for a part of it too: they are not counted part by part. Nothing is asked of them
    /// where there is a way.
    pub lines: LineFacts,
    /// Whether the route is among those [`closed_in_part`].
    pub is_closed: bool,
}

/// What `route_mapped_facts` says of the lines of a route with no one way through it. Of any other it says nothing.
#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub(super) struct LineFacts {
    pub line_points: Option<i64>,
    pub line_m: Option<f64>,
    pub mapped_m: Option<f64>,
}

impl Follow {
    /// How a marked route can be followed. Nobody has to have reviewed it. **This is the one place that says so**: a
    /// list, a preview and what is handed out agree because they all ask here, whatever shape the route has.
    pub(super) fn of_route(follow_off: bool, route: &Marked) -> Self {
        let is_within = route.within_limits.unwrap_or_else(|| {
            let most = Ceilings::default().line_points;

            route
                .lines
                .line_points
                .is_some_and(|points| usize::try_from(points).is_ok_and(|points| points <= most))
        });
        let length_m = route.length_m.or(route.lines.line_m);
        let no_one_line = match (route.within_limits, route.shape) {
            (Some(_), _) => None,
            (None, "network") => Some(NoFollow::Network),
            (None, "sections") => Some(NoFollow::Sections),
            (None, _) => Some(NoFollow::Unclear),
        };
        // The first that applies is told. **One that is no one line is not told as too long**: over parts that can be
        // followed one by one, the apps from before `follow_lines` leave out the sentence for `sections` alone.
        let refusal = [
            (follow_off, NoFollow::Off),
            (route.crossing == Some("all"), NoFollow::Boat),
            (route.is_closed, NoFollow::PartClosed),
            (length_m.map(whole_metres) == Some(0), NoFollow::TooShort),
            (!is_within, no_one_line.unwrap_or(NoFollow::TooLong)),
        ]
        .into_iter()
        .find_map(|(applies, reason)| applies.then_some(reason));

        match (refusal, no_one_line) {
            (Some(reason), _) => Self::No(reason),
            (None, None) => Self::Line,
            (None, Some(reason)) => Self::Lines(reason),
        }
    }

    pub(super) fn is_line(self) -> bool {
        self == Self::Line
    }

    pub(super) fn is_lines(self) -> bool {
        matches!(self, Self::Lines(_))
    }

    /// The text key of why it cannot be followed as one line.
    pub(super) fn reason(self) -> Option<&'static str> {
        match self {
            Self::Line => None,
            Self::Lines(reason) | Self::No(reason) => Some(reason.key()),
        }
    }
}

impl NoFollow {
    /// The reasons that only say there is no one line. What is refused for one of them has too many points in all its
    /// lines together.
    pub(super) const NO_ONE_LINE: [Self; 3] = [Self::Network, Self::Sections, Self::Unclear];

    /// Why an outing that is shown cannot be followed, or `None` when it can. `shows_start` is false for a suspended
    /// one. **With Follow switched off every outing says so**, also one that has a reason of its own, which stays
    /// when the switch is turned on again.
    pub(super) fn of_outing(follow_off: bool, followable: bool, shows_start: bool) -> Option<Self> {
        match (follow_off, followable, shows_start) {
            (true, ..) => Some(Self::Off),
            (false, true, _) => None,
            (false, false, true) => Some(Self::Expired),
            (false, false, false) => Some(Self::Suspended),
        }
    }

    /// The text key a client shows.
    pub fn key(self) -> &'static str {
        match self {
            Self::Network => text_key("catalogue.follow.network"),
            Self::Sections => text_key("catalogue.follow.sections"),
            Self::Unclear => text_key("catalogue.follow.unclear"),
            Self::TooLong => text_key("catalogue.follow.too_long"),
            Self::PartClosed => text_key("catalogue.follow.part_closed"),
            Self::TooShort => text_key("catalogue.follow.too_short"),
            Self::Boat => text_key("catalogue.follow.boat"),
            Self::Expired => text_key("catalogue.follow.expired"),
            Self::Suspended => text_key("catalogue.follow.suspended"),
            Self::Off => text_key("catalogue.follow.off"),
            Self::InReview => text_key("catalogue.follow.in_review"),
        }
    }
}

/// What is said of a route or an outing wherever it is shown, in a result list and in a preview. A key without a
/// value is left out.
#[derive(Debug, Clone, Serialize)]
pub struct Summary {
    /// Only for a walk shared by a person. Its revision is independent of the catalogue's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub community_revision: Option<String>,
    /// `route` or `outing`.
    pub kind: &'static str,
    /// The route's public id, or the outing's.
    pub id: Uuid,
    /// An outing's route.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route_id: Option<Uuid>,
    /// Whether an outing uses every segment of its route for the same activity. It is then the one result for both.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub covers_route: Option<bool>,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// A nearby place for a path with no name or number. The client supplies the localised wording.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
    /// Combined mapped length when there is no single way through, without gaps or boat crossings.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mapped_m: Option<i64>,
    /// The maintainer's number of a route that has no name, which it is then called by. A made-up number is never told.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub number: Option<String>,
    pub activity: String,
    pub special_types: Vec<String>,
    pub grade_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grade: Option<String>,
    pub shape: String,
    pub sections: i32,
    /// Along the one marked line of a route. No walking distance.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length_m: Option<i64>,
    /// `unmarked` or `partly`. Left out for one that is marked, and where it is not said.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marking: Option<String>,
    /// On foot or on wheels over water: `part` of the way or `all` of it, which is then a boat crossing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crossing: Option<String>,
    /// How much of `length_m`, or of an outing's `total_m`, is by boat. A client tells the length without it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crossing_m: Option<i64>,
    /// How an outing ends.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finish: Option<String>,
    /// To an outing's other end, when it has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub one_way_m: Option<i64>,
    /// All of an outing as it is gone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_m: Option<i64>,
    /// `[west, south, east, north]` of all of it, not of what is in an area.
    pub bounds: [f64; 4],
    /// Only a reviewed start: the source has none. `[longitude, latitude]`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<[f64; 2]>,
    /// The day the outing's start and way were reviewed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reviewed_on: Option<String>,
    /// Whether it can be followed as one line.
    pub follow: bool,
    /// Why not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub follow_reason: Option<&'static str>,
    /// Whether a route that is no one line can be followed as the lines it is made of.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub follow_lines: bool,
}

/// One row of a result list, as it is answered.
#[derive(Debug, Clone, Serialize)]
pub struct Hit {
    /// A contributed match outside the area still precedes official results inside it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub walker_elsewhere: bool,
    /// Up to 64 approved longitude/latitude pairs for a contribution, which has no national vector tiles.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub walker_path: Option<Vec<[f64; 2]>>,
    #[serde(flatten)]
    pub summary: Summary,
    /// Whether a start is given and inside the area. `false` says nothing about a result without one.
    pub starts_inside: bool,
    /// On the line, inside the area: where it matched. Of a result elsewhere, the line's point nearest the middle. No
    /// start and no trailhead.
    pub marker: [f64; 2],
    /// The piece of line the marker is on, by its number among those of the route (`route_parts_in_order`).
    pub part: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drawing: Option<Box<RawValue>>,
}

/// The results of a search that follow a position.
#[derive(Debug, Clone, Default)]
pub struct Found {
    /// How many routes and outings match in all, before and after the position alike.
    pub total: i64,
    /// How many of them have a line in the area, which are the first of the order. Only where the whole catalogue was
    /// looked in: otherwise all of them have one, and there is no saying how many are elsewhere.
    pub in_area: Option<i64>,
    /// Those that follow the position asked for, in order, at most as many as were asked for.
    pub results: Vec<(Position, Hit)>,
}

/// What a search came to.
#[derive(Debug, Clone)]
pub enum Outcome {
    Found(Found),
    /// A bound was reached: there is no saying which are first.
    TooBroad,
}

/// Whether a search ended because it ran out of [`Bounds::time`].
pub fn ran_out_of_time(error: &laravel::Error) -> bool {
    error
        .downcast_ref::<Failure>()
        .is_some_and(|failure| failure.detail.as_deref() == Some(OUT_OF_TIME))
}

/// What a review this publication serves shows of its outing now.
#[derive(Serialize)]
pub(super) struct Listed {
    review: i64,
    followable: bool,
    shows_start: bool,
    stands: bool,
}

/// Whether an outing that goes over all of its route (`route_outing_covers`) may stand for it, so that the two are told
/// as one. Not once its review has run out: the outing would keep its route from being followed.
pub(super) fn may_stand_for_route(eligibility: Result<(), Lapse>) -> bool {
    eligibility != Err(Lapse::Expired)
}

/// The reviews with something to show: one that is followable, expired or suspended. Any other has lapsed, and its
/// route stands alone. A suspended outing shows no start: that is what is doubted.
pub(super) fn listed(publication: &Publication) -> Vec<Listed> {
    publication
        .reviews
        .iter()
        .map(|review| Listed {
            review: review.review_id,
            followable: review.eligibility.is_ok(),
            shows_start: review.eligibility != Err(Lapse::Suspended),
            stands: may_stand_for_route(review.eligibility),
        })
        .collect()
}

/// One row of the statement below. Every one says whether a bound was reached and how many match; the rest are empty
/// over a bound, and in the one row of an empty page.
struct Row {
    place: Place,
    facts: Facts,
}

/// What a row says beside what its result is told as: the search as a whole, and where the result stands.
#[derive(FromRow)]
struct Place {
    is_too_broad: bool,
    everywhere: bool,
    total: i64,
    in_area: i64,
    group_id: Option<i32>,
    elsewhere: Option<bool>,
    rank: Option<i32>,
    tier: Option<i32>,
    metres: Option<i64>,
    x: Option<f64>,
    y: Option<f64>,
    part: Option<i64>,
}

impl FromRow for Row {
    fn from_row(row: &db::Row) -> laravel::Result<Self> {
        Ok(Self {
            place: Place::from_row(row)?,
            facts: Facts::from_row(row)?,
        })
    }
}

/// The results of a publication that come after `after` in the order, at most `limit` of them. Call it inside the
/// [`publish::read`](super::publish::read) that gave the publication.
///
/// An error carries the database's code and never its message, which can quote what was typed.
pub async fn search(
    publication: &Publication,
    search: &Search,
    after: Option<Position>,
    limit: usize,
    bounds: Bounds,
) -> laravel::Result<Outcome> {
    // Without an activity, or with a text that no name can have, there is nothing to ask.
    if search.activities.is_empty() || search.text.as_deref() == Some("") {
        return Ok(Outcome::Found(Found::default()));
    }
    let rows = rows(publication, search, after, limit, bounds).await.map_err(failure)?;
    if rows.first().is_some_and(|row| row.place.is_too_broad) {
        return Ok(Outcome::TooBroad);
    }

    let total = rows.first().map_or(0, |row| row.place.total);
    let in_area = rows
        .first()
        .filter(|row| row.place.everywhere)
        .map(|row| row.place.in_area);
    let follow_off = publication.follow_off;
    let closed = closed_in_part(publication.generation_id).await.map_err(failure)?;
    let results = rows.into_iter().filter(|row| row.facts.id.is_some()).map(|row| {
        let is_closed = row.place.group_id.is_some_and(|group| closed.contains_key(&group));

        hit(row, follow_off, is_closed)
    });

    Ok(Outcome::Found(Found {
        total,
        in_area,
        results: results
            .collect::<Option<_>>()
            .ok_or_else(|| Failure::from(Reason::Database))?,
    }))
}

/// A word of a text, as a name is held to it.
#[derive(Debug, PartialEq, Serialize)]
struct Word<'a> {
    word: &'a str,
    /// A regular expression that matches every name the word is a part of or may be like, or nothing for a word too
    /// short to be like anything. It spares all the other names the working out of how like they are.
    pattern: Option<String>,
    /// How like a part of a name has to be.
    at: f64,
}

impl<'a> Word<'a> {
    fn new(word: &'a str) -> Self {
        let letters: Vec<char> = word.chars().collect();
        // Sharing enough trigrams for [`LIKE`] takes one from within the word, since only three are not: those at its
        // ends. (A word that repeats itself has fewer, and loses a likeness no one would miss.) Letters and digits are
        // no syntax.
        let pattern = (letters.len() >= LETTERS_LIKE).then(|| {
            let within: Vec<String> = letters.windows(3).map(|three| three.iter().collect()).collect();

            within.join("|")
        });
        let at = if letters.len() == LETTERS_LIKE { LIKE_FOUR } else { LIKE };

        Self { word, pattern, at }
    }
}

/// The words a folded text is looked for by, and a regular expression every name that matches it also matches: a text
/// of few letters begins a name, and any other has each of its words in it or something like it, the longest too.
fn looked_for(text: &str) -> (Vec<Word<'_>>, String) {
    if text.chars().filter(|&letter| letter != ' ').count() < LETTERS_WITHIN {
        return (Vec::new(), format!("^{text}"));
    }
    let words: Vec<Word> = text.split(' ').map(Word::new).collect();
    let longest = words.iter().max_by_key(|word| word.word.chars().count());
    let first = longest.map(|word| word.pattern.clone().unwrap_or_else(|| word.word.to_owned()));

    (words, first.unwrap_or_default())
}

async fn rows(
    publication: &Publication,
    search: &Search,
    after: Option<Position>,
    limit: usize,
    bounds: Bounds,
) -> laravel::Result<Vec<Row>> {
    // Only for the transaction this is read in. **No parallel workers**: they take shared memory from one pool,
    // and ten readers of the densest box emptied it (`500`). One reader gains little from them.
    let time = bounds.time.as_millis().max(1).to_string();
    db::query!(
        "SELECT set_config('statement_timeout', {time}, true),
                set_config('max_parallel_workers_per_gather', '0', true)"
    )
    .statement()
    .await?;

    let generation = publication.generation_id;
    let Area {
        west,
        south,
        east,
        north,
    } = search.area;
    let [centre_x, centre_y] = search.area.centre();
    let narrowing = search.area.narrowing();
    let paths = search.paths;
    let has_text = search.text.is_some();
    let text = search.text.clone().unwrap_or_default();
    let (words, first) = looked_for(&text);
    // One or two letters are looked for at the beginning of a name alone, and in the area alone.
    let is_within = !words.is_empty();
    let words = serde_json::to_string(&words)?;
    let activities = serde_json::to_string(&search.activities)?;
    let has_grades = !search.grades.is_empty();
    let grades = serde_json::to_string(&search.grades)?;
    let reviews = serde_json::to_string(&listed(publication))?;
    let (parts, probe) = (bounds.parts, bounds.parts.saturating_add(1));
    let (candidates, few_segments) = (bounds.candidates, bounds.few_segments);
    let nationwide = bounds.nationwide.min(bounds.parts);
    let nationwide_probe = nationwide.saturating_add(1);
    let reviewed = i64::try_from(publication.reviews.len())?;
    let limit = i64::try_from(limit)?;
    let has_after = after.is_some();
    let Position {
        elsewhere,
        rank,
        tier,
        metres,
        id,
    } = after.unwrap_or(Position {
        elsewhere: false,
        rank: 0,
        tier: 0,
        metres: 0,
        id: Uuid::nil(),
    });

    // `flat`, `centre` and each measured line are in degrees of latitude both ways, so that nearness is nearness on
    // the ground. `area` is not materialized so that the planner sees the box's numbers: it took every box to hold
    // one part otherwise, and looped. `OFFSET 0` keeps a geometry from being worked out wherever it is named.
    db::query!(
        "WITH area AS NOT MATERIALIZED (
             SELECT ST_MakeEnvelope({west}, {south}, {east}, {north}, 4326) AS box,
                    ST_MakeEnvelope({west}::float8 * {narrowing}::float8, {south},
                                    {east}::float8 * {narrowing}::float8, {north}, 4326) AS flat,
                    ST_SetSRID(ST_MakePoint({centre_x}::float8 * {narrowing}::float8, {centre_y}), 4326) AS centre
         ),
         words AS MATERIALIZED (
             SELECT w.word, w.pattern, w.at
               FROM jsonb_to_recordset({words}::jsonb) AS w (word text, pattern text, at float8)
         ),
         -- `first` spares all but a few names the rest. `OFFSET 0` keeps the rank from being worked out twice.
         named AS MATERIALIZED (
             SELECT n.group_id, n.segments, r.rank
               FROM (SELECT group_id, folded, cardinality(feature_ids) AS segments FROM route_names
                      WHERE generation_id = {generation}
                     UNION ALL
                     SELECT group_id, folded, feature_count FROM route_tile_labels
                      WHERE {paths} AND generation_id = {generation} AND folded IS NOT NULL) n
              CROSS JOIN LATERAL (
                    SELECT CASE WHEN n.folded = {text}::text THEN 0
                                WHEN starts_with(n.folded, {text}::text) THEN 1
                                WHEN {is_within} AND NOT EXISTS (
                                     SELECT 1 FROM words w WHERE strpos(n.folded, w.word) = 0) THEN 2
                                WHEN {is_within} AND NOT EXISTS (
                                     SELECT 1 FROM words w
                                      WHERE strpos(n.folded, w.word) = 0
                                        AND (w.pattern IS NULL OR n.folded !~ w.pattern
                                             OR word_similarity(w.word, n.folded) < w.at)) THEN 3
                           END AS rank
                    OFFSET 0) r
              WHERE {has_text} AND n.folded ~ {first}::text AND r.rank IS NOT NULL
         ),
         matched_routes AS MATERIALIZED (SELECT DISTINCT group_id FROM named),
         -- The segments of those routes, read by their keys before any line is: the whole catalogue is looked in for
         -- a text long enough whose routes a search can look at wherever they are. One more than that many is read.
         routed AS MATERIALIZED (
             SELECT m.group_id, e.feature_id
               FROM matched_routes m
              CROSS JOIN LATERAL (SELECT feature_id FROM route_edges
                                   WHERE generation_id = {generation} AND group_id = m.group_id
                                  OFFSET 0) e
              -- Every review may add an outing beside its route to the candidates.
              WHERE {is_within} AND (SELECT count(*) FROM matched_routes) + {reviewed} <= {candidates}
              LIMIT {nationwide_probe}
         ),
         -- Else the area alone, looked up by the name or by the area. A name of few segments is looked up by it
         -- wherever the area is, and a name of more only where the area holds more than a search looks at: part for
         -- part the area is read several times faster.
         how AS MATERIALIZED (
             SELECT w.everywhere,
                    NOT w.everywhere AND {has_text} AND n.segments <= {parts}
                    AND (n.segments <= {few_segments}
                         OR {parts} < (SELECT count(*)
                                         FROM (SELECT 1 FROM route_parts p CROSS JOIN area a
                                                WHERE p.generation_id = {generation} AND p.line && a.box
                                                LIMIT {probe}) held)) AS by_name
               FROM (SELECT {is_within} AND (SELECT count(*) FROM matched_routes) + {reviewed} <= {candidates}
                            AND (SELECT count(*) FROM routed) <= {nationwide} AS everywhere) w
              CROSS JOIN (SELECT coalesce(sum(segments), 0) AS segments FROM named) n
         ),
         -- `LATERAL` and `OFFSET 0` look each one up by its key: the planner cannot tell how many names a text has,
         -- and hashed every part for one.
         named_parts AS MATERIALIZED (
             SELECT p.feature_id, p.part, p.line
               FROM (SELECT DISTINCT e.feature_id
                       FROM matched_routes m
                      CROSS JOIN LATERAL (SELECT feature_id FROM route_edges
                                           WHERE generation_id = {generation} AND group_id = m.group_id
                                          OFFSET 0) e) f
              CROSS JOIN LATERAL (SELECT feature_id, part, line FROM route_parts
                                   WHERE generation_id = {generation} AND feature_id = f.feature_id
                                  OFFSET 0) p
              LIMIT {probe}
         ),
         -- The parts in the area, and where the whole catalogue is looked in all of the matched routes', each then
         -- with its route.
         crossing AS MATERIALIZED (
             SELECT l.group_id, l.feature_id, l.part, NOT l.inside AS elsewhere,
                    -- The nearest point of a line that leaves the area may lie outside it: only the piece inside is
                    -- measured then. Most lines are inside whole, and are not cut.
                    CASE WHEN NOT l.inside OR l.line @ a.box
                              THEN ST_Distance(ST_Scale(l.line, {narrowing}::float8, 1), a.centre)
                         ELSE coalesce(
                              ST_Distance(ST_Intersection(ST_Scale(l.line, {narrowing}::float8, 1), a.flat), a.centre),
                              ST_Distance(ST_Scale(l.line, {narrowing}::float8, 1), a.centre))
                    END * {DEGREE_M}::float8 AS metres
               FROM ((SELECT r.group_id, p.feature_id, p.part, p.line,
                             p.line && a.box AND (p.line @ a.box OR ST_Intersects(p.line, a.box)) AS inside
                        FROM routed r CROSS JOIN area a
                       CROSS JOIN LATERAL (SELECT feature_id, part, line FROM route_parts
                                            WHERE generation_id = {generation} AND feature_id = r.feature_id
                                           OFFSET 0) p
                       WHERE (SELECT everywhere FROM how)
                       LIMIT {probe})
                     UNION ALL
                     (SELECT NULL::integer, p.feature_id, p.part, p.line, true
                        FROM named_parts p CROSS JOIN area a
                       WHERE (SELECT by_name FROM how)
                         AND p.line && a.box AND (p.line @ a.box OR ST_Intersects(p.line, a.box)))
                     UNION ALL
                     (SELECT NULL::integer, p.feature_id, p.part, p.line, true
                        FROM route_parts p CROSS JOIN area a
                       WHERE NOT (SELECT everywhere OR by_name FROM how) AND p.generation_id = {generation}
                         AND p.line && a.box AND (p.line @ a.box OR ST_Intersects(p.line, a.box))
                       LIMIT {probe})) l
              CROSS JOIN area a
         ),
         near AS MATERIALIZED (
             SELECT DISTINCT ON (group_id) group_id, feature_id, part, elsewhere, metres
               FROM (SELECT e.group_id, c.feature_id, c.part, c.elsewhere, c.metres
                       FROM crossing c
                       JOIN route_edges e ON e.generation_id = {generation} AND e.feature_id = c.feature_id
                      WHERE NOT (SELECT everywhere FROM how)
                      UNION ALL
                     SELECT group_id, feature_id, part, elsewhere, metres
                       FROM crossing
                      WHERE (SELECT everywhere FROM how)) n
              ORDER BY group_id, elsewhere, metres, feature_id, part
         ),
         best AS (
             SELECT DISTINCT ON (group_id) group_id, rank FROM named ORDER BY group_id, rank
         ),
         listed AS MATERIALIZED (
             SELECT o.public_id AS id, v.review, v.followable, v.shows_start, g.id AS group_id, i.public_id AS route_id,
                    c.feature_ids, r.document ->> 'activity' AS activity,
                    (r.document -> 'start' ->> 'longitude')::float8 AS start_x,
                    (r.document -> 'start' ->> 'latitude')::float8 AS start_y,
                    -- Every segment of the route, for what the route is for: the route is then not told apart.
                    coalesce(route_outing_covers({generation}, g.id, c.feature_ids, r.document ->> 'activity'),
                             false) AND v.stands AS covers_route
               FROM jsonb_to_recordset({reviews}::jsonb) AS v (review bigint, followable boolean, shows_start boolean,
                                                              stands boolean)
               JOIN route_reviews r ON r.id = v.review
               JOIN route_outings o ON o.id = r.outing_id
               JOIN route_identities i ON i.id = o.identity_id
               JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id AND c.lapse IS NULL
               JOIN route_groups g ON g.generation_id = {generation} AND g.identity_id = o.identity_id
               -- Only of a route that is a candidate, one with a line in the area or, where the whole catalogue is
               -- looked in, any that matches: no other outing can be a result, or stand for its route. Coverage is
               -- worked out for these, not for every review in the country.
               JOIN near h ON h.group_id = g.id
         ),
         candidates AS MATERIALIZED (
             SELECT i.public_id AS id, NULL::bigint AS review, n.elsewhere,
                    CASE WHEN s.label = 'unnamed' THEN 3 ELSE coalesce(b.rank, 0) END AS rank,
                    CASE WHEN s.label = 'unnamed' OR
                              (NOT {paths} AND s.line_length_m - coalesce(s.crossing_m, 0) < {SHORT_LINE_M})
                         THEN 3 ELSE 2 END AS tier,
                    -- The cursor sorts ascending on a non-negative distance. For unnamed paths alone, put
                    -- the longest first instead, using the mapped metres where the path has branches.
                    CASE WHEN s.label = 'unnamed' THEN 9223372036854775807::bigint - coalesce(
                         round(s.line_length_m - coalesce(s.crossing_m, 0))::bigint,
                         (SELECT round((v.measurements ->> 'mapped_m')::float8)::bigint FROM route_previews v
                           WHERE v.generation_id = s.generation_id AND v.group_id = s.group_id), 0)
                         ELSE round(n.metres)::bigint END AS metres, n.group_id, n.feature_id, n.part
               FROM near n
               JOIN route_summaries s
                 ON s.generation_id = {generation} AND s.group_id = n.group_id
                AND s.activity IN (SELECT jsonb_array_elements_text({activities}::jsonb))
                AND (NOT {has_grades} OR s.grade IN (SELECT jsonb_array_elements_text({grades}::jsonb)))
                AND ({paths} OR s.label <> 'unnamed') AND s.crossing IS DISTINCT FROM 'all'
               JOIN route_groups g ON g.generation_id = {generation} AND g.id = n.group_id
               JOIN route_identities i ON i.id = g.identity_id
               LEFT JOIN best b ON b.group_id = n.group_id
              WHERE (NOT {has_text} OR b.group_id IS NOT NULL)
                AND NOT EXISTS (SELECT 1 FROM listed l WHERE l.covers_route AND l.group_id = n.group_id)
             UNION ALL
             SELECT l.id, l.review, n.elsewhere, coalesce(b.rank, 0), t.tier,
                    round(CASE WHEN t.tier < 2
                               THEN ST_Distance(ST_SetSRID(ST_MakePoint(l.start_x * {narrowing}::float8, l.start_y),
                                                           4326), a.centre) * {DEGREE_M}::float8
                               ELSE n.metres END)::bigint,
                    l.group_id, n.feature_id, n.part
               FROM listed l
               JOIN (SELECT DISTINCT ON (l.id) l.id, c.feature_id, c.part, c.elsewhere, c.metres
                       FROM listed l
                      CROSS JOIN LATERAL unnest(l.feature_ids) AS f (feature_id)
                       JOIN crossing c ON c.feature_id = f.feature_id
                      ORDER BY l.id, c.elsewhere, c.metres, c.feature_id, c.part) n ON n.id = l.id
              CROSS JOIN area a
               LEFT JOIN best b ON b.group_id = l.group_id
              CROSS JOIN LATERAL (
                    SELECT CASE WHEN NOT (l.shows_start AND l.start_x BETWEEN {west} AND {east}
                                          AND l.start_y BETWEEN {south} AND {north}) THEN 2
                                WHEN l.followable THEN 0
                                ELSE 1 END AS tier) t
              WHERE l.activity IN (SELECT jsonb_array_elements_text({activities}::jsonb))
                AND (NOT {has_grades} OR (SELECT c.grade FROM route_outing_outcomes c
                                           WHERE c.generation_id = {generation} AND c.review_id = l.review)
                                         IN (SELECT jsonb_array_elements_text({grades}::jsonb)))
                AND (NOT {has_text} OR b.group_id IS NOT NULL)
         ),
         totals AS (
             SELECT (SELECT count(*) FROM candidates) AS total,
                    (SELECT count(*) FROM candidates WHERE NOT elsewhere) AS in_area,
                    (SELECT count(*) FROM crossing) > {parts}
                    -- Cut short while they were being looked up: a route can have segments without its name.
                    OR ((SELECT by_name FROM how) AND (SELECT count(*) FROM named_parts) > {parts})
                    OR (SELECT count(*) FROM candidates) > {candidates} AS is_too_broad
         ),
         page AS MATERIALIZED (
             SELECT c.*
               FROM candidates c
              WHERE NOT (SELECT is_too_broad FROM totals)
                AND (NOT {has_after}
                     OR (c.elsewhere, c.rank, c.tier, c.metres, c.id)
                        > ({elsewhere}, {rank}, {tier}, {metres}, {id}::uuid))
              ORDER BY c.elsewhere, c.rank, c.tier, c.metres, c.id
              LIMIT {limit}
         )
         SELECT t.is_too_broad, h.everywhere, t.total, t.in_area, p.id, p.group_id, l.route_id, p.elsewhere, p.rank, p.tier,
                p.metres, m.x, m.y,
                -- Its number among the route's parts: no internal number leaves.
                (SELECT n.number FROM route_parts_in_order({generation}, p.group_id) n
                  WHERE n.feature_id = p.feature_id AND n.part = p.part) AS part,
                l.covers_route, l.followable, l.shows_start, w.within_limits,
                -- Of a route with no one way through it, as stored. A catalogue measured before its lines were is
                -- measured here.
                (SELECT CASE WHEN v.measurements -> 'line_m' IS NOT NULL THEN v.measurements
                             ELSE route_mapped_facts({generation}, p.group_id, s.activity, s.shape) END
                   FROM route_previews v
                  WHERE s.shape NOT IN ('line', 'loop')
                    AND v.generation_id = {generation} AND v.group_id = p.group_id) AS line_facts,
                -- An outing is called what its route is called.
                called.label, called.name, called.number, labels.place,
                coalesce(s.activity, l.activity) AS activity,
                to_jsonb(coalesce(s.special_types, c.special_types)) AS special_types,
                coalesce(s.grade_state, c.grade_state) AS grade_state, coalesce(s.grade, c.grade) AS grade,
                coalesce(s.shape, CASE WHEN r.document ->> 'finish' = 'loop' THEN 'loop' ELSE 'line' END) AS shape,
                coalesce(s.section_count, 1) AS sections, s.line_length_m AS length_m,
                coalesce(s.marking, c.marking) AS marking, coalesce(s.crossing, c.crossing) AS crossing,
                coalesce(s.crossing_m, c.crossing_m) AS crossing_m,
                r.document ->> 'finish' AS finish, c.one_way_m, c.total_m,
                coalesce(s.west, c.west) AS west, coalesce(s.south, c.south) AS south,
                coalesce(s.east, c.east) AS east, coalesce(s.north, c.north) AS north,
                l.start_x, l.start_y, r.document ->> 'reviewed_on' AS reviewed_on,
                -- A suspended outing's is of its segments, never of the way it is gone.
                coalesce(s.drawing, CASE WHEN l.shows_start THEN c.drawing ELSE c.marked_drawing END)::text AS drawing
           FROM totals t
          CROSS JOIN how h
           LEFT JOIN page p ON true
           -- The marker, for the rows of the page alone: the nearest point of the piece inside the area, or of the
           -- whole piece for one elsewhere.
           LEFT JOIN LATERAL (
                 SELECT CASE WHEN p.elsewhere THEN ST_X(s.spot) / {narrowing}::float8
                             ELSE greatest({west}, least({east}, ST_X(s.spot) / {narrowing}::float8)) END AS x,
                        CASE WHEN p.elsewhere THEN ST_Y(s.spot)
                             ELSE greatest({south}, least({north}, ST_Y(s.spot))) END AS y
                   FROM route_parts q
                  CROSS JOIN area a
                  CROSS JOIN LATERAL (SELECT ST_Scale(q.line, {narrowing}::float8, 1) AS line OFFSET 0) f
                  CROSS JOIN LATERAL (
                        SELECT coalesce(ST_ClosestPoint(CASE WHEN NOT p.elsewhere
                                                             THEN ST_Intersection(f.line, a.flat) END, a.centre),
                                        ST_ClosestPoint(f.line, a.centre)) AS spot
                        OFFSET 0) s
                  WHERE q.generation_id = {generation} AND q.feature_id = p.feature_id AND q.part = p.part
                ) m ON true
           LEFT JOIN route_summaries called ON called.generation_id = {generation} AND called.group_id = p.group_id
           LEFT JOIN route_tile_labels labels ON labels.generation_id = {generation} AND labels.group_id = p.group_id
           LEFT JOIN route_summaries s
             ON p.review IS NULL AND s.generation_id = {generation} AND s.group_id = p.group_id
           LEFT JOIN route_traversals w
             ON p.review IS NULL AND w.generation_id = {generation} AND w.group_id = p.group_id
           LEFT JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = p.review
           LEFT JOIN route_reviews r ON r.id = p.review
           LEFT JOIN listed l ON l.review = p.review
          ORDER BY p.elsewhere, p.rank, p.tier, p.metres, p.id"
    )
    .select_as::<Row>()
    .await
}

/// A row with a result in it, as its place in the order and what is answered. `None` for one that lacks what every
/// result has.
fn hit(row: Row, follow_off: bool, is_closed: bool) -> Option<(Position, Hit)> {
    let Row { place, facts } = row;
    let position = Position {
        elsewhere: place.elsewhere?,
        rank: place.rank?,
        tier: place.tier?,
        metres: place.metres?,
        id: facts.id?,
    };
    let Told { summary, drawing } = facts.told(follow_off, is_closed)?;
    let hit = Hit {
        walker_elsewhere: false,
        walker_path: None,
        starts_inside: position.tier < 2,
        marker: [place.x?, place.y?].map(six_decimals),
        part: place.part?,
        drawing,
        summary,
    };

    Some((position, hit))
}

/// Metres as they are told.
pub fn whole_metres(metres: f64) -> i64 {
    metres.round() as i64
}

/// About 11 cm of latitude, as the pictures are served.
pub(super) fn six_decimals(degrees: f64) -> f64 {
    (degrees * 1e6).round() / 1e6
}
