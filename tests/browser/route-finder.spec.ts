// The route finder's public view in the BUILT app and a real browser (R39 of `docs/map-screen.md`): a guest finds
// marked routes, compares and returns. The catalogue is a stub with made-up routes, so that what is asked and when can
// be counted; the server's own answers are `tests/route_catalogue.rs`'s.
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { encodeRouteId } from '../../resources/js/map/view-link';
import { axeViolations, judge } from './accessibility';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { steadyGeolocation } from './geolocation';
import { notice, uuid, withoutForecast } from './outings-support';
import {
    jumpTo,
    liveMapReady,
    logRequests,
    pan,
    sourceData,
    restoreLiveMap,
    stubImagery,
    touchDrag,
    watchForProblems,
} from './support';
import { weather } from './weather-support';

const HERE = { latitude: 61.6365, longitude: 8.3135, accuracy: 12 };
test.use({ permissions: ['geolocation'], geolocation: HERE });
test.beforeEach(({ context }) => withoutForecast(context));
test.beforeEach(({ context }) => steadyGeolocation(context));

const nb = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;

/** The address holds the view in 2D and nothing else: no `find`, no route. */
const VIEW_ALONE = /^#[\d.]+\/-?[\d.]+\/-?[\d.]+$/;

/** Four made-up routes around the position: the first two on one spot, the last one long. */
const ROUTES = [
    { n: 1, name: 'Prøvestien', marker: [8.316, 61.637] },
    { n: 2, name: 'Testløypa', marker: [8.31601, 61.63701] },
    { n: 3, name: 'Øvelsesrunden', marker: [8.311, 61.6355] },
    { n: 4, name: 'Lange eksempelveien', marker: [8.3135, 61.6385] },
] as const;
type Made = (typeof ROUTES)[number];

const lineAt = ([lon, lat]: readonly [number, number]) => [
    [
        [lon - 0.002, lat - 0.001],
        [lon, lat],
        [lon + 0.002, lat + 0.001],
    ],
];
const isLong = (route: Made) => route.n === 4;
/** The long route's exact stretch, cut at its window's edges as the server cuts it, and a little off the coarse whole. */
const stretchOf = ([lon, lat]: readonly [number, number]) => [
    [
        [lon - 0.015, lat - 0.009],
        [lon - 0.006, lat - 0.002],
        [lon, lat],
        [lon + 0.007, lat + 0.003],
        [lon + 0.014, lat + 0.009],
    ],
];
const summary = (route: Made) => {
    const [lon, lat] = route.marker;
    return {
        kind: 'route',
        id: uuid(route.n),
        label: 'named',
        name: route.name,
        activity: 'walking',
        special_types: [],
        grade_state: 'graded',
        grade: 'easy',
        shape: 'line',
        sections: 1,
        length_m: isLong(route) ? 64_000 : 640,
        bounds: isLong(route) ? [7.9, 61.4, 8.7, 61.9] : [lon - 0.002, lat - 0.001, lon + 0.002, lat + 0.001],
        follow: false,
        follow_reason: 'catalogue.follow.too_long',
    };
};
const row = (route: Made) => ({
    ...summary(route),
    starts_inside: true,
    marker: route.marker,
    part: 0,
    drawing: [[0, 0, 120, 200, 240, 240]],
});
const page1 = (routes: readonly Made[] = ROUTES) => ({ revision: '7', results: routes.map(row), notice });
/** Made-up routes of a long list, `from` to `to`, all round the position. */
const manyOf = (from: number, to: number): Made[] =>
    Array.from({ length: to - from + 1 }, (_, at) => {
        const n = from + at;
        const marker = [8.31 + (n % 13) / 1500, 61.635 + (n % 7) / 2000] as const;
        return { n, name: `Prøverute ${n}`, marker } as unknown as Made;
    });
/** One answer of a long list: its rows, the number of them all, and whether there is more. */
const part = (from: number, to: number, total: number, more = false) => ({
    ...page1(manyOf(from, to)),
    total,
    ...(more ? { next_cursor: `after-${to}` } : {}),
});
/** A heading that says how many, `where` being `view` or `middle`. */
const counted = (count: number, where: 'view' | 'middle' = 'view') =>
    nb[`routes.area.${where}_count`]!.replace('{count}', String(count));
/** The whole line at full detail: the long route's goes through its exact stretch. */
const fullOf = (route: Made) =>
    isLong(route) ? [[[7.9, 61.4], ...stretchOf(route.marker)[0]!, [8.7, 61.9]]] : lineAt(route.marker);
const previewOf = (route: Made) => {
    const [lon, lat] = route.marker;
    return {
        revision: '7',
        result: summary(route),
        preview: isLong(route)
            ? {
                  lines: [
                      [
                          [7.9, 61.4],
                          [lon, lat],
                          [8.7, 61.9],
                      ],
                  ],
                  partial: false,
                  detail: stretchOf(route.marker),
                  detail_bounds: [lon - 0.019, lat - 0.009, lon + 0.019, lat + 0.009],
              }
            : { lines: lineAt(route.marker), partial: false },
        notice,
    };
};

interface Asked {
    searches: Array<{ box: number[]; text?: string; activities?: string[]; paths?: boolean }>;
    overview: string[];
    previews: string[];
    /** The ids whose whole line was asked for. */
    lines: string[];
    /** Answers for the next searches, before the usual one; a `status` one is a refusal, a promise is waited for. */
    queue: Array<object | Promise<object>>;
    /** A preview held back until this is called. */
    hold(id: string): () => void;
}

async function catalogue(page: Page): Promise<Asked> {
    const held = new Map<string, Promise<void>>();
    const asked: Asked = {
        searches: [],
        overview: [],
        previews: [],
        lines: [],
        queue: [],
        hold(id) {
            let release!: () => void;
            held.set(id, new Promise((resolve) => (release = resolve)));
            return release;
        },
    };
    await page.route('**/api/routes/**', async (route: Route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/routes/walkers' || url.pathname === '/api/routes/map') {
            asked.overview.push(url.pathname + url.search);
            return route.fulfill({ json: url.pathname.endsWith('/walkers') ? { routes: [] } : {} });
        }
        if (url.pathname.endsWith('/reports')) return route.fulfill({ json: { reports: [] } });
        if (url.pathname.endsWith('/photos')) return route.fulfill({ json: { photos: [] } });
        if (url.pathname === '/api/routes/search') {
            asked.searches.push(route.request().postDataJSON());
            const next = (await Promise.resolve(asked.queue.shift() ?? page1())) as {
                status?: number;
                message?: string;
            };
            return next.status
                ? route.fulfill({ status: next.status, json: { message: next.message } })
                : route.fulfill({ json: next });
        }
        const whole = url.pathname.endsWith('/line');
        const id = url.pathname.split('/').at(whole ? -2 : -1)!;
        const made =
            ROUTES.find((one) => uuid(one.n) === id) ?? manyOf(Number(id.slice(-12)), Number(id.slice(-12)))[0]!;
        if (whole) {
            asked.lines.push(id);
            return route.fulfill({ json: { revision: '7', id, exact: true, lines: fullOf(made), notice } });
        }
        asked.previews.push(id);
        await held.get(id);
        return route.fulfill({ json: previewOf(made) });
    });
    return asked;
}

const rowOf = (page: Page, n: number) => page.getByTestId(`route-row-${uuid(n)}`);
// The dots are a layer of the map, with no element in the page: they are read from the map and pressed where it draws them.
const idsOf = (...ns: number[]) => ns.map(uuid).join(' ');
/** The results of each dot, one string a dot. */
const dots = async (page: Page) =>
    ((await sourceData(page, 'found-dots'))?.features ?? []).map(
        (feature) => (feature.properties as unknown as { ids: string }).ids,
    );
/** The dots drawn strong: the ones of a row that is pointed at, or of the chosen route. */
const strong = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        const map = host[Symbol.for('turlink.live-map')].map;
        // The layer in front holds every dot and shows the chosen ones by their state: the others are drawn unseen.
        const at = [0, 1].find(
            (set) =>
                map.getLayer(`found-front-${set}-dot`) &&
                map.getPaintProperty(`found-front-${set}-dot`, 'circle-opacity') === 1,
        );
        if (at === undefined) return [];
        const found = map
            .queryRenderedFeatures({ layers: [`found-front-${at}-dot`] })
            .filter((feature: any) => feature.state[`front${at}`]);
        return [...new Set(found.map((feature: any) => feature.properties.ids as string))];
    });
/** Where a dot stands in the window. */
const dotAt = (page: Page, ...ns: number[]) =>
    page.evaluate(
        async (ids) => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            const map = host[Symbol.for('turlink.live-map')].map;
            const { features } = await map.getSource('found-dots').getData();
            const dot = features.find((feature: any) => feature.properties.ids === ids);
            const { x, y } = map.project(dot.geometry.coordinates);
            const box = map.getCanvas().getBoundingClientRect();
            return { x: box.x + x, y: box.y + y };
        },
        idsOf(...ns),
    );
/** Changing from a sheet to a card grows the canvas. The ground under the press must stay in the same place. */
const ground = (page: Page, place: readonly [number, number]) =>
    page.evaluate((place) => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        const map = host[Symbol.for('turlink.live-map')].map;
        const { x, y } = map.project(place);
        const box = map.getCanvas().getBoundingClientRect();
        return [Math.round(x + box.x), Math.round(y + box.y), map.getZoom(), map.getPitch(), map.getBearing()];
    }, place);
/** A press beside the middle of a dot, within reach of it. */
async function pressDot(page: Page, ...ns: number[]) {
    // After Back the source has the dots before MapLibre draws them and accepts a press.
    await expect
        .poll(() =>
            page.evaluate(() => {
                const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
                const map = host[Symbol.for('turlink.live-map')].map;
                return map
                    .queryRenderedFeatures({ layers: ['found-routes-dot'] })
                    .map((feature: any) => feature.properties.ids);
            }),
        )
        .toContain(idsOf(...ns));
    const { x, y } = await dotAt(page, ...ns);
    await page.mouse.click(x + 5, y);
}
const title = (page: Page) => page.getByTestId('route-preview-title');

/** A wide list remains visible next to details. The compact view has a Back button. */
async function backToList(page: Page) {
    const { width, height } = page.viewportSize()!;
    if (width >= 1112 && height >= 511) await page.keyboard.press('Escape');
    else await page.getByTestId('route-back').click();
}

/** The finder open from the address, with its list and the map's marks. */
async function open(page: Page) {
    await page.goto('/kart#find');
    await liveMapReady(page);
    await expect(rowOf(page, 1)).toBeVisible();
    await expect.poll(async () => (await dots(page)).length).toBe(3);
}

const box = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;
const HEAD = '[data-testid="map-finder"] .map-finder-title';
const FIELD = '[data-testid="route-public"] .map-finder-field';
/** The list scrolls under the tabs and the field, which stay. */
const list = (page: Page) => page.locator('[data-testid="route-public"] .route-list .map-finder-scroll');

/** The tabs, field and rows stack without a separate line of text for the result count. */
async function stacked(page: Page) {
    const [head, field, rows] = [await box(page, HEAD), await box(page, FIELD), (await list(page).boundingBox())!];
    expect([Math.round(head.height), Math.round(field.height)]).toEqual([53, 46]);
    expect(Math.round(field.y - head.y - head.height)).toBe(12);
    expect(Math.round(rows.y - field.y - field.height)).toBe(0);
    await expect(page.getByTestId('route-line')).toHaveClass(/sr-only/);
    await expect(page.getByTestId('route-tabs').getByRole('tab')).toHaveCount(3);
    const activities = (await page.getByTestId('route-activities').boundingBox())!;
    // The field's two parts reach its own edges: the button its right one, inside the border.
    expect(Math.abs(activities.x + activities.width + 1 - (field.x + field.width))).toBeLessThan(0.5);
    expect(activities.height).toBeGreaterThanOrEqual(44);
    for (const testid of ['route-activities'])
        expect(
            await page.getByTestId(testid).evaluate((b) => b.scrollWidth - b.clientWidth),
            `the words of ${testid} are cut`,
        ).toBe(0);
    // A row's drawing stands on the field's edge, and the row's own field reaches 10 px outside it.
    const first = page.locator('[data-testid^="route-row-"]').first();
    const [row, drawing] = [(await first.boundingBox())!, (await first.locator('.route-drawing').boundingBox())!];
    expect([drawing.x - field.x, field.x - row.x, row.x + row.width - field.x - field.width]).toEqual([0, 10, 10]);
    expect([drawing.width, drawing.height]).toEqual([44, 44]);
    expect(row.height).toBeGreaterThanOrEqual(62);
    // ✕ keeps 4 px above, below and beside it inside the tab row.
    const cross = await box(page, `${HEAD} .square`);
    expect([cross.y - head.y, head.y + head.height - 1 - cross.y - cross.height]).toEqual([4, 4]);
    expect(head.x + head.width - cross.x - cross.width).toBe(4);
}

