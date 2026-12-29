//! What the page is told about a file: one small JSON answer, and the columns it points at.
//!
//! [`open`] reads a GPX file with [`turlink_core`] and measures it. The numbers and the file's
//! few words (name, waypoints) go into a JSON text; the long lists (one value per point of the
//! line: longitude, latitude, height, distance along the line, speed, sensors) do not. Those stay
//! as `f64` columns in memory, and the JSON says where each starts (`at`, a byte offset in linear
//! memory) and how long it is (`len`, in values). JavaScript reads them as `Float64Array` views and
//! copies them out. 100,000 points as JSON objects would cost 3.7 MB of text for the speed series
//! alone; as columns they cost 800 KB each and no parsing.
//!
//! What the columns hold:
//!
//! * the **line**: the track's segments end to end, or, for a file with no track, its planned routes
//!   end to end. `starts` says where each segment (or route) begins, so a gap is a gap;
//! * `ele` is the file's own height, `smooth_ele` the height to draw (`docs/map-screen.md`, R48), sent only
//!   when it differs from `ele` somewhere (a planned line's never does); `speed` is smoothed already;
//! * `distance` is metres along the line, a gap adding nothing (routes are laid end to end here, as
//!   segments are in the core);
//! * an unknown value is `NaN`; a column nobody has a value for (`speed` without times, `hr`
//!   without a heart-rate sensor) is not sent at all;
//! * planned routes that come with a track are not part of the line: each is listed with an
//!   interleaved `lon, lat, lon, lat, ...` column, enough to draw it on the map.
//!
//! A file that is refused answers `{"ok":false,"code":"..."}` with the core's error code.

use serde::Serialize;
use std::collections::BTreeMap;
use turlink_core::heights::highest_point;
use turlink_core::{
    Editor, Op, Original, Point, Suggestion, Totals, Trip, TripStats, Waypoint, blank_gpx,
    parse_gpx_with_metadata_time, write_gpx,
};

/// Where one column of `f64` values sits in linear memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Column {
    /// Byte offset of the first value; a multiple of 8, so a `Float64Array` can be laid over it.
    pub at: usize,
    /// How many values.
    pub len: usize,
}

/// What the page's line is made of.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Line {
    /// Recorded segments.
    Track,
    /// No recording, so the planned routes are the line.
    Route,
    /// Nothing to draw a line from: a file of waypoints only.
    None,
}

/// A planned route that is shown beside a track, as a line on the map.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlannedRoute<'a> {
    name: Option<&'a str>,
    distance_m: f64,
    /// `lon, lat, lon, lat, ...`
    lonlat: Column,
}

/// The core's totals and, beside them, the time from the first timed point to the last. The core's own
/// `durationS` adds up the segments and leaves out the time between them, which is right for the speed
/// but not what a visitor means by how long the trip took; the page shows `elapsedS` as the duration.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShownTotals<'a> {
    #[serde(flatten)]
    totals: &'a Totals,
    /// Absent without two timed points, and for a route.
    #[serde(skip_serializing_if = "Option::is_none")]
    elapsed_s: Option<f64>,
}

/// The JSON answer for a file that was read.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Read<'a> {
    ok: bool,
    name: Option<&'a str>,
    description: Option<&'a str>,
    line: Line,
    /// Local default for the optional public walk date. Raw timestamps stay on the device.
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at_ms: Option<i64>,
    point_count: usize,
    /// The index in the columns of the first point of each segment (or route).
    starts: Vec<usize>,
    /// The trip's totals, or the routes' when there is no track. Absent for waypoints only.
    totals: Option<ShownTotals<'a>>,
    /// The index in the columns of the highest point (the core's `highest_point`): what the inspector's "Highest point"
    /// row puts the cursor on. Absent when no point has a height.
    #[serde(skip_serializing_if = "Option::is_none")]
    highest_point: Option<usize>,
    /// Flat index and milliseconds, measured as part of the ordinary movement split.
    #[serde(skip_serializing_if = "Option::is_none")]
    longest_pause: Option<(usize, i64)>,
    columns: BTreeMap<&'static str, Column>,
    routes: Vec<PlannedRoute<'a>>,
    waypoints: &'a [Waypoint],
    edit: EditState<'a>,
}

/// The JSON answer for a file that was refused.
#[derive(Serialize)]
struct Refused {
    ok: bool,
    code: &'static str,
}

/// What the page is told about editing: whether there is a track to edit, how many steps can be taken
/// back and done again, and what the numbers were when the file was opened.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EditState<'a> {
    /// A track is open (a file of planned routes or waypoints has nothing to edit), or a route is being drawn.
    editable: bool,
    /// The trip is a drawn route: it has no original file, nothing to compare with, and no times.
    drawn: bool,
    undo: usize,
    redo: usize,
    /// The totals of the file as opened, shown beside the edited ones. Absent for waypoints only.
    original: Option<ShownTotals<'a>>,
    /// Runs of points that look like GPS spikes and that the visitor has not turned down, each with what removing it
    /// would change (see `turlink_core::spikes`). Their `first` is a point's index in the columns.
    suggestions: Vec<Suggestion>,
    /// There are more spikes than `suggestions` holds (the core offers a few at a time): the page says so.
    more_suggestions: bool,
}

/// An open file: the JSON answer to the last thing asked, the memory its columns live in, and, for a
/// readable file, the working copy that edits are made to.
///
/// Every answer to a successful call is a whole new answer (the JSON and every column), so the page
/// reads it the way it reads the first: one function, and no way for a patch to go wrong. A refused edit
/// answers `{"ok":false,"code":"..."}` and leaves the working copy and the columns of the last good
/// answer as they were.
#[derive(Default)]
pub struct Session {
    json: String,
    /// Where `"suggestions":` begins in `json`. The suggestions and what says there are more of them are the
    /// last two fields of the answer, so turning one down, which changes nothing else, writes only that end again
    /// (see [`Session::suggestions_changed`]).
    suggestions_at: usize,
    /// The columns the JSON points into. Only held, so that the memory stays valid for the reader.
    _columns: Vec<Vec<f64>>,
    editor: Option<Editor>,
    /// Keep the date of the original recording across cuts, undo and journal replay.
    started_at_ms: Option<i64>,
    /// The GPX file of the last export, for the page to copy out.
    output: Vec<u8>,
}

impl Session {
    /// The JSON answer.
    pub fn json(&self) -> &str {
        &self.json
    }

    /// The values of a column the answer announced, for tests.
    #[cfg(test)]
    fn values(&self, column: Column) -> &[f64] {
        self._columns
            .iter()
            .find(|vector| vector.as_ptr() as usize == column.at && vector.len() == column.len)
            .expect("the answer points at a column it holds")
    }

    /// Does what the visitor asked and answers with the trip as it is now. `op` is one of the
    /// `EDIT_*` codes and `at`, `lon`, `lat` are what it needs (the point, and the place for a move or
    /// an insert); the page and the module agree on the codes in `resources/js/gpx/core.ts`. A call the
    /// working copy refuses, or a code that is not one, is a refusal that names why.
    pub fn edit(&mut self, op: u32, at: usize, lon: f64, lat: f64) {
        self.edit_with_height(op, at, lon, lat, f64::NAN);
    }

    /// [`Session::edit`] with a height in metres for the place, which the page looked up in the terrain (a point
    /// that is drawn, or moved: see `tl_edit` for what a move does with it); NaN is none, which is also what a failed
    /// look-up is journalled as. Only a call that puts a point somewhere reads it. The height is an argument, never
    /// looked up here, so that a journal of these calls gives the same trip when it is replayed.
    pub fn edit_with_height(&mut self, op: u32, at: usize, lon: f64, lat: f64, ele: f64) {
        // An export made earlier is not the trip any more.
        self.output = Vec::new();
        let Some(editor) = self.editor.as_mut() else {
            return self.refuse("no_file");
        };
        match run_call(editor, op, at, lon, lat, ele) {
            Ok(Done::Points) => self.measured(),
            // Turning one down changes no point, so the numbers and the columns of the answer are still right and
            // are not made again: only the list of suggestions is.
            Ok(Done::Suggestions) => self.suggestions_changed(),
            Err(code) => self.refuse(code),
        }
    }

    /// Applies one complete gesture and measures only its final shape. A bad call changes no point.
    pub fn gesture(&mut self, bytes: &[u8]) {
        self.output.clear();
        let Some(editor) = self.editor.as_mut() else {
            return self.refuse("no_file");
        };
        let (calls, rest) = bytes.as_chunks::<JOURNAL_CALL_BYTES>();
        if !rest.is_empty() {
            return self.refuse("bad_journal");
        }
        match run_gesture(editor, calls) {
            Ok(()) => self.measured(),
            Err(code) => self.refuse(code),
        }
    }

    /// One complete details or waypoint record. Validate the full packet before changing the open file.
    pub fn edit_text(&mut self, bytes: &[u8]) {
        self.output.clear();
        let Some(editor) = self.editor.as_mut() else {
            return self.refuse("no_file");
        };
        let (calls, rest) = bytes.as_chunks::<JOURNAL_CALL_BYTES>();
        if !rest.is_empty() {
            return self.refuse("bad_journal");
        }
        match run_text(editor, calls, true) {
            Ok(_) => self.measured(),
            Err(code) => self.refuse(code),
        }
    }

    /// Does every call of a journal again, in order, and answers once with the trip as it is then. A journal is
    /// the calls of [`Session::edit_with_height`] that were made (and not refused) on this file, as `op, at, lon,
    /// lat, ele` of 40 bytes each (five little-endian `f64`s; `ele` is NaN for a call with no height). The page
    /// keeps an edit across a reload as the file's own bytes and these. Every call is made on the working copy, one
    /// after the other, exactly as the visitor made them, so the history, the marks and the suggestions turned down
    /// come out the same; only the numbers of the trip are worked out once, at the end, which is what makes it fast.
    ///
    /// A journal that does not fit the file is refused as `bad_journal` or `journal_refused`. An edit from a
    /// later tool is `newer_journal`, so the page can keep it. In all three cases the session closes to edits
    /// because a half replayed trip must be opened again.
    pub fn replay(&mut self, journal: &[u8]) {
        self.output = Vec::new();
        let Some(editor) = self.editor.as_mut() else {
            return self.refuse("no_file");
        };
        match replay_calls(editor, journal) {
            Ok(()) => self.measured(),
            Err(code) => {
                self.editor = None;
                self.refuse(code);
            }
        }
    }

    /// Writes the working copy as a GPX file (`turlink_core::write_gpx`) and keeps the bytes for [`Session::output`].
    /// Returns their length, or 0 when there is no file open (a GPX file is never empty).
    pub fn export(&mut self) -> usize {
        self.output = match &self.editor {
            Some(editor) => write_gpx(editor.trip()).into_bytes(),
            None => Vec::new(),
        };
        self.output.len()
    }

    /// The bytes of the last [`Session::export`], until the next edit, export or [`Session::release_output`].
    pub fn output(&self) -> &[u8] {
        &self.output
    }

    /// Where [`Session::output`] starts, or null when nothing is held (an empty `Vec` has a dangling, non-null
    /// address, which the page must not be handed as if it were a file).
    pub fn output_pointer(&self) -> *const u8 {
        if self.output.is_empty() {
            std::ptr::null()
        } else {
            self.output.as_ptr()
        }
    }

    /// Lets the exported bytes go: the page has copied them out, and a file of twenty megabytes is not worth keeping
    /// in the module's memory for as long as the trip stays open.
    pub fn release_output(&mut self) {
        self.output = Vec::new();
    }

    /// Answers with the working copy as it is, in a new set of columns.
    fn measured(&mut self) {
        let Some(editor) = self.editor.as_mut() else {
            return;
        };
        let stats = editor.stats();
        let (undo, redo) = editor.steps();
        // Found again for every answer (about 4 ms for 100,000 points, and about 4 ms more for each one found): the
        // answer is then always the whole truth about the trip it describes, and an edit that makes or
        // removes a spike needs nothing else said.
        // They are measured against the totals just worked out, not against a second measurement.
        let found = editor.offer(stats.totals.as_ref());
        let state = EditState {
            editable: editor.editable(),
            drawn: editor.drawing(),
            undo,
            redo,
            original: shown_original(editor.original(), editor.trip()),
            suggestions: found.items,
            more_suggestions: found.more,
        };
        let (json, columns) = answer(editor.trip(), &stats, state, self.started_at_ms);
        (self.json, self._columns) = (json, columns);
        // `edit` is the last field of the answer, and the suggestions the last two of it.
        self.suggestions_at = self.json.rfind("\"suggestions\":").unwrap_or(self.json.len());
    }

