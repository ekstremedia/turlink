// The weather chip on the map (`map-weather`, `components/map/WeatherHost.vue` and `WeatherChip.vue`): when it is fetched,
// what it says, when it is shown and when it is gone and asks nothing. The controller is the real one over an in-memory
// store; the answers of `/api/weather` are made up. What is asked and kept is `tests/unit/weather-client.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { reactive } from 'vue';
import WeatherHost from '../../resources/js/components/map/WeatherHost.vue';
// Fetched when the map first stops close enough. Loaded here first, so that no test waits for it to be compiled.
import '../../resources/js/components/map/WeatherChip.vue';
import type { ScreenUi } from '../../resources/js/components/map/screen';
import { createMapView } from '../../resources/js/map/view';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';
import { answer, iso, NOON, nowcast } from '../unit/weather-support';
import { setupMap } from './map-support';
import { easing, mountPage, unmountPages } from './mount';

const PEAK = { lat: 61.50423, lon: 8.73161, zoom: 12 };

beforeEach(() => {
    sessionStorage.clear();
    // Only the clock: the forecast is from a fixed noon, and the timers stay real.
    vi.useFakeTimers({ now: NOON, toFake: ['Date'] });
});
afterEach(() => {
    unmountPages();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, 'hidden');
});

/** The server: the texts, the weather with `body` and the radar's rain with `rain`. Returns the addresses asked. */
function server(body: unknown = answer(), messages: Record<string, string> = nb, rain: unknown = null) {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
        asked.push(url);
        if (url.endsWith('/map/weather-texts'))
            return Response.json(
                Object.fromEntries(Object.entries(messages).filter(([k]) => /^weather\.(chip|sym)\./.test(k))),
            );
        if (url.startsWith('/api/weather/rain?'))
            return rain ? Response.json(rain) : new Response('{}', { status: 503 });
        return Response.json(body);
    });
    return { asked, weather: () => asked.filter((url) => url.startsWith('/api/weather?')) };
}

async function mountHost(locale = 'nb', weather = true) {
    const harness = setupMap();
    await harness.ctl.init();
    const view = createMapView();
    const said: string[] = [];
    const ui = reactive({
        fullscreen: false,
        weatherOpen: false,
        warnedHere: null as ScreenUi['warnedHere'],
        startAt: null as ScreenUi['startAt'],
        startWait: null as ScreenUi['startWait'],
        say: (text: string) => void said.push(text),
    });
    const host = mountPage(
        WeatherHost,
        { ctl: harness.ctl, ui: ui as unknown as ScreenUi, view, weather },
        // The document carries none of the weather's texts.
        { locale, messages: {} },
    );
    const chip = () => host.querySelector<HTMLButtonElement>('[data-testid="map-weather"]');
    return { ...harness, host, view, ui, said, chip };
}

/** What the chip is called: text, so that a part of it can be in another language. */
const nameOf = (chip: Element) => chip.querySelector('[data-testid="map-weather-name"]')!.textContent;
/** What is seen on it, which the name says already. */
const seenOn = (chip: Element) =>
    [...chip.querySelectorAll<HTMLElement>(':scope > [aria-hidden]')].map((part) => part.textContent).join(' ');

const shows = (screen: Awaited<ReturnType<typeof mountHost>>) =>
    vi.waitFor(() => expect(screen.chip()).not.toBeNull(), { timeout: 3000 });
const gone = (screen: Awaited<ReturnType<typeof mountHost>>) => vi.waitFor(() => expect(screen.chip()).toBeNull());
/** Longer than the settle wait of a request. */
const aWhile = () => new Promise((resolve) => setTimeout(resolve, 600));

