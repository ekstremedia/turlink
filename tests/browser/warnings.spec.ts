// The warnings on `/kart` in the BUILT app (R52): what the browser really sends, where the areas lie on either base
// map, the press that opens the whole warning, the sign on the weather chip and the rows of the forecast panel, the
// keyboard, and both themes. The server under test has the warnings OFF
// (`start-app.sh`), so that no test can reach NVE: a test switches them on in the page's own document and answers
// `/api/warnings*` itself, with a made-up square for a region and for each flood and landslide area. What is read from the answers is the unit and component tests'
// (`tests/unit/warnings*.test.ts`, `tests/components/WarningSheet.test.ts`).
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import { axeViolations, judge } from './accessibility';
import { steadyGeolocation } from './geolocation';
import { notice } from './outings-support';
import { emptyCatalogue, jumpTo, liveLayers, liveMapReady, sourceData, stubImagery, zoneMade } from './support';
import { nowcast, week } from './weather-support';

/** Set to a directory to keep pictures there. */
const SHOTS = process.env.TURLINK_SHOTS;

/** The date in Norway `days` from today. */
const osloDate = (days: number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo' }).format(Date.now() + days * 86_400_000);

const fetched = new Date().toISOString();

const list = {
    sources: {
        avalanche: { state: 'ok', fetched, shapes: 'abc123' },
        flood: { state: 'ok', fetched },
        landslide: { state: 'ok', fetched },
    },
    flood: [] as unknown[],
    landslide: [] as unknown[],
    avalanche: [3, 2, 4].map((level, at) => ({
        date: osloDate(at),
        from: `${osloDate(at - 1)}T23:00:00.000Z`,
        to: `${osloDate(at)}T23:59:59.000Z`,
        levels: { '3028': level },
    })),
};

/** One square region around the middle of the map the tests open. */
const shapes = {
    type: 'FeatureCollection',
    features: [
        {
            type: 'Feature',
            id: 3028,
            properties: { name: 'Jotunheimen', type: 'A' },
            geometry: {
                type: 'MultiPolygon',
                coordinates: [
                    [
                        [
                            [7.5, 61],
                            [9.5, 61],
                            [9.5, 62],
                            [7.5, 62],
                            [7.5, 61],
                        ],
                    ],
                ],
            },
        },
    ],
};

/** The made-up level 3 warning of the server's tests, moved to the square and to today. */
const warning = {
    ...(
        JSON.parse(readFileSync('tests/fixtures/warnings/forecast-nb.json', 'utf8')) as Array<Record<string, unknown>>
    ).find((one) => one.RegionId === 3003),
    RegionId: 3028,
    RegionName: 'Jotunheimen',
    DangerLevel: '3',
    ValidFrom: `${osloDate(0)}T00:00:00.000Z`,
    ValidTo: `${osloDate(0)}T23:59:59.000Z`,
};

/** No avalanche forecast to be had, and no flood or landslide warning. */
const noAvalanche = { ...list, sources: { ...list.sources, avalanche: { state: 'unavailable' } } };

/** A square area around the middle of the map, `by` degrees in from the region's edges. */
const area = (id: number, by: number) => ({
    type: 'Feature',
    id,
    properties: {},
    geometry: {
        type: 'MultiPolygon',
        coordinates: [
            [
                [
                    [7.5 + by, 61 + by / 4],
                    [9.5 - by, 61 + by / 4],
                    [9.5 - by, 62 - by / 4],
                    [7.5 + by, 62 - by / 4],
                    [7.5 + by, 61 + by / 4],
                ],
            ],
        ],
    },
});

/** NVE's flood and landslide warnings of August 2023 as the server's tests keep them, moved to today. */
const hazardWarning = (hazard: 'flood' | 'landslide', id: string): Record<string, unknown> => ({
    ...(
        JSON.parse(readFileSync(`tests/fixtures/warnings/${hazard}-nb.json`, 'utf8')) as Array<Record<string, unknown>>
    ).find((one) => one.Id === id)!,
    ValidFrom: `${osloDate(0)}T00:00:00.000Z`,
    ValidTo: `${osloDate(0)}T23:59:59.000Z`,
});
const HAZARDS = {
    flood: { shapes: 'f10d', warning: hazardWarning('flood', '525535'), level: 2 },
    landslide: { shapes: '511de', warning: hazardWarning('landslide', '525914'), level: 4 },
};
/** The list with one warning of each hazard, both around the middle of the map. */
const hazardList = {
    ...list,
    sources: {
        ...list.sources,
        flood: { state: 'ok', fetched, shapes: HAZARDS.flood.shapes },
        landslide: { state: 'ok', fetched, shapes: HAZARDS.landslide.shapes },
    },
    ...Object.fromEntries(
        Object.entries(HAZARDS).map(([hazard, { warning, level }]) => [
            hazard,
            [
                {
                    id: Number(warning.Id),
                    level,
                    from: warning.ValidFrom,
                    to: warning.ValidTo,
                    area: String(warning.Area),
                },
            ],
        ]),
    ),
};

/**
 * The page with the warnings switched on and answered here, and every other origin refused but the imagery, which is a stub.
 * `answer` changes what our server says; with `weather` the site has the weather on too, answered here as well.
 */
async function warned(
    page: Page,
    baseURL: string,
    answer: { list?: unknown; regions?: unknown; shapesGone?: boolean; weather?: boolean; down?: () => boolean } = {},
): Promise<{ asked: Request[]; weather: Request[]; foreign: string[] }> {
    const asked: Request[] = [];
    const weather: Request[] = [];
    if (answer.weather) {
        await page.route(
            (url) => url.pathname === '/api/weather',
            (route) => {
                weather.push(route.request());
                return route.fulfill({ json: week() });
            },
        );
        // The longest the radar says, so that the chip holds it and a warning's sign at once.
        await page.route(
            (url) => url.pathname === '/api/weather/rain',
            (route) => route.fulfill({ json: nowcast() }),
        );
    }
    const { foreign } = await stubImagery(page, baseURL);
    await emptyCatalogue(page);
    await page.route(
        (url) => url.pathname.startsWith('/api/warnings'),
        (route) => {
            asked.push(route.request());
            if (answer.down?.()) return route.abort('internetdisconnected');
            const path = new URL(route.request().url()).pathname;
            if (path === '/api/warnings') {
                const said = (answer.list ?? list) as typeof list;
                // A site with the weather on answers for MET too: here, that it has nothing out.
                const json =
                    answer.weather && !('weather' in said.sources)
                        ? { ...said, sources: { ...said.sources, weather: { state: 'ok', fetched } }, weather: [] }
                        : said;
                return route.fulfill({ json });
            }
            const hazard = Object.entries(HAZARDS).find(
                ([name, one]) => path.endsWith(`/shapes/${one.shapes}`) || path.includes(`/texts/${name}/`),
            )?.[1];
            if (path.startsWith('/api/warnings/shapes/')) {
                if (answer.shapesGone) return route.fulfill({ status: 404 });
                const outline = hazard && area(Number(hazard.warning.Id), hazard === HAZARDS.flood ? 0.25 : 0.55);
                return route.fulfill({
                    json: outline ? { type: 'FeatureCollection', features: [outline] } : (answer.regions ?? shapes),
                });
            }
            return route.fulfill({ json: { state: 'ok', fetched, warnings: [hazard?.warning ?? warning] } });
        },
    );
    await page.route(
        (url) => /^(\/(nn|en|es))?\/kart$/.test(url.pathname),
        async (route) => {
            const response = await route.fetch();
            const body = await response.text();
            expect(body, 'the document no longer says whether the warnings are on').toContain('"warnings":false');
            const on = body.replace('"warnings":false', '"warnings":true');
            await route.fulfill({
                response,
                body: answer.weather ? on.replace('"weather":false', '"weather":true') : on,
            });
        },
    );
    return { asked, weather, foreign };
}

async function openMap(page: Page) {
    await page.goto('/kart#8/61.5/8.5');
    await expect(page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(page);
}

const panel = (page: Page) => page.getByTestId('map-layers');
const sheet = (page: Page) => page.getByTestId('map-warning');

/** Presses the switch in the layers panel, leaves the panel shut and waits for the areas. */
async function switchOn(page: Page) {
    await panel(page).click();
    await page.getByTestId('map-layer-avalanche').click();
    await panel(page).click();
    await expect.poll(() => levels(page)).toEqual([3]);
}

const levels = async (page: Page) =>
    (await sourceData(page, 'warnings-areas'))?.features?.map((feature) => feature.properties.level) ?? null;

/** The areas and their edge are under `under`, the numbers over the base map's last names, which give way to them. */
async function expectUnder(page: Page, under: string) {
    await expect
        .poll(async () => {
            const layers = await liveLayers(page);
            const at = (id: string) => layers.indexOf(id);
            return (
                at('warnings-fill') >= 0 &&
                at('warnings-fill') < at('warnings-casing') &&
                at('warnings-casing') < at('warnings-edge') &&
                at('warnings-edge') < at(under) &&
                at('warnings-number') === at('place-country') + 1
            );
        })
        .toBe(true);
}

/** A press on the map, on a part of it that no control of the screen stands over. */
async function pressMap(page: Page) {
    const box = (await page.getByTestId('map-canvas').boundingBox())!;
    // Under the tools at the right: the layers panel, when open, leaves that strip of a phone's map.
    await page.mouse.click(box.x + box.width - 40, box.y + 320);
}

const picture = (page: Page, name: string) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : undefined);

test.use({ viewport: { width: 390, height: 844 } });

const paths = (requests: Request[]) =>
    requests.map((request) => new URL(request.url()).pathname + new URL(request.url()).search);
/** What is asked for the sign and the layer alike, once. */
const ASKED = ['/api/warnings', '/api/warnings/shapes/abc123'];

test('draws nothing until it is pressed on; then draws the areas and opens the whole warning of one', async ({
    page,
    context,
    baseURL,
}) => {
    await context.addCookies([{ name: 'turlink-probe', value: '1', url: baseURL! }]);
    const net = await warned(page, baseURL!);
    await openMap(page);
    // The sign on the chip has asked already, and the map has nothing of it.
    await expect.poll(() => paths(net.asked)).toEqual(ASKED);
    expect(await levels(page)).toBeNull();

    await panel(page).click();
    const toggle = page.getByTestId('map-layer-avalanche');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    const days = [0, 1, 2].map((at) => page.getByTestId(`map-warning-day-${at}`));
    for (const day of days) await expect(day).toBeDisabled();
    await toggle.click();
    for (const day of days) await expect(day).toBeEnabled();

    // One row of equal height under the switch, from the line its sign starts on to the line its switch ends on.
    const boxes = await Promise.all(
        [toggle.locator('svg').first(), toggle.locator('i'), ...days, page.getByTestId('map-warning-list')].map(
            async (one) => (await one.boundingBox())!,
        ),
    );
    const [sign, knob, ...parts] = boxes;
    for (const part of parts) {
        expect(part.height).toBe(44);
        expect(part.y).toBe(parts[0]!.y);
    }
    expect(parts[0]!.x).toBeCloseTo(sign!.x, 0);
    expect(parts.at(-1)!.x + parts.at(-1)!.width).toBeCloseTo(knob!.x + knob!.width, 0);
    await picture(page, 'panel');

    await expect.poll(() => levels(page)).toEqual([3]);
    await expectUnder(page, 'road-service-casing');
    await expect(page.locator('.map-credits-button')).toContainText('Varsel: Varsom.no');
    // The same requests wherever the map looks: no place in them, no cookie, no referrer. And none again for the layer.
    expect(paths(net.asked)).toEqual(ASKED);
    for (const request of net.asked) {
        const headers = await request.allHeaders();
        expect(headers.cookie).toBeUndefined();
        expect(headers.referer).toBeUndefined();
    }

    await days[1]!.click();
    await expect.poll(() => levels(page)).toEqual([2]);
    await days[2]!.click();
    await expect.poll(() => levels(page)).toEqual([4]);
    await days[0]!.click();
    await expect.poll(() => levels(page)).toEqual([3]);

    // A press that shuts the panel is that alone.
    await pressMap(page);
    await expect(toggle).toHaveCount(0);
    await expect(sheet(page)).toHaveCount(0);
    await page.waitForTimeout(300);
    await picture(page, 'layer');

    await pressMap(page);
    await expect(page.getByTestId('map-warning-level')).toContainText('Faregrad 3: Betydelig');
    await expect(page.getByTestId('map-warning-text')).toContainText('Krevende forhold.');
    await expect(page.getByRole('dialog')).toContainText('Jotunheimen');
    await picture(page, 'sheet');
    // The title and the ✕ stand whole inside the dialog, which has no padding for a head to reach out through (`base.css`).
    await expect
        .poll(() =>
            page.getByRole('dialog').evaluate((dialog) => {
                const box = dialog.getBoundingClientRect();
                return [...dialog.querySelectorAll('.modal-head h2, .modal-head button')].filter((part) => {
                    const own = part.getBoundingClientRect();
                    return own.top < box.top + 8 || own.left < box.left + 8 || own.right > box.right - 8;
                }).length;
            }),
        )
        .toBe(0);
    // Centred in the window, though it stands among what the map's foot keeps clear of the tools.
    const dialog = (await page.locator('dialog[open]').boundingBox())!;
    expect(dialog.x + dialog.width / 2).toBeCloseTo(195, 0);

    await page.locator('dialog[open] .modal-head button').click();
    await expect(page.locator('dialog[open]')).toHaveCount(0);

    // Off again: the areas fade and are gone, with the credit.
    await panel(page).click();
    await toggle.click();
    await expect.poll(() => liveLayers(page).then((layers) => layers.includes('warnings-fill'))).toBe(false);
    await expect(page.locator('.map-credits-button')).not.toContainText('Varsom');
    expect(net.foreign).toEqual([]);
});

test('a tap that closes the forecast opens no warning; the next one does', async ({ page, baseURL }) => {
    await warned(page, baseURL!, { weather: true });
    await openMap(page);
    await panel(page).click();
    await page.getByTestId('map-layer-avalanche').click();
    await expect.poll(() => levels(page)).toEqual([3]);
    await panel(page).click();
    // Until the weather is here, the chip is the sign alone, which opens the warning.
    await expect(chip(page)).toContainText('°');
    await chip(page).click();
    await expect(forecastPanel(page)).toBeVisible();

    // Under where the chip stands when it is back.
    await page.mouse.click(150, 200);
    await expect(forecastPanel(page)).toHaveCount(0);
    await expect(sheet(page)).toHaveCount(0);
    await page.mouse.click(150, 200);
    await expect(page.getByTestId('map-warning-level')).toContainText('Faregrad 3: Betydelig');
});

test('eases the areas and the sheet, and takes them at once with reduced motion', async ({ page, baseURL }) => {
    // The suite runs with reduced motion, so that no test waits for a fade.
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await warned(page, baseURL!);
    await openMap(page);
    await switchOn(page);
    const fade = () =>
        page.evaluate(() => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            const map = host[Symbol.for('turlink.live-map')].map;
            return map.getPaintProperty('warnings-fill', 'fill-opacity-transition').duration as number;
        });
    expect(await fade()).toBe(250);
    await pressMap(page);
    await expect(page.locator('dialog[open]')).toHaveCSS('transition-duration', '0.25s');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.reload();
    await liveMapReady(page);
    await expect.poll(() => levels(page)).toEqual([3]);
    expect(await fade()).toBe(0);
});

