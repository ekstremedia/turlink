//! What a GPX file holds, as plain data.
//!
//! These types are what [`parse_gpx`](crate::parse_gpx) returns and what the statistics are
//! computed from. They serialise to JSON in camelCase, and a value the file did not give is left
//! out of the object (never written as 0 or an empty string), so a reader can tell "unknown" from
//! "zero" by the key being missing.

use serde::Serialize;

/// Everything read from one GPX file.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trip {
    /// The file's `<metadata><name>`, or else the first `<trk><name>`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The file's `<metadata><desc>`, falling back to the first track description.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Every `<trkseg>` of every `<trk>` in file order. Segments are separate runs of the track:
    /// nothing is ever computed from the last point of one to the first of the next. A `<trkseg>`
    /// with no point is left out.
    pub segments: Vec<Segment>,
    /// Every `<rte>` with at least one point: planned routes, not recordings.
    pub routes: Vec<Route>,
    /// The `<wpt>` elements that are direct children of `<gpx>`.
    pub waypoints: Vec<Waypoint>,
}

/// One unbroken run of recorded points (`<trkseg>`).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    /// In recording order. Never empty when it comes from the parser.
    pub points: Vec<Point>,
}

/// A planned route (`<rte>`): positions and heights, no times and no sensors, because a plan
/// was never walked.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    /// The route's `<name>`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The `<rtept>`s. Only their position and `<ele>` are read; they never carry a time or a sensor value.
    pub points: Vec<Point>,
}

/// A place worth a marker (`<wpt>`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Waypoint {
    /// Degrees north, -90 to 90.
    pub lat: f64,
    /// Degrees east, -180 to 180.
    pub lon: f64,
    /// Metres above sea level, if the file says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ele: Option<f64>,
    /// `<name>`, trimmed. Left out when empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `<desc>`, trimmed. Left out when empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desc: Option<String>,
    /// `<sym>`, the name of the symbol to draw. Left out when empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sym: Option<String>,
}

/// Optional position readings from the Android recorder, kept for GPX round trips.
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct AndroidReadings {
    /// Speed in metres per second.
    pub speed: Option<f64>,
    /// Direction of travel in degrees.
    pub heading: Option<f64>,
    /// Horizontal accuracy in metres.
    pub accuracy: Option<f64>,
}

/// One position in a segment or a route, with whatever the file recorded there.
///
/// Every optional field is `None` when the file has no value, or has one that cannot be read
/// (`<ele>` that is not a number, a `<time>` in an unknown format, a heart rate of 900).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Point {
    /// Degrees north, -90 to 90.
    pub lat: f64,
    /// Degrees east, -180 to 180.
    pub lon: f64,
    /// Metres above sea level.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ele: Option<f64>,
    /// When the point was recorded, in milliseconds since 1970-01-01T00:00:00Z. A time without a
    /// zone is read as UTC, so the result never depends on the machine's clock or zone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_ms: Option<i64>,
    /// Heart rate in beats per minute (1 to 300; 0 is a sensor that dropped out, so it is unknown).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hr: Option<u16>,
    /// Cadence in steps or revolutions per minute (0 to 500).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cad: Option<u16>,
    /// Air temperature in degrees Celsius (-100 to 100).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub atemp: Option<f64>,
    /// Water temperature in degrees Celsius (-100 to 100).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wtemp: Option<f64>,
    /// Keep these off the page wire format and out of the common point allocation.
    #[serde(skip)]
    pub(crate) android: Option<Box<AndroidReadings>>,
    /// What the visitor has done to this point ([`Marks`]). A point straight from a file has none.
    #[serde(skip_serializing_if = "Marks::is_none")]
    pub marks: Marks,
}

/// What an edit left on a point, so that nobody has to guess later which numbers are the recorder's
/// and which are not (the export writes them into a TurLink extension).
///
/// A point can carry several: an inserted point whose height was worked out is
/// `INSERTED | ELE_COMPUTED`, and if the visitor then drags it, also `MOVED`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct Marks(u8);

impl Marks {
    /// Nothing was done to the point.
    pub const NONE: Marks = Marks(0);
    /// The visitor dragged or nudged the point. It keeps its time, height and sensor values: they are
    /// the recorder's, for the place it was.
    pub const MOVED: Marks = Marks(1);
    /// The visitor added the point. It has no time and no sensor values, because nothing measured them.
    pub const INSERTED: Marks = Marks(2);
    /// The point's height was worked out from its neighbours' and is not a measurement.
    pub const ELE_COMPUTED: Marks = Marks(4);

    /// Whether every mark of `other` is also on `self`.
    pub fn contains(self, other: Marks) -> bool {
        self.0 & other.0 == other.0
    }

    /// `self` with the marks of `other` added.
    #[must_use]
    pub fn with(self, other: Marks) -> Marks {
        Marks(self.0 | other.0)
    }

    /// `self` without the marks of `other`.
    #[must_use]
    pub fn without(self, other: Marks) -> Marks {
        Marks(self.0 & !other.0)
    }

    /// No mark at all (also what `skip_serializing_if` asks).
    pub fn is_none(&self) -> bool {
        self.0 == 0
    }

    /// The marks as a number, one bit each (1 moved, 2 inserted, 4 height computed): how the
    /// browser is given them, in one column.
    pub fn bits(self) -> u8 {
        self.0
    }
}

impl Point {
    /// A point with a position and nothing else.
    pub fn new(lat: f64, lon: f64) -> Self {
        Self {
            lat,
            lon,
            ele: None,
            time_ms: None,
            hr: None,
            cad: None,
            atemp: None,
            wtemp: None,
            android: None,
            marks: Marks::NONE,
        }
    }

    /// Milliseconds from this point's time to `later`'s (negative if `later` is earlier), or `None`
    /// when either has no time. Whole milliseconds, so sums of them are exact; saturating, so
    /// a hand-built trip with times at the ends of the `i64` range cannot overflow (the sign is
    /// always right).
    pub(crate) fn millis_until(&self, later: &Point) -> Option<i64> {
        Some(later.time_ms?.saturating_sub(self.time_ms?))
    }
}
