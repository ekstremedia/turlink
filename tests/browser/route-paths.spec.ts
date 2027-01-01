// The marked routes as paths on the live map (`docs/route-catalogue.md`, "Map tiles") in the BUILT app with the real
// MapLibre: that they are drawn from tiles, asked for without cookie or referrer, named under the pointer, pressed,
// brought forward, and kept over another base map, in 3D and after a lost graphics context. The catalogue is a stub
// with made-up routes, and so are the tiles, encoded here (`path-tiles.ts`); the server's own are
// `tests/route_map.rs`'s. What the finder does with its list is `route-finder.spec.ts`'s.
import { expect, test, type BrowserContext, type Locator, type Page, type Request } from '@playwright/test';
import { readFileSync } from 'node:fs';
import walkers from '../fixtures/api/walker-map.json' with { type: 'json' };
import walker from '../fixtures/api/walker-preview.json' with { type: 'json' };
import { axeViolations } from './accessibility';
import { steadyGeolocation } from './geolocation';
import { notice, uuid } from './outings-support';
import { pathTile } from './path-tiles';
import { ESRI_HOST, jumpTo, liveLayers, liveMapReady, restoreLiveMap, stubImagery, watchForProblems } from './support';
import { weather } from './weather-support';

const HERE = { latitude: 61.6365, longitude: 8.3135, accuracy: 12 };
test.use({ permissions: ['geolocation'], geolocation: HERE });
test.beforeEach(({ context }) => steadyGeolocation(context));

const nb = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;

interface Made {
    id: string;
    /** As the source writes it. */
    name: string;
    listed: boolean;
    line: Array<[number, number]>;
}

/** A made-up route that runs east at `lat`, north of the position or south of it. */
const east = (lat: number): Array<[number, number]> => [
    [8.3, lat],
    [8.33, lat],
];
const A: Made = { id: uuid(1), name: 'Prøvestien', listed: true, line: east(61.6395) };
/** In no list, and its source writes its name with underscores. */
const B: Made = { id: uuid(2), name: 'Gamle_eksempel_vegen', listed: false, line: east(61.638) };
const C: Made = { id: uuid(3), name: 'Testløypa', listed: true, line: east(61.6345) };
const MADE = [A, B, C];
/** Where each is pointed at: clear of the position's own marker. */
const spotOn = (route: Made): [number, number] => [8.3235, route.line[0]![1]];

const boundsOf = (line: Array<[number, number]>) => [
    Math.min(...line.map(([lon]) => lon)),
    Math.min(...line.map(([, lat]) => lat)),
    Math.max(...line.map(([lon]) => lon)),
    Math.max(...line.map(([, lat]) => lat)),
];
const summary = (route: Made, bounds = boundsOf(route.line)) => ({
    kind: 'route',
    id: route.id,
    label: 'named',
    name: route.name,
    activity: 'walking',
    special_types: [],
    grade_state: 'graded',
    grade: 'easy',
    shape: 'line',
    sections: 1,
    length_m: 1600,
    bounds,
    follow: false,
    follow_reason: 'catalogue.follow.too_long',
});
const row = (route: Made, bounds?: number[]) => ({
    ...summary(route, bounds),
    starts_inside: true,
    marker: route.line[0],
    part: 0,
    drawing: [[0, 120, 240, 120]],
});

interface Asked {
    /** Every request for a tile. */
    tiles: Request[];
    previews: string[];
    searches: number;
    /** The publication's token, as `routes/map` says it now. */
    token: string;
}

async function catalogue(context: BrowserContext, rows = [row(A), row(C)], tiled = MADE): Promise<Asked> {
    const asked: Asked = { tiles: [], previews: [], searches: 0, token: 'first' };
    // On the context, so that what the map's worker fetches is answered too.
    await context.route('**/api/routes/**', async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/api/routes/walkers') return route.fulfill({ json: { routes: [] } });
        if (pathname.endsWith('/reports')) return route.fulfill({ json: { reports: [] } });
        if (pathname.endsWith('/photos')) return route.fulfill({ json: { photos: [] } });
        if (pathname === '/api/routes/search') {
            asked.searches++;
            return route.fulfill({ json: { revision: '7', results: rows, notice } });
        }
        if (pathname === '/api/routes/map')
            return route.fulfill({
                json: { tiles: `/api/routes/map/${asked.token}/{z}/{x}/{y}`, minzoom: 6, maxzoom: 12 },
            });
        const of = /^\/api\/routes\/map\/\w+\/(\d+)\/(\d+)\/(\d+)$/.exec(pathname);
        if (of) {
            asked.tiles.push(route.request());
            const body = pathTile(tiled, +of[1]!, +of[2]!, +of[3]!);
            return body
                ? route.fulfill({ body, contentType: 'application/vnd.mapbox-vector-tile' })
                : route.fulfill({ status: 204 });
        }
        const id = pathname.split('/').at(pathname.endsWith('/line') ? -2 : -1)!;
        const made = MADE.find((one) => one.id === id)!;
        if (pathname.endsWith('/line'))
            return route.fulfill({ json: { revision: '7', id, exact: true, lines: [made.line], notice } });
        asked.previews.push(id);
        const bounds = rows.find((one) => one.id === id)?.bounds;
        return route.fulfill({
            json: {
                revision: '7',
                result: summary(made, bounds),
                preview: { lines: [made.line], partial: false },
                notice,
            },
        });
    });
    return asked;
}

