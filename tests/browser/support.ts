// Helpers the browser specs share: opening the page, the problem watcher and the request log.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { expect, type Page, type Request } from '@playwright/test';
import type { ManifestEntry } from '../../bin/sw-plan';

/** Esri's tile host: the one foreign name a page of ours may fetch from, and one a test must answer itself. */
export const ESRI_HOST = 'server.arcgisonline.com';
/** The tile address of the imagery: the row before the column. */
const ESRI_TILE = /^\/ArcGIS\/rest\/services\/World_Imagery\/MapServer\/tile\/(\d+)\/(\d+)\/(\d+)$/;
/** The stub is dark green so the test can distinguish imagery from labels and their halos. */
export const STUB = [52, 92, 60] as const;

/** A PNG of one colour, `size` px square: what the stub answers for every tile. */
function solidPng(size: number, [r, g, b]: readonly [number, number, number]): Buffer {
    const chunk = (type: string, data: Buffer) => {
        const head = Buffer.alloc(4);
        head.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
        const tail = Buffer.alloc(4);
        tail.writeUInt32BE(crc32(body));
        return Buffer.concat([head, body, tail]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header.set([8, 2, 0, 0, 0], 8); // 8 bits, RGB, no interlace
    const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

/**
 * The shared fixture of every spec that shows the Satellite layer: answers the imagery host from a stub and REFUSES every
 * other origin, so a test can never reach Esri or any outside host (`tests/tiles.test.mjs` requires every such spec to
 * install it). What it saw is in the lists: `imagery` the tiles asked for, `foreign` every address it refused, which a test
 * expects to be empty.
 */
export async function stubImagery(page: Page, baseURL: string, remembered = true) {
    // Layer and rendering tests start after permission. The first-use journey opts out of this fixture.
    if (remembered) await page.addInitScript(() => localStorage.setItem('turlink-esri-v1', 'yes'));
    const tile = solidPng(256, STUB);
    const imagery: { z: number; first: number; second: number; path: string }[] = [];
    const foreign: string[] = [];

    await page.route(
        (url) => /^https?:$/.test(url.protocol) && url.origin !== new URL(baseURL).origin,
        (route) => {
            const url = new URL(route.request().url());
            const asked = url.host === ESRI_HOST ? ESRI_TILE.exec(url.pathname) : null;

            if (!asked) {
                foreign.push(url.href);
                return route.abort();
            }
            imagery.push({ z: +asked[1]!, first: +asked[2]!, second: +asked[3]!, path: url.pathname });
            // MapLibre fetches tiles, so the answer needs the CORS header Esri sends.
            return route.fulfill({
                status: 200,
                contentType: 'image/png',
                headers: { 'access-control-allow-origin': '*' },
                body: tile,
            });
        },
    );

    return { imagery, foreign };
}

const manifest = JSON.parse(readFileSync('tests/fixtures/manifest.json', 'utf8')).fixtures;

/** The manifest's entry for each fixture: what is true of the file (`facts`) and where it is. */
export const facts = manifest as Record<string, { path: string; facts: Record<string, any> }>;
/** The path of a committed fixture. */
export const fixture = (name: string) => facts[name]!.path;

/** The accessible name of the drop zone's file input, in Bokmål. */
export const ZONE = 'Velg GPX-fil eller slipp filen her';
/** The same, in Spanish (the one other language the specs open files in). */
export const ZONE_ES = 'Elegir un archivo GPX o soltar el archivo aquí';
/** A total of the overview (the inspector shows them in the Overview view only: editing has its tools there instead). */
export const totals = (page: Page, key: string) => page.locator(`[data-total="${key}"] dd`);

/** Presses a button of the toolbar's Overview/Edit switch (unless it is the chosen one) and waits for it to be chosen. */
async function chooseView(page: Page, selector: string) {
    const button = page.locator(selector);
    if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
}
/** Shows the overview, where the totals are. History, the tool and the selected point stay as they were. */
export const showOverview = (page: Page) => chooseView(page, '[data-mode="overview"]');
/** Shows the editing tools again. */
export const showEditing = (page: Page) => chooseView(page, '[data-edit="toggle"]');
/** How many points the open trip has now. The status line says it as the file was opened, and is not said again for a change. */
export const pointCount = (page: Page) => page.locator('.trip-title .muted-line');
/** The ids of the graphs a trip can have, in the order the page draws them. */
export type GraphId = 'elevation' | 'speed' | 'pace' | 'heart_rate' | 'cadence' | 'temperature' | 'water_temperature';
/** One graph of the open trip (the height graph unless another is named): there only while its tab is the chosen one. */
export const graph = (page: Page, id: GraphId = 'elevation') => page.locator(`[data-graph-id="${id}"]`);
/** The tab of a graph. */
export const graphTab = (page: Page, id: GraphId) => page.locator(`[data-graph-tab="${id}"]`);
/** Chooses the tab of a graph and waits for the graph; it is the page's one graph at a time. */
export async function showGraph(page: Page, id: GraphId) {
    await graphTab(page, id).click();
    await expect(graph(page, id)).toBeVisible();
}
/** What the graph in view says at the cursor in few characters, beside the tabs (`6,3 km · 1 414 m`). */
export const readout = (page: Page) => page.locator('[data-graph="readout"]');
export const plot = (page: Page, id: GraphId = 'elevation') => graph(page, id).locator('[data-graph="plot"]');
/** The ids of the graphs the trip has, in the order of its tabs. */
export const graphIds = (page: Page) =>
    page.locator('[data-graph-tab]').evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-graph-tab')));
/** The id of the graph in view. */
export const graphInView = (page: Page) =>
    page.evaluate(() => document.querySelector('[data-graph-id]')?.getAttribute('data-graph-id') ?? null);
/** Opens the export dialog (the toolbar's button) and returns it: the buttons of getting the trip out are in it. */
export async function openExport(page: Page) {
    await page.locator('[data-tool="export"]').click();
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toBeVisible();
    return dialog;
}

/**
 * Chooses a speed style by clicking its segment, as a visitor does: the radio button inside is not on screen (the label
 * is the 44 px target), so the label is what is pressed, and the radio is what is checked afterwards.
 */
export async function chooseSpeedStyle(page: Page, label: 'Fart (km/t)' | 'Tempo (min/km)') {
    await page.locator('.segmented label', { hasText: label }).click();
    await expect(page.getByLabel(label)).toBeChecked();
}

/** Presses the download button of the export dialog, opening the dialog first when it is not open. */
export async function pressDownload(page: Page) {
    if ((await page.locator('dialog[open]').count()) === 0) await openExport(page);
    await page.locator('[data-export="button"]').click();
}
/** The line that says which file is open (not the map's own notes, which are a live region too). */
export const status = (page: Page) => page.locator('[data-viewer="status"]');

/**
 * Opens /rediger-kart and waits only until the page is up, NOT until the parsing worker is. The page asks
 * for the worker the moment it is mounted, before a file can be chosen; a test that waited for
 * the worker here would hide a page that only started it when a file was opened. So a test goes
 * straight from here to choosing a file, and the worker script may still be arriving.
 */
export async function openPage(page: Page, path = '/rediger-kart') {
    await page.goto(path);
    await expect(page.getByRole('button', { name: /eksempel|example|ejemplo/i })).toBeVisible();
}

/** Anything the page reports as broken fails the test, not only the assertions in it. */
export function watchForProblems(page: Page, baseURL: string, expectedAbort?: (request: Request) => boolean) {
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`));
    page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()}`));
    // A script cancelled because the page navigated away (the worker, on a language switch) is not a failure,
    // nor is a range of a tile archive the map no longer needs (a view that moved on, 2D and 3D switched), nor the
    // sprite sheet of a map that was replaced (a second file) before it had finished loading it: they are cancelled.
    // Nor the address of the finder's paths, which the page calls off itself when their view goes while it is on its way,
    // and nor a tile of those paths, which MapLibre calls off when the camera leaves it (a jump just after they were
    // asked for), nor the photos of a route whose preview closes before they have come, which the page calls off too.
    // Nor what a page asks in the background before a test leaves it: its private channel, the friends who are out and
    // the public route overview. The map also cancels that overview when hidden or when recording starts.
    // Only a cancelled request: a sprite, a tile or an address that cannot be had (404, refused) is still a problem.
    const origin = baseURL.replace(/\/$/, '');
    const pathTile = (url: string) => url.startsWith(`${origin}/api/routes/map/`) && /\/\d+\/\d+\/\d+$/.test(url);
    const photos = (url: string) => url.startsWith(`${origin}/api/routes/`) && /\/photos\?revision=\d+$/.test(url);
    const background = [
        `${origin}/account/updates`,
        `${origin}/account/live`,
        `${origin}/api/routes/map`,
        `${origin}/api/routes/walkers`,
    ];
    page.on('requestfailed', (request) => {
        const cancelled =
            request.failure()?.errorText.includes('ERR_ABORTED') &&
            (expectedAbort?.(request) ||
                /\/build\/assets\/.+\.js$|\/tiles\/[\w-]+\.pmtiles(?:\?lane=\d+)?$|\/map\/sprites\/outdoor(@2x)?\.(json|png)$/.test(
                    request.url(),
                ) ||
                pathTile(request.url()) ||
                photos(request.url()) ||
                (request.method() === 'GET' && background.includes(request.url())));
        if (!cancelled)
            problems.push(`request failed: ${request.url()} (${request.failure()?.errorText ?? 'no reason'})`);
    });
    // Nothing may come from another host: each one costs a DNS lookup and a TLS handshake.
    page.on('request', (request) => {
        // WebKit reports locally generated blob images as requests too.
        const url = new URL(request.url());
        if (url.protocol !== 'data:' && url.origin !== origin) {
            problems.push(`other host: ${request.url()}`);
        }
    });
    return problems;
}

/** One request the page made, as the tests read it. */
export interface Logged {
    method: string;
    /** Path and query, without the host. */
    path: string;
    /** The body the request carried, if any. */
    body: string | null;
}

/**
 * A live record of every request the page makes from now on: `entries` is the list so far and
 * `clear()` starts it over. Worker scripts and `fetch` are requests like any other, and are listed.
 */
export function logRequests(page: Page) {
    const entries: Logged[] = [];
    page.on('request', (request: Request) => {
        const url = new URL(request.url());
        entries.push({ method: request.method(), path: url.pathname + url.search, body: request.postData() });
    });
    return { entries, clear: () => void entries.splice(0) };
}

/**
 * What loading the page asks for: the document in any language, and its build assets (app, page,
 * styles, the parsing worker), but NOT the main-thread fallback reader, which is fetched only when
 * the worker cannot run, and NOT the WebAssembly core, which is fetched when a file is opened.
 */
const LOADING = /^\/(?:(?:nb|nn|en|es)\/)?gpx$|^\/build\/assets\/(?!parse-)[\w.-]+\.(js|css)$/;

/** The requests that are not the page loading: the ones a test about opening a file must account for. */
export const besidesLoading = (entries: Logged[]) => entries.filter(({ path }) => !LOADING.test(path));

/** True for a request for the parsing worker's script. */
export const isWorkerScript = ({ path }: Logged) => /\/parse\.worker-[\w-]+\.js$/.test(path);

/** Resolve the app's chunks by their source entries, even when several files share a name prefix. */
export function buildManifest(): Record<string, ManifestEntry> {
    return JSON.parse(readFileSync('public/build/manifest.json', 'utf8'));
}

/** True for a request for the trip view's code (map host, inspector, editing tools, graphs): a file's first opening adds it. */
export const isTripViewRequest = ({ path }: Logged) => /\/build\/assets\/TripView-[\w-]+\.js$/.test(path);

/** True for a request for the trip view's own stylesheet (the phone layout, R49), which comes with its code. */
export const isTripViewStyle = ({ path }: Logged) => /\/build\/assets\/TripView-[\w-]+\.css$/.test(path);

/** True for a request for the WebAssembly core: the one file a GPX file's first opening adds to the page. */
export const isCoreRequest = ({ path }: Logged) => /\/build\/assets\/turlink_core-[\w-]+\.wasm$/.test(path);

/**
 * Writes the generated fixtures `names` (the ones made on demand: `big`, `big-spiked`, `over-limit`) into a
 * fresh temporary directory and returns it with a function that removes it. They come from the
 * same generator the committed fixtures do, so a test and the manifest agree on what is in them.
 */
export function generateFixtures(names: string[]) {
    const out = mkdtempSync(join(tmpdir(), 'turlink-browser-'));
    for (const name of names) {
        execFileSync(process.execPath, ['tests/fixtures/generate.mjs', '--only', name, '--out', out], {
            stdio: 'pipe',
        });
    }
    return {
        path: (name: string) => join(out, 'tests/fixtures/generated', `${name}.gpx`),
        remove: () => rmSync(out, { recursive: true, force: true }),
    };
}

/**
 * What showing a trip on the map asks for, all of it from our own origin: the style, the map's own code
 * and CSS (and `route`, the chunk of kart3d's own it shares with the fallback parser) and the two worker scripts it starts, the glyphs and the sprite, and ranges of the two PMTiles
 * archives. (The map's code is chunks of `public/build/assets`, `strings` being what the two maps share, the contour
 * layers and kart3d's texts, `coverage` Norway's outline, shared with the weather chip, and `link` what the map shares with
 * the trimmer; MapLibre's worker is an `.mjs`.)
 */
const MAP =
    /^\/map\/outdoor\.json$|^\/map\/(?:glyphs|sprites)\/|^\/tiles\/(?:basemap|terrain)-[\d-]+\.pmtiles(?:\?lane=\d+)?$|^\/build\/assets\/(?:map|route|strings|coverage|link|maplibre-gl-worker|add-protocol-worker)-[\w-]+\.(?:js|mjs|css)$/;

/** True for a request the map makes (see `MAP`). */
export const isMapRequest = ({ path }: Logged) => MAP.test(path);

/** The requests that are neither the page loading nor the map: what a test about opening a file must still account for. */
export const besidesMap = (entries: Logged[]) => besidesLoading(entries).filter((entry) => !isMapRequest(entry));

// ---------------------------------------------------------------------------------------------
// The map and the fixtures' own geometry

/** A point of a fixture as the file says it. */
export interface Place {
    lat: number;
    lon: number;
}

/** The segments of a fixture file, read crudely (the same way `tests/fixtures.test.mjs` does), and its box. */
export function readSegments(name: string) {
    const text = readFileSync(fixture(name), 'utf8');
    const segments = text
        .split('</trkseg>')
        .slice(0, -1)
        .map((part) =>
            [...part.matchAll(/<trkpt lat="([^"]+)" lon="([^"]+)"/g)].map((m): Place => ({ lat: +m[1]!, lon: +m[2]! })),
        );
    const all = segments.flat();
    const lons = all.map((p) => p.lon);
    const lats = all.map((p) => p.lat);
    return {
        segments,
        box: {
            west: Math.min(...lons),
            east: Math.max(...lons),
            south: Math.min(...lats),
            north: Math.max(...lats),
        },
    };
}

/** Great-circle metres between two places, on the sphere the fixtures use. */
export function metres(a: Place, b: Place) {
    const rad = Math.PI / 180;
    const h =
        Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
        Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
    return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

/** The place `distance` metres along the fixture's segments, never across a gap (as the map counts). */
export function placeAt(segments: Place[][], distance: number): Place {
    let left = distance;
    for (const segment of segments) {
        for (let i = 1; i < segment.length; i++) {
            const step = metres(segment[i - 1]!, segment[i]!);
            if (left <= step) return segment[i]!;
            left -= step;
        }
    }
    return segments.at(-1)!.at(-1)!;
}

/**
 * Runs `fn` in the page with the map's viewer (kart3d's `RouteViewer`) as its first argument. The page keeps
 * it on the map's element under a well-known symbol, for exactly this. `fn` runs in the page, so it may use
 * nothing from this file.
 */
export async function inViewer<A, R>(page: Page, fn: (viewer: any, arg: A) => R, arg?: A): Promise<Awaited<R>> {
    const viewer = await page.evaluateHandle(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, unknown>;
        const found = host?.[Symbol.for('turlink.trip-map')];
        if (!found) throw new Error('the page has no map viewer');
        return found;
    });
    try {
        // The argument is passed through as it is: a plain value, which Playwright sends and the page gets back unchanged.
        return await viewer.evaluate(fn as (viewer: any, arg: any) => R, arg);
    } finally {
        await viewer.dispose();
    }
}

/** Read the coordinates under the intended tap before the marker appears or the layout changes. */
export async function placementTarget(page: Page, fraction = 0.3) {
    await mapStill(page);
    return inViewer(
        page,
        (v, across) => {
            const map = v.getMap();
            const canvas = map.getCanvas();
            const box = canvas.getBoundingClientRect();
            const x = Math.round(box.left + box.width * across);
            const y = Math.round(box.top + box.height * 0.35);
            if (document.elementFromPoint(x, y) !== canvas) throw new Error('the placement target is covered');
            const { lng, lat } = map.unproject([x - box.left, y - box.top]);
            return { x, y, lon: lng, lat };
        },
        fraction,
    );
}

/** Waits until the map is drawn: its code has loaded, the viewer is ready and the route is on it. Says so if WebGL is missing. */
export async function mapReady(page: Page) {
    await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', { timeout: 30_000 });
    await expect
        .poll(() => inViewer(page, (v) => v.getState().ready && Boolean(v.getMap()?.getSource('kart3d-route'))), {
            message:
                'the map did not become ready: is WebGL available to this browser? (tests/browser/global-setup.ts checks)',
            timeout: 30_000,
        })
        .toBe(true);
}

/**
 * Waits until the map has everything it asked for: the contour lines are on it (their worker is up and their tiles are
 * made) and no tile, sprite or glyph is still on its way. The network going quiet is not that: a contour tile is made in
 * a worker with no request at all, and the glyphs of its labels are asked for only when it is done, after the half second
 * that `networkidle` waits. A test that reloads the page or closes it before this ends the requests the map had in flight,
 * and the browser reports them as failed.
 */
export async function mapSettled(page: Page) {
    await expect
        .poll(
            () =>
                inViewer(page, (v) => {
                    const map = v.getMap();
                    return Boolean(map?.getSource('turlink-contours')) && map.loaded();
                }),
            { message: 'the map did not finish loading, contour lines included', timeout: 30_000 },
        )
        .toBe(true);
}

/**
 * Waits until the map has taken the size of its box and stands still. MapLibre hears of a new size from a
 * `ResizeObserver`, a frame or more after the layout changed (editing on a phone makes the map shorter): a pixel worked
 * out before that belongs to the old canvas, and a press there misses the route.
 */
export async function mapStill(page: Page) {
    await expect
        .poll(
            () =>
                inViewer(page, (v) => {
                    const map = v.getMap();
                    const canvas = map.getCanvas();
                    const box = map.getContainer();
                    return (
                        canvas.clientWidth === box.clientWidth &&
                        canvas.clientHeight === box.clientHeight &&
                        !map.isMoving()
                    );
                }),
            { message: 'the map did not take the size of its box and come to rest' },
        )
        .toBe(true);
}

/**
 * Presses the map where the route is, to choose a point of it: the first place, from 40 % along the route, where the
 * map's own canvas is what is under the finger (the map's cards and controls cover parts of a short map). It waits for
 * the map first (`mapStill`). What the press chose is the caller's to check.
 */
export async function pressRoute(page: Page) {
    await mapStill(page);
    const at = await inViewer(page, (v) => {
        const map = v.getMap();
        const geometry = map.getSource('kart3d-route').serialize().data.features[0].geometry;
        const line = geometry.type === 'MultiLineString' ? geometry.coordinates.flat() : geometry.coordinates;
        const canvas = map.getCanvas();
        const box = canvas.getBoundingClientRect();
        for (const share of [0.4, 0.3, 0.5, 0.2, 0.6, 0.1, 0.7, 0.8]) {
            const [lon, lat] = line[Math.floor(line.length * share)];
            const pixel = map.project([lon, lat]);
            const x = box.left + pixel.x;
            const y = box.top + pixel.y;
            if (document.elementFromPoint(x, y) === canvas) return { x, y };
        }
        throw new Error('no part of the route is free of the map’s cards and controls');
    });
    await page.mouse.click(at.x, at.y);
}

/** Opens a committed fixture in the page and waits for its map. */
export async function openTrip(page: Page, name: string) {
    await page.getByLabel(ZONE).setInputFiles(fixture(name));
    await mapReady(page);
}

// ---------------------------------------------------------------------------------------------
// The live map of `/kart`, read through the handle it keeps on its host (`LIVE_KEY` in `resources/js/map/live-map.ts`)

/** How many points the walk's line has on the map: -1 until the live map is up. */
export const lineLength = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any> | null;
        return host?.[Symbol.for('turlink.live-map')]?.lineLength() ?? -1;
    });

