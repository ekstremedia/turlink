// A favourite marked route in the BUILT app against its own server with a made-up publication
// (`route-source.ts`), so that the search, the preview and the account's list are the real ones: the star saves, and it is
// still there after a reload, for a guest (in the browser) and for an account (on the server). Favourites lists
// them, and a row opens its preview from there with no search, Follow and the way back. Signing in offers a guest's to the
// account, and after a log out the browser shows only the guest's own.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import walkers from '../fixtures/api/walker-map.json' with { type: 'json' };
import { axeViolations } from './accessibility';
import { PASSWORD, register } from './accounts-support';
import { BASE_URL, databaseMissing, psqlConnection, readMarker } from './database';
import { nextFix, steadyGeolocation, walkingClock } from './geolocation';
import { withoutForecast } from './outings-support';
import { servedCatalogue, type Catalogue, type MadeRoute } from './route-source';
import { jumpTo, liveLayers, mapCentre, pan, sourceData, watchForProblems } from './support';

const HERE = { latitude: 61.6365, longitude: 8.3135, accuracy: 12 };
test.use({ permissions: ['geolocation'], geolocation: HERE });
test.beforeEach(({ context }) => steadyGeolocation(context));
test.beforeEach(({ context }) => withoutForecast(context));
// One server for the file, so the tests share a worker and run in turn.
test.describe.configure({ mode: 'default' });

const nb = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;
const texts = (key: string) => nb[key]!;

/** Made-up names on made-up ground in the mountains. */
const ROUTES: MadeRoute[] = [
    { name: 'Furukollveten', at: [8.29, 61.65], km: 3 },
    { name: 'Testmoen øst', at: [8.37, 61.62], km: 4 },
];

let catalogue: Catalogue;

test.beforeAll(async () => {
    const missing = databaseMissing();
    const beside = readMarker()?.url;
    test.skip(missing !== null || !beside, missing ?? 'a server named by TURLINK_URL: there is no database of ours');
    test.setTimeout(120_000);
    catalogue = await servedCatalogue(Number(new URL(BASE_URL).port) + 200, beside!, ROUTES);
});
test.beforeEach(() => catalogue?.restart());
test.afterAll(() => catalogue?.stop());

/** What a closed preview calls off: its route's requests, and the read of the account that comes before its photos. */
const watched = (page: Page) =>
    watchForProblems(
        page,
        catalogue.url,
        (request) =>
            /\/api\/routes\/(search|[0-9a-f-]+\/(?:line|reports|photos)\?revision=\d+)$/.test(request.url()) ||
            (request.method() === 'GET' && request.url() === `${catalogue.url}/account/me`),
    );

/** The finder, searched of what the map shows round the made-up routes. */
async function open(page: Page) {
    await page.goto('about:blank');
    await page.goto(`${catalogue.url}/kart#find`);
    await expect.poll(() => liveLayers(page).then((layers) => layers.length), { timeout: 30_000 }).toBeGreaterThan(0);
    await expect(page.getByTestId('route-state')).not.toHaveText(nb['routes.state.searching']!);
    await jumpTo(page, { lat: 61.64, lon: 8.31 }, 11.5);
    await expect(page.getByTestId('route-results').getByRole('listitem')).toHaveCount(2);
}

const star = (page: Page) => page.getByTestId('route-favourite');
const row = (page: Page, name: string) => page.getByTestId('route-results').getByRole('button', { name });
const rowStatus = (page: Page, name: string) => row(page, name).getByText(nb['routes.favourite.row']!, { exact: true });
// Details share the screen with the list on wide desktops. Back is on the card where it replaces the list.
async function back(page: Page, double = false) {
    const { width, height } = page.viewportSize()!;
    if (width >= 1112 && height >= 511) await page.keyboard.press('Escape');
    else if (double) await page.getByTestId('route-back').dblclick();
    else await page.getByTestId('route-back').click();
}

