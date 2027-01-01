// The place of the precipitation radar on the map screen (`components/map/RadarHost.vue` with `RadarOnMap.vue` and `RadarStrip.vue`,
// R54): when its code is fetched, what the strip says and never leaves unsaid, play and the handle, when the hour plays by
// itself, the ways to take it off the map, and what the open forecast panel is told. What is drawn is
// `tests/unit/radar-layer.test.ts`, what is asked and played `tests/unit/radar.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { h, provide, reactive } from 'vue';
import { createI18n, I18N_KEY } from '../../resources/js/i18n';
import { icons } from '../../resources/js/icons';
import '../../resources/js/map-icons';
import LayersMenu from '../../resources/js/components/map/LayersMenu.vue';
import MapCredits from '../../resources/js/components/map/MapCredits.vue';
import RadarHost from '../../resources/js/components/map/RadarHost.vue';
// Fetched on demand; loaded here first, so that no test waits for it to be compiled.
import '../../resources/js/components/map/RadarOnMap.vue';
import { radarSource } from '../../resources/js/components/map/radar-source';
import { createScreenUi } from '../../resources/js/components/map/screen';
import WeatherRain from '../../resources/js/components/map/WeatherRain.vue';
import { createMapView } from '../../resources/js/map/view';
import { forgetWeather } from '../../resources/js/weather/forget';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';
import { fakeMap } from '../unit/fake-map';
import { answer, NOW, picturesAt, png, stubPictures } from '../unit/radar-support';
import { mountPage, mountVapor, unmountPages } from './mount';

const original = { ...radarSource };
/** The page's own texts, as the map's document sends them: none of the strip's. */
const pageTexts = Object.fromEntries(Object.entries(en).filter(([key]) => !key.startsWith('radar.')));
const ownTexts = Object.fromEntries(Object.entries(en).filter(([key]) => key.startsWith('radar.')));

/** What the strip says, and does not show, of the light precipitation below. */
const WET = 'Precipitation on the radar here. Light at its peak.';

/** What our server answers, and what each pixel of its pictures says: replaced by a test. */
let list: () => Promise<Response>;
let pixel: (x: number, y: number) => number;
/** How one of them is answered. */
let picture: (url: string) => Promise<Response>;
let asked: string[];
let reduced: boolean;

let texts: string[];

beforeEach(() => {
    vi.useFakeTimers({
        now: NOW,
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    [asked, texts, reduced] = [[], [], false];
    list = async () => Response.json(answer());
    // Light precipitation in the west of what the map shows, dry in the rest.
    pixel = (x) => (x < 50 ? 1 : 0);
    picture = async () => new Response(png(100, 120, pixel));
    stubPictures();
    vi.stubGlobal('fetch', async (url: string) => {
        asked.push(url);
        return url.endsWith('.png') ? picture(url) : list();
    });
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduced && query.includes('reduced-motion') }));
    vi.stubGlobal('requestAnimationFrame', (each: (now: number) => void) => setTimeout(() => each(Date.now()), 16));
    radarSource.texts = async (url) => {
        texts.push(url);
        return ownTexts;
    };
});
afterEach(() => {
    unmountPages();
    Object.assign(radarSource, original);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.removeItem('turlink-radar');
});

/** Lets the chunk, the answers and the screen arrive, and `ms` pass. */
async function later(ms: number) {
    await vi.dynamicImportSettled();
    for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(ms / 10);
        // The decoder's file reader and the zlib of the test are real.
        await new Promise((done) => setImmediate(done));
    }
}

function mount({ zoom = 8, box = { west: 9, south: 61, east: 11, north: 62 } } = {}) {
    const fake = fakeMap();
    Object.assign(fake.map, {
        getBounds: () => ({
            getWest: () => view.box!.west,
            getSouth: () => view.box!.south,
            getEast: () => view.box!.east,
            getNorth: () => view.box!.north,
        }),
    });
    const ui = createScreenUi();
    ui.radar = true;
    const state = reactive({
        settings: { layer: 'outdoor', avalanche: false, flood: false, landslide: false, creditsRead: true },
        viewOverlay: {} as { layer?: string },
        account: { kind: 'guest' },
        placing: null as { radius: number } | null,
        panel: 'none',
    });
    const view = createMapView();
    const props = reactive({ away: false, compact: false, covered: false });
    const zoomTo = vi.fn((to: number) => {
        zoom = to;
        view.box = { ...view.box! };
    });
    Object.assign(view, {
        live: () => fake.live,
        centre: () => ({ lat: (view.box!.south + view.box!.north) / 2, lon: (view.box!.west + view.box!.east) / 2 }),
        camera: () => ({ zoom }),
        zoomTo,
        at: { lat: 61.5, lon: 10, zoom },
        box,
    });
    const ctl = { state, trips: { state: { follow: null, heat: {} } } };
    // Through a parent, whose props can change.
    const parent = { render: () => h(RadarHost as never, { ctl, ui, view, ...props }) };
    const host = mountPage(parent, {}, { locale: 'en', messages: pageTexts });
    const by = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const text = (id: string) => by(id)?.textContent?.trim();
    return { fake, ui, view, zoomTo, state, props, ctl, host, by, text };
}
/** The layer switched on, with its first picture there. */
async function mountOn(...of: Parameters<typeof mount>) {
    const screen = mount(...of);
    screen.ui.radarOn = true;
    await later(200);
    return screen;
}
const pictures = () => asked.filter((url) => url.endsWith('.png'));

