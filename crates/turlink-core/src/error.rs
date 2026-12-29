//! Why a file could not be read.
//!
//! Every variant is something a visitor can act on (a file that is too big, one that is not GPX at
//! all, one that is damaged), so each has a stable [`Error::code`] that the page maps to its own
//! translated message. The codes are the ones `resources/js/gpx/problems.ts` knows (`ProblemKind`).

use thiserror::Error;

/// A GPX file that [`parse_gpx`](crate::parse_gpx) refused. Parsing never panics: every way the
/// input can be wrong ends up here.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum Error {
    /// The input is longer than [`MAX_GPX_BYTES`](crate::MAX_GPX_BYTES). Checked before anything is parsed.
    #[error("the file is {bytes} bytes; the limit is {limit} bytes")]
    TooLarge {
        /// The size of the input.
        bytes: usize,
        /// The limit it went over.
        limit: usize,
    },

    /// Zero bytes, or nothing but white space.
    #[error("the file is empty")]
    Empty,

    /// Not well-formed XML (a tag never closed, text that is not UTF-8, ...). `message` is for logs
    /// and developers; it names a position but never repeats text from the file.
    #[error("the file is not valid XML: {message}")]
    InvalidXml {
        /// What was wrong, in English.
        message: String,
    },

    /// The XML declaration names an encoding the core does not read (UTF-16, Shift_JIS, ...), or the
    /// file starts the way UTF-16 does. UTF-8, ISO-8859-1 and windows-1252 are read; the file is
    /// probably fine and needs saving as UTF-8, which is what the page tells the visitor.
    #[error("the file is in the encoding {encoding}, which is not supported")]
    UnsupportedEncoding {
        /// The name the declaration gave (`UTF-16` for a file recognised by its first bytes), cut short.
        encoding: String,
    },

    /// The file has a `<!DOCTYPE>`. GPX has no use for one, and a DOCTYPE is how entity-expansion
    /// attacks ("billion laughs", external entities) are delivered, so it is refused outright and
    /// before any entity is looked at. (kart3d refuses only a DOCTYPE that declares an entity.)
    #[error("the file has a DOCTYPE, which is not allowed")]
    UnsupportedDoctype,

    /// Well-formed XML whose root element is not `<gpx>`.
    #[error("this is not a GPX file: the root element is <{root}>")]
    NotGpx {
        /// The local name of the root element, cut to a short length.
        root: String,
    },

    /// A `<trkpt>`, `<rtept>` or `<wpt>` whose `lat` or `lon` is missing, not a plain number, not
    /// finite or out of range (latitude -90 to 90, longitude -180 to 180). One bad point refuses
    /// the whole file, as it does in kart3d: guessing a position would draw a wrong track.
    #[error("<{element}> number {number} has a missing or invalid {attribute}")]
    InvalidCoordinate {
        /// `trkpt`, `rtept` or `wpt`.
        element: &'static str,
        /// Which of its kind it is, counting from 1 in file order.
        number: usize,
        /// `lat` or `lon`.
        attribute: &'static str,
    },

    /// Valid GPX with no track point, route point or waypoint: nothing to show.
    #[error("the file has no points")]
    NoPoints,
}

impl Error {
    /// A stable, machine-readable name for the kind of error, the same as the page's
    /// `ProblemKind` where there is one. It never changes with the wording of the message.
    pub fn code(&self) -> &'static str {
        match self {
            Self::TooLarge { .. } => "too_large",
            Self::Empty => "empty",
            Self::InvalidXml { .. } => "invalid_xml",
            Self::UnsupportedEncoding { .. } => "unsupported_encoding",
            Self::UnsupportedDoctype => "unsupported_doctype",
            Self::NotGpx { .. } => "not_gpx",
            Self::InvalidCoordinate { .. } => "invalid_coordinate",
            Self::NoPoints => "no_track",
        }
    }
}
