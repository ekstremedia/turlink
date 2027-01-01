// The live map of `/kart` is made by kart3d's `createMapViewer`, so that the map has real
// terrain in 3D and not a tilted flat picture. `startLiveMap` is run with a fake viewer and a fake map (no WebGL), and what is
// pinned is what TurLink decides: how the viewer is made (our terrain archive, 2D first, no kart3d camera takeover), that our
// own layers are put on whatever style the viewer reports, that the style's hillshade gives way to kart3d's in 3D, and that
// switching the base layer never calls `setStyle` (which would wipe kart3d's terrain). What kart3d itself does in a real
// browser (the terrain and the pitch) is `tests/browser/live-3d.spec.ts`.
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { terrainOf } from '../../resources/js/map/live-style';
import { HEAT_LAYERS, HEAT_SOURCE } from '../../resources/js/map/heat-layers';
import { heatAnswer } from './browse-fakes';
import { parseHeat } from '../../resources/js/trips/api';
import { heatTrails } from '../../resources/js/trips/heat-trails';
import { EASE, PANE_MS, SCREEN_MS, SMALL_MS } from '../../resources/js/motion';
import { PLACEHOLDER_ID, PLACEHOLDER_LAYER, TERRAIN_MAXZOOM, type StyleJson } from '../../resources/js/map/style';
import { readView, writeView } from '../../resources/js/map/view-link';
import { easing } from '../components/mount';

const outdoor = JSON.parse(readFileSync('public/map/outdoor.json', 'utf8')) as StyleJson;
const satellite = JSON.parse(readFileSync('public/map/satellite.json', 'utf8')) as StyleJson;

type Handler = (event?: any) => void;

/** What the fakes record, shared with the hoisted mocks. */
const world = vi.hoisted(() => ({
    /** Every `new Map(...)` of MapLibre made by TurLink's own code: with kart3d making the map there must be none. */
    plainMaps: 0,
    viewerCalls: [] as Array<{ host: HTMLElement; options: any }>,
    /** The last viewer and map made, `null` before the first. */
    viewer: null as any,
    map: null as any,
    /** The library's credits control: how it was made, its element, and how often it was taken away. */
    credits: null as { options: unknown; element: HTMLElement; removed: number } | null,
    /** The library's markers that stand on the map. */
    standing: new Set<unknown>(),
    /** What the next `createMapViewer` makes: a map, or (no WebGL) none. */
    webgl: true,
}));

/** A MapLibre map with the part of its API the live map uses, remembering its sources, layers and handlers. */
function fakeMap(container: HTMLElement, at: { center?: [number, number]; zoom?: number; bearing?: number } = {}) {
    const handlers = new Map<string, Set<Handler>>();
    const sources = new Map<string, { data?: unknown; setData(data: unknown): void }>();
    let layers: Array<{ id: string; layout?: Record<string, unknown>; [key: string]: unknown }> = [];
    let terrain: unknown = null;
    let pitch = 0;
    // Where the map is made, as MapLibre starts where its options say.
    let bearing = at.bearing ?? 0;
    let zoom = at.zoom ?? 9;
    let center = at.center ? { lng: at.center[0], lat: at.center[1] } : { lng: 8.8, lat: 61.5 };
    const target: Record<string, any> = {
        calls: [] as string[],
        // Events: `emit` is the test's way to say that something happened to the map.
        on: (type: string, handler: Handler) =>
            void (handlers.get(type) ?? handlers.set(type, new Set()).get(type)!).add(handler),
        once(type: string, handler: Handler) {
            const once: Handler = (event) => (handlers.get(type)?.delete(once), handler(event));
            target.on(type, once);
        },
        off: (type: string, handler: Handler) => void handlers.get(type)?.delete(handler),
        emit: (type: string, event?: unknown) =>
            void [...(handlers.get(type) ?? [])].forEach((handler) => handler(event)),
        addControl: () => {},
        getContainer: () => container,
        getCenter: () => center,
        getZoom: () => zoom,
        getBearing: () => bearing,
        getMinZoom: () => 0,
        // kart3d's maximum (the plain map's was 22): the page's zoom buttons stop here.
        getMaxZoom: () => 20,
        getPitch: () => pitch,
        setPitch: (next: number) => void (pitch = next),
        // A tilted map's bounds are the box round the visible ground up to the horizon: taller than the flat view's (MapLibre's own rule).
        getBounds: () =>
            pitch > 0
                ? { getWest: () => 8, getSouth: () => 60.2, getEast: () => 9, getNorth: () => 63 }
                : { getWest: () => 8, getSouth: () => 61, getEast: () => 9, getNorth: () => 62 },
        project: () => ({ x: 0, y: 0 }),
        unproject: () => ({ lng: 8.8, lat: 61.5 }),
        getCanvasContainer: () => container,
        jumpTo: vi.fn((options: { center?: [number, number]; zoom?: number; bearing?: number; pitch?: number }) => {
            if (options.center) center = { lng: options.center[0], lat: options.center[1] };
            if (options.zoom !== undefined) zoom = options.zoom;
            if (options.bearing !== undefined) bearing = options.bearing;
            if (options.pitch !== undefined) pitch = options.pitch;
        }),
        // Sources and layers, as a style holds them.
        getSource: (id: string) => sources.get(id),
        addSource(id: string, source: { data?: unknown; url?: string }) {
            const made = {
                // The library's own object, with the tiles' address once the archive's header is read.
                tiles: source.url && [`${source.url}/{z}/{x}/{y}`],
                ...source,
                id,
                setUrl: vi.fn(),
                data: source.data,
                setData(data: unknown) {
                    made.data = data;
                },
                serialize: () => source,
            };
            sources.set(id, made);
        },
        removeSource: (id: string) => void sources.delete(id),
        getLayer: (id: string) => layers.find((layer) => layer.id === id),
        addLayer(layer: { id: string }, before?: string) {
            const at = before === undefined ? -1 : layers.findIndex((held) => held.id === before);
            if (at < 0) layers.push({ ...layer });
            else layers.splice(at, 0, { ...layer });
        },
        removeLayer: (id: string) => void (layers = layers.filter((layer) => layer.id !== id)),
        getLayersOrder: () => layers.map((layer) => layer.id),
        getStyle: () => ({ layers }),
        setLayoutProperty(id: string, property: string, value: unknown) {
            const layer = layers.find((held) => held.id === id);
            if (layer) layer.layout = { ...layer.layout, [property]: value };
        },
        setFilter(id: string, filter: unknown) {
            const layer = layers.find((held) => held.id === id);
            if (layer) layer.filter = filter;
        },
        getLayoutProperty: (id: string, property: string) => layers.find((held) => held.id === id)?.layout?.[property],
        setGlyphs: () => {},
        setSprite: () => {},
        getSprite: () => [],
        setTerrain: (next: unknown) => void (terrain = next),
        getTerrain: () => terrain,
        setStyle: vi.fn(),
        remove: vi.fn(),
    };
    // Anything else a map has (`easeTo`, `fitBounds`, `zoomIn`, ...) is a call that does nothing.
    return new Proxy(target, {
        get: (held, key) =>
            key in held || typeof key === 'symbol' || key === 'then'
                ? held[key as string]
                : (held[key as string] = vi.fn()),
    });
}

/** A kart3d viewer as the contract describes it: the map, the state, `onStyleLoad`, and the mode with the terrain and tilt it brings. */
function fakeViewer(map: ReturnType<typeof fakeMap> | null) {
    let state = { basemap: PLACEHOLDER_ID, mode: '2d', theme: 'light', terrain: 'off', ready: true } as Record<
        string,
        unknown
    >;
    const stateListeners = new Set<Handler>();
    const styleListeners = new Set<Handler>();
    const viewer = {
        getState: () => ({
            ...state,
            ...(map ? {} : { terrain: 'unavailable', error: { code: 'webgl_missing', message: 'no WebGL' } }),
        }),
        getMap: () => map,
        // The real one calls the listener at once when the map has a style.
        onStyleLoad(listener: Handler) {
            styleListeners.add(listener);
            if (map) listener({ map, reloaded: false });
            return () => void styleListeners.delete(listener);
        },
        on(_event: string, listener: Handler) {
            stateListeners.add(listener);
            return () => void stateListeners.delete(listener);
        },
        report(change: Record<string, unknown>) {
            state = { ...state, ...change };
            stateListeners.forEach((listener) => listener({ ...state }));
        },
        // kart3d's 3D: the terrain on and a tilt of 60 degrees; 2D is flat with no terrain.
        setMode(mode: '2d' | '3d') {
            state = { ...state, mode, terrain: mode === '3d' ? 'ok' : 'off' };
            map?.setTerrain(mode === '3d' ? { source: 'kart3d-terrain-dem', exaggeration: 1 } : null);
            map?.setPitch(mode === '3d' ? 60 : 0);
            stateListeners.forEach((listener) => listener({ ...state }));
        },
        /** A style made again (a restored graphics context): kart3d tells the host so that it puts its layers on again. */
        reload() {
            styleListeners.forEach((listener) => listener({ map, reloaded: true }));
        },
        destroy: vi.fn(),
    };
    return viewer;
}