describe('the radar on the map screen', () => {
    it('opens Yr’s radar with only the cell cleared for the forecast link', async () => {
        const { ui, by } = await mountOn();
        const link = by('map-radar-yr') as HTMLAnchorElement;
        expect(link.href).toBe('https://www.yr.no/en/map/radar');
        expect(link.target).toBe('_blank');
        expect(link.rel).toBe('noopener noreferrer');
        expect(link.getAttribute('aria-label')).toBe('Open the precipitation map on Yr');
        ui.yrCell = { lat: '61.50', lon: '10.00' };
        await later(1);
        expect(link.href).toBe('https://www.yr.no/en/map/radar/61.50,10.00');
        ui.yrCell = undefined;
        await later(1);
        expect(link.href).toBe('https://www.yr.no/en/map/radar');
    });

    for (const choice of ['open', 'hidden']) {
        it(`restores the ${choice} radar and only draws the newest picture when visible`, async () => {
            localStorage.setItem('turlink-radar', choice);
            const { ui, fake, by, text, props } = mount();
            await later(1_200);
            expect(fake.order.includes('radar')).toBe(choice === 'open');
            expect(!!by('map-radar')).toBe(choice === 'open');
            expect(ui.radarTool).toBe(en['map.radar.switch']);
            if (choice === 'hidden') expect([asked, texts]).toEqual([[], []]);
            if (choice === 'open') expect(by('map-radar-play')!.dataset.state).toBe('off');
            props.covered = true;
            await later(500);
            props.away = true;
            await later(500);
            expect(localStorage.getItem('turlink-radar')).toBe(choice);
            props.covered = props.away = false;
            ui.radarOn = true;
            await later(1_200);
            expect([by('map-radar-play')!.dataset.state, text('map-radar-time')]).toEqual(['off', '03:05']);
            expect(localStorage.getItem('turlink-radar')).toBe('open');
            by('map-radar-hide')!.click();
            expect(localStorage.getItem('turlink-radar')).toBe('hidden');
            ui.radarOn = false;
            expect(localStorage.getItem('turlink-radar')).toBeNull();
            expect(ui.radarMode).toBeNull();
            await later(500);
            ui.radarOn = true;
            await later(1_200);
            expect(by('map-radar-play')!.dataset.state).toBe('on');
        });
    }

    it('ignores an unknown preference, and removing everything clears it even without a running map', async () => {
        localStorage.setItem('turlink-radar', 'other');
        const { ui, fake } = mount();
        await later(500);
        expect(asked).toEqual([]);
        ui.radarOn = true;
        await later(500);
        expect(localStorage.getItem('turlink-radar')).toBe('open');
        forgetWeather();
        await later(500);
        expect(localStorage.getItem('turlink-radar')).toBeNull();
        expect(fake.order).not.toContain('radar');
        unmountPages();
        localStorage.setItem('turlink-radar', 'hidden');
        forgetWeather();
        expect(localStorage.getItem('turlink-radar')).toBeNull();
    });

    it('works without remembering anything when storage is blocked', async () => {
        const blocked = () => {
            throw new Error('Storage blocked');
        };
        vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
        const { ui, by } = mount();
        expect(ui.radarOn).toBe(false);
        ui.radarOn = true;
        await later(500);
        by('map-radar-off')!.click();
        expect(ui.radarOn).toBe(false);
    });

    it('fetches and asks nothing before it is switched on', async () => {
        const { ui, by, fake } = mount();
        await later(5_000);
        expect([asked, texts]).toEqual([[], []]);
        ui.radarOn = true;
        await later(200);
        expect(texts).toEqual(['/en/map/radar-texts']);
        expect(asked[0]).toBe('/api/radar');
        expect(by('map-radar')).not.toBeNull();
        expect(fake.order).toContain('radar');
    });

    it('says when the picture is from, how long ago, and what the colours mean', async () => {
        reduced = true;
        const { by, text } = await mountOn();
        expect(text('map-radar-time')).toBe('03:05');
        expect(by('map-radar')!.textContent).toContain('7 min ago');
        expect([...by('map-radar-key')!.children].map((one) => one.textContent!.trim())).toEqual([
            'Light',
            'Moderate',
            'Heavy',
            'MET Norway',
        ]);
        // Said, and not shown: who sees the map sees it there.
        expect(text('map-radar-notes')).toBe(WET);
        expect(by('map-radar-notes')!.firstElementChild!.className).toBe('sr-only');
        await later(120_000);
        expect(by('map-radar')!.textContent).toContain('9 min ago');
    });

    it('plays the hour once when it is here, and rests on the newest', async () => {
        const { by, text } = await mountOn();
        await later(1_200);
        expect(by('map-radar-play')!.dataset.state).toBe('on');
        expect(text('map-radar-time')).not.toBe('03:05');
        await later(6_000);
        expect(by('map-radar-play')!.dataset.state).toBe('off');
        expect(text('map-radar-time')).toBe('03:05');
        expect(pictures()).toHaveLength(13);
        await later(10_000);
        expect(by('map-radar-play')!.dataset.state).toBe('off');
    });

    it('waits with it while the server is still fetching the hour', async () => {
        list = async () =>
            Response.json(answer({ pictures: picturesAt(12, 7), next: new Date(Date.now() + 2_000).toISOString() }));
        const { by } = await mountOn();
        await later(1_500);
        expect(by('map-radar-play')!.dataset.state).toBe('off');
        list = async () => Response.json(answer());
        await later(2_200);
        expect(by('map-radar-play')!.dataset.state).toBe('on');
    });

    it.each(['reduced motion', 'data saver'])(
        'fetches the newest picture alone with %s, until Play is pressed',
        async (which) => {
            if (which === 'reduced motion') reduced = true;
            else vi.stubGlobal('navigator', Object.create(navigator, { connection: { value: { saveData: true } } }));
            const { by } = await mountOn();
            await later(6_000);
            expect(pictures()).toHaveLength(1);
            by('map-radar-play')!.click();
            await later(1_500);
            expect(pictures()).toHaveLength(13);
            expect(by('map-radar-play')!.dataset.state).toBe('on');
        },
    );

    it('goes round after a press on Play, and stops at the next press', async () => {
        const { by, text } = await mountOn();
        await later(7_000);
        by('map-radar-play')!.click();
        await later(9_000);
        expect(by('map-radar-play')!.getAttribute('aria-label')).toBe('Pause');
        by('map-radar-play')!.click();
        await later(100);
        const at = text('map-radar-time');
        await later(3_000);
        expect(text('map-radar-time')).toBe(at);
        expect(by('map-radar-play')!.getAttribute('aria-label')).toBe('Play the last hour');
    });

    it('has a handle with a step for each five minutes, which says its time and ends the playing', async () => {
        const { by, text } = await mountOn();
        await later(1_500);
        const handle = by('map-radar-at') as HTMLInputElement;
        expect([handle.min, handle.max, handle.step]).toEqual(['0', '12', '1']);
        handle.value = '3';
        handle.dispatchEvent(new Event('input'));
        await later(100);
        expect(text('map-radar-time')).toBe('02:20');
        // What the map shows then is said with it, for who cannot see it: of each picture and not of the newest alone.
        expect(handle.getAttribute('aria-valuetext')).toBe('02:20. Light precipitation at its peak');
        await later(5_000);
        expect([text('map-radar-time'), by('map-radar-play')!.dataset.state]).toEqual(['02:20', 'off']);
    });

    it('says on the handle that an older picture is dry here', async () => {
        pixel = () => 0;
        const { by } = await mountOn();
        await later(1_500);
        const handle = by('map-radar-at') as HTMLInputElement;
        handle.value = '3';
        handle.dispatchEvent(new Event('input'));
        await later(100);
        expect(handle.getAttribute('aria-valuetext')).toBe('02:20. No precipitation here');
    });

    it('has neither Play nor a handle for one picture alone', async () => {
        list = async () => Response.json(answer({ pictures: picturesAt(7) }));
        const { by, text } = await mountOn();
        expect(text('map-radar-time')).toBe('03:05');
        expect([by('map-radar-play'), by('map-radar-at')]).toEqual([null, null]);
    });

    it('offers to zoom out of a map that is too close, and plays when that is done', async () => {
        const { by, zoomTo } = await mountOn({ zoom: 13 });
        await later(4_000);
        expect(by('map-radar-play')!.dataset.state).toBe('off');
        expect(by('map-radar-zoom')!.textContent!.trim()).toBe('Zoom out to see more');
        // In the compact strip the zoom button already uses a minus without words.
        const hide = by('map-radar-hide')!;
        const eyeOff = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        eyeOff.innerHTML = icons['eye-off'];
        expect(hide.querySelector('svg')!.innerHTML).toBe(eyeOff.innerHTML);
        expect(hide.title).toBe(en['radar.hide']);
        expect(hide.getAttribute('aria-label')).toBe(hide.title);
        by('map-radar-zoom')!.click();
        await later(1_500);
        expect(zoomTo).toHaveBeenCalledWith(8);
        expect(by('map-radar-zoom')).toBeNull();
        expect(by('map-radar-play')!.dataset.state).toBe('on');
    });

    it('is taken off the map by its own button, in one row too, and the focus goes to the layers', async () => {
        const layers = document.createElement('button');
        layers.dataset.testid = 'map-layers';
        document.body.append(layers);
        const { by, ui, props, fake } = await mountOn();
        props.compact = true;
        await later(10);
        by('map-radar-off')!.focus();
        by('map-radar-off')!.click();
        await later(500);
        expect(ui.radarOn).toBe(false);
        expect(by('map-radar')).toBeNull();
        expect(fake.order).not.toContain('radar');
        expect(document.activeElement).toBe(layers);
        const before = asked.length;
        await later(600_000);
        expect(asked).toHaveLength(before);
        layers.remove();
    });

    it('gives its room to a sheet, and stays on the map', async () => {
        const { by, props, fake } = await mountOn();
        props.covered = true;
        await later(500);
        expect([by('map-radar'), fake.order.includes('radar')]).toEqual([null, true]);
        props.covered = false;
        await later(100);
        expect(by('map-radar')).not.toBeNull();
    });

    it('hides the rain and stops fetching through a sheet, then restores the newest frame at rest', async () => {
        const { by, text, props, ui, fake } = await mountOn();
        await later(1_200);
        expect(by('map-radar-play')!.dataset.state).toBe('on');
        by('map-radar-hide')!.click();
        await later(500);
        expect(by('map-radar')).toBeNull();
        expect(fake.order).not.toContain('radar');
        expect(fake.sources.has('radar')).toBe(false);
        expect(ui.radarCredit).toBe(false);
        expect(ui.radarTool).toBe(en['map.radar.switch']);
        props.covered = true;
        await later(500);
        expect(ui.radarTool).toBe('');
        props.covered = false;
        await later(500);
        expect(by('map-radar')).toBeNull();
        expect(ui.radarTool).toBe(en['map.radar.switch']);
        expect(fake.order).not.toContain('radar');
        ui.radarOn = true;
        await later(500);
        expect(fake.order).toContain('radar');
        expect([by('map-radar-play')!.dataset.state, text('map-radar-time')]).toEqual(['off', '03:05']);
        by('map-radar-hide')!.click();
        await later(500);
        ui.radarOn = false;
        await later(500);
        expect(ui.radarTool).toBe('');
        expect(ui.radarCredit).toBe(false);
        ui.radarOn = true;
        await later(500);
        expect(by('map-radar')).not.toBeNull();
    });

    it('ignores a late picture while hidden, even when the forecast opens or the map moves', async () => {
        let reply: (response: Response) => void = () => {};
        picture = () => new Promise((done) => (reply = done));
        const { by, fake, ui, view } = await mountOn();
        expect(pictures()).toHaveLength(1);
        by('map-radar-hide')!.click();
        await later(500);
        const before = asked.length;
        reply(new Response(png(100, 120, pixel)));
        ui.weatherOpen = true;
        view.box = { ...view.box! };
        await later(600_000);
        expect(asked).toHaveLength(before);
        expect(fake.order).not.toContain('radar');
        expect(ui.radarOn).toBe(false);
        expect(ui.radarOffer).toBe(true);
        expect(ui.radarCredit).toBe(false);
        forgetWeather();
        await later(500);
        expect(asked).toHaveLength(before);
        expect(ui.radarTool).toBe('');
        expect(localStorage.getItem('turlink-radar')).toBeNull();
    });

    it('comes to rest on the newest when the strip steps aside, and with it Pause', async () => {
        const { by, text, props } = await mountOn();
        await later(8_000);
        by('map-radar-play')!.click();
        await later(1_000);
        expect(by('map-radar-play')!.dataset.state).toBe('on');
        props.covered = true;
        await later(500);
        props.covered = false;
        await later(300);
        expect([by('map-radar-play')!.dataset.state, text('map-radar-time')]).toEqual(['off', '03:05']);
    });

    it('plays the hour when the strip is there, and not under the panel it was switched on in', async () => {
        const { by, text, props, ui } = mount();
        props.covered = true;
        ui.radarOn = true;
        await later(3_000);
        props.covered = false;
        await later(1_200);
        expect(by('map-radar-play')!.dataset.state).toBe('on');
        await later(6_000);
        expect([by('map-radar-play')!.dataset.state, text('map-radar-time')]).toEqual(['off', '03:05']);
    });

    it('gives the focus to the layers when the strip steps aside with it', async () => {
        const { by, props } = await mountOn();
        const layers = document.body.appendChild(document.createElement('button'));
        layers.dataset.testid = 'map-layers';
        by('map-radar-off')!.focus();
        props.covered = true;
        await later(500);
        expect(document.activeElement).toBe(layers);
        layers.remove();
    });

    it('keeps the map credits open when their language and the Varsom link change', async () => {
        const { ui, ctl, view } = mount();
        ui.warnings = true;
        ctl.state.settings.avalanche = true;
        view.credits = document.createElement('div');
        const page = reactive({ locale: 'nb', messages: nb });
        const credits = mountPage({
            setup() {
                provide(
                    I18N_KEY,
                    createI18n(() => page),
                );
                return () => h(MapCredits as never, { ctl, ui, view, pane: false });
            },
        });
        const link = () => credits.querySelector<HTMLAnchorElement>('[data-testid="map-credits-warnings"] a')!;
        credits.querySelector<HTMLButtonElement>('[data-testid="map-credits-button"]')!.click();
        await later(0);
        expect(link().href).toBe('https://www.varsom.no/');
        Object.assign(page, { locale: 'en', messages: en });
        await later(0);
        expect(link().href).toBe('https://www.varsom.no/en/');
        expect(link().textContent).toBe(en['map.warnings.credit']);
        expect(credits.querySelector('[data-testid="map-credits"]')?.getAttribute('data-state')).toBe('open');
    });

    it('shuts the credits with Escape, the focus back on their button, and when a zone is to be placed', async () => {
        const { ui, ctl, view } = mount();
        view.credits = document.createElement('div');
        const credits = mountVapor(MapCredits, { ctl, ui, view, pane: false }, { locale: 'en', messages: pageTexts });
        const part = <T extends HTMLElement>(name: string) =>
            credits.querySelector<T>(`[data-testid="map-credits${name}"]`)!;
        const state = () => part('').dataset.state;
        part('-button').click();
        await later(0);
        expect(document.activeElement).toBe(part('-ok'));
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        part('-ok').dispatchEvent(escape);
        await later(0);
        expect(state()).toBe('shut');
        expect(document.activeElement).toBe(part('-button'));
        // The screen's own steps wait for the next press.
        expect(escape.defaultPrevented).toBe(true);

        part('-button').click();
        await later(0);
        ctl.state.placing = { radius: 300 };
        await later(0);
        expect(state()).toBe('shut');
        // They can still be read then, and are shut after it.
        part('-button').click();
        await later(0);
        expect(state()).toBe('open');
        part('-ok').click();
        ctl.state.placing = null;
        await later(0);
        expect(state()).toBe('shut');
    });

    it('credits nobody while the radar is not available: nothing of it is drawn', async () => {
        list = async () => Response.json(answer({ state: 'unavailable', pictures: undefined }));
        const { ui, props } = await mountOn();
        props.covered = true;
        await later(200);
        expect(ui.radarCredit).toBe(false);
    });

    it('names MET Norway in the strip while that has its key, and else among the credits: once, and never not at all', async () => {
        const { ui, ctl, view, props } = await mountOn();
        view.credits = document.createElement('div');
        const credits = mountVapor(MapCredits, { ctl, ui, view, pane: false }, { locale: 'en', messages: pageTexts });
        const line = () => credits.querySelector('.map-credits-warned')?.textContent ?? null;
        expect(line()).toBeNull();
        for (const [part, words] of [
            ['compact', 'Radar: MET Norway'],
            ['covered', 'Radar: MET Norway'],
            // Nothing of it is on the map.
            ['away', null],
        ] as const) {
            props[part] = true;
            await later(500);
            expect(line(), part).toBe(words);
            props[part] = false;
            await later(200);
            expect(line(), part).toBeNull();
        }
        props.compact = true;
        await later(200);
        ui.radarOn = false;
        await later(500);
        expect(line()).toBeNull();
    });

    it('is away while a trip is reviewed or a zone placed, asks nothing meanwhile, and comes back without playing again', async () => {
        const { by, props, ui, fake } = await mountOn();
        await later(7_000);
        props.away = true;
        await later(500);
        expect([by('map-radar'), fake.order.includes('radar'), ui.radarOn]).toEqual([null, false, true]);
        const before = asked.length;
        await later(600_000);
        expect(asked).toHaveLength(before);
        props.away = false;
        await later(2_000);
        expect(fake.order).toContain('radar');
        expect(by('map-radar-play')!.dataset.state).toBe('off');
    });
});