test('lies under the tracks of the satellite map too, after the change of base map', async ({ page, baseURL }) => {
    const { foreign } = await warned(page, baseURL!);
    await openMap(page);
    await switchOn(page);

    await panel(page).click();
    await page.getByTestId('map-layer-satellite').click();
    await expect.poll(() => liveLayers(page).then((layers) => layers.includes('imagery'))).toBe(true);
    await expectUnder(page, 'track');
    await page.getByTestId('map-layer-outdoor').click();
    await expectUnder(page, 'road-service-casing');
    expect(foreign).toEqual([]);
});

test.describe('with a route followed', () => {
    test.use({ permissions: ['geolocation'], geolocation: { latitude: 61.6365, longitude: 8.3135, accuracy: 6 } });

    test('stands in the middle of the window though a pane has the foot of the map', async ({
        page,
        context,
        baseURL,
    }) => {
        await steadyGeolocation(context);
        await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
        await warned(page, baseURL!);
        await openMap(page);
        // A short walk, saved on the device, opened again and followed.
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        let step = 0;
        await expect(async () => {
            const latitude = 61.6365 + 0.0001 * ++step;
            await context.setGeolocation({ latitude, longitude: 8.3135, accuracy: 6 });
            await expect(page.getByTestId('map-time')).toBeVisible({ timeout: 500 });
        }).toPass({ timeout: 10_000 });
        for (const latitude of [61.638, 61.6384]) {
            await context.setGeolocation({ latitude, longitude: 8.3135, accuracy: 6 });
            await page.waitForTimeout(2_150);
        }
        await page.getByTestId('map-finish').click();
        await page.getByTestId('map-finish-save').click();
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        await page.locator('[data-testid^="map-trip-"]').first().click();
        await page.getByTestId('map-review-follow').click();
        await expect(page.getByTestId('map-pair')).toBeVisible();

        await panel(page).click();
        await page.getByTestId('map-layer-avalanche').click();
        await page.getByTestId('map-warning-list').click();
        const centred = async () => {
            const box = (await page.locator('dialog[open]').boundingBox())!;
            expect(box.x + box.width / 2).toBeCloseTo(195, 0);
            expect(box.y + box.height / 2).toBeCloseTo(422, 0);
        };
        await expect(page.getByTestId('map-warning-region-3028')).toBeVisible();
        await expect.poll(async () => (await page.locator('dialog[open]').boundingBox())!.x).toBeGreaterThan(0);
        await page.waitForTimeout(400);
        await centred();
        // It takes presses though the foot it stands in lets them through to the map.
        await page.getByTestId('map-warning-region-3028').click();
        await expect(page.getByTestId('map-warning-level')).toContainText('Faregrad 3');
    });
});