/** Runs `read` on the live map in the page. */
const onMap = async <T>(page: Page, read: (map: any, argument: any) => T, argument?: unknown): Promise<Awaited<T>> => {
    const map = await page.evaluateHandle(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        return host[Symbol.for('turlink.live-map')].map as any;
    });
    return (await map.evaluate(read, argument)) as Awaited<T>;
};

/** The routes the map draws in the layer of all paths. */
const drawn = (page: Page) =>
    onMap(page, (map) =>
        map.getLayer('found-routes')
            ? [
                  ...new Set(
                      map.queryRenderedFeatures({ layers: ['found-routes'] }).map((one: any) => one.properties.route),
                  ),
              ].sort((a, b) => String(a).localeCompare(String(b)))
            : [],
    ) as Promise<string[]>;
const ALL = MADE.map((route) => route.id);

/** The routes the set that is in front shows. */
const inFront = (page: Page) =>
    onMap(page, (map) => {
        const at = [0, 1].find((set) => map.getPaintProperty(`found-front-${set}`, 'line-layer-opacity') === 1);
        if (at === undefined) return [];
        const shown = map
            .queryRenderedFeatures({ layers: [`found-front-${at}`] })
            .filter((one: any) => one.state[`front${at}`]);
        return [...new Set(shown.map((one: any) => one.properties.route))];
    }) as Promise<string[]>;

/** Where a place of the map stands in the window. */
const onScreen = async (page: Page, place: [number, number]) =>
    onMap(
        page,
        (map, at) => {
            const { x, y } = map.project(at);
            const box = map.getCanvas().getBoundingClientRect();
            return { x: box.x + x, y: box.y + y };
        },
        place,
    );

const camera = (page: Page) =>
    onMap(page, (map) => {
        const { lng, lat } = map.getCenter();
        return [lng, lat, map.getZoom()].map((value: number) => Number(value.toFixed(5)));
    });

/** The frames the map draws in a while: none, when it is at rest. */
const framesInAWhile = (page: Page) =>
    onMap(
        page,
        (map) =>
            new Promise<number>((done) => {
                let frames = 0;
                const count = () => frames++;
                map.on('render', count);
                setTimeout(() => {
                    map.off('render', count);
                    done(frames);
                }, 700);
            }),
    );

/** The finder open, the map over the made-up routes, and their paths drawn. */
async function open(page: Page) {
    await page.goto('/kart#find');
    await liveMapReady(page);
    await expect(page.getByTestId(`route-row-${A.id}`)).toBeVisible();
    await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 14);
    await expect.poll(() => drawn(page)).toEqual(ALL);
}

async function pointAt(page: Page, route: Made) {
    const { x, y } = await onScreen(page, spotOn(route));
    await page.mouse.move(x, y);
}
async function press(page: Page, route: Made) {
    const { x, y } = await onScreen(page, spotOn(route));
    await page.mouse.click(x, y);
}
const label = (page: Page) => page.locator('.route-label.shown strong');
const title = (page: Page) => page.getByTestId('route-preview-title');

test('draws the routes without a list search and stops asking when the layer is off', async ({ page, context }) => {
    const asked = await catalogue(context);
    await page.goto('/kart');
    await liveMapReady(page);
    await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 14);
    await expect.poll(() => drawn(page)).toEqual(ALL);
    expect(asked.searches).toBe(0);
    await page.getByTestId('map-layers').click();
    const toggle = page.getByTestId('map-routes');
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect.poll(() => ours(page)).toEqual([]);
    const before = asked.tiles.length;
    await jumpTo(page, { lat: 61.7, lon: 8.5 }, 14);
    await expect.poll(() => framesInAWhile(page)).toBe(0);
    expect(asked.tiles.length).toBe(before);
    await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 14);
    await toggle.click();
    await expect.poll(() => drawn(page)).toEqual(ALL);
    expect(asked.searches).toBe(0);
});