describe('the chip', () => {
    it('is not fetched until the map has stopped close enough', async () => {
        const net = server();
        const screen = await mountHost();
        screen.view.at = { ...PEAK, zoom: 7 };
        await aWhile();
        expect(net.asked).toEqual([]);
        screen.view.at = PEAK;
        await shows(screen);
        expect(net.asked).toEqual([
            '/map/weather-texts',
            '/api/weather?lat=61.50&lon=8.73',
            '/api/weather/rain?lat=61.50&lon=8.73',
        ]);
    });

    it('is a button that shows the symbol, whole degrees and the rain, and says it all in words', async () => {
        server();
        const screen = await mountHost();
        screen.view.at = PEAK;
        await shows(screen);
        const chip = screen.chip()!;
        expect(chip.tagName).toBe('BUTTON');
        expect(nameOf(chip)).toBe('Været her: 3° 0,3 mm. Lett regn');
        expect([...chip.querySelectorAll('span[class^=map-weather]')].map((part) => part.textContent)).toEqual([
            '3°',
            '0,3 mm',
        ]);
        // Our own symbol of the hour's code, light rain's one drop: no icon file is asked for.
        expect(chip.querySelectorAll('.wx-symbol svg .wx-drop')).toHaveLength(1);
        expect(chip.querySelector('img')).toBeNull();
        // What a press opens is `WeatherBox.test.ts`.
        expect(chip.getAttribute('aria-haspopup')).toBe('dialog');
    });

    it('leaves out what is unknown, and rain when there is none', async () => {
        server(answer({ now: { time: iso(NOON), sym: 'somethingnew', t: -0.4, rain: 0 } }));
        const screen = await mountHost();
        screen.view.at = PEAK;
        await shows(screen);
        const chip = screen.chip()!;
        expect(seenOn(chip).trim()).toBe('0°');
        expect(chip.querySelector('svg')).toBeNull();
        expect(nameOf(chip)).toBe('Været her: 0°');
    });

    it('is not there without a temperature', async () => {
        const net = server(answer({ now: { time: iso(NOON), sym: 'fog' }, hours: [] }));
        const screen = await mountHost();
        screen.view.at = PEAK;
        await vi.waitFor(() => expect(net.weather()).toHaveLength(1), { timeout: 3000 });
        await aWhile();
        expect(screen.chip()).toBeNull();
    });

    it('says when an old forecast was fetched', async () => {
        server(answer({ stale: true }), en);
        const screen = await mountHost('en');
        screen.view.at = PEAK;
        await shows(screen);
        // Noon UTC, in Norway's time and on a 24-hour clock in English too, as the box says it.
        const time = '13:00';
        // Seen as "from", so that it does not read as a clock; the name begins with exactly what is seen.
        expect(
            [...screen.chip()!.querySelectorAll('span[class^=map-weather]')].map((part) => part.textContent),
        ).toEqual(['3°', '0.3 mm', `from ${time}`]);
        expect(nameOf(screen.chip()!)).toBe(`Weather here: 3° 0.3 mm from ${time}. Light rain, fetched at ${time}`);
    });

    it('is gone outside Norway and zoomed far out, and back with the place', async () => {
        const net = server();
        const screen = await mountHost();
        screen.view.at = PEAK;
        await shows(screen);
        screen.view.at = { lat: 59.33, lon: 18.07, zoom: 12 };
        await gone(screen);
        screen.view.at = PEAK;
        await shows(screen);
        screen.view.at = { ...PEAK, zoom: 6 };
        await gone(screen);
        expect(net.weather()).toHaveLength(1);
    });

    // A phone on its side with the finder open is left a strip of map 60 px high, with the scale and the credits in it.
    it('is gone and asks nothing over the strip of map the finder leaves a low phone, and only there', async () => {
        for (const low of [true, false]) {
            vi.stubGlobal('matchMedia', (query: string) => ({
                matches: low && query === '(max-height: 510px) and (max-width: 743.98px)',
                addEventListener: () => {},
                removeEventListener: () => {},
            }));
            const net = server();
            const screen = await mountHost();
            screen.view.at = PEAK;
            await shows(screen);
            screen.ctl.state.panel = 'finder';
            if (!low) {
                await aWhile();
                expect(screen.chip()).not.toBeNull();
                continue;
            }
            await gone(screen);
            screen.view.at = { ...PEAK, lat: 61.601 };
            await aWhile();
            expect(net.weather()).toHaveLength(1);
            screen.ctl.state.panel = 'none';
            await shows(screen);
            await vi.waitFor(() => expect(net.weather().at(-1)).toBe('/api/weather?lat=61.60&lon=8.73'));
            unmountPages();
            sessionStorage.clear();
        }
    });

    for (const [name, leave, back] of [
        ['in full screen', (s) => void (s.ui.fullscreen = true), (s) => void (s.ui.fullscreen = false)],
        [
            'in the review',
            (s) => void (s.ctl.trips.state.review = { uuid: 'x', status: 'loading' } as never),
            (s) => void (s.ctl.trips.state.review = null),
        ],
        ['while a zone is placed', (s) => s.ctl.startPlacing(), (s) => s.ctl.cancelPlacing()],
        [
            'while the page is hidden',
            () => {
                Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
                document.dispatchEvent(new Event('visibilitychange'));
            },
            () => {
                Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
                document.dispatchEvent(new Event('visibilitychange'));
            },
        ],
    ] as Array<
        [string, (s: Awaited<ReturnType<typeof mountHost>>) => void, (s: Awaited<ReturnType<typeof mountHost>>) => void]
    >) {
        it(`is gone and asks nothing ${name}, and comes back`, async () => {
            const net = server();
            const screen = await mountHost();
            screen.view.at = PEAK;
            await shows(screen);
            leave(screen);
            await gone(screen);
            screen.view.at = { ...PEAK, lat: 61.601 };
            await aWhile();
            expect(net.weather()).toHaveLength(1);
            back(screen);
            await shows(screen);
            await vi.waitFor(() => expect(net.weather().at(-1)).toBe('/api/weather?lat=61.60&lon=8.73'));
        });
    }

    // The chip is what asks (R46): off the screen for the panel, it asks as before, and only as before.
    it('is off the screen while the panel is open, and follows the map all the same', async () => {
        const net = server();
        const screen = await mountHost();
        screen.view.at = PEAK;
        await shows(screen);
        screen.ui.weatherOpen = true;
        await gone(screen);
        // The same place said anew, as after a shift of the layout: nothing is asked for it.
        screen.view.at = { ...PEAK };
        await aWhile();
        expect(net.weather()).toEqual(['/api/weather?lat=61.50&lon=8.73']);
        screen.view.at = { ...PEAK, lat: 61.601 };
        await vi.waitFor(() => expect(net.weather().at(-1)).toBe('/api/weather?lat=61.60&lon=8.73'));
        expect(screen.ui.weatherOpen).toBe(true);
        screen.ui.weatherOpen = false;
        await shows(screen);
        await aWhile();
        expect(net.weather()).toHaveLength(2);
    });

    it('stays while a walk is recorded', async () => {
        const net = server();
        const screen = await mountHost();
        screen.view.at = PEAK;
        await shows(screen);
        await screen.ctl.pressRecord();
        await screen.ctl.answerZoneOffer('skip');
        await vi.waitFor(() => expect(screen.ctl.state.recorder.phase).toBe('recording'));
        screen.view.at = { ...PEAK, lat: 61.601 };
        await vi.waitFor(() => expect(net.weather()).toHaveLength(2), { timeout: 3000 });
        expect(screen.chip()).not.toBeNull();
    });

    it('keeps the chip through zone edits and asks again on returning to the saved zone', async () => {
        const net = server();
        const screen = await mountHost();
        screen.view.at = PEAK;
        await shows(screen);
        screen.ctl.startPlacing();
        await gone(screen);
        const zone = (await screen.ctl.confirmPlacing(PEAK))!;
        await shows(screen);
        await screen.ctl.resizeZone(zone.id, 900);
        await aWhile();
        expect(screen.chip()).not.toBeNull();
        await screen.ctl.removeZone(zone.id);
        await shows(screen);
        await aWhile();
        await screen.ctl.addZone({ lat: PEAK.lat, lon: PEAK.lon, radius: 200 });
        await aWhile();
        expect(net.weather()).toEqual(['/api/weather?lat=61.50&lon=8.73']);
        expect(screen.chip()).not.toBeNull();

        screen.view.at = { ...PEAK, lat: 61.601 };
        await vi.waitFor(() => expect(net.weather()).toHaveLength(2), { timeout: 3000 });
        screen.view.at = { ...PEAK, zoom: 20 };
        await vi.waitFor(() => expect(net.weather()).toHaveLength(3), { timeout: 3000 });
        expect(net.weather().at(-1)).toBe('/api/weather?lat=61.50&lon=8.73');
        expect(screen.chip()!.textContent).toContain('3°');
    });
});

