// The store over IndexedDB, against a small stand-in for the browser's factory (the real one is exercised in the
// browser, `tests/browser/saved.spec.ts`): what a write puts where, that a read never makes a database, that a copy is
// checked on the way out (damaged, another schema) and that every way the browser can refuse is a `StoreError` with
// the right kind. Nothing here is asynchronous in more than a microtask, but for the wait of a blocked removal, which
// runs on a fake clock.
import { describe, expect, it, vi } from 'vite-plus/test';
import { DELETE_WAIT_MS, JOURNAL_ENTRY, SCHEMA, StoreError, type StoreProblem } from '../../resources/js/gpx/storage';

import { openStore as idbStore } from '../../resources/js/gpx/storage-db';

/** What the stand-in is told to do wrong. */
interface Faults {
    /** `open` throws this error's name at once. */
    throwOnOpen?: string;
    /** The open request fails with this error's name. */
    failOpen?: string;
    /** The open request is blocked by another connection. */
    blockOpen?: boolean;
    /** A `put` throws this error's name. */
    throwOnPut?: string;
    /** The write transaction aborts with this error's name. */
    abortWith?: string;
    /** `deleteDatabase` throws this name / fails with it / is blocked. */
    throwOnDelete?: string;
    failDelete?: string;
    blockDelete?: boolean;
}

/** A factory that keeps one database in a map and does what IndexedDB does with it, as far as the store uses it. */
function fakeFactory(faults: Faults = {}) {
    let records: Map<string, unknown> | null = null;
    const log = { created: 0, opened: 0, deleted: 0, reads: [] as string[] };
    const error = (name: string) => Object.assign(new Error(name), { name });
    const connections: Array<{ closed: boolean; onversionchange?: () => void }> = [];
    // A blocked deletion stays queued, as in a browser: it happens when the other connection goes.
    let letGo = () => {};

    const factory = {
        open(_name: string, _version: number) {
            if (faults.throwOnOpen) throw error(faults.throwOnOpen);
            const request: any = { result: undefined, error: null, transaction: null };
            queueMicrotask(() => {
                if (faults.blockOpen) return request.onblocked?.();
                if (faults.failOpen) {
                    request.error = error(faults.failOpen);
                    return request.onerror?.();
                }
                const fresh = records === null;
                const working = fresh ? new Map<string, unknown>() : records!;
                let aborted = false;
                const database: any = {
                    closed: false,
                    createObjectStore: () => void log.created++,
                    close: () => void (database.closed = true),
                    transaction: (_store: string, mode: string) => transaction(working, mode),
                };
                connections.push(database);
                request.result = database;
                if (fresh) {
                    request.transaction = { abort: () => (aborted = true) };
                    request.onupgradeneeded?.();
                    if (aborted) {
                        request.error = error('AbortError');
                        return request.onerror?.();
                    }
                    records = working;
                }
                log.opened++;
                request.onsuccess?.();
            });
            return request;
        },
        deleteDatabase() {
            if (faults.throwOnDelete) throw error(faults.throwOnDelete);
            const request: any = { error: null };
            const remove = () => {
                records = null;
                log.deleted++;
                request.onsuccess?.();
            };
            queueMicrotask(() => {
                if (faults.blockDelete) {
                    letGo = remove;
                    return request.onblocked?.();
                }
                if (faults.failDelete) {
                    request.error = error(faults.failDelete);
                    return request.onerror?.();
                }
                remove();
            });
            return request;
        },
    };

    function transaction(working: Map<string, unknown>, mode: string) {
        const pending = new Map<string, unknown>();
        const self: any = { error: null, abort: () => aborted() };
        let done = false;
        const aborted = (name = 'AbortError') => {
            if (done) return;
            done = true;
            self.error = error(name);
            self.onabort?.();
        };
        self.objectStore = () => ({
            get: (key: string) => {
                log.reads.push(key);
                const request: any = { result: working.get(key) };
                queueMicrotask(() => request.onsuccess?.());
                return request;
            },
            put: (value: unknown, key: string) => {
                if (faults.throwOnPut) throw error(faults.throwOnPut);
                pending.set(key, value);
            },
            transaction: self,
        });
        queueMicrotask(() =>
            queueMicrotask(() => {
                if (done) return;
                if (faults.abortWith && mode === 'readwrite') return aborted(faults.abortWith);
                for (const [key, value] of pending) working.set(key, value);
                done = true;
                self.oncomplete?.();
            }),
        );
        return self;
    }

    return {
        factory: factory as unknown as IDBFactory,
        log,
        connections,
        letGo: () => letGo(),
        has: () => records !== null,
        /** The records as stored. */
        stored: () => records,
        put(key: string, value: unknown) {
            (records ??= new Map()).set(key, value);
        },
    };
}

