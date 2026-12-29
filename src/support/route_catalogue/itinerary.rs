//! The line to follow (`docs/app-api.md`, "The route catalogue", "The line to follow"): of a reviewed outing
//! [`outings::follow`]'s exact line with what the review says of it, of a marked route that is one line or loop the
//! source's own ([`whole_line`]), and of any other marked route all of its lines ([`followed_lines`]). Each is **held
//! against what was told of it once more** before it is handed out. Someone walks by it, so a line that is not what was
//! told is not sent at all.

use laravel::db::{self, FromRow, Json};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use turlink_core::distance_between;

use super::closing::closed_in_part;
use super::derive::{StoredPart, TOLD_PARTS, part_line, whole_line};
use super::draw::{Ceilings, Extent, Path, Place};
use super::full_line::followed_lines;
use super::outings::follow;
use super::publish::Publication;
use super::review::{Finish, Lapse};
use super::search::{Follow, LineFacts, Marked, NoFollow};
use super::stage::failure;
use super::{Failure, Reason};

/// How far a line may begin or end from where its review says: the review allows 1 m from the joint, and both are
/// rounded.
const NEAR_M: f64 = 2.0;

/// A line and what a follower is told of it.
#[derive(Debug, Clone)]
pub struct Itinerary {
    pub route: Uuid,
    pub activity: String,
    /// Of an outing: the source says no end of a route.
    pub finish: Option<Finish>,
    pub total_m: f64,
    pub one_way_m: Option<f64>,
    /// The point where one that goes back the same way turns.
    pub turns_at: Option<usize>,
    pub course: Course,
}

/// What is gone along, with every point of the source.
#[derive(Debug, Clone)]
pub enum Course {
    /// In the order it is gone, the way back included.
    Line(Vec<Place>),
    /// Of a marked route with no one way through it. Their order and that of their points mean nothing.
    Lines(Vec<Vec<Place>>),
}

/// What asking for a line came to.
#[derive(Debug, Clone)]
pub enum Looked {
    Follow(Box<Itinerary>),
    /// It may not be followed at this moment.
    Refused(Lapse),
    /// A marked route that cannot be followed, not as its lines either.
    Unfollowable(NoFollow),
    /// What is stored does not make the line that was approved, or told.
    Broken,
    /// The route has no part of that number.
    Missing,
}

/// What a review and its outcome say a line is.
struct Claims {
    finish: Finish,
    start: Place,
    end: Option<Place>,
    total_m: f64,
}

/// The line of a review the publication lists. Call it inside the [`publish::read`](super::publish::read) that gave the
/// publication, with the same moment, so that eligibility and line are of one state.
pub async fn itinerary(publication: &Publication, review: i64, moment: Timestamp) -> laravel::Result<Looked> {
    #[derive(FromRow)]
    struct Row {
        route: Uuid,
        activity: String,
        total_m: f64,
        one_way_m: Option<f64>,
        start_x: f64,
        start_y: f64,
        end_x: Option<f64>,
        end_y: Option<f64>,
        finish: String,
    }

    let generation = publication.generation_id;
    let way = match follow(generation, review, moment).await? {
        Ok(way) => way,
        Err(lapse) => return Ok(Looked::Refused(lapse)),
    };
    let row = db::query!(
        "SELECT i.public_id AS route, r.document ->> 'activity' AS activity, c.total_m, c.one_way_m,
                (r.document -> 'start' ->> 'longitude')::float8 AS start_x,
                (r.document -> 'start' ->> 'latitude')::float8 AS start_y,
                (r.document -> 'end' ->> 'longitude')::float8 AS end_x,
                (r.document -> 'end' ->> 'latitude')::float8 AS end_y,
                r.document ->> 'finish' AS finish
           FROM route_reviews r
           JOIN route_outings o ON o.id = r.outing_id
           JOIN route_identities i ON i.id = o.identity_id
           JOIN route_outing_outcomes c ON c.generation_id = {generation} AND c.review_id = r.id
          WHERE r.id = {review}"
    )
    .select_as::<Row>()
    .await
    .map_err(failure)?
    .pop()
    .ok_or_else(|| Failure::from(Reason::Database))?;
    let finish = [Finish::Loop, Finish::OneWay, Finish::ReturnSameWay]
        .into_iter()
        .find(|finish| finish.code() == row.finish)
        .ok_or_else(|| Failure::from(Reason::Database))?;
    let claims = Claims {
        finish,
        start: [row.start_x, row.start_y],
        end: row.end_x.zip(row.end_y).map(|(x, y)| [x, y]),
        total_m: row.total_m,
    };
    if !holds(&way.line.places, way.turns_at, &claims) {
        return Ok(Looked::Broken);
    }

    Ok(Looked::Follow(Box::new(Itinerary {
        route: row.route,
        activity: row.activity,
        finish: Some(finish),
        total_m: row.total_m,
        one_way_m: row.one_way_m,
        turns_at: way.turns_at,
        course: Course::Line(way.line.places),
    })))
}

