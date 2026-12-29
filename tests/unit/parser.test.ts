// The page's side of the worker: messages out, answers in, and the fallback when the worker cannot run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { EditCommand, EditResult, ParseResult } from '../../resources/js/gpx/core';
import type { WorkerRequest } from '../../resources/js/gpx/parse.worker';

// The main-thread fallback loads `./parse` on demand; here it is a stand-in.
const PARSE = '../../resources/js/gpx/parse';

/** The bytes of a text, as the page hands them to the parser. */
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const textOf = (data: ArrayBuffer) => new TextDecoder().decode(data);

/** What the fallback records, per test. */
interface Calls {
    prepared: number;
    chunks: number;
}

/** What the fallback chunk is, per test: a reader that answers `here:<text>`, or a chunk that fails to load. */
const standIn = (calls: Calls) => ({
    createReader: () => ({
        prepare: () => void calls.prepared++,
        read: async (data: ArrayBuffer): Promise<ParseResult> => ({ ok: false, code: `here:${textOf(data)}` }),
        restore: async (data: ArrayBuffer, journal: Float64Array): Promise<ParseResult> => ({
            ok: false,
            code: `here:${textOf(data)}+${journal.length / 4}`,
        }),
        edit: (command: EditCommand): EditResult => ({ ok: false, code: `here:${command.op}` }),
        exportGpx: () => ({ ok: false, code: 'here:export' }),
    }),
});

/**
 * A fresh `createParser` over a fallback chunk made by `chunk`, and what the chunk was asked. The module
 * registry is reset so each test gets a chunk that has not been loaded yet.
 */
async function parserModule(chunk: (calls: Calls) => object = standIn) {
    vi.resetModules();
    const calls: Calls = { prepared: 0, chunks: 0 };
    vi.doMock(PARSE, () => {
        calls.chunks++;
        return chunk(calls);
    });
    const { createParser } = await import('../../resources/js/gpx/parser');
    return { createParser, loads: calls, calls };
}

/** The part of a Worker the parser uses, driven by the test. */
class FakeWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    posted: WorkerRequest[] = [];
    terminated = false;
    postMessage(message: WorkerRequest) {
        this.posted.push(message);
    }
    terminate() {
        this.terminated = true;
    }
    /** The files posted, as text, in order. */
    get files() {
        return this.posted.flatMap((message) =>
            message.type === 'parse' && !('fixes' in message.bytes) ? [textOf(message.bytes)] : [],
        );
    }
    /** The ids of the files posted. */
    get ids() {
        return this.posted.flatMap((message) => (message.type === 'parse' ? [message.id] : []));
    }
    /** The edits posted: their ids and commands. */
    get edits() {
        return this.posted.flatMap((message) =>
            message.type === 'edit' ? [{ id: message.id, command: message.command }] : [],
        );
    }
    answer(id: number, result: ParseResult | { ok: true; bytes: ArrayBuffer; name?: string }) {
        this.onmessage?.({ data: { id, result } } as MessageEvent);
    }
    /** The kept trips posted, with their journals, and the export requests. */
    get restores() {
        return this.posted.flatMap((message) =>
            message.type === 'restore'
                ? [{ id: message.id, file: textOf(message.bytes), journal: [...message.journal] }]
                : [],
        );
    }
    get exports() {
        return this.posted.flatMap((message) => (message.type === 'export' ? [message.id] : []));
    }
    fail() {
        this.onerror?.({ preventDefault() {} } as ErrorEvent);
    }
}

const asWorker = (worker: FakeWorker) => worker as unknown as Worker;

