// The offer to carry on with a trip kept on this device: shown only before a trip is open, with the file's name and
// two ways on (continue, remove after a question), and the notes under the list, the one place that says what happened
// to the kept copy. The page puts the two components apart (rows, then notes), so these tests mount both in one element.
import { readFileSync } from 'node:fs';
import { shallowRef } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import RestoreNotes from '../../resources/js/components/RestoreNotes.vue';
import RestoreOffer from '../../resources/js/components/RestoreOffer.vue';
import { createSavedCopy, type SavedCopy } from '../../resources/js/gpx/saved';
import type { SavedStore, StoredCopy } from '../../resources/js/gpx/storage';
import { createViewer } from '../../resources/js/gpx/viewer';
import { createI18n, type Messages } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { bytesOf, coreParser, fixtureText } from '../unit/support';
import { easing, mountVapor, nextTick } from './mount';

const part = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`[data-keep="${name}"]`);

/** A copy of the `loop` fixture with one point deleted, kept under the name `loop.gpx`. */
function kept(overrides: Partial<StoredCopy> = {}): StoredCopy {
    return {
        id: 'x',
        name: 'loop.gpx',
        savedAt: 1,
        bytes: bytesOf(fixtureText('loop')),
        // `delete` is code 4: point 5 (a call is five numbers: code, point, lon, lat, height; NaN is none).
        journal: Float64Array.of(4, 5, Number.NaN, Number.NaN, Number.NaN),
        ...overrides,
    };
}

function memory(copy: StoredCopy | null): SavedStore & { copy: StoredCopy | null } {
    const store = {
        copy,
        async info() {
            return store.copy && { id: store.copy.id, name: store.copy.name, savedAt: store.copy.savedAt };
        },
        async load() {
            return store.copy;
        },
        async save() {},
        async remove() {
            store.copy = null;
        },
    };
    return store;
}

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

/** The rows and the notes, in one element, in the order the page has them. */
function mountBoth(keep: SavedCopy, shown: boolean, messages: Record<string, string>) {
    const host = document.createElement('div');
    document.body.append(host);
    for (const component of [RestoreOffer, RestoreNotes]) {
        host.append(mountVapor(component, { keep, open: shown }, { messages: messages as Messages }));
    }
    return host;
}

async function open(copy: StoredCopy | null, messages: Record<string, string> = nb, shown = false) {
    const viewer = createViewer(coreParser());
    const i18n = createI18n(() => ({ locale: 'nb', messages: messages as Messages }));
    const store = memory(copy);
    const keep = createSavedCopy(viewer, i18n, store);
    await keep.check();
    const host = mountBoth(keep, shown, messages);
    return { viewer, keep, store, host };
}

/** Presses the icon that removes the kept copy and answers the question that comes up: `Remove` or `Cancel`. */
async function removeAnd(host: HTMLElement, answer: 'confirm-remove' | 'confirm-cancel') {
    part(host, 'remove-offer')!.click();
    await nextTick();
    part(host, answer)!.click();
    await nextTick();
}

