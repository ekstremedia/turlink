// Short-lived IndexedDB transactions for the automatic GPX draft and explicitly named projects.
// Loaded by storage.ts on demand. Only a write may create a database.
import {
    DATABASE,
    PROJECTS,
    SCHEMA,
    JOURNAL_ENTRY,
    DELETE_WAIT_MS,
    StoreError,
    type StoreProblem,
    type StoredInfo,
    type StoredCopy,
    type SavedStore,
    type ProjectStore,
} from './storage';

const STORE = 'trip';
const VERSION_OF_DATABASE = 1;

/** The kind of failure a browser error is. */
function problemOf(error: unknown): StoreProblem {
    if (error instanceof StoreError) return error.problem;
    switch ((error as { name?: string } | null)?.name) {
        case 'QuotaExceededError':
            return 'full';
        // Firefox's private windows used to refuse with InvalidStateError; a policy refuses with SecurityError.
        case 'SecurityError':
        case 'NotAllowedError':
        case 'InvalidStateError':
        case 'NotSupportedError':
            return 'unavailable';
        // The database on this device has a higher version than the one asked for.
        case 'VersionError':
            return 'newer';
        default:
            return 'failed';
    }
}

/**
 * Whether `value` is an `ArrayBuffer`, also one made in another realm (a structured clone from IndexedDB is
 * not `instanceof` ours in tests).
 */
const isBuffer = (value: unknown): value is ArrayBuffer =>
    Object.prototype.toString.call(value) === '[object ArrayBuffer]';

/** Checks the `info` record. */
function readInfo(record: unknown): StoredInfo {
    const info = record as Partial<StoredInfo & { schema: number }> | null | undefined;
    if (!info || typeof info !== 'object') throw new StoreError('corrupt');
    if (typeof info.schema !== 'number') throw new StoreError('corrupt');
    // A copy of another version: not read any further, because its other fields may mean something else.
    if (info.schema !== SCHEMA) throw new StoreError(info.schema > SCHEMA ? 'newer' : 'version');
    if (typeof info.id !== 'string' || typeof info.name !== 'string' || !Number.isFinite(info.savedAt)) {
        throw new StoreError('corrupt');
    }
    return { id: info.id, name: info.name, savedAt: info.savedAt as number };
}

/** A damaged or newer project stays untouched on disk and cannot hide other projects. */
function listedProject(record: unknown): StoredInfo | [] {
    try {
        return readInfo(record);
    } catch {
        return [];
    }
}

/** The records of a kept trip as one copy, or why they are not one. */
function readCopy(info: unknown, file: unknown, journal: unknown): StoredCopy {
    const checked = readInfo(info);
    const kept = file as { schema?: number; id?: string; bytes?: unknown } | undefined;
    const calls = journal as { schema?: number; id?: string; journal?: unknown } | undefined;
    if (!kept || !calls || kept.schema !== SCHEMA || calls.schema !== SCHEMA) throw new StoreError('corrupt');
    if (kept.id !== checked.id || calls.id !== checked.id) throw new StoreError('corrupt');
    if (!isBuffer(kept.bytes) || kept.bytes.byteLength === 0) throw new StoreError('corrupt');
    if (!isBuffer(calls.journal) || calls.journal.byteLength % (JOURNAL_ENTRY * 8) !== 0)
        throw new StoreError('corrupt');
    return { ...checked, bytes: kept.bytes, journal: new Float64Array(calls.journal) };
}

