// The account's trips on `/kart` in the BUILT app, in a real browser: trips that this browser
// never recorded, put on the server the way the app does it, and what the map makes of them.
//
//   * ghosts: the account's other trips are drawn under the live line. Only the selected walk shows its named footprints.
//     Pressing a personal line or the footprints opens the review (the numbers, the line, the handle, play);
//   * the finder: "Nearby" holds the trips within 10 km of the position, a search filters by name, and Enter opens the first row;
//   * following: a route in its own colour, the distance left, a note when the walk strays and again when it is back, and one when
//     it arrives (R27, the core's rules);
//   * the heatmap: trails drawn from `trips/heat`, the friends switch asks for the friends' too, and a view the server counts too
//     wide draws nothing and says so.
//
// Every test makes its own account (the suite's throwaway database; they skip without one) from an address of its own, because
// registering is limited to 20 an hour for an address (`accounts-support.ts`).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { HERE, outings, ROUND, uuid as outingId, withoutForecast } from './outings-support';
import { emptyCatalogue, jumpTo, liveMapReady, sourceData, stubImagery, watchForProblems } from './support';
import { START, hideStart, projectOnScreen, routeFrom, seedTrip } from './trips-support';

test.setTimeout(120_000);

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
/** A text of the page in Bokmål, so the tests say what a visitor reads. */
const t = (key: string): string => {
    const text = texts[key];
    if (text === undefined) throw new Error(`no text ${key}`);
    return text;
};

test.use({
    permissions: ['geolocation'],
    geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
    reducedMotion: 'reduce',
});
/** An account needs the suite's throwaway database; the tests that make one say so first and skip without it. */
function needDatabase() {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
}

