// Browser tests for drawing a route, in the BUILT app with the real core in its worker, the real map and the committed
// terrain fixture (the same tiles the example trip's heights come from): points drawn by a click, a finger and the keyboard's
// buttons get the terrain's heights and are marked as computed, the route has distance, ascent and a height graph and no time,
// split and merge work, the route exports as a track without times and opens again as the same route, a reload brings it
// back, a place with no terrain has no height (not zero), and a point costs no request of its own. The timings of a
// route of a thousand points and of a split of a trip of 100,000 are in big.spec.ts.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { sampleHeights } from '../fixtures/terrain.mjs';
import { TARGET } from './accessibility';
import {
    graph,
    graphIds,
    inViewer,
    logRequests,
    openTrip,
    openExport,
    openPage,
    pressDownload,
    readSegments,
    showOverview,
    showEditing,
    status,
    totals,
    touchDrag,
    watchForProblems,
    ZONE,
    type Place,
    mapStill,
} from './support';

// A real map in software WebGL on a CI machine is slow; a trip needs room.
test.setTimeout(90_000);

const tool = (page: Page, name: string) => page.locator(`[data-edit="${name}"]`);
const announcement = (page: Page) => tool(page, 'announcement');
const keep = (page: Page, name: string) => page.locator(`[data-keep="${name}"]`);

/**
 * The problems the page reported, less the one known limit of kart3d: for a route without distinct heights (a drawn one
 * is often flat or has none) its hidden elevation profile reads terrain with `fetch`, which cannot read a `pmtiles://`
 * address, and says so once in the console. The page's own graph does not use it.
 */
function without(problems: string[]) {
    const profile = 'console: Fetch API cannot load pmtiles://';
    return problems.filter((problem, i) => {
        // WebKit reports it in two messages. Keep any unrelated cross-origin error.
        if (
            problem === 'console: Cross origin requests are only supported for HTTP.' &&
            problems[i + 1]?.startsWith(profile)
        )
            return false;
        return !problem.startsWith(profile);
    });
}

/** A few places a walker passes in the example trip: inside the terrain fixture, a stone's throw apart. */
function walkedPlaces(count = 4, from = 1000, step = 12): Place[] {
    const [segment] = readSegments('jotunheimen').segments;
    return Array.from({ length: count }, (_, i) => segment![from + i * step]!);
}

/** Starts a route to draw and waits for the map (which has no route yet, so the route source is not the sign). */
async function openBlank(page: Page) {
    await openPage(page);
    await page.getByRole('button', { name: 'Lag en ny rute' }).click();
    await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', { timeout: 30_000 });
    await expect
        .poll(() => inViewer(page, (v) => v.getState().ready && Boolean(v.getMap())), { timeout: 30_000 })
        .toBe(true);
    await expect(tool(page, 'tool-pan')).toHaveAttribute('aria-pressed', 'true');
}

/** The map alone, which the search has (`EditDock.vue`). */
async function mapOnly(page: Page) {
    await page.keyboard.press('Control+k');
    await page.getByRole('searchbox').fill('Bare kart');
    await page.getByRole('searchbox').press('Enter');
    await expect(tool(page, 'panels')).toBeVisible();
}

/** Choose the pen explicitly after finding the start. */
async function startDrawing(page: Page) {
    await openBlank(page);
    await tool(page, 'tool-draw').click();
    await expect(tool(page, 'tool-draw')).toHaveAttribute('aria-pressed', 'true');
}

/** Brings the map over `place` at a zoom where a few hundred metres are a few hundred pixels, and waits until it has drawn. */
async function viewOver(page: Page, place: Place, zoom = 15) {
    await page.locator('[data-map="host"]').scrollIntoViewIfNeeded();
    await inViewer(page, (v, at) => v.getMap().jumpTo({ center: [at.place.lon, at.place.lat], zoom: at.zoom }), {
        place,
        zoom,
    });
    await inViewer(
        page,
        (v) => new Promise<void>((done) => (v.getMap().loaded() ? done() : v.getMap().once('idle', () => done()))),
    );
}

/** Where a place is on the page, in CSS pixels. */
const pixelOf = (page: Page, place: Place) =>
    inViewer(
        page,
        (v, at) => {
            const map = v.getMap();
            const point = map.project([at.lon, at.lat]);
            const box = map.getCanvas().getBoundingClientRect();
            return { x: box.left + point.x, y: box.top + point.y };
        },
        place,
    );

/** How the page says a count of points: "punkter", and "punkt" for one (it was "1 punkter"). */
const points = (count: number) => (count === 1 ? '1 punkt.' : `${count} punkter`);

/** Clicks the map at each place in turn, and waits for the page to say how many points the route has. */
async function clickPlaces(page: Page, places: Place[], already = 0) {
    for (const [i, place] of places.entries()) {
        const at = await pixelOf(page, place);
        await page.mouse.click(at.x, at.y);
        await expect(status(page)).toContainText(points(already + i + 1));
    }
}

/** Every coordinate of the route kart3d draws, segments one after the other. */
const routeCoordinates = (page: Page) =>
    inViewer(page, (v) =>
        v
            .getMap()
            .getSource('kart3d-route')
            .serialize()
            .data.features.flatMap((feature: any) => feature.geometry.coordinates.flat()),
    ) as Promise<unknown[]>;

/** The separate lines on the map, retaining the breaks between strokes. */
const routesOnMap = (page: Page) =>
    inViewer(
        page,
        (v) => v.getMap().getSource('kart3d-route')?.serialize().data.features[0]?.geometry.coordinates ?? [],
    ) as Promise<number[][][]>;

/** The dots on the map: the places of the points that no line is drawn for. */
const dots = (page: Page) =>
    inViewer(page, (v) => v.getMap().getSource('trip-points')?.serialize().data.geometry.coordinates ?? []) as Promise<
        Array<[number, number]>
    >;

/** What the download button gives, as text. */
async function downloaded(page: Page) {
    const [download] = await Promise.all([page.waitForEvent('download'), pressDownload(page)]);
    return { text: readFileSync((await download.path())!, 'utf8'), name: download.suggestedFilename() };
}

/** The points of an exported file: place and height (null for none). */
function pointsOf(gpx: string) {
    return [...gpx.matchAll(/<trkpt lat="([^"]+)" lon="([^"]+)"[^>]*>([\s\S]*?)<\/trkpt>/g)].map((m) => ({
        lat: Number(m[1]),
        lon: Number(m[2]),
        ele: /<ele>([^<]+)<\/ele>/.exec(m[3]!)?.[1] ?? null,
        time: /<time>/.test(m[3]!),
    }));
}

/** The position and scale the visitor chose before drawing or clearing a route. */
const view = (page: Page) =>
    inViewer(page, (v) => {
        const { lng, lat } = v.getMap().getCenter();
        return { lon: lng, lat, zoom: v.getMap().getZoom() };
    }) as Promise<{ lon: number; lat: number; zoom: number }>;

