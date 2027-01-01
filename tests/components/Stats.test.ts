// The statistics page in jsdom, over a faked answer for a day: what it says to somebody who does not see the ridge, and where the
// keyboard is when what was pressed goes with its period. The calendar itself is `tests/unit/stats.test.ts`, and the built page
// over the real server `tests/browser/stats.spec.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import Stats from '../../resources/js/pages/account/Stats.vue';
import type { Day, Overview } from '../../resources/js/stats/calendar';
import nb from '../../lang/nb.json';
import { inertia } from './inertia-stub';
import { mountPage, nextTick } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

const walked = (date: string, metres: number): Day => [date, [metres, 3600, 600, 12], 1, [1, 1, 1]];
const overview: Overview = {
    days: [walked('2025-10-05', 2000), walked('2025-10-15', 3000), walked('2025-12-25', 6000)],
    months: {},
    coverage: {},
    records: { distance: [6000, 'c'], height: null, climb: null, steps: null, streak: null },
    unfinished: null,
};
const answer = (month: string) =>
    Response.json({
        month,
        days: Object.fromEntries(
            overview.days
                .filter(([date]) => date.startsWith(month))
                .map(([date, values]) => [date, { hours: [[10, values]], walks: [] }]),
        ),
    });

const fetched = vi.fn<(url: string) => Promise<Response>>();
beforeEach(() => {
    inertia.reset();
    fetched.mockReset().mockImplementation(async (url) => answer(url.split('/').at(-1)!));
    vi.stubGlobal('fetch', fetched);
});
afterEach(() => {
    vi.unstubAllGlobals();
    history.replaceState(null, '', '/');
});

const settle = async () => {
    for (let i = 0; i < 12; i++) await nextTick();
};
function open(hash: string) {
    history.replaceState(null, '', '#' + hash);
    return mountPage(Stats, { viewerId: 7, languages: [], overview, detail: null });
}
const q = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
/** A press of the keyboard, and the focus dropped as a browser drops it when the control is off or gone. */
async function press(element: HTMLElement) {
    element.focus();
    element.click();
    await nextTick();
    if (!element.isConnected || element.matches(':disabled')) element.blur();
}
/** The regions that were there from the start, and what each says now. */
const regions = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.stats-body [role="status"]')];
const said = (all: HTMLElement[]) => all.map((region) => region.textContent!.trim()).filter(Boolean);

describe('what the statistics say', () => {
    it('says a day that is on its way, and one that did not come, in a region that was there before', async () => {
        const host = open('2025-10');
        await settle();
        const there = regions(host);
        expect(said(there)).toEqual([]);

        const pending = Promise.withResolvers<Response>();
        fetched.mockReturnValueOnce(pending.promise);
        await press(q(host, 'stats-day')!);
        expect(said(there)).toContain(nb['stats.loading']);

        pending.resolve(new Response('{}', { status: 503 }));
        await settle();
        expect(said(there)).toContain(nb['stats.failed']);
        expect(q(host, 'stats-retry')!.closest('[role="status"]')).toBeNull();

        await press(q(host, 'stats-retry')!);
        await settle();
        expect(said(there)).not.toContain(nb['stats.failed']);
        expect(q(host, 'stats-ridge')).not.toBeNull();
    });

    it('says the period and its number when either changes, and nothing as the page opens', async () => {
        const host = open('2025-10');
        await settle();
        const there = regions(host);

        await press(q(host, 'stats-year')!);
        expect(said(there)).toEqual(['2025: Distanse 11 km']);

        await press(q(host, 'stats-metric-1')!);
        expect(said(there)).toEqual(['2025: Tid i bevegelse 3 t 0 min']);
    });

    it('says that a period is empty', async () => {
        const host = open('2025-10');
        await settle();
        const there = regions(host);

        await press(q(host, 'stats-next')!);

        expect(said(there).sort()).toEqual([nb['stats.empty'], 'november 2025'].sort());
    });

    it('names the four periods as a group, and which of them is chosen', () => {
        const host = open('2025-10');
        const group = q(host, 'stats-month')!.closest('[role="group"]')!;

        expect(group.getAttribute('aria-label')).toBe(nb['stats.period']);
        expect(group.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
    });
});

describe('where the keyboard is', () => {
    it('on the new ridge once the day it opened is there', async () => {
        const host = open('2025-10');
        await settle();
        const ridge = q(host, 'stats-ridge')!;
        ridge.focus();
        ridge.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        await nextTick();
        ridge.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await settle();

        expect(location.hash).toBe('#2025-10-15');
        expect(document.activeElement).toBe(q(host, 'stats-ridge'));
    });

    it('on the button that tries again when the day did not come, and on the ridge when it did', async () => {
        const host = open('2025-10');
        await settle();
        fetched.mockResolvedValueOnce(new Response('{}', { status: 503 }));
        const ridge = q(host, 'stats-ridge')!;
        ridge.focus();
        ridge.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        await nextTick();
        ridge.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await settle();
        expect(document.activeElement).toBe(q(host, 'stats-retry'));

        await press(q(host, 'stats-retry')!);
        await settle();
        expect(document.activeElement).toBe(q(host, 'stats-ridge'));
    });

    it('on the other arrow when there is no earlier period', async () => {
        const host = open('2025-12');
        await settle();
        const before = q(host, 'stats-prev') as HTMLButtonElement;
        await press(before);
        expect(document.activeElement).toBe(before);

        await press(before);
        await settle();
        expect(before.disabled).toBe(true);
        expect(document.activeElement).toBe(q(host, 'stats-next'));
    });

    it('nowhere in particular as the page opens', async () => {
        open('2025-10-05');
        await settle();

        expect(document.activeElement).toBe(document.body);
    });
});
