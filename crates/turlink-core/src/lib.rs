//! TurLink's core: GPX in, every number TurLink shows out.
//!
//! One library parses a GPX file and computes distance, ascent, descent, highest and lowest point,
//! duration, moving and pause time, average moving speed and a speed series, per segment and for
//! the whole trip. It knows nothing about the web application, storage or map drawing, takes plain
//! bytes and returns plain data, and uses no files, threads or clock, so the same code can run on
//! the server, in the browser as WebAssembly and in the mobile apps.
//!
//! ```
//! use turlink_core::{compute_stats, parse_gpx};
//!
//! let gpx = br#"<?xml version="1.0"?>
//! <gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
//!   <trk><trkseg>
//!     <trkpt lat="61.5000" lon="8.8"><ele>1000</ele><time>2026-07-04T06:30:00Z</time></trkpt>
//!     <trkpt lat="61.5009" lon="8.8"><ele>1010</ele><time>2026-07-04T06:31:40Z</time></trkpt>
//!   </trkseg></trk>
//! </gpx>"#;
//!
//! let trip = parse_gpx(gpx)?;
//! let stats = compute_stats(&trip);
//! assert_eq!(stats.totals.as_ref().unwrap().ascent_m, Some(10.0));
//! // A route or a file without times has no speed: the key is simply missing from the JSON.
//! assert!(serde_json::to_string(&stats).unwrap().contains("\"ascentM\":10.0"));
//! # Ok::<(), turlink_core::Error>(())
//! ```
//!
//! # The rules in one place
//!
//! This is the short version. The module in the last column has the whole rule and the reasons for it. The sphere and
//! the largest file are those of kart3d, the library that draws the web map, so that the two agree. The other rules are
//! TurLink's own.
//!
//! | Rule | Value | Module |
//! | --- | --- | --- |
//! | Smoothing, recorded | a median, then a mean, over up to 15 s on each side | [`smooth`] |
//! | Smoothing, planned or drawn | a 5-point median for the climb; the heights are shown as they are | [`smooth`] |
//! | Ascent and descent | a change counts once it is 3 m from the last height that counted | [`heights`] |
//! | Breaks | every segment is measured alone, and the trip is the sum | `stats` |
//! | Pause | within 10 m of its first fix for at least 60 s | [`movement`] |
//! | GPS spikes | counted like any point; the page offers to remove them | [`spikes`] |
//! | Earth | a sphere of 6,371,008.8 m | `geo` |
//! | Largest file | 20 MiB | `gpx` |
//! | Edits | one undo step each; a changed point is marked | `edit` |
//! | Drawing | a drawn point has no time, and a height only if the page passes one in | `edit` |
//! | Recorded trips | a phone's fixes, measured batch by batch | `recorded` |
//! | Simplified line | Depth-limited Douglas-Peucker to 10 m, keeping both ends of each segment | `simplify` |
//! | Following a route | off it beyond 50 m, back within 40 m, two fixes in a row | [`follow`], [`guide`], [`ways`] |
//! | Arriving | within 30 m of the end, with 90 % of the route behind and enough of it walked | [`follow`] |
//! | Heatmap cells | squares of 50 m on the Web Mercator plane | [`cells`] |
//! | Export | GPX 1.1 that reads back as the same trip | `write` |
//! | Trimming | a drive over 25 km/h at either end, or 10 minutes of standing still at the end | [`trim`] |
//!
//! # JSON
//!
//! Everything serialises with [`serde`]: keys are camelCase, and a value that is unknown is **left
//! out** of its object, never written as `0` or `null` (an unknown *entry in an array*, such as one
//! point's speed in the speed series, is `null`, so the array keeps its length). A file without
//! any `<trkseg>` has no trip totals: the keys of [`TripStats::totals`] are absent, not 0 (`routes`
//! still has its numbers).
//!
//! The series are as long as the points: `distanceM` always, and `speedMs` when any point has a
//! speed, about 37 bytes of JSON per point (3.7 MB for the 100,000-point `big` fixture). A caller
//! that only draws a graph should thin them first, or take them as typed arrays, not as JSON.
//!
//! # Encodings
//!
//! The input is bytes, and what they are decoded as is decided before any XML is read, from the XML
//! declaration: UTF-8 (also with no declaration) is read as it is; ISO-8859-1 and Windows-1252, which
//! older Garmin, Polar and hand-edited files still use for names such as "Bjørnstad", are converted to
//! UTF-8 first; any other encoding (UTF-16, Shift_JIS, ...) is refused as
//! [`Error::UnsupportedEncoding`], so the visitor is told the encoding and not that the file is damaged.
//! Bytes that are not UTF-8 under no other declaration are [`Error::InvalidXml`]. The size limit
//! counts the original bytes. The rules and the one judgement call (a file that says Latin-1 but is
//! valid UTF-8 is read as UTF-8) are in the `encoding` module's source.
//!
//! # Known leniencies of the parser
//!
//! Two inputs are read in a way a stricter parser would not, and are left alone because no
//! recorder writes them: a CDATA section after the closing `</gpx>` is ignored (kart3d refuses it
//! as invalid XML); and the `<name>` of a GPX 1.0 file, which sits directly in `<gpx>`, is not the
//! trip's name (nor is it in kart3d): only `<metadata><name>` and the first `<trk><name>` are.
//! See [`parse_gpx`] for what is refused.
//!
//! # WebAssembly
//!
//! The crate builds for `wasm32-unknown-unknown` (`cargo check -p turlink-core --target
//! wasm32-unknown-unknown`); there are no bindings here. The browser gets it through the
//! `turlink-wasm` crate, which wraps this one in a few plain `extern "C"` functions and hands the
//! columns of a trip over as typed arrays.

pub mod cells;
mod edit;
mod encoding;
pub mod energy;
mod error;
pub mod follow;
mod geo;
mod gpx;
pub mod guide;
pub mod heat;
pub mod heights;
pub mod hours;
mod memo;
mod model;
pub mod movement;
mod recorded;
mod simplify;
pub mod smooth;
pub mod spikes;
mod stats;
mod time;
pub mod trim;
pub mod ways;
mod write;

pub use edit::{EditError, Editor, Op, Original, Suggestion, Suggestions};
pub use error::Error;
pub use geo::EARTH_RADIUS_M;
pub use gpx::{MAX_GPX_BYTES, parse_gpx, parse_gpx_with_metadata_time};
pub use model::{Marks, Point, Route, Segment, Trip, Waypoint};
pub use recorded::{Fix, Fold, LINE_TOLERANCE_M, distance_between, fold, trip_from_fixes, visible};
pub use simplify::{importance, importance_of_run, keep_above, keep_most_important};
pub use spikes::{Basis, Spike, Spikes, find_spikes, find_spikes_where};
pub use stats::{RouteStats, SegmentStats, Series, Totals, TripStats, compute_stats};
pub use write::{BLANK_GPX, GpxLink, GpxMetadata, NAMESPACE, blank_gpx, write_gpx, write_gpx_with_metadata};
