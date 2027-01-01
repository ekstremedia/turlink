// A name searched in the whole catalogue, what is a route and what only a path, and the map from afar
// (`docs/route-catalogue.md`, "Finding routes"), in the BUILT app against its own server with a made-up publication
// (`route-source.ts`): the search, the order, the distances and the tiles are the real ones. What is stubbed elsewhere
// (`route-finder.spec.ts`, `route-paths.spec.ts`) is what needs counting or failing; here is what only the two together
// show.
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { axeViolations } from './accessibility';
import { BASE_URL, databaseMissing, readMarker } from './database';
import { steadyGeolocation } from './geolocation';
import { pressAndHold, release } from './motion-support';
import { servedCatalogue, type Catalogue, type MadeRoute } from './route-source';
import { jumpTo, liveLayers, sourceData, stubImagery, watchForProblems } from './support';

const HERE = { latitude: 61.6365, longitude: 8.3135, accuracy: 12 };
test.use({ permissions: ['geolocation'], geolocation: HERE });
test.beforeEach(({ context }) => steadyGeolocation(context));
// One server for the file, so the tests share a worker and run in turn.
test.describe.configure({ mode: 'default' });

const nb = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;

/** Made-up names on made-up ground: round a place in the mountains, in the far north, and far to the south. */
const ROUTES: MadeRoute[] = [
    { name: 'Furukollveten', at: [8.29, 61.65], km: 3 },
    { name: 'Testmoen øst', at: [8.37, 61.62], km: 4 },
    { name: 'Testmoen vest', at: [8.25, 61.62], km: 3 },
    { name: 'Prøveleden', at: [8.33, 61.66], km: 4 },
    { name: 'Prøveleden', at: [10.0, 59.2], km: 4 },
    { name: 'Prøveleden', at: [18.9, 69.65], km: 4 },
    { name: 'Trollsteinseggen', at: [19.0, 69.6], km: 4 },
    { name: 'Isvettløypa', ski: true, at: [8.33, 61.625], km: 3 },
    // For the far map, at 59 and at 69 degrees north: one long enough to be a path, one so small that it is a dot.
    { name: 'Sørliåsen', at: [8.0, 59.0], km: 6 },
    { name: 'Dammen rundt', at: [8.03, 59.02], km: 0.2 },
    // Keep the 20 km view clear of the other northern routes if the list refreshes between zooms.
    { name: 'Nordliåsen', at: [15.5, 69.0], km: 6 },
    { name: 'Tjernet rundt', at: [15.56, 69.02], km: 0.2 },
    // Two names under one number, away from all the others.
    { name: 'Nordsløyfa', number: '7', at: [15.0, 67.015], km: 2 },
    { name: 'Sørsløyfa', number: '7', at: [15.0, 66.985], km: 2 },
    // Elsewhere again: a name, a number without a name, and two stretches with neither 20 km apart under one made-up
    // number.
    { name: 'Myrstien', at: [14.0, 66.015], km: 2 },
    { number: '12a', at: [14.0, 65.985], km: 2 },
    { number: 'F_19920701', at: [14.06, 66.0], km: 2 },
    { number: 'F_19920701', at: [14.51, 66.0], km: 2 },
];

let catalogue: Catalogue;

test.beforeAll(async () => {
    const missing = databaseMissing();
    const beside = readMarker()?.url;
    test.skip(missing !== null || !beside, missing ?? 'a server named by TURLINK_URL: there is no database of ours');
    test.setTimeout(120_000);
    catalogue = await servedCatalogue(Number(new URL(BASE_URL).port) + 100, beside!, ROUTES);
});
// Each test with the limits' counts at nothing: a search a minute is counted per address.
test.beforeEach(() => catalogue?.restart());
test.afterAll(() => catalogue?.stop());

/**
 * Errors and failed requests, but for two that the page calls off itself (only a cancelled request is let pass): a search
 * that a newer one has replaced, and a route's whole line or reports where Back closed its preview before they came.
 */
const watched = (page: Page) =>
    watchForProblems(page, catalogue.url, (request) =>
        /\/api\/routes\/(search|[0-9a-f-]+\/(?:line|reports|photos)\?revision=\d+)$/.test(request.url()),
    );
const field = (page: Page) => page.getByTestId('route-search');
const rows = (page: Page) => page.getByTestId('route-results').getByRole('listitem');
/** The rows of one of the list's two parts, by its heading. */
const partRows = (page: Page, part: 'heading' | 'elsewhere') =>
    page.locator(`[role="list"][aria-labelledby="route-${part}"]`).getByRole('listitem');
const state = (page: Page) => page.getByTestId('route-state');
const pill = (page: Page) => page.getByTestId('route-zoom-in');
const scale = (page: Page) => page.getByTestId('map-scale');

const onMap = async <Result>(page: Page, read: (map: any, argument: any) => Result, argument?: unknown) => {
    const map = await page.evaluateHandle(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        return host[Symbol.for('turlink.live-map')].map as any;
    });
    return (await map.evaluate(read, argument)) as Result;
};
const camera = (page: Page) =>
    onMap(page, (map) => ({
        lon: map.getCenter().lng as number,
        lat: map.getCenter().lat as number,
        zoom: map.getZoom() as number,
    }));
