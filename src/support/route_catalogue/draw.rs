//! The two pictures of a route, encoded as they are served: the small **drawing** of a result row and the
//! geographic **preview**. Neither is a line to navigate by, and neither is made from the other.
//!
//! Both are drawn from the route's runs ([`super::assemble::Run`]), each run alone, so a break in the source is a
//! break in the picture. The points are chosen by `turlink-core`'s importance. The ends of every run are always
//! kept, and a run that closes on itself keeps enough to stay a ring. **The ceilings are checked on what came
//! out**: a drawing that does not fit is not made, and a preview that does not fit says that it is partial.
//!
//! Choosing can take as many measurements as the square of a run's points, so what it may come to is counted before
//! anything is laid out ([`Ceilings::picture_work`]). Over that a run is in no picture: it is not thinned another way.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fmt::Write;
use std::time::Duration;

use turlink_core::{Fix, distance_between, importance, keep_above, keep_most_important};

use super::ground::Effort;
use super::search::DEGREE_M;

/// The side of the square a drawing lies in, in its own whole units: five to a pixel where a row draws it 48
/// pixels wide.
pub const DRAWING_SIDE: f64 = 240.0;

/// How far from the source a preview may be, in metres. A screen shows no less until it is zoomed far in.
const PREVIEW_TOLERANCE_M: f64 = 2.0;

/// Decimals of a degree in what is served: about 11 cm of latitude, far below what the source is measured to.
pub(super) const DECIMALS: usize = 6;

/// Those of a line that is followed: see [`encode_followed`].
pub(super) const FOLLOWED_DECIMALS: usize = 7;

/// The ceilings of what is derived. [`Ceilings::default`] is what the command uses; tests lower them. All but the time
/// are of one route, and one that is over them is told as that and stops no other.
#[derive(Debug, Clone)]
pub struct Ceilings {
    pub drawing_vertices: usize,
    pub drawing_bytes: usize,
    pub preview_vertices: usize,
    pub preview_bytes: usize,
    /// What choosing the points of the pictures may take: the squares of the points of each run, added up.
    pub picture_work: u64,
    /// The whole line of a route, joint by joint, as Follow would read it.
    pub line_points: usize,
    pub line_bytes: usize,
    /// What looking for contacts on the ground of one route may take.
    pub ground: Effort,
    /// The longest that deriving a whole generation may hold the catalogue. Many routes within their ceilings can come to
    /// more, and then nothing is derived.
    pub time: Duration,
}

impl Default for Ceilings {
    fn default() -> Self {
        Self {
            drawing_vertices: 32,
            drawing_bytes: 512,
            preview_vertices: 512,
            preview_bytes: 64 << 10,
            picture_work: 8_000_000_000,
            line_points: 20_000,
            line_bytes: 1 << 20,
            ground: Effort {
                points: 2_000_000,
                steps: 100_000_000,
                places: 100_000,
            },
            time: Duration::from_secs(600),
        }
    }
}

/// `[longitude, latitude]` in degrees.
pub type Place = [f64; 2];

/// One run of a route, in degrees.
#[derive(Debug, Clone)]
pub struct Path {
    pub places: Vec<Place>,
    pub closed: bool,
}

impl Path {
    /// Metres along it, by the core's ruler.
    pub fn length_m(&self) -> f64 {
        self.extent().length_m
    }

    pub fn extent(&self) -> Extent {
        Extent::of(self.places.iter().copied(), self.closed)
    }
}

/// What is known of a run by going along it once, without keeping it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Extent {
    pub points: usize,
    pub closed: bool,
    /// Metres along it, by the core's ruler.
    pub length_m: f64,
    /// `[west, south, east, north]`.
    pub bounds: [f64; 4],
}

