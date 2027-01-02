//! turlink-core as a WebAssembly module: GPX bytes in, one JSON answer and typed columns out, and edits
//! to the trip that was read.
//!
//! `/rediger-kart` and the editor of a saved trip load this as `turlink_core.wasm` inside the parsing worker, only when
//! a file or a trip is opened (`resources/js/gpx/core.ts`). The map, and whatever else needs a number of a walk, loads
//! it in the page itself when it is needed (`resources/js/record/core.ts` and `trim.ts` beside it).
//!
//! There is no `wasm-bindgen` and no generated glue: the whole interface is the plain functions below. Building it
//! therefore needs nothing but the Rust target (`rustup target add wasm32-unknown-unknown`), and the JavaScript that
//! drives it is the three files named above. The module imports nothing from its host.
//!
//! The calls that handle one file are listed further down. Beside them there are these, for the page itself:
//!
//! * `tl_distance`, `tl_ascent` and `tl_smooth_heights` for the numbers of a walk;
//! * `tl_recorded_gpx` and `tl_recorded_output` for the GPX file of a recorded walk;
//! * `tl_follow_start`, `tl_follow_closed`, `tl_follow_fix`, `tl_follow_goal`, `tl_follow_walked` and
//!   `tl_distance_to_line` for following a route, and `tl_follow_place` for placing photos;
//! * `tl_trim_start` and `tl_trim_measure` for trimming a track.
//!
//! The module is built by `npm run build:wasm` (`bin/build-wasm.sh`) into `resources/wasm/`, and
//! `npm run build` and `npm run dev` run that first. `npm run dev` builds it **once**, at start: a change
//! to a Rust crate shows in the browser only after `npm run build:wasm` is run again (and the page reloaded).
//!
//! One file is handled on a fresh instance (a worker instantiates the compiled module again for each
//! file, which also frees the memory of the last one), in these calls:
//!
//! 1. `tl_alloc(len)` reserves `len` bytes; JavaScript writes the file into them;
//! 2. `tl_open(ptr, len)` takes ownership of those bytes, reads and measures the file and returns
//!    the length of the answer. For a walk supplied as fixes, `tl_open_recorded(ptr, len, name_len)` reads them directly;
//! 3. `tl_answer()` is where the answer's JSON starts; the columns it names (see [`answer`]) are
//!    read from linear memory in the same way;
//! 4. `tl_edit(op, at, lon, lat, ele)` does one edit to the open trip, or takes one back, and returns the
//!    length of the new answer, which is read as in 3. The instance keeps the working copy and its
//!    history for as long as the file is open, so the instance stays until the next file replaces it.
//!    Everything a point edit needs is five numbers (the codes are the `EDIT_*` constants), so nothing is
//!    written into memory first; the fifth is a height the page looked up for a drawn point (NaN: none),
//!    given as data so that the module never looks anything up and a replay is the same trip. Accepting or
//!    turning down a suggested fix for a GPS spike is such an
//!    edit too (`at` is the point the suggestion starts at), and every answer lists the suggestions
//!    that are open. `tl_edit_text` takes the title and description or one waypoint as a journal packet, and
//!    `tl_gesture` does several point edits as one undo step;
//! 5. `tl_replay(ptr, len)` does a whole journal of edits at once and answers once: the page keeps the
//!    calls it made to `tl_edit` on the visitor's device, and after a reload opens the file again and replays
//!    them, so an unfinished edit comes back with its undo history (a journal, not a copy of the working
//!    copy, because it is a few dozen bytes per edit and the file's own bytes are saved once);
//! 6. `tl_export()` writes the working copy as GPX and returns its length, and `tl_output()` is where those
//!    bytes are (0 when none are held), to be read as in 3 (the page makes the download out of them, in the
//!    browser). `tl_release_output()` lets them go once they are copied out, so a big file is not held for as long
//!    as the trip is open;
//! 7. `tl_close()` frees all of it. (Dropping the instance does too; this is for a caller that keeps one.)
//!
//! A panic (a bug, or memory running out) is `panic = "abort"` in the `wasm` profile: the module traps
//! with `unreachable`, JavaScript sees a `WebAssembly.RuntimeError` and tells the visitor the file could
//! not be read (or, during editing, that the edit could not be made). The instance is not used again afterwards.

pub mod answer;

use answer::{Session, open};
use std::cell::RefCell;
use turlink_core::guide::Guide;
use turlink_core::ways::Ways;

thread_local! {
    /// The file being handled, with its answer. A WebAssembly instance has one thread, so this is simply "the" state.
    static CURRENT: RefCell<Option<Session>> = const { RefCell::new(None) };
    /// The GPX file of the last recorded walk written by [`tl_recorded_gpx`], held until the page has copied it out.
    static RECORDED: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    /// The answer of the last [`tl_smooth_heights`], held until the next one.
    static SMOOTHED: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

/// Reserves `len` bytes for the caller to write an input into, such as a file, and returns where they are. The function
/// the caller then hands them to takes them back.
#[unsafe(no_mangle)]
pub extern "C" fn tl_alloc(len: usize) -> *mut u8 {
    // A boxed slice has exactly `len` bytes of capacity, so `take` can put it together again from `len` alone.
    Box::into_raw(vec![0_u8; len].into_boxed_slice()) as *mut u8
}

/// Takes back the bytes the caller got from [`tl_alloc`] and wrote its input into. They are freed when the box is dropped.
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been taken back before.
unsafe fn take(ptr: *mut u8, len: usize) -> Box<[u8]> {
    // SAFETY: `tl_alloc` made these bytes as a boxed slice of `len` bytes and gave up its ownership of them. The caller
    // promises that `ptr` and `len` are that slice's and that it comes back once, so nothing else owns or frees it.
    unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) }
}

/// The little-endian `f64` in eight bytes of an input.
fn number(bytes: &[u8]) -> f64 {
    f64::from_le_bytes(bytes.try_into().expect("eight bytes"))
}

/// Reads and measures the file in the `len` bytes at `ptr` and keeps the answer. Returns the answer's
/// length in bytes. Takes ownership of the bytes: they are freed here and must not be used again.
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been passed here before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_open(ptr: *mut u8, len: usize) -> usize {
    // SAFETY: the caller promises what `take` asks for.
    let bytes = unsafe { take(ptr, len) };
    let opened = open(&bytes);
    drop(bytes);
    hold(opened)
}

/// Measures the owner's saved fixes in the format of [`tl_recorded_gpx`] and keeps their answer for [`tl_answer`].
/// There is no file to parse or edit. A preview sends the fixes that remain after the proposed correction.
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been passed here before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_open_recorded(ptr: *mut u8, len: usize, name_len: usize) -> usize {
    // SAFETY: the caller promises what `take` asks for.
    let input = unsafe { take(ptr, len) };
    let trip = recorded_trip(&input, name_len).filter(|trip| !trip.segments.is_empty());
    drop(input);
    hold(answer::open_recorded(trip))
}

fn hold(opened: Session) -> usize {
    let length = opened.json().len();
    CURRENT.with(|current| *current.borrow_mut() = Some(opened));
    length
}

/// Does one edit to the open trip and keeps the new answer. `op` is one of the `EDIT_*` codes in
/// [`answer`]; `at` is the point it is about (the point before the new one for an insert, the place a
/// drawn point takes), and `lon`, `lat` the place for a move, an insert or a drawn point. `ele` is the
/// height in metres the page looked up for that place in the terrain, and NaN for none (every other call
/// passes NaN, and so does a look-up that failed: the journal then holds "unknown", so a replay needs no
/// terrain and gives the same trip). It is the height of a drawn point; for a move it is the new height in a
/// drawn route (NaN makes it unknown), and in an opened file only a fallback for a point whose height the
/// editor worked out, where its neighbours give none (otherwise that height is worked out from them
/// again, and a recorded height is never replaced). Returns the answer's length in bytes: a
/// whole new answer when the edit was made, and a refusal (`{"ok":false,"code":...}`) when it was not, in
/// which case the trip and the columns of the answer before are as they were. Before any file was opened
/// it does nothing and returns 0.
#[unsafe(no_mangle)]
pub extern "C" fn tl_edit(op: u32, at: usize, lon: f64, lat: f64, ele: f64) -> usize {
    CURRENT.with(|current| match current.borrow_mut().as_mut() {
        Some(session) => {
            session.edit_with_height(op, at, lon, lat, ele);
            session.json().len()
        }
        None => 0,
    })
}

