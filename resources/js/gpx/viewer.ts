// The state of the viewer: what is open, what is loading, what went wrong. One file in memory at
// a time, and nothing else: the viewer stores nothing itself. What outlives a reload is `saved.ts`'s, which
// listens to what happens here (`listen`) and is given a kept trip to open again (`restore`).
//
// Opening a file is: check its size, tell the parser a file is coming (which starts fetching the
// WebAssembly module while the file is being read), read it as bytes, read it with the core in the
// worker, keep the track. No step sends the file anywhere; the one request is the module, a static file
// of our own origin. The example trip is the other: it fetches a static file from our own origin too
// (a GET with nothing in it).
import { markRaw, shallowRef, type InjectionKey, type ShallowRef } from 'vue';
import { blankGpxBytes } from './blank';
import { MAX_FILE_BYTES, problemFor, WARNING_POINT_COUNT, type ProblemKind } from './problems';
import type { EditCommand, ParseResult, TripInput } from './core';
import type { Parser } from './parser';
import type { Suggestion, Track } from './track';

/** Take the pending fix for a blank route once. It never becomes part of the track or saved file. */
export const drawingStart: InjectionKey<() => Promise<import('../map/here').Place | null> | undefined> = Symbol();

/** Where the example trip is served: a static file of ours, the same for every language. */
export const EXAMPLE_URL = '/examples/trollstien.gpx';

/** What the page shows about the open file: nothing yet, a file being read, a track, or what went wrong. */
export type ViewerState =
    | { status: 'idle' }
    | { status: 'loading'; name: string }
    /**
     * `manyPoints`: more than `WARNING_POINT_COUNT` points, shown but possibly slow. `file` says which opening this
     * is: an edit gives the page a new `track` of the same file, so it keeps the number, and what belongs to the
     * file (the cursor, the selected point) is kept; opening a file again gives a new one.
     */
    | {
          status: 'ready';
          name: string;
          track: Track;
          /** Unmodified input bytes for an explicit original export, shared with the saved copy. */
          original?: ArrayBuffer;
          /** The runs of points that look like GPS spikes in `track` and have not been turned down (`gpx/core.ts`). */
          suggestions: Suggestion[];
          /** There are more spikes than `suggestions` holds: they appear as these are dealt with. */
          moreSuggestions: boolean;
          manyPoints: boolean;
          file: number;
      }
    | { status: 'error'; problem: ProblemKind };

/** What an edit came to: the trip is now the edited one, or it was refused (`code`) and is as it was. */
export type EditOutcome = { ok: true } | { ok: false; code: string };

/**
 * Where an open file came from: chosen or dropped by the visitor, a route they began to draw, the example trip, a trip kept
 * on the device, or a trip the server holds (the trip pages of `/turer/{uuid}` and `/t/{code}`, which keep nothing: they have no
 * editing). Only the first two are ever kept again (a drawn route from its first point: it starts from
 * the blank document, `blank.ts`).
 */
export type OpenedFrom = 'file' | 'drawn' | 'example' | 'saved' | 'server';

/**
 * What a listener is told. A new file starts loading (`loading`: whatever was open is gone, and so is the chance to
 * edit it); a file is shown, with the bytes it was read from (`opened`; `file` is the number the state carries); an
 * edit was made to it, which record to save, and whether anything remains to keep on this device.
 */
export type ViewerEvent =
    | { type: 'loading' }
    | { type: 'opened'; file: number; name: string; from: OpenedFrom; bytes: ArrayBuffer }
    | { type: 'edited'; file: number; command: EditCommand; journal: Float64Array; empty: boolean };

/** What opening a kept trip came to: it is shown, or this is the code of why not (the viewer is then idle). */
export type RestoreOutcome = { ok: true } | { ok: false; code: string };

/** The exported GPX bytes and the visitor's chosen name, or why there is no file. */
export type ExportOutcome = { ok: true; bytes: ArrayBuffer; name: string } | { ok: false; code: string };

/** The open trip with every edit asked for so far in it, for a file to be made of, or the code of why there is none. */
export type SettledTrip = { ok: true; track: Track; name: string } | { ok: false; code: 'no_file' | 'empty' };