test.describe('where a new route starts', () => {
    test('a folded profile waits for the first leg without moving the map on a phone', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await openBlank(page);
        const height = () => page.locator('[data-map=host]').evaluate((el) => el.clientHeight);
        const before = await height();
        await page.locator('[data-graph=toggle]').click();
        const slider = page.locator('[data-graph=slider]');
        await expect(slider).toBeDisabled();
        await expect.poll(height).toBeGreaterThan(before + 100);
        const compact = await height();
        await tool(page, 'tool-draw').click();
        const places = walkedPlaces(2);
        await viewOver(page, places[0]!);
        await clickPlaces(page, places.slice(0, 1));
        await expect(slider).toBeDisabled();
        await clickPlaces(page, places.slice(1), 1);
        await expect(slider).toBeEnabled();
        expect(await height()).toBe(compact);
        await page.locator('[data-graph=toggle]').click();
        await expect(graph(page)).toBeVisible();
        expect(await height()).toBe(before);
    });

    test('the hand pans without drawing and the first points leave the route profile and map in place', async ({
        page,
    }) => {
        await openBlank(page);
        const canvas = page.locator('[data-map=host] canvas.maplibregl-canvas');
        const profile = page.locator('[data-graphs=chart]');
        const drawButton = tool(page, 'tool-draw');
        await expect(drawButton.getByText('Lag rute')).toBeVisible();
        await expect(tool(page, 'finish')).toBeHidden();
        await expect(canvas).toHaveCSS('cursor', 'grab');
        await expect(profile).toContainText('Ruteprofil');
        const places = walkedPlaces(2);
        await viewOver(page, places[0]!);
        const at = await pixelOf(page, places[0]!);
        await page.mouse.click(at.x, at.y);
        await page.mouse.move(at.x - 48, at.y);
        await page.mouse.down();
        await page.mouse.move(at.x + 48, at.y, { steps: 8 });
        await page.mouse.up();
        await expect.poll(async () => (await pixelOf(page, places[0]!)).x).toBeGreaterThan(at.x + 30);
        await expect(status(page)).toContainText(points(0));
        await expect(tool(page, 'undo')).toBeDisabled();
        await viewOver(page, places[0]!);
        const bounds = await canvas.boundingBox();
        const camera = await view(page);
        await drawButton.click();
        await expect(canvas).toHaveCSS('cursor', 'crosshair');
        await clickPlaces(page, places.slice(0, 1));
        await expect(tool(page, 'finish')).toBeVisible();
        await expect(profile.locator('[data-graph=plot]')).toHaveCount(0);
        expect(await canvas.boundingBox()).toEqual(bounds);
        await clickPlaces(page, places.slice(1), 1);
        await expect(profile.locator('[data-graph=plot]')).toBeVisible();
        await expect(profile).toContainText('Ruteprofil');
        expect(await canvas.boundingBox()).toEqual(bounds);
        expect(await view(page)).toEqual(camera);
        await tool(page, 'tool-pan').click();
        await expect(canvas).toHaveCSS('cursor', 'grab');
        await page.mouse.click(at.x, at.y);
        await expect(status(page)).toContainText(points(2));
        await tool(page, 'undo').click();
        await tool(page, 'undo').click();
        await expect(status(page)).toContainText(points(0));
        await expect(profile).toContainText('Ruteprofil');
        expect(await canvas.boundingBox()).toEqual(bounds);
    });

    test('is the visitor’s position, close, with a dot there that takes no press', async ({
        page,
        context,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        const here = walkedPlaces(1)[0]!;
        await context.grantPermissions(['geolocation']);
        await context.setGeolocation({ latitude: here.lat, longitude: here.lon });

        await startDrawing(page);

        await expect.poll(async () => (await view(page)).zoom).toBeCloseTo(14, 1);
        const at = await view(page);
        expect([at.lon, at.lat]).toEqual([expect.closeTo(here.lon, 4), expect.closeTo(here.lat, 4)]);
        // The dot's middle is the place itself, and a press on it draws a point there.
        const dot = page.getByRole('img', { name: 'Min posisjon' });
        const box = (await dot.boundingBox())!;
        const pixel = await pixelOf(page, here);
        expect(Math.abs(box.x + box.width / 2 - pixel.x)).toBeLessThan(2);
        expect(Math.abs(box.y + box.height / 2 - pixel.y)).toBeLessThan(2);
        await clickPlaces(page, [here]);
        expect(without(problems)).toEqual([]);
    });

    test('asks once while the map loads and a late fix leaves a manually chosen view alone', async ({ page }) => {
        await openPage(page);
        await page.evaluate(() => {
            const geo = navigator.geolocation;
            document.body.dataset.lookups = '0';
            geo.getCurrentPosition = (success) => {
                document.body.dataset.lookups = String(Number(document.body.dataset.lookups) + 1);
                window.addEventListener(
                    'test-fix',
                    () => success({ coords: { latitude: 61.5, longitude: 8.8 } } as GeolocationPosition),
                    { once: true },
                );
            };
        });
        let release!: () => void;
        const gate = new Promise<void>((done) => (release = done));
        await page.route('**/map/outdoor.json', async (route) => {
            await gate;
            await route.continue();
        });
        try {
            await page.getByRole('button', { name: 'Lag en ny rute' }).click();
            await expect(page.locator('body')).toHaveAttribute('data-lookups', '1');
            await expect(page.locator('[data-map="host"]')).not.toHaveAttribute('data-map-phase', 'shown');
        } finally {
            release();
        }
        await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', { timeout: 30000 });
        await expect.poll(async () => (await view(page)).zoom).toBeGreaterThan(1);
        await viewOver(page, walkedPlaces(1)[0]!, 16);
        const chosen = await view(page);
        await page.evaluate(() => window.dispatchEvent(new Event('test-fix')));
        await expect(page.locator('[data-map="position"]')).toHaveCount(1);
        expect(await view(page)).toEqual(chosen);
        await expect(page.locator('body')).toHaveAttribute('data-lookups', '1');
    });

    test('is the whole country when the browser may not say, without a word about it', async ({ page }) => {
        await startDrawing(page);

        expect((await view(page)).zoom).toBeLessThan(6);
        await expect(page.locator('[data-map="no-position"]')).toHaveCount(0);
        await expect(page.locator('[data-map="position"]')).toHaveCount(0);
    });
});

test('a route is drawn from the map itself: the arrow keys move it under the cross, and Enter puts a point there', async ({
    page,
}) => {
    await startDrawing(page);
    await viewOver(page, walkedPlaces()[0]!);
    const canvas = page.locator('.map-host canvas').first();
    await canvas.focus();
    await page.keyboard.press('Enter');
    await expect(tool(page, 'draw-info')).toContainText('1 punkt ');
    await page.keyboard.press('ArrowRight');
    await mapStill(page);
    await page.keyboard.press('Enter');
    await expect(tool(page, 'draw-info')).toContainText('2 punkter');
    await expect(canvas).toBeFocused();
    const cross = () =>
        page.evaluate(() => getComputedStyle(document.querySelector('[data-draw-point]')!, '::after').width);
    expect(await cross()).toBe('28px');
});

test('Enter snaps to the path under the crosshair and Alt+Enter bypasses it', async ({ page }) => {
    await startDrawing(page);
    await viewOver(page, { lon: 8.5, lat: 61.5 });
    await tool(page, 'snap').click();
    const road = await inViewer(page, (viewer) => {
        const map = viewer.getMap();
        const { x, y } = map.project(map.getCenter());
        const coordinates = [x - 40, x + 40].map((at) => map.unproject([at, y + 7]).toArray());
        const original = map.queryRenderedFeatures.bind(map);
        map.queryRenderedFeatures = (box: unknown, options: { layers?: string[] }) =>
            options?.layers?.includes('track')
                ? [{ geometry: { type: 'LineString', coordinates } }]
                : original(box, options);
        return coordinates[0][1];
    });
    const canvas = page.locator('.map-host canvas').first();
    await canvas.press('Enter');
    await expect.poll(async () => (await dots(page))[0]?.[1]).toBeCloseTo(road as number, 7);
    await canvas.press('Alt+Enter');
    await expect
        .poll(async () => (await routeCoordinates(page)).at(-1))
        .toEqual([expect.closeTo(8.5, 6), expect.closeTo(61.5, 6)]);
});