/// Commits the geometry calls at `ptr` as one undo step. A refusal leaves the open session usable.
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len` and may only be handed back once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_gesture(ptr: *mut u8, len: usize) -> usize {
    // SAFETY: the caller promises what `take` asks for.
    let bytes = unsafe { take(ptr, len) };
    apply_bytes(&bytes, Session::gesture)
}

/// Apply one details or waypoint edit. The 40-byte header is followed by length-prefixed UTF-8
/// fields and zero padding. The page keeps the same bytes for [`tl_replay`].
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len` and may only be handed back once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_edit_text(ptr: *mut u8, len: usize) -> usize {
    // SAFETY: the caller promises what `take` asks for.
    let bytes = unsafe { take(ptr, len) };
    apply_bytes(&bytes, Session::edit_text)
}

/// Does the calls of a journal on the open trip again, in order, and keeps one new answer for them: this is
/// how the page restores edits it kept across a reload (the file's bytes were opened with [`tl_open`] first).
/// The journal is `len` bytes at `ptr`, 40 for each header (`op, at, lon, lat, ele` as little-endian `f64`s, `ele`
/// NaN for none; see [`answer::Session::replay`]). Returns the answer's length: a whole answer when every call was
/// made. A refusal closes the editor. Keep a `newer_journal` for a later editor. A `bad_journal` or `journal_refused`
/// means damage. Takes ownership of the bytes like [`tl_open`] and returns 0 before any file was opened.
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been passed here before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_replay(ptr: *mut u8, len: usize) -> usize {
    // SAFETY: the caller promises what `take` asks for.
    let journal = unsafe { take(ptr, len) };
    apply_bytes(&journal, Session::replay)
}

fn apply_bytes(bytes: &[u8], apply: fn(&mut Session, &[u8])) -> usize {
    CURRENT.with(|current| match current.borrow_mut().as_mut() {
        Some(session) => {
            apply(session, bytes);
            session.json().len()
        }
        None => 0,
    })
}

/// Writes the open trip as a GPX file and returns its length in bytes, or 0 when no file is open. The bytes are
/// at [`tl_output`] until the next edit or export. The page turns them into the visitor's download in the browser:
/// nothing is sent anywhere.
#[unsafe(no_mangle)]
pub extern "C" fn tl_export() -> usize {
    CURRENT.with(|current| current.borrow_mut().as_mut().map_or(0, |session| session.export()))
}

/// Where the GPX file of the last [`tl_export`] starts, or 0 when none is held: before any export, after the next
/// edit, and after [`tl_release_output`].
#[unsafe(no_mangle)]
pub extern "C" fn tl_output() -> *const u8 {
    CURRENT.with(|current| {
        current
            .borrow()
            .as_ref()
            .map_or(std::ptr::null(), |session| session.output_pointer())
    })
}

/// Lets the bytes of the last [`tl_export`] go, once the page has copied them out. After it [`tl_output`] is 0.
#[unsafe(no_mangle)]
pub extern "C" fn tl_release_output() {
    RECORDED.with(|held| *held.borrow_mut() = Vec::new());
    CURRENT.with(|current| {
        if let Some(session) = current.borrow_mut().as_mut() {
            session.release_output();
        }
    });
}

/// Great-circle metres between two places, in degrees: [`turlink_core::distance_between`], the very measure the saved
/// trip is added up with. The map page counts a walk with it fix by fix and cuts a hidden zone with it, so it asks for
/// no file and no memory: four numbers in, one out.
#[unsafe(no_mangle)]
pub extern "C" fn tl_distance(lat_a: f64, lon_a: f64, lat_b: f64, lon_b: f64) -> f64 {
    turlink_core::distance_between((lat_a, lon_a), (lat_b, lon_b))
}

/// How many bytes a recorded fix is in [`tl_recorded_gpx`]'s input: five little-endian `f64`s, `lat`, `lon`, `ele`
/// (NaN for none), `time_ms` and `new_segment` (0 or 1).
const RECORDED_FIX_BYTES: usize = 40;

/// Writes the fixes a phone recorded as a GPX file (the whole original of a walk, which the device keeps and can export)
/// and returns its length in bytes, or 0 when the input is not whole fixes. The input is `len` bytes at `ptr`: the
/// first `name_len` are the trip's name in UTF-8 (none for 0), then the fixes. The bytes are at [`tl_recorded_output`]
/// until the next call, [`tl_release_output`] or [`tl_close`]. It is `trip_from_fixes` and `write_gpx` of the core, the
/// writer `/rediger-kart` exports with, so a recorded walk and an edited file are written the same way. Takes ownership
/// of the bytes like [`tl_open`].
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been passed here before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_recorded_gpx(ptr: *mut u8, len: usize, name_len: usize) -> usize {
    // SAFETY: the caller promises what `take` asks for.
    let input = unsafe { take(ptr, len) };
    let written = recorded_trip(&input, name_len)
        .map(|trip| turlink_core::write_gpx(&trip).into_bytes())
        .unwrap_or_default();
    let length = written.len();
    RECORDED.with(|held| *held.borrow_mut() = written);
    length
}

/// Shared by the recorder's GPX export and the saved walk's profile and correction preview.
fn recorded_trip(input: &[u8], name_len: usize) -> Option<turlink_core::Trip> {
    // The page's Date range keeps even the difference of two times within an i64.
    const MAX_DATE_MS: f64 = 8.64e15;
    let (name, columns) = input.split_at_checked(name_len)?;
    let (fixes, rest) = columns.as_chunks::<RECORDED_FIX_BYTES>();
    if !rest.is_empty() {
        return None;
    }
    let fixes: Vec<turlink_core::Fix> = fixes
        .iter()
        .map(|fix| {
            let lat = number(&fix[0..8]);
            let lon = number(&fix[8..16]);
            let time = number(&fix[24..32]);
            if !(-90.0..=90.0).contains(&lat)
                || !(-180.0..=180.0).contains(&lon)
                || !(-MAX_DATE_MS..=MAX_DATE_MS).contains(&time)
            {
                return None;
            }
            Some(turlink_core::Fix {
                lat,
                lon,
                ele: Some(number(&fix[16..24])).filter(|ele| ele.is_finite()),
                time_ms: time as i64,
                new_segment: number(&fix[32..40]) != 0.0,
            })
        })
        .collect::<Option<_>>()?;
    let mut trip = turlink_core::trip_from_fixes(&fixes);
    trip.name = std::str::from_utf8(name)
        .ok()
        .filter(|name| !name.is_empty())
        .map(str::to_owned);
    Some(trip)
}

/// How many bytes a fix is in the input of [`tl_ascent`] and [`tl_smooth_heights`]: three little-endian `f64`s, the height
/// (NaN for none), the time in milliseconds (NaN for none) and `new_segment` (0 or 1).
const HEIGHT_FIX_BYTES: usize = 24;

