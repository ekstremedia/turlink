//! GPX text to a [`Trip`].
//!
//! # What is read
//!
//! * Every `<trkseg>` of every `<trk>` is a [`Segment`], in file order; a `<trkseg>` with no point is
//!   left out. A one-point segment is kept (its distance is 0 and most other numbers are unknown).
//! * Every `<rte>` with points is a [`Route`]; its `<rtept>`s give position and `<ele>` only.
//! * Every `<wpt>` that is a direct child of `<gpx>` is a [`Waypoint`] (`name`, `desc`, `sym`, `ele`).
//! * `<ele>` and `<time>` are optional on a point; one that is missing or unreadable is `None`.
//! * The trip's name and description come from `<metadata>`, falling back to the first track value of each.
//! * Sensor values are read from a track point's `<extensions>` **by local name, at any depth and
//!   under any namespace prefix**, because files in the wild use `gpxtpx:`, `ns3:` and `tpx:` for
//!   the same Garmin schema. Supported: `hr`; `cad` and `cadence`; `atemp` and `temp` (air
//!   temperature); `wtemp` (water temperature). That covers Garmin's TrackPointExtension v1 and v2
//!   and the older `gpxdata:` style (`gpxdata:hr`, `gpxdata:cadence`, `gpxdata:temp`). A value
//!   outside the plausible range of the field is unknown (see [`Point`]). TurLink's own
//!   `<turlink:marks moved="1" inserted="1" eleComputed="1"/>` (written by an export, see `write.rs`) sets the
//!   point's marks. Android speed, heading and accuracy are kept only in the recorder's own namespace.
//!   Other extension content is ignored; `<extensions>` anywhere else in the file is skipped whole.
//! * Element names are matched without their namespace prefix, so `<gpx:trkpt>` is a `<trkpt>`.
//!   Only elements in the right place count: a `<trkpt>` that is not a direct child of a `<trkseg>`
//!   is ignored.
//!
//! # What is refused
//!
//! See [`Error`]: input over [`MAX_GPX_BYTES`] (counted on the original bytes), empty input, anything
//! not well-formed XML, a `<!DOCTYPE>`, a root other than `<gpx>`, a point with a bad `lat` or
//! `lon`, and a file with no point at all.
//!
//! # Encodings
//!
//! UTF-8 is read as it is. A file whose XML declaration names `ISO-8859-1` or `windows-1252` (or an
//! alias: `latin1`, `cp1252`, ...) is converted to UTF-8 first, so an `ø` from an older Norwegian
//! export is an `ø`; `encoding.rs` has the details. Any other declared encoding, and a file that starts
//! like UTF-16, is refused as [`Error::UnsupportedEncoding`] (its own code, so the page can say "save it as
//! UTF-8"); bytes that are not UTF-8 under a UTF-8 or missing declaration are
//! [`Error::InvalidXml`].
//!
//! Two leniencies are known and left alone, because no recorder writes either: a CDATA section
//! after the closing `</gpx>` is ignored (kart3d refuses it as invalid XML), and a GPX 1.0
//! `<name>` directly inside `<gpx>` is not the trip's name (kart3d does not read it either).
//!
//! # Safety
//!
//! The parser is [`quick_xml`], a pull parser that never expands a custom entity, and a `<!DOCTYPE>`
//! (the only way to declare one) is refused before anything else looks at it. Only the five
//! predefined entities and numeric character references are decoded; any other `&name;` stays as
//! literal text. Nothing in this module indexes or unwraps on input-derived data.

use crate::error::Error;
use crate::model::{Point, Route, Segment, Trip, Waypoint};
use crate::time::parse_time_ms;
use crate::write::MARK_ATTRIBUTES;
use quick_xml::Reader;
use quick_xml::XmlVersion;
use quick_xml::events::{BytesStart, Event};
use quick_xml::name::{Namespace, NamespaceResolver, ResolveResult};

/// Speed, direction and accuracy in the recorder’s GPX files have a specific meaning only in this namespace.
pub(crate) const ANDROID_NAMESPACE: &str = "https://nesthus.no/gpx/1";

/// The largest input accepted, in bytes: 20 MiB, the limit of the page (`MAX_FILE_BYTES` in
/// `resources/js/gpx/problems.ts`) and of kart3d's parser, so a file that opens in one opens in the
/// other. The page checks the size of the file before it reads it; this checks again so the core is
/// safe on its own.
pub const MAX_GPX_BYTES: usize = 20 * 1024 * 1024;