test('is read with the keyboard from the list of regions, and the focus comes back', async ({ page, baseURL }) => {
    await warned(page, baseURL!);
    await openMap(page);
    await panel(page).focus();
    await page.keyboard.press('Enter');
    await page.getByTestId('map-layer-avalanche').focus();
    await page.keyboard.press('Space');
    await expect.poll(() => levels(page)).toEqual([3]);
    await page.getByTestId('map-warning-list').focus();
    await page.keyboard.press('Enter');

    const region = page.getByTestId('map-warning-region-3028');
    await expect(region).toBeVisible();
    await region.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('map-warning-text')).toBeVisible();
    // The row is gone: the focus is on what is read, inside the dialog.
    await expect(sheet(page)).toBeFocused();
    // The number stays inside its sign with the browser's letters at 200 % (WCAG 1.4.4).
    const browser = await page.context().newCDPSession(page);
    await browser.send('Page.setFontSizes', { fontSizes: { standard: 32 } });
    const spare = () =>
        page.locator('.warning-head .warning-badge').evaluate((badge) => {
            const number = document.createRange();
            number.selectNodeContents(badge);
            const [disc, drawn] = [badge.getBoundingClientRect(), number.getBoundingClientRect()];
            return Math.min(drawn.top - disc.top, disc.bottom - drawn.bottom);
        });
    await expect.poll(spare).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(panel(page)).toBeFocused();
});

test('says so when the warnings or their areas cannot be had, and never draws nothing as calm', async ({
    page,
    baseURL,
}) => {
    await warned(page, baseURL!, { list: noAvalanche });
    await openMap(page);
    await panel(page).click();
    await page.getByTestId('map-layer-avalanche').click();
    await panel(page).click();
    const note = page.getByTestId('map-warnings-note');
    await expect(note).toContainText('ikke tilgjengelig');
    await expect(note.getByRole('link')).toHaveAttribute('href', /varsom\.no/);
    expect(await levels(page)).toBeNull();
    await picture(page, 'note');
});

test('offers the list when the areas are gone', async ({ page, baseURL }) => {
    const net = await warned(page, baseURL!, { shapesGone: true });
    await openMap(page);
    await panel(page).click();
    await page.getByTestId('map-layer-avalanche').click();
    await panel(page).click();
    await page.getByTestId('map-warnings-read').click();
    await expect(page.getByTestId('map-warning-region-3028')).toBeVisible();
    // The shapes, the list past the cache, and no more: the same hash is not asked for again.
    const paths = net.asked.map((request) => new URL(request.url()).pathname);
    expect(paths.filter((path) => !path.startsWith('/api/warnings/texts/'))).toEqual([
        '/api/warnings',
        '/api/warnings/shapes/abc123',
        '/api/warnings',
    ]);
});

test('passes accessibility in both themes: the panel, the sheet and the list', async ({ page, baseURL }) => {
    await warned(page, baseURL!);
    await openMap(page);
    await switchOn(page);

    await panel(page).click();
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '.map-layers-menu'), theme).toEqual([]);
        await picture(page, `panel-${theme}`);
    }
    await panel(page).click();

    await pressMap(page);
    await expect(page.getByTestId('map-warning-text')).toBeVisible();
    await judge(page, 'the whole warning', { dialog: true });
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        await picture(page, `sheet-${theme}`);
    }
    await page.getByTestId('map-warning-all').click();
    await expect(page.getByTestId('map-warning-region-3028')).toBeVisible();
    await judge(page, 'the list of regions', { dialog: true });
});

const areasOf = async (page: Page, hazard: 'flood' | 'landslide') =>
    (await sourceData(page, `warnings-${hazard}-areas`))?.features?.map((feature) => feature.properties.sign) ?? null;