/** Both stores use short-lived connections. A read of a missing database leaves nothing behind. */
function databaseFor(factory: IDBFactory | undefined, name: string) {
    /**
     * The database, opened for one job: it is closed again after, so no connection of ours ever holds up another tab.
     * Only a write makes it (`create`): looking for a kept trip must not leave a database behind on the device of a
     * visitor who never edited anything, so a read that finds none stops the creation and resolves with `null`.
     */
    function open(create: boolean): Promise<IDBDatabase | null> {
        return new Promise((resolve, reject) => {
            if (!factory) return reject(new StoreError('unavailable'));
            let request: IDBOpenDBRequest;
            let absent = false;
            try {
                request = factory.open(name, VERSION_OF_DATABASE);
            } catch (error) {
                return reject(new StoreError(problemOf(error)));
            }
            request.onupgradeneeded = () => {
                if (create) {
                    request.result.createObjectStore(STORE);
                    if (name === PROJECTS) request.result.createObjectStore('info');
                    return;
                }
                // Aborting the upgrade of a database that did not exist leaves it not existing.
                absent = true;
                request.transaction?.abort();
            };
            request.onsuccess = () => {
                const database = request.result;
                // Another tab wants to delete the database: close as soon as the running job is done.
                database.onversionchange = () => database.close();
                resolve(database);
            };
            request.onerror = () => (absent ? resolve(null) : reject(new StoreError(problemOf(request.error))));
            request.onblocked = () => reject(new StoreError('blocked'));
        });
    }

    /**
     * Runs `work` in one transaction on the store and resolves with what it returns once the transaction is complete,
     * or with `nothing` when a read finds no database at all.
     */
    async function transact<T>(
        mode: IDBTransactionMode,
        work: (store: IDBObjectStore) => () => T,
        nothing?: T,
        create = mode === 'readwrite',
    ): Promise<T> {
        const database = await open(create);
        if (!database) return nothing as T;
        try {
            return await new Promise<T>((resolve, reject) => {
                let result: () => T;
                let transaction: IDBTransaction | undefined;
                try {
                    transaction = database.transaction(name === PROJECTS ? [STORE, 'info'] : STORE, mode);
                    result = work(transaction.objectStore(STORE));
                    transaction.oncomplete = () => {
                        try {
                            resolve(result());
                        } catch (error) {
                            reject(new StoreError(problemOf(error)));
                        }
                    };
                    // An abort is how a full disk or a failed write ends; its reason is the transaction's error.
                    transaction.onabort = () => reject(new StoreError(problemOf(transaction?.error)));
                    transaction.onerror = () => reject(new StoreError(problemOf(transaction?.error)));
                } catch (error) {
                    // A later put may throw synchronously after earlier requests have already been queued.
                    transaction?.abort();
                    reject(new StoreError(problemOf(error)));
                }
            });
        } finally {
            database.close();
        }
    }

    /** Deletes the database: everything this tool kept. Resolves when nothing is left, also when nothing was. */
    function removeDatabase(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            if (!factory) return resolve();
            let request: IDBOpenDBRequest;
            try {
                request = factory.deleteDatabase(name);
            } catch (error) {
                return reject(new StoreError(problemOf(error)));
            }
            request.onsuccess = () => resolve();
            request.onerror = () => reject(new StoreError(problemOf(request.error)));
            // "Blocked" is not the end: the request stays queued and is carried out when the last connection closes, which
            // cannot be called off. So the other tab gets its time before this is said to have failed.
            request.onblocked = () => setTimeout(() => reject(new StoreError('blocked')), DELETE_WAIT_MS);
        });
    }

    return { transact, removeDatabase };
}