/// The longest piece of file text that goes into an error message.
const MAX_MESSAGE_CHARS: usize = 64;

/// Plausible ranges for sensor values; a reading outside one is unknown, not clamped.
const HEART_RATE_BPM: std::ops::RangeInclusive<f64> = 1.0..=300.0;
const CADENCE_RPM: std::ops::RangeInclusive<f64> = 0.0..=500.0;
const TEMPERATURE_C: std::ops::RangeInclusive<f64> = -100.0..=100.0;

/// Reads a GPX file. The module documentation in `gpx.rs` says what is read and what is refused.
///
/// ```
/// let gpx = br#"<gpx><trk><trkseg>
///   <trkpt lat="61.5" lon="8.8"><ele>1000</ele></trkpt>
///   <trkpt lat="61.5001" lon="8.8001"><ele>1004</ele></trkpt>
/// </trkseg></trk></gpx>"#;
/// let trip = turlink_core::parse_gpx(gpx)?;
/// assert_eq!(trip.segments[0].points.len(), 2);
/// # Ok::<(), turlink_core::Error>(())
/// ```
pub fn parse_gpx(input: &[u8]) -> Result<Trip, Error> {
    parse_gpx_with_metadata_time(input).map(|(trip, _)| trip)
}

/// Reads a GPX file and its optional metadata time (UTC milliseconds) in one pass.
/// File creation time stays separate from the trip and never gives an untimed point a speed.
pub fn parse_gpx_with_metadata_time(input: &[u8]) -> Result<(Trip, Option<i64>), Error> {
    if input.len() > MAX_GPX_BYTES {
        return Err(Error::TooLarge {
            bytes: input.len(),
            limit: MAX_GPX_BYTES,
        });
    }
    let text = crate::encoding::to_utf8(input)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if text.trim().is_empty() {
        return Err(Error::Empty);
    }
    Parser::new(text).run()
}

/// Where in the document an element is, as far as reading it needs to know. An element's own
/// context follows from its parent's and its name; anything unexpected is [`Context::Other`], which
/// is never left again, so look-alikes in the wrong place are ignored with everything inside them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Context {
    Gpx,
    Metadata,
    Trk,
    TrkSeg,
    TrkPt,
    Rte,
    RtePt,
    Wpt,
    /// A track point's `<extensions>`, and everything inside it.
    Extensions,
    Other,
}

/// What the text of the element being captured is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Target {
    MetadataName,
    MetadataTime,
    TrackName,
    MetadataDescription,
    TrackDescription,
    RouteName,
    WaypointName,
    WaypointDescription,
    WaypointSymbol,
    Height,
    Time,
    HeartRate,
    Cadence,
    AirTemperature,
    WaterTemperature,
    Speed,
    Heading,
    Accuracy,
}

/// The text being collected for one element, and how deep in the document that element is.
struct Capture {
    target: Target,
    depth: usize,
    text: String,
}

/// The state of one pass over a document.
struct Parser<'a> {
    reader: Reader<&'a [u8]>,
    namespaces: Option<NamespaceResolver>,
    /// The contexts of the open elements, outermost first.
    stack: Vec<Context>,
    root_closed: bool,
    capture: Option<Capture>,
    trip: Trip,
    metadata_name: Option<String>,
    metadata_time: Option<i64>,
    track_name: Option<String>,
    track_description: Option<String>,
    /// Points of the `<trkseg>` being read.
    segment: Vec<Point>,
    route: Route,
    /// The `<trkpt>` or `<rtept>` being read.
    point: Option<Point>,
    waypoint: Option<Waypoint>,
    /// How many points of each kind have started, for error messages.
    track_points: usize,
    route_points: usize,
    waypoints: usize,
}