/// The line of a marked route of the publication, by its number in the generation: the source's own, in the order of
/// its traversal, which says nothing of a start or a direction. Of a route with no one way through it, its lines. Held
/// against the length the publication told. Call it inside the [`publish::read`](super::publish::read) that gave the
/// publication.
pub async fn marked(publication: &Publication, route: Uuid, group: i32) -> laravel::Result<Looked> {
    #[derive(FromRow)]
    struct Row {
        activity: String,
        shape: String,
        length_m: Option<f64>,
        within_limits: Option<bool>,
        crossing: Option<String>,
        line_facts: Json<LineFacts>,
    }

    let generation = publication.generation_id;
    let row = db::query!(
        "SELECT s.activity, s.shape, s.line_length_m AS length_m, t.within_limits, s.crossing,
                -- As the search tells it by.
                CASE WHEN p.measurements -> 'line_m' IS NOT NULL THEN p.measurements
                     ELSE route_mapped_facts({generation}, {group}, s.activity, s.shape) END AS line_facts
           FROM route_summaries s
           LEFT JOIN route_traversals t ON t.generation_id = s.generation_id AND t.group_id = s.group_id
           LEFT JOIN route_previews p ON p.generation_id = s.generation_id AND p.group_id = s.group_id
          WHERE s.generation_id = {generation} AND s.group_id = {group}"
    )
    .select_as::<Row>()
    .await
    .map_err(failure)?
    .pop()
    .ok_or_else(|| Failure::from(Reason::Database))?;
    // The operator's stop is the caller's to say, before anything is read.
    let is_closed = closed_in_part(generation).await?.contains_key(&group);
    let lines = row.line_facts.0;
    let follow = Follow::of_route(
        false,
        &Marked {
            crossing: row.crossing.as_deref(),
            shape: &row.shape,
            within_limits: row.within_limits,
            length_m: row.length_m,
            lines,
            is_closed,
        },
    );
    match follow {
        Follow::No(reason) => Ok(Looked::Unfollowable(reason)),
        Follow::Lines(_) => lines_as_told(generation, group, route, row.activity, lines, None).await,
        Follow::Line => {
            let (Some(path), Some(length_m)) = (whole_line(generation, group).await?, row.length_m) else {
                return Ok(Looked::Broken);
            };

            Ok(as_told(route, row.activity, path, length_m))
        }
    }
}

/// [`marked`] of the part numbered `part` of a route that is in parts: its line or loop, or its lines, by the same
/// rules.
pub async fn marked_part(publication: &Publication, route: Uuid, group: i32, part: u64) -> laravel::Result<Looked> {
    #[derive(FromRow)]
    struct Row {
        activity: String,
        part: Option<Json<StoredPart>>,
        line_facts: Json<LineFacts>,
    }

    let generation = publication.generation_id;
    let Some(number) = i32::try_from(part).ok().filter(|_| part < TOLD_PARTS as u64) else {
        return Ok(Looked::Missing);
    };
    let row = db::query!(
        "SELECT s.activity, p.sections -> {number}::int AS part,
                CASE WHEN p.measurements -> 'line_m' IS NOT NULL THEN p.measurements
                     ELSE route_mapped_facts({generation}, {group}, s.activity, s.shape) END AS line_facts
           FROM route_summaries s
           LEFT JOIN route_previews p ON p.generation_id = s.generation_id AND p.group_id = s.group_id
          WHERE s.generation_id = {generation} AND s.group_id = {group}"
    )
    .select_as::<Row>()
    .await
    .map_err(failure)?
    .pop()
    .ok_or_else(|| Failure::from(Reason::Database))?;
    let Some(Json(part)) = row.part else {
        return Ok(Looked::Missing);
    };
    let is_closed = closed_in_part(generation).await?.contains_key(&group);
    let lines = row.line_facts.0;
    match part.follow(false, lines, is_closed) {
        Follow::No(reason) => Ok(Looked::Unfollowable(reason)),
        Follow::Lines(_) => {
            let part = usize::try_from(number)?;

            lines_as_told(generation, group, route, row.activity, lines, Some(part)).await
        }
        Follow::Line => {
            let Some(path) = part_line(generation, group, number).await? else {
                return Ok(Looked::Broken);
            };

            Ok(as_told(route, row.activity, path, part.length_m))
        }
    }
}