test.describe('drawing with the mouse', () => {
    test('a click adds a point at the end, with the height of the terrain, and the route has no time, speed or pause', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        await expect(status(page)).toContainText('Tegner «Tegnet rute»: 0 punkter');
        // Nothing to measure yet: the panel counts the points and gives no length, and no totals are drawn (they are the overview's).
        await expect(tool(page, 'draw-info')).toHaveText('0 punkter');
        await expect(page.locator('[data-total]')).toHaveCount(0);
        const places = walkedPlaces();
        await viewOver(page, places[0]!);

        await clickPlaces(page, places);

        // While drawing the panel says how long the route is so far; the totals are in the overview.
        await expect(tool(page, 'draw-info')).toHaveText(/^4 punkter · \d+ m$/);
        await showOverview(page);
        // Distance and heights, and nothing about time: not "unknown" either, because no time was ever possible.
        await expect(totals(page, 'distance')).toContainText(/\d+ m/);
        await expect(totals(page, 'highest')).toContainText(/\d [\d\s]*m|\d+ m/);
        await expect(page.locator('[data-total]')).toHaveCount(4);
        await expect(page.locator('[data-total="duration"], [data-total="pause"], [data-total="speed"]')).toHaveCount(
            0,
        );
        await expect(page.locator('[data-speed="switch"]')).toHaveCount(0);
        await expect(page.locator('[data-edit="compare"]')).toHaveCount(0);
        // The height graph alone, with the computed stretch marked and the note that says what it is.
        expect(await graphIds(page)).toEqual(['elevation']);
        await expect(graph(page).locator('[data-computed]')).toHaveCount(1);
        await expect(graph(page).locator('[data-graph="computed-note"]')).toContainText('leses fra terrengkartet');
        // The map has the line as kart3d's route, one coordinate for each point.
        expect(await routeCoordinates(page)).toHaveLength(4);
        expect(without(problems)).toEqual([]);
    });

    test('the dashed line of a computed height is not told by colour alone and is 3:1 against the graph, its note 4.5:1', async ({
        page,
    }) => {
        await startDrawing(page);
        const places = walkedPlaces();
        await viewOver(page, places[0]!);
        await clickPlaces(page, places);

        const mark = graph(page).locator('[data-computed]');
        await expect(mark).toHaveCount(1);
        // Not by colour alone (WCAG 1.4.1): the stretch is dashed and the note beneath the graph says what the dashes mean.
        await expect(mark).toHaveAttribute('stroke-dasharray', /\d/);
        await expect(graph(page).locator('[data-graph="computed-note"]')).toBeVisible();
        // What it is drawn with and written with, as the browser has it, against what is behind it: the graph's own surface
        // (1.4.11 asks 3:1 of a line, 1.4.3 asks 4.5:1 of the small text). In both themes.
        for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => document.documentElement.setAttribute('data-theme', theme), theme);
            const { line, note, behind } = await graph(page).evaluate((element) => ({
                line: getComputedStyle(element.querySelector('[data-computed]')!).stroke,
                note: getComputedStyle(element.querySelector('[data-graph="computed-note"]')!).color,
                behind: getComputedStyle(element.closest('.chart')!).backgroundColor,
            }));
            const luminance = (colour: string) => {
                const [r, g, b] = colour.match(/[\d.]+/g)!.map(Number) as [number, number, number];
                const lin = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
                return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
            };
            const contrast = (colour: string) => {
                const [high, low] = [luminance(colour), luminance(behind)].sort((a, b) => b - a);
                return (high! + 0.05) / (low! + 0.05);
            };
            expect(contrast(line), `${theme}: the line`).toBeGreaterThanOrEqual(3);
            expect(contrast(note), `${theme}: the note`).toBeGreaterThanOrEqual(4.5);
        }
    });

    test('on a phone and in a short window the compact route profile keeps the terrain note', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await page.setViewportSize({ width: 390, height: 844 });
        await startDrawing(page);
        const places = walkedPlaces(2);
        await viewOver(page, places[0]!);
        const canvas = page.locator('[data-map=host] canvas.maplibregl-canvas');
        const before = await canvas.boundingBox();
        await expect(page.locator('[data-graphs=chart]')).toContainText('Ruteprofil');
        await clickPlaces(page, places);
        expect(await canvas.boundingBox()).toEqual(before);

        const note = graph(page).locator('[data-graph="computed-note"]');
        for (const [width, height] of [
            [390, 844],
            [360, 640],
            [800, 360],
        ] as const) {
            await page.setViewportSize({ width, height });
            await expect(note, `${width}x${height}`).toContainText('leses fra terrengkartet');
            await expect(note).toBeVisible();
            await expect(graph(page).locator('[data-graph="plot"]')).toBeVisible();
            await expect(page.locator('[data-graphs="chart"] [data-graph="readout"]')).toBeVisible();
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        }
        await tool(page, 'tool-select').click();
        await expect(tool(page, 'point-number')).toBeVisible();
        await expect(tool(page, 'tip')).toBeHidden();
        await tool(page, 'tool-translate').click();
        await tool(page, 'tool-select').click();
        await expect(tool(page, 'tip')).toContainText('Dra en ramme');
        // The graph is there on a small screen too, and is the way to a point without a mouse.
        await expect(tool(page, 'tip')).toContainText('piltastene på grafen');

        // With the room back, the graph is whole again, with the same note under it.
        await page.setViewportSize({ width: 1280, height: 800 });
        await expect(graph(page).locator('[data-graph="plot"]')).toBeVisible();
        await expect(note).toBeVisible();
        expect(without(problems)).toEqual([]);
    });

    test('turns the map’s double-click zoom off while drawing, so two quick clicks are two points, and back on after editing', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        const places = walkedPlaces(2, 1000, 1);
        await viewOver(page, places[0]!, 16);
        const zoomOn = () => inViewer(page, (v) => v.getMap().doubleClickZoom.isEnabled());
        const zoom = () => inViewer(page, (v) => v.getMap().getZoom());
        expect(await zoomOn()).toBe(false);
        const before = await zoom();

        // Two clicks in a row, a few pixels apart: a double click for a map that zooms on one.
        const at = await pixelOf(page, places[0]!);
        await page.mouse.click(at.x, at.y);
        await page.mouse.click(at.x + 6, at.y + 2);
        await expect(status(page)).toContainText('2 punkter');

        expect(await zoom()).toBe(before);
        await tool(page, 'tool-select').click();
        expect(await zoomOn()).toBe(false);
        await tool(page, 'finish').click();
        expect(await zoomOn()).toBe(true);
        expect(without(problems)).toEqual([]);
    });

    test('is one undo for each point, and the route comes back with redo', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        const places = walkedPlaces(3);
        await viewOver(page, places[0]!);
        await clickPlaces(page, places);

        await tool(page, 'undo').click();
        await expect(status(page)).toContainText('2 punkter');
        await tool(page, 'undo').click();
        await tool(page, 'undo').click();
        await expect(status(page)).toContainText('0 punkter');
        await expect(tool(page, 'draw-info')).toHaveText('0 punkter');
        await tool(page, 'redo').click();
        await expect(status(page)).toContainText(points(1));
        expect(without(problems)).toEqual([]);
    });

    test('the exported file is a track with no times whose heights are the terrain fixture’s, and it opens again as the same route', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        const places = walkedPlaces();
        await viewOver(page, places[0]!);
        await clickPlaces(page, places);
        await showOverview(page);
        const distance = await totals(page, 'distance').innerText();
        const highest = await totals(page, 'highest').innerText();

        const { text, name } = await downloaded(page);

        expect(name).toBe('Tegnet rute-turlink.gpx');
        expect(text).toContain('<trk>');
        expect(text).not.toContain('<time>');
        expect(text).toContain('<turlink:marks');
        const points = pointsOf(text);
        expect(points).toHaveLength(4);
        // The height of each point is what the fixture's own sampler reads at that place: the terrain, to a decimetre.
        const expected = await sampleHeights(points.map(({ lat, lon }) => ({ lat, lon })));
        expect(points.map((point) => Number(point.ele))).toEqual(expected);
        expect(points.some((point) => point.time)).toBe(false);

        // Opened again on a page of its own (the map of the drawing is not torn down under a request), the file is that
        // route: the same distance and highest point, the heights still marked as computed.
        await openPage(page);
        await page
            .getByLabel(ZONE)
            .setInputFiles({ name: 'rute.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(text) });
        await expect(status(page)).toContainText('Åpnet rute.gpx: 4 punkter');
        await expect(totals(page, 'distance')).toHaveText(distance);
        await expect(totals(page, 'highest')).toHaveText(highest);
        // An opened file is a file: it has no times, so its time totals say so, which a route that was drawn never does.
        await expect(totals(page, 'duration')).toContainText('Ukjent');
        await expect(graph(page).locator('[data-computed]')).toHaveCount(1);
        await expect(page.locator('[data-edit="compare"]')).toHaveCount(0);
        expect(without(problems)).toEqual([]);
    });

    test('a point is no request of its own: the points of one stretch are read from the tile the map already has', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        const requests = logRequests(page);
        await startDrawing(page);
        const places = walkedPlaces(14, 1000, 6);
        await viewOver(page, places[0]!);
        await clickPlaces(page, places.slice(0, 1));
        // The first autosave loads storage-db after a delay, even if the network was already idle.
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten');
        await page.waitForLoadState('networkidle');
        requests.clear();

        await clickPlaces(page, places.slice(1), 1);
        await page.waitForLoadState('networkidle');

        // Thirteen points, and not one request for a terrain tile on their account: they are in the tile of the first.
        const terrain = requests.entries.filter(({ path }) => /\/tiles\/terrain-[\d-]+\.pmtiles$/.test(path));
        expect(terrain.length).toBeLessThanOrEqual(2);
        expect(requests.entries.filter(({ path }) => !path.startsWith('/tiles/'))).toEqual([]);
        expect(without(problems)).toEqual([]);
    });
});

test.describe('without a pointer', () => {
    test('the buttons draw a route, split it and merge it, and say what was done', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        await viewOver(page, walkedPlaces(1)[0]!);

        await tool(page, 'draw-centre').click();
        await expect(announcement(page)).toContainText('Punkt 1 lagt til, høyde');
        for (const direction of ['east', 'east', 'north']) {
            await tool(page, `draw-${direction}`).click();
        }
        await expect(status(page)).toContainText('4 punkter');
        await expect(tool(page, 'readout')).toContainText('Punkt 4 av 4');

        // The second point is selected with the buttons, and the track is split after it.
        await tool(page, 'previous').click();
        await tool(page, 'previous').click();
        await expect(tool(page, 'readout')).toContainText('Punkt 2 av 4');
        await expect(tool(page, 'split')).toBeEnabled();
        await tool(page, 'split').click();
        await expect(announcement(page)).toHaveText('Sporet er delt etter punkt 2.');
        await expect(graph(page).locator('[data-break]')).toHaveCount(1);
        // A point drawn from the end of the first part goes between the parts, and the break stays.
        await tool(page, 'draw-north').click();
        await expect(status(page)).toContainText('5 punkter');
        await expect(graph(page).locator('[data-break]')).toHaveCount(1);
        // Merging takes the break away, from the keyboard this time: M on the selected point (point 3 now ends the first part).
        await tool(page, 'point').focus();
        await page.keyboard.press('m');
        await expect(announcement(page)).toHaveText('Delene er slått sammen etter punkt 3.');
        await expect(graph(page).locator('[data-break]')).toHaveCount(0);
        // One undo puts the break back.
        await tool(page, 'undo').click();
        await expect(graph(page).locator('[data-break]')).toHaveCount(1);
        expect(without(problems)).toEqual([]);
    });

    test('the only point can be deleted, which empties the map, and undo brings it back', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        await viewOver(page, walkedPlaces(1)[0]!);
        await tool(page, 'draw-centre').click();
        await expect(status(page)).toContainText(points(1));
        await expect.poll(() => dots(page)).toHaveLength(1);

        await tool(page, 'delete').click();

        await expect(announcement(page)).toHaveText('Punkt 1 slettet.');
        await expect(status(page)).toContainText('0 punkter');
        await expect(tool(page, 'delete')).toBeDisabled();
        await expect.poll(() => dots(page)).toHaveLength(0);
        await tool(page, 'undo').click();
        await expect(status(page)).toContainText(points(1));
        await expect.poll(() => dots(page)).toHaveLength(1);
        expect(without(problems)).toEqual([]);
    });

    test('the next point starts a segment of its own when asked to, and refuses a merge where there is no break', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        await viewOver(page, walkedPlaces(1)[0]!);
        await tool(page, 'draw-centre').click();
        await tool(page, 'draw-east').click();
        await expect(status(page)).toContainText('2 punkter');

        await tool(page, 'draw-break').click();
        await expect(tool(page, 'draw-break')).toHaveAttribute('aria-pressed', 'true');
        await tool(page, 'draw-north').click();

        await expect(announcement(page)).toContainText('Ny del startet med punkt 3');
        await expect(graph(page).locator('[data-break]')).toHaveCount(1);
        // The new part has one point, which makes no line: it is a dot until its second.
        await expect.poll(() => dots(page)).toHaveLength(1);
        await expect(tool(page, 'draw-break')).toHaveAttribute('aria-pressed', 'false');
        await tool(page, 'previous').click();
        await tool(page, 'previous').click();
        await expect(tool(page, 'merge')).toHaveCount(0);
        await tool(page, 'point').focus();
        await page.keyboard.press('m');
        await expect(announcement(page)).toHaveText('Det er ikke noe brudd etter dette punktet å slå sammen.');
        expect(without(problems)).toEqual([]);
    });
});