/// The ascent in metres of the walk so far, for the numbers card of `/kart`, and of a route to be published:
/// [`turlink_core::heights::route_ascent`], the same smoothing, 3 m threshold and one-run-at-a-time sum the saved trip's
/// totals are made with. `returning` other than 0 is a route walked there and back the same way. The input is
/// `len` bytes at `ptr`, a whole number of fixes in the order they were taken (`HEIGHT_FIX_BYTES` each), a segment
/// being the fixes from one that says `new_segment` to the next. Answers NaN when no run has two heights (the page
/// shows a dash) and when the bytes are not whole fixes. Takes ownership of the bytes like [`tl_open`].
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been passed here before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_ascent(ptr: *mut u8, len: usize, returning: u32) -> f64 {
    // SAFETY: the caller promises what `take` asks for.
    let input = unsafe { take(ptr, len) };
    ascent(&input, returning != 0).unwrap_or(f64::NAN)
}

/// The heights to show for fixes laid out as [`tl_ascent`]'s ([`turlink_core::heights::smooth_heights`], each segment on its
/// own): one `f64` for every fix, in order, NaN where a fix has no height. The answer is where they start; it is held until
/// the next call. 0 when the bytes are not whole fixes. Takes ownership of the bytes like [`tl_open`].
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been passed here before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_smooth_heights(ptr: *mut u8, len: usize) -> *const f64 {
    // SAFETY: the caller promises what `take` asks for.
    let input = unsafe { take(ptr, len) };
    let Some(runs) = height_runs(&input) else {
        return std::ptr::null();
    };
    let smoothed: Vec<f64> = runs
        .iter()
        .flat_map(|run| turlink_core::heights::smooth_heights(run))
        .map(|height| height.unwrap_or(f64::NAN))
        .collect();
    SMOOTHED.with(|held| {
        let mut held = held.borrow_mut();
        *held = smoothed;
        held.as_ptr()
    })
}

/// The segments of fixes laid out as [`tl_ascent`] says, `None` when the layout is wrong.
fn height_runs(input: &[u8]) -> Option<Vec<Vec<turlink_core::heights::HeightFix>>> {
    let (fixes, rest) = input.as_chunks::<HEIGHT_FIX_BYTES>();
    if !rest.is_empty() {
        return None;
    }
    let mut runs: Vec<Vec<turlink_core::heights::HeightFix>> = Vec::new();
    for (index, fix) in fixes.iter().enumerate() {
        if index == 0 || number(&fix[16..24]) != 0.0 {
            runs.push(Vec::new());
        }
        let time_ms = number(&fix[8..16]);
        if let Some(run) = runs.last_mut() {
            run.push(turlink_core::heights::HeightFix {
                ele: Some(number(&fix[0..8])).filter(|height| height.is_finite()),
                time_ms: time_ms.is_finite().then_some(time_ms as i64),
            });
        }
    }
    Some(runs)
}

/// The ascent of fixes laid out as [`tl_ascent`] says, `None` when there is none to give or the layout is wrong.
fn ascent(input: &[u8], returning: bool) -> Option<f64> {
    let runs = height_runs(input)?;
    turlink_core::heights::route_ascent(runs.iter().map(Vec::as_slice), returning)
}

/// Size of one place in the input to [`tl_follow_start`] and [`tl_distance_to_line`].
const ROUTE_POINT_BYTES: usize = 24;

/// A route laid out as [`tl_follow_start`] says; `None` when the bytes are not whole places.
fn route_points(input: &[u8]) -> Option<Vec<turlink_core::follow::RoutePoint>> {
    let (places, rest) = input.as_chunks::<ROUTE_POINT_BYTES>();
    if !rest.is_empty() {
        return None;
    }
    Some(
        places
            .iter()
            .enumerate()
            .map(|(index, place)| turlink_core::follow::RoutePoint {
                lat: number(&place[0..8]),
                lon: number(&place[8..16]),
                new_segment: index == 0 || number(&place[16..24]) != 0.0,
            })
            .collect(),
    )
}

/// A route that is followed: as one line, or as the lines it is made of. The page follows one at a time, so the size of
/// the larger variant does not matter.
#[allow(clippy::large_enum_variant)]
enum Followed {
    Line(Guide),
    Lines(Ways),
}

thread_local! {
    /// The route being followed by the page (`/kart`'s Follow), the answer of its last fix, and what of it has been
    /// walked.
    static FOLLOWING: RefCell<Option<Followed>> = const { RefCell::new(None) };
    static FOLLOW_ANSWER: RefCell<[f64; FOLLOW_ANSWER_LEN]> = const { RefCell::new([0.0; FOLLOW_ANSWER_LEN]) };
    static FOLLOW_WALKED: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    static FOLLOW_PLACE: RefCell<[f64; 3]> = const { RefCell::new([0.0; 3]) };
}

/// How many `f64`s [`tl_follow_fix`] and [`tl_follow_goal`] answer with ([`follow_answer`]).
const FOLLOW_ANSWER_LEN: usize = 14;
const FOLLOW_OFF_ROUTE: f64 = 1.0;
const FOLLOW_WENT_OFF: f64 = 2.0;
const FOLLOW_BACK_ON: f64 = 4.0;
const FOLLOW_ARRIVED: f64 = 8.0;
const FOLLOW_JUST_ARRIVED: f64 = 16.0;
const FOLLOW_GOAL_FORWARDS: f64 = 32.0;
const FOLLOW_GOAL_REACHED: f64 = 64.0;
const FOLLOW_OFF: f64 = 128.0;
const FOLLOW_STRAYED: f64 = 256.0;
const FOLLOW_RETURNED: f64 = 512.0;

/// Start following the route in the `len` bytes at `ptr`. Each place takes 24 bytes, three little-endian
/// `f64` values in order, `lat`, `lon` and `new_segment` (0 or 1). The first place always starts a segment.
/// Use `how = 0` for a single line with a direction and a goal, or `how = 1` to follow each segment as a
/// separate line ([`turlink_core::ways`]). Return the length in metres, or zero for an invalid or empty route.
///
/// The route followed before is let go only for one that can be followed, so a walker keeps theirs when the next turns out
/// to be none. An empty input is the one exception: it is how following stops. Takes ownership of the bytes like
/// [`tl_open`].
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been passed here before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_follow_start(ptr: *mut u8, len: usize, how: u32) -> f64 {
    // SAFETY: the caller promises what `take` asks for.
    let input = unsafe { take(ptr, len) };
    let followed = route_points(&input).and_then(|places| match how {
        0 => turlink_core::follow::Route::new(&places).map(|route| Followed::Line(Guide::new(route))),
        _ => Ways::new(&places).map(Followed::Lines),
    });
    let length = match &followed {
        Some(Followed::Line(guide)) => guide.length_m(),
        Some(Followed::Lines(ways)) => ways.length_m(),
        None => 0.0,
    };
    if followed.is_some() || input.is_empty() {
        FOLLOWING.with(|following| *following.borrow_mut() = followed);
    }
    length
}

/// Whether the route being followed is closed, a loop or an out-and-back: 1, or 0 (and when none is followed, or one of lines).
#[unsafe(no_mangle)]
pub extern "C" fn tl_follow_closed() -> u32 {
    let closed = |followed: &Followed| matches!(followed, Followed::Line(guide) if guide.closed());
    FOLLOWING.with(|following| following.borrow().as_ref().is_some_and(closed).into())
}

/// Metres along, latitude and longitude for a distance, or for the nearest point to `(lat, lon)`
/// when that distance is NaN. Null without a line. A read never advances the walk or changes its goal.
#[unsafe(no_mangle)]
pub extern "C" fn tl_follow_place(metres: f64, lat: f64, lon: f64) -> *const f64 {
    FOLLOWING.with_borrow(|following| {
        let Some(Followed::Line(guide)) = following else {
            return std::ptr::null();
        };
        let spot = if metres.is_nan() {
            guide.project(lat, lon)
        } else {
            let along = metres.clamp(0.0, guide.length_m());
            let (lat, lon) = guide.place(along);
            Some((along, lat, lon))
        };
        let Some((along, lat, lon)) = spot else {
            return std::ptr::null();
        };
        FOLLOW_PLACE.with_borrow_mut(|answer| {
            *answer = [along, lat, lon];
            answer.as_ptr()
        })
    })
}

