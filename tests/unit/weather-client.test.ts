// How the weather is asked for and kept (`resources/js/weather/client.ts`): what a request carries, when one is made and when
// not, what a newer place does to it, and how long an old answer is shown. Time and `fetch` are faked; nothing leaves.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { newZone } from '../../resources/js/record/zones';
import type { Zone } from '../../resources/js/record/types';
import { createWeather, RAIN_WAIT_MS, RETRY_MS, SETTLE_MS, TIMEOUT_MS } from '../../resources/js/weather/client';
import { forgetWeather, MEMORY_KEY, ZONES_EVENT } from '../../resources/js/weather/forget';
import { currentHour, type Shown } from '../../resources/js/weather/model';
import type { Rain } from '../../resources/js/weather/rain';
import { answer, iso, NOON, nowcast, stubFetch, type Reply } from './weather-support';

const HOUR = 60 * 60 * 1000;
const PEAK = { lat: 61.50423, lon: 8.73161, zoom: 12 };
const OTHER = { lat: 61.601, lon: 8.73161, zoom: 12 };
const URL_PEAK = '/api/weather?lat=61.50&lon=8.73';

beforeEach(() => {
    sessionStorage.clear();
    vi.useFakeTimers({ now: NOON });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

function setup(zones: Zone[] | null = []) {
    const shown: Array<Shown | null> = [];
    const started: Array<Rain | null> = [];
    let held = zones;
    let walk = false;
    const weather = createWeather({
        zones: async () => held,
        walking: async () => walk,
        show: (value) => shown.push(value),
        showStart: (value) => started.push(value),
    });
    return {
        weather,
        shown,
        started,
        /** A walk is being recorded, in this window or another. */
        setWalking: (next: boolean) => void (walk = next),
        last: () => shown.at(-1),
        setZones: (next: Zone[] | null) => void (held = next),
        /** The map stops at `at`, and the time a request needs to leave and be answered passes. */
        async look(at: Parameters<typeof weather.look>[0]) {
            void weather.look(at);
            await vi.advanceTimersByTimeAsync(SETTLE_MS);
        },
    };
}

describe('the request', () => {
    it('withholds even a rounded forecast when a stored zone is damaged', async () => {
        const net = stubFetch(answer());
        const screen = setup([{ id: 1, lat: 91, lon: 10, radius: 200, shift: { bearing: 0, fraction: 0.5 } }]);
        await screen.look(PEAK);
        expect(net.calls).toEqual([]);
    });

    it('carries no cookie and no referrer, stays on our origin and names only the cell', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        expect(net.calls.map((call) => call.url)).toEqual([URL_PEAK]);
        expect(net.calls[0]!.init).toMatchObject({
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            mode: 'same-origin',
        });
        expect(screen.last()).toMatchObject({ old: false });
    });

    it('is not made until the map has stayed on the cell', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        void screen.weather.look(PEAK);
        await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
        expect(net.calls).toHaveLength(0);
        await screen.look(OTHER);
        expect(net.calls.map((call) => call.url)).toEqual(['/api/weather?lat=61.60&lon=8.73']);
    });

    it('leaves in time although the map keeps settling on the same cell', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        for (let i = 0; i < 8; i++) {
            void screen.weather.look({ ...PEAK });
            await vi.advanceTimersByTimeAsync(SETTLE_MS / 4);
        }
        expect(net.calls).toHaveLength(1);
    });

    it('for the old place is cancelled by a newer one, and its late answer is not shown', async () => {
        let first!: (response: Response) => void;
        const net = stubFetch(new Promise<Response>((resolve) => (first = resolve)), answer({ stale: true }));
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(OTHER);
        expect(net.calls[0]!.init.signal!.aborted).toBe(true);
        first(Response.json(answer()));
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.shown).toHaveLength(1);
        expect(screen.last()!.answer.stale).toBe(true);
    });

    it('is not made again for the same cell while it is on its way or current', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        void screen.weather.look(PEAK);
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        await screen.look({ ...PEAK, lat: 61.5031 });
        await screen.look({ ...PEAK, lon: 8.7349 });
        expect(net.calls).toHaveLength(1);
    });

    it('is not made for an outlook that is too far, outside Norway or with the zones unread', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        await screen.look({ ...PEAK, zoom: 7 });
        expect(screen.last()).toBeNull();
        await screen.look({ lat: 55, lon: 12, zoom: 12 });
        screen.setZones(null);
        await screen.look(OTHER);
        expect(screen.last()).toBeNull();
        expect(net.calls).toHaveLength(1);
    });

    it('keeps the forecast and rain across a saved zone at high zoom, without coordinates for Yr', async () => {
        const net = stubFetch(answer(), answer({ height: 42 }));
        const refreshed = nowcast(undefined, { expires: iso(NOON + 6 * 60_000) });
        net.rain.replies = [nowcast(), nowcast(), refreshed];
        const screen = setup([newZone({ id: 1, lat: 61.5042, lon: 8.7316, radius: 200, random: () => 0 })]);
        await screen.look({ ...PEAK, lat: 61.516, zoom: 14.44 });
        expect(screen.last()!.cell).toEqual({ lat: '61.52', lon: '8.73' });
        await screen.look({ ...PEAK, zoom: 14.44 });
        await screen.look({ ...PEAK, zoom: 20 });
        expect(screen.last()).toMatchObject({ answer: { height: 42 }, rain: nowcast() });
        expect(screen.last()).not.toHaveProperty('cell');
        expect(net.calls.map((call) => call.url)).toEqual(['/api/weather?lat=61.52&lon=8.73', URL_PEAK]);
        expect(net.rain.calls.map((call) => call.url)).toEqual([
            '/api/weather/rain?lat=61.52&lon=8.73',
            '/api/weather/rain?lat=61.50&lon=8.73',
        ]);
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        expect(net.rain.calls).toHaveLength(3);
        expect(net.rain.calls.at(-1)!.url).toBe('/api/weather/rain?lat=61.50&lon=8.73');
        expect(screen.last()!.rain).toEqual(refreshed);
        expect(screen.last()).not.toHaveProperty('cell');
    });
});

