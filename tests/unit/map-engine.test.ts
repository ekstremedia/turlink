// The start of the contour worker (`startContours` in resources/js/map/engine.ts), with MapLibre's dispatcher
// faked: it is asked once per page, says false when the workers are late or cannot be loaded, and a worker
// that is merely late still gets the next trip its contours.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { TERRAIN_MAXZOOM } from '../../resources/js/map/style';

const maplibre = vi.hoisted(() => {
    const handlers = new Map<string, () => Promise<void>>();
    return {
        handlers,
        broadcast: vi.fn(async () => {}),
        registerMessageHandler: vi.fn((type: string, handler: () => Promise<void>) => {
            handlers.set(type, handler);
            return Promise.resolve();
        }),
        importScriptInWorkers: vi.fn((_url: string) => Promise.resolve()),
        /** The order MapLibre's worker setup was called in, which matters: the worker address comes before the pre-warming. */
        calls: [] as string[],
        addProtocol: vi.fn(),
    };
});

vi.mock('maplibre-gl', () => ({
    addProtocol: maplibre.addProtocol,
    setWorkerUrl: vi.fn(() => maplibre.calls.push('setWorkerUrl')),
    prewarm: vi.fn(() => maplibre.calls.push('prewarm')),
    getGlobalDispatcher: () => ({
        registerMessageHandler: maplibre.registerMessageHandler,
        broadcast: maplibre.broadcast,
    }),
    importScriptInWorkers: maplibre.importScriptInWorkers,
}));
const kart3d = vi.hoisted(() => ({ createRouteViewer: vi.fn() }));
vi.mock('kart3d/route', () => kart3d);
const archive = vi.hoisted(() => ({ tilev4: vi.fn() }));
vi.mock('pmtiles', async (original) => {
    const real = await original<typeof import('pmtiles')>();
    return {
        ...real,
        Protocol: class extends real.Protocol {
            override tilev4 = archive.tilev4;
        },
    };
});

/** A fresh copy of the module: its once-per-page state starts empty. */
async function freshEngine() {
    vi.resetModules();
    return import('../../resources/js/map/engine');
}

const TILES = 'pmtiles://https://t.example/tiles/terrain.pmtiles/{z}/{x}/{y}';