describe('createParser', () => {
    // jsdom has no Workers; the parser checks for the constructor before it tries one.
    beforeEach(() => void vi.stubGlobal('Worker', FakeWorker));
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.doUnmock(PARSE);
    });

    it('starts the worker on warm-up, once, and not before, and asks it for no module', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const spawn = vi.fn(() => asWorker(worker));
        const parser = createParser(spawn);
        expect(spawn).not.toHaveBeenCalled();

        parser.warm();
        parser.warm();

        expect(spawn).toHaveBeenCalledTimes(1);
        // Warming loads the worker's script only: the WebAssembly module waits for a file.
        expect(worker.posted).toEqual([]);
    });

    it('tells the worker a file is on its way, so it fetches the module while the file is read', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));

        parser.prepare();

        expect(worker.posted).toEqual([{ type: 'prepare' }]);
    });

    it('posts a walk with its binary format and UTF-8 name boundary intact', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const packed = { fixes: new ArrayBuffer(45), nameLength: 5 };
        const opening = parser.parse(packed);
        const id = worker.ids[0]!;
        expect(worker.posted).toEqual([{ type: 'parse', bytes: packed, id }]);
        worker.answer(id, { ok: false, code: 'unreadable' });
        expect(await opening).toEqual({ ok: false, code: 'unreadable' });
    });

    it('posts the bytes and resolves with the answer for that message', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));

        const first = parser.parse(bytes('one'));
        const second = parser.parse(bytes('two'));
        expect(worker.files).toEqual(['one', 'two']);
        // Answered out of order: each caller still gets its own.
        worker.answer(worker.ids[1]!, { ok: false, code: 'b' });
        worker.answer(worker.ids[0]!, { ok: false, code: 'a' });

        expect(await first).toEqual({ ok: false, code: 'a' });
        expect(await second).toEqual({ ok: false, code: 'b' });
    });

    it('sends a copy of the bytes, so the file is still here to read if the worker dies', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const spawnedWith: unknown[] = [];
        const parser = createParser(() => {
            spawnedWith.push('spawned');
            return asWorker(worker);
        });
        const data = bytes('keep me');
        // A real Worker would clone; `postMessage` here is the stand-in and gets no transfer list.
        const post = vi.spyOn(worker, 'postMessage');

        void parser.parse(data);

        expect(post).toHaveBeenCalledTimes(1);
        expect(post.mock.calls[0]!.length).toBe(1);
        expect(data.byteLength).toBe(7);
    });

    it('reads on the main thread, with the same reader, when the worker dies', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const spawn = vi.fn(() => asWorker(worker));
        const parser = createParser(spawn);

        const waiting = parser.parse(bytes('waiting'));
        worker.fail();

        // What was waiting is answered here, and so is what comes after, without another worker.
        expect(await waiting).toEqual({ ok: false, code: 'here:waiting' });
        expect(worker.terminated).toBe(true);
        expect(await parser.parse(bytes('later'))).toEqual({ ok: false, code: 'here:later' });
        expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('reads on the main thread when a worker cannot even be created', async () => {
        const { createParser } = await parserModule();
        const parser = createParser(() => {
            throw new Error('no workers here');
        });

        expect(await parser.parse(bytes('text'))).toEqual({ ok: false, code: 'here:text' });
    });

    it('reads on the main thread in a browser without workers, and never tries one', async () => {
        vi.unstubAllGlobals();
        const { createParser } = await parserModule();
        const spawn = vi.fn();
        const parser = createParser(spawn);

        parser.warm();

        expect(await parser.parse(bytes('text'))).toEqual({ ok: false, code: 'here:text' });
        expect(spawn).not.toHaveBeenCalled();
    });

    it('prepares the main-thread reader too, when that is where the file will be read', async () => {
        vi.unstubAllGlobals();
        const { createParser, calls } = await parserModule();

        createParser(vi.fn()).prepare();

        await vi.waitFor(() => expect(calls.prepared).toBe(1));
    });
});

