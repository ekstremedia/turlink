// The notice that a new version of the tool is ready: a sentence in a live region, and a button to take it into use that is
// there only while no trip is open (the worker never replaces the page under an open trip: `resources/js/sw/handlers.ts`).
import { shallowRef } from 'vue';
import { describe, expect, it, vi } from 'vite-plus/test';
import UpdateNotice from '../../resources/js/components/UpdateNotice.vue';
import type { Offline } from '../../resources/js/gpx/offline';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { mountVapor, nextTick } from './mount';

function offline(ready = false, blocked = false, stalled = false, applyUpdate = vi.fn(async () => {})) {
    const facade = {
        updateReady: shallowRef(ready),
        updateBlocked: shallowRef(blocked),
        updateStalled: shallowRef(stalled),
        tilesKept: shallowRef(false),
        start: () => {},
        applyUpdate,
        clearTiles: async () => true,
    } satisfies Offline;
    return { facade, applyUpdate };
}

const notice = (host: HTMLElement) => host.querySelector('[data-update="notice"]')!;
const apply = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-update="apply"]');

describe('the update notice', () => {
    it('says nothing, and has its live region ready, until a new version waits', async () => {
        const { facade } = offline();
        const host = mountVapor(UpdateNotice, { offline: facade, tripOpen: false });

        // The region exists before it has anything to say: a region added with its text is not always read out.
        expect(notice(host).getAttribute('role')).toBe('status');
        expect(notice(host).textContent!.trim()).toBe('');
        expect(apply(host)).toBeNull();

        facade.updateReady.value = true;
        await nextTick();
        expect(notice(host).textContent!.trim()).toBe(nb['gpx.update.ready']);
    });

    it('offers the button when no trip is open, and pressing it asks the worker to take over', async () => {
        const { facade, applyUpdate } = offline(true);
        const host = mountVapor(UpdateNotice, { offline: facade, tripOpen: false });

        expect(apply(host)!.textContent!.trim()).toBe(nb['gpx.update.apply']);
        apply(host)!.click();

        expect(applyUpdate).toHaveBeenCalledTimes(1);
    });

    it('offers no button while a trip is open: the sentence says it is used next time', async () => {
        const { facade } = offline(true);
        const host = mountVapor(UpdateNotice, { offline: facade, tripOpen: true });

        expect(notice(host).textContent!.trim()).toBe(nb['gpx.update.ready']);
        expect(apply(host)).toBeNull();
    });

    it('says another tab holds the old version when the worker would not take over', async () => {
        const { facade } = offline(true, true);
        const host = mountVapor(UpdateNotice, { offline: facade, tripOpen: false });

        expect(notice(host).textContent).toContain(nb['gpx.update.other_tabs']);
    });

    it('says the new version did not answer, in its own words, and keeps the button so that the visitor can try again', async () => {
        const { facade } = offline(true, false, true);
        const host = mountVapor(UpdateNotice, { offline: facade, tripOpen: false });

        expect(notice(host).textContent).toContain(nb['gpx.update.no_answer']);
        expect(notice(host).textContent).not.toContain(nb['gpx.update.other_tabs']);
        expect(apply(host)).not.toBeNull();
    });

    it('leaves no unhandled rejection when asking for the version fails', async () => {
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        try {
            const failing = vi.fn(async () => {
                throw new Error('no worker');
            });
            const { facade } = offline(true, false, false, failing);
            const host = mountVapor(UpdateNotice, { offline: facade, tripOpen: false });

            apply(host)!.click();
            await new Promise((resolve) => setTimeout(resolve, 20));

            expect(failing).toHaveBeenCalledTimes(1);
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])('is written in %s', (locale, messages) => {
        const { facade } = offline(true, true, true);
        const host = mountVapor(UpdateNotice, { offline: facade, tripOpen: false }, { locale, messages });

        expect(notice(host).textContent).toContain(messages['gpx.update.ready']);
        expect(notice(host).textContent).toContain(messages['gpx.update.other_tabs']);
        expect(notice(host).textContent).toContain(messages['gpx.update.no_answer']);
        expect(apply(host)!.textContent!.trim()).toBe(messages['gpx.update.apply']);
    });
});