impl Extent {
    pub fn of(places: impl Iterator<Item = Place>, closed: bool) -> Self {
        let mut extent = Self {
            points: 0,
            closed,
            length_m: 0.0,
            bounds: NOWHERE,
        };
        let mut before: Option<Place> = None;
        for place in places {
            if let Some(before) = before {
                extent.length_m += distance_between((before[1], before[0]), (place[1], place[0]));
            }
            extent.points += 1;
            extent.bounds = around(extent.bounds, [place[0], place[1], place[0], place[1]]);
            before = Some(place);
        }

        extent
    }

    /// The most that choosing among its points can take.
    fn work(&self) -> u64 {
        (self.points as u64).saturating_pow(2)
    }

    /// The fewest points it is itself with: its ends, and for a ring two more, or it would be a stroke.
    fn least(&self) -> usize {
        let ends = if self.closed { 4 } else { 2 };

        ends.min(self.points)
    }
}

/// The bounds of nothing.
const NOWHERE: [f64; 4] = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];

fn around(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])]
}

/// `[west, south, east, north]` of every run.
pub fn bounds(runs: &[Extent]) -> [f64; 4] {
    runs.iter().map(|run| run.bounds).fold(NOWHERE, around)
}

/// The two pictures of a route.
#[derive(Debug, Clone)]
pub struct Pictures {
    /// `None` when it does not fit the ceilings: the row then shows a symbol and says so.
    pub drawing: Option<String>,
    pub preview: Preview,
    /// What all the runs would take, whether they were drawn or not ([`Ceilings::picture_work`]).
    pub work: u64,
}

/// Draws a route by its runs. `places` lays one of them out, and is asked only for those that are drawn.
pub fn pictures(runs: &[Extent], places: impl Fn(usize) -> Vec<Place>, ceilings: &Ceilings) -> Pictures {
    let work: u64 = runs.iter().map(Extent::work).fold(0, u64::saturating_add);
    // Every run is a point of the drawing at the least.
    let is_drawn = runs.len() <= ceilings.drawing_vertices && work <= ceilings.picture_work;
    let mut shown = shown(runs, ceilings);

    // Weighed once for both.
    let every: Vec<usize> = if is_drawn {
        (0..runs.len()).collect()
    } else {
        shown.clone()
    };
    let weighed: BTreeMap<usize, Weighed> = every
        .into_iter()
        .map(|at| (at, Weighed::of(places(at), runs[at].least())))
        .collect();
    let drawing = is_drawn
        .then(|| drawing(&weighed.values().collect::<Vec<_>>(), bounds(runs), ceilings))
        .flatten();

    let preview = loop {
        // In the route's own order again, so that the same runs are the same preview.
        let mut chosen = shown.clone();
        chosen.sort_unstable();
        let chosen: Vec<&Weighed> = chosen.iter().map(|at| &weighed[at]).collect();
        let thinned = thin(&chosen, PREVIEW_TOLERANCE_M, ceilings.preview_vertices);
        let lines = encode(&thinned);
        if shown.is_empty() || lines.len() <= ceilings.preview_bytes {
            break Preview {
                lines,
                vertices: thinned.iter().map(Vec::len).sum(),
                shown: shown.len(),
                runs: runs.len(),
            };
        }
        shown.pop();
    };

    Pictures { drawing, preview, work }
}

/// The runs that a preview has room for, the longest first: every one of them when they fit, otherwise the longest of
/// those that can be gone through at all.
fn shown(runs: &[Extent], ceilings: &Ceilings) -> Vec<usize> {
    let mut shown: Vec<usize> = (0..runs.len()).collect();
    shown.sort_by(|&a, &b| runs[b].length_m.total_cmp(&runs[a].length_m));
    let mut left = ceilings.picture_work;
    shown.retain(|&at| match left.checked_sub(runs[at].work()) {
        Some(rest) => {
            left = rest;
            true
        }
        None => false,
    });

    loop {
        let vertices: usize = shown.iter().map(|&at| runs[at].least()).sum();
        if vertices <= ceilings.preview_vertices {
            return shown;
        }
        // One fewer when it is close, a good part when it is far.
        shown.truncate((shown.len() - 1).min(shown.len() * ceilings.preview_vertices / vertices));
    }
}

