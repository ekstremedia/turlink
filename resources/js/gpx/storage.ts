// What the page keeps on the visitor's device between visits, in the browser's IndexedDB, and nothing else.
//
// One automatic draft in `turlink-gpx`, with one object store (`trip`) and three records:
//
//   * `info`: the schema number, an id for this editing session, the file's name and when it was kept: small, so the
//     page can offer "continue" at load without reading the file;
//   * `file`: the bytes of the file exactly as the visitor opened it. Written once per session, however many edits follow;
//   * `journal`: the calls the visitor made to the core since (`journalRecord` in `journal-entry.ts`), written again
//     every time it grows, which is why a hundred-thousand-point trip costs a few hundred bytes per save, not a copy of the trip.
//
// A trip comes back by opening the file and doing the journal again, so what is saved is the visitor's own file and the
// list of what they did to it. Explicitly saved projects live in a separate database so removing or replacing the
// automatic draft cannot erase them. Their titles and dates can be listed without fetching any file or journal.
// IndexedDB is local to this browser profile and this origin. The databases are made by the first write and not before:
// a visitor who only looks at trips has nothing of ours on their device, not even an empty database.
//
// Every failure is a `StoreError` with a `problem` the page has words for: storage that is not there (a private window, a
// policy), full, held by another tab, a record that is not what was written (`corrupt`), or one from an older or a newer
// version of the tool (`version`, `newer`). Nothing here throws anything else, and nothing here touches the open trip.

/** The version of what is stored: the records' layout AND what a journal means. Raise it with either (see below). */
export const SCHEMA = 2;
// A journal means what the core did with its calls when it was written, so a change to what an edit does (the codes of
// `EDIT_*` in `crates/turlink-wasm/src/answer.rs`, or how the editor measures, merges or removes) makes every kept journal
// say something else. `the_meaning_of_a_journal_is_pinned...` in that file fails when that happens, and the fix is to raise
// this number: a copy from an earlier schema is then discarded with a message instead of restored as a different trip.

/**
 * A journal header in 64-bit floats: `op, at, lon, lat, ele`. New commands can have extra blocks without changing how old
 * records replay. Schema 2 added `ele`, the height the page looked up for
 * a drawn point (NaN for none), so a journal of schema 1 (four numbers a call) is a "version it does not know".
 */
export const JOURNAL_ENTRY = 5;

/** How long a removal waits for another tab to let go of the database before it says it could not. */
export const DELETE_WAIT_MS = 3000;

/** This origin's draft and named projects live in separate databases. */
export const DATABASE = 'turlink-gpx';
/** Removing the automatic draft can never remove this library. */
export const PROJECTS = 'turlink-gpx-projects';

/** Why storing, reading or removing failed, in the words the page has texts for. */
export type StoreProblem =
    /** No IndexedDB here at all, or the browser will not give it to this page (a private window, a setting). */
    | 'unavailable'
    /** The storage is full. */
    | 'full'
    /** Another tab holds the database open in a way that stops this one. */
    | 'blocked'
    /** A record is not what was written: damaged, cut short, or from a source that is not this tool. */
    | 'corrupt'
    /** A record comes from an older version of the tool, and means something else by now. */
    | 'version'
    /** A record, or the database, comes from a newer version of the tool, which can still open it. */
    | 'newer'
    /** A journal could not be added: the trip it belongs to is no longer kept (another tab removed or replaced it). */
    | 'gone'
    /** Anything else the browser reported. */
    | 'failed';

/** An error with the kind of failure it is. */
export class StoreError extends Error {
    constructor(readonly problem: StoreProblem) {
        super(`the saved copy: ${problem}`);
        this.name = 'StoreError';
    }
}

/** What is known of the kept trip without reading it. */
export interface StoredInfo {
    /** Names one editing session: a copy of another session is replaced, a copy of this one is added to. */
    id: string;
    /** The name of the file the trip was opened from. */
    name: string;
    /** When it was last kept, in milliseconds since 1970. */
    savedAt: number;
}

/** A kept trip, whole: the file and what was done to it. */
export interface StoredCopy extends StoredInfo {
    bytes: ArrayBuffer;
    journal: Float64Array;
}

/** What is written for the visitor's session. */
export interface Save extends Omit<StoredInfo, 'savedAt'> {
    /** The file as it was opened. Left out when this session's file is already kept. */
    bytes?: ArrayBuffer;
    journal: Float64Array;
}

/** The place a trip is kept. The page has one (`idbStore`), and a test can have another. */
export interface SavedStore {
    /** When available, skip reading either database if neither exists. */
    hasStorage?: () => Promise<boolean>;
    /** Named projects are separate from the one automatic draft. */
    library?: ProjectStore;
    /** The small record: what is kept, or null when nothing is. */
    info(): Promise<StoredInfo | null>;
    /** The whole kept trip, checked, or null when nothing is kept. */
    load(): Promise<StoredCopy | null>;
    /** Keeps the trip (replacing another session's). Atomic: the old copy stays until the new one is all written. */
    save(save: Save): Promise<void>;
    /** Deletes the automatic draft, if any. */
    remove(): Promise<void>;
}

/** Local projects keep independent source files and complete, replayable histories. */
export interface ProjectStore {
    /** Newest first. This reads only the small records. */
    list(): Promise<StoredInfo[]>;
    /** Load one file together with its journal. */
    load(id: string): Promise<StoredCopy | null>;
    /** Only update the revision the user opened. Supply the source bytes for a new project. */
    save(copy: StoredCopy, previous?: number): Promise<void>;
    /** Remove only the revision shown in the confirmation dialog. */
    remove(id: string, savedAt: number): Promise<void>;
}

/** Load the transaction code only for returning users with local work or on the first write. */
export function idbStore(factory: IDBFactory | undefined = globalThis.indexedDB): SavedStore {
    let active: ReturnType<typeof import('./storage-db').openStore> | undefined;
    const store = async () => (active ??= (await import('./storage-db')).openStore(factory));
    return {
        async hasStorage() {
            if (!factory?.databases) return true;
            try {
                return (await factory.databases()).some(({ name }) => name === DATABASE || name === PROJECTS);
            } catch {
                // A refused database listing still permits individual reads in some browsers.
                return true;
            }
        },
        info: async () => (await store()).info(),
        load: async () => (await store()).load(),
        save: async (copy) => (await store()).save(copy),
        remove: async () => (await store()).remove(),
        library: {
            list: async () => (await store()).library.list(),
            load: async (id) => (await store()).library.load(id),
            save: async (copy, previous) => (await store()).library.save(copy, previous),
            remove: async (id, savedAt) => (await store()).library.remove(id, savedAt),
        },
    };
}
