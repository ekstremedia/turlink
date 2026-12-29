// Edits that survive a reload: what is kept on the visitor's device, when, and what the page says about it.
//
// The design, in short (`storage.ts` for what is written):
//
//   * The keeper listens to the viewer (`Viewer.listen`). It remembers the bytes of the file that was opened and
//     the calls made to it (the journal), and a quarter of a second after an edit it writes them to IndexedDB
//     (`SavedStore`): the file once, the small journal every time. Editing never waits for it: the write is a few
//     hundred bytes however big the trip, and it happens after the edit, off the click.
//   * A trip that was only looked at is NOT kept (nothing is written before the first edit), and the example trip
//     is kept only at the visitor's request. Turning a suggestion down is not an edit either, though it goes into
//     the journal once there is one.
//   * One trip is kept automatically: the one edited last. This is why there is no question of which file this is when the
//     page opens: the kept copy holds its own bytes, so the page just offers to continue it (`check`, `restore`), whatever
//     file the visitor has or has not got at hand. Opening and editing another file replaces it.
//   * A trip comes back by opening the saved bytes and doing the journal again in the core (`Viewer.restore`), so it
//     has its undo history too.
//   * Named projects are independent snapshots saved on request. Editing one never overwrites another or the draft.
//     "Remove from this device" (`remove`) deletes the draft. Only `deleteProject` deletes a named project.
//   * Nothing fails the open trip. A store that is not there, full, blocked or in the way of another tab is a sentence
//     (`state`, `announcement`) and the visitor goes on editing in memory; the next edit tries again (except when the
//     browser has no storage at all). A kept copy that was read and found damaged, or was made by an older version of the
//     tool, is deleted with a message, never opened and never a crash. It stays when the tool could not start, and when a
//     newer version made it: an old page, which the service worker may serve in poor signal, is not to delete new work.
//
// No request is made and nothing leaves the device. The words are the page's (`gpx.keep.*`).
import { shallowRef, type ShallowRef } from 'vue';
import { JOURNAL_ENTRY, StoreError, type SavedStore, type StoredInfo, type StoreProblem } from './storage';
import type { OpenedFrom, Viewer, ViewerEvent } from './viewer';
import type { I18n } from '../i18n';

/**
 * How long after an edit the trip is kept: edits in between are kept in the same write. Short, because what waits is
 * lost if the page is closed or killed, and a write is a few hundred bytes.
 */
export const SAVE_DELAY_MS = 250;

/**
 * What the core says of a file or a journal that it has read and found damaged (`Error::code` in turlink-core, `answer.rs`).
 * Only then is a kept copy deleted: any other code is about the tool or the page, and says nothing about the copy.
 */
const DAMAGED = new Set([
    'empty',
    'invalid_xml',
    'unsupported_doctype',
    'unsupported_encoding',
    'not_gpx',
    'invalid_coordinate',
    'no_track',
    'bad_journal',
    'journal_refused',
]);

/** Why the trip is not kept: the words the page has (`gpx.keep.reason.*`). */
export type SaveReason = Extract<StoreProblem, 'unavailable' | 'full' | 'blocked' | 'failed'>;

/** What the page says about keeping the open trip. */
export type SaveState =
    /** Nothing is open. */
    | { kind: 'idle' }
    /** A trip is open and nothing has been changed, so nothing is kept (yet). */
    | { kind: 'unedited' }
    /** The example trip, which never writes over an automatic draft. */
    | { kind: 'example' }
    /** Changes are waiting to be written, or being written. */
    | { kind: 'saving' }
    /** The changes are on this device. */
    | { kind: 'saved' }
    /** The changes are not on this device, and why. They are still in the open trip. */
    | { kind: 'failed'; reason: SaveReason }
    /** The visitor removed the kept copy; this trip's further changes are not kept. */
    | { kind: 'removed' }
    /** Another tab removed or replaced this trip's kept copy: this tab keeps nothing more of it, and says so. */
    | { kind: 'gone' };

/**
 * The calls made to the open trip, as `journalRecord` writes them, in one growing array of 64-bit floats. A
 * kept journal is read back into one (`new Journal(copy.journal)`) and goes on from there.
 */