/** The box the map shows, `[west, south, east, north]`. */
const bounds = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        const seen = host[Symbol.for('turlink.live-map')].map.getBounds();
        return [seen.getWest(), seen.getSouth(), seen.getEast(), seen.getNorth()] as number[];
    });

const camera = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        const map = host[Symbol.for('turlink.live-map')].map;
        const { lng, lat } = map.getCenter();
        return [lng, lat, map.getZoom(), map.getPitch(), map.getBearing()].map(
            (n: number) => Math.round(n * 1e4) / 1e4,
        );
    });
// The source holds the geometry itself, not a feature.
const pieces = async (page: Page) =>
    ((await sourceData(page, 'found-route')) as { coordinates?: number[][][] } | null)?.coordinates ?? null;
/** Whether one can go from one end of the long route to the other over what is drawn, from line end to line end. */
function unbroken(drawn: number[][][] | null) {
    const reached = new Set(['7.9,61.4']);
    for (let before = 0; before !== reached.size;) {
        before = reached.size;
        for (const line of drawn ?? []) {
            const ends = [line[0]!.join(), line.at(-1)!.join()];
            if (ends.some((end) => reached.has(end))) for (const end of ends) reached.add(end);
        }
    }
    return reached.has('8.7,61.9');
}
/** The line's source, `null` once there is none. */
const lineSource = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        return !!host[Symbol.for('turlink.live-map')].map.getSource('found-route');
    });
/** Whether a place stands in the part of the window the map has. */
async function onTheMap(page: Page, selector: string) {
    const map = (await page.getByTestId('map-canvas').boundingBox())!;
    const panel = (await page.getByTestId('map-finder').boundingBox())!;
    const box = (await page.locator(selector).first().boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    const underThePanel = x >= panel.x && x <= panel.x + panel.width && y >= panel.y && y <= panel.y + panel.height;
    return !underThePanel && x > map.x && x < map.x + map.width && y > map.y && y < map.y + map.height;
}
/** Whether the whole of a box, `[west, south, east, north]`, is in the part of the window the map has. */
async function wholeOnTheMap(page: Page, [west, south, east, north]: number[]) {
    const map = (await page.getByTestId('map-canvas').boundingBox())!;
    const panel = (await page.getByTestId('map-finder').boundingBox())!;
    const corners = await page.evaluate(
        (places) => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            const live = host[Symbol.for('turlink.live-map')].map;
            return places.map((place) => live.project(place) as { x: number; y: number });
        },
        [
            [west, south],
            [east, south],
            [east, north],
            [west, north],
        ],
    );
    return corners.every((corner) => {
        const [x, y] = [map.x + corner.x, map.y + corner.y];
        const underThePanel = x >= panel.x && x <= panel.x + panel.width && y >= panel.y && y <= panel.y + panel.height;
        return !underThePanel && x > map.x && x < map.x + map.width && y > map.y && y < map.y + map.height;
    });
}

test.describe('a guest who has not said where they are', () => {
    test.use({ permissions: [], geolocation: undefined });

    for (const [width, height] of [
        [390, 844],
        [820, 1180],
        [1280, 800],
        [1920, 1080],
        [2560, 1440],
    ] as const) {
        test(`gets a list from the map's own start view at ${width}x${height}`, async ({ page }) => {
            const asked = await catalogue(page);
            await page.setViewportSize({ width, height });
            await page.goto('/kart#find');
            await expect(rowOf(page, 1)).toBeVisible();
            expect(asked.searches).toHaveLength(1);
            const [west, south, east, north] = asked.searches[0]!.box as [number, number, number, number];
            const degree = 111.195;
            expect((north - south) * degree).toBeLessThanOrEqual(200);
            expect((east - west) * degree * Math.cos((south * Math.PI) / 180)).toBeLessThanOrEqual(200);
            await expect(page.getByTestId('route-nearby')).toHaveCount(0);
            // "This area" is what is on the screen: the map's own box, out to three decimals. A screen whose box is over
            // 200 km gets its middle, and the heading says so.
            const seen = await bounds(page);
            const wide = (seen[2]! - seen[0]!) * degree * Math.cos((seen[1]! * Math.PI) / 180) > 200;
            await expect(page.getByTestId('route-area')).toHaveText(counted(4, wide ? 'middle' : 'view'));
            for (const [at, edge] of [west, south, east, north].entries()) {
                if (!wide) expect(Math.abs(edge - seen[at]!), `edge ${at}`).toBeLessThan(0.001);
                expect(Number(edge.toFixed(3))).toBe(edge);
            }
            expect((west + east) / 2).toBeCloseTo((seen[0]! + seen[2]!) / 2, 2);
            await stacked(page);
            const [canvas, panel] = [
                (await page.getByTestId('map-canvas').boundingBox())!,
                (await page.getByTestId('map-finder').boundingBox())!,
            ];
            expect(
                width < 744 ? canvas.y + canvas.height <= panel.y + 1 : canvas.x >= panel.x + panel.width - 1,
                'the panel lies over the map',
            ).toBe(true);
            // A column of its own from a tablet on.
            expect(panel.width).toBe(width < 744 ? width : 392);
        });
    }
});

test('asks once at the opening, and again only where the map shows another area', async ({ page, baseURL }) => {
    const problems = watchForProblems(page, baseURL!);
    const asked = await catalogue(page);
    await page.goto('/kart');
    await liveMapReady(page);
    await expect(page.getByTestId('map-position')).toBeVisible();
    expect(asked.searches, 'the page asked before the finder was opened').toHaveLength(0);

    await page.getByTestId('map-find').click();
    await expect(rowOf(page, 1)).toBeVisible();
    // The map was on the position and the panel took its room: the position is still on what is left of the map.
    await expect.poll(() => onTheMap(page, '[data-testid="map-position"]')).toBe(true);
    await expect(page.getByTestId('route-area')).toHaveText(counted(4));
    const below = async () => [(await list(page).boundingBox())!, (await rowOf(page, 1).boundingBox())!];
    const stood = await below();

    // Too little to be another area, however long it rests there.
    await pan(page, 12);
    await page.waitForTimeout(1500);
    expect(asked.searches).toHaveLength(1);

    await pan(page, 120);
    await expect.poll(() => asked.searches.length).toBe(2);
    // The box is what the map shows, out to three decimals; the same routes leave the list as it stood.
    for (const edge of asked.searches[1]!.box) expect(Number(edge.toFixed(3))).toBe(edge);
    await expect(page.getByTestId('route-area')).toHaveText(counted(4));
    expect(await below()).toEqual(stood);

    // A move of the page's own, and "My position" back from there.
    await jumpTo(page, { lat: 65, lon: 14 }, 12);
    await expect.poll(() => asked.searches.length).toBe(3);
    await page.getByTestId('map-locate').click();
    await expect.poll(() => asked.searches.length).toBe(4);
    await expect.poll(() => onTheMap(page, '[data-testid="map-position"]')).toBe(true);
    await page.waitForTimeout(1500);
    expect(asked.searches).toHaveLength(4);
    await expect(page.locator('.route-here.route-worth')).toHaveCount(0);
    const address = new URL(page.url());
    expect(address.origin + address.pathname + address.search).toBe(`${baseURL}/kart`);
    expect(address.hash).toMatch(VIEW_ALONE);
    expect(problems).toEqual([]);
});

/** What the last search asked about is what the map shows now, out to three decimals. */
async function expectAskedOfTheMap(page: Page, asked: Asked) {
    await expect
        .poll(async () => {
            const seen = await bounds(page);
            const box = asked.searches.at(-1)!.box;
            return Math.max(...box.map((edge, at) => Math.abs(edge - seen[at]!)));
        })
        .toBeLessThan(0.002);
}

// A phone, and a laptop's page at 400 %: there the panel leaves only an edge of the map, which has no route on it.
for (const [width, height] of [
    [390, 844],
    [320, 256],
] as const) {
    test(`keeps the rows when the panel covers the map, for somebody with a keyboard, at ${width}x${height}`, async ({
        page,
    }) => {
        const asked = await catalogue(page);
        // As the server does it: only the routes that are in the box that is asked about.
        await page.route('**/api/routes/search', (route) => {
            const search = route.request().postDataJSON() as Asked['searches'][number];
            asked.searches.push(search);
            const [west, south, east, north] = search.box as [number, number, number, number];
            const inside = ({ marker: [lon, lat] }: Made) => lon > west && lon < east && lat > south && lat < north;
            return route.fulfill({ json: page1(ROUTES.filter(inside)) });
        });
        await page.setViewportSize({ width, height });
        await page.goto('/kart');
        await expect(page.getByTestId('map-position')).toBeVisible();
        await page.getByTestId('map-find').press('Enter');
        const rows = page.locator('[data-testid^="route-row-"]');
        await expect.poll(() => rows.count()).toBeGreaterThan(1);
        await page.waitForTimeout(1500);
        const before = await rows.count();

        // Into the field, which gives the panel all of the screen, and on to the rows.
        await page.getByTestId('map-finder-close').press('Tab');
        await expect(page.getByTestId('route-search')).toBeFocused();
        await expect(page.getByTestId('map-finder')).toHaveAttribute('data-height', 'full');
        await page.waitForTimeout(1500);
        expect(await rows.count()).toBe(before);
        // The handle, both ways.
        for (let turn = 0; turn < 2; turn++) {
            await page.getByTestId('route-handle').press('Enter');
            await page.waitForTimeout(1500);
            expect(await rows.count()).toBe(before);
        }
        // Around a route and back.
        await rows.first().press('Enter');
        await expect(title(page)).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(rows.first()).toBeFocused();
        await expect(rows.first()).toBeInViewport({ ratio: 1 });
        await page.waitForTimeout(1500);
        expect(await rows.count()).toBe(before);
    });
}

test('asks about where the first fix brought the map, when the fix comes after the first answer', async ({ page }) => {
    // The fixes are held back until the test lets them through.
    await page.addInitScript(() => {
        const geolocation = navigator.geolocation;
        const watch = geolocation.watchPosition.bind(geolocation);
        const held: Array<() => void> = [];
        let through = false;
        (window as any).letFixesThrough = () => {
            through = true;
            held.splice(0).forEach((give) => give());
        };
        geolocation.watchPosition = (success, error, options) =>
            watch((fix) => (through ? success(fix) : void held.push(() => success(fix))), error, options);
    });
    const asked = await catalogue(page);
    await page.goto('/kart#find');
    await expect(rowOf(page, 1)).toBeVisible();
    await page.waitForTimeout(1500);
    expect(asked.searches).toHaveLength(1);
    await expect(page.getByTestId('map-position')).toHaveCount(0);

    await page.evaluate(() => (window as any).letFixesThrough());

    await expect(page.getByTestId('map-position')).toBeVisible();
    await expect.poll(() => asked.searches.length).toBe(2);
    await expectAskedOfTheMap(page, asked);
    const [west, south, east, north] = asked.searches[1]!.box as [number, number, number, number];
    expect(HERE.longitude > west && HERE.longitude < east && HERE.latitude > south && HERE.latitude < north).toBe(true);
    expect(east - west).toBeLessThan(1);
});

test.describe('with motion', () => {
    test.use({ contextOptions: { reducedMotion: 'no-preference' } });

    for (const [kind, width, height] of [
        ['a desktop', 1280, 800],
        ['a phone', 390, 844],
    ] as const) {
        test(`asks about the area that is left of full screen, not the one that filled it, on ${kind}`, async ({
            page,
        }) => {
            const asked = await catalogue(page);
            await page.setViewportSize({ width, height });
            await page.goto('/kart#find');
            await expect(rowOf(page, 1)).toBeVisible();
            await expect(page.getByTestId('map-position')).toBeVisible();
            await page.waitForTimeout(1500);
            const before = asked.searches.length;

            await page.getByTestId('map-layers').click();
            await page.getByTestId('map-fullscreen').click();
            await page.waitForTimeout(800);
            await pan(page, 120);
            await page.waitForTimeout(1500);
            expect(asked.searches).toHaveLength(before);
            await page.getByTestId('map-fullscreen').click();

            await expect.poll(() => asked.searches.length).toBe(before + 1);
            await page.waitForTimeout(1500);
            expect(asked.searches).toHaveLength(before + 1);
            await expectAskedOfTheMap(page, asked);
        });
    }
});

test('asks about what the map shows in 3D, and again when it is flat', async ({ page, baseURL }) => {
    await stubImagery(page, baseURL!);
    const asked = await catalogue(page);
    await page.goto('/kart#find');
    await expect(rowOf(page, 1)).toBeVisible();
    await expect(page.getByTestId('map-position')).toBeVisible();
    await page.waitForTimeout(1500);
    const [before, flat] = [asked.searches.length, asked.searches.at(-1)!.box];

    await page.getByTestId('map-3d').click();
    await expect.poll(() => asked.searches.length).toBeGreaterThan(before);
    await page.waitForTimeout(2000);
    const tilted = asked.searches.at(-1)!.box;
    expect(tilted[3]! - tilted[1]!).toBeGreaterThan((flat[3]! - flat[1]!) * 1.05);

    await page.getByTestId('map-3d').click();
    await page.waitForTimeout(2500);
    await expectAskedOfTheMap(page, asked);
});