test('draws the paths from their tiles, and asks for them with no cookie and no referrer', async ({
    page,
    context,
    baseURL,
}) => {
    const problems = watchForProblems(page, baseURL!);
    await context.addCookies([{ name: 'probe', value: '1', url: baseURL! }]);
    const asked = await catalogue(context);
    await open(page);

    expect(asked.tiles.length).toBeGreaterThan(0);
    for (const request of asked.tiles) {
        const headers = await request.allHeaders();
        expect([request.url(), headers.cookie, headers.referer]).toEqual([request.url(), undefined, undefined]);
    }
    // The same cookie and a referrer do go with a request that asks for neither to be left out.
    const [control] = await Promise.all([
        context.waitForEvent('request', (request) => request.url().endsWith('/map/first/9/0/0')),
        page.evaluate(() => fetch('/api/routes/map/first/9/0/0')),
    ]);
    const sent = await control.allHeaders();
    expect([sent.cookie?.includes('probe=1'), !!sent.referer]).toEqual([true, true]);

    await expect(page.getByTestId('map-credits-box')).toContainText(
        `© Kartverket (Turrutebasen, CC BY 4.0, ${nb['routes.credit.processed']})`,
    );
    expect(problems).toEqual([]);
});

test('a second tab holding the recorder lock stops even a forced refresh of known tiles', async ({ page, context }) => {
    const asked = await catalogue(context);
    await open(page);
    const other = await context.newPage();
    await other.goto('/up');
    await other.evaluate(
        () =>
            new Promise<void>((held) => {
                void navigator.locks.request('turlink-recording', () => {
                    held();
                    return new Promise<void>(() => {});
                });
            }),
    );
    const before = asked.tiles.length;
    // Ask for an uncached publication, with the existing source and its original request hook.
    const changeTiles = (version: string) =>
        onMap(
            page,
            (map, token) =>
                new Promise<void>((done) => {
                    // Cached paths can remain on screen. Wait until MapLibre actually processes a tile.
                    const loaded = (event: any) => {
                        if (event.sourceId !== 'found-routes' || !event.tile) return;
                        map.off('sourcedata', loaded);
                        done();
                    };
                    map.on('sourcedata', loaded);
                    map.getSource('found-routes').setTiles([
                        location.origin + '/api/routes/map/' + token + '/{z}/{x}/{y}',
                    ]);
                }),
            version,
        );
    await changeTiles('blocked');
    expect(asked.tiles).toHaveLength(before);
    await other.close();
    await expect
        .poll(() =>
            page.evaluate(
                async () =>
                    (await navigator.locks.query()).held?.some((lock) => lock.name === 'turlink-recording') ?? false,
            ),
        )
        .toBe(false);
    await changeTiles('resumed');
    await expect.poll(() => asked.tiles.some((tile) => tile.url().includes('/map/resumed/'))).toBe(true);
    await expect.poll(() => drawn(page)).toEqual(ALL);
    expect(asked.tiles.some((tile) => tile.url().includes('/map/blocked/'))).toBe(false);
});

for (const touch of [false, true]) {
    test.describe(touch ? 'phone' : 'desktop', () => {
        if (touch) test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
        test(`a single ${touch ? 'tap' : 'click'} opens a published walk from the map and Back returns to the map`, async ({
            page,
            context,
        }) => {
            const asked = await catalogue(context, [], []);
            const { id, revision, preview, notice } = walker;
            await context.route('**/api/routes/walkers', (route) => route.fulfill({ json: walkers }));
            await context.route(`**/api/routes/${id}`, (route) => route.fulfill({ json: walker }));
            await context.route(`**/api/routes/${id}/line?*`, (route) =>
                route.fulfill({ json: { id, revision, exact: true, lines: preview.lines, notice } }),
            );
            await page.goto('/kart#14/60.006/10.0055');
            await liveMapReady(page);
            const spot: [number, number] = [10.0055, 60.006];
            await expect
                .poll(() =>
                    onMap(
                        page,
                        (map, at) =>
                            !!map.getLayer('found-walkers') &&
                            map.queryRenderedFeatures(map.project(at), { layers: ['found-walkers'] }).length > 0,
                        spot,
                    ),
                )
                .toBe(true);
            const before = await camera(page);
            const { x, y } = await onScreen(page, spot);
            if (touch) await page.touchscreen.tap(x, y);
            else await page.mouse.click(x, y);
            await expect(page.getByTestId('route-open')).toBeVisible();
            await expect(page.getByTestId('route-card')).toHaveCount(0);
            await expect(title(page)).toHaveText(walker.result.name);
            await expect(page.getByTestId('route-author')).toContainText(walker.community.author);
            await expect(page.getByTestId('route-profile')).toBeVisible();
            await expect(page.getByTestId('route-follow')).toBeVisible();
            await expect.poll(() => camera(page)).not.toEqual(before);
            // The lowest endpoint can put its words below the dot, right above the attribution and scale.
            await expect
                .poll(() =>
                    onMap(page, (map) => {
                        const layers = ['chosen-course-text'];
                        if (map.isMoving() || !map.getLayer(layers[0])) return null;
                        const canvas = map.getCanvas().getBoundingClientRect();
                        const words = map
                            .queryRenderedFeatures({ layers })
                            .map((feature: any) => feature.properties.text);
                        const covered = ['.map-credits-line', '[data-testid="map-tools"]'].map((selector) => {
                            const box = document.querySelector(selector)!.getBoundingClientRect();
                            const area = [
                                [box.left - canvas.left, box.top - canvas.top],
                                [box.right - canvas.left, box.bottom - canvas.top],
                            ];
                            return map.queryRenderedFeatures(area, { layers }).length;
                        });
                        return [new Set(words).size, ...covered];
                    }),
                )
                .toEqual([2, 0, 0]);
            await page.goBack();
            await expect(page.getByTestId('map-finder')).toHaveCount(0);
            await expect.poll(() => camera(page)).toEqual(before);
            expect(asked.searches).toBe(0);
        });
    });
}