describe('the answer kept', () => {
    it('moves to the next hour at the hour, and asks again only when it has expired', async () => {
        const net = stubFetch(answer({ expires: iso(NOON + 1.5 * HOUR) }), answer({ expires: iso(NOON + 3 * HOUR) }));
        const screen = setup();
        await screen.look(PEAK);
        const temperature = () => currentHour(screen.last()!.answer, Date.now()).t;
        expect(temperature()).toBe(3.4);
        const before = screen.shown.length;
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(screen.shown.length).toBeGreaterThan(before);
        expect(temperature()).toBe(4.4);
        expect(net.calls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(HOUR / 2 + SETTLE_MS);
        expect(net.calls).toHaveLength(2);
    });

    it('is not asked about while the map is not in use, and when it is back only if it has expired', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(null);
        await vi.advanceTimersByTimeAsync(HOUR / 4);
        await screen.look(PEAK);
        expect(net.calls).toHaveLength(1);
        await screen.look(null);
        await vi.advanceTimersByTimeAsync(2 * HOUR);
        expect(net.calls).toHaveLength(1);
        await screen.look(PEAK);
        expect(net.calls).toHaveLength(2);
    });

    it('is read at the hour it is now while the newer one is fetched, and not at all past 6 hours', async () => {
        const never = new Promise<Response>(() => {});
        const net = stubFetch(answer(), never);
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(null);
        await vi.advanceTimersByTimeAsync(2 * HOUR);
        const before = screen.shown.length;
        await screen.look(PEAK);
        expect(net.calls).toHaveLength(2);
        expect(screen.shown.length).toBeGreaterThan(before);
        expect(currentHour(screen.last()!.answer, Date.now()).t).toBe(5.4);
        await screen.look(null);
        await vi.advanceTimersByTimeAsync(5 * HOUR);
        await screen.look(PEAK);
        expect(screen.last()).toBeNull();
    });

    it('of another cell does not outlive the 6 hours while a new cell is fetched', async () => {
        stubFetch(answer(), new Promise<Response>(() => {}));
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(null);
        await vi.advanceTimersByTimeAsync(7 * HOUR);
        await screen.look(OTHER);
        expect(screen.last()).toBeNull();
    });

    it('takes back a request on its way when the map stops being in use', async () => {
        const net = stubFetch(new Promise<Response>(() => {}));
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(null);
        expect(net.calls[0]!.init.signal!.aborted).toBe(true);
        expect(screen.shown).toEqual([]);
    });

    it('is shown, marked as old, while no newer one is to be had, for 6 hours after it expired and no more', async () => {
        const net = stubFetch(answer(), 503);
        const screen = setup();
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(screen.last()).toMatchObject({ old: true });
        // One try per wait, not a loop.
        expect(net.calls.length).toBeLessThanOrEqual(1 + HOUR / RETRY_MS);
        await vi.advanceTimersByTimeAsync(6 * HOUR);
        expect(screen.last()).toBeNull();
    });

    it('that the server calls stale is marked, asked about again after the wait, and dropped past the 6 hours', async () => {
        const stale = answer({ stale: true, expires: iso(NOON - HOUR) });
        const net = stubFetch(stale);
        const screen = setup();
        await screen.look(PEAK);
        expect(screen.last()).toMatchObject({ old: true });
        await vi.advanceTimersByTimeAsync(RETRY_MS - 1000);
        expect(net.calls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1000 + SETTLE_MS);
        expect(net.calls).toHaveLength(2);
        net.replies[0] = answer({ stale: true, expires: iso(NOON - 7 * HOUR) });
        await vi.advanceTimersByTimeAsync(RETRY_MS + SETTLE_MS);
        expect(screen.last()).toBeNull();
    });
});

// What is sent follows from where the map is moved: a request that comes as a zone is made or taken away, with the map still,
// would say that there was one.
describe('a change of the zones', () => {
    /** Around PEAK, so the panel must leave coordinates out of the Yr link. */
    const zone = (radius = 200) => newZone({ id: 1, lat: 61.5042, lon: 8.7316, radius, random: () => 0 });
    const URL_OTHER = '/api/weather?lat=61.60&lon=8.73';
    /** A zone that reaches none of the cells looked at: the change holds them all the same. */
    const AWAY = newZone({ id: 2, lat: 61.9, lon: 8.7316, radius: 200, random: () => 0 });
    const urls = (net: ReturnType<typeof stubFetch>) => net.calls.map((call) => call.url);

    it('keeps the cached forecast while edits pause requests, even at expiry', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        for (const zones of [[zone()], [zone(900)], []]) {
            screen.setZones(zones);
            await screen.look(PEAK);
            await screen.look({ ...PEAK, lat: 61.5031 });
            expect(screen.last()!.answer).toEqual(answer());
            expect(screen.last()).not.toHaveProperty('cell');
        }
        await vi.advanceTimersByTimeAsync(3 * HOUR);
        await screen.look(PEAK);
        expect(screen.last()!.old).toBe(true);
        expect(urls(net)).toEqual([URL_PEAK]);
    });

    it('that takes the last zone away asks nothing until the map has moved', async () => {
        const net = stubFetch(answer());
        const screen = setup([zone()]);
        await screen.look(PEAK);
        screen.setZones([]);
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(3 * HOUR);
        expect(urls(net)).toEqual([URL_PEAK]);
        await screen.look(OTHER);
        await screen.look(PEAK);
        expect(urls(net)).toEqual([URL_PEAK, URL_OTHER, URL_PEAK]);
        expect(screen.last()!.cell).toEqual({ lat: '61.50', lon: '8.73' });
    });

    it('allows a fresh forecast without coordinates for Yr on returning to the edited zone', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        screen.setZones([zone()]);
        await screen.look(PEAK);
        await screen.look(OTHER);
        await screen.look(PEAK);
        expect(screen.last()!.answer).toEqual(answer());
        expect(screen.last()).not.toHaveProperty('cell');
        expect(urls(net)).toEqual([URL_PEAK, URL_OTHER, URL_PEAK]);
    });

    it('made while the map is out of use, and elsewhere, holds that cell and the one last asked about', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        // A zone being placed, or the page hidden while another tab made one: and the map stands elsewhere afterwards.
        await screen.look(null);
        screen.setZones([zone()]);
        await screen.look(OTHER);
        expect(screen.last()).toBeNull();
        await screen.look(PEAK);
        expect(urls(net)).toEqual([URL_PEAK]);
        await screen.look({ ...PEAK, lat: 61.701 });
        expect(net.calls).toHaveLength(2);
    });

    it('allows a new map to ask about a saved zone after a reload', async () => {
        const net = stubFetch(answer());
        const first = setup();
        await first.look(PEAK);
        first.setZones([zone()]);
        await first.look(PEAK);
        first.weather.dispose();
        const reloaded = setup([zone()]);
        await reloaded.look(PEAK);
        expect(reloaded.last()!.answer).toEqual(answer());
        expect(reloaded.last()).not.toHaveProperty('cell');
        expect(urls(net)).toEqual([URL_PEAK, URL_PEAK]);
        expect(net.rain.calls).toHaveLength(2);
    });

    // `/kart`'s address keeps the view (`map/view-writer.ts`), its middle as a layout had left it: a reload can start
    // on a cell nobody looked at.
    it('asks once for the cell a reloaded page starts on, even when the layout shifted it', async () => {
        const SHIFTED = { ...PEAK, lat: 61.5431 };
        const URL_SHIFTED = '/api/weather?lat=61.54&lon=8.73';
        const net = stubFetch(answer());
        // Each page is gone when the next is loaded.
        for (const zones of [[], [zone()]]) {
            const page = setup(zones);
            await page.look(PEAK);
            page.weather.dispose();
        }
        const screen = setup([zone()]);
        await screen.look(SHIFTED);
        await screen.look({ ...SHIFTED, zoom: 13 });
        expect(urls(net)).toEqual([URL_PEAK, URL_PEAK, URL_SHIFTED]);
        expect(screen.last()!.cell).toEqual({ lat: '61.54', lon: '8.73' });
        await screen.look(OTHER);
        await screen.look(SHIFTED);
        expect(urls(net).slice(-2)).toEqual([URL_OTHER, URL_SHIFTED]);
    });

    it('loads both cells when a new page starts elsewhere and jumps to the saved zone', async () => {
        const net = stubFetch(answer());
        const first = setup();
        await first.look(PEAK);
        first.weather.dispose();
        const screen = setup([zone()]);
        await screen.look(OTHER);
        await screen.look(PEAK);
        expect(urls(net)).toEqual([URL_PEAK, URL_OTHER, URL_PEAK]);
        expect(screen.last()).not.toHaveProperty('cell');
        await screen.look(OTHER);
        expect(screen.last()!.cell).toEqual({ lat: '61.60', lon: '8.73' });
    });

    it('elsewhere leaves what is on the device until it is too old, also with no hour left in it', async () => {
        stubFetch(answer({ hours: [] }));
        const screen = setup();
        await screen.look(PEAK);
        screen.setZones([AWAY]);
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(6 * HOUR);
        expect(screen.last()).not.toBeNull();
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(screen.last()).toBeNull();
    });

    it('while a request waits to leave sends nothing, though nothing looked again', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        void screen.weather.look(PEAK);
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        screen.setZones([zone()]);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(net.calls).toEqual([]);
    });

    it('a new look holds a waiting request back before its zones are read', async () => {
        const net = stubFetch(answer());
        let reads = 0;
        // The second read, the new look's, is slow.
        const weather = createWeather({
            zones: () => (++reads === 2 ? new Promise<Zone[]>(() => {}) : Promise.resolve([])),
            walking: async () => false,
            show: () => {},
            showStart: () => {},
        });
        void weather.look(PEAK);
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        void weather.look(PEAK);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(net.calls).toEqual([]);
    });
});