/** The status that a try at a tile or an archive is answered with, 0 for no answer. */
const network = vi.hoisted(() => ({ asked: vi.fn(async (_url: string) => 0) }));
vi.mock('kart3d', async (original) => ({
    ...(await original<typeof import('kart3d')>()),
    createMapViewer: vi.fn((host: HTMLElement, options: unknown) => {
        world.viewerCalls.push({ host, options });
        world.map = world.webgl ? fakeMap(host, options as Parameters<typeof fakeMap>[1]) : null;
        // kart3d's own layer of the one basemap, which the style's layers are put under and the host then hides.
        world.map?.addLayer({ id: `kart3d-basemap-${PLACEHOLDER_ID}`, type: 'raster' });
        world.viewer = fakeViewer(world.map);
        return world.viewer;
    }),
}));
vi.mock('maplibre-gl', () => ({
    // TurLink's own `new Map` is the old way: it counts, and still answers, so that a failure says what was not done.
    Map: class {
        constructor(options: { container: HTMLElement }) {
            world.plainMaps++;
            world.map = fakeMap(options.container);
            return world.map;
        }
    },
    AttributionControl: class {
        element = document.createElement('details');
        constructor(options: unknown) {
            world.credits = { options, element: this.element, removed: 0 };
        }
        onAdd() {
            return this.element;
        }
        onRemove() {
            world.credits!.removed++;
        }
    },
    // The page puts the scale on its own line (`MapCredits.vue`), so the map only makes it.
    ScaleControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
    },
    LngLatBounds: class {
        extend() {
            return this;
        }
    },
    Marker: class {
        setLngLat() {
            return this;
        }
        addTo() {
            world.standing.add(this);
            return this;
        }
        remove() {
            world.standing.delete(this);
            return this;
        }
    },
}));
const followContourWorkers = vi.hoisted(() => vi.fn());
const terrainFetcher = vi.hoisted(() => vi.fn(() => vi.fn()));
/** The contour worker: there at once, unless a test holds it back and says itself when it came. */
const contours = vi.hoisted(() => ({
    held: false,
    asks: [] as Array<{ add: () => void; stopped: boolean }>,
}));
vi.mock('../../resources/js/map/protocols', () => ({
    followContourWorkers,
    terrainFetcher,
    registerProtocols: vi.fn(),
    tryArchive: network.asked,
    tryImage: network.asked,
    statusOf: (error: { status?: number }) => error.status ?? 0,
    tileAt: (address: string, at: Record<string, number>) => address.replace(/{(.)}/g, (_, axis) => String(at[axis])),
    startContours: vi.fn(async () => true),
    whenContours: (_tiles: string, add: () => void) => {
        const ask = { add, stopped: false };
        contours.asks.push(ask);
        if (!contours.held) void Promise.resolve().then(() => !ask.stopped && add());
        return () => void (ask.stopped = true);
    },
}));

const ORIGIN = location.origin;

/** Starts the live map on a fresh host with the page's callbacks as spies. */
async function start(
    layer: 'outdoor' | 'satellite' = 'outdoor',
    details = { contours: true, huts: true, peaks: true },
    camera?: { zoom: number; lat: number; lon: number; bearing: number; pitch: number; mode: '2d' | '3d' },
    { drawn = true, satelliteAllowed = (): boolean => true } = {},
) {
    const { startLiveMap } = await import('../../resources/js/map/live-map');
    const host = document.createElement('div');
    document.body.append(host);
    const callbacks = {
        onUserMove: vi.fn(),
        onProblem: vi.fn(),
        onMode: vi.fn(),
        onView: vi.fn(),
        onCredits: vi.fn(),
        onSettled: vi.fn(),
        onRest: vi.fn(),
        onMarker: vi.fn(),
        onHeat: vi.fn(),
        followedPressable: vi.fn(() => false),
        onFollowed: vi.fn(),
    };
    const live = await startLiveMap({
        host,
        tilesUrl: '/tiles',
        layer,
        satelliteAllowed,
        details,
        camera,
        locale: 'nb',
        markerIcon: '',
        ...callbacks,
    });
    // Every test below is about the viewer's map: say so once, instead of a TypeError on a viewer that was never made.
    expect(world.viewerCalls, 'startLiveMap must make its map with kart3d’s createMapViewer').toHaveLength(1);
    if (drawn) world.map.emit('idle');
    return { host, callbacks, live };
}

const layerIds = () => (world.map.getStyle().layers as Array<{ id: string }>).map((layer) => layer.id);
const visibility = (id: string) => world.map.getLayoutProperty(id, 'visibility');

beforeEach(() => {
    contours.held = false;
    contours.asks.length = 0;
    world.plainMaps = 0;
    vi.stubGlobal('crypto', webcrypto);
    world.viewerCalls.length = 0;
    world.viewer = null;
    world.map = null;
    world.webgl = true;
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
            const style = url === '/map/satellite.json' ? satellite : url === '/map/outdoor.json' ? outdoor : null;
            return style ? { ok: true, status: 200, json: async () => style } : { ok: false, status: 404 };
        }),
    );
});
afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

describe('a press that is something else’s', () => {
    /** A press on the map at its corner, where the fake's projection puts every place, on `target`. */
    const press = (target: Element) => ({
        point: { x: 0, y: 0 },
        originalEvent: { target },
        preventDefault: vi.fn(),
    });

    it('is not given to what is drawn under a footprints button or a track', async () => {
        const { callbacks, live } = await start();
        const button = document.createElement('button');
        button.className = 'map-marker';
        const inside = button.appendChild(document.createElement('span'));
        const canvas = document.createElement('canvas');

        // Away from every track, the press is the map's.
        const open = press(canvas);
        world.map.emit('click', open);
        expect(open.preventDefault).not.toHaveBeenCalled();

        // The button's own listener opens its trip: the map does nothing but keep others from the press.
        const marker = press(inside);
        world.map.emit('click', marker);
        expect([marker.preventDefault.mock.calls.length, callbacks.onMarker.mock.calls]).toEqual([1, []]);

        live.setTracks(
            [
                [
                    [8.8, 61.5],
                    [8.9, 61.6],
                ],
            ],
            ['walk'],
        );
        // Heat wins where both layers are on. It asks once, irrespective of how many walks share a line.
        const lines = [
            [8.8, 61.5],
            [8.80045, 61.5],
        ];
        live.setHeatTrails(heatTrails(parseHeat(heatAnswer(2, lines))!));
        const both = press(canvas);
        world.map.emit('click', both);
        expect(both.preventDefault).toHaveBeenCalledOnce();
        expect(callbacks.onHeat).toHaveBeenCalledWith(['walk-0', 'walk-1']);
        live.pickTrails(true);
        world.map.emit('click', press(canvas));
        expect(callbacks.onHeat).toHaveBeenCalledOnce();
        expect(live.walksAt({ x: 0, y: 0 }, 9).map((one) => one.id)).toEqual(['walk-0', 'walk-1']);
        live.pickTrails(false);
        expect(callbacks.onMarker).not.toHaveBeenCalled();
        live.setHeatTrails(heatTrails(parseHeat(heatAnswer(1, lines))!));
        world.map.emit('click', press(canvas));
        expect(callbacks.onMarker).toHaveBeenCalledWith('walk-0');
        callbacks.onMarker.mockClear();
        live.setHeatTrails(null);
        live.matchTracks([]);
        expect(live.walksAt({ x: 0, y: 0 }, 9)).toEqual([]);
        live.matchTracks(['walk']);
        expect(live.walksAt({ x: 0, y: 0 }, 9)).toMatchObject([{ id: 'walk', walk: true }]);
        const track = press(canvas);
        world.map.emit('click', track);
        expect([track.preventDefault.mock.calls.length, callbacks.onMarker.mock.calls]).toEqual([1, [['walk']]]);
    });
});

describe('the live map is kart3d’s map viewer', () => {
    it('is made by createMapViewer in the host, and TurLink makes no MapLibre map of its own', async () => {
        const { host } = await start();

        expect(world.viewerCalls).toHaveLength(1);
        expect(world.viewerCalls[0]!.host).toBe(host);
        expect(world.plainMaps, 'a plain `new Map` has no terrain to tilt').toBe(0);
    });

    it('reads our terrain archive: PMTiles under TILES_URL, 512 px, terrarium, to the archive’s highest zoom', async () => {
        await start();

        const { terrain } = world.viewerCalls[0]!.options.sources;
        expect(terrainFetcher).toHaveBeenCalledWith(terrain.tiles);
        expect(terrain).toMatchObject({
            tiles: terrainOf(outdoor, '/tiles', ORIGIN).tiles,
            tileSize: 512,
            maxzoom: TERRAIN_MAXZOOM,
            encoding: 'terrarium',
        });
        expect(terrain.tiles).toMatch(/^pmtiles:\/\/.+\/tiles\/terrain-[\d-]+\.pmtiles\/\{z\}\/\{x\}\/\{y\}$/);
        // The credit of the terrain is the style's, without its label (kart3d writes «Terreng:» itself).
        expect(terrain.attribution).toContain('Mapterhorn');
        expect(terrain.attribution).not.toMatch(/^\s*Terrain:/);
    });

    it('has one hidden placeholder basemap that fetches nothing, so the style’s own layers sit under kart3d’s', async () => {
        await start();

        const { options } = world.viewerCalls[0]!;
        expect(options.basemap).toBe(PLACEHOLDER_ID);
        expect(Object.keys(options.sources.basemaps)).toEqual([PLACEHOLDER_ID]);
        // A data: address cannot leave the page.
        expect(options.sources.basemaps[PLACEHOLDER_ID].tiles).toMatch(/^data:image\/png;base64,/);
        expect(visibility(PLACEHOLDER_LAYER)).toBe('none');
    });

    it('starts flat, so the first load asks for no terrain, and leaves the camera to kart3d', async () => {
        await start();

        const { options } = world.viewerCalls[0]!;
        expect(options.mode).toBe('2d');
        expect(options.hostCamera, 'with hostCamera kart3d would not tilt the map in 3D').toBeFalsy();
        // The first view is the style’s own (Jotunheimen at zoom 9), as before.
        expect(options.center).toEqual((outdoor as unknown as { center: [number, number] }).center);
        expect(options.zoom).toBe((outdoor as unknown as { zoom: number }).zoom);
        expect(world.map.getTerrain()).toBeNull();
        expect(world.map.getPitch()).toBe(0);
    });

    it('gives the page the viewer’s own map, which has terrain and a tilt once 3D is on and none in 2D', async () => {
        const { live } = await start();

        expect(live.map).toBe(world.viewer.getMap());
        world.viewer.setMode('3d');
        expect(live.map.getTerrain()).not.toBeNull();
        expect(live.map.getPitch()).toBeGreaterThan(0);
        world.viewer.setMode('2d');
        expect(live.map.getTerrain()).toBeNull();
        expect(live.map.getPitch()).toBe(0);
    });

    it('tells the page there is no map, and throws, when the browser gives no WebGL', async () => {
        world.webgl = false;
        const { startLiveMap } = await import('../../resources/js/map/live-map');
        const onProblem = vi.fn();

        await expect(
            startLiveMap({
                host: document.createElement('div'),
                tilesUrl: '/tiles',
                layer: 'outdoor',
                satelliteAllowed: () => false,
                details: { contours: true, huts: true, peaks: true },
                locale: 'nb',
                onUserMove: vi.fn(),
                onProblem,
            }),
        ).rejects.toThrow();
        expect(world.viewerCalls, 'no viewer, no map').toHaveLength(1);
        expect(world.viewer.destroy, 'the viewer that made no map is taken away').toHaveBeenCalled();
        expect(onProblem).toHaveBeenCalledWith('no-webgl');
    });
});