/// Keeps an answer until the next one, and says where it is.
fn hold_answer(numbers: [f64; FOLLOW_ANSWER_LEN]) -> *const f64 {
    FOLLOW_ANSWER.with(|answer| {
        *answer.borrow_mut() = numbers;
        answer.as_ptr().cast::<f64>()
    })
}

fn bit(on: bool, value: f64) -> f64 {
    if on { value } else { 0.0 }
}

/// Pack the single-line result in the order documented by [`tl_follow_fix`].
fn follow_answer(told: &turlink_core::guide::Told, stretches: usize) -> *const f64 {
    let (status, goal) = (told.status, told.goal);
    let of_goal = |number: fn(&turlink_core::guide::ToGoal) -> f64| goal.as_ref().map_or(f64::NAN, number);
    hold_answer([
        status.left_m,
        status.offset_m,
        status.along_m,
        bit(status.off_route, FOLLOW_OFF_ROUTE)
            + bit(status.went_off, FOLLOW_WENT_OFF)
            + bit(status.back_on, FOLLOW_BACK_ON)
            + bit(status.arrived, FOLLOW_ARRIVED)
            + bit(status.just_arrived, FOLLOW_JUST_ARRIVED)
            + bit(goal.is_some_and(|goal| goal.forwards), FOLLOW_GOAL_FORWARDS)
            + bit(goal.is_some_and(|goal| goal.reached), FOLLOW_GOAL_REACHED)
            + bit(told.off, FOLLOW_OFF)
            + bit(told.strayed, FOLLOW_STRAYED)
            + bit(told.returned, FOLLOW_RETURNED),
        told.nearest.away_m,
        told.nearest.lat,
        told.nearest.lon,
        told.to_start_m,
        told.to_end_m,
        of_goal(|goal| goal.left_m),
        of_goal(|goal| goal.at_m),
        of_goal(|goal| goal.lat),
        of_goal(|goal| goal.lon),
        stretches as f64,
    ])
}

/// The same numbers for a route of lines ([`tl_follow_fix`] gives their order). Such a route has no order, so it has only the
/// bits 128, 256 and 512, the nearest point and the number of stretches. Every other number is NaN.
fn ways_answer(ways: &Ways, seen: &turlink_core::ways::Seen) -> *const f64 {
    let mut numbers = [f64::NAN; FOLLOW_ANSWER_LEN];
    numbers[3] = bit(seen.off, FOLLOW_OFF) + bit(seen.strayed, FOLLOW_STRAYED) + bit(seen.returned, FOLLOW_RETURNED);
    numbers[4] = seen.nearest.away_m;
    numbers[5] = seen.nearest.lat;
    numbers[6] = seen.nearest.lon;
    numbers[13] = ways.walked().count() as f64;
    hold_answer(numbers)
}

/// Apply the next fix and return a pointer to 14 `f64` values, valid until the next fix or goal.
/// Return null if there is no route or the first fix is invalid.
///
/// | Index | Value |
/// | --- | --- |
/// | 0–2 | Metres left, distance from the route in metres, metres along the route |
/// | 3 | Event flags, added together as described below |
/// | 4–6 | Distance in metres to the nearest point on the whole route, its latitude and longitude |
/// | 7–8 | Metres to the start and to the end |
/// | 9–12 | Metres to the goal, metres along the route to it, its latitude and longitude, all NaN without a goal |
/// | 13 | Number of stretches returned by [`tl_follow_walked`] |
///
/// The follower sets 1 for off route, 2 for going off at this fix, 4 for returning, 8 for having arrived and
/// 16 for arriving at this fix. The guide sets 32 when the goal lies ahead, 64 on reaching it, 128 when off
/// route by the nearest point, 256 on straying and 512 on returning.
///
/// For separate lines only flags 128, 256 and 512 apply. Only indices 3–6 and 13 have values. The rest are NaN.
#[unsafe(no_mangle)]
pub extern "C" fn tl_follow_fix(lat: f64, lon: f64) -> *const f64 {
    FOLLOWING.with(|following| {
        let answer = match following.borrow_mut().as_mut() {
            Some(Followed::Line(guide)) => guide
                .fix(lat, lon)
                .map(|told| follow_answer(&told, guide.walked().len())),
            Some(Followed::Lines(ways)) => ways.fix(lat, lon).map(|seen| ways_answer(ways, &seen)),
            None => None,
        };
        answer.unwrap_or(std::ptr::null())
    })
}

/// Chooses a goal on the route being followed: 0 none, 1 its start, 2 its end, 3 the place on it nearest `(lat, lon)`. Answers
/// as [`tl_follow_fix`] does, from the last fix. Null before the first fix (the goal is chosen all the same), and for a route
/// of lines, which has no goal.
#[unsafe(no_mangle)]
pub extern "C" fn tl_follow_goal(kind: u32, lat: f64, lon: f64) -> *const f64 {
    use turlink_core::guide::Goal;
    FOLLOWING.with(|following| {
        let mut following = following.borrow_mut();
        let Some(Followed::Line(guide)) = following.as_mut() else {
            return std::ptr::null();
        };
        let goal = match kind {
            1 => Some(Goal::Start),
            2 => Some(Goal::End),
            3 => guide.goal_near(lat, lon),
            _ => None,
        };
        match guide.aim(goal) {
            Some(told) => follow_answer(&told, guide.walked().len()),
            None => std::ptr::null(),
        }
    })
}

/// Where the stretches of the route that have been walked are, in order. Each is seven numbers: its line (the segment it was
/// given as, from 0; 0 for a route followed as one), the metres along that line, latitude and longitude of its beginning, and
/// the same three of its end. There are as many as the last answer said, and they stay until this is asked again.
#[unsafe(no_mangle)]
pub extern "C" fn tl_follow_walked() -> *const f64 {
    FOLLOW_WALKED.with(|walked| {
        let mut walked = walked.borrow_mut();
        walked.clear();
        FOLLOWING.with(|following| match following.borrow().as_ref() {
            Some(Followed::Line(guide)) => {
                for &(from, to) in guide.walked() {
                    walked.push(0.0);
                    for along_m in [from, to] {
                        let (lat, lon) = guide.place(along_m);
                        walked.extend([along_m, lat, lon]);
                    }
                }
            }
            Some(Followed::Lines(ways)) => {
                for (line, from, to) in ways.walked() {
                    walked.push(line as f64);
                    for along_m in [from, to] {
                        // It has every line it tells of.
                        let (lat, lon) = ways.place(line, along_m).unwrap_or_default();
                        walked.extend([along_m, lat, lon]);
                    }
                }
            }
            None => {}
        });
        walked.as_ptr()
    })
}

/// Metres from `(lat, lon)` to the nearest point of the line in the `len` bytes at `ptr` (laid out as [`tl_follow_start`]
/// says), NaN when the line has no length or the bytes are not whole places. The finder's "Nearby" is this to each trip's
/// own line. Takes ownership of the bytes like [`tl_open`].
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been passed here before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_distance_to_line(ptr: *mut u8, len: usize, lat: f64, lon: f64) -> f64 {
    // SAFETY: the caller promises what `take` asks for.
    let input = unsafe { take(ptr, len) };
    route_points(&input)
        .and_then(|places| turlink_core::follow::distance_to_line(&places, lat, lon))
        .unwrap_or(f64::NAN)
}

/// Size of one fix in the input to [`tl_trim_start`].
const TRIM_FIX_BYTES: usize = 48;

/// How many `f64`s the answer of [`tl_trim_measure`] is: distance, duration and ascent of the kept range, then of what the
/// start loses, then of what the end loses.
const TRIM_ANSWER_LEN: usize = 9;