// Only an eligible `cell` supplies coordinates for the Yr link. Otherwise the button opens Yr’s home page.
describe('the cell an answer is shown with', () => {
    const CELL = { lat: '61.50', lon: '8.73' };
    /** Reaches PEAK's cell. */
    const zone = newZone({ id: 1, lat: 61.5042, lon: 8.7316, radius: 200, random: () => 0 });
    /** Reaches none of the cells looked at. */
    const away = newZone({ id: 2, lat: 61.9, lon: 8.7316, radius: 200, random: () => 0 });

    it('is the one asked for, two decimals, and never the spot the map looks at', async () => {
        stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        expect(screen.last()!.cell).toEqual(CELL);
        await screen.look({ ...PEAK, lat: 61.5031 });
        expect(screen.last()!.cell).toEqual(CELL);
    });

    it('is left out while a change of the zones holds the kept answer, and is back after a move', async () => {
        stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        for (const zones of [[away], []]) {
            screen.setZones(zones);
            await screen.look(PEAK);
            expect(screen.last()).not.toBeNull();
            expect(screen.last()).not.toHaveProperty('cell');
        }
        await screen.look(OTHER);
        await screen.look(PEAK);
        expect(screen.last()!.cell).toEqual(CELL);
    });

    it('removes coordinates from the Yr link when a zone reaches the cell and the whole forecast when the zones cannot be read', async () => {
        stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        expect(screen.last()!.cell).toEqual(CELL);
        screen.setZones([zone]);
        await screen.look(PEAK);
        expect(screen.last()!.answer).toEqual(answer());
        expect(screen.last()).not.toHaveProperty('cell');
        screen.setZones(null);
        await screen.look(PEAK);
        expect(screen.last()).toBeNull();
    });

    it('is not named by another cell’s forecast, left up while its successor is on its way', async () => {
        stubFetch(answer(), new Promise<Response>(() => {}));
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(OTHER);
        expect(screen.last()).not.toBeNull();
        expect(screen.last()).not.toHaveProperty('cell');
    });

    it('is taken off at once when the map stops being in use, and is back with it', async () => {
        stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        void screen.weather.look(null);
        expect(screen.last()).not.toBeNull();
        expect(screen.last()).not.toHaveProperty('cell');
        await screen.look(PEAK);
        expect(screen.last()!.cell).toEqual(CELL);
    });

    it('is nothing to a client that is gone: a signal of the zones reads, shows and asks nothing', async () => {
        const net = stubFetch(answer());
        const zones = vi.fn(async (): Promise<Zone[]> => []);
        const show = vi.fn();
        const weather = createWeather({ zones, walking: async () => false, show, showStart: () => {} });
        // A cell no other case looks at, and gone while its request still waits to leave.
        void weather.look({ lat: 61.811, lon: 8.73161, zoom: 12 });
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        weather.dispose();
        zones.mockClear();
        show.mockClear();
        window.dispatchEvent(new Event(ZONES_EVENT));
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(zones).not.toHaveBeenCalled();
        expect(show).not.toHaveBeenCalled();
        expect(net.calls.filter((call) => call.url.includes('lat=61.81'))).toEqual([]);
    });

    it('is taken off before the zones are read, not when they have been', async () => {
        stubFetch(answer());
        const shown: Array<Shown | null> = [];
        let slow = false;
        const weather = createWeather({
            zones: () => (slow ? new Promise<Zone[]>(() => {}) : Promise.resolve([])),
            walking: async () => false,
            show: (value) => shown.push(value),
            showStart: () => {},
        });
        void weather.look(PEAK);
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(shown.at(-1)!.cell).toEqual(CELL);
        slow = true;
        void weather.look(PEAK);
        expect(shown.at(-1)).not.toBeNull();
        expect(shown.at(-1)).not.toHaveProperty('cell');
    });

    it('is put back by a look that finds the cell allowed while its newer answer is on its way', async () => {
        stubFetch(answer({ expires: iso(NOON + HOUR / 2) }), new Promise<Response>(() => {}));
        const screen = setup();
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(HOUR / 2 + SETTLE_MS);
        await screen.look(PEAK);
        expect(screen.last()!.cell).toEqual(CELL);
    });

    // The request finds the change of zones, the map is moved while that is looked into, and the next look lets the hold go:
    // the old cell's forecast is still on the screen, and the new zone reaches its cell.
    it('does not stay on an old cell’s forecast when the map moves while a change of the zones is found', async () => {
        stubFetch(answer(), new Promise<Response>(() => {}));
        const shown: Array<Shown | null> = [];
        const reads: Array<() => void> = [];
        let held: Zone[] = [];
        const weather = createWeather({
            zones: () => new Promise<Zone[]>((resolve) => reads.push(() => resolve(held))),
            walking: async () => false,
            show: (value) => shown.push(value),
            showStart: () => {},
        });
        const read = async () => {
            reads.shift()!();
            await vi.advanceTimersByTimeAsync(0);
        };
        const look = async (at: typeof PEAK) => {
            void weather.look(at);
            await read();
        };
        await look(PEAK);
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        // The forecast's read before it leaves, and the rain's.
        await read();
        await read();
        expect(shown.at(-1)!.cell).toEqual(CELL);
        await look(OTHER);
        held = [zone];
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        await read();
        // The request found the change and looks again; the map is moved on before that look has read.
        void weather.look({ ...PEAK, lat: 61.701 });
        // The rain's, taken back; the look that was overtaken; and the last look's.
        await read();
        await read();
        await read();
        expect(reads).toHaveLength(0);
        expect(shown.at(-1)).not.toBeNull();
        expect(shown.at(-1)).not.toHaveProperty('cell');
    });

    it('is left out of an answer that comes after the zones changed under its request', async () => {
        let answered!: (response: Response) => void;
        stubFetch(new Promise<Response>((resolve) => (answered = resolve)));
        const screen = setup();
        await screen.look(PEAK);
        screen.setZones([away]);
        await screen.look(PEAK);
        answered(Response.json(answer()));
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.last()).not.toBeNull();
        expect(screen.last()).not.toHaveProperty('cell');
    });
});