const moving = (page: Page) => onMap(page, (map) => map.isMoving() as boolean);
/** How strong the paths and the area's dots are drawn: there is a layer of dots only once there has been a dot. */
const strength = (page: Page) =>
    onMap(page, (map) => [
        map.getPaintProperty('found-routes', 'line-layer-opacity') as number,
        map.getLayer('found-routes-dot')
            ? (map.getPaintProperty('found-routes-dot', 'circle-opacity') as number)
            : null,
    ]);
/** A distance as a row says it: "1 010,4 km unna". */
const AWAY = /([\d\u00a0 ]+(,\d)?)[\u00a0 ]km unna/;
/** The paths the server's tiles put on the screen. */
const paths = (page: Page) =>
    onMap(page, (map) => new Set(map.queryRenderedFeatures({ layers: ['found-routes'] }).map((f: any) => f.id)).size);
const dots = async (page: Page) => (await sourceData(page, 'found-dots'))?.features?.length ?? 0;

/** The finder, searched of what the map shows round a place. */
async function open(page: Page, { lon = 8.31, lat = 61.64, zoom = 11.5, language = '' } = {}) {
    await page.goto(`${catalogue.url}${language}/kart#find`);
    // On a phone the panel takes most of the height, so the map is lower than `liveMapReady` asks for.
    await expect.poll(() => liveLayers(page).then((layers) => layers.length), { timeout: 30_000 }).toBeGreaterThan(0);
    // The opening's search first, so that the one asked for by the move below is the last.
    await expect(state(page)).not.toHaveText(nb['routes.state.searching']!);
    // The list follows: from the same view as the opening's nothing is asked.
    const followed = page
        .waitForRequest('**/api/routes/search', { timeout: 2500 })
        .then((request) => request.response())
        .catch(() => null);
    await jumpTo(page, { lat, lon }, zoom);
    await followed;
    await expect(rows(page).first()).toBeVisible();
}
const type = (page: Page, text: string) => field(page).fill(text);

// The server here is not `start-app.sh`'s and runs in this checkout, so it reads its `.env`. The document says what
// its pages would ask for, so nothing is asked of NVE or MET to find out.
test('serves from a server of its own that asks no outside source, whatever the .env says', async ({ request }) => {
    const document = await (await request.get(`${catalogue.url}/kart`)).text();

    expect(document.match(/"(weather|warnings)":\w+/g)).toEqual(['"weather":false', '"warnings":false']);
});

test('finds a misspelt name near by, and words in another order', async ({ page }) => {
    const problems = watched(page);
    await open(page);

    await type(page, 'furukolveten');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText('Furukollveten');
    await expect(page.getByTestId('route-area')).toHaveText(nb['routes.area.view_one']!);
    await expect(page.getByTestId('route-elsewhere')).toHaveCount(0);

    await type(page, 'øst testmoen');
    await expect(rows(page)).toContainText(['Testmoen øst']);
    await expect(rows(page)).toHaveCount(1);
    expect(problems).toEqual([]);
});

test('finds a name far away from a map over another part of the country, opens it and comes back', async ({ page }) => {
    const problems = watched(page);
    await open(page);
    const before = await camera(page);

    await type(page, 'trollsteinseggen');
    await expect(page.getByTestId('route-elsewhere')).toHaveText(nb['routes.elsewhere']!);
    // The heading alone says that none is here; the sentence is for those who hear the page.
    await expect(page.getByTestId('route-area')).toHaveCount(0);
    await expect(state(page)).toHaveClass(/sr-only/);
    await expect(state(page)).toContainText(nb['routes.elsewhere_one']!);
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText(AWAY);
    // The map does not move by itself.
    expect(await camera(page)).toEqual(before);

    await rows(page).getByRole('button').click();
    await expect(page.getByTestId('route-preview-title')).toContainText('Trollsteinseggen');
    await expect.poll(() => camera(page).then(({ lat }) => Math.round(lat * 10) / 10)).toBe(69.6);
    await expect.poll(() => moving(page)).toBe(false);
    await expect(pill(page)).toHaveCount(0);

    await page.keyboard.press('Escape');
    await expect(rows(page)).toHaveCount(1);
    await expect.poll(() => camera(page).then(({ lat }) => Math.abs(lat - before.lat))).toBeLessThan(0.001);
    expect((await camera(page)).zoom).toBeCloseTo(before.zoom, 2);
    await expect(rows(page).getByRole('button')).toBeFocused();
    // The hit far away is marked like one here: from as far out as it takes to see both, by a dot.
    await jumpTo(page, { lat: 65, lon: 14 }, 4);
    await expect.poll(() => dots(page)).toBe(1);
    expect(problems).toEqual([]);
});