/** The star and ✕ share the title row. More belongs beside Follow in the action row. */
async function aligned(page: Page) {
    const was = page.viewportSize()!;
    for (const [width, height] of [
        [320, 568],
        [390, 844],
        [844, 390],
        [1440, 900],
        [was.width, was.height],
    ] as const) {
        await page.setViewportSize({ width, height });
        const header = page.getByTestId('route-open');
        await expect(header).toBeVisible();
        // Wait for the new media query to move the panel before measuring the four controls together.
        await expect(page.getByTestId('map-finder')).toHaveClass(
            width >= 1112 && height >= 511 ? /route-beside/ : /route-only/,
        );
        const [starred, cross, follow, more] = [
            (await star(page).boundingBox())!,
            (await header.getByTestId('map-finder-close').boundingBox())!,
            (await header.getByTestId('route-follow').boundingBox())!,
            (await header.getByTestId('route-more').boundingBox())!,
        ];
        expect([starred.width, starred.height, cross.width, cross.height], String(width)).toEqual([44, 44, 44, 44]);
        expect([cross.x - starred.x, cross.y - starred.y], String(width)).toEqual([44, 0]);
        expect([more.width, more.height], String(width)).toEqual([48, 48]);
        expect(Math.abs(more.y + more.height / 2 - follow.y - follow.height / 2), String(width)).toBeLessThan(1);
        expect(more.x - follow.x - follow.width, String(width)).toBeCloseTo(8, 0);
        expect(cross.x + cross.width).toBeLessThanOrEqual(width);
    }
}

/** Announcing a favourite leaves the route's drawing, name and row aligned with its neighbour. */
async function inRow(page: Page, name: string) {
    const measures = async (name: string) =>
        row(page, name).evaluate((button) => {
            const row = button.getBoundingClientRect();
            const drawing = button.querySelector('.route-drawing')!.getBoundingClientRect();
            const title = button.querySelector('strong')!.getBoundingClientRect();
            return [row.x, row.width, row.height, drawing.x, drawing.width, title.x];
        });
    expect(await measures(name)).toEqual(await measures('Testmoen øst'));
}

/** An account's press is over when the server has answered it: the star itself changes at once. */
async function pressAccountStar(page: Page) {
    const answered = page.waitForResponse((response) => response.url().includes('/account/favourites/'));
    await star(page).click();
    await answered;
}

async function savedAndKept(page: Page, press = () => star(page).click()) {
    await open(page);
    await expect(rowStatus(page, 'Furukollveten')).toHaveCount(0);
    await row(page, 'Furukollveten').click();
    await expect(star(page)).toHaveAttribute('aria-pressed', 'false');
    await expect(star(page)).toHaveAccessibleName(nb['routes.favourite.row']!);
    await expect(star(page)).toHaveAttribute('title', nb['routes.favourite.add']!);
    await press();
    await expect(star(page)).toHaveAttribute('aria-pressed', 'true');
    await expect(star(page)).toHaveAccessibleName(nb['routes.favourite.row']!);
    await expect(star(page)).toHaveAttribute('title', nb['routes.favourite.remove']!);
    await aligned(page);
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
    }

    await open(page);
    await expect(rowStatus(page, 'Furukollveten')).toHaveClass(/sr-only/);
    await expect(rowStatus(page, 'Testmoen øst')).toHaveCount(0);
    await expect(row(page, 'Furukollveten')).toHaveAccessibleName(new RegExp(nb['routes.favourite.row']!));
    await inRow(page, 'Furukollveten');
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
    }
    await row(page, 'Furukollveten').click();
    await expect(star(page)).toHaveAttribute('aria-pressed', 'true');
}

async function removedForGood(page: Page, press = () => star(page).click()) {
    await press();
    await expect(star(page)).toHaveAttribute('aria-pressed', 'false');
    await open(page);
    await row(page, 'Furukollveten').click();
    await expect(star(page)).toHaveAttribute('aria-pressed', 'false');
    await back(page);
    await expect(rowStatus(page, 'Furukollveten')).toHaveCount(0);
}

test('a guest’s favourite survives a reload, in the browser alone, on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const problems = watched(page);
    const account: string[] = [];
    page.on('request', (request) => request.url().includes('/account/') && account.push(request.url()));
    await savedAndKept(page);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('turlink-favourites')!).length)).toBe(1);
    await removedForGood(page);
    expect(account).toEqual([]);
    expect(problems).toEqual([]);
});

