//! A [`Trip`] as GPX text: what the page's "Export" gives the visitor.
//!
//! [`write_gpx`] is [`parse_gpx`](crate::parse_gpx) the other way round, and the two agree: a trip that is written and
//! read again is the same trip, to the last bit of every number (the tests round-trip every committed fixture).
//! It is written from what TurLink *read*, not copied from the original bytes, so what the reader ignores
//! (other extensions, links, the `creator` of the file) is not in the export.
//!
//! # The file
//!
//! GPX 1.1, UTF-8, no `<!DOCTYPE>`, one element per line down to the point, and one line per point. In the
//! order the schema asks for: `<metadata>`, the `<wpt>`s, the `<rte>`s and one `<trk>` with a `<trkseg>` for every
//! segment (separate runs stay separate; a break is never bridged). The trip's name and description go into
//! metadata and the track. A segment or a route with no point is left out, as the reader leaves it out, and so is a point whose
//! position is not a finite number (a file never has one; a hand-made trip can).
//!
//! * **Untouched points keep what the recorder measured**: position, height, the time (UTC, to the millisecond)
//!   and the sensors (heart rate, cadence, air and water temperature) exactly as read. The sensors are written in
//!   Garmin's TrackPointExtension v2 under `gpxtpx`, in the order its schema asks for, which every reader of that
//!   schema (and this crate's, which reads sensors by local name) understands.
//!   Android speed, heading and accuracy use their original recorder namespace, even after the point was moved.
//! * **Inserted points have no time and no sensors**, because nothing measured them: they are written without.
//! * **What the visitor changed is marked**, so that a corrected value is never taken for a measured one. A point that
//!   was moved, inserted or given a computed height has a `<turlink:marks/>` element in its `<extensions>`, in the
//!   namespace [`NAMESPACE`] (declared on the root element), with one attribute for each mark that is set:
//!   `moved="1"`, `inserted="1"`, `eleComputed="1"`. A point nobody touched has no such element, so a file made from an
//!   untouched trip is the file's own points and nothing more. A reader that knows nothing of TurLink ignores
//!   the element (`<extensions>` is open to anything by the GPX schema) and still gets a plain track; TurLink reads
//!   the marks back, so a corrected file opened again still says which points were corrected.
//!
//! # What is not written
//!
//! A value the file format cannot hold is left out, and the file written is then not quite the trip that was read.
//! Nothing a recorder makes is among them; they are: a **heart rate above 255 and a cadence above 254** (Garmin's
//! `unsignedByte` limits: the reader accepts what a file says, the schema does not, and an invalid value in a file
//! would make a strict reader refuse it all), a time outside the years 0 to 9999, a height, temperature or
//! position that is not a finite number, a point without a position, and a segment or route without a point. Read
//! again, such a trip has no value in that place: the one case where a round trip is not the identity.
//!
//! # Text
//!
//! Names and descriptions are escaped (`&`, `<` and `>`; a carriage return as `&#13;`, so the line break it is
//! survives the reader's normalisation). A character XML 1.0 cannot hold at all (the C0 controls except tab, line feed and
//! carriage return, and U+FFFE and U+FFFF) is dropped: no escape can write it, and a file that carried one in a
//! character reference was already read as the character. Empty text is not written.
//!
//! # Determinism
//!
//! The same trip is always the same bytes: no clock, no random, no map order. Numbers are written in Rust's shortest
//! form that reads back as the same `f64` (`61.5`, `1e-7` as `0.0000001`), so a position or height is exact.

use crate::gpx::ANDROID_NAMESPACE;
use crate::model::{Marks, Point, Route, Trip, Waypoint};
use crate::time::format_time_ms;
use std::fmt::Write;

/// The namespace of the elements TurLink adds to a GPX file, `xmlns:turlink` on the root. The address names the
/// extension, and a page may some day describe it; nothing is ever fetched from it.
pub const NAMESPACE: &str = "https://turlink.no/gpx/1";