/** Opens `/kart` and waits for the screen and the map behind it. */
async function openMap(page: Page) {
    await page.goto('/kart');
    await expect(page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(page);
}

/** How many lines `source` of the map holds (a `MultiLineString`'s lines), `0` for none. */
const lineCount = async (page: Page, source: string) => {
    const data = await sourceData(page, source);
    return data?.geometry?.coordinates?.length ?? 0;
};

/** Press the middle of a synthetic northbound walk once. */
async function selectWalk(page: Page, touch = false) {
    const middle = { lat: START.lat + 0.0045, lon: START.lon };
    await jumpTo(page, middle, 14);
    await expect.poll(() => lineCount(page, 'my-tracks')).toBeGreaterThan(0);
    const at = await projectOnScreen(page, middle);
    if (touch) await page.touchscreen.tap(at.x, at.y);
    else await page.mouse.click(at.x, at.y);
    await expect(page.getByTestId('map-review')).toBeVisible();
    await expect(page.getByTestId('route-card')).toHaveCount(0);
}

test('My tracks draws the account’s walks with footprints only at a selected start', async ({ page, baseURL }) => {
    needDatabase();
    const problems = watchForProblems(page, baseURL!);
    await withoutForecast(page.context());
    await emptyCatalogue(page);
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Gammel rundtur', routeFrom(START));
    await seedTrip(page, randomUUID(), 'Lengre rundtur', routeFrom(START, 14));
    await openMap(page);

    const marker = page.getByTestId(`map-marker-${uuid}`);
    await expect(marker).toHaveCount(0);
    await selectWalk(page);
    await expect(page.getByTestId('map-review-title')).toHaveText('Gammel rundtur');
    await page.getByTestId('map-review-choices').click();
    await expect(page.getByTestId('route-pick')).toBeVisible();
    await expect(marker).toBeVisible();
    await expect(marker).toHaveAccessibleName('Gammel rundtur');
    await expect.poll(() => lineCount(page, 'my-tracks')).toBeGreaterThan(0);
    // 44 px to press, with a mark of 33 px in it.
    const box = (await marker.boundingBox())!;
    expect([box.width, box.height]).toEqual([44, 44]);
    expect((await marker.locator('.map-marker-mark').boundingBox())!.width).toBe(33);

    await marker.hover();
    await expect(page.locator('.route-label.shown')).toContainText('Gammel rundtur');
    await marker.click();
    await expect(page.getByTestId('map-review-title')).toHaveText('Gammel rundtur');
    await page.keyboard.press('Escape');
    await expect(marker).toHaveCount(0);
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-tracks').click();
    await expect(marker).toHaveCount(0);
    await expect.poll(() => lineCount(page, 'my-tracks')).toBe(0);
    await page.getByTestId('map-tracks').click();
    await expect(marker).toHaveCount(0);
    await expect.poll(() => lineCount(page, 'my-tracks')).toBeGreaterThan(0);
    expect(problems.filter((problem) => !/Failed to load resource/.test(problem))).toEqual([]);
});

test('a selected public route dims heat without clearing the walks or changing either switch', async ({
    page,
    context,
}) => {
    needDatabase();
    await register(page, t);
    await context.setGeolocation(HERE);
    await outings(page);
    // Put the walk on the same stretch so framing the route alone cannot hide it.
    const id = randomUUID();
    const [lon, lat] = ROUND.line[0]!;
    await seedTrip(page, id, 'Skogsturen', routeFrom({ lat, lon }));
    await openMap(page);
    await jumpTo(page, { lat, lon }, 13);
    const layers = page.getByTestId('map-layers');
    const heat = page.getByTestId('map-layer-heatmap');
    const marker = page.getByTestId(`map-marker-${id}`);
    const heatCount = async () => (await sourceData(page, 'heat-cells'))?.features?.length ?? 0;
    const walksLoaded = async () => {
        await expect(marker).toHaveCount(0);
        await expect.poll(() => lineCount(page, 'my-tracks')).toBeGreaterThan(0);
        await expect.poll(heatCount).toBeGreaterThan(0);
    };
    const heatStrength = () =>
        page.getByTestId('map-canvas').evaluate((host) => {
            const { map } = (host as any)[Symbol.for('turlink.live-map')];
            return [
                map.getPaintProperty('heat-cells', 'line-layer-opacity'),
                map.getPaintProperty('heat-visits', 'circle-opacity'),
                map.getPaintProperty('heat-visits', 'circle-stroke-opacity'),
            ];
        });
    await layers.click();
    await heat.click();
    await layers.click();
    await walksLoaded();
    await expect.poll(heatStrength).toEqual([1, 1, 1]);

    await page.getByTestId('map-find').click();
    const row = page.getByTestId(`route-row-${outingId(ROUND.n)}`);
    await row.click();
    await expect(page.getByTestId('route-preview-title')).toHaveText(ROUND.name);
    await expect.poll(() => sourceData(page, 'found-route')).not.toBeNull();
    await walksLoaded();
    await expect.poll(heatStrength).toEqual([0.32, 0.32, 0.32]);
    await layers.click();
    await expect(page.getByTestId('map-tracks')).toHaveAttribute('aria-checked', 'true');
    await expect(heat).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(row).toBeVisible();
    await page.getByTestId('map-finder-close').click();
    await walksLoaded();
    await expect.poll(heatStrength).toEqual([1, 1, 1]);
});

test('opening a walk shows the review with the numbers, the line on the map, a handle that moves the dot and play', async ({
    page,
}) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Kveldstur', routeFrom(START));
    await openMap(page);

    await selectWalk(page);
    await expect(page.getByTestId('map-review')).toBeVisible();
    await expect(page.getByTestId('map-review-title')).toHaveText('Kveldstur');
    await expect(page.getByTestId('map-review-distance')).toHaveText(/^(0,9\d|1,0\d)\s*km$/);
    await expect.poll(() => lineCount(page, 'review-line')).toBeGreaterThan(0);
    // The actions and My position give way; the tools stay.
    for (const gone of ['map-dock', 'map-locate']) await expect(page.getByTestId(gone)).toHaveCount(0);
    await expect(page.getByTestId('map-zoom-in')).toBeVisible();

    // The handle moves the dot and the distance so far.
    await expect(page.getByTestId('map-review-progress')).toHaveText(/^0,00 \/ /);
    await page.getByTestId('map-review-handle').fill('500');
    await expect(page.getByTestId('map-review-progress')).toHaveText(/^0,[45]\d \/ /);
    await expect(page.getByTestId('map-review-dot')).toBeVisible();

    // Play runs the trip on, and a second press stops it where it is.
    await page.getByTestId('map-review-play').click();
    await expect(page.getByTestId('map-review-play')).toHaveAttribute('data-state', 'playing');
    await page.waitForTimeout(1500);
    await page.getByTestId('map-review-play').click();
    await expect(page.getByTestId('map-review-play')).toHaveAttribute('data-state', 'idle');

    // The pencil uses the map's normal leave guard.
    await expect(page.getByTestId('map-review-edit')).toHaveAttribute('href', `/turer/${uuid}#edit`);
    await page.getByTestId('map-review-close').click();
    await expect(page.getByTestId('map-review')).toHaveCount(0);
    await expect(page.getByTestId('map-dock')).toBeVisible();
    await expect.poll(() => lineCount(page, 'review-line')).toBe(0);
});

