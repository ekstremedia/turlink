// The page's side of the WebAssembly core: loading the module, reading a file with it, and editing the
// trip that was read.
//
// `crates/turlink-wasm` is turlink-core behind plain functions (no generated glue, so this file is
// all there is to read). A file is handled on a fresh instance of the compiled module:
//
//   1. `tl_alloc(len)` reserves room; the file's bytes are copied in;
//   2. `tl_open(ptr, len)` reads and measures it and returns the length of a JSON answer;
//      `tl_open_recorded(ptr, len, nameLength)` produces the same answer directly from a walk's fixes;
//   3. the JSON (totals, name, waypoints, and where each column of numbers sits in linear memory) and
//      the columns are copied out into fresh typed arrays, which a worker can then transfer to the page;
//   4. `tl_edit(op, at, lon, lat, ele)` does one edit to the trip (or takes one back) and answers in the same
//      way, with a whole new answer: the page reads it exactly as it read the first, so there is one way
//      to turn an answer into a track and no patch to go wrong. `ele` is a height the page looked up in the terrain
//      for a point it draws, or inserts in a drawn route, passed as data (NaN: none) so that the module never looks
//      anything up and a journal replays to the same trip. Accepting or turning down a suggested fix for a
//      GPS spike is such an edit (`accept`, `acceptAll`, `reject`), and every answer carries the suggestions
//      that are open (`ParseResult.suggestions`), found by the core and measured there. Text and waypoint edits use
//      `tl_edit_text` with the same packed record the journal replays;
//   5. `tl_replay(ptr, len)` does a whole journal of edits at once and answers once (`restoreGpx`): what a reload
//      needs to bring an unfinished edit back, from the file's bytes and the calls made to `tl_edit` (see
//      `journalRecord`, which is how a command is written into the journal);
//   6. `tl_export()` writes the working copy as a GPX file, and `tl_output()` says where its bytes are
//      (`Session.exportGpx`), which copies them out and lets the module's copy go (`tl_release_output()`). The page
//      turns them into a download in the browser (`export.ts`).
//
// A fresh instance per file gives back all the memory of the last one (a 20 MB file needs far more than
// that while it is read) and means a crash cannot damage the next file. The compiled module is kept. The
// instance of an open file stays alive for as long as it can be edited: its memory holds the working copy
// and the undo history (`Session`), and `close` frees it.
//
// Two things can go wrong besides the file being unreadable, and each has its own code: the module
// could not be started at all (`core_unavailable`: WebAssembly missing or blocked, the module not
// fetched, not valid), or it stopped on this file (`core_crashed`: a panic or no memory, which trap).
// Neither means the file left the device: the module only ever sees bytes in memory.
import { journalRecord } from './journal-entry';
import type { EditInfo, LineKind, PlannedRoute, Suggestion, Totals, Track, Waypoint } from './track';

/**
 * A read file, or the code of what was wrong (`problemFor` in `problems.ts` names every one). `suggestions` are the
 * runs of points that look like GPS spikes in this very track and have not been turned down: they are beside the
 * track and not in it, because turning one down changes them and not the track (and a track that did not change
 * must stay the same object, so that nothing is drawn again). The core offers a few at a time:
 * `moreSuggestions` says there are others, which appear when these are removed or turned down.
 */
export type ParseResult =
    | { ok: true; track: Track; suggestions: Suggestion[]; moreSuggestions: boolean }
    | { ok: false; code: string };

/**
 * What the visitor can do to the trip. Points are addressed by their index in the track's columns. The
 * numbers are `EDIT_*` in `crates/turlink-wasm/src/answer.rs`.
 */