test('names a path under the pointer and opens it on the first press', async ({ page, context, baseURL }) => {
    const problems = watchForProblems(page, baseURL!);
    const asked = await catalogue(context);
    await open(page);
    // A map that is at rest draws no frames: ours asks for none by itself.
    await expect.poll(() => framesInAWhile(page), { timeout: 15_000 }).toBe(0);

    await pointAt(page, A);
    await expect(label(page)).toHaveText(A.name);
    await expect.poll(() => inFront(page)).toEqual([A.id]);
    await expect.poll(() => framesInAWhile(page), { timeout: 15_000 }).toBe(0);
    await pointAt(page, B);
    await expect(label(page)).toHaveText('Gamle eksempel vegen');
    await expect.poll(() => inFront(page)).toEqual([B.id]);

    const before = await camera(page);
    await press(page, A);
    await expect(page.getByTestId('route-open')).toBeVisible();
    await expect(page.getByTestId('route-card')).toHaveCount(0);
    await expect(title(page)).toHaveText(A.name);
    await expect.poll(() => asked.previews).toEqual([A.id]);
    await expect(label(page)).toBeHidden();
    await expect.poll(() => ours(page)).toContain('found-route');
    await expect.poll(() => drawn(page)).toContain(A.id);
    await expect.poll(() => camera(page)).not.toEqual(before);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('route-open')).toHaveCount(0);
    await expect(page.getByTestId('route-card')).toHaveCount(0);
    await expect(page.getByTestId(`route-row-${A.id}`)).toBeVisible();
    await expect.poll(() => camera(page)).toEqual(before);

    // One that is in no list, by its path alone.
    await press(page, B);
    await expect(page.getByTestId('route-open')).toBeVisible();
    await expect(title(page)).toHaveText('Gamle eksempel vegen');
    await expect.poll(() => asked.previews).toEqual([A.id, B.id]);
    await expect.poll(() => ours(page)).toContain('found-route');
    await page.getByTestId('route-open').getByTestId('map-finder-close').click();
    await expect(page.getByTestId('map-finder')).toBeHidden();
    await expect.poll(() => drawn(page)).toEqual(ALL);
    await expect.poll(() => ours(page)).not.toContain('found-route');
    await expect(page.getByTestId('route-selected-open')).toHaveCount(0);
    expect(asked.previews).toEqual([A.id, B.id]);
    expect(problems).toEqual([]);
});

test('shows no other route in front, not for one frame, as the pointer goes from path to path', async ({
    page,
    context,
}) => {
    await catalogue(context);
    await open(page);
    // Each frame: which of the three are drawn in the paths' own colour at full strength, where each is pointed at.
    await onMap(
        page,
        (map, spots) => {
            const read = document.createElement('canvas');
            read.width = read.height = 1;
            const paint = read.getContext('2d', { willReadFrequently: true })!;
            paint.fillStyle = getComputedStyle(map.getContainer()).getPropertyValue('--found-route').trim();
            paint.fillRect(0, 0, 1, 1);
            const colour = paint.getImageData(0, 0, 1, 1).data;
            const seen: number[][] = [];
            map.on('render', () => {
                const canvas = map.getCanvas();
                const ratio = canvas.width / canvas.clientWidth;
                seen.push(
                    spots.flatMap((place: [number, number], route: number) => {
                        const { x, y } = map.project(place);
                        paint.drawImage(canvas, x * ratio, y * ratio, 1, 1, 0, 0, 1, 1);
                        const pixel = paint.getImageData(0, 0, 1, 1).data;
                        const off = Math.hypot(...[0, 1, 2].map((part) => pixel[part]! - colour[part]!));
                        return off < 30 ? [route] : [];
                    }),
                );
            });
            (window as any).seen = seen;
        },
        MADE.map(spotOn),
    );
    const frames = () => page.evaluate(() => (window as any).seen.splice(0) as number[][]);
    const last = () => page.evaluate(() => (window as any).seen.at(-1) as number[] | undefined);

    await pointAt(page, A);
    await expect.poll(last).toEqual([0]);
    await pointAt(page, B);
    await expect.poll(last).toEqual([1]);
    await frames();
    // The third takes the set that held the first.
    await pointAt(page, C);
    await expect.poll(last).toEqual([2]);
    await page.waitForTimeout(300);
    const changed = await frames();
    expect(changed.length).toBeGreaterThan(0);
    for (const strong of changed) expect([[1], [2], []]).toContainEqual(strong);
});