test('says offline in the count’s place where the map shows another area, and asks when it is back', async ({
    page,
    context,
}) => {
    const asked = await catalogue(page);
    await page.goto('/kart#find');
    await expect(rowOf(page, 1)).toBeVisible();
    await page.waitForTimeout(1500);
    const before = asked.searches.length;

    await context.setOffline(true);
    await expect(page.getByTestId('route-area')).toBeVisible();
    await pan(page, 120);
    await expect(page.getByTestId('route-line-state')).toHaveText(nb['routes.state.offline']!);
    await expect(page.getByTestId('route-area')).toBeHidden();
    await expect(rowOf(page, 1)).toBeVisible();
    expect(asked.searches).toHaveLength(before);

    await context.setOffline(false);
    await expect.poll(() => asked.searches.length).toBe(before + 1);
    await expect(page.getByTestId('route-area')).toHaveText(counted(4));
    await expectAskedOfTheMap(page, asked);
});

for (const [kind, width, height] of [
    ['a desktop', 1280, 800],
    ['a phone', 390, 844],
] as const) {
    test(`asks at the press, of the map with the position back in sight, on ${kind}`, async ({ page }) => {
        const asked = await catalogue(page);
        await page.setViewportSize({ width, height });
        await page.clock.install();
        await page.goto('/kart');
        await liveMapReady(page);
        await expect(page.getByTestId('map-position')).toBeVisible();

        // Both sources are already on the map. Neither asks for the person's area.
        await expect.poll(() => asked.overview.toSorted()).toEqual(['/api/routes/map', '/api/routes/walkers']);
        expect(asked.searches).toEqual([]);
        // With the clock stopped no wait for the panel can end. Only the search waits for the press.
        await page.clock.pauseAt(Date.now() + 60_000);
        await page.getByTestId('map-find').click();
        await expect.poll(() => asked.searches.length).toBe(1);
        expect(asked.searches[0]!.paths).toBe(true);
        await page.clock.resume();

        await expect(rowOf(page, 1)).toBeVisible();
        // On a phone the panel covered the position, which is put back in what is left before the search.
        await expect.poll(() => onTheMap(page, '[data-testid="map-position"]')).toBe(true);
        // The panel's own moves ask nothing more.
        await page.waitForTimeout(1500);
        expect(asked.searches).toHaveLength(1);
        await expect(page.getByTestId('route-area')).toHaveText(counted(4));
    });

    test(`brings a long list to its end by itself, and Back gives each row its place, on ${kind}`, async ({ page }) => {
        const asked = await catalogue(page);
        let arrive!: (answer: object) => void;
        asked.queue.push(part(101, 150, 130, true), new Promise<object>((resolve) => (arrive = resolve)));
        await page.setViewportSize({ width, height });
        await page.goto('/kart#find');
        const rows = page.locator('[data-testid^="route-row-"]');
        const coming = page.getByTestId('route-coming');
        // The number of them all stands from the first answer on.
        await expect(page.getByTestId('route-area')).toHaveText(counted(130));
        await expect(coming).toHaveClass(/route-now/);
        await expect(rows).toHaveCount(50);

        /** How far below the panel's top a row stands. */
        const stands = (n: number) =>
            rowOf(page, n).evaluate(
                (item) => item.getBoundingClientRect().top - item.closest('.map-finder')!.getBoundingClientRect().top,
            );
        /** Into the preview of a row in the middle of the panel and back, with `meanwhile` done there. */
        async function there(n: number, meanwhile: () => Promise<unknown> = async () => {}) {
            await rowOf(page, n).evaluate((item) => item.scrollIntoView({ block: 'center' }));
            await page.waitForTimeout(200);
            const before = await stands(n);
            await rowOf(page, n).click();
            await expect(title(page)).toHaveText(`Prøverute ${n}`);
            await meanwhile();
            await backToList(page);
            await expect(rowOf(page, n)).toBeFocused();
            await expect.poll(async () => Math.abs((await stands(n)) - before), `row ${n}`).toBeLessThan(1);
            await page.mouse.move(0, 0);
            // Focus that a press with a pointer gave back is not shown, and lights nothing.
            await expect(page.locator('.trip-lifted')).toHaveCount(0);
        }

        // Back in the middle of the loading: the rest comes while the preview is open.
        await there(130, async () => {
            arrive(part(151, 230, 130));
            await expect(page.locator('[data-testid^="route-row-"]')).toHaveCount(130);
        });
        await expect(coming).not.toHaveClass(/route-now/);
        expect(asked.searches).toHaveLength(2);
        expect(await rows.evaluateAll((all) => all.map((item) => Number(item.dataset.testid!.slice(-12))))).toEqual(
            Array.from({ length: 130 }, (_, at) => 101 + at),
        );
        // After a jump far down, and after the window was turned while the preview was open.
        await there(215);
        await there(170, async () => {
            await page.setViewportSize({ width: height, height: width });
            await page.waitForTimeout(300);
            await page.setViewportSize({ width, height });
            await page.waitForTimeout(300);
        });

        // Blocks of 50 look like one list: two rows stand as close over the edge as inside one, and Tab goes over it.
        const top = async (n: number) => (await rowOf(page, n).boundingBox())!.y;
        await rowOf(page, 150).focus();
        expect((await top(151)) - (await top(150))).toBeCloseTo((await top(150)) - (await top(149)), 1);
        await page.keyboard.press('Tab');
        await expect(rowOf(page, 151)).toBeFocused();
        await expect(rowOf(page, 151)).toBeInViewport();

        // Past them all with the keyboard.
        await list(page).evaluate((element) => (element.scrollTop = 0));
        const skip = page.getByTestId('route-skip');
        await expect(skip).toHaveCSS('opacity', '0');
        await rowOf(page, 101).focus();
        await page.keyboard.press('Shift+Tab');
        await expect(skip).toBeFocused();
        await expect(skip).toHaveCSS('opacity', '1');
        expect((await skip.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('route-end')).toBeFocused();
        // Back took the route out of the address, which is written a moment later.
        await expect.poll(() => new URL(page.url()).hash).toMatch(VIEW_ALONE);
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
    });
}

test('keeps the count in its place in the narrow column while more is coming', async ({ page }) => {
    const asked = await catalogue(page);
    let arrive!: (answer: object) => void;
    asked.queue.push(part(101, 150, 130, true), new Promise<object>((resolve) => (arrive = resolve)));
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.goto('/kart#find');
    await expect(page.getByTestId('route-coming')).toHaveClass(/route-now/);
    const field = page.getByTestId('route-search');
    const placeholder = nb['routes.search_count']!.replace('{count}', '130');
    await expect(field).toHaveAttribute('placeholder', placeholder);
    const coming = await field.boundingBox();
    const below = await list(page).boundingBox();
    arrive(part(151, 230, 130));
    await expect(page.getByTestId('route-coming')).not.toHaveClass(/route-now/);
    await expect(field).toHaveAttribute('placeholder', placeholder);
    await expect(page.getByTestId('route-area')).toHaveText(counted(130));
    expect(await field.boundingBox()).toEqual(coming);
    expect(await list(page).boundingBox()).toEqual(below);
});

for (const [why, refusal, said, button] of [
    ['an error', { status: 503 }, 'routes.state.partial', 'routes.rest'],
    [
        'a new publication',
        { status: 409, message: 'api.error.search_stale' },
        'routes.state.stale',
        'routes.search_again',
    ],
] as const) {
    test(`keeps the rows when the rest stops at ${why}, with one button under the last`, async ({ page }) => {
        const asked = await catalogue(page);
        asked.queue.push(part(101, 150, 60, true), refusal);
        await page.goto('/kart#find');
        const rows = page.locator('[data-testid^="route-row-"]');
        await expect(page.getByTestId('route-stopped')).toHaveText(nb[said]!);
        await expect(rows).toHaveCount(50);
        await page.waitForTimeout(800);
        expect(asked.searches).toHaveLength(2);
        const rest = page.getByTestId('route-rest');
        await expect(rest).toHaveText(nb[button]!);
        await rest.scrollIntoViewIfNeeded();
        const [last, under] = [(await rows.last().boundingBox())!, (await rest.boundingBox())!];
        expect(under.y).toBeGreaterThan(last.y + last.height);
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);

        const searching = button === 'routes.search_again';
        asked.queue.push(searching ? part(101, 160, 60) : part(151, 160, 60));
        await rest.click();

        await expect(rows).toHaveCount(60);
        await expect(page.getByTestId('route-stopped')).toHaveCount(0);
        // From where it stopped, or all over.
        expect((asked.searches[2] as { cursor?: string }).cursor).toBe(searching ? undefined : 'after-150');
    });
}

for (const lang of ['nb', 'nn', 'en', 'es'] as const) {
    test(`keeps the three searches and the card readable on a narrow phone with large text, ${lang}`, async ({
        page,
    }) => {
        const asked = await catalogue(page);
        asked.queue.push({ ...page1(), total: 175 });
        await page.setViewportSize({ width: 320, height: 568 });
        await page.goto(`${lang === 'nb' ? '' : `/${lang}`}/kart#find`);
        await expect(rowOf(page, 1)).toBeVisible();
        await page.addStyleTag({ content: 'html { font-size: 200% }' });
        await page.evaluate(() => document.fonts.ready);
        const scale = await box(page, '.map-scale');
        const credit = await box(page, '.map-credits-button > span');
        expect(scale.x + scale.width <= credit.x || scale.y + scale.height <= credit.y).toBe(true);
        for (const tab of ['mine', 'favourites', 'public']) {
            await page.getByTestId(`route-tab-${tab}`).click();
            const search = page.locator('.map-finder-field input:visible');
            await expect(search).toBeInViewport({ ratio: 1 });
            // The input's scroll width ignores a clipped placeholder.
            const room = await search.evaluate((input: HTMLInputElement) => {
                const measure = document.createElement('canvas').getContext('2d')!;
                measure.font = getComputedStyle(input, '::placeholder').font;
                return input.clientWidth - measure.measureText(input.placeholder).width;
            });
            expect(room, tab).toBeGreaterThanOrEqual(0);
        }
        await pressDot(page, 1, 2);
        await expect(title(page)).toBeFocused();
        const [name, facts, pages] = await Promise.all(
            ['.route-card-heading', '.route-quick', '.route-pages'].map((selector) => box(page, selector)),
        );
        expect(facts!.y).toBeGreaterThanOrEqual(name!.y + name!.height);
        expect(pages!.y).toBeGreaterThanOrEqual(facts!.y + facts!.height);
        expect(pages!.x).toBe(name!.x);
        for (const key of ['route-next', 'route-previous', 'route-favourite', 'map-finder-close']) {
            await expect(page.getByTestId(key)).toBeInViewport({ ratio: 1 });
        }
    });

    test(`cuts nothing in the field or the line under it on a narrow phone, ${lang}`, async ({ page }) => {
        const texts = JSON.parse(readFileSync(`lang/${lang}.json`, 'utf8')) as Record<string, string>;
        const asked = await catalogue(page);
        for (const width of [320, 390]) {
            await page.setViewportSize({ width, height: 800 });
            await page.goto(`${lang === 'nb' ? '' : `/${lang}`}/kart#find`);
            await page.reload();
            await expect(rowOf(page, 1)).toBeVisible();
            await stacked(page);
            const activities = page.getByTestId('route-activities');
            await activities.click();
            await page.getByTestId('route-all').click();
            await expect(activities).toContainText(texts['routes.activities.all']!);
            // From all of them one press takes that one alone: the longest word there is, then two of them.
            await page.getByTestId('route-activity-snowshoeing').click();
            await expect(activities).toContainText(texts['routes.activity.snowshoeing']!);
            await page.keyboard.press('Escape');
            await stacked(page);
            await activities.click();
            await page.getByTestId('route-activity-riding').click();
            await expect(activities).toContainText(texts['routes.activities.short']!.replace('{count}', '2'));
            await page.keyboard.press('Escape');
            await stacked(page);
            // The line's longest company: a failure's sentence beside its button, over the kept rows.
            await expect.poll(() => asked.queue.length).toBe(0);
            await page.waitForTimeout(1200);
            asked.queue.push({ status: 503 });
            await jumpTo(page, { lat: 61.7, lon: 8.45 }, 12);
            await expect(page.getByTestId('route-line-state')).toHaveText(texts['routes.list_failed']!);
            for (const testid of ['route-retry', 'route-line-state'])
                expect(
                    await page.getByTestId(testid).evaluate((part) => part.scrollWidth - part.clientWidth),
                    `the words of ${testid} are cut`,
                ).toBe(0);
        }
    });
}