test('an account’s favourite survives a reload, on the server', async ({ page }) => {
    await register(page, texts, { prefix: catalogue.url });
    const problems = watched(page);
    const saves: string[] = [];
    page.on('request', (request) => {
        if (request.url().includes('/account/favourites')) saves.push(request.method());
    });
    await savedAndKept(page, () => pressAccountStar(page));
    expect(await page.evaluate(() => localStorage.getItem('turlink-favourites'))).toBeNull();
    expect(saves.filter((method) => method === 'PUT')).toHaveLength(1);
    await removedForGood(page, () => pressAccountStar(page));
    expect(saves.filter((method) => method === 'DELETE')).toHaveLength(1);
    expect(problems).toEqual([]);
});

// Favourites.

const group = (page: Page) => page.getByTestId('map-finder-favourites');
const keptRow = (page: Page, name: string) => group(page).getByRole('button', { name: new RegExp(`^${name}`) });
const field = (page: Page) => page.getByTestId('route-favourite-search');
const zoom = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        return host[Symbol.for('turlink.live-map')].map.getZoom() as number;
    });
/** The camera once it has come to rest. */
async function camera(page: Page) {
    let last = '';
    await expect
        .poll(
            async () => {
                const { lat, lon } = (await mapCentre(page))!;
                const now = [lat.toFixed(4), lon.toFixed(4), (await zoom(page)).toFixed(2)].join(' ');
                const same = now === last;
                last = now;
                return same;
            },
            { intervals: [300] },
        )
        .toBe(true);
    const [lat, lon, level] = last.split(' ').map(Number);
    return { lat: lat!, lon: lon!, zoom: level! };
}

/**
 * The finder shown again on Favourites, with a new public view that has searched for nothing, and the map moved
 * far from the routes. `asked` has what has been asked of the catalogue since.
 */
async function reopenFavourites(page: Page) {
    await page.getByTestId('route-tab-favourites').click();
    // Escape, as a press on ✕ this soon after a step back is taken for the second of a double press.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('map-finder')).toHaveCount(0);
    const asked: string[] = [];
    page.on('request', (request) => request.url().includes('/api/routes') && asked.push(request.url()));
    await page.getByTestId('map-find').click();
    await expect(group(page).getByRole('listitem').first()).toBeVisible();
    await jumpTo(page, { lat: 61.5, lon: 8.0 }, 9);
    return asked;
}

/** Saves both made-up routes by their stars, Furukollveten last. */
async function saveBoth(page: Page, press = () => star(page).click()) {
    await open(page);
    for (const name of ['Testmoen øst', 'Furukollveten']) {
        await row(page, name).click();
        await expect(star(page)).toHaveAttribute('aria-pressed', 'false');
        await press();
        await expect(star(page)).toHaveAttribute('aria-pressed', 'true');
        await back(page);
        // The next row opens its own preview. Its Back is a new press even at the very same coordinates.
        await expect(row(page, name)).toBeFocused();
    }
}

