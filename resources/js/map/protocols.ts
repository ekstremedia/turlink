// What every TurLink map needs from MapLibre before it draws a tile: the worker's
// address, the `pmtiles://` protocol that reads a tile from a byte range of one of our archives, the terrain tile reader,
// and the contour worker. The trip map (`engine.ts`) and the live map (`live-map.ts`) both stand on this one file, so the build
// keeps one copy of MapLibre.
import { addProtocol, getGlobalDispatcher, importScriptInWorkers, prewarm, setWorkerUrl } from 'maplibre-gl';
import type { GetResourceResponse, Map as MapLibreMap } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { FetchSource, PMTiles, Protocol, SharedPromiseCache } from 'pmtiles';
import type { Source } from 'pmtiles';
// maplibre-contour's package exports hide its files, and the script MapLibre's workers load is one of
// them: it is a file served as it is, named through the `maplibre-contour-worker` alias of vite.config.ts.
import contourWorkerUrl from 'maplibre-contour-worker?url';
import { readRouteTile } from './route-protocol';
import { removeContours } from './contours';
import { createRetry, TRY_MS } from './retry';
import { TERRAIN_MAXZOOM } from './style';
import type { FetchTile, TerrainImage } from './terrain-heights';

/**
 * How many addresses the ranges of one archive are spread over: see `LaneSource`. Two tiles of a view seldom meet in one, and
 * there are too few of them for the lane of a range that every map reads (the archive's header) to
 * tell one device from all others.
 */
const LANES = 997;

/** The `localStorage` key of this device's own secret for the lanes. It is sent nowhere. */
const SALT_KEY = 'turlink-tile-salt';
let salt: string | undefined;

/** The secret this browser drew the first time it read a tile; where storage is blocked, one for the visit. */
function deviceSalt(): string {
    const drawn = crypto.getRandomValues(new Uint8Array(16)).join('.');
    try {
        const kept = localStorage.getItem(SALT_KEY);
        if (kept) return kept;
        localStorage.setItem(SALT_KEY, drawn);
    } catch {
        // Blocked or full: the next visit fetches its tiles again.
    }
    return drawn;
}

/** The lane of the range that starts at `offset`: always the same on this device, and any number to whoever lacks its secret. */
async function laneOf(archive: string, offset: number): Promise<number> {
    salt ??= deviceSalt();
    // A page over plain HTTP (a phone on a developer's own network) has no digest, and goes without the browser's cache.
    if (!crypto.subtle) return Math.floor(Math.random() * LANES);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt} ${archive} ${offset}`));
    return new DataView(digest).getUint32(0) % LANES;
}

/**
 * An archive whose byte ranges are asked for under different addresses (`…/basemap-2026-12.pmtiles?lane=17`).
 *
 * Chrome keeps the ranges of one address in one entry of its cache, and keeps none of those asked for while another is on its
 * way. A map asks for all its tiles at once, so every visit fetched them again although they may be kept for a year. A range has
 * the same lane every time on one device, and so the same address; the server reads the `Range` header and ignores the query.
 *
 * The address is in a web server's log, and the lane must not say there which tile was looked at. Worked out from the range alone
 * it would: with the answer's size it pointed out three of four base map tiles. So it is mixed with a secret of the device
 * (`docs/map-tiles.md`, "How the app serves the tiles", says what a log still tells).
 */
export class LaneSource extends FetchSource {
    constructor(private readonly archive: string) {
        // A tile range reveals the area in view. Never attach the signed-in browser's cookies.
        // @ts-expect-error PMTiles 4.5 forwards this to fetch on both attempts but omits 'omit' from its type.
        super(archive, undefined, 'omit');
    }
    /** What MapLibre's addresses and the reader's own cache know the archive by. */
    override getKey() {
        return this.archive;
    }
    override async getBytes(...asked: Parameters<FetchSource['getBytes']>) {
        const lane = await laneOf(this.archive, asked[0]);
        // Read by `super` before it first waits, so ranges asked for at the same time do not see each other's.
        this.url = `${this.archive}?lane=${lane}`;
        return super.getBytes(...asked);
    }
}

/**
 * What the reader keeps of an archive: its header and its directories, and never that one of them could not be read. PMTiles
 * keeps the read itself, so one the network dropped was the answer to every later tile, and only loading the page again
 * brought the map back.
 */
class ArchiveCache extends SharedPromiseCache {
    override getHeader(source: Source) {
        return this.unlessLost(source.getKey(), super.getHeader(source));
    }
    override getDirectory(...asked: Parameters<SharedPromiseCache['getDirectory']>) {
        const [source, offset, length, header] = asked;
        // The key PMTiles 4.5 keeps a directory under.
        const key = `${source.getKey()}|${header.etag || ''}|${offset}|${length}`;
        return this.unlessLost(key, super.getDirectory(...asked));
    }
    /** The answer to `read`, which is forgotten if it fails, unless another read has taken its place since. */
    private async unlessLost<T>(key: string, read: Promise<T>): Promise<T> {
        const kept = this.cache.get(key);
        try {
            return await read;
        } catch (error) {
            if (this.cache.get(key) === kept) this.cache.delete(key);
            throw error;
        }
    }
}

/** The archive that a `pmtiles://` address names, the tile's place in it left out. */
const archiveOf = (url: string) => url.replace(/^pmtiles:\/\//, '').replace(/\/\d+\/\d+\/\d+$/, '');

let registered = false;
/**
 * The PMTiles reader the map uses, kept so that a height lookup reads through the same one (its header
 * and directories are cached once).
 */
let reader: Protocol | undefined;

/**
 * Gives MapLibre what it needs once per page: where its worker script is (MapLibre 6 finds it by an
 * address it computes at run time, which a bundler neither sees nor emits) and the `pmtiles://`
 * protocol, which reads a tile from a byte range of one of our archives.
 *
 * It also keeps MapLibre's workers for the life of the page (`prewarm`). Each file opened makes a new map, and the
 * old one is removed with it; MapLibre ends its workers when the last map goes, so without this every file started
 * new workers. That costs a worker script fetch and a start-up for each file, and it loses what the contour script
 * set up in the old workers: `startContours` below runs once per page, so the next map was told its contours were
 * ready while its workers had no `dem-contour` protocol yet, and the tiles it asked for failed. A worker
 * ended while its script was still loading also left a request that never finished, which kept `networkidle`
 * from ever being reached in a test.
 */
export function registerProtocols(): void {
    if (registered) return;
    registered = true;
    setWorkerUrl(workerUrl);
    prewarm();
    reader = new Protocol();
    addProtocol('route-tile', readRouteTile);
    addProtocol('pmtiles', async (params, abortController) => {
        const answer = await readTile(params, abortController);
        // A raster tile the archive does not have (a sea or a border tile of the terrain) comes with no data, which the
        // contour worker cannot read. Said as a server says it, a 404, the contours go on without that tile, and MapLibre
        // draws the terrain's lower zoom there. A missing vector tile is an empty tile already.
        if (answer.data === null) throw Object.assign(new Error(`no tile at ${params.url}`), { status: 404 });
        return answer as GetResourceResponse<Uint8Array>;
    });
}

/** A tile's place. */
export interface At {
    z: number;
    x: number;
    y: number;
}

/** The address of the tile at a place, from an address with `{z}`, `{x}` and `{y}` in it. */
export const tileAt = (address: string, { z, x, y }: At) =>
    address.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));