test('flood and landslide: a layer each, told apart by edge and word, and a press on both lists them', async ({
    page,
    baseURL,
}) => {
    const net = await warned(page, baseURL!, { list: hazardList });
    await openMap(page);
    await panel(page).click();
    const [flood, landslide] = ['flood', 'landslide'].map((name) => page.getByTestId(`map-layer-${name}`));
    await expect(flood!).toHaveAttribute('aria-checked', 'false');
    await flood!.click();
    await landslide!.click();
    await expect(page.getByTestId('map-warning-day-0')).toBeEnabled();
    // The three switches and the row under them are one column, edge to edge.
    const rows = await Promise.all(
        ['map-layer-avalanche', 'map-layer-flood', 'map-layer-landslide'].map(
            async (id) => (await page.getByTestId(id).boundingBox())!,
        ),
    );
    for (const row of rows) expect([row.x, row.width, row.height]).toEqual([rows[0]!.x, rows[0]!.width, 44]);
    await panel(page).click();

    await expect.poll(() => areasOf(page, 'flood')).toEqual(['Flom 2']);
    await expect.poll(() => areasOf(page, 'landslide')).toEqual(['Jordskred 4']);
    expect(await levels(page)).toBeNull();
    await expect
        .poll(async () => {
            const layers = await liveLayers(page);
            const at = (id: string) => layers.indexOf(id);
            return (
                at('warnings-flood-fill') >= 0 &&
                at('warnings-landslide-edge') < at('road-service-casing') &&
                at('warnings-landslide-number') === at('place-country') + 1
            );
        })
        .toBe(true);
    const credits = page.locator('.map-credits-button');
    await expect(credits).toContainText('Varsel: Varsom.no');
    await page.waitForTimeout(300);
    await picture(page, 'hazards-layer');

    // Both lie under a press near the middle: it lists them, the most serious first.
    const canvas = (await page.getByTestId('map-canvas').boundingBox())!;
    await page.mouse.click(canvas.x + canvas.width / 2 - 40, canvas.y + canvas.height / 2 - 100);
    const found = page.locator('[data-testid^="map-warning-here-"]');
    await expect(found).toHaveCount(2);
    await expect(found.first()).toContainText('Jordskredfare 4: Rødt nivå');
    await expect(found.last()).toContainText('Flomfare 2: Gult nivå');
    await picture(page, 'hazards-here');
    await found.first().click();
    const read = page.getByTestId('map-warning-text');
    await expect(read).toBeVisible();
    await picture(page, 'hazards-sheet');
    for (const part of ['WarningText', 'AdviceText', 'ConsequenceText'])
        await expect(read).toContainText(String(HAZARDS.landslide.warning[part]).trim());
    await expect(page.getByTestId('map-warning-varsom')).toHaveAttribute(
        'href',
        `https://www.varsom.no/flom-og-jordskred/varsling/?date=${osloDate(0)}`,
    );
    await judge(page, 'a landslide warning', { dialog: true });
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        await picture(page, `hazards-sheet-${theme}`);
    }
    await page.getByTestId('map-warning-all').click();
    await expect(page.getByTestId('map-warning-area-525535')).toBeVisible();
    await judge(page, 'the list of every warning', { dialog: true });
    await picture(page, 'hazards-list');

    // Each hazard asks for its own shapes and texts, and none names a place.
    const asked = paths(net.asked);
    for (const path of ['/api/warnings/shapes/f10d', '/api/warnings/shapes/511de', '/api/warnings/texts/landslide/nb'])
        expect(asked).toContain(path);
    expect(asked.filter((path) => path.includes('?'))).toEqual([]);
    expect(net.foreign).toEqual([]);
});

/** Seven regions side by side, of every level and the two without one: each level is told by its sign and not by colour alone. */
const EVERY_LEVEL = [1, 2, 3, 4, 5, 0, -1];
const strips = {
    type: 'FeatureCollection',
    features: EVERY_LEVEL.map((_, at) => {
        const [west, east] = [7 + at * 0.42, 7.4 + at * 0.42];
        const ring = [[west, 61.2], [east, 61.2], [east, 61.8], [west, 61.8], [west, 61.2]]; // prettier-ignore
        const geometry = { type: 'MultiPolygon', coordinates: [[ring]] };
        return { type: 'Feature', id: 3028 + at, properties: { name: `Region ${at}`, type: 'A' }, geometry };
    }),
};

test('every warned area has its sign beside the others and among the names, zoomed out and in', async ({
    page,
    baseURL,
}) => {
    await page.setViewportSize({ width: 1000, height: 640 });
    const levels = Object.fromEntries(
        EVERY_LEVEL.flatMap((level, at) => (level < 0 ? [] : [[String(3028 + at), level]])),
    );
    const list = { ...hazardList, avalanche: hazardList.avalanche.map((day) => ({ ...day, levels })) };
    await warned(page, baseURL!, { list, regions: strips });
    await openMap(page);
    await panel(page).click();
    for (const layer of ['avalanche', 'flood', 'landslide']) await page.getByTestId(`map-layer-${layer}`).click();
    await panel(page).click();
    /** The signs that are drawn of a layer, each once. */
    const signs = (source: string) =>
        page.evaluate((layer) => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            const drawn = host[Symbol.for('turlink.live-map')].map.queryRenderedFeatures({ layers: [layer] });
            return [...new Set(drawn.map((one: any) => one.properties.sign as string))];
        }, `${source}-number`);
    // Around the middle of the region at level 4: the nearer, the fewer regions have theirs in view.
    for (const [zoom, drawn] of [
        [7, ['1', '2', '3', '4', '5', '?', '–']],
        [7.3, ['1', '2', '3', '4', '5', '?', '–']],
        [8, ['2', '3', '4', '5', '–']],
        [9, ['3', '4', '5']],
        [10, ['4']],
    ] as const) {
        await jumpTo(page, { lat: 61.5, lon: 8.46 }, zoom);
        await expect.poll(() => signs('warnings'), `zoom ${zoom}`).toEqual(expect.arrayContaining([...drawn]));
        if (zoom > 9) continue;
        await expect.poll(() => signs('warnings-flood'), `flood at ${zoom}`).toEqual(['Flom 2']);
        await expect.poll(() => signs('warnings-landslide'), `landslide at ${zoom}`).toEqual(['Jordskred 4']);
    }
});

test('flood and landslide count for the sign from level 2, and the sign lists them', async ({ page, baseURL }) => {
    await warned(page, baseURL!, { weather: true, list: { ...hazardList, avalanche: [] } });
    await openMap(page);
    await expect(chip(page).locator('.warning-sign')).toBeVisible();
    await expect(chip(page).locator('.wx-symbol')).toBeVisible();
    await expect(chip(page)).toHaveAccessibleName(/Jordskredfare 4: Rødt nivå, .*Flomfare 2: Gult nivå/);
    await chip(page).click();
    await expect(page.getByTestId('map-weather-warning')).toHaveCount(2);
    // The avalanche warnings are not to be had, and are said to be, under the others.
    await expect(page.getByTestId('map-weather-warnings')).toContainText('Snøskredvarslene er ikke tilgjengelige nå.');
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '.wx-panel'), theme).toEqual([]);
        await picture(page, `hazards-panel-${theme}`);
    }
});

const chip = (page: Page) => page.getByTestId('map-weather');
const forecastPanel = (page: Page) => page.getByTestId('map-weather-box');
const SAID = 'Snøskredfare 3: Betydelig, Jotunheimen';