const bytes = (...values: number[]) => Uint8Array.from(values).buffer;
const journal = (...calls: number[][]) => Float64Array.from(calls.flat());
const problemOf = async (promise: Promise<unknown>): Promise<StoreProblem | 'no error'> =>
    promise.then(
        () => 'no error' as const,
        (error) => (error instanceof StoreError ? error.problem : (`not a StoreError: ${error}` as never)),
    );

describe('keeping and reading a trip', () => {
    it('keeps the file once and the journal after it, and gives both back', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);

        await store.save({ id: 'a', name: 'loop.gpx', bytes: bytes(1, 2, 3), journal: journal([4, 5, 0, 0, 0]) });
        await store.save({ id: 'a', name: 'loop.gpx', journal: journal([4, 5, 0, 0, 0], [7, 0, 0, 0, 0]) });

        const copy = (await store.load())!;
        expect(copy).toMatchObject({ id: 'a', name: 'loop.gpx' });
        expect([...new Uint8Array(copy.bytes)]).toEqual([1, 2, 3]);
        expect([...copy.journal]).toEqual([4, 5, 0, 0, 0, 7, 0, 0, 0, 0]);
        expect(copy.savedAt).toBeGreaterThan(0);
        expect(await store.info()).toEqual({ id: 'a', name: 'loop.gpx', savedAt: copy.savedAt });
        expect(fake.log.created).toBe(1);
    });

    it('writes only a few hundred bytes with each later save: the file is not written again', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);
        await store.save({ id: 'a', name: 'x.gpx', bytes: bytes(1), journal: journal([4, 1, 0, 0, 0]) });
        const file = fake.stored()!.get('file');

        await store.save({ id: 'a', name: 'x.gpx', journal: journal([4, 1, 0, 0, 0], [4, 2, 0, 0, 0]) });

        expect(fake.stored()!.get('file')).toBe(file);
        const kept = fake.stored()!.get('journal') as { journal: ArrayBuffer };
        expect(kept.journal.byteLength).toBe(2 * JOURNAL_ENTRY * 8);
    });

    it('does not copy more of the journal than it is: a view into a bigger buffer is cut to its own part', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);
        const wide = new Float64Array(16);
        wide.set([4, 1, 0, 0, 0], 4);

        await store.save({ id: 'a', name: 'x.gpx', bytes: bytes(1), journal: wide.subarray(4, 9) });

        expect([...(await store.load())!.journal]).toEqual([4, 1, 0, 0, 0]);
    });

    it('keeps one trip: another session replaces the first', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);
        await store.save({ id: 'a', name: 'first.gpx', bytes: bytes(1), journal: journal([4, 1, 0, 0, 0]) });

        await store.save({ id: 'b', name: 'second.gpx', bytes: bytes(2), journal: journal() });

        expect(await store.info()).toMatchObject({ id: 'b', name: 'second.gpx' });
        expect([...new Uint8Array((await store.load())!.bytes)]).toEqual([2]);
    });

    it('refuses a journal for a file that is not there any more (another tab replaced it), and writes nothing', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);
        await store.save({ id: 'b', name: 'other-tab.gpx', bytes: bytes(2), journal: journal() });

        const result = await problemOf(store.save({ id: 'a', name: 'mine.gpx', journal: journal([4, 1, 0, 0, 0]) }));

        expect(result).toBe('gone');
        expect(await store.info()).toMatchObject({ id: 'b' });
        expect([...(await store.load())!.journal]).toEqual([]);
    });

    it('does not read the file to add to its journal: the small info record says whose it is', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);
        await store.save({ id: 'a', name: 'x.gpx', bytes: bytes(1, 2, 3), journal: journal([4, 1, 0, 0, 0]) });
        fake.log.reads.length = 0;

        await store.save({ id: 'a', name: 'x.gpx', journal: journal([4, 1, 0, 0, 0], [4, 2, 0, 0, 0]) });

        expect(fake.log.reads).toEqual(['info']);
        expect((fake.stored()!.get('journal') as { journal: ArrayBuffer }).journal.byteLength).toBe(
            2 * JOURNAL_ENTRY * 8,
        );
    });

    it('makes no database for a journal when the copy was removed, and says it is gone', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);
        await store.save({ id: 'a', name: 'x.gpx', bytes: bytes(1), journal: journal() });
        await store.remove(); // Another tab's "remove from this device".

        const result = await problemOf(store.save({ id: 'a', name: 'x.gpx', journal: journal([4, 1, 0, 0, 0]) }));

        expect(result).toBe('gone');
        expect(fake.has()).toBe(false);
        expect(fake.log.created).toBe(1);
    });

    it('deletes a database with nothing in it that a journal found, so none is left behind', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);
        fake.put('unrelated', 'x'); // A database that exists but has no copy in it.

        const result = await problemOf(store.save({ id: 'a', name: 'x.gpx', journal: journal([4, 1, 0, 0, 0]) }));

        expect(result).toBe('gone');
        expect(fake.has()).toBe(false);
        expect(fake.log.deleted).toBe(1);
    });

    it("does not delete another tab's copy when a journal finds it is not its own", async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);
        await store.save({ id: 'b', name: 'other.gpx', bytes: bytes(2), journal: journal() });

        await problemOf(store.save({ id: 'a', name: 'mine.gpx', journal: journal([4, 1, 0, 0, 0]) }));

        expect(fake.has()).toBe(true);
        expect(fake.log.deleted).toBe(0);
    });

    it('says there is nothing when nothing was kept, and does not make a database to find out', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);

        expect(await store.info()).toBeNull();
        expect(await store.load()).toBeNull();
        expect(fake.has()).toBe(false);
        expect(fake.log.created).toBe(0);
    });

    it('removes everything, also when nothing is there', async () => {
        const fake = fakeFactory();
        const store = idbStore(fake.factory);
        await store.save({ id: 'a', name: 'x.gpx', bytes: bytes(1), journal: journal() });

        await store.remove();
        expect(fake.has()).toBe(false);
        expect(await store.info()).toBeNull();
        await store.remove();

        expect(fake.log.deleted).toBe(2);
    });
});