/// The lines of a route with no one way through it, or those of its part numbered `part`, if all of the route's
/// together are what was told of them. **The whole is held to that, also for a part**: the length told of a part counts
/// ground that lies on other ground once, which its lines do not.
async fn lines_as_told(
    generation: i64,
    group: i32,
    route: Uuid,
    activity: String,
    told: LineFacts,
    part: Option<usize>,
) -> laravel::Result<Looked> {
    let (Some((mut lines, of_parts)), Some(line_m)) = (followed_lines(generation, group).await?, told.line_m) else {
        return Ok(Looked::Broken);
    };
    if !are_lines(&lines, line_m) {
        return Ok(Looked::Broken);
    }
    if let Some(part) = part {
        let of_parts = of_parts.unwrap_or_default();
        let before = of_parts.iter().take(part).sum();
        let own = of_parts.get(part).copied().unwrap_or_default();
        lines = lines.into_iter().skip(before).take(own).collect();
    }
    // Two points that are one to the decimals that are sent lead nowhere.
    lines.retain(|line| length_m(line) > 0.0);
    if lines.is_empty() {
        return Ok(Looked::Broken);
    }

    Ok(Looked::Follow(Box::new(Itinerary {
        route,
        activity,
        finish: None,
        total_m: lines.iter().map(|line| length_m(line)).sum(),
        one_way_m: None,
        turns_at: None,
        course: Course::Lines(lines),
    })))
}

/// A marked line, if it is what was told of it: one that comes home when it closes, and of the length that was said.
fn as_told(route: Uuid, activity: String, path: Path, length_m: f64) -> Looked {
    let is_home = !path.closed
        || path
            .places
            .first()
            .zip(path.places.last())
            .is_some_and(|(&a, &b)| near(a, b));
    if !is_home || !are_lines(&[&path.places], length_m) {
        return Looked::Broken;
    }

    Looked::Follow(Box::new(Itinerary {
        route,
        activity,
        finish: None,
        total_m: length_m,
        one_way_m: None,
        turns_at: None,
        course: Course::Line(path.places),
    }))
}

fn near(a: Place, b: Place) -> bool {
    distance_between((a[1], a[0]), (b[1], b[0])) <= NEAR_M
}

fn length_m(line: &[Place]) -> f64 {
    Extent::of(line.iter().copied(), false).length_m
}

/// Whether one line, or several, can be followed as `total_m` in all: no more points together than may be followed, all
/// of them on the globe, and as long as said, which is not nothing.
fn are_lines(lines: &[impl AsRef<[Place]>], total_m: f64) -> bool {
    let places = || lines.iter().flat_map(|line| line.as_ref());
    let is_on_the_globe = places().all(|&[x, y]| (-180.0..=180.0).contains(&x) && (-90.0..=90.0).contains(&y));
    if places().count() > Ceilings::default().line_points || !is_on_the_globe {
        return false;
    }
    let length_m: f64 = lines.iter().map(|line| length_m(line.as_ref())).sum();

    length_m > 0.0 && (length_m - total_m).abs() <= 1.0 + total_m / 1_000.0
}

/// Whether a line is what is said of it: a line of the claimed length that begins at the start and ends as it finishes.
fn holds(line: &[Place], turns_at: Option<usize>, claims: &Claims) -> bool {
    let (Some(&first), Some(&last)) = (line.first(), line.last()) else {
        return false;
    };
    if !are_lines(&[line], claims.total_m) {
        return false;
    }
    // Where one that comes back ends: where it began, and at the start that is told.
    let is_home = near(last, first) && near(last, claims.start);
    let finishes = match claims.finish {
        Finish::Loop => turns_at.is_none() && is_home,
        Finish::OneWay => turns_at.is_none() && claims.end.is_some_and(|end| near(last, end)),
        // As far back as out, and home.
        Finish::ReturnSameWay => turns_at.is_some_and(|at| at > 0 && line.len() == 2 * at + 1) && is_home,
    };

    near(first, claims.start) && finishes
}

#[cfg(test)]
mod tests {
    use super::super::draw::{encode_followed, encode_followed_lines};
    use super::{Ceilings, Claims, Extent, Finish, Place, holds};

    const OUT: [Place; 3] = [[10.0, 60.0], [10.001, 60.0], [10.001, 60.001]];

    fn claims(finish: Finish, line: &[Place]) -> Claims {
        Claims {
            finish,
            start: line[0],
            end: line.last().copied(),
            total_m: Extent::of(line.iter().copied(), false).length_m,
        }
    }