test('320 px: the chip holds a warning’s sign and the longest rain sentence, whole', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await warned(page, baseURL!, { weather: true });
    await openMap(page);
    await expect(chip(page).locator('.warning-sign')).toBeVisible();
    const sentence = chip(page).locator('.map-weather-next');
    await expect(sentence).toContainText('Nedbør om ca. 100 min');
    const whole = (await chip(page).boundingBox())!;
    expect(whole.height).toBe(44);
    expect(whole.x + whole.width).toBeLessThanOrEqual(320 - 12);
    expect(
        await sentence.evaluate((part) => ({
            cut: part.scrollWidth > part.clientWidth + 1,
            fits: part.getBoundingClientRect().height <= 34,
        })),
    ).toEqual({ cut: false, fits: true });
    await picture(page, 'narrow-phone-chip');
});

for (const [name, viewport] of [
    ['phone', { width: 390, height: 844 }],
    ['desktop', { width: 1280, height: 800 }],
] as const) {
    test(`${name}: the sign stands on the weather chip, and the panel starts with the warnings here`, async ({
        page,
        baseURL,
    }) => {
        await page.setViewportSize(viewport);
        const net = await warned(page, baseURL!, { weather: true });
        await openMap(page);
        // With the layer off: the sign needs no layer, and draws nothing on the map.
        await expect(chip(page).locator('.warning-sign')).toBeVisible();
        await expect(chip(page).locator('.wx-symbol')).toBeVisible();
        // The warning first, then the weather with the radar's sentence.
        await expect(chip(page)).toHaveAccessibleName(
            new RegExp(`^${SAID}\\. Været her: .*Nedbør om ca\\. 100 min\\. `),
        );
        const whole = (await chip(page).boundingBox())!;
        expect(whole.height).toBe(44);
        expect(whole.x + whole.width).toBeLessThanOrEqual(viewport.width - 12);
        expect(await levels(page)).toBeNull();
        for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
            expect(await axeViolations(page, '.map-weather'), theme).toEqual([]);
            await picture(page, `${name}-chip-${theme}`);
        }

        await chip(page).click();
        const row = page.getByTestId('map-weather-warning');
        await expect(row).toContainText('Snøskredfare 3: Betydelig');
        await expect(row).toContainText('Jotunheimen');
        await expect(page.getByTestId('map-weather-warning-foot')).toContainText('Varsom.no');
        // First in the panel, from edge to edge, with the close button over its corner and in line with its middle.
        const [box, warning, close, degrees] = await Promise.all(
            [forecastPanel(page), row, page.getByTestId('map-weather-close'), page.locator('.wx-now')].map(
                async (one) => (await one.boundingBox())!,
            ),
        );
        expect(warning!.y - box!.y).toBeLessThanOrEqual(1);
        expect(warning!.width).toBeGreaterThanOrEqual(box!.width - 2);
        expect(warning!.height).toBeGreaterThanOrEqual(44);
        expect(close!.y + close!.height / 2).toBeCloseTo(warning!.y + warning!.height / 2, -0.5);
        expect(degrees!.y).toBeGreaterThanOrEqual(warning!.y + warning!.height);
        for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
            expect(await axeViolations(page, '.wx-panel'), theme).toEqual([]);
            await picture(page, `${name}-panel-${theme}`);
        }

        await row.click();
        await expect(page.getByTestId('map-warning-level')).toContainText('Faregrad 3: Betydelig');
        await picture(page, `${name}-sheet`);
        // One step for each press: the warning, then the panel.
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(row).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(forecastPanel(page)).toHaveCount(0);
        expect(paths(net.asked.slice(0, 2))).toEqual(ASKED);
        expect(net.foreign).toEqual([]);
    });
}

test('the focus is seen as the panel opens, also where the warnings push the days out of sight', async ({
    page,
    baseURL,
}) => {
    await warned(page, baseURL!, { weather: true, list: hazardList });
    await openMap(page);
    for (const [width, height, on] of [
        [1280, 800, 'tab'],
        [390, 844, 'tab'],
        [640, 400, 'close'],
        [320, 568, 'close'],
        [320, 256, 'close'],
    ] as const) {
        await page.setViewportSize({ width, height });
        // Without the weather in it the chip opens the warning itself.
        await expect(chip(page).locator('.wx-symbol')).toBeVisible();
        await expect(chip(page).locator('.warning-sign text')).toHaveText('3');
        // What is seen on it, the number too, is in its name (WCAG 2.5.3).
        expect(await axeViolations(page, '.map-weather')).toEqual([]);
        await chip(page).focus();
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('map-weather-warning')).toHaveCount(3);
        const tab = forecastPanel(page).getByRole('tab').first();
        const has = on === 'tab' ? tab : page.getByTestId('map-weather-close');
        await expect(has, `${width}x${height}`).toBeFocused();
        // All of it, once the sheet has come up.
        await expect(has, `${width}x${height}`).toBeInViewport({ ratio: 1 });
        if (width === 1280) {
            expect(await axeViolations(page, '.wx-panel')).toEqual([]);
            // The part that is read out when a warning comes has them in it.
            await expect(forecastPanel(page).getByRole('status').first().getByRole('button')).toHaveCount(3);
        }
        await page.keyboard.press('Escape');
        await expect(forecastPanel(page)).toHaveCount(0);
        await expect(chip(page)).toBeFocused();
    }
});

test('with a warning on top the panel still grows out of the chip, and its sign comes back', async ({
    page,
    baseURL,
}) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await warned(page, baseURL!, { weather: true });
    await openMap(page);
    await expect(chip(page).locator('.warning-sign')).toBeVisible();
    const still = () => page.waitForFunction(() => document.getAnimations().length === 0);
    await chip(page).hover();
    await still();
    const at = (part: string) =>
        page.locator(part).evaluate((element) => {
            const { left, top, width } = element.getBoundingClientRect();
            return [left, top, width];
        });
    const small = await at('.map-weather > .wx-symbol');
    /** The panel's symbol as it sets out, or `ms` later. */
    const pressed = (selector: string, ms: number) =>
        page.evaluate(
            async ([selector, ms]) => {
                document.querySelector<HTMLElement>(selector)!.click();
                while (!document.querySelector('.wx-panel')) await new Promise((done) => setTimeout(done, 0));
                await new Promise((done) => setTimeout(done, 0));
                for (const animation of document.getAnimations()) {
                    animation.pause();
                    animation.currentTime = ms;
                }
            },
            [selector, ms] as const,
        );
    const release = () => page.evaluate(() => document.getAnimations().forEach((animation) => animation.play()));
    for (const [press, ms] of [
        ['[data-testid="map-weather"]', 0],
        ['[data-testid="map-weather-close"]', 319.9],
    ] as const) {
        await pressed(press, ms);
        const symbol = await at('.wx-now > .wx-symbol');
        symbol.forEach((side, i) => expect(Math.abs(side - small[i]!), `${press} ${i}`).toBeLessThanOrEqual(1));
        await release();
        if (ms === 0) {
            await still();
            await expect(page.getByTestId('map-weather-warning').first()).toBeVisible();
        }
    }
    await expect(forecastPanel(page)).toHaveCount(0);
    await expect(chip(page).locator('.warning-sign')).toBeVisible();
});