/** The place at the middle of the live map, or `null` until it is up. */
export const mapCentre = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any> | null;
        return (host?.[Symbol.for('turlink.live-map')]?.centreOfMap() ?? null) as { lat: number; lon: number } | null;
    });

/** The ids of the layers of the live map's style now, or `[]` until it is up. */
export const liveLayers = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any> | null;
        const map = host?.[Symbol.for('turlink.live-map')]?.map;
        return (map?.isStyleLoaded() ? map.getStyle().layers.map((layer: { id: string }) => layer.id) : []) as string[];
    });

/** Lose the graphics context and wait for the restored style to draw its tiles before inspecting the map. */
export const restoreLiveMap = (page: Page) =>
    page.getByTestId('map-canvas').evaluate(async (element) => {
        const { map } = (element as any)[Symbol.for('turlink.live-map')];
        const loaded = new Promise<void>((done) => map.once('style.load', () => map.once('idle', () => done())));
        const context = map.getCanvas().getContext('webgl2').getExtension('WEBGL_lose_context');
        map.once('webglcontextlost', () => setTimeout(() => context.restoreContext()));
        context.loseContext();
        await loaded;
    });

/** The GeoJSON a source of the live map holds now (`my-tracks`, `heat-cells`, `review-line`, `follow-route`), or `null` for none. */
export const sourceData = (page: Page, source: string) =>
    page.evaluate(async (id) => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any> | null;
        const map = host?.[Symbol.for('turlink.live-map')]?.map;
        const found = map?.getSource(id);
        return (found ? await found.getData() : null) as {
            features?: Array<{ properties: Record<string, number>; geometry: { type: string; coordinates: any } }>;
            geometry?: { type: string; coordinates: any };
        } | null;
    }, source);