// "Remove everything from this device": what was asked and answered says where the map looked, some of it inside a zone. The
// zones go too, so whatever is asked next must not be the other half of a pair: once anything has been asked from the tab,
// nothing is until the map has moved, and only that much is kept.
describe('when everything on the device is removed', () => {
    const zone = newZone({ id: 1, lat: 61.5042, lon: 8.7316, radius: 200, random: () => 0 });
    const stored = () => JSON.parse(sessionStorage.getItem(MEMORY_KEY) ?? 'null') as unknown;
    const bare = { held: [], wiped: true };
    /** The view a map starts on before it jumps to where the person is. */
    const START = { lat: 61.801, lon: 8.73161, zoom: 9 };
    const urls = (net: ReturnType<typeof stubFetch>) => net.calls.map((call) => call.url);

    /** A page as it usually is: something was asked for the map's own view, and it has jumped to where the person is. */
    async function atPeak(zones: Zone[] = []) {
        const screen = setup(zones);
        await screen.look(START);
        await screen.look(PEAK);
        return screen;
    }

    /** The map stands still at PEAK, then is moved away and back. */
    async function stillThenMoved(screen: ReturnType<typeof setup>, net: ReturnType<typeof stubFetch>) {
        const before = net.calls.length;
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(3 * HOUR);
        await screen.look(PEAK);
        expect(net.calls).toHaveLength(before);
        await screen.look(OTHER);
        await screen.look(PEAK);
        expect(urls(net).slice(before)).toEqual(['/api/weather?lat=61.60&lon=8.73', URL_PEAK]);
    }

    it('keeps no cell and no mark of the zones, and takes what is shown away', async () => {
        const net = stubFetch(answer());
        const screen = await atPeak([zone]);
        forgetWeather();
        expect(stored()).toEqual(bare);
        expect(screen.last()).toBeNull();
        screen.setZones([]);
        await stillThenMoved(screen, net);
        expect(stored()).not.toHaveProperty('wiped');
    });

    it('after the last zone was removed under a still map, does not ask the exact cell', async () => {
        const net = stubFetch(answer());
        const screen = await atPeak([zone]);
        screen.setZones([]);
        await screen.look(PEAK);
        forgetWeather();
        await stillThenMoved(screen, net);
    });

    it('is as quiet with no zones ever', async () => {
        const net = stubFetch(answer());
        const screen = await atPeak();
        forgetWeather();
        await stillThenMoved(screen, net);
    });

    it('asks at once where nothing had been asked from the tab', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        await screen.look({ ...PEAK, zoom: 7 });
        forgetWeather();
        expect(stored()).toBeNull();
        await screen.look(PEAK);
        expect(urls(net)).toEqual([URL_PEAK]);
    });

    // The jump from the map's own view must not count as the move, also where the removal comes before it.
    it('before a loaded page has moved its map, lets one more cell go by', async () => {
        const net = stubFetch(answer());
        await setup().look(PEAK);
        const screen = setup();
        await screen.look(START);
        forgetWeather();
        await screen.look(PEAK);
        expect(urls(net)).toEqual([URL_PEAK, '/api/weather?lat=61.80&lon=8.73']);
        await screen.look(OTHER);
        expect(urls(net).at(-1)).toBe('/api/weather?lat=61.60&lon=8.73');
    });

    it('stays quiet over a reload, on the view the map starts on and the one it jumps to', async () => {
        const net = stubFetch(answer());
        const before = setup([zone]);
        await before.look(OTHER);
        await before.look(PEAK);
        const asked = urls(net);
        expect(asked).toEqual(['/api/weather?lat=61.60&lon=8.73', URL_PEAK]);
        forgetWeather();
        before.weather.dispose();
        // Twice: the second reload comes before the map has been moved.
        for (let reload = 0; reload < 2; reload++) {
            const screen = setup();
            await screen.look(START);
            await screen.look(PEAK);
            await screen.look(START);
            await screen.look(PEAK);
            expect(urls(net)).toEqual(asked);
            expect(stored()).toMatchObject({ wiped: true, held: [] });
            expect(stored()).not.toHaveProperty('told');
            screen.weather.dispose();
        }
        const screen = setup();
        await screen.look(START);
        await screen.look(PEAK);
        await screen.look(OTHER);
        expect(urls(net)).toEqual([...asked, '/api/weather?lat=61.60&lon=8.73']);
    });

    // With the view in the address a page starts where it was and does not jump there: it is then quiet for one move more.
    it('stays quiet on a reload that starts at the view in the address, and on the first move from it', async () => {
        const net = stubFetch(answer());
        const before = setup([zone]);
        await before.look(OTHER);
        await before.look(PEAK);
        forgetWeather();
        before.weather.dispose();
        const screen = setup();
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(3 * HOUR);
        await screen.look(PEAK);
        await screen.look(OTHER);
        // Only what the page before the removal asked.
        expect(urls(net)).toEqual(['/api/weather?lat=61.60&lon=8.73', URL_PEAK]);
        await screen.look({ ...PEAK, lat: 61.701 });
        expect(net.calls).toHaveLength(3);
        expect(urls(net).at(-1)).toBe('/api/weather?lat=61.70&lon=8.73');
    });

    it('is as quiet when no chip was running, as before it has been fetched after a reload', async () => {
        const net = stubFetch(answer());
        const before = setup();
        await before.look(PEAK);
        before.weather.dispose();
        forgetWeather();
        expect(stored()).toEqual(bare);
        forgetWeather();
        expect(stored()).toEqual(bare);
        const screen = setup();
        await screen.look(START);
        await screen.look(PEAK);
        expect(net.calls).toHaveLength(1);
    });

    it('takes back a request on its way', async () => {
        const net = stubFetch(new Promise<Response>(() => {}));
        const screen = setup();
        await screen.look(PEAK);
        forgetWeather();
        expect(net.calls[0]!.init.signal!.aborted).toBe(true);
        screen.weather.dispose();
    });
});