for (const [kind, width, height] of [
    ['a phone', 390, 844],
    ['the narrowest phone', 320, 700],
    ['a desktop column', 1280, 800],
] as const) {
    test(`cuts no words and scrolls nowhere sideways with text at 200 % on ${kind}`, async ({ page }) => {
        const asked = await catalogue(page);
        // The longest heading there is: a count of three figures.
        asked.queue.push(part(1, 175, 175));
        await page.setViewportSize({ width, height });
        await page.goto('/kart#find');
        await expect(rowOf(page, 1)).toBeVisible();
        await page.addStyleTag({ content: 'html { font-size: 200% }' });
        const over = (locator: Locator) => locator.evaluate((element) => element.scrollWidth - element.clientWidth);
        await expect.poll(() => over(page.getByTestId('route-tabs'))).toBe(0);
        await expect.poll(() => over(page.getByTestId('map-finder'))).toBe(0);
        expect(await over(page.getByTestId('route-activities'))).toBe(0);
        expect(await over(page.locator(FIELD))).toBe(0);
        // The lines of a text that breaks keep apart: a line height grows with the letters.
        await expect.poll(() => crowded(page)).toEqual([]);
        await rowOf(page, 1).click();
        await expect(page.getByTestId('route-preview').getByTestId('route-credit')).toBeVisible();
        await expect.poll(() => crowded(page)).toEqual([]);
    });
}

/** The elements of the panel whose lines of text stand closer than their letters are tall, by class or name. */
const crowded = (page: Page) =>
    page.getByTestId('map-finder').evaluate((panel) =>
        [...panel.querySelectorAll<HTMLElement>('h2, h3, p, strong, li, span, a')]
            .filter((element) => !element.closest('[hidden], .sr-only, .map-badge') && element.textContent!.trim())
            .filter((element) => {
                const { lineHeight, fontSize } = getComputedStyle(element);
                return parseFloat(lineHeight) < 1.1 * parseFloat(fontSize);
            })
            .map((element) => element.className || element.tagName),
    );

for (const [kind, width, height] of [
    ['a phone on its side', 844, 390],
    ['a small phone on its side', 667, 375],
    ['the smallest phone', 320, 568],
] as const) {
    test(`keeps the activities inside the panel of a low window, on ${kind}`, async ({ page }) => {
        await catalogue(page);
        await page.setViewportSize({ width, height });
        await page.goto('/kart#find');
        await expect(rowOf(page, 1)).toBeVisible();
        const head = await box(page, HEAD);
        await page.getByTestId('route-activities').click();
        const sheet = page.getByTestId('route-chips');
        const panel = await box(page, '[data-testid="map-finder"]');
        const inside = async () => {
            const { y, height: tall } = (await sheet.boundingBox())!;
            return y + tall <= panel.y + panel.height;
        };
        await expect.poll(inside).toBe(true);
        // The last of them is reached by scrolling the sheet: the head and the field stay.
        await page.getByTestId('route-activity-other').click();
        await expect(page.getByTestId('route-activity-other')).toHaveAttribute('aria-pressed', 'true');
        expect(await box(page, HEAD)).toEqual(head);
    });
}

test('ends the rows and the credit where the field ends, beside a scrollbar that takes room', async ({
    playwright,
    baseURL,
}) => {
    // A browser of its own: the headless one hides every scrollbar, and with a mouse on most desktops one takes its room.
    const browser = await playwright.chromium.launch({
        executablePath: process.env.CHROME || undefined,
        ignoreDefaultArgs: ['--hide-scrollbars'],
    });
    const context = await browser.newContext({
        baseURL,
        viewport: { width: 1280, height: 800 },
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
        permissions: ['geolocation'],
        geolocation: HERE,
    });
    await steadyGeolocation(context);
    await withoutForecast(context);
    const page = await context.newPage();
    await page.addInitScript(() =>
        document.addEventListener('DOMContentLoaded', () => {
            const style = document.createElement('style');
            style.textContent = `.map-finder-scroll { scrollbar-width: auto !important; scrollbar-color: auto !important; }
                .map-finder-scroll::-webkit-scrollbar { width: 15px; }`;
            document.head.append(style);
        }),
    );
    const asked = await catalogue(page);
    asked.queue.push(part(1, 30, 30));
    await page.goto('/kart#find');
    await expect(rowOf(page, 1)).toBeVisible();
    const field = await box(page, FIELD);
    const scroller = list(page);
    expect(await scroller.evaluate((element: HTMLElement) => element.offsetWidth - element.clientWidth)).toBe(15);
    // Where the chevron ends: the row's edge less the room it leaves after it.
    const chevron = await rowOf(page, 1).evaluate(
        (row) => row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight),
    );
    const credit = await box(page, '[data-testid="route-public"] [data-testid="route-credit"]');
    expect([chevron, credit.x + credit.width]).toEqual([field.x + field.width, field.x + field.width]);
    expect(await scroller.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    await browser.close();
});

// Beside the map in both landscape sizes.
for (const [width, height] of [
    [844, 390],
    [667, 375],
] as const) {
    test(`has the count and a row in sight on a phone on its side of ${width}x${height}, and Enter puts its keyboard away`, async ({
        page,
    }) => {
        await catalogue(page);
        await page.setViewportSize({ width, height });
        await page.goto('/kart#find');
        await expect(rowOf(page, 1)).toBeVisible();
        const inSight = async (locator: Locator) => {
            const [panel, box] = [
                (await page.getByTestId('map-finder').boundingBox())!,
                (await locator.boundingBox())!,
            ];
            return box.y >= panel.y && box.y + box.height <= panel.y + panel.height;
        };
        await expect(page.getByTestId('route-search')).toHaveAttribute(
            'placeholder',
            nb['routes.search_count']!.replace('{count}', '4'),
        );
        await expect.poll(() => inSight(page.getByTestId('route-search'))).toBe(true);
        await expect.poll(() => inSight(rowOf(page, 1))).toBe(true);

        await page.setViewportSize({ width: 390, height: 844 });
        const field = page.getByTestId('route-search');
        await field.click();
        await field.press('Enter');
        await expect(field).not.toBeFocused();
    });
}

test('gives the activities two columns at every width, and one where the text is too large for two', async ({
    page,
}) => {
    await catalogue(page);
    await page.goto('/kart#find');
    await expect(rowOf(page, 1)).toBeVisible();
    await page.getByTestId('route-activities').click();
    const sheet = page.getByTestId('route-chips');
    const columns = () =>
        sheet
            .locator('[data-testid^="route-activity-"]')
            .evaluateAll((all) => new Set(all.map((one) => Math.round(one.getBoundingClientRect().x))).size);
    for (const width of [320, 390, 600, 667, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await expect.poll(columns, `at ${width} px`).toBe(2);
    }
    await page.setViewportSize({ width: 320, height: 700 });
    await page.addStyleTag({ content: 'html { font-size: 200% }' });
    await expect.poll(columns).toBe(1);
    expect(await sheet.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
});

test('starts a new answer at its top, from wherever the list was scrolled to', async ({ page }) => {
    const asked = await catalogue(page);
    asked.queue.push(part(1, 175, 175));
    await page.goto('/kart#find');
    await expect(rowOf(page, 1)).toBeVisible();
    const rows = list(page);
    const deep = async () => {
        await rows.evaluate((element) => (element.scrollTop = 4000));
        await expect(rowOf(page, 1)).not.toBeInViewport();
    };
    await deep();
    asked.queue.push(part(201, 330, 130));
    await page.getByTestId('route-search').fill('Prøve');
    await expect(rowOf(page, 201)).toBeInViewport();
    expect(await rows.evaluate((element) => element.scrollTop)).toBe(0);

    // After a move, where none of the rows in sight is among the new ones.
    await deep();
    asked.queue.push(part(401, 500, 100));
    await jumpTo(page, { lat: 61.7, lon: 8.45 }, 12);
    await expect(rowOf(page, 401)).toBeInViewport();
    expect(await rows.evaluate((element) => element.scrollTop)).toBe(0);
});

test('keeps the first row in sight in its place after a move, where it is among the new ones', async ({ page }) => {
    const asked = await catalogue(page);
    asked.queue.push(part(1, 175, 175));
    await page.goto('/kart#find');
    await expect(rowOf(page, 1)).toBeVisible();
    await list(page).evaluate((element) => (element.scrollTop = 4000));
    await page.waitForTimeout(300);
    const first = () =>
        list(page).evaluate((element) => {
            const top = element.getBoundingClientRect().top;
            const row = [...element.querySelectorAll<HTMLElement>('[data-testid^="route-row-"]')].find(
                (one) => one.getBoundingClientRect().bottom > top + 1,
            )!;
            return { id: row.dataset.testid!, top: Math.round(row.getBoundingClientRect().top - top) };
        });
    const stood = await first();
    // Five rows fewer stand before it.
    asked.queue.push(part(6, 180, 175));
    await pan(page, 120);
    await expect(rowOf(page, 180)).toBeAttached();
    await expect.poll(first).toEqual(stood);
});

for (const [kind, width, height] of [
    ['a desktop', 1280, 800],
    ['a phone', 390, 844],
] as const) {
    test(`says a failed search in sight at any depth, with Try again at the line's end, on ${kind}`, async ({
        page,
    }) => {
        const asked = await catalogue(page);
        asked.queue.push(part(1, 175, 175));
        await page.setViewportSize({ width, height });
        await page.goto('/kart#find');
        await expect(rowOf(page, 1)).toBeVisible();
        await list(page).evaluate((element) => (element.scrollTop = 4000));
        const line = page.getByTestId('route-line');
        const under = (await list(page).boundingBox())!;
        asked.queue.push({ status: 503 });
        await jumpTo(page, { lat: 61.7, lon: 8.45 }, 12);

        const said = page.getByTestId('route-line-state');
        await expect(said).toHaveText(nb['routes.list_failed']!);
        await expect(said).toBeInViewport();
        await expect(page.getByTestId('route-area')).toBeHidden();
        const again = page.getByTestId('route-retry');
        await expect(again).toBeInViewport();
        // The 44px target sits on the field's edge. The new message takes exactly its row from the list.
        const [stands, field] = [(await again.boundingBox())!, await box(page, FIELD)];
        expect(stands.height).toBe(44);
        expect(Math.abs(stands.x + stands.width - 5 - (field.x + field.width))).toBeLessThan(0.5);
        const shown = (await line.boundingBox())!;
        expect([shown.y, shown.height]).toEqual([under.y, 46]);
        expect(await list(page).boundingBox()).toEqual({
            ...under,
            y: under.y + shown.height,
            height: under.height - shown.height,
        });
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);

        asked.queue.push(part(201, 260, 60));
        await again.click();
        await expect(page.getByTestId('route-area')).toHaveText(counted(60));
        await expect(rowOf(page, 201)).toBeInViewport();
    });

    test(`guesses a block of rows out of sight as tall as it is drawn, on ${kind}`, async ({ page }) => {
        const asked = await catalogue(page);
        asked.queue.push(part(1, 175, 175));
        await page.setViewportSize({ width, height });
        await page.goto('/kart#find');
        await expect(rowOf(page, 1)).toBeVisible();
        const off = await page.getByTestId('route-results').evaluate(async (results) => {
            const frame = () => new Promise(requestAnimationFrame);
            const found: number[] = [];
            for (const block of results.querySelectorAll<HTMLElement>('.route-block')) {
                const guess = parseFloat(block.style.getPropertyValue('--high'));
                block.scrollIntoView();
                await frame();
                await frame();
                found.push(Math.round(block.getBoundingClientRect().height - guess));
            }
            return found;
        });
        expect(off).toEqual([0, 0, 0, 0]);
    });
}

test('keeps the panel open through a double click on Find routes', async ({ page }) => {
    await catalogue(page);
    await page.goto('/kart');
    await liveMapReady(page);
    const find = page.getByTestId('map-find');
    await find.dblclick();
    await expect(rowOf(page, 1)).toBeVisible();
    await expect(find).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('map-finder')).toBeVisible();
});

// With the list in a landscape column the pill sits above the credits, clear of the controls.
for (const [width, height] of [
    [844, 390],
    [667, 375],
] as const) {
    test(`keeps the pill "Zoom in to see the routes" in its place at ${width}x${height}`, async ({ page }) => {
        await catalogue(page);
        await page.route('**/api/routes/map**', (route) =>
            new URL(route.request().url()).pathname === '/api/routes/map'
                ? route.fulfill({ json: { tiles: '/api/routes/map/t/{z}/{x}/{y}', minzoom: 6, maxzoom: 12 } })
                : route.fulfill({ status: 204 }),
        );
        await page.setViewportSize({ width, height });
        await page.goto('/kart#find');
        await expect(rowOf(page, 1)).toBeVisible();
        await jumpTo(page, { lat: HERE.latitude, lon: HERE.longitude }, 7);
        const pill = page.getByTestId('route-zoom-in');
        await expect(pill).toBeVisible();
        const [map, at] = [await box(page, '.map-canvas'), (await pill.boundingBox())!];
        expect(at.x).toBeGreaterThanOrEqual(map.x);
        expect(at.x + at.width).toBeLessThanOrEqual(map.x + map.width);
        const scale = await box(page, '.map-scale > *');
        const credits = await box(page, '[data-testid="map-credits-button"]');
        expect(at.y + at.height).toBeLessThanOrEqual(Math.min(credits.y, scale.y));
        expect(at.y).toBeGreaterThanOrEqual(map.y);
        const locate = await box(page, '[data-testid="map-layers"]');
        expect(at.x + at.width).toBeLessThanOrEqual(locate.x);
    });
}