describe('a copy that is not what was written', () => {
    const good = { schema: SCHEMA, id: 'a', name: 'x.gpx', savedAt: 1 };
    const file = { schema: SCHEMA, id: 'a', bytes: bytes(1, 2) };
    const calls = { schema: SCHEMA, id: 'a', journal: new Float64Array(JOURNAL_ENTRY).buffer };

    async function kept(records: Record<string, unknown>, read: 'info' | 'load') {
        const fake = fakeFactory();
        for (const [key, value] of Object.entries(records)) fake.put(key, value);
        return problemOf(idbStore(fake.factory)[read]());
    }

    it('is read when it is whole', async () => {
        expect(await kept({ info: good, file, journal: calls }, 'load')).toBe('no error');
    });

    it.each([
        ['an info that is not an object', { info: 'x', file, journal: calls }, 'corrupt'],
        ['an info without a name', { info: { ...good, name: undefined }, file, journal: calls }, 'corrupt'],
        ['an info without a time', { info: { ...good, savedAt: 'yesterday' }, file, journal: calls }, 'corrupt'],
        ['an info with no schema at all', { info: { ...good, schema: undefined }, file, journal: calls }, 'corrupt'],
        ['an info of a newer schema', { info: { ...good, schema: SCHEMA + 1 }, file, journal: calls }, 'newer'],
        ['an info of an older schema', { info: { ...good, schema: SCHEMA - 1 }, file, journal: calls }, 'version'],
        ['no file', { info: good, journal: calls }, 'corrupt'],
        ['no journal', { info: good, file }, 'corrupt'],
        ['a file of another session', { info: good, file: { ...file, id: 'z' }, journal: calls }, 'corrupt'],
        ['a journal of another session', { info: good, file, journal: { ...calls, id: 'z' } }, 'corrupt'],
        ['a file of another schema', { info: good, file: { ...file, schema: 9 }, journal: calls }, 'corrupt'],
        ['a file that is not bytes', { info: good, file: { ...file, bytes: 'text' }, journal: calls }, 'corrupt'],
        ['a file with no bytes in it', { info: good, file: { ...file, bytes: bytes() }, journal: calls }, 'corrupt'],
        [
            'a journal cut in the middle of a call',
            { info: good, file, journal: { ...calls, journal: new ArrayBuffer(8 * JOURNAL_ENTRY + 8) } },
            'corrupt',
        ],
        ['a journal that is not bytes', { info: good, file, journal: { ...calls, journal: [1, 2] } }, 'corrupt'],
    ] as const)('%s is refused as %s when it is opened', async (_what, records, problem) => {
        expect(await kept({ ...records }, 'load')).toBe(problem);
    });

    it('is refused by its info alone, without reading the file, when only the info is asked for', async () => {
        expect(await kept({ info: { ...good, schema: 99 } }, 'info')).toBe('newer');
        expect(await kept({ info: { ...good, name: 5 } }, 'info')).toBe('corrupt');
        expect(await kept({ info: good }, 'info')).toBe('no error');
    });
});