/** Moves the live map to a place at a zoom (a map move, as the person's pan would be, ending in `moveend`). */
export const jumpTo = (page: Page, place: Place, zoom: number) =>
    page.evaluate(
        async ({ place, zoom }) => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any> | null;
            const map = host?.[Symbol.for('turlink.live-map')]?.map;
            map.jumpTo({ center: [place.lon, place.lat], zoom });
        },
        { place, zoom },
    );

/**
 * A move by hand: the map is dragged by this many px from its middle, and held still before it is let go, so that nothing
 * flings it on.
 */
export async function pan(page: Page, dx: number, dy = 0) {
    const map = (await page.getByTestId('map-canvas').boundingBox())!;
    const [x, y] = [map.x + map.width / 2, map.y + map.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 4 });
    await page.waitForTimeout(200);
    await page.mouse.up();
}

/** Waits until the live map is up: the page has started it and its style is in. */
export async function liveMapReady(page: Page) {
    await expect
        .poll(() => liveLayers(page).then((layers) => layers.length), {
            message: 'the live map did not start',
            timeout: 30_000,
        })
        .toBeGreaterThan(0);
    // A map with no size is a map nobody sees (the screen's CSS and MapLibre's own sheet once fought over it).
    const box = await page.locator('[data-map="host"]').boundingBox();
    expect(box!.height, 'the map has no height').toBeGreaterThan(200);
}