for (const touch of [false, true]) {
    test.describe(touch ? 'Phone' : 'Desktop', () => {
        test.use({ hasTouch: touch, viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 } });
        test('opens a personal walk in one press and clears it on empty ground', async ({ page }) => {
            needDatabase();
            await withoutForecast(page.context());
            await emptyCatalogue(page);
            await register(page, t);
            await seedTrip(page, randomUUID(), 'Linjetur', routeFrom(START));
            await openMap(page);
            await selectWalk(page, touch);
            const title = page.getByTestId('map-review-title');
            await expect(title).toHaveText('Linjetur');
            await expect(page.getByTestId('map-review-choices')).toHaveCount(0);
            const press = (x: number, y: number) => (touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
            await expect.poll(() => lineCount(page, 'review-line')).toBe(1);
            const at = await projectOnScreen(page, { ...START, lat: START.lat + 0.0045 });
            await press(at.x, at.y);
            await expect(title).toBeVisible();
            await press(at.x + 72, at.y);
            await expect(title).toBeHidden();
            await expect.poll(() => lineCount(page, 'review-line')).toBe(0);
            await expect(page.getByTestId('map-dock')).toBeVisible();
        });
    });
}

test.describe('Overlapping tracks on a phone', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
    test('opens the chosen walk on one tap and keeps the other walks within reach', async ({ page }) => {
        needDatabase();
        await withoutForecast(page.context());
        await emptyCatalogue(page);
        await register(page, t);
        const ids = Array.from({ length: 6 }, () => randomUUID());
        for (const [index, id] of ids.entries())
            await seedTrip(page, id, 'Rundtur ' + index, routeFrom(START, 10 + index));
        await openMap(page);
        const middle = { lat: START.lat + 0.0045, lon: START.lon };
        await jumpTo(page, middle, 14);
        await expect.poll(() => lineCount(page, 'my-tracks')).toBe(6);
        const at = await projectOnScreen(page, middle);
        await page.touchscreen.tap(at.x, at.y);
        const row = page.getByTestId('route-choice-' + ids[2]);
        await row.tap();
        await expect(page.getByTestId('map-review-title')).toHaveText('Rundtur 2');
        const choices = page.getByTestId('map-review-choices');
        await expect(choices).toHaveAccessibleName('6 på samme sted');
        await expect(choices).toHaveText('6');
        await choices.tap();
        await expect(row).toHaveAttribute('aria-current', 'true');
        await page.getByTestId('route-choice-' + ids[0]).tap();
        await expect(page.getByTestId('map-review-title')).toHaveText('Rundtur 0');
        await choices.tap();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('route-pick')).toBeHidden();
        await expect(page.getByTestId('route-card')).toBeHidden();
    });
});

test('the trip’s menu renames and deletes it, and the delete is the account’s too', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Før', routeFrom(START));
    await openMap(page);

    await selectWalk(page);
    await page.getByTestId(`map-trip-menu-${uuid}`).click();
    // A trip this device never recorded downloads from the server.
    await expect(page.getByTestId(`map-trip-gpx-${uuid}`)).toHaveAttribute('href', `/account/trips/${uuid}/gpx`);
    await page.getByTestId(`map-trip-rename-${uuid}`).click();
    await page.getByTestId('map-trip-rename-field').fill('Etter');
    await page.getByTestId('map-trip-rename-save').click();
    await expect(page.getByTestId('map-review-title')).toHaveText('Etter');
    const read = await page.request.get(`/account/trips/${uuid}`);
    expect(((await read.json()) as { trip: { name: string } }).trip.name).toBe('Etter');

    await page.getByTestId(`map-trip-menu-${uuid}`).click();
    await page.getByTestId(`map-trip-delete-${uuid}`).click();
    await expect(page.getByTestId('map-trip-delete-confirm')).toContainText(t('map.trips.delete_confirm'));
    await page.getByTestId('map-trip-delete-yes').click();
    await expect(page.getByTestId('map-review')).toHaveCount(0);
    await expect(page.getByTestId(`map-marker-${uuid}`)).toHaveCount(0);
    await expect.poll(async () => (await page.request.get(`/account/trips/${uuid}`)).status()).toBe(404);
});