/// The drawing of a row: `[[x,y,x,y,…],…]`, a list for each run, whole units with the origin in the upper left
/// corner of a square of [`DRAWING_SIDE`], the shape as wide and high as it is on the ground. A run too small for
/// one unit is a single point.
fn drawing(runs: &[&Weighed], [west, south, east, north]: [f64; 4], ceilings: &Ceilings) -> Option<String> {
    let across = ((south + north) / 2.0).to_radians().cos();
    let (width, height) = ((east - west) * across, north - south);
    let scale = DRAWING_SIDE / width.max(height);
    let margin = [width, height].map(|side| (DRAWING_SIDE - side * scale) / 2.0);
    // Less than half a unit from the line cannot be seen in it.
    let tolerance_m = distance_between((south, west), (north, west))
        .max(distance_between((south, west), (south, east)))
        / DRAWING_SIDE
        / 2.0;

    let mut vertices = 0;
    let mut text = String::from("[");
    for path in thin(runs, tolerance_m, ceilings.drawing_vertices) {
        let mut points: Vec<[i64; 2]> = path
            .iter()
            .map(|[longitude, latitude]| {
                [
                    (margin[0] + (longitude - west) * across * scale).round() as i64,
                    (margin[1] + (north - latitude) * scale).round() as i64,
                ]
            })
            .collect();
        points.dedup();
        vertices += points.len();
        separate(&mut text);
        text.push('[');
        for number in points.iter().flatten() {
            separate(&mut text);
            write!(text, "{number}").expect("a String takes any text");
        }
        text.push(']');
    }
    text.push(']');

    (vertices <= ceilings.drawing_vertices && text.len() <= ceilings.drawing_bytes).then_some(text)
}

/// The preview of a route: the coordinates of a GeoJSON `MultiLineString`, a line for each run.
#[derive(Debug, Clone, PartialEq)]
pub struct Preview {
    pub lines: String,
    pub vertices: usize,
    /// How many of the route's runs it shows. The rest did not fit, and whoever shows it has to say so.
    pub shown: usize,
    pub runs: usize,
}

/// The longest line that is weighed place by place while a request waits.
const REQUEST_POINTS: usize = 10_000;

/// The most that choosing points may take while a request waits, as the squares of the points of each line added up:
/// one line of [`REQUEST_POINTS`].
const REQUEST_WORK: u64 = (REQUEST_POINTS as u64).pow(2);

/// Lines brought down to at most `vertices` places, each keeping its ends, for a picture made while a request waits.
/// The line at `first` goes before the rest and is never left out; then the longest, as long as they fit. The second
/// answer says whether any was left out. A first line over [`REQUEST_POINTS`] is drawn from every n-th of its places,
/// so that it is shown and still takes no more than that.
pub fn within(lines: &[Vec<Place>], first: Option<usize>, vertices: usize) -> (Vec<Vec<Place>>, bool) {
    let lines: Vec<Cow<[Place]>> = lines
        .iter()
        .enumerate()
        .map(|(at, line)| match first == Some(at) && line.len() > REQUEST_POINTS {
            true => Cow::Owned(every_nth(line, REQUEST_POINTS)),
            false => Cow::Borrowed(line.as_slice()),
        })
        .collect();
    let extents: Vec<Extent> = lines
        .iter()
        .map(|line| Extent::of(line.iter().copied(), line.len() > 2 && line.first() == line.last()))
        .collect();
    let mut order: Vec<usize> = (0..lines.len()).collect();
    order.sort_by(|&a, &b| {
        (first != Some(a), extents[b].length_m)
            .partial_cmp(&(first != Some(b), extents[a].length_m))
            .expect("lengths are numbers")
    });

    let (mut room, mut work) = (vertices, REQUEST_WORK);
    let mut fits = vec![false; lines.len()];
    for at in order {
        let (least, takes) = (extents[at].least(), extents[at].work());
        if least <= room && (takes <= work || first == Some(at)) {
            (room, work, fits[at]) = (room - least, work.saturating_sub(takes), true);
        }
    }

    // In the order they came in, so that the same lines are the same picture.
    let chosen: Vec<Weighed> = lines
        .iter()
        .zip(&extents)
        .zip(&fits)
        .filter(|(_, fits)| **fits)
        .map(|((line, extent), _)| Weighed::of(line.to_vec(), extent.least()))
        .collect();
    let thinned = thin(&chosen.iter().collect::<Vec<_>>(), PREVIEW_TOLERANCE_M, vertices);

    (thinned, chosen.len() < lines.len())
}

