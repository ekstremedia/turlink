// The page's side of the parsing worker.
//
// The worker's script is requested the moment the page is up (`warm`), so that choosing a file does not
// wait for it. The WebAssembly module is NOT: it is fetched only when a file is opened (`prepare`, which
// the viewer calls the moment a file is chosen, in parallel with reading it). So the page asks for one
// file of its own at that moment, once, and nothing about the file's content ever leaves the device;
// a visitor who only looks never downloads the module. That is a deliberate trade of one small
// request at first use against a download on every visit; `tests/browser/viewer.spec.ts` pins it.
//
// If the worker cannot run (no `Worker`, the script failed to load), the same reader runs on the main
// thread. Its chunk starts loading at warm-up, not when a file is opened. If even that chunk cannot be
// fetched, the visitor gets an "unreadable" answer, never a page stuck loading.
import type { EditCommand, EditResult, ExportResult, ParseResult, TripInput } from './core';
import type { Reader } from './parse';
import type { WorkerRequest } from './parse.worker';

/** Reads GPX bytes or saved fixes into a track without blocking the page. */
export interface Parser {
    /** Starts the worker if it is not running, so the first file does not wait for it. Fetches no module. */
    warm: () => void;
    /** A file has been chosen and is being read: starts fetching the WebAssembly module, if it has not been. */
    prepare: () => void;
    /** Reads `bytes`. Always resolves: a failure to read (or to start the core) is a result with a `code`. */
    parse: (bytes: TripInput) => Promise<ParseResult>;
    /**
     * Reads `bytes` and then does the calls of `journal` (`journalRecord` in `journal-entry.ts`) to the trip: a
     * file edited on an earlier visit, with its undo history. Resolves like `parse`; a journal that does not fit the file
     * is the code `bad_journal` or `journal_refused`.
     */
    restore: (bytes: ArrayBuffer, journal: Float64Array) => Promise<ParseResult>;
    /**
     * The open trip as a GPX file's bytes, made where the trip is (the worker, or the page if there is none). Always
     * resolves; `no_file` when none is open, `core_crashed` when the worker died with the trip in it.
     */
    exportGpx: () => Promise<ExportResult>;
    /**
     * Does an edit to the file read last, in the same place it was read (the worker, or the page if there is none), where
     * its working copy and history are kept. Always resolves; a refused edit is a result with a `code` and changes nothing.
     */
    edit: (command: EditCommand) => Promise<EditResult>;
    /** Stops the worker, for when the page goes away. Whatever was still waiting is answered "unreadable". */
    dispose: () => void;
}

interface Pending {
    /** What to do on the main thread if the worker cannot: read the same file (and restore the same edits) there. */
    here: (reader: Reader) => Promise<ParseResult>;
    resolve: (result: ParseResult) => void;
}

/** Starts the real worker. Vite turns the `new URL` into the worker's own hashed file. */
function spawnWorker(): Worker {
    return new Worker(new URL('./parse.worker.ts', import.meta.url), { type: 'module' });
}