test.describe('the drawing tools', () => {
    test('are at least 44 pixels to press, as every other button of the tools, from a phone to a desktop', async ({
        page,
    }) => {
        await startDrawing(page);
        await viewOver(page, walkedPlaces(1)[0]!);
        await tool(page, 'draw-centre').click();
        await tool(page, 'draw-east').click();

        // The tools' own names for the buttons are measured as drawn, in each width the panel is laid out for.
        for (const width of [390, 700, 1280]) {
            await page.setViewportSize({ width, height: 900 });
            for (const button of await page.locator('[data-edit="toolbar"] button').all()) {
                if (!(await button.isVisible())) continue;
                const box = (await button.boundingBox())!;
                const name = await button.getAttribute('data-edit');
                expect(box.height, `${name} at ${width} px: height`).toBeGreaterThanOrEqual(TARGET);
                expect(box.width, `${name} at ${width} px: width`).toBeGreaterThanOrEqual(TARGET);
            }
        }
    });
});

test.describe('with a finger', () => {
    test.use({ hasTouch: true });

    test('Freehand can extend a single point by touch after an interrupted stroke', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await startDrawing(page);
        const centre = walkedPlaces(1)[0]!;
        await viewOver(page, centre, 16);
        const at = await pixelOf(page, centre);
        await page.touchscreen.tap(at.x, at.y);
        await expect(status(page)).toContainText(points(1));
        await tool(page, 'tool-freehand').tap();
        await expect(tool(page, 'tool-freehand')).not.toHaveAttribute('aria-busy', 'true');
        const client = await page.context().newCDPSession(page);
        for (let i = 0; i <= 4; i++)
            await client.send('Input.dispatchTouchEvent', {
                type: i === 0 ? 'touchStart' : 'touchMove',
                touchPoints: [{ x: at.x - i * 15, y: at.y, id: 1 }],
            });
        await client.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
        await expect(tool(page, 'tool-freehand')).not.toHaveAttribute('aria-busy', 'true');
        await expect(status(page)).toContainText(points(1));
        for (let i = 0; i <= 10; i++)
            await client.send('Input.dispatchTouchEvent', {
                type: i === 0 ? 'touchStart' : 'touchMove',
                touchPoints: [{ x: at.x + 16 + i * 10, y: at.y + i * 5, id: 1 }],
            });
        await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await expect.poll(async () => (await routesOnMap(page))[0]?.length ?? 0).toBeGreaterThan(2);
        const [lon, lat] = (await routesOnMap(page))[0]![0]!;
        const start = await pixelOf(page, { lon: lon!, lat: lat! });
        expect(Math.hypot(start.x - at.x, start.y - at.y)).toBeLessThan(2);
        await expect.poll(() => dots(page)).toEqual([]);
        await tool(page, 'undo').tap();
        await expect(status(page)).toContainText(points(1));
    });

    test('Select more lets a finger box points and delete them without the map moving', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await openPage(page);
        await openTrip(page, 'jotunheimen');
        await tool(page, 'toggle').tap();
        const centre = walkedPlaces(1, 1300)[0]!;
        await viewOver(page, centre, 17);
        await expect(tool(page, 'more')).toHaveAttribute('aria-expanded', 'false');
        await tool(page, 'more').tap();
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await tool(page, 'group').tap();
        await expect(tool(page, 'group')).toHaveAttribute('aria-pressed', 'true');
        await tool(page, 'more').tap();
        const pointer = tool(page, 'tool-select');
        await expect(pointer).toHaveAccessibleName('Velg flere');
        await pointer.tap();
        await expect(pointer).toHaveAccessibleName('Velg punkt');
        await pointer.tap();
        await expect(pointer).toHaveAccessibleName('Velg flere');
        const at = await pixelOf(page, centre);
        const before = await routeCoordinates(page);
        await touchDrag(page, { x: at.x - 70, y: at.y - 54 }, { x: 136, y: 104 });
        await expect(tool(page, 'selection-count')).toContainText(/\d+ valgt/);
        await tool(page, 'more').tap();
        await expect(tool(page, 'more')).toHaveAttribute('aria-expanded', 'true');
        await expect(tool(page, 'smooth')).toBeInViewport();
        await expect(pointer).toHaveAccessibleName('Velg flere');
        expect(await pixelOf(page, centre)).toEqual(at);
        await tool(page, 'delete-selected').tap();
        await expect.poll(async () => (await routeCoordinates(page)).length).toBeLessThan(before.length - 1);
        await tool(page, 'undo').tap();
        await expect.poll(() => routeCoordinates(page)).toEqual(before);
    });

    test('the gear keeps route actions reachable on a narrow phone, including paste after deleting the last route', async ({
        page,
    }) => {
        await page.setViewportSize({ width: 320, height: 720 });
        await startDrawing(page);
        await viewOver(page, walkedPlaces(1)[0]!);
        await tool(page, 'draw-centre').click();
        await expect(status(page)).toContainText(points(1));
        await tool(page, 'tool-translate').tap();
        await tool(page, 'route-menu').tap();
        const menu = tool(page, 'route-actions');
        await expect(menu).toBeInViewport({ ratio: 1 });
        await tool(page, 'route-copy').tap();
        await tool(page, 'route-delete').tap();
        await expect(status(page)).toContainText(points(0));
        await tool(page, 'route-menu').tap();
        await expect(tool(page, 'route-delete')).toBeDisabled();
        await tool(page, 'route-paste').tap();
        await expect(status(page)).toContainText(points(1));
        await expect(menu).toBeHidden();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    });

    test('a tap draws a point, as a click does', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        const places = walkedPlaces(3);
        await viewOver(page, places[0]!);

        for (const [i, place] of places.entries()) {
            const at = await pixelOf(page, place);
            await page.touchscreen.tap(at.x, at.y);
            await expect(status(page)).toContainText(points(i + 1));
        }

        await expect(tool(page, 'draw-info')).toHaveText(/^3 punkter · \d+ m$/);
        await showOverview(page);
        await expect(totals(page, 'distance')).toContainText(/\d+ m/);
        expect(without(problems)).toEqual([]);
    });
});

test.describe('where the terrain has no tile', () => {
    test('a point has no height, not a height of zero, and the route says why there is no profile', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        // Oslo is outside the fixture's terrain (a corner of Jotunheimen), as the high zooms are outside Norway in the archive.
        const oslo = { lon: 10.75, lat: 59.91 };
        await viewOver(page, oslo, 10);

        await tool(page, 'draw-centre').click();
        await expect(announcement(page)).toContainText('Terrengkartet har ingen høyde her');
        await tool(page, 'draw-east').click();
        await expect(status(page)).toContainText('2 punkter');

        await showOverview(page);
        // A dash, read out as the word; the reason is the graph's note below, once.
        await expect(totals(page, 'highest')).toHaveText('–ukjent');
        await expect(page.locator('[data-graph="no-heights"]')).toContainText('Terrengkartet har ingen høyder');
        expect(await graphIds(page)).toEqual([]);
        const { text } = await downloaded(page);
        expect(text).not.toContain('<ele>');
        expect(pointsOf(text)).toHaveLength(2);
        expect(without(problems)).toEqual([]);
    });
});

test.describe('drawing into a file that was opened', () => {
    test('a point goes on the end of the last segment, marked as added with a computed height, and the file’s own heights stay', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await openTrip(page, 'jotunheimen');
        const points = readSegments('jotunheimen').segments[0]!;
        const last = points.at(-1)!;
        const distance = await totals(page, 'distance').innerText();
        await tool(page, 'toggle').click();
        await tool(page, 'tool-draw').click();
        await viewOver(page, last, 15);

        const at = await pixelOf(page, { lat: last.lat + 0.0006, lon: last.lon + 0.0006 });
        await page.mouse.click(at.x, at.y);

        // The number is written with a thin space between the thousands.
        const number = String(points.length + 1).replace(/(\d)(\d{3})$/, '$1\\s$2');
        await expect(announcement(page)).toContainText(new RegExp(`Punkt ${number} lagt til`));
        await showOverview(page);
        await expect(totals(page, 'distance')).not.toHaveText(distance);
        await expect(page.locator('[data-edit="compare"]')).toBeVisible();
        const { text } = await downloaded(page);
        const written = pointsOf(text);
        expect(written).toHaveLength(points.length + 1);
        // The file's points still have their times; the one that was drawn has none.
        expect(written.slice(0, -1).every((point) => point.time)).toBe(true);
        expect(written.at(-1)!.time).toBe(false);
        expect(without(problems)).toEqual([]);
    });
});