/**
 * After a hidden zone is made the settings come back with it in their list, and this closes them again. The list fills first,
 * behind the closed dialog: an Escape sent in between closes nothing, and the dialog then covers the map's buttons.
 */
export async function zoneMade(page: Page) {
    await expect(page.getByTestId('map-zones').locator('li')).toHaveCount(1);
    await expect(page.getByTestId('map-settings')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('map-settings')).toBeHidden();
}

// ---------------------------------------------------------------------------------------------
// The route finder (`docs/map-screen.md`). It opens on marked routes, and the person's own walks are its second view.

/**
 * An empty map and search for specs about other features. There is no catalogue in the throwaway database,
 * and a walk published by another test should not appear on this map.
 */
export async function emptyCatalogue(page: Page) {
    await page.route('**/api/routes/map', (route) => route.fulfill({ json: {} }));
    await page.route('**/api/routes/walkers', (route) => route.fulfill({ json: { routes: [] } }));
    await page.route('**/api/routes/search', (route) =>
        route.fulfill({
            json: {
                revision: '1',
                results: [],
                notice: {
                    attribution: '© Kartverket',
                    licence_url: 'https://creativecommons.org/licenses/by/4.0/',
                    source_url: 'https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen',
                },
            },
        }),
    );
}

/** The open finder's second view: pressed, unless the public one could not be fetched and it shows already. */
export async function showOwnWalks(page: Page) {
    const second = page.getByTestId('route-tab-mine');
    await expect(second.or(page.getByTestId('map-finder-routes-failed'))).toBeVisible();
    if (await second.isVisible()) await second.click();
}

/**
 * A finger put down at `from`, moved by `by` in steps one frame apart and lifted: touch events that the browser handles itself, so
 * that it scrolls only what the page leaves to it. Not `synthesizeScrollGesture`, which scrolls nothing in the Linux Chromium of
 * the Docker image.
 */
export async function touchDrag(page: Page, from: { x: number; y: number }, by: { x?: number; y?: number }) {
    const session = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', part: number) =>
        session.send('Input.dispatchTouchEvent', {
            type,
            touchPoints:
                type === 'touchEnd' ? [] : [{ x: from.x + (by.x ?? 0) * part, y: from.y + (by.y ?? 0) * part }],
        });
    const steps = 12;
    await touch('touchStart', 0);
    for (let step = 1; step <= steps; step++) {
        await touch('touchMove', step / steps);
        await page.waitForTimeout(16);
    }
    // At rest before it is lifted, or the page goes on by itself.
    await page.waitForTimeout(100);
    await touch('touchEnd', 1);
    await session.detach();
}

/** Asks in the map's settings for the buttons that move, turn and zoom it (`MapPad.vue`), and gives them. */
export async function askForPad(page: Page) {
    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-settings').click();
    await page.getByTestId('map-setting-pad').check();
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    return page.getByTestId('map-pad');
}