/// At most `most` places of a line, evenly by their number, its two ends among them.
fn every_nth(line: &[Place], most: usize) -> Vec<Place> {
    let step = line.len().div_ceil(most - 1);
    let mut kept: Vec<Place> = line.iter().copied().step_by(step).collect();
    if !(line.len() - 1).is_multiple_of(step) {
        kept.extend(line.last());
    }

    kept
}

/// How far a place is from the straight from `a` to `b`, in their own units.
fn off([x, y]: Place, [ax, ay]: Place, [bx, by]: Place) -> f64 {
    let (dx, dy) = (bx - ax, by - ay);
    let along = if dx == 0.0 && dy == 0.0 {
        0.0
    } else {
        (((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0)
    };

    (x - ax - along * dx).hypot(y - ay - along * dy)
}

/// [`off`] for places in degrees, in metres.
fn off_m(place: Place, a: Place, b: Place) -> f64 {
    let east = DEGREE_M * place[1].to_radians().cos();
    let flat = |[x, y]: Place| [x * east, y * DEGREE_M];

    off(flat(place), flat(a), flat(b))
}

/// How far a place is from a line, in metres. Nothing is near a line without places.
pub fn apart_m(place: Place, line: &[Place]) -> f64 {
    let ends = line.first().map(|&only| off_m(place, only, only));

    line.windows(2)
        .map(|step| off_m(place, step[0], step[1]))
        .chain(ends)
        .fold(f64::INFINITY, f64::min)
}

/// The size of the whole line as Follow would read it: the points and the bytes of its encoding, nothing left out. It is
/// counted and not encoded: the line can be any length.
pub fn line_size(places: impl Iterator<Item = Place>) -> (usize, usize) {
    let mut text = String::new();
    // The brackets around the lines and around this one.
    let (mut points, mut bytes) = (0, 4);
    for place in places {
        text.clear();
        encode_place(&mut text, place);
        bytes += text.len() + usize::from(points > 0);
        points += 1;
    }

    (points, bytes)
}

/// Lines as the coordinates of a GeoJSON `MultiLineString`.
pub fn encode(lines: &[Vec<Place>]) -> String {
    let mut text = String::from("[");
    for line in lines {
        separate(&mut text);
        text.push('[');
        for place in line {
            separate(&mut text);
            encode_place(&mut text, *place);
        }
        text.push(']');
    }
    text.push(']');

    text
}

/// One line to be followed, as the coordinates of a GeoJSON `LineString`: to about a centimetre, which keeps the
/// points of the source apart as it has them (they are whole centimetres). A picture does with less.
pub fn encode_followed(line: &[Place]) -> String {
    let mut text = String::from("[");
    for &[longitude, latitude] in line {
        separate(&mut text);
        write!(text, "[{longitude:.FOLLOWED_DECIMALS$},{latitude:.FOLLOWED_DECIMALS$}]")
            .expect("a String takes any text");
    }
    text.push(']');

    text
}

/// Several of them, as the coordinates of a `MultiLineString`.
pub fn encode_followed_lines(lines: &[Vec<Place>]) -> String {
    let lines: Vec<String> = lines.iter().map(|line| encode_followed(line)).collect();

    format!("[{}]", lines.join(","))
}

pub(super) fn encode_place(text: &mut String, [longitude, latitude]: Place) {
    text.push('[');
    degrees(text, longitude);
    text.push(',');
    degrees(text, latitude);
    text.push(']');
}

fn separate(text: &mut String) {
    if !text.ends_with('[') {
        text.push(',');
    }
}

fn degrees(text: &mut String, number: f64) {
    write!(text, "{number:.DECIMALS$}").expect("a String takes any text");
    let end = text.trim_end_matches('0').trim_end_matches('.').len();
    text.truncate(end);
}

/// A run with how much each of its places matters, in metres.
struct Weighed {
    places: Vec<Place>,
    importance: Vec<f64>,
}

impl Weighed {
    /// `least` of the places are kept however little there is room for.
    fn of(places: Vec<Place>, least: usize) -> Self {
        let fixes: Vec<Fix> = places
            .iter()
            .map(|&[lon, lat]| Fix {
                lat,
                lon,
                ele: None,
                time_ms: 0,
                new_segment: false,
            })
            .collect();
        let mut importance = importance(&fixes);
        for at in keep_most_important(&importance, least) {
            importance[at] = f64::INFINITY;
        }

        Self { places, importance }
    }
}

/// The places of each run that matter most: those more than `tolerance_m` off the line without them, at most
/// `count` in all, and always the least of each run, also when those are more.
fn thin(runs: &[&Weighed], tolerance_m: f64, count: usize) -> Vec<Vec<Place>> {
    let importance: Vec<f64> = runs.iter().flat_map(|run| &run.importance).copied().collect();
    let count = count.min(keep_above(&importance, tolerance_m).len());
    let mut kept = keep_most_important(&importance, count).into_iter().peekable();

    let mut start = 0;
    runs.iter()
        .map(|run| {
            let first = start;
            start += run.places.len();

            std::iter::from_fn(|| kept.next_if(|at| *at < start))
                .map(|at| run.places[at - first])
                .collect()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{Place, every_nth, within};

    #[test]
    fn a_line_over_what_a_request_works_through_is_still_shown_from_every_nth_of_its_places() {
        // Straight east, with two spikes of some 100 m to the north.
        let mut line: Vec<Place> = (0..=30_000)
            .map(|at| [10.0 + f64::from(at) * 0.000_001, 60.0])
            .collect();
        line[12_346][1] = 60.001;
        line[20_000][1] = 60.001;

        let (shown, left_out) = within(std::slice::from_ref(&line), Some(0), 384);

        assert!(!left_out);
        assert_eq!(shown.len(), 1);
        assert_eq!((shown[0].first(), shown[0].last()), (line.first(), line.last()));
        // Every fourth place is looked at: the one spike is among them and the other is not.
        assert!(shown[0].contains(&line[20_000]), "{:?}", shown[0]);
        assert!(!shown[0].contains(&line[12_346]), "{:?}", shown[0]);
        // One that does not go first is more than a request takes, and is left out as before.
        assert_eq!(within(std::slice::from_ref(&line), None, 384), (Vec::new(), true));
    }

    #[test]
    fn every_nth_place_keeps_both_ends_and_no_more_places_than_asked() {
        for (places, most) in [(10_001, 10_000), (29_999, 10_000), (30_001, 10_000), (11, 5)] {
            let line: Vec<Place> = (0..places).map(|at| [f64::from(at), 0.0]).collect();

            let kept = every_nth(&line, most);

            assert!(kept.len() <= most && kept.len() > most / 2, "{places}: {}", kept.len());
            assert_eq!((kept.first(), kept.last()), (line.first(), line.last()), "{places}");
        }
    }
}