test.describe('after a reload', () => {
    test('Continue editing opens a single-point draft in Edit on a phone', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await startDrawing(page);
        await tool(page, 'draw-centre').click();
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten');
        await page.reload();
        await keep(page, 'restore').click();
        await expect(tool(page, 'toggle')).toHaveAttribute('aria-pressed', 'true');
        await expect(status(page)).toContainText(points(1));
        await expect(tool(page, 'undo')).toBeEnabled();
        await tool(page, 'undo').click();
        await expect(status(page)).toContainText(points(0));
    });

    test('clearing the drawing keeps the map, undoes in one step and drops the empty draft', async ({ page }) => {
        await startDrawing(page);
        const clear = tool(page, 'clear');
        await expect(clear).toBeDisabled();
        await expect(tool(page, 'reset')).toHaveCount(0);
        const places = walkedPlaces(4);
        await viewOver(page, places[0]!);
        await clickPlaces(page, places.slice(0, 2));
        await tool(page, 'draw-break').click();
        await clickPlaces(page, places.slice(2), 2);
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten');
        const line = await routeCoordinates(page);
        const before = await view(page);
        await clear.click();
        await expect(status(page)).toContainText(points(0));
        await expect(tool(page, 'tool-pan')).toHaveAttribute('aria-pressed', 'true');
        await expect(announcement(page)).toContainText('Ruten er tømt');
        await expect(clear).toBeDisabled();
        await expect.poll(() => routeCoordinates(page)).toEqual([]);
        expect(await view(page)).toEqual(before);
        await tool(page, 'undo').click();
        await expect(status(page)).toContainText(points(4));
        await expect.poll(() => routeCoordinates(page)).toEqual(line);
        await tool(page, 'redo').click();
        await expect(status(page)).toContainText(points(0));
        await expect(keep(page, 'state')).not.toContainText('Lagret på denne enheten');
        await page.reload();
        await expect(keep(page, 'offer')).toHaveCount(0);
    });

    test('a drawn route is offered again and comes back with its heights and its history', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        const places = walkedPlaces(3);
        await viewOver(page, places[0]!);
        await clickPlaces(page, places);
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten: Tegnet rute');
        await showOverview(page);
        const distance = await totals(page, 'distance').innerText();
        const highest = await totals(page, 'highest').innerText();

        await page.reload();
        await expect(keep(page, 'offer')).toBeVisible();
        await keep(page, 'restore').click();

        await expect(status(page)).toContainText('3 punkter');
        await expect(tool(page, 'toggle')).toHaveAttribute('aria-pressed', 'true');
        await expect(tool(page, 'undo')).toBeEnabled();
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
        await expect(totals(page, 'highest')).toHaveText(highest);
        await expect(graph(page).locator('[data-computed]')).toHaveCount(1);
        // The history came with it: three points can be taken back, one at a time, to nothing.
        await expect(tool(page, 'undo')).toHaveCount(0);
        await showEditing(page);
        for (let remaining = 2; remaining >= 0; remaining--) {
            await tool(page, 'undo').click();
            await expect(status(page)).toContainText(points(remaining));
        }
        expect(without(problems)).toEqual([]);
    });

    test('a route undone to no point is not kept, and its download is refused with a message', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);
        const places = walkedPlaces(2);
        await viewOver(page, places[0]!);
        await clickPlaces(page, places);
        await expect(keep(page, 'state')).toContainText('Lagret på denne enheten');

        await tool(page, 'undo').click();
        await tool(page, 'undo').click();
        await expect(status(page)).toContainText('0 punkter');
        await openExport(page);
        await page.locator('[data-export="button"]').click();

        await expect(page.locator('[data-export="announcement"]')).toHaveText(
            'Ruta har ingen punkter ennå. Tegn minst ett punkt før du laster ned.',
        );
        await expect(keep(page, 'state')).not.toContainText('Lagret på denne enheten');
        await page.reload();
        await expect(keep(page, 'offer')).toHaveCount(0);
        expect(without(problems)).toEqual([]);
    });

    test('an empty route is not kept: there is nothing to come back to', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await startDrawing(page);

        await page.reload();

        await expect(keep(page, 'offer')).toHaveCount(0);
        expect(without(problems)).toEqual([]);
    });
});

test.describe('the 3D view', () => {
    test(
        'previews the drawn route on the terrain, with the same line as the flat map',
        { tag: '@slow-3d' },
        async ({ page, baseURL }) => {
            const problems = watchForProblems(page, baseURL!);
            await startDrawing(page);
            const places = walkedPlaces(4);
            await viewOver(page, places[0]!);
            await clickPlaces(page, places);

            await inViewer(page, (v) => v.setMode('3d'));
            await expect.poll(() => inViewer(page, (v) => v.getState().mode), { timeout: 30_000 }).toBe('3d');
            await expect.poll(() => inViewer(page, (v) => v.getState().terrain), { timeout: 30_000 }).toBe('ok');

            expect(await routeCoordinates(page)).toHaveLength(4);
            // A point can still be drawn from the buttons in 3D.
            await tool(page, 'draw-north').click();
            await expect(status(page)).toContainText('5 punkter');
            expect(without(problems)).toEqual([]);
        },
    );
});

