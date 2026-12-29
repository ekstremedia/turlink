// Keeping edits across a reload, over the REAL core: what is written and when, what is never written (a trip that was only
// looked at, the example), that a kept trip comes back with its whole undo history, removal, and every way storing or
// reading can fail without the open trip ever being lost. The store is an in-memory one that can be told to fail;
// the real IndexedDB one is tested in the browser (`tests/browser/saved.spec.ts`).
import { shallowRef } from 'vue';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { BLANK_GPX } from '../../resources/js/gpx/blank';
import { MAX_FILE_BYTES } from '../../resources/js/gpx/problems';
import { Journal, createSavedCopy, SAVE_DELAY_MS, type SavedCopy } from '../../resources/js/gpx/saved';
import {
    JOURNAL_ENTRY,
    PROJECTS,
    idbStore,
    StoreError,
    type Save,
    type SavedStore,
    type StoredCopy,
    type StoreProblem,
} from '../../resources/js/gpx/storage';
import { createViewer } from '../../resources/js/gpx/viewer';
import { createI18n, type Messages } from '../../resources/js/i18n';
import nb from '../../lang/nb.json';
import { bytesOf, coreParser, fixtureText } from './support';

const i18n = createI18n(() => ({ locale: 'nb', messages: nb as Messages }));
const text = (key: keyof typeof nb, params?: Record<string, string>) => i18n.t(key, params);

/** A store in memory: one copy at a time, as the real one, that records what it was asked and fails when told to. */
function memoryStore() {
    const store = {
        copy: null as StoredCopy | null,
        saves: [] as Array<{ id: string; withFile: boolean; calls: number }>,
        removals: 0,
        /** The next calls of `save` fail with this. */
        failSave: null as StoreProblem | null,
        failLoad: null as StoreProblem | null,
        failRemove: null as StoreProblem | null,
        failInfo: null as StoreProblem | null,
    };
    const api: SavedStore = {
        async info() {
            if (store.failInfo) throw new StoreError(store.failInfo);
            return store.copy && { id: store.copy.id, name: store.copy.name, savedAt: store.copy.savedAt };
        },
        async load() {
            if (store.failLoad) throw new StoreError(store.failLoad);
            return store.copy && { ...store.copy, journal: store.copy.journal.slice() };
        },
        async save({ id, name, bytes, journal }: Save) {
            if (store.failSave) throw new StoreError(store.failSave);
            // As the real store: a journal for a trip that is not (or no longer) there is "gone", and nothing is made.
            if (!bytes && store.copy?.id !== id) throw new StoreError('gone');
            store.saves.push({ id, withFile: Boolean(bytes), calls: journal.length / JOURNAL_ENTRY });
            store.copy = { id, name, savedAt: 1, bytes: bytes ?? store.copy!.bytes, journal: journal.slice() };
        },
        async remove() {
            if (store.failRemove) throw new StoreError(store.failRemove);
            store.removals++;
            store.copy = null;
        },
    };
    // What a test sets and reads is the one object the methods above use, whichever way it is reached.
    for (const key of Object.keys(store) as Array<keyof typeof store>) {
        Object.defineProperty(api, key, {
            get: () => store[key],
            set: (value) => {
                store[key] = value as never;
            },
            enumerable: true,
        });
    }
    return Object.assign(api, { state: store }) as SavedStore & typeof store & { state: typeof store };
}

type Memory = ReturnType<typeof memoryStore>;

/** The page's stack for keeping: the viewer over the real core and the keeper over `store`. */
function stack(store: SavedStore, firstId = 0) {
    // The example is the loop fixture too (the real one is fetched from our own server, which a unit test has not got).
    const viewer = createViewer(coreParser(), async () => bytesOf(fixtureText('loop')));
    const keep = createSavedCopy(viewer, i18n, store, { delayMs: SAVE_DELAY_MS, newId: counter(firstId) });
    return { viewer, keep };
}

/** Ids `a`, `b`, ... one for each session; another page load starts later in the alphabet when ids must not meet. */
function counter(first = 0) {
    let n = first;
    return () => String.fromCharCode(97 + n++);
}

const gpxFile = (name = 'loop.gpx', body = fixtureText('loop')) => new File([body], name);

/** A move of point `at` a few metres: a change that is a step of its own. */
const move = (at: number, nudge = 0) => ({ op: 'move' as const, at, lon: 8.8 + at * 1e-5 + nudge * 1e-6, lat: 61.5 });