for (const [screen, size] of [
    ['a phone', { width: 390, height: 844 }],
    ['a desktop', { width: 1280, height: 800 }],
] as const) {
    test(`Favourites shows walkers and marked routes together by name after a reload on ${screen}`, async ({
        page,
    }) => {
        await page.setViewportSize(size);
        await page.route('**/api/routes/walkers', (route) => route.fulfill({ json: walkers }));
        await saveBoth(page);
        const walk = walkers.routes[0]!;
        await page.evaluate((id) => {
            const key = 'turlink-favourites';
            const saved = JSON.parse(localStorage.getItem(key)!);
            saved.unshift({ id, walker: true, saved_at: new Date().toISOString() });
            localStorage.setItem(key, JSON.stringify(saved));
        }, walk.id);
        await open(page);
        await page.getByTestId('route-tab-favourites').click();
        await expect(group(page).locator('li strong')).toHaveText([walk.name, 'Furukollveten', 'Testmoen øst']);
        await expect(keptRow(page, walk.name).locator('svg.route-drawing path')).toBeVisible();
        const front = () =>
            page.evaluate(() => {
                const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
                const map = host[Symbol.for('turlink.live-map')].map;
                const at = [0, 1].find(
                    (set) =>
                        map.getLayer('found-front-' + set) &&
                        map.getPaintProperty('found-front-' + set, 'line-layer-opacity') === 1,
                );
                if (at === undefined || !map.getSource('found-walkers')) return [];
                return [...document.querySelectorAll<HTMLElement>('[data-testid^="route-kept-"]')].flatMap((button) => {
                    const id = button.dataset.testid!.slice('route-kept-'.length);
                    const source = button.querySelector('.from-walkers')
                        ? { source: 'found-walkers' }
                        : { source: 'found-routes', sourceLayer: 'routes' };
                    return map.getFeatureState({ ...source, id })?.['front' + at]
                        ? [button.querySelector('strong')!.textContent]
                        : [];
                });
            });
        const all = [walk.name, 'Furukollveten', 'Testmoen øst'];
        await expect.poll(front).toEqual(all);
        const before = await mapCentre(page);
        await keptRow(page, walk.name).hover();
        await expect.poll(front).toEqual([walk.name]);
        await keptRow(page, 'Furukollveten').hover();
        await expect.poll(front).toEqual(['Furukollveten']);
        await field(page).hover();
        await expect.poll(front).toEqual(all);
        expect(await mapCentre(page)).toEqual(before);
        await field(page).fill('gran');
        await expect(group(page).locator('li strong')).toHaveText([walk.name]);
        expect(await page.evaluate(() => localStorage.getItem('turlink-favourites'))).not.toContain(walk.name);
    });

    test(`a favourite opens from Favourites with no search, and gives it back as it was, on ${screen}`, async ({
        page,
    }) => {
        await page.setViewportSize(size);
        const problems = watched(page);
        await saveBoth(page);
        const asked = await reopenFavourites(page);
        await expect(group(page).locator('li strong')).toHaveText(['Furukollveten', 'Testmoen øst']);
        await expect(page.getByTestId('route-favourites-guest')).toHaveText(nb['routes.favourite.guest']!);
        await expect(group(page).getByTestId('route-credit')).toContainText('Kartverket');
        for (const theme of ['dark', 'light']) {
            await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
            expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
        }
        for (const out of ['Back', 'Escape'] as const) {
            await field(page).fill('furu');
            await expect(group(page).getByRole('listitem')).toHaveCount(1);
            // Search raises the phone sheet. Return to the view that was under it when the row opened.
            const away = await camera(page);
            const opener = keptRow(page, 'Furukollveten');
            // By the keyboard, as Enter in the field is another way in.
            if (out === 'Escape') await field(page).press('Enter');
            else await opener.click();
            await expect(page.getByTestId('route-preview-title')).toHaveText('Furukollveten');
            await expect(page.getByTestId('route-preview-title')).toBeFocused();
            if (screen === 'a desktop') await expect(field(page)).toBeVisible();
            else await expect(field(page)).toBeHidden();
            await expect(star(page)).toHaveAttribute('aria-pressed', 'true');
            await expect(page.getByTestId('route-follow')).toBeVisible();
            await expect(page.getByTestId('route-preview').getByTestId('route-credit')).toContainText('Kartverket');
            await aligned(page);
            // Framed, with its line drawn.
            const framed = await camera(page);
            expect(Math.abs(framed.lat - 61.65)).toBeLessThan(0.02);
            expect(Math.abs(framed.lon - 8.29)).toBeLessThan(0.05);
            expect(framed.zoom).toBeGreaterThan(away.zoom + 1);
            await expect.poll(() => sourceData(page, 'found-route').then((data) => !!data)).toBe(true);
            for (const theme of ['dark', 'light']) {
                await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
                expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
            }

            if (out === 'Back') {
                if (screen === 'a desktop') await page.goBack();
                else await back(page, true);
            } else await page.keyboard.press('Escape');
            await expect(page.getByTestId('route-preview')).toHaveCount(0);
            await expect(field(page)).toBeVisible();
            await expect(page.getByTestId('route-tab-favourites')).toHaveAttribute('aria-selected', 'true');
            await expect(field(page)).toHaveValue('furu');
            await expect(opener).toBeFocused();
            expect(await camera(page)).toEqual(away);
        }

        // A map the person has moved is left where they put it.
        await keptRow(page, 'Furukollveten').click();
        await expect(page.getByTestId('route-follow')).toBeVisible();
        await camera(page);
        await pan(page, 60, 0);
        const moved = await camera(page);
        await back(page);
        expect(await camera(page)).toEqual(moved);

        // By their ids alone: no search, and nothing of the map's area.
        expect(asked.filter((url) => url.includes('/search'))).toEqual([]);
        expect(asked.filter((url) => /\/api\/routes\/[0-9a-f-]{36}$/.test(url))).not.toEqual([]);
        expect(
            asked.filter(
                (url) =>
                    url.includes('revision=') &&
                    !url.includes('/line') &&
                    !url.includes('/geometry') &&
                    !url.includes('/reports') &&
                    !/\/api\/routes\/[0-9a-f-]{36}\/photos\?revision=\d+$/.test(url),
            ),
        ).toEqual([]);

        // Only the loaded preview pins its version for the independent reports and photo requests.
        expect(asked.filter((url) => url.includes('/reports'))).toContainEqual(
            expect.stringMatching(/\/api\/routes\/[0-9a-f-]{36}\/reports\?revision=\d+$/),
        );
        expect(asked).toContainEqual(expect.stringMatching(/\/api\/routes\/[0-9a-f-]{36}\/photos\?revision=\d+$/));

        // And it can be followed from there.
        await keptRow(page, 'Furukollveten').click();
        await page.getByTestId('route-follow').click();
        await expect(page.getByTestId('map-pair')).toBeVisible();
        await expect(page.getByTestId('map-finder')).toHaveCount(0);
        expect(asked.filter((url) => url.includes('/search'))).toEqual([]);
        expect(problems).toEqual([]);
    });
}