export type SingleEdit =
    /** Set both text fields as one undoable change. An empty field clears it. */
    | { op: 'details'; title: string; description: string }
    /** Append at the current waypoint count, replace at a lower index, or delete with null. */
    | { op: 'waypoint'; at: number; waypoint: Waypoint | null }
    /**
     * `nudge` joins the step before when that moved the same point: the arrow keys, one undo for a run of them. `ele` is the
     * terrain's height at the new place, or the point's old one when the terrain could not be read. In a drawn route it is
     * the point's new height (none makes it unknown); in an opened file a point whose height the editor worked out has it
     * worked out again from its neighbours, and `ele` serves only where they give none; a recorded height is never replaced
     * by it.
     */
    | { op: 'move'; at: number; lon: number; lat: number; nudge?: boolean; ele?: number | null }
    /**
     * Draws a point as place `at` of the line, which must be where a segment ends (the end of the trip extends the last
     * one; 0 in a trip with no point), with the terrain's height there (`null`: none, which is not
     * 0). Marked as a computed height.
     */
    | { op: 'append'; at: number; lon: number; lat: number; ele: number | null }
    /** Draws a point as a segment of its own at place `at` of the line (a break before it); the same `at` rule and `ele`. */
    | { op: 'newSegment'; at: number; lon: number; lat: number; ele: number | null }
    /** Breaks the segment after point `at`: `at` ends one segment and the point after it starts the next. */
    | { op: 'split'; at: number }
    /** Takes away the break after point `at`, the last of a segment that another follows: the two become one. */
    | { op: 'merge'; at: number }
    /** Join the selected ends of two strokes, preserving recorded order for imported files. */
    | { op: 'connect'; at: number; to: number }
    /** Remove one complete route by its index in track.starts. */
    | { op: 'deleteSegment'; at: number }
    /**
     * A new point between `after` and the point that follows it, which must be in the same segment. `ele` as for
     * `append`, used in a drawn route; with none the core works the height out from the two neighbours'.
     */
    | { op: 'insert'; after: number; lon: number; lat: number; ele?: number | null }
    | { op: 'delete'; at: number }
    /** Consecutive selected points within one segment. */
    | { op: 'deleteRange'; at: number; count: number }
    /** Everything before `at` goes. */
    | { op: 'trimStart'; at: number }
    /** Everything after `at` goes. */
    | { op: 'trimEnd'; at: number }
    | { op: 'undo' }
    | { op: 'redo' }
    /** Every step taken back at once: the file as it was opened (the steps stay, to redo). */
    | { op: 'reset' }
    /**
     * Removes the run of the suggestion that starts at point `at`, as one step. Refused (`no_such_suggestion`) when none does.
     */
    | { op: 'accept'; at: number }
    /** Removes the runs of every suggestion, as one step. */
    | { op: 'acceptAll' }
    /** Turns the suggestion that starts at point `at` down: not a step, and not offered again unless an edit changes it. */
    | { op: 'reject'; at: number };

/** Only geometry changes can be grouped. History commands never occur inside a group. */
export type GeometryEdit = Extract<
    SingleEdit,
    { op: 'move' | 'insert' | 'append' | 'newSegment' | 'merge' | 'connect' | 'deleteRange' }
>;

/** One worker round trip, one measurement and one step in the undo history. */
export type EditCommand = SingleEdit | { op: 'gesture'; edits: GeometryEdit[] };

/** A successful edit returns its exact replay record to the page. Refused edits never enter the journal. */
export type EditResult =
    | (Extract<ParseResult, { ok: true }> & { journal: Float64Array })
    | Extract<ParseResult, { ok: false }>;

/** A GPX file made from the open trip (`Session.exportGpx`), or the code of what went wrong. */
export type ExportResult = { ok: true; bytes: ArrayBuffer } | { ok: false; code: string };

/** An open file that can be edited, until it is closed. */
export interface Session {
    /** Does one edit. Never throws: a trap in the module is `core_crashed`, and the session is then of no more use. */
    edit(command: EditCommand): EditResult;
    /**
     * Does the calls of a journal (`journalRecord`) on the file as it was opened, one after the
     * other, and answers once with the trip as it is then. A journal that does not fit this file is refused
     * (`bad_journal`, `journal_refused`). Keep a `newer_journal` for a newer editor. Close the session on any refusal.
     */
    replay(journal: Float64Array): ParseResult;
    /** The trip as it is now as a GPX file's bytes. Never throws. */
    exportGpx(): ExportResult;
    /** Frees the instance. */
    close(): void;
}

/** Only the saved-walk reader supplies packed GPS fixes. Uploads are always plain GPX bytes. */
export interface RecordedWalk {
    fixes: ArrayBuffer;
    nameLength: number;
}

/** Input the worker can measure without fetching anything about the trip. */
export type TripInput = ArrayBuffer | RecordedWalk;

/** What the module exports (`crates/turlink-wasm/src/lib.rs`). */
interface CoreExports {
    memory: WebAssembly.Memory;
    tl_alloc(length: number): number;
    tl_open(pointer: number, length: number): number;
    tl_open_recorded(pointer: number, length: number, nameLength: number): number;
    tl_edit(op: number, at: number, lon: number, lat: number, ele: number): number;
    tl_edit_text(this: void, pointer: number, length: number): number;
    tl_gesture(this: void, pointer: number, length: number): number;
    tl_replay(this: void, pointer: number, length: number): number;
    tl_export(): number;
    tl_output(): number;
    tl_release_output(): void;
    tl_answer(): number;
    tl_close(): void;
}