/** The numbers a trip is shown with, for comparing two of them. */
const shown = (viewer: ReturnType<typeof stack>['viewer']) => {
    const state = viewer.state.value;
    if (state.status !== 'ready') throw new Error(`no trip: ${state.status}`);
    const { track } = state;
    return {
        count: track.pointCount,
        totals: track.totals,
        lon: [...track.lon],
        lat: [...track.lat],
        marks: track.marks ? [...track.marks] : null,
        edit: track.edit,
    };
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Lets the keeper's delay pass and the write that follows finish. */
const settle = (ms = SAVE_DELAY_MS) => vi.advanceTimersByTimeAsync(ms + 1);

describe('the journal', () => {
    it('grows by calls of five numbers and hands out copies', () => {
        const journal = new Journal();
        for (let i = 0; i < 1000; i++) journal.push([i, i + 1, i + 2, i + 3, i + 4]);
        expect(journal.length).toBe(1000);

        const snapshot = journal.snapshot();
        expect(snapshot).toHaveLength(5000);
        expect(Array.from(snapshot.slice(-5))).toEqual([999, 1000, 1001, 1002, 1003]);
        journal.push([1, 2, 3, 4, 5]);
        expect(snapshot).toHaveLength(5000);
    });

    it('goes on from a kept journal', () => {
        const journal = new Journal(Float64Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10));
        journal.push([11, 12, 13, 14, 15]);
        expect([...journal.snapshot()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    });
});

describe('named projects on this device', () => {
    beforeEach(() => void vi.useRealTimers());
    const details = { op: 'details', title: 'Førde 🌄 & <år>', description: '☀ mål\n'.repeat(500).trim() } as const;
    const waypoint = { name: 'Drikke & mat', desc: 'Kaldt <vann> 💧', sym: 'water', lat: 60, lon: 12, ele: null };
    const drawing = { op: 'append', at: 0, lon: 10, lat: 60, ele: 20 } as const;

    it.each([
        ['one edit', Float64Array.of(99, 0, 0, 0, 0)],
        ['part of a gesture', Float64Array.of(17, 1, 0, 0, 0, 99, 0, 0, 0, 0)],
    ] as const)('keeps a draft and project from a newer editor with an unknown command (%s)', async (_, journal) => {
        const store = idbStore(new IDBFactory());
        const copy = { id: 'newer', name: 'Coast', savedAt: 1, bytes: bytesOf(fixtureText('loop')), journal };
        await store.save(copy);
        await store.library!.save(copy);
        const { keep } = stack(store);
        await keep.check();

        expect(await keep.restore()).toBe(false);
        expect((await store.load())?.journal).toEqual(journal);
        expect(keep.problem.value).toBe(text('gpx.keep.problem.newer'));
        expect(await keep.openProject(copy.id)).toBe(false);
        expect((await store.library!.load(copy.id))?.journal).toEqual(journal);
        expect(keep.problem.value).toBe(text('gpx.keep.problem.newer'));
    });

    it('never sends an account route or its changes to browser-wide recovery or local projects', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openServer('Account only', bytesOf(fixtureText('loop')));
        expect((await viewer.edit(details)).ok).toBe(true);
        await keep.flush();
        expect(store.saves).toEqual([]);
        expect(store.copy).toBeNull();
        expect(keep.project.value).toBeNull();
        expect(keep.projectDirty.value).toBe(false);
    });

    it('does not open storage for an empty profile, including on an unedited import', async () => {
        const factory = new IDBFactory();
        const open = vi.spyOn(factory, 'open');
        const { viewer, keep } = stack(idbStore(factory));
        await keep.check();
        await viewer.openFile(gpxFile());
        await keep.flush();
        expect(open).not.toHaveBeenCalled();
        expect(await factory.databases()).toEqual([]);
    });

    it.each(['missing', 'refused'])(
        'discovers a saved example without a draft when database listing is %s',
        async (listing) => {
            const factory = new IDBFactory();
            const { viewer, keep } = stack(idbStore(factory));
            await viewer.openExample('Example');
            await keep.saveAs('Saved example');
            const databases = factory.databases.bind(factory);
            if (listing === 'missing') Object.defineProperty(factory, 'databases', { value: undefined });
            else vi.spyOn(factory, 'databases').mockRejectedValue(new Error('unavailable'));
            const reload = stack(idbStore(factory), 10);
            await reload.keep.check();
            expect(reload.keep.projects.value).toEqual([keep.project.value]);
            expect(reload.keep.stored.value).toBeNull();
            expect(await databases()).toHaveLength(1);
        },
    );

    it('refuses to delete a newer save from another tab, including after the project list refreshes', async () => {
        const factory = new IDBFactory();
        const original = stack(idbStore(factory));
        await original.viewer.openDrawing('Drawing');
        await original.keep.saveAs('Original');
        const second = stack(idbStore(factory), 10);
        await second.keep.check();
        const shown = second.keep.projects.value[0]!;
        await original.viewer.edit(details);
        expect(await original.keep.save()).toBe(true);
        expect(await second.keep.deleteProject(shown.id)).toBe(false);
        expect(second.keep.problem.value).toBe(text('gpx.menu.project_conflict'));
        await second.keep.check();
        expect(await second.keep.deleteProject(shown.id, shown.savedAt)).toBe(false);
        expect(await second.keep.openProject(shown.id)).toBe(true);
        expect(second.viewer.state.value).toMatchObject({ track: { title: details.title } });
        expect(await second.keep.deleteProject(shown.id)).toBe(true);
    });

    it('still lists and opens healthy projects when one library record is damaged', async () => {
        const factory = new IDBFactory();
        const { viewer, keep } = stack(idbStore(factory));
        await viewer.openExample('Example');
        expect(await keep.saveAs('Healthy')).toBe(true);
        await new Promise<void>((resolve, reject) => {
            const db = factory.open(PROJECTS);
            db.onerror = () => reject(db.error);
            db.onsuccess = () => {
                const tx = db.result.transaction('info', 'readwrite');
                tx.objectStore('info').put({ id: 'broken' }, 'broken');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error);
                db.result.close();
            };
        });
        const other = stack(idbStore(factory), 10);
        await other.keep.check();
        expect(other.keep.projects.value).toEqual([keep.project.value]);
        expect(await other.keep.openProject(keep.project.value!.id)).toBe(true);
    });

    it('keeps imported bytes and a separate automatic draft when saving a project after a first edit', async () => {
        const store = idbStore(new IDBFactory());
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile('source.gpx'));
        expect(viewer.state.value).toMatchObject({ name: 'source.gpx' });
        await viewer.edit({ op: 'delete', at: 5 });
        await keep.flush();
        const automatic = await store.load();
        expect(await keep.saveAs('Named project')).toBe(true);
        expect(viewer.state.value).toMatchObject({ name: 'Named project' });
        await viewer.edit(details);
        expect(await keep.save()).toBe(true);
        const separate = stack(store, 10);
        await separate.keep.check();
        expect(await separate.keep.openProject(keep.project.value!.id)).toBe(true);
        const shown = separate.viewer.state.value;
        if (shown.status !== 'ready') throw new Error('no project');
        expect(new TextDecoder().decode(shown.original)).toEqual(fixtureText('loop'));
        expect(shown.track).toMatchObject({ title: details.title, edit: { undo: 2 } });
        expect(await store.load()).toEqual(automatic);
        expect(await separate.keep.restore()).toBe(true);
        expect(separate.viewer.state.value).toMatchObject({ name: 'source.gpx', track: { edit: { undo: 1 } } });
        expect(separate.keep.project.value).toBeNull();
    });

    it('lists without creating storage and saves an example only on request, separate from the automatic draft', async () => {
        const factory = new IDBFactory();
        const store = idbStore(factory);
        const { viewer, keep } = stack(store);
        await keep.check();
        expect(await factory.databases()).toEqual([]);
        await viewer.openDrawing('Drawing');
        await viewer.edit(drawing);
        await keep.flush();
        const source = await store.load();
        expect(source?.name).toBe('Drawing');
        await viewer.openExample('Example');
        await viewer.edit(details);
        await keep.flush();
        expect(keep.projects.value).toEqual([]);
        expect(await keep.saveAs('  My example  ')).toBe(true);
        const project = keep.project.value!;
        expect(project.name).toBe('My example');
        await viewer.edit({ op: 'waypoint', at: 0, waypoint });
        expect(keep.projectDirty.value).toBe(true);
        await keep.flush();
        expect(await store.load()).toEqual(source);
        // Removing the automatic draft leaves named projects untouched.
        const reload = stack(store, 10);
        await reload.keep.check();
        expect(reload.keep.projects.value).toEqual([project]);
        expect(await reload.keep.remove()).toBe(true);
        expect(await store.load()).toBeNull();
        expect(await reload.keep.openProject(project.id)).toBe(true);
        expect(reload.viewer.state.value).toMatchObject({
            status: 'ready',
            track: {
                title: details.title,
                description: details.description,
                waypoints: [],
                edit: { undo: 1 },
            },
        });
        expect(await keep.save()).toBe(true);
        expect(keep.projectDirty.value).toBe(false);
        // A stale tab must not overwrite the new waypoint.
        await reload.viewer.edit({ op: 'undo' });
        expect(await reload.keep.save()).toBe(false);
        expect(reload.keep.problem.value).not.toBe('');
        expect(await reload.keep.openProject(project.id)).toBe(true);
        expect(reload.viewer.state.value).toMatchObject({ track: { waypoints: [waypoint], edit: { undo: 2 } } });
    });

    it('saves, forks, duplicates and removes projects without overwriting the active name or the source history', async () => {
        const store = idbStore(new IDBFactory());
        const { viewer, keep } = stack(store);
        await viewer.openDrawing('Drawing');
        await viewer.edit(details);
        await keep.flush();
        expect(await store.load()).not.toBeNull();
        expect(await keep.save('Original')).toBe(true);
        const original = keep.project.value!;
        await viewer.edit(drawing);
        expect(await keep.saveAs('Alternate')).toBe(true);
        const alternate = keep.project.value!;
        await viewer.edit({ op: 'waypoint', at: 0, waypoint });
        expect(await keep.duplicate('Copy')).toBe(true);
        expect(keep.project.value).toEqual(alternate);
        expect(keep.projectDirty.value).toBe(true);
        const copy = keep.projects.value[0]!;
        expect(copy.name).toBe('Copy');
        expect(new Set(keep.projects.value.map((p) => p.id)).size).toBe(3);
        await keep.check();
        expect(keep.project.value).toEqual(alternate);
        expect(await keep.openProject(original.id)).toBe(true);
        expect(viewer.state.value).toMatchObject({
            track: { pointCount: 0, title: details.title, waypoints: [], edit: { undo: 1 } },
        });
        expect(await keep.openProject(alternate.id)).toBe(true);
        expect(viewer.state.value).toMatchObject({ track: { pointCount: 1, waypoints: [], edit: { undo: 2 } } });
        expect(await keep.openProject(copy.id)).toBe(true);
        expect(viewer.state.value).toMatchObject({
            track: { pointCount: 1, waypoints: [waypoint], edit: { undo: 3 } },
        });
        expect(await keep.deleteProject(alternate.id)).toBe(true);
        expect(keep.project.value?.id).toBe(copy.id);
        expect(await keep.deleteProject(copy.id)).toBe(true);
        expect(keep.project.value).toBeNull();
        await keep.check();
        expect(keep.projects.value).toEqual([original]);
        expect(await keep.openProject(copy.id)).toBe(false);
        expect(await keep.openProject(original.id)).toBe(true);
    });

    it('replays text, waypoint replacements, deletion and grouped geometry together with undo and redo', async () => {
        const store = idbStore(new IDBFactory());
        const { viewer, keep } = stack(store);
        await viewer.openDrawing('Drawing');
        await viewer.edit({ op: 'gesture', edits: [drawing, { ...drawing, at: 1, lon: 10.5 }] });
        await viewer.edit(details);
        await viewer.edit({ op: 'waypoint', at: 0, waypoint });
        const changed = { ...waypoint, name: null, desc: 'Árbol', ele: 0, sym: null };
        await viewer.edit({ op: 'waypoint', at: 0, waypoint: changed });
        expect((await viewer.edit({ op: 'waypoint', at: 8, waypoint: null })).ok).toBe(false);
        await viewer.edit({ op: 'waypoint', at: 0, waypoint: null });
        await viewer.edit({ op: 'undo' });
        await keep.flush();
        const loaded = stack(store, 10);
        await loaded.keep.check();
        expect(await loaded.keep.restore()).toBe(true);
        expect(loaded.viewer.state.value).toMatchObject({
            track: {
                pointCount: 2,
                title: details.title,
                description: details.description,
                waypoints: [changed],
                edit: { undo: 4, redo: 1 },
            },
        });
        expect(await loaded.viewer.exportGpx()).toMatchObject({ ok: true, name: details.title });
        await loaded.viewer.edit({ op: 'redo' });
        expect(loaded.viewer.state.value).toMatchObject({ track: { waypoints: [] } });
        await loaded.viewer.edit({ op: 'undo' });
        await loaded.viewer.edit({ op: 'undo' });
        expect(loaded.viewer.state.value).toMatchObject({ track: { waypoints: [waypoint] } });
        await loaded.keep.flush();
        const another = stack(store, 20);
        await another.keep.check();
        expect(await another.keep.restore()).toBe(true);
        expect(another.viewer.state.value).toMatchObject({
            track: { waypoints: [waypoint], edit: { undo: 3, redo: 2 } },
        });
    });
});