describe('the manual switch between flat and 3D', () => {
    const animation = () => ({ cancel: vi.fn(), onfinish: null as (() => void) | null });
    const animate = vi.fn(animation);
    const drawImage = vi.fn();
    let motion: ReturnType<typeof easing>;
    beforeEach(() => {
        vi.useFakeTimers();
        motion = easing();
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
            drawImage,
        } as unknown as CanvasRenderingContext2D);
        Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: animate });
    });
    afterEach(() => {
        motion.stop();
        delete (Element.prototype as { animate?: unknown }).animate;
        vi.restoreAllMocks();
        vi.useRealTimers();
        animate.mockClear();
        drawImage.mockClear();
    });

    async function screen() {
        const { host, live } = await start();
        const canvas = host.appendChild(document.createElement('canvas'));
        world.map.getCanvas.mockReturnValue(canvas);
        return { live, canvas, cover: () => canvas.nextElementSibling };
    }

    it('covers only the canvas until the new map draws, then fades the one frame away', async () => {
        const { live, canvas, cover } = await screen();
        live.setMode('3d');
        expect(drawImage).toHaveBeenCalledWith(canvas, 0, 0, canvas.width, canvas.height);
        expect(cover()).toBeInstanceOf(HTMLCanvasElement);
        expect(cover()?.getAttribute('aria-hidden')).toBe('true');
        expect(animate).not.toHaveBeenCalled();
        world.map.emit('render');
        world.map.emit('render');
        expect(animate).toHaveBeenCalledExactlyOnceWith(
            { opacity: [1, 0] },
            expect.objectContaining({ duration: SMALL_MS, easing: EASE }),
        );
        animate.mock.results[0]!.value.onfinish();
        expect(cover()).toBeNull();
        expect(live.map.getPitch()).toBe(60);
    });

    it('never keeps two frames or leaves one behind on withdrawal, failure, a stalled render or disposal', async () => {
        const { live, cover } = await screen();
        live.setMode('3d');
        const first = cover()!;
        live.setMode('2d');
        expect(first.isConnected).toBe(false);
        expect(cover()).toBeTruthy();
        live.cutFades();
        expect(cover()).toBeNull();
        live.setMode('3d');
        world.viewer.report({ terrain: 'unavailable', mode: '2d' });
        expect(cover()).toBeNull();
        live.setMode('3d');
        vi.advanceTimersByTime(SCREEN_MS + SMALL_MS);
        expect(cover()).toBeNull();
        live.setMode('2d');
        live.remove();
        world.map.emit('render');
        expect(cover()).toBeNull();
        expect(animate).not.toHaveBeenCalled();
    });

    it('leaves a shared view, a private live trail and reduced motion alone', async () => {
        const { live, cover } = await screen();
        live.setCamera({ zoom: 12, lat: 62.1, lon: 9.2, bearing: 0, pitch: 12, mode: '3d' });
        expect(live.map.getPitch()).toBe(12);
        world.map.addSource('live-friend', {});
        live.setMode('2d');
        world.map.removeSource('live-friend');
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        live.setMode('3d');
        expect(live.map.getPitch()).toBe(60);
        expect(cover()).toBeNull();
        expect(drawImage).not.toHaveBeenCalled();
    });

    it('still switches after a refused copy, and clears the next frame when someone moves the map', async () => {
        const { live, cover } = await screen();
        drawImage.mockImplementationOnce(() => {
            throw new Error('context lost');
        });
        live.setMode('3d');
        expect(live.map.getPitch()).toBe(60);
        expect(cover()).toBeNull();
        live.setMode('2d');
        world.map.emit('render');
        expect(cover()).toBeTruthy();
        world.map.emit('movestart', { originalEvent: new Event('pointerdown') });
        expect(cover()).toBeNull();
        expect(animate.mock.results[0]!.value.cancel).toHaveBeenCalled();
    });

    it('delays the loading pill only, even if an error arrives during that delay', async () => {
        const { host } = await start();
        const status = host.appendChild(document.createElement('div'));
        status.className = 'kart3d-status';
        world.viewer.report({ mode: '3d', terrain: 'loading' });
        expect(animate).toHaveBeenCalledExactlyOnceWith(
            { opacity: [0, 1] },
            expect.objectContaining({ delay: PANE_MS, fill: 'backwards' }),
        );
        world.viewer.report({ terrain: 'unavailable', mode: '2d' });
        expect(animate.mock.results[0]!.value.cancel).toHaveBeenCalled();
        expect(animate).toHaveBeenCalledTimes(1);
    });
});

describe('the credits', () => {
    it('are the library’s text, handed to the page once with the scale bar, and never put on the map as controls', async () => {
        const { live, callbacks } = await start();

        // `compact: false`: its own button shuts at every drag and rings blue at a click.
        expect(world.credits!.options).toEqual({ compact: false });
        expect(callbacks.onCredits.mock.calls).toEqual([[world.credits!.element, expect.any(HTMLElement)]]);
        expect(callbacks.onCredits.mock.calls[0]![1].dataset.testid).toBe('map-scale');
        world.viewer.reload();
        expect(callbacks.onCredits, 'a style made again keeps the one text').toHaveBeenCalledTimes(1);

        live.remove();
        expect(world.credits!.removed, 'it stops listening to the map').toBe(1);
    });
});

