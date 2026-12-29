// The export and keeping section of the page: the button that downloads the corrected trip, the sentence that says
// whether the changes are kept on this device, the button that removes the kept copy, and the live region.
import { shallowRef } from 'vue';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import TripExport from '../../resources/js/components/TripExport.vue';
import TripKeepLine from '../../resources/js/components/TripKeepLine.vue';
import { createExporter } from '../../resources/js/gpx/export';
import { createSavedCopy, SAVE_DELAY_MS, type SavedCopy } from '../../resources/js/gpx/saved';
import { idbStore, StoreError, type SavedStore, type StoredCopy } from '../../resources/js/gpx/storage';
import { createViewer } from '../../resources/js/gpx/viewer';
import { createI18n, type Messages } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { bytesOf, coreParser, fixtureText } from '../unit/support';
import { mountVapor, nextTick } from './mount';

const part = (host: HTMLElement, name: string, kind = 'export') =>
    host.querySelector<HTMLButtonElement>(`[data-${kind}="${name}"]`);
const keepText = (host: HTMLElement, name: string) => host.querySelector(`[data-keep="${name}"]`)!.textContent!.trim();

// jsdom has the dialog element but not its modal behaviour: the two methods the dialog component calls.
beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});

/** A store that holds one copy in memory. */
function memory(): SavedStore & { copy: StoredCopy | null } {
    const store = {
        copy: null as StoredCopy | null,
        async info() {
            return store.copy && { id: store.copy.id, name: store.copy.name, savedAt: store.copy.savedAt };
        },
        async load() {
            return store.copy;
        },
        async save({
            id,
            name,
            bytes,
            journal,
        }: {
            id: string;
            name: string;
            bytes?: ArrayBuffer;
            journal: Float64Array;
        }) {
            store.copy = { id, name, savedAt: 1, bytes: bytes ?? store.copy!.bytes, journal };
        },
        async remove() {
            store.copy = null;
        },
    };
    return store;
}

async function open(messages: Record<string, string> = nb, store = memory()) {
    const viewer = createViewer(coreParser());
    const i18n = createI18n(() => ({ locale: 'nb', messages: messages as Messages }));
    const keep = createSavedCopy(viewer, i18n, store);
    const downloads: string[] = [];
    // One anchor, as the browser makes one: its name is read when it is clicked.
    const anchor = { download: '', href: '', rel: '', click: () => void downloads.push(anchor.download) };
    const exporter = createExporter(viewer, i18n, {
        createObjectURL: () => 'blob:test',
        revokeObjectURL: () => {},
        createAnchor: () => anchor as unknown as HTMLAnchorElement,
        later: () => {},
    });
    await viewer.openFile(new File([fixtureText('loop')], 'loop.gpx'));
    const host = mountBoth(keep, exporter, messages);
    return { viewer, keep, exporter, store, host, downloads };
}

/**
 * The dialog's content and the inspector's line about keeping the trip, in one element: they are two components on the
 * page, and the sentences about keeping are the line's while the buttons for it are the dialog's.
 */
function mountBoth(
    keep: SavedCopy,
    exporter: ReturnType<typeof createExporter>,
    messages: Record<string, string> = nb,
) {
    const host = document.createElement('div');
    for (const [component, props] of [
        [TripExport, { keep, exporter, name: 'loop.gpx', distanceM: 1234 }],
        [TripKeepLine, { keep }],
    ] as const) {
        host.append(mountVapor(component, props, { messages: messages as Messages }));
    }
    return host;
}

/** Presses "Remove from this device" and answers the question that comes up (the welcome panel's own): `Remove` or `Cancel`. */
async function answer(host: HTMLElement, button: 'confirm-remove' | 'confirm-cancel') {
    part(host, 'remove', 'keep')!.click();
    await vi.advanceTimersByTimeAsync(0);
    await nextTick();
    part(host, button, 'keep')!.click();
    await vi.advanceTimersByTimeAsync(0);
    await nextTick();
}

const settle = async (keep: SavedCopy) => {
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 1);
    await nextTick();
    expect(keep.state.value.kind).toBe('saved');
};