// The radar's word on the next two hours (R46), in the place of the hour's mm.
describe('the chip and the rain', () => {
    const run = (rate: number, count: number) => Array<number>(count).fill(rate);
    const COMING = nowcast([...run(0, 8), ...run(1, 15)]);
    const parts = (chip: Element) =>
        [...chip.querySelectorAll('span[class^=map-weather]:not(.map-weather-sign)')].map((p) => p.textContent);

    async function shown(rain: unknown, messages: Record<string, string> = nb, locale = 'nb') {
        const net = server(answer(), messages, rain);
        const screen = await mountHost(locale);
        screen.view.at = PEAK;
        await shows(screen);
        await vi.waitFor(() => expect(net.asked.some((url) => url.includes('/rain?'))).toBe(true), { timeout: 3000 });
        await aWhile();
        return { ...screen, net };
    }

    it('says when rain comes in the place of the hour’s mm, with a danger warning first in its name', async () => {
        const screen = await shown(COMING);
        expect(parts(screen.chip()!)).toEqual(['3°', 'Regn om ca. 40 min']);
        const said = 'Snøskredfare 3: Betydelig, Jotunheimen';
        screen.ui.warnedHere = {
            sign: { level: 3, count: 1, said: [{ text: said }], open: () => {} },
            rows: [],
            notes: [],
            foot: null,
        };
        await vi.waitFor(() => expect(screen.chip()!.querySelector('.warning-sign')).not.toBeNull());
        expect(nameOf(screen.chip()!)).toBe(`${said}. Været her: 3° Regn om ca. 40 min. Lett regn`);
        // The sign keeps its place, after the weather.
        expect(screen.chip()!.lastElementChild!.classList.contains('map-weather-sign')).toBe(true);
    });

    it('says when rain stops', async () => {
        const screen = await shown(nowcast([...run(1, 3), ...run(0, 20)]));
        expect(parts(screen.chip()!)).toEqual(['3°', 'Opphold om ca. 15 min']);
    });

    for (const [name, rain, after] of [
        ['keeps the hour’s mm where it is wet for two hours', nowcast(run(1, 23)), ['3°', '0,3 mm']],
        ['keeps them where the radar does not see', { radar: 'none', expires: iso(NOON + 60_000) }, ['3°', '0,3 mm']],
        ['keeps them where the radar calls only part of the time dry', nowcast(run(0, 9)), ['3°', '0,3 mm']],
        ['keeps them where there is no nowcast', null, ['3°', '0,3 mm']],
        ['says neither where it stays dry for two hours', nowcast(), ['3°']],
    ] as const) {
        it(name, async () => {
            const screen = await shown(rain);
            expect(parts(screen.chip()!)).toEqual(after);
        });
    }

    it('counts down each minute while it says a time', async () => {
        vi.useFakeTimers({ now: NOON, toFake: ['Date', 'setInterval', 'clearInterval'] });
        const screen = await shown({ ...COMING, expires: iso(NOON + 20 * 60_000) }, en, 'en');
        expect(parts(screen.chip()!)).toEqual(['3°', 'Rain in about 40 min']);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        await vi.waitFor(() => expect(parts(screen.chip()!)).toEqual(['3°', 'Rain in about 30 min']));
    });

    it('eases the sentence out before the hour’s mm takes its place', async () => {
        vi.useFakeTimers({ now: NOON, toFake: ['Date', 'setInterval', 'clearInterval'] });
        // Dropped ten minutes past its expiry, so at 30 minutes past noon.
        const screen = await shown({ ...COMING, expires: iso(NOON + 20 * 60_000) }, en, 'en');
        await vi.advanceTimersByTimeAsync(29 * 60_000);
        await vi.waitFor(() => expect(parts(screen.chip()!)).toEqual(['3°', 'Rain in about 10 min']));
        const motion = easing();
        try {
            await vi.advanceTimersByTimeAsync(60_000);
            const sentence = screen.chip()!.querySelector('.map-weather-next');
            await vi.waitFor(() => expect(sentence!.hasAttribute('inert')).toBe(true));
            // Still seen, with no mm beside it yet, while the name already says what is true now.
            expect(parts(screen.chip()!)).toEqual(['3°', 'Rain in about 10 min']);
            expect(nameOf(screen.chip()!)).toBe('Weather here: 3° 0.3 mm. Light rain');
            await motion.end();
            await vi.waitFor(() => expect(parts(screen.chip()!)).toEqual(['3°', '0.3 mm']));
        } finally {
            motion.stop();
        }
    });

    it('reads the radar again each minute also while it says nothing of it', async () => {
        vi.useFakeTimers({ now: NOON, toFake: ['Date', 'setInterval', 'clearInterval'] });
        // Wet now, and a hole before it stops: the hour's mm, until the clock is in the hole and rain is seen ahead.
        const holed = nowcast([1, 1, null, 1, ...run(0, 19)], { expires: iso(NOON + 20 * 60_000) });
        const screen = await shown(holed, en, 'en');
        expect(parts(screen.chip()!)).toEqual(['3°', '0.3 mm']);
        await vi.advanceTimersByTimeAsync(11 * 60_000);
        await vi.waitFor(() => expect(parts(screen.chip()!)).toEqual(['3°', 'Rain soon']));
    });
});