describe('edit', () => {
    beforeEach(() => void vi.stubGlobal('Worker', FakeWorker));
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.doUnmock(PARSE);
    });

    it('asks the worker, which holds the file, and resolves with its answer for that message', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const file = parser.parse(bytes('one'));
        worker.answer(worker.ids[0]!, { ok: false, code: 'opened' });
        await file;

        const first = parser.edit({ op: 'delete', at: 3 });
        const second = parser.edit({ op: 'undo' });
        expect(worker.edits.map((edit) => edit.command)).toEqual([{ op: 'delete', at: 3 }, { op: 'undo' }]);
        // Ids are not shared with the files': an answer is for the message it came in answer to.
        expect(new Set([...worker.ids, ...worker.edits.map((edit) => edit.id)]).size).toBe(3);
        worker.answer(worker.edits[1]!.id, { ok: false, code: 'b' });
        worker.answer(worker.edits[0]!.id, { ok: false, code: 'a' });

        expect(await first).toEqual({ ok: false, code: 'a' });
        expect(await second).toEqual({ ok: false, code: 'b' });
    });

    it('tells an edit waiting on a worker that dies that the core stopped: its copy of the file went with it', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const waiting = parser.edit({ op: 'undo' });

        worker.fail();

        expect(await waiting).toEqual({ ok: false, code: 'core_crashed' });
    });

    it('says the core stopped to an edit made after the worker died while idle: the file it held is gone', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const file = parser.parse(bytes('one'));
        worker.answer(worker.ids[0]!, { ok: true } as ParseResult);
        await file;

        worker.fail();

        // Not `no_file` from a reader that never had the file: the page shows the error state for the crash.
        expect(await parser.edit({ op: 'delete', at: 1 })).toEqual({ ok: false, code: 'core_crashed' });
        expect(await parser.edit({ op: 'undo' })).toEqual({ ok: false, code: 'core_crashed' });
    });

    it('edits on the main thread again once a file has been opened there after the worker died', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const file = parser.parse(bytes('one'));
        worker.answer(worker.ids[0]!, { ok: true } as ParseResult);
        await file;
        worker.fail();
        expect(await parser.edit({ op: 'undo' })).toEqual({ ok: false, code: 'core_crashed' });

        await parser.parse(bytes('two'));

        expect(await parser.edit({ op: 'delete', at: 1 })).toEqual({ ok: false, code: 'here:delete' });
    });

    it('does not call a file that never opened a lost copy: a failed open leaves nothing to lose', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const file = parser.parse(bytes('one'));
        worker.answer(worker.ids[0]!, { ok: false, code: 'unreadable' });
        await file;

        worker.fail();

        expect(await parser.edit({ op: 'undo' })).toEqual({ ok: false, code: 'here:undo' });
    });

    it('edits on the main thread, with the same reader, when there is no worker', async () => {
        vi.unstubAllGlobals();
        const { createParser } = await parserModule();
        const parser = createParser(vi.fn());

        expect(await parser.edit({ op: 'delete', at: 1 })).toEqual({ ok: false, code: 'here:delete' });
    });

    it('says no file is open when the main-thread reader cannot be had', async () => {
        vi.unstubAllGlobals();
        const { createParser } = await parserModule(() => {
            throw new Error('chunk gone');
        });

        expect(await createParser(vi.fn()).edit({ op: 'undo' })).toEqual({ ok: false, code: 'no_file' });
    });

    it('answers what was waiting when the page goes away, so nothing hangs', async () => {
        const { createParser } = await parserModule();
        const parser = createParser(() => asWorker(new FakeWorker()));
        const waiting = parser.edit({ op: 'undo' });

        parser.dispose();

        expect(await waiting).toEqual({ ok: false, code: 'no_file' });
    });
});

describe('restore and export', () => {
    beforeEach(() => void vi.stubGlobal('Worker', FakeWorker));
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.doUnmock(PARSE);
    });

    it('posts a kept trip with its journal, as a file is posted, and resolves with the answer to that message', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));

        const kept = parser.restore(bytes('kept'), Float64Array.of(4, 5, 0, 0, 7, 0, 0, 0));

        expect(worker.restores).toEqual([{ id: expect.any(Number), file: 'kept', journal: [4, 5, 0, 0, 7, 0, 0, 0] }]);
        worker.answer(worker.restores[0]!.id, { ok: false, code: 'restored' });
        expect(await kept).toEqual({ ok: false, code: 'restored' });
    });

    it('restores on the main thread, with the same reader, when there is no worker', async () => {
        vi.unstubAllGlobals();
        const { createParser } = await parserModule();

        expect(await createParser(vi.fn()).restore(bytes('kept'), Float64Array.of(4, 5, 0, 0))).toEqual({
            ok: false,
            code: 'here:kept+1',
        });
    });

    it('restores on the main thread when the worker dies with the trip waiting: its file and journal are still here', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const kept = parser.restore(bytes('kept'), Float64Array.of(4, 5, 0, 0));

        worker.fail();

        expect(await kept).toEqual({ ok: false, code: 'here:kept+1' });
    });

    it('asks the worker, which holds the trip, for the file, and resolves with the bytes it sends', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const file = parser.parse(bytes('one'));
        worker.answer(worker.ids[0]!, { ok: true } as ParseResult);
        await file;

        const written = parser.exportGpx();
        expect(worker.exports).toHaveLength(1);
        // The ids of exports are not the files' or the edits'.
        expect(new Set([...worker.ids, ...worker.exports]).size).toBe(2);
        const result = { ok: true as const, bytes: bytes('<gpx/>') };
        worker.answer(worker.exports[0]!, result);

        expect(await written).toBe(result);
    });

    it('says the core stopped to an export waiting on a worker that dies, and after it', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const file = parser.parse(bytes('one'));
        worker.answer(worker.ids[0]!, { ok: true } as ParseResult);
        await file;
        const waiting = parser.exportGpx();

        worker.fail();

        expect(await waiting).toEqual({ ok: false, code: 'core_crashed' });
        expect(await parser.exportGpx()).toEqual({ ok: false, code: 'core_crashed' });
    });

    it('exports on the main thread, with the same reader, when there is no worker', async () => {
        vi.unstubAllGlobals();
        const { createParser } = await parserModule();

        expect(await createParser(vi.fn()).exportGpx()).toEqual({ ok: false, code: 'here:export' });
    });

    it('says no file is open when the main-thread reader cannot be had', async () => {
        vi.unstubAllGlobals();
        const { createParser } = await parserModule(() => {
            throw new Error('chunk gone');
        });

        expect(await createParser(vi.fn()).exportGpx()).toEqual({ ok: false, code: 'no_file' });
    });

    it('answers an export that was waiting when the page goes away, so nothing hangs', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        const waiting = parser.exportGpx();

        parser.dispose();

        expect(await waiting).toEqual({ ok: false, code: 'no_file' });
    });
});

