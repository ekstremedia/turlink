// The map of a live link while the signal comes and goes: its code and its style, its contour lines and its tiles. MapLibre needs
// WebGL, so the library is a stand-in here and everything of ours around it is real; the real one is in
// tests/browser/public-walk.spec.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { defineComponent, h, shallowRef } from 'vue';
import MapPad from '../../resources/js/components/map/MapPad.vue';
import PublicWalkMap from '../../resources/js/components/PublicWalkMap.vue';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import type { XY } from '../../resources/js/trips/public-walk';
import { fixture, HELD, rangeAnswer } from '../unit/archive-support';
import nb from '../../lang/nb.json';
import { mountPage, nextTick, unmountPages } from './mount';

type Handler = (event?: any) => void;

/** What the library's stand-in remembers: the maps made, the scripts its workers were given, and what those answer. */
const library = vi.hoisted(() => ({
    maps: [] as any[],
    scripts: vi.fn((_url: string) => Promise.resolve()),
    handlers: new Map<string, () => Promise<void>>(),
    webgl: true,
    /** How often a map was refused for want of WebGL. */
    refused: 0,
}));

vi.mock('maplibre-gl', () => ({
    Map: class {
        handlers = new Map<string, Set<Handler>>();
        sources = new Map<string, Record<string, unknown>>();
        layers: Array<{ id: string; layout: Record<string, unknown> }> = [];
        removed = 0;
        refreshTiles = vi.fn();
        panBy = vi.fn();
        easeTo = vi.fn();
        zoomIn = vi.fn();
        bearing = 0;
        getBearing = () => this.bearing;
        fitBounds = vi.fn();
        constructor(readonly options: { container: HTMLElement; style: any }) {
            if (!library.webgl) {
                library.refused++;
                throw new Error('Failed to initialize WebGL');
            }
            library.maps.push(this);
            this.setStyle(options.style);
        }
        /** The style is there when the test says `emit('style.load')`. */
        setStyle(style: any) {
            // As MapLibre has them once their archives' headers have been read.
            this.sources = new Map(
                Object.entries<any>(style.sources).map(([id, spec]) => [
                    id,
                    { id, tiles: spec.url && [`${spec.url}/{z}/{x}/{y}`], ...spec, setUrl: vi.fn() },
                ]),
            );
            this.layers = style.layers.map((layer: any) => ({ ...layer, layout: { ...layer.layout } }));
        }
        on(type: string, handler: Handler) {
            (this.handlers.get(type) ?? this.handlers.set(type, new Set()).get(type)!).add(handler);
        }
        once(type: string, handler: Handler) {
            this.on(type, handler);
        }
        off(type: string, handler: Handler) {
            this.handlers.get(type)?.delete(handler);
        }
        emit(type: string, event?: unknown) {
            for (const handler of this.handlers.get(type) ?? []) handler(event);
        }
        getSource = (id: string) => this.sources.get(id);
        addSource = (id: string, spec: Record<string, unknown>) => void this.sources.set(id, { ...spec, setData() {} });
        getLayer = (id: string) => this.layers.find((layer) => layer.id === id);
        addLayer(layer: any, before?: string) {
            const at = this.layers.findIndex(({ id }) => id === before);
            this.layers.splice(at < 0 ? this.layers.length : at, 0, { ...layer, layout: { ...layer.layout } });
        }
        setLayoutProperty = (id: string, name: string, value: unknown) =>
            void (this.getLayer(id)!.layout[name] = value);
        setFilter() {}
        getSprite = () => [];
        getContainer = () => ({ clientWidth: 800, clientHeight: 600 });
        project = ([lon, lat]: [number, number]) => ({ x: lon, y: lat });
        queryRenderedFeatures = () =>
            this.names.map(([name, lon, lat]) => ({
                geometry: { type: 'Point', coordinates: [lon, lat] },
                properties: { name },
            }));
        /** The names that can be read on it. */
        names: Array<[string, number, number]> = [];
        getZoom = () => 12;
        getMinZoom = () => 0;
        getMaxZoom = () => 20;
        remove() {
            this.removed++;
            this.emit('remove');
        }
    },
    Marker: class {
        setLngLat = () => this;
        getLngLat = () => ({ lng: 0, lat: 0 });
        addTo = () => this;
        remove() {}
    },
    LngLatBounds: class {
        extend() {}
        isEmpty = () => false;
    },
    AttributionControl: class {
        onAdd = () => Object.assign(document.createElement('div'), { className: 'attribution' });
        onRemove() {}
    },
    addProtocol() {},
    setWorkerUrl() {},
    prewarm() {},
    getGlobalDispatcher: () => ({
        registerMessageHandler: async (type: string, handler: () => Promise<void>) =>
            void library.handlers.set(type, handler),
        broadcast: async () => [],
    }),
    importScriptInWorkers: library.scripts,
}));