// An answer past `expires` is marked with its time, wherever it is from.
describe('an answer past its expiry', () => {
    /** Elsewhere: its making holds the cell, and does not take the answer away. */
    const zone = newZone({ id: 1, lat: 61.9, lon: 8.7316, radius: 200, random: () => 0 });

    it('is marked as old where nothing may be asked, from the moment it expires', async () => {
        const net = stubFetch(answer());
        const screen = setup();
        await screen.look(PEAK);
        screen.setZones([zone]);
        await screen.look(PEAK);
        expect(screen.last()).toMatchObject({ old: false });
        await vi.advanceTimersByTimeAsync(HOUR / 2);
        expect(screen.last()).toMatchObject({ old: true });
        await screen.look(PEAK);
        expect(screen.last()).toMatchObject({ old: true });
        expect(net.calls).toHaveLength(1);
    });

    it('is not marked for the moment a newer one is on its way, and is when that one does not come', async () => {
        let reply!: (response: Response) => void;
        const net = stubFetch(answer(), new Promise<Response>((resolve) => (reply = resolve)));
        const screen = setup();
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(HOUR / 2 + SETTLE_MS);
        expect(net.calls).toHaveLength(2);
        expect(screen.shown.every((shown) => shown !== null && !shown.old)).toBe(true);
        // A look at the same place meanwhile says nothing new.
        await screen.look(PEAK);
        expect(screen.last()).toMatchObject({ old: false });
        reply(new Response('{}', { status: 503 }));
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.last()).toMatchObject({ old: true });
    });
});

it('waits at most an hour at a time, also with a clock that is far behind', async () => {
    // 30 days is more than a timer can be set for: a longer wait would fire at once, again and again.
    vi.setSystemTime(NOON - 30 * 24 * HOUR);
    const net = stubFetch(answer());
    let reads = 0;
    const weather = createWeather({
        zones: async () => (++reads, []),
        walking: async () => false,
        show: () => {},
        showStart: () => {},
    });
    void weather.look(PEAK);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    const after = reads;
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toBe(after);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(reads).toBe(after + 1);
    expect(net.calls).toHaveLength(1);
    weather.dispose();
});

describe('a failure', () => {
    for (const [name, reply] of [
        ['no network', 'offline'],
        ['a 503', 503],
        ['a 422', 422],
        ['a body that is no forecast', new Response('<html>', { status: 200 })],
    ] as const) {
        it(`(${name}) shows nothing, and the cell is left alone for a while but a new one is asked`, async () => {
            const net = stubFetch(reply, answer());
            const screen = setup();
            await screen.look(PEAK);
            expect(screen.last()).toBeNull();
            await screen.look(PEAK);
            expect(net.calls).toHaveLength(1);
            await screen.look(OTHER);
            expect(net.calls).toHaveLength(2);
            await screen.look(PEAK);
            expect(screen.last()).toBeNull();
            await vi.advanceTimersByTimeAsync(RETRY_MS + SETTLE_MS);
            expect(net.calls).toHaveLength(3);
        });
    }

    it('gives a request up after a while', async () => {
        vi.stubGlobal(
            'fetch',
            (_url: string, init: RequestInit) =>
                new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))),
        );
        const screen = setup();
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
        expect(screen.shown).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(screen.shown).toEqual([null]);
    });

    it('of a new cell does not leave the old cell’s weather standing for it', async () => {
        stubFetch(answer(), 503);
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(OTHER);
        expect(screen.last()).toBeNull();
        // Back where the forecast is from, it is there without asking.
        await screen.look(PEAK);
        expect(screen.last()).not.toBeNull();
    });

    it('of 429 holds every cell back for as long as it says', async () => {
        const limited = new Response('{}', { status: 429, headers: { 'Retry-After': '900' } });
        const net = stubFetch(limited, answer());
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(OTHER);
        await vi.advanceTimersByTimeAsync(899_000 - 2 * SETTLE_MS);
        expect(net.calls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1000 + 2 * SETTLE_MS);
        expect(net.calls).toHaveLength(2);
    });

    it('of 404 ends the asking: the weather is switched off', async () => {
        const net = stubFetch(404);
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(OTHER);
        await vi.advanceTimersByTimeAsync(24 * HOUR);
        expect(net.calls).toHaveLength(1);
        expect(screen.last()).toBeNull();
    });
});

it('asks nothing more once the screen is gone', async () => {
    const net = stubFetch(answer());
    const screen = setup();
    await screen.look(PEAK);
    screen.weather.dispose();
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(net.calls).toHaveLength(1);
});