test('lists those here first and the others under "Andre steder", nearest first, each with how far', async ({
    page,
}) => {
    await open(page);
    await type(page, 'prøveleden');

    await expect(partRows(page, 'heading')).toHaveCount(1);
    await expect(partRows(page, 'elsewhere')).toHaveCount(2);
    await expect(partRows(page, 'heading')).not.toContainText('unna');
    const away = (await partRows(page, 'elsewhere').allInnerTexts()).map((text) =>
        Number(AWAY.exec(text)![1]!.replace(/\s/g, '').replace(',', '.')),
    );
    expect(away[0]).toBeGreaterThan(200);
    expect(away[0]).toBeLessThan(400);
    expect(away[1]).toBeGreaterThan(900);
    // That far off in whole kilometres; a route's own length keeps its decimal.
    expect(away.every(Number.isInteger)).toBe(true);
    // The headings stand over their own rows.
    const top = async (testid: string) => (await page.getByTestId(testid).boundingBox())!.y;
    const first = (await partRows(page, 'heading').boundingBox())!;
    expect(await top('route-area')).toBeLessThan(first.y);
    expect(await top('route-elsewhere')).toBeGreaterThanOrEqual(first.y + first.height);
    expect((await partRows(page, 'elsewhere').first().boundingBox())!.y).toBeGreaterThan(await top('route-elsewhere'));
    expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
});

test('says that there is none by that name, and searches all activities at a press', async ({ page }) => {
    await open(page);
    await type(page, 'isvettløypa');

    await expect(state(page)).toHaveText(nb['routes.state.empty_name_anywhere']!);
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByTestId('route-widen')).toHaveCount(0);
    const every = page.getByTestId('route-every-activity');
    await expect(every).toHaveText(nb['routes.search_every']!);

    await every.click();
    await expect(rows(page)).toContainText('Isvettløypa');

    // With every activity chosen there is nothing more to offer.
    await type(page, 'blorpfunk');
    await expect(state(page)).toHaveText(nb['routes.state.empty_name_anywhere']!);
    await expect(every).toHaveCount(0);
    await expect(page.getByTestId('route-widen')).toHaveCount(0);
});

test('searches a name from a view of the whole country', async ({ page }) => {
    await open(page);
    await jumpTo(page, { lat: 65, lon: 14 }, 4);

    await type(page, 'trollsteinseggen');

    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText('Trollsteinseggen');
});

/** Where the scale turns from 10 km to 20 km: the zoom at which its 92 px are 20 000 m. */
const turns = (lat: number) =>
    Math.log2((92 * 2 * Math.PI * 6_371_008.8 * Math.cos((lat * Math.PI) / 180)) / (512 * 20_000));

for (const [lat, lon] of [
    [59.01, 8.01],
    [69.01, 15.52],
] as const) {
    test(`draws paths and dots until the scale says 20 km, at ${Math.round(lat)} degrees north`, async ({ page }) => {
        await open(page, { lat, lon, zoom: 11 });
        const near = turns(lat) + 0.02;
        const far = turns(lat) - 0.02;
        await expect.poll(() => paths(page)).toBeGreaterThan(0);

        for (const pass of [1, 2]) {
            await jumpTo(page, { lat, lon }, near);
            await expect(scale(page), `pass ${pass}`).toHaveText('10 km');
            await expect.poll(() => strength(page)).toEqual([1, 1]);
            await expect.poll(() => paths(page)).toBeGreaterThan(0);
            await expect.poll(() => dots(page)).toBe(1);
            if (pass === 1) await expect(pill(page)).toHaveCount(0);
            else await expect(pill(page)).toHaveAttribute('inert');

            await jumpTo(page, { lat, lon }, far);
            await expect(scale(page)).toHaveText('20 km');
            // The dots go with their layer once they have faded.
            await expect.poll(() => strength(page)).toEqual([0, null]);
            await expect.poll(() => dots(page)).toBe(0);
            await expect(pill(page)).toBeVisible();
            await expect(pill(page)).not.toHaveAttribute('inert');
        }

        // The list is as it was, and a name's hits keep their dots from afar, without paths.
        await expect(rows(page)).toHaveCount(2);
        await type(page, lat < 65 ? 'dammen rundt' : 'tjernet rundt');
        await expect(rows(page)).toHaveCount(1);
        await expect.poll(() => dots(page)).toBe(1);
        const [lines, others] = await strength(page);
        expect(lines).toBe(0);
        // The others stand back, as behind anything that is in front.
        expect(others).toBeGreaterThan(0);
    });
}

test('follows the scale when the map is moved north at the same zoom', async ({ page }) => {
    await open(page, { lat: 59.01, lon: 8.01, zoom: 11 });
    await jumpTo(page, { lat: 59.01, lon: 8.01 }, 7.2);
    await expect(scale(page)).toHaveText('20 km');
    await expect(pill(page)).toBeVisible();

    await jumpTo(page, { lat: 69.01, lon: 15.52 }, 7.2);

    await expect(scale(page)).toHaveText('10 km');
    await expect.poll(() => strength(page)).toEqual([1, 1]);
    await expect(pill(page)).toHaveAttribute('inert');
});