test('the finder has Nearby with each trip’s distance, a search that filters by name, and Enter opens the first row', async ({
    page,
}) => {
    needDatabase();
    await register(page, t);
    const [alfa, beta] = [randomUUID(), randomUUID()];
    await seedTrip(page, alfa, 'Alfa-runden', routeFrom(START), Date.now() - 2 * 86_400_000);
    await seedTrip(
        page,
        beta,
        'Beta-runden',
        routeFrom({ lat: START.lat, lon: START.lon + 0.01 }),
        Date.now() - 86_400_000,
    );
    await openMap(page);

    await page.getByTestId('map-find').click();
    await page.getByTestId('route-tab-mine').click();
    const nearby = page.getByTestId('map-finder-nearby');
    await expect(nearby.getByRole('heading')).toHaveText(t('map.finder.nearby'));
    await expect(nearby.locator('button[data-testid^="map-trip-"]')).toHaveCount(2);
    // The one on the position is first, and every row says how far it is.
    await expect(nearby.locator('button[data-testid^="map-trip-"]').first()).toHaveAttribute(
        'data-testid',
        `map-trip-${alfa}`,
    );
    await expect(page.getByTestId(`map-trip-${beta}`)).toContainText(/fra deg/);
    await expect(page.getByTestId(`map-trip-${alfa}`).locator('svg.map-trip-drawing path')).toHaveAttribute('d', /^M/);

    await page.getByTestId('map-finder-search').fill('BETA');
    await expect(page.locator('[data-testid="map-finder"] button[data-testid^="map-trip-"]')).toHaveCount(1);
    await page.getByTestId('map-finder-search').fill('ingenting');
    await expect(page.getByTestId('map-finder-empty')).toBeVisible();
    await page.getByTestId('map-finder-search').fill('beta');
    await page.getByTestId('map-finder-search').press('Enter');
    await expect(page.getByTestId('map-review-title')).toHaveText('Beta-runden');
    await expect(page.getByTestId('map-finder')).toHaveCount(0);
});

test('the heatmap draws trails and single visits, and says so when a view is too wide', async ({ page }) => {
    needDatabase();
    await register(page, t);
    await seedTrip(page, randomUUID(), 'Varm', routeFrom(START));
    await seedTrip(page, randomUUID(), 'Alene', [{ ...START, lon: START.lon + 0.005 }]);
    await openMap(page);
    await jumpTo(page, START, 13);

    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-heatmap').click();
    await expect.poll(async () => (await sourceData(page, 'heat-cells'))?.features?.length ?? 0).toBeGreaterThan(0);
    const style = await page.getByTestId('map-canvas').evaluate((host) => {
        const { map } = (host as any)[Symbol.for('turlink.live-map')];
        return {
            heat: map
                .getLayersOrder()
                // The lines' rim is for Satellite alone.
                .filter((id: string) => id.startsWith('heat-') && map.getLayoutProperty(id, 'visibility') !== 'none')
                .map((id: string) => map.getLayer(id).type),
            scale: map.getPaintProperty('heat-cells', 'line-color'),
            tracks: map.getPaintProperty('my-tracks', 'line-dasharray'),
        };
    });
    expect(style.heat).toEqual(['circle', 'line']);
    const colours = ['#0f2f9c', '#3c37c0', '#7138c4', '#a83ab0', '#d23a80', '#e84850', '#f4552a'];
    expect(style.scale.filter((value: unknown) => typeof value === 'string' && value.startsWith('#'))).toEqual(colours);
    const legend = await page
        .getByTestId('map-heat-legend')
        .evaluate((el) => getComputedStyle(el, '::before').backgroundImage);
    expect(legend.match(/rgb\([^)]+\)/g)).toEqual(
        colours.map((hex) => 'rgb(' + [...Buffer.from(hex.slice(1), 'hex')].join(', ') + ')'),
    );
    expect(style.tracks).toBeUndefined();
    const visits = (await sourceData(page, 'heat-cells'))!.features!;
    expect(visits.map((visit) => visit.geometry.type).sort()).toEqual(['LineString', 'Point']);
    expect(visits.every((visit) => visit.properties.n === 1)).toBe(true);
    // The point has to survive the renderer's simplification at this zoom, too.
    await expect
        .poll(() =>
            page.getByTestId('map-canvas').evaluate((host) => {
                const { map } = (host as any)[Symbol.for('turlink.live-map')];
                return ['heat-cells', 'heat-visits'].every(
                    (id) => map.queryRenderedFeatures({ layers: [id] }).length > 0,
                );
            }),
        )
        .toBe(true);

    // An isolated visit opens the stored walk too, even though the review has no line to draw.
    await page.keyboard.press('Escape');
    const dot = await projectOnScreen(page, { ...START, lon: START.lon + 0.005 });
    await page.mouse.click(dot.x, dot.y);
    await expect(page.getByTestId('map-review-title')).toHaveText('Alene');
    await page.getByTestId('map-review-close').click();
    await expect(page.getByTestId('map-review-title')).toBeHidden();
    await jumpTo(page, START, 13);
    await page.getByTestId('map-layers').click();

    const asked = page.waitForRequest(
        (request) => /\/account\/trips\/heat\?/.test(request.url()) && request.url().includes('friends=1'),
    );
    await page.getByTestId('map-heat-friends').click();
    await asked;

    // A server that counts the view too wide: nothing is drawn, and the layers menu says so.
    await page.route('**/account/trips/heat?**', (route) =>
        route.fulfill({ status: 422, json: { errors: { bbox: ['api.error.out_of_range'] } } }),
    );
    await jumpTo(page, { lat: START.lat + 0.5, lon: START.lon }, 13);
    await expect(page.getByTestId('map-heat-note')).toHaveText(t('map.layers.heat_too_wide'));
    await expect.poll(async () => (await sourceData(page, 'heat-cells'))?.features?.length ?? 0).toBe(0);

    // Off: no more questions.
    await page.getByTestId('map-layer-heatmap').click();
    await expect(page.getByTestId('map-heat-note')).toHaveCount(0);
});