describe('what the strip says of the map', () => {
    beforeEach(() => void (reduced = true));

    it('that nothing falls here, only where all of the view is seen', async () => {
        pixel = () => 0;
        const { text, view } = await mountOn();
        expect(text('map-radar-notes')).toBe('No precipitation on the radar here');
        // Out over the pictures' edge.
        view.box = { west: 4, south: 61, east: 7, north: 62 };
        await later(100);
        expect(text('map-radar-notes')).toBe('');
    });

    it.each([
        [1, 'Light'],
        [2, 'Moderate'],
        [3, 'Heavy'],
    ])('that there is precipitation here, and how heavy it gets: %i', async (heaviest, level) => {
        // Light all over, with a line of the heaviest.
        pixel = (x) => (x === 48 ? heaviest : 1);
        const { by, text } = await mountOn();
        expect(text('map-radar-notes')).toBe(`Precipitation on the radar here. ${level} at its peak.`);
        // An hour ago is not now.
        const handle = by('map-radar-at') as HTMLInputElement;
        handle.value = '6';
        handle.dispatchEvent(new Event('input'));
        await later(100);
        expect(text('map-radar-notes')).toBe('');
    });

    it('that the radar does not see the place, and not that it is dry there', async () => {
        pixel = () => 4;
        const { text } = await mountOn();
        expect(text('map-radar-notes')).toBe('The radar does not see this place');
    });

    it('that it does not see all of what the map shows: nothing is drawn there, which must not be read as dry', async () => {
        // The far west of the view is not seen, its middle is.
        pixel = (x) => (x < 44 ? 4 : 0);
        const { text, by } = await mountOn();
        expect(text('map-radar-notes')).toBe('The radar does not see all of this area');
        // It is the same in every picture, so it is not taken back and said again at each new one.
        const said = by('map-radar-notes')!.firstElementChild;
        list = async () => Response.json(answer({ pictures: picturesAt(2) }));
        const before = asked.length;
        await later(300_000);
        expect(asked.length).toBeGreaterThan(before);
        expect(by('map-radar-notes')!.firstElementChild).toBe(said);
    });

    it('that it does not see all of a view so wide that only its middle is looked at', async () => {
        const wide = png(1300, 1300, () => 0);
        picture = async () => new Response(wide);
        const { text } = await mountOn({ zoom: 4, box: { west: -30, south: 50, east: 50, north: 75 } });
        await later(300);
        expect(text('map-radar-notes')).toBe('The radar does not see all of this area');
    });

    it('which radar is out, and never dry of what it would have seen', async () => {
        pixel = () => 0;
        list = async () => Response.json(answer({ out: [{ name: 'Made up', at: [14.5, 65] }] }));
        const { text, view } = await mountOn();
        expect(text('map-radar-notes')).toBe('No precipitation on the radar here');
        view.box = { west: 11, south: 63, east: 12, north: 64 };
        await later(100);
        expect(text('map-radar-notes')).toBe('Radar out of service: Made up');
    });

    it('that the newest picture is old', async () => {
        pixel = () => 0;
        list = async () => Response.json(answer({ state: 'old', pictures: picturesAt(32, 27) }));
        const { text } = await mountOn();
        expect(text('map-radar-notes')).toBe('The newest picture is from 02:45');
    });

    it.each([
        ['our server says so', async () => Response.json(answer({ state: 'unavailable', pictures: undefined }))],
        ['it cannot be asked', async () => Promise.reject(new TypeError('offline'))],
    ])('that the radar is not available when %s, with nothing on the map', async (_, reply) => {
        list = reply;
        const { text, by, fake } = await mountOn();
        expect(text('map-radar-notes')).toBe('The radar is not available now');
        expect(by('map-radar-time')).toBeNull();
        expect(fake.order).not.toContain('radar');
        expect(by('map-radar-off')).not.toBeNull();
    });

    it('that the pictures are on their way when they take long', async () => {
        let reply: (response: Response) => void = () => {};
        list = () => new Promise((done) => (reply = done));
        const { text } = await mountOn();
        expect(text('map-radar-notes')).toBe('');
        await later(800);
        expect(text('map-radar-notes')).toBe('Fetching the radar pictures …');
        reply(Response.json(answer()));
        await later(100);
        expect(text('map-radar-notes')).toBe(WET);
    });

    it('that its own code could not be fetched, and tries again', async () => {
        radarSource.map = () => Promise.reject(new Error('offline'));
        const { text, by, ui } = await mountOn();
        expect(text('map-radar-loading')).toBe('The radar could not be loaded.');
        ui.radarOn = false;
        await later(400);
        expect(by('map-radar-loading')).toBeNull();
        radarSource.map = original.map;
        ui.radarOn = true;
        await later(200);
        expect(by('map-radar')).not.toBeNull();
    });
});