thread_local! {
    /// The track being trimmed, made ready once so that measuring it is cheap, and the last answer about it.
    static TRIMMING: RefCell<Option<turlink_core::trim::Track>> = const { RefCell::new(None) };
    static TRIM_ANSWER: RefCell<[f64; TRIM_ANSWER_LEN]> = const { RefCell::new([0.0; TRIM_ANSWER_LEN]) };
}

/// A track laid out as [`tl_trim_start`] says; `None` when the bytes are not whole fixes, or there are none.
fn trim_track(input: &[u8]) -> Option<turlink_core::trim::Track> {
    let (fixes, rest) = input.as_chunks::<TRIM_FIX_BYTES>();
    if fixes.is_empty() || !rest.is_empty() {
        return None;
    }
    let known = |bytes: &[u8]| Some(number(bytes)).filter(|value| value.is_finite());
    let samples: Vec<turlink_core::trim::Sample> = fixes
        .iter()
        .map(|fix| turlink_core::trim::Sample {
            lat: number(&fix[0..8]),
            lon: number(&fix[8..16]),
            ele: known(&fix[16..24]),
            time_ms: known(&fix[24..32]).map(|time| time as i64),
            speed_ms: known(&fix[32..40]),
            new_segment: number(&fix[40..48]) != 0.0,
        })
        .collect();
    Some(turlink_core::trim::Track::new(&samples))
}

/// Puts `numbers` at the start of the trimming answer and says where it is.
fn trim_answer(numbers: &[f64]) -> *const f64 {
    TRIM_ANSWER.with(|answer| {
        let mut answer = answer.borrow_mut();
        answer[..numbers.len()].copy_from_slice(numbers);
        answer.as_ptr()
    })
}

/// Read the track to trim from the `len` bytes at `ptr`, taking ownership as in [`tl_open`]. Supply fixes in
/// recording order, 48 bytes each. Each fix holds six little-endian `f64` values in order, `lat`, `lon`, `ele`,
/// `time_ms`, `speed_ms` and `new_segment` (0 or 1). Use NaN for unknown height, time or speed.
///
/// Return a pointer to the three results of [`turlink_core::trim::Track::suggest`]. The first two give the
/// suggested start and end indices, with NaN for no suggestion. The third gives the reason for the end cut
/// (0 none, 1 drive, 2 standstill). A start cut always removes a drive. Keep the track for [`tl_trim_measure`].
/// Empty input or an incomplete fix clears the track and returns null.
///
/// # Safety
///
/// `ptr` must come from [`tl_alloc`] with the same `len`, and not have been passed here before.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tl_trim_start(ptr: *mut u8, len: usize) -> *const f64 {
    // SAFETY: the caller promises what `take` asks for.
    let input = unsafe { take(ptr, len) };
    let track = trim_track(&input);
    let answer = track.as_ref().map_or(std::ptr::null(), |track| {
        let cuts = track.suggest();
        let at = |cut: Option<turlink_core::trim::Cut>| cut.map_or(f64::NAN, |cut| cut.at as f64);
        let why = cuts.end.map_or(0.0, |cut| match cut.reason {
            turlink_core::trim::Reason::Drive => 1.0,
            turlink_core::trim::Reason::Standstill => 2.0,
        });
        trim_answer(&[at(cuts.start), at(cuts.end), why])
    });
    TRIMMING.with(|trimming| *trimming.borrow_mut() = track);
    answer
}

/// Measure keeping fixes `from..=to` of the track passed to [`tl_trim_start`]. Return a pointer to nine `f64`
/// values, three each for the kept range, the removed start and the removed end. Each triple gives metres,
/// seconds and metres climbed. The last two can be NaN. The values stay until the next call to either function.
/// Return null if there is no track, `to` precedes `from` or `to` is past the last fix.
#[unsafe(no_mangle)]
pub extern "C" fn tl_trim_measure(from: usize, to: usize) -> *const f64 {
    let measure = TRIMMING.with(|trimming| trimming.borrow().as_ref().and_then(|track| track.measure(from, to)));
    measure.map_or(std::ptr::null(), |measure| {
        let numbers = [measure.kept, measure.lost_start, measure.lost_end].map(|numbers| {
            [
                numbers.distance_m,
                numbers.duration_s.unwrap_or(f64::NAN),
                numbers.ascent_m.unwrap_or(f64::NAN),
            ]
        });
        trim_answer(numbers.as_flattened())
    })
}

/// Where the GPX file of the last [`tl_recorded_gpx`] starts, or 0 when none is held.
#[unsafe(no_mangle)]
pub extern "C" fn tl_recorded_output() -> *const u8 {
    RECORDED.with(|held| {
        let held = held.borrow();
        if held.is_empty() {
            std::ptr::null()
        } else {
            held.as_ptr()
        }
    })
}

/// Where the answer's JSON starts, or 0 before any file was opened.
#[unsafe(no_mangle)]
pub extern "C" fn tl_answer() -> *const u8 {
    CURRENT.with(|current| {
        current
            .borrow()
            .as_ref()
            .map_or(std::ptr::null(), |opened| opened.json().as_ptr())
    })
}

/// Frees the answer, its columns and the working copy.
#[unsafe(no_mangle)]
pub extern "C" fn tl_close() {
    CURRENT.with(|current| *current.borrow_mut() = None);
    RECORDED.with(|held| *held.borrow_mut() = Vec::new());
}

#[cfg(test)]
mod tests {
    //! The exported functions as the page calls them, one after another on this thread's instance.
    use super::*;

    const GPX: &[u8] =
        br#"<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>
        <trkpt lat="61.5" lon="8.8"><ele>1000</ele></trkpt><trkpt lat="61.501" lon="8.8"><ele>1010</ele></trkpt>
        <trkpt lat="61.502" lon="8.8"><ele>1020</ele></trkpt></trkseg></trk></gpx>"#;

    fn open_trip() {
        let pointer = tl_alloc(GPX.len());
        // SAFETY: `pointer` is `tl_alloc(GPX.len())`'s and is given to `tl_open` once.
        unsafe {
            std::ptr::copy_nonoverlapping(GPX.as_ptr(), pointer, GPX.len());
            assert!(tl_open(pointer, GPX.len()) > 0);
        }
    }

    #[test]
    fn the_output_is_null_before_any_export_and_when_no_file_is_open() {
        tl_close();
        assert!(tl_output().is_null(), "no file open");
        assert_eq!(tl_export(), 0);
        assert!(tl_output().is_null());

        open_trip();
        assert!(
            tl_output().is_null(),
            "a file is open but nothing was exported: an empty Vec's address is not a file"
        );
        tl_close();
    }

    #[test]
    fn an_exported_file_is_held_until_it_is_released_and_not_after() {
        open_trip();
        let length = tl_export();
        assert!(length > 100);
        let pointer = tl_output();
        assert!(!pointer.is_null());
        // SAFETY: `pointer` and `length` are what the module just said, and nothing has changed since.
        let written = unsafe { std::slice::from_raw_parts(pointer, length) };
        assert!(written.starts_with(b"<?xml"));

        tl_release_output();
        assert!(tl_output().is_null(), "released once the page has copied it");
        // Releasing twice, or with nothing held, is harmless; so is releasing with no file.
        tl_release_output();
        tl_close();
        tl_release_output();
    }

    /// The input of `tl_recorded_gpx`: a name, then the fixes as the page packs them.
    fn pack(name: &str, fixes: &[[f64; 5]]) -> Vec<u8> {
        let mut bytes = name.as_bytes().to_vec();
        for fix in fixes {
            for number in fix {
                bytes.extend_from_slice(&number.to_le_bytes());
            }
        }
        bytes
    }