test('finds a name anywhere: those in the area first, then the others with how far off they are', async ({ page }) => {
    const asked = await catalogue(page);
    await open(page);
    const elsewhere = { ...row(ROUTES[1]), marker: [8.31, 62.1], starts_inside: false };
    asked.queue.push({ revision: '7', results: [row(ROUTES[0]), elsewhere], total: 2, in_area: 1, notice });

    await page.getByTestId('route-search').fill('Test');

    await expect(page.getByTestId('route-elsewhere')).toHaveText(nb['routes.elsewhere']!);
    await expect(page.getByTestId('route-area')).toHaveText(nb['routes.area.view_one']!);
    await expect(rowOf(page, 2)).toContainText('km unna');
    await expect(rowOf(page, 1)).not.toContainText('unna');
    expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);

    asked.queue.push({ revision: '7', results: [], total: 0, in_area: 0, notice });
    await page.getByTestId('route-search').fill('Testen');
    await expect(page.getByTestId('route-state')).toHaveText(nb['routes.state.empty_name_anywhere']!);
    await expect(page.getByTestId('route-widen')).toHaveCount(0);
    await page.getByTestId('route-every-activity').click();
    await expect.poll(() => asked.searches.at(-1)!.activities!.length).toBe(8);
});

test('a camera-only link after closing a loading preview cannot restore that selection', async ({ page }) => {
    const asked = await catalogue(page);
    await open(page);
    const release = asked.hold(uuid(3));
    await rowOf(page, 3).click();
    await expect.poll(() => asked.previews).toEqual([uuid(3)]);
    await page.getByTestId('map-finder-close').click();
    await expect(page.getByTestId('map-finder')).toBeHidden();
    await expect(title(page)).toBeHidden();
    await page.evaluate(() => {
        location.hash = '#12.8/61.68/8.38';
    });
    await expect(page.getByTestId('route-card')).toBeHidden();
    release();
    await page.waitForTimeout(500);
    expect(await lineSource(page)).toBe(false);
    expect(new URL(page.url()).hash).not.toContain('r=');
});

test('asks for one preview for a press, and a late one never takes the place of a newer', async ({ page }) => {
    const asked = await catalogue(page);
    await open(page);
    const release = asked.hold(uuid(1));

    await rowOf(page, 1).click();
    await backToList(page);
    await rowOf(page, 3).click();
    await expect(page.getByTestId('route-preview-reason')).toBeVisible();
    await expect.poll(() => pieces(page)).toEqual(lineAt(ROUTES[2].marker));
    release();
    await page.waitForTimeout(500);

    await expect(title(page)).toHaveText('Øvelsesrunden');
    expect(await pieces(page)).toEqual(lineAt(ROUTES[2].marker));
    expect(asked.previews).toEqual([uuid(1), uuid(3)]);
});

for (const [kind, width, height] of [
    ['a desktop', 1280, 800],
    ['a phone', 390, 844],
] as const) {
    test(`compares and returns on ${kind}: the line on the map, and Back to the same place`, async ({ page }) => {
        const asked = await catalogue(page);
        await page.setViewportSize({ width, height });
        await open(page);
        // Dragged a little by the person, so that "the same place" is not just where the map began.
        await jumpTo(page, { lat: 61.6367, lon: 8.3142 }, 14);
        const before = await camera(page);
        // Some way down where the list scrolls, which on a phone it does: to its end line.
        await list(page).evaluate((rows) => (rows.scrollTop = 30));
        const scroll = await list(page).evaluate((rows) => rows.scrollTop);
        if (width < 920) expect(scroll).toBeGreaterThan(0);

        await rowOf(page, 4).click();

        await expect(title(page)).toHaveText('Lange eksempelveien');
        await expect(title(page)).toBeFocused();
        // The whole route is drawn, and the whole of it is framed, above the panel and clear of its edges.
        await expect.poll(() => pieces(page)).toEqual(fullOf(ROUTES[3]));
        expect(unbroken(await pieces(page))).toBe(true);
        await expect.poll(() => camera(page)).not.toEqual(before);
        await expect.poll(() => wholeOnTheMap(page, [7.9, 61.4, 8.7, 61.9])).toBe(true);
        expect((await camera(page))[2]!).toBeLessThan(10);
        // From this far out its own line tells which it is: once that is drawn the route has no dot.
        await expect.poll(async () => (await dots(page)).filter((ids) => ids.includes(uuid(4)))).toEqual([]);

        await backToList(page);
        await expect(rowOf(page, 4)).toBeFocused();
        await expect.poll(() => camera(page)).toEqual(before);
        expect(await list(page).evaluate((rows) => rows.scrollTop)).toBe(scroll);
        await expect.poll(() => lineSource(page)).toBe(false);
        await page.waitForTimeout(1500);
        expect(asked.searches).toHaveLength(1);
        expect(asked.previews).toEqual([uuid(4)]);
    });
}

test('has the whole of a chosen long route on the map at every zoom and after a pan', async ({ page }) => {
    await catalogue(page);
    await open(page);
    await rowOf(page, 4).click();
    // The coarse line of the preview comes first, and is whole too: the one to compare with is the full one.
    const drawn = fullOf(ROUTES[3]);
    await expect.poll(() => pieces(page)).toEqual(drawn);
    const [lon, lat] = ROUTES[3].marker;
    // Far in along the coarse part outside the window, at the framed zoom, and far out.
    for (const [place, zoom] of [
        [{ lat, lon }, 15],
        [{ lat: lat - 0.05, lon: lon - 0.087 }, 14],
        [{ lat: lat + 0.05, lon: lon + 0.074 }, 13],
        [{ lat, lon }, 10],
        [{ lat, lon }, 7],
    ] as const) {
        await jumpTo(page, place, zoom);
        await page.waitForTimeout(150);
        expect(await pieces(page), `zoom ${zoom}`).toEqual(drawn);
        // And the map draws it there: something of the line stands on the part that is looked at.
        await expect
            .poll(() =>
                page.evaluate(() => {
                    const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
                    return host[Symbol.for('turlink.live-map')].map.queryRenderedFeatures({ layers: ['found-route'] })
                        .length;
                }),
            )
            .toBeGreaterThan(0);
    }
});

test('takes one step with Back in a route, also for a double click', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await catalogue(page);
    await open(page);
    await rowOf(page, 3).click();
    await expect(title(page)).toBeVisible();

    // A second press must leave the list open.
    await page.getByTestId('route-back').dblclick();
    await expect(rowOf(page, 3)).toBeFocused();
    await expect(page.getByTestId('route-preview')).toHaveCount(0);
    await expect(page.getByTestId('map-finder')).toBeVisible();

    // ✕ takes a press this soon after its step for a part of the one before it.
    await page.waitForTimeout(450);
    await page.getByTestId('map-finder-close').click();
    await expect(page.getByTestId('map-finder')).toHaveCount(0);
});

test('Escape returns to the list and an empty map press releases the selection', async ({ page }) => {
    await catalogue(page);
    await open(page);
    await rowOf(page, 3).click();
    await page.getByTestId('route-preview-reason').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('route-preview')).toHaveCount(0);
    await expect(rowOf(page, 3)).toBeVisible();
    await rowOf(page, 3).click();
    await expect(page.getByTestId('route-preview-reason')).toBeVisible();
    await page.mouse.click(1100, 180);
    await expect(title(page)).toBeHidden();
    await expect(page.getByTestId('map-finder')).toHaveCount(0);
    await expect.poll(() => lineSource(page)).toBe(false);
    await expect.poll(() => new URL(page.url()).hash).not.toContain('r=');
});

for (const [width, height] of [
    [1280, 800],
    [1920, 1080],
] as const) {
    test(`has the map and the panel down to the window's lower edge with a route open, at ${width}x${height}`, async ({
        page,
    }) => {
        await catalogue(page);
        await page.setViewportSize({ width, height });
        await open(page);
        await rowOf(page, 3).click();
        await expect(page.getByTestId('route-preview')).toBeVisible();
        const lower = async (selector: string) => {
            const { y, height: tall } = await box(page, selector);
            return Math.round(y + tall);
        };
        await expect.poll(() => lower('canvas.maplibregl-canvas')).toBe(height);
        await expect.poll(() => lower('[data-testid="map-finder"]')).toBe(height);
    });
}

test('leaves the map where the person put it after the framing, and asks about it after Back', async ({ page }) => {
    const asked = await catalogue(page);
    await open(page);
    await rowOf(page, 3).click();
    await expect.poll(() => lineSource(page)).toBe(true);
    // Far enough that what is on show is another area than the one searched.
    for (let step = 0; step < 6; step++) await page.getByTestId('map-zoom-out').click();
    await page.waitForTimeout(1500);
    expect(asked.searches).toHaveLength(1);
    const put = await camera(page);

    await backToList(page);

    await expect.poll(() => asked.searches.length).toBe(2);
    expect(await camera(page)).toEqual(put);
});

for (const [kind, width, height] of [
    ['a desktop', 1280, 800],
    ['a phone', 390, 844],
] as const) {
    test(`keeps the list header still and the card's full name clear of its controls on ${kind}`, async ({ page }) => {
        const long = 'Den lange eksempelveien rundt hele prøvevannet og tilbake igjen';
        const asked = await catalogue(page);
        const longRoute = { ...ROUTES[2], name: long } as unknown as Made;
        asked.queue.push({
            ...page1(),
            results: ROUTES.map((made) => row(made.n === 3 ? longRoute : made)),
        });
        await page.route(`**/api/routes/${uuid(3)}?*`, (route) => route.fulfill({ json: previewOf(longRoute) }));
        await page.setViewportSize({ width, height });
        await open(page);
        const cross = page.getByTestId('map-finder-close');
        const stood = await cross.boundingBox();
        await page.getByTestId('route-tab-mine').click();
        await expect(page.getByTestId('map-finder-mine-view')).toBeVisible();
        expect(await cross.boundingBox()).toEqual(stood);
        await page.getByTestId('route-tab-public').click();
        await rowOf(page, 3).click();
        await expect(title(page)).toBeFocused();
        await expect(title(page)).toHaveText(long);
        const said = await title(page).evaluate((heading: HTMLElement) => ({
            lines: Math.round(heading.clientHeight / parseFloat(getComputedStyle(heading).lineHeight)),
            over: heading.scrollWidth - heading.clientWidth,
        }));
        expect(said.over).toBe(0);
        expect(said.lines).toBeGreaterThan(1);
        const name = (await title(page).boundingBox())!;
        const details = await box(page, '.route-cap-details');
        const close = (await cross.boundingBox())!;
        expect([close.width, close.height]).toEqual([44, 44]);
        expect(name.x + name.width).toBeLessThanOrEqual(close.x);
        expect(details.y).toBeGreaterThanOrEqual(name.y + name.height);
        await backToList(page);
        await expect(rowOf(page, 3)).toBeFocused();
        expect(await cross.boundingBox()).toEqual(stood);
        await pressDot(page, 1, 2);
        await expect(page.getByTestId('route-card')).toBeVisible();
        await page.getByTestId('route-pages').click();
        await expect(page.getByTestId('route-pick')).toBeVisible();
        await expect(cross).toBeInViewport({ ratio: 1 });
    });
}

test('closes the activities with a press on the list behind them, and opens nothing by it', async ({ page }) => {
    const asked = await catalogue(page);
    await open(page);
    const activities = page.getByTestId('route-activities');
    await activities.click();
    await expect(activities).toHaveAttribute('aria-expanded', 'true');
    // The last row is clear of the sheet or under its shade: either way the press lands on the shade, not on the row.
    const under = (await list(page).boundingBox())!;
    await page.mouse.click(under.x + under.width / 2, under.y + under.height - 8);
    await expect(activities).toHaveAttribute('aria-expanded', 'false');
    await expect(activities).toBeFocused();
    await expect(rowOf(page, 1)).toBeVisible();
    expect(asked.previews).toEqual([]);
    // Find routes always brings up the list. The close button dismisses it.
    const find = page.getByTestId('map-find');
    await expect(find).toHaveAttribute('aria-expanded', 'true');
    await find.click();
    await expect(rowOf(page, 1)).toBeVisible();
    await expect(find).toHaveAttribute('aria-expanded', 'true');
    await page.getByTestId('map-finder-close').click();
    await expect(page.getByTestId('map-finder')).toHaveCount(0);
    await expect(find).toHaveAttribute('aria-expanded', 'false');
});