describe('what is drawn on the viewer’s map', () => {
    it('is the outdoor style’s layers under kart3d’s placeholder, and all of ours on top, once the viewer has a style', async () => {
        await start();

        const ids = layerIds();
        for (const layer of outdoor.layers.filter((layer) => layer.type !== 'background'))
            expect(ids).toContain(layer.id);
        for (const id of [
            ...HEAT_LAYERS,
            'my-tracks',
            'record-line',
            'record-start',
            'position-ring',
            'hidden-zones-fill',
        ]) {
            expect(ids, id).toContain(id);
            expect(ids.indexOf(id), `${id} is above the style`).toBeGreaterThan(ids.indexOf('hillshade'));
        }
        for (const source of [
            'heat-cells',
            'my-tracks',
            'record-line',
            'record-start',
            'position-ring',
            'hidden-zones',
        ]) {
            expect(world.map.getSource(source), source).toBeDefined();
        }
    });

    it('distinguishes shared and personal walks on one heat trail without putting the sharer on the map', async () => {
        const { live } = await start();
        const answer = heatAnswer(2, [
            [8.8, 61.5],
            [8.801, 61.5],
        ]);
        Object.assign(answer.trails[0]!.walks[1]!, { owner_name: 'Birch', owner_username: 'birch' });
        live.setHeatTrails(heatTrails(parseHeat(answer)!));
        const hits = live.walksAt({ x: 0, y: 0 }, 9);
        expect(hits.map((hit) => [hit.id, !!hit.shared])).toEqual([
            ['walk-0', false],
            ['walk-1', true],
        ]);
        expect(JSON.stringify(hits)).not.toMatch(/birch/i);
        expect(world.map.getSource(HEAT_SOURCE).data.features[0].properties).toEqual({ n: 2 });
    });

    it('filters heat by the active Mine search, even for a walk sharing another walk’s line', async () => {
        const { live } = await start();
        const walks = heatTrails(
            parseHeat(
                heatAnswer(2, [
                    [8.8, 61.5],
                    [8.801, 61.5],
                ]),
            )!,
        );
        const hits = () => live.walksAt({ x: 0, y: 0 }, 9).map((hit) => hit.id);
        live.setHeatTrails(walks);
        live.matchTracks(['walk-1']);
        expect(hits()).toEqual(['walk-1']);
        live.setHeatTrails(walks);
        expect(hits()).toEqual(['walk-1']);
        live.matchTracks([]);
        live.cutFades();
        expect(hits()).toEqual([]);
        expect(world.map.getSource(HEAT_SOURCE).data.features).toHaveLength(0);
        live.matchTracks(undefined);
        expect(hits()).toEqual(['walk-0', 'walk-1']);
        expect(world.map.getSource(HEAT_SOURCE).data.features).toHaveLength(1);
    });

    it('keeps other tracks and heat behind a review until it closes', async () => {
        const { live } = await start();
        const lines: [number, number][][] = [
            [
                [8.8, 61.5],
                [8.81, 61.51],
            ],
        ];
        live.setTracks(lines, ['test-walk']);
        const opacity = (layer: string, value: number) =>
            expect(world.map.setPaintProperty).toHaveBeenCalledWith(layer, 'line-layer-opacity', value);
        live.setReview(lines, null);
        opacity('my-tracks', 0.32);
        live.selectTrack(undefined, false);
        live.setHeatTrails(heatTrails(parseHeat(heatAnswer(2, lines[0]!))!));
        opacity('heat-cells', 0.32);
        world.map.setPaintProperty.mockClear();
        live.setReview(null, null);
        opacity('heat-cells', 1);
        live.setHeatTrails(null);
        opacity('my-tracks', 1);
    });

    it('keeps one heat source below My tracks, refreshes it in place and cuts a fade on sign-out', async () => {
        const { live } = await start();
        const ids = layerIds();
        expect(world.map.getLayer('my-tracks').paint['line-dasharray']).toBeUndefined();
        expect(world.map.getLayer('my-tracks').paint['line-width']).toBe(3.5);
        for (const id of HEAT_LAYERS) expect(ids.indexOf(id)).toBeLessThan(ids.indexOf('my-tracks-casing'));
        expect(ids.indexOf('my-tracks-front-1')).toBeLessThan(ids.indexOf('water-name'));
        const source = world.map.getSource(HEAT_SOURCE);
        const visit = (n: number) => heatTrails(parseHeat(heatAnswer(n, [[8.8, 61.5]]))!);
        live.setHeatTrails(visit(1));
        expect(source.data.features[0].properties.n).toBe(1);
        live.setHeatTrails(visit(4));
        expect(source.data.features[0].properties.n).toBe(4);
        world.viewer.reload();
        expect(world.map.getSource(HEAT_SOURCE)).toBe(source);
        expect(source.data.features[0].properties.n).toBe(4);
        live.setHeatTrails(null);
        expect(source.data.features).toHaveLength(1);
        live.cutFades();
        expect(source.data.features).toHaveLength(0);
    });

    it('has its contour lines loaded again when MapLibre’s workers are made anew', async () => {
        await start();

        expect(followContourWorkers).toHaveBeenCalledWith(world.map);
    });

    it('is put on again, without doubling, when the viewer reports a style made again', async () => {
        await start();
        const before = layerIds();
        // A restored graphics context brings the sources and the style's layers back but not what the host added by hand.
        world.viewer.reload();

        expect(layerIds()).toEqual(before);
    });

    it('has the route that is followed now after the graphics context was away, not the one of the style it brings back', async () => {
        const { live } = await start();
        const line = (lon: number) => [[[lon, 60], [lon, 60.1]]] as Array<Array<[number, number]>>; // prettier-ignore
        const drawn = () =>
            (world.map.getSource('follow-route').data as { geometry: { coordinates: unknown } }).geometry;
        live.setFollowRoute(line(10));
        const { getSource } = world.map;
        for (const now of [line(11), null]) {
            // Without a style the map has no source to give.
            world.map.getSource = () => undefined;
            live.setFollowRoute(now);
            world.map.getSource = getSource;
            world.viewer.reload();
            expect(drawn().coordinates).toEqual(now ?? []);
        }
    });

    it('has what was walked of it, pale over it and under the walk, also after the graphics context was away', async () => {
        const { live } = await start();
        const walked = [[[10, 60], [10, 60.05]]] as Array<Array<[number, number]>>; // prettier-ignore
        live.setFollowWalked(walked, null);
        const drawn = () =>
            (world.map.getSource('follow-walked').data as { geometry: { coordinates: unknown } }).geometry.coordinates;
        expect(drawn()).toEqual(walked);
        const [route, pale, walk] = ['follow-route', 'follow-walked', 'record-line'].map((id) =>
            layerIds().indexOf(id),
        );
        expect(route! < pale! && pale! < walk!).toBe(true);
        world.viewer.reload();
        expect(drawn()).toEqual(walked);
    });

    it('draws the followed route thin from afar and wide where one walks, with its casing and what was walked of it', async () => {
        await start();
        const width = (id: string) =>
            (world.map.getLayer(id) as unknown as { paint: { 'line-width': unknown } }).paint['line-width'];
        const byZoom = (far: number, near: number) => ['interpolate', ['linear'], ['zoom'], 9, far, 13, near];
        expect(['follow-route', 'follow-route-casing', 'follow-walked'].map(width)).toEqual([
            byZoom(3.5, 10.5),
            byZoom(5.5, 14),
            byZoom(3.5, 10.5),
        ]);
    });

    it('fades what is followed, reviewed or counted out before it takes it, and at once when it may not be seen', async () => {
        vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
        const { live } = await start();
        const lines = [[[10, 60], [10, 60.1]]] as Array<Array<[number, number]>>; // prettier-ignore
        const drawn = (id: string) =>
            (world.map.getSource(id).data as { geometry: { coordinates: unknown[] } }).geometry.coordinates.length;
        live.setFollowRoute(lines);
        live.setFollowWalked(lines, null);
        live.setReview(lines, null);
        live.setFollowRoute(null);
        live.setFollowWalked([], null);
        live.setReview(null, null);
        const all = () => ['follow-route', 'follow-walked', 'review-line'].map(drawn);
        expect(all()).toEqual([1, 1, 1]);
        live.cutFades();
        expect(all()).toEqual([0, 0, 0]);

        live.setFollowRoute(lines);
        live.setFollowRoute(null);
        expect(drawn('follow-route')).toBe(1);
        await vi.waitFor(() => expect(drawn('follow-route')).toBe(0));
    });

    it('takes the footprints, the dot and the trip in front away at once too when they may not be seen', async () => {
        vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
        const animated: Array<{ fill?: string }> = [];
        const motion = easing();
        const proto = Element.prototype as { animate?: unknown };
        proto.animate = (_: unknown, how: { fill?: string }) => {
            animated.push(how);
            return { finished: new Promise(() => {}) };
        };
        try {
            const { live } = await start();
            world.standing.clear();
            const lines = [[[10, 60], [10, 60.1]]] as Array<Array<[number, number]>>; // prettier-ignore
            live.setTracks(lines, ['w1']);
            live.setMarkers([{ uuid: 'w1', name: 'Tur', lon: 10, lat: 60 }]);
            expect(world.standing.size).toBe(0);
            live.selectTrack('w1', true);
            live.setReview(lines, [10, 60]);
            live.pointTrack({ uuid: 'w1', lines: null });
            const front = () =>
                ['my-tracks-front-0', 'my-tracks-front-1'].filter(
                    (id) =>
                        (world.map.getSource(id).data as { geometry: { coordinates: unknown[] } }).geometry.coordinates
                            .length,
                );
            expect([world.standing.size, front().length]).toEqual([2, 1]);

            live.pointTrack(null);
            live.selectTrack(undefined, false);
            live.setTracks([]);
            live.setMarkers([]);
            live.setReview(null, null);
            // All of it is on its way out, and still there.
            expect([world.standing.size, front().length]).toEqual([2, 1]);
            live.cutFades();
            expect([world.standing.size, front().length]).toEqual([0, 0]);
            // The library dims the dot behind a mountain, which an animation that stays in force would hide.
            expect(animated.map(({ fill }) => fill)).toEqual([undefined, undefined]);
        } finally {
            motion.stop();
            delete proto.animate;
        }
    });

    it('takes a press on it for a goal only when the page asks for one, and says when the goal is there already', async () => {
        const { callbacks, live } = await start();
        const canvas = document.createElement('canvas');
        live.setFollowRoute([[[10, 60], [10, 60.1]]]); // prettier-ignore
        world.map.queryRenderedFeatures = (_: unknown, { layers }: { layers: string[] }) =>
            layers.includes('follow-route') ? [{}] : [];
        const press = () => {
            const event = {
                point: { x: 0, y: 0 },
                lngLat: { lng: 10, lat: 60.02 },
                originalEvent: { target: canvas },
                defaultPrevented: false,
                preventDefault: () => (event.defaultPrevented = true),
            };
            world.map.emit('click', event);
            return event.defaultPrevented;
        };
        expect([press(), callbacks.onFollowed.mock.calls]).toEqual([false, []]);
        callbacks.followedPressable.mockReturnValue(true);
        expect([press(), callbacks.onFollowed.mock.calls]).toEqual([true, [[{ lat: 60.02, lon: 10 }, false]]]);
        live.setFollowWalked([], [10, 60.02]);
        press();
        expect(callbacks.onFollowed).toHaveBeenLastCalledWith({ lat: 60.02, lon: 10 }, true);
        world.map.queryRenderedFeatures = () => [];
        expect(press()).toBe(false);
    });

    it('has the walk and the trips of now after the graphics context was away, also when the same line is given again', async () => {
        const { live } = await start();
        const line = (lon: number) => [[[lon, 60], [lon, 60.1]]] as Array<Array<[number, number]>>; // prettier-ignore
        const drawn = (source: string) =>
            (world.map.getSource(source).data as { geometry: { coordinates: unknown } }).geometry.coordinates;
        live.setLine(line(10));
        live.setTracks(line(20));
        const [walk, trips] = [line(11), line(21)];
        const { getSource } = world.map;
        // A position comes while the map has no style, and so no source to give.
        world.map.getSource = () => undefined;
        live.setLine(walk);
        world.map.getSource = getSource;
        world.viewer.reload();
        // Pause: the recorder tells of the line there is.
        live.setLine(walk);

        expect(drawn('record-line')).toEqual(walk);
        expect(drawn('record-start')).toEqual([[11, 60]]);

        world.map.getSource = () => undefined;
        live.setTracks(trips);
        world.map.getSource = getSource;
        world.viewer.reload();
        expect(JSON.stringify(world.map.getSource('my-tracks').data)).toContain(JSON.stringify(trips[0]));
    });

    // The terrain tiles are three times the bytes of the map's own, and both were asked for at once.
    it('is the base map first: the hillshade and the contours come once it has been drawn', async () => {
        await start('outdoor', undefined, undefined, { drawn: false });
        await Promise.resolve();
        expect(visibility('hillshade')).toBe('none');
        expect(layerIds()).not.toContain('contour-minor');

        world.map.emit('idle');
        expect(visibility('hillshade')).toBe('visible');
        await vi.waitFor(() => expect(layerIds()).toContain('contour-minor'));
    });

    it('asks for the contours again with "Try again", and for none once the map is gone', async () => {
        contours.held = true;
        const { live } = await start();
        expect(contours.asks).toHaveLength(1);

        live.reload();
        expect(contours.asks.map(({ stopped }) => stopped)).toEqual([true, false]);
        contours.asks.at(-1)!.add();
        expect(layerIds()).toContain('contour-minor');

        live.remove();
        expect(contours.asks.at(-1)!.stopped).toBe(true);
    });

    it('is the style’s hillshade in 2D and kart3d’s own in 3D: the one never shows twice', async () => {
        await start();

        expect(visibility('hillshade')).not.toBe('none');
        world.viewer.setMode('3d');
        expect(visibility('hillshade')).toBe('none');
        world.viewer.setMode('2d');
        expect(visibility('hillshade')).toBe('visible');
    });
});