/** Functions required for any file. Saved walks additionally require `tl_open_recorded`. */
const EXPORTED_FUNCTIONS = [
    'tl_alloc',
    'tl_open',
    'tl_edit',
    'tl_gesture',
    'tl_replay',
    'tl_export',
    'tl_output',
    'tl_release_output',
    'tl_answer',
    'tl_close',
] as const;

/** Where a column of 64-bit floats sits in the module's memory. */
interface Column {
    at: number;
    len: number;
}

/** The module's JSON answer for a file it read (`crates/turlink-wasm/src/answer.rs`). */
interface Read {
    ok: true;
    name: string | null;
    description: string | null;
    line: LineKind;
    pointCount: number;
    starts: number[];
    /** `null` for a file of waypoints only; a value the file cannot give is a missing key. */
    totals: ({ distanceM: number } & Partial<Totals>) | null;
    /** Where the highest point is in the columns; a missing key when no point has a height. */
    startedAtMs?: number;
    highestPoint?: number;
    longestPause?: [number, number];
    columns: Record<string, Column>;
    routes: Array<{ name: string | null; distanceM: number; lonlat: Column }>;
    waypoints: Array<{ lat: number; lon: number; ele?: number; name?: string; desc?: string; sym?: string }>;
    edit: {
        editable: boolean;
        drawn: boolean;
        undo: number;
        redo: number;
        original: Read['totals'];
        /** A change the trip cannot give (no heights) is a missing key. */
        suggestions: Array<
            Omit<Suggestion, 'ascentChangeM' | 'descentChangeM'> &
                Partial<Pick<Suggestion, 'ascentChangeM' | 'descentChangeM'>>
        >;
        /** There are more spikes than `suggestions` holds. */
        moreSuggestions: boolean;
    };
}

/**
 * Fetches and compiles the module at `url`. Rejects if WebAssembly is missing, the request fails or
 * does not answer 200, or the bytes are not a valid module.
 *
 * Compiled from the bytes (`WebAssembly.compile`), not with `compileStreaming`, on purpose. The module is
 * about 365 KB (122 KB over the wire with Brotli) and V8 compiles it lazily: 0.4 ms for a build half that size, so
 * streaming has no time to save. Compiling from bytes also works whatever `Content-Type` the server gives the file
 * (streaming insists on `application/wasm`), and the main-thread fallback reader and the tests (which hand over a
 * `Response` that is not wasm-typed) share this one path.
 */
export async function loadCore(url: string, fetchBytes: typeof fetch = fetch): Promise<WebAssembly.Module> {
    if (typeof WebAssembly === 'undefined') throw new Error('this browser has no WebAssembly');
    const response = await fetchBytes(url);
    if (!response.ok) throw new Error(`the module answered ${response.status}`);
    return WebAssembly.compile(await response.arrayBuffer());
}

/** The modules `keptCore` has compiled or is compiling, by address. */
const kept = new Map<string, Promise<WebAssembly.Module>>();

/**
 * `loadCore`, once for the page: the recorder and the trimmer share the compiled module (each with instances of its own),
 * so that a walk saved without network can still be looked at for a cut. A failed load is forgotten, for the next to try.
 */
export function keptCore(url: string, fetchBytes: typeof fetch = fetch): Promise<WebAssembly.Module> {
    let module = kept.get(url);
    if (!module) {
        module = loadCore(url, fetchBytes);
        kept.set(url, module);
        module.catch(() => kept.delete(url));
    }
    return module;
}

/** The totals with every unknown (a key the core left out) as `null`. */
function totalsOf(totals: Read['totals']): Totals | null {
    if (!totals) return null;
    return {
        distanceM: totals.distanceM,
        ascentM: totals.ascentM ?? null,
        descentM: totals.descentM ?? null,
        highestM: totals.highestM ?? null,
        lowestM: totals.lowestM ?? null,
        durationS: totals.durationS ?? null,
        elapsedS: totals.elapsedS ?? null,
        movingTimeS: totals.movingTimeS ?? null,
        pauseTimeS: totals.pauseTimeS ?? null,
        averageMovingSpeedMs: totals.averageMovingSpeedMs ?? null,
    };
}