test.describe('direct editing on a route', () => {
    /** A horizontal leg well clear of the dock and camera controls, at a known scale. */
    async function segment(page: Page) {
        await startDrawing(page);
        const place = walkedPlaces(1)[0]!;
        await viewOver(page, place, 16);
        const at = await pixelOf(page, place);
        await page.mouse.click(at.x - 96, at.y);
        await expect(status(page)).toContainText(points(1));
        await page.mouse.click(at.x + 96, at.y);
        await expect(status(page)).toContainText(points(2));
        await tool(page, 'tool-select').click();
        return at;
    }

    const roles = (page: Page) =>
        inViewer(page, (v) =>
            v
                .getMap()
                .getSource('trip-edit')
                .serialize()
                .data.features.map((f: { properties: { role: string } }) => f.properties.role),
        );

    test('pressing the active pointer toggles multi-select and keeps the primary point when switching back', async ({
        page,
    }) => {
        const at = await segment(page);
        const original = await routeCoordinates(page);
        const pointer = tool(page, 'tool-select');
        await expect(pointer).toHaveText('Velg punkt');
        await page.mouse.click(at.x - 96, at.y);
        await pointer.click();
        await expect(pointer).toHaveText('Velg flere');
        await expect(tool(page, 'group')).toHaveAttribute('aria-pressed', 'true');
        await page.mouse.click(at.x + 96, at.y);
        await expect(tool(page, 'selection-count')).toHaveText('2 valgt');
        await pointer.click();
        await expect(pointer).toHaveText('Velg punkt');
        await expect(tool(page, 'point-number')).toHaveText('Punkt 1 av 2');
        await expect(tool(page, 'group')).toHaveAttribute('aria-pressed', 'false');
        await page.mouse.click(at.x + 96, at.y);
        await expect(tool(page, 'point-number')).toHaveText('Punkt 2 av 2');
        await pointer.press('Enter');
        await expect(pointer).toHaveText('Velg flere');
        await page.keyboard.press('Escape');
        await expect(pointer).toHaveText('Velg punkt');
        expect(await routeCoordinates(page)).toEqual(original);
    });

    test('hover, pull out a point, cancel, constrain, undo and bend with no camera jump', async ({ page }) => {
        const at = await segment(page);
        const original = await routeCoordinates(page);
        await page.mouse.move(at.x, at.y);
        await expect.poll(() => roles(page)).toContain('grip');
        await page.mouse.down();
        await page.mouse.move(at.x + 7, at.y - 54);
        await page.keyboard.press('Escape');
        await page.mouse.up();
        await expect(status(page)).toContainText(points(2));
        expect(await routeCoordinates(page)).toEqual(original);
        await page.mouse.move(at.x, at.y);
        await page.mouse.down();
        await page.keyboard.down('Shift');
        await page.mouse.move(at.x + 22, at.y - 60);
        await page.mouse.up();
        await page.keyboard.up('Shift');
        await expect(status(page)).toContainText(points(3));
        await tool(page, 'undo').click();
        await expect(status(page)).toContainText(points(2));
        await page.mouse.dblclick(at.x + 96, at.y);
        await expect.poll(() => roles(page)).toContain('curve');
        expect(await inViewer(page, (v) => v.getMap().getZoom())).toBe(16);
        await page.mouse.move(at.x, at.y);
        await page.mouse.down();
        await page.mouse.move(at.x, at.y - 80);
        await page.mouse.up();
        await expect(status(page)).toContainText(points(13));
        await tool(page, 'undo').click();
        await expect.poll(() => routeCoordinates(page)).toEqual(original);
    });

    test('Move route takes the whole line from its middle, cancels and undoes as one step', async ({ page }) => {
        const at = await segment(page);
        const before = await routeCoordinates(page);
        await tool(page, 'tool-translate').click();
        await expect(tool(page, 'readout')).toHaveCount(0);
        await expect(tool(page, 'snap')).toHaveCount(0);
        await expect(tool(page, 'route-menu')).toBeEnabled();
        const drag = async () => {
            await page.mouse.move(at.x, at.y);
            await page.mouse.down();
            await page.mouse.move(at.x + 25, at.y - 44, { steps: 4 });
        };
        await drag();
        await expect(tool(page, 'cancel')).toBeVisible();
        await page.keyboard.press('Escape');
        await page.mouse.up();
        expect(await routeCoordinates(page)).toEqual(before);
        await drag();
        await page.mouse.up();
        await expect(announcement(page)).toContainText('Endret 2 punkter');
        await expect.poll(() => routeCoordinates(page)).not.toEqual(before);
        await tool(page, 'undo').click();
        await expect.poll(() => routeCoordinates(page)).toEqual(before);
        await page.keyboard.press('Escape');
        await expect(tool(page, 'tool-select')).toHaveAttribute('aria-pressed', 'true');
        await page.mouse.click(at.x + 96, at.y);
        await expect(tool(page, 'point-number')).toHaveText('Punkt 2 av 2');
    });

    test('only the map offers point actions and history explains itself on hover and keyboard focus', async ({
        page,
        browserName,
    }) => {
        const at = await segment(page);
        await page.mouse.click(at.x - 96, at.y);
        const panel = tool(page, 'toolbar');
        await expect(panel.locator('.shape-actions, .edits, .point-parts, .pick-end')).toHaveCount(0);
        await expect(tool(page, 'point-number')).toHaveText('Punkt 1 av 2');
        await expect(tool(page, 'nudge-east')).toBeVisible();
        await expect(tool(page, 'side').locator('[data-edit="delete"]')).toBeVisible();
        for (const [id, name] of [
            ['undo', 'Angre'],
            ['redo', 'Gjør om'],
        ] as const) {
            const button = tool(page, id);
            await button.hover();
            const label = button.locator('.label');
            await expect(label).toHaveText(name);
            await expect(label).toHaveCSS('opacity', '1');
            await expect(label).toBeInViewport();
            expect((await label.boundingBox())!.width).toBeGreaterThan(40);
            await page.mouse.move(2, 2);
            await expect(label).toHaveCSS('opacity', '0');
        }
        // WCAG 1.4.13: the pointer can go over to the words and rest there, and to press them is not to press the button.
        const undo = tool(page, 'undo');
        const name = undo.locator('.label');
        const words = async () => {
            const box = (await name.boundingBox())!;
            return [box.x + box.width / 2, box.y + box.height / 2] as const;
        };
        await undo.hover();
        await page.mouse.move(...(await words()), { steps: 12 });
        await page.mouse.down();
        await page.mouse.up();
        await expect(name).toHaveCSS('opacity', '1');
        await expect(tool(page, 'redo')).toBeDisabled();
        // Escape closes it where the pointer is, and it is back when the pointer is.
        await page.keyboard.press('Escape');
        await expect(name).toHaveCSS('opacity', '0');
        await page.mouse.move(2, 2);
        await undo.hover();
        await expect(name).toHaveCSS('opacity', '1');
        await page.mouse.move(2, 2);

        await tool(page, 'undo').focus();
        await page.keyboard.press(browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab');
        await expect(tool(page, 'clear')).toBeFocused();
        await expect(tool(page, 'clear')).toHaveText('Tøm rute');
        await expect(tool(page, 'clear').locator('.label')).toHaveCSS('opacity', '1');
        await page.keyboard.press('Escape');
        await expect(tool(page, 'clear').locator('.label')).toHaveCSS('opacity', '0');
        await expect(tool(page, 'clear')).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(status(page)).toContainText(points(0));
        await expect(tool(page, 'undo')).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(status(page)).toContainText(points(2));
    });

    test('the name of an arrow never lies over another button', async ({ page }) => {
        const at = await segment(page);
        // The bubble is a part of its button, so a press in the middle of a button it lies over meets that one.
        const covered = (id: string) =>
            tool(page, 'toolbar').evaluate(
                (panel, id) =>
                    [...panel.querySelectorAll<HTMLElement>('button')]
                        .filter((button) => {
                            const { x, y, width, height } = button.getBoundingClientRect();
                            const top = document.elementFromPoint(x + width / 2, y + height / 2);
                            return button.dataset.edit !== id && !!top?.closest(`[data-edit="${id}"]`);
                        })
                        .map((button) => button.dataset.edit),
                id,
            );
        const check = async (ids: string[]) => {
            for (const id of ids) {
                const button = tool(page, id);
                await button.scrollIntoViewIfNeeded();
                await button.hover();
                await expect
                    .poll(() => button.evaluate((one) => getComputedStyle(one, '::after').opacity), { message: id })
                    .toBe('1');
                expect(await covered(id), id).toEqual([]);
            }
        };
        const ways = ['west', 'north', 'south', 'east'];
        await page.mouse.click(at.x - 96, at.y);
        await check([...ways.map((way) => `nudge-${way}`), 'previous', 'next']);
        await tool(page, 'tool-draw').click();
        await check(ways.map((way) => `draw-${way}`));
    });

    test('left toolbar edits in place, switches from split to merge and fits a shorter map', async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 930 });
        const at = await segment(page);
        await page.mouse.click(at.x - 96, at.y);
        const side = tool(page, 'side');
        await expect(side).toBeVisible();
        await expect(side.getByRole('button')).toHaveCount(9);
        await tool(page, 'more').click();
        await expect(side).toHaveAttribute('inert', '');
        await tool(page, 'more').click();
        await expect(tool(page, 'more')).toHaveAttribute('aria-expanded', 'true');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(tool(page, 'trim-start')).toBeDisabled();
        await expect(tool(page, 'connect')).toBeDisabled();
        await tool(page, 'insert').click();
        await expect(status(page)).toContainText(points(3));
        await tool(page, 'curve').click();
        await expect(tool(page, 'curve')).toHaveAttribute('aria-pressed', 'true');
        await tool(page, 'curve').click();
        await expect(tool(page, 'curve')).toHaveAttribute('aria-pressed', 'false');
        await tool(page, 'split').focus();
        await page.keyboard.press('Enter');
        await expect(graph(page).locator('[data-break]')).toHaveCount(1);
        await expect(tool(page, 'tool-select')).toBeFocused();
        await tool(page, 'merge').click();
        await expect(graph(page).locator('[data-break]')).toHaveCount(0);
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        for (const [width, height] of [
            [1440, 930],
            [1280, 680],
            [390, 844],
            [360, 640],
            [800, 360],
        ] as const) {
            await page.setViewportSize({ width, height });
            await expect
                .poll(
                    () =>
                        side.evaluate((el) => {
                            const map = el.closest('[data-map="host"]')!.getBoundingClientRect();
                            const buttons = Array.from(el.querySelectorAll('button'));
                            return buttons.every((button) => {
                                const b = button.getBoundingClientRect();
                                return (
                                    b.left >= map.left &&
                                    b.right <= map.right &&
                                    b.top >= map.top &&
                                    b.bottom <= map.bottom &&
                                    b.width >= 44 &&
                                    b.height >= 44 &&
                                    button.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
                                );
                            });
                        }),
                    { message: `all controls accessible at ${width} × ${height}` },
                )
                .toBe(true);
        }
    });

    /** Two parallel lines drawn in opposite directions, with a known gap between them. */
    async function twoStrokes(page: Page) {
        const at = await segment(page);
        await tool(page, 'tool-draw').click();
        await tool(page, 'draw-break').click();
        await page.mouse.click(at.x + 108, at.y - 92);
        await expect(status(page)).toContainText(points(3));
        await page.mouse.click(at.x - 90, at.y - 92);
        await expect(status(page)).toContainText(points(4));
        await expect.poll(() => routeCoordinates(page)).toHaveLength(4);
        const before = await routeCoordinates(page);
        const preview = () =>
            inViewer(page, (v) =>
                v
                    .getMap()
                    .getSource('trip-edit')
                    .serialize()
                    .data.features.some((f: { properties: { kind?: string } }) => f.properties.kind === 'preview'),
            );
        return { at, before, preview };
    }

    test('Freehand joins two clicked ends, previews only valid pairs and cancels without leaving the tool', async ({
        page,
    }) => {
        const { at, before, preview } = await twoStrokes(page);
        const first = () => page.mouse.click(at.x + 96, at.y);
        const freehand = tool(page, 'tool-freehand');
        await freehand.click();
        await expect(freehand).not.toHaveAttribute('aria-busy', 'true');
        await expect.poll(() => roles(page)).not.toContain('selected');
        await first();
        await expect.poll(() => roles(page)).toContain('selected');
        await expect(page.locator('.stroke-end:not([inert])')).toHaveCount(0);
        await expect(tool(page, 'tip')).toContainText('Velg et endepunkt');
        await page.mouse.move(at.x - 96, at.y);
        await expect.poll(preview).toBe(false);
        await page.mouse.move(at.x - 90, at.y - 92);
        await expect.poll(preview).toBe(true);
        await expect.poll(() => routesOnMap(page)).toHaveLength(2);
        await page.keyboard.down('Alt');
        await expect.poll(preview).toBe(false);
        await page.keyboard.up('Alt');
        await expect.poll(preview).toBe(true);
        await page.keyboard.press('Escape');
        await expect.poll(preview).toBe(false);
        await expect.poll(() => roles(page)).not.toContain('selected');
        await expect(freehand).toHaveAttribute('aria-pressed', 'true');
        await first();
        await page.mouse.click(at.x - 90, at.y - 92);
        await expect.poll(() => routesOnMap(page)).toEqual([[before[0], before[1], before[3], before[2]]]);
        await expect.poll(preview).toBe(false);
        await expect(graph(page).locator('[data-break]')).toHaveCount(0);
        await tool(page, 'undo').click();
        await expect.poll(() => routesOnMap(page)).toEqual([before.slice(0, 2), before.slice(2)]);
        await expect(graph(page).locator('[data-break]')).toHaveCount(1);

        // A drag from the second end extends that line instead of joining the pair.
        await first();
        await page.mouse.move(at.x - 90, at.y - 92);
        await page.mouse.down();
        await page.mouse.move(at.x - 165, at.y - 65, { steps: 16 });
        await page.mouse.up();
        await expect.poll(async () => (await routesOnMap(page))[1]?.length).toBeGreaterThan(2);
        const extended = await routesOnMap(page);
        expect(extended[0]).toEqual(before.slice(0, 2));
        expect(extended[1]!.slice(0, 2)).toEqual(before.slice(2));
        await expect.poll(() => roles(page)).not.toContain('selected');
    });

    test('Freehand draws a bridge, snaps to the far end and undoes the entire bend', async ({ page }) => {
        const { at, before, preview } = await twoStrokes(page);
        const freehand = tool(page, 'tool-freehand');
        const hint = page.locator('.stroke-end:not([inert])');
        await freehand.click();
        await expect(freehand).not.toHaveAttribute('aria-busy', 'true');
        const bridge = async () => {
            await page.mouse.move(at.x + 96, at.y);
            await page.mouse.down();
            await page.mouse.move(at.x + 170, at.y - 45, { steps: 14 });
            await expect(hint).toHaveCount(0);
            await page.mouse.move(at.x + 112, at.y - 90, { steps: 14 });
            await expect(hint).toBeVisible();
            await expect.poll(preview).toBe(false);
            await expect.poll(() => routesOnMap(page)).toHaveLength(2);
        };
        await bridge();
        await page.mouse.up();
        await expect.poll(() => routesOnMap(page)).toHaveLength(1);
        const [joined] = await routesOnMap(page);
        expect(joined!.slice(0, 2)).toEqual(before.slice(0, 2));
        expect(joined!.slice(-2)).toEqual(before.slice(2));
        const [lon, lat] = joined![Math.floor(joined!.length / 2)]!;
        const middle = await pixelOf(page, { lon: lon!, lat: lat! });
        expect(middle.x).toBeGreaterThan(at.x + 145);
        for (const [i, x, y] of [
            [2, 96, 0],
            [joined!.length - 3, 108, -92],
        ] as const) {
            const [lon, lat] = joined![i]!;
            const near = await pixelOf(page, { lon: lon!, lat: lat! });
            expect(Math.hypot(near.x - at.x - x, near.y - at.y - y)).toBeGreaterThan(9);
        }
        await expect(graph(page).locator('[data-break]')).toHaveCount(0);
        await tool(page, 'undo').click();
        await expect.poll(() => routesOnMap(page)).toEqual([before.slice(0, 2), before.slice(2)]);
        await tool(page, 'redo').click();
        await expect.poll(() => routesOnMap(page)).toEqual([joined]);
        await tool(page, 'undo').click();
        await expect.poll(() => routesOnMap(page)).toHaveLength(2);
        await bridge();
        await page.keyboard.down('Alt');
        await expect(hint).toHaveCount(0);
        await page.mouse.up();
        await page.keyboard.up('Alt');
        await expect.poll(async () => (await routesOnMap(page))[0]?.length).toBeGreaterThan(2);
        expect((await routesOnMap(page))[1]).toEqual(before.slice(2));
        await tool(page, 'undo').click();
        await expect.poll(() => routesOnMap(page)).toEqual([before.slice(0, 2), before.slice(2)]);
        await bridge();
        await page.keyboard.press('Escape');
        await page.mouse.up();
        await expect(hint).toHaveCount(0);
        await expect.poll(() => routesOnMap(page)).toEqual([before.slice(0, 2), before.slice(2)]);
    });

    test.describe('touch input', () => {
        test.use({ hasTouch: true });
        test('Freehand bridges by touch in reverse order without requiring a hover', async ({ page, browserName }) => {
            test.skip(browserName !== 'chromium', 'Touch drags use the Chromium protocol.');
            const { at, before } = await twoStrokes(page);
            const freehand = tool(page, 'tool-freehand');
            await freehand.tap();
            await expect(freehand).not.toHaveAttribute('aria-busy', 'true');
            const client = await page.context().newCDPSession(page);
            for (let i = 0; i <= 24; i++) {
                await client.send('Input.dispatchTouchEvent', {
                    type: i === 0 ? 'touchStart' : 'touchMove',
                    touchPoints: [
                        { x: at.x - 90 + 7.5 * i, y: at.y - 92 + 4 * i - 40 * Math.sin((i * Math.PI) / 24), id: 1 },
                    ],
                });
            }
            await expect(page.locator('.stroke-end:not([inert])')).toBeVisible();
            await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            await expect.poll(() => routesOnMap(page)).toHaveLength(1);
            const [joined] = await routesOnMap(page);
            expect(joined!.length).toBeGreaterThan(5);
            expect(joined!.slice(0, 2)).toEqual(before.slice(0, 2));
            expect(joined!.slice(-2)).toEqual([before[3], before[2]]);
            await tool(page, 'undo').tap();
            await expect.poll(() => routesOnMap(page)).toEqual([before.slice(0, 2), before.slice(2)]);
        });

        test('Freehand joins two tapped ends without hover', async ({ page }) => {
            const { at, before } = await twoStrokes(page);
            const freehand = tool(page, 'tool-freehand');
            await freehand.tap();
            await expect(freehand).not.toHaveAttribute('aria-busy', 'true');
            await page.touchscreen.tap(at.x + 96, at.y);
            await expect.poll(() => roles(page)).toContain('selected');
            await page.touchscreen.tap(at.x - 90, at.y - 92);
            await expect.poll(() => routesOnMap(page)).toEqual([[before[0], before[1], before[3], before[2]]]);
        });
    });

    test('connect two loose ends with a preview and undo the entire join', async ({ page }) => {
        const { at, before, preview } = await twoStrokes(page);
        await tool(page, 'tool-select').click();
        await page.mouse.click(at.x + 96, at.y);
        await tool(page, 'connect').click();
        await page.mouse.click(at.x - 90, at.y - 92);
        await expect(tool(page, 'connect')).toBeVisible();
        await expect.poll(preview).toBe(true);
        await expect(graph(page).locator('[data-break]')).toHaveCount(1);
        await tool(page, 'connect').click();
        await expect.poll(() => routeCoordinates(page)).toEqual([before[0], before[1], before[3], before[2]]);
        await expect.poll(preview).toBe(false);
        await expect(graph(page).locator('[data-break]')).toHaveCount(0);
        await tool(page, 'undo').click();
        await expect.poll(() => routeCoordinates(page)).toEqual(before);
        await expect(graph(page).locator('[data-break]')).toHaveCount(1);
        await page.mouse.click(at.x + 96, at.y);
        await tool(page, 'connect').click();
        await page.mouse.click(at.x - 90, at.y - 92);
        await expect.poll(preview).toBe(true);
        await tool(page, 'connect').click();
        await expect(graph(page).locator('[data-break]')).toHaveCount(0);
    });

    test('box-select the two peaks, smooth or delete them and undo with no break', async ({ page }) => {
        const at = await segment(page);
        const camera = () => inViewer(page, (v) => v.getMap().getCenter().toArray());
        const centre = await camera();
        await tool(page, 'tool-draw').click();
        for (const [i, dx, dy] of [
            [3, 65, -82],
            [4, -40, -80],
            [5, -120, 0],
        ] as const) {
            await page.mouse.click(at.x + dx, at.y + dy);
            await expect(status(page)).toContainText(points(i));
        }
        await tool(page, 'tool-select').click();
        const original = await routeCoordinates(page);
        const box = async () => {
            await page.mouse.move(at.x - 70, at.y - 108);
            await page.mouse.down();
            await page.mouse.move(at.x + 92, at.y - 44, { steps: 5 });
            await expect(page.locator('.selection-box')).toBeVisible();
        };
        await box();
        await page.keyboard.press('Escape');
        await page.mouse.up();
        await expect(tool(page, 'point-number')).toHaveText('Punkt 5 av 5');
        await box();
        await page.mouse.up();
        await expect(tool(page, 'selection-count')).toContainText('2 valgt');
        await expect(tool(page, 'trim-start')).toBeDisabled();
        // A drawing starts without a line. Its first line must leave the handles fully visible.
        const layers = await inViewer(page, (v) =>
            v
                .getMap()
                .getStyle()
                .layers.map(({ id }: { id: string }) => id),
        );
        expect(layers.indexOf('trip-edit-handles')).toBeGreaterThan(layers.indexOf('kart3d-route-line'));
        await page.keyboard.down('Shift');
        await page.mouse.move(at.x - 16, at.y - 30);
        await page.mouse.down();
        await page.mouse.move(at.x + 113, at.y + 27, { steps: 5 });
        await page.mouse.up();
        await page.keyboard.up('Shift');
        await expect(tool(page, 'selection-count')).toContainText('3 valgt');
        await box();
        await page.mouse.up();
        await expect(tool(page, 'selection-count')).toContainText('2 valgt');
        expect(await camera()).toEqual(centre);
        await tool(page, 'smooth').click();
        await expect.poll(() => routeCoordinates(page)).not.toEqual(original);
        await tool(page, 'undo').click();
        await expect.poll(() => routeCoordinates(page)).toEqual(original);
        await box();
        await page.mouse.up();
        await page.keyboard.press('Backspace');
        await expect(announcement(page)).toContainText('Slettet 2 punkter');
        await expect.poll(() => routeCoordinates(page)).toEqual([original[0], original[1], original[4]]);
        expect(
            await inViewer(
                page,
                (v) => v.getMap().getSource('kart3d-route').serialize().data.features[0].geometry.coordinates.length,
            ),
        ).toBe(1);
        await tool(page, 'undo').click();
        await expect.poll(() => routeCoordinates(page)).toEqual(original);
        await page.keyboard.down('Space');
        await page.mouse.move(at.x - 70, at.y - 108);
        await page.mouse.down();
        await page.mouse.move(at.x + 92, at.y - 44, { steps: 5 });
        await page.mouse.up();
        await page.keyboard.up('Space');
        await expect.poll(camera).not.toEqual(centre);
        await expect(page.locator('.selection-box')).toHaveCount(0);
    });

    test('a multi-selection moves together and one undo restores the line', async ({ page }) => {
        const at = await segment(page);
        const original = await routeCoordinates(page);
        await page.keyboard.down('Control');
        await page.mouse.click(at.x - 96, at.y);
        await page.keyboard.up('Control');
        await expect(tool(page, 'selection-count')).toContainText('2');
        await page.mouse.move(at.x + 96, at.y);
        await page.mouse.down();
        await page.mouse.move(at.x + 100, at.y - 45);
        await page.mouse.up();
        await expect(announcement(page)).toContainText('Endret 2 punkter');
        await expect.poll(() => routeCoordinates(page)).not.toEqual(original);
        await tool(page, 'undo').click();
        await expect.poll(() => routeCoordinates(page)).toEqual(original);
    });

    test('loads Terra Draw only on request, draws one stroke and undoes the entire stroke', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        const scripts: string[] = [];
        page.on('request', (r) => {
            if (r.resourceType() === 'script' && r.url().includes('/freehand-')) scripts.push(r.url());
        });
        await startDrawing(page);
        const place = walkedPlaces(1)[0]!;
        await viewOver(page, place, 16);
        const at = await pixelOf(page, place);
        expect(scripts).toHaveLength(0);
        await tool(page, 'tool-freehand').click();
        await expect(tool(page, 'tool-freehand')).not.toHaveAttribute('aria-busy', 'true');
        await expect(tool(page, 'tool-freehand')).toHaveAttribute('aria-pressed', 'true');
        expect(scripts).toHaveLength(1);
        await page.mouse.move(at.x - 120, at.y);
        await page.mouse.down();
        await page.mouse.move(at.x, at.y - 55, { steps: 10 });
        await page.mouse.move(at.x + 100, at.y + 10, { steps: 10 });
        await page.mouse.up();
        await expect(tool(page, 'undo')).toBeEnabled();
        await expect.poll(async () => (await routeCoordinates(page)).length).toBeGreaterThan(2);
        await tool(page, 'tool-select').click();
        await tool(page, 'undo').click();
        await expect(status(page)).toContainText(points(0));
        expect(without(problems)).toEqual([]);
    });

    test('a box removes just the crest of a freehand stroke in map-only mode', async ({ page }) => {
        await startDrawing(page);
        const place = walkedPlaces(1)[0]!;
        await viewOver(page, place, 16);
        await mapOnly(page);
        await tool(page, 'tool-freehand').click();
        await expect(tool(page, 'tool-freehand')).not.toHaveAttribute('aria-busy', 'true');
        const at = await pixelOf(page, place);
        await page.mouse.move(at.x - 140, at.y);
        await page.mouse.down();
        await page.mouse.move(at.x, at.y - 90, { steps: 16 });
        await page.mouse.move(at.x + 140, at.y, { steps: 16 });
        await page.mouse.up();
        await expect(tool(page, 'map-undo')).toBeEnabled();
        await tool(page, 'tool-select').click();
        const before = await routeCoordinates(page);
        await page.mouse.move(at.x - 100, at.y - 130);
        await page.mouse.down();
        await page.mouse.move(at.x + 100, at.y - 51, { steps: 6 });
        await page.mouse.up();
        await expect(tool(page, 'smooth')).toBeVisible();
        await tool(page, 'delete-selected').click();
        await expect.poll(async () => (await routeCoordinates(page)).length).toBeLessThan(before.length - 1);
        const after = await routeCoordinates(page);
        expect(after[0]).toEqual(before[0]);
        expect(after.at(-1)).toEqual(before.at(-1));
        await tool(page, 'map-undo').click();
        await expect.poll(() => routeCoordinates(page)).toEqual(before);
    });

    test('Freehand continues from either end, leaves the middle alone and lets Alt draw separately', async ({
        page,
    }) => {
        await startDrawing(page);
        const place = walkedPlaces(1)[0]!;
        await viewOver(page, place, 16);
        const at = await pixelOf(page, place);
        await tool(page, 'tool-freehand').click();
        await expect(tool(page, 'tool-freehand')).not.toHaveAttribute('aria-busy', 'true');
        const hint = page.locator('.stroke-end:not([inert])');
        const strokeTo = async (x: number, y: number) => {
            await page.mouse.down();
            await page.mouse.move(x, y, { steps: 24 });
            await page.mouse.up();
            await expect(tool(page, 'tool-freehand')).not.toHaveAttribute('aria-busy', 'true');
        };
        await page.mouse.move(at.x - 100, at.y);
        await strokeTo(at.x + 100, at.y);
        await expect.poll(async () => (await routesOnMap(page)).length).toBe(1);
        const [initial] = await routesOnMap(page);
        await page.mouse.move(at.x, at.y);
        await expect(hint).toHaveCount(0);
        for (const start of [false, true]) {
            const [lon, lat] = initial!.at(start ? 0 : -1)!;
            const tip = await pixelOf(page, { lon: lon!, lat: lat! });
            await page.mouse.move(tip.x + 4, tip.y + 2);
            await expect(hint).toBeVisible();
            await page.keyboard.down('Alt');
            await expect(hint).toHaveCount(0);
            await page.keyboard.up('Alt');
            await expect(hint).toBeVisible();
            await strokeTo(tip.x, tip.y - 95);
            await expect.poll(async () => (await routesOnMap(page))[0]?.length).toBeGreaterThan(initial!.length);
            const extended = await routesOnMap(page);
            expect(extended).toHaveLength(1);
            const line = extended[0]!;
            expect(start ? line.slice(-initial!.length) : line.slice(0, initial!.length)).toEqual(initial);
            const next = line.at(start ? -initial!.length - 1 : initial!.length)!;
            const joined = await pixelOf(page, { lon: next[0]!, lat: next[1]! });
            expect(joined.y).toBeLessThan(tip.y - 5);
            await tool(page, 'undo').click();
            await expect.poll(() => routesOnMap(page)).toEqual([initial]);
        }
        const [lon, lat] = initial!.at(-1)!;
        const tip = await pixelOf(page, { lon: lon!, lat: lat! });
        await page.mouse.move(tip.x, tip.y);
        await page.keyboard.down('Alt');
        await strokeTo(tip.x + 80, tip.y + 50);
        await page.keyboard.up('Alt');
        await expect.poll(async () => (await routesOnMap(page)).length).toBe(2);
        await tool(page, 'tool-pan').click();
        await expect(page.locator('.stroke-end')).toHaveCount(0);
    });

    test('two freehand strokes stay independent. Right-click selects one for copy, paste and delete', async ({
        page,
    }) => {
        await startDrawing(page);
        const place = walkedPlaces(1)[0]!;
        await viewOver(page, place, 16);
        await tool(page, 'tool-freehand').click();
        await expect(tool(page, 'tool-freehand')).not.toHaveAttribute('aria-busy', 'true');
        const routes = () => routesOnMap(page);
        for (const [i, y] of [-60, 60].entries()) {
            const at = await pixelOf(page, place);
            await page.mouse.move(at.x - 110, at.y + y);
            await page.mouse.down();
            await page.mouse.move(at.x + 110, at.y + y, { steps: 16 });
            await page.mouse.up();
            await expect.poll(async () => (await routes()).length).toBe(i + 1);
        }
        const before = await routes();
        await tool(page, 'tool-translate').click();
        const [lon, lat] = before[0]![2]!;
        const hit = await pixelOf(page, { lon: lon!, lat: lat! });
        await page.mouse.click(hit.x, hit.y, { button: 'right' });
        await expect(tool(page, 'route-number')).toHaveText('Rute 1 av 2');
        await expect(tool(page, 'route-paste')).toBeDisabled();
        await tool(page, 'route-copy').click();
        await tool(page, 'route-paste').click();
        await expect.poll(async () => (await routes()).length).toBe(3);
        const pasted = await routes();
        expect(pasted.slice(0, 2)).toEqual(before);
        expect(pasted[2]).toHaveLength(before[0]!.length);
        expect(pasted[2]).not.toEqual(before[0]);
        await tool(page, 'route-menu').click();
        await expect(tool(page, 'route-number')).toHaveText('Rute 3 av 3');
        await tool(page, 'route-previous').click();
        await expect(tool(page, 'route-number')).toHaveText('Rute 2 av 3');
        await tool(page, 'route-delete').click();
        await expect.poll(routes).toEqual([before[0], pasted[2]]);
        await tool(page, 'undo').click();
        await expect.poll(routes).toEqual(pasted);
        await tool(page, 'undo').click();
        await expect.poll(routes).toEqual(before);
        await page.mouse.click(hit.x, hit.y, { button: 'right' });
        await tool(page, 'route-delete').click();
        await expect.poll(routes).toEqual([before[1]]);
    });

    test('the fullscreen map keeps its editing tools, history and command search', async ({ page }) => {
        await segment(page);
        const full = page.locator('.kart3d-fullscreen');
        const host = page.locator('[data-map="host"]');
        const expanded = () =>
            host.evaluate(
                (el) => el === document.fullscreenElement || el.classList.contains('kart3d-fullscreen-fallback'),
            );
        await full.click();
        await expect.poll(expanded).toBe(true);
        await expect(host.locator('[data-edit="dock"]')).toBeInViewport({ timeout: 2500 });
        await tool(page, 'tool-translate').click();
        await tool(page, 'map-undo').click();
        await expect(status(page)).toContainText(points(1));
        await tool(page, 'map-redo').click();
        await expect(status(page)).toContainText(points(2));
        await tool(page, 'route-menu').click();
        await expect(tool(page, 'route-delete')).toBeInViewport();
        await tool(page, 'route-delete').click();
        await expect(status(page)).toContainText(points(0));
        await tool(page, 'map-undo').click();
        await expect(status(page)).toContainText(points(2));
        await tool(page, 'map-clear').click();
        await expect(status(page)).toContainText(points(0));
        await expect(tool(page, 'map-clear')).toBeDisabled();
        await tool(page, 'map-undo').click();
        await expect(status(page)).toContainText(points(2));
        await expect(tool(page, 'side')).toBeInViewport({ ratio: 1 });
        await tool(page, 'search').click();
        await expect(page.getByRole('searchbox')).toBeFocused();
        // WebKit reserves Escape for leaving fullscreen. Use the dialog's own close control.
        await page.getByRole('button', { name: 'Lukk', exact: true }).click();
        await expect(page.getByRole('searchbox')).toBeHidden();
        await expect.poll(expanded).toBe(true);
        await full.click();
        await expect.poll(expanded).toBe(false);
        await expect(tool(page, 'map-undo')).toBeHidden();
        await expect(tool(page, 'dock')).toHaveCount(1);
        await tool(page, 'tool-select').click();
    });

    test('search opens from the keyboard, selects a tool and map only has a way back', async ({ page }) => {
        await startDrawing(page);
        await page.keyboard.press('Control+k');
        const input = page.getByRole('searchbox');
        await expect(input).toBeFocused();
        await input.fill('Velg punkt');
        await input.press('Enter');
        await expect(tool(page, 'tool-select')).toHaveAttribute('aria-pressed', 'true');
        await mapOnly(page);
        await expect(tool(page, 'toolbar')).not.toBeVisible();
        await tool(page, 'panels').click();
        await expect(tool(page, 'toolbar')).toBeVisible();
        await expect(tool(page, 'panels')).toHaveCount(0);
    });
});
