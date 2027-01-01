// Pointing at one of one's own trips on `/kart`, in the BUILT app in a real browser (`map/track-pointing.ts`): a row of
// "Mine og delte", a line or its footprints brings that trip forward, and the other lines and footprints step back. The
// trips are made up, put on the server as the app puts them (`trips-support.ts`), so the specs skip without the
// throwaway database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { withoutForecast } from './outings-support';
import { emptyCatalogue, jumpTo, liveMapReady, showOwnWalks, sourceData, watchForProblems } from './support';
import { START, projectOnScreen, routeFrom, seedTrip } from './trips-support';

test.setTimeout(120_000);

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));

/** Two walks of about 1 km going north, some 300 m apart, so that the pointer on one is clear of the other. */
const WEST = START;
const EAST = { lat: START.lat, lon: START.lon + 0.006 };
/** Halfway up each. */
const ON_WEST = { lat: WEST.lat + 0.0045, lon: WEST.lon };
const ON_EAST = { lat: EAST.lat + 0.0045, lon: EAST.lon };
const BETWEEN = { lat: ON_WEST.lat, lon: (WEST.lon + EAST.lon) / 2 };

// No position is given: one would move the walks to "Nearby", in another order, under a pointer that rests on a row.

/** What the map shows of the pointing: the strength of the tracks, and the lines drawn in front. */
const look = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Element & Record<symbol, any>;
        const map = host[Symbol.for('turlink.live-map')].map;
        const front = [0, 1].flatMap((set) => {
            const id = `my-tracks-front-${set}`;
            if (map.getPaintProperty(id, 'line-layer-opacity') !== 1) return [];
            return map.getSource(id).serialize().data.geometry.coordinates as Array<Array<[number, number]>>;
        });
        return {
            others: (map.getPaintProperty('my-tracks', 'line-layer-opacity') ?? 1) as number,
            // The first place of each line in front, which tells the two walks apart.
            front: front.map((line) => Number(line[0]![0].toFixed(3))),
        };
    });
const AT_REST = { others: 1, front: [] as number[] };
const IN_REVIEW = { others: 0.32, front: [] as number[] };
const inFront = (trip: { lon: number }) => ({ others: 0.75, front: [Number(trip.lon.toFixed(3))] });

/** Signs in, puts the two walks on the account, opens the map with both of them in the middle of it. */
async function open(page: Page) {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await withoutForecast(page.context());
    await emptyCatalogue(page);
    await register(page, (key) => texts[key]!);
    const west = randomUUID();
    const east = randomUUID();
    await seedTrip(page, west, 'Vestrunden', routeFrom(WEST), Date.now() - 2 * 86_400_000);
    await seedTrip(page, east, 'Østrunden', routeFrom(EAST));
    await page.goto('/kart');
    await liveMapReady(page);
    await expect(page.locator('.map-marker')).toHaveCount(0);
    await jumpTo(page, BETWEEN, 14);
    await expect
        .poll(async () => ((await sourceData(page, 'my-tracks'))?.geometry?.coordinates?.length ?? 0) as number)
        .toBe(2);
    return { west, east };
}

async function openOwn(page: Page) {
    await page.getByTestId('map-find').click();
    await showOwnWalks(page);
}

/** The pointer on a place of the map. */
async function pointAt(page: Page, place: { lat: number; lon: number }) {
    const { x, y } = await projectOnScreen(page, place);
    await page.mouse.move(x - 2, y);
    await page.mouse.move(x, y);
}

const row = (page: Page, uuid: string) => page.getByTestId(`map-trip-${uuid}`);
const label = (page: Page) => page.locator('.route-label.shown');

test('a row brings its walk forward and the other steps back, with the pointer and with the keyboard', async ({
    page,
    baseURL,
}) => {
    const problems = watchForProblems(page, baseURL!);
    const { west, east } = await open(page);
    await openOwn(page);
    await expect(row(page, west).locator('.map-trip-drawing path')).toHaveCount(1);
    await expect.poll(() => look(page)).toEqual(AT_REST);
    const camera = () => projectOnScreen(page, BETWEEN);
    const before = await camera();

    await row(page, west).hover();
    await expect.poll(() => look(page)).toEqual(inFront(WEST));
    await expect(page.locator('.map-marker')).toHaveCount(0);
    await row(page, east).hover();
    await expect.poll(() => look(page)).toEqual(inFront(EAST));
    await page.getByTestId('map-finder-search').hover();
    await expect.poll(() => look(page)).toEqual(AT_REST);
    await expect(page.locator('.map-marker')).toHaveCount(0);
    // The map did not move for it.
    expect(await camera()).toEqual(before);

    // The keyboard: from the newest row to the older one.
    await page.getByTestId('map-finder-search').focus();
    await page.keyboard.press('Tab');
    await expect(row(page, east)).toBeFocused();
    await expect.poll(() => look(page)).toEqual(inFront(EAST));
    await page.keyboard.press('Tab');
    await expect.poll(() => look(page)).toEqual(inFront(WEST));
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('map-review')).toBeVisible();
    await expect.poll(() => look(page)).toEqual(IN_REVIEW);
    expect(problems.filter((problem) => !/Failed to load resource/.test(problem))).toEqual([]);
});