export class Journal {
    private data: Float64Array;
    private used: number;

    constructor(from?: Float64Array) {
        this.used = from?.length ?? 0;
        this.data = new Float64Array(Math.max(JOURNAL_ENTRY * 64, this.used * 2));
        if (from) this.data.set(from);
    }

    /** How many 40-byte records, including payloads and grouped edits. */
    get length(): number {
        return this.used / JOURNAL_ENTRY;
    }

    push(entry: readonly number[] | Float64Array): void {
        if (this.used + entry.length > this.data.length) {
            const grown = new Float64Array(Math.max(this.data.length * 2, this.used + entry.length));
            grown.set(this.data);
            this.data = grown;
        }
        // Same-type typed array copies preserve the UTF-8 payload bit for bit.
        this.data.set(entry, this.used);
        this.used += entry.length;
    }

    /** A copy of what there is now: a write that is under way must not see calls made after it began. */
    snapshot(): Float64Array {
        return this.data.slice(0, this.used);
    }
}

/** The trip being edited, as far as keeping it goes. */
interface Session {
    id: string;
    name: string;
    /** The number the viewer gave this opening, so a late event about another file is told from this one's. */
    file: number;
    /** The file's bytes until they are kept, then null. A drawn route keeps them (a few hundred bytes): see `drawn`. */
    bytes: ArrayBuffer | null;
    /**
     * The trip is a drawn route, which can be undone to no point at all. Then there is nothing to keep, the kept copy is
     * deleted, and the next point written is a new copy, so the blank file's bytes are still held.
     */
    drawn: boolean;
    /** The file is in the store under this id. */
    stored: boolean;
    journal: Journal;
    /** The visitor has changed the trip (turning a suggestion down does not count). */
    edited: boolean;
    /** It was changed after the page had found out what is kept, so the line had said what the change would replace. */
    warned: boolean;
    /** The journal has calls the store does not have. */
    dirty: boolean;
    example: boolean;
    /** The visitor removed the kept copy: nothing more is kept of this trip. */
    removed: boolean;
}

/** The keeper of the open trip, for the page. */
export interface SavedCopy {
    /** The small records of named projects on this device, newest first. */
    projects: ShallowRef<StoredInfo[]>;
    /** The selected named project, if any. Only an explicit save can overwrite it. */
    project: ShallowRef<StoredInfo | null>;
    /** Changes to a named project that have not yet been saved. */
    projectDirty: ShallowRef<boolean>;
    /** A write to the library is in progress. */
    saving: ShallowRef<boolean>;
    /** Save the current project or create one with the chosen name. */
    save(name?: string): Promise<boolean>;
    /** Keep the current project intact and switch to the newly named copy. */
    saveAs(name: string): Promise<boolean>;
    /** Save an independent copy without switching to it. */
    duplicate(name: string): Promise<boolean>;
    /** Replay a saved project with its complete history. */
    openProject(id: string): Promise<boolean>;
    /** Delete only one named project. */
    deleteProject(id: string, savedAt?: number): Promise<boolean>;
    /** What the page says about keeping the open trip. */
    state: ShallowRef<SaveState>;
    /** The trip kept on this device (null when none), whether or not it is the one that is open. */
    stored: ShallowRef<StoredInfo | null>;
    /** Why a kept copy could not be opened or was thrown away, in words; empty when there is nothing to say. */
    problem: ShallowRef<string>;
    /** A kept copy is being opened. */
    restoring: ShallowRef<boolean>;
    /** The kept copy is being removed. */
    removing: ShallowRef<boolean>;
    /** Map tiles are kept on this device too, and the same removal deletes them (false where none can be). */
    tiles: ShallowRef<boolean>;
    /** The sentence for the live region: what was kept, restored or removed, or why not. */
    announcement: ShallowRef<string>;
    /** Counts every sentence said, even one equal to the last (see `Editing.said`). */
    said: ShallowRef<number>;
    /**
     * The sentence is for a screen reader only: the inspector's line shows it already, and a note over the trip would push
     * the map down, which draws all of it again, a moment after the visitor's first edit.
     */
    quiet: ShallowRef<boolean>;
    /** Looks for a kept trip (at page load) so that it can be offered. Never throws. */
    check(): Promise<void>;
    /** Looks again if the storage could not say at the last look: the page is shown again, or the network is back. */
    checkAgain(): Promise<void>;
    /** Opens the kept trip with its edits. Resolves true when it is shown. */
    restore(): Promise<boolean>;
    /** Deletes the automatic draft and cached tiles. Named projects can be removed individually. */
    remove(): Promise<boolean>;
    /** Writes any waiting change now (the page is being hidden). */
    flush(): Promise<void>;
    /** Stops listening to the viewer and drops the waiting write. */
    dispose(): void;
}