/** The `Track` for an answer, with every column copied out of the module's memory. */
function trackOf(answer: Read, memory: WebAssembly.Memory): Track {
    // Copy (`slice`), never keep a view: the memory may grow (and so be replaced) at the next call, and a
    // view could not be transferred.
    const copy = ({ at, len }: Column) => new Float64Array(memory.buffer, at, len).slice();
    const column = (name: string) => (answer.columns[name] ? copy(answer.columns[name]) : null);
    const edit: EditInfo = {
        editable: answer.edit.editable,
        drawn: answer.edit.drawn,
        undo: answer.edit.undo,
        redo: answer.edit.redo,
        original: totalsOf(answer.edit.original),
    };
    return {
        title: answer.name,
        description: answer.description,
        line: answer.line,
        pointCount: answer.pointCount,
        lon: column('lon')!,
        lat: column('lat')!,
        ele: column('ele')!,
        smoothEle: column('smooth_ele'),
        distance: column('distance')!,
        speed: column('speed'),
        hr: column('hr'),
        cad: column('cad'),
        atemp: column('atemp'),
        wtemp: column('wtemp'),
        marks: column('marks'),
        starts: answer.starts,
        startedAtMs: answer.startedAtMs,
        timeMs: column('time_ms') ?? undefined,
        highestPoint: answer.highestPoint ?? null,
        longestPause: answer.longestPause,
        totals: totalsOf(answer.totals),
        routes: answer.routes.map((route): PlannedRoute => ({
            name: route.name,
            distanceM: route.distanceM,
            lonlat: copy(route.lonlat),
        })),
        waypoints: answer.waypoints.map((waypoint): Waypoint => ({
            lon: waypoint.lon,
            lat: waypoint.lat,
            ele: waypoint.ele ?? null,
            name: waypoint.name ?? null,
            desc: waypoint.desc ?? null,
            sym: waypoint.sym ?? null,
        })),
        edit,
    };
}

/** The answer the module has now, as a result: the JSON is `length` bytes long. */
function answerOf(core: CoreExports, length: number): ParseResult {
    // The memory may have grown (and so been replaced) during the call: take the buffer now.
    const json = new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.tl_answer() >>> 0, length));
    const answer = JSON.parse(json) as Read | { ok: false; code: string };
    return answer.ok
        ? {
              ok: true,
              track: trackOf(answer, core.memory),
              suggestions: suggestionsOf(answer),
              moreSuggestions: answer.edit.moreSuggestions,
          }
        : { ok: false, code: answer.code };
}

/** The suggestions of an answer, with every change the trip cannot give (a key the core left out) as `null`. */
function suggestionsOf(answer: Read): Suggestion[] {
    return answer.edit.suggestions.map((suggestion) => ({
        ...suggestion,
        ascentChangeM: suggestion.ascentChangeM ?? null,
        descentChangeM: suggestion.descentChangeM ?? null,
    }));
}

/** What `openGpx` gives: the file as a result, and, for a file that can be edited, the session to do it with. */
export interface Opened {
    result: ParseResult;
    /** `null` for a recorded walk, a refused file or a core that did not start. */
    session: Session | null;
}

/**
 * Measures GPX bytes or recorded fixes with the compiled `module` and keeps a file's instance for editing. Never
 * rejects: a file the core refuses is its error code; a module that cannot start is `core_unavailable`;
 * one that traps on this file is `core_crashed`. The bytes are only read (the caller may have
 * transferred them in and not need them again). The caller closes the session when the file is let go.
 */
export async function openGpx(module: WebAssembly.Module, input: TripInput): Promise<Opened> {
    let core: CoreExports;
    try {
        const exports = (await WebAssembly.instantiate(module, {})).exports;
        // A module that does not have all of them is not the core this page was built for (a wrong or stale file
        // under the core's name): that is "could not start", not a crash on this file.
        if (
            !(exports.memory instanceof WebAssembly.Memory) ||
            !EXPORTED_FUNCTIONS.every((name) => typeof exports[name] === 'function') ||
            ('fixes' in input && typeof exports.tl_open_recorded !== 'function')
        ) {
            return { result: { ok: false, code: 'core_unavailable' }, session: null };
        }
        core = exports as unknown as CoreExports;
    } catch {
        return { result: { ok: false, code: 'core_unavailable' }, session: null };
    }
    try {
        // `>>> 0`: a `usize` of the 32-bit module arrives as a signed number, and an address above 2 GiB
        // would be negative. (The module cannot hold that much, but a length or pointer must never be.)
        const bytes = 'fixes' in input ? input.fixes : input;
        const pointer = core.tl_alloc(bytes.byteLength) >>> 0;
        new Uint8Array(core.memory.buffer, pointer, bytes.byteLength).set(new Uint8Array(bytes));
        const length =
            'fixes' in input
                ? core.tl_open_recorded(pointer, bytes.byteLength, input.nameLength)
                : core.tl_open(pointer, bytes.byteLength);
        const result = answerOf(core, length >>> 0);
        if (!result.ok || 'fixes' in input) {
            core.tl_close();
            return { result, session: null };
        }
        return { result, session: sessionOf(core, result.track.title) };
    } catch {
        // A panic is `unreachable` and running out of memory a failed grow: both surface here, and the
        // instance is not used again.
        return { result: { ok: false, code: 'core_crashed' }, session: null };
    }
}