describe('what is kept, and when', () => {
    it('keeps nothing of a trip that was only looked at, however long it is open', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);

        await viewer.openFile(gpxFile());
        await settle(60_000);

        expect(store.state.saves).toEqual([]);
        expect(keep.state.value).toEqual({ kind: 'unedited' });
        expect(store.state.copy).toBeNull();
    });

    it('never keeps the example trip, edited or not', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);

        await viewer.openExample('Example');
        expect(keep.state.value).toEqual({ kind: 'example' });
        await viewer.edit(move(3));
        await viewer.edit({ op: 'delete', at: 10 });
        await settle(60_000);
        await keep.flush();

        expect(store.state.saves).toEqual([]);
        expect(keep.state.value).toEqual({ kind: 'example' });
    });

    it('writes the file once with the first edit and only the journal after it, and says so once', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());

        await viewer.edit(move(3));
        expect(keep.state.value).toEqual({ kind: 'saving' });
        await settle();
        expect(keep.state.value).toEqual({ kind: 'saved' });
        expect(keep.stored.value).toMatchObject({ id: 'a', name: 'loop.gpx' });
        expect(keep.announcement.value).toBe(text('gpx.keep.saved', { name: 'loop.gpx' }));
        // The inspector's line shows it already, so the note has it for a screen reader only and moves nothing.
        expect(keep.quiet.value).toBe(true);
        const said = keep.said.value;

        await viewer.edit(move(4));
        await settle();
        await viewer.edit({ op: 'delete', at: 9 });
        await settle();

        expect(store.state.saves).toEqual([
            { id: 'a', withFile: true, calls: 1 },
            { id: 'a', withFile: false, calls: 2 },
            { id: 'a', withFile: false, calls: 3 },
        ]);
        expect(keep.said.value, 'saved is news once, not once a second').toBe(said);
    });

    // A page can be closed or killed at any moment, and what is only waiting is lost then.
    it('has an edit written a quarter of a second after it, the file the first time and the journal after', async () => {
        const store = memoryStore();
        const { viewer } = stack(store);
        await viewer.openFile(gpxFile());

        await viewer.edit(move(3));
        await vi.advanceTimersByTimeAsync(251);
        await viewer.edit(move(4));
        await vi.advanceTimersByTimeAsync(251);

        expect(store.state.saves).toEqual([
            { id: 'a', withFile: true, calls: 1 },
            { id: 'a', withFile: false, calls: 2 },
        ]);
    });

    it('writes edits made close together as one write', async () => {
        const store = memoryStore();
        const { viewer } = stack(store);
        await viewer.openFile(gpxFile());

        for (let i = 0; i < 20; i++) await viewer.edit(move(5, i));
        await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS / 2);
        expect(store.state.saves).toHaveLength(0);
        await settle();

        // Twenty calls, one write: the file once, and a journal with all twenty.
        expect(store.state.saves).toEqual([{ id: 'a', withFile: true, calls: 20 }]);
    });

    it('keeps the file bytes exactly as they were opened', async () => {
        const store = memoryStore();
        const { viewer } = stack(store);
        const body = fixtureText('loop');
        await viewer.openFile(gpxFile('loop.gpx', body));

        await viewer.edit(move(3));
        await settle();

        expect(new TextDecoder().decode(store.state.copy!.bytes)).toBe(body);
    });

    it('does not count turning a suggestion down as a change, until there is one', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile('spikes.gpx', fixtureText('spikes-timed')));
        const state = viewer.state.value;
        if (state.status !== 'ready') throw new Error('not open');
        expect(state.suggestions.length).toBeGreaterThan(0);

        await viewer.edit({ op: 'reject', at: state.suggestions[0]!.first });
        await settle(60_000);
        expect(store.state.saves).toEqual([]);
        expect(keep.state.value).toEqual({ kind: 'unedited' });

        await viewer.edit(move(2));
        await settle();
        // The turned-down suggestion is in the journal that was kept with the first change.
        expect(store.state.saves).toEqual([{ id: 'a', withFile: true, calls: 2 }]);
    });

    it('writes what is waiting when the page is hidden, and when another file is opened', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));

        await keep.flush();
        expect(store.state.saves).toEqual([{ id: 'a', withFile: true, calls: 1 }]);

        await viewer.edit(move(4));
        await viewer.openFile(gpxFile('other.gpx', fixtureText('two-segments')));
        await vi.advanceTimersByTimeAsync(0);
        expect(store.state.saves.at(-1)).toEqual({ id: 'a', withFile: false, calls: 2 });
        expect(keep.state.value).toEqual({ kind: 'unedited' });
    });

    it('keeps one trip: editing another file replaces the one that was kept', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile('first.gpx'));
        await viewer.edit(move(3));
        await settle();
        await viewer.openFile(gpxFile('second.gpx', fixtureText('two-segments')));
        await viewer.edit(move(1));
        await settle();

        expect(store.state.copy).toMatchObject({ id: 'b', name: 'second.gpx' });
        expect(keep.stored.value).toMatchObject({ id: 'b' });
    });
});

