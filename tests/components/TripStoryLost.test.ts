// A trip with a description or stops needs one more small file (`TripStory.vue`). When that file is lost, the trip itself is there
// all the same: its map, numbers and graphs stay, the stops are listed as in any other trip, and the page says that something is
// missing and fetches it again.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { coreUrl } from '../../resources/js/gpx/core-url';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import SharedTrip from '../../resources/js/pages/SharedTrip.vue';
import nb from '../../lang/nb.json';
import { mountPage } from './mount';

vi.mock('../../resources/js/map', () => ({
    startTripMap: () => ({
        destroy() {},
        setTrack() {},
        setSuggestions() {},
        watchView: () => () => {},
        heightAt: async () => 1000,
    }),
}));
/** The file as the network has it: `lost` until a test lets it through, and held while a test wants it slow. */
const file = vi.hoisted(() => ({ lost: true, asked: 0, arrive: null as Promise<void> | null }));
vi.mock('../../resources/js/components/TripStory.vue', async (original) => {
    file.asked++;
    await file.arrive;
    if (file.lost) throw new TypeError('Failed to fetch dynamically imported module');
    return original();
});

const wasm = readFileSync('resources/wasm/turlink_core.wasm');
const CODE = 'ExampleCode0000000000x';
const n = 41;
const hut = {
    uuid: '5a1c1d52-0f2e-4a6b-8a53-2f6f0a1b2c3d',
    kind: 'hut',
    lat: 60 + 500 / 111_195,
    lon: 10,
    along_m: 500,
    name: 'Prøvehytta',
    note: 'Nøkkelen henger ved døra.',
};
const answer = (extra: object) => ({
    trip: {
        uuid: '0b6f6c2e-6a3b-4a43-9a53-6f3b2a1c9d10',
        name: 'Rundt vannet',
        started_at_ms: 1_700_000_000_000,
        ended_at_ms: 1_700_000_600_000,
        totals: { point_count: n },
    },
    track: {
        count: n,
        t: Array.from({ length: n }, (_, i) => 1_700_000_000_000 + i * 15_000),
        lat: Array.from({ length: n }, (_, i) => 60 + (i * 50) / 111_195),
        lon: Array.from({ length: n }, () => 10),
        ele: Array.from({ length: n }, (_, i) => 500 + i),
        starts: [0],
    },
    ...extra,
});
const q = (host: HTMLElement, selector: string) => host.querySelector<HTMLElement>(selector);
const byId = (host: HTMLElement, id: string) => q(host, `[data-testid="${id}"]`);
const settled = (check: () => unknown) => vi.waitFor(check, { timeout: 5000 });

/** The page of a trip with `extra`; `held` holds the answer to its read back. */
function open(extra: object, held?: Promise<void>) {
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
            if (url === '/map/outdoor.json') return Response.json({ version: 8 });
            if (url === coreUrl) return (await held, new Response(wasm));
            return url === `/api/shared/${CODE}` ? Response.json(answer(extra)) : new Response(null, { status: 204 });
        }),
    );
    return mountPage(SharedTrip, {
        languages: [{ code: 'nb', name: 'Norsk bokmål', href: `/t/${CODE}` }],
        tilesUrl: '/tiles',
        code: CODE,
        trip: { name: 'Rundt vannet', owner: 'Kari', hidden_m: 0, gpx: false, too_short: false, own_view: false },
    });
}

beforeEach(() => {
    forgetStyle();
    Object.assign(file, { lost: true, asked: 0, arrive: null });
});
afterEach(() => vi.unstubAllGlobals());

it('keeps the trip on the screen when the file is lost after a wait, and says what is missing', async () => {
    let end = () => {};
    file.arrive = new Promise((done) => (end = done));
    const host = open({ description: 'En fin runde.', places: [hut] });
    await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
    expect(file.asked).toBe(1);
    expect(byId(host, 'trip-story-lost')).toBeNull();

    end();
    await settled(() => expect(byId(host, 'trip-story-lost')).not.toBeNull());
    // Asked for once more at once, as the view is.
    expect(file.asked).toBe(2);
    expect(host.textContent).not.toContain(nb['share.page.failed']);
    expect(q(host, '#gpx-trip-title')!.textContent).toBe('Rundt vannet');
    expect(q(host, '.work')!.textContent).toMatch(/Distanse\s*2\s*km/);
    expect(byId(host, 'trip-story-lost')!.textContent).toContain(nb['trip.story.failed']);
    // The stop came with the trip itself, so it is listed as a file's places are.
    expect(q(host, '[data-places="waypoints"]')!.textContent).toContain('Prøvehytta');
});

it('says it also when the file was lost before the trip was measured', async () => {
    let measure = () => {};
    const host = open({ description: 'En fin runde.' }, new Promise((done) => (measure = done)));
    await settled(() => expect(file.asked).toBe(2));
    measure();
    await settled(() => expect(byId(host, 'trip-story-lost')).not.toBeNull());
    expect(q(host, '#gpx-trip-title')).not.toBeNull();
});

it('says nothing, and fetches nothing more, for a trip without a description or stops', async () => {
    const host = open({});
    await settled(() => expect(q(host, '#gpx-trip-title')).not.toBeNull());
    window.dispatchEvent(new Event('online'));
    expect(file.asked).toBe(0);
    expect(byId(host, 'trip-story-lost')).toBeNull();
});

// The one test in which the file arrives: from then on the module is there for the rest of this file, as in a browser.
it('asks for it again from the button and when the network is back, and shows it once it comes', async () => {
    const host = open({ description: 'En fin runde.', places: [hut] });
    await settled(() => expect(byId(host, 'trip-story-lost')).not.toBeNull());

    let end = () => {};
    file.arrive = new Promise((done) => (end = done));
    const button = byId(host, 'trip-story-retry')!;
    button.focus();
    button.click();
    await settled(() => expect(file.asked).toBe(3));
    // In poor signal this try can take as long as the first. The stops stay meanwhile, and so does the button under the finger.
    expect(q(host, '[data-places="waypoints"]')!.textContent).toContain('Prøvehytta');
    expect(document.activeElement).toBe(button);
    // Pressed again while it is on its way: nothing more is asked for.
    button.click();
    end();
    await settled(() => expect(file.asked).toBe(4));
    await new Promise((done) => setTimeout(done, 20));
    expect(file.asked).toBe(4);
    expect(byId(host, 'trip-story-lost')).not.toBeNull();

    file.lost = false;
    window.dispatchEvent(new Event('online'));
    await settled(() => expect(byId(host, 'trip-story')).not.toBeNull());
    expect(byId(host, 'trip-story')!.textContent).toContain('En fin runde.');
    expect(byId(host, 'trip-story')!.textContent).toContain('Nøkkelen henger ved døra.');
    expect(byId(host, 'trip-story-lost')).toBeNull();
    // One list of the stops, not two.
    expect(q(host, '[data-places="waypoints"]')).toBeNull();
    // The trip was there all along: nothing of it was read or drawn again.
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === `/api/shared/${CODE}`)).toHaveLength(1);
});