test('has the paths over another base map at once, in 3D and after a lost graphics context', async ({
    page,
    context,
    baseURL,
}) => {
    const { foreign } = await stubImagery(page, baseURL!);
    // The photograph's tiles are held back: the map does not come to rest until they are let go.
    let letGo!: () => void;
    const held = new Promise<void>((done) => (letGo = done));
    await page.route(
        (url) => url.host === ESRI_HOST,
        async (route) => {
            await held;
            await route.fallback();
        },
    );
    await catalogue(context);
    await open(page);
    await pointAt(page, C);
    await expect.poll(() => inFront(page)).toEqual([C.id]);
    await page.getByTestId(`route-row-${C.id}`).hover();
    const above = () =>
        onMap(page, (map) => {
            const order = map.getLayersOrder() as string[];
            return order.includes('imagery') && order.indexOf('found-routes-casing') > order.indexOf('imagery');
        });

    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-satellite').click();
    await expect.poll(above, { timeout: 3_000 }).toBe(true);
    await expect.poll(() => drawn(page)).toEqual(ALL);
    letGo();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('map-credits-box')).toContainText('CC BY 4.0');

    await page.getByTestId('map-3d').click();
    await expect.poll(() => onMap(page, (map) => map.getPitch() as number), { timeout: 15_000 }).toBeGreaterThan(0);
    await page.getByTestId(`route-row-${C.id}`).hover();
    await expect.poll(() => drawn(page)).toEqual(ALL);
    await expect.poll(() => inFront(page)).toEqual([C.id]);

    await restoreLiveMap(page);
    await expect.poll(() => drawn(page)).toEqual(ALL);
    await page.getByTestId(`route-row-${A.id}`).hover();
    await expect.poll(() => inFront(page)).toEqual([A.id]);
    expect(foreign).toEqual([]);
});

test('lights many found by name by the filter of their own lines, until the field is emptied', async ({
    page,
    context,
    baseURL,
}) => {
    // Keep all 151 routes in view without rendering a full desktop of terrain twice in software.
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1024, height: 640 });
    const problems = watchForProblems(page, baseURL!);
    // Made-up routes side by side, and one among them that the name is not of.
    const found = Array.from({ length: 150 }, (_, at): Made => {
        const [lon, lat] = [8.296 + (at % 10) * 0.004, 61.634 + Math.floor(at / 10) * 0.0004];
        return {
            id: uuid(100 + at),
            name: `Prøvesti ${at + 1}`,
            listed: true,
            line: [
                [lon, lat],
                [lon + 0.003, lat],
            ],
        };
    });
    await catalogue(
        context,
        found.map((route) => row(route)),
        [...found, B],
    );
    /** The strength of the lines of the many, and how many routes the set that stands draws. */
    const named = () =>
        onMap(page, (map) => {
            const on = ['found-named-0', 'found-named-1'].filter(
                (set) => map.getPaintProperty(set, 'line-layer-opacity') === 1,
            );
            const lines = on.length ? map.queryRenderedFeatures({ layers: on }) : [];
            return [on.length, new Set(lines.map((one: any) => one.properties.route)).size];
        });
    await page.goto('/kart#find');
    await liveMapReady(page);
    await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 13);
    await page.getByTestId('route-search').fill('Prøvesti');
    // A name filters the base paths too. Clearing it brings the non-match back.
    await expect.poll(named).toEqual([1, 150]);
    await expect.poll(async () => (await drawn(page)).length).toBe(150);

    await page.getByTestId(`route-row-${found[0]!.id}`).hover();
    await expect.poll(() => inFront(page)).toEqual([found[0]!.id]);
    expect((await named())[0]).toBe(0);
    await page.getByTestId('route-search').hover();
    await expect.poll(named).toEqual([1, 150]);

    await page.getByTestId('map-3d').click();
    await expect.poll(() => onMap(page, (map) => map.getPitch() as number), { timeout: 15_000 }).toBeGreaterThan(0);
    await restoreLiveMap(page);
    await expect.poll(named).toEqual([1, 150]);

    // From afar their dots say the same by their own data.
    await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 7);
    await expect
        .poll(() =>
            onMap(page, (map) => {
                const on = ['found-named-0-dot', 'found-named-1-dot'].filter(
                    (set) => map.getPaintProperty(set, 'circle-opacity') === 1,
                );
                return [on.length, on.length > 0 && map.queryRenderedFeatures({ layers: on }).length > 0];
            }),
        )
        .toEqual([1, true]);
    await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 13);
    await expect.poll(named, { timeout: 15_000 }).toEqual([1, 150]);

    await page.getByTestId('route-search').fill('');
    await expect.poll(named).toEqual([0, 0]);
    await expect.poll(async () => (await drawn(page)).length).toBe(151);
    expect(problems).toEqual([]);
});