describe('coming back after a reload', () => {
    it('keeps a whole gesture across reopening and restores every original column with one undo', async () => {
        const store = memoryStore();
        const before = stack(store);
        await before.viewer.openFile(gpxFile());
        const original = shown(before.viewer);
        await before.viewer.edit({ op: 'gesture', edits: [move(3), move(6), move(25)] });
        await settle();
        const after = stack(store);
        await after.keep.check();
        expect(await after.keep.restore()).toBe(true);
        expect(shown(after.viewer)).toEqual(shown(before.viewer));
        expect(shown(after.viewer).edit.undo).toBe(1);
        await after.viewer.edit({ op: 'undo' });
        expect({ ...shown(after.viewer), edit: undefined }).toEqual({ ...original, edit: undefined });
    });

    /** Edits `loop` in one stack, "reloads" (a new stack over the same store) and returns both. */
    async function editedAndReloaded() {
        const store = memoryStore();
        const before = stack(store);
        await before.viewer.openFile(gpxFile());
        await before.viewer.edit(move(3));
        await before.viewer.edit({ op: 'insert', after: 6, lon: 8.80005, lat: 61.50054 });
        await before.viewer.edit({ op: 'delete', at: 12 });
        await before.viewer.edit({ op: 'undo' });
        await settle();
        const after = stack(store);
        await after.keep.check();
        return { store, before, after };
    }

    it('offers the kept trip, with its name, to a page that has no trip open', async () => {
        const { after } = await editedAndReloaded();

        expect(after.keep.stored.value).toMatchObject({ name: 'loop.gpx' });
        expect(after.viewer.state.value).toEqual({ status: 'idle' });
    });

    it('leaves a newer file alone if it opens while Continue editing is reading the draft', async () => {
        const { after } = await editedAndReloaded();
        const restoring = after.keep.restore();
        await after.viewer.openFile(gpxFile('new.gpx'));
        expect(await restoring).toBe(false);
        expect(after.viewer.state.value).toMatchObject({
            status: 'ready',
            name: 'new.gpx',
            track: { edit: { undo: 0 } },
        });
    });

    it('opens the trip as it was, marks and numbers included, with its undo and redo history', async () => {
        const { before, after } = await editedAndReloaded();
        const was = shown(before.viewer);

        expect(await after.keep.restore()).toBe(true);

        expect(shown(after.viewer)).toEqual(was);
        expect(was.edit).toMatchObject({ undo: 2, redo: 1 });
        expect(after.keep.announcement.value).toBe(text('gpx.keep.restored', { name: 'loop.gpx' }));
        expect(after.keep.state.value).toEqual({ kind: 'saved' });
        // Undo all the way back: the file as it was opened, to the last bit.
        await after.viewer.edit({ op: 'reset' });
        const reset = shown(after.viewer);
        const clean = stack(memoryStore());
        await clean.viewer.openFile(gpxFile());
        const untouched = shown(clean.viewer);
        expect({ ...reset, edit: undefined }).toEqual({ ...untouched, edit: undefined });
        expect(reset.edit).toMatchObject({ undo: 0, redo: 3 });
        expect(reset.marks).toBeNull();
        // And forward again: the two steps that were done come back, and the one that was undone is still to redo.
        await after.viewer.edit({ op: 'redo' });
        await after.viewer.edit({ op: 'redo' });
        expect(shown(after.viewer)).toEqual(was);
    });

    describe('a route that was drawn', () => {
        const point = (at: number) => ({
            op: 'append' as const,
            at,
            lon: 8.8 + at * 0.002,
            lat: 61.5,
            ele: 1000 + at * 10,
        });

        it('is not kept before its first point, and from it on is a changed trip: the blank file and the calls', async () => {
            const store = memoryStore();
            const { viewer, keep } = stack(store);

            await viewer.openDrawing('Tegnet rute');
            await settle(60_000);
            expect(store.state.saves, 'an empty route is nothing to keep').toEqual([]);
            expect(keep.state.value).toEqual({ kind: 'unedited' });

            await viewer.edit(point(0));
            await settle();

            expect(store.state.saves).toEqual([{ id: 'a', withFile: true, calls: 1 }]);
            expect(new TextDecoder().decode(store.state.copy!.bytes)).toBe(BLANK_GPX);
            expect(keep.state.value).toEqual({ kind: 'saved' });
        });

        it('is not kept once every point is undone: the kept copy is deleted, and the next point keeps the history on again', async () => {
            const store = memoryStore();
            const { viewer, keep } = stack(store);
            await viewer.openDrawing('Tegnet rute');
            await viewer.edit(point(0));
            await settle();
            expect(store.state.copy).not.toBeNull();
            expect(keep.stored.value).not.toBeNull();

            await viewer.edit({ op: 'undo' });
            await settle(60_000);

            expect(store.state.copy, 'nothing is left to come back to').toBeNull();
            expect(keep.stored.value).toBeNull();
            expect(keep.state.value).toEqual({ kind: 'unedited' });

            // The route is drawn again: it is a copy again, from the same blank file, with all three calls.
            await viewer.edit(point(0));
            await settle();
            expect(store.state.saves.at(-1)).toEqual({ id: 'a', withFile: true, calls: 3 });
            expect(new TextDecoder().decode(store.state.copy!.bytes)).toBe(BLANK_GPX);
            expect(keep.state.value).toEqual({ kind: 'saved' });
        });

        it('is not offered after a reload when the route that was kept was undone to nothing before', async () => {
            const store = memoryStore();
            const before = stack(store);
            await before.viewer.openDrawing('Tegnet rute');
            await before.viewer.edit(point(0));
            await before.viewer.edit(point(1));
            await settle();
            // Restored in a second visit, which takes the points back one at a time.
            const second = stack(store);
            await second.keep.check();
            expect(await second.keep.restore()).toBe(true);
            await second.viewer.edit({ op: 'undo' });
            await second.viewer.edit({ op: 'undo' });
            await settle(60_000);

            const third = stack(store);
            await third.keep.check();

            expect(third.keep.stored.value).toBeNull();
            expect(store.state.copy).toBeNull();
        });

        it('comes back after a reload as the same route, heights, marks and history included, drawn and without an original', async () => {
            const store = memoryStore();
            const before = stack(store);
            await before.viewer.openDrawing('Tegnet rute');
            for (let i = 0; i < 4; i++) await before.viewer.edit(point(i));
            await before.viewer.edit({ op: 'split', at: 1 });
            await before.viewer.edit({ op: 'undo' });
            await settle();
            const was = shown(before.viewer);

            const after = stack(store);
            await after.keep.check();
            expect(await after.keep.restore()).toBe(true);

            expect(shown(after.viewer)).toEqual(was);
            expect(was.edit).toMatchObject({ drawn: true, original: null, undo: 4, redo: 1 });
            await after.viewer.edit({ op: 'redo' });
            const state = after.viewer.state.value;
            expect(state.status === 'ready' && state.track.starts).toEqual([0, 2]);
            // All the way back: the empty route again, still drawn.
            await after.viewer.edit({ op: 'reset' });
            expect(shown(after.viewer)).toMatchObject({ count: 0, edit: { drawn: true } });
        });
    });

    it('goes on from the kept journal: a second reload has all the edits, old and new', async () => {
        const { store, after } = await editedAndReloaded();
        await after.keep.restore();
        await after.viewer.edit(move(8));
        await settle();
        expect(store.state.saves.at(-1)).toMatchObject({ withFile: false, calls: 5 });
        const was = shown(after.viewer);

        const third = stack(store);
        await third.keep.check();
        await third.keep.restore();

        expect(shown(third.viewer)).toEqual(was);
    });

    it('does not write a trip again that was only restored', async () => {
        const { store, after } = await editedAndReloaded();
        const writes = store.state.saves.length;

        await after.keep.restore();
        await after.keep.flush();
        await settle(60_000);

        expect(store.state.saves).toHaveLength(writes);
    });

    it('says what is wrong, and removes the copy, when the saved trip does not open', async () => {
        const { store, after } = await editedAndReloaded();
        store.state.copy = { ...store.state.copy!, bytes: bytesOf('this is not a GPX file') };

        expect(await after.keep.restore()).toBe(false);

        expect(after.keep.problem.value).toBe(text('gpx.keep.problem.corrupt'));
        expect(store.state.copy).toBeNull();
        expect(after.keep.stored.value).toBeNull();
        expect(after.viewer.state.value).toEqual({ status: 'idle' });
    });

    it('says the same, and removes the copy, when its journal does not fit the file', async () => {
        const { store, after } = await editedAndReloaded();
        // A call that deletes a point that is not there.
        store.state.copy = { ...store.state.copy!, journal: Float64Array.of(4, 99999, 0, 0) };

        expect(await after.keep.restore()).toBe(false);

        expect(after.keep.problem.value).toBe(text('gpx.keep.problem.corrupt'));
        expect(store.state.copy).toBeNull();
    });

    it('leaves a trip that another tab kept while the damaged one was being opened', async () => {
        const { store, after } = await editedAndReloaded();
        const newer = { ...store.state.copy!, id: 'z', name: 'another tab.gpx' };
        store.state.copy = { ...store.state.copy!, bytes: bytesOf('this is not a GPX file') };
        const original = after.viewer.restore;
        vi.spyOn(after.viewer, 'restore').mockImplementation(async (...copy) => {
            const outcome = await original(...copy);
            store.state.copy = newer;
            return outcome;
        });

        expect(await after.keep.restore()).toBe(false);

        expect(after.keep.problem.value).toBe(text('gpx.keep.problem.corrupt'));
        expect(store.state.copy).toBe(newer);
        expect(after.keep.stored.value).toMatchObject({ name: 'another tab.gpx' });
    });

    it('keeps the copy when it was the core that could not start', async () => {
        const { store, after } = await editedAndReloaded();
        const restore = vi.spyOn(after.viewer, 'restore').mockResolvedValue({ ok: false, code: 'core_unavailable' });

        expect(await after.keep.restore()).toBe(false);

        expect(restore).toHaveBeenCalled();
        expect(after.keep.problem.value).toBe(text('gpx.keep.problem.core'));
        expect(store.state.copy).not.toBeNull();
        expect(after.keep.stored.value).not.toBeNull();
    });

    describe("over the page's own parser", () => {
        const PARSE = '../../resources/js/gpx/parse';
        afterEach(() => {
            vi.doUnmock(PARSE);
            vi.unstubAllGlobals();
        });

        /** What `Gpx.vue` puts together: the kept trip, the viewer and the real parser over the worker `spawn` makes. */
        async function reloadedWith(spawn: () => Worker) {
            const { store } = await editedAndReloaded();
            vi.stubGlobal('Worker', class {});
            vi.resetModules();
            const { createParser } = await import('../../resources/js/gpx/parser');
            const parser = createParser(spawn);
            const keep = createSavedCopy(createViewer(parser), i18n, store, { newId: counter(5) });
            parser.warm();
            await keep.check();
            expect(keep.stored.value).not.toBeNull();
            return { store, keep, parser };
        }

        it('keeps the copy when neither the worker nor the reader could be fetched', async () => {
            vi.doMock(PARSE, () => {
                throw new TypeError('Failed to fetch dynamically imported module');
            });
            const lost = { postMessage() {}, terminate() {} } as unknown as Worker;
            const { store, keep } = await reloadedWith(() => lost);
            lost.onerror!(new ErrorEvent('error', { cancelable: true }));

            expect(await keep.restore()).toBe(false);

            expect(store.state.copy).not.toBeNull();
            expect(store.state.removals).toBe(0);
            expect(keep.stored.value).not.toBeNull();
            expect(keep.problem.value).toBe(text('gpx.keep.problem.core'));
        });

        it('keeps the copy when the page goes away while it is being opened', async () => {
            const slow = { postMessage() {}, terminate() {} } as unknown as Worker;
            const { store, keep, parser } = await reloadedWith(() => slow);

            const opening = keep.restore();
            await settle();
            keep.dispose();
            parser.dispose();

            expect(await opening).toBe(false);
            expect(store.state.copy).not.toBeNull();
            expect(store.state.removals).toBe(0);
        });
    });

    it.each(['unreadable', 'no_file', 'too_large', 'a code of a later core'])(
        'keeps the copy at a code that does not say its content is damaged: %s',
        async (code) => {
            const { store, after } = await editedAndReloaded();
            vi.spyOn(after.viewer, 'restore').mockResolvedValue({ ok: false, code });

            expect(await after.keep.restore()).toBe(false);

            expect(after.keep.problem.value).toBe(text('gpx.keep.problem.core'));
            expect(store.state.removals).toBe(0);
            expect(after.keep.stored.value).not.toBeNull();
        },
    );

    it('keeps the copy and says nothing when another file was opened while it was being opened', async () => {
        const { store, after } = await editedAndReloaded();
        const original = after.viewer.restore;
        // The visitor uses the example while the copy is being opened: the restore is overtaken (`superseded`).
        vi.spyOn(after.viewer, 'restore').mockImplementation((name, bytes, journal) => {
            const running = original(name, bytes, journal);
            void after.viewer.openExample('Example');
            return running;
        });

        expect(await after.keep.restore()).toBe(false);
        await settle();

        // Not the copy's fault: it is still there, offered as before, and no text says otherwise.
        expect(after.keep.problem.value).toBe('');
        expect(store.state.copy).not.toBeNull();
        expect(store.state.removals).toBe(0);
        expect(after.keep.stored.value).toMatchObject({ name: 'loop.gpx' });
        expect(after.keep.announcement.value).not.toBe(text('gpx.keep.restored', { name: 'loop.gpx' }));
        // What the visitor asked for last is what is open.
        expect(after.viewer.state.value.status).toBe('ready');
        expect(after.keep.state.value).toEqual({ kind: 'example' });
    });

    it('offers a trip that was edited and then undone all the way back, with the edits ready to redo', async () => {
        const store = memoryStore();
        const before = stack(store);
        await before.viewer.openFile(gpxFile());
        await before.viewer.edit(move(3));
        await before.viewer.edit(move(5));
        await before.viewer.edit({ op: 'reset' });
        await settle();
        const after = stack(store);
        await after.keep.check();

        // The copy is there (it was edited, and "edited" is what the offer says), and it is honest: it opens at the
        // file as it was, with the two changes to redo.
        expect(after.keep.stored.value).toMatchObject({ name: 'loop.gpx' });
        expect(await after.keep.restore()).toBe(true);
        expect(shown(after.viewer).edit).toMatchObject({ undo: 0, redo: 2 });
    });

    it('clears what was said about the kept copy when another trip is opened', async () => {
        const { after } = await editedAndReloaded();
        vi.spyOn(after.viewer, 'restore').mockResolvedValue({ ok: false, code: 'core_unavailable' });
        await after.keep.restore();
        expect(after.keep.problem.value).toBe(text('gpx.keep.problem.core'));

        await after.viewer.openFile(gpxFile('another.gpx'));

        expect(after.keep.problem.value).toBe('');
    });

    it('discards a copy made by an older version of the tool, with a message, when the page looks for it', async () => {
        const store = memoryStore();
        store.failInfo = 'version';
        const { keep } = stack(store);

        await keep.check();

        expect(keep.problem.value).toBe(text('gpx.keep.problem.version'));
        expect(keep.stored.value).toBeNull();
        expect(store.state.removals).toBe(1);
    });

    it('keeps a copy made by a newer version of the tool, says how to open it, and writes nothing over it', async () => {
        const { store } = await editedAndReloaded();
        store.failInfo = 'newer';
        const { viewer, keep } = stack(store, 5);

        await keep.check();

        expect(keep.problem.value).toBe(text('gpx.keep.problem.newer'));
        expect(keep.stored.value).toBeNull();

        await viewer.openFile(gpxFile('other.gpx', fixtureText('waypoints')));
        await viewer.edit(move(0));
        await settle();

        expect(keep.state.value).toEqual({ kind: 'failed', reason: 'failed' });
        expect(store.state.copy).toMatchObject({ name: 'loop.gpx' });
        expect(store.state.removals).toBe(0);
    });

    it('keeps a copy that a newer version replaced between the offer and the press', async () => {
        const { store, after } = await editedAndReloaded();
        store.failLoad = 'newer';

        expect(await after.keep.restore()).toBe(false);

        expect(after.keep.problem.value).toBe(text('gpx.keep.problem.newer'));
        expect(store.state.removals).toBe(0);
    });

    it('discards a damaged record the same way, and a store that cannot be read says nothing at load', async () => {
        const damaged = memoryStore();
        damaged.failInfo = 'corrupt';
        const first = stack(damaged);
        await first.keep.check();
        expect(first.keep.problem.value).toBe(text('gpx.keep.problem.corrupt'));
        expect(damaged.state.removals).toBe(1);

        // No storage at all: nothing to offer, and no complaint to a visitor who has done nothing yet.
        const none = memoryStore();
        none.failInfo = 'unavailable';
        const second = stack(none);
        await second.keep.check();
        expect(second.keep.problem.value).toBe('');
        expect(second.keep.stored.value).toBeNull();
        expect(none.state.removals).toBe(0);
    });

    describe('when the page could not find out what is kept', () => {
        /** Another visit whose look for "loop.gpx" at page load ended in `problem`; the storage goes on like that. */
        async function unknown(problem: StoreProblem = 'failed') {
            const { store } = await editedAndReloaded();
            const { viewer, keep } = stack(store, 5);
            store.failInfo = problem;
            await keep.check();
            expect(keep.stored.value).toBeNull();
            return { store, viewer, keep };
        }
        type SavedPage = Awaited<ReturnType<typeof unknown>>;
        const other = () => gpxFile('other.gpx', fixtureText('waypoints'));
        const tooLarge = () => Object.defineProperty(gpxFile('huge.gpx'), 'size', { value: MAX_FILE_BYTES + 1 });

        it.each(['failed', 'blocked'] as const)(
            'looks again when a file is opened, so that the line names what a change replaces: %s',
            async (problem) => {
                const { store, viewer, keep } = await unknown(problem);
                store.failInfo = null;

                await viewer.openFile(other());
                await settle();
                // What `TripKeepLine.vue` reads to say that a change replaces "loop.gpx".
                expect(keep.state.value).toEqual({ kind: 'unedited' });
                expect(keep.stored.value).toMatchObject({ name: 'loop.gpx' });
                expect(store.state.copy).toMatchObject({ name: 'loop.gpx' });

                await viewer.edit(move(0));
                await settle();
                expect(store.state.copy).toMatchObject({ name: 'other.gpx' });
            },
        );

        it('offers the kept trip once a later look finds it, and looks no more after that', async () => {
            const { store, keep } = await unknown();
            await keep.checkAgain();
            expect(keep.stored.value).toBeNull();
            store.failInfo = null;
            const look = vi.spyOn(store, 'info');

            await keep.checkAgain();
            await keep.checkAgain();

            expect(keep.stored.value).toMatchObject({ name: 'loop.gpx' });
            expect(look).toHaveBeenCalledTimes(1);
            expect(await keep.restore()).toBe(true);
        });

        it('writes nothing over it while the storage cannot say, tells why, and does so at a later change', async () => {
            const { store, viewer, keep } = await unknown();
            await viewer.openFile(other());
            await viewer.edit(move(0));
            await settle();

            expect(store.state.copy).toMatchObject({ name: 'loop.gpx' });
            expect(keep.state.value).toEqual({ kind: 'failed', reason: 'failed' });
            expect(shown(viewer).edit.undo).toBe(1);

            // The storage answers now. The line says what is replaced before the change after it does that.
            store.failInfo = null;
            await viewer.edit(move(0, 1));
            await settle();
            expect(store.state.copy).toMatchObject({ name: 'loop.gpx' });
            expect(keep.state.value).toEqual({ kind: 'unedited' });
            expect(keep.stored.value).toMatchObject({ name: 'loop.gpx' });

            await viewer.edit(move(0, 2));
            await settle();
            expect(store.state.copy).toMatchObject({ name: 'other.gpx' });
            expect(store.state.saves.at(-1)).toMatchObject({ withFile: true, calls: 3 });
            expect(keep.state.value).toEqual({ kind: 'saved' });
        });

        /** "other.gpx" with one change, made while the storage could not say, and "loop.gpx" found since. */
        async function foundTooLate() {
            const { store, viewer, keep } = await unknown();
            await viewer.openFile(other());
            store.failInfo = null;
            await viewer.edit(move(0));
            await settle();
            expect(keep.stored.value).toMatchObject({ name: 'loop.gpx' });
            expect(store.state.copy).toMatchObject({ name: 'loop.gpx' });
            return { store, viewer, keep };
        }

        it.each([
            ['the page is hidden or closed', ({ keep }: SavedPage) => keep.flush()],
            ['another file is opened', ({ viewer }: SavedPage) => viewer.openFile(gpxFile('third.gpx'))],
            ['a file that is too large is chosen', ({ viewer }: SavedPage) => viewer.openFile(tooLarge())],
        ])('does not replace the trip it has just named when %s, only at the next change', async (_, happens) => {
            const page = await foundTooLate();

            await happens(page);
            await settle();

            expect(page.store.state.copy).toMatchObject({ name: 'loop.gpx' });
            expect(page.keep.stored.value).toMatchObject({ name: 'loop.gpx' });
        });

        it('opens the kept trip, not over it, when the person goes back to it after the line has named it', async () => {
            const { store, viewer, keep } = await foundTooLate();

            expect(await keep.restore()).toBe(true);
            await viewer.edit(move(8));
            await settle();

            expect(store.state.copy).toMatchObject({ name: 'loop.gpx' });
            expect(keep.state.value).toEqual({ kind: 'saved' });
        });

        it('names a trip that is found when the page is shown again before a change replaces it', async () => {
            const { store, viewer, keep } = await unknown();
            await viewer.openFile(other());
            await viewer.edit(move(0));
            await settle();
            expect(keep.state.value).toEqual({ kind: 'failed', reason: 'failed' });
            store.failInfo = null;

            await keep.checkAgain();
            await settle();

            expect(keep.state.value).toEqual({ kind: 'unedited' });
            expect(keep.stored.value).toMatchObject({ name: 'loop.gpx' });
            await keep.flush();
            expect(store.state.copy).toMatchObject({ name: 'loop.gpx' });

            await viewer.edit(move(0, 1));
            await settle();
            expect(store.state.copy).toMatchObject({ name: 'other.gpx' });
            expect(store.state.saves.at(-1)).toMatchObject({ withFile: true, calls: 2 });
        });

        it('keeps the changes as soon as a later look finds that nothing is kept', async () => {
            const store = memoryStore();
            const { viewer, keep } = stack(store);
            store.failInfo = 'failed';
            await keep.check();
            await viewer.openFile(other());
            await viewer.edit(move(0));
            await settle();
            expect(store.state.copy).toBeNull();
            store.failInfo = null;

            await keep.checkAgain();
            await settle();

            expect(store.state.copy).toMatchObject({ name: 'other.gpx' });
            expect(keep.state.value).toEqual({ kind: 'saved' });
        });

        it.each(['before', 'after'])(
            'writes nothing over it when a file is changed before the first look has answered, %s the write',
            async (when) => {
                const { store } = await editedAndReloaded();
                const { viewer, keep } = stack(store, 5);
                let answer = () => {};
                // The storage's own code comes over the network too, so the first answer can take seconds.
                vi.spyOn(store, 'info').mockImplementationOnce(async () => {
                    await new Promise<void>((resolve) => (answer = resolve));
                    return store.info();
                });
                void keep.check();
                await viewer.openFile(other());
                await viewer.edit(move(0));
                if (when === 'after') await settle();

                answer();
                await settle();

                expect(store.state.copy).toMatchObject({ name: 'loop.gpx' });
                expect(keep.state.value).toEqual({ kind: 'unedited' });
                expect(keep.stored.value).toMatchObject({ name: 'loop.gpx' });
                await viewer.edit(move(0, 1));
                await settle();
                expect(store.state.copy).toMatchObject({ name: 'other.gpx' });
            },
        );

        it('writes nothing over a trip that it lost sight of when another tab replaced its own', async () => {
            const { store, after } = await editedAndReloaded();
            expect(await after.keep.restore()).toBe(true);
            store.copy = { ...store.copy!, id: 'z', name: 'another tab.gpx' };
            store.failInfo = 'failed';
            await after.viewer.edit(move(8));
            await settle();
            expect(after.keep.state.value).toEqual({ kind: 'gone' });

            await after.viewer.openFile(other());
            await after.viewer.edit(move(0));
            await settle();

            expect(store.state.copy).toMatchObject({ name: 'another tab.gpx' });
        });

        it('keeps the first change at once when it turns out that nothing was kept', async () => {
            const store = memoryStore();
            const { viewer, keep } = stack(store);
            store.failInfo = 'failed';
            await keep.check();
            await viewer.openFile(other());
            store.failInfo = null;

            await viewer.edit(move(0));
            await settle();

            expect(store.state.copy).toMatchObject({ name: 'other.gpx' });
            expect(keep.state.value).toEqual({ kind: 'saved' });
        });

        it.each(['corrupt', 'version'] as const)(
            'says so, and keeps the change, when what it finds with the change cannot be opened: %s',
            async (found) => {
                const { store, viewer, keep } = await unknown();
                await viewer.openFile(other());
                await settle();
                // Only this record cannot be read: what is written over it can.
                vi.spyOn(store, 'info').mockRejectedValueOnce(new StoreError(found));
                store.failInfo = null;

                await viewer.edit(move(0));
                await settle();

                expect(keep.problem.value).toBe(text(`gpx.keep.problem.${found}`));
                expect(store.state.copy).toMatchObject({ name: 'other.gpx' });
                expect(keep.state.value).toEqual({ kind: 'saved' });
            },
        );

        it('does not take the trip that was just kept away with a damaged one that it found late', async () => {
            const { store, viewer, keep } = await unknown();
            let answer = () => {};
            vi.spyOn(store, 'info').mockImplementationOnce(
                () => new Promise((_, reject) => (answer = () => reject(new StoreError('corrupt')))),
            );
            await viewer.openFile(other());
            await viewer.edit(move(0));
            await settle();
            store.failInfo = null;

            answer();
            await settle();

            expect(keep.problem.value).toBe(text('gpx.keep.problem.corrupt'));
            expect(store.state.copy).toMatchObject({ name: 'other.gpx' });
            expect(keep.state.value).toEqual({ kind: 'saved' });
        });

        it('goes on with the trip it knows of when a later look fails', async () => {
            const { store, after } = await editedAndReloaded();
            store.failInfo = 'failed';

            await after.keep.check();

            expect(after.keep.stored.value).toMatchObject({ name: 'loop.gpx' });
            expect(await after.keep.restore()).toBe(true);
            await after.viewer.edit(move(8));
            await settle();
            expect(store.state.saves.at(-1)).toMatchObject({ withFile: false, calls: 5 });
        });
    });

    it('a copy that is read wrongly while it is being opened is discarded with the message for its kind', async () => {
        for (const problem of ['corrupt', 'version'] as const) {
            const { store, after } = await editedAndReloaded();
            store.failLoad = problem;

            expect(await after.keep.restore()).toBe(false);

            expect(after.keep.problem.value).toBe(text(`gpx.keep.problem.${problem}`));
            expect(store.state.removals).toBe(1);
        }
    });

    it('keeps the copy and says why when the storage cannot be read right now', async () => {
        const { store, after } = await editedAndReloaded();
        store.failLoad = 'blocked';

        expect(await after.keep.restore()).toBe(false);

        expect(after.keep.problem.value).toBe(
            text('gpx.keep.problem.read', { reason: text('gpx.keep.reason.blocked') }),
        );
        expect(store.state.copy).not.toBeNull();
        expect(after.keep.restoring.value).toBe(false);
    });
});