/// Garmin's TrackPointExtension v2, where the sensors are written.
const GARMIN_NAMESPACE: &str = "http://www.garmin.com/xmlschemas/TrackPointExtension/v2";

/// The attributes of `<turlink:marks/>`, one per [`Marks`] bit; the reader (`gpx.rs`) looks for the same names.
pub(crate) const MARK_ATTRIBUTES: [(&str, Marks); 3] = [
    ("moved", Marks::MOVED),
    ("inserted", Marks::INSERTED),
    ("eleComputed", Marks::ELE_COMPUTED),
];

/// The largest heart rate and cadence Garmin's schema allows (`unsignedByte`; a cadence is at most 254). The reader
/// takes what a file says, and so can hold a bigger number than the schema does; it is not written.
const MAX_HEART_RATE: u16 = 255;
const MAX_CADENCE: u16 = 254;

/// About what one point takes in the file, to reserve the text in one go.
const BYTES_PER_POINT: usize = 130;

/// Metadata written into a GPX 1.1 `<metadata>` block when exporting a public route (`write_gpx_with_metadata`).
///
/// Follows the GPX 1.1 schema order inside `<metadata>`: `<name>`, `<desc>`, `<author>`, `<copyright>`, `<link>`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GpxMetadata {
    /// Credited author name (`<author><name>…</name></author>`).
    pub author: Option<String>,
    /// Rights holder for `<copyright author="…">` (required by GPX 1.1 when `<copyright>` is written).
    pub copyright_author: Option<String>,
    /// Licence URL written in `<copyright><license>…</license></copyright>`.
    pub copyright_licence: Option<String>,
    /// Links written as `<link href="…"><text>…</text></link>`.
    pub links: Vec<GpxLink>,
}

/// A `<link>` element inside GPX 1.1 `<metadata>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GpxLink {
    pub href: String,
    pub text: Option<String>,
}

/// The GPX text of `trip`. See the module documentation for the rules.
///
/// ```
/// let trip = turlink_core::parse_gpx(br#"<gpx><trk><trkseg>
///   <trkpt lat="61.5" lon="8.8"><ele>1000</ele><time>2026-07-04T06:30:00Z</time></trkpt>
/// </trkseg></trk></gpx>"#)?;
/// let text = turlink_core::write_gpx(&trip);
/// assert!(text.contains(r#"<trkpt lat="61.5" lon="8.8"><ele>1000</ele><time>2026-07-04T06:30:00Z</time></trkpt>"#));
/// assert_eq!(turlink_core::parse_gpx(text.as_bytes())?, trip);
/// # Ok::<(), turlink_core::Error>(())
/// ```
pub fn write_gpx(trip: &Trip) -> String {
    write_gpx_with_metadata(trip, &GpxMetadata::default())
}