/** A parser over `spawn`, which makes the worker (a test passes a fake). */
export function createParser(spawn: () => Worker = spawnWorker): Parser {
    let worker: Worker | null = null;
    let broken = typeof Worker === 'undefined';
    let nextId = 0;
    const pending = new Map<number, Pending>();
    // Edits waiting for the worker. If it dies, the open file's working copy goes with it, and each is told so.
    const editing = new Map<number, (result: EditResult) => void>();
    // Trips waiting to be written out, in the worker.
    const exporting = new Map<number, (result: ExportResult) => void>();
    // Whether the open file's working copy is in the worker. If the worker dies while this is so (even with no edit
    // waiting), the copy is lost, and the next edit says so: the main-thread reader never had that file.
    let copyInWorker = false;
    let copyLost = false;
    // The main-thread reader, once asked for. The promise is kept so it is fetched at most once, unless the fetch failed.
    let here: Promise<Reader> | null = null;

    /** Starts fetching the fallback chunk, if it has not been started. Never rejects by itself. */
    function loadHere() {
        if (!here) {
            here = import('./parse').then((module) => module.createReader());
            // The rejection is handled where the promise is awaited. Here it is forgotten, so that the next file asks for
            // the chunk again; a preload nobody awaits yet is not reported as unhandled either.
            here.catch(() => (here = null));
        }
        return here;
    }

    /** The fallback: read on the main thread. A chunk that will not load is an unreadable file, not a hang. */
    async function parseHere(read: Pending['here']): Promise<ParseResult> {
        try {
            const result = await read(await loadHere());
            // A file read here is the open one now, with its working copy: whatever was lost with the worker is replaced.
            copyLost = false;
            return result;
        } catch {
            return { ok: false, code: 'unreadable' };
        }
    }

    /** The worker has died or never came up: everything waiting, and everything after, runs here. */
    function giveUp() {
        broken = true;
        worker?.terminate();
        worker = null;
        copyLost = copyInWorker;
        copyInWorker = false;
        void loadHere();
        const waiting = [...pending.values()];
        pending.clear();
        for (const { here, resolve } of waiting) void parseHere(here).then(resolve);
        // What an edit was to be made to died with the worker: the file would have to be opened again.
        const unedited = [...editing.values()];
        editing.clear();
        for (const resolve of unedited) resolve({ ok: false, code: 'core_crashed' });
        const unwritten = [...exporting.values()];
        exporting.clear();
        for (const resolve of unwritten) resolve({ ok: false, code: 'core_crashed' });
    }

    /** An edit on the main thread, where the fallback reader holds the open file. */
    async function editHere(command: EditCommand): Promise<EditResult> {
        try {
            return (await loadHere()).edit(command);
        } catch {
            return { ok: false, code: 'no_file' };
        }
    }

    /** The open trip as GPX, made on the main thread, where the fallback reader holds it. */
    async function exportHere(): Promise<ExportResult> {
        try {
            return (await loadHere()).exportGpx();
        } catch {
            return { ok: false, code: 'no_file' };
        }
    }

    function start(): Worker | null {
        if (broken) return null;
        if (worker) return worker;
        try {
            worker = spawn();
        } catch {
            giveUp();
            return null;
        }
        worker.onmessage = (event: MessageEvent<{ id: number; result: ParseResult | ExportResult }>) => {
            const { id } = event.data;
            const written = exporting.get(id);
            if (written) {
                exporting.delete(id);
                written(event.data.result as ExportResult);
                return;
            }
            const result = event.data.result as ParseResult;
            const done = pending.get(id);
            pending.delete(id);
            if (done) {
                // The newest file read owns the working copy; one that failed to open leaves none.
                copyInWorker = result.ok;
                copyLost = false;
            }
            done?.resolve(result);
            const edited = editing.get(id);
            editing.delete(id);
            edited?.(result as EditResult);
        };
        worker.onerror = (event) => {
            event.preventDefault();
            giveUp();
        };
        return worker;
    }

    const send = (running: Worker, request: WorkerRequest) => running.postMessage(request);

    return {
        warm() {
            start();
            // No worker on this browser at all: fetch the fallback chunk now, so opening a file does not wait for it.
            if (broken) void loadHere();
        },
        prepare() {
            const running = start();
            if (running) send(running, { type: 'prepare' });
            else
                void loadHere().then(
                    (reader) => reader.prepare(),
                    () => {},
                );
        },
        parse(bytes) {
            const here = (reader: Reader) => reader.read(bytes);
            const running = start();
            if (!running) return parseHere(here);
            return new Promise((resolve) => {
                const id = nextId++;
                // Sent as a copy, not transferred: if the worker's script cannot be loaded the file is still here to
                // be read on the main thread, and a copy of a few megabytes is a few milliseconds.
                pending.set(id, { here, resolve });
                send(running, { type: 'parse', id, bytes });
            });
        },
        restore(bytes, journal) {
            const here = (reader: Reader) => reader.restore(bytes, journal);
            const running = start();
            if (!running) return parseHere(here);
            return new Promise((resolve) => {
                const id = nextId++;
                pending.set(id, { here, resolve });
                send(running, { type: 'restore', id, bytes, journal });
            });
        },
        edit(command) {
            const running = start();
            if (!running) return copyLost ? Promise.resolve({ ok: false, code: 'core_crashed' }) : editHere(command);
            return new Promise((resolve) => {
                const id = nextId++;
                editing.set(id, resolve);
                send(running, { type: 'edit', id, command });
            });
        },
        exportGpx() {
            const running = start();
            if (!running) return copyLost ? Promise.resolve({ ok: false, code: 'core_crashed' }) : exportHere();
            return new Promise((resolve) => {
                const id = nextId++;
                exporting.set(id, resolve);
                send(running, { type: 'export', id });
            });
        },
        dispose() {
            broken = true;
            worker?.terminate();
            worker = null;
            copyInWorker = false;
            copyLost = false;
            const waiting = [...pending.values()];
            pending.clear();
            for (const { resolve } of waiting) resolve({ ok: false, code: 'unreadable' });
            const unedited = [...editing.values()];
            editing.clear();
            for (const resolve of unedited) resolve({ ok: false, code: 'no_file' });
            const unwritten = [...exporting.values()];
            exporting.clear();
            for (const resolve of unwritten) resolve({ ok: false, code: 'no_file' });
        },
    };
}