describe('the details of the base layer (R35)', () => {
    const LAYERS = {
        contours: ['contour-minor', 'contour-major', 'contour-label'],
        peaks: ['peak'],
    };
    const ALL = { contours: true, huts: true, peaks: true };
    const NONE = { contours: false, huts: false, peaks: false };
    /** Which details the map shows now; a detail that is half shown is neither on nor off and fails every comparison. */
    const shown = () => {
        const whole = (ids: string[]) => {
            const states = new Set(ids.map((id) => visibility(id) !== 'none'));
            return states.size === 1 ? [...states][0] : 'half';
        };
        const filter = (id: string) => JSON.stringify(world.map.getLayer(id).filter);
        return {
            contours: whole(LAYERS.contours),
            huts: !filter('poi').includes('"!"'),
            peaks: whole(LAYERS.peaks),
        };
    };
    const contoursUp = () => vi.waitFor(() => expect(layerIds()).toContain('contour-label'));

    it('are what the page starts the map with, from the first draw on, and nothing else is hidden', async () => {
        await start('outdoor', NONE);
        await contoursUp();

        expect(shown()).toEqual(NONE);
        for (const id of ['track', 'road-name', 'poi', 'waterway-name', 'place-small'])
            expect(visibility(id), id).not.toBe('none');
    });

    for (const detail of ['contours', 'huts', 'peaks'] as const) {
        it(`switch ${detail} on and off alone`, async () => {
            const { live } = await start('outdoor', NONE);
            await contoursUp();

            live.setDetails({ ...NONE, [detail]: true });
            expect(shown()).toEqual({ ...NONE, [detail]: true });
            live.setDetails({ ...ALL, [detail]: false });
            expect(shown()).toEqual({ ...ALL, [detail]: false });
        });
    }

    it('give a layer they share its own filter back, and take only the huts from the places', async () => {
        const { live } = await start('outdoor', NONE);
        const own = (id: string) => (outdoor.layers.find((layer) => layer.id === id) as { filter?: unknown }).filter;
        expect(world.map.getLayer('poi').filter).toEqual([
            'all',
            own('poi'),
            ['!', ['in', ['get', 'subclass'], ['literal', ['alpine_hut', 'wilderness_hut']]]],
        ]);

        live.setDetails(ALL);
        expect(world.map.getLayer('poi').filter).toEqual(own('poi'));
        expect(world.map.getLayer('road-name').filter).toEqual(own('road-name'));
    });

    it('keeps base map fills under public routes and heat trails after a switch', async () => {
        const { live } = await start();
        world.map.addLayer({ id: 'found-walkers-casing', type: 'line' }, 'heat-visits');
        await live.setLayer('satellite');
        expect(layerIds().indexOf('imagery')).toBeLessThan(layerIds().indexOf('found-walkers-casing'));
        await live.setLayer('outdoor');
        const ids = layerIds();
        expect(ids.indexOf('landcover')).toBeLessThan(ids.indexOf('found-walkers-casing'));
        expect(ids.indexOf('found-walkers-casing')).toBeLessThan(ids.indexOf('heat-visits'));
        expect(ids.indexOf('heat-visits')).toBeLessThan(ids.indexOf('water-name'));
    });

    it('draws a light rim round the heat over the photographs, and only there', async () => {
        const { live } = await start();
        expect(visibility('heat-edge')).toBe('none');
        await live.setLayer('satellite');
        expect(visibility('heat-edge')).toBe('visible');
        await live.setLayer('outdoor');
        expect(visibility('heat-edge')).toBe('none');
    });

    it('has the rim round the heat from the start on a map that opens with the photographs', async () => {
        await start('satellite');
        expect(visibility('heat-edge')).toBe('visible');
    });

    it('are as chosen on the other base layer, after "Try again" and on a style made again, the contours too', async () => {
        const { live } = await start('outdoor', NONE);
        await live.setLayer('satellite');
        await contoursUp();
        expect(shown(), 'on Satellite').toEqual(NONE);

        const some = { contours: false, huts: true, peaks: false };
        live.setDetails(some);
        live.reload();
        await contoursUp();
        expect(shown(), 'after Try again').toEqual(some);
        await live.setLayer('outdoor');
        await contoursUp();
        expect(shown(), 'back on Outdoor').toEqual(some);
        world.viewer.reload();
        await contoursUp();
        expect(shown(), 'on a style made again').toEqual(some);
    });

    it('take a press made while the other style is still on its way', async () => {
        const { live } = await start('outdoor', NONE);
        const switching = live.setLayer('satellite');
        live.setDetails(ALL);
        await switching;
        await contoursUp();

        expect(layerIds()).toContain('imagery');
        expect(shown()).toEqual(ALL);
    });
});

describe('the view the page judges against the hidden zones (R19 to R21)', () => {
    it('is the whole footprint of a tilted view, taller than the flat one and never smaller, and the middle is the map’s centre', async () => {
        const { live, callbacks } = await start();
        world.map.emit('moveend');
        const flat = callbacks.onSettled.mock.calls.at(-1)![0];
        expect(flat).toMatchObject({ west: 8, south: 61, east: 9, north: 62 });

        world.viewer.setMode('3d');
        world.map.emit('moveend');
        const tilted = callbacks.onSettled.mock.calls.at(-1)![0];
        expect(tilted.south).toBeLessThanOrEqual(flat.south);
        expect(tilted.north).toBeGreaterThanOrEqual(flat.north);
        expect([tilted.west, tilted.east]).toEqual([flat.west, flat.east]);
        // The place a zone is put at is the middle of the screen, which kart3d keeps on the ground (`centerClampedToGround`).
        expect(live.centreOfMap()).toEqual({ lat: 61.5, lon: 8.8 });
    });

    it('puts a zone at the middle of the screen while a tilted camera is on its way', async () => {
        const { live } = await start();
        const map = world.map as unknown as Record<string, ReturnType<typeof vi.fn>>;
        Object.defineProperties(world.map.getContainer(), {
            clientWidth: { value: 400, configurable: true },
            clientHeight: { value: 600, configurable: true },
        });
        // On the way into 3D the camera's target is not on the ground yet, so the screen's middle is not the centre.
        map.unproject = vi.fn(() => ({ lng: 8.9, lat: 61.6 }));
        map.isMoving!.mockReturnValue(true);
        /** The middle of the circle being placed, as it is drawn: the mean of its closed ring. */
        const drawn = () => {
            const source = world.map.getSource('hidden-zones') as unknown as {
                data: { geometry: { coordinates: number[][][][] } };
            };
            const ring = source.data.geometry.coordinates.at(-1)![0]!.slice(1);
            return ring.reduce((sum, [, lat]) => sum + lat!, 0) / ring.length;
        };
        live.setPlacing(100);
        expect(live.centreOfMap(), 'a flat map’s centre is the screen’s middle').toEqual({ lat: 61.5, lon: 8.8 });

        world.viewer.setMode('3d');
        world.map.emit('move');
        expect(live.centreOfMap()).toEqual({ lat: 61.6, lon: 8.9 });
        expect(map.unproject).toHaveBeenLastCalledWith([200, 300]);
        expect(drawn()).toBeCloseTo(61.6, 3);

        // At rest it is the centre again, and the circle is drawn there once more.
        map.isMoving!.mockReturnValue(false);
        world.map.emit('moveend');
        expect(live.centreOfMap()).toEqual({ lat: 61.5, lon: 8.8 });
        expect(drawn()).toBeCloseTo(61.5, 3);
    });

    it('brings the place that is pressed to the circle while a zone is placed, and answers nothing else there', async () => {
        const { live, callbacks } = await start();
        const press = (detail = 1) => ({
            point: { x: 0, y: 0 },
            lngLat: { lng: 8.81, lat: 61.51 },
            originalEvent: { target: document.createElement('canvas'), detail },
            preventDefault: vi.fn(),
        });
        const centred = () =>
            (world.map.easeTo as ReturnType<typeof vi.fn>).mock.calls.filter(([to]) => to.center?.[0] === 8.81).length;
        world.map.emit('click', press());
        expect(centred(), 'the map stands still for a press when no zone is placed').toBe(0);

        live.setPlacing(300);
        const event = press();
        world.map.emit('click', event);
        expect(centred()).toBe(1);
        // What lies under the press (a route, a warning) is told that it is taken.
        expect(event.preventDefault).toHaveBeenCalled();
        expect(callbacks.onUserMove).toHaveBeenCalled();
        world.map.emit('click', press(2));
        expect(centred(), 'the second of two is a zoom').toBe(1);
    });

    it('keeps the circle in the middle of what the bar leaves of a low map, and gives the map back after', async () => {
        const { live } = await start();
        const map = world.map as unknown as Record<string, ReturnType<typeof vi.fn>>;
        const feet = () => map.easeTo!.mock.calls.flatMap(([to]) => (to.padding ? [to.padding.bottom] : []));
        live.setPlacing(300);
        expect(feet()).toEqual([]);
        live.setPlacing(300, 150);
        live.setPlacing(500, 150);
        expect(feet(), 'once for each change').toEqual([150]);
        live.setPlacing(null, 0);
        expect(feet()).toEqual([150, 0]);
    });

    it('tells what it shows each time it has come to rest, with the name nearest to the middle', async () => {
        const { host, callbacks } = await start();
        Object.defineProperty(host, 'clientWidth', { value: 400 });
        const named = (name: string, x: number) => ({
            geometry: { type: 'Point', coordinates: [x, 0] },
            properties: { name },
        });
        world.map.queryRenderedFeatures = () => [named('Far', 90), named('Near', -20), { ...named('', 1) }];
        world.map.project = (at: number[] | { lng: number }) => ({ x: Array.isArray(at) ? at[0]! : 0, y: 0 });
        callbacks.onRest.mockClear();
        world.map.emit('idle');
        expect(callbacks.onRest, 'it has not moved').not.toHaveBeenCalled();
        world.map.emit('moveend');
        world.map.emit('idle');
        world.map.emit('idle');
        expect(callbacks.onRest).toHaveBeenCalledTimes(1);
        expect(callbacks.onRest.mock.calls[0]![0]).toMatchObject({ lat: 61.5, lon: 8.8, near: 'Near' });
        // 400 px at zoom 9 and 61.5 degrees north.
        expect(callbacks.onRest.mock.calls[0]![0].width).toBeCloseTo(29_200, -3);
    });

    it('is asked for again when 3D is turned on or off: the tilt moves the map, which ends in a moveend', async () => {
        const { callbacks } = await start();
        const asked = callbacks.onSettled.mock.calls.length;
        world.viewer.setMode('3d');
        world.map.emit('moveend');
        expect(callbacks.onSettled.mock.calls.length).toBe(asked + 1);
    });
});