/// The GPX text of `trip`, with optional author, copyright, licence and link elements in `<metadata>`.
pub fn write_gpx_with_metadata(trip: &Trip, meta: &GpxMetadata) -> String {
    let points: usize = trip.segments.iter().map(|segment| segment.points.len()).sum();
    let mut out = String::with_capacity(1024 + points * BYTES_PER_POINT);
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str(
        "<gpx version=\"1.1\" creator=\"TurLink https://turlink.no\" xmlns=\"http://www.topografix.com/GPX/1/1\"",
    );
    if trip
        .segments
        .iter()
        .flat_map(|s| &s.points)
        .any(|p| p.android.is_some())
    {
        let _ = write!(out, " xmlns:nesthus=\"{ANDROID_NAMESPACE}\"");
    }
    let _ = writeln!(
        out,
        " xmlns:gpxtpx=\"{GARMIN_NAMESPACE}\" xmlns:turlink=\"{NAMESPACE}\">"
    );

    let name = trip.name.as_deref().filter(|name| !name.is_empty());
    let description = trip.description.as_deref().filter(|text| !text.is_empty());
    let author = meta.author.as_deref().filter(|text| !text.is_empty());
    let copyright_author = meta.copyright_author.as_deref().filter(|text| !text.is_empty());
    let copyright_licence = meta.copyright_licence.as_deref().filter(|text| !text.is_empty());
    let has_links = meta.links.iter().any(|link| !link.href.is_empty());
    let details = |out: &mut String| {
        if let Some(name) = name {
            text_element(out, "name", name);
        }
        if let Some(description) = description {
            text_element(out, "desc", description);
        }
    };
    if name.is_some() || description.is_some() || author.is_some() || copyright_author.is_some() || has_links {
        out.push_str("  <metadata>");
        details(&mut out);
        if let Some(author) = author {
            out.push_str("<author>");
            text_element(&mut out, "name", author);
            out.push_str("</author>");
        }
        if let Some(holder) = copyright_author {
            out.push_str("<copyright author=\"");
            escape_attr_into(&mut out, holder);
            out.push_str("\">");
            if let Some(licence) = copyright_licence {
                text_element(&mut out, "license", licence);
            }
            out.push_str("</copyright>");
        }
        for link in &meta.links {
            if link.href.is_empty() {
                continue;
            }
            out.push_str("<link href=\"");
            escape_attr_into(&mut out, &link.href);
            out.push_str("\">");
            if let Some(text) = link.text.as_deref().filter(|t| !t.is_empty()) {
                text_element(&mut out, "text", text);
            }
            out.push_str("</link>");
        }
        out.push_str("</metadata>\n");
    }
    for waypoint in &trip.waypoints {
        write_waypoint(&mut out, waypoint);
    }
    for route in trip.routes.iter().filter(|route| route.points.iter().any(has_place)) {
        write_route(&mut out, route);
    }
    if trip.segments.iter().any(|segment| segment.points.iter().any(has_place)) {
        out.push_str("  <trk>");
        details(&mut out);
        out.push('\n');
        for segment in &trip.segments {
            if !segment.points.iter().any(has_place) {
                continue;
            }
            out.push_str("    <trkseg>\n");
            for point in segment.points.iter().filter(|point| has_place(point)) {
                write_track_point(&mut out, point);
            }
            out.push_str("    </trkseg>\n");
        }
        out.push_str("  </trk>\n");
    }
    out.push_str("</gpx>\n");
    out
}

/// The GPX document of a trip with nothing in it: the file a drawn route starts from. A route drawn on the map has no
/// file it was opened from, but a kept copy is "the file as it was opened, and the calls made to it", so the page keeps
/// these bytes as the file (see `turlink-wasm`, which opens exactly them as an empty, editable trip instead of
/// refusing them as a file with no points).
///
/// A literal, not whatever [`write_gpx`] makes of an empty trip: a kept copy of a drawn route holds these bytes and is
/// recognised by them, so they must never change with the writer (a change of the writer's header would otherwise make
/// every saved drawing an ordinary file with no points). `resources/js/gpx/blank.ts` has the same text. A test checks
/// that the writer still writes the same, which is only a reminder: if it ever differs, this constant stays.
pub const BLANK_GPX: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<gpx version=\"1.1\" creator=\"TurLink https://turlink.no\" xmlns=\"http://www.topografix.com/GPX/1/1\" \
xmlns:gpxtpx=\"http://www.garmin.com/xmlschemas/TrackPointExtension/v2\" xmlns:turlink=\"https://turlink.no/gpx/1\">\n\
</gpx>\n";

/// The text of [`BLANK_GPX`], for a caller that wants a `String`.
pub fn blank_gpx() -> String {
    BLANK_GPX.to_string()
}

/// Whether a point can be written: a position is a number.
fn has_place(point: &Point) -> bool {
    point.lat.is_finite() && point.lon.is_finite()
}