/** The viewer's state and the ways to open a file; created once per page by `createViewer`. */
export interface Viewer {
    state: ShallowRef<ViewerState>;
    /** Calls `listener` for everything that happens to the open file from now on; returns the function that stops it. */
    listen: (listener: (event: ViewerEvent) => void) => () => void;
    /**
     * Opens a trip kept on the device: `bytes` is the file as it was opened then and `journal` the calls made to it
     * since (`journalRecord` in `journal-entry.ts`), which are done again so that the trip comes back with its undo history.
     * Shown as `name`. A trip that cannot be restored leaves the viewer idle and says why (`code`: what is wrong with the
     * file, `bad_journal`, `journal_refused`, `newer_journal`, or `core_unavailable` and `core_crashed` if the core failed).
     */
    restore: (name: string, bytes: ArrayBuffer, journal: Float64Array) => Promise<RestoreOutcome>;
    /** Writes the open trip as the bytes of a GPX file. */
    exportGpx: () => Promise<ExportOutcome>;
    /** The open trip once the edits being made are done. A change of file while waiting is `no_file`, no point `empty`. */
    settledTrip: () => Promise<SettledTrip>;
    /** Opens a file the visitor chose or dropped. */
    openFile: (file: File) => Promise<void>;
    /** Opens the example trip, called `name` on the page. */
    openExample: (name: string) => Promise<void>;
    /**
     * Starts a route to draw, called `name` on the page (and in the file it is exported as): an empty trip with no point, which
     * the first point drawn gives one. No file is read: it starts from the blank document (`blank.ts`).
     */
    openDrawing: (name: string) => Promise<void>;
    /**
     * Opens a trip the server holds, either as a GPX document or the owner's recorded fixes. No
     * fetch, original file or local history is needed here. The page owns any correction draft.
     */
    openServer: (name: string, bytes: TripInput) => Promise<void>;
    /**
     * Does an edit to the open file and, when it is made, shows the edited trip (`state` gets a new `track`). Edits
     * are done one after the other in the order asked, and one that was asked for a file that is no longer open
     * is dropped (it comes back as `no_file`). A core that stops while editing is the file's error, as in reading.
     */
    edit: (command: EditCommand) => Promise<EditOutcome>;
}