describe('the offer to remove map tiles kept for use with no network', () => {
    /** A page with `copy` kept (or none) and the tile cache holding tiles (or not); `clears` is what clearing them does. */
    async function withTiles(
        copy: StoredCopy | null,
        kept: boolean,
        shown = false,
        messages = nb as Record<string, string>,
    ) {
        const viewer = createViewer(coreParser());
        const i18n = createI18n(() => ({ locale: 'nb', messages: messages as Messages }));
        const flag = shallowRef(kept);
        const clear = vi.fn(async () => ((flag.value = false), true));
        const keep = createSavedCopy(viewer, i18n, memory(copy), { tiles: { kept: flag, clear } });
        await keep.check();
        const host = mountBoth(keep, shown, messages);
        return { keep, host, clear };
    }

    it('is there on the idle page when only tiles are kept, says so, and has the removal button', async () => {
        const { host } = await withTiles(null, true);

        expect(host.querySelector('[data-keep="tiles-offer"]')!.textContent).toContain(nb['gpx.keep.tiles_kept']);
        expect(part(host, 'remove-tiles')!.getAttribute('aria-label')).toBe(nb['gpx.keep.remove']);
        expect(part(host, 'remove-tiles')!.disabled).toBe(false);
    });

    it('is not there with no tiles, with a trip open (the export section has the button), or beside the offer of a kept trip', async () => {
        expect((await withTiles(null, false)).host.querySelector('[data-keep="tiles-offer"]')).toBeNull();
        expect((await withTiles(null, true, true)).host.querySelector('[data-keep="tiles-offer"]')).toBeNull();
        // With a kept copy the offer's own button removes both.
        expect((await withTiles(kept(), true)).host.querySelector('[data-keep="tiles-offer"]')).toBeNull();
    });

    it('removes them, says so in the live region, withdraws itself, and keeps the keyboard focus on the page', async () => {
        const { host, clear, keep } = await withTiles(null, true);
        part(host, 'remove-tiles')!.focus();
        expect(document.activeElement).toBe(part(host, 'remove-tiles'));

        part(host, 'remove-tiles')!.click();
        await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
        await new Promise((resolve) => setTimeout(resolve, 10));
        await nextTick();

        expect(keep.announcement.value).toBe(nb['gpx.keep.removed_tiles']);
        expect(host.querySelector('[data-keep="announcement"]')!.textContent!.trim()).toBe(
            nb['gpx.keep.removed_tiles'],
        );
        expect(host.querySelector('[data-keep="tiles-offer"]')).toBeNull();
        // The button that had the focus went with the offer: the status line takes it, as with the offer of a kept trip.
        expect(document.activeElement).toBe(host.querySelector('[data-keep="announcement"]'));
    });

    it('does not ask before removing only tiles (they come back by looking at the map)', async () => {
        const { host, clear } = await withTiles(null, true);

        part(host, 'remove-tiles')!.click();

        await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
        expect(host.querySelector('dialog')!.hasAttribute('open')).toBe(false);
    });

    it('says in all four languages what it is and what was removed', async () => {
        for (const messages of [nb, nn, en, es]) {
            const { host, keep } = await withTiles(null, true, false, messages);
            expect(host.querySelector('[data-keep="tiles-offer"] p')!.textContent).toBe(
                messages['gpx.keep.tiles_kept'],
            );
            expect(part(host, 'remove-tiles')!.getAttribute('aria-label')).toBe(messages['gpx.keep.remove']);
            part(host, 'remove-tiles')!.click();
            await vi.waitFor(() => expect(keep.announcement.value).toBe(messages['gpx.keep.removed_tiles']));
        }
    });
});