test('the heat card and the list distinguish a friend’s walk on the same trail from mine', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const mine = { uuid: randomUUID(), name: 'Gran', started_at_ms: 1_700_000_000_000, distance_m: 200 };
    const shared = {
        ...mine,
        uuid: randomUUID(),
        name: 'Bjørk',
        distance_m: 100,
        owner_name: 'Furu',
        owner_username: 'furu',
    };
    const line = [START.lon - 0.003, START.lon + 0.003].map((lon) => [lon, START.lat]);
    await page.route('**/account/trips/heat?**', (route) => {
        const walks = route.request().url().includes('friends=1') ? [mine, shared] : [mine];
        return route.fulfill({ json: { trails: [{ walks, parts: [{ n: walks.length, line }] }] } });
    });
    await openMap(page);
    await jumpTo(page, START, 14);
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-heatmap').click();
    await page.getByTestId('map-heat-friends').click();
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await sourceData(page, 'heat-cells'))?.features?.[0]?.properties.n).toBe(2);
    const at = await projectOnScreen(page, { ...START, lon: START.lon + 0.001 });
    await page.mouse.click(at.x, at.y);
    const card = page.getByTestId('route-card');
    await expect(card).toContainText(mine.name);
    await expect(card).toContainText(t('routes.yours'));
    await expect(card).not.toContainText(t('map.finder.shared'));
    await page.getByTestId('route-next').click();
    await expect(card).toContainText(shared.name);
    await expect(card).toContainText(t('map.finder.shared'));
    await expect(card).not.toContainText(t('routes.yours'));
    await page.getByTestId('route-pages').click();
    await expect(page.getByTestId(`route-choice-${shared.uuid}`)).toContainText(t('map.finder.shared'));
    await expect(page.getByTestId(`route-choice-${mine.uuid}`)).toContainText(t('routes.yours'));
});