/** A favourite of a route the catalogue has nothing of, as a guest's browser keeps it. */
const plant = (page: Page) =>
    page.evaluate(() => {
        const kept = JSON.parse(localStorage.getItem('turlink-favourites')!);
        const [newest] = kept;
        const id = '0d6f0d0e-7a43-4a2c-9a39-000000000404';
        kept.push({ ...newest, id, result: { ...newest.result, id, name: 'Borteveien' } });
        localStorage.setItem('turlink-favourites', JSON.stringify(kept));
    });

test('a guest’s favourite that is gone is told so once it is pressed, and can be removed', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const problems = watchForProblems(page, catalogue.url, () => true);
    await saveBoth(page);
    await plant(page);
    // Not a reload: the address may still name the route that was looked at last (`r=`), which would open it again.
    await open(page);
    await reopenFavourites(page);
    await keptRow(page, 'Borteveien').click();
    await expect(page.getByTestId('route-preview-state')).toHaveText(nb['routes.state.not_found']!);
    await back(page);
    await expect(keptRow(page, 'Borteveien')).toHaveCount(0);
    const lost = group(page).locator('.route-lost');
    await expect(lost).toContainText('Borteveien');
    await expect(lost).toContainText(nb['routes.favourite.gone']!);
    const remove = lost.getByRole('button');
    const [own, other] = [(await remove.boundingBox())!, (await keptRow(page, 'Furukollveten').boundingBox())!];
    expect([own.width, own.height]).toEqual([44, 44]);
    // It ends where the rows end, and its row is as tall as theirs.
    expect(Math.abs(own.x + own.width - (other.x + other.width))).toBeLessThanOrEqual(11);
    expect((await lost.boundingBox())!.height).toBe(other.height);
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);
    }
    await remove.press('Enter');
    await expect(group(page).getByRole('listitem')).toHaveCount(2);
    await expect(group(page).locator('.route-lost')).toHaveCount(0);
    // The one that was last is above it now.
    await expect(keptRow(page, 'Testmoen øst')).toBeFocused();
    expect(problems.filter((problem) => !problem.includes('404'))).toEqual([]);
});

async function logIn(page: Page, username: string) {
    await page.goto(`${catalogue.url}/logg-inn`);
    await page.getByLabel(texts('account.field.email'), { exact: true }).fill(`${username}@example.com`);
    await page.getByLabel(texts('account.field.password'), { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: texts('account.login.submit'), exact: true }).click();
    await expect(page).toHaveURL(/\/profil$/);
}