describe('removing it from this device', () => {
    it('deletes the kept copy, says so, and stops keeping the open trip', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();
        expect(store.state.copy).not.toBeNull();

        expect(await keep.remove()).toBe(true);

        expect(store.state.copy).toBeNull();
        expect(keep.stored.value).toBeNull();
        expect(keep.state.value).toEqual({ kind: 'removed' });
        expect(keep.announcement.value).toBe(text('gpx.keep.removed'));
        // The trip itself is untouched, and what is done to it now is not kept.
        const writes = store.state.saves.length;
        await viewer.edit(move(4));
        await settle(60_000);
        expect(store.state.saves).toHaveLength(writes);
        expect(store.state.copy).toBeNull();
        expect(shown(viewer).edit.undo).toBe(2);
    });

    it('cannot be undone by a write that was on its way', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();
        await viewer.edit(move(4));

        // The second change is waiting for its second; the visitor removes the copy first.
        await keep.remove();
        await settle(60_000);

        expect(store.state.copy).toBeNull();
    });

    it('also stops keeping a trip that was changed while another one was kept, so nothing is written back', async () => {
        const store = memoryStore();
        const first = stack(store);
        await first.viewer.openFile(gpxFile('a.gpx'));
        await first.viewer.edit(move(3));
        await settle();
        // Another visit: the kept trip A is offered, and the visitor opens and changes trip B instead.
        const { viewer, keep } = stack(store, 10);
        await keep.check();
        await viewer.openFile(gpxFile('b.gpx'));
        await viewer.edit(move(4));
        expect(keep.state.value).toEqual({ kind: 'saving' });

        // "Remove from this device" removes A, and B (changed, with a write waiting) is not kept either.
        expect(await keep.remove()).toBe(true);
        expect(keep.state.value).toEqual({ kind: 'removed' });
        const writes = store.state.saves.length;
        await keep.flush();
        await viewer.edit(move(5));
        await keep.flush();
        await settle(60_000);

        expect(store.state.saves).toHaveLength(writes);
        expect(store.state.copy).toBeNull();
    });

    it('keeps an unedited trip that was open when another one was removed: its first change is kept', async () => {
        const store = memoryStore();
        const first = stack(store);
        await first.viewer.openFile(gpxFile('a.gpx'));
        await first.viewer.edit(move(3));
        await settle();
        const { viewer, keep } = stack(store, 10);
        await keep.check();
        await viewer.openFile(gpxFile('b.gpx'));

        await keep.remove();
        await viewer.edit(move(4));
        await settle();

        expect(store.state.copy).toMatchObject({ name: 'b.gpx' });
        expect(keep.state.value).toEqual({ kind: 'saved' });
    });

    it('removes a copy that belongs to no open trip (the offer) and says so', async () => {
        const store = memoryStore();
        const first = stack(store);
        await first.viewer.openFile(gpxFile());
        await first.viewer.edit(move(3));
        await settle();
        const second = stack(store);
        await second.keep.check();

        expect(await second.keep.remove()).toBe(true);

        expect(second.keep.stored.value).toBeNull();
        expect(second.keep.announcement.value).toBe(text('gpx.keep.removed'));
        expect(store.state.copy).toBeNull();
    });

    it('says why when it cannot, keeps what it has, and tries to keep the open trip again', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();
        store.failRemove = 'blocked';
        await viewer.edit(move(4));

        expect(await keep.remove()).toBe(false);

        expect(keep.announcement.value).toBe(
            text('gpx.keep.remove_failed', { reason: text('gpx.keep.reason.blocked') }),
        );
        expect(keep.stored.value).not.toBeNull();
        expect(keep.removing.value).toBe(false);
        await settle();
        expect(store.state.saves.at(-1)).toMatchObject({ calls: 2 });
    });
});