// The route preview says where its outing begins (`ui.startAt`), and the chip, which holds the one client, asks about
// the rain there and says how long to wait (`ui.startWait`).
describe('the chip and the start of a previewed outing', () => {
    const START: [number, number] = [8.9012, 61.7034];
    const URL_START = '/api/weather/rain?lat=61.70&lon=8.90';
    /** Wet for 20 minutes, then dry. */
    const STOPPING = nowcast([1, 1, 1, 1, ...Array<number>(19).fill(0)], { expires: iso(NOON + 60 * 60_000) });
    const starts = (asked: string[]) => asked.filter((url) => url === URL_START);

    async function mounted(weather = true, rain: unknown = STOPPING) {
        const net = server(answer(), nb, rain);
        const screen = await mountHost('nb', weather);
        screen.view.at = PEAK;
        await aWhile();
        return { ...screen, net };
    }

    it('asks about the rain there and says how long to wait, until the preview goes', async () => {
        const screen = await mounted();
        expect(starts(screen.net.asked)).toEqual([]);
        screen.ui.startAt = START;
        await vi.waitFor(() => expect(screen.ui.startWait).toEqual({ minutes: 20 }), { timeout: 3000 });
        expect(starts(screen.net.asked)).toHaveLength(1);
        screen.ui.startAt = null;
        await vi.waitFor(() => expect(screen.ui.startWait).toBeNull());
    });

    it('counts the wait down each minute, also where the chip says nothing of the radar', async () => {
        vi.useFakeTimers({ now: NOON, toFake: ['Date', 'setInterval', 'clearInterval'] });
        const screen = await mounted();
        screen.ui.startAt = START;
        await vi.waitFor(() => expect(screen.ui.startWait).toEqual({ minutes: 20 }), { timeout: 3000 });
        await vi.advanceTimersByTimeAsync(11 * 60_000);
        await vi.waitFor(() => expect(screen.ui.startWait).toEqual({ minutes: 10 }));
    });

    for (const [when, hold] of [
        ['in full screen', (s: Awaited<ReturnType<typeof mounted>>) => void (s.ui.fullscreen = true)],
        [
            'in the review',
            (s: Awaited<ReturnType<typeof mounted>>) =>
                void (s.ctl.trips.state.review = { uuid: 'x', status: 'loading' } as never),
        ],
        ['while a zone is placed', (s: Awaited<ReturnType<typeof mounted>>) => s.ctl.startPlacing()],
        [
            'while a walk is recorded in another window',
            (s: Awaited<ReturnType<typeof mounted>>) =>
                void vi.spyOn(s.ctl, 'gateState').mockResolvedValue({ recording: true }),
        ],
        [
            'while the page is hidden',
            () => {
                Object.defineProperty(document, 'hidden', { value: true, configurable: true });
                document.dispatchEvent(new Event('visibilitychange'));
            },
        ],
        [
            'while a walk is recorded',
            async (s: Awaited<ReturnType<typeof mounted>>) => {
                await s.ctl.pressRecord();
                await s.ctl.answerZoneOffer('skip');
                await vi.waitFor(() => expect(s.ctl.state.recorder.phase).toBe('recording'));
            },
        ],
    ] as const) {
        it(`asks nothing about a start ${when}`, async () => {
            const screen = await mounted();
            await hold(screen);
            screen.ui.startAt = START;
            await aWhile();
            expect(starts(screen.net.asked)).toEqual([]);
            expect(screen.ui.startWait).toBeFalsy();
        });
    }

    // A phone on its side with the finder open: the map is not looked at, and the preview's outing is all there is.
    it('asks nothing when a zone comes and goes over the start on a low phone, where the map does not look', async () => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: query === '(max-height: 510px) and (max-width: 743.98px)',
            addEventListener: () => {},
            removeEventListener: () => {},
        }));
        const screen = await mounted();
        screen.ctl.state.panel = 'finder';
        await aWhile();
        const zone = (await screen.ctl.addZone({ lat: START[1], lon: START[0], radius: 200 }))!;
        screen.ui.startAt = START;
        await aWhile();
        await screen.ctl.removeZone(zone.id);
        await aWhile();
        screen.ui.startAt = null;
        await aWhile();
        screen.ui.startAt = [...START];
        await aWhile();
        expect(starts(screen.net.asked)).toEqual([]);
        expect(screen.ui.startWait).toBeFalsy();
    });

    it('asks nothing about a start with the weather off', async () => {
        const screen = await mounted(false);
        screen.ui.startAt = START;
        await aWhile();
        expect(screen.net.asked).toEqual([]);
    });
});