test('below level 3 the panel has the row and the chip no sign', async ({ page, baseURL }) => {
    const moderate = { ...list, avalanche: list.avalanche.map((day) => ({ ...day, levels: { '3028': 2 } })) };
    await warned(page, baseURL!, { weather: true, list: moderate });
    await openMap(page);
    await expect(chip(page).locator('.wx-symbol')).toBeVisible();
    await chip(page).click();
    const row = page.getByTestId('map-weather-warning');
    await expect(row).toContainText('Snøskredfare 2: Moderat');
    await expect(page.getByTestId('map-weather-warning-foot')).toContainText(
        'At det ikke finnes noe varsel, betyr ikke at det er trygt.',
    );
    await expect(page.getByTestId('map-weather-warning-foot').getByRole('link')).toHaveAttribute('href', /varsom\.no/);
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '.wx-panel'), theme).toEqual([]);
        await picture(page, `level2-panel-${theme}`);
        await page.getByTestId('map-weather-warning-foot').scrollIntoViewIfNeeded();
        await picture(page, `level2-foot-${theme}`);
    }
    await row.click();
    // The made-up text is of the level 3 day; which level the sheet shows over which text is `WarningSheet`'s tests'.
    await expect(page.getByTestId('map-warning-level')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(row).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(chip(page).locator('.wx-symbol')).toBeVisible();
    await expect(chip(page).locator('.warning-sign')).toHaveCount(0);
});

test.describe('at a position', () => {
    test.use({ permissions: ['geolocation'], geolocation: { latitude: 61.6365, longitude: 8.3135, accuracy: 12 } });

    test('a hidden zone keeps the warning beside the weather without changing the warning requests', async ({
        page,
        context,
        baseURL,
    }) => {
        await steadyGeolocation(context);
        const net = await warned(page, baseURL!, { weather: true });
        // At the position, so that the zone is made around what is looked at.
        const open = async () => {
            await page.goto('/kart');
            await expect(page.getByTestId('map-record')).toBeVisible();
            await liveMapReady(page);
        };
        await open();
        await expect(chip(page).locator('.wx-symbol')).toBeVisible();
        await expect.poll(() => paths(net.asked)).toEqual(ASKED);
        expect(net.weather).toHaveLength(1);

        await page.getByTestId('map-menu').click();
        await page.getByTestId('map-menu-settings').click();
        await page.getByTestId('map-zone-add').click();
        await expect(chip(page)).toHaveCount(0);
        await page.getByTestId('map-zone-confirm').click();
        await zoneMade(page);

        const combined = new RegExp(`^${SAID}\\. Været her: `);
        await expect(chip(page)).toHaveAccessibleName(combined);
        // A zone edit alone never causes a new weather or warning request.
        await page.waitForTimeout(750);
        expect(net.weather).toHaveLength(1);
        expect(paths(net.asked)).toEqual(ASKED);

        net.asked.length = 0;
        await open();
        await expect(chip(page)).toHaveAccessibleName(combined);
        expect(paths(net.asked)).toEqual(ASKED);
        await chip(page).click();
        await page.getByTestId('map-weather-warning').click();
        await expect(page.getByTestId('map-warning-level')).toContainText('Faregrad 3');
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-weather-warning')).toBeFocused();
        expect(net.foreign).toEqual([]);
    });
});

test('with the weather off the sign stands alone', async ({ page, baseURL }) => {
    const net = await warned(page, baseURL!);
    const texts: string[] = [];
    page.on('request', (request) => /\/weather/.test(new URL(request.url()).pathname) && texts.push(request.url()));
    await openMap(page);
    await expect(chip(page)).toHaveAccessibleName(SAID);
    await expect(chip(page).locator('.warning-sign')).toBeVisible();
    await expect(chip(page).locator('.wx-symbol')).toHaveCount(0);
    const box = (await chip(page).boundingBox())!;
    expect([box.width, box.height]).toEqual([44, 44]);
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '.map-weather'), theme).toEqual([]);
        await picture(page, `alone-${theme}`);
    }
    expect(texts).toEqual([]);
    await chip(page).click();
    await expect(page.getByTestId('map-warning-text')).toContainText('Krevende forhold.');
    await page.keyboard.press('Escape');
    await expect(chip(page)).toBeFocused();
    expect(paths(net.asked).slice(0, 2)).toEqual(ASKED);
    expect(net.foreign).toEqual([]);
});

test('says in the panel that the warnings are not available, rather than nothing', async ({ page, baseURL }) => {
    await warned(page, baseURL!, { weather: true, list: noAvalanche });
    await openMap(page);
    await expect(chip(page).locator('.warning-sign')).toHaveCount(0);
    await chip(page).click();
    const part = page.getByTestId('map-weather-warnings');
    await expect(part).toContainText('Snøskredvarslene er ikke tilgjengelige nå.');
    await expect(part.getByRole('link')).toHaveAttribute('href', /varsom\.no/);
    await picture(page, 'phone-unavailable');
});

/** A marked route from west to east across the middle of the map, through all three areas. */
const MARKED = {
    kind: 'route',
    id: '0d6f0d0e-7a43-4a2c-9a39-000000000001',
    label: 'named',
    name: 'Prøvestien over fjellet',
    activity: 'walking',
    special_types: [],
    grade_state: 'graded',
    grade: 'medium',
    shape: 'line',
    sections: 1,
    length_m: 24_300,
    bounds: [8.28, 61.48, 8.72, 61.53],
    follow: true,
};
const LINE = [
    [
        [8.28, 61.48],
        [8.42, 61.53],
        [8.56, 61.49],
        [8.72, 61.52],
    ],
];

/**
 * A catalogue of that one route, answered here; registered after `warned`, whose empty one it takes the place of. With it,
 * the avalanche texts of all three days, at the list's levels.
 */
async function oneRoute(page: Page) {
    await page.route('**/api/warnings/texts/avalanche/**', (route) => {
        const warnings = list.avalanche.map((day, at) => ({
            ...warning,
            DangerLevel: String(day.levels['3028']),
            ValidFrom: `${osloDate(at)}T00:00:00.000Z`,
            ValidTo: `${osloDate(at)}T22:59:59.000Z`,
        }));
        return route.fulfill({ json: { state: 'ok', fetched, warnings } });
    });
    await page.route('**/api/routes/search', (route) => {
        const row = { ...MARKED, starts_inside: true, marker: [8.42, 61.53], part: 0, drawing: [[0, 120, 240, 90]] };
        return route.fulfill({ json: { revision: '7', results: [row], notice } });
    });
    await page.route(`**/api/routes/${MARKED.id}**`, (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/photos')) return route.fulfill({ json: { photos: [] } });
        return route.fulfill({
            json: path.endsWith('/line')
                ? { revision: '7', id: MARKED.id, exact: true, lines: LINE, notice }
                : {
                      revision: '7',
                      result: { ...MARKED, end: [8.72, 61.52], restrictions: [] },
                      preview: { lines: LINE, partial: false },
                      notice,
                  },
        });
    });
}

async function openPreview(page: Page) {
    await page.getByTestId('map-find').click();
    await page.getByTestId(`route-row-${MARKED.id}`).click();
    await expect(page.getByTestId('route-follow')).toBeAttached();
}