const outdoor = JSON.parse(readFileSync('public/map/outdoor.json', 'utf8')) as object;
const satellite = JSON.parse(readFileSync('public/map/satellite.json', 'utf8')) as object;
/** What the network does with the next requests of the style, first to last; then it works. */
const answers: Array<() => Response | Promise<Response>> = [];
const gone = () => Promise.reject(new TypeError('Failed to fetch'));

const lines = shallowRef<XY[][]>([]);
/** The next reading of the walk, as the page hands it on every five seconds. */
async function reading() {
    lines.value = [[...lines.value[0]!, [10, 60 + lines.value[0]!.length / 1000]]];
    await nextTick();
}
function mount(props: Record<string, unknown> = {}) {
    return mountPage(
        defineComponent(
            () => () =>
                h(PublicWalkMap as never, { full: false, tilesUrl: '/tiles', route: [], lines: lines.value, ...props }),
        ),
    );
}
const press = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click();
/** The map, once it is made and has its style. */
async function shown(host: HTMLElement) {
    await vi.waitFor(() => expect(library.maps).toHaveLength(1));
    library.maps[0].emit('style.load');
    await nextTick();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    return library.maps[0];
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    forgetStyle();
    // A new page load for the map's own code, which starts the contour worker once.
    vi.resetModules();
    library.maps.length = 0;
    library.webgl = true;
    library.refused = 0;
    library.handlers.clear();
    library.scripts.mockReset();
    library.scripts.mockResolvedValue(undefined);
    answers.length = 0;
    lines.value = [[[10, 60]]];
    vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string) => (answers.shift() ?? (() => Response.json(outdoor)))()),
    );
});
afterEach(() => {
    unmountPages();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('the words about the map', () => {
    const about = (host: HTMLElement) =>
        host.querySelector('[data-testid="walk-map-about"]')!.textContent!.replace(/\s+/g, ' ');
    const at = (lat: number, lon = 10) => ({ lon, lat, t: 1 });
    const route: XY[][] = [
        [
            [10, 60],
            [10, 60.02],
        ],
    ];

    it('say where the walker is by the nearest name and on the planned route, anew only after some way', async () => {
        const position = shallowRef<ReturnType<typeof at> | undefined>(at(60.005));
        const host = mountPage(
            defineComponent(
                () => () =>
                    h(PublicWalkMap as never, {
                        full: false,
                        tilesUrl: '/tiles',
                        route,
                        lines: lines.value,
                        position: position.value,
                    }),
            ),
        );
        const map = await shown(host);
        expect(about(host)).toBe(
            'Siste posisjon er 60,005° nord og 10° øst. Den er på den planlagte ruten, 560 m av 2,2 km.',
        );
        map.names = [
            ['Langt unna', 10, 60.5],
            ['Gjendebu', 10, 60.006],
        ];
        map.emit('idle');
        await nextTick();
        const near = 'Siste posisjon er 110 m fra Gjendebu, det nærmeste navnet på kartet.';
        expect(about(host)).toBe(`${near} Den er på den planlagte ruten, 560 m av 2,2 km.`);

        position.value = at(60.0052);
        await nextTick();
        expect(about(host)).toContain(near);
        // Off the route, which is told at once.
        position.value = at(60.0052, 10.0012);
        await nextTick();
        expect(about(host)).toContain('fra den planlagte ruten.');
        // No region that is read out by itself.
        expect(host.querySelector('[data-testid="walk-map-about"]')!.closest('[role=status], [aria-live]')).toBeNull();

        position.value = undefined;
        await nextTick();
        expect(about(host)).toBe(nb['walk.place.none']);
    });
});

describe('the buttons that move the map with single presses', () => {
    beforeEach(() => {
        localStorage.clear();
        // The reset of the modules would give them another page's words.
        vi.doMock('../../resources/js/components/map/MapPad.vue', () => ({ default: MapPad }));
    });
    afterEach(() => localStorage.clear());
    const pad = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-testid="map-pad"]');
    const push = (host: HTMLElement, key: keyof typeof nb) =>
        pad(host)!.querySelector<HTMLElement>(`[aria-label="${nb[key]}"]`)!.click();

    it('come from the layers, move the map as the visitor would, and are remembered', async () => {
        const host = mount();
        const map = await shown(host);
        // As high as the smallest map that has room for them beside its tools.
        Object.defineProperty(host.querySelector('.walk-canvas')!, 'clientHeight', { value: 202 });
        expect(pad(host)).toBeNull();
        press(host, 'walk-layers');
        await nextTick();
        expect(host.querySelector('[data-testid="walk-pad"]')!.getAttribute('aria-checked')).toBe('false');
        press(host, 'walk-pad');
        await vi.waitFor(() => expect(pad(host)).not.toBeNull());
        // The menu would lie over them.
        expect(host.querySelector('[data-testid="walk-layers"]')!.getAttribute('aria-expanded')).toBe('false');
        expect(JSON.parse(localStorage.getItem('turlink-record')!).pad).toBe(true);

        push(host, 'map.pad.right');
        // With an event of its own, so that the map lets go of the walker as after a drag.
        expect(map.panBy).toHaveBeenCalledWith([200, 0], expect.anything(), { originalEvent: expect.any(Event) });
        push(host, 'map.pad.turn_left');
        expect(map.easeTo.mock.calls[0]).toEqual([
            expect.objectContaining({ bearing: 45 }),
            { originalEvent: expect.any(Event) },
        ]);
        push(host, 'map.tools.zoom_in');
        expect(map.zoomIn).toHaveBeenCalledOnce();
        map.bearing = 45;
        map.emit('rotate');
        await nextTick();
        expect(pad(host)!.querySelector<HTMLElement>('.map-needle')!.style.rotate).toBe('-45deg');

        unmountPages();
        const again = mount();
        await vi.waitFor(() => expect(pad(again)).not.toBeNull());
    });

    it('open full screen where the map is too low for them', async () => {
        const onFull = vi.fn();
        const host = mount({ 'onUpdate:full': onFull });
        await shown(host);
        Object.defineProperty(host.querySelector('.walk-canvas')!, 'clientHeight', { value: 116 });
        press(host, 'walk-layers');
        await nextTick();
        press(host, 'walk-pad');
        expect(onFull).toHaveBeenCalledExactlyOnceWith(true);
    });
});

describe('a first load that was lost', () => {
    const alert = (host: HTMLElement) => host.querySelector('[role="alert"]');
    const requests = () => vi.mocked(fetch).mock.calls.length;
    /** The page after its first try failed. */
    async function failed(props?: Record<string, unknown>) {
        const host = mount(props);
        await vi.waitFor(() => expect(alert(host)).not.toBeNull());
        expect(alert(host)!.textContent).toBe(nb['walk.map_failed']);
        expect(library.maps).toHaveLength(0);
        return host;
    }

    it('is tried again after five seconds, and the map is there', async () => {
        answers.push(gone);
        const host = await failed();
        await vi.advanceTimersByTimeAsync(5_000);
        const map = await shown(host);
        expect(map.options.container).toBe(host.querySelector('.walk-canvas'));
        expect(host.querySelector('[data-testid="walk-layers"]')).not.toBeNull();

        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect([library.maps.length, requests()]).toEqual([1, 2]);
    });

    it('is tried again at once when the network is back', async () => {
        answers.push(gone);
        const host = await failed();
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('online'));
        await shown(host);
        expect([library.maps.length, requests()]).toEqual([1, 2]);
    });

    it('is tried again with the readings that still arrive, and says the same sentence once until then', async () => {
        const busy = () => new Response('', { status: 503 });
        answers.push(busy, busy, busy, busy);
        const host = await failed();
        const said = alert(host);
        await vi.advanceTimersByTimeAsync(65_000);
        expect(requests()).toBe(4);
        expect(alert(host), 'a new element would be read aloud again').toBe(said);

        // The next wait is a minute, but a reading has just come through.
        await reading();
        await vi.advanceTimersByTimeAsync(5_000);
        await shown(host);
    });

    it('has the credits in their box when it comes after all', async () => {
        answers.push(gone);
        const host = await failed({ satelliteEnabled: true });
        await vi.advanceTimersByTimeAsync(5_000);
        await shown(host);
        expect(host.querySelector('[data-testid="walk-credits-box"] .attribution')).not.toBeNull();
    });

    it('makes no map when the visitor has left', async () => {
        answers.push(gone);
        await failed();
        unmountPages();
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect([library.maps.length, requests()]).toEqual([0, 1]);
    });

    it('is not what a browser without WebGL has: that is said, and not tried over and over', async () => {
        library.webgl = false;
        const host = await failed();
        await reading();
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        // The style is kept, so its requests would not tell.
        expect([library.refused, requests()]).toEqual([1, 1]);
        expect(alert(host)).not.toBeNull();
    });
});