test('draws the open route and the pointed row from afar, with no button over a preview', async ({ page }) => {
    await open(page, { lat: 59.01, lon: 8.01, zoom: 11 });
    await jumpTo(page, { lat: 59.01, lon: 8.01 }, 7.2);
    await expect.poll(() => dots(page)).toBe(0);

    await rows(page).filter({ hasText: 'Dammen rundt' }).hover();
    await expect.poll(() => dots(page)).toBe(1);

    await rows(page).filter({ hasText: 'Sørliåsen' }).getByRole('button').click();
    await expect(page.getByTestId('route-preview-title')).toContainText('Sørliåsen');
    await expect.poll(() => moving(page)).toBe(false);
    // Framed near; out again, its own line stays where the others' paths go.
    await jumpTo(page, { lat: 59.01, lon: 8.01 }, 7);
    // No path, and no dot of the area's: with the chosen one's line drawn no route wants one, so their layer goes. Until
    // its preview is in it has a dot, and the layer then stands clear: waited for, not read.
    await expect.poll(() => strength(page)).toEqual([0, null]);
    await expect
        .poll(async () => ((await sourceData(page, 'found-route')) as { coordinates?: unknown[] } | null)?.coordinates)
        .toHaveLength(1);
    await expect.poll(() => onMap(page, (map) => map.getPaintProperty('found-route', 'line-opacity'))).toBe(1);
    // Its line says where it is: no dot stands in the middle of it.
    await expect.poll(() => dots(page)).toBe(0);
    await expect(pill(page)).toHaveCSS('opacity', '0');

    await page.keyboard.press('Escape');
    await expect(rows(page)).toHaveCount(2);
});