describe('the tile watch and kart3d’s own status line', () => {
    const lost = (sourceId: string, x = 0) =>
        world.map.emit('error', {
            sourceId,
            tile: { tileID: { canonical: { z: 13, x: 4294 + x, y: 2310 } } },
            error: new Error('lost'),
        });
    // The watch over the lost tiles would ask for them again.
    afterEach(() => world.map.emit('remove'));

    it('does not take kart3d’s terrain tiles for the map’s: a terrain that does not come is kart3d’s status line, not "the map could not be loaded"', async () => {
        const { callbacks } = await start();
        world.viewer.setMode('3d');
        for (let i = 0; i < 4; i++) lost('kart3d-terrain-dem');
        world.map.emit('idle');

        expect(callbacks.onView.mock.calls.every(([view]) => !view.tilesFailed)).toBe(true);
    });

    it('does not take for the map’s the tiles that something else laid over it asked for', async () => {
        const { callbacks } = await start();
        for (let i = 0; i < 4; i++) lost('found-routes');
        world.map.emit('idle');

        expect(callbacks.onView.mock.calls.every(([view]) => !view.tilesFailed)).toBe(true);
    });

    it('still says the map could not be loaded when the style’s own tiles all fail', async () => {
        const { callbacks } = await start();
        for (let i = 0; i < 4; i++) lost('basemap', i);
        world.map.emit('idle');

        expect(callbacks.onView).toHaveBeenLastCalledWith(expect.objectContaining({ tilesFailed: true }));
    });

    it('says so no more on a view that lacks nothing, though it asked for no tile: the map was moved back', async () => {
        const { callbacks } = await start();
        for (let i = 0; i < 4; i++) lost('basemap', i);
        world.map.emit('idle');
        for (let i = 0; i < 4; i++)
            world.map.emit('dataabort', {
                sourceId: 'basemap',
                tile: { tileID: { canonical: { z: 13, x: 4294 + i, y: 2310 } } },
            });
        world.map.emit('idle');

        expect(callbacks.onView).toHaveBeenLastCalledWith(expect.objectContaining({ tilesFailed: false }));
    });
});