fn write_waypoint(out: &mut String, waypoint: &Waypoint) {
    if !(waypoint.lat.is_finite() && waypoint.lon.is_finite()) {
        return;
    }
    let _ = write!(out, "  <wpt lat=\"{}\" lon=\"{}\">", waypoint.lat, waypoint.lon);
    height_element(out, waypoint.ele);
    for (tag, text) in [
        ("name", &waypoint.name),
        ("desc", &waypoint.desc),
        ("sym", &waypoint.sym),
    ] {
        if let Some(text) = text.as_deref().filter(|text| !text.is_empty()) {
            text_element(out, tag, text);
        }
    }
    out.push_str("</wpt>\n");
}

fn write_route(out: &mut String, route: &Route) {
    out.push_str("  <rte>");
    if let Some(name) = route.name.as_deref().filter(|name| !name.is_empty()) {
        text_element(out, "name", name);
    }
    out.push('\n');
    for point in route.points.iter().filter(|point| has_place(point)) {
        let _ = write!(out, "    <rtept lat=\"{}\" lon=\"{}\">", point.lat, point.lon);
        height_element(out, point.ele);
        out.push_str("</rtept>\n");
    }
    out.push_str("  </rte>\n");
}

/// One `<trkpt>` on one line: height, time, then the extensions (sensors, then TurLink's marks).
fn write_track_point(out: &mut String, point: &Point) {
    let _ = write!(out, "      <trkpt lat=\"{}\" lon=\"{}\">", point.lat, point.lon);
    height_element(out, point.ele);
    if let Some(time) = point.time_ms.and_then(format_time_ms) {
        let _ = write!(out, "<time>{time}</time>");
    }
    let temperature = |value: Option<f64>| value.filter(|value| value.is_finite());
    let heart_rate = point.hr.filter(|value| *value <= MAX_HEART_RATE);
    let cadence = point.cad.filter(|value| *value <= MAX_CADENCE);
    let has_sensor = heart_rate.is_some()
        || cadence.is_some()
        || temperature(point.atemp).is_some()
        || temperature(point.wtemp).is_some();
    if has_sensor || point.android.is_some() || !point.marks.is_none() {
        out.push_str("<extensions>");
        if has_sensor {
            // The order of Garmin's schema: atemp, wtemp, hr, cad.
            out.push_str("<gpxtpx:TrackPointExtension>");
            if let Some(value) = temperature(point.atemp) {
                let _ = write!(out, "<gpxtpx:atemp>{value}</gpxtpx:atemp>");
            }
            if let Some(value) = temperature(point.wtemp) {
                let _ = write!(out, "<gpxtpx:wtemp>{value}</gpxtpx:wtemp>");
            }
            if let Some(value) = heart_rate {
                let _ = write!(out, "<gpxtpx:hr>{value}</gpxtpx:hr>");
            }
            if let Some(value) = cadence {
                let _ = write!(out, "<gpxtpx:cad>{value}</gpxtpx:cad>");
            }
            out.push_str("</gpxtpx:TrackPointExtension>");
        }
        if let Some(readings) = &point.android {
            for (tag, value) in [
                ("speed", readings.speed),
                ("heading", readings.heading),
                ("accuracy", readings.accuracy),
            ] {
                if let Some(value) = value {
                    let _ = write!(out, "<nesthus:{tag}>{value}</nesthus:{tag}>");
                }
            }
        }
        if !point.marks.is_none() {
            out.push_str("<turlink:marks");
            for (attribute, mark) in MARK_ATTRIBUTES {
                if point.marks.contains(mark) {
                    let _ = write!(out, " {attribute}=\"1\"");
                }
            }
            out.push_str("/>");
        }
        out.push_str("</extensions>");
    }
    out.push_str("</trkpt>\n");
}

/// `<ele>` for a height that is a number.
fn height_element(out: &mut String, ele: Option<f64>) {
    if let Some(ele) = ele.filter(|ele| ele.is_finite()) {
        let _ = write!(out, "<ele>{ele}</ele>");
    }
}