test('lets none of those found go dark while the rest of an answer arrives, also after a pan', async ({
    page,
    context,
    baseURL,
}) => {
    // The page calls a search off itself when another takes its place (`routes/client.ts`). Here the test's jump and its
    // typing do that to the searches without a name, while their answers may still be coming. One with a name is what
    // is tested: it is never excused, and neither is any search that failed in another way.
    const search = new URL('/api/routes/search', baseURL!).href;
    const superseded = (request: Request) => request.url() === search && !('text' in request.postDataJSON());
    const problems = watchForProblems(page, baseURL!, superseded);
    // Made-up routes side by side, all in view.
    const found = Array.from({ length: 1000 }, (_, at): Made => {
        const [lon, lat] = [8.3 + (at % 20) * 0.0016, 61.631 + Math.floor(at / 20) * 0.00025];
        return {
            id: uuid(1000 + at),
            name: `Prøvesti ${at + 1}`,
            listed: true,
            line: [
                [lon, lat],
                [lon + 0.0012, lat],
            ],
        };
    });
    await catalogue(context, [], found);
    /** After the pan they are in another order, as the server orders them by another middle. */
    let turned = false;
    // As the server gives them: the first fifty, then the rest, which take a moment.
    await context.route('**/api/routes/search', async (route) => {
        const { cursor, limit = 50 } = route.request().postDataJSON() as { cursor?: string; limit?: number };
        const from = Number(cursor ?? 0);
        if (from) await new Promise((done) => setTimeout(done, 400));
        const to = Math.min(from + limit, found.length);
        const order = turned ? [...found].reverse() : found;
        await route.fulfill({
            json: {
                revision: '7',
                results: order.slice(from, to).map((made) => row(made)),
                total: found.length,
                next_cursor: to < found.length ? String(to) : undefined,
                notice,
            },
        });
    });
    await page.goto('/kart#find');
    await liveMapReady(page);
    await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 13);
    await expect(page.getByTestId('route-search')).toBeVisible();
    /** At every frame: how many stand forward at full strength, and how many of the last frame's no longer do. */
    const watch = () =>
        onMap(page, (map) => {
            const w = window as any;
            let last = new Set<string>();
            w.__frames = [];
            if (w.__watch) map.off('render', w.__watch);
            w.__watch = () => {
                const now = new Set<string>();
                for (const [set, state] of [
                    ['found-named-0'],
                    ['found-named-1'],
                    ['found-front-0', 'front0'],
                    ['found-front-1', 'front1'],
                ] as const) {
                    if (!map.getLayer(set) || map.getPaintProperty(set, 'line-layer-opacity') !== 1) continue;
                    for (const one of map.queryRenderedFeatures({ layers: [set] }))
                        if (!state || one.state[state]) now.add(one.properties.route);
                }
                w.__frames.push([now.size, [...last].filter((id) => !now.has(id)).length]);
                last = now;
            };
            map.on('render', w.__watch);
            map.triggerRepaint();
        });
    const frames = () => page.evaluate(() => (window as any).__frames as Array<[number, number]>);
    const stand = async () => (await frames()).at(-1)?.[0];
    const wentDark = async () => (await frames()).filter(([, gone]) => gone > 0);

    await watch();
    await page.getByTestId('route-search').fill('Prøvesti');
    await expect.poll(stand, { timeout: 15_000 }).toBe(1000);
    // The first of them stood forward before the rest were laid out, and none of those has gone out since.
    expect((await frames()).some(([size]) => size === 50)).toBe(true);
    expect(await wentDark()).toEqual([]);

    // The list follows the map: the same name is asked about anew, and its answer starts with fifty again.
    turned = true;
    await jumpTo(page, { lat: 61.637, lon: 8.3235 }, 13);
    await onMap(page, (map) => new Promise<void>((done) => (map.loaded() ? done() : map.once('idle', () => done()))));
    await watch();
    const rows = page.locator('[data-testid^="route-row-"]');
    await expect(rows.first()).toHaveAttribute('data-testid', `route-row-${found.at(-1)!.id}`, { timeout: 15_000 });
    await expect(rows).toHaveCount(found.length, { timeout: 15_000 });
    await page.waitForTimeout(1_000);
    expect(await stand()).toBe(1000);
    expect(await wentDark()).toEqual([]);
    expect(problems).toEqual([]);
});