/** The HTTP status a failed read stands for, 0 where nothing answered. PMTiles 4.5 has it in its message alone. */
export function statusOf(error: unknown): number {
    const { status, message = '' } = (error ?? {}) as { status?: number; message?: string };
    return status ?? Number(/Bad response code: (\d+)/.exec(message)?.[1] ?? 0);
}

/**
 * Reads a `pmtiles://` address, a tile's or an archive's own, as the map would, and says with what status: 200 also for a tile
 * that the archive does not have, 0 when nothing answered in time.
 */
export async function tryArchive(url: string): Promise<number> {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const read = readTile({ url, type: /\/\d+$/.test(url) ? 'image' : 'json' }, stop);
        // The reader cannot give up a header, so the clock is beside it.
        const late = new Promise<number>((resolve) => (timer = setTimeout(resolve, TRY_MS, 0)));
        return await Promise.race([read.then(() => 200), late]);
    } catch (error) {
        return statusOf(error);
    } finally {
        clearTimeout(timer);
        stop.abort();
    }
}

/** The same for a picture on another host, asked for as the map does and with nothing that says who asks. */
export async function tryImage(url: string): Promise<number> {
    try {
        const response = await fetch(url, {
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            signal: AbortSignal.timeout(TRY_MS),
        });
        // Read to its end, so that the browser keeps it for the map.
        await response.arrayBuffer();
        return response.status;
    } catch {
        return 0;
    }
}

/** Reads through the page's one reader, which is told of an archive the first time one is asked for. */
function readTile(...[params, abortController]: Parameters<Protocol['tilev4']>) {
    if (!reader) throw new Error('the PMTiles protocol is not registered');
    const archive = archiveOf(params.url);
    if (!reader.get(archive)) reader.add(new PMTiles(new LaneSource(archive), new ArchiveCache()));
    return reader.tilev4(params, abortController);
}

/**
 * The pixels of a terrain tile exactly as stored. Terrarium keeps the height in the red, green and blue bytes, so the
 * decoder must do no colour handling at all: `createImageBitmap` is told to convert and premultiply nothing, and the pixels are
 * read from a canvas that is not colour managed (the same care kart3d takes for its own elevation profile).
 */
async function decodeTile(data: Uint8Array): Promise<TerrainImage | null> {
    const bitmap = await createImageBitmap(new Blob([data as BlobPart]), {
        colorSpaceConversion: 'none',
        premultiplyAlpha: 'none',
    });
    try {
        const { width, height } = bitmap;
        const canvas =
            typeof OffscreenCanvas !== 'undefined'
                ? new OffscreenCanvas(width, height)
                : Object.assign(document.createElement('canvas'), { width, height });
        const context = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' }) as
            | CanvasRenderingContext2D
            | OffscreenCanvasRenderingContext2D
            | null;
        if (!context) return null;
        context.drawImage(bitmap, 0, 0);
        return { width, height, data: context.getImageData(0, 0, width, height, { colorSpace: 'srgb' }).data };
    } finally {
        bitmap.close();
    }
}