/** A viewer over `parser`; `fetchExample` reads the example trip's bytes (a test passes its own). */
export function createViewer(parser: Parser, fetchExample: () => Promise<ArrayBuffer> = defaultFetchExample): Viewer {
    const state = shallowRef<ViewerState>({ status: 'idle' });
    // Opening another file while one is loading: only the last answer counts.
    let latest = 0;
    const listeners = new Set<(event: ViewerEvent) => void>();
    /** Tells the listeners; one that throws must not stop the viewer or the others. */
    function emit(event: ViewerEvent) {
        for (const listener of listeners) {
            try {
                listener(event);
            } catch {
                // The listener's business.
            }
        }
    }

    /** Shows `result` as file number `mine`; true when it is a trip now. */
    function show(mine: number, name: string, from: OpenedFrom, bytes: ArrayBuffer, result: ParseResult): boolean {
        if (!result.ok) {
            state.value = { status: 'error', problem: problemFor(result.code) };
            return false;
        }
        state.value = {
            status: 'ready',
            name,
            // The track's columns are big and never change: no reactive proxy over them.
            track: markRaw(result.track),
            original: from === 'server' || result.track.edit.drawn ? undefined : bytes,
            suggestions: result.suggestions,
            moreSuggestions: result.moreSuggestions,
            manyPoints: result.track.pointCount > WARNING_POINT_COUNT,
            file: mine,
        };
        emit({ type: 'opened', file: mine, name, from, bytes });
        return true;
    }

    async function open(name: string, from: OpenedFrom, read: () => Promise<TripInput>, failure: ProblemKind) {
        const mine = ++latest;
        state.value = { status: 'loading', name };
        emit({ type: 'loading' });
        // The module's request goes out now, while the file is read.
        parser.prepare();
        let bytes: TripInput;
        try {
            bytes = await read();
        } catch {
            if (mine === latest) state.value = { status: 'error', problem: failure };
            return;
        }
        // Another file was chosen while this one was being read: do not hand a big file to the worker for nothing.
        if (mine !== latest) return;
        let result: ParseResult;
        try {
            result = await parser.parse(bytes);
        } catch {
            // The parser promises to resolve, but a visitor must never be left on "loading" if it does not.
            if (mine === latest) state.value = { status: 'error', problem: 'unreadable' };
            return;
        }
        if (mine !== latest) return;
        show(mine, name, from, 'fixes' in bytes ? bytes.fixes : bytes, result);
    }

    // Edits wait for each other: the core does one at a time, and the page must show them in the order they were made.
    let editing: Promise<unknown> = Promise.resolve();

    async function applyEdit(command: EditCommand): Promise<EditOutcome> {
        const before = state.value;
        if (before.status !== 'ready') return { ok: false, code: 'no_file' };
        let result: Awaited<ReturnType<Parser['edit']>>;
        try {
            result = await parser.edit(command);
        } catch {
            return { ok: false, code: 'no_file' };
        }
        const now = state.value;
        // Another file was opened meanwhile: this answer is about the one before.
        if (now.status !== 'ready' || now.file !== before.file) return { ok: false, code: 'no_file' };
        if (!result.ok) {
            // The working copy is gone with the core that held it: what is shown can no longer be edited, so say so.
            if (result.code === 'core_crashed') state.value = { status: 'error', problem: 'core_crashed' };
            return { ok: false, code: result.code };
        }
        const { track, journal } = result;
        const empty = !(track.pointCount || track.waypoints.length || track.title || track.description);
        emit({ type: 'edited', file: now.file, command, journal, empty });
        state.value = {
            ...now,
            // Turning a suggestion down changes the suggestions and not the trip: the same track object stays,
            // so the map and the graphs, which draw again for a new one, are not asked to.
            track: command.op === 'reject' ? now.track : markRaw(result.track),
            suggestions: result.suggestions,
            moreSuggestions: result.moreSuggestions,
            manyPoints: result.track.pointCount > WARNING_POINT_COUNT,
        };
        return { ok: true };
    }

    async function settledTrip(): Promise<SettledTrip> {
        if (state.value.status !== 'ready') return { ok: false, code: 'no_file' };
        // A change of file is "no file": nothing of the new one is handed out as this one.
        const mine = latest;
        // After the edits made so far: they are queued, and the trip is read once they are done.
        await editing;
        if (mine !== latest || state.value.status !== 'ready') return { ok: false, code: 'no_file' };
        const { track, name } = state.value;
        if (!track.pointCount && !track.waypoints.length) return { ok: false, code: 'empty' };
        return { ok: true, track, name: track.edit.renamed && track.title ? track.title : name };
    }

    return {
        state,
        async openFile(file) {
            // The core's own size limit runs only after the file is in memory: look first.
            if (file.size > MAX_FILE_BYTES) {
                latest++;
                state.value = { status: 'error', problem: 'too_large' };
                emit({ type: 'loading' });
                return;
            }
            await open(file.name, 'file', () => file.arrayBuffer(), 'unreadable');
        },
        openExample: (name) => open(name, 'example', fetchExample, 'example_failed'),
        openDrawing: (name) => open(name, 'drawn', async () => blankGpxBytes(), 'unreadable'),
        openServer: (name, bytes) => open(name, 'server', async () => bytes, 'unreadable'),
        listen(listener) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        async restore(name, bytes, journal) {
            const mine = ++latest;
            state.value = { status: 'loading', name };
            emit({ type: 'loading' });
            parser.prepare();
            let result: ParseResult;
            try {
                result = await parser.restore(bytes, journal);
            } catch {
                result = { ok: false, code: 'core_unavailable' };
            }
            if (mine !== latest) return { ok: false, code: 'superseded' };
            if (!result.ok) {
                // Nothing is shown: the visitor is told in the place the kept trip was offered, not in the viewer's error.
                state.value = { status: 'idle' };
                return { ok: false, code: result.code };
            }
            show(mine, name, 'saved', bytes, result);
            return { ok: true };
        },
        settledTrip,
        async exportGpx() {
            // The file this export is of: another opened while it waits would be written under this one's name.
            const mine = latest;
            const trip = await settledTrip();
            if (!trip.ok) return trip;
            const { name } = trip;
            let result: Awaited<ReturnType<Parser['exportGpx']>>;
            try {
                result = await parser.exportGpx();
            } catch {
                return { ok: false, code: 'no_file' };
            }
            if (mine !== latest) return { ok: false, code: 'no_file' };
            if (!result.ok) {
                if (result.code === 'core_crashed') state.value = { status: 'error', problem: 'core_crashed' };
                return { ok: false, code: result.code };
            }
            return { ok: true, bytes: result.bytes, name };
        },
        edit(command) {
            const outcome = editing.then(() => applyEdit(command));
            editing = outcome;
            return outcome;
        },
    };
}

async function defaultFetchExample(): Promise<ArrayBuffer> {
    const response = await fetch(EXAMPLE_URL);
    if (!response.ok) throw new Error(`the example answered ${response.status}`);
    return response.arrayBuffer();
}