describe('the contour lines', () => {
    const contours = (host: HTMLElement) => host.querySelector('[data-testid="walk-contours"]')!;
    async function open() {
        const host = mount();
        const map = await shown(host);
        press(host, 'walk-layers');
        await nextTick();
        return { host, map };
    }

    it('come when their worker’s script does, also when it was lost the first time they were asked for', async () => {
        library.scripts.mockRejectedValueOnce(new Error('no signal'));
        const { host, map } = await open();
        press(host, 'walk-contours');
        await vi.waitFor(() => expect(library.scripts).toHaveBeenCalledTimes(1));
        await nextTick();
        // The switch stands as it was left: the lines are still wanted.
        expect(contours(host).getAttribute('aria-checked')).toBe('true');

        await vi.advanceTimersByTimeAsync(5_000);
        expect(library.scripts).toHaveBeenCalledTimes(2);
        await library.handlers.get('contour-worker')!();
        await vi.waitFor(() => expect(map.getLayer('contour-minor')).toBeDefined());
    });

    it('are not asked for any more once they are switched off, or the map is gone', async () => {
        library.scripts.mockRejectedValue(new Error('no signal'));
        const { host, map } = await open();
        press(host, 'walk-contours');
        await vi.waitFor(() => expect(library.scripts).toHaveBeenCalledTimes(1));
        press(host, 'walk-contours');
        await nextTick();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(library.scripts).toHaveBeenCalledTimes(1);

        press(host, 'walk-contours');
        await vi.waitFor(() => expect(library.scripts).toHaveBeenCalledTimes(2));
        unmountPages();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(library.scripts).toHaveBeenCalledTimes(2);
        expect(map.getLayer('contour-minor')).toBeUndefined();
    });
});