    fn write_recorded(bytes: &[u8], name_len: usize) -> usize {
        let pointer = tl_alloc(bytes.len());
        // SAFETY: `pointer` is `tl_alloc(bytes.len())`'s and is given to `tl_recorded_gpx` once.
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
            tl_recorded_gpx(pointer, bytes.len(), name_len)
        }
    }

    /// The input of `tl_ascent`: for each fix its height (NaN for none), its time (here five seconds after the one before)
    /// and 1 when it starts a new segment.
    fn pack_heights(fixes: &[(f64, bool)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for (index, (ele, new_segment)) in fixes.iter().enumerate() {
            bytes.extend_from_slice(&ele.to_le_bytes());
            bytes.extend_from_slice(&(index as f64 * 5_000.0).to_le_bytes());
            bytes.extend_from_slice(&f64::from(u8::from(*new_segment)).to_le_bytes());
        }
        bytes
    }

    fn smoothed(bytes: &[u8]) -> Option<Vec<f64>> {
        let pointer = tl_alloc(bytes.len());
        // SAFETY: `pointer` is `tl_alloc(bytes.len())`'s and is given to `tl_smooth_heights` once; the answer has one value
        // for every fix and is read before the next call.
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
            let heights = tl_smooth_heights(pointer, bytes.len());
            (!heights.is_null()).then(|| std::slice::from_raw_parts(heights, bytes.len() / HEIGHT_FIX_BYTES).to_vec())
        }
    }

    #[test]
    fn the_smoothed_heights_are_the_cores_with_each_segment_on_its_own() {
        let walk = [
            (100.0, true),
            (100.0, false),
            (160.0, false),
            (100.0, false),
            (100.0, false),
            (f64::NAN, false),
            (200.0, true),
            (200.0, false),
        ];
        let heights = smoothed(&pack_heights(&walk)).expect("whole fixes");
        assert_eq!(heights[..5], [100.0; 5]);
        assert!(heights[5].is_nan());
        assert_eq!(heights[6..], [200.0, 200.0]);
        let mut cut = pack_heights(&walk);
        cut.pop();
        assert_eq!(smoothed(&cut), None);
        assert_eq!(smoothed(&[]), Some(Vec::new()));
    }

    fn ascent_of(bytes: &[u8]) -> f64 {
        climb_of(bytes, 0)
    }

    fn climb_of(bytes: &[u8], returning: u32) -> f64 {
        let pointer = tl_alloc(bytes.len());
        // SAFETY: `pointer` is `tl_alloc(bytes.len())`'s and is given to `tl_ascent` once.
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
            tl_ascent(pointer, bytes.len(), returning)
        }
    }

    #[test]
    fn the_ascent_is_the_cores_with_each_segment_counted_alone() {
        // A pause is a segment: 100, 102, 110 then 200, 205 is 10 + 5, not the 105 across the gap.
        let walk = [
            (100.0, true),
            (102.0, false),
            (110.0, false),
            (200.0, true),
            (205.0, false),
        ];
        assert_eq!(ascent_of(&pack_heights(&walk)), 15.0);
        // There and back, the way home climbs what the way out descends.
        let down = [130.0, 127.0, 124.0, 121.0, 118.0].map(|height| (height, height == 130.0));
        assert_eq!(ascent_of(&pack_heights(&down)), 0.0);
        assert_eq!(climb_of(&pack_heights(&down), 1), 12.0);
        // A fix with no height is skipped and does not break its run.
        let skipped = [(100.0, true), (f64::NAN, false), (f64::NAN, false), (104.0, false)];
        assert_eq!(ascent_of(&pack_heights(&skipped)), 4.0);
    }

    #[test]
    fn no_ascent_is_nan_and_so_is_input_that_is_not_whole_fixes() {
        // No run of two heights: nothing to say, which the page shows as a dash.
        assert!(ascent_of(&pack_heights(&[(100.0, true), (200.0, true)])).is_nan());
        assert!(ascent_of(&pack_heights(&[(f64::NAN, true), (f64::NAN, false)])).is_nan());
        assert!(ascent_of(&[]).is_nan());
        // A layout that is not whole fixes is no walk either.
        let mut cut = pack_heights(&[(100.0, true), (110.0, false)]);
        cut.pop();
        assert!(ascent_of(&cut).is_nan());
    }

    #[test]
    fn the_distance_is_the_cores_and_takes_nothing_from_memory() {
        assert!((tl_distance(60.0, 10.0, 60.001, 10.0) - 111.2).abs() < 0.1);
        assert_eq!(tl_distance(60.0, 10.0, 60.0, 10.0), 0.0);
    }

    #[test]
    fn a_recorded_preview_replaces_the_open_file_and_cannot_be_edited_or_exported_as_one() {
        fn read(len: usize) -> serde_json::Value {
            // SAFETY: len is the length of the current answer, read before another call can change it.
            serde_json::from_slice(unsafe { std::slice::from_raw_parts(tl_answer(), len) }).unwrap()
        }
        fn preview(bytes: &[u8], name_len: usize) -> serde_json::Value {
            let pointer = tl_alloc(bytes.len());
            // SAFETY: the allocation is filled once and consumed by tl_open_recorded.
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
                read(tl_open_recorded(pointer, bytes.len(), name_len))
            }
        }

        open_trip();
        let input = pack(
            "Åsen",
            &[[60.0, 10.0, 2.0, 0.0, 0.0], [60.1, 10.0, f64::NAN, 10_000.0, 1.0]],
        );
        let answer = preview(&input, "Åsen".len());
        assert_eq!(answer["name"], "Åsen");
        assert_eq!(answer["pointCount"], 2);
        assert_eq!(answer["starts"], serde_json::json!([0, 1]));
        assert_eq!(answer["totals"]["distanceM"], 0.0);
        assert_eq!(tl_export(), 0);
        assert_eq!(read(tl_edit(answer::EDIT_DELETE, 1, 0.0, 0.0, 0.0))["code"], "no_file");
        for bad in [
            input[1..].to_vec(),
            pack("", &[[91.0, 10.0, 0.0, 0.0, 0.0]]),
            pack("", &[[60.0, f64::NAN, 0.0, 0.0, 0.0]]),
            pack("", &[[60.0, 10.0, 0.0, f64::INFINITY, 0.0]]),
        ] {
            assert_eq!(preview(&bad, 0)["ok"], false);
        }
        tl_close();
    }

    #[test]
    fn a_recorded_walk_is_written_with_its_name_times_heights_and_breaks() {
        tl_close();
        let fixes = [
            [60.0, 10.0, 800.0, 1_766_052_000_000.0, 0.0],
            [60.001, 10.0, f64::NAN, 1_766_052_005_000.0, 0.0],
            [60.5, 10.0, 900.0, 1_766_052_600_000.0, 1.0],
        ];
        let input = pack("Tur & tind", &fixes);

        let length = write_recorded(&input, "Tur & tind".len());
        assert!(length > 100);
        let pointer = tl_recorded_output();
        assert!(!pointer.is_null());
        // SAFETY: `pointer` and `length` are what the module just said, and nothing has changed since.
        let text = String::from_utf8(unsafe { std::slice::from_raw_parts(pointer, length) }.to_vec()).unwrap();

        assert!(text.contains("<name>Tur &amp; tind</name>"), "{text}");
        assert_eq!(text.matches("<trkseg>").count(), 2, "the mark starts a segment");
        assert!(text.contains("<ele>800</ele>"));
        assert!(text.contains("<time>2025-12-18T10:00:00Z</time>"), "{text}");
        let again = turlink_core::parse_gpx(text.as_bytes()).unwrap();
        assert_eq!(again.segments.len(), 2);

        // Held until released, and not after.
        tl_release_output();
        assert!(tl_recorded_output().is_null());
    }

    #[test]
    fn input_that_is_not_whole_fixes_writes_nothing() {
        tl_close();
        let mut input = pack("", &[[60.0, 10.0, 1.0, 0.0, 0.0]]);
        input.pop();
        assert_eq!(write_recorded(&input, 0), 0);
        assert!(tl_recorded_output().is_null());
        // A name longer than the input is not a layout either.
        assert_eq!(write_recorded(&[1, 2, 3], 9), 0);
    }

    /// The input of `tl_follow_start` and `tl_distance_to_line`: for each place its latitude, longitude and 1 when it
    /// starts a segment.
    fn pack_route(places: &[(f64, f64, bool)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for (lat, lon, new_segment) in places {
            for number in [*lat, *lon, f64::from(u8::from(*new_segment))] {
                bytes.extend_from_slice(&number.to_le_bytes());
            }
        }
        bytes
    }

    fn follow_start(bytes: &[u8]) -> f64 {
        follow_start_as(bytes, 0)
    }

    fn follow_start_as(bytes: &[u8], how: u32) -> f64 {
        let pointer = tl_alloc(bytes.len());
        // SAFETY: `pointer` is `tl_alloc(bytes.len())`'s and is given to `tl_follow_start` once.
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
            tl_follow_start(pointer, bytes.len(), how)
        }
    }

    /// How many numbers each stretch of `tl_follow_walked` is.
    const FOLLOW_WALKED_LEN: usize = 7;

    /// The stretches that have been walked, as many as the last answer said.
    fn follow_walked(stretches: usize) -> Vec<[f64; FOLLOW_WALKED_LEN]> {
        let pointer = tl_follow_walked().cast::<[f64; FOLLOW_WALKED_LEN]>();
        // SAFETY: the module's own numbers, `FOLLOW_WALKED_LEN` for each stretch, valid until they are asked for again.
        (0..stretches).map(|i| unsafe { *pointer.add(i) }).collect()
    }

    /// The numbers a fix answers with.
    fn follow_fix(lat: f64, lon: f64) -> Option<[f64; FOLLOW_ANSWER_LEN]> {
        let pointer = tl_follow_fix(lat, lon);
        (!pointer.is_null()).then(|| {
            FOLLOW_ANSWER.with_borrow(|answer| {
                assert_eq!(pointer, answer.as_ptr());
                *answer
            })
        })
    }

    fn distance_to_line(bytes: &[u8], lat: f64, lon: f64) -> f64 {
        let pointer = tl_alloc(bytes.len());
        // SAFETY: `pointer` is `tl_alloc(bytes.len())`'s and is given to `tl_distance_to_line` once.
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
            tl_distance_to_line(pointer, bytes.len(), lat, lon)
        }
    }

    #[test]
    fn a_route_is_followed_fix_by_fix_with_its_events_as_bits() {
        // Ten legs up the meridian: 1,112 m.
        let route: Vec<(f64, f64, bool)> = (0..=10).map(|i| (60.0 + f64::from(i) * 0.001, 10.0, i == 0)).collect();
        assert!((follow_start(&pack_route(&route)) - 1_111.95).abs() < 0.01);

        let on = follow_fix(60.003, 10.0).expect("a route is followed");
        assert!((on[0] - 7.0 * 111.195).abs() < 0.1, "left {}", on[0]);
        assert!(on[1] < 0.01 && (on[2] - 3.0 * 111.195).abs() < 0.1);
        assert_eq!(on[3], 0.0);

        // Two fixes 66.7 m east: the second goes off the route, by the walk (bits 1 and 2) and by its nearest point (128
        // and 256).
        assert_eq!(follow_fix(60.004, 10.0012).unwrap()[3], 0.0);
        assert_eq!(
            follow_fix(60.005, 10.0012).unwrap()[3],
            FOLLOW_OFF_ROUTE + FOLLOW_WENT_OFF + FOLLOW_OFF + FOLLOW_STRAYED
        );
        // Two fixes on the line again are the return (4 and 512). The second of them is within 30 m of the end after 90 %,
        // more than 50 m on from where the line was joined: arrived with this fix (8 and 16).
        assert_eq!(follow_fix(60.0092, 10.0).unwrap()[3], FOLLOW_OFF_ROUTE + FOLLOW_OFF);
        assert_eq!(
            follow_fix(60.0098, 10.0).unwrap()[3],
            FOLLOW_BACK_ON + FOLLOW_ARRIVED + FOLLOW_JUST_ARRIVED + FOLLOW_RETURNED
        );
    }

    #[test]
    fn an_arrival_falls_when_they_walk_on_and_can_come_again() {
        // A round of 556 m with a corner every 111 or 167 m, walked twice, a fix in the middle of each side too.
        let corners = [
            (60.0, 10.0),
            (60.001, 10.0),
            (60.001, 10.003),
            (60.0, 10.003),
            (60.0, 10.0),
        ];
        let route: Vec<(f64, f64, bool)> = corners
            .iter()
            .enumerate()
            .map(|(i, &(lat, lon))| (lat, lon, i == 0))
            .collect();
        follow_start(&pack_route(&route));
        let round: Vec<(f64, f64)> = corners
            .windows(2)
            .flat_map(|side| [side[0], ((side[0].0 + side[1].0) / 2.0, (side[0].1 + side[1].1) / 2.0)])
            .collect();
        let mut said = Vec::new();
        for &(lat, lon) in round.iter().chain(&round).chain([&corners[0]]) {
            said.push(follow_fix(lat, lon).unwrap()[3]);
        }
        let mut wanted = [0.0; 17];
        // By the start again: arrived. One fix later 56 m of the second round are walked, and two later more than 100.
        wanted[8] = FOLLOW_ARRIVED + FOLLOW_JUST_ARRIVED;
        wanted[9] = FOLLOW_ARRIVED;
        wanted[16] = FOLLOW_ARRIVED + FOLLOW_JUST_ARRIVED;
        assert_eq!(said, wanted);
    }

    #[test]
    fn a_route_that_cannot_be_followed_leaves_the_one_that_is_and_an_empty_one_stops_it() {
        // Out and back over the same ground, so that what the follower remembers shows in its answer.
        let route = pack_route(&[(60.0, 10.0, true), (60.009, 10.0, false), (60.0, 10.0, false)]);
        assert!(follow_start(&route) > 2_000.0);
        follow_fix(60.009, 10.0).expect("a route is followed");
        // Bit for bit: a NaN, which a goal that is none is, equals nothing.
        let bits = |answer: Option<[f64; FOLLOW_ANSWER_LEN]>| answer.map(|numbers| numbers.map(f64::to_bits));
        let back = follow_fix(60.005, 10.0);
        assert!((back.unwrap()[0] - 5.0 * 111.195).abs() < 0.1, "on the way back");
        // One place, two at the same spot, a place that is not a number, and bytes that are not whole places: no route.
        let mut cut = route.clone();
        cut.pop();
        for broken in [
            pack_route(&[(60.0, 10.0, true)]),
            pack_route(&[(60.0, 10.0, true), (60.0, 10.0, false)]),
            pack_route(&[(60.0, 10.0, true), (f64::NAN, 10.0, false)]),
            cut,
        ] {
            assert_eq!(follow_start(&broken), 0.0);
            assert_eq!(
                bits(follow_fix(60.005, 10.0)),
                bits(back),
                "the walk goes on where it was"
            );
        }
        // Another that can be followed takes its place, and nothing at all is Stop.
        assert!((follow_start(&pack_route(&[(60.0, 10.0, true), (60.001, 10.0, false)])) - 111.195).abs() < 0.01);
        assert!((follow_fix(60.0, 10.0).unwrap()[0] - 111.195).abs() < 0.01);
        assert_eq!(follow_start(&[]), 0.0);
        assert!(follow_fix(60.0, 10.0).is_none());
    }

    /// A place with no length, then a line to the north and one to the east from where that ends, 60.002 N.
    fn a_junction() -> Vec<u8> {
        pack_route(&[
            (60.0, 10.0, true),
            (60.0, 10.0, true),
            (60.002, 10.0, false),
            (60.002, 10.0, true),
            (60.002, 10.004, false),
        ])
    }

    #[test]
    fn a_route_of_lines_says_how_near_it_is_and_nothing_of_ends_or_of_a_way_along_it() {
        assert!((follow_start_as(&a_junction(), 1) - 444.8).abs() < 0.1);
        assert_eq!(tl_follow_closed(), 0);
        follow_fix(60.001, 10.0).expect("it is followed");
        let answer = follow_fix(60.0021, 10.001).expect("it is followed");
        assert!((answer[4] - 11.1).abs() < 0.1, "away {}", answer[4]);
        assert!((answer[5] - 60.002).abs() < 1e-6 && (answer[6] - 10.001).abs() < 1e-6);
        assert_eq!(answer[3], 0.0);
        for (i, number) in answer.iter().enumerate() {
            assert_eq!(
                number.is_nan(),
                !(3..=6).contains(&i) && i != 13,
                "number {i}: {number}"
            );
        }

        // Each stretch has the number of its line, and the line that is a place alone has one of its own.
        assert_eq!(answer[13], 2.0);
        let walked = follow_walked(2);
        let wanted = [
            [1.0, 111.195, 60.001, 10.0, 222.39, 60.002, 10.0],
            [2.0, 0.0, 60.002, 10.0, 55.59, 60.002, 10.001],
        ];
        for (got, wanted) in walked.iter().zip(&wanted) {
            assert!(got.iter().zip(wanted).all(|(a, b)| (a - b).abs() < 0.01), "{got:?}");
        }

        // There is no goal to choose, and following goes on.
        assert!(tl_follow_goal(2, 0.0, 0.0).is_null());
        follow_fix(60.003, 10.001).expect("it is followed");
        let strayed = follow_fix(60.003, 10.001).expect("it is followed");
        assert_eq!(strayed[3], FOLLOW_OFF + FOLLOW_STRAYED);
        follow_fix(60.002, 10.001).expect("it is followed");
        assert_eq!(follow_fix(60.002, 10.001).unwrap()[3], FOLLOW_RETURNED);
        assert_eq!(follow_start(&[]), 0.0);
        assert!(follow_fix(60.002, 10.0).is_none());
    }

    #[test]
    fn one_line_has_the_number_0_and_takes_the_place_of_lines_only_when_it_can_be_followed() {
        follow_start_as(&a_junction(), 1);
        assert_eq!(follow_start(&pack_route(&[(60.0, 10.0, true)])), 0.0);
        assert!(
            follow_fix(60.001, 10.0).unwrap()[0].is_nan(),
            "the lines are followed still"
        );
        assert_eq!(follow_start_as(&pack_route(&[(60.0, 10.0, true)]), 1), 0.0);
        assert!(follow_fix(60.001, 10.0).unwrap()[0].is_nan(), "and still");

        follow_start(&pack_route(&[(60.0, 10.0, true), (60.004, 10.0, false)]));
        follow_fix(60.001, 10.0).expect("a line is followed");
        let answer = follow_fix(60.002, 10.0).expect("a line is followed");
        assert!((answer[0] - 222.39).abs() < 0.01 && answer[13] == 1.0);
        let [stretch] = follow_walked(1)[..] else {
            panic!("one stretch");
        };
        assert!(stretch[0] == 0.0 && (stretch[1] - 111.195).abs() < 0.01 && (stretch[4] - 222.39).abs() < 0.01);
    }

    #[test]
    fn the_distance_to_a_line_is_to_its_nearest_point_and_nan_for_no_line() {
        let route: Vec<(f64, f64, bool)> = (0..=10).map(|i| (60.0 + f64::from(i) * 0.001, 10.0, i == 0)).collect();
        let bytes = pack_route(&route);
        // 0.0005 degree east at 60 N is 27.8 m, whatever the point's place along the line.
        assert!((distance_to_line(&bytes, 60.0045, 10.0005) - 27.8).abs() < 0.1);
        assert!(distance_to_line(&pack_route(&route[..1]), 60.0, 10.0).is_nan());
        assert!(distance_to_line(&[], 60.0, 10.0).is_nan());
    }

    /// The input of `tl_trim_start`: for each fix `lat, lon, ele, time_ms, speed_ms` and 1 when it starts a segment.
    fn pack_trim(fixes: &[[f64; 6]]) -> Vec<u8> {
        fixes.iter().flatten().flat_map(|number| number.to_le_bytes()).collect()
    }

    fn trim_start(bytes: &[u8]) -> Option<[f64; 3]> {
        let pointer = tl_alloc(bytes.len());
        // SAFETY: the allocation holds exactly these bytes and is given to `tl_trim_start` once.
        let answer = unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
            tl_trim_start(pointer, bytes.len())
        };
        trim_numbers(answer)
    }

    fn trim_measure(from: usize, to: usize) -> Option<[f64; TRIM_ANSWER_LEN]> {
        trim_numbers(tl_trim_measure(from, to))
    }

    /// Both exports return the start of the same buffer, with three or nine numbers in use.
    fn trim_numbers<const N: usize>(pointer: *const f64) -> Option<[f64; N]> {
        (!pointer.is_null()).then(|| {
            TRIM_ANSWER.with_borrow(|answer| {
                assert_eq!(pointer, answer.as_ptr());
                answer[..N].try_into().unwrap()
            })
        })
    }

    /// A minute of walking, then a minute in a car, a fix every ten seconds, no heights and no recorded speed.
    fn walk_then_drive() -> Vec<[f64; 6]> {
        (0..13)
            .map(|i| {
                let north_m = f64::from(i.min(6) * 12 + (i - 6).max(0) * 150);
                [
                    60.0 + north_m / 111_195.0,
                    10.0,
                    f64::NAN,
                    f64::from(i) * 10_000.0,
                    f64::NAN,
                    0.0,
                ]
            })
            .collect()
    }

    #[test]
    fn a_track_is_given_its_cuts_and_measured_at_any_two_fixes() {
        let cuts = trim_start(&pack_trim(&walk_then_drive())).expect("a track");
        assert!(cuts[0].is_nan(), "nothing to cut at the start");
        assert_eq!(cuts[1..], [6.0, 1.0], "a drive from the seventh fix");

        let numbers = trim_measure(0, 6).expect("a range");
        assert!((numbers[0] - 72.0).abs() < 0.1, "kept {}", numbers[0]);
        assert_eq!(numbers[1], 60.0);
        assert!(numbers[2].is_nan(), "no heights");
        assert!(numbers[3] == 0.0 && numbers[4].is_nan(), "nothing lost at the start");
        assert!((numbers[6] - 900.0).abs() < 0.1 && numbers[7] == 60.0);
    }

    #[test]
    fn a_range_that_is_none_and_a_track_that_is_none_answer_null() {
        assert!(trim_start(&pack_trim(&walk_then_drive())).is_some());
        assert!(trim_measure(3, 2).is_none());
        assert!(trim_measure(0, 13).is_none());

        // Bytes that are not whole fixes, and nothing: no track is held after either.
        let mut cut = pack_trim(&walk_then_drive());
        cut.pop();
        assert!(trim_start(&cut).is_none());
        assert!(trim_measure(0, 1).is_none());
        assert!(trim_start(&pack_trim(&walk_then_drive())).is_some());
        assert!(trim_start(&[]).is_none());
        assert!(trim_measure(0, 1).is_none());
    }

    #[test]
    fn the_next_edit_lets_the_file_go_too() {
        open_trip();
        assert!(tl_export() > 0);

        tl_edit(answer::EDIT_DELETE, 1, 0.0, 0.0, f64::NAN);

        assert!(tl_output().is_null());
        tl_close();
    }
}
