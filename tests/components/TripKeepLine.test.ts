// The line at the foot of the inspector that says whether the trip is kept on this device: the same sentences as the
// texts say, a fault's colour for a failure, and no live region (what was done to a kept copy is said elsewhere).
import { describe, expect, it, vi } from 'vite-plus/test';
import TripKeepLine from '../../resources/js/components/TripKeepLine.vue';
import { createSavedCopy, SAVE_DELAY_MS } from '../../resources/js/gpx/saved';
import { createViewer } from '../../resources/js/gpx/viewer';
import { createI18n, type Messages } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { coreParser, fixtureText } from '../unit/support';
import { mountVapor, nextTick } from './mount';

async function open(messages: Record<string, string> = nb) {
    const viewer = createViewer(coreParser());
    const i18n = createI18n(() => ({ locale: 'nb', messages: messages as Messages }));
    const store = {
        async info() {
            return null;
        },
        async load() {
            return null;
        },
        async save() {
            throw Object.assign(new Error('full'), { name: 'StoreError', problem: 'full' });
        },
        async remove() {},
    };
    const keep = createSavedCopy(viewer, i18n, store);
    await viewer.openFile(new File([fixtureText('loop')], 'loop.gpx'));
    const host = mountVapor(TripKeepLine, { keep }, { messages: messages as Messages });
    return { host, viewer, line: () => host.querySelector('[data-keep="state"]')! };
}

describe('TripKeepLine', () => {
    it('says in each language that nothing is kept before there is a change, and is not a live region', async () => {
        for (const messages of [nb, nn, en, es]) {
            const { line } = await open(messages);

            expect(line().textContent!.trim()).toBe(messages['gpx.keep.unedited']);
            expect(line().closest('[role="status"], [aria-live]')).toBeNull();
            expect(line().className).not.toContain('fault');
        }
    });

    it('turns to a fault, with the reason, when a change could not be kept', async () => {
        vi.useFakeTimers();
        try {
            const { line, viewer } = await open();
            await viewer.edit({ op: 'delete', at: 5 });
            await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS + 1);
            await nextTick();

            expect(line().textContent).toContain('Ikke lagret');
            expect(line().className).toContain('fault');
        } finally {
            vi.useRealTimers();
        }
    });
});