describe('the offer', () => {
    it('is not there when nothing is kept, but its live regions are, for what is said later', async () => {
        const { host } = await open(null);

        expect(host.querySelector('[data-keep="offer"]')).toBeNull();
        expect(host.querySelector('[data-keep="announcement"]')!.getAttribute('role')).toBe('status');
        // An alert is added when there is something to say, so the page has no second alert beside the viewer's.
        expect(host.querySelector('[data-keep="problem"]')).toBeNull();
    });

    it('shows what was said about the copy, and has a quiet sentence for a screen reader only', async () => {
        const { host, keep } = await open(kept());
        const note = host.querySelector('[data-keep="announcement"]')!;

        keep.announcement.value = 'Lagret';
        keep.quiet.value = true;
        keep.said.value++;
        await vi.waitFor(() => expect(note.textContent!.trim()).toBe('Lagret'));
        expect([...note.classList]).toEqual(['note', 'sr-only']);

        keep.announcement.value = 'Fjernet';
        keep.quiet.value = false;
        keep.said.value++;
        await vi.waitFor(() => expect(note.textContent!.trim()).toBe('Fjernet'));
        expect([...note.classList]).toEqual(['note', 'filled']);
    });

    it('is the row "Continue editing" with the kept trip’s name under it, and an icon button that removes the copy', async () => {
        const { host } = await open(kept());

        const restore = part(host, 'restore')!;
        expect(restore.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
        expect(restore.querySelector('span')!.firstChild!.textContent).toBe('Fortsett redigeringen');
        expect(restore.querySelector('small')!.textContent).toBe('loop.gpx');
        expect(host.querySelector('[data-keep="offer"]')!.textContent).toContain('loop.gpx');
        // The remove button is an icon alone: its name is the label and the pointer's tip, and it has no text.
        const remove = part(host, 'remove-offer')!;
        expect(remove.getAttribute('aria-label')).toBe('Fjern fra denne enheten');
        expect(remove.getAttribute('title')).toBe('Fjern fra denne enheten');
        expect(remove.textContent!.trim()).toBe('');
        expect(remove.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
        // The sizes (68 px for the row, 44 for the icon) are the stylesheet's; `saved.spec.ts` measures them in a browser.
        expect(restore.classList.contains('resume')).toBe(true);
        expect(remove.classList.contains('square')).toBe(true);
    });

    it('says, in a line of its own, what is kept and why, as it did before the offer was a row', async () => {
        const { host } = await open(kept());

        expect(host.querySelector('[data-keep="privacy"]')!.textContent).toBe(nb['gpx.keep.privacy']);
    });

    it('is not shown while a trip is open or loading', async () => {
        const { host } = await open(kept(), nb, true);

        expect(host.querySelector('[data-keep="offer"]')).toBeNull();
    });

    it('opens the trip with its edits when "continue" is pressed, and says so', async () => {
        const { host, viewer, keep } = await open(kept());

        part(host, 'restore')!.click();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await nextTick();

        const state = viewer.state.value;
        expect(state.status).toBe('ready');
        if (state.status !== 'ready') return;
        expect(state.name).toBe('loop.gpx');
        expect(state.track.pointCount).toBe(400);
        expect(state.track.edit.undo).toBe(1);
        expect(keep.announcement.value).toBe('Endringene i loop.gpx er hentet tilbake fra denne enheten.');
    });

    it('moves the keyboard focus to the status line when the button that had it goes with the offer', async () => {
        const { host } = await open(kept());
        const remove = part(host, 'remove-offer')!;
        remove.focus();
        expect(document.activeElement).toBe(remove);

        await removeAnd(host, 'confirm-remove');
        await vi.waitFor(() => expect(host.querySelector('[data-keep="offer"]')).toBeNull());

        // Not the top of the page: the line that says what happened, which is no stop of the Tab key.
        const status = host.querySelector<HTMLElement>('[data-keep="announcement"]')!;
        await vi.waitFor(() => expect(document.activeElement).toBe(status));
        expect(status.getAttribute('tabindex')).toBe('-1');
    });

    it('fades with the name it had, out of reach, and does not take the focus with it', async () => {
        const { end, stop } = easing();
        try {
            const { host } = await open(kept());
            part(host, 'remove-offer')!.focus();
            await removeAnd(host, 'confirm-remove');
            const offer = part(host, 'offer')!;
            await vi.waitFor(() => expect(offer.hasAttribute('inert')).toBe(true));
            expect(offer.textContent).toContain('loop.gpx');
            expect(document.activeElement).toBe(part(host, 'announcement'));
            await end();
            expect(part(host, 'offer')).toBeNull();
        } finally {
            stop();
        }
    });

    it('does the same when the copy is thrown away because it does not open', async () => {
        const { host } = await open(kept({ bytes: bytesOf('not a gpx file') }));
        part(host, 'restore')!.focus();

        part(host, 'restore')!.click();

        await vi.waitFor(() => expect(host.querySelector('[data-keep="offer"]')).toBeNull());
        await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector('[data-keep="announcement"]')));
    });

    it('leaves the focus where it is when the button that had it is still there', async () => {
        const { host, keep } = await open(kept());
        vi.spyOn(keep, 'remove').mockResolvedValue(false);
        const remove = part(host, 'remove-offer')!;
        remove.focus();

        await removeAnd(host, 'confirm-remove');
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(document.activeElement).toBe(remove);
    });

    it('asks before it removes the copy: what goes, that it cannot be undone, and two buttons', async () => {
        const { host, store } = await open(kept());
        const dialog = host.querySelector('dialog')!;
        expect(dialog.hasAttribute('open')).toBe(false);

        part(host, 'remove-offer')!.click();
        await nextTick();

        expect(dialog.hasAttribute('open')).toBe(true);
        expect(dialog.querySelector('h2')!.textContent).toBe(nb['gpx.keep.confirm.title']);
        expect(part(host, 'confirm-text')!.textContent!.trim()).toBe(
            nb['gpx.keep.confirm.text'].replace('{name}', 'loop.gpx'),
        );
        expect(part(host, 'confirm-cancel')!.textContent!.trim()).toBe('Avbryt');
        // The destructive button looks like one (`btn danger`) and says "Remove", not the question's yes.
        expect(part(host, 'confirm-remove')!.textContent!.trim()).toBe('Fjern');
        expect(part(host, 'confirm-remove')!.classList.contains('danger')).toBe(true);
        // Asking removed nothing.
        expect(store.copy).not.toBeNull();
        expect(host.querySelector('[data-keep="offer"]')).not.toBeNull();
    });

    it('removes the copy when "Remove" is answered, closes the question, withdraws the offer and says so', async () => {
        const { host, store } = await open(kept());

        await removeAnd(host, 'confirm-remove');
        await new Promise((resolve) => setTimeout(resolve, 10));
        await nextTick();

        expect(store.copy).toBeNull();
        expect(host.querySelector('dialog')!.hasAttribute('open')).toBe(false);
        expect(host.querySelector('[data-keep="offer"]')).toBeNull();
        expect(host.querySelector('[data-keep="announcement"]')!.textContent).toBe(nb['gpx.keep.removed']);
    });

    it('keeps the copy when "Cancel" is answered, and the offer stays', async () => {
        const { host, store, keep } = await open(kept());
        const remove = vi.spyOn(keep, 'remove');

        await removeAnd(host, 'confirm-cancel');
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(host.querySelector('dialog')!.hasAttribute('open')).toBe(false);
        expect(remove).not.toHaveBeenCalled();
        expect(store.copy).not.toBeNull();
        expect(host.querySelector('[data-keep="offer"]')).not.toBeNull();
        expect(host.querySelector('[data-keep="announcement"]')!.textContent!.trim()).toBe('');
    });

    it('keeps the copy when the question is closed another way (Escape, the close button, a click outside)', async () => {
        const { host, store } = await open(kept());
        const dialog = host.querySelector('dialog')!;

        for (const close of [
            // Escape: the browser closes the element and tells it so.
            () => dialog.close(),
            // The dialog's own close button.
            () => dialog.querySelector<HTMLButtonElement>('.modal-head button')!.click(),
            // The backdrop: a click that lands on the dialog element itself.
            () => dialog.dispatchEvent(new MouseEvent('click', { bubbles: true })),
        ]) {
            part(host, 'remove-offer')!.click();
            await nextTick();
            expect(dialog.hasAttribute('open')).toBe(true);

            close();
            await nextTick();

            expect(dialog.hasAttribute('open')).toBe(false);
            expect(store.copy).not.toBeNull();
        }
        // After all three, the question is up again for the next press, and removal still works.
        await removeAnd(host, 'confirm-remove');
        await vi.waitFor(() => expect(store.copy).toBeNull());
    });

    it('puts the notes under the rows in the markup, as they are on the screen, with no reordering by the stylesheet', async () => {
        const { host } = await open(kept());

        const order = [...host.querySelectorAll('[data-keep]')]
            .map((element) => element.getAttribute('data-keep'))
            .filter((name) => ['offer', 'privacy', 'announcement'].includes(name!));
        expect(order).toEqual(['offer', 'privacy', 'announcement']);
        // The place of each is its place in the document; none is moved by an `order` rule.
        expect(readFileSync('resources/css/studio.css', 'utf8')).not.toMatch(/^\s*order\s*:/m);
    });

    it('shows, in an alert, why a copy could not be opened, and withdraws it when it was thrown away', async () => {
        const { host, store } = await open(kept({ bytes: bytesOf('not a gpx file') }));

        part(host, 'restore')!.click();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await nextTick();

        expect(host.querySelector('[data-keep="problem"]')!.textContent).toBe(nb['gpx.keep.problem.corrupt']);
        expect(host.querySelector('[data-keep="problem"]')!.getAttribute('role')).toBe('alert');
        expect(store.copy).toBeNull();
        expect(host.querySelector('[data-keep="offer"]')).toBeNull();
    });

    it('is written in all four languages', async () => {
        for (const messages of [nb, nn, en, es]) {
            const { host } = await open(kept(), messages);
            // (The offer for kept tiles alone is in the next block.)
            expect(part(host, 'restore')!.querySelector('span')!.firstChild!.textContent).toBe(
                messages['gpx.keep.offer.restore'],
            );
            expect(part(host, 'remove-offer')!.getAttribute('aria-label')).toBe(messages['gpx.keep.remove']);
            expect(host.querySelector('[data-keep="privacy"]')!.textContent).toBe(messages['gpx.keep.privacy']);
            // The question that comes before the removal.
            expect(host.querySelector('dialog h2')!.textContent).toBe(messages['gpx.keep.confirm.title']);
            expect(part(host, 'confirm-text')!.textContent!.trim()).toBe(
                messages['gpx.keep.confirm.text'].replace('{name}', 'loop.gpx'),
            );
            expect(part(host, 'confirm-cancel')!.textContent!.trim()).toBe(messages['gpx.keep.confirm.cancel']);
            expect(part(host, 'confirm-remove')!.textContent!.trim()).toBe(messages['gpx.keep.confirm.remove']);
        }
    });
});