for (const [name, viewport] of [
    ['phone', { width: 390, height: 844 }],
    ['small-phone', { width: 320, height: 568 }],
    ['phone on its side', { width: 740, height: 360 }],
    ['desktop', { width: 1280, height: 800 }],
] as const) {
    test(`${name}: a route’s preview tells of every warning it crosses, before Follow, and each opens`, async ({
        page,
        baseURL,
    }) => {
        await page.setViewportSize(viewport);
        // NVE's own hours: from 07:00 to 06:59 the next morning.
        const hours = { from: `${osloDate(0)}T06:00:00.000Z`, to: `${osloDate(1)}T05:59:00.000Z` };
        const morning = {
            ...hazardList,
            flood: hazardList.flood!.map((one) => ({ ...(one as object), ...hours })),
            landslide: hazardList.landslide!.map((one) => ({ ...(one as object), ...hours })),
        };
        const net = await warned(page, baseURL!, { list: morning });
        await oneRoute(page);
        await openMap(page);
        await openPreview(page);
        // One strip, with the highest of them and how many more there are. Pressed, it opens in its place with a row for each.
        const part = page.getByTestId('route-warned');
        const strip = page.getByTestId('route-warned-toggle');
        const rows = page.getByTestId('route-warning');
        await expect(strip).toContainText('Snøskredfare 4: Stor');
        await expect(strip).toHaveAttribute('aria-expanded', 'false');
        await expect(rows.nth(0)).toBeHidden();
        await expect(page.getByTestId('route-warnings')).toHaveCount(0);
        const follow = page.getByTestId('route-follow');
        expect((await strip.boundingBox())!.height).toBeGreaterThanOrEqual(56);
        await strip.click();
        await expect(strip).toHaveAttribute('aria-expanded', 'true');
        await expect(rows).toHaveCount(3);
        await expect(rows.nth(2)).toBeVisible();
        await expect(rows.nth(0)).toContainText('Snøskredfare 4: Stor');
        await expect(rows.nth(0)).toContainText('Jotunheimen');
        await expect(rows.nth(0)).toContainText(/I dag: 3 · I morgen: 2 · \p{L}+\.? \d+\.?: 4/u);
        await expect(rows.nth(1)).toContainText('Jordskredfare 4: Rødt nivå');
        await expect(rows.nth(2)).toContainText('Flomfare 2: Gult nivå');
        await expect(rows.nth(2)).toContainText('I dag · I morgen til kl. 06:59');
        await expect(part).toContainText('At det ikke finnes noe varsel, betyr ikke at det er trygt.');
        await expect(part).not.toContainText('rutelinja');

        // Before "Follow", nothing sticks out to the side, and each row and the credit are there to press.
        await expect
            .poll(async () => {
                const [partBox, followBox] = [(await part.boundingBox())!, (await follow.boundingBox())!];
                return followBox.y - partBox.y - partBox.height;
            })
            .toBeGreaterThanOrEqual(0);
        const scroller = page.getByTestId('route-preview');
        expect(await scroller.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
        for (const one of [...(await rows.all()), ...(await part.getByRole('link').all())])
            expect((await one.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        // The signs stand under the strip's own, and the words under its words.
        const sign = (await strip.locator('svg').first().boundingBox())!;
        const badge = (await rows.nth(0).locator('.warning-badge').boundingBox())!;
        expect(Math.abs(badge.x + badge.width / 2 - sign.x - sign.width / 2)).toBeLessThanOrEqual(1);
        const [over, under] = [strip.locator('.route-fold-words'), rows.nth(0).locator('.warning-row-words')];
        expect((await under.boundingBox())!.x).toBeCloseTo((await over.boundingBox())!.x, 0);

        for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
            expect(await axeViolations(page, '.map-finder'), theme).toEqual([]);
            await part.scrollIntoViewIfNeeded();
            await picture(page, `phase6/${name}-preview-${theme}`);
            await follow.scrollIntoViewIfNeeded();
            await picture(page, `phase6/${name}-follow-${theme}`);
        }

        // By keyboard: the row opens its warning on its worst day, and Escape gives the row back, the preview standing.
        await rows.nth(0).focus();
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('map-warning-level')).toContainText('Faregrad 4');
        await expect(page.getByTestId('map-warning-sheet-day-2')).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByTestId('map-warning-text')).toContainText('Krevende forhold.');
        await picture(page, `phase6/${name}-sheet`);
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(part).toBeVisible();
        await expect(rows.nth(0)).toBeFocused();

        // The requests are those the warnings always make: none names the route or a place on it.
        const asked = paths(net.asked).filter((path) => !path.startsWith('/api/warnings/texts/'));
        expect(asked.sort()).toEqual([
            '/api/warnings',
            '/api/warnings/shapes/511de',
            '/api/warnings/shapes/abc123',
            '/api/warnings/shapes/f10d',
        ]);
        expect(net.foreign).toEqual([]);
    });
}

test('a route’s preview says which warnings cannot be had, with Varsom, and never that there is none', async ({
    page,
    baseURL,
}) => {
    const down = { ...list, sources: { ...list.sources, flood: { state: 'unavailable' } }, avalanche: [] };
    await warned(page, baseURL!, { list: down });
    await oneRoute(page);
    await openMap(page);
    await openPreview(page);
    const part = page.getByTestId('route-warnings');
    await expect(part).toContainText('Flomvarslene er ikke tilgjengelige nå.');
    await expect(part).toContainText('Snøskredvarslene er ikke tilgjengelige nå.');
    await expect(part).not.toContainText('Det er ikke noe varsel langs ruta');
    for (const link of await part.getByRole('link').all()) await expect(link).toHaveAttribute('href', /varsom\.no/);
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        await picture(page, `phase6/phone-unavailable-${theme}`);
    }
});

/** The copy kept on the device (`warnings/kept.ts`), or `null`. */
const kept = (page: Page) =>
    page.evaluate(async () => {
        if (!(await caches.has('turlink-warnings'))) return null;
        const found = await (await caches.open('turlink-warnings')).match('/kept-warnings');
        return found ? ((await found.json()) as { list: typeof list; texts: Record<string, unknown> }) : null;
    });