describe('the strip and the picture on the map', () => {
    beforeEach(() => void (reduced = true));
    const put = (handle: HTMLElement, at: number) => {
        (handle as HTMLInputElement).value = String(at);
        handle.dispatchEvent(new Event('input'));
    };

    it('has the time of the one that is there while a newer cannot be fetched', async () => {
        const { by, text } = await mountOn();
        list = async () => Response.json(answer({ pictures: picturesAt(12, 7, 2) }));
        picture = async () => new Response('', { status: 502 });
        await later(5 * 60_000);
        expect([text('map-radar-time'), text('map-radar-notes')]).toEqual(['03:05', WET]);
        expect(by('map-radar')!.textContent).toContain('12 min ago');
        picture = async () => new Response(png(100, 120, pixel));
        await later(61_000);
        expect(text('map-radar-time')).toBe('03:10');
    });

    it('has it while one that was picked is on its way, and goes back to the newest if that never comes', async () => {
        const { by, text } = await mountOn();
        let fail = () => {};
        const broken = new Promise<Response>((_, no) => (fail = () => no(new TypeError('offline'))));
        picture = () => broken;
        put(by('map-radar-at')!, 3);
        await later(100);
        expect([text('map-radar-time'), by('map-radar-at')!.getAttribute('aria-valuetext')]).toEqual([
            '03:05',
            '02:20',
        ]);
        await later(800);
        expect(text('map-radar-notes')).toBe(`Fetching the radar pictures …${WET}`);
        fail();
        await later(100);
        expect([text('map-radar-time'), (by('map-radar-at') as HTMLInputElement).value]).toEqual(['03:05', '12']);
        expect(text('map-radar-notes')).toBe(`Could not fetch the radar pictures${WET}`);
        // What is pressed next is another matter.
        picture = async () => new Response(png(100, 120, pixel));
        await later(61_000);
        put(by('map-radar-at')!, 3);
        await later(100);
        expect([text('map-radar-time'), text('map-radar-notes')]).toEqual(['02:20', '']);
    });

    it('says that nothing falls here of the newest alone', async () => {
        pixel = () => 0;
        const { by, text } = await mountOn();
        expect(text('map-radar-notes')).toBe('No precipitation on the radar here');
        put(by('map-radar-at')!, 6);
        await later(100);
        expect(text('map-radar-notes')).toBe('');
        put(by('map-radar-at')!, 12);
        await later(100);
        expect(text('map-radar-notes')).toBe('No precipitation on the radar here');
        by('map-radar-play')!.click();
        await later(100);
        expect(text('map-radar-notes')).toBe('');
    });

    it('shows nothing from long ago when it is switched on again', async () => {
        pixel = () => 0;
        const { ui, by, text, fake } = await mountOn();
        ui.radarOn = false;
        await later(80 * 60_000);
        list = () => new Promise(() => {});
        ui.radarOn = true;
        await later(100);
        expect([text('map-radar-notes'), by('map-radar-time'), fake.order.includes('radar')]).toEqual([
            '',
            null,
            false,
        ]);
        await later(1_000);
        expect(text('map-radar-notes')).toBe('Fetching the radar pictures …');
    });

    it('waits for none where the pictures do not reach', async () => {
        const { by, text } = await mountOn({ box: { west: 14, south: 77, east: 18, north: 79 } });
        await later(3_000);
        expect(text('map-radar-notes')).toBe('The radar does not see this place');
        expect([by('map-radar-time'), by('map-radar-play')]).toEqual([null, null]);
    });
});