test('a busy heat trail keeps the map controls clear and the selected walk marked as the list scrolls', async ({
    page,
}) => {
    needDatabase();
    await register(page, t);
    const walks = Array.from({ length: 12 }, (_, i) => ({
        uuid: randomUUID(),
        name: `Granstien ${i + 1}`,
        started_at_ms: 1_700_000_000_000,
        distance_m: 1000 + 50 * i,
    }));
    const line = [START.lon - 0.003, START.lon + 0.003].map((lon) => [lon, START.lat]);
    const last = walks[11]!;
    await seedTrip(page, last.uuid, last.name, routeFrom(START));
    await page.route('**/account/trips/heat?**', (route) =>
        route.fulfill({ json: { trails: [{ walks, parts: [{ n: walks.length, line }] }] } }),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await openMap(page);
    await jumpTo(page, START, 14);
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-heatmap').click();
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await sourceData(page, 'heat-cells'))?.features?.[0]?.properties.n).toBe(12);
    const at = await projectOnScreen(page, { ...START, lon: START.lon + 0.001 });
    await page.mouse.click(at.x, at.y);
    const list = page.getByTestId('route-pick');
    await expect(list.getByRole('listitem')).toHaveCount(walks.length);
    const row = (i: number) => page.getByTestId(`route-choice-${walks[i]!.uuid}`);
    for (const [width, height] of [
        [390, 844],
        [320, 568],
    ] as const) {
        await page.setViewportSize({ width, height });
        await expect
            .poll(async () => {
                const tools = (await page.getByTestId('map-tools').boundingBox())!;
                const credits = (await page.getByTestId('map-credits-button').boundingBox())!;
                return credits.y - tools.y - tools.height;
            })
            .toBeGreaterThanOrEqual(0);
        expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    }
    const picture = row(0).locator('svg.map-trip-drawing');
    await expect(picture).toHaveCSS('stroke-dasharray', 'none');
    for (const [colorScheme, green] of [
        ['light', 'rgb(35, 102, 68)'],
        ['dark', 'rgb(140, 219, 179)'],
    ] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(picture).toHaveCSS('stroke', green);
    }
    await row(11).click();
    await expect(page.getByTestId('map-review-title')).toHaveText(last.name);
    await expect(page.getByTestId('route-card')).toHaveCount(0);
    const count = page.getByTestId('map-review-choices');
    await expect(count).toHaveText('12');
    await count.click();
    await expect(row(11)).toBeInViewport();
    await row(10).hover();
    await expect(row(11)).toHaveClass(/trip-lifted/);
    await expect(row(11)).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(row(10)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('heat includes old and new walks over a saved zone with My tracks off', async ({ page }) => {
    needDatabase();
    await register(page, t);
    // Three different ages, two of them on the same trail. Use a curve so a staircase of cells is easy to spot.
    const route = (side: number) =>
        Array.from({ length: 101 }, (_, i) => ({
            lat: START.lat + 0.008 * Math.sin(i / 21) * side,
            lon: START.lon + (i - 50) * 0.00035,
        }));
    for (const days of [900, 30, 1]) {
        await seedTrip(
            page,
            randomUUID(),
            `Trail ${days}`,
            route(days === 900 ? -1 : 1),
            Date.now() - days * 86_400_000,
        );
    }
    await openMap(page);
    await hideStart(page);
    await page.reload();
    await liveMapReady(page);
    await jumpTo(page, START, 14);
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-tracks').click();
    const asked = page.waitForRequest('**/account/trips/heat?**');
    await page.getByTestId('map-layer-heatmap').click();
    const box = new URL((await asked).url()).searchParams.get('bbox')!.split(',').map(Number);
    expect(box).toHaveLength(4);
    // One quarter-degree square around the centre, with half a square on each side for the viewport.
    for (const [i, centre] of [START.lon, START.lat].entries()) {
        const origin = Math.floor(centre * 4) / 4;
        expect([box[i], box[i + 2]]).toEqual([origin - 0.125, origin + 0.375]);
    }
    await expect
        .poll(async () => {
            const features = (await sourceData(page, 'heat-cells'))?.features ?? [];
            return features.map((f) => f.properties.n);
        })
        .toEqual(expect.arrayContaining([1, 2]));
    await page.getByTestId('map-layers').click();
    for (const zoom of [13, 15]) {
        await jumpTo(page, START, zoom);
        await expect
            .poll(() =>
                page.getByTestId('map-canvas').evaluate((host) => {
                    const { map } = (host as any)[Symbol.for('turlink.live-map')];
                    return map.queryRenderedFeatures({ layers: ['heat-cells'] }).length;
                }),
            )
            .toBeGreaterThan(0);
        if (process.env.TURLINK_SHOTS) {
            await page.screenshot({ path: `${process.env.TURLINK_SHOTS}/heat-${zoom}.png` });
        }
    }
});

for (const phone of [false, true]) {
    test.describe(phone ? 'Heat on a phone' : 'Heat on a computer', () => {
        test.use({ hasTouch: phone, viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 } });
        test('a line opens one walk or offers a keyboard-accessible choice', async ({ page, baseURL }) => {
            needDatabase();
            const { foreign, imagery } = await stubImagery(page, baseURL!);
            await register(page, t);
            const pine = randomUUID();
            const birch = randomUUID();
            const place = (x: number, y: number) => ({ lon: START.lon + x * 0.001, lat: START.lat + y * 0.001 });
            const fork = (side: number) => [place(0, -3), place(0, 0), place(4 * side, 1), place(5 * side, 3)];
            await seedTrip(page, pine, 'Furustien', fork(1));
            await seedTrip(page, birch, 'Bjørkestien', fork(-1), Date.now() - 2 * 86_400_000);
            await openMap(page);
            await jumpTo(page, START, 14);
            const layers = page.getByTestId('map-layers');
            await layers.click();
            await page.getByTestId('map-layer-heatmap').click();
            await page.keyboard.press('Escape');
            const strokes = async () => (await sourceData(page, 'heat-cells'))?.features ?? [];
            await expect
                .poll(async () => (await strokes()).map((f) => f.properties.n))
                .toEqual(expect.arrayContaining([1, 2]));
            const initial = await strokes();
            for (const zoom of [9, 11, 13, 14]) {
                await jumpTo(page, START, zoom);
                expect(await strokes()).toEqual(initial);
            }
            const choose = page.getByTestId('route-pick');
            const card = page.getByTestId('route-card');
            const name = page.getByTestId('route-preview-title');
            const pages = page.getByTestId('route-pages');
            const row = page.getByTestId(`route-choice-${pine}`);
            const shared = await projectOnScreen(page, place(0, -1));
            const press = ({ x, y }: { x: number; y: number }) =>
                phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
            await press(shared);
            await expect(card).toBeVisible();
            await expect(pages).toContainText(/1.*2/);
            await pages.click();
            await expect(choose).toBeVisible();
            await expect(choose.locator('[data-testid^="route-choice-"]')).toHaveCount(2);
            await expect(row).toContainText('Furustien');
            await expect(row).toContainText(/\b800\u00a0m\b/);
            await page.keyboard.press('Escape');
            await expect(choose).toBeHidden();
            await expect(card).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(card).toBeHidden();
            await layers.click();
            await page.getByTestId('map-tracks').click();
            await page.keyboard.press('Escape');
            const single = await projectOnScreen(page, place(3, 0.75));
            if (!phone) {
                await page.mouse.move(single.x, single.y);
                await expect(page.locator('.route-label.shown')).toContainText('Furustien');
                await page.mouse.move(5, 5);
            }
            const shots = process.env.TURLINK_SHOTS;
            if (shots) {
                for (const theme of ['light', 'dark'] as const) {
                    await page.emulateMedia({ colorScheme: theme });
                    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                    await page.screenshot({ path: `${shots}/heat-${phone ? 'phone' : 'desktop'}-${theme}.png` });
                }
                await layers.click();
                await page.getByTestId('map-layer-satellite').click();
                await page.keyboard.press('Escape');
                await expect.poll(() => imagery.length).toBeGreaterThan(0);
                await page.screenshot({ path: `${shots}/heat-${phone ? 'phone' : 'desktop'}-satellite.png` });
            }
            // A second tap at the exact same pixel in quick succession is a double-tap zoom.
            // Use a different point farther along the same shared stretch.
            await press(await projectOnScreen(page, place(0, -2.2)));
            await expect(card).toBeVisible();
            await expect(name).toHaveText('Furustien');
            await page.getByTestId('route-next').click();
            await expect(name).toHaveText('Bjørkestien');
            await page.getByTestId('route-previous').click();
            await expect(name).toHaveText('Furustien');
            await page.mouse.move(5, 5);
            await pages.focus();
            await page.keyboard.press('Enter');
            await expect(choose).toBeVisible();
            if (shots) await page.screenshot({ path: `${shots}/heat-${phone ? 'phone' : 'desktop'}-choice.png` });
            const highlighted = async () => {
                for (const id of ['my-tracks-front-0', 'my-tracks-front-1']) {
                    const lines = (await sourceData(page, id))?.geometry?.coordinates ?? [];
                    if (lines.length) return lines.at(-1).at(-1)[0] > START.lon ? pine : birch;
                }
                return null;
            };
            await expect.poll(highlighted).toBe(pine);
            const next = page.getByTestId(`route-choice-${birch}`);
            const before = page.url();
            if (!phone) {
                await next.hover();
                await expect.poll(highlighted).toBe(birch);
                await page.mouse.move(5, 5);
                await expect.poll(highlighted).toBe(pine);
            }
            await row.focus();
            await page.keyboard.press('Tab');
            await expect(next).toBeFocused();
            await expect.poll(highlighted).toBe(birch);
            await expect(row).toHaveAttribute('aria-current', 'true');
            expect(page.url()).toBe(before);
            if (phone) await next.tap();
            else await page.keyboard.press('Enter');
            await expect(page.getByTestId('map-review-title')).toHaveText('Bjørkestien');
            await expect(card).toHaveCount(0);
            await expect(page.getByTestId('map-review-date')).toBeVisible();
            if (phone) {
                // The owner's publish action needs room above playback even on a small phone turned sideways.
                const portrait = page.viewportSize()!;
                await page.setViewportSize({ width: 600, height: 360 });
                await expect(page.getByTestId('map-review-publish')).toBeVisible();
                await expect
                    .poll(async () => {
                        const review = (await page.getByTestId('map-review').boundingBox())!;
                        const controls = (await page.getByTestId('map-review-controller').boundingBox())!;
                        return controls.y - (review.y + review.height);
                    })
                    .toBeGreaterThan(0);
                await page.setViewportSize(portrait);
            }
            await page.getByTestId('map-review-choices').click();
            await expect(next).toHaveAttribute('aria-current', 'true');
            await expect.poll(highlighted).toBe(birch);
            await page.keyboard.press('Escape');
            await expect(choose).toBeHidden();
            await jumpTo(page, START, 14);
            await press(await projectOnScreen(page, place(0, -1.7)));
            await page.getByTestId('route-next').click();
            await expect(name).toHaveText('Bjørkestien');
            await expect(name).toHaveAttribute('title', t('map.follow.about'));
            const info = name.locator('svg');
            await expect(info).toBeVisible();
            if (phone) await info.tap();
            else await info.click();
            await expect(page.getByTestId('map-review-title')).toHaveText('Bjørkestien');
            await expect(page.getByTestId('map-review-date')).toContainText(/\d{4} (?:· )?\d{2}:\d{2}/);
            await page.getByTestId('map-review-close').click();
            await expect(page.getByTestId('map-review-title')).toBeHidden();
            await jumpTo(page, START, 14);
            await press(await projectOnScreen(page, place(3, 0.75)));
            await expect(card).toHaveCount(0);
            await expect(pages).toHaveCount(0);
            await expect(page.getByTestId('map-review-title')).toHaveText('Furustien');
            expect(foreign).toEqual([]);
        });
    });
}

// What turning the heatmap on brings (the friends' switch, "zoom in", the guest's prompt) must not take the place under
// the pointer: the second press of somebody who changed their mind would hit that instead. The panel hangs from the
// top, and fills the height of a phone on its side.
for (const [screen, size, pane] of [
    ['a desktop', { width: 1280, height: 720 }, false],
    ['a phone', { width: 390, height: 844 }, false],
    ['a phone on its side', { width: 740, height: 360 }, false],
    ['a phone with a trip open', { width: 390, height: 844 }, true],
    ['a phone on its side with a trip open', { width: 740, height: 360 }, true],
] as const)
    test(`the heatmap’s switch stays under the pointer when it is pressed, on ${screen}`, async ({ page }) => {
        needDatabase();
        await page.setViewportSize(size);
        const heatmap = page.getByTestId('map-layer-heatmap');
        /** Presses the switch, waits for `after`, and presses the same point of the screen again. */
        const pressTwice = async (after: () => Promise<void>) => {
            await heatmap.scrollIntoViewIfNeeded();
            const box = (await heatmap.boundingBox())!;
            const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
            await page.mouse.click(x, y);
            await after();
            const hit = await page.evaluate(
                ([x, y]) => document.elementFromPoint(x!, y!)?.closest('[data-testid]')?.getAttribute('data-testid'),
                [x, y],
            );
            expect(hit).toBe('map-layer-heatmap');
            expect((await heatmap.boundingBox())!.y).toBeCloseTo(box.y, 0);
            await page.mouse.click(x, y);
        };

        // A guest is asked to sign in, and is still asked after the second press.
        await openMap(page);
        await page.getByTestId('map-layers').click();
        if (!pane) {
            await pressTwice(() => expect(page.getByTestId('map-heat-signin')).toBeVisible());
            await expect(page).toHaveURL(/\/kart$/);
        }

        await register(page, t);
        await seedTrip(page, randomUUID(), 'Varm', routeFrom(START));
        await openMap(page);
        await jumpTo(page, START, 13);
        if (pane) {
            await page.getByTestId('map-find').click();
            await page.getByTestId('route-tab-mine').click();
            // The finder's row: the map has a marker of the same name, which the panel may cover.
            await page.getByTestId('map-finder').getByRole('button', { name: 'Varm' }).click();
            await expect(page.getByTestId('map-review-title')).toHaveText('Varm');
        }
        await page.getByTestId('map-layers').click();
        await pressTwice(() => expect(heatmap).toHaveAttribute('aria-checked', 'true'));
        await expect(heatmap).toHaveAttribute('aria-checked', 'false');
        await expect(page.getByTestId('map-heat-friends')).toBeDisabled();
        await expect(page.getByTestId('map-heat-friends')).toHaveAttribute('aria-checked', 'false');

        // And with the line that says why nothing is drawn.
        await page.route('**/account/trips/heat?**', (route) =>
            route.fulfill({ status: 422, json: { errors: { bbox: ['api.error.out_of_range'] } } }),
        );
        await jumpTo(page, { lat: START.lat + 0.02, lon: START.lon }, 13);
        await pressTwice(() => expect(page.getByTestId('map-heat-note')).toBeVisible());
        await expect(heatmap).toHaveAttribute('aria-checked', 'false');
        await expect(page.getByTestId('map-heat-note')).toHaveCount(0);
    });

test('the heatmap is for an account: a guest’s press asks to sign in and draws nothing', async ({ page }) => {
    await openMap(page);
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-heatmap').click();
    await expect(page.getByTestId('map-heat-signin')).toBeVisible();
    expect(await sourceData(page, 'heat-cells').then((data) => data?.features?.length ?? 0)).toBe(0);
});