describe('removing it from this device also removes the map tiles kept for offline use', () => {
    /** The tile cache as the keeper sees it: whether it holds tiles, and what clearing it does. */
    function tileCache(kept: boolean, clears: () => Promise<boolean> = async () => true) {
        const flag = shallowRef(kept);
        const clear = vi.fn(async () => {
            const done = await clears();
            if (done) flag.value = false;
            return done;
        });
        return { kept: flag, clear };
    }

    /** A page whose keeper has a tile cache beside its store. */
    function withTiles(store: Memory, tiles: ReturnType<typeof tileCache>) {
        const viewer = createViewer(coreParser(), async () => bytesOf(fixtureText('loop')));
        const keep = createSavedCopy(viewer, i18n, store, { delayMs: SAVE_DELAY_MS, newId: counter(0), tiles });
        return { viewer, keep };
    }

    it('clears both and says both when a trip and tiles are kept', async () => {
        const store = memoryStore();
        const tiles = tileCache(true);
        const { viewer, keep } = withTiles(store, tiles);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();

        expect(await keep.remove()).toBe(true);

        expect(tiles.clear).toHaveBeenCalledTimes(1);
        expect(store.state.copy).toBeNull();
        expect(keep.tiles.value).toBe(false);
        expect(keep.announcement.value).toBe(text('gpx.keep.removed_both'));
    });

    it('clears the tiles alone, and says so, when no trip is kept', async () => {
        const store = memoryStore();
        const tiles = tileCache(true);
        const { keep } = withTiles(store, tiles);
        expect(keep.tiles.value).toBe(true);

        expect(await keep.remove()).toBe(true);

        expect(tiles.clear).toHaveBeenCalledTimes(1);
        expect(store.state.copy).toBeNull();
        expect(keep.tiles.value).toBe(false);
        expect(keep.announcement.value).toBe(text('gpx.keep.removed_tiles'));
    });

    it('clears the tiles alone when the page does not know whether a trip is kept: only the tiles were shown', async () => {
        const store = memoryStore();
        const first = stack(store);
        await first.viewer.openFile(gpxFile());
        await first.viewer.edit(move(3));
        await settle();
        const { keep } = withTiles(store, tileCache(true));
        store.failInfo = 'failed';
        await keep.check();

        expect(await keep.remove()).toBe(true);

        expect(keep.announcement.value).toBe(text('gpx.keep.removed_tiles'));
        expect(store.state.copy).toMatchObject({ name: 'loop.gpx' });
        // The trip is still there to find.
        store.failInfo = null;
        await keep.checkAgain();
        expect(keep.stored.value).toMatchObject({ name: 'loop.gpx' });
    });

    it('says only the copy was removed when there were no tiles', async () => {
        const store = memoryStore();
        const tiles = tileCache(false);
        const { viewer, keep } = withTiles(store, tiles);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();

        expect(await keep.remove()).toBe(true);

        expect(keep.announcement.value).toBe(text('gpx.keep.removed'));
    });

    it('says it was the tiles that could not be removed, and keeps saying they are kept, when no copy was kept', async () => {
        const store = memoryStore();
        const tiles = tileCache(true, async () => false);
        const { keep } = withTiles(store, tiles);

        expect(await keep.remove()).toBe(false);

        expect(keep.tiles.value).toBe(true);
        expect(keep.announcement.value).toBe(
            text('gpx.keep.remove_tiles_failed', { reason: text('gpx.keep.reason.failed') }),
        );
    });

    it('says the copy WAS removed and the tiles were not, when the tiles cannot be cleared', async () => {
        const store = memoryStore();
        const tiles = tileCache(true, async () => false);
        const { viewer, keep } = withTiles(store, tiles);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();
        expect(store.state.copy).not.toBeNull();

        expect(await keep.remove()).toBe(false);

        expect(store.state.copy).toBeNull();
        expect(keep.stored.value).toBeNull();
        expect(keep.tiles.value).toBe(true);
        expect(keep.announcement.value).toBe(
            text('gpx.keep.removed_copy_tiles_failed', { reason: text('gpx.keep.reason.failed') }),
        );
    });

    it('says the same when clearing the tiles throws', async () => {
        const store = memoryStore();
        const tiles = tileCache(true, async () => {
            throw new Error('blocked');
        });
        const { keep } = withTiles(store, tiles);

        expect(await keep.remove()).toBe(false);
        expect(keep.announcement.value).toBe(
            text('gpx.keep.remove_tiles_failed', { reason: text('gpx.keep.reason.failed') }),
        );
    });

    it('is a keeper like any other with no tile cache at all: tiles are never claimed', async () => {
        const store = memoryStore();
        const { keep } = stack(store);
        expect(keep.tiles.value).toBe(false);
    });
});