describe('the tiles that a weak signal lost', () => {
    const AT = { z: 13, x: 4294, y: 2310 };
    const tile = { tileID: { canonical: AT } };
    const lose = (sourceId: string) => world.map.emit('error', { sourceId, tile, error: new Error('lost') });
    const came = (sourceId: string) => world.map.emit('data', { dataType: 'source', sourceId, tile });
    const failed = (callbacks: Awaited<ReturnType<typeof start>>['callbacks']) =>
        callbacks.onView.mock.calls.at(-1)?.[0].tilesFailed;
    beforeEach(() => {
        network.asked.mockReset();
        network.asked.mockResolvedValue(0);
    });
    afterEach(() => {
        world.map.emit('remove');
        vi.useRealTimers();
    });
    /** The map with one hole among tiles that came, on a phone that says all the time that it is connected. */
    async function holed(layer: 'outdoor' | 'satellite' = 'outdoor', satelliteAllowed = () => true) {
        const made = await start(layer, undefined, undefined, { satelliteAllowed });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        for (let i = 0; i < 4; i++) came('basemap');
        lose(layer === 'satellite' ? 'imagery' : 'basemap');
        world.map.emit('idle');
        expect(failed(made.callbacks)).toBeFalsy();
        return made;
    }

    it('come by themselves once the signal is back, though the others came', async () => {
        const { callbacks } = await holed();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(failed(callbacks), 'it is said while parts are missing').toBe(true);
        expect(world.map.refreshTiles).not.toHaveBeenCalled();

        network.asked.mockResolvedValue(200);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(world.map.refreshTiles.mock.calls).toEqual([['basemap', [AT]]]);
        came('basemap');
        world.map.emit('idle');
        expect(failed(callbacks)).toBe(false);
    });

    it('are all that "Try again" asks for while the rest of the map is there', async () => {
        const { live, callbacks } = await holed();
        await vi.advanceTimersByTimeAsync(5_000);
        const before = world.map.getSource('basemap');

        live.reload();
        expect(failed(callbacks)).toBe(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(failed(callbacks), 'it did not help').toBe(true);
        expect(world.map.getSource('basemap'), 'what is there stays').toBe(before);

        network.asked.mockResolvedValue(200);
        live.reload();
        await vi.advanceTimersByTimeAsync(0);
        expect(world.map.refreshTiles.mock.calls).toEqual([['basemap', [AT]]]);
        expect(failed(callbacks)).toBe(false);
    });

    it('are not missing any more when their layer has been taken off', async () => {
        const { live, callbacks } = await holed('satellite');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(failed(callbacks)).toBe(true);
        await live.setLayer('outdoor');
        expect(failed(callbacks)).toBe(false);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(network.asked).toHaveBeenCalledTimes(1);
    });

    it('are said to be missing when it is the whole base map', async () => {
        const { callbacks } = await start();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        const source = world.map.getSource('basemap');
        source.tiles = undefined;
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        world.map.emit('error', { sourceId: 'basemap', error: new Error('no header') });
        logged.mockRestore();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(failed(callbacks)).toBe(true);
        network.asked.mockResolvedValue(200);
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(0);
        expect(source.setUrl).toHaveBeenCalledWith(source.url);
        expect(failed(callbacks), 'it is asked for, and not here yet').toBe(true);
        world.map.emit('data', { dataType: 'source', sourceId: 'basemap', sourceDataType: 'metadata' });
        expect(failed(callbacks)).toBe(false);
    });

    it('are asked of Esri’s host only while the person allows it', async () => {
        let allowed = true;
        await holed('satellite', () => allowed);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(network.asked.mock.calls).toEqual([[expect.stringMatching(/^https:\/\/server\.arcgisonline\.com\//)]]);
        allowed = false;
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(network.asked).toHaveBeenCalledTimes(1);
    });
});

describe('switching the base layer keeps kart3d’s terrain', () => {
    it('never replaces the style (setStyle wipes the terrain, the sky and kart3d’s layers), in 3D or in 2D', async () => {
        const { live } = await start();
        world.viewer.setMode('3d');

        await live.setLayer('satellite');
        await live.setLayer('outdoor');

        expect(world.map.setStyle).not.toHaveBeenCalled();
        expect(world.map.getTerrain(), 'the terrain is still on').not.toBeNull();
        expect(world.map.getPitch()).toBeGreaterThan(0);
    });

    it('shows Esri’s imagery with our trails over it on Satellite, and the outdoor layers again on Outdoor', async () => {
        const { live } = await start();

        await live.setLayer('satellite');
        expect(layerIds()).toContain('imagery');
        expect(layerIds()).not.toContain('landcover');
        expect(layerIds().indexOf('imagery'), 'the imagery is under our own layers').toBeLessThan(
            layerIds().indexOf('record-line'),
        );
        expect(world.map.getSource('record-line'), 'our own sources stay').toBeDefined();

        await live.setLayer('outdoor');
        expect(layerIds()).toContain('landcover');
        expect(layerIds()).not.toContain('imagery');
    });

    it('asks for the satellite style only when it is chosen, and Esri’s host is named nowhere else', async () => {
        const { live } = await start();
        const asked = () =>
            vi.mocked(fetch).mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)));
        expect(asked()).not.toContain('/map/satellite.json');

        await live.setLayer('satellite');

        expect(asked()).toContain('/map/satellite.json');
        const options = JSON.stringify(world.viewerCalls[0]!.options);
        expect(options).not.toContain('arcgisonline');
        expect(world.map.getSource('imagery').serialize()).toEqual(satellite.sources.imagery);
        for (const layer of ['outdoor', 'satellite']) {
            expect(fetch).toHaveBeenCalledWith('/map/' + layer + '.json', {
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                redirect: 'error',
                signal: expect.any(AbortSignal),
            });
        }
    });

    it('refuses changed map resources before starting the viewer', async () => {
        const style = { ...outdoor, sprite: 'https://other.test/sprite' };
        vi.mocked(fetch).mockResolvedValueOnce(Response.json(style));
        await expect(start()).rejects.toThrow();
        expect(world.viewerCalls).toHaveLength(0);

        const imagery = { ...satellite.sources.imagery, tiles: ['https://other.test/{z}/{x}/{y}'] };
        vi.mocked(fetch)
            .mockResolvedValueOnce(Response.json(outdoor))
            .mockResolvedValueOnce(Response.json({ ...satellite, sources: { ...satellite.sources, imagery } }));
        await expect(start('satellite')).rejects.toThrow();
        expect(world.viewerCalls).toHaveLength(0);
    });

    it('keeps the provider out even for a direct Satellite request without permission', async () => {
        const { live } = await start('satellite', undefined, undefined, { satelliteAllowed: () => false });
        await live.setLayer('satellite');
        expect(vi.mocked(fetch).mock.calls.flat()).not.toContain('/map/satellite.json');
        expect(layerIds()).not.toContain('imagery');
    });

    it('checks permission again if the owner withdraws it while the style is loading', async () => {
        let allowed = true;
        const answered = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementation(async (input) => {
            if (input === '/map/satellite.json') allowed = false;
            return answered(input);
        });
        await start('satellite', undefined, undefined, { satelliteAllowed: () => allowed });
        expect(layerIds()).not.toContain('imagery');
    });

    it('asks for both styles at once when the map opens on Satellite', async () => {
        const answered = vi.mocked(fetch).getMockImplementation()!;
        const asked: string[] = [];
        let answer!: () => void;
        const both = new Promise<void>((resolve) => (answer = resolve));
        vi.mocked(fetch).mockImplementation(async (input) => {
            asked.push(input as string);
            if (asked.length === 2) answer();
            await both;
            return answered(input);
        });

        await start('satellite');

        expect(asked.sort()).toEqual(['/map/outdoor.json', '/map/satellite.json']);
        expect(layerIds()).toContain('imagery');
    });

    it('gives the map a line once, however often it is told of the same one', async () => {
        const { live } = await start();
        const walk: Array<Array<[number, number]>> = [
            [
                [8.8, 61.5],
                [8.81, 61.51],
            ],
        ];
        const given = vi.spyOn(world.map.getSource('record-line'), 'setData');

        live.setLine(walk);
        live.setLine(walk);
        expect(given).toHaveBeenCalledTimes(1);

        live.setLine([[...walk[0]!, [8.82, 61.52]]]);
        expect(given).toHaveBeenCalledTimes(2);
    });

    it('keeps everything of ours through a switch, the walk’s line and the contours included, and the style’s hillshade hidden in 3D', async () => {
        const { live } = await start();
        live.setLine([
            [
                [8.8, 61.5],
                [8.81, 61.51],
            ],
        ]);
        await vi.waitFor(() => expect(layerIds()).toContain('contour-minor'));
        world.viewer.setMode('3d');

        await live.setLayer('satellite');
        await vi.waitFor(() => expect(layerIds()).toContain('contour-minor'));
        for (const id of ['heat-cells', 'my-tracks', 'record-line', 'position-ring', 'hidden-zones-fill'])
            expect(layerIds(), id).toContain(id);
        expect(world.map.getSource('record-line').data).toMatchObject({
            geometry: {
                coordinates: [
                    [
                        [8.8, 61.5],
                        [8.81, 61.51],
                    ],
                ],
            },
        });
        expect(layerIds().indexOf('contour-minor'), 'the contours are under our own layers').toBeLessThan(
            layerIds().indexOf('record-line'),
        );
        expect(world.map.getSource('imagery'), 'Esri’s imagery is a source while Satellite shows').toBeDefined();

        await live.setLayer('outdoor');
        await vi.waitFor(() => expect(layerIds()).toContain('contour-minor'));
        expect(world.map.getSource('imagery'), 'and is gone with it').toBeUndefined();
        expect(visibility('hillshade'), 'kart3d draws the shade in 3D').toBe('none');
        expect(world.map.getTerrain()).not.toBeNull();
    });

    it('ends on the layer asked for last when the presses come faster than the style arrives', async () => {
        const { live } = await start();

        const first = live.setLayer('satellite');
        const second = live.setLayer('outdoor');
        await Promise.all([first, second]);

        expect(layerIds()).toContain('landcover');
        expect(layerIds()).not.toContain('imagery');
    });

    it('asks for every tile again on reload without replacing the style, and keeps the terrain and the tilt', async () => {
        const { live } = await start();
        world.viewer.setMode('3d');
        const before = world.map.getSource('basemap');

        live.reload();

        expect(world.map.setStyle).not.toHaveBeenCalled();
        expect(world.map.getSource('basemap'), 'a new source asks for its tiles again').not.toBe(before);
        expect(layerIds()).toContain('landcover');
        expect(layerIds()).toContain('record-line');
        expect(world.map.getTerrain()).not.toBeNull();
        expect(world.map.getPitch()).toBeGreaterThan(0);
    });
});

describe('a base layer whose style was lost', () => {
    let allowed = true;
    let shown: Awaited<ReturnType<typeof start>>['live'];
    beforeEach(() => {
        allowed = true;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    });
    afterEach(() => {
        shown.remove();
        vi.useRealTimers();
    });
    const requests = () => vi.mocked(fetch).mock.calls.length;
    /** Satellite is pressed on the outdoor map while the network drops the next `times` requests. */
    async function pressed(times = 1) {
        const made = await start('outdoor', undefined, undefined, { satelliteAllowed: () => allowed });
        shown = made.live;
        for (let i = 0; i < times; i++)
            vi.mocked(fetch).mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
        await made.live.setLayer('satellite');
        expect(layerIds(), 'the map stays as it was').toContain('landcover');
        return { ...made, said: () => made.callbacks.onView.mock.calls.at(-1)![0].tilesFailed };
    }

    it('says that it did not come, and comes when the network is back', async () => {
        const { said } = await pressed();
        expect(said()).toBe(true);
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(layerIds()).toContain('imagery'));
        expect(layerIds()).not.toContain('landcover');
        expect(said()).toBe(false);
    });

    it('says so also while the tiles of the layer that is there arrive', async () => {
        const { said } = await pressed();
        world.map.emit('data', { dataType: 'source', sourceId: 'basemap', tile: {} });
        world.map.emit('idle');
        expect(said()).toBe(true);
    });

    it('comes by itself after a while, and once', async () => {
        await pressed(2);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(layerIds()).not.toContain('imagery');
        await vi.advanceTimersByTimeAsync(15_000);
        await vi.waitFor(() => expect(layerIds()).toContain('imagery'));
        const before = requests();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(requests()).toBe(before);
    });

    it('comes with "Try again", which takes nothing off the map while it asks', async () => {
        const { live, said } = await pressed(2);
        const before = world.map.getSource('basemap');
        live.reload();
        expect(said()).toBe(false);
        expect(world.map.getSource('basemap')).toBe(before);
        await vi.waitFor(() => expect(said(), 'it did not help').toBe(true));
        live.reload();
        await vi.waitFor(() => expect(layerIds()).toContain('imagery'));
        expect(said()).toBe(false);
    });

    it('comes when it is chosen again', async () => {
        const { live } = await pressed();
        await live.setLayer('satellite');
        expect(layerIds()).toContain('imagery');
    });

    it('is not wanted any more when the layer that is there is chosen again', async () => {
        const { live, said } = await pressed();
        await live.setLayer('outdoor');
        expect(said()).toBe(false);
        const before = requests();
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(requests()).toBe(before);
        expect(layerIds()).toContain('landcover');
    });

    it('is not asked for once the permission has been withdrawn', async () => {
        const { said } = await pressed();
        const before = requests();
        allowed = false;
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect([requests(), said(), layerIds().includes('imagery')]).toEqual([before, false, false]);
    });

    it('is not asked for once the map is gone', async () => {
        const { live } = await pressed();
        const before = requests();
        live.remove();
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(requests()).toBe(before);
    });
});

describe('a new size', () => {
    it('is taken with the ground where it was: the map pans by what its middle moved, at once', async () => {
        const { live } = await start();
        const map = world.viewer.getMap() as unknown as Record<string, ReturnType<typeof vi.fn>>;
        map.isMoving!.mockReturnValue(false);
        live.resize([0, 6]);
        expect(map.resize).toHaveBeenCalledOnce();
        expect(map.panBy).toHaveBeenCalledExactlyOnceWith([0, 6], { duration: 0 });

        // On its way somewhere (a fit, a follow) the map knows best where it is going.
        map.isMoving!.mockReturnValue(true);
        live.resize([0, 6]);
        expect(map.resize).toHaveBeenCalledTimes(2);
        expect(map.panBy).toHaveBeenCalledOnce();
    });
});

// Where the map was last LOOKED at, which the weather asks about (`at` of `onSettled`, R46): a person's move, a locate, follow
// and a fit take it somewhere; a shift the page's layout makes does not, or opening the finder would ask about another cell.
describe('the place the map is looked at', () => {
    const START = { lat: 61.5, lon: 8.8, zoom: 9 };

    /** The live map with a middle that moves: each camera call of the map's fires its events, with what it was given. */
    async function looking() {
        const { live, callbacks } = await start();
        const map = world.viewer.getMap() as Record<string, any>;
        let centre = { lng: START.lon, lat: START.lat };
        let zoom = START.zoom;
        map.getCenter = () => centre;
        map.getZoom = () => zoom;
        map.isMoving = () => false;
        // What is in view: half as much on each side of the middle for every zoom in.
        map.getBounds = () => {
            const half = 180 / 2 ** zoom;
            const { lng, lat } = centre;
            return {
                getWest: () => lng - half,
                getSouth: () => lat - half,
                getEast: () => lng + half,
                getNorth: () => lat + half,
                contains: ([x, y]: [number, number]) => Math.abs(x - lng) <= half && Math.abs(y - lat) <= half,
            };
        };
        const moved = (to: { lng?: number; lat?: number; zoom?: number }, data: object = {}) => {
            centre = { lng: to.lng ?? centre.lng, lat: to.lat ?? centre.lat };
            zoom = to.zoom ?? zoom;
            for (const type of ['movestart', 'move', 'moveend']) map.emit(type, data);
        };
        const camera = ({ center, zoom: next }: { center?: [number, number]; zoom?: number }, data?: object) =>
            moved({ ...(center && { lng: center[0], lat: center[1] }), zoom: next }, data);
        map.easeTo = camera;
        map.jumpTo = camera;
        map.panBy = ([x, y]: [number, number]) => moved({ lng: centre.lng + x / 1000, lat: centre.lat - y / 1000 });
        map.zoomIn = (_: object, data?: object) => moved({ zoom: zoom + 1 }, data);
        map.zoomOut = (_: object, data?: object) => moved({ zoom: zoom - 1 }, data);
        map.fitBounds = (_: unknown, __: object, data?: object) => moved({ lng: 9.4, lat: 61.9, zoom: 11 }, data);
        return {
            live,
            moved,
            at: () => callbacks.onSettled.mock.calls.at(-1)![0].at,
            middle: () => centre,
            /** A person drags, pinches, turns the wheel or presses a key. */
            person: (to: { lng?: number; lat?: number; zoom?: number }) => moved(to, { originalEvent: {} }),
        };
    }

    it('is not moved by a new size of the map, the library’s own or ours, or by any move the map makes by itself', async () => {
        const map = await looking();
        map.live.resize([200, -100]);
        expect(map.at()).toEqual(START);
        map.moved({ lng: 8.9, lat: 61.6 });
        expect(map.at()).toEqual(START);
    });

    it('is where a person takes the map', async () => {
        const map = await looking();
        map.person({ lng: 8.9, lat: 61.6, zoom: 12 });
        expect(map.at()).toEqual({ lat: 61.6, lon: 8.9, zoom: 12 });
    });

    it('stays for a zoom about the middle, also one the layout had shifted', async () => {
        const map = await looking();
        map.person({ lng: 8.9, lat: 61.6, zoom: 12 });
        map.live.resize([10, 0]);
        map.live.zoomIn();
        expect(map.at()).toEqual({ lat: 61.6, lon: 8.9, zoom: 13 });
        map.live.zoomOut();
        map.person({ zoom: 10 });
        expect(map.at()).toEqual({ lat: 61.6, lon: 8.9, zoom: 10 });
    });

    it('takes the middle once a zoom of a person’s has put the place outside the view', async () => {
        const map = await looking();
        map.person({ lng: 8.9, lat: 61.6, zoom: 9 });
        // The shift puts the middle a tenth of a degree from the place: in view at zoom 10, outside it at 11.
        map.live.resize([100, 0]);
        map.live.zoomIn();
        expect(map.at()).toEqual({ lat: 61.6, lon: 8.9, zoom: 10 });
        map.live.zoomIn();
        expect(map.at()).toEqual({ lat: 61.6, lon: 9, zoom: 11 });
        // From there on that is the place, also zoomed out again.
        map.person({ zoom: 9 });
        expect(map.at()).toEqual({ lat: 61.6, lon: 9, zoom: 9 });
    });

    it('is where the first fix, follow, a locate and a fit take the map, also back from a shift', async () => {
        const map = await looking();
        const fix = { t: 0, lat: 62.1, lon: 9.1 };
        map.live.setPosition(fix);
        expect(map.at()).toEqual({ lat: 62.1, lon: 9.1, zoom: 14 });

        map.person({ lng: 8, lat: 60 });
        map.live.centre();
        expect(map.at()).toMatchObject({ lat: 62.1, lon: 9.1 });

        map.live.setFollow(true);
        map.live.setPosition({ ...fix, lat: 62.2 });
        expect(map.at()).toMatchObject({ lat: 62.2, lon: 9.1 });
        map.live.resize([200, 0]);
        map.live.setPosition({ ...fix, lat: 62.2 });
        expect(map.at()).toMatchObject({ lat: 62.2, lon: 9.1 });

        map.live.fit([
            [
                [9.3, 61.8],
                [9.5, 62],
            ],
        ]);
        expect(map.at()).toEqual({ lat: 61.9, lon: 9.4, zoom: 11 });
    });

    it('is not moved by the fit that a turned device gets again, which a map that was moved since does not get', async () => {
        const map = await looking();
        const width = innerWidth;
        const host = world.viewer.getMap().getContainer() as HTMLElement;
        const screen = document.createElement('div');
        screen.className = 'map-screen';
        screen.innerHTML = '<div class="map-review"></div>';
        screen.append(host);
        vi.useFakeTimers();
        const turn = (to: number) => {
            Object.assign(window, { innerWidth: to });
            window.dispatchEvent(new Event('resize'));
            vi.advanceTimersByTime(1000);
        };
        try {
            map.live.fit([[[9.3, 61.8]]]);
            const place = map.at();
            // Between the panes of the turned device the lines have another middle.
            const inner = world.viewer.getMap() as Record<string, any>;
            inner.fitBounds = (_: unknown, __: object, data?: object) => map.moved({ lng: 9.7, lat: 61.8 }, data);
            turn(width + 300);
            expect(map.middle()).toEqual({ lng: 9.7, lat: 61.8 });
            expect(map.at()).toEqual(place);

            map.person({ lng: 9, lat: 61 });
            turn(width);
            expect(map.middle()).toEqual({ lng: 9, lat: 61 });
        } finally {
            vi.useRealTimers();
            Object.assign(window, { innerWidth: width });
        }
    });

    it.each(['2d', '3d'] as const)('is the link’s camera on a map that starts at a view link (%s)', async (mode) => {
        const { callbacks } = await start(
            'outdoor',
            { contours: true, huts: true, peaks: true },
            { zoom: 13.5, lat: 60.4, lon: 5.3, bearing: 0, pitch: 0, mode },
        );
        (world.viewer.getMap() as unknown as { emit(type: string): void }).emit('load');
        expect(callbacks.onSettled.mock.calls.at(-1)![0].at).toEqual({ lat: 60.4, lon: 5.3, zoom: 13.5 });
    });

    it('is where a view link followed on the open map takes it, also back from a shift', async () => {
        const map = await looking();
        const link = { zoom: 12, lat: 62.1, lon: 9.2, bearing: 0, pitch: 0, mode: '2d' as const };
        map.live.setCamera(link);
        expect(map.at()).toEqual({ lat: 62.1, lon: 9.2, zoom: 12 });
        map.live.resize([200, 0]);
        map.live.setCamera({ ...link, lon: 9.3, bearing: 30, pitch: 45, mode: '3d' });
        expect(map.at()).toEqual({ lat: 62.1, lon: 9.3, zoom: 12 });
    });

    // The page's own address, edited (`&satellite` added) or gone back to: it names the middle as the layout left it, rounded,
    // and the map does not move. Taken for a look, it let go of what a change of the hidden zones holds back.
    it.each([
        { lat: 61.6, zoom: 12 },
        { lat: 70.98765, zoom: 8.37 },
        { lat: 58.123456, zoom: 17.5 },
    ])('stays for a link to where the map stands, also after a shift (lat $lat, zoom $zoom)', async ({ lat, zoom }) => {
        const map = await looking();
        map.person({ lng: 8.9, lat, zoom });
        // Three pixels and a bit: little enough that the place stays in view at every zoom.
        map.live.resize([(1000 * 3.3 * 360) / (512 * 2 ** zoom), 0]);
        const { lng } = map.middle();
        expect(lng).not.toBe(8.9);
        const own = readView(writeView({ zoom, lat, lon: lng })).view!;
        map.live.setCamera(own);
        expect(map.at()).toEqual({ lat, lon: 8.9, zoom: own.zoom });
        expect(map.middle()).toEqual({ lat, lng });

        // One that is a few pixels off was written somewhere else.
        const other = readView(writeView({ zoom, lat, lon: lng + (3 * 360) / (512 * 2 ** zoom) })).view!;
        map.live.setCamera(other);
        expect(map.at()).toEqual({ lat: other.lat, lon: other.lon, zoom: other.zoom });
    });
});

describe('opening a view link’s camera', () => {
    it('starts on the link’s camera and ignores the first GPS fix while still accepting centre()', async () => {
        const { live } = await start(
            'outdoor',
            { contours: true, huts: true, peaks: true },
            {
                zoom: 13.5,
                lat: 60.4,
                lon: 5.3,
                bearing: 25,
                pitch: 0,
                mode: '2d',
            },
        );

        expect(world.viewerCalls[0]!.options).toMatchObject({
            center: [5.3, 60.4],
            zoom: 13.5,
            bearing: 25,
            mode: '2d',
        });

        live.setPosition({ lat: 59.9, lon: 10.7, t: 1000 });
        expect(world.map.jumpTo).not.toHaveBeenCalled();

        live.centre();
        expect(world.map.easeTo).toHaveBeenCalledWith(expect.objectContaining({ center: [10.7, 59.9] }), {
            looks: true,
        });
    });

    it('enters 3D via viewer.setMode and overrides kart3d’s default pitch with the link’s pitch (including 0)', async () => {
        const { callbacks, live } = await start(
            'outdoor',
            { contours: true, huts: true, peaks: true },
            { zoom: 14, lat: 61.5, lon: 8.8, bearing: 30, pitch: 0, mode: '3d' },
        );

        expect(world.viewer.getState().mode).toBe('3d');
        expect(callbacks.onMode).toHaveBeenLastCalledWith('3d');
        expect(world.map.getPitch()).toBe(0);
        expect(world.map.getBearing()).toBe(30);

        live.setCamera({ zoom: 12, lat: 62.1, lon: 9.2, bearing: -15, pitch: 0, mode: '2d' });
        expect(world.viewer.getState().mode).toBe('2d');
        expect(callbacks.onMode).toHaveBeenLastCalledWith('2d');
        expect(world.map.getCenter()).toEqual({ lng: 9.2, lat: 62.1 });
        expect(world.map.getZoom()).toBe(12);
        expect(world.map.getBearing()).toBe(-15);
        expect(world.map.getPitch()).toBe(0);
    });

    it('switches 2D -> 3D via setCamera with immediate jumpTo and synchronously clears follow', async () => {
        const { callbacks, live } = await start();
        live.setFollow(true);

        live.setCamera({ zoom: 14.5, lat: 61.6, lon: 8.4, bearing: 45, pitch: 38, mode: '3d' });
        expect(world.viewer.getState().mode).toBe('3d');
        expect(callbacks.onMode).toHaveBeenLastCalledWith('3d');
        expect(world.map.jumpTo).toHaveBeenLastCalledWith(
            { center: [8.4, 61.6], zoom: 14.5, bearing: 45, pitch: 38 },
            { looks: true },
        );
        expect(world.map.getPitch()).toBe(38);

        // Follow was cleared synchronously: an immediate GPS fix before Vue flushes does not move the camera.
        live.setPosition({ lat: 59.9, lon: 10.7, t: 2000 });
        expect(world.map.easeTo).not.toHaveBeenCalled();
    });
});