describe('the export and keeping section', () => {
    it('does not offer to erase a different draft from a named project', async () => {
        const { host, keep, viewer, store } = await open();
        store.library = idbStore(new IDBFactory()).library;
        await viewer.edit({ op: 'delete', at: 5 });
        await keep.flush();
        await nextTick();
        expect(part(host, 'remove', 'keep')).not.toBeNull();
        expect(await keep.saveAs('My project')).toBe(true);
        await nextTick();
        expect(part(host, 'remove', 'keep')).toBeNull();
        expect(keep.stored.value?.name).toBe('loop.gpx');
        expect(part(host, 'button')!.disabled).toBe(false);
    });

    it('says which trip it is, has a download button, and says what is kept before anything is', async () => {
        const { host } = await open();

        // The dialog's own title is the page's (`gpx.export.heading`); this says what is being exported.
        expect(host.querySelector('[data-export="subject"]')!.textContent!.replace(/\s+/g, ' ').trim()).toBe(
            'loop.gpx · 1,23 km',
        );
        expect(part(host, 'button')!.textContent!.trim()).toBe('Last ned GPX-fil');
        expect(part(host, 'button')!.disabled).toBe(false);
        expect(keepText(host, 'state')).toBe(nb['gpx.keep.unedited']);
        expect(keepText(host, 'privacy')).toBe(nb['gpx.keep.privacy']);
        // Nothing is kept, so there is nothing to remove, and the button for it is not there.
        expect(part(host, 'remove', 'keep')).toBeNull();
        expect(host.querySelector('[data-export="announcement"]')!.getAttribute('role')).toBe('status');
    });

    it('downloads GeoJSON with its own button', async () => {
        const { host, downloads } = await open();
        expect(part(host, 'geojson')!.textContent!.trim()).toBe(nb['gpx.export.geojson']);

        part(host, 'geojson')!.click();

        await vi.waitFor(() => expect(downloads).toEqual(['loop-turlink.geojson']));
    });

    it('downloads the file when the button is pressed and says so in its live region', async () => {
        const { host, downloads } = await open();

        part(host, 'button')!.click();
        await vi.waitFor(() => expect(downloads).toEqual(['loop-turlink.gpx']));
        await vi.waitFor(async () => {
            await nextTick();
            expect(host.querySelector('[data-export="announcement"]')!.textContent).toBe(
                'Lastet ned loop-turlink.gpx.',
            );
        });
    });

    it('says the changes are being kept and are kept, and offers to remove them from this device', async () => {
        vi.useFakeTimers();
        try {
            const { host, viewer, keep } = await open();
            await viewer.edit({ op: 'delete', at: 5 });
            await nextTick();
            expect(keepText(host, 'state')).toBe(nb['gpx.keep.saving']);

            await settle(keep);
            expect(keepText(host, 'state')).toBe('Lagret på denne enheten: loop.gpx');
            expect(part(host, 'remove', 'keep')!.textContent!.trim()).toBe('Fjern fra denne enheten');
            expect(part(host, 'remove', 'keep')!.disabled).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('removes the kept copy with the button, and says what became of it', async () => {
        vi.useFakeTimers();
        try {
            const { host, viewer, keep, store } = await open();
            await viewer.edit({ op: 'delete', at: 5 });
            await settle(keep);

            await answer(host, 'confirm-remove');

            expect(store.copy).toBeNull();
            expect(keepText(host, 'state')).toBe(nb['gpx.keep.removed_state']);
            expect(part(host, 'remove', 'keep')).toBeNull();
            expect(keep.announcement.value).toBe(nb['gpx.keep.removed']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('asks before it removes a kept copy, with the question of the welcome panel, and keeps it on "Cancel"', async () => {
        vi.useFakeTimers();
        try {
            const { host, viewer, keep, store } = await open();
            await viewer.edit({ op: 'delete', at: 5 });
            await settle(keep);
            const dialog = host.querySelector('dialog')!;
            expect(dialog.hasAttribute('open')).toBe(false);

            part(host, 'remove', 'keep')!.click();
            await vi.advanceTimersByTimeAsync(0);
            await nextTick();

            // The same words as `RestoreOffer`'s: the copy's name, that it cannot be undone, and two buttons.
            expect(dialog.hasAttribute('open')).toBe(true);
            expect(dialog.querySelector('h2')!.textContent).toBe(nb['gpx.keep.confirm.title']);
            expect(part(host, 'confirm-text', 'keep')!.textContent!.trim()).toBe(
                nb['gpx.keep.confirm.text'].replace('{name}', 'loop.gpx'),
            );
            // Asking removed nothing.
            expect(store.copy).not.toBeNull();

            part(host, 'confirm-cancel', 'keep')!.click();
            await vi.advanceTimersByTimeAsync(0);
            await nextTick();

            expect(dialog.hasAttribute('open')).toBe(false);
            expect(store.copy).not.toBeNull();
            expect(part(host, 'remove', 'keep')).not.toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('asks the page to close the dialog when the kept copy is gone, so that what became of it is read where the page says it', async () => {
        vi.useFakeTimers();
        try {
            const viewer = createViewer(coreParser());
            const i18n = createI18n(() => ({ locale: 'nb', messages: nb as Messages }));
            const store = memory();
            const keep = createSavedCopy(viewer, i18n, store);
            const exporter = createExporter(viewer, i18n);
            await viewer.openFile(new File([fixtureText('loop')], 'loop.gpx'));
            const removed = vi.fn();
            const host = mountVapor(TripExport, {
                keep,
                exporter,
                name: 'loop.gpx',
                distanceM: 1234,
                onRemoved: removed,
            });
            await viewer.edit({ op: 'delete', at: 5 });
            await settle(keep);
            expect(removed).not.toHaveBeenCalled();

            await answer(host, 'confirm-remove');

            expect(store.copy).toBeNull();
            expect(removed).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('says that a change will replace the saved copy of another trip, and not that this one is saved', async () => {
        const other: StoredCopy = {
            id: 'other',
            name: 'Besseggen.gpx',
            savedAt: 1,
            bytes: bytesOf(fixtureText('loop')),
            journal: new Float64Array(0),
        };
        const store = memory();
        store.copy = other;
        const { host, keep } = await open(nb, store);
        await keep.check();
        await nextTick();

        expect(keepText(host, 'state')).toBe(
            'Endringer du gjør i denne turen, erstatter den lagrede kopien av Besseggen.gpx.',
        );
        // The kept trip can still be removed from here.
        expect(part(host, 'remove', 'keep')).not.toBeNull();
        // Nothing of the sort in the other languages' words: each has its own sentence with the name in it.
        for (const messages of [nn, en, es]) {
            expect(messages['gpx.keep.replaces']).toContain('{name}');
        }
    });

    it('says the trip is no longer kept when another tab removed or replaced its copy', async () => {
        vi.useFakeTimers();
        try {
            const store = memory();
            store.save = async () => {
                throw new StoreError('gone');
            };
            const { host, viewer } = await open(nb, store);
            await viewer.edit({ op: 'delete', at: 5 });
            await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 1);
            await nextTick();

            expect(keepText(host, 'state')).toBe(nb['gpx.keep.gone']);
            expect(host.querySelector('[data-keep="state"]')!.className).not.toContain('fault');
            expect(part(host, 'button')!.disabled).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('says when the changes are not kept, and why, in words a visitor can act on', async () => {
        vi.useFakeTimers();
        try {
            const store = memory();
            store.save = async () => {
                throw Object.assign(new Error('full'), { name: 'StoreError', problem: 'full' });
            };
            const { host, viewer } = await open(nb, store);
            await viewer.edit({ op: 'delete', at: 5 });
            await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 1);
            await nextTick();

            const line = keepText(host, 'state');
            expect(line).toContain('Ikke lagret');
            expect(line).toContain('last ned filen');
            // A failure to keep an edit is a fault: it has the colour of one.
            expect(host.querySelector('[data-keep="state"]')!.className).toContain('fault');
            // The trip is still open and the download still works.
            expect(part(host, 'button')!.disabled).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('offers to remove the kept map tiles even when no trip is kept, and says in all four languages what was removed', async () => {
        for (const messages of [nb, nn, en, es]) {
            const viewer = createViewer(coreParser());
            const i18n = createI18n(() => ({ locale: 'nb', messages: messages as Messages }));
            const kept = shallowRef(true);
            const clear = vi.fn(async () => ((kept.value = false), true));
            const keep = createSavedCopy(viewer, i18n, memory(), { tiles: { kept, clear } });
            const exporter = createExporter(viewer, i18n);
            await viewer.openFile(new File([fixtureText('loop')], 'loop.gpx'));
            const host = mountBoth(keep, exporter, messages);

            // No trip is kept, only tiles: the button is there, and it says what it removes in the privacy sentence.
            expect(part(host, 'remove', 'keep')).not.toBeNull();
            expect(keepText(host, 'privacy')).toBe(messages['gpx.keep.privacy']);
            part(host, 'remove', 'keep')!.click();
            // Tiles alone come back by looking at the map, so nothing is asked.
            expect(host.querySelector('dialog')!.hasAttribute('open')).toBe(false);
            await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
            await vi.waitFor(() => expect(keep.announcement.value).toBe(messages['gpx.keep.removed_tiles']));
            await nextTick();
            expect(part(host, 'remove', 'keep')).toBeNull();
        }
    });

    it('is written in all four languages, the same sentences as the texts say', async () => {
        for (const messages of [nb, nn, en, es]) {
            const { host } = await open(messages);
            expect(part(host, 'button')!.textContent!.trim()).toBe(messages['gpx.export.button']);
            expect(host.querySelector('.muted-line.fine')!.textContent!.trim()).toBe(messages['gpx.export.hint']);
            expect(keepText(host, 'state')).toBe(messages['gpx.keep.unedited']);
            expect(keepText(host, 'privacy')).toBe(messages['gpx.keep.privacy']);
        }
    });

    it('shows the example trip as never saved', async () => {
        const viewer = createViewer(coreParser(), async () => bytesOf(fixtureText('loop')));
        const i18n = createI18n(() => ({ locale: 'nb', messages: nb as Messages }));
        const keep = createSavedCopy(viewer, i18n, memory());
        const exporter = createExporter(viewer, i18n);
        await viewer.openExample('Eksempel');
        const host = mountBoth(keep, exporter);

        expect(keepText(host, 'state')).toBe(nb['gpx.keep.example']);
        expect(keepText(host, 'privacy')).toBe(nb['gpx.keep.example']);
        expect(part(host, 'remove', 'keep')).toBeNull();
    });

    it('keeps an existing draft out of the example’s export dialog even when tiles are cached', async () => {
        const viewer = createViewer(coreParser(), async () => bytesOf(fixtureText('loop')));
        const i18n = createI18n(() => ({ locale: 'nb', messages: nb as Messages }));
        const store = memory();
        const tiles = { kept: shallowRef(true), clear: vi.fn(async () => true) };
        const keep = createSavedCopy(viewer, i18n, store, { tiles });
        const host = mountBoth(keep, createExporter(viewer, i18n));
        await viewer.openFile(new File([fixtureText('loop')], 'walk.gpx'));
        await viewer.edit({ op: 'delete', at: 5 });
        await keep.flush();
        await nextTick();
        expect(part(host, 'remove', 'keep')).not.toBeNull();

        await viewer.openExample('Eksempel');
        await viewer.edit({ op: 'delete', at: 3 });
        await nextTick();
        expect(keepText(host, 'privacy')).toBe(nb['gpx.keep.example']);
        expect(part(host, 'remove', 'keep')).toBeNull();
        expect(part(host, 'button')!.disabled).toBe(false);
        expect(await keep.remove()).toBe(false);
        expect(tiles.clear).not.toHaveBeenCalled();
        expect(store.copy?.name).toBe('walk.gpx');
    });

    it('explains that only tiles can be removed from an example and leaves a newer draft in another tab alone', async () => {
        const viewer = createViewer(coreParser(), async () => bytesOf(fixtureText('loop')));
        const i18n = createI18n(() => ({ locale: 'nb', messages: nb as Messages }));
        const store = memory();
        const tiles = { kept: shallowRef(true), clear: vi.fn(async () => true) };
        const keep = createSavedCopy(viewer, i18n, store, { tiles });
        await viewer.openExample('Eksempel');
        const host = mountBoth(keep, createExporter(viewer, i18n));
        expect(keepText(host, 'privacy')).toBe(nb['gpx.keep.example']);
        expect(host.textContent).toContain(nb['gpx.keep.tiles_kept']);

        // The other tab's new trip was never offered for removal in this one.
        await store.save({
            id: 'new',
            name: 'walk.gpx',
            bytes: bytesOf(fixtureText('loop')),
            journal: new Float64Array(),
        });
        part(host, 'remove', 'keep')!.click();
        await vi.waitFor(() => expect(tiles.clear).toHaveBeenCalledTimes(1));
        expect(store.copy?.name).toBe('walk.gpx');
        expect(keep.announcement.value).toBe(nb['gpx.keep.removed_tiles']);
    });
});
