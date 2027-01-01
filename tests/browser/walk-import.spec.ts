// Import is a local GPX session. Even a signed-in editor must leave the owner's recording untouched.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { judge } from './accessibility';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { nextFix, steadyGeolocation, walkingClock } from './geolocation';
import {
    fixture,
    lineLength,
    liveMapReady,
    logRequests,
    mapReady,
    openPage,
    pressDownload,
    showOverview,
    status,
} from './support';
import { START, routeFrom, seedTrip, xsrf } from './trips-support';

const nb: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const walk = (page: Page, item: string) => page.locator(`[data-walk="${item}"]`);
const welcome = (page: Page) => page.locator('[data-open="walks"]');

/** Give a live recording enough points for a preview. It still must not be offered until it ends. */
async function startWalk(page: Page) {
    const path = `/account/trips/${randomUUID()}`;
    const headers = { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' };
    const start = Date.now() - 60_000;
    const made = await page.request.put(path, { headers, data: { started_at_ms: start, activity: 'walking' } });
    expect(made.status()).toBe(201);
    const points = routeFrom(START, 3).map((place, seq) => ({ ...place, seq, t: start + seq * 10_000 }));
    const sent = await page.request.post(`${path}/points`, { headers, data: { points } });
    expect(sent.status()).toBe(200);
}

/** Use the local file editor, including its name field and read-only overview, for either source. */
async function importAndRename(page: Page, name: string, changed: string) {
    await expect(walk(page, 'preview').locator('svg[role="img"] path')).toHaveAttribute('d', /\d/);
    await walk(page, 'import').click();
    await mapReady(page);
    await expect(page.locator('[data-edit="toggle"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-edit="dock"]')).toBeVisible();
    await page.getByTestId('write-walk').click();
    await expect(page.getByTestId('walk-name')).toHaveValue(name);
    await page.getByTestId('walk-name').fill(changed);
    await page.getByTestId('apply-text').click();
    await showOverview(page);
    await expect(page.locator('#gpx-trip-title')).toHaveText(changed);
}

test('a guest can reach sign-in for account walks without fetching private trips', async ({ page }) => {
    const { entries } = logRequests(page);
    await openPage(page);
    await welcome(page).click();
    await expect(walk(page, 'login')).toBeVisible();
    await expect(walk(page, 'login')).toHaveAttribute('href', /\/logg-inn(?:\?|$)/);
    await expect(walk(page, 'row')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(walk(page, 'login')).toBeHidden();
    expect(entries.filter(({ path }) => path.startsWith('/account/trips'))).toEqual([]);
});

test('a guest records on the map and opens the finished walk from this device in the editor', async ({
    page,
    context,
}) => {
    test.setTimeout(90_000);
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: START.lat, longitude: START.lon, accuracy: 8 });
    await steadyGeolocation(context);
    await walkingClock(context);
    await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
    const { entries } = logRequests(page);
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    await expect(page.getByTestId('map-numbers')).toBeVisible();
    for (let i = 0; i < 4; i++)
        await nextFix(page, { latitude: START.lat + i * 0.0002, longitude: START.lon, accuracy: 8 });
    await expect.poll(() => lineLength(page)).toBe(4);
    await page.getByTestId('map-finish').click();
    await page.getByTestId('map-finish-name').fill('Lokal kveldstur');
    await page.getByTestId('map-finish-save').click();
    await expect(page.getByTestId('map-numbers')).toHaveCount(0);

    await openPage(page);
    await welcome(page).click();
    const row = walk(page, 'row').filter({ hasText: 'Lokal kveldstur' });
    await expect(row).toContainText(nb['gpx.walk.local']!);
    await row.click();
    await importAndRename(page, 'Lokal kveldstur', 'Kveldstur i skogen');
    await expect(status(page)).toContainText('4 punkter');
    expect(entries.filter(({ path }) => path.startsWith('/account/trips'))).toEqual([]);
});