test('lists the routes beside a hidden zone, and asks as it would with none', async ({ page }) => {
    const asked = await catalogue(page);
    await open(page);
    const without = asked.searches[0];
    // A zone round the position, in the store the app reads its zones from (the store is not there in another database).
    await page.evaluate(
        (zone) =>
            new Promise<void>((done, failed) => {
                const request = indexedDB.open('turlink-record');
                request.onerror = () => failed(request.error);
                request.onsuccess = () => {
                    const transaction = request.result.transaction('zones', 'readwrite');
                    transaction.objectStore('zones').put(zone);
                    transaction.oncomplete = () => {
                        request.result.close();
                        done();
                    };
                };
            }),
        { id: 1, lat: HERE.latitude, lon: HERE.longitude, radius: 500, shift: { bearing: 0, fraction: 0.3 } },
    );

    await page.reload();

    await liveMapReady(page);
    await expect(rowOf(page, 1)).toBeVisible();
    expect(asked.searches).toHaveLength(2);
    expect(asked.searches[1]).toEqual(without);
});

test('lists what stands on one spot to choose among, and makes the dot of the row stronger', async ({ page }) => {
    await catalogue(page);
    await open(page);
    expect((await dots(page)).sort()).toEqual([idsOf(1, 2), idsOf(3), idsOf(4)]);
    await rowOf(page, 3).hover();
    await expect.poll(() => strong(page)).toEqual([idsOf(3)]);
    const dot = await dotAt(page, 4);
    await page.mouse.move(dot.x, dot.y);
    await expect(rowOf(page, 4)).toHaveClass(/trip-lifted/);
    // Seen, not only said: its field is another than its neighbour's.
    const field = (n: number) => rowOf(page, n).evaluate((row) => getComputedStyle(row).backgroundColor);
    await expect.poll(async () => (await field(4)) !== (await field(3))).toBe(true);

    const before = await camera(page);
    await pressDot(page, 1, 2);
    const card = page.getByTestId('route-card');
    const counter = page.getByTestId('route-pages');
    await expect(card).toBeVisible();
    await expect(counter).toHaveText('1 av 2 her');
    await expect(title(page)).toHaveText('Prøvestien');
    expect(await axeViolations(page, '[data-testid="route-card"]')).toEqual([]);
    const star = card.getByTestId('route-favourite');
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('route-previous').click();
    await expect(counter).toHaveText('2 av 2 her');
    await expect(title(page)).toHaveText('Testløypa');
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    await page.getByTestId('route-next').click();
    await expect(counter).toHaveText('1 av 2 her');
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    expect(await camera(page)).toEqual(before);
    await counter.click();
    const picker = page.getByTestId('route-pick');
    await expect(picker.getByRole('heading')).toHaveText('2 på samme sted');
    await expect(picker.getByTestId(`route-choice-${uuid(1)}`)).toBeFocused();
    await picker.getByTestId(`route-choice-${uuid(2)}`).click();
    await expect(card).toBeVisible();
    await expect(title(page)).toHaveText('Testløypa');
    const titleStyle = () =>
        title(page).evaluate((node) => {
            const style = getComputedStyle(node);
            return [style.font, style.letterSpacing, style.color, style.textAlign];
        });
    const compact = await titleStyle();
    await title(page).click();
    await expect(page.getByTestId('route-preview')).toBeVisible();
    await expect(title(page)).toHaveRole('heading');
    await expect(title(page)).toHaveText('Testløypa');
    expect(await titleStyle()).toEqual(compact);
    await page.keyboard.press('Escape');
    await expect(card).toBeVisible();
    await expect(counter).toHaveText('2 av 2 her');
    await expect.poll(() => camera(page)).toEqual(before);
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await expect(rowOf(page, 1)).toBeVisible();
});

for (const phone of [false, true]) {
    test(`card arrows bring an offscreen path back into view on ${phone ? 'phone' : 'desktop'}`, async ({ page }) => {
        await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 800 });
        const asked = await catalogue(page);
        await open(page);
        await pressDot(page, 1, 2);
        const card = page.getByTestId('route-card');
        await expect(card).toBeVisible();
        await expect.poll(() => pieces(page)).toEqual(lineAt(ROUTES[0].marker));
        for (const [arrow, route] of [
            ['next', ROUTES[1]],
            ['previous', ROUTES[0]],
        ] as const) {
            await jumpTo(page, { lat: 61.7, lon: 8.45 }, 14);
            const seen = async () => {
                const { x, y, width, height } = (await page.getByTestId('map-canvas').boundingBox())!;
                const pane = (await card.boundingBox())!;
                for (const point of lineAt(route.marker)[0]!) {
                    const [px, py] = await ground(page, [point[0]!, point[1]!]);
                    if (px! < x || px! > x + width || py! < y || py! > y + height) return false;
                    if (px! >= pane.x && px! <= pane.x + pane.width && py! >= pane.y && py! <= pane.y + pane.height)
                        return false;
                }
                return true;
            };
            expect(await seen()).toBe(false);
            await card.getByTestId('route-' + arrow).click();
            await expect(title(page)).toHaveText(route.name);
            await expect.poll(seen).toBe(true);
            // With no overview tiles the path itself must still join the two visible ends.
            await expect.poll(() => pieces(page)).toEqual(lineAt(route.marker));
            await expect(card).toBeVisible();
        }
        expect(asked.searches).toHaveLength(1);
        expect(asked.previews).toEqual([uuid(1), uuid(2)]);
    });
}

test.describe('a busy spot on a phone', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

    test('six routes start in the picker and a swipe changes just the card', async ({ page }) => {
        const asked = await catalogue(page);
        const made = manyOf(101, 106).map((item) => ({ ...item, marker: ROUTES[0].marker }) as Made);
        asked.queue.push({ ...page1(made), total: made.length });
        await page.goto('/kart#find');
        await expect(rowOf(page, 101)).toBeVisible();
        const before = await ground(page, ROUTES[0].marker);
        await pressDot(page, ...made.map((item) => item.n));
        const picker = page.getByTestId('route-pick');
        await expect(picker.getByRole('listitem')).toHaveCount(6);
        await expect(picker.getByRole('heading')).toHaveText('6 på samme sted');
        await picker.getByTestId(`route-choice-${uuid(102)}`).tap();
        await expect(title(page)).toHaveText('Prøverute 102');
        await expect(page.getByTestId('route-pages')).toHaveText('2 av 6 her');
        const at = (await title(page).boundingBox())!;
        await touchDrag(page, { x: at.x + at.width - 10, y: at.y + at.height / 2 }, { x: -90 });
        await expect(title(page)).toHaveText('Prøverute 103');
        await expect(page.getByTestId('route-pages')).toHaveText('3 av 6 her');
        await expect(page.getByTestId('route-preview')).toHaveCount(0);
        expect(await ground(page, ROUTES[0].marker)).toEqual(before);
        expect(asked.searches).toHaveLength(1);
        await page.getByTestId('route-pages').tap();
        await expect(picker.getByTestId(`route-choice-${uuid(103)}`)).toHaveClass(/trip-lifted/);
        await page.keyboard.press('Escape');
        await expect(title(page)).toHaveText('Prøverute 103');
    });
});

test.describe('without permission and without a position', () => {
    test.use({ permissions: [], geolocation: undefined });

    test('searches what the map shows, and offers a wider area only on a press', async ({ page }) => {
        const asked = await catalogue(page);
        asked.queue.push({ revision: '7', results: [], notice });
        await page.goto('/kart#find');
        await expect(page.getByTestId('route-state')).toHaveText(nb['routes.state.empty']!);
        await expect(page.getByTestId('route-nearby')).toHaveCount(0);
        await expect(page.getByTestId('map-position')).toHaveCount(0);
        // The map's start view is over the widest that may be widened again.
        const first = asked.searches[0]!.box;
        const widen = page.getByTestId('route-widen');
        if (await widen.count()) {
            await widen.click();
            await expect(rowOf(page, 1)).toBeVisible();
            expect(asked.searches[1]!.box[2]! - asked.searches[1]!.box[0]!).toBeGreaterThan(first[2]! - first[0]!);
        }
        expect(asked.searches.length).toBeLessThanOrEqual(2);
    });
});

test('an empty list centres its message and retry action and recovers in place', async ({ page }) => {
    const asked = await catalogue(page);
    asked.queue.push({ status: 503 }, part(1, 3, 3));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/kart#find');
    const retry = page.getByTestId('route-retry');
    const message = page.getByTestId('route-line-state');
    await expect(retry).toBeInViewport();
    await expect(message).toHaveCSS('text-align', 'center');
    const button = (await retry.boundingBox())!;
    const panel = (await page.getByTestId('map-finder').boundingBox())!;
    expect(Math.abs(button.x + button.width / 2 - panel.x - panel.width / 2)).toBeLessThan(5);
    expect(button.height).toBeGreaterThanOrEqual(44);
    await retry.click();
    await expect(rowOf(page, 1)).toBeInViewport();
    await expect(retry).toHaveCount(0);
});

test('widens a search that found nothing, only when that is pressed', async ({ page }) => {
    const asked = await catalogue(page);
    asked.queue.push({ revision: '7', results: [], notice });
    await page.goto('/kart#find');
    await expect(page.getByTestId('route-state')).toHaveText(nb['routes.state.empty']!);
    await page.waitForTimeout(800);
    expect(asked.searches).toHaveLength(1);

    const before = await camera(page);
    await page.getByTestId('route-widen').click();

    await expect(rowOf(page, 1)).toBeVisible();
    await expect.poll(() => camera(page)).toEqual([before[0], before[1], before[2]! - 1, before[3], before[4]]);
    const [first, second] = asked.searches.map(({ box }) => box[2]! - box[0]!);
    expect(second).toBeGreaterThan(first!);
    await page.waitForTimeout(1100);
    expect(asked.searches).toHaveLength(2);
});

test('one press keeps widening until routes appear and then stops', async ({ page }) => {
    const asked = await catalogue(page);
    asked.queue.push(page1([]), page1([]), page1([]));
    await page.goto('/kart#find');
    const widen = page.getByTestId('route-widen');
    await expect(widen).toBeVisible();
    const before = await camera(page);
    await widen.click();
    await expect(rowOf(page, 1)).toBeVisible({ timeout: 8000 });
    await page.waitForTimeout(1100);
    expect(asked.searches).toHaveLength(4);
    expect(await camera(page)).toEqual([before[0], before[1], before[2]! - 3, before[3], before[4]]);
    expect(
        asked.searches.every(
            (search) => JSON.stringify(search.activities) === JSON.stringify(asked.searches[0]!.activities),
        ),
    ).toBe(true);
});

test('an empty search at the area limit cannot widen again', async ({ page }) => {
    const asked = await catalogue(page);
    asked.queue.push(...Array.from({ length: 5 }, () => page1([])));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/kart#10/61.6365/8.3135&find');
    const widen = page.getByTestId('route-widen');
    await widen.click();
    await expect.poll(() => asked.searches.length, { timeout: 7000 }).toBe(3);
    await expect(page.getByTestId('route-state')).toHaveText(nb['routes.state.empty']!);
    await expect(widen).toBeHidden();
    await page.waitForTimeout(1200);
    expect(asked.searches).toHaveLength(3);
});

test('zooming straight back in cancels widening before another search is needed', async ({ page, context }) => {
    const asked = await catalogue(page);
    asked.queue.push(page1([]));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.clock.install();
    await page.goto('/kart#find');
    const widen = page.getByTestId('route-widen');
    await expect(widen).toBeEnabled();
    // The second press must beat the settled-map search, even when drawing the new tiles takes longer.
    await page.clock.pauseAt(Date.now() + 60_000);
    await widen.click();
    await page.getByTestId('map-zoom-in').click();
    await page.clock.runFor(1100);
    await expect(widen).toBeEnabled();
    expect(asked.searches).toHaveLength(1);
    await page.clock.resume();
    await context.setOffline(true);
    await expect(widen).toBeDisabled();
    await context.setOffline(false);
    await expect(widen).toBeEnabled();
});

test('a pan during a wider search leaves the next empty view alone', async ({ page }) => {
    const asked = await catalogue(page);
    let release!: (next: object) => void;
    asked.queue.push(page1([]), new Promise((resolve) => (release = resolve)), page1([]));
    await page.goto('/kart#find');
    await page.getByTestId('route-widen').click();
    await expect.poll(() => asked.searches.length).toBe(2);
    await pan(page, 180, 0);
    release(page1([]));
    await expect.poll(() => asked.searches.length).toBe(3);
    await page.waitForTimeout(1300);
    expect(asked.searches).toHaveLength(3);
    await expect(page.getByTestId('route-widen')).toBeEnabled();
});