describe('every way the browser can refuse', () => {
    const save = (faults: Faults) =>
        problemOf(
            idbStore(fakeFactory(faults).factory).save({ id: 'a', name: 'x.gpx', bytes: bytes(1), journal: journal() }),
        );

    it.each([
        ['QuotaExceededError', 'full'],
        ['SecurityError', 'unavailable'],
        ['NotAllowedError', 'unavailable'],
        ['InvalidStateError', 'unavailable'],
        ['NotSupportedError', 'unavailable'],
        // The browser says this only of a database that a newer version of the tool has made.
        ['VersionError', 'newer'],
        ['UnknownError', 'failed'],
    ] as const)('%s on open is %s', async (name, problem) => {
        expect(await save({ throwOnOpen: name })).toBe(problem);
        expect(await save({ failOpen: name })).toBe(problem);
    });

    it('a write that is refused or aborted is sorted by what the browser said', async () => {
        expect(await save({ throwOnPut: 'QuotaExceededError' })).toBe('full');
        expect(await save({ abortWith: 'QuotaExceededError' })).toBe('full');
        expect(await save({ abortWith: 'UnknownError' })).toBe('failed');
    });

    // The browser says "blocked" at once and may still do the removal later: it is only said to have failed once the other
    // tab has had its time to let go.
    it('a database held by another tab is blocked: a write at once, a removal once it has waited', async () => {
        expect(await save({ blockOpen: true })).toBe('blocked');

        vi.useFakeTimers();
        const said = vi.fn();
        const removal = problemOf(idbStore(fakeFactory({ blockDelete: true }).factory).remove()).then(said);
        await vi.advanceTimersByTimeAsync(DELETE_WAIT_MS - 1);
        expect(said).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await removal;
        expect(said).toHaveBeenCalledWith('blocked');
        vi.useRealTimers();
    });

    it('a removal that another tab holds up is done when that tab lets go', async () => {
        const fake = fakeFactory({ blockDelete: true });
        const store = idbStore(fake.factory);
        await store.save({ id: 'a', name: 'x.gpx', bytes: bytes(1), journal: journal() });

        const removal = problemOf(store.remove());
        await Promise.resolve();
        fake.letGo();

        expect(await removal).toBe('no error');
        expect(fake.has()).toBe(false);
    });

    it('lets go of its own connection when another tab wants the database deleted', async () => {
        const fake = fakeFactory();
        const saving = idbStore(fake.factory).save({ id: 'a', name: 'x.gpx', bytes: bytes(1), journal: journal() });
        await Promise.resolve();
        const [connection] = fake.connections;
        expect(connection!.closed).toBe(false);

        connection!.onversionchange?.();

        expect(connection!.closed).toBe(true);
        await saving;
    });

    it('a removal that is refused says why', async () => {
        expect(await problemOf(idbStore(fakeFactory({ throwOnDelete: 'SecurityError' }).factory).remove())).toBe(
            'unavailable',
        );
        expect(await problemOf(idbStore(fakeFactory({ failDelete: 'UnknownError' }).factory).remove())).toBe('failed');
    });

    it('no IndexedDB at all is "unavailable" for everything that needs it, and removing needs nothing', async () => {
        const store = idbStore(undefined);

        expect(await problemOf(store.info())).toBe('unavailable');
        expect(await problemOf(store.load())).toBe('unavailable');
        expect(await problemOf(store.save({ id: 'a', name: 'x.gpx', bytes: bytes(1), journal: journal() }))).toBe(
            'unavailable',
        );
        expect(await problemOf(store.remove())).toBe('no error');
    });

    it('a failed write leaves the old copy as it was', async () => {
        const fake = fakeFactory();
        await idbStore(fake.factory).save({ id: 'a', name: 'old.gpx', bytes: bytes(1), journal: journal() });
        const faulty = fakeFactory({ abortWith: 'QuotaExceededError' });
        faulty.put('info', { schema: SCHEMA, id: 'a', name: 'old.gpx', savedAt: 1 });

        expect(
            await problemOf(
                idbStore(faulty.factory).save({ id: 'b', name: 'new.gpx', bytes: bytes(2), journal: journal() }),
            ),
        ).toBe('full');
        expect((faulty.stored()!.get('info') as { name: string }).name).toBe('old.gpx');
    });
});