/**
 * Opens the file in `bytes` and does the calls of `journal` on it: the trip as an earlier visit left it, with its
 * undo history. The result is the open file with its session, or why not: the code of what is wrong with the file
 * (it is read as any file is), `bad_journal` or `journal_refused` when the journal does not fit it (the instance is
 * closed), `newer_journal` for a command from a later editor, or `core_unavailable` and `core_crashed` as in `openGpx`.
 */
export async function restoreGpx(
    module: WebAssembly.Module,
    bytes: ArrayBuffer,
    journal: Float64Array,
): Promise<Opened> {
    const opened = await openGpx(module, bytes);
    if (!opened.session) return opened;
    const result = opened.session.replay(journal);
    if (!result.ok) {
        opened.session.close();
        return { result, session: null };
    }
    return { result, session: opened.session };
}

/** The session over an instance that has a file open. */
function sessionOf(core: CoreExports, originalTitle: string | null): Session {
    let open = true;
    function updated(length: number) {
        const result = answerOf(core, length >>> 0);
        if (result.ok && result.track.title !== originalTitle) result.track.edit.renamed = true;
        return result;
    }
    function send(calls: Float64Array, perform: CoreExports['tl_replay']) {
        const length = calls.byteLength;
        const pointer = core.tl_alloc(length) >>> 0;
        // Allocation can grow the memory. Read the buffer only after it returns.
        new Uint8Array(core.memory.buffer, pointer, length).set(new Uint8Array(calls.buffer, calls.byteOffset, length));
        return updated(perform(pointer, length));
    }
    return {
        edit(command) {
            if (!open) return { ok: false, code: 'no_file' };
            try {
                const journal = journalRecord(command);
                let result: ParseResult;
                if (command.op === 'gesture') result = send(journal.subarray(5), core.tl_gesture);
                else if (command.op === 'details' || command.op === 'waypoint') {
                    if (typeof core.tl_edit_text !== 'function') return { ok: false, code: 'core_unavailable' };
                    result = send(journal, core.tl_edit_text);
                } else result = updated(core.tl_edit(journal[0]!, journal[1]!, journal[2]!, journal[3]!, journal[4]!));
                return result.ok ? { ...result, journal } : result;
            } catch {
                open = false;
                return { ok: false, code: 'core_crashed' };
            }
        },
        replay(journal) {
            if (!open) return { ok: false, code: 'no_file' };
            try {
                return send(journal, core.tl_replay);
            } catch {
                open = false;
                return { ok: false, code: 'core_crashed' };
            }
        },
        exportGpx() {
            if (!open) return { ok: false, code: 'no_file' };
            try {
                const length = core.tl_export() >>> 0;
                if (length === 0) return { ok: false, code: 'no_file' };
                // Copied out (`slice`) for the same reason as the columns: the memory may be replaced,
                // and a copy can be transferred.
                const bytes = new Uint8Array(core.memory.buffer, core.tl_output() >>> 0, length).slice().buffer;
                // The copy is ours now: the module need not hold a file of up to twenty megabytes
                // for as long as the trip is open.
                core.tl_release_output();
                return { ok: true, bytes };
            } catch {
                open = false;
                return { ok: false, code: 'core_crashed' };
            }
        },
        close() {
            if (!open) return;
            open = false;
            core.tl_close();
        },
    };
}

/**
 * Reads the GPX file in `bytes` and lets the instance go: the result alone, for a caller that does not edit
 * (the same call as `openGpx`). Used by the tests, not by the page, which always opens a session.
 */
export async function readGpx(module: WebAssembly.Module, bytes: ArrayBuffer): Promise<ParseResult> {
    const { result, session } = await openGpx(module, bytes);
    session?.close();
    return result;
}