describe('the tiles that were lost', () => {
    const { z, x, y } = HELD;
    /** As MapLibre says that a tile's request failed. */
    const lose = (map: any, sourceId: string, at = HELD) =>
        map.emit('error', { sourceId, tile: { tileID: { canonical: at } }, error: new TypeError('Failed to fetch') });
    /** The tile requests, which the network of the test answers or drops. */
    let tiles: (url: string, init: RequestInit) => Promise<Response>;
    const requests = vi.fn((url: string, init: RequestInit) => tiles(url, init));
    async function open(props?: Record<string, unknown>) {
        requests.mockClear();
        tiles = gone;
        vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
            url.startsWith('/map/')
                ? Promise.resolve(Response.json(url.includes('satellite') ? satellite : outdoor))
                : requests(url, init),
        );
        const host = mount(props);
        return { host, map: await shown(host) };
    }
    const back = () => (tiles = async (_url, init) => rangeAnswer(init, fixture));

    it('are asked for again when the network is back, each by its place, and only then', async () => {
        const { map } = await open();
        lose(map, 'basemap');
        lose(map, 'basemap', { z, x: x + 1, y });
        await vi.advanceTimersByTimeAsync(5_000);
        // The address of a read is made with `crypto.subtle`, which no fake clock waits for.
        await vi.waitFor(() => expect(requests).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(1_000);
        expect(requests, 'one read says that there is no network').toHaveBeenCalledTimes(1);
        expect(map.refreshTiles, 'the coarser picture in its place stays').not.toHaveBeenCalled();

        back();
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(map.refreshTiles).toHaveBeenCalledTimes(1));
        expect(map.refreshTiles).toHaveBeenCalledWith('basemap', expect.arrayContaining([HELD, { z, x: x + 1, y }]));
    });

    it('are asked for again by themselves on a phone that never said it was offline', async () => {
        const { map } = await open();
        lose(map, 'basemap');
        back();
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() => expect(map.refreshTiles).toHaveBeenCalledWith('basemap', [HELD]));
    });

    it('may be the whole base map, whose archive could not be read when the page was opened', async () => {
        const { map } = await open();
        const source = map.getSource('basemap');
        delete source.tiles;
        map.emit('error', { sourceId: 'basemap', error: new TypeError('Failed to fetch') });
        back();
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() => expect(source.setUrl).toHaveBeenCalledWith(source.url));
    });

    it('are not asked for once the visitor has left', async () => {
        const { map } = await open();
        lose(map, 'basemap');
        unmountPages();
        back();
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(requests).not.toHaveBeenCalled();
    });

    it('are the imagery’s only while the visitor allows its host', async () => {
        const { host, map } = await open({ satelliteEnabled: true });
        press(host, 'walk-layers');
        await nextTick();
        expect(host.querySelector('[data-testid="map-satellite-notice"]')!.textContent).toContain('Esri');
        press(host, 'walk-layer-satellite');
        await vi.waitFor(() => expect(map.getSource('imagery')).toBeDefined());
        map.emit('style.load');

        lose(map, 'imagery');
        tiles = async () => new Response('a picture');
        await vi.advanceTimersByTimeAsync(5_000);
        // Without the places: MapLibre cannot draw a raster tile that it was told to refresh by its place and never had.
        await vi.waitFor(() => expect(map.refreshTiles).toHaveBeenCalledWith('imagery'));
        const [[url, init]] = requests.mock.calls as [[string, RequestInit]];
        expect(url).toMatch(new RegExp(`^https://server\\.arcgisonline\\.com/.*/${z}/${y}/${x}$`));
        expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });

        requests.mockClear();
        lose(map, 'imagery');
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(requests).not.toHaveBeenCalled();
    });
});