impl<'a> Parser<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            reader: Reader::from_str(text),
            // Ordinary files need no per-element namespace parsing or namespace depth limit.
            namespaces: text.contains(ANDROID_NAMESPACE).then(NamespaceResolver::default),
            stack: Vec::new(),
            root_closed: false,
            capture: None,
            trip: Trip::default(),
            metadata_name: None,
            metadata_time: None,
            track_name: None,
            track_description: None,
            segment: Vec::new(),
            route: Route::default(),
            point: None,
            waypoint: None,
            track_points: 0,
            route_points: 0,
            waypoints: 0,
        }
    }

    fn run(mut self) -> Result<(Trip, Option<i64>), Error> {
        loop {
            let event = self.reader.read_event().map_err(|error| self.xml_error(&error))?;
            match event {
                Event::Start(element) => self.start(&element)?,
                Event::End(_) => self.end(),
                // `<trkpt .../>` is a start and an end in one.
                Event::Empty(element) => {
                    self.start(&element)?;
                    self.end();
                }
                Event::Text(text) => {
                    let text = text.xml10_content();
                    if self.stack.is_empty() && !text.trim().is_empty() {
                        return Err(self.invalid("text outside the root element"));
                    }
                    self.append(&text);
                }
                Event::CData(data) => self.append(&data.xml10_content()),
                Event::GeneralRef(reference) => match reference.resolve_char_ref() {
                    Ok(Some(character)) => self.append(character.encode_utf8(&mut [0; 4])),
                    // A name, or a number that is no character: kept as written. Only the five
                    // predefined entities are decoded, and no entity can be declared (no DOCTYPE).
                    Ok(None) | Err(_) => match predefined_entity(&reference) {
                        Some(character) => self.append(character),
                        None => self.append(&format!("&{};", &*reference)),
                    },
                },
                Event::DocType(_) => return Err(Error::UnsupportedDoctype),
                Event::Decl(_) | Event::PI(_) | Event::Comment(_) => {}
                Event::Eof => break,
            }
        }
        self.finish()
    }

    /// The end of the input: the document must be complete and must have something in it.
    fn finish(mut self) -> Result<(Trip, Option<i64>), Error> {
        if !self.stack.is_empty() {
            return Err(self.invalid("the file ends inside an element"));
        }
        if !self.root_closed {
            return Err(self.invalid("the file has no root element"));
        }
        self.trip.name = self.metadata_name.or(self.track_name);
        self.trip.description = self.trip.description.or(self.track_description);
        let has_points =
            !self.trip.segments.is_empty() || !self.trip.routes.is_empty() || !self.trip.waypoints.is_empty();
        if has_points {
            Ok((self.trip, self.metadata_time))
        } else {
            Err(Error::NoPoints)
        }
    }

    fn start(&mut self, element: &BytesStart) -> Result<(), Error> {
        if let Some(resolver) = &mut self.namespaces
            && resolver.push(element).is_err()
        {
            return Err(self.invalid("invalid namespace declaration"));
        }
        let local = element.local_name();
        let name = local.as_ref().as_bytes();
        let Some(&parent) = self.stack.last() else {
            return self.start_root(name);
        };

        let context = match (parent, name) {
            (Context::Gpx, b"metadata") => Context::Metadata,
            (Context::Gpx, b"trk") => Context::Trk,
            (Context::Gpx, b"rte") => {
                self.route = Route::default();
                Context::Rte
            }
            (Context::Gpx, b"wpt") => {
                self.waypoints += 1;
                let (lat, lon) = self.position(element, "wpt", self.waypoints)?;
                self.waypoint = Some(Waypoint {
                    lat,
                    lon,
                    ele: None,
                    name: None,
                    desc: None,
                    sym: None,
                });
                Context::Wpt
            }
            (Context::Metadata, b"time") => self.capture_text(Target::MetadataTime, Context::Other),
            (Context::Metadata, b"name") => self.capture_text(Target::MetadataName, Context::Other),
            (Context::Trk, b"name") => self.capture_text(Target::TrackName, Context::Other),
            (Context::Metadata, b"desc") => self.capture_text(Target::MetadataDescription, Context::Other),
            (Context::Trk, b"desc") => self.capture_text(Target::TrackDescription, Context::Other),
            (Context::Trk, b"trkseg") => {
                self.segment = Vec::new();
                Context::TrkSeg
            }
            (Context::TrkSeg, b"trkpt") => {
                self.track_points += 1;
                let (lat, lon) = self.position(element, "trkpt", self.track_points)?;
                self.point = Some(Point::new(lat, lon));
                Context::TrkPt
            }
            (Context::Rte, b"name") => self.capture_text(Target::RouteName, Context::Other),
            (Context::Rte, b"rtept") => {
                self.route_points += 1;
                let (lat, lon) = self.position(element, "rtept", self.route_points)?;
                self.point = Some(Point::new(lat, lon));
                Context::RtePt
            }
            (Context::TrkPt | Context::RtePt | Context::Wpt, b"ele") => {
                self.capture_text(Target::Height, Context::Other)
            }
            (Context::TrkPt, b"time") => self.capture_text(Target::Time, Context::Other),
            (Context::TrkPt, b"extensions") => Context::Extensions,
            (Context::Wpt, b"name") => self.capture_text(Target::WaypointName, Context::Other),
            (Context::Wpt, b"desc") => self.capture_text(Target::WaypointDescription, Context::Other),
            (Context::Wpt, b"sym") => self.capture_text(Target::WaypointSymbol, Context::Other),
            // TurLink's own element (see `write.rs`): what an earlier export recorded about a corrected point.
            (Context::Extensions, b"marks") => {
                self.read_marks(element);
                Context::Extensions
            }
            (Context::Extensions, b"speed" | b"heading" | b"accuracy")
                if self.namespaces.as_ref().is_some_and(|resolver| {
                    resolver.resolve_element(element.name()).0 == ResolveResult::Bound(Namespace(ANDROID_NAMESPACE))
                }) =>
            {
                let target = match name {
                    b"speed" => Target::Speed,
                    b"heading" => Target::Heading,
                    _ => Target::Accuracy,
                };
                self.capture_text(target, Context::Extensions)
            }
            (Context::Extensions, sensor) => match sensor_target(sensor) {
                Some(target) => self.capture_text(target, Context::Extensions),
                None => Context::Extensions,
            },
            _ => Context::Other,
        };
        self.stack.push(context);
        // A capture opened above is for the element that has just been pushed.
        if let Some(capture) = self.capture.as_mut().filter(|capture| capture.depth == 0) {
            capture.depth = self.stack.len();
        }
        Ok(())
    }

    /// The first element of the document: it must be `<gpx>`, and there must be only one.
    fn start_root(&mut self, name: &[u8]) -> Result<(), Error> {
        if self.root_closed {
            return Err(self.invalid("more than one root element"));
        }
        if name != b"gpx" {
            let root: String = String::from_utf8_lossy(name).chars().take(MAX_MESSAGE_CHARS).collect();
            return Err(Error::NotGpx { root });
        }
        self.stack.push(Context::Gpx);
        Ok(())
    }

    /// Starts collecting the text of the element about to be pushed, unless one is already being
    /// collected (the outer one wins), and returns `context` for the element. Its depth is filled
    /// in by [`start`](Self::start) once the element is on the stack.
    fn capture_text(&mut self, target: Target, context: Context) -> Context {
        if self.capture.is_none() {
            self.capture = Some(Capture {
                target,
                depth: 0,
                text: String::new(),
            });
        }
        context
    }

    fn end(&mut self) {
        if let Some(resolver) = &mut self.namespaces {
            resolver.pop();
        }
        let closes_capture = self
            .capture
            .as_ref()
            .is_some_and(|capture| capture.depth == self.stack.len());
        if closes_capture && let Some(capture) = self.capture.take() {
            self.apply(capture);
        }
        match self.stack.pop() {
            Some(Context::TrkPt) => {
                if let Some(point) = self.point.take() {
                    self.segment.push(point);
                }
            }
            Some(Context::RtePt) => {
                if let Some(point) = self.point.take() {
                    self.route.points.push(point);
                }
            }
            Some(Context::TrkSeg) => {
                if !self.segment.is_empty() {
                    self.trip.segments.push(Segment {
                        points: std::mem::take(&mut self.segment),
                    });
                }
            }
            Some(Context::Rte) => {
                if !self.route.points.is_empty() {
                    self.trip.routes.push(std::mem::take(&mut self.route));
                }
            }
            Some(Context::Wpt) => {
                if let Some(waypoint) = self.waypoint.take() {
                    self.trip.waypoints.push(waypoint);
                }
            }
            Some(Context::Gpx) => self.root_closed = true,
            Some(_) | None => {}
        }
    }

    /// Adds text to the element being captured, if the text is directly inside it.
    fn append(&mut self, text: &str) {
        if let Some(capture) = self
            .capture
            .as_mut()
            .filter(|capture| capture.depth == self.stack.len())
        {
            capture.text.push_str(text);
        }
    }

    /// Stores a captured value where it belongs.
    fn apply(&mut self, capture: Capture) {
        let text = capture.text.trim();
        let name = || (!text.is_empty()).then(|| text.to_owned());
        match capture.target {
            Target::MetadataTime => self.metadata_time = self.metadata_time.or_else(|| parse_time_ms(text)),
            Target::MetadataName => self.metadata_name = self.metadata_name.take().or_else(name),
            Target::TrackName => self.track_name = self.track_name.take().or_else(name),
            Target::MetadataDescription => self.trip.description = self.trip.description.take().or_else(name),
            Target::TrackDescription => self.track_description = self.track_description.take().or_else(name),
            Target::RouteName => self.route.name = name(),
            Target::WaypointName => self.waypoint.iter_mut().for_each(|waypoint| waypoint.name = name()),
            Target::WaypointDescription => self.waypoint.iter_mut().for_each(|waypoint| waypoint.desc = name()),
            Target::WaypointSymbol => self.waypoint.iter_mut().for_each(|waypoint| waypoint.sym = name()),
            Target::Height => {
                let height = parse_number(text);
                self.point.iter_mut().for_each(|point| point.ele = height);
                self.waypoint.iter_mut().for_each(|waypoint| waypoint.ele = height);
            }
            Target::Time => self
                .point
                .iter_mut()
                .for_each(|point| point.time_ms = parse_time_ms(text)),
            Target::HeartRate => {
                let value = parse_number(text).filter(|value| HEART_RATE_BPM.contains(value));
                self.point
                    .iter_mut()
                    .for_each(|point| point.hr = value.map(|value| value.round() as u16));
            }
            Target::Cadence => {
                let value = parse_number(text).filter(|value| CADENCE_RPM.contains(value));
                self.point
                    .iter_mut()
                    .for_each(|point| point.cad = value.map(|value| value.round() as u16));
            }
            Target::AirTemperature => {
                let value = parse_number(text).filter(|value| TEMPERATURE_C.contains(value));
                self.point.iter_mut().for_each(|point| point.atemp = value);
            }
            kind @ (Target::Speed | Target::Heading | Target::Accuracy) => {
                if let Some(point) = self.point.as_mut()
                    && let Some(value) = parse_number(text)
                    && value >= 0.0
                    && (kind != Target::Heading || value <= 360.0)
                {
                    let readings = point.android.get_or_insert_default();
                    match kind {
                        Target::Heading => readings.heading = Some(value),
                        Target::Speed => readings.speed = Some(value),
                        _ => readings.accuracy = Some(value),
                    }
                }
            }
            Target::WaterTemperature => {
                let value = parse_number(text).filter(|value| TEMPERATURE_C.contains(value));
                self.point.iter_mut().for_each(|point| point.wtemp = value);
            }
        }
    }

    /// Reads `<turlink:marks moved="1" .../>` onto the track point being read: an attribute with the value `1`
    /// or `true` sets its mark, anything else leaves it unset. Looked for by local name, as the sensors are.
    fn read_marks(&mut self, element: &BytesStart) {
        let Some(point) = self.point.as_mut() else {
            return;
        };
        for attribute in element.attributes().flatten() {
            let key = attribute.key.local_name();
            let set = attribute
                .normalized_value(XmlVersion::Implicit1_0)
                .is_ok_and(|value| matches!(value.trim(), "1" | "true"));
            if let Some((_, mark)) = MARK_ATTRIBUTES
                .iter()
                .find(|(name, _)| name.as_bytes() == key.as_ref().as_bytes())
                && set
            {
                point.marks = point.marks.with(*mark);
            }
        }
    }

    /// The `lat` and `lon` of a point element, checked. `number` is which of its kind it is.
    fn position(&self, element: &BytesStart, kind: &'static str, number: usize) -> Result<(f64, f64), Error> {
        let (mut lat, mut lon) = (None, None);
        for attribute in element.attributes() {
            let Ok(attribute) = attribute else {
                return Err(self.invalid("an attribute is malformed"));
            };
            let key = attribute.key.local_name();
            let slot = match key.as_ref().as_bytes() {
                b"lat" => &mut lat,
                b"lon" => &mut lon,
                _ => continue,
            };
            *slot = attribute
                .normalized_value(XmlVersion::Implicit1_0)
                .ok()
                .and_then(|value| parse_number(&value));
        }
        let invalid = |attribute| Error::InvalidCoordinate {
            element: kind,
            number,
            attribute,
        };
        let lat = lat
            .filter(|lat| (-90.0..=90.0).contains(lat))
            .ok_or_else(|| invalid("lat"))?;
        let lon = lon
            .filter(|lon| (-180.0..=180.0).contains(lon))
            .ok_or_else(|| invalid("lon"))?;
        Ok((lat, lon))
    }

    fn invalid(&self, what: &str) -> Error {
        Error::InvalidXml {
            message: format!("{what} (near byte {})", self.reader.buffer_position()),
        }
    }

    /// The parser's complaint as a fixed description. quick-xml's own text quotes element names
    /// from the file, which can be megabytes long, so it is not passed on.
    fn xml_error(&self, error: &quick_xml::Error) -> Error {
        use quick_xml::Error as Xml;
        let what = match error {
            Xml::Syntax(_) => "malformed markup",
            Xml::IllFormed(_) => "tags that do not match or an element that is not closed",
            Xml::InvalidAttr(_) => "a malformed attribute",
            Xml::Encoding(_) => "text that is not UTF-8",
            Xml::Escape(_) | Xml::Namespace(_) => "a bad entity reference or namespace",
            _ => "unreadable XML",
        };
        self.invalid(what)
    }
}