test('closing the results beside a searched route keeps its details, line and map view', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const asked = await catalogue(page);
    await open(page);
    const route = ROUTES[3];
    await page.getByTestId('route-search').fill('Lange');
    await expect.poll(() => asked.searches.at(-1)?.text).toBe('Lange');
    await rowOf(page, route.n).click();
    await expect(title(page)).toHaveText(route.name);
    await expect.poll(() => pieces(page)).toEqual(fullOf(route));
    await expect.poll(async () => (await camera(page))[2]!).toBeLessThan(10);
    const framed = await camera(page);

    await page.getByTestId('route-list-close').click();
    await expect(page.getByTestId('route-search')).toBeHidden();
    await expect(title(page)).toBeFocused();
    await expect(title(page)).toHaveText(route.name);
    await expect(page).toHaveURL(new RegExp('r=' + encodeRouteId(uuid(route.n))));
    await expect.poll(() => pieces(page)).toEqual(fullOf(route));
    await expect.poll(() => wholeOnTheMap(page, [7.9, 61.4, 8.7, 61.9])).toBe(true);
    expect(await camera(page)).toEqual(framed);
    await page.getByTestId('map-finder-close').click();
    await expect(title(page)).toBeHidden();
    await expect.poll(() => lineSource(page)).toBe(false);
    await expect(page.getByTestId('route-search')).toBeHidden();
    expect(await camera(page)).toEqual(framed);
});

test('wide details sit directly under the weather beside the list, even with a short window', async ({
    page,
    baseURL,
}) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await weather(page, baseURL!);
    await catalogue(page);
    await open(page);
    const chip = page.getByTestId('map-weather');
    await expect(chip).toBeVisible();
    await rowOf(page, 3).click();
    await expect(title(page)).toHaveText(ROUTES[2].name);
    const weatherBox = (await chip.boundingBox())!;
    const panel = (await page.getByTestId('route-open').boundingBox())!;
    expect(panel.x).toBe(weatherBox.x);
    expect(panel.y).toBe(weatherBox.y + weatherBox.height + 12);
    expect(panel.y + panel.height).toBeLessThanOrEqual(720 - 12);
    expect(panel.width).toBe(368);
});

for (const width of [320, 1280]) {
    test(`a network has its own measurements and leaves the weather clear at ${width}px`, async ({ page, baseURL }) => {
        await page.setViewportSize({ width, height: width === 320 ? 568 : 800 });
        await weather(page, baseURL!, { stale: width === 320 });
        await catalogue(page);
        const route = ROUTES[2];
        const name = 'Den lange eksempelveien langs fjorden';
        await page.route(`**/api/routes/${uuid(3)}*`, async (request) => {
            if (new URL(request.request().url()).pathname !== `/api/routes/${uuid(3)}`) return request.fallback();
            await request.fulfill({
                json: {
                    ...previewOf(route),
                    result: {
                        ...summary(route),
                        name,
                        shape: 'network',
                        length_m: undefined,
                        mapped_m: 12600,
                        segment_count: 17,
                        road_m: 830,
                        added_on: '2026-12-19',
                        follow_reason: 'catalogue.follow.network',
                    },
                },
            });
        });
        await page.goto(`/kart#14/61.6365/8.3135&r=${encodeRouteId(uuid(3))}`);
        await expect(page.getByTestId('route-details-length')).toContainText('12,6 km');
        await expect(page.getByTestId('route-details-added')).toContainText('19. des. 2026');
        await expect(page.getByTestId('route-preview-title')).toHaveText(name);
        const preview = page.getByTestId('route-preview');
        expect(await preview.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await expect(page.getByTestId('route-details').locator('dd')).toHaveCount(1);
        await expect(page.getByTestId('route-details-road')).toContainText('830 m');
        await expect(page.getByTestId('route-details-segments')).toHaveCount(0);
        await expect(page.getByTestId('route-details-source')).toContainText('Kartverket');
        const weatherButton = page.getByTestId('map-weather');
        await expect(weatherButton).toBeVisible();
        const chip = (await weatherButton.boundingBox())!;
        const details = (await page.getByTestId('route-open').boundingBox())!;
        expect(details.y).toBeGreaterThanOrEqual(chip.y + chip.height);
        if (process.env.TURLINK_SHOTS)
            await page.screenshot({ path: `${process.env.TURLINK_SHOTS}/network-${width}.png` });
        await page.getByTestId('map-finder-close').click();
        await expect(page.getByTestId('map-finder')).toBeHidden();
        await expect(weatherButton).toBeVisible();
        await expect.poll(() => lineSource(page)).toBe(false);
    });
}

for (const from of ['list', 'map'] as const) {
    test(`a route chosen from the ${from} remains visible through a pan and is released on close`, async ({
        page,
        baseURL,
    }) => {
        if (from === 'map') {
            await page.setViewportSize({ width: 390, height: 844 });
            await weather(page, baseURL!);
        }
        const asked = await catalogue(page);
        await open(page);
        if (from === 'list') await rowOf(page, 3).click();
        else {
            await pressDot(page, 3);
            await expect(page.getByTestId('route-open')).toBeVisible();
            await expect(page.getByTestId('route-card')).toHaveCount(0);
            await expect(title(page)).toHaveText(ROUTES[2].name);
            await expect(page.getByTestId('route-preview')).toBeVisible();
            expect(await axeViolations(page, '[data-testid="route-open"]')).toEqual([]);
        }
        await expect.poll(() => pieces(page)).toEqual(lineAt(ROUTES[2].marker));
        const close = page.getByTestId('map-finder-close');
        await expect(close).toHaveAccessibleName(nb['nav.close']!);
        await expect(close).toBeInViewport({ ratio: 1 });
        await expect(page).toHaveURL(new RegExp('r=' + encodeRouteId(uuid(3))));
        await pan(page, 40, 0);
        await expect(title(page)).toHaveText(ROUTES[2].name);
        await expect(page.getByTestId('route-preview')).toBeVisible();
        expect(await pieces(page)).toEqual(lineAt(ROUTES[2].marker));
        const framed = await camera(page);
        await page.getByTestId('map-layers').click();
        await page.keyboard.press('Escape');
        await expect(title(page)).toBeVisible();
        expect(await pieces(page)).toEqual(lineAt(ROUTES[2].marker));
        expect(await camera(page)).toEqual(framed);
        await expect.poll(() => dots(page)).toEqual([]);
        if (process.env.TURLINK_SHOTS)
            await page.screenshot({ path: `${process.env.TURLINK_SHOTS}/selected-${from}.png` });
        await close.click();
        await expect(page.getByTestId('map-finder')).toBeHidden();
        await expect(title(page)).toBeHidden();
        await expect.poll(() => lineSource(page)).toBe(false);
        await expect.poll(() => new URL(page.url()).hash).toMatch(VIEW_ALONE);
        expect(asked.previews).toEqual([uuid(3)]);
        expect(asked.lines).toEqual([uuid(3)]);
        expect(asked.searches).toHaveLength(1);
    });
}

for (const theme of ['dark', 'light'] as const) {
    test(`is used with the keyboard and passes axe, ${theme}`, async ({ page }) => {
        await page.addInitScript((value) => localStorage.setItem('turlink-theme', value), theme);
        await catalogue(page);
        await open(page);
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
        // The drawing of a row can be seen on its box: at least 3:1.
        const contrast = await page
            .locator('.route-drawing')
            .first()
            .evaluate((drawing) => {
                const light = (color: string) => {
                    const [r, g, b] = color.match(/\d+(\.\d+)?/g)!.map((value) => {
                        const part = Number(value) / 255;
                        return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
                    });
                    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
                };
                const style = getComputedStyle(drawing);
                const [a, b] = [light(style.stroke), light(style.backgroundColor)];
                return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
            });
        expect(contrast).toBeGreaterThanOrEqual(3);

        await page.getByTestId('route-activities').click();
        // The sheet is as wide as the field, 6 px under it; its ticks stand in one column, its rows are 44 px.
        const [field, sheet] = [await box(page, FIELD), await box(page, '[data-testid="route-chips"]')];
        await expect
            .poll(async () => (await box(page, '[data-testid="route-chips"]')).y)
            .toBeCloseTo(field.y + field.height + 6, 0);
        expect([sheet.x, sheet.width]).toEqual([field.x, field.width]);
        const [every, first] = [
            await box(page, '[data-testid="route-all"] .route-check'),
            await box(page, '[data-testid="route-activity-walking"] .route-check'),
        ];
        expect(every.x).toBe(first.x);
        const heights = await page
            .locator('.route-option')
            .evaluateAll((options) => options.map((option) => option.getBoundingClientRect().height));
        expect(new Set(heights)).toEqual(new Set([44]));
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
        await page.keyboard.press('Escape');

        await rowOf(page, 3).focus();
        await expect.poll(() => strong(page)).toEqual([idsOf(3)]);
        await page.keyboard.press('Enter');
        await expect(title(page)).toBeFocused();
        await expect(title(page)).toHaveRole('heading');
        await expect(page.getByTestId('route-preview-reason')).toBeVisible();
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
        // Keyboard users can reach the favourite and close buttons directly from the heading.
        for (const button of ['route-favourite', 'map-finder-close']) {
            await page.keyboard.press('Tab');
            await expect(page.getByTestId(button)).toBeFocused();
        }
        await page.keyboard.press('Shift+Tab');
        await expect(page.getByTestId('route-favourite')).toBeFocused();
        // Reverse navigation skips the static heading and reaches the list's last link.
        await page.keyboard.press('Shift+Tab');
        await expect(page.getByTestId('route-end').locator('.route-licence')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(rowOf(page, 3)).toBeFocused();
        await pressDot(page, 1, 2);
        await expect(title(page)).toBeFocused();
        await expect(title(page)).toHaveRole('button');
        // The activity menu is the top step even with a card still open beside it.
        const activities = page.getByTestId('route-activities');
        await activities.press('Enter');
        await expect(activities).toHaveAttribute('aria-expanded', 'true');
        await page.getByTestId('route-activity-walking').press('Escape');
        await expect(activities).toBeFocused();
        await expect(activities).toHaveAttribute('aria-expanded', 'false');
        await expect(page.getByTestId('route-card')).toBeVisible();
        await page.getByTestId('route-pages').press('Enter');
        await expect(page.getByTestId(`route-choice-${uuid(1)}`)).toBeFocused();
        await expect(page.getByTestId(`route-choice-${uuid(1)}`)).toHaveAttribute('aria-current', 'true');
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('route-card')).toBeVisible();
        await page.keyboard.press('Escape');
        // Nothing moves when one changes view.
        const where = async (view: string) => [
            await page.getByTestId('route-tabs').boundingBox(),
            await page.getByTestId('map-finder-close').boundingBox(),
            await page.locator(`${view} .map-finder-field`).evaluate((field) => {
                const { x, y, height } = field.getBoundingClientRect();
                return { x, y, height };
            }),
        ];
        const shown = await where('[data-testid="route-public"]');
        await page.getByTestId('route-tab-mine').click();
        await expect(page.getByTestId('map-finder-mine-view')).toBeVisible();
        expect(await where('[data-testid="map-finder-mine-view"]')).toEqual(shown);
        await expect.poll(() => dots(page)).toEqual([]);
    });
}

test('an opened route, a card and the routes at one spot are judged as a page is', async ({ page }) => {
    await catalogue(page);
    await open(page);
    await rowOf(page, 3).click();
    await expect(page.getByTestId('route-preview-reason')).toBeVisible();
    await judge(page, 'an opened route');
    await page.getByTestId('route-preview-title').press('Escape');
    await pressDot(page, 1, 2);
    await expect(page.getByTestId('route-card')).toBeVisible();
    await judge(page, 'a card');
    // Whoever turns the pages with the keyboard goes on turning them.
    const first = (await title(page).textContent())!;
    await page.getByTestId('route-next').press('Enter');
    await expect(title(page)).not.toHaveText(first);
    await expect(page.getByTestId('route-next')).toBeFocused();
    await page.getByTestId('route-pages').press('Enter');
    await expect(page.getByTestId('route-pick')).toBeVisible();
    await judge(page, 'the routes at one spot');
});

test('keeps just the selected route over another base map, in 3D and after a lost graphics context', async ({
    page,
    baseURL,
}) => {
    const { foreign } = await stubImagery(page, baseURL!);
    await catalogue(page);
    await open(page);
    await rowOf(page, 3).click();
    await expect.poll(() => pieces(page)).toEqual(lineAt(ROUTES[2].marker));
    const kept = async () => {
        await expect.poll(() => dots(page)).toEqual([]);
        await expect.poll(() => pieces(page)).toEqual(lineAt(ROUTES[2].marker));
    };

    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-satellite').click();
    await kept();
    await page.keyboard.press('Escape');

    await page.getByTestId('map-3d').click();
    await expect.poll(async () => (await camera(page))[3]!, { timeout: 15_000 }).toBeGreaterThan(0);
    await kept();

    await restoreLiveMap(page);
    await kept();
    await expect(title(page)).toHaveText('Øvelsesrunden');
    expect(foreign).toEqual([]);
});

test('takes its marks with it when the panel closes and when a walk starts', async ({ page }) => {
    const asked = await catalogue(page);
    await open(page);
    await rowOf(page, 3).click();
    await expect.poll(() => lineSource(page)).toBe(true);
    // Back gives the list back, then ✕ closes the panel.
    await backToList(page);
    await page.waitForTimeout(450);
    await page.getByTestId('map-finder-close').click();
    await expect.poll(() => dots(page)).toEqual([]);
    await expect.poll(() => lineSource(page)).toBe(false);

    await page.getByTestId('map-find').click();
    await expect(rowOf(page, 1)).toBeVisible();
    await expect.poll(async () => (await dots(page)).length).toBe(3);
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    await expect(page.getByTestId('map-finder')).toHaveCount(0);
    await expect.poll(() => dots(page)).toEqual([]);
    expect(asked.searches).toHaveLength(2);
});

test('browser Back steps over the preview and list before leaving the map', async ({ page, baseURL }) => {
    const asked = await catalogue(page);
    await page.goto('/');
    await open(page);
    await rowOf(page, 3).click();
    await expect(page.getByTestId('route-preview-reason')).toBeVisible();
    const code = encodeRouteId(uuid(3))!;
    await expect.poll(() => new URL(page.url()).hash).toContain(`&r=${code}`);
    const chosen = page.url();
    await page.goBack();
    await expect(page.getByTestId('route-preview')).toHaveCount(0);
    await expect(rowOf(page, 3)).toBeVisible();
    await expect.poll(() => new URL(page.url()).hash).not.toContain('r=');
    await page.goBack();
    await expect(page.getByTestId('map-finder')).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(`${baseURL}/`);
    await page.goForward();
    await liveMapReady(page);
    await expect(page.getByTestId('route-preview')).toHaveCount(0);
    // The copied address still opens the exact chosen route, without starting an area search.
    const count = asked.searches.length;
    await page.goto(chosen);
    await expect(page.getByTestId('route-preview-reason')).toBeVisible();
    await expect(title(page)).toHaveText(ROUTES[2].name);
    await page.waitForTimeout(1500);
    expect(asked.searches).toHaveLength(count);
});

test('asks nothing of the person’s own or of what is shared while the public view is shown', async ({ page }) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await register(page, (key) => nb[key]!);
    await catalogue(page);
    await page.goto('/kart');
    await liveMapReady(page);
    await expect(page.getByTestId('map-find')).toBeVisible();
    await page.waitForLoadState('networkidle');
    const requests = logRequests(page);
    const ofShared = () => requests.entries.filter(({ path }) => path.includes('/trips/shared'));

    await page.getByTestId('map-find').click();
    await expect(rowOf(page, 1)).toBeVisible();
    await rowOf(page, 3).click();
    await expect(title(page)).toBeVisible();
    await backToList(page);
    expect(ofShared()).toEqual([]);

    await page.getByTestId('route-tab-mine').click();
    await expect.poll(() => ofShared().length).toBeGreaterThan(0);
});