beforeEach(() => {
    vi.useFakeTimers();
    maplibre.calls.length = 0;
    maplibre.handlers.clear();
    maplibre.broadcast.mockClear();
    maplibre.registerMessageHandler.mockClear();
    maplibre.importScriptInWorkers.mockReset();
    maplibre.importScriptInWorkers.mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

describe('registerProtocols', () => {
    it('keeps MapLibre’s workers for the life of the page, once, after telling it where their script is', async () => {
        // Without this the workers end with each map and the next file's map starts new ones, which have not run
        // the contour script that `startContours` runs once per page.
        const { registerProtocols, createEngine } = await freshEngine();

        registerProtocols();
        registerProtocols();
        createEngine(TILES);

        expect(maplibre.calls).toEqual(['setWorkerUrl', 'prewarm']);
    });
});

// Chrome keeps no range of an address while another range of it is on its way, so a visit fetched every tile again.
describe('the address a byte range is asked for under', () => {
    const answer = () => new Response('x', { status: 206, headers: { 'content-length': '1' } });
    const ARCHIVE = 'https://t.example/tiles/basemap-2026-12.pmtiles';
    /** A new page of the same browser reads these ranges at once: the address and the range of each. */
    async function visit(...offsets: number[]) {
        vi.resetModules();
        const { LaneSource } = await import('../../resources/js/map/protocols');
        const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => answer());
        vi.stubGlobal('fetch', fetch);
        const source = new LaneSource(ARCHIVE);
        await Promise.all(offsets.map((offset) => source.getBytes(offset, 100)));
        vi.unstubAllGlobals();
        const asked = fetch.mock.calls.map(([url, init]) => [new Headers(init.headers).get('range')!, url] as const);
        for (const [, url] of asked)
            expect(url).toMatch(/^https:\/\/t\.example\/tiles\/basemap-2026-12\.pmtiles\?lane=\d{1,3}$/);
        return { source, lanes: Object.fromEntries(asked) };
    }
    const TILE_STARTS = Array.from({ length: 40 }, (_, i) => i * 5000);
    beforeEach(() => localStorage.clear());
    afterEach(() => vi.restoreAllMocks());

    it('keeps account cookies off the initial tile range and the retry for a short archive', async () => {
        const { LaneSource } = await import('../../resources/js/map/protocols');
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(new Response(null, { status: 416, headers: { 'content-range': 'bytes */1' } }))
            .mockResolvedValueOnce(answer());
        vi.stubGlobal('fetch', fetch);
        try {
            await new LaneSource(ARCHIVE).getBytes(0, 100);
            expect(fetch.mock.calls.map(([, init]) => init.credentials)).toEqual(['omit', 'omit']);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('differs between ranges asked for at the same time, and is the same on the next visit', async () => {
        const { lanes } = await visit(...TILE_STARTS);
        // In whatever order their lanes were worked out.
        expect(Object.keys(lanes).sort()).toEqual(TILE_STARTS.map((start) => `bytes=${start}-${start + 99}`).sort());
        // Forty of 997 lanes, drawn by chance: a few may meet.
        expect(new Set(Object.values(lanes)).size).toBeGreaterThan(30);
        expect((await visit(...TILE_STARTS)).lanes).toEqual(lanes);
    });

    // The address is in a web server's log, where it must not name the tile that was looked at.
    it('says nothing without the device: another one has other lanes for the same ranges', async () => {
        const { lanes } = await visit(...TILE_STARTS);
        localStorage.clear();
        const other = (await visit(...TILE_STARTS)).lanes;
        expect(Object.keys(lanes).filter((range) => lanes[range] === other[range]).length).toBeLessThan(5);
    });

    it('lasts for the visit where storage is blocked', async () => {
        const blocked = () => {
            throw new DOMException('blocked', 'SecurityError');
        };
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
        const { source, lanes } = await visit(0, 5000);
        const again = vi.fn<(url: string) => Promise<Response>>(async () => answer());
        vi.stubGlobal('fetch', again);
        await source.getBytes(5000, 100);
        vi.unstubAllGlobals();
        expect(again.mock.calls[0]![0]).toBe(lanes['bytes=5000-5099']);
    });

    it('is there on a page over plain HTTP too, which has no digest', async () => {
        const browser = crypto;
        vi.stubGlobal('crypto', { getRandomValues: (into: Uint8Array<ArrayBuffer>) => browser.getRandomValues(into) });
        expect(Object.keys((await visit(0, 5000)).lanes)).toHaveLength(2);
    });

    it('leaves the archive’s own key alone, by which the reader keeps its header and directories', async () => {
        const { source } = await visit(5000);
        expect(source.getKey()).toBe(ARCHIVE);
    });
});

describe('the pmtiles protocol', () => {
    /** What MapLibre's workers ask for a tile with, once the protocol is registered. */
    async function protocol() {
        const { registerProtocols } = await freshEngine();
        registerProtocols();
        const [scheme, load] = maplibre.addProtocol.mock.calls.at(-1)!;
        expect(scheme).toBe('pmtiles');
        return () => load({ url: TILES, type: 'arrayBuffer' }, new AbortController()) as Promise<unknown>;
    }

    // A tile the archive leaves out used to be answered with no data, which the contour worker cannot read: one missing
    // neighbour failed the whole contour tile.
    it('says a raster tile the archive does not have is missing, as a server would with a 404', async () => {
        archive.tilev4.mockResolvedValue({ data: null });

        await expect((await protocol())()).rejects.toMatchObject({ status: 404 });
    });

    it('passes on a tile it has, and the empty answer for a missing vector tile, as they are', async () => {
        for (const answer of [{ data: new Uint8Array([1]) }, { data: new Uint8Array() }]) {
            archive.tilev4.mockResolvedValue(answer);

            await expect((await protocol())()).resolves.toBe(answer);
        }
    });
});

describe('startContours', () => {
    it('tells the workers the terrain is sparse: what it lacks is left out, or read from a zoom down to its lowest', async () => {
        const { startContours } = await freshEngine();

        const up = startContours(TILES);
        await maplibre.handlers.get('contour-worker')!();
        await up;

        expect(maplibre.broadcast).toHaveBeenCalledWith(
            'contour-worker',
            expect.objectContaining({ sparse: true, minzoom: 7 }),
        );
    });

    it('loads the worker script once and resolves true when the workers have been told where the terrain is', async () => {
        const { startContours } = await freshEngine();

        const first = startContours(TILES);
        const second = startContours(TILES);
        await maplibre.handlers.get('contour-worker')!();

        await expect(first).resolves.toBe(true);
        await expect(second).resolves.toBe(true);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(1);
        expect(maplibre.registerMessageHandler).toHaveBeenCalledTimes(1);
        expect(maplibre.broadcast).toHaveBeenCalledWith(
            'contour-worker',
            expect.objectContaining({ demUrlPattern: TILES, encoding: 'terrarium' }),
        );
    });

    it('says false when the workers do not answer in time, and a later trip still gets them if they came up late', async () => {
        const { startContours } = await freshEngine();

        const early = startContours(TILES);
        await vi.advanceTimersByTimeAsync(15_001);
        await expect(early).resolves.toBe(false);

        // The worker arrives late. The page's next trip asks again and is told yes: "late" was not remembered.
        await maplibre.handlers.get('contour-worker')!();
        await expect(startContours(TILES)).resolves.toBe(true);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(1);
    });

    it('says false at once when the worker script cannot be loaded', async () => {
        maplibre.importScriptInWorkers.mockRejectedValue(new Error('404'));
        const { startContours } = await freshEngine();

        await expect(startContours(TILES)).resolves.toBe(false);
    });

    it('asks for the worker script again after it could not be loaded, for the next press or the next trip', async () => {
        maplibre.importScriptInWorkers.mockRejectedValueOnce(new Error('no signal'));
        const { startContours } = await freshEngine();
        // The two that wait for the same script hear of the same failure.
        const waiting = [startContours(TILES), startContours(TILES)];
        await expect(Promise.all(waiting)).resolves.toEqual([false, false]);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(1);

        // The signal is back: the script loads, and says so.
        const again = startContours(TILES);
        await vi.advanceTimersByTimeAsync(0);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(2);
        await maplibre.handlers.get('contour-worker')!();
        await expect(again).resolves.toBe(true);

        // Once it is there it is not loaded again.
        await expect(startContours(TILES)).resolves.toBe(true);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(2);
    });

    it('does not leave its timer running once the answer is in', async () => {
        const { startContours } = await freshEngine();

        const answer = startContours(TILES);
        await maplibre.handlers.get('contour-worker')!();
        await answer;

        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('whenContours', () => {
    /** The map asks for its contours in a page whose worker script is lost `times` times. */
    async function asked(times: number) {
        for (let i = 0; i < times; i++) maplibre.importScriptInWorkers.mockRejectedValueOnce(new Error('no signal'));
        const { whenContours } = await freshProtocols();
        const add = vi.fn();
        const stop = whenContours(TILES, add);
        await vi.advanceTimersByTimeAsync(0);
        return { add, stop };
    }
    const freshProtocols = async () => (await freshEngine(), import('../../resources/js/map/protocols'));

    it('adds them once when the worker is there', async () => {
        const { add } = await asked(0);
        expect(add).not.toHaveBeenCalled();
        await maplibre.handlers.get('contour-worker')!();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(add).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('asks for a script that did not come again, after five seconds and when the network is back', async () => {
        const { add } = await asked(2);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(2);
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(0);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(3);
        await maplibre.handlers.get('contour-worker')!();
        await vi.advanceTimersByTimeAsync(0);
        expect(add).toHaveBeenCalledTimes(1);
    });

    it('gives a map its contours when the workers come up after the time allowed', async () => {
        const { add } = await asked(0);
        await vi.advanceTimersByTimeAsync(16_000);
        await maplibre.handlers.get('contour-worker')!();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(add).toHaveBeenCalledTimes(1);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(1);
    });

    it('asks for nothing more once the map is gone, and adds nothing to it', async () => {
        const { add, stop } = await asked(1);
        stop();
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(maplibre.importScriptInWorkers).toHaveBeenCalledTimes(1);

        const other = await asked(0);
        other.stop();
        await maplibre.handlers.get('contour-worker')!();
        await vi.advanceTimersByTimeAsync(0);
        expect(add).not.toHaveBeenCalled();
        expect(other.add).not.toHaveBeenCalled();
    });
});

describe('new workers', () => {
    // A browser may end a hidden page's workers, and MapLibre makes new ones. The script in them says it is there again,
    // is told of the terrain again, and whatever a map asked them for before that had failed for good.
    it('have every map with contour lines make them again once told, until the map is removed', async () => {
        const spec = { type: 'vector', tiles: ['dem-contour://{z}/{x}/{y}'] };
        let layers = [
            { id: 'water', source: 'basemap' },
            { id: 'contour-minor', source: 'turlink-contours' },
            { id: 'contour-major', source: 'turlink-contours' },
            { id: 'roads', source: 'basemap' },
            { id: 'contour-label', source: 'turlink-contours' },
            { id: 'places', source: 'basemap' },
        ];
        const before = layers.map((layer) => layer.id);
        const removed: Array<() => void> = [];
        const map = {
            getSource: vi.fn(() => ({ serialize: () => spec })),
            getStyle: () => ({ layers }),
            removeLayer: vi.fn((id: string) => void (layers = layers.filter((layer) => layer.id !== id))),
            addLayer: (layer: (typeof layers)[number], under: string) =>
                void layers.splice(
                    layers.findIndex((held) => held.id === under),
                    0,
                    layer,
                ),
            removeSource: vi.fn(),
            addSource: vi.fn(),
            on: vi.fn(),
            once: vi.fn((_event: 'remove', then: () => void) => removed.push(then)),
        };
        let styleLoaded!: (event: { map: typeof map; reloaded: boolean }) => void;
        kart3d.createRouteViewer.mockReturnValue({ onStyleLoad: (then: typeof styleLoaded) => (styleLoaded = then) });
        const { createEngine } = await freshEngine();
        createEngine(TILES).createViewer({} as HTMLElement, {} as never);
        styleLoaded({ map, reloaded: false });
        styleLoaded({ map, reloaded: true });
        const announce = maplibre.handlers.get('contour-worker')!;

        await announce();

        // A new source with the same spec, and every layer back where it was.
        expect(map.removeSource.mock.calls).toEqual([['turlink-contours']]);
        expect(map.addSource.mock.calls).toEqual([['turlink-contours', spec]]);
        expect(map.removeLayer).toHaveBeenCalledTimes(3);
        expect(layers.map((layer) => layer.id)).toEqual(before);
        for (const then of removed) then();
        await announce();
        expect(map.addSource).toHaveBeenCalledTimes(1);
    });

    it('leave a map that has no contour lines as it is', async () => {
        const map = {
            getSource: vi.fn(() => undefined),
            getStyle: vi.fn(),
            addSource: vi.fn(),
            on: vi.fn(),
            once: vi.fn(),
        };
        const { startContours, createEngine } = await freshEngine();
        kart3d.createRouteViewer.mockReturnValue({
            onStyleLoad: (then: (event: { map: typeof map }) => void) => then({ map }),
        });
        createEngine(TILES).createViewer({} as HTMLElement, {} as never);
        void startContours(TILES);

        await maplibre.handlers.get('contour-worker')!();

        expect(map.getStyle).not.toHaveBeenCalled();
        expect(map.addSource).not.toHaveBeenCalled();
    });
});

describe('a trip’s map in poor signal', () => {
    it('asks again for the tiles that were lost, says while they are missing, and does so once on a style made again', async () => {
        const at = { z: 13, x: 4294, y: 2310 };
        const listeners = new Map<string, Array<(event: unknown) => void>>();
        const on = (type: string, listener: (event: unknown) => void) =>
            void listeners.set(type, [...(listeners.get(type) ?? []), listener]);
        const emit = (type: string, event?: unknown) => listeners.get(type)!.forEach((listener) => listener(event));
        const source = { id: 'basemap', type: 'vector', tiles: ['pmtiles://https://t.example/b.pmtiles/{z}/{x}/{y}'] };
        const map = { on, once: on, getSource: () => source, refreshTiles: vi.fn() };
        let styleLoaded!: (event: { map: typeof map; reloaded: boolean }) => void;
        kart3d.createRouteViewer.mockReturnValue({ onStyleLoad: (then: typeof styleLoaded) => (styleLoaded = then) });
        const { createEngine } = await freshEngine();
        const missing = vi.fn();
        createEngine(TILES).createViewer({} as HTMLElement, {} as never, missing);
        styleLoaded({ map, reloaded: false });
        styleLoaded({ map, reloaded: true });

        archive.tilev4.mockReset();
        archive.tilev4.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ data: null });
        emit('error', { sourceId: 'basemap', tile: { tileID: { canonical: at } }, error: new Error('lost') });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(missing.mock.calls).toEqual([[true]]);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(map.refreshTiles.mock.calls).toEqual([['basemap', [at]]]);
        emit('data', { dataType: 'source', sourceId: 'basemap', tile: { tileID: { canonical: at } } });
        expect(missing.mock.calls).toEqual([[true], [false]]);

        // Taken away with another tile lost: nobody asks for it.
        emit('error', { sourceId: 'basemap', tile: { tileID: { canonical: at } }, error: new Error('lost') });
        emit('remove');
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(archive.tilev4).toHaveBeenCalledTimes(2);
    });
});

describe('the engine’s height source', () => {
    it('reads heights at the zoom the map’s terrain source is told is its highest, not a number of its own', async () => {
        archive.tilev4.mockResolvedValue({ data: null });
        const { createEngine } = await freshEngine();

        await createEngine(TILES).heights.heightAt(8.8, 61.5);

        expect(archive.tilev4).toHaveBeenCalledTimes(1);
        const [request] = archive.tilev4.mock.calls[0]!;
        expect(request.url).toMatch(new RegExp(`/terrain\\.pmtiles/${TERRAIN_MAXZOOM}/\\d+/\\d+$`));
    });
});

describe('terrainFetcher', () => {
    const pixels = { width: 1, height: 1, data: new Uint8ClampedArray([128, 0, 0, 255]) };

    it("reads a tile through the map's own PMTiles reader at the address the style names, and decodes it", async () => {
        archive.tilev4.mockResolvedValue({ data: new Uint8Array([1, 2, 3]).buffer });
        const decode = vi.fn(async () => pixels);
        const { registerProtocols, terrainFetcher } = await freshEngine();
        registerProtocols();

        const image = await terrainFetcher(TILES, decode)(12, 2148, 1154);

        expect(archive.tilev4).toHaveBeenCalledWith(
            { url: 'pmtiles://https://t.example/tiles/terrain.pmtiles/12/2148/1154', type: 'image' },
            expect.any(AbortController),
        );
        expect(decode).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]));
        expect(image).toBe(pixels);
    });

    it('says there is no tile when the archive has none (a place with no terrain), and decodes nothing', async () => {
        archive.tilev4.mockResolvedValue({ data: null });
        const decode = vi.fn(async () => pixels);
        const { registerProtocols, terrainFetcher } = await freshEngine();
        registerProtocols();

        expect(await terrainFetcher(TILES, decode)(12, 1, 1)).toBeNull();
        expect(decode).not.toHaveBeenCalled();
    });

    it('fails, so the lookup does not remember it, when the archive cannot be read', async () => {
        archive.tilev4.mockRejectedValue(new Error('offline'));
        const { registerProtocols, terrainFetcher } = await freshEngine();
        registerProtocols();

        await expect(terrainFetcher(TILES, vi.fn())(12, 1, 1)).rejects.toThrow('offline');
    });

    it('gives up a tile that never comes, ends the request, and asks again the next time', async () => {
        archive.tilev4.mockReset().mockReturnValueOnce(new Promise(() => {}));
        archive.tilev4.mockResolvedValue({ data: new Uint8Array([1]).buffer });
        const { registerProtocols, terrainFetcher } = await freshEngine();
        registerProtocols();
        const fetchTile = terrainFetcher(TILES, async () => pixels);
        const failed = vi.fn();

        const hanging = fetchTile(12, 1, 1).catch(failed);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(failed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await hanging;

        expect(failed).toHaveBeenCalledOnce();
        expect(archive.tilev4.mock.calls[0]![1].signal.aborted).toBe(true);
        expect(await fetchTile(12, 1, 1)).toBe(pixels);
        // A tile that came in time leaves no limit behind.
        expect(vi.getTimerCount()).toBe(0);
        expect(archive.tilev4.mock.calls[1]![1].signal.aborted).toBe(false);
    });

    it('fails when the map has not been set up yet, which a lookup turns into no height', async () => {
        const { terrainFetcher } = await freshEngine();

        await expect(terrainFetcher(TILES, vi.fn())(12, 1, 1)).rejects.toThrow('not registered');
        expect(vi.getTimerCount()).toBe(0);
    });
});