    #[test]
    fn a_line_holds_when_it_begins_ends_and_measures_as_its_review_says() {
        assert!(holds(&OUT, None, &claims(Finish::OneWay, &OUT)));
        let back = [OUT[0], OUT[1], OUT[2], OUT[1], OUT[0]];
        assert!(holds(&back, Some(2), &claims(Finish::ReturnSameWay, &back)));
        let round = [OUT[0], OUT[1], OUT[2], OUT[0]];
        assert!(holds(&round, None, &claims(Finish::Loop, &round)));
    }

    #[test]
    fn a_line_that_is_not_what_was_approved_does_not_hold() {
        let honest = claims(Finish::OneWay, &OUT);
        let of = |start, end, total_m| Claims {
            finish: Finish::OneWay,
            start,
            end,
            total_m,
        };
        for (line, turns_at, claims) in [
            (&OUT[..1], None, claims(Finish::OneWay, &OUT)),
            (&OUT[..], Some(1), claims(Finish::OneWay, &OUT)),
            (&OUT[..], None, of(OUT[1], honest.end, honest.total_m)),
            (&OUT[..], None, of(honest.start, Some(OUT[1]), honest.total_m)),
            (&OUT[..], None, of(honest.start, None, honest.total_m)),
            (&OUT[..], None, of(honest.start, honest.end, honest.total_m + 5.0)),
            (&OUT[..], None, claims(Finish::Loop, &OUT)),
            (&OUT[..], Some(2), claims(Finish::ReturnSameWay, &OUT)),
        ] {
            assert!(
                !holds(line, turns_at, &claims),
                "{line:?} {turns_at:?} {:?}",
                claims.finish
            );
        }
        let nowhere = [OUT[0], [f64::NAN, 60.0]];
        assert!(!holds(&nowhere, None, &claims(Finish::OneWay, &nowhere)));
        let long = vec![OUT[0]; 20_001];
        assert!(!holds(&long, None, &claims(Finish::OneWay, &long)));
        let still = [OUT[0], OUT[0]];
        assert!(!holds(&still, None, &claims(Finish::OneWay, &still)));
    }

    /// So many metres north of a place.
    fn off(metres: f64, [x, y]: Place) -> Place {
        [x, y + metres / 111_195.0]
    }

    #[test]
    fn a_line_may_begin_and_end_two_metres_from_where_its_review_says() {
        for (metres, is_held) in [(1.9, true), (2.1, false)] {
            let start = Claims {
                start: off(metres, OUT[0]),
                ..claims(Finish::OneWay, &OUT)
            };
            assert_eq!(holds(&OUT, None, &start), is_held, "a start {metres} m away");
            let end = Claims {
                end: Some(off(metres, OUT[2])),
                ..claims(Finish::OneWay, &OUT)
            };
            assert_eq!(holds(&OUT, None, &end), is_held, "an end {metres} m away");
        }
    }

    #[test]
    fn one_that_comes_back_ends_near_the_told_start_and_not_only_near_where_its_line_began() {
        let round = vec![OUT[0], OUT[1], OUT[2], OUT[0]];
        let back = vec![OUT[0], OUT[1], OUT[2], OUT[1], OUT[0]];
        for (finish, turns_at, way) in [(Finish::Loop, None, round), (Finish::ReturnSameWay, Some(2), back)] {
            // The line begins a metre and a half from the start, and ends on either side of two metres from it.
            for (metres, is_held) in [(1.9, true), (3.0, false)] {
                let mut line = way.clone();
                line[0] = off(1.5, OUT[0]);
                *line.last_mut().expect("an end") = off(metres, OUT[0]);
                let told = Claims {
                    start: OUT[0],
                    ..claims(finish, &line)
                };
                assert_eq!(holds(&line, turns_at, &told), is_held, "{finish:?} {metres}");
            }
        }
    }

    #[test]
    fn the_longest_line_that_may_be_followed_is_well_within_the_bytes_of_an_answer() {
        let ceilings = Ceilings::default();
        let widest = vec![[-179.123_456_7, -89.123_456_7]; ceilings.line_points];

        // Every coordinate as long as one can be written: 540 kB, with room for the rest of the answer.
        assert!(encode_followed(&widest).len() <= ceilings.line_bytes - (64 << 10));
        // So are as many points in as many lines as they can be, two to each.
        let lines: Vec<Vec<Place>> = widest.chunks(2).map(<[Place]>::to_vec).collect();
        assert!(encode_followed_lines(&lines).len() <= ceilings.line_bytes - (64 << 10));
    }
}