/** The store over the browser's IndexedDB (`factory` is `indexedDB` unless a test gives another). */
export function openStore(factory: IDBFactory | undefined): SavedStore & { library: ProjectStore } {
    const { transact, removeDatabase } = databaseFor(factory, DATABASE);
    const projects = databaseFor(factory, PROJECTS);
    const index = (store: IDBObjectStore) => store.transaction.objectStore('info');

    /** Compare and change in a single transaction so another tab cannot lose a newer save. */
    async function changeProject(
        id: string,
        previous: number | undefined,
        change: (store: IDBObjectStore, info: IDBObjectStore) => void,
    ) {
        let conflict = false;
        try {
            const changed = await projects.transact(
                'readwrite',
                (store) => {
                    const info = index(store);
                    const old = info.get(id);
                    old.onsuccess = () => {
                        if (old.result?.savedAt === previous) return;
                        conflict = true;
                        store.transaction.abort();
                    };
                    change(store, info);
                    return () => true;
                },
                false,
                previous === undefined,
            );
            if (!changed) throw new StoreError('gone');
        } catch (error) {
            throw conflict ? new StoreError('gone') : error;
        }
    }

    return {
        library: {
            list: () =>
                projects.transact(
                    'readonly',
                    (store) => {
                        const all = index(store).getAll();
                        return () => all.result.flatMap(listedProject).sort((a, b) => b.savedAt - a.savedAt);
                    },
                    [],
                ),
            load: (id) =>
                projects.transact(
                    'readonly',
                    (store) => {
                        const info = index(store).get(id);
                        const file = store.get('file:' + id);
                        const journal = store.get('journal:' + id);
                        return () =>
                            info.result === undefined ? null : readCopy(info.result, file.result, journal.result);
                    },
                    null,
                ),
            save: ({ id, name, savedAt, bytes, journal }, previous) =>
                changeProject(id, previous, (store, info) => {
                    if (previous === undefined) store.add({ schema: SCHEMA, id, bytes }, 'file:' + id);
                    const buffer = journal.buffer.slice(journal.byteOffset, journal.byteOffset + journal.byteLength);
                    store.put({ schema: SCHEMA, id, journal: buffer }, 'journal:' + id);
                    info.put({ schema: SCHEMA, id, name, savedAt }, id);
                }),
            remove: (id, savedAt) =>
                changeProject(id, savedAt, (store, info) => {
                    info.delete(id);
                    store.delete('file:' + id);
                    store.delete('journal:' + id);
                }),
        },
        info: () =>
            transact<StoredInfo | null>(
                'readonly',
                (store) => {
                    const request = store.get('info');
                    return () => (request.result === undefined ? null : readInfo(request.result));
                },
                null,
            ),
        load: () =>
            transact<StoredCopy | null>(
                'readonly',
                (store) => {
                    const [info, file, journal] = [store.get('info'), store.get('file'), store.get('journal')];
                    return () =>
                        info.result === undefined ? null : readCopy(info.result, file.result, journal.result);
                },
                null,
            ),
        save: async ({ id, name, bytes, journal }) => {
            // Set when a journal-only save finds that the copy it is for is not there (see below).
            let gone = false;
            let empty = false;
            try {
                const kept = await transact<'kept' | 'gone'>(
                    'readwrite',
                    (store) => {
                        // The copy goes in whole or not at all: a failure aborts the transaction and the old one stays.
                        const buffer = journal.buffer.slice(
                            journal.byteOffset,
                            journal.byteOffset + journal.byteLength,
                        );
                        if (bytes) store.put({ schema: SCHEMA, id, bytes }, 'file');
                        else {
                            // Only a journal for a trip that is there: another tab may have removed it or replaced it with
                            // another session's. Read from the small `info` record, which is written with the file in one
                            // transaction: the file itself (megabytes) is not read to find out whose it is.
                            const found = store.get('info');
                            found.onsuccess = () => {
                                const record = found.result as { id?: string } | undefined;
                                if (record?.id === id) return;
                                gone = true;
                                empty = record === undefined;
                                store.transaction.abort();
                            };
                        }
                        store.put({ schema: SCHEMA, id, journal: buffer }, 'journal');
                        store.put({ schema: SCHEMA, id, name, savedAt: Date.now() }, 'info');
                        return () => 'kept';
                    },
                    // No database at all: another tab removed the copy. A journal-only save must not make one.
                    'gone',
                    Boolean(bytes),
                );
                if (kept === 'gone') throw new StoreError('gone');
            } catch (error) {
                if (!gone) throw error;
                // An aborted save of a journal leaves the other tab's copy as it is; a database with nothing in it
                // (the copy was removed between our open and our write) is deleted, so no empty one stays behind.
                if (empty) await removeDatabase().catch(() => {});
                throw new StoreError('gone');
            }
        },
        remove: removeDatabase,
    };
}