// The rain of the next two hours is a second question behind the same gate (R46): asked for the forecast's cell and no
// other, on its own clock, and its failures are its own.
describe('the rain', () => {
    const MIN = 60_000;
    const URL_RAIN = '/api/weather/rain?lat=61.50&lon=8.73';
    /** Reaches PEAK's cell, and one that reaches none of the cells looked at. */
    const zone = newZone({ id: 1, lat: 61.5042, lon: 8.7316, radius: 200, random: () => 0 });
    const away = newZone({ id: 2, lat: 61.9, lon: 8.7316, radius: 200, random: () => 0 });
    /** A nowcast current for three minutes from `at` minutes past noon. */
    const good = (at = 0) => nowcast(undefined, { expires: iso(NOON + (at + 3) * MIN) });

    function both(...rain: Reply[]) {
        // A forecast that stays current while the rain's minutes pass.
        const net = stubFetch(answer({ expires: iso(NOON + 2 * HOUR) }));
        net.rain.replies = rain;
        return net;
    }
    const urls = (net: ReturnType<typeof stubFetch>) => net.rain.calls.map((call) => call.url);

    it('is asked for the same cell, after the forecast and as privately, and shown with it', async () => {
        const net = both(good());
        const screen = setup();
        const asked: string[] = [];
        const fetch = globalThis.fetch;
        vi.stubGlobal('fetch', (url: string, init: RequestInit) => (asked.push(url), fetch(url, init)));
        await screen.look(PEAK);
        expect(asked).toEqual([URL_PEAK, URL_RAIN]);
        expect(net.rain.calls[0]!.init).toMatchObject({
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            mode: 'same-origin',
        });
        expect(screen.last()!.rain).toEqual(good());
    });

    it('is not yet said while it is on its way, and is null where it is not to be had', async () => {
        let reply!: (response: Response) => void;
        both(new Promise<Response>((resolve) => (reply = resolve)));
        const screen = setup();
        await screen.look(PEAK);
        expect(screen.last()).not.toHaveProperty('rain');
        reply(new Response('{}', { status: 503 }));
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.last()!.rain).toBeNull();
    });

    it('that fails leaves the forecast as it is, and is left alone for a while on its own', async () => {
        const net = both(503, good());
        const screen = setup();
        await screen.look(PEAK);
        expect(screen.last()).toMatchObject({ old: false, rain: null, cell: { lat: '61.50', lon: '8.73' } });
        await vi.advanceTimersByTimeAsync(RETRY_MS - 1000);
        expect(net.rain.calls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1000 + SETTLE_MS);
        expect(net.rain.calls).toHaveLength(2);
        expect(net.calls).toHaveLength(1);
    });

    it('of 404 ends the rain alone', async () => {
        const net = both(404);
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(OTHER);
        expect(net.rain.calls).toHaveLength(1);
        expect(net.calls).toHaveLength(2);
        expect(screen.last()).toMatchObject({ rain: null });
    });

    it('is asked again when it expires, only while the map is in use', async () => {
        const net = both(good(), good(3));
        const screen = setup();
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(3 * MIN - SETTLE_MS - 1000);
        expect(net.rain.calls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1000 + SETTLE_MS);
        expect(urls(net)).toEqual([URL_RAIN, URL_RAIN]);
        // A hidden page, full screen or the review: nothing is looked at.
        await screen.look(null);
        await vi.advanceTimersByTimeAsync(HOUR / 2);
        expect(net.rain.calls).toHaveLength(2);
        await screen.look(PEAK);
        expect(net.rain.calls).toHaveLength(3);
    });

    it('keeps the cell named while it is asked again, so the link keeps its destination', async () => {
        both(good(), good(3));
        const screen = setup();
        await screen.look(PEAK);
        const before = screen.shown.length;
        await vi.advanceTimersByTimeAsync(3 * MIN + SETTLE_MS);
        expect(screen.shown.length).toBeGreaterThan(before);
        expect(screen.shown.slice(before).every((shown) => !!shown?.cell)).toBe(true);
    });

    it('is not asked about twice within a minute, also where its expiry is already past', async () => {
        // A stale copy, as the server answers one while it cannot ask MET.
        const net = both(nowcast(undefined, { expires: iso(NOON - MIN) }));
        const screen = setup();
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(RAIN_WAIT_MS - 1000);
        expect(net.rain.calls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1000 + SETTLE_MS);
        expect(net.rain.calls).toHaveLength(2);
    });

    it('is dropped 10 minutes past its expiry, and the forecast stays', async () => {
        both(good(), 'offline');
        const screen = setup();
        await screen.look(PEAK);
        await vi.advanceTimersByTimeAsync(13 * MIN - SETTLE_MS - 1000);
        expect(screen.last()!.rain).toEqual(good());
        await vi.advanceTimersByTimeAsync(1000 + SETTLE_MS);
        expect(screen.last()).toMatchObject({ old: false, rain: null });
    });

    it('of one cell is never shown beside the forecast of another', async () => {
        const net = stubFetch(answer(), answer({ height: 2 }));
        net.rain.replies = [good(), new Promise<Response>(() => {})];
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(OTHER);
        expect(screen.last()!.answer.height).toBe(2);
        expect(screen.last()).not.toHaveProperty('rain');
        // Back again, what was held of the cell is there, and nothing is asked about it anew.
        await screen.look(PEAK);
        expect(screen.last()!.rain).toEqual(good());
        expect(net.rain.calls).toHaveLength(2);
    });

    it('keeps the rain through zone edits until it ages out, without asking for it again', async () => {
        const net = both(good());
        const screen = setup();
        await screen.look(PEAK);
        for (const zones of [[zone], [away], []]) {
            screen.setZones(zones);
            await screen.look(PEAK);
            expect(screen.last()!.rain).toEqual(good());
            expect(screen.last()).not.toHaveProperty('cell');
        }
        await vi.advanceTimersByTimeAsync(HOUR);
        expect([net.calls.length, net.rain.calls.length]).toEqual([1, 1]);
        // What was held is too old by now, and may not be asked about: none is to be had.
        expect(screen.last()!.rain).toBeNull();
    });

    it('asks neither where the zones changed with nothing to say so, when its expiry comes', async () => {
        const net = both(good());
        const screen = setup();
        await screen.look(PEAK);
        // As another tab makes one.
        screen.setZones([away]);
        await vi.advanceTimersByTimeAsync(3 * MIN - SETTLE_MS);
        // The cell is off the screen as soon as the change is seen, not when a request would have left.
        expect(screen.last()).not.toHaveProperty('cell');
        await vi.advanceTimersByTimeAsync(2 * SETTLE_MS);
        expect([net.calls.length, net.rain.calls.length]).toEqual([1, 1]);
        expect(screen.last()!.rain).toEqual(good());
    });

    it('does not leave when a zone came while it waited', async () => {
        const net = both(good());
        const screen = setup();
        void screen.weather.look(PEAK);
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        screen.setZones([zone]);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(net)).toEqual([]);
    });

    it('does not leave when a zone came while its renewal waited', async () => {
        const net = both(good(), good(3));
        const screen = setup();
        await screen.look(PEAK);
        // Its time has come and the zones allowed it: the request waits.
        await vi.advanceTimersByTimeAsync(3 * MIN - SETTLE_MS);
        expect(screen.last()).toHaveProperty('cell');
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        screen.setZones([zone]);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect([net.calls.length, net.rain.calls.length]).toEqual([1, 1]);
        expect(screen.last()).toMatchObject({ old: false, rain: null });
        expect(screen.last()).not.toHaveProperty('cell');
    });

    it('of 429 holds the rain alone', async () => {
        const net = both(new Response('{}', { status: 429, headers: { 'Retry-After': '900' } }), good(15));
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(OTHER);
        expect([net.calls.length, net.rain.calls.length]).toEqual([2, 1]);
        await vi.advanceTimersByTimeAsync(15 * MIN);
        expect(net.rain.calls).toHaveLength(2);
    });

    it('is left free by a 429 of the forecast', async () => {
        const net = stubFetch(new Response('{}', { status: 429, headers: { 'Retry-After': '900' } }), answer());
        net.rain.replies = [good()];
        const screen = setup();
        await screen.look(PEAK);
        await screen.look(OTHER);
        expect([net.calls.length, net.rain.calls.length]).toEqual([1, 2]);
    });

    it('is taken off with everything else, and its request taken back', async () => {
        const net = both(new Promise<Response>(() => {}));
        const screen = setup();
        await screen.look(PEAK);
        forgetWeather();
        expect(net.rain.calls[0]!.init.signal!.aborted).toBe(true);
        expect(screen.last()).toBeNull();
        screen.weather.dispose();
    });

    it('asks nothing more once the screen is gone', async () => {
        const net = both(good());
        const screen = setup();
        await screen.look(PEAK);
        screen.weather.dispose();
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(net.rain.calls).toHaveLength(1);
    });
});