describe('the fallback is fetched before a file needs it', () => {
    beforeEach(() => void vi.stubGlobal('Worker', FakeWorker));
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.doUnmock(PARSE);
    });

    it('starts loading the moment the worker dies, not when a file is opened', async () => {
        const { createParser, loads } = await parserModule();
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));
        parser.warm();
        expect(loads.chunks).toBe(0);

        worker.fail();
        await vi.waitFor(() => expect(loads.chunks).toBe(1));

        // Opening a file afterwards needs no second fetch.
        await parser.parse(bytes('later'));
        expect(loads.chunks).toBe(1);
    });

    it('starts loading at warm-up when there are no workers at all', async () => {
        vi.unstubAllGlobals();
        const { createParser, loads } = await parserModule();

        createParser(vi.fn()).warm();

        await vi.waitFor(() => expect(loads.chunks).toBe(1));
    });

    it('starts loading when the worker cannot be created', async () => {
        const { createParser, loads } = await parserModule();

        createParser(() => {
            throw new Error('blocked');
        }).warm();

        await vi.waitFor(() => expect(loads.chunks).toBe(1));
    });
});

describe('when the fallback cannot be loaded either', () => {
    beforeEach(() => void vi.stubGlobal('Worker', FakeWorker));
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.doUnmock(PARSE);
    });

    // Not "unreadable": nobody has read the file, and a kept trip is deleted when it cannot be read (`saved.ts`).
    const unavailable = { ok: false, code: 'core_unavailable' };
    const failing = () => {
        throw new Error('chunk failed to load');
    };

    it('tells a file and a kept trip that were waiting on the dead worker that the core could not start', async () => {
        const { createParser } = await parserModule(failing);
        const worker = new FakeWorker();
        const parser = createParser(() => asWorker(worker));

        const waiting = parser.parse(bytes('waiting'));
        const kept = parser.restore(bytes('kept'), Float64Array.of(4, 5, 0, 0));
        worker.fail();

        expect(await waiting).toEqual(unavailable);
        expect(await kept).toEqual(unavailable);
    });

    it('says the same to a file opened afterwards, never a rejection', async () => {
        const { createParser } = await parserModule(failing);
        const parser = createParser(() => {
            throw new Error('no workers here');
        });

        await expect(parser.parse(bytes('text'))).resolves.toEqual(unavailable);
        await expect(parser.restore(bytes('kept'), Float64Array.of(4, 5, 0, 0))).resolves.toEqual(unavailable);
    });

    it('starts a new worker for the next file, because a browser may remember that the chunk failed', async () => {
        const { createParser, loads } = await parserModule(failing);
        const workers: FakeWorker[] = [];
        const parser = createParser(() => {
            workers.push(new FakeWorker());
            return asWorker(workers.at(-1)!);
        });
        parser.warm();
        workers[0]!.fail();
        await vi.waitFor(() => expect(loads.chunks).toBe(1));
        await new Promise((resolve) => setTimeout(resolve));

        // The signal is back: the worker's script comes this time, and nothing else is asked for.
        const opening = parser.restore(bytes('kept'), Float64Array.of(4, 5, 0, 0));
        expect(workers).toHaveLength(2);
        workers[1]!.answer(workers[1]!.restores[0]!.id, { ok: false, code: 'from the worker' });

        expect(await opening).toEqual({ ok: false, code: 'from the worker' });
        expect(loads.chunks).toBe(1);
    });

    it('asks for the chunk again with the next file in a browser without workers', async () => {
        vi.unstubAllGlobals();
        const { createParser } = await parserModule(failing);
        const parser = createParser(vi.fn());
        expect(await parser.parse(bytes('no signal'))).toEqual(unavailable);

        vi.doMock(PARSE, () => standIn({ prepared: 0, chunks: 0 }));

        expect(await parser.parse(bytes('good signal'))).toEqual({ ok: false, code: 'here:good signal' });
    });

    it('does not let a late error from the old worker stop the new one', async () => {
        const { createParser } = await parserModule(failing);
        const workers: FakeWorker[] = [];
        const parser = createParser(() => {
            workers.push(new FakeWorker());
            return asWorker(workers.at(-1)!);
        });
        const first = parser.parse(bytes('one'));
        workers[0]!.fail();
        expect(await first).toEqual(unavailable);
        const second = parser.parse(bytes('two'));

        workers[0]!.fail();

        expect(workers[1]!.terminated).toBe(false);
        workers[1]!.answer(workers[1]!.ids[0]!, { ok: false, code: 'read' });
        expect(await second).toEqual({ ok: false, code: 'read' });
    });

    it('still says the open trip was lost with its worker, instead of asking a new one that never had it', async () => {
        const { createParser } = await parserModule(failing);
        const workers: FakeWorker[] = [];
        const parser = createParser(() => {
            workers.push(new FakeWorker());
            return asWorker(workers.at(-1)!);
        });
        const file = parser.parse(bytes('one'));
        workers[0]!.answer(workers[0]!.ids[0]!, { ok: true } as ParseResult);
        await file;
        workers[0]!.fail();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(await parser.edit({ op: 'undo' })).toEqual({ ok: false, code: 'core_crashed' });
        expect(await parser.exportGpx()).toEqual({ ok: false, code: 'core_crashed' });
        expect(workers).toHaveLength(1);
    });

    it('asks for the chunk again with the next file, once the network is back', async () => {
        const chunk = vi.fn(failing);
        const { createParser, loads } = await parserModule(chunk);
        const parser = createParser(() => {
            throw new Error('no workers here');
        });
        expect(await parser.parse(bytes('first'))).toEqual(unavailable);

        await parser.parse(bytes('second'));

        expect(loads.chunks).toBe(2);
    });

    it('reports no unhandled rejection from a preload nobody has awaited', async () => {
        const { createParser } = await parserModule(failing);
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        try {
            const parser = createParser(() => {
                throw new Error('blocked');
            });
            parser.warm();
            parser.prepare();
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });
});