    /// Writes the suggestions of the answer again, for the same trip: the rest of the JSON and the columns it
    /// points at are kept. What was measured for the others is kept by the working copy (see `Editor::offer`).
    fn suggestions_changed(&mut self) {
        let Some(editor) = self.editor.as_mut() else {
            return;
        };
        let found = editor.offer(None);
        let items = serde_json::to_string(&found.items).expect("plain structs serialise");
        self.json.truncate(self.suggestions_at);
        // Closes the `edit` object and the answer.
        self.json.push_str(&format!(
            "\"suggestions\":{items},\"moreSuggestions\":{}}}}}",
            found.more
        ));
    }

    /// Answers that something was refused. The columns of the answer before are kept: they are still the trip.
    fn refuse(&mut self, code: &'static str) {
        self.json = serde_json::to_string(&Refused { ok: false, code }).expect("a plain struct serialises");
    }
}

/// The edits the page can ask for in [`Session::edit`].
pub const EDIT_MOVE: u32 = 1;
/// A move that joins the step before it if that moved the same point (arrow keys).
pub const EDIT_NUDGE: u32 = 2;
/// Insert a point after `at`, at `lon`, `lat`.
pub const EDIT_INSERT: u32 = 3;
/// Delete point `at`.
pub const EDIT_DELETE: u32 = 4;
/// Trim everything before `at`.
pub const EDIT_TRIM_START: u32 = 5;
/// Trim everything after `at`.
pub const EDIT_TRIM_END: u32 = 6;
/// Take the last step back.
pub const EDIT_UNDO: u32 = 7;
/// Do the step last taken back.
pub const EDIT_REDO: u32 = 8;
/// Take every step back.
pub const EDIT_RESET: u32 = 9;
/// Remove the run of the suggestion (a likely GPS spike) that starts at point `at`: one step.
pub const EDIT_ACCEPT: u32 = 10;
/// Remove the runs of every suggestion that is open: one step.
pub const EDIT_ACCEPT_ALL: u32 = 11;
/// Turn the suggestion that starts at point `at` down. Not an edit (no step); the answer is the same trip without it
/// among the suggestions.
pub const EDIT_REJECT: u32 = 12;
/// Draw a point at `lon`, `lat` as place `at` of the line, which must be the end of a segment (or 0 in a trip with no
/// point), with the height `ele` (NaN: none).
pub const EDIT_APPEND: u32 = 13;
/// Draw a point at `lon`, `lat` as a segment of its own at place `at` of the line (a break before it), with the height `ele`.
pub const EDIT_NEW_SEGMENT: u32 = 14;
/// Break the segment after point `at`.
pub const EDIT_SPLIT: u32 = 15;
/// Take away the break after point `at`: the segment it ends and the next become one.
pub const EDIT_MERGE: u32 = 16;
/// A header followed by exactly `at` geometry calls, all one undo step.
pub const EDIT_GESTURE: u32 = 17;
/// Remove the segment numbered `at` from the working copy in a single undo step.
pub const EDIT_DELETE_SEGMENT: u32 = 18;
/// Remove a run starting at `at`. The unused longitude slot holds its length.
pub const EDIT_DELETE_RANGE: u32 = 19;
/// Connect two endpoints. The unused longitude slot holds the second index.
pub const EDIT_CONNECT: u32 = 20;
/// Title and description, in that order.
pub const EDIT_DETAILS: u32 = 21;
/// One waypoint, with its position in the header and its name, description and symbol after it.
pub const EDIT_WAYPOINT: u32 = 22;
/// Remove the waypoint at the index in the header.
pub const EDIT_DELETE_WAYPOINT: u32 = 23;

/// The size of one call in a journal: `op, at, lon, lat, ele`, five little-endian `f64`s (see [`Session::replay`]).
pub const JOURNAL_CALL_BYTES: usize = 40;

/// What a call changed in the working copy.
enum Done {
    /// The points, so the whole answer is made again.
    Points,
    /// Only the suggestions the visitor has turned down.
    Suggestions,
}

/// Does what one call asks of the working copy, or says why not (the code of the refusal). `op` is one of the
/// `EDIT_*` codes. [`Session::edit`] and [`Session::replay`] both make their calls here, so a replayed call is the
/// call that was made.
fn run_call(editor: &mut Editor, op: u32, at: usize, lon: f64, lat: f64, ele: f64) -> Result<Done, &'static str> {
    let done = match op {
        EDIT_MOVE | EDIT_NUDGE | EDIT_INSERT | EDIT_APPEND | EDIT_NEW_SEGMENT | EDIT_MERGE | EDIT_DELETE_RANGE
        | EDIT_CONNECT => editor.apply(geometry(op, at, lon, lat, ele).ok_or("unknown_edit")?),
        EDIT_SPLIT => editor.apply(Op::Split { at }),
        EDIT_DELETE => editor.apply(Op::Delete { at }),
        EDIT_DELETE_SEGMENT => {
            let segments = &editor.trip().segments;
            let count = segments.get(at).ok_or("no_such_point")?.points.len();
            let first = segments[..at].iter().map(|segment| segment.points.len()).sum();
            editor.apply(Op::DeleteRange { at: first, count })
        }
        EDIT_TRIM_START => editor.apply(Op::TrimStart { at }),
        EDIT_TRIM_END => editor.apply(Op::TrimEnd { at }),
        // The suggestions are the core's: it checks that one still starts at `at` and removes exactly its run.
        EDIT_ACCEPT => editor.accept_suggestion(at),
        EDIT_ACCEPT_ALL => editor.accept_all_suggestions().map(|_| ()),
        EDIT_REJECT => {
            return editor
                .dismiss_suggestion(at)
                .map(|()| Done::Suggestions)
                .map_err(|error| error.code());
        }
        EDIT_UNDO | EDIT_REDO | EDIT_RESET => {
            let moved = match op {
                EDIT_UNDO => editor.undo(),
                EDIT_REDO => editor.redo(),
                _ => editor.undo_all() > 0,
            };
            if !moved {
                return Err("nothing_to_do");
            }
            Ok(())
        }
        _ => return Err("unknown_edit"),
    };
    done.map(|()| Done::Points).map_err(|error| error.code())
}

/// Operations a geometry gesture may contain. Never accept a nested gesture or a history command.
fn geometry(op: u32, at: usize, lon: f64, lat: f64, ele: f64) -> Option<Op> {
    // A height that is not a number is no height (a journal made by a page only ever has NaN for "none").
    let ele = ele.is_finite().then_some(ele);
    Some(match op {
        // With a height the move is the one for a drawn route (the terrain's height at the new place).
        EDIT_MOVE | EDIT_NUDGE if ele.is_some() => Op::MoveTo {
            at,
            lon,
            lat,
            ele,
            merge: op == EDIT_NUDGE,
        },
        EDIT_MOVE | EDIT_NUDGE => Op::Move {
            at,
            lon,
            lat,
            merge: op == EDIT_NUDGE,
        },
        // Without a height this is the insert a journal of an earlier visit holds, and replays as it did then.
        EDIT_INSERT => Op::InsertAt {
            after: at,
            lon,
            lat,
            ele,
        },
        EDIT_APPEND => Op::Append { at, lon, lat, ele },
        EDIT_NEW_SEGMENT => Op::NewSegment { at, lon, lat, ele },
        // A backwards stroke is drawn in front of its segment and joined to it in the same undo step.
        EDIT_MERGE => Op::Merge { at },
        // A stroke released on another end connects it in the same undo step as the new samples.
        EDIT_CONNECT if (0.0..=f64::from(u32::MAX)).contains(&lon) && lon.fract() == 0.0 => {
            Op::Connect { at, to: lon as usize }
        }
        EDIT_DELETE_RANGE if (1.0..=f64::from(u32::MAX)).contains(&lon) && lon.fract() == 0.0 => Op::DeleteRange {
            at,
            count: lon as usize,
        },
        _ => return None,
    })
}

type Record = [u8; JOURNAL_CALL_BYTES];

/// Both live strokes and restored history use the same fixed-width records.
fn decode(call: &Record) -> Result<(u32, usize, f64, f64, f64), &'static str> {
    let number = |place: usize| f64::from_le_bytes(call[place * 8..place * 8 + 8].try_into().expect("eight bytes"));
    let whole = |value: f64| {
        (value.is_finite() && (0.0..=f64::from(u32::MAX)).contains(&value) && value.fract() == 0.0)
            .then_some(value as u32)
            .ok_or("bad_journal")
    };
    Ok((
        whole(number(0))?,
        whole(number(1))? as usize,
        number(2),
        number(3),
        number(4),
    ))
}

/// Commit a complete stroke, curve, group move or selection deletion atomically.
fn run_gesture(editor: &mut Editor, records: &[Record]) -> Result<(), &'static str> {
    let ops = records
        .iter()
        .map(|call| {
            let (op, at, lon, lat, ele) = decode(call)?;
            geometry(op, at, lon, lat, ele).ok_or("unknown_edit")
        })
        .collect::<Result<Vec<_>, _>>()?;
    editor.gesture(&ops).map_err(|error| error.code())
}

/// The header is a normal edit record. Its UTF-8 fields each start with a little-endian u32 byte
/// count. Only the end is padded with zeros to the next record boundary. Return the records consumed.
fn run_text(editor: &mut Editor, calls: &[Record], single: bool) -> Result<usize, &'static str> {
    let (header, payload) = calls.split_first().ok_or("bad_journal")?;
    let (op, at, lon, lat, ele) = decode(header)?;
    let count = match op {
        EDIT_DETAILS => 2,
        EDIT_WAYPOINT => 3,
        EDIT_DELETE_WAYPOINT => 0,
        _ => return Err("unknown_edit"),
    };
    let mut fields = [""; 3];
    let mut bytes = payload.as_flattened();
    for field in &mut fields[..count] {
        let (prefix, rest) = bytes.split_first_chunk::<4>().ok_or("bad_journal")?;
        let length = u32::from_le_bytes(*prefix) as usize;
        if length > turlink_core::MAX_GPX_BYTES {
            return Err("too_large");
        }
        let (text, tail) = rest.split_at_checked(length).ok_or("bad_journal")?;
        *field = std::str::from_utf8(text).map_err(|_| "bad_journal")?;
        bytes = tail;
    }
    let (padding, tail) = bytes.split_at(bytes.len() % JOURNAL_CALL_BYTES);
    if padding.iter().any(|&b| b != 0) || (single && !tail.is_empty()) {
        return Err("bad_journal");
    }
    let [name, desc, sym] = fields;
    if op == EDIT_DETAILS {
        editor.set_details(name, desc)
    } else {
        editor.set_waypoint(
            at,
            (op == EDIT_WAYPOINT).then(|| Waypoint {
                lat,
                lon,
                ele: ele.is_finite().then_some(ele),
                name: Some(name.into()),
                desc: Some(desc.into()),
                sym: Some(sym.into()),
            }),
        )
    }
    .map_err(|error| error.code())?;
    Ok(calls.len() - tail.len() / JOURNAL_CALL_BYTES)
}

/// Edit codes run from 1 through EDIT_DELETE_WAYPOINT. Only check refused headers, never the following
/// text bytes. A malformed call of a known edit (including an invalid endpoint) is still damage.
fn replay_refusal(headers: &[Record]) -> &'static str {
    if headers
        .iter()
        .any(|call| decode(call).is_ok_and(|(op, ..)| op > EDIT_DELETE_WAYPOINT))
    {
        "newer_journal"
    } else {
        "journal_refused"
    }
}

/// Replay scalar edits, text and groups without measuring intermediate states.
fn replay_calls(editor: &mut Editor, journal: &[u8]) -> Result<(), &'static str> {
    let (mut calls, rest) = journal.as_chunks::<JOURNAL_CALL_BYTES>();
    if !rest.is_empty() {
        return Err("bad_journal");
    }
    while let Some((call, tail)) = calls.split_first() {
        let (op, at, lon, lat, ele) = decode(call)?;
        if op == EDIT_GESTURE {
            let (group, next) = tail.split_at_checked(at).ok_or("bad_journal")?;
            run_gesture(editor, group).map_err(|_| replay_refusal(group))?;
            calls = next;
        } else if matches!(op, EDIT_DETAILS | EDIT_WAYPOINT | EDIT_DELETE_WAYPOINT) {
            let used = run_text(editor, calls, false).map_err(|_| "journal_refused")?;
            calls = &calls[used..];
        } else {
            run_call(editor, op, at, lon, lat, ele).map_err(|_| replay_refusal(std::slice::from_ref(call)))?;
            calls = tail;
        }
    }
    Ok(())
}