test('comes in to the paths at a press of the button, and at once with reduced motion', async ({ page }) => {
    await open(page, { lat: 59.01, lon: 8.01, zoom: 11 });
    await jumpTo(page, { lat: 59.01, lon: 8.01 }, 7);
    await expect(pill(page)).toHaveText(nb['routes.zoom_in']!);
    // In the app's own type: the button lies in the map's element, which has MapLibre's.
    await expect(pill(page)).toHaveCSS('font-family', /^"?DM Sans/);
    const before = await camera(page);
    expect((await pill(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);

    await pill(page).click();

    // At once: the camera is there, and nothing is under way.
    expect(await moving(page)).toBe(false);
    const after = await camera(page);
    expect(after.zoom).toBeGreaterThan(turns(after.lat));
    expect(after.zoom).toBeLessThan(turns(after.lat) + 0.05);
    expect(Math.abs(after.lat - before.lat)).toBeLessThan(0.001);
    await expect(scale(page)).toHaveText('10 km');
    await expect.poll(() => strength(page)).toEqual([1, 1]);
    await expect(pill(page)).toHaveAttribute('inert');
    await expect(pill(page)).toHaveCSS('opacity', '0');
});

/** A view too far out for the paths, which the map stays on: with leave to read the position it might go there. */
const AFAR = '#7/59.01/8.01';
test.describe('on a map that opens too far out', () => {
    test.use({ permissions: [] });

    /** Once the map has drawn all it is going to ask for. */
    const idle = (page: Page) =>
        onMap(
            page,
            (map) =>
                new Promise<void>((resolve) => {
                    map.once('idle', () => resolve());
                    map.triggerRepaint();
                }),
        );

    test('asks for no tile of the paths from afar, with a name typed too', async ({ page }) => {
        const tiles: string[] = [];
        page.on('request', (request) => {
            if (request.url().includes('/api/routes/map/')) tiles.push(request.url());
        });
        const there = () => onMap(page, (map) => !!map.getLayer('found-routes'));
        const visibility = () => onMap(page, (map) => map.getLayoutProperty('found-routes', 'visibility') as string);
        await page.goto(`${catalogue.url}/kart${AFAR}&find`);
        await expect(pill(page)).toBeVisible();
        await expect.poll(there).toBe(true);
        await idle(page);
        expect(tiles).toEqual([]);

        await type(page, 'prøveleden');
        await expect(rows(page)).toHaveCount(3);
        await jumpTo(page, { lat: 59.01, lon: 8.01 }, 7.2);
        await idle(page);
        expect(tiles).toEqual([]);
        expect(await visibility()).toBe('none');

        // The search filters the map too. Zoom in at one of the matching trails.
        await jumpTo(page, { lat: 61.64, lon: 8.31 }, 11);
        await expect.poll(() => paths(page)).toBeGreaterThan(0);
        expect(tiles.length).toBeGreaterThan(0);
        expect(await visibility()).toBe('visible');
        await idle(page);

        // Out again: nothing more, wherever the map goes out there.
        await jumpTo(page, { lat: 59.01, lon: 8.01 }, 7.2);
        await idle(page);
        const asked = tiles.length;
        await jumpTo(page, { lat: 61.64, lon: 8.31 }, 7);
        await idle(page);
        await type(page, '');
        await expect(page.getByTestId('route-elsewhere')).toHaveCount(0);
        await idle(page);
        expect(tiles.length).toBe(asked);
        expect(await visibility()).toBe('none');
    });

    for (const [kind, width, height] of [
        ['a phone', 390, 844],
        ['a low window', 1280, 500],
    ] as const) {
        test(`lets the open layers lie over the button, on ${kind}`, async ({ page }) => {
            const { foreign } = await stubImagery(page, catalogue.url);
            await page.setViewportSize({ width, height });
            await page.goto(`${catalogue.url}/kart${AFAR}&find`);
            await expect(pill(page)).toBeVisible();

            await page.getByTestId('map-layers').click();
            const satellite = page.getByTestId('map-layer-satellite');
            await satellite.click({ timeout: 5000 });
            await expect(satellite).toHaveAttribute('data-state', 'on');

            // Wherever the two meet, what is pressed is of the layers.
            const met = await page.evaluate(() => {
                const button = document.querySelector('[data-testid="route-zoom-in"]')!;
                const box = button.getBoundingClientRect();
                const menu = document.querySelector('[data-testid="map-layers-menu"]')!.getBoundingClientRect();
                let [both, taken] = [0, 0];
                for (let x = box.left + 4; x < box.right; x += 6)
                    for (let y = box.top + 4; y < box.bottom; y += 6) {
                        if (x < menu.left || x > menu.right || y < menu.top || y > menu.bottom) continue;
                        both++;
                        if (button.contains(document.elementFromPoint(x, y))) taken++;
                    }
                return { both, taken };
            });
            expect(met.taken).toBe(0);
            // On a phone the sheet does reach the button, or this shows nothing.
            if (width < 920) expect(met.both).toBeGreaterThan(0);
            expect(foreign).toEqual([]);
        });
    }

    test('keeps the chosen route above the other lines through zoom changes and late tiles', async ({ page }) => {
        // Neither a tile nor a whole line is answered before it is said.
        const gate = () => {
            let open!: () => void;
            const opened = new Promise<void>((resolve) => (open = resolve));
            return { open, opened };
        };
        const [tiles, line] = [gate(), gate()];
        await page.route(
            (url) => url.pathname.startsWith('/api/routes/map/'),
            (route) => tiles.opened.then(() => route.continue()),
        );
        await page.route(
            (url) => url.pathname.endsWith('/line'),
            (route) => line.opened.then(() => route.continue()),
        );
        await page.goto(`${catalogue.url}/kart${AFAR}&find`);
        await expect(pill(page)).toBeVisible();
        await type(page, 'sørliåsen');
        await rows(page).filter({ hasText: 'Sørliåsen' }).getByRole('button').click();
        await expect(page.getByTestId('route-preview-title')).toContainText('Sørliåsen');
        await expect.poll(() => moving(page)).toBe(false);
        const own = () =>
            onMap(page, (map) =>
                map.getLayer('found-route') ? (map.getPaintProperty('found-route', 'line-opacity') as number) : 0,
            );
        // Framed near, with no path yet: its own line says where it is.
        await expect.poll(own).toBe(1);

        // Out and in again in one go, and read before anything can have answered.
        const crossed = await onMap(page, (map) => {
            const near = map.getZoom();
            map.jumpTo({ zoom: 7 });
            map.jumpTo({ zoom: near });
            return {
                paths: map.getPaintProperty('found-routes', 'line-layer-opacity') as number,
                own: map.getLayer('found-route') ? (map.getPaintProperty('found-route', 'line-opacity') as number) : 0,
            };
        });
        expect(crossed).toEqual({ paths: 0, own: 1 });
        tiles.open();
        await expect
            .poll(() => onMap(page, (map) => map.getLayoutProperty('found-routes', 'visibility')))
            .toBe('visible');
        await expect.poll(() => paths(page)).toBeGreaterThan(0);
        expect(await own()).toBe(1);

        line.open();
        await expect.poll(own).toBe(1);
        await page.keyboard.press('Escape');
        await expect.poll(() => paths(page)).toBeGreaterThan(0);
    });

    test('names the source on the map while anything of the catalogue is drawn from afar', async ({ page }) => {
        const credits = page.getByTestId('map-credits');
        await page.goto(`${catalogue.url}/kart${AFAR}&find`);
        await expect(pill(page)).toBeVisible();
        await expect.poll(() => onMap(page, (map) => !!map.getLayer('found-routes'))).toBe(true);
        // Nothing of an area is drawn from here.
        await expect(credits).not.toContainText('Turrutebasen');

        await type(page, 'prøveleden');
        await expect.poll(() => dots(page)).toBeGreaterThan(0);
        await expect(credits).toContainText('Turrutebasen');
        await type(page, '');
        await expect.poll(() => dots(page)).toBe(0);
        await expect(credits).not.toContainText('Turrutebasen');

        await type(page, 'sørliåsen');
        await rows(page).filter({ hasText: 'Sørliåsen' }).getByRole('button').click();
        await expect.poll(() => moving(page)).toBe(false);
        await jumpTo(page, { lat: 59.01, lon: 8.01 }, 7);
        await expect.poll(() => onMap(page, (map) => !!map.getLayer('found-route'))).toBe(true);
        await expect(credits).toContainText('Turrutebasen');
    });

    test.describe('with motion', () => {
        test.use({ reducedMotion: 'no-preference', viewport: { width: 1280, height: 800 } });

        test('glides the existing button into the middle of the free map as the panel opens and closes', async ({
            page,
        }) => {
            await page.goto(`${catalogue.url}/kart${AFAR}`);
            await expect
                .poll(() => liveLayers(page).then((layers) => layers.length), { timeout: 30_000 })
                .toBeGreaterThan(0);
            const find = page.getByTestId('map-find');
            // The button already stands over the centre of the map before there is a list.
            await find.hover();
            await page.waitForLoadState('networkidle');
            await expect(pill(page)).toBeVisible();
            const start = (await pill(page).boundingBox())!.x;

            // Sample the actual glide evenly, including the first frame, even on a slow renderer.
            // Pausing the glide cannot pause the timer that resizes the canvas at the end of the slide.
            const initialWidth = await pressAndHold(find, 0, '.map-canvas');
            const terrain = (await page.locator('.map-terrain').boundingBox())!;
            const canvas = page.locator('.map-canvas');
            expect(initialWidth).toBeGreaterThan(terrain.width + 100);
            const opening = await pill(page).evaluate((element) => {
                const glide = element.getAnimations().find((animation) => animation.id === 'glide')!;
                const duration = Number(glide.effect!.getComputedTiming().duration);
                return Array.from({ length: 11 }, (_, step) => {
                    glide.currentTime = (duration * step) / 10;
                    return element.getBoundingClientRect().x;
                });
            });
            await release(page);
            await expect.poll(async () => (await canvas.boundingBox())!.width).toBeCloseTo(terrain.width, 0);
            const { x: stands, width } = (await pill(page).boundingBox())!;
            expect(Math.abs(opening[0]! - start)).toBeLessThan(1);
            expect(stands).toBeGreaterThan(start + 100);
            expect(opening.some((x) => x > start + 1 && x < stands - 1)).toBe(true);
            for (const [at, x] of opening.entries()) {
                expect(x).toBeGreaterThanOrEqual((opening[at - 1] ?? start) - 1);
                expect(x).toBeLessThanOrEqual(stands + 1);
            }
            expect(Math.abs(stands + width / 2 - (terrain.x + terrain.width / 2))).toBeLessThan(1);

            // The terrain takes all its room at once. Check the start and first fifth of the glide even if a GPU drops frames.
            await pressAndHold(page.getByTestId('map-finder-close'), 0);
            const button = pill(page);
            expect((await button.boundingBox())!.x).toBeCloseTo(stands, 0);
            const moved = await button.evaluate((element) => {
                for (const animation of element.getAnimations())
                    animation.currentTime = Number(animation.effect!.getComputedTiming().duration) / 5;
                return element.getBoundingClientRect().x;
            });
            const after = (await page.locator('.map-terrain').boundingBox())!;
            const way = Math.abs(after.x + (after.width - width) / 2 - stands);
            expect(stands - moved).toBeGreaterThan(1);
            expect(stands - moved).toBeLessThan(way / 2);
            await release(page);
        });
    });
});

test.describe('with motion', () => {
    test.use({ reducedMotion: 'no-preference' });

    test('eases the button and the camera', async ({ page }) => {
        await open(page, { lat: 59.01, lon: 8.01, zoom: 11 });
        await jumpTo(page, { lat: 59.01, lon: 8.01 }, 7);
        await expect(pill(page)).toHaveCSS('opacity', '1');
        expect(await pill(page).evaluate((own) => getComputedStyle(own).transitionDuration)).toContain('0.25s');

        await pill(page).click();

        expect(await moving(page)).toBe(true);
        await expect.poll(() => moving(page)).toBe(false);
        await expect(scale(page)).toHaveText('10 km');
        await expect(pill(page)).toHaveCSS('opacity', '0');
    });
});

interface Path {
    /** The public id its tile says. */
    route: string;
    /** Its name, else its number, else nothing. */
    said: string;
    /** A place of it in the map's view, clear of its ends, as longitude and latitude. */
    at: [number, number];
}

/** The paths the server's tiles draw in the view. */
const drawnPaths = (page: Page) =>
    onMap(page, (map) => {
        const view = map.getBounds();
        const found = new Map<string, { said: string; places: [number, number][] }>();
        for (const { properties, geometry } of map.queryRenderedFeatures({ layers: ['found-routes'] })) {
            const one = found.get(properties.route) ?? {
                said: String(properties.name ?? properties.number ?? ''),
                places: [],
            };
            const lines = geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates;
            one.places.push(...lines.flat().filter((place: [number, number]) => view.contains(place)));
            found.set(properties.route, one);
        }
        return [...found].map(([route, { said, places }]) => ({
            route,
            said,
            at: places.sort((a, b) => a[0] - b[0])[Math.floor(places.length / 2)]!,
        }));
    }) as Promise<Path[]>;

/** What each path in the view says, in order: nothing for a path with neither a name nor a number. */
const saidOf = (page: Page) => drawnPaths(page).then((found) => found.map(({ said }) => said).sort());

/** The routes of the paths that are in front of the others. */
const lit = (page: Page) =>
    onMap(page, (map) => {
        const at = [0, 1].find((set) => map.getPaintProperty(`found-front-${set}`, 'line-layer-opacity') === 1);
        if (at === undefined) return [];
        const shown = map
            .queryRenderedFeatures({ layers: [`found-front-${at}`] })
            .filter((one: any) => one.state[`front${at}`]);
        return [...new Set(shown.map((one: any) => one.properties.route))];
    }) as Promise<string[]>;

/** Where a path stands in the window. */
const onScreen = (page: Page, { at }: Path) =>
    onMap(
        page,
        (map, place) => {
            const { x, y } = map.project(place);
            const box = map.getCanvas().getBoundingClientRect();
            return { x: box.x + x, y: box.y + y };
        },
        at,
    );
const hover = async (page: Page, path: Path) => {
    const { x, y } = await onScreen(page, path);
    await page.mouse.move(x, y);
};
const label = (page: Page) => page.locator('.route-label.shown strong');
const title = (page: Page) => page.getByTestId('route-preview-title');
const row = (page: Page, name: string) => rows(page).filter({ hasText: name });
const numbered = (number: string) => nb['routes.name.numbered']!.replace('{number}', number);

test('lists two names under one number as two routes, and lights the one that is pointed at alone', async ({
    page,
}) => {
    const problems = watched(page);
    await open(page, { lat: 67, lon: 15, zoom: 11 });
    await expect(rows(page)).toHaveCount(2);
    await expect(row(page, 'Nordsløyfa')).toHaveCount(1);
    await expect(row(page, 'Sørsløyfa')).toHaveCount(1);
    await expect.poll(() => saidOf(page)).toEqual(['Nordsløyfa', 'Sørsløyfa']);
    const found = await drawnPaths(page);
    const of = (name: string) => found.find(({ said }) => said === name)!;

    for (const name of ['Nordsløyfa', 'Sørsløyfa']) {
        await row(page, name).hover();
        await expect.poll(() => lit(page), name).toEqual([of(name).route]);
        await page.mouse.move(0, 0);
        await expect.poll(() => lit(page)).toEqual([]);
        await hover(page, of(name));
        await expect(label(page)).toHaveText(name);
        await expect.poll(() => lit(page), name).toEqual([of(name).route]);
    }
    expect(problems).toEqual([]);
});

test('lists a named route and a numbered one before the nameless path, which opens from the map', async ({ page }) => {
    const problems = watched(page);
    await open(page, { lat: 66, lon: 14.03, zoom: 11 });
    await expect(rows(page)).toHaveCount(3);
    await expect(rows(page).last()).toContainText(nb['routes.path.walking']!);
    await expect(row(page, 'Myrstien')).toHaveCount(1);
    await expect(row(page, numbered('12a'))).toHaveCount(1);
    await expect.poll(() => saidOf(page)).toEqual(['', '12a', 'Myrstien']);
    const found = await drawnPaths(page);
    const path = found.find(({ said }) => said === '')!;

    await hover(
        page,
        found.find(({ said }) => said === '12a')!,
    );
    await expect(label(page)).toHaveText(numbered('12a'));
    await hover(page, path);
    await expect(label(page)).toHaveText(nb['routes.path.walking']!);
    await expect.poll(() => lit(page)).toEqual([path.route]);

    const { x, y } = await onScreen(page, path);
    await page.mouse.click(x, y);
    await expect(page.getByTestId('route-card').getByTestId('route-preview-title')).toHaveText(
        nb['routes.path.walking']!,
    );
    await page.getByTestId('route-card').getByTestId('route-preview-title').click();
    await expect(title(page)).toHaveText(nb['routes.path.walking']!);
    // One line, so it can be followed like any marked route.
    await expect(page.getByTestId('route-follow')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('route-card').getByTestId('route-preview-title')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(rows(page)).toHaveCount(3);

    // Found by its number, and no made-up number finds anything.
    await type(page, '12a');
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText(numbered('12a'));
    await type(page, 'F_19920701');
    await expect(rows(page)).toHaveCount(0);
    expect(problems).toEqual([]);
});

test('keeps two stretches without a name 20 km apart as two paths, each lit and opened alone', async ({ page }) => {
    await open(page, { lat: 66, lon: 14.03, zoom: 11 });
    // Both in the view, and still near enough for paths.
    await jumpTo(page, { lat: 66, lon: 14.285 }, 10.05);
    await expect.poll(() => saidOf(page).then((said) => said.filter((one) => one === ''))).toHaveLength(2);
    const [west, east] = (await drawnPaths(page)).filter(({ said }) => said === '').sort((a, b) => a.at[0] - b.at[0]);
    expect(east!.at[0] - west!.at[0]).toBeGreaterThan(0.35);
    expect(west!.route).not.toBe(east!.route);

    for (const path of [west!, east!]) {
        await hover(page, path);
        await expect(label(page)).toHaveText(nb['routes.path.walking']!);
        await expect.poll(() => lit(page)).toEqual([path.route]);
    }
    const asked = page.waitForRequest((request) => request.url().includes(`/api/routes/${east!.route}`));
    const { x, y } = await onScreen(page, east!);
    await page.mouse.click(x, y);
    await asked;
    await expect(page.getByTestId('route-card').getByTestId('route-preview-title')).toHaveText(
        nb['routes.path.walking']!,
    );
    await page.getByTestId('route-card').getByTestId('route-preview-title').click();
    await expect(title(page)).toHaveText(nb['routes.path.walking']!);
});

test('lists and opens a nameless path when there is nothing else nearby', async ({ page }) => {
    const problems = watched(page);
    await open(page, { lat: 66, lon: 14.03, zoom: 11 });

    await jumpTo(page, { lat: 66, lon: 14.51 }, 11);

    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText(nb['routes.path.walking']!);
    await expect.poll(() => saidOf(page)).toEqual(['']);
    const { x, y } = await onScreen(page, (await drawnPaths(page))[0]!);
    await page.mouse.click(x, y);
    await expect(page.getByTestId('route-card').getByTestId('route-preview-title')).toHaveText(
        nb['routes.path.walking']!,
    );
    await page.getByTestId('route-card').getByTestId('route-preview-title').click();
    await expect(title(page)).toHaveText(nb['routes.path.walking']!);
    expect(problems).toEqual([]);
});

test('finds a numbered route by the words of an English page', async ({ page }) => {
    const problems = watched(page);
    const en = JSON.parse(readFileSync('lang/en.json', 'utf8')) as Record<string, string>;
    const title = en['routes.name.numbered']!.replace('{number}', '12a');
    await open(page, { lat: 66, lon: 14.03, zoom: 11, language: '/en' });
    await expect(rows(page)).toHaveCount(3);

    await type(page, title);

    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText(title);
    await expect(field(page)).toHaveValue(title);
    expect(problems).toEqual([]);
});

test('is all reached by the keyboard', async ({ page }) => {
    await open(page);
    await field(page).focus();
    await page.keyboard.type('prøveleden');
    await page.keyboard.press('Enter');
    await expect(partRows(page, 'elsewhere')).toHaveCount(2);

    const far = partRows(page, 'elsewhere').first().getByRole('button');
    const reach = async (target: typeof far) => {
        for (let step = 0; step < 40 && !(await target.evaluate((own) => own === document.activeElement)); step++) {
            await page.keyboard.press('Tab');
        }
        await expect(target).toBeFocused();
    };
    await field(page).focus();
    await reach(far);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('route-preview-title')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(far).toBeFocused();

    await jumpTo(page, { lat: 61.64, lon: 8.31 }, 7);
    await expect(pill(page)).toBeVisible();
    await pill(page).focus();
    await expect(pill(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(scale(page)).toHaveText('10 km');
    // The button is gone: the focus is on the map, whose keys zoom too.
    await expect(page.locator('[data-map="host"] canvas')).toBeFocused();
});

test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('finds here and elsewhere, and comes in from afar at a tap', async ({ page }) => {
        const problems = watched(page);
        await open(page);
        await type(page, 'prøveleden');
        await expect(partRows(page, 'heading')).toHaveCount(1);
        await expect(partRows(page, 'elsewhere')).toHaveCount(2);
        const sideways = () =>
            page
                .getByTestId('map-finder')
                .evaluate((own) => [own, ...own.querySelectorAll('*')].some((part) => part.scrollLeft > 0));
        expect(await sideways()).toBe(false);

        await type(page, '');
        await expect(page.getByTestId('route-elsewhere')).toHaveCount(0);
        // Focusing search expanded the sheet. Bring the map back before pressing its controls.
        const handle = page.getByTestId('route-handle');
        await expect(handle).toHaveAttribute('aria-expanded', 'true');
        await handle.tap();
        await expect(handle).toHaveAttribute('aria-expanded', 'false');
        await jumpTo(page, { lat: 61.64, lon: 8.31 }, 7);
        await expect(pill(page)).toBeVisible();
        const box = (await pill(page).boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390);

        await pill(page).tap();

        await expect(scale(page)).toHaveText('10 km');
        await expect.poll(() => strength(page).then(([lines]) => lines)).toBe(1);
        expect(problems).toEqual([]);
    });
});

for (const theme of ['dark', 'light'] as const) {
    test(`reads in the ${theme} theme`, async ({ page }) => {
        await page.addInitScript((chosen) => localStorage.setItem('turlink-theme', chosen), theme);
        await open(page);
        await type(page, 'prøveleden');
        await expect(partRows(page, 'elsewhere')).toHaveCount(2);
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);

        await type(page, 'isvettløypa');
        await expect(page.getByTestId('route-every-activity')).toBeVisible();
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);

        await jumpTo(page, { lat: 61.64, lon: 8.31 }, 7);
        await expect(pill(page)).toBeVisible();
        expect(await axeViolations(page, '[data-testid="route-zoom-in"]')).toEqual([]);
    });
}