/** Ten parts beside each other within the first route's extent, each a short line from south to north. */
const PART_LON = (n: number) => ROUTES[0].marker[0] - 0.0018 + n * 0.0004;
const inParts = (ordered: boolean) => {
    const lat = ROUTES[0].marker[1];
    // Reverse the source order west to east. The strip uses position, a line request still uses section.
    const column = (n: number) => (ordered ? 9 - n : n);
    const lines = (n: number) => [
        [
            [PART_LON(column(n)), lat - 0.0008],
            [PART_LON(column(n)), lat + 0.0008],
        ],
    ];
    const made = previewOf(ROUTES[0]);
    const { follow_reason: _, ...told } = made.result;
    return {
        ...made,
        result: {
            ...told,
            shape: 'sections',
            ...(ordered ? { axis: 'we' } : {}),
            sections: 10,
            length_m: 1780,
            follow_reason: 'catalogue.follow.sections',
        },
        preview: { lines: Array.from({ length: 10 }, (_, n) => lines(n)[0]!), partial: false },
        sections: Array.from({ length: 10 }, (_, n) => ({
            section: n,
            ...(ordered ? { position: column(n) + 1 } : {}),
            shape: 'line',
            length_m: 178,
            follow: true,
            lines: lines(n),
        })),
    };
};
/** Where the middle of part `n` stands in the window, once the map has come to rest. */
async function partAt(page: Page, n: number) {
    await expect
        .poll(() =>
            page.evaluate(() => {
                const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
                const map = host[Symbol.for('turlink.live-map')].map;
                return !map.isMoving() && !!map.getLayer('found-parts-reach') && map.areTilesLoaded();
            }),
        )
        .toBe(true);
    return page.evaluate(
        (place) => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            const map = host[Symbol.for('turlink.live-map')].map;
            const { x, y } = map.project(place);
            const box = map.getCanvas().getBoundingClientRect();
            return { x: box.x + x, y: box.y + y };
        },
        [PART_LON(n), ROUTES[0].marker[1]] as [number, number],
    );
}

for (const [name, viewport] of [
    ['a phone', { width: 320, height: 640 }],
    ['a wide window', { width: 1280, height: 800 }],
] as const) {
    test(`chooses a part of a route in parts on the list and on the map, in ${name}`, async ({ page }) => {
        await page.setViewportSize(viewport);
        await catalogue(page);
        const ordered = name === 'a wide window';
        const made = inParts(ordered);
        await page.route(`**/api/routes/${uuid(1)}?*`, (route) => route.fulfill({ json: made }));
        // The whole line comes part by part.
        const lines = made.preview.lines;
        const section_lines = lines.map(() => 1);
        await page.route(`**/api/routes/${uuid(1)}/line?*`, (route) =>
            route.fulfill({ json: { revision: '7', id: uuid(1), exact: true, lines, section_lines, notice } }),
        );
        await open(page);
        await rowOf(page, 1).click();
        const parts = page.getByTestId('route-parts').getByRole('button');
        await expect(parts).toHaveCount(8);
        await expect(page.getByTestId('route-parts-all')).toHaveText('Vis alle (10)');
        const finder = page.getByTestId('map-finder');
        const cut = () =>
            finder.evaluate((panel) =>
                [...panel.querySelectorAll('[data-testid="route-preview"]')].map(
                    (one) => one.scrollWidth - one.clientWidth,
                ),
            );
        expect(await cut()).toEqual([0]);
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);

        // The map's own hit test finds the line, which has no width to be seen of it.
        const column = ordered ? 6 : 3;
        const { x, y } = await partAt(page, column);
        await page.mouse.click(x, y);
        const strip = page.getByTestId('route-part-strip');
        const whole = page.getByTestId('route-whole');
        if (ordered) {
            await expect(page.getByTestId('route-open')).toContainText('Del 7');
            await expect(strip.locator('span')).toHaveCount(10);
            await expect(strip.locator('span').nth(column)).toHaveClass(/current/);
            await expect(strip.locator('.current')).toHaveCSS('height', '16px');
            await expect(strip.locator('span').first()).toHaveCSS('height', '8px');
            await expect(page.locator('.route-compass span')).toHaveText(['Vest', 'Øst']);
        } else {
            await expect(page.getByTestId('route-open')).toContainText('Del 4 av 10');
            await expect(strip).toHaveCount(0);
        }
        await expect(whole).toBeVisible();
        await expect(page.getByTestId('route-follow')).toBeVisible();
        await partAt(page, column);
        expect(await cut()).toEqual([0]);

        if (ordered) {
            const highlighted = () =>
                page.getByTestId('map-canvas').evaluate((host) => {
                    const { map } = (host as any)[Symbol.for('turlink.live-map')];
                    const layer = ['found-part-0', 'found-part-1'].find(
                        (id) => map.getPaintProperty(id, 'line-opacity') === 1,
                    );
                    return layer && map.getFilter(layer)[2];
                });
            const framed = await camera(page);
            const west = strip.locator('span').first();
            await west.hover();
            // The westernmost part is first in the strip, but last in the source.
            await expect.poll(highlighted).toBe(9);
            expect(await camera(page)).toEqual(framed);
            await expect(strip).toHaveAttribute('aria-valuenow', '7');
            await whole.hover();
            await expect.poll(highlighted).toBe(3);
            await west.click();
            await expect(strip).toHaveAttribute('aria-valuenow', '1');
            await expect.poll(highlighted).toBe(9);
            await expect.poll(() => camera(page)).not.toEqual(framed);
            await expect(page.getByTestId('route-open')).toContainText('Del 1');
            await strip.focus();
            await page.keyboard.press('ArrowRight');
            await expect(strip).toBeFocused();
            await expect(strip).toHaveAttribute('aria-valuenow', '2');
            await expect.poll(highlighted).toBe(8);
            expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
            await whole.click();
        } else await page.keyboard.press('Escape');
        await expect(parts).toHaveCount(8);
        await expect(finder).toBeVisible();
    });
}

test.describe('Ordered route sections on a phone', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
    test('a tap on the strip selects a section without paging the card', async ({ page }) => {
        await catalogue(page);
        const made = inParts(true);
        await page.route(`**/api/routes/${uuid(1)}?*`, (route) => route.fulfill({ json: made }));
        await open(page);
        await rowOf(page, 1).tap();
        await page.getByTestId('route-part-3').tap();
        const strip = page.getByTestId('route-part-strip');
        await expect(strip).toHaveAttribute('aria-valuenow', '7');
        expect((await strip.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await strip.locator('span').nth(2).tap();
        await expect(strip).toHaveAttribute('aria-valuenow', '3');
        await expect(page.getByTestId('route-open')).toContainText('Del 3');
        await page.getByTestId('route-whole').tap();
        await expect(page.getByTestId('route-parts')).toBeVisible();
    });
});

test('the phone list opens halfway, search fills it and a map drag leaves just the count and activity', async ({
    page,
}) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const asked = await catalogue(page);
    let release!: (value: object) => void;
    asked.queue.push(new Promise<object>((resolve) => (release = resolve)));
    await page.goto('/kart#find');
    const finder = page.getByTestId('map-finder');
    const height = async () => Math.round((await finder.boundingBox())!.height);
    const skeleton = page.getByTestId('route-loading');
    await expect(skeleton).toBeVisible();
    expect(await height()).toBe(400);
    const above = (await skeleton.boundingBox())!.y;
    release(page1());
    await expect(rowOf(page, 1)).toBeVisible();
    await expect(skeleton).toHaveCount(0);
    expect((await rowOf(page, 1).boundingBox())!.y).toBe(above);
    const handle = page.getByTestId('route-handle');
    await page.getByTestId('route-search').click();
    await expect(handle).toHaveAttribute('aria-expanded', 'true');
    expect(await height()).toBe(844 - 52 - 8);
    await handle.click();
    await expect.poll(height).toBe(400);
    await pan(page, 90);
    await expect(handle).toHaveText('4 ruter · Gåtur');
    expect(await height()).toBe(48);
    await expect(rowOf(page, 1)).toBeHidden();
    await handle.click();
    await expect.poll(height).toBe(400);
    await expect(rowOf(page, 1)).toBeVisible();
    await rowOf(page, 1).click();
    const open = page.getByTestId('route-open');
    await expect(open).toBeVisible();
    await expect(open.getByTestId('route-back')).toHaveText('4 ruter');
    await open.getByTestId('route-handle').click();
    await expect.poll(height).toBe(844 - 52 - 8);
    await page.keyboard.press('Escape');
    await expect.poll(height).toBe(400);
    await expect(open).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(rowOf(page, 1)).toBeFocused();
});

test('the half sheet makes space for larger text and still leaves the tools clear', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await catalogue(page);
    await open(page);
    await page.addStyleTag({ content: 'html { font-size: 200% }' });
    await page.evaluate(() => document.fonts.ready);
    await expect(rowOf(page, 2)).toBeInViewport({ ratio: 1 });
    const panel = await box(page, '.map-finder');
    const tools = await box(page, '.map-tools');
    expect(panel.y).toBeGreaterThanOrEqual(tools.y + tools.height + 12);
    expect(panel.height).toBeGreaterThan(500);
});

test('the three tabs work from the keyboard and keep Mine and Favourites searches separate', async ({ page }) => {
    const asked = await catalogue(page);
    await open(page);
    const tabs = page.getByTestId('route-tabs').getByRole('tab');
    await expect(tabs).toHaveText(['Turruter', 'Mine', 'Favoritter']);
    await tabs.first().press('End');
    await expect(tabs.last()).toBeFocused();
    await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('route-favourites-empty')).toHaveText(nb['routes.favourite.empty']!);
    const favourites = page.getByTestId('route-favourite-search');
    await favourites.fill('Dalen');
    await tabs.last().press('ArrowLeft');
    await expect(tabs.nth(1)).toBeFocused();
    const mine = page.getByTestId('map-finder-search');
    await expect(mine).toHaveValue('');
    await mine.fill('Fjellet');
    await tabs.nth(1).press('ArrowRight');
    await expect(favourites).toHaveValue('Dalen');
    expect(asked.searches).toHaveLength(1);
    await tabs.last().press('ArrowRight');
    await expect(tabs.first()).toBeFocused();
    await expect(page.getByTestId('route-search')).toHaveValue('');
    await expect(rowOf(page, 1)).toBeVisible();
});