// The danger warnings' sign (R52): made by their own code, which is not here; the chip shows what `ui.warnedHere` holds.
describe('the chip and the danger warnings', () => {
    const SAID = 'Snøskredfare 3: Betydelig, Jotunheimen';
    const opened: string[] = [];
    const sign = (level = 3, count = 1) => ({
        sign: {
            level,
            count,
            said: [{ text: 'Snøskredfare 3: Betydelig' }, { text: ', ' }, { text: 'Jotunheimen', lang: 'nb' as const }],
            open: () => void opened.push('warning'),
        },
        rows: [],
        notes: [],
        foot: null,
    });
    const marks = (chip: Element) => [...chip.querySelectorAll('.warning-sign')];
    afterEach(() => void (opened.length = 0));

    it('carries the sign beside the weather, with the levels in its name, and a press opens the forecast', async () => {
        server();
        const screen = await mountHost();
        screen.view.at = PEAK;
        await shows(screen);
        expect(marks(screen.chip()!)).toHaveLength(0);

        screen.ui.warnedHere = sign(4);
        await vi.waitFor(() => expect(marks(screen.chip()!)).toHaveLength(1));
        expect(marks(screen.chip()!)[0]!.getAttribute('data-level')).toBe('4');
        // One warning: no number on it.
        expect(marks(screen.chip()!)[0]!.querySelector('text')).toBeNull();
        expect(nameOf(screen.chip()!)).toBe(`${SAID}. Været her: 3° 0,3 mm. Lett regn`);
        // The area's name is Norwegian in every language of the page (WCAG 3.1.2).
        expect(screen.chip()!.querySelector('[lang=nb]')!.textContent).toBe('Jotunheimen');
        expect(screen.chip()!.hasAttribute('aria-label')).toBe(false);
        screen.ui.warnedHere = sign(4, 2);
        await vi.waitFor(() => expect(marks(screen.chip()!)[0]!.querySelector('text')?.textContent).toBe('2'));
        // The number is among what is seen on the chip, and so in its name: who speaks to the page says what stands there.
        expect(nameOf(screen.chip()!)).toBe(`${SAID}. Været her: 3° 0,3 mm 2 varsler. Lett regn`);
        // The forecast, not the warning: the panel starts with it (`WeatherBox.test.ts`).
        screen.chip()!.click();
        await vi.waitFor(() => expect(screen.ui.weatherOpen).toBe(true), { timeout: 3000 });
        expect(opened).toEqual([]);
        screen.ui.weatherOpen = false;
        await shows(screen);

        screen.ui.warnedHere = null;
        await vi.waitFor(() => expect(marks(screen.chip()!)).toHaveLength(0));
        expect(screen.chip()!.textContent).toContain('3°');
    });

    it('stands alone where the weather is silent, and a press opens the warning', async () => {
        const net = server();
        const screen = await mountHost();
        // Outside Norway the weather asks nothing (`weather/place.ts`).
        screen.view.at = { lat: 59.33, lon: 18.07, zoom: 12 };
        await aWhile();
        expect(screen.chip()).toBeNull();
        screen.ui.warnedHere = sign();
        await shows(screen);
        expect(seenOn(screen.chip()!).trim()).toBe('');
        expect(marks(screen.chip()!)).toHaveLength(1);
        expect(nameOf(screen.chip()!)).toBe(SAID);
        screen.ui.warnedHere = sign(3, 2);
        await vi.waitFor(() => expect(nameOf(screen.chip()!)).toBe(`2 varsler. ${SAID}`));
        screen.chip()!.click();
        expect(opened).toEqual(['warning']);
        expect(net.weather()).toEqual([]);
        // Away with the map's use, as the weather.
        screen.ui.fullscreen = true;
        await gone(screen);
    });

    it('with the weather off is the sign alone, and asks nothing of the weather', async () => {
        const net = server();
        const screen = await mountHost('nb', false);
        screen.view.at = PEAK;
        await aWhile();
        expect(screen.chip()).toBeNull();
        screen.ui.warnedHere = sign();
        await shows(screen);
        expect(nameOf(screen.chip()!)).toBe(SAID);
        expect(net.asked).toEqual([]);
    });
});