/// The sensor an extension element holds, by its local name; `None` for everything else.
fn sensor_target(local_name: &[u8]) -> Option<Target> {
    match local_name {
        b"hr" => Some(Target::HeartRate),
        b"cad" | b"cadence" => Some(Target::Cadence),
        b"atemp" | b"temp" => Some(Target::AirTemperature),
        b"wtemp" => Some(Target::WaterTemperature),
        _ => None,
    }
}

/// The text one of XML's five predefined entities stands for.
fn predefined_entity(name: &str) -> Option<&'static str> {
    match name {
        "amp" => Some("&"),
        "lt" => Some("<"),
        "gt" => Some(">"),
        "quot" => Some("\""),
        "apos" => Some("'"),
        _ => None,
    }
}

/// A plain decimal number: optional sign, digits, optional fraction, optional exponent, white space
/// around it ignored. Hexadecimal, `NaN`, `Infinity`, an empty text and a value too big for a
/// `f64` are `None`, the same strictness as kart3d's parser.
pub(crate) fn parse_number(text: &str) -> Option<f64> {
    let text = text.trim();
    if text.is_empty()
        || !text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'+' | b'-' | b'.' | b'e' | b'E'))
    {
        return None;
    }
    text.parse::<f64>().ok().filter(|number| number.is_finite())
}