/// The numbers of the file as opened, in the shape the page reads totals.
fn shown_original<'a>(original: &'a Original, trip: &Trip) -> Option<ShownTotals<'a>> {
    let totals = original.totals.as_ref()?;
    // A file of planned routes has the routes' totals as its line, and nothing to compare after an edit.
    (!trip.segments.is_empty()).then_some(ShownTotals {
        totals,
        elapsed_s: original.elapsed_s,
    })
}

/// Collects columns so each one's address can be put in the answer.
#[derive(Default)]
struct Store(Vec<Vec<f64>>);

impl Store {
    /// Keeps `values` and says where they are. A `Vec`'s buffer does not move when the `Vec` does.
    fn keep(&mut self, values: Vec<f64>) -> Column {
        let column = Column {
            at: values.as_ptr() as usize,
            len: values.len(),
        };
        self.0.push(values);
        column
    }
}

/// Reads and measures `bytes`. Never panics on any input: what cannot be read is a refusal.
pub fn open(bytes: &[u8]) -> Session {
    // A drawn route starts as the document of a trip with nothing in it (`blank_gpx`), which is also what a kept copy holds as
    // "the file as it was opened". It is not a file with no points to refuse but an empty trip to draw on.
    if bytes == blank_gpx().as_bytes() {
        return measured(Ok(Editor::blank()), None);
    }
    match parse_gpx_with_metadata_time(bytes) {
        Ok((trip, metadata_time)) => measured(editor_for(trip), metadata_time),
        Err(error) => measured(Err(error.code()), None),
    }
}

/// The same columns and GPS suggestions for a recorded walk. Corrections belong to the saved revision,
/// so the module can release its working copy as soon as the answer has been made.
pub fn open_recorded(trip: Option<Trip>) -> Session {
    let mut session = measured(trip.ok_or("unreadable").and_then(editor_for), None);
    session.editor = None;
    session
}

fn editor_for(trip: Trip) -> Result<Editor, &'static str> {
    Editor::new(trip).map_err(|error| error.code())
}

fn measured(editor: Result<Editor, &'static str>, metadata_time: Option<i64>) -> Session {
    let mut session = Session::default();
    match editor {
        Ok(editor) => {
            let segments = &editor.trip().segments;
            if !segments.is_empty() {
                session.started_at_ms = segments
                    .iter()
                    .flat_map(|s| &s.points)
                    .find_map(|p| p.time_ms)
                    .or(metadata_time);
            }
            session.editor = Some(editor);
            session.measured();
        }
        Err(code) => session.refuse(code),
    }
    session
}

/// The values of the line, one column each, built point by point. A column that turns out to be
/// unknown everywhere is not sent.
#[derive(Default)]
struct Columns {
    lon: Vec<f64>,
    lat: Vec<f64>,
    ele: Vec<f64>,
    /// The heights to draw (R48); only sent when they differ from `ele` somewhere.
    smooth_ele: Vec<f64>,
    distance: Vec<f64>,
    time_ms: Vec<f64>,
    speed: Vec<f64>,
    hr: Vec<f64>,
    cad: Vec<f64>,
    atemp: Vec<f64>,
    wtemp: Vec<f64>,
    /// What the visitor did to each point, one bit each (see `Marks`); only sent once a point has one.
    marks: Vec<f64>,
    starts: Vec<usize>,
}

impl Columns {
    /// Appends one run of points with its per-point distances (already measured from the line's start),
    /// shown heights (`None` for a run with no height at all) and speeds (`None` for a run with no speed).
    fn push_run(
        &mut self,
        points: &[Point],
        distance: &[f64],
        shown: Option<&[Option<f64>]>,
        speed: Option<&[Option<f64>]>,
    ) {
        self.starts.push(self.lon.len());
        let unknown = |value: Option<f64>| value.unwrap_or(f64::NAN);
        for (index, point) in points.iter().enumerate() {
            self.lon.push(point.lon);
            self.lat.push(point.lat);
            self.ele.push(unknown(point.ele));
            self.smooth_ele.push(unknown(shown.and_then(|shown| shown[index])));
            self.distance.push(distance[index]);
            self.time_ms.push(unknown(point.time_ms.map(|t| t as f64)));
            self.speed.push(unknown(speed.and_then(|speed| speed[index])));
            self.hr.push(unknown(point.hr.map(f64::from)));
            self.cad.push(unknown(point.cad.map(f64::from)));
            self.atemp.push(unknown(point.atemp));
            self.wtemp.push(unknown(point.wtemp));
            self.marks.push(f64::from(point.marks.bits()));
        }
    }
}

/// Whether any value of a column is known.
fn any_known(values: &[f64]) -> bool {
    values.iter().any(|value| !value.is_nan())
}