test('a row draws a walk that is not on the map, and takes it away again', async ({ page }) => {
    const { west } = await open(page);
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-tracks').click();
    await expect.poll(async () => (await sourceData(page, 'my-tracks'))?.geometry?.coordinates?.length).toBe(0);
    await page.keyboard.press('Escape');
    await openOwn(page);
    await expect(row(page, west).locator('.map-trip-drawing path')).toHaveCount(1);

    await row(page, west).hover();
    await expect.poll(async () => (await look(page)).front).toEqual([Number(WEST.lon.toFixed(3))]);
    await page.getByTestId('map-finder-search').hover();
    await expect.poll(async () => (await look(page)).front).toEqual([]);
});

test('a map brought back after a lost graphics context shows what is pointed at then', async ({ page }) => {
    const { west } = await open(page);
    await openOwn(page);
    await expect(row(page, west).locator('.map-trip-drawing path')).toHaveCount(1);
    await row(page, west).hover();
    await expect.poll(() => look(page)).toEqual(inFront(WEST));
    const canvas = page.getByTestId('map-canvas');
    await canvas.evaluate((element) => {
        const { map } = (element as any)[Symbol.for('turlink.live-map')];
        const lost = map.getCanvas().getContext('webgl2').getExtension('WEBGL_lose_context');
        (globalThis as any).lost = lost;
        return new Promise<void>((done) => {
            map.once('webglcontextlost', () => done());
            lost.loseContext();
        });
    });
    // Left while there is no style to say it to.
    await page.getByTestId('map-finder-search').hover();
    await page.waitForTimeout(500);
    await canvas.evaluate((element) => {
        const { map } = (element as any)[Symbol.for('turlink.live-map')];
        return new Promise<void>((done) => {
            map.once('style.load', () => done());
            (globalThis as any).lost.restoreContext();
        });
    });
    await expect.poll(() => look(page).catch(() => null)).toEqual(AT_REST);
});

test('a line and its footprints under the pointer come forward, name the walk and lift its row', async ({ page }) => {
    const { west, east } = await open(page);
    await openOwn(page);

    await pointAt(page, ON_EAST);
    await expect.poll(() => look(page)).toEqual(inFront(EAST));
    await expect(label(page).locator('strong')).toHaveText('Østrunden');
    await expect(label(page).locator('span')).toContainText('km');
    await expect(row(page, east)).toHaveClass(/trip-lifted/);
    await expect(row(page, west)).not.toHaveClass(/trip-lifted/);
    const field = (uuid: string) => row(page, uuid).evaluate((button) => getComputedStyle(button).backgroundColor);
    await expect.poll(async () => (await field(east)) !== (await field(west))).toBe(true);
    await expect(page.locator('[data-map="host"] canvas')).toHaveCSS('cursor', 'pointer');

    await pointAt(page, BETWEEN);
    await expect.poll(() => look(page)).toEqual(AT_REST);
    await expect(label(page)).toHaveCount(0);
    await expect(row(page, east)).not.toHaveClass(/trip-lifted/);

    await pointAt(page, ON_WEST);
    await expect.poll(() => look(page)).toEqual(inFront(WEST));
    await expect(label(page).locator('strong')).toHaveText('Vestrunden');
    await expect(row(page, west)).toHaveClass(/trip-lifted/);

    // A press opens the review and leaves the underlying tracks quiet.
    await pointAt(page, BETWEEN);
    await page.getByTestId('map-finder-close').click();
    await pointAt(page, ON_EAST);
    await expect(label(page).locator('strong')).toHaveText('Østrunden');
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.getByTestId('map-review-title')).toHaveText('Østrunden');
    await expect(page.getByTestId('route-card')).toHaveCount(0);
    await expect(page.getByTestId(`map-marker-${west}`)).toHaveCount(0);
    await expect(page.getByTestId('map-review')).toBeVisible();
    await expect.poll(() => look(page)).toEqual(IN_REVIEW);
    await expect(label(page)).toHaveCount(0);
    // And nothing comes forward while the walk is reviewed.
    await pointAt(page, BETWEEN);
    await pointAt(page, ON_WEST);
    await expect.poll(() => look(page)).toEqual(IN_REVIEW);
    const empty = await projectOnScreen(page, BETWEEN);
    await page.mouse.click(empty.x, empty.y);
    await expect(page.getByTestId('map-review')).toBeHidden();
    await expect.poll(() => look(page)).toEqual(AT_REST);
});