describe('the forecast panel’s switch for it', () => {
    it.each([
        ['precipitation in view', () => (x: number) => (x < 50 ? 1 : 0), true],
        ['precipitation 40 km away', () => (x: number) => (x === 57 ? 1 : 0), true],
        ['precipitation 100 km away', () => (x: number) => (x > 70 ? 1 : 0), false],
        ['a place that is not seen', () => () => 4, true],
        ['nothing', () => () => 0, false],
    ])('is offered with the panel open for %s', async (_, make, offered) => {
        pixel = make();
        const { ui, by, fake } = mount({ box: { west: 9.9, south: 61.4, east: 10.1, north: 61.6 } });
        ui.weatherOpen = true;
        await later(300);
        expect(ui.radarOffer).toBe(offered);
        // Finding out takes one picture, and puts nothing on the map.
        expect(pictures()).toHaveLength(1);
        expect([by('map-radar'), fake.order.includes('radar')]).toEqual([null, false]);
    });

    it('stays while the panel is open, whatever is pressed, and is looked for anew at the next opening', async () => {
        const { ui, view } = await mountOn();
        ui.weatherOpen = true;
        await later(100);
        ui.radarOn = false;
        pixel = () => 0;
        view.box = { west: 13, south: 61, east: 14, north: 62 };
        await later(300);
        expect(ui.radarOffer).toBe(true);
        ui.weatherOpen = false;
        await later(100);
        expect(ui.radarOffer).toBe(true);
        ui.weatherOpen = true;
        await later(100);
        expect(ui.radarOffer).toBe(false);
    });

    it('is not offered for what was seen before the map was moved, with the panel closed', async () => {
        const { ui, view } = mount();
        ui.weatherOpen = true;
        await later(200);
        expect(ui.radarOffer).toBe(true);
        ui.weatherOpen = false;
        await later(100);
        view.box = { west: 13, south: 61, east: 14, north: 62 };
        await later(100);
        ui.weatherOpen = true;
        await later(200);
        expect(ui.radarOffer).toBe(false);
    });

    it('is offered without a look with data saver on', async () => {
        vi.stubGlobal('navigator', Object.create(navigator, { connection: { value: { saveData: true } } }));
        const { ui } = mount();
        ui.weatherOpen = true;
        await later(300);
        expect([ui.radarOffer, asked]).toEqual([true, []]);
    });

    it('stands by the next two hours where it is offered, and says whether the radar is on', async () => {
        const pressed = vi.fn();
        const props = reactive({ rain: null, now: NOW, radar: undefined as object | undefined, onRadar: pressed });
        const host = mountPage(
            { render: () => h(WeatherRain as never, { ...props }) },
            {},
            { locale: 'en', messages: en },
        );
        const button = () => host.querySelector<HTMLElement>('[data-testid="map-weather-radar"]');
        expect(button()).toBeNull();
        props.radar = { on: false, offer: false };
        await later(10);
        expect(button()).toBeNull();
        expect(host.querySelector('.has-radar')).not.toBeNull();
        props.radar = { on: false, offer: true };
        await later(10);
        expect(button()!.getAttribute('aria-checked')).toBe('false');
        expect(button()!.getAttribute('aria-label')!.toLowerCase()).toContain(
            button()!.textContent!.trim().toLowerCase(),
        );
        button()!.click();
        expect(pressed).toHaveBeenCalledTimes(1);
        props.radar = { on: true, offer: true };
        await later(10);
        expect(button()!.getAttribute('aria-checked')).toBe('true');
    });
});