/// `<tag>text</tag>` with the text escaped.
fn text_element(out: &mut String, tag: &str, text: &str) {
    let _ = write!(out, "<{tag}>");
    escape_into(out, text);
    let _ = write!(out, "</{tag}>");
}

/// Characters that XML 1.0 can represent in the text of an element.
pub(crate) fn xml_character(c: char) -> bool {
    !matches!(c, '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}')
}

/// Writes `text` as XML character data: the three characters that mean markup are escaped, a carriage
/// return is a reference, and a character XML 1.0 cannot hold is left out.
fn escape_into(out: &mut String, text: &str) {
    for character in text.chars().filter(|c| xml_character(*c)) {
        match character {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\r' => out.push_str("&#13;"),
            _ => out.push(character),
        }
    }
}

/// Writes `text` as a double-quoted XML attribute value.
fn escape_attr_into(out: &mut String, text: &str) {
    for character in text.chars().filter(|c| xml_character(*c)) {
        match character {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\r' => out.push_str("&#13;"),
            '\n' => out.push_str("&#10;"),
            _ => out.push(character),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn escaped(text: &str) -> String {
        let mut out = String::new();
        escape_into(&mut out, text);
        out
    }

    #[test]
    fn markup_is_escaped_and_characters_xml_cannot_hold_are_dropped() {
        assert_eq!(escaped("a & b < c > d"), "a &amp; b &lt; c &gt; d");
        assert_eq!(escaped("\"quoted\" and 'single'"), "\"quoted\" and 'single'");
        assert_eq!(escaped("]]>"), "]]&gt;");
        assert_eq!(escaped("tab\there\nline\rend"), "tab\there\nline&#13;end");
        assert_eq!(
            escaped("nul\u{0}bell\u{7}esc\u{1b}fffe\u{fffe}ffff\u{ffff}"),
            "nulbellescfffeffff"
        );
        // Everything else is text as it is: accents, the sun, a letter from outside the first plane.
        assert_eq!(escaped("Bjørnstad ☀ 𝔘"), "Bjørnstad ☀ 𝔘");
    }

    #[test]
    fn a_trip_with_nothing_to_write_is_an_empty_but_well_formed_document() {
        let text = write_gpx(&Trip::default());
        assert!(text.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<gpx "));
        assert!(text.ends_with("</gpx>\n"));
        assert!(!text.contains("<trk>") && !text.contains("<wpt") && !text.contains("<metadata>"));
    }

    #[test]
    fn metadata_writes_author_copyright_licence_and_links_in_schema_order() {
        let trip = Trip {
            name: Some("Example loop".to_owned()),
            description: Some("Processed by TurLink".to_owned()),
            ..Trip::default()
        };
        let meta = GpxMetadata {
            author: Some("© \"Kartverket\" & Co".to_owned()),
            copyright_author: Some("© \"Kartverket\" & Co".to_owned()),
            copyright_licence: Some("https://creativecommons.org/licenses/by/4.0/".to_owned()),
            links: vec![GpxLink {
                href: "https://turlink.no/kart/?r=example&a=1".to_owned(),
                text: Some("TurLink route".to_owned()),
            }],
        };
        let text = write_gpx_with_metadata(&trip, &meta);
        assert!(text.contains(
            "<metadata>\
             <name>Example loop</name>\
             <desc>Processed by TurLink</desc>\
             <author><name>© \"Kartverket\" &amp; Co</name></author>\
             <copyright author=\"© &quot;Kartverket&quot; &amp; Co\">\
             <license>https://creativecommons.org/licenses/by/4.0/</license>\
             </copyright>\
             <link href=\"https://turlink.no/kart/?r=example&amp;a=1\"><text>TurLink route</text></link>\
             </metadata>"
        ));
    }
}