#[cfg(test)]
mod tests {
    use super::{parse_gpx_with_metadata_time, parse_number};

    #[test]
    fn metadata_time_stays_separate_from_points_and_ignores_lookalikes() {
        let read = |metadata: &str| {
            let file = format!(
                r#"<gpx><metadata>{metadata}</metadata><trk><trkseg><trkpt lat="1" lon="2"/></trkseg></trk></gpx>"#
            );
            parse_gpx_with_metadata_time(file.as_bytes()).unwrap()
        };
        let (trip, time) = read("<time>2026-07-04T08:30:00+02:00</time>");
        assert_eq!(time, Some(1_783_146_600_000));
        assert_eq!(trip.segments[0].points[0].time_ms, None);
        assert_eq!(read("<time>invalid</time>"), (trip.clone(), None));
        assert_eq!(
            read("<extensions><time>2026-07-04T06:30:00Z</time></extensions>"),
            (trip, None)
        );
    }

    #[test]
    fn plain_decimals_are_numbers() {
        for (text, expected) in [
            ("1", 1.0),
            (" -2.5 ", -2.5),
            ("+3", 3.0),
            (".5", 0.5),
            ("5.", 5.0),
            ("1e3", 1000.0),
            ("1.5E-1", 0.15),
        ] {
            assert_eq!(parse_number(text), Some(expected), "{text:?}");
        }
    }

    #[test]
    fn everything_else_is_not() {
        for text in [
            "", " ", "abc", "NaN", "inf", "Infinity", "0x10", "1,5", "1e400", "--1", "1e", "e5", ".", "1 2", "٣",
        ] {
            assert_eq!(parse_number(text), None, "{text:?}");
        }
    }
}