test.describe('through a walk', () => {
    test.use({ geolocation: { latitude: 61.5, longitude: 8.5, accuracy: 12 }, permissions: ['geolocation'] });

    test('the warnings are kept on the device, shown as old without a network, and removed with everything else', async ({
        page,
        context,
        baseURL,
    }) => {
        test.setTimeout(90_000);
        await steadyGeolocation(context);
        let down = false;
        const net = await warned(page, baseURL!, { down: () => down });
        await openMap(page);
        await switchOn(page);
        // Nothing is kept, and no whole warning asked for, before a walk.
        expect(await kept(page)).toBeNull();
        expect(paths(net.asked)).toEqual(ASKED);

        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect.poll(async () => Object.keys((await kept(page))?.texts ?? {})).toEqual(['avalanche']);
        expect(paths(net.asked)).toEqual([...ASKED, '/api/warnings/texts/avalanche/nb']);
        // No place, route or zone is in the copy: what our server answered, and nothing else.
        expect((await kept(page))!.list).toEqual(list);

        // The network goes while the page is open: the warning is read from the sheet that was never opened before.
        await context.setOffline(true);
        down = true;
        await pressMap(page);
        await expect(page.getByTestId('map-warning-text')).toContainText('Krevende forhold.');
        await expect(page.getByTestId('map-warning-old')).toContainText('Nyere varsel kunne ikke hentes.');
        await context.setOffline(false);

        // And after a reload with no warnings to be had.
        await page.reload();
        await liveMapReady(page);
        await expect.poll(() => levels(page)).toEqual([3]);
        const note = page.getByTestId('map-warnings-note');
        await expect(note).toContainText('Snøskredvarsel hentet');
        await picture(page, 'phase7/phone-offline-map');
        await pressMap(page);
        await expect(page.getByTestId('map-warning-level')).toContainText('Faregrad 3: Betydelig');
        await expect(page.getByTestId('map-warning-text')).toContainText('Krevende forhold.');
        await expect(page.getByTestId('map-warning-old')).toContainText('Nyere varsel kunne ikke hentes.');
        await picture(page, 'phase7/phone-offline-sheet');
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog[open]')).toHaveCount(0);

        // Removed with everything else, the walk too.
        await page.getByTestId('map-menu').click();
        await page.getByTestId('map-menu-settings').click();
        await page.getByTestId('map-remove-all').click();
        await page.getByTestId('map-remove-all-confirm').click();
        await expect.poll(() => kept(page)).toBeNull();
        await page.reload();
        await liveMapReady(page);
        // The switch is off again, and pressing it finds nothing to draw.
        await panel(page).click();
        await page.getByTestId('map-layer-avalanche').click();
        await panel(page).click();
        await expect(note).toContainText('Snøskredvarslene er ikke tilgjengelige nå.');
        expect(await kept(page)).toBeNull();
        expect(net.foreign).toEqual([]);
    });

    test('a copy that has run out is not shown, and is removed', async ({ page, context, baseURL }) => {
        await steadyGeolocation(context);
        let down = false;
        await warned(page, baseURL!, { down: () => down });
        await openMap(page);
        await switchOn(page);
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect.poll(async () => Object.keys((await kept(page))?.texts ?? {})).toEqual(['avalanche']);

        down = true;
        // As the copy is two days on, without the wait: every day of it has ended.
        await page.evaluate(async () => {
            const cache = await caches.open('turlink-warnings');
            const copy = await (await cache.match('/kept-warnings'))!.json();
            for (const day of copy.list.avalanche) day.to = new Date(Date.now() - 1000).toISOString();
            await cache.put('/kept-warnings', new Response(JSON.stringify(copy)));
        });
        await page.reload();
        await liveMapReady(page);
        await expect(page.getByTestId('map-warnings-note')).toContainText('Snøskredvarslene er ikke tilgjengelige nå.');
        await expect.poll(() => kept(page)).toBeNull();
        expect(await levels(page)).toBeNull();
    });
});

/** MET's forest fire warning of the server's tests, over the square and through today and tomorrow. */
const FIRE = {
    id: '2.49.0.1.578.0.20240319110603.082',
    event: 'forestFire',
    level: 2,
    to: `${osloDate(1)}T18:00:00.000Z`,
    area: 'Deler av Østlandet og Agder, fra Lillehammer til Arendal',
    area_en: 'Parts of Østlandet and Agder',
};
const metList = {
    ...noAvalanche,
    sources: {
        ...list.sources,
        avalanche: { state: 'ok', fetched, shapes: 'abc123' },
        weather: { state: 'ok', fetched, shapes: 'e7' },
    },
    avalanche: list.avalanche.map((day) => ({ ...day, levels: { '3028': 0 } })),
    weather: [FIRE],
};

for (const viewport of [
    { width: 390, height: 844 },
    { width: 320, height: 568 },
]) {
    test(`${viewport.width} px: MET’s warning is said in words, with its credit, and drawn nowhere`, async ({
        page,
        baseURL,
    }) => {
        await page.setViewportSize(viewport);
        const net = await warned(page, baseURL!, { weather: true, list: metList });
        const description = 'Lite nedbør og vind. Vær forsiktig med åpen ild, og følg med på lokale vedtak.';
        await page.route(
            (url) => url.pathname === '/api/warnings/shapes/e7',
            (route) =>
                route.fulfill({
                    json: {
                        type: 'FeatureCollection',
                        features: [area(0, 0.1)].map((one) => ({ ...one, id: FIRE.id })),
                    },
                }),
        );
        await page.route(
            (url) => url.pathname === '/api/warnings/texts/weather/nb',
            (route) =>
                route.fulfill({
                    json: { state: 'ok', fetched, warnings: [{ ...FIRE, description, instruction: description }] },
                }),
        );
        // Every request for warnings, also those the two routes above answer.
        const sent: Request[] = [];
        page.on('request', (request) => request.url().includes('/api/warnings') && sent.push(request));
        await openMap(page);
        await expect(chip(page).locator('.warning-sign')).toBeVisible();
        // With the weather on the chip too, a press opens the panel.
        await expect(chip(page).locator('.wx-symbol')).toBeVisible();
        await expect(chip(page)).toHaveAccessibleName(/^Skogbrannfare 2: Gult nivå, Deler av Østlandet/);
        expect(await levels(page)).toBeNull();

        await chip(page).click();
        const row = page.getByTestId('map-weather-warning');
        await expect(row).toContainText('Skogbrannfare 2: Gult nivå');
        await expect(row).toContainText(FIRE.area);
        const foot = page.getByTestId('map-weather-warning-foot');
        await expect(foot.getByRole('link', { name: 'Værvarsler: MET Norway' })).toBeVisible();
        await expect(foot).not.toContainText('Varsom.no');
        for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
            expect(await axeViolations(page, '.wx-panel'), theme).toEqual([]);
            await picture(page, `met-panel-${viewport.width}-${theme}`);
        }

        await row.click();
        await expect(page.getByTestId('map-warning-text')).toContainText(description);
        await expect(page.getByTestId('map-warning-met')).toBeVisible();
        await expect(page.getByTestId('map-warning-varsom')).toHaveCount(0);
        await expect(sheet(page)).toContainText('Data fra MET Norway');
        await judge(page, 'MET’s whole warning', { dialog: true });
        for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
            await picture(page, `met-sheet-${viewport.width}-${theme}`);
        }
        // MET's are asked for by the same names wherever one looks.
        expect(paths(sent).sort()).toEqual([
            '/api/warnings',
            '/api/warnings/shapes/abc123',
            '/api/warnings/shapes/e7',
            '/api/warnings/texts/weather/nb',
        ]);
        expect(net.foreign).toEqual([]);
    });
}

test('a weather warning of a colour nobody here knows has a neutral sign, and says so', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await warned(page, baseURL!, { weather: true, list: { ...metList, weather: [{ ...FIRE, level: 0 }] } });
    await page.route(
        (url) => url.pathname === '/api/warnings/shapes/e7',
        (route) => route.fulfill({ json: { type: 'FeatureCollection', features: [] } }),
    );
    await openMap(page);
    await expect(chip(page).locator('.wx-symbol')).toBeVisible();

    const fill = (sign: Locator) =>
        sign.locator('.warning-sign-shape').evaluate((shape) => getComputedStyle(shape).fill);
    // --warning-none, not the orange of a level.
    const NEUTRAL = 'rgb(195, 203, 199)';
    expect(await fill(chip(page).locator('.warning-sign'))).toBe(NEUTRAL);
    await expect(chip(page)).toHaveAccessibleName(/^Skogbrannfare: ukjent nivå/);
    await chip(page).click();
    const row = page.getByTestId('map-weather-warning');
    await expect(row).toContainText('Skogbrannfare: ukjent nivå');
    expect(await fill(row.locator('.warning-sign'))).toBe(NEUTRAL);
    await picture(page, 'met-unknown-level');
});