test('says anew what is drawn on a map that went out or came in while its graphics context was away', async ({
    page,
    context,
}) => {
    await catalogue(context);
    await open(page);
    await expect.poll(() => drawn(page)).toEqual(ALL);
    /** The context goes, the map is moved, and it comes back: with a style as it stood when it went. */
    const awayFor = (zoom: number) =>
        page.getByTestId('map-canvas').evaluate(async (element, zoom) => {
            const { map } = (element as any)[Symbol.for('turlink.live-map')];
            const loaded = new Promise<void>((done) => map.once('style.load', () => done()));
            const lost = map.getCanvas().getContext('webgl2').getExtension('WEBGL_lose_context');
            map.once('webglcontextlost', () =>
                setTimeout(() => {
                    map.jumpTo({ zoom });
                    lost.restoreContext();
                }),
            );
            lost.loseContext();
            await loaded;
        }, zoom);
    const stands = () =>
        onMap(page, (map) => [
            map.getLayoutProperty('found-routes', 'visibility') as string,
            map.getPaintProperty('found-routes', 'line-layer-opacity') as number,
        ]);

    await awayFor(7);
    await expect.poll(stands).toEqual(['none', 0]);
    await awayFor(14);
    await expect.poll(stands).toEqual(['visible', 1]);
    await expect.poll(() => drawn(page)).toEqual(ALL);
});

/** Takes the map's graphics context away, does `meanwhile`, and gives it back: with a style as it stood when it went. */
async function whileAway(page: Page, meanwhile: () => Promise<void>) {
    const lost = await onMap(page, async (map) => {
        const extension = map.getCanvas().getContext('webgl2').getExtension('WEBGL_lose_context');
        const gone = new Promise<void>((done) => map.once('webglcontextlost', () => done()));
        extension.loseContext();
        await gone;
        (window as any).lostContext = extension;
        return true;
    });
    expect(lost).toBe(true);
    await meanwhile();
    await onMap(page, async (map) => {
        const loaded = new Promise<void>((done) => map.once('style.load', () => done()));
        (window as any).lostContext.restoreContext();
        await loaded;
    });
}

/** The finder's own sources and layers on the style that is on. */
const ours = (page: Page) =>
    onMap(page, (map) => {
        const style = map.getStyle();
        return [...Object.keys(style.sources), ...style.layers.map((layer: any) => layer.id)].filter((id) =>
            id.startsWith('found'),
        );
    }) as Promise<string[]>;

for (const [way, leave] of [
    ['the person goes to their own trips', 'route-tab-mine'],
    ['the finder is closed', 'map-finder-close'],
] as const) {
    test(`keeps the paths without the selection when ${way} while the graphics context is away`, async ({
        page,
        context,
    }) => {
        const asked = await catalogue(context);
        await open(page);
        await page.getByTestId(`route-row-${A.id}`).click();
        await expect.poll(() => ours(page)).toEqual(expect.arrayContaining(['found-routes', 'found-route']));

        // Also the open route's own line goes: by Back, to where the tabs and the cross are.
        await whileAway(page, async () => {
            await page.keyboard.press('Escape');
            // The cross takes a press this soon after one that took it back for a part of that one (`MapFinder.vue`).
            await page.waitForTimeout(500);
            await page.getByTestId(leave).click();
            await expect(page.getByTestId(`route-row-${A.id}`)).toBeHidden();
        });

        await expect.poll(() => ours(page)).not.toContain('found-route');
        await expect.poll(() => drawn(page)).toEqual(ALL);
        const before = asked.tiles.length;
        await jumpTo(page, { lat: 61.7, lon: 8.5 }, 14);
        await expect.poll(() => asked.tiles.length).toBeGreaterThan(before);
    });
}

test('draws from the new address after a publication, found beside the next search', async ({ page, context }) => {
    const asked = await catalogue(context);
    await open(page);
    const before = asked.tiles.length;
    asked.token = 'next';

    // The list asks again by itself once the map rests on another area.
    await page.getByTestId('map-zoom-out').click();

    await expect
        .poll(() => asked.tiles.slice(before).filter((one) => one.url().includes('/map/next/')).length)
        .toBeGreaterThan(0);
    await expect.poll(() => drawn(page)).toEqual(ALL);
});

test('returns the camera by Back after the window has got another size', async ({ page, context }) => {
    await catalogue(context);
    await open(page);
    const before = await camera(page);
    await page.getByTestId(`route-row-${A.id}`).click();
    await expect(title(page)).toHaveText(A.name);
    await expect.poll(() => camera(page)).not.toEqual(before);

    const { width, height } = page.viewportSize()!;
    await page.setViewportSize({ width: width - 200, height: height - 80 });
    await page.waitForTimeout(500);
    await page.keyboard.press('Escape');

    await expect.poll(() => camera(page)).toEqual(before);
});

test('has the whole of a chosen route on the map also when it is tilted', async ({ page, context }) => {
    // Shaped on the ground as the map is beside the panel: its corners are where a tilted map cuts.
    const wide = [8.09, 61.56, 8.53, 61.71];
    await catalogue(context, [row(A, wide), row(C)]);
    await open(page);
    await page.getByTestId('map-3d').click();
    await expect.poll(() => onMap(page, (map) => map.getPitch() as number)).toBeGreaterThan(50);

    await page.getByTestId(`route-row-${A.id}`).click();
    await expect(title(page)).toHaveText(A.name);
    await page.waitForTimeout(800);

    const [west, south, east_, north] = wide as [number, number, number, number];
    const map = (await page.getByTestId('map-canvas').boundingBox())!;
    const panel = (await page.getByTestId('route-open').boundingBox())!;
    for (const corner of [
        [west, south],
        [east_, south],
        [east_, north],
        [west, north],
    ] as Array<[number, number]>) {
        const { x, y } = await onScreen(page, corner);
        const covered = x >= panel.x && x <= panel.x + panel.width && y >= panel.y && y <= panel.y + panel.height;
        const inside = !covered && x > map.x && x < map.x + map.width && y > map.y && y < map.y + map.height;
        expect(inside, `the corner ${corner.join(', ')} is at ${Math.round(x)}, ${Math.round(y)}`).toBe(true);
    }
});