describe('the radar in the layers panel and the credits', () => {
    it('is a switch where the site has it, and MET is named while it is on', async () => {
        const { ui, ctl, view } = mount();
        view.credits = document.createElement('div');
        ui.radar = false;
        ui.layersOpen = true;
        const menu = mountVapor(LayersMenu, { ctl, ui, view }, { locale: 'en', messages: pageTexts });
        const credits = mountVapor(MapCredits, { ctl, ui, view, pane: false }, { locale: 'en', messages: pageTexts });
        const toggle = () => menu.querySelector<HTMLElement>('[data-testid="map-layer-radar"]');
        expect(toggle()).toBeNull();
        ui.radar = true;
        await later(10);
        expect(toggle()!.textContent!.trim()).toBe('Precipitation radar');
        expect(credits.textContent).not.toContain('MET');
        toggle()!.click();
        await later(10);
        expect([ui.radarOn, toggle()!.getAttribute('aria-checked')]).toEqual([true, 'true']);
        expect(localStorage.getItem('turlink-radar')).toBe('open');
        const links = [...credits.querySelectorAll<HTMLAnchorElement>('[data-testid="map-credits-radar"] a')];
        expect(links.map((link) => [link.textContent!.trim(), link.href])).toEqual([
            ['Radar data from MET Norway', 'https://www.met.no/en'],
            ['CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/'],
        ]);
        toggle()!.click();
        expect(localStorage.getItem('turlink-radar')).toBeNull();
    });
});