describe('dispose', () => {
    beforeEach(() => void vi.stubGlobal('Worker', FakeWorker));
    afterEach(() => void vi.unstubAllGlobals());

    it('terminates the worker and starts no new one', async () => {
        const { createParser } = await parserModule();
        const worker = new FakeWorker();
        const spawn = vi.fn(() => asWorker(worker));
        const parser = createParser(spawn);
        parser.warm();

        parser.dispose();
        parser.warm();

        expect(worker.terminated).toBe(true);
        expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('answers what was still waiting, so nothing hangs, and does not call an unread trip unreadable', async () => {
        const { createParser } = await parserModule();
        const parser = createParser(() => asWorker(new FakeWorker()));
        const waiting = parser.parse(bytes('text'));
        const kept = parser.restore(bytes('kept'), Float64Array.of(4, 5, 0, 0));

        parser.dispose();

        expect(await waiting).toEqual({ ok: false, code: 'core_unavailable' });
        expect(await kept).toEqual({ ok: false, code: 'core_unavailable' });
    });

    it('starts no new worker either when the fallback fails to load after the page has gone', async () => {
        const { createParser } = await parserModule(() => {
            throw new Error('chunk failed to load');
        });
        const worker = new FakeWorker();
        const spawn = vi.fn(() => asWorker(worker));
        const parser = createParser(spawn);
        parser.warm();
        worker.fail();

        parser.dispose();
        await new Promise((resolve) => setTimeout(resolve, 20));
        parser.warm();

        expect(spawn).toHaveBeenCalledTimes(1);
        vi.doUnmock(PARSE);
    });

    it('does nothing before a worker was ever started', async () => {
        const { createParser } = await parserModule();
        const spawn = vi.fn();

        createParser(spawn).dispose();

        expect(spawn).not.toHaveBeenCalled();
    });
});