describe('when keeping fails, the open trip is never lost', () => {
    for (const [problem, reason] of [
        ['full', 'full'],
        ['unavailable', 'unavailable'],
        ['blocked', 'blocked'],
        ['failed', 'failed'],
        // What no one has a word for is "the storage reported an error".
        ['corrupt', 'failed'],
    ] as const) {
        it(`${problem}: says it is not saved and why, and editing goes on`, async () => {
            const store = memoryStore();
            store.failSave = problem;
            const { viewer, keep } = stack(store);
            await viewer.openFile(gpxFile());

            await viewer.edit(move(3));
            await settle();

            expect(keep.state.value).toEqual({ kind: 'failed', reason });
            expect(keep.announcement.value).toBe(
                text('gpx.keep.failed', { reason: text(`gpx.keep.reason.${reason}`) }),
            );
            // The trip is open and editable, as if nothing had happened.
            expect(viewer.state.value.status).toBe('ready');
            expect((await viewer.edit(move(4))).ok).toBe(true);
            expect(shown(viewer).edit.undo).toBe(2);
        });
    }

    it('tries again with the next change, and says it is saved when it works', async () => {
        const store = memoryStore();
        store.failSave = 'full';
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();
        expect(keep.state.value).toMatchObject({ kind: 'failed' });
        expect(keep.quiet.value, 'a failure is shown').toBe(false);

        store.failSave = null;
        await viewer.edit(move(4));
        await settle();

        expect(keep.state.value).toEqual({ kind: 'saved' });
        expect(keep.quiet.value).toBe(true);
        // The file was never written, so the retry writes it, with both changes.
        expect(store.state.saves).toEqual([{ id: 'a', withFile: true, calls: 2 }]);
        expect(keep.announcement.value).toBe(text('gpx.keep.saved', { name: 'loop.gpx' }));
    });

    it('does not ask a browser that has no storage again for every change', async () => {
        const store = memoryStore();
        store.failSave = 'unavailable';
        const { viewer, keep } = stack(store);
        const save = vi.spyOn(store, 'save');
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();
        expect(save).toHaveBeenCalledTimes(1);

        await viewer.edit(move(4));
        await viewer.edit(move(5));
        await settle(60_000);

        expect(save).toHaveBeenCalledTimes(1);
        expect(keep.state.value).toEqual({ kind: 'failed', reason: 'unavailable' });
    });

    it('does not say it again for every change that fails the same way', async () => {
        const store = memoryStore();
        store.failSave = 'full';
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();
        const said = keep.said.value;

        await viewer.edit(move(4));
        await settle();

        expect(keep.said.value).toBe(said);
    });

    it("a copy that another tab replaced is not written over with this tab's journal", async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();
        // Another tab kept a different trip in the meantime.
        store.state.copy = { ...store.state.copy!, id: 'elsewhere' };

        await viewer.edit(move(4));
        await settle();

        expect(store.state.copy!.id).toBe('elsewhere');
        expect(keep.state.value).toEqual({ kind: 'gone' });
        expect(keep.announcement.value).toBe(text('gpx.keep.gone'));
        // What is kept now is known to the page, and it is another trip's.
        expect(keep.stored.value).toMatchObject({ id: 'elsewhere' });
        expect(viewer.state.value.status).toBe('ready');
    });

    it('says the copy is no longer kept when another tab removed it, once, and does not try again', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));
        await settle();
        // Another tab pressed "Remove from this device".
        store.state.copy = null;

        await viewer.edit(move(4));
        await settle();

        expect(keep.state.value).toEqual({ kind: 'gone' });
        expect(keep.announcement.value).toBe(text('gpx.keep.gone'));
        expect(keep.stored.value).toBeNull();
        const said = keep.said.value;
        const writes = store.state.saves.length;

        // Not a silent failure that goes on: nothing more is tried or said, and the trip is still being edited.
        await viewer.edit(move(5));
        await keep.flush();
        await settle(60_000);

        expect(store.state.saves).toHaveLength(writes);
        expect(store.state.copy).toBeNull();
        expect(keep.said.value).toBe(said);
        expect(shown(viewer).edit.undo).toBe(3);
    });

    it('does not promise to keep a trip when the page found there is no storage at all', async () => {
        const store = memoryStore();
        store.failInfo = 'unavailable';
        const { viewer, keep } = stack(store);
        await keep.check();

        await viewer.openFile(gpxFile());

        // Said in the state line, not read out: nothing has gone wrong yet.
        expect(keep.state.value).toEqual({ kind: 'failed', reason: 'unavailable' });
        expect(keep.announcement.value).toBe('');
        // The first change says it, once.
        await viewer.edit(move(3));
        expect(keep.announcement.value).toBe(text('gpx.keep.failed', { reason: text('gpx.keep.reason.unavailable') }));
        expect(store.state.saves).toEqual([]);
    });
});

describe('a keeper that is stopped', () => {
    it('writes nothing more and listens to nothing', async () => {
        const store = memoryStore();
        const { viewer, keep } = stack(store);
        await viewer.openFile(gpxFile());
        await viewer.edit(move(3));

        keep.dispose();
        await settle(60_000);
        await viewer.edit(move(4));
        await settle(60_000);

        expect(store.state.saves).toEqual([]);
    });
});

/** Compile-time check that the keeper's public shape is what the components read. */
const _shape = (keep: SavedCopy) => [keep.state, keep.stored, keep.problem, keep.restoring, keep.removing];
void _shape;