test('an account’s favourites are there in another browser, the gone one too', async ({ page, browser }) => {
    const username = await register(page, texts, { prefix: catalogue.url });
    await saveBoth(page, () => pressAccountStar(page));
    const { url, env, remove } = psqlConnection(catalogue.database);
    execFileSync(
        'psql',
        [
            url,
            '-v',
            'ON_ERROR_STOP=1',
            '-c',
            `INSERT INTO route_favourites (user_id, public_id, name, created_at, updated_at)
         SELECT id, '0d6f0d0e-7a43-4a2c-9a39-000000000404', 'Borteveien', now() - interval '1 day', now()
         FROM users WHERE username = '${username}'`,
        ],
        { env, stdio: 'ignore' },
    );
    remove();

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await withoutForecast(context);
    const other = await context.newPage();
    const problems = watched(other);
    await logIn(other, username);
    await open(other);
    await other.getByTestId('route-tab-favourites').click();
    await expect(group(other).locator('li strong')).toHaveText(['Furukollveten', 'Testmoen øst', 'Borteveien']);
    await expect(group(other).locator('.route-lost')).toContainText(nb['routes.favourite.gone']!);
    await expect(other.getByTestId('route-favourites-guest')).toHaveCount(0);
    await expect(group(other).getByTestId('route-credit')).toContainText('Kartverket');
    const removed = other.waitForResponse((response) => response.request().method() === 'DELETE');
    await group(other).locator('.route-lost').getByRole('button').click();
    expect((await removed).status()).toBe(204);
    await expect(group(other).getByRole('listitem')).toHaveCount(2);
    expect(problems).toEqual([]);
    await context.close();
});

// Signing in and out.

const adopt = (page: Page) => page.getByTestId('map-adopt');
const question = (page: Page) => page.getByRole('dialog');
const guestList = (page: Page) =>
    page.evaluate(() =>
        (JSON.parse(localStorage.getItem('turlink-favourites') ?? '[]') as Array<any>).map(
            ({ result, gone }) => `${result.name}${gone ? ' gone' : ''}`,
        ),
    );

/** Waits until the device has written the answer, which the next page reads: a person is not as quick to leave as a test. */
const noIsKept = (page: Page) =>
    expect
        .poll(() =>
            page.evaluate(async () => {
                const done = <T>(request: IDBRequest<T>) =>
                    new Promise<T>((resolve) => (request.onsuccess = () => resolve(request.result)));
                const database = await done(indexedDB.open('turlink-record'));
                const keys = await done(database.transaction('meta').objectStore('meta').getAllKeys());
                database.close();
                return keys.filter((key) => typeof key === 'string' && key.startsWith('favourites-asked:')).length;
            }),
        )
        .toBe(1);

/** The map as it opens, with whatever it asks then. */
async function openMap(page: Page) {
    await page.goto('about:blank');
    await page.goto(`${catalogue.url}/kart`);
    await expect.poll(() => liveLayers(page).then((layers) => layers.length), { timeout: 30_000 }).toBeGreaterThan(0);
}

/** The question stands in the page in both themes. */
async function judged(page: Page) {
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, 'dialog[open]')).toEqual([]);
    }
}

async function logOut(page: Page) {
    await page.getByTestId('map-menu').click();
    // Logging out loads the map anew. Wait for that page: to leave while it is on its way can hang the browser.
    const anew = page.waitForEvent('load');
    await page.getByTestId('map-menu-logout').click();
    await anew;
    expect(await page.evaluate(() => localStorage.getItem('turlink-account'))).toBeNull();
    await openMap(page);
}

/** Favourites, as it is opened from the map. */
async function showFavourites(page: Page) {
    await page.getByTestId('map-find').click();
    await page.getByTestId('route-tab-favourites').click();
}