/**
 * The map tiles kept for offline use (`gpx/offline.ts`), which "Remove from this device" removes with the kept trip: they are
 * the other thing this tool keeps on the device. Absent in a page where nothing of the kind can be kept.
 */
export interface KeptTiles {
    /** Tiles are kept now. */
    kept: ShallowRef<boolean>;
    /** Deletes them; resolves true when none are left. */
    clear(): Promise<boolean>;
}

/** What can be set for a test. */
export interface SavedCopyOptions {
    delayMs?: number;
    newId?: () => string;
    now?: () => number;
    tiles?: KeptTiles;
}

/** The keeper of `viewer`'s trip, writing to `store` and saying what it does with `i18n`. */
export function createSavedCopy(
    viewer: Viewer,
    i18n: Pick<I18n, 't'>,
    store: SavedStore,
    options: SavedCopyOptions = {},
): SavedCopy {
    const { t } = i18n;
    const delay = options.delayMs ?? SAVE_DELAY_MS;
    const newId = options.newId ?? (() => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);
    const now = options.now ?? Date.now;

    const state = shallowRef<SaveState>({ kind: 'idle' });
    const projects = shallowRef<StoredInfo[]>([]);
    const project = shallowRef<StoredInfo | null>(null);
    const projectDirty = shallowRef(false);
    const saving = shallowRef(false);
    const stored = shallowRef<StoredInfo | null>(null);
    const problem = shallowRef('');
    const restoring = shallowRef(false);
    const removing = shallowRef(false);
    const tilesKept = options.tiles?.kept ?? shallowRef(false);
    const announcement = shallowRef('');
    const said = shallowRef(0);
    const quiet = shallowRef(false);

    let session: Session | null = null;
    // The kept trip that is being opened: the viewer's `opened` event takes it as the session's own.
    let adopting: { id: string } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Writes and removals wait for each other, so a removal can never be undone by a write that was on its way.
    let work: Promise<unknown> = Promise.resolve();
    // The browser has no storage at all: no use trying on every edit.
    let unavailable = false;
    // The storage has not said what is kept: not yet, or it could not. That is not "nothing", so nothing is written over it.
    let unsure = true;
    // The look that is under way. A file can be opened before the first one has its answer.
    let looking: Promise<void> | null = null;
    // Which state was last announced, so that "saved" is said when it is news and not once a second.
    let announced: SaveState['kind'] = 'idle';

    function say(text: string, forReadersOnly = false) {
        announcement.value = text;
        quiet.value = forReadersOnly;
        said.value++;
    }

    function setState(next: SaveState) {
        state.value = next;
        if (next.kind === announced || next.kind === 'saving') return;
        announced = next.kind;
        if (next.kind === 'saved') say(t('gpx.keep.saved', { name: session?.name ?? '' }), true);
        if (next.kind === 'failed') say(failedSentence(next.reason));
        if (next.kind === 'gone') say(t('gpx.keep.gone'));
    }

    const failedSentence = (reason: SaveReason) => t('gpx.keep.failed', { reason: t(`gpx.keep.reason.${reason}`) });

    const reasonOf = (error: unknown): SaveReason => {
        const found = error instanceof StoreError ? error.problem : 'failed';
        return found === 'unavailable' || found === 'full' || found === 'blocked' ? found : 'failed';
    };

    /** The copy itself was read, and no page can open it. */
    const isUseless = (error: unknown): error is StoreError & { problem: 'version' | 'corrupt' } =>
        error instanceof StoreError && (error.problem === 'version' || error.problem === 'corrupt');

    const isNewer = (error: unknown) => error instanceof StoreError && error.problem === 'newer';

    /** Runs `job` after the writes and removals before it; what it throws is its caller's to see. */
    function enqueue<T>(job: () => Promise<T>): Promise<T> {
        const done = work.then(() => job());
        work = done.catch(() => {});
        return done;
    }

    function clearTimer() {
        if (timer !== null) clearTimeout(timer);
        timer = null;
    }

    /** Writes the trip as it is now. A change made while this runs is written by the next run. */
    function write(): Promise<void> {
        clearTimer();
        const mine = session;
        if (!mine || project.value || !mine.edited || !mine.dirty || mine.example || mine.removed)
            return Promise.resolve();
        return enqueue(async () => {
            if (mine.removed || !mine.dirty) return;
            // The file is written once; the bytes may have gone already when another tab replaced it (nothing to write then).
            if (!mine.stored && !mine.bytes) throw new StoreError('failed');
            if (unsure) await look();
            // Every change so far was made before the page knew of another kept trip. The line names that one now, and only a
            // change after this replaces it: leaving the page, which is how to go back to the kept trip, must not.
            if (stored.value && !mine.stored && !mine.warned) {
                if (session === mine) setState({ kind: 'unedited' });
                return;
            }
            mine.dirty = false;
            const journal = mine.journal.snapshot();
            await store.save({
                id: mine.id,
                name: mine.name,
                bytes: mine.stored ? undefined : (mine.bytes ?? undefined),
                journal,
            });
            mine.stored = true;
            if (!mine.drawn) mine.bytes = null;
            stored.value = { id: mine.id, name: mine.name, savedAt: now() };
            // Written while the visitor went on: another write follows, and "saved" is not said yet.
            const current = session === mine;
            if (current && mine.journal.length * JOURNAL_ENTRY === journal.length) setState({ kind: 'saved' });
        }).catch(async (error: unknown) => {
            if (error instanceof StoreError && error.problem === 'gone') {
                // The copy this trip was being added to is not there (another tab removed or replaced it). Trying again
                // would fail the same way, so this tab stops keeping it and says so; the storage is looked at again, so
                // that the page knows what is kept now.
                mine.removed = true;
                if (session === mine) setState({ kind: 'gone' });
                unsure = true;
                stored.value = null;
                await enqueue(look).catch(() => {});
                return;
            }
            // Not written: the next change, or the page being hidden, tries again.
            mine.dirty = true;
            if (session === mine && !mine.removed) {
                unavailable = error instanceof StoreError && error.problem === 'unavailable';
                setState({ kind: 'failed', reason: reasonOf(error) });
            }
        });
    }

    function schedule() {
        if (timer !== null || !session) return;
        timer = setTimeout(() => void write(), delay);
    }

    function onEvent(event: ViewerEvent) {
        if (event.type === 'loading') {
            // What was open goes: its waiting changes are written first (the bytes are held by the write).
            void write();
            project.value = null;
            projectDirty.value = false;
            session = null;
            setState({ kind: 'idle' });
            announced = 'idle';
            return;
        }
        // An account plan has no place in this browser's unscoped recovery draft or project list.
        if (event.type === 'opened' && event.from === 'server') return;
        if (event.type === 'opened') return opened(event.file, event.name, event.from, event.bytes);
        if (!session || session.file !== event.file) return;
        session.journal.push(event.journal);
        if (project.value) {
            projectDirty.value = true;
            return setState({ kind: 'unedited' });
        }
        if (session.removed) return;
        // A title, description or waypoint is worth keeping before the first route point is drawn.
        if (session.drawn && event.empty) return forget(session);
        // A suggestion turned down is not a change of the trip: before the first change it starts nothing (it is
        // kept with that one), and after it, it is kept like the rest.
        if (event.command.op !== 'reject') session.edited = true;
        if (!session.edited || session.example) return;
        session.warned ||= !unsure;
        session.dirty = true;
        if (unavailable) return setState({ kind: 'failed', reason: 'unavailable' });
        if (state.value.kind !== 'saving') setState({ kind: 'saving' });
        schedule();
    }

    /** Keeps nothing of the open drawing for now: its kept copy goes, and what waits to be written is dropped. */
    function forget(mine: Session) {
        clearTimer();
        mine.dirty = false;
        mine.edited = false;
        setState({ kind: 'unedited' });
        if (!mine.stored) return;
        mine.stored = false;
        void enqueue(() => store.remove())
            .then(() => {
                if (stored.value?.id === mine.id) stored.value = null;
            })
            // Not removable: the copy stays and the next change writes over it; nothing more to do.
            .catch(() => {});
    }

    function opened(file: number, name: string, from: OpenedFrom, bytes: ArrayBuffer) {
        const taken = from === 'saved' ? adopting : null;
        adopting = null;
        // The viewer has shown the trip before it says so, and it knows what kind it is.
        const shown = viewer.state.value;
        const drawn = from === 'drawn' || (shown.status === 'ready' && shown.track.edit.drawn);
        // What was said about the last copy is not about this trip.
        problem.value = '';
        session = {
            id: taken?.id ?? newId(),
            name,
            file,
            // A kept trip's file is in the store already (and its bytes are not held again); a new one
            // is written with its first edit.
            bytes: taken && !drawn ? null : bytes,
            drawn,
            stored: taken !== null,
            journal: new Journal(),
            edited: taken !== null,
            warned: false,
            dirty: false,
            example: from === 'example',
            removed: false,
        };
        if (from === 'example') return setState({ kind: 'example' });
        if (taken) {
            // The journal it comes back with is the one to go on from: `restore` puts it in.
            return setState({ kind: 'saved' });
        }
        // The line must know what this trip replaces before the first change does it.
        if (unsure) void check();
        // With no storage at all (found when the page looked for a kept trip) nothing will be kept, and the line must not
        // promise it. Set without a sentence: nothing has gone wrong yet, and the first edit says it.
        if (unavailable) return void (state.value = { kind: 'failed', reason: 'unavailable' });
        setState({ kind: 'unedited' });
    }

    const unlisten = viewer.listen(onEvent);

    function projectError(error: unknown, reading = false) {
        const reason = reasonOf(error);
        if (error instanceof StoreError && error.problem === 'gone') problem.value = t('gpx.menu.project_conflict');
        else if (reading && reason === 'failed') problem.value = t('gpx.menu.project_failed');
        else
            problem.value = reading
                ? t('gpx.keep.problem.read', { reason: t(`gpx.keep.reason.${reason}`) })
                : failedSentence(reason);
        say(problem.value);
        return false;
    }

    async function saveProject(mode: 'save' | 'as' | 'copy', requested?: string) {
        const mine = session;
        const { library } = store;
        if (!mine || saving.value || restoring.value || removing.value) return false;
        if (!library) return projectError(new StoreError('unavailable'));
        saving.value = true;
        problem.value = '';
        try {
            // A title or waypoint may precede the line. We still need to await any queued edits.
            await viewer.settledTrip();
            if (session !== mine) return false;
            if (!project.value && mode !== 'copy') await write();
            const shown = viewer.state.value;
            if (session !== mine || shown.status !== 'ready') return false;
            const bytes = mine.bytes ?? shown.original;
            if (!bytes) return false;
            const previous = mode === 'save' ? project.value : null;
            const name = (requested ?? previous?.name ?? shown.track.title ?? mine.name).trim();
            if (!name) return false;
            const id = previous?.id ?? newId();
            const info = { id, name, savedAt: Math.max(now(), (previous?.savedAt ?? 0) + 1) };
            const journal = mine.journal.snapshot();
            await enqueue(() => library.save({ ...info, bytes, journal }, previous?.savedAt));
            projects.value = [info, ...projects.value.filter((item) => item.id !== id)];
            if (mine === session && mode !== 'copy') {
                project.value = info;
                projectDirty.value = mine.journal.length * JOURNAL_ENTRY !== journal.length;
                state.value = { kind: projectDirty.value ? 'unedited' : 'saved' };
                const current = viewer.state.value;
                if (current.status === 'ready') viewer.state.value = { ...current, name };
            }
            say(t('gpx.keep.saved', { name }));
            return true;
        } catch (error) {
            return projectError(error);
        } finally {
            saving.value = false;
        }
    }

    async function openProject(id: string) {
        const { library } = store;
        if (!library || restoring.value || saving.value || removing.value) return false;
        const before = viewer.state.value;
        restoring.value = true;
        problem.value = '';
        try {
            const copy = await enqueue(() => library.load(id));
            if (before !== viewer.state.value) return false;
            if (!copy) throw new StoreError('gone');
            const result = await viewer.restore(copy.name, copy.bytes, copy.journal);
            if (!result.ok) {
                if (result.code === 'newer_journal') problem.value = t('gpx.keep.problem.newer');
                else if (result.code !== 'superseded') problem.value = t('gpx.menu.project_failed');
                return false;
            }
            if (!session) return false;
            session.journal = new Journal(copy.journal);
            project.value = { id, name: copy.name, savedAt: copy.savedAt };
            state.value = { kind: 'saved' };
            say(t('gpx.keep.restored', { name: copy.name }));
            return true;
        } catch (error) {
            return projectError(error, true);
        } finally {
            restoring.value = false;
        }
    }

    async function deleteProject(id: string, savedAt = projects.value.find((item) => item.id === id)?.savedAt) {
        const { library } = store;
        if (!library || restoring.value || saving.value || removing.value) return false;
        if (savedAt === undefined) return projectError(new StoreError('gone'));
        removing.value = true;
        problem.value = '';
        try {
            await enqueue(() => library.remove(id, savedAt));
            projects.value = projects.value.filter((item) => item.id !== id);
            if (session && project.value?.id === id) {
                project.value = null;
                projectDirty.value = false;
                session.removed = true;
                setState({ kind: 'removed' });
            }
            return true;
        } catch (error) {
            return projectError(error);
        } finally {
            removing.value = false;
        }
    }

    /**
     * A job that deletes the kept copy for good, after what was wrong with it: no message of its own if that fails too. With
     * `read`, the copy whose content was found damaged, one that another tab has kept since then stays.
     */
    async function discard(read?: StoredInfo) {
        try {
            const now = read && (await store.info());
            if (now && (now.id !== read.id || now.savedAt !== read.savedAt)) return void (stored.value = now);
            await store.remove();
        } catch {
            // Not removable either: nothing more can be done, and the offer is withdrawn all the same.
        }
        stored.value = null;
    }

    /**
     * A job that asks the storage what is kept. A copy that no page can open goes at once, with a message, before the open trip
     * can be written in its place. Throws when the storage cannot say, and the page is then as unsure as it was.
     */
    async function look() {
        try {
            stored.value = await store.info();
        } catch (error) {
            if (!isUseless(error)) throw error;
            problem.value = t(`gpx.keep.problem.${error.problem}`);
            await discard();
        }
        unsure = unavailable = false;
    }

    async function lookForAll() {
        if (store.hasStorage && !(await enqueue(store.hasStorage))) {
            projects.value = [];
            stored.value = null;
            unsure = false;
        } else {
            const { library } = store;
            if (library) {
                try {
                    projects.value = await enqueue(() => library.list());
                } catch {
                    // An unavailable library must not prevent recovery of the automatic draft.
                }
            }
            try {
                await enqueue(look);
            } catch (error) {
                unavailable = reasonOf(error) === 'unavailable';
                unsure = !stored.value;
                if (isNewer(error)) problem.value = t('gpx.keep.problem.newer');
            }
        }
        // A trip that was changed meanwhile is kept now, or its line says what it would replace.
        if (!unsure) void write();
    }

    const check = () => (looking ??= lookForAll().finally(() => void (looking = null)));

    return {
        state,
        projects,
        project,
        projectDirty,
        saving,
        save: (name) => saveProject('save', name),
        saveAs: (name) => saveProject('as', name),
        duplicate: (name) => saveProject('copy', name),
        openProject,
        deleteProject,
        stored,
        problem,
        restoring,
        removing,
        tiles: tilesKept,
        announcement,
        said,
        quiet,
        check,
        checkAgain: async () => {
            if (unsure) await check();
        },
        async restore() {
            if (restoring.value || saving.value || !stored.value) return false;
            const before = viewer.state.value;
            restoring.value = true;
            problem.value = '';
            try {
                const copy = await enqueue(() => store.load());
                if (before !== viewer.state.value) return false;
                if (!copy) {
                    stored.value = null;
                    return false;
                }
                adopting = { id: copy.id };
                const outcome = await viewer.restore(copy.name, copy.bytes, copy.journal);
                if (!outcome.ok) {
                    adopting = null;
                    // The copy stays when it was not its fault: the core could not run, or the visitor opened another file
                    // while this one was being opened (`superseded`, which needs no text: they asked for the other).
                    if (DAMAGED.has(outcome.code)) {
                        problem.value = t('gpx.keep.problem.corrupt');
                        await enqueue(() => discard(copy));
                    } else if (outcome.code === 'newer_journal') problem.value = t('gpx.keep.problem.newer');
                    else if (outcome.code !== 'superseded') problem.value = t('gpx.keep.problem.core');
                    return false;
                }
                // The trip is open: the journal goes on from the kept one.
                if (session) session.journal = new Journal(copy.journal);
                say(t('gpx.keep.restored', { name: copy.name }));
                return true;
            } catch (error) {
                adopting = null;
                if (isUseless(error)) {
                    problem.value = t(`gpx.keep.problem.${error.problem}`);
                    await enqueue(discard);
                } else {
                    problem.value = isNewer(error)
                        ? t('gpx.keep.problem.newer')
                        : t('gpx.keep.problem.read', { reason: t(`gpx.keep.reason.${reasonOf(error)}`) });
                }
                return false;
            } finally {
                restoring.value = false;
            }
        },
        async remove() {
            if (removing.value || saving.value) return false;
            // The example can offer tile cleanup only. Another tab may have saved a walk since we checked. While the storage
            // cannot say what is kept, only the tiles were shown, so nobody has been asked about a trip.
            const tilesOnly = session?.example || unsure;
            if (tilesOnly && (stored.value || !tilesKept.value)) return false;
            removing.value = true;
            clearTimer();
            const removedId = stored.value?.id;
            // What there is to remove, for the sentence that says what was removed.
            const hadCopy = stored.value !== null;
            const hadTiles = tilesKept.value;
            try {
                if (!tilesOnly) await enqueue(() => store.remove());
                stored.value = null;
                problem.value = '';
                // The open trip, if it is the one that was kept, is no longer kept: what is done to it from here is not
                // written. Nor is a trip that was changed while another one was kept: the visitor said to keep
                // nothing, and a write after this would make a new copy of it in the database they just emptied.
                if (session && !project.value && !session.example && (session.id === removedId || session.edited)) {
                    session.removed = true;
                    announced = 'removed';
                    setState({ kind: 'removed' });
                }
                // The map's tiles go with it: the visitor asked for nothing of this tool to stay on the device. The files that
                // make the tool open offline are the tool itself, not the visitor's data, and stay (docs/offline.md).
                if (hadTiles && !(await options.tiles?.clear().catch(() => false))) {
                    // Said as it is: the copy may well be gone while the tiles are not.
                    const reason = t('gpx.keep.reason.failed');
                    if (hadCopy) say(t('gpx.keep.removed_copy_tiles_failed', { reason }));
                    else say(t('gpx.keep.remove_tiles_failed', { reason }));
                    return false;
                }
                tilesKept.value = false;
                // Said as what was really removed: the copy, the tiles, or both.
                if (!hadTiles) say(t('gpx.keep.removed'));
                else say(hadCopy ? t('gpx.keep.removed_both') : t('gpx.keep.removed_tiles'));
                return true;
            } catch (error) {
                say(t('gpx.keep.remove_failed', { reason: t(`gpx.keep.reason.${reasonOf(error)}`) }));
                // What was waiting to be written still is.
                if (session?.edited && !session.removed) schedule();
                return false;
            } finally {
                removing.value = false;
            }
        },
        flush: () => write(),
        dispose() {
            unlisten();
            clearTimer();
        },
    };
}