/** How long a terrain tile may take, here and in the contour worker. A request on a weak signal may never be answered. */
const TERRAIN_TIMEOUT_MS = 10_000;

/**
 * Fetches a terrain tile from the archive `terrainTiles` names (`pmtiles://<archive>/{z}/{x}/{y}`) with the map's own PMTiles
 * reader, and decodes it. `null` is a tile the archive does not have, and one that does not come in time is a failure.
 * `decode` is the browser's (a test passes its own).
 */
export function terrainFetcher(
    terrainTiles: string,
    decode: (data: Uint8Array) => Promise<TerrainImage | null> = decodeTile,
): FetchTile {
    return async (z, x, y) => {
        const url = tileAt(terrainTiles, { z, x, y });
        const request = new AbortController();
        const read = readTile({ url, type: 'image' }, request);
        let timer: ReturnType<typeof setTimeout> | undefined;
        // Not the signal alone: the reader waits for the archive's header without it.
        const late = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new Error(`no answer for ${url}`));
                request.abort();
            }, TERRAIN_TIMEOUT_MS);
        });
        const tile = await Promise.race([read, late]).finally(() => clearTimeout(timer));
        return tile.data ? decode(new Uint8Array(tile.data as ArrayBuffer)) : null;
    };
}

/** How long the contour worker may take to say it is ready before the map goes without contours. */
const CONTOUR_START_TIMEOUT_MS = 15_000;

/** The maps whose contour lines are made again when new workers have been told where the terrain is. */
const followers = new Set<MapLibreMap>();

/**
 * Has `map` make its contour lines again each time the workers are told of the terrain, until it is removed. A browser may
 * end a hidden page's workers (iOS under memory pressure) and MapLibre makes new ones, whose script announces itself
 * again: what the map asks of them before they are told fails, and is not asked for again by itself.
 */
export function followContourWorkers(map: MapLibreMap): void {
    if (followers.has(map)) return;
    followers.add(map);
    map.once('remove', () => followers.delete(map));
}

/**
 * The handshake with the workers: begun once per page, and it settles whenever the workers do (true), or never if they cannot.
 * One whose script could not be loaded is forgotten, so that the next ask loads it again.
 */
let handshake: Promise<boolean> | undefined;

/** `true` when the workers come up, `false` at once if their script cannot be loaded at all. */
function beginHandshake(terrainTiles: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        const dispatcher = getGlobalDispatcher();
        // The script announces itself with a message of this name once it is loaded in a worker, the workers MapLibre makes
        // anew included; the answer is the configuration, sent to every worker.
        void dispatcher.registerMessageHandler('contour-worker', async () => {
            await dispatcher.broadcast('contour-worker', {
                demUrlPattern: terrainTiles,
                encoding: 'terrarium',
                maxzoom: TERRAIN_MAXZOOM,
                // The terrain holds only what it has data for, from zoom 7: a neighbor that is not there is left out, and
                // where the tile under the contour tile is missing a lower zoom is read, down to that one.
                sparse: true,
                minzoom: 7,
                cacheSize: 100,
                timeoutMs: TERRAIN_TIMEOUT_MS,
            });
            // A new source, not a reload of the old: MapLibre never ends the reload of a vector tile that failed.
            for (const map of followers) removeContours(map)?.();
            resolve(true);
        });
        importScriptInWorkers(contourWorkerUrl).catch(() => {
            handshake = undefined;
            resolve(false);
        });
    });
}

/**
 * Starts maplibre-contour's worker script inside MapLibre's workers, once per page, and resolves true
 * when each has been told where the terrain tiles are. The script asks MapLibre's workers for the
 * terrain tiles through the same `pmtiles://` protocol the map uses, so it needs no address of its
 * own. Resolves false if it does not come up within the time allowed, and the map is then drawn
 * without contours. Neither is remembered: after a "too late" the handshake goes on, and after a script that could not be
 * loaded there is a new one, so a later call (the next trip, the next press) may still get its contours.
 */
export function startContours(terrainTiles: string): Promise<boolean> {
    handshake ??= beginHandshake(terrainTiles);
    return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), CONTOUR_START_TIMEOUT_MS);
        void handshake!.then((up) => {
            clearTimeout(timer);
            resolve(up);
        });
    });
}

/**
 * Calls `add` once the contour worker is ready, and asks for a worker that did not come again (`retry.ts`) until it is there or
 * the function this returns is called.
 */
export function whenContours(terrainTiles: string, add: () => void): () => void {
    let stopped = false;
    const retry = createRetry(ask);
    function stop() {
        stopped = true;
        retry.dispose();
    }
    function ask() {
        void startContours(terrainTiles).then((up) => {
            if (stopped) return;
            if (!up) return retry.failed();
            stop();
            add();
        });
    }
    ask();
    return stop;
}