/// The answer for a trip that was read and measured: the JSON, and the columns it points at.
fn answer(trip: &Trip, stats: &TripStats, edit: EditState, started_at_ms: Option<i64>) -> (String, Vec<Vec<f64>>) {
    let mut line = Columns::default();
    // The same runs as the columns below, so the index is a position in them.
    let highest = if !trip.segments.is_empty() {
        highest_point(stats.segments.iter().map(|segment| &segment.series))
    } else {
        highest_point(stats.routes.iter().map(|route| &route.stats.series))
    };
    let (kind, totals) = if !trip.segments.is_empty() || edit.drawn {
        // A route being drawn is a track, also before its first point: a line with nothing in it yet.
        for (segment, measured) in trip.segments.iter().zip(&stats.segments) {
            line.push_run(
                &segment.points,
                &measured.series.distance_m,
                measured.series.ele_m.as_deref(),
                measured.series.speed_ms.as_deref(),
            );
        }
        (
            Line::Track,
            stats.totals.as_ref().map(|totals| ShownTotals {
                totals,
                elapsed_s: stats.elapsed_s,
            }),
        )
    } else if !trip.routes.is_empty() {
        // The core measures each route from 0 m; laid end to end they continue where the last ended.
        let mut offset = 0.0;
        for (route, measured) in trip.routes.iter().zip(&stats.routes) {
            let distance: Vec<f64> = measured
                .stats
                .series
                .distance_m
                .iter()
                .map(|metres| offset + metres)
                .collect();
            line.push_run(&route.points, &distance, measured.stats.series.ele_m.as_deref(), None);
            offset += measured.stats.totals.distance_m;
        }
        (
            Line::Route,
            stats.route_totals.as_ref().map(|totals| ShownTotals {
                totals,
                elapsed_s: None,
            }),
        )
    } else {
        (Line::None, None)
    };

    let mut store = Store::default();
    let mut columns = BTreeMap::new();
    let point_count = line.lon.len();
    let starts = std::mem::take(&mut line.starts);
    // A planned line's heights are shown as they are, so a second copy of them would say nothing.
    if line
        .smooth_ele
        .iter()
        .zip(&line.ele)
        .any(|(smooth, raw)| smooth.to_bits() != raw.to_bits())
    {
        columns.insert("smooth_ele", store.keep(std::mem::take(&mut line.smooth_ele)));
    }
    // Position, height and distance are always sent (an unknown height is NaN); the rest only when some point has them.
    for (name, values, always) in [
        ("lon", line.lon, true),
        ("lat", line.lat, true),
        ("ele", line.ele, true),
        ("distance", line.distance, true),
        ("time_ms", line.time_ms, false),
        ("speed", line.speed, false),
        ("hr", line.hr, false),
        ("cad", line.cad, false),
        ("atemp", line.atemp, false),
        ("wtemp", line.wtemp, false),
    ] {
        if always || any_known(&values) {
            columns.insert(name, store.keep(values));
        }
    }
    // Marks are never NaN: the column is sent once something has been done to a point.
    if line.marks.iter().any(|marks| *marks != 0.0) {
        columns.insert("marks", store.keep(line.marks));
    }

    // Planned routes beside a track are lines of their own on the map.
    let mut routes = Vec::new();
    if kind == Line::Track {
        for (route, measured) in trip.routes.iter().zip(&stats.routes) {
            let lonlat: Vec<f64> = route.points.iter().flat_map(|point| [point.lon, point.lat]).collect();
            routes.push(PlannedRoute {
                name: route.name.as_deref(),
                distance_m: measured.stats.totals.distance_m,
                lonlat: store.keep(lonlat),
            });
        }
    }

    let longest_pause = stats
        .segments
        .iter()
        .zip(&starts)
        .filter_map(|(s, &start)| s.longest_pause.map(|(index, duration)| (start + index, duration)))
        .max_by_key(|pair| pair.1);
    let json = serde_json::to_string(&Read {
        ok: true,
        name: trip.name.as_deref(),
        description: trip.description.as_deref(),
        line: kind,
        started_at_ms,
        point_count,
        starts,
        totals,
        highest_point: highest,
        longest_pause,
        columns,
        routes,
        waypoints: &trip.waypoints,
        edit,
    })
    .expect("a plain struct serialises");
    (json, store.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use turlink_core::parse_gpx;

    fn gpx(body: &str) -> Vec<u8> {
        format!(
            r#"<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"
            xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v2">{body}</gpx>"#
        )
        .into_bytes()
    }

    fn timed(lat: f64, ele: f64, time: &str, extension: &str) -> String {
        format!(r#"<trkpt lat="{lat}" lon="8.8"><ele>{ele}</ele><time>{time}</time>{extension}</trkpt>"#)
    }

    fn read(opened: &Session) -> Value {
        serde_json::from_str(opened.json()).expect("the answer is JSON")
    }

    fn column(opened: &Session, value: &Value, name: &str) -> Vec<f64> {
        let column = Column {
            at: value["columns"][name]["at"].as_u64().expect(name) as usize,
            len: value["columns"][name]["len"].as_u64().unwrap() as usize,
        };
        opened.values(column).to_vec()
    }

    #[test]
    fn a_rest_in_a_later_segment_has_a_whole_line_index() {
        let opened = open(&gpx(&format!(
            "<trk><trkseg>{}{}</trkseg><trkseg>{}{}{}{}</trkseg></trk>",
            timed(61.5000, 100.0, "2026-07-04T06:30:00Z", ""),
            timed(61.5000, 100.0, "2026-07-04T06:32:00Z", ""),
            timed(61.5010, 100.0, "2026-07-04T06:40:00Z", ""),
            timed(61.5020, 100.0, "2026-07-04T06:41:00Z", ""),
            timed(61.5020, 100.0, "2026-07-04T06:47:00Z", ""),
            timed(61.5030, 100.0, "2026-07-04T06:48:00Z", ""),
        )));
        assert_eq!(read(&opened)["longestPause"], serde_json::json!([3, 360_000]));
    }

    #[test]
    fn a_timed_track_has_columns_totals_and_speed() {
        let opened = open(&gpx(&format!(
            "<trk><name>Round</name><trkseg>{}{}{}</trkseg></trk>",
            timed(61.5000, 1000.0, "2026-07-04T06:30:00Z", ""),
            timed(61.5009, 1010.0, "2026-07-04T06:31:40Z", ""),
            timed(61.5018, 1020.0, "2026-07-04T06:33:20Z", ""),
        )));
        let value = read(&opened);

        assert_eq!(value["ok"], true);
        assert_eq!(value["line"], "track");
        assert_eq!(value["name"], "Round");
        assert_eq!(value["pointCount"], 3);
        assert_eq!(value["starts"], serde_json::json!([0]));
        assert_eq!(value["totals"]["durationS"], 200.0);
        assert_eq!(column(&opened, &value, "lon"), [8.8, 8.8, 8.8]);
        assert_eq!(column(&opened, &value, "ele"), [1000.0, 1010.0, 1020.0]);
        let times = column(&opened, &value, "time_ms");
        assert_eq!(times[0], value["startedAtMs"].as_f64().unwrap());
        assert_eq!(times[2] - times[0], 200_000.0);
        let distance = column(&opened, &value, "distance");
        assert_eq!(distance[0], 0.0);
        assert!((distance[2] - 200.0).abs() < 0.5, "{distance:?}");
        let speed = column(&opened, &value, "speed");
        assert!(speed[0].is_nan(), "the first point has no leg behind it");
        assert!((speed[1] - 1.0).abs() < 0.01, "100 m in 100 s is 1 m/s: {speed:?}");
        // No sensor in the file: no sensor column, and nothing about one.
        for name in ["hr", "cad", "atemp", "wtemp"] {
            assert!(value["columns"].get(name).is_none(), "{name}");
        }
        assert_eq!(value["routes"], serde_json::json!([]));
    }

    #[test]
    fn sensors_are_sent_only_when_some_point_has_them_and_unknown_is_nan() {
        let extension = |hr: u32| {
            format!(
                "<extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>{hr}</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions>"
            )
        };
        let opened = open(&gpx(&format!(
            "<trk><trkseg>{}{}{}</trkseg></trk>",
            timed(61.5000, 1000.0, "2026-07-04T06:30:00Z", &extension(120)),
            timed(61.5009, 1010.0, "2026-07-04T06:31:40Z", ""),
            timed(61.5018, 1020.0, "2026-07-04T06:33:20Z", &extension(130)),
        )));
        let value = read(&opened);

        let hr = column(&opened, &value, "hr");
        assert_eq!((hr[0], hr[2]), (120.0, 130.0));
        assert!(hr[1].is_nan(), "a point the sensor missed is unknown, not 0");
        assert!(value["columns"].get("cad").is_none());
    }

    #[test]
    fn segments_start_where_the_starts_say_and_a_gap_adds_no_distance() {
        let opened = open(&gpx(&format!(
            "<trk><trkseg>{}{}</trkseg><trkseg>{}{}</trkseg></trk>",
            timed(61.5000, 1000.0, "2026-07-04T06:30:00Z", ""),
            timed(61.5009, 1010.0, "2026-07-04T06:31:40Z", ""),
            timed(61.6000, 1100.0, "2026-07-04T07:30:00Z", ""),
            timed(61.6009, 1110.0, "2026-07-04T07:31:40Z", ""),
        )));
        let value = read(&opened);

        assert_eq!(value["starts"], serde_json::json!([0, 2]));
        let distance = column(&opened, &value, "distance");
        assert!((distance[1] - 100.0).abs() < 0.2);
        assert_eq!(
            distance[2], distance[1],
            "the jump between the segments counts for nothing"
        );
        assert!((distance[3] - 200.0).abs() < 0.5);
    }

    #[test]
    fn a_file_without_a_track_shows_its_routes_end_to_end_without_time_or_speed() {
        let route = |lat: f64| {
            format!(
                r#"<rte><name>R{lat}</name><rtept lat="{lat}" lon="8.8"><ele>1000</ele></rtept><rtept lat="{}" lon="8.8"><ele>1010</ele></rtept></rte>"#,
                lat + 0.0009
            )
        };
        let opened = open(&gpx(&format!("{}{}", route(61.5), route(61.6))));
        let value = read(&opened);

        assert_eq!(value["line"], "route");
        assert_eq!(value["starts"], serde_json::json!([0, 2]));
        assert_eq!(value["pointCount"], 4);
        let distance = column(&opened, &value, "distance");
        assert!(
            (distance[3] - 200.0).abs() < 0.5,
            "the second route continues where the first ended: {distance:?}"
        );
        assert!((value["totals"]["distanceM"].as_f64().unwrap() - 200.0).abs() < 0.5);
        assert!(value["columns"].get("speed").is_none());
        assert!(value["totals"].get("durationS").is_none());
        // They are the line already: no second copy beside it.
        assert_eq!(value["routes"], serde_json::json!([]));
    }

    #[test]
    fn the_answer_names_the_highest_point_by_its_place_in_the_columns() {
        let opened = open(&gpx(&format!(
            "<trk><trkseg>{}{}</trkseg><trkseg>{}{}</trkseg></trk>",
            timed(61.5000, 1000.0, "2026-07-04T06:30:00Z", ""),
            timed(61.5009, 1010.0, "2026-07-04T06:31:40Z", ""),
            timed(61.5018, 1500.0, "2026-07-04T06:33:20Z", ""),
            timed(61.5027, 1400.0, "2026-07-04T06:35:00Z", ""),
        )));
        let value = read(&opened);

        assert_eq!(value["highestPoint"], 2, "the first point of the second segment");
        assert_eq!(
            column(&opened, &value, "ele")[2],
            value["totals"]["highestM"].as_f64().unwrap()
        );
    }

    #[test]
    fn a_recording_sends_the_heights_to_draw_and_a_route_does_not() {
        let opened = open(&gpx(&format!(
            "<trk><trkseg>{}{}{}{}{}</trkseg></trk>",
            timed(61.5000, 100.0, "2026-07-04T06:30:00Z", ""),
            timed(61.5001, 100.0, "2026-07-04T06:30:05Z", ""),
            timed(61.5002, 160.0, "2026-07-04T06:30:10Z", ""),
            timed(61.5003, 100.0, "2026-07-04T06:30:15Z", ""),
            timed(61.5004, 100.0, "2026-07-04T06:30:20Z", ""),
        )));
        let value = read(&opened);
        // The file's own heights stay as they are; the ones to draw have no spike.
        assert_eq!(column(&opened, &value, "ele")[2], 160.0);
        assert_eq!(column(&opened, &value, "smooth_ele"), [100.0; 5]);
        assert_eq!(value["totals"]["highestM"], 100.0);

        let route = open(&gpx(
            r#"<rte><rtept lat="61.5" lon="8.8"><ele>10</ele></rtept><rtept lat="61.5009" lon="8.8"><ele>90</ele></rtept></rte>"#,
        ));
        assert!(read(&route)["columns"].get("smooth_ele").is_none());
    }

    #[test]
    fn a_file_with_no_heights_has_no_highest_point_and_a_route_has_one_too() {
        let flat = open(&gpx(
            r#"<trk><trkseg><trkpt lat="61.5" lon="8.8"/><trkpt lat="61.5009" lon="8.8"/></trkseg></trk>"#,
        ));
        assert!(read(&flat).get("highestPoint").is_none(), "absent, not 0");

        let routes = open(&gpx(
            r#"<rte><rtept lat="61.5" lon="8.8"><ele>10</ele></rtept><rtept lat="61.5009" lon="8.8"><ele>30</ele></rtept></rte>"#,
        ));
        assert_eq!(read(&routes)["highestPoint"], 1);
    }

    #[test]
    fn a_route_beside_a_track_is_a_line_of_its_own() {
        let opened = open(&gpx(&format!(
            r#"<rte><name>Plan</name><rtept lat="61.5" lon="8.8"/><rtept lat="61.51" lon="8.81"/></rte>
            <trk><trkseg>{}{}</trkseg></trk>"#,
            timed(61.5000, 1000.0, "2026-07-04T06:30:00Z", ""),
            timed(61.5009, 1010.0, "2026-07-04T06:31:40Z", ""),
        )));
        let value = read(&opened);

        assert_eq!(value["line"], "track");
        assert_eq!(value["pointCount"], 2, "the plan is not part of the line");
        let planned = &value["routes"][0];
        assert_eq!(planned["name"], "Plan");
        let lonlat = opened.values(Column {
            at: planned["lonlat"]["at"].as_u64().unwrap() as usize,
            len: planned["lonlat"]["len"].as_u64().unwrap() as usize,
        });
        assert_eq!(lonlat, [8.8, 61.5, 8.81, 61.51]);
    }

    #[test]
    fn waypoints_alone_open_with_no_line() {
        let opened = open(&gpx(
            r#"<wpt lat="61.5" lon="8.8"><name>Hytta</name><sym>Lodge</sym></wpt><wpt lat="61.6" lon="8.9"/>"#,
        ));
        let value = read(&opened);

        assert_eq!(value["ok"], true);
        assert_eq!(value["line"], "none");
        assert_eq!(value["pointCount"], 0);
        assert_eq!(value["starts"], serde_json::json!([]));
        assert!(value["totals"].is_null(), "nothing was walked, so no 0 m");
        assert_eq!(value["waypoints"][0]["name"], "Hytta");
        assert_eq!(value["waypoints"][1].get("name"), None);
    }

    #[test]
    fn the_time_between_segments_is_in_the_elapsed_time_and_not_in_the_duration() {
        // Two segments of 100 s each, the second starting 1,000 s after the first one ended.
        let opened = open(&gpx(&format!(
            "<trk><trkseg>{}{}</trkseg><trkseg>{}{}</trkseg></trk>",
            timed(61.5000, 1000.0, "2026-07-04T06:30:00Z", ""),
            timed(61.5009, 1010.0, "2026-07-04T06:31:40Z", ""),
            timed(61.5100, 1000.0, "2026-07-04T06:48:20Z", ""),
            timed(61.5109, 1010.0, "2026-07-04T06:50:00Z", ""),
        )));
        let value = read(&opened);

        assert_eq!(value["totals"]["durationS"], 200.0);
        assert_eq!(value["totals"]["elapsedS"], 1200.0);
        assert_eq!(value["startedAtMs"], 1_783_146_600_000_i64);
    }

    #[test]
    fn metadata_time_only_suggests_a_date_for_an_untimed_recording() {
        let meta = "<metadata><time>2026-07-04T06:30:00Z</time></metadata>";
        let point = r#"<trkpt lat="61.5" lon="8.8"/>"#;
        let opened = open(&gpx(&format!("{meta}<trk><trkseg>{point}</trkseg></trk>")));
        let value = read(&opened);
        assert_eq!(value["startedAtMs"], 1_783_146_600_000_i64);
        assert!(value["totals"].get("elapsedS").is_none());
        let route = r#"<rte><rtept lat="61.5" lon="8.8"/></rte>"#;
        assert!(
            read(&open(&gpx(&format!("{meta}{route}"))))
                .get("startedAtMs")
                .is_none()
        );
        assert!(read(&blank()).get("startedAtMs").is_none());
    }

    #[test]
    fn a_timed_track_keeps_its_first_reading_instead_of_the_metadata_time_even_after_a_cut() {
        let mut opened = open(&gpx(&format!(
            "<metadata><time>2025-01-02T03:00:00Z</time></metadata><trk><trkseg>{}{}{}</trkseg></trk>",
            timed(61.5, 1000.0, "2026-07-04T06:30:00Z", ""),
            timed(61.6, 1000.0, "2026-07-05T06:30:00Z", ""),
            timed(61.7, 1000.0, "2026-07-05T06:31:00Z", ""),
        )));
        assert_eq!(read(&opened)["startedAtMs"], 1_783_146_600_000_i64);
        opened.edit(EDIT_TRIM_START, 1, 0.0, 0.0);
        assert_eq!(read(&opened)["pointCount"], 2);
        assert_eq!(read(&opened)["startedAtMs"], 1_783_146_600_000_i64);
    }

    #[test]
    fn a_route_has_no_elapsed_time() {
        let opened = open(&gpx(
            r#"<rte><rtept lat="61.5" lon="8.8"/><rtept lat="61.5009" lon="8.8"/></rte>"#,
        ));

        assert!(read(&opened)["totals"].get("elapsedS").is_none());
        assert!(read(&opened).get("startedAtMs").is_none());
    }

    #[test]
    fn one_timed_point_has_no_duration() {
        let opened = open(&gpx(&format!(
            r#"<trk><trkseg>{}<trkpt lat="61.5009" lon="8.8"><ele>1010</ele></trkpt></trkseg></trk>"#,
            timed(61.5000, 1000.0, "2026-07-04T06:30:00Z", ""),
        )));
        let value = read(&opened);

        assert_eq!(value["ok"], true);
        assert!(
            value["totals"].get("durationS").is_none(),
            "kart3d said 0 here; the core says nothing"
        );
        assert!(value["columns"].get("speed").is_none());
    }

    #[test]
    fn a_latin_1_file_answers_with_its_letters_as_utf_8_json() {
        // The bytes of an older Norwegian export: the declaration says ISO-8859-1 and the "ø" is 0xF8.
        let mut bytes =
            b"<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><gpx><wpt lat=\"61.5\" lon=\"8.8\"><name>Bj".to_vec();
        bytes.push(0xf8);
        bytes.extend_from_slice(b"rnstad</name></wpt></gpx>");

        let opened = open(&bytes);
        let value = read(&opened);

        assert_eq!(value["ok"], true);
        assert_eq!(value["waypoints"][0]["name"], "Bj\u{f8}rnstad");
        // The answer is JSON text that the page decodes as UTF-8: the letter is two bytes there.
        assert!(opened.json().contains("Bj\u{f8}rnstad"));
    }

    #[test]
    fn a_refused_file_answers_with_the_cores_code_and_no_columns() {
        for (bytes, code) in [
            (&b""[..], "empty"),
            (b"<gpx", "invalid_xml"),
            (b"<svg xmlns='http://www.w3.org/2000/svg'/>", "not_gpx"),
            (b"<!DOCTYPE gpx><gpx/>", "unsupported_doctype"),
            (b"<gpx/>", "no_track"),
            (b"\xff\xfe", "unsupported_encoding"),
            (
                b"<?xml version=\"1.0\" encoding=\"Shift_JIS\"?><gpx/>",
                "unsupported_encoding",
            ),
            (b"<gpx>\xc5</gpx>", "invalid_xml"),
        ] {
            let opened = open(bytes);
            assert_eq!(opened.json(), format!(r#"{{"ok":false,"code":"{code}"}}"#), "{bytes:?}");
            assert!(opened._columns.is_empty());
        }
    }

    #[test]
    fn every_column_address_is_aligned_for_a_float64_array() {
        let opened = open(&gpx(&format!(
            "<trk><trkseg>{}{}</trkseg></trk>",
            timed(61.5000, 1000.0, "2026-07-04T06:30:00Z", ""),
            timed(61.5009, 1010.0, "2026-07-04T06:31:40Z", ""),
        )));
        let value = read(&opened);
        for (name, column) in value["columns"].as_object().unwrap() {
            assert_eq!(column["at"].as_u64().unwrap() % 8, 0, "{name}");
        }
    }

    /// Five fixes a minute apart, due north, 10 m of height each, in two segments of three and two.
    fn two_segments() -> Session {
        let part = |range: std::ops::Range<usize>| {
            range
                .map(|i| {
                    timed(
                        61.5 + i as f64 * 0.0009,
                        1000.0 + i as f64 * 10.0,
                        &format!("2026-07-04T06:{:02}:00Z", 30 + i),
                        "",
                    )
                })
                .collect::<String>()
        };
        open(&gpx(&format!(
            "<trk><trkseg>{}</trkseg><trkseg>{}</trkseg></trk>",
            part(0..3),
            part(3..5)
        )))
    }

    #[test]
    fn an_open_file_says_what_can_be_edited_and_what_it_was() {
        let session = two_segments();
        let value = read(&session);

        assert_eq!(value["edit"]["editable"], true);
        assert_eq!(
            (value["edit"]["undo"].as_u64(), value["edit"]["redo"].as_u64()),
            (Some(0), Some(0))
        );
        assert_eq!(value["edit"]["original"], value["totals"], "nothing is edited yet");
        // No point has been touched, so there is no marks column.
        assert!(value["columns"].get("marks").is_none());
    }

    #[test]
    fn a_move_gives_a_whole_new_answer_with_the_point_moved_and_marked() {
        let mut session = two_segments();
        let before = read(&session);
        let old_distance = before["totals"]["distanceM"].as_f64().unwrap();
        let first = column(&session, &before, "lat");

        session.edit(EDIT_MOVE, 1, 8.8, 61.5004);
        let after = read(&session);

        assert_eq!(after["ok"], true);
        assert_eq!(after["pointCount"], 5);
        assert_eq!(after["starts"], serde_json::json!([0, 3]));
        assert_eq!(column(&session, &after, "lat")[1], 61.5004);
        assert_eq!(column(&session, &after, "lat")[2], first[2]);
        assert_eq!(column(&session, &after, "marks"), [0.0, 1.0, 0.0, 0.0, 0.0]);
        assert_ne!(after["totals"]["distanceM"].as_f64().unwrap(), old_distance);
        // The time and the height of a moved point are the recorder's, so the duration is the same.
        assert_eq!(after["totals"]["durationS"], before["totals"]["durationS"]);
        assert_eq!(column(&session, &after, "ele")[1], 1010.0);
        // The page can see there is something to undo, and what it was before.
        assert_eq!(after["edit"]["undo"], 1);
        assert_eq!(after["edit"]["original"], before["totals"]);
    }

    #[test]
    fn an_insert_has_no_speed_and_a_computed_height_and_both_are_marked() {
        let mut session = two_segments();
        session.edit(EDIT_INSERT, 0, 8.8, 61.5004);
        let value = read(&session);

        assert_eq!(value["pointCount"], 6);
        assert_eq!(
            value["starts"],
            serde_json::json!([0, 4]),
            "the break moves along with the point"
        );
        // Inserted (2) with its height computed (4).
        assert_eq!(column(&session, &value, "marks")[1], 6.0);
        let speed = column(&session, &value, "speed");
        assert!(speed[1].is_nan() && speed[2].is_nan(), "{speed:?}");
        assert!((column(&session, &value, "ele")[1] - 1004.4).abs() < 0.1);
    }

    #[test]
    fn undo_redo_and_back_to_the_original_walk_the_history() {
        let mut session = two_segments();
        let original = read(&session);
        let lat = column(&session, &original, "lat");
        session.edit(EDIT_MOVE, 1, 8.8, 61.5004);
        session.edit(EDIT_DELETE, 4, 0.0, 0.0);
        session.edit(EDIT_TRIM_START, 1, 0.0, 0.0);
        assert_eq!(read(&session)["edit"]["undo"], 3);

        session.edit(EDIT_UNDO, 0, 0.0, 0.0);
        let value = read(&session);
        assert_eq!(
            (value["edit"]["undo"].as_u64(), value["edit"]["redo"].as_u64()),
            (Some(2), Some(1))
        );
        assert_eq!(value["pointCount"], 4);

        session.edit(EDIT_REDO, 0, 0.0, 0.0);
        assert_eq!(read(&session)["pointCount"], 3);

        session.edit(EDIT_RESET, 0, 0.0, 0.0);
        let value = read(&session);
        assert_eq!(value["pointCount"], 5);
        assert_eq!(value["edit"]["undo"], 0);
        assert_eq!(value["edit"]["redo"], 3);
        assert_eq!(column(&session, &value, "lat"), lat);
        assert_eq!(value["totals"], original["totals"]);
        assert!(value["columns"].get("marks").is_none(), "the marks went with the edits");
    }

    #[test]
    fn nudges_of_one_point_are_one_step() {
        let mut session = two_segments();
        for step in 1..=3 {
            session.edit(EDIT_NUDGE, 1, 8.8, 61.5009 + step as f64 * 0.00001);
        }
        assert_eq!(read(&session)["edit"]["undo"], 1);
    }

    #[test]
    fn a_refused_edit_says_why_and_leaves_the_columns_of_the_answer_before() {
        let mut session = two_segments();
        let before = read(&session);
        let lon = column(&session, &before, "lon");
        for (op, at, code) in [
            (EDIT_MOVE, 9, "no_such_point"),
            (EDIT_DELETE, 9, "no_such_point"),
            (EDIT_INSERT, 2, "no_leg_after"),
            (EDIT_INSERT, 4, "no_leg_after"),
            (EDIT_TRIM_START, 0, "unchanged"),
            (EDIT_TRIM_END, 4, "unchanged"),
            (EDIT_UNDO, 0, "nothing_to_do"),
            (EDIT_REDO, 0, "nothing_to_do"),
            (EDIT_RESET, 0, "nothing_to_do"),
            (99, 0, "unknown_edit"),
        ] {
            session.edit(op, at, 8.8, 61.5);
            assert_eq!(
                session.json(),
                format!(r#"{{"ok":false,"code":"{code}"}}"#),
                "{op} {at}"
            );
        }
        session.edit(EDIT_MOVE, 1, f64::NAN, 61.5);
        assert_eq!(session.json(), r#"{"ok":false,"code":"not_a_place"}"#);
        // What the last good answer pointed at is still there to read.
        assert_eq!(column(&session, &before, "lon"), lon);
        // And the trip and its history are as they were: a refusal is not a step.
        session.edit(EDIT_MOVE, 1, 8.8, 61.5004);
        assert_eq!(read(&session)["edit"]["undo"], 1);
    }

    /// Twenty fixes three seconds and ten metres apart (3.3 m/s, a jog), due north, the eleventh (index 10) a
    /// kilometre east of where it was.
    fn walk_with_a_spike() -> Session {
        let points: String = (0..20)
            .map(|i| {
                let lon = if i == 10 { 8.82 } else { 8.8 };
                format!(
                    r#"<trkpt lat="{}" lon="{lon}"><ele>1000</ele><time>2026-07-04T06:30:{:02}Z</time></trkpt>"#,
                    61.5 + i as f64 * 0.00009,
                    i * 3
                )
            })
            .collect();
        open(&gpx(&format!("<trk><trkseg>{points}</trkseg></trk>")))
    }

    #[test]
    fn a_spike_is_offered_with_what_removing_it_changes_and_a_clean_track_offers_nothing() {
        assert_eq!(read(&two_segments())["edit"]["suggestions"], serde_json::json!([]));

        let value = read(&walk_with_a_spike());
        let suggestions = value["edit"]["suggestions"].as_array().unwrap();
        assert_eq!(suggestions.len(), 1, "{value}");
        let suggestion = &suggestions[0];
        assert_eq!(
            (suggestion["first"].as_u64(), suggestion["count"].as_u64()),
            (Some(10), Some(1))
        );
        assert_eq!(suggestion["basis"], "speed");
        assert!(
            suggestion["distanceChangeM"].as_f64().unwrap() < -1900.0,
            "{suggestion}"
        );
        assert!(
            (suggestion["offsetM"].as_f64().unwrap() - 1053.0).abs() < 60.0,
            "{suggestion}"
        );
        assert_eq!(suggestion["ascentChangeM"], 0.0);
    }

    #[test]
    fn accepting_a_suggestion_removes_its_points_in_one_step_and_undo_offers_it_again() {
        let mut session = walk_with_a_spike();
        let before = read(&session);

        session.edit(EDIT_ACCEPT, 10, 0.0, 0.0);
        let after = read(&session);
        assert_eq!(after["pointCount"], 19);
        assert_eq!(after["edit"]["undo"], 1);
        assert_eq!(after["edit"]["suggestions"], serde_json::json!([]));
        let promised = before["edit"]["suggestions"][0]["distanceChangeM"].as_f64().unwrap();
        let (was, is) = (
            before["totals"]["distanceM"].as_f64().unwrap(),
            after["totals"]["distanceM"].as_f64().unwrap(),
        );
        assert!((is - (was + promised)).abs() < 1e-6, "{is} vs {was} + {promised}");

        session.edit(EDIT_UNDO, 0, 0.0, 0.0);
        assert_eq!(read(&session)["edit"]["suggestions"], before["edit"]["suggestions"]);
        assert_eq!(read(&session)["pointCount"], 20);

        // Nothing starts at point 11, and a second ask for the one that was taken is the same refusal.
        session.edit(EDIT_ACCEPT, 11, 0.0, 0.0);
        assert_eq!(session.json(), r#"{"ok":false,"code":"no_such_suggestion"}"#);
        session.edit(EDIT_ACCEPT, 10, 0.0, 0.0);
        session.edit(EDIT_ACCEPT, 10, 0.0, 0.0);
        assert_eq!(session.json(), r#"{"ok":false,"code":"no_such_suggestion"}"#);
    }

    #[test]
    fn a_rejected_suggestion_is_gone_from_the_answer_and_is_not_a_step() {
        let mut session = walk_with_a_spike();
        session.edit(EDIT_REJECT, 10, 0.0, 0.0);
        let value = read(&session);
        assert_eq!(value["edit"]["suggestions"], serde_json::json!([]));
        assert_eq!(
            (value["edit"]["undo"].as_u64(), value["pointCount"].as_u64()),
            (Some(0), Some(20))
        );

        // Accept all with nothing left is nothing to do; the refusal says so.
        session.edit(EDIT_ACCEPT_ALL, 0, 0.0, 0.0);
        assert_eq!(session.json(), r#"{"ok":false,"code":"unchanged"}"#);
    }

    #[test]
    fn the_answer_says_when_there_are_more_spikes_than_it_offers_and_turned_down_ones_do_not_count() {
        // 25 one-point spikes, 30 fixes apart, in a walk of 800 fixes three seconds and ten metres apart.
        let points: String = (0..800)
            .map(|i| {
                let lon = if i % 30 == 10 && i < 760 { 8.82 } else { 8.8 };
                let second = i * 3;
                format!(
                    r#"<trkpt lat="{}" lon="{lon}"><ele>1000</ele><time>2026-07-04T{:02}:{:02}:{:02}Z</time></trkpt>"#,
                    61.5 + i as f64 * 0.00009,
                    6 + second / 3600,
                    second / 60 % 60,
                    second % 60
                )
            })
            .collect();
        let mut session = open(&gpx(&format!("<trk><trkseg>{points}</trkseg></trk>")));
        let value = read(&session);
        assert_eq!(value["edit"]["suggestions"].as_array().unwrap().len(), 20);
        assert_eq!(value["edit"]["moreSuggestions"], true);

        // Turn the first twenty down, one answer after the other: the other five are offered, and that is all.
        for k in 0..20 {
            session.edit(EDIT_REJECT, 10 + k * 30, 0.0, 0.0);
            assert_eq!(read(&session)["ok"], true, "{}", session.json());
        }
        let value = read(&session);
        assert_eq!(value["edit"]["suggestions"].as_array().unwrap().len(), 5);
        assert_eq!(value["edit"]["moreSuggestions"], false);
    }

    #[test]
    fn accepting_all_is_one_step() {
        let mut session = walk_with_a_spike();
        session.edit(EDIT_ACCEPT_ALL, 0, 0.0, 0.0);
        let value = read(&session);
        assert_eq!(
            (value["edit"]["undo"].as_u64(), value["pointCount"].as_u64()),
            (Some(1), Some(19))
        );
        session.edit(EDIT_UNDO, 0, 0.0, 0.0);
        assert_eq!(read(&session)["pointCount"], 20);
    }

    #[test]
    fn nothing_can_be_edited_in_a_file_that_was_refused_or_has_no_track() {
        let mut refused = open(b"<gpx");
        refused.edit(EDIT_DELETE, 0, 0.0, 0.0);
        assert_eq!(refused.json(), r#"{"ok":false,"code":"no_file"}"#);

        let route = "<rte><rtept lat=\"61.5\" lon=\"8.8\"/><rtept lat=\"61.51\" lon=\"8.8\"/></rte>";
        let mut routes = open(&gpx(route));
        assert_eq!(read(&routes)["edit"]["editable"], false);
        routes.edit(EDIT_DELETE, 0, 0.0, 0.0);
        assert_eq!(routes.json(), r#"{"ok":false,"code":"no_such_point"}"#);
    }

    // -----------------------------------------------------------------------------------------
    // Keeping edits across a reload: the journal, and the export

    /// The calls a page made, as the page writes them to its journal.
    type Call = (u32, usize, f64, f64);

    /// The bytes of a journal of `calls`, none of which has a height (NaN, as the page writes it).
    fn journal(calls: &[Call]) -> Vec<u8> {
        journal_of_heights(
            &calls
                .iter()
                .map(|&(op, at, lon, lat)| (op, at, lon, lat, f64::NAN))
                .collect::<Vec<_>>(),
        )
    }

    /// The bytes of a journal of calls with a height each.
    fn journal_of_heights(calls: &[(u32, usize, f64, f64, f64)]) -> Vec<u8> {
        calls
            .iter()
            .flat_map(|&(op, at, lon, lat, ele)| [op as f64, at as f64, lon, lat, ele])
            .flat_map(f64::to_le_bytes)
            .collect()
    }

    /// Text records include the UTF-8 byte count, even when a field is empty or crosses a header boundary.
    fn text_record(op: u32, index: usize, fields: &[&str]) -> Vec<u8> {
        let mut bytes = journal_of_heights(&[(op, index, 9.1, 60.0, 12.5)]);
        for field in fields {
            bytes.extend_from_slice(&(field.len() as u32).to_le_bytes());
            bytes.extend_from_slice(field.as_bytes());
        }
        bytes.resize(bytes.len().next_multiple_of(JOURNAL_CALL_BYTES), 0);
        bytes
    }

    #[test]
    fn new_and_imported_trips_replay_text_and_geometry_in_order_and_export_places() {
        let description = "A creek & a view of the ridge.\nDo not cross <here>.";
        let details = text_record(EDIT_DETAILS, 0, &["Stølen 🏔", description]);
        let add = text_record(EDIT_WAYPOINT, 0, &["Hytte", "", "Hut"]);
        let update = text_record(EDIT_WAYPOINT, 0, &["Utsikt", "Look & see", "Peak"]);
        let delete = text_record(EDIT_DELETE_WAYPOINT, 0, &[]);
        for (file, at) in [
            (blank_gpx().into_bytes(), 0),
            (gpx(r#"<trk><trkseg><trkpt lat="60" lon="9"/></trkseg></trk>"#), 1),
        ] {
            let mut live = open(&file);
            live.edit_text(&details);
            live.edit_text(&add);
            live.edit(EDIT_APPEND, at, 9.1, 60.0);
            live.edit_text(&update);
            live.edit_text(&delete);
            assert_eq!(read(&live)["waypoints"], serde_json::json!([]));
            live.edit(EDIT_UNDO, 0, 0.0, 0.0);
            let result = read(&live);
            assert_eq!(result["name"], "Stølen 🏔");
            assert_eq!(result["description"], description);
            assert_eq!(result["edit"]["undo"], 4);
            assert_eq!(result["edit"]["redo"], 1);
            assert_eq!(result["waypoints"][0]["ele"], 12.5);
            assert_eq!(result["waypoints"][0]["sym"], "Peak");
            let mut restored = open(&file);
            restored.replay(
                &[
                    details.as_slice(),
                    &add,
                    &journal(&[(EDIT_APPEND, at, 9.1, 60.0)]),
                    &update,
                    &delete,
                    &journal(&[(EDIT_UNDO, 0, 0.0, 0.0)]),
                ]
                .concat(),
            );
            assert_eq!(everything(&restored), everything(&live));
            restored.export();
            let trip = parse_gpx(restored.output()).unwrap();
            assert_eq!(trip.description.as_deref(), Some(description));
            assert_eq!(trip.waypoints[0].desc.as_deref(), Some("Look & see"));
            restored.edit(EDIT_REDO, 0, 0.0, 0.0);
            assert_eq!(read(&restored)["waypoints"], serde_json::json!([]));
        }
    }

    #[test]
    fn refused_text_packets_cannot_partly_apply_or_replace_the_next_record() {
        let valid = text_record(EDIT_DETAILS, 0, &["A", "B"]);
        let mut bad_utf8 = valid.clone();
        bad_utf8[JOURNAL_CALL_BYTES + 4] = 255;
        let mut oversized = valid.clone();
        oversized[JOURNAL_CALL_BYTES..JOURNAL_CALL_BYTES + 4].copy_from_slice(&u32::MAX.to_le_bytes());
        let mut bad_padding = valid.clone();
        *bad_padding.last_mut().unwrap() = 1;
        let mut live = open(blank_gpx().as_bytes());
        for packet in [
            vec![],
            valid[..JOURNAL_CALL_BYTES].to_vec(),
            valid[..valid.len() - 1].to_vec(),
            bad_utf8,
            oversized,
            bad_padding,
            [valid.clone(), valid.clone()].concat(),
            text_record(EDIT_DELETE_WAYPOINT, 0, &[]),
            journal(&[(EDIT_APPEND, 0, 9.1, 60.0)]),
        ] {
            live.edit_text(&packet);
            assert_eq!(read(&live)["ok"], false);
            let editor = live.editor.as_ref().unwrap();
            assert_eq!(editor.steps(), (0, 0));
            assert_eq!(editor.trip(), &Trip::default());
        }
        live.edit_text(&valid);
        assert_eq!(read(&live)["name"], "A");
        live.replay(&valid[..JOURNAL_CALL_BYTES]);
        assert_eq!(read(&live)["code"], "journal_refused");
        assert_eq!(live.export(), 0);
    }

    /// Makes `calls` on `session` as a page does and returns the ones that were not refused (the page journals only those).
    fn make(session: &mut Session, calls: &[Call]) -> Vec<Call> {
        let mut kept = Vec::new();
        for &(op, at, lon, lat) in calls {
            session.edit(op, at, lon, lat);
            if read(session)["ok"] == true {
                kept.push((op, at, lon, lat));
            }
        }
        kept
    }

    /// Everything the page is told, with the columns' values in place of where they sit in memory.
    fn everything(session: &Session) -> Value {
        let mut value = read(session);
        let names: Vec<String> = value["columns"].as_object().unwrap().keys().cloned().collect();
        for name in names {
            value["columns"][&name] = serde_json::json!(
                column(session, &value, &name)
                    .iter()
                    // NaN is not JSON; it is the same NaN on both sides.
                    .map(|number| if number.is_nan() { -1.0e300 } else { *number })
                    .collect::<Vec<f64>>()
            );
        }
        value
    }

    /// A walk with a spike, two segments, heights and sensors in the fixes: every kind of call has something to do.
    fn busy_walk() -> Vec<u8> {
        let point = |i: usize, lon: f64| {
            format!(
                r#"<trkpt lat="{}" lon="{lon}"><ele>{}</ele><time>2026-07-04T06:30:{:02}Z</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>{}</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions></trkpt>"#,
                61.5 + i as f64 * 0.00009,
                1000 + i,
                i * 2,
                110 + i
            )
        };
        let first: String = (0..20).map(|i| point(i, if i == 10 { 8.82 } else { 8.8 })).collect();
        let second: String = (20..28).map(|i| point(i, 8.8)).collect();
        gpx(&format!("<trk><trkseg>{first}</trkseg><trkseg>{second}</trkseg></trk>"))
    }

    #[test]
    fn deleting_a_segment_replays_and_undo_restores_the_same_fixes_and_break() {
        let mut live = two_segments();
        let original = column(&live, &read(&live), "lat");
        live.edit(EDIT_DELETE_SEGMENT, 0, 0.0, 0.0);
        assert_eq!(column(&live, &read(&live), "lat"), original[3..]);
        assert_eq!(read(&live)["edit"]["undo"], 1);
        let mut restored = two_segments();
        restored.replay(&journal(&[(EDIT_DELETE_SEGMENT, 0, 0.0, 0.0)]));
        assert_eq!(column(&restored, &read(&restored), "lat"), original[3..]);
        restored.edit(EDIT_DELETE_SEGMENT, 0, 0.0, 0.0);
        assert_eq!(read(&restored)["code"], "last_point");
        restored.edit(EDIT_DELETE_SEGMENT, 1, 0.0, 0.0);
        assert_eq!(read(&restored)["code"], "no_such_point");
        restored.edit(EDIT_UNDO, 0, 0.0, 0.0);
        assert_eq!(read(&restored)["starts"], serde_json::json!([0, 3]));
        assert_eq!(column(&restored, &read(&restored), "lat"), original);
    }

    #[test]
    fn connecting_two_ends_replays_and_refuses_a_fractional_index() {
        let mut live = two_segments();
        live.edit(EDIT_CONNECT, 3, 2.0, 0.0);
        assert_eq!(read(&live)["starts"], serde_json::json!([0]));
        let mut restored = two_segments();
        restored.replay(&journal(&[(EDIT_CONNECT, 3, 2.0, 0.0)]));
        assert_eq!(everything(&live), everything(&restored));
        restored.edit(EDIT_CONNECT, 3, 2.5, 0.0);
        assert_eq!(read(&restored)["code"], "unknown_edit");
    }

    #[test]
    fn a_freehand_bridge_replays_and_undoes_as_one_gesture() {
        let mut live = two_segments();
        let original = column(&live, &read(&live), "lat");
        let add = (EDIT_APPEND, 3, 8.81, 61.502);
        let join = (EDIT_CONNECT, 3, 4.0, 0.0);
        live.gesture(&journal(&[add, join]));
        assert_eq!(read(&live)["starts"], serde_json::json!([0]));
        let mut expected = original.clone();
        expected.insert(3, 61.502);
        assert_eq!(column(&live, &read(&live), "lat"), expected);
        let mut restored = two_segments();
        restored.replay(&journal(&[(EDIT_GESTURE, 2, 0.0, 0.0), add, join]));
        assert_eq!(everything(&live), everything(&restored));
        restored.edit(EDIT_UNDO, 0, 0.0, 0.0);
        assert_eq!(column(&restored, &read(&restored), "lat"), original);
        assert_eq!(read(&restored)["starts"], serde_json::json!([0, 3]));
        restored.gesture(&journal(&[add, (EDIT_CONNECT, 3, 4.5, 0.0)]));
        assert_eq!(read(&restored)["code"], "unknown_edit");
        restored.gesture(&journal(&[add, (EDIT_CONNECT, 3, 5.0, 0.0)]));
        assert_eq!(read(&restored)["code"], "no_break_after");
        restored.edit(EDIT_REDO, 0, 0.0, 0.0);
        assert_eq!(everything(&live), everything(&restored));
    }

    #[test]
    fn extending_a_segment_backwards_replays_and_undo_preserves_the_original_break() {
        let mut live = two_segments();
        let original = column(&live, &read(&live), "lat");
        let calls = [
            (EDIT_NEW_SEGMENT, 3, 8.8, 61.49),
            (EDIT_APPEND, 4, 8.8, 61.50),
            (EDIT_MERGE, 4, 0.0, 0.0),
        ];
        live.gesture(&journal(&calls));
        assert_eq!(read(&live)["starts"], serde_json::json!([0, 3]));
        let mut expected = original.clone();
        expected.splice(3..3, [61.49, 61.50]);
        assert_eq!(column(&live, &read(&live), "lat"), expected);
        let mut restored = two_segments();
        restored.replay(&journal(&[(EDIT_GESTURE, 3, 0.0, 0.0), calls[0], calls[1], calls[2]]));
        assert_eq!(everything(&live), everything(&restored));
        restored.edit(EDIT_UNDO, 0, 0.0, 0.0);
        assert_eq!(column(&restored, &read(&restored), "lat"), original);
        assert_eq!(read(&restored)["starts"], serde_json::json!([0, 3]));
        restored.gesture(&journal(&[calls[0], (EDIT_MERGE, 0, 0.0, 0.0)]));
        assert_eq!(read(&restored)["code"], "no_break_after");
        restored.edit(EDIT_REDO, 0, 0.0, 0.0);
        assert_eq!(everything(&live), everything(&restored));
    }

    #[test]
    fn deleting_runs_in_one_gesture_preserves_breaks_and_replays_atomically() {
        let mut live = two_segments();
        let original = column(&live, &read(&live), "lat");
        let calls = [(EDIT_DELETE_RANGE, 3, 1.0, 0.0), (EDIT_DELETE_RANGE, 1, 2.0, 0.0)];
        live.gesture(&journal(&calls));
        assert_eq!(read(&live)["starts"], serde_json::json!([0, 1]));
        assert_eq!(column(&live, &read(&live), "lat"), [original[0], original[4]]);
        let mut restored = two_segments();
        restored.replay(&journal(&[(EDIT_GESTURE, 2, 0.0, 0.0), calls[0], calls[1]]));
        assert_eq!(everything(&live), everything(&restored));
        restored.edit(EDIT_UNDO, 0, 0.0, 0.0);
        assert_eq!(column(&restored, &read(&restored), "lat"), original);
        restored.gesture(&journal(&[
            (EDIT_DELETE_RANGE, 3, 2.0, 0.0),
            (EDIT_DELETE_RANGE, 0, 3.0, 0.0),
        ]));
        assert_eq!(read(&restored)["code"], "last_point");
        restored.gesture(&journal(&[(EDIT_DELETE_RANGE, 2, 2.0, 0.0)]));
        assert_eq!(read(&restored)["code"], "range_across_break");
        restored.gesture(&journal(&[(EDIT_DELETE_RANGE, 0, 1.5, 0.0)]));
        assert_eq!(read(&restored)["code"], "unknown_edit");
        restored.edit(EDIT_REDO, 0, 0.0, 0.0);
        assert_eq!(column(&restored, &read(&restored), "lat"), [original[0], original[4]]);
    }

    #[test]
    fn moving_a_group_is_atomic_and_reopens_with_one_undo() {
        let bytes = busy_walk();
        let mut live = open(&bytes);
        let calls = [(EDIT_MOVE, 1, 8.9, 61.51), (EDIT_MOVE, 21, 8.91, 61.52)];
        live.gesture(&journal(&[calls[0], (EDIT_UNDO, 0, 0.0, 0.0)]));
        assert_eq!(read(&live)["ok"], false);
        live.gesture(&journal(&calls));
        assert_eq!(read(&live)["edit"]["undo"], 1);
        let mut restored = open(&bytes);
        restored.replay(&journal(&[(EDIT_GESTURE, 2, 0.0, 0.0), calls[0], calls[1]]));
        assert_eq!(everything(&live), everything(&restored));
        restored.edit(EDIT_UNDO, 0, 0.0, 0.0);
        let mut original = everything(&open(&bytes));
        original["edit"]["redo"] = serde_json::json!(1);
        assert_eq!(everything(&restored), original);
    }

    #[test]
    fn a_journal_replayed_on_the_file_gives_the_trip_the_calls_made_with_all_of_its_history() {
        let bytes = busy_walk();
        let mut live = open(&bytes);
        // A spike turned down, a drag, three arrow keys on one point, an insert, an undo and a redo, a refused call
        // that must not be journalled, a delete, a trim of the end, and the spike accepted.
        let calls = make(
            &mut live,
            &[
                (EDIT_REJECT, 10, 0.0, 0.0),
                (EDIT_MOVE, 3, 8.80002, 61.50031),
                (EDIT_NUDGE, 5, 8.80001, 61.50045),
                (EDIT_NUDGE, 5, 8.80002, 61.50045),
                (EDIT_NUDGE, 5, 8.80003, 61.50045),
                (EDIT_INSERT, 6, 8.80005, 61.50054),
                (EDIT_UNDO, 0, 0.0, 0.0),
                (EDIT_REDO, 0, 0.0, 0.0),
                (EDIT_MOVE, 99, 8.8, 61.5),
                (EDIT_DELETE, 12, 0.0, 0.0),
                (EDIT_TRIM_END, 26, 0.0, 0.0),
                (EDIT_NUDGE, 5, 8.80004, 61.50045),
                (EDIT_UNDO, 0, 0.0, 0.0),
            ],
        );
        assert_eq!(calls.len(), 12, "the refused move is not in the journal");

        let mut again = open(&bytes);
        again.replay(&journal(&calls));

        assert_eq!(everything(&again), everything(&live));
        let live_edit = read(&live);
        assert!(
            live_edit["edit"]["redo"].as_u64().unwrap() >= 1,
            "there is something to redo"
        );
        assert!(live_edit["edit"]["undo"].as_u64().unwrap() >= 4);

        // The history came back too: the same steps undo, one at a time, to the same trips...
        while read(&live)["edit"]["undo"].as_u64().unwrap() > 0 {
            live.edit(EDIT_UNDO, 0, 0.0, 0.0);
            again.edit(EDIT_UNDO, 0, 0.0, 0.0);
            assert_eq!(everything(&again), everything(&live));
        }
        // ...all the way to the file as it was opened, and forward again.
        let mut untouched = everything(&open(&bytes));
        untouched["edit"]["redo"] = read(&again)["edit"]["redo"].clone();
        // Turning a suggestion down is not a step, so no undo brings the spike back: it is still turned down.
        untouched["edit"]["suggestions"] = serde_json::json!([]);
        assert_eq!(everything(&again), untouched);
        while read(&live)["edit"]["redo"].as_u64().unwrap() > 0 {
            live.edit(EDIT_REDO, 0, 0.0, 0.0);
            again.edit(EDIT_REDO, 0, 0.0, 0.0);
            assert_eq!(everything(&again), everything(&live));
        }
    }

    #[test]
    fn a_turned_down_suggestion_stays_turned_down_after_a_replay_and_a_run_of_nudges_stays_one_step() {
        let bytes = busy_walk();
        let mut again = open(&bytes);
        again.replay(&journal(&[
            (EDIT_REJECT, 10, 0.0, 0.0),
            (EDIT_NUDGE, 5, 8.80001, 61.50045),
            (EDIT_NUDGE, 5, 8.80002, 61.50045),
            (EDIT_UNDO, 0, 0.0, 0.0),
            (EDIT_REDO, 0, 0.0, 0.0),
            // After an undo and a redo a nudge starts a new step, as it did when the visitor made it.
            (EDIT_NUDGE, 5, 8.80003, 61.50045),
        ]));
        let value = read(&again);
        assert_eq!(value["edit"]["suggestions"], serde_json::json!([]));
        assert_eq!(value["edit"]["undo"], 2);
    }

    #[test]
    fn an_empty_journal_is_the_file_as_opened() {
        let bytes = busy_walk();
        let mut again = open(&bytes);
        again.replay(&[]);
        assert_eq!(everything(&again), everything(&open(&bytes)));
    }

    #[test]
    fn a_journal_that_does_not_fit_is_refused_and_closes_the_session_to_edits() {
        let bytes = busy_walk();
        for (journal, code) in [
            (vec![0_u8; 31], "bad_journal"),
            // The length of the old four-number calls is not a whole number of calls now.
            (vec![0_u8; 32], "bad_journal"),
            (journal(&[(EDIT_MOVE, 3, 8.8, 61.5)])[..39].to_vec(), "bad_journal"),
            (journal(&[(0, 0, 0.0, 0.0)]), "journal_refused"),
            (journal(&[(EDIT_GESTURE, 2, 0.0, 0.0)]), "bad_journal"),
            (journal(&[(EDIT_GESTURE, 0, 0.0, 0.0)]), "journal_refused"),
            (journal(&[(99, 0, 0.0, 0.0)]), "newer_journal"),
            (
                journal(&[(EDIT_GESTURE, 1, 0.0, 0.0), (99, 0, 0.0, 0.0)]),
                "newer_journal",
            ),
            (journal(&[(EDIT_CONNECT, 3, 2.5, 0.0)]), "journal_refused"),
            (journal(&[(EDIT_DELETE, 999, 0.0, 0.0)]), "journal_refused"),
            (journal(&[(EDIT_UNDO, 0, 0.0, 0.0)]), "journal_refused"),
            (
                journal(&[(EDIT_MOVE, 3, 8.8, 61.5), (EDIT_ACCEPT, 4, 0.0, 0.0)]),
                "journal_refused",
            ),
            // A number that is not a whole count, or not a number at all.
            (
                [1.5_f64, 2.0, 8.8, 61.5, f64::NAN]
                    .iter()
                    .flat_map(|n| n.to_le_bytes())
                    .collect(),
                "bad_journal",
            ),
            (
                [f64::NAN, 2.0, 8.8, 61.5, f64::NAN]
                    .iter()
                    .flat_map(|n| n.to_le_bytes())
                    .collect(),
                "bad_journal",
            ),
            (
                [1.0_f64, -3.0, 8.8, 61.5, f64::NAN]
                    .iter()
                    .flat_map(|n| n.to_le_bytes())
                    .collect(),
                "bad_journal",
            ),
        ] {
            let mut session = open(&bytes);
            session.replay(&journal);
            assert_eq!(
                session.json(),
                format!(r#"{{"ok":false,"code":"{code}"}}"#),
                "{journal:?}"
            );
            // Half replayed is not a trip anyone should go on editing.
            session.edit(EDIT_MOVE, 3, 8.8, 61.5);
            assert_eq!(session.json(), r#"{"ok":false,"code":"no_file"}"#);
            assert_eq!(session.export(), 0);
        }
        let mut refused = open(b"<gpx");
        refused.replay(&journal(&[(EDIT_MOVE, 3, 8.8, 61.5)]));
        assert_eq!(refused.json(), r#"{"ok":false,"code":"no_file"}"#);
    }

    /// The pin on what a journal means. Anything that changes what these calls do to this file (a code of an edit,
    /// the way the editor measures or merges) must change `SCHEMA` in `resources/js/gpx/storage.ts` as well, which
    /// makes every copy kept on a visitor's device a "version it does not know" and discards it with a message
    /// instead of restoring something else.
    #[test]
    fn the_meaning_of_a_journal_is_pinned_so_a_change_of_it_is_noticed() {
        let mut session = open(&busy_walk());
        session.replay(&journal(&[
            (EDIT_MOVE, 3, 8.80002, 61.50031),
            (EDIT_INSERT, 6, 8.80005, 61.50054),
            (EDIT_DELETE, 12, 0.0, 0.0),
            (EDIT_NUDGE, 5, 8.80001, 61.50045),
            (EDIT_NUDGE, 5, 8.80002, 61.50045),
            (EDIT_UNDO, 0, 0.0, 0.0),
            (EDIT_ACCEPT_ALL, 0, 0.0, 0.0),
        ]));
        let value = read(&session);
        assert_eq!(value["pointCount"], 27);
        assert_eq!(
            (value["edit"]["undo"].as_u64(), value["edit"]["redo"].as_u64()),
            (Some(4), Some(0))
        );
        assert_eq!(
            column(&session, &value, "marks")[..8],
            [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 6.0]
        );
        assert_eq!(value["totals"]["distanceM"].as_f64().unwrap().round(), 263.0);

        // The calls that draw, split and merge, and a move that carries a height, are part of the meaning too: a point
        // drawn on the end (with the height the page looked up), moved with another (taken where no neighbour gives
        // one), a split, a segment of its own, and the merge that takes the split away again.
        let nan = f64::NAN;
        session.replay(&journal_of_heights(&[
            (EDIT_APPEND, 27, 8.8002, 61.5031, 1500.0),
            (EDIT_MOVE, 27, 8.8003, 61.5033, 1600.0),
            (EDIT_SPLIT, 26, 0.0, 0.0, nan),
            (EDIT_NEW_SEGMENT, 28, 8.81, 61.51, nan),
            (EDIT_MERGE, 26, 0.0, 0.0, nan),
        ]));
        let value = read(&session);
        assert_eq!(value["pointCount"], 29);
        assert_eq!(
            value["starts"].as_array().unwrap().len(),
            3,
            "two breaks: the old one and the new segment's"
        );
        assert_eq!(
            (value["edit"]["undo"].as_u64(), value["edit"]["redo"].as_u64()),
            (Some(9), Some(0)),
            "the four steps above and one for each of these"
        );
        // The appended point: marked moved, inserted and computed (7), its height the one the move carried; the new
        // segment's point is inserted and has no height (NaN is none).
        assert_eq!(column(&session, &value, "marks")[27..], [7.0, 2.0]);
        assert_eq!(column(&session, &value, "ele")[27], 1600.0);
        assert!(column(&session, &value, "ele")[28].is_nan());
    }

    #[test]
    fn an_export_is_the_working_copy_as_gpx_that_opens_again_as_the_same_trip() {
        let bytes = busy_walk();
        let mut session = open(&bytes);
        assert_eq!(session.output(), b"", "nothing is written until it is asked for");
        make(
            &mut session,
            &[
                (EDIT_MOVE, 3, 8.80002, 61.50031),
                (EDIT_INSERT, 6, 8.80005, 61.50054),
                (EDIT_DELETE, 12, 0.0, 0.0),
            ],
        );
        let edited = read(&session);

        let length = session.export();
        assert_eq!(length, session.output().len());
        assert!(length > 1000);
        let exported = std::str::from_utf8(session.output()).expect("UTF-8");
        assert!(exported.contains("turlink:marks moved=\"1\""));
        assert!(exported.contains("turlink:marks inserted=\"1\" eleComputed=\"1\""));
        assert_eq!(exported.matches("<trkseg>").count(), 2);

        // Opened again it is the trip that was exported: the same points, marks, totals and sensors.
        let reopened = open(session.output());
        let again = everything(&reopened);
        let was = everything(&session);
        for key in ["pointCount", "starts", "totals", "columns", "waypoints"] {
            assert_eq!(again[key], was[key], "{key}");
        }
        assert_eq!(again["totals"], edited["totals"]);
        assert_eq!(again["edit"]["undo"], 0, "a file has no history");

        // The next edit says the file written is not the trip any more.
        session.edit(EDIT_UNDO, 0, 0.0, 0.0);
        assert_eq!(session.output(), b"");
    }

    // -----------------------------------------------------------------------------------------
    // A drawn route: no file, heights as data, split and merge

    /// What the page does for a click on the map: draw a point at the end of the line with the height it looked up.
    fn drawn_calls() -> Vec<(u32, usize, f64, f64, f64)> {
        vec![
            (EDIT_APPEND, 0, 8.8, 61.5, 1000.5),
            (EDIT_APPEND, 1, 8.8, 61.5009, 1010.25),
            // The terrain had nothing here: no height (NaN), which is not 0.
            (EDIT_APPEND, 2, 8.8, 61.5018, f64::NAN),
            (EDIT_APPEND, 3, 8.8, 61.5027, 1030.0),
            (EDIT_SPLIT, 1, 0.0, 0.0, f64::NAN),
            (EDIT_NEW_SEGMENT, 4, 8.81, 61.5, 900.0),
            (EDIT_MERGE, 1, 0.0, 0.0, f64::NAN),
            (EDIT_MOVE, 3, 8.8002, 61.5027, 1031.5),
        ]
    }

    fn blank() -> Session {
        open(blank_gpx().as_bytes())
    }

    #[test]
    fn an_inserted_point_takes_the_height_its_call_carries_in_a_drawing_and_an_older_call_replays_as_it_did() {
        // Two points 100 m apart in height, and a point put halfway.
        let drawn = |ele| {
            let mut session = blank();
            session.replay(&journal_of_heights(&[
                (EDIT_APPEND, 0, 8.8, 61.5, 1000.0),
                (EDIT_APPEND, 1, 8.8, 61.502, 1100.0),
                (EDIT_INSERT, 0, 8.8, 61.501, ele),
            ]));
            session
        };
        let heights = |session: &Session| column(session, &read(session), "ele");

        // A journal from before the call carried a height has NaN there: the neighbours', as it was.
        let older = drawn(f64::NAN);
        assert!((heights(&older)[1] - 1050.0).abs() < 0.01, "{:?}", heights(&older));
        let looked_up = drawn(1234.5);
        assert_eq!(heights(&looked_up)[1], 1234.5);
        // Marked as before: added, with a computed height.
        for session in [&older, &looked_up] {
            assert_eq!(column(session, &read(session), "marks")[1], 6.0);
        }

        // A file's inserted point is worked out from its neighbours, whatever a call carries.
        let inserted = |ele| {
            let mut session = open(&busy_walk());
            session.replay(&journal_of_heights(&[(EDIT_INSERT, 6, 8.80005, 61.50054, ele)]));
            heights(&session)[7]
        };
        assert_eq!(inserted(f64::NAN), inserted(5000.0));
    }

    #[test]
    fn the_blank_document_opens_as_an_empty_drawn_route_and_a_file_with_no_points_still_does_not() {
        let opened = blank();
        let value = read(&opened);

        assert_eq!(value["ok"], true);
        assert_eq!(value["line"], "track");
        assert_eq!(value["pointCount"], 0);
        assert_eq!(value["starts"], serde_json::json!([]));
        assert_eq!(value["edit"]["editable"], true);
        assert_eq!(value["edit"]["drawn"], true);
        // Nothing is measured: totals are absent, not zero, and there is nothing to compare with.
        assert!(value["totals"].is_null() && value["edit"]["original"].is_null());
        assert_eq!(column(&opened, &value, "lon"), Vec::<f64>::new());
        assert_eq!(column(&opened, &value, "ele"), Vec::<f64>::new());

        // A file that is not exactly that document is a file, and one with no point is refused.
        let almost = format!("{} ", blank_gpx());
        let refused = open(almost.as_bytes());
        assert_eq!(refused.json(), r#"{"ok":false,"code":"no_track"}"#);
        assert_eq!(
            read(&open(&gpx(
                "<trk><trkseg><trkpt lat=\"61.5\" lon=\"8.8\"/></trkseg></trk>"
            )))["edit"]["drawn"],
            false
        );
    }

    #[test]
    fn a_drawn_route_has_distance_ascent_and_the_marked_heights_and_no_time_speed_or_pause() {
        let mut session = blank();
        let calls = drawn_calls();
        for &(op, at, lon, lat, ele) in &calls[..4] {
            session.edit_with_height(op, at, lon, lat, ele);
            assert_eq!(read(&session)["ok"], true);
        }
        let value = read(&session);

        assert_eq!(value["pointCount"], 4);
        assert_eq!(value["edit"]["undo"], 4);
        // Height 1000.5, 1010.25, unknown, 1030: the unknown one is NaN in the column, never 0.
        let ele = column(&session, &value, "ele");
        assert_eq!((ele[0], ele[1], ele[3]), (1000.5, 1010.25, 1030.0));
        assert!(ele[2].is_nan());
        // The three that have a height are marked as computed (4); the other has no mark.
        assert_eq!(column(&session, &value, "marks"), [4.0, 4.0, 0.0, 4.0]);
        let totals = &value["totals"];
        assert!((totals["distanceM"].as_f64().unwrap() - 300.0).abs() < 1.5, "{totals}");
        assert!(totals["ascentM"].is_number() && totals["highestM"] == 1030.0);
        // No time at all: the keys are not there, and no speed column is sent.
        for key in [
            "durationS",
            "elapsedS",
            "movingTimeS",
            "pauseTimeS",
            "averageMovingSpeedMs",
        ] {
            assert!(totals.get(key).is_none(), "{key}");
        }
        assert!(value["columns"].get("speed").is_none());
        for name in ["hr", "cad", "atemp", "wtemp"] {
            assert!(value["columns"].get(name).is_none(), "{name}");
        }
    }

    #[test]
    fn a_journal_of_a_drawn_route_replays_to_the_same_trip_with_the_same_heights_and_history() {
        let mut live = blank();
        let calls = drawn_calls();
        for &(op, at, lon, lat, ele) in &calls {
            live.edit_with_height(op, at, lon, lat, ele);
            assert_eq!(read(&live)["ok"], true, "{op}");
        }

        // The page opens the same blank document and does the calls again: nothing is looked up, the heights are in the journal.
        let mut again = blank();
        again.replay(&journal_of_heights(&calls));

        assert_eq!(everything(&again), everything(&live));
        let value = read(&again);
        assert_eq!(value["edit"]["undo"], 8);
        // Break at 1 undone by the merge... and the last move took the point's height from the journal.
        assert_eq!(value["starts"], serde_json::json!([0, 4]));
        assert_eq!(column(&again, &value, "ele")[3], 1031.5);

        // Undo walks back, one point at a time, to the blank document.
        while read(&live)["edit"]["undo"].as_u64().unwrap() > 0 {
            live.edit(EDIT_UNDO, 0, 0.0, 0.0);
            again.edit(EDIT_UNDO, 0, 0.0, 0.0);
            assert_eq!(everything(&again), everything(&live));
        }
        assert_eq!(read(&again)["pointCount"], 0);
        let mut untouched = everything(&blank());
        untouched["edit"]["redo"] = read(&again)["edit"]["redo"].clone();
        assert_eq!(everything(&again), untouched);
    }

    #[test]
    fn a_split_and_a_merge_are_refused_with_their_own_codes_and_leave_the_trip_as_it_was() {
        let mut session = open(&busy_walk());
        // The last point of a segment has no leg after it; the middle of one has no break after it.
        for (op, at, code) in [
            (EDIT_SPLIT, 19, "no_leg_after"),
            (EDIT_SPLIT, 99, "no_such_point"),
            (EDIT_MERGE, 3, "no_break_after"),
            (EDIT_MERGE, 27, "no_break_after"),
            (EDIT_APPEND, 5, "not_at_segment_end"),
            (EDIT_NEW_SEGMENT, 5, "not_at_segment_end"),
        ] {
            session.edit(op, at, 8.8, 61.5);
            assert_eq!(
                session.json(),
                format!(r#"{{"ok":false,"code":"{code}"}}"#),
                "{op} {at}"
            );
        }
        // Only a file with a track can be drawn on.
        let route = "<rte><rtept lat=\"61.5\" lon=\"8.8\"/><rtept lat=\"61.51\" lon=\"8.8\"/></rte>";
        let mut routes = open(&gpx(route));
        routes.edit(EDIT_APPEND, 0, 8.8, 61.5);
        assert_eq!(routes.json(), r#"{"ok":false,"code":"no_such_point"}"#);
        // A split and a merge make the answer's starts say where the break is, and back.
        session.edit(EDIT_SPLIT, 4, 0.0, 0.0);
        assert_eq!(read(&session)["starts"], serde_json::json!([0, 5, 20]));
        session.edit(EDIT_MERGE, 19, 0.0, 0.0);
        assert_eq!(read(&session)["starts"], serde_json::json!([0, 5]));
    }

    #[test]
    fn a_drawn_route_is_exported_as_a_track_without_times_and_opens_again_as_the_same_trip() {
        let mut session = blank();
        for &(op, at, lon, lat, ele) in &drawn_calls()[..4] {
            session.edit_with_height(op, at, lon, lat, ele);
        }
        assert!(session.export() > 0);
        let exported = std::str::from_utf8(session.output()).expect("UTF-8");
        assert!(!exported.contains("<time>"));
        assert!(exported.contains(r#"<ele>1000.5</ele><extensions><turlink:marks eleComputed="1"/></extensions>"#));

        let reopened = open(session.output());
        let (again, was) = (everything(&reopened), everything(&session));
        for key in ["pointCount", "starts", "totals", "columns"] {
            assert_eq!(again[key], was[key], "{key}");
        }
        // It is a file now, so it is not the drawing that has no original file.
        assert_eq!(again["edit"]["drawn"], false);
    }

    #[test]
    fn a_blank_drawing_exports_the_blank_document() {
        let mut session = blank();
        assert!(session.export() > 0);
        assert_eq!(session.output(), blank_gpx().as_bytes());
    }

    #[test]
    fn a_file_that_was_refused_exports_nothing() {
        let mut refused = open(b"<gpx");
        assert_eq!(refused.export(), 0);
        assert_eq!(refused.output(), b"");
    }
}
