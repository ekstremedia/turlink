// GPX bytes to a `Track`, and edits to it: the whole of what the parsing worker does, as a plain object.
//
// The WebAssembly module is fetched once per page, and only when a file is opened (`prepare`, called
// the moment one is chosen, so the request runs while the file is still being read from disk). Until
// then the page has asked the network for nothing for it: a visitor who never opens a file never
// downloads the module. The request is for a static file of our own origin and carries nothing: the
// file never goes anywhere. If the request fails the visitor is told so, and the next file tries again.
//
// The reader keeps the instance of the file that is open, for as long as it is: the working copy and its
// undo history live in the module's memory (`gpx/core.ts`), and an edit is a call into it. Opening
// another file lets the old instance go first, so there is never more than one file in memory. A file kept
// on the device from an earlier visit is opened the same way and then given its journal of edits (`restore`);
// the open trip can be written out as a GPX file (`exportGpx`), which asks the module and nothing else.
import {
    loadCore,
    openGpx,
    restoreGpx,
    type EditCommand,
    type EditResult,
    type ExportResult,
    type Opened,
    type ParseResult,
    type Session,
    type TripInput,
} from './core';
import { coreUrl } from './core-url';

/** Reads GPX files with the WebAssembly core, fetching it at first use, and edits the one that is open. */
export interface Reader {
    /** Starts fetching the module if it has not been (a file is about to be read). Never throws. */
    prepare(): void;
    /** Reads `bytes`; the file that was open before is let go. Always resolves: a file, or the code of what was wrong. */
    read(bytes: TripInput): Promise<ParseResult>;
    /** Reads `bytes` and does the calls of `journal` on the trip, as `read` does for a file: the trip of an earlier visit. */
    restore(bytes: ArrayBuffer, journal: Float64Array): Promise<ParseResult>;
    /** Does an edit to the open file. A result with a code (`no_file` when none is open) never changes anything. */
    edit(command: EditCommand): EditResult;
    /** The open trip as a GPX file. A result with a code (`no_file` when none is open) never changes anything. */
    exportGpx(): ExportResult;
}

/** A reader that fetches the module from `url` (a test passes its own address and `fetch`). */
export function createReader(url: string = coreUrl, fetchBytes: typeof fetch = fetch): Reader {
    let module: Promise<WebAssembly.Module> | null = null;
    let session: Session | null = null;
    // Files can be read at the same time (the visitor chose another while one was on its way): the one
    // asked for last is the open file, whichever is finished first.
    let latest = 0;

    function load(): Promise<WebAssembly.Module> {
        module ??= loadCore(url, fetchBytes);
        return module;
    }

    /** Opens a file the way `open` says, as the newest one: the old instance goes first, the newest answer wins. */
    async function take(open: (module: WebAssembly.Module) => Promise<Opened>): Promise<ParseResult> {
        const mine = ++latest;
        session?.close();
        session = null;
        const loading = load();
        try {
            const opened = await open(await loading);
            if (mine === latest) session = opened.session;
            else opened.session?.close();
            return opened.result;
        } catch {
            // Forgotten only now that the file that wanted it has been told: the next file tries again.
            if (module === loading) module = null;
            return { ok: false, code: 'core_unavailable' };
        }
    }

    return {
        prepare() {
            // The failure is reported by `read`, which awaits the same promise; this only keeps it from being unhandled.
            load().catch(() => {});
        },
        read: (bytes) => take((ready) => openGpx(ready, bytes)),
        restore: (bytes, journal) => take((ready) => restoreGpx(ready, bytes, journal)),
        edit(command) {
            return session ? session.edit(command) : { ok: false, code: 'no_file' };
        },
        exportGpx() {
            return session ? session.exportGpx() : { ok: false, code: 'no_file' };
        },
    };
}

export type { EditCommand, EditResult, ExportResult, ParseResult };