for (const width of [1280, 390]) {
    test.describe(`import a recorded walk at ${width}px`, () => {
        test.use({ viewport: { width, height: 844 }, hasTouch: width === 390 });
        test('choose a finished walk, edit a local copy and cancel another import', async ({ page }) => {
            test.setTimeout(90_000);
            const missing = databaseMissing();
            test.skip(missing !== null, missing ?? '');
            await register(page, (key) => nb[key]!);
            const id = randomUUID();
            // The walk began on New Year's Day at its recorded UTC+1 offset, still December in UTC.
            const points = routeFrom(START, 19);
            await seedTrip(page, id, 'Myrstien', points, Date.UTC(2024, 11, 31, 23, 30), { breakAt: 8 });
            await seedTrip(page, randomUUID(), 'Bekkefaret', routeFrom(START), Date.UTC(2025, 1, 2, 10));
            await startWalk(page);
            const original = await page.request.get(`/account/trips/${id}/gpx`);
            expect(original.status()).toBe(200);

            const { entries } = logRequests(page);
            await openPage(page);
            await expect(welcome(page)).toBeEnabled();
            expect(entries.filter(({ path }) => path.startsWith('/account/'))).toEqual([]);
            await welcome(page).click();
            const rows = walk(page, 'row');
            await expect(rows).toHaveCount(2);
            await expect(rows.first()).toContainText('Bekkefaret');
            await expect(rows.last()).toContainText('Myrstien');
            await expect(rows.last()).toContainText('2025');
            // The walk that is shown is said by its name and length alone, and so is a search that finds nothing.
            const said = walk(page, 'said');
            await expect(said).toHaveAttribute('role', 'status');
            await expect(said).toHaveText(/^Bekkefaret, [\d,]+\s(km|m)$/);
            await expect(walk(page, 'preview').locator('svg[role="img"] path')).toHaveAttribute('d', /\d/);
            if (width === 390) await judge(page, 'importing a walk', { dialog: true });
            const search = walk(page, 'search');
            await search.fill('zzzzzz');
            await expect(rows).toHaveCount(0);
            await expect(said).toHaveText(nb['gpx.walk.none']!);
            await expect(page.locator('[data-walk="import"]:enabled')).toHaveCount(0);
            await search.fill('MYR');
            await expect(rows).toHaveCount(1);
            await rows.filter({ hasText: 'Myrstien' }).click();
            await importAndRename(page, 'Myrstien', 'Min myrsti');

            await page.locator('[data-tool="files"]:visible, [data-tool="files-more"]:visible').click();
            await page.locator('dialog[open] [data-menu="walks"]').click();
            await rows.filter({ hasText: 'Bekkefaret' }).click();
            await page.keyboard.press('Escape');
            await expect(search).toBeHidden();
            await expect(page.locator('#gpx-trip-title')).toHaveText('Min myrsti');
            const [download] = await Promise.all([page.waitForEvent('download'), pressDownload(page)]);
            const gpx = readFileSync((await download.path())!, 'utf8');
            expect(gpx).toContain('Min myrsti');
            expect(gpx.match(/<trkpt\b/g)).toHaveLength(points.length);
            expect(gpx.match(/<trkseg>/g)).toHaveLength(2);
            expect(entries.filter(({ method, path }) => method !== 'GET' && path.startsWith('/account/'))).toEqual([]);
            const saved = await page.request.get(`/account/trips/${id}/gpx`);
            expect(await saved.text()).toBe(await original.text());
        });
    });
}

test('search reaches older pages and keeps the preview and import action in view on a small phone', async ({
    page,
}) => {
    const trips = ['Granåsen', 'Fjellstien'].map((name, index) => ({
        uuid: randomUUID(),
        name,
        access: 'owner',
        started_at_ms: Date.UTC(2025, 2, 10 - index, 10),
        ended_at_ms: Date.UTC(2025, 2, 10 - index, 11),
        utc_offset_s: 3600,
        totals: { point_count: 3, distance_m: 2200 },
    }));
    const track = { lon: [10, 10.01, 10.02], lat: [59, 59.01, 59], starts: [] };
    const pages: (string | null)[] = [];
    await page.route('**/account/**', (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/account/me') return route.fulfill({ json: { user: { id: 9 } } });
        if (url.pathname === '/account/trips') {
            const cursor = url.searchParams.get('cursor');
            pages.push(cursor);
            const json = cursor ? { trips: trips.slice(1) } : { trips: trips.slice(0, 1), next_cursor: 'older' };
            return route.fulfill({ json });
        }
        const trip = trips.find((row) => url.pathname.endsWith(row.uuid));
        return route.fulfill({ json: { trip, track } });
    });
    await page.setViewportSize({ width: 320, height: 568 });
    await openPage(page);
    await welcome(page).click();
    await expect(walk(page, 'row')).toHaveText(/Granåsen/);
    expect(pages).toEqual([null]);
    await walk(page, 'search').fill('2025-03-09');
    await expect(walk(page, 'row')).toHaveText(/Fjellstien/);
    await expect(walk(page, 'preview')).toContainText('Fjellstien');
    await expect(walk(page, 'import')).toBeEnabled();
    await expect(walk(page, 'import')).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 667, height: 375 });
    await expect(walk(page, 'import')).toBeInViewport({ ratio: 1 });
    await walk(page, 'search').fill('granasen');
    await expect(walk(page, 'row')).toHaveText(/Granåsen/);
    expect(pages).toEqual([null, 'older']);
});

test('a file drop closes the walk dialog before opening the dropped file', async ({ page }) => {
    await openPage(page);
    await welcome(page).click();
    await expect(walk(page, 'login')).toBeVisible();
    const transfer = await page.evaluateHandle(
        (text) => {
            const data = new DataTransfer();
            data.items.add(new File([text], 'dropped.gpx'));
            return data;
        },
        readFileSync(fixture('loop'), 'utf8'),
    );
    await page.dispatchEvent('main', 'drop', { dataTransfer: transfer });
    await expect(walk(page, 'login')).toBeHidden();
    await expect(status(page)).toContainText('dropped.gpx');
});

test('a failed device read is visible and can be retried', async ({ page }) => {
    await openPage(page);
    await page.evaluate(() => {
        const open = indexedDB.open.bind(indexedDB);
        indexedDB.databases = async () => [{ name: 'turlink-record' }];
        indexedDB.open = (name, version) => {
            if (name === 'turlink-record') {
                indexedDB.open = open;
                indexedDB.databases = async () => [];
                throw new Error('recorder temporarily unavailable');
            }
            return open(name, version);
        };
    });
    await welcome(page).click();
    const retry = page.getByRole('button', { name: nb['gpx.walk.retry']! });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(walk(page, 'login')).toBeVisible();
    await expect(retry).toBeHidden();
});