// The rain where the outing in a route preview begins: a place the map need not
// look at, through the same gate.
describe('the start of a previewed outing', () => {
    const MIN = 60_000;
    /** `[lon, lat]`, as the route catalogue gives a start, in a cell of its own. */
    const START = [8.9012, 61.7034] as const;
    const URL_START = '/api/weather/rain?lat=61.70&lon=8.90';
    const START_CELL = '6170,890';
    const zoneAt = (lat: number, lon: number) => newZone({ id: 1, lat, lon, radius: 200, random: () => 0 });
    /** Reaches the start's cell, and one that reaches no cell of these cases. */
    const atStart = zoneAt(61.7034, 8.9012);
    const away = zoneAt(61.9, 8.7316);
    const good = (at = 0) => nowcast(undefined, { expires: iso(NOON + (at + 3) * MIN) });
    const memory = () =>
        JSON.parse(sessionStorage.getItem(MEMORY_KEY) ?? 'null') as { held: string[]; told?: string } | null;

    function net(...rain: Reply[]) {
        const stub = stubFetch(answer({ expires: iso(NOON + 2 * HOUR) }));
        stub.rain.replies = rain.length ? rain : [good()];
        return stub;
    }
    const urls = (stub: ReturnType<typeof stubFetch>) => stub.rain.calls.map((call) => call.url);
    /** Each case's screens go with it, so that none of them asks in the next one. */
    const opened: Array<ReturnType<typeof setup>> = [];
    afterEach(() => opened.splice(0).forEach((screen) => screen.weather.dispose()));
    function open(zones: Zone[] | null = []) {
        const screen = setup(zones);
        opened.push(screen);
        return screen;
    }

    /** The preview shows an outing that begins at `at`, or is gone, and the time a request takes passes. */
    async function preview(screen: ReturnType<typeof setup>, at: readonly [number, number] | null = START) {
        void screen.weather.start(at);
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
    }
    /** As the controller does when it reads the zones again. */
    async function reread() {
        window.dispatchEvent(new Event(ZONES_EVENT));
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
    }

    it('asks once for its cell, and no forecast, as privately as the map does', async () => {
        const stub = net();
        const screen = open();
        await preview(screen);
        await preview(screen);
        expect(stub.calls).toEqual([]);
        expect(urls(stub)).toEqual([URL_START]);
        expect(stub.rain.calls[0]!.init).toMatchObject({
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            mode: 'same-origin',
        });
        expect(screen.started.at(-1)).toEqual(good());
        // The map's screen has heard nothing of it.
        expect(screen.shown).toEqual([]);
    });

    it('asks again at the expiry only while the preview is shown', async () => {
        const stub = net(good(), good(3));
        const screen = open();
        await preview(screen);
        await vi.advanceTimersByTimeAsync(3 * MIN + SETTLE_MS);
        expect(urls(stub)).toEqual([URL_START, URL_START]);
        await preview(screen, null);
        expect(screen.started.at(-1)).toBeNull();
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toHaveLength(2);
    });

    it('takes back what waits when the preview goes before it left', async () => {
        const stub = net();
        const screen = open();
        void screen.weather.start(START);
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        await preview(screen, null);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toEqual([]);
    });

    it('says nothing of another start while it waits', async () => {
        const stub = net(good(), new Promise<Response>(() => {}));
        const screen = open();
        await preview(screen);
        await preview(screen, [8.9012, 61.8]);
        expect(screen.started.at(-1)).toBeNull();
        expect(urls(stub)).toHaveLength(2);
    });

    it('asks nothing about a start a zone reaches, with the zones unread, or outside Norway', async () => {
        const stub = net();
        for (const zones of [[atStart], null]) {
            const screen = open(zones);
            await preview(screen);
            expect(screen.started.filter(Boolean)).toEqual([]);
            screen.weather.dispose();
        }
        const abroad = open();
        await preview(abroad, [12, 55]);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toEqual([]);
    });

    it.each([
        ['taken away', [atStart], []],
        ['made elsewhere', [], [away]],
        ['moved off the start', [atStart], [away]],
    ])('never asks because a zone is %s under the open preview', async (_, before, after) => {
        const stub = net();
        const screen = open(before);
        await screen.look(PEAK);
        await preview(screen);
        const asked = urls(stub).filter((url) => url === URL_START);
        screen.setZones(after);
        await reread();
        // Also when the preview is opened again, on a map that has not moved.
        await preview(screen, null);
        await preview(screen);
        await vi.advanceTimersByTimeAsync(HOUR);
        await preview(screen);
        expect(urls(stub).filter((url) => url === URL_START)).toEqual(asked);
        expect(memory()!.held).toContain(START_CELL);
    });

    it('drops what it says when a zone comes to the start, and asks nothing', async () => {
        const stub = net();
        const screen = open();
        await preview(screen);
        screen.setZones([atStart]);
        await reread();
        expect(screen.started.at(-1)).toBeNull();
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toEqual([URL_START]);
    });

    it('asks nothing where the zones changed with nothing to say so', async () => {
        const stub = net();
        const screen = open();
        await preview(screen);
        // As another tab makes one.
        screen.setZones([away]);
        await vi.advanceTimersByTimeAsync(HOUR);
        await preview(screen);
        expect(urls(stub)).toEqual([URL_START]);
    });

    it('does not leave when a zone came while it waited', async () => {
        const stub = net();
        const screen = open();
        void screen.weather.start(START);
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        screen.setZones([atStart]);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toEqual([]);
    });

    it('asks a held start again once the map has moved from it, as for the map', async () => {
        const stub = net();
        const screen = open([atStart]);
        await screen.look(PEAK);
        await preview(screen);
        screen.setZones([]);
        await reread();
        await screen.look(OTHER);
        await preview(screen);
        expect(urls(stub)).toContain(URL_START);
    });

    // Asking about a start is no look at it: nothing of where the map is, or has been, comes from it.
    it('is no look of the map: it holds nothing the map asks and releases nothing held', async () => {
        const stub = net();
        const screen = open();
        await screen.look(PEAK);
        await preview(screen);
        expect(memory()!.told).toBe('6150,873');
        screen.setZones([away]);
        await reread();
        const held = memory()!.held;
        expect(held).toEqual(['6150,873', '6150,873', START_CELL]);
        await preview(screen, [8.9012, 61.8]);
        expect(memory()!.held).toEqual(held);
        await screen.look(PEAK);
        expect(urls(stub).filter((url) => url.includes('lat=61.50'))).toHaveLength(1);
    });

    it('asks nothing after everything is removed, until the map has moved', async () => {
        const stub = net();
        // Zoomed out, only the preview has asked anything from this tab.
        const screen = open([zoneAt(61.5042, 8.7316)]);
        await screen.look({ ...PEAK, zoom: 7 });
        await preview(screen);
        forgetWeather();
        expect(screen.started.at(-1)).toBeNull();
        screen.setZones([]);
        await reread();
        await preview(screen, null);
        await preview(screen);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toEqual([URL_START]);
        expect(stub.calls).toEqual([]);
    });

    // Nothing is held where nothing was ever asked: the event itself must not be what sends the first request.
    it('does not ask as "Remove everything" takes the zone off a start, in a tab that has asked nothing', async () => {
        const stub = net();
        const screen = open([atStart]);
        await preview(screen);
        forgetWeather();
        screen.setZones([]);
        await reread();
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toEqual([]);
    });

    // A walk in another window: nothing about this one says so but the gate the route catalogue reads too.
    it('asks nothing while a walk is recorded in another window, nor at an expiry or as a request waits', async () => {
        const stub = net(good(), good(3));
        const screen = open();
        screen.setWalking(true);
        await preview(screen);
        expect(urls(stub)).toEqual([]);
        expect(screen.started.filter(Boolean)).toEqual([]);
        // The walk over, the preview shown again asks.
        screen.setWalking(false);
        await preview(screen);
        expect(urls(stub)).toEqual([URL_START]);
        // It begins, and the time for a new answer comes.
        screen.setWalking(true);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toHaveLength(1);
        expect(screen.started.at(-1)).toBeNull();
        // And as a request waits to leave.
        screen.setWalking(false);
        void screen.weather.start([8.9012, 61.8]);
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        screen.setWalking(true);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toHaveLength(1);
    });

    // One route and one bucket (R46): what the server says to either question it says to both.
    const limited = () => new Response('{}', { status: 429, headers: { 'Retry-After': '900' } });

    it('is held by a 429 of the map’s rain, for as long as it asks, and the forecast is not', async () => {
        const stub = net(limited(), good(15));
        const screen = open();
        await screen.look(PEAK);
        await preview(screen);
        await screen.look(OTHER);
        expect(urls(stub)).toHaveLength(1);
        expect(stub.calls).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(15 * MIN - 5 * SETTLE_MS);
        expect(urls(stub)).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(10 * SETTLE_MS);
        expect(urls(stub)).toContain(URL_START);
    });

    it('holds the map’s rain by its own 429', async () => {
        const stub = net(limited(), good(15));
        const screen = open();
        await preview(screen);
        await screen.look(PEAK);
        expect(urls(stub)).toEqual([URL_START]);
        expect(stub.calls).toHaveLength(1);
    });

    it('takes back the map’s rain that waits when the start is told to wait', async () => {
        let reply!: (response: Response) => void;
        const stub = net(new Promise<Response>((resolve) => (reply = resolve)), good());
        const screen = open();
        await preview(screen);
        void screen.weather.look(PEAK);
        await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
        reply(limited());
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        expect(urls(stub)).toEqual([URL_START]);
    });

    it.each(['the start', 'the map'])('is over for both once a 404 has answered %s', async (first) => {
        const stub = net(404, good());
        const screen = open();
        if (first === 'the start') {
            await preview(screen);
            await screen.look(PEAK);
        } else {
            await screen.look(PEAK);
            await preview(screen);
        }
        await vi.advanceTimersByTimeAsync(HOUR);
        await screen.look(OTHER);
        await preview(screen, [8.9012, 61.8]);
        expect(urls(stub)).toHaveLength(1);
    });

    // A start seen while the zones are other than the map last saw them stays held, though they go back before the map
    // looks: the request would follow from the zone's removal.
    it('asks nothing when a zone comes and goes again while the map does not look, around an open preview', async () => {
        const stub = net();
        const screen = open();
        await screen.look(PEAK);
        await screen.look(null);
        screen.setZones([atStart]);
        await reread();
        await preview(screen);
        screen.setZones([]);
        await reread();
        await preview(screen, null);
        await preview(screen);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub).filter((url) => url === URL_START)).toEqual([]);
        // And not when the map looks again, on the cell it left.
        await screen.look(PEAK);
        await preview(screen, null);
        await preview(screen);
        expect(urls(stub).filter((url) => url === URL_START)).toEqual([]);
        // Until the map has been to a held cell and left it, as ever.
        await screen.look({ lat: 61.7034, lon: 8.9012, zoom: 12 });
        await screen.look(OTHER);
        await preview(screen);
        expect(urls(stub)).toContain(URL_START);
    });

    it('after a reload, a held start stays quiet while another map cell can load', async () => {
        const stub = net();
        const screen = open();
        await screen.look(PEAK);
        await screen.look(null);
        screen.setZones([atStart]);
        await reread();
        await preview(screen);
        screen.setZones([]);
        await reread();
        screen.weather.dispose();
        expect(memory()).toMatchObject({ held: [], starts: [START_CELL] });
        const before = stub.calls.length;
        const reloaded = open();
        await reloaded.look(OTHER);
        await preview(reloaded);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(stub.calls).toHaveLength(before + 1);
        expect(urls(stub)).not.toContain(URL_START);
        expect(reloaded.started.filter(Boolean)).toEqual([]);
        await reloaded.look(PEAK);
        expect(stub.calls).toHaveLength(before + 2);
    });

    // The move from the start to where the map turns back was made before the zone came: it releases nothing.
    it.each(['the first time', 'once more'])(
        'holds a start through a move made before a zone came and went, %s',
        async (round) => {
            const stub = net();
            const screen = open();
            const there = { lat: 61.7034, lon: 8.9012, zoom: 12 };
            const askedStart = () => urls(stub).filter((url) => url === URL_START).length;
            /** A zone comes and goes while the map does not look, with the preview open. */
            async function change() {
                await screen.look(null);
                screen.setZones([atStart]);
                await reread();
                await preview(screen);
                screen.setZones([]);
                await reread();
                await preview(screen, null);
            }
            await screen.look(there);
            if (round === 'once more') {
                await change();
                await screen.look(there);
            }
            await change();
            const asked = askedStart();
            await screen.look(PEAK);
            await vi.advanceTimersByTimeAsync(HOUR);
            await preview(screen);
            expect(askedStart()).toBe(asked);
            // A move the map makes from the start once it has looked again does release it.
            await preview(screen, null);
            await screen.look(there);
            await screen.look(OTHER);
            await preview(screen);
            expect(askedStart()).toBe(asked + 1);
        },
    );

    it('keeps a held start held after a reload', async () => {
        const stub = net();
        const screen = open();
        await screen.look(PEAK);
        await preview(screen);
        screen.setZones([away]);
        await reread();
        screen.weather.dispose();
        const asked = urls(stub).filter((url) => url === URL_START);
        await vi.advanceTimersByTimeAsync(HOUR);
        const reloaded = open([away]);
        await preview(reloaded);
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub).filter((url) => url === URL_START)).toEqual(asked);
        expect(reloaded.started.filter(Boolean)).toEqual([]);
    });

    it('is left alone for a while after a failure, and never asked again once the route is gone', async () => {
        const stub = net(503, good(5));
        const screen = open();
        await preview(screen);
        await preview(screen, null);
        await preview(screen);
        expect(urls(stub)).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(RETRY_MS);
        expect(urls(stub)).toHaveLength(2);
    });

    it('asks nothing more once the screen is gone', async () => {
        const stub = net();
        const screen = open();
        await preview(screen);
        screen.weather.dispose();
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(urls(stub)).toHaveLength(1);
    });
});