/** How strong the paths are drawn now. */
const strength = (page: Page) =>
    onMap(page, (map) => map.getPaintProperty('found-routes', 'line-layer-opacity') as number);

/** The controls of the map screen that the box of `pill` lies over. */
const covered = (pill: Locator) =>
    pill.evaluate((own) => {
        const a = own.getBoundingClientRect();
        return [...document.querySelectorAll('[data-testid="map-screen"] :is(button, a, input, label)')]
            .filter((other) => other !== own && other.checkVisibility({ visibilityProperty: true }))
            .filter((other) => {
                const b = other.getBoundingClientRect();
                return b.width && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
            })
            .map((other) => other.getAttribute('data-testid') ?? other.textContent!.trim());
    });

// Where there is no room beside the forecast's pane (R46) for the pill, the pane stands under it: beside the finder's
// column on a narrower map, and on a low window, where the pane is up to 760 px wide.
for (const [width, height] of [
    [1024, 768],
    [1280, 480],
] as const) {
    test(`${width}x${height} beside the finder: the offer to come in and the forecast’s pane stand apart`, async ({
        page,
        context,
        baseURL,
    }) => {
        await weather(page, baseURL!, { full: true });
        await catalogue(context);
        await page.setViewportSize({ width, height });
        await page.goto('/kart#14/61.637/8.3135');
        await liveMapReady(page);
        await page.getByTestId('map-find').click();
        await page.getByTestId('map-weather').click();
        const pane = page.getByTestId('map-weather-box');
        await expect(pane).toBeVisible();
        await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 7);
        const pill = page.getByTestId('route-zoom-in');
        await expect(pill).toBeVisible();
        await expect(pill).toHaveCSS('opacity', '1');
        await expect
            .poll(async () => (await pane.boundingBox())!.y - (await pill.boundingBox())!.y)
            .toBeGreaterThanOrEqual(44);
        for (const part of [pill, page.getByTestId('map-weather-close')])
            expect(
                await part.evaluate((own) => {
                    const { left, top, width, height } = own.getBoundingClientRect();
                    return own.contains(document.elementFromPoint(left + width / 2, top + height / 2));
                }),
            ).toBe(true);
    });
}

for (const [width, height, lang] of [
    [1280, 800, ''],
    [390, 844, ''],
    [320, 568, '/es'],
    [844, 390, ''],
    [667, 375, '/es'],
] as const) {
    test(`draws no path once the scale says 20 km, and offers to come in, at ${width}x${height}`, async ({
        page,
        context,
    }) => {
        await catalogue(context);
        await page.setViewportSize({ width, height });
        await page.goto(`${lang}/kart#find`);
        // The list can arrive before the first idle frame installs the paths. A base layer alone
        // does not have the paint properties whose strength is measured below.
        await expect.poll(() => liveLayers(page), { timeout: 30_000 }).toContain('found-routes');
        await expect(page.getByTestId(`route-row-${A.id}`)).toBeVisible();
        const pill = page.getByTestId('route-zoom-in');
        // At 61.6° N the scale turns from 10 km to 20 km between these two.
        await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 7.5);
        await expect(page.getByTestId('map-scale')).toHaveText('10 km');
        await expect.poll(() => strength(page)).toBe(1);
        await expect(pill).toHaveCount(0);

        await jumpTo(page, { lat: 61.637, lon: 8.3135 }, 7.2);
        await expect(page.getByTestId('map-scale')).toHaveText('20 km');
        await expect.poll(() => strength(page)).toBe(0);
        await expect(pill).toBeVisible();
        await expect(pill).toHaveCSS('opacity', '1');
        const box = (await pill.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(await covered(pill)).toEqual([]);
        // Nothing lies over it either.
        expect(
            await pill.evaluate((own) => {
                const { left, top, width, height } = own.getBoundingClientRect();
                return own.contains(document.elementFromPoint(left + width / 2, top + height / 2));
            }),
        ).toBe(true);
        expect(await axeViolations(page, '[data-testid="route-zoom-in"]')).toEqual([]);

        await pill.focus();
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('map-scale')).toHaveText('10 km');
        await expect.poll(() => strength(page)).toBe(1);
        await expect(pill).toHaveAttribute('inert');
        await expect(pill).toHaveCSS('opacity', '0');
    });
}
