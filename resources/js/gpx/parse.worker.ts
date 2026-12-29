// The parsing worker: GPX bytes in, a `Track` out, off the main thread, so a file of a hundred
// thousand points never freezes the page; and then the edits to that file, which are calls into the same
// WebAssembly instance, so an edit of a hundred thousand points does not freeze it either. The same goes for
// writing the trip out as GPX and for bringing a kept trip back. The track's columns, and a written file's
// bytes, leave by transfer, not by copy. `parser.ts` is its client and describes the messages. The
// WebAssembly module is fetched here, only once a file is on its way (see `parse.ts`).
import type { EditCommand, TripInput } from './core';
import { createReader } from './parse';
import { transferables } from './track';

/**
 * What the page sends: a file is about to be read (start fetching the module), the file itself, a file with the
 * journal of the edits made to it, an edit, or a request for the open trip as a GPX file.
 */
export type WorkerRequest =
    | { type: 'prepare' }
    | { type: 'parse'; id: number; bytes: TripInput }
    | { type: 'restore'; id: number; bytes: ArrayBuffer; journal: Float64Array }
    | { type: 'edit'; id: number; command: EditCommand }
    | { type: 'export'; id: number };

const reader = createReader();

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const message = event.data;
    if (message.type === 'prepare') {
        reader.prepare();
        return;
    }
    if (message.type === 'export') {
        const result = reader.exportGpx();
        self.postMessage({ id: message.id, result }, { transfer: result.ok ? [result.bytes] : [] });
        return;
    }
    if (message.type === 'edit') {
        const result = reader.edit(message.command);
        const transfer = result.ok ? [...transferables(result.track), result.journal.buffer as ArrayBuffer] : [];
        self.postMessage({ id: message.id, result }, { transfer });
        return;
    }
    const result =
        message.type === 'parse'
            ? await reader.read(message.bytes)
            : await reader.restore(message.bytes, message.journal);
    self.postMessage({ id: message.id, result }, { transfer: result.ok ? transferables(result.track) : [] });
};