test('signing in offers a guest’s favourites to the account, and a log out shows only the guest’s', async ({
    page,
}) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await saveBoth(page);
    await plant(page);
    const username = await register(page, texts, { prefix: catalogue.url });
    const sent: unknown[] = [];
    page.on('request', (request) => {
        if (request.url().endsWith('/account/favourites') && request.method() === 'POST')
            sent.push(request.postDataJSON());
    });

    // A move that fails takes nothing from the browser, says so, and is asked about again.
    await page.route('**/account/favourites', (route) =>
        route.request().method() === 'POST' ? route.fulfill({ status: 503 }) : route.continue(),
    );
    await openMap(page);
    await expect(question(page)).toContainText(nb['map.adopt.title_favourites']!);
    await expect(adopt(page)).toContainText(nb['map.adopt.favourites']!.replace('{count}', '3'));
    await judged(page);
    await page.getByTestId('map-adopt-yes').click();
    await expect(page.getByTestId('map-toast')).toHaveText(nb['map.adopt.failed']!);
    expect(await guestList(page)).toEqual(['Furukollveten', 'Testmoen øst', 'Borteveien']);
    await page.unroute('**/account/favourites');

    // The test leaves pages at once, which cuts off what they were still fetching.
    const problems = watchForProblems(page, catalogue.url, () => true);
    await openMap(page);
    const answered = page.waitForResponse((response) => response.request().method() === 'POST');
    await page.getByTestId('map-adopt-yes').click();
    expect((await answered).status()).toBe(200);
    expect(sent).toHaveLength(2);
    // The one the catalogue has nothing of stays with the guest, told so; the others have moved.
    await expect.poll(() => guestList(page)).toEqual(['Borteveien gone']);
    await showFavourites(page);
    await expect(group(page).locator('li strong')).toHaveText(['Furukollveten', 'Testmoen øst']);
    await expect(page.getByTestId('route-favourites-guest')).toHaveCount(0);

    await logOut(page);
    await showFavourites(page);
    await expect(group(page).locator('li strong')).toHaveText(['Borteveien']);
    await expect(page.getByTestId('route-favourites-guest')).toBeVisible();

    // A favourite saved as a guest after that is asked about, alone, and a no is not repeated.
    await open(page);
    await expect(rowStatus(page, 'Testmoen øst')).toHaveCount(0);
    await row(page, 'Testmoen øst').click();
    await star(page).click();
    await expect(star(page)).toHaveAttribute('aria-pressed', 'true');
    await logIn(page, username);
    await openMap(page);
    await expect(adopt(page)).toContainText(nb['map.adopt.favourites_one']!.replace('{count}', '1'));
    await page.getByTestId('map-adopt-no').click();
    await noIsKept(page);
    await openMap(page);
    await showFavourites(page);
    await expect(group(page).locator('li strong')).toHaveText(['Furukollveten', 'Testmoen øst']);
    await expect(adopt(page)).toHaveCount(0);
    await page.getByTestId('route-tab-favourites').press('Escape');
    await logOut(page);
    expect(await guestList(page)).toEqual(['Testmoen øst', 'Borteveien gone']);
    await showFavourites(page);
    await expect(group(page).locator('li strong')).toHaveText(['Testmoen øst', 'Borteveien']);
    expect(sent).toHaveLength(2);
    expect(problems).toEqual([]);
});

/** A guest's short walk, saved on the device. */
async function walked(page: Page, context: BrowserContext) {
    await walkingClock(context);
    await openMap(page);
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    await expect(page.getByTestId('map-numbers')).toBeVisible();
    for (const step of [1, 2, 3]) await nextFix(page, { ...HERE, latitude: HERE.latitude + step * 0.0003 });
    await page.getByTestId('map-finish').click();
    await page.getByTestId('map-finish-save').click();
    await expect(page.getByTestId('map-numbers')).toHaveCount(0);
}

test('one question moves a guest’s trips and favourites together', async ({ page, context }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
    await walked(page, context);
    await open(page);
    await row(page, 'Furukollveten').click();
    await star(page).click();
    await expect(star(page)).toHaveAttribute('aria-pressed', 'true');
    await register(page, texts, { prefix: catalogue.url });

    await openMap(page);
    await expect(question(page)).toContainText(nb['map.adopt.title_both']!);
    await expect(adopt(page).locator('p')).toHaveText([
        nb['map.adopt.body_one']!.replace('{count}', '1'),
        nb['map.adopt.also']!.replace('{count}', '1'),
    ]);
    await judged(page);
    // The walk's end, which is the last thing its upload says.
    const uploaded = page.waitForResponse(
        (response) => response.url().includes('/account/trips/') && response.request().method() === 'PATCH',
    );
    await page.getByTestId('map-adopt-yes').click();
    expect((await uploaded).ok()).toBe(true);
    await expect.poll(() => guestList(page)).toEqual([]);
    await showFavourites(page);
    await expect(group(page).locator('li strong')).toHaveText(['Furukollveten']);
});
