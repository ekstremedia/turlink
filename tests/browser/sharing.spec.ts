// The trip pages and the share sheet in the BUILT app, in a real browser:
//
//   * the owner's page `/turer/{uuid}`: the read-only overview, the separate correction editor, export and a guest's login redirect;
//   * the share sheet: a link made with what the form says, copied, listed, and withdrawn;
//   * the page of that link, `/t/{code}`, opened in a CLEAN browser context (no cookie, no account): the sharer's name, the hidden
//     ends CUT (the numbers and the track the page reads are the cut trip's), the GPX only where the share allows it, no cookie set,
//     and, once the link is withdrawn, the same translated "no longer available" page an expired or an unknown code gets;
//   * a page that is open when its link ends (withdrawn, or at the time the page knows of): the trip goes within a minute;
//   * "Walk the same trip": from the page of a code to `/kart`, which follows the cut route;
//   * accessibility: axe, the stops of the page and the sheet (named, ringed, 44 px) and the text's contrast, in both themes, for
//     the owner's page, the page of a code, the page of a dead code and the open sheet.
//
// Every test needs an account (the suite's throwaway database; they skip without one), registered from an address of its own
// (`accounts-support.ts`). The contexts that only read name 198.51.100.51 to .73 themselves: the counters of the page of a
// code, 60 a minute, are per address.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import {
    axeViolations,
    faults,
    judge,
    lowContrast,
    nameOf,
    neverHidden,
    reach,
    sideways,
    tabThrough,
} from './accessibility';
import { register } from './accounts-support';
import { databaseMissing, psqlConnection, readMarker } from './database';
import { ends, openHalf, stopFollowing } from './follow-support';
import { withoutForecast } from './outings-support';
import {
    emptyCatalogue,
    inViewer,
    liveMapReady,
    mapStill,
    metres,
    placementTarget,
    plot,
    pressDownload,
    status,
    touchDrag,
    watchForProblems,
    pointCount,
} from './support';
import { START, hideStart, routeFrom, seedTrip, xsrf } from './trips-support';

test.setTimeout(120_000);

const LANGUAGES = ['nb', 'nn', 'en', 'es'] as const;
type Language = (typeof LANGUAGES)[number];
const messages = Object.fromEntries(
    LANGUAGES.map((code) => [code, JSON.parse(readFileSync(`lang/${code}.json`, 'utf8')) as Record<string, string>]),
) as Record<Language, Record<string, string>>;
/** A text of the page in `language` (Bokmål by default), so the tests say what a visitor reads. */
const t = (key: string, language: Language = 'nb'): string => {
    const text = messages[language][key];
    if (text === undefined) throw new Error(`no text ${key} in ${language}`);
    return text;
};
const prefixOf = (language: Language) => (language === 'nb' ? '' : `/${language}`);

test.use({
    permissions: ['geolocation'],
    geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
    reducedMotion: 'reduce',
});

function needDatabase() {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
}

/** A share made through the site's own route, as the sheet's button does (the session and the CSRF token). */
async function makeLink(
    page: Page,
    uuid: string,
    body: { hide_ends_m: number; gpx: boolean; expires_in_days: number | null },
) {
    const response = await page.request.post(`/account/trips/${uuid}/shares`, {
        headers: { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' },
        data: { kind: 'link', ...body },
    });
    expect(response.status(), await response.text()).toBe(201);
    const [share] = (await response.json()).shares as Array<{ id: string; code: string; url: string }>;
    return share!;
}

/** Makes a link dead the way time does, in the throwaway database: its end is in the past. */
function expire(code: string) {
    const marker = readMarker();
    if (!marker) throw new Error('no database marker');
    const { url, env, remove } = psqlConnection(marker.url);
    const statement = `UPDATE trip_shares SET expires_at = now() - interval '1 hour' WHERE code = '${code}'`;
    try {
        execFileSync('psql', [url, '-w', '-v', 'ON_ERROR_STOP=1', '-c', statement], { env, stdio: 'pipe' });
    } finally {
        remove();
    }
}

/**
 * A browser context with no cookie and no account, as a friend who was sent a link has. It reads from the documentation address
 * `from`: the page of a code and the JSON it reads are counted per address at 60 a minute (`shared-page`, `shared-read`), and a
 * spec that shares one address with a slow machine's retries could meet a `429` that is not the test's subject.
 */
async function cleanContext(
    browser: Browser,
    baseURL: string,
    from: string,
    theme?: 'dark' | 'light',
): Promise<BrowserContext> {
    const context = await browser.newContext({
        baseURL,
        reducedMotion: 'reduce',
        extraHTTPHeaders: { 'X-Forwarded-For': from },
    });
    if (theme) await context.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
    return context;
}

/** The page's trip view has drawn: the numbers are there and the map has started (or failed, which a test would say). */
async function tripShown(page: Page) {
    await expect(page.locator('#gpx-trip-title')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', { timeout: 30_000 });
}

/** The trip's distance as the page writes it ("1 km", "0,6 km", "600 m"), in kilometres. */
const distanceKm = async (page: Page) => {
    const text = ((await page.locator('[data-total="distance"] dd').textContent()) ?? '')
        .replace(/\u00a0/g, ' ')
        .trim();
    const [, value, unit] = /^([\d,.]+)\s*(km|m)$/.exec(text) ?? [];
    if (!value) return Number.NaN;
    return Number(value.replace(',', '.')) / (unit === 'km' ? 1 : 1000);
};

test('the owner’s page shows the trip from the server, read-only, and a guest is sent to the login page', async ({
    page,
    browser,
    baseURL,
}) => {
    needDatabase();
    const problems = watchForProblems(page, baseURL!);
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Rundt vannet', routeFrom(START));

    const response = await page.goto(`/turer/${uuid}`);
    expect(response!.status()).toBe(200);
    // The account's own page is never kept: not by the browser, not by a shared cache.
    expect(response!.headers()['cache-control']).toMatch(/private/);
    expect(response!.headers()['cache-control']).toMatch(/no-store/);
    await tripShown(page);
    await expect(page.locator('#gpx-trip-title')).toHaveText('Rundt vannet');
    await expect(page).toHaveTitle(/TurLink/);
    // 10 steps of 100 m: about a kilometre, measured by the core over the track the server sent.
    await expect.poll(() => distanceKm(page)).toBeGreaterThan(0.95);
    expect(await distanceKm(page)).toBeLessThan(1.1);

    // Read-only: no Overview/Edit switch, no editing tools, no line about a kept copy, no export; but the graphs are there.
    for (const absent of ['[data-edit="toggle"]', '[data-mode]', '[data-keep]', '[data-tool="export"]']) {
        await expect(page.locator(absent), absent).toHaveCount(0);
    }
    await expect(page.locator('[data-graph-id]').first()).toBeVisible();
    await expect(page.getByTestId('trip-gpx')).toHaveAttribute('href', `/account/trips/${uuid}/gpx`);
    await expect(page.getByTestId('trip-map')).toHaveAttribute('href', '/kart/');
    expect(problems.filter((problem) => !/Failed to load resource/.test(problem))).toEqual([]);

    // Someone with no session is sent to the login page, and learns nothing of the trip.
    const guest = await cleanContext(browser, baseURL!, '198.51.100.51');
    const guestPage = await guest.newPage();
    await guestPage.goto(`/turer/${uuid}`);
    await expect(guestPage).toHaveURL(/\/logg-inn$/);
    await expect(guestPage.locator('body')).not.toContainText('Rundt vannet');
    await guest.close();
});

for (const width of [390, 1280]) {
    test(`review at ${width} shows only the visible places and keeps the choices without creating a share`, async ({
        page,
    }) => {
        needDatabase();
        await page.setViewportSize({ width, height: 844 });
        await register(page, t);
        const uuid = randomUUID();
        const points = routeFrom(START);
        await seedTrip(page, uuid, 'Ridge', points);
        const headers = { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' };
        const base = `/account/trips/${uuid}`;
        for (const [index, name] of [
            [0, 'Private gate'],
            [5, 'Spring'],
        ] as const) {
            const put = await page.request.put(base + '/places/' + randomUUID(), {
                headers,
                data: { kind: index ? 'water' : 'parking', name, ...points[index] },
            });
            expect(put.status()).toBe(200);
        }
        const writes: string[] = [];
        page.on('request', (r) => {
            if (r.method() !== 'GET' && r.url().includes(base)) writes.push(r.method());
        });
        await page.goto('/turer/' + uuid);
        await tripShown(page);
        const story = page.getByTestId('trip-story');
        await expect(story).toContainText('Private gate');
        await expect(page.locator('[data-stop]')).toHaveCount(2);
        // A denied second copy leaves the position available to select until the owner switches to a reader preview.
        await page.evaluate(() => {
            let copied = false;
            Object.defineProperty(navigator, 'clipboard', {
                value: {
                    writeText: async () => {
                        if (copied) throw new DOMException('Denied', 'NotAllowedError');
                        copied = true;
                    },
                },
            });
        });
        const copy = story.getByRole('button', { name: t('trip.story.copy') });
        await copy.click();
        const toast = page.getByTestId('trip-position-copied-toast');
        await expect(toast).toHaveText(t('trip.story.copied'));
        await expect(toast).toBeInViewport({ ratio: 1 });
        await copy.click();
        await expect(toast).toHaveCount(0);
        const note = story.getByTestId('trip-position-copy-note');
        await expect(note).toHaveText(/^[\d.]+, [\d.]+$/);
        await story.getByText('Spring').click();
        await expect(page.locator('[data-graph="cursor"]')).toBeVisible();
        await page.getByTestId('trip-share').click();
        await page.getByTestId('share-gpx').check();
        await page.getByTestId('share-preview').click();
        await expect(page.getByTestId('reader-preview')).toBeVisible();
        await expect(page.getByTestId('trip-stats')).toHaveCount(0);
        await expect(story).toContainText('Spring');
        await expect(story).not.toContainText('Private gate');
        await expect(note).toHaveCount(0);
        await expect(page.locator('[data-stop]')).toHaveCount(1);
        await page.getByTestId('preview-back').click();
        await expect(page.getByTestId('share-gpx')).toBeChecked();
        await page.keyboard.press('Escape');
        await expect(story).toContainText('Private gate');
        expect(writes).toEqual([]);
    });
}

test('a link is made in the sheet, copied, opens in a clean browser with the ends cut and no cookie, and dies when it is withdrawn', async ({
    page,
    browser,
    baseURL,
    context,
}) => {
    needDatabase();
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL! });
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Kveldsrunde', routeFrom(START));
    await page.goto(`/turer/${uuid}`);
    await tripShown(page);

    // The sheet: its form starts from the account's settings (200 m hidden, no GPX, thirty days); here it hides 200 m and allows the GPX.
    await page.getByTestId('trip-share').click();
    const sheet = page.getByTestId('share-sheet');
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId('share-hide')).toHaveValue('200');
    await expect(page.getByTestId('share-expiry')).toHaveValue('30');
    await expect(page.getByTestId('share-none')).toBeVisible();
    await page.getByTestId('share-gpx').check();
    await page.getByTestId('share-make').click();
    await expect(page.getByTestId('share-notice')).toHaveText(t('share.sheet.made'));
    const url = await page.getByTestId('share-url').inputValue();
    expect(url).toMatch(/\/t\/[A-Za-z0-9]{22}$/);
    const code = url.split('/').pop()!;

    // Copy puts the address on the clipboard and says so.
    await page.getByTestId('share-copy').click();
    const toast = page.getByTestId('share-copied-toast');
    await expect(toast).toHaveText(t('share.sheet.copied'));
    await expect(toast).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId('share-copy-note')).toBeEmpty();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);
    // And it is listed, with what it hides.
    await expect(page.getByTestId('share-links').locator('li')).toHaveCount(1);
    await expect(page.getByTestId('share-links')).toContainText('Skjuler 200 m i hver ende');

    // A clean browser: no cookie, no account. The page shows the sharer, the hidden ends, and the CUT trip.
    const friend = await cleanContext(browser, baseURL!, '198.51.100.52');
    const there = await friend.newPage();
    const problems = watchForProblems(there, baseURL!);
    const reads: string[] = [];
    there.on('response', (response) => {
        if (response.url().includes('/api/shared/')) reads.push(`${response.status()} ${response.url()}`);
    });
    const opened = await there.goto(url);
    expect(opened!.status()).toBe(200);
    expect(opened!.headers()['cache-control']).toMatch(/no-store/);
    expect(opened!.headers()['x-robots-tag']).toMatch(/noindex/);
    expect(opened!.headers()['set-cookie']).toBeUndefined();
    await tripShown(there);
    await expect(there.locator('#shared-owner')).toHaveText('Delt av Kari Kartleser');
    await expect(there.locator('#shared-hidden-note')).toHaveText(/200 m/);
    // 1 km of route less 200 m at each end: 600 m. The numbers are the core's, over the cut track.
    await expect.poll(() => distanceKm(there)).toBeGreaterThan(0.55);
    expect(await distanceKm(there)).toBeLessThan(0.65);
    // The page read the cut track from the code's own route, with no cookie, and only that.
    expect(reads).toEqual([`200 ${new URL(url).origin}/api/shared/${code}`]);
    const track = await (await there.request.get(`/api/shared/${code}`)).json();
    expect(track.track.count).toBe(7);
    expect(track.trip.cut).toMatchObject({ start_m: 200, end_m: 200, empty: false });
    // Read-only, with the GPX offered because the share allows it, and a way to walk the same trip.
    for (const absent of ['[data-edit="toggle"]', '[data-keep]', '[data-tool="export"]']) {
        await expect(there.locator(absent), absent).toHaveCount(0);
    }
    await expect(there.locator('#shared-gpx')).toHaveAttribute('href', `/api/shared/${code}/gpx`);
    await expect(there.locator('#shared-walk-same')).toHaveAttribute('href', `/kart/#walk=${code}`);
    expect(await friend.cookies()).toEqual([]);
    expect(problems.filter((problem) => !/Failed to load resource/.test(problem))).toEqual([]);

    // Withdrawn, it dies at once: the open page's next read, a reload, and the API all answer the same "no longer available".
    await page
        .getByTestId(
            `share-withdraw-${(await page.getByTestId('share-links').locator('li').first().getAttribute('data-share'))!}`,
        )
        .click();
    // It asks first. "No" and Escape leave the link, and the focus on the button that asked.
    const question = page.getByTestId('share-withdraw-question');
    const withdraw = page.locator('[data-testid="share-links"] li button');
    await expect(question).toBeVisible();
    await judge(page, 'Withdraw a link', { dialog: true, fewest: 1 });
    await page.keyboard.press('Escape');
    await expect(question).toBeHidden();
    await expect(withdraw).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(question).toBeVisible();
    await Promise.all([page.keyboard.press('Escape'), page.keyboard.press('Enter')]);
    await page.getByTestId('share-withdraw-yes').click();
    await expect(page.getByTestId('share-notice')).toHaveText(t('share.sheet.withdrawn'));
    await expect(page.getByTestId('share-none')).toBeVisible();
    // The pressed button went with its row: the focus is on the list's heading, still inside the dialog, not on the page behind it.
    await expect(page.locator('#share-links-title')).toBeFocused();
    const after = await there.goto(url);
    expect(after!.status()).toBe(404);
    await expect(there.locator('#shared-unavailable h1')).toHaveText(t('share.page.unavailable_title'));
    expect((await there.request.get(`/api/shared/${code}`)).status()).toBe(404);
    await friend.close();
});

test('a link that hides nothing and one that does not allow the GPX: the page offers the GPX only where it is allowed', async ({
    page,
    browser,
    baseURL,
}) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Hele turen', routeFrom(START));
    const open = await makeLink(page, uuid, { hide_ends_m: 0, gpx: false, expires_in_days: null });

    const friend = await cleanContext(browser, baseURL!, '198.51.100.53');
    const there = await friend.newPage();
    await there.goto(`/t/${open.code}`);
    await tripShown(there);
    // Nothing hidden: no note about it, and the whole kilometre.
    await expect(there.locator('#shared-hidden-note')).toHaveCount(0);
    await expect.poll(() => distanceKm(there)).toBeGreaterThan(0.95);
    expect(await distanceKm(there)).toBeLessThan(1.1);
    await expect(there.locator('#shared-gpx')).toHaveCount(0);
    expect((await there.request.get(`/api/shared/${open.code}/gpx`)).status()).toBe(403);
    await friend.close();
});

test('an expired code, a withdrawn one and an unknown one show the same translated page, in every language', async ({
    page,
    browser,
    baseURL,
}) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Gammel tur', routeFrom(START));
    const expired = await makeLink(page, uuid, { hide_ends_m: 0, gpx: false, expires_in_days: 1 });
    expire(expired.code);

    const friend = await cleanContext(browser, baseURL!, '198.51.100.54');
    const there = await friend.newPage();
    const seen: Record<string, string> = {};
    for (const language of LANGUAGES) {
        const prefix = prefixOf(language);
        for (const [what, code] of [
            ['expired', expired.code],
            ['unknown', 'A'.repeat(22)],
        ] as const) {
            const response = await there.goto(`${prefix}/t/${code}`);
            expect(response!.status(), `${language} ${what}`).toBe(404);
            expect(response!.headers()['x-robots-tag']).toMatch(/noindex/);
            await expect(there.locator('html')).toHaveAttribute('lang', language);
            await expect(there.locator('#shared-unavailable h1')).toHaveText(
                t('share.page.unavailable_title', language),
            );
            await expect(there.locator('#shared-unavailable')).toContainText(t('share.page.unavailable', language));
            await expect(there.locator('#shared-unavailable .btn')).toHaveAttribute('href', prefix || '/');
            seen[`${language} ${what}`] = await there.locator('#shared-unavailable').innerText();
        }
        // Nothing says which: the two reasons read the same.
        expect(seen[`${language} expired`]).toBe(seen[`${language} unknown`]);
    }
    expect(await friend.cookies()).toEqual([]);
    await friend.close();
});

test('a link withdrawn while its page is open: the page says what the server’s page says and shows no more of the trip', async ({
    page,
    browser,
    baseURL,
}) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Vekk igjen', routeFrom(START));
    const link = await makeLink(page, uuid, { hide_ends_m: 200, gpx: false, expires_in_days: null });

    // The page is opened, then the link is withdrawn before the page reads its track: the read is a 404.
    const friend = await cleanContext(browser, baseURL!, '198.51.100.55');
    const there = await friend.newPage();
    await there.route('**/api/shared/*', async (route) => {
        const withdrawn = await page.request.delete(`/account/trips/${uuid}/shares/${link.id}`, {
            headers: { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' },
        });
        expect(withdrawn.status()).toBe(204);
        await route.continue();
    });
    await there.goto(`/t/${link.code}`);
    await expect(there.locator('[data-trip-page="gone"] h1')).toHaveText(t('share.page.unavailable_title'));
    await expect(there.locator('[data-trip-page="gone"]')).toContainText(t('share.page.unavailable'));
    await expect(there.locator('[data-map="host"]')).toHaveCount(0);
    await expect(there.locator('#gpx-trip-title')).toHaveCount(0);
    await friend.close();
});

test('what is lost on the way to a shared trip is fetched again: the trip from its button, its story beside it', async ({
    page,
    browser,
    baseURL,
}) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Dårlig dekning', routeFrom(START));
    const described = await page.request.patch(`/account/trips/${uuid}`, {
        headers: { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' },
        data: { description: 'Følg stranda.' },
    });
    expect(described.status(), await described.text()).toBe(200);
    const link = await makeLink(page, uuid, { hide_ends_m: 0, gpx: false, expires_in_days: null });

    const friend = await cleanContext(browser, baseURL!, '198.51.100.74');
    const there = await friend.newPage();
    const [read, story] = [`**/api/shared/${link.code}`, '**/build/assets/TripStory-*.js'];
    await there.route(read, (route) => route.abort());
    await there.route(story, (route) => route.abort());
    await there.goto(`/t/${link.code}`);
    await expect(there.locator('[data-trip-page="error"]')).toContainText(t('share.page.failed'));

    // Both buttons go with what they fetched, and the keyboard goes on from what came.
    await there.unroute(read);
    await there.getByTestId('trip-retry').press('Enter');
    await tripShown(there);
    await expect(there.locator('#gpx-trip-title')).toBeFocused();
    await expect(there.locator('[data-trip-page="error"] p')).toHaveCount(0);
    await expect(there.getByTestId('trip-story-lost')).toContainText(t('trip.story.failed'));

    await there.unroute(story);
    await there.getByTestId('trip-story-retry').press('Enter');
    await expect(there.getByTestId('trip-story')).toContainText('Følg stranda.');
    await expect(there.getByTestId('trip-story')).toBeFocused();
    await expect(there.getByTestId('trip-story-lost')).toHaveCount(0);
    await friend.close();
});

test('"Walk the same trip" opens the map and follows the cut route of the code, with no account', async ({
    page,
    browser,
    baseURL,
}) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Samme tur', routeFrom(START));
    const link = await makeLink(page, uuid, { hide_ends_m: 200, gpx: false, expires_in_days: null });

    const friend = await cleanContext(browser, baseURL!, '198.51.100.57');
    await friend.grantPermissions(['geolocation']);
    await friend.setGeolocation({ latitude: START.lat, longitude: START.lon, accuracy: 8 });
    const there = await friend.newPage();
    await there.goto(`/t/${link.code}`);
    await tripShown(there);
    await there.locator('#shared-walk-same').click();

    await expect(there).toHaveURL(/\/kart$/);
    await liveMapReady(there);
    // The route is followed at once: the bar names the trip, and the code is out of the address.
    await expect(there.getByTestId('map-pair')).toBeVisible();
    await expect(there.getByTestId('map-pair')).toContainText('Samme tur');
    expect(new URL(there.url()).hash).toBe('');
    // The route followed is the CUT trip's: about 600 m of it, not the kilometre the owner walked.
    await openHalf(there, 'route');
    await expect
        .poll(async () => {
            const [back, on] = await ends(there);
            return back + on;
        })
        .toBeGreaterThan(550);
    const [back, on] = await ends(there);
    expect(back + on).toBeLessThan(650);
    await stopFollowing(there);
    await friend.close();
});

test.describe('a link that ends while its trip is on somebody’s screen', () => {
    /** The status answers the page got, as numbers: a code never comes into a test's output. */
    function statusesOf(page: Page) {
        const answers: number[] = [];
        page.on('response', (response) => {
            if (new URL(response.url()).pathname.endsWith('/status')) answers.push(response.status());
        });
        return answers;
    }

    /** The tab goes behind another, or comes back: headless Chromium never hides a page itself. */
    const setHidden = (page: Page, hidden: boolean) =>
        page.evaluate((hidden) => {
            Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
            Object.defineProperty(document, 'visibilityState', {
                value: hidden ? 'hidden' : 'visible',
                configurable: true,
            });
            document.dispatchEvent(new Event('visibilitychange'));
        }, hidden);

    /** `minutes` go by, one at a time: a clock that jumps fires each timer once, and the questions come one after the other. */
    async function pass(page: Page, minutes: number) {
        for (let i = 0; i < minutes; i++) {
            await page.clock.fastForward(60_000);
            await page.waitForTimeout(150);
        }
    }

    async function withdraw(page: Page, uuid: string, share: { id: string }) {
        const answer = await page.request.delete(`/account/trips/${uuid}/shares/${share.id}`, {
            headers: { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' },
        });
        expect(answer.status()).toBe(204);
    }

    /** What the server's own page of a dead code says, and nothing of the trip or of who shared it. */
    async function expectGone(page: Page, name: string) {
        await expect(page.locator('[data-trip-page="gone"] h1')).toHaveText(t('share.page.unavailable_title'));
        for (const absent of [
            '[data-map="host"]',
            '#gpx-trip-title',
            '[data-total]',
            '[data-graph-id]',
            '#shared-gpx',
            '#shared-walk-same',
            '#shared-owner',
            '#shared-too-short',
        ])
            await expect(page.locator(absent), absent).toHaveCount(0);
        await expect(page.locator('body')).not.toContainText(name);
        await expect(page.locator('body')).not.toContainText('Kari Kartleser');
    }

    /** An account's trip with a link to it, and the page of the link in a clean browser with a clock the test turns. */
    async function openLink(
        page: Page,
        browser: Browser,
        baseURL: string,
        from: string,
        name: string,
        body: Parameters<typeof makeLink>[2],
    ) {
        await register(page, t);
        const uuid = randomUUID();
        await seedTrip(page, uuid, name, routeFrom(START));
        const link = await makeLink(page, uuid, body);
        const friend = await cleanContext(browser, baseURL, from);
        const there = await friend.newPage();
        await there.clock.install();
        const statuses = statusesOf(there);
        await there.goto(`/t/${link.code}`);
        return { uuid, link, friend, there, statuses };
    }

    test('the page loses the trip within a minute of the link being withdrawn, and asks no more', async ({
        page,
        browser,
        baseURL,
    }) => {
        needDatabase();
        const { uuid, link, friend, there, statuses } = await openLink(
            page,
            browser,
            baseURL!,
            '198.51.100.68',
            'Trukket tilbake',
            { hide_ends_m: 200, gpx: true, expires_in_days: null },
        );
        await tripShown(there);
        await expect(there.locator('#shared-gpx')).toBeVisible();
        await pass(there, 1);
        await expect.poll(() => statuses).toEqual([204]);

        await withdraw(page, uuid, link);
        await expect(there.locator('#gpx-trip-title')).toBeVisible();
        await pass(there, 1);
        await expectGone(there, 'Trukket tilbake');
        await pass(there, 3);
        expect(statuses).toEqual([204, 404]);
        expect(await friend.cookies()).toEqual([]);
        await friend.close();
    });

    test('a hidden page asks nothing, one with no network keeps the trip, and one shown again asks at once', async ({
        page,
        browser,
        baseURL,
    }) => {
        needDatabase();
        const { uuid, link, friend, there, statuses } = await openLink(
            page,
            browser,
            baseURL!,
            '198.51.100.69',
            'Bak en fane',
            { hide_ends_m: 0, gpx: false, expires_in_days: null },
        );
        await tripShown(there);
        const tried: string[] = [];
        there.on('request', (request) => {
            if (new URL(request.url()).pathname.endsWith('/status')) tried.push(request.method());
        });

        await setHidden(there, true);
        await pass(there, 5);
        expect(tried).toEqual([]);

        // No network: it is asked, nothing answers, and the trip stays.
        await friend.setOffline(true);
        await setHidden(there, false);
        await pass(there, 3);
        expect(tried).toHaveLength(4);
        expect(statuses).toEqual([]);
        await expect(there.locator('#gpx-trip-title')).toBeVisible();

        await setHidden(there, true);
        await friend.setOffline(false);
        await withdraw(page, uuid, link);
        await expect(there.locator('#gpx-trip-title')).toBeVisible();
        await setHidden(there, false);
        await expectGone(there, 'Bak en fane');
        expect(statuses).toEqual([404]);
        await friend.close();
    });

    test('a page with no network loses the trip at the end it knows of', async ({ page, browser, baseURL }) => {
        needDatabase();
        const { friend, there } = await openLink(page, browser, baseURL!, '198.51.100.70', 'Et døgn', {
            hide_ends_m: 0,
            gpx: false,
            expires_in_days: 1,
        });
        await tripShown(there);
        await friend.setOffline(true);
        await there.clock.fastForward('23:00:00');
        await expect(there.locator('#gpx-trip-title')).toBeVisible();
        await there.clock.fastForward('01:00:00');
        await expectGone(there, 'Et døgn');
        await friend.close();
    });

    test('the owner’s own trip in an app stays when the ten minutes of its code are over', async ({
        page,
        browser,
        baseURL,
    }) => {
        needDatabase();
        await register(page, t);
        const uuid = randomUUID();
        await seedTrip(page, uuid, 'Min egen', routeFrom(START));
        const made = await page.request.post(`/account/trips/${uuid}/view`, {
            headers: { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' },
        });
        expect(made.status(), await made.text()).toBe(201);
        const { code } = (await made.json()) as { code: string };
        // The app's web view has no session of its own.
        const app = await cleanContext(browser, baseURL!, '198.51.100.75');
        const there = await app.newPage();
        await there.clock.install();
        const statuses = statusesOf(there);
        await there.goto(`/t/${code}`);
        await tripShown(there);

        expire(code);
        await pass(there, 11);
        await setHidden(there, true);
        await setHidden(there, false);
        await there.waitForTimeout(300);
        await expect(there.locator('#gpx-trip-title')).toHaveText('Min egen');
        await expect(there.locator('[data-trip-page="gone"]')).toHaveCount(0);
        expect(statuses).toEqual([]);
        // The code itself is dead: it opens nothing a second time.
        expect((await there.request.get(`/api/shared/${code}`)).status()).toBe(404);
        expect((await there.reload())!.status()).toBe(404);
        await app.close();
    });

    test('a page that only says the trip is too short goes too', async ({ page, browser, baseURL }) => {
        needDatabase();
        const { uuid, link, friend, there, statuses } = await openLink(
            page,
            browser,
            baseURL!,
            '198.51.100.71',
            'Bare ender',
            { hide_ends_m: 2000, gpx: false, expires_in_days: null },
        );
        await expect(there.locator('#shared-too-short')).toBeVisible();
        await expect(there.locator('h1')).toHaveText('Bare ender');
        await expect.poll(() => statuses).toEqual([204]);

        await withdraw(page, uuid, link);
        await pass(there, 1);
        await expectGone(there, 'Bare ender');
        await friend.close();
    });

    test('a route followed on the map stays while a walk is recorded, with nothing asked, and ends after it', async ({
        page,
        browser,
        baseURL,
    }) => {
        needDatabase();
        const { uuid, link, friend, there, statuses } = await openLink(
            page,
            browser,
            baseURL!,
            '198.51.100.72',
            'Fulgt på kartet',
            { hide_ends_m: 200, gpx: false, expires_in_days: null },
        );
        await friend.grantPermissions(['geolocation']);
        await friend.setGeolocation({ latitude: START.lat, longitude: START.lon, accuracy: 8 });
        await there.locator('#shared-walk-same').click();
        await expect(there).toHaveURL(/\/kart$/);
        await liveMapReady(there);
        await expect(there.getByTestId('map-pair')).toBeVisible();
        await setHidden(there, false);
        await expect.poll(() => statuses).toEqual([204]);

        await there.getByTestId('map-record').click();
        await there.getByTestId('map-zone-offer-skip').click();
        await expect(there.getByTestId('map-pair-walk')).toBeVisible();
        await withdraw(page, uuid, link);
        await pass(there, 3);
        await setHidden(there, false);
        expect(statuses).toEqual([204]);
        await expect(there.getByTestId('map-pair')).toBeVisible();

        // Nobody moved, so there is no walk to save.
        await openHalf(there, 'walk');
        await there.getByTestId('map-finish').click();
        await there.getByTestId('map-finish-discard').click();
        await there.getByTestId('map-discard-confirm').click();
        await expect(there.getByTestId('map-pair-walk')).toHaveCount(0);
        await pass(there, 1);
        await expect(there.getByTestId('map-pair')).toHaveCount(0);
        await expect(there.getByText(t('map.follow.failed'))).toBeVisible();
        expect(statuses).toEqual([204, 404]);
        await friend.close();
    });
});

test('the review’s menu on the map has "Share", which opens the sheet, and "Open page", which opens the trip’s page', async ({
    page,
    baseURL,
}) => {
    needDatabase();
    // "Open page" is a plain link: leaving the map cancels its own read of the lines, and only then is that no fault.
    let leaving = false;
    const problems = watchForProblems(
        page,
        baseURL!,
        (request) =>
            leaving && request.method() === 'GET' && new URL(request.url()).pathname === '/account/trips/lines',
    );
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Fra kartet', routeFrom(START));
    await withoutForecast(page.context());
    await emptyCatalogue(page);
    await page.goto('/kart');
    await expect(page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(page);
    await page.getByTestId('map-find').click();
    await page.getByTestId('route-tab-mine').click();
    await page.getByTestId(`map-trip-${uuid}`).click();
    await expect(page.getByTestId('map-review-title')).toHaveText('Fra kartet');

    // Neither before nor when the menu that holds "Share" opens has the page asked for the sheet's code or its texts.
    const fetched: string[] = [];
    page.on('request', (request) => fetched.push(new URL(request.url()).pathname));
    const sheetAsked = () => fetched.filter((path) => /\/share-texts$|\/ShareSheet-[\w-]+\.js$/.test(path));
    expect(sheetAsked()).toEqual([]);

    await page.getByTestId(`map-trip-menu-${uuid}`).click();
    await expect(page.getByTestId(`map-trip-share-${uuid}`)).toBeVisible();
    await expect(page.getByTestId(`map-trip-page-${uuid}`)).toHaveAttribute('href', `/turer/${uuid}`);
    await expect(page.getByTestId(`map-trip-share-${uuid}`)).toHaveAttribute('href', `/turer/${uuid}#share`);
    expect(sheetAsked()).toEqual([]);
    leaving = true;
    await page.getByTestId(`map-trip-share-${uuid}`).click();
    await expect(page).toHaveURL(`/turer/${uuid}#share`);
    await expect(page.getByTestId('share-sheet')).toBeVisible();
    await expect(page.getByRole('heading', { name: t('share.sheet.title') })).toBeVisible();
    await page.getByTestId('share-make').click();
    await expect(page.getByTestId('share-url')).toHaveValue(/\/t\/[A-Za-z0-9]{22}$/);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('share-sheet')).toBeHidden();

    await expect(page).toHaveURL(`/turer/${uuid}`);
    await tripShown(page);
    // Reopening the choices lists the new link.
    await page.getByTestId('trip-share').click();
    await expect(page.getByTestId('share-links').locator('li')).toHaveCount(1);
    expect(problems.filter((problem) => !/Failed to load resource/.test(problem))).toEqual([]);
});

test('a guest’s map never asks for the share sheet or its texts, and the map page does not carry them', async ({
    page,
}) => {
    const fetched: string[] = [];
    page.on('request', (request) => fetched.push(new URL(request.url()).pathname));
    const document = await page.goto('/kart');
    await expect(page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(page);

    expect(await document!.text()).not.toContain('share.sheet.');
    expect(fetched.filter((path) => /share-texts|ShareSheet/.test(path))).toEqual([]);
});

test('a link to "/kart#find" opens the map with the finder', async ({ page }) => {
    await page.goto('/kart#find');
    await expect(page.getByTestId('map-finder')).toBeVisible();
});

/** The parts of the page from the top down that begin above the end of the one before: what is drawn over something else. */
const drawnOver = (page: Page) =>
    page.evaluate(() => {
        const parts = [
            '.work > .map',
            '.work > .inspector',
            '.chart-head',
            '[data-graph="plot"]',
            '.x-axis',
            '.chart p:not(.sr-only, .readout)',
            '.studio-foot',
        ].flatMap((selector) =>
            [...document.querySelectorAll(selector)].map((element) => ({
                selector,
                box: element.getBoundingClientRect(),
            })),
        );
        return parts
            .slice(1)
            .filter((part, i) => part.box.top < parts[i]!.box.bottom - 1)
            .map((part) => part.selector);
    });

// A phone: the map, the numbers, the graph and the notes under it each have their own space. The graph's row was a
// fixed share of the window, so notes that wrapped had the plot drawn over them; now the row grows, and the page
// scrolls when a short window or larger text leaves no room.
test('on a narrow phone nothing is drawn over the graph’s notes, with and without heights and with larger text', async ({
    page,
}) => {
    needDatabase();
    await register(page, t);
    const trips = [true, false].map((heights) => ({ uuid: randomUUID(), heights }));
    for (const { uuid, heights } of trips) {
        await seedTrip(page, uuid, 'Rundt vannet', routeFrom(START), undefined, { heights, breakAt: 5 });
    }

    for (const { uuid, heights } of trips) {
        for (const [width, height] of [
            [360, 800],
            [390, 844],
            [360, 640],
        ] as const) {
            await page.setViewportSize({ width, height });
            await page.goto(`/turer/${uuid}`);
            await tripShown(page);
            // A WebView's text zoom makes every `rem` larger: the last round is a third larger.
            for (const fontSize of ['100%', '130%']) {
                const at = `${width}x${height} at ${fontSize}, ${heights ? 'with' : 'without'} heights`;
                await page.evaluate((size) => (document.documentElement.style.fontSize = size), fontSize);
                await expect.poll(() => drawnOver(page), at).toEqual([]);
                const map = await page.locator('.work > .map').boundingBox();
                expect(map!.height, at).toBeGreaterThanOrEqual(180);
                expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), at).toBe(true);
            }
            if (heights) continue;
            // A dash where a height would be, and the reason once on the page.
            await expect(page.locator('[data-total="ascent"] dd [aria-hidden="true"]')).toHaveText('–');
            const said = await page.locator('main').innerText();
            expect(said.match(/ingen høyder/g), said).toHaveLength(1);
        }
    }

    // From 920 px the inspector is a side panel that scrolls on its own: what is in it makes neither the map nor the page taller.
    await page.setViewportSize({ width: 1280, height: 700 });
    await page.goto(`/turer/${trips[0]!.uuid}`);
    await tripShown(page);
    const panel = page.locator('.work > .inspector');
    expect(await panel.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    expect((await page.locator('.work').boundingBox())!.height).toBeLessThanOrEqual(700);
});

// R49: the owner's page and the page of a code are the same view as /rediger-kart (trip-phone.spec.ts has its detail).
// Below 920 px the page scrolls from the map through our play row to the numbers and the graph, and kart3d's panel is
// not on the map.
test('the owner’s page and the page of a code scroll on a phone, with the play row under a clear map', async ({
    page,
    browser,
    baseURL,
}) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Rundt vannet', routeFrom(START));
    const { code } = await makeLink(page, uuid, { hide_ends_m: 200, gpx: true, expires_in_days: null });
    const context = await cleanContext(browser, baseURL!, '198.51.100.58');
    const friend = await context.newPage();

    for (const [width, height] of [
        [360, 740],
        [390, 844],
        [412, 915],
    ] as const) {
        for (const [who, visitor, path] of [
            ['the owner', page, `/turer/${uuid}`],
            ['a friend', friend, `/t/${code}`],
        ] as const) {
            const at = `${who} at ${width}x${height}`;
            await visitor.setViewportSize({ width, height });
            await visitor.goto(path);
            await tripShown(visitor);
            const top = async (selector: string) => (await visitor.locator(selector).boundingBox())!;
            const map = await top('.work > .map');
            const row = await top('[data-testid="trip-play-row"]');
            const info = await top('.work > .inspector');
            const chart = await top('.work > .chart');
            expect(map.height / height, at).toBeGreaterThan(0.57);
            expect(map.height / height, at).toBeLessThan(0.63);
            expect(row.y, at).toBeGreaterThanOrEqual(map.y + map.height - 1);
            expect(info.y, at).toBeGreaterThanOrEqual(row.y + row.height - 1);
            expect(chart.y, at).toBeGreaterThanOrEqual(info.y + info.height - 1);
            await expect(visitor.locator('.kart3d-dock'), at).toBeHidden();
            await expect(visitor.getByTestId('trip-play'), at).toBeEnabled();
            expect(await visitor.evaluate(() => document.documentElement.scrollWidth <= innerWidth), at).toBe(true);
        }
        // Who shared it and what is hidden are one compact line: two lines of small text at the most.
        const owner = (await friend.getByTestId('shared-owner').boundingBox())!;
        const hidden = (await friend.getByTestId('shared-hidden-note').boundingBox())!;
        expect(hidden.y + hidden.height - owner.y, `the facts at ${width}`).toBeLessThanOrEqual(40);
    }

    await friend.getByTestId('trip-play').click();
    await expect(friend.getByTestId('trip-play')).toHaveAttribute('data-state', 'playing');
    await friend.getByTestId('trip-stop').click();
    await expect(friend.getByTestId('trip-play')).toHaveAttribute('data-state', 'idle');
    await context.close();
});

/**
 * What is wrong with the bar of a trip page: a part drawn over another (the mark by its drawing, which shows even where its link
 * has been squeezed), out of the bar or the screen, a target under 44 px, or words cut off.
 */
const barFaults = (page: Page) =>
    page.locator('.toolbar').evaluate((bar) => {
        const frame = bar.getBoundingClientRect();
        const named = (element: Element) =>
            element.getAttribute('data-testid') ?? element.classList[0] ?? element.tagName;
        const parts = [...bar.querySelectorAll('a, button, summary, .brand svg')]
            .filter((part) => part.checkVisibility({ visibilityProperty: true }))
            .map((part) => ({ part, box: part.getBoundingClientRect() }));
        const found: string[] = [];
        for (const [i, { part, box }] of parts.entries()) {
            for (const other of parts.slice(i + 1)) {
                if (part.contains(other.part)) continue;
                const over =
                    box.left < other.box.right - 0.5 &&
                    other.box.left < box.right - 0.5 &&
                    box.top < other.box.bottom - 0.5 &&
                    other.box.top < box.bottom - 0.5;
                if (over) found.push(`${named(part)} is drawn over ${named(other.part)}`);
            }
            if (box.left < 0 || box.right > innerWidth || box.top < frame.top || box.bottom > frame.bottom) {
                found.push(`${named(part)} is out of the bar`);
            }
            if (part.tagName === 'svg') continue;
            if (box.width < 43.5 || box.height < 43.5) found.push(`${named(part)} is under 44 px`);
            if (part.scrollWidth > part.clientWidth + 1) found.push(`${named(part)} has its words cut off`);
        }
        if (document.documentElement.scrollWidth > innerWidth) found.push('the page scrolls sideways');
        return found;
    });

// A phone with larger text: "Walk the same trip" did not fit beside the mark and was drawn over it. The button gives way,
// onto two lines, and the mark stays whole. At the normal size nothing wraps.
test('on a narrow phone with larger text, the bar of both trip pages keeps the mark clear, in every language', async ({
    page,
    browser,
    baseURL,
}) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Rundt vannet', routeFrom(START));
    const links = [];
    for (const gpx of [true, false]) {
        links.push(await makeLink(page, uuid, { hide_ends_m: 200, gpx, expires_in_days: null }));
    }
    const guest = await cleanContext(browser, baseURL!, '198.51.100.73');
    const friend = await guest.newPage();
    await page.setViewportSize({ width: 360, height: 800 });
    await friend.setViewportSize({ width: 360, height: 800 });

    for (const language of LANGUAGES) {
        for (const [who, path, words, key] of [
            [page, `/turer/${uuid}`, 'trip-share', 'trip.page.share'],
            [friend, `/t/${links[0]!.code}`, 'shared-walk-same', 'share.page.walk_same'],
            [friend, `/t/${links[1]!.code}`, 'shared-walk-same', 'share.page.walk_same'],
        ] as const) {
            await who.goto(`${prefixOf(language)}${path}`);
            await tripShown(who);
            const button = who.getByTestId(words);
            await expect(who.locator('.toolbar .lang > summary')).toBeVisible();
            await expect(who.locator('.toolbar [data-theme-switch]')).toBeVisible();
            for (const fontSize of ['100%', '130%']) {
                // The page's path holds the code, so the message names the case without it.
                const at = `${language}, ${words}${path === `/t/${links[1]!.code}` ? ' without GPX' : ''}, ${fontSize}`;
                await who.evaluate((size) => (document.documentElement.style.fontSize = size), fontSize);
                await expect.poll(() => barFaults(who), at).toEqual([]);
                await expect(button, at).toHaveAccessibleName(t(key, language));
                if (fontSize === '100%') expect((await button.boundingBox())!.height, at).toBe(44);
            }
        }
    }
    await guest.close();
});

// --- Accessibility ---------------------------------------------------------------------------------------------------------------

/**
 * One account with one trip and one link, made once for the accessibility tests below, which only look: the owner's session is kept
 * as storage state and each test opens its own context with it (a theme chosen before the page loads).
 */
test.describe('accessibility', () => {
    test.describe.configure({ mode: 'serial' });
    let uuid = '';
    let code = '';
    let state: Awaited<ReturnType<BrowserContext['storageState']>> | null = null;

    test.beforeAll(async ({ browser, baseURL }) => {
        if (databaseMissing() !== null) return;
        const context = await browser.newContext({ baseURL });
        const page = await context.newPage();
        await register(page, t);
        uuid = randomUUID();
        await seedTrip(page, uuid, 'Rundt vannet', routeFrom(START));
        code = (await makeLink(page, uuid, { hide_ends_m: 200, gpx: true, expires_in_days: null })).code;
        state = await context.storageState();
        await context.close();
    });

    for (const [languageIndex, language] of LANGUAGES.entries()) {
        for (const [themeIndex, theme] of (['dark', 'light'] as const).entries()) {
            const where = `${language}, ${theme}`;
            // Each language and theme reads from its own documentation address (.59 to .66), so that the 16 loads of `/t/` and the
            // 8 reads of `/api/shared` never come near the 60 a minute of one address.
            const from = `198.51.100.${59 + languageIndex * 2 + themeIndex}`;

            test(`the owner's page, ${where}: stops of 44 px with a ring and a name, contrast and axe`, async ({
                browser,
                baseURL,
            }) => {
                needDatabase();
                const context = await browser.newContext({
                    baseURL,
                    storageState: state!,
                    reducedMotion: 'reduce',
                    extraHTTPHeaders: { 'X-Forwarded-For': from },
                });
                await context.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
                const page = await context.newPage();
                await page.goto(`${prefixOf(language)}/turer/${uuid}`);
                await tripShown(page);
                await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                await expect(page.locator('html')).toHaveAttribute('lang', language);

                const stops = await tabThrough(page, { from: 'top' });
                expect(stops.map((stop) => `${stop.tag} ${stop.where} ${nameOf(stop)}`).join('\n')).toContain(
                    t('trip.page.share', language),
                );
                expect(faults(stops)).toEqual([]);
                expect(await lowContrast(page, 'body')).toEqual([]);
                expect(await axeViolations(page)).toEqual([]);
                await context.close();
            });

            test(`the page of a code, ${where}: stops of 44 px with a ring and a name, contrast and axe`, async ({
                browser,
                baseURL,
            }) => {
                needDatabase();
                const context = await cleanContext(browser, baseURL!, from, theme);
                const page = await context.newPage();
                await page.goto(`${prefixOf(language)}/t/${code}`);
                await tripShown(page);
                await expect(page.locator('html')).toHaveAttribute('lang', language);

                const stops = await tabThrough(page, { from: 'top' });
                const named = stops.map(nameOf);
                expect(named).toContain(t('share.page.walk_same', language));
                expect(named).toContain(t('share.page.gpx', language));
                expect(faults(stops)).toEqual([]);
                expect(await lowContrast(page, 'body')).toEqual([]);
                expect(await axeViolations(page)).toEqual([]);
                await context.close();
            });

            test(`the page of a code that is no longer available, ${where}: stops, contrast and axe`, async ({
                browser,
                baseURL,
            }) => {
                needDatabase();
                const context = await cleanContext(browser, baseURL!, from, theme);
                const page = await context.newPage();
                await page.goto(`${prefixOf(language)}/t/${'B'.repeat(22)}`);
                await expect(page.locator('#shared-unavailable')).toBeVisible();
                await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

                const stops = await tabThrough(page, { from: 'top' });
                expect(stops.length).toBeGreaterThan(0);
                expect(faults(stops)).toEqual([]);
                expect(await lowContrast(page, 'body')).toEqual([]);
                expect(await axeViolations(page)).toEqual([]);
                await context.close();
            });

            test(`the share sheet, ${where}: the ring of its stops is named, ringed and 44 px, and axe finds nothing`, async ({
                browser,
                baseURL,
            }) => {
                needDatabase();
                const context = await browser.newContext({
                    baseURL,
                    storageState: state!,
                    reducedMotion: 'reduce',
                    extraHTTPHeaders: { 'X-Forwarded-For': from },
                });
                await context.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
                const page = await context.newPage();
                await page.goto(`${prefixOf(language)}/turer/${uuid}`);
                await tripShown(page);
                await page.getByTestId('trip-share').click();
                await expect(page.getByTestId('share-make')).toBeVisible();

                const stops = await tabThrough(page, { from: 'dialog' });
                const found = stops.map((stop) => stop.where);
                for (const want of [
                    'testid=share-expiry',
                    'testid=share-hide',
                    'testid=share-gpx',
                    'testid=share-make',
                ]) {
                    expect(
                        found.some((where) => where.includes(want)),
                        `${want} is a stop of the sheet: ${found.join(', ')}`,
                    ).toBe(true);
                }
                expect(faults(stops)).toEqual([]);
                // Tab goes round inside the dialog, never out to the page behind it.
                expect(stops.filter((stop) => !stop.inDialog).map((stop) => stop.where)).toEqual([]);
                expect(await lowContrast(page, 'dialog[open]')).toEqual([]);
                expect(await axeViolations(page)).toEqual([]);
                await context.close();
            });
        }
    }

    /** A page of the owner's in a window of `size`, with a walk of its own called Lake. */
    async function ownWalk(browser: Browser, baseURL: string, size: { width: number; height: number }) {
        const context = await browser.newContext({
            baseURL,
            storageState: state!,
            reducedMotion: 'reduce',
            viewport: size,
        });
        const page = await context.newPage();
        const own = randomUUID();
        await page.goto('/404');
        await seedTrip(page, own, 'Lake', routeFrom(START, 39));
        await page.goto(`/turer/${own}`);
        await tripShown(page);
        const at = (id: string) => page.getByTestId(id);
        /** Press it with the keyboard. */
        const press = async (button: Locator) => {
            await button.focus();
            await button.press('Enter');
        };
        return { context, page, own, at, press };
    }

    test('with the keyboard alone: the text and the places of a walk, and what others get to see of it', async ({
        browser,
        baseURL,
    }) => {
        needDatabase();
        const { context, page, own, at, press } = await ownWalk(browser, baseURL!, { width: 1280, height: 800 });

        // A save that fails gives the button back, and the title of the page is the name that was saved.
        await expect(page).toHaveTitle('Lake · TurLink');
        await press(at('write-walk'));
        await at('walk-name').fill('Over the ridge');
        await judge(page, 'writing about a walk', { dialog: true });
        const url = `**/account/trips/${own}`;
        await page.route(url, (route) => (route.request().method() === 'PATCH' ? route.abort() : route.fallback()));
        await press(at('save-walk'));
        await expect(at('walk-text').getByRole('alert')).toBeVisible();
        await expect(at('save-walk')).toBeFocused();
        await page.unroute(url);
        await page.keyboard.press('Enter');
        await expect(at('write-walk')).toBeFocused();
        await expect(page).toHaveTitle('Over the ridge · TurLink');

        // A place: put down, removed and brought back.
        await press(at('add-place'));
        await press(at('kind-water'));
        await expect(page.locator('.map-host[data-placing]')).toBeVisible();
        await press(at('place-done'));
        const place = at('trip-story').getByRole('listitem').locator('.walk-point');
        await expect(place).toBeFocused();
        await press(at('manage-water'));
        await at('place-form').locator('input[maxlength]').fill('Kilden');
        await press(at('update-place'));
        await expect(place).toHaveAccessibleName(/^Vann: Kilden/);
        await press(at('manage-water'));
        await press(at('remove-place'));
        await expect(at('undo-place')).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(place).toBeFocused();

        // The preview of what others see, and the way back to the button that showed it.
        await press(at('trip-share'));
        await expect(at('share-make')).toBeVisible();
        await press(at('share-preview'));
        await expect(at('preview-back')).toBeFocused();
        await tripShown(page);
        await page.keyboard.press('Enter');
        await expect(at('share-preview')).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(at('trip-share')).toBeFocused();
        await context.close();
    });

    test('with the keyboard alone: a point of a walk is moved, a part is cut and the draft is saved', async ({
        browser,
        baseURL,
    }) => {
        needDatabase();
        const { context, page, own, at, press } = await ownWalk(browser, baseURL!, { width: 1280, height: 800 });
        const read = async () => (await (await page.request.get('/account/trips/' + own)).json()).track;
        const before = await read();
        const tool = (key: string) => page.locator(`[data-edit="${key}"]`);
        const point = at('fix-selection');

        // The file of the editor is lost once. The page keeps its main part and a heading, and has a way to try again.
        const chunk = /\/assets\/WalkCorrection[^/]*\.js/;
        await page.route(chunk, (route) => route.abort());
        await press(at('correct-walk'));
        await expect(page.getByRole('main').getByRole('alert')).toHaveText(t('trip.page.failed'));
        await expect(page.getByRole('heading', { level: 1, name: t('trip.page.correct') })).toBeFocused();
        await page.unroute(chunk);
        await press(at('editor-retry'));
        await tripShown(page);
        await expect(page.locator('#gpx-trip-title')).toBeFocused();

        // A point of the profile, moved with the keys and with the buttons for who cannot drag.
        await plot(page).focus();
        for (const key of ['ArrowRight', 'ArrowRight', 'Enter']) await page.keyboard.press(key);
        await expect(point).toHaveAttribute('role', 'group');
        await expect(point).toHaveAccessibleName(/^Punkt \d+ av 40$/);
        await expect(point).toHaveAccessibleDescription(t('walk.edit.keys'));
        await judge(page, 'a point of a walk', { fewest: 15 });
        await point.focus();
        await page.keyboard.press('Shift+ArrowUp');
        await expect(at('walk-said')).toContainText('10 m nord');
        await expect(point).toBeFocused();
        await press(tool('nudge-east'));
        await expect(at('walk-said')).toContainText('1 m øst');
        await expect(tool('nudge-east')).toBeFocused();
        await point.focus();
        await page.keyboard.press('Delete');
        await expect(point).toHaveAccessibleName(/ av 39$/);
        await expect(point).toBeFocused();

        // A cut, with sliders that say where on the walk they are, and the reason "Save" waits.
        await press(at('fix-trim'));
        await at('fix-last').focus();
        await page.keyboard.press('ArrowLeft');
        await expect(at('fix-last')).toHaveAttribute('aria-valuetext', /m$/);
        await expect(at('fix-save')).toBeDisabled();
        await expect(at('fix-save')).toHaveAccessibleDescription(t('walk.edit.apply_first'));
        await judge(page, 'a cut of a walk', { fewest: 15 });
        await press(at('fix-apply'));
        await expect(at('fix-trim')).toBeFocused();
        for (const points of [39, 40]) {
            await press(tool('undo'));
            await expect(page.locator('.walk-stat')).toContainText(String(points));
            await expect(tool('undo')).toBeFocused();
        }
        // The two presses that moved the point are one step, and the last of them: nothing is left to undo.
        await page.keyboard.press('Enter');
        await expect(tool('redo')).toBeFocused();
        await expect(at('fix-save')).toBeDisabled();
        await press(tool('redo'));

        // Saved: the page of the walk is back, and so is the button the editor was opened with.
        await press(at('fix-save'));
        await expect(at('walk-correction')).toHaveCount(0);
        await expect(at('correct-walk')).toBeFocused({ timeout: 15_000 });
        await expect(at('editor-status')).toHaveText(t('trip.page.saved'));
        const after = await read();
        expect(after.count).toBe(40);
        const moved = before.lat.findIndex((lat: number, i: number) => lat !== after.lat[i]);
        const where = (track: typeof after) => ({ lat: track.lat[moved], lon: track.lon[moved] });
        expect(metres(where(before), where(after))).toBeCloseTo(10, 0);
        await context.close();
    });

    for (const [width, height] of [
        [320, 256],
        [390, 664],
    ] as const)
        test(`at ${width}x${height}, neither the bar of a place nor the one of the correction hides what has the focus`, async ({
            browser,
            baseURL,
        }) => {
            needDatabase();
            const { context, page, at, press } = await ownWalk(browser, baseURL!, { width, height });
            await press(at('walk-export'));
            await expect(at('route-files')).toBeVisible();
            expect(await sideways(page, 'dialog[open]')).toEqual([]);
            await page.keyboard.press('Escape');
            await press(at('add-place'));
            await press(at('kind-water'));
            await expect(at('placing-place')).toBeVisible();
            await neverHidden(page, 'placing');
            await page.keyboard.press('Escape');
            await expect(at('placing-place')).toHaveCount(0);
            await press(at('correct-walk'));
            await expect(at('fix-trim')).toBeVisible();
            await tripShown(page);
            await neverHidden(page, 'correcting');
            await context.close();
        });

    test('on a small window, the pinned button never hides what the keyboard has come to in the sheet', async ({
        browser,
        baseURL,
    }) => {
        needDatabase();
        for (const size of [
            { width: 320, height: 256 },
            { width: 320, height: 640 },
            { width: 1280, height: 800 },
        ]) {
            const { context, page, at } = await ownWalk(browser, baseURL!, size);
            await at('trip-share').click();
            await expect(at('share-make')).toBeVisible();
            for (const id of ['share-expiry', 'share-hide', 'share-gpx', 'share-preview', 'share-make'])
                await reach(page, `[data-testid="${id}"]`);
            for (const id of ['share-preview', 'share-gpx', 'share-hide', 'share-expiry'])
                await reach(page, `[data-testid="${id}"]`, { back: true });
            await context.close();
        }
    });

    // The mark, language and theme controls and trip actions each have a 44 px target on a phone.
    test('on a phone, both pages keep every stop at 44 px and nothing wider than the screen', async ({
        browser,
        baseURL,
    }) => {
        needDatabase();
        for (const [path, context] of [
            [
                `/turer/${uuid}`,
                await browser.newContext({
                    baseURL,
                    storageState: state!,
                    viewport: { width: 390, height: 800 },
                    extraHTTPHeaders: { 'X-Forwarded-For': '198.51.100.67' },
                }),
            ],
            [
                `/t/${code}`,
                await browser.newContext({
                    baseURL,
                    viewport: { width: 390, height: 800 },
                    extraHTTPHeaders: { 'X-Forwarded-For': '198.51.100.67' },
                }),
            ],
        ] as const) {
            const page = await context.newPage();
            await page.goto(path);
            await tripShown(page);
            const stops = await tabThrough(page, { from: 'top' });
            expect(stops.length).toBeGreaterThan(3);
            // The map's credits on a phone are a `summary`, which Playwright's naming cannot read, as on `/kart`
            // (`accessibility.spec.ts`): its name is read from the element.
            expect(
                faults(stops).filter((fault) => fault !== 'summary (maplibregl-ctrl-attrib-button) has no name'),
                path,
            ).toEqual([]);
            await expect(page.locator('.maplibregl-ctrl-attrib-button')).toHaveAccessibleName('Kartdata');
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), path).toBe(
                true,
            );
            await context.close();
        }
    });
});

test('a failed note survives a reload and a successful retry returns to the same sharing choices', async ({ page }) => {
    needDatabase();
    await page.setViewportSize({ width: 360, height: 720 });
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Ridge', routeFrom(START));
    await page.goto('/turer/' + uuid);
    await tripShown(page);
    const path = '**/account/trips/' + uuid;
    await page.route(path, (route) => (route.request().method() === 'PATCH' ? route.abort() : route.continue()));
    await page.getByTestId('write-walk').click();
    await page.getByTestId('walk-name').fill('Evening walk');
    await page.getByTestId('walk-description').fill('Stop at the spring.');
    await page.getByTestId('save-walk').click();
    await expect(page.getByTestId('walk-text')).toContainText(t('trip.page.draft_note'));
    await page.unroute(path);
    await page.reload();
    await expect(page.getByTestId('write-walk')).toContainText(t('trip.page.draft'));
    await expect(page.locator('#gpx-trip-title')).toHaveText('Ridge');
    await page.getByTestId('trip-share').click();
    await page.getByTestId('share-gpx').check();
    await page.getByTestId('improve-walk').click();
    await page.getByTestId('write-walk').click();
    await expect(page.getByTestId('walk-description')).toHaveValue('Stop at the spring.');
    await page.setViewportSize({ width: 360, height: 430 });
    await page.getByTestId('save-walk').click();
    await expect(page.getByTestId('share-gpx')).toBeVisible();
    await expect(page.getByTestId('share-gpx')).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(page.locator('#gpx-trip-title')).toHaveText('Evening walk');
    await expect(page.getByTestId('trip-story')).toContainText('Stop at the spring.');
    await page.reload();
    await expect(page.getByTestId('write-walk')).toContainText(t('trip.page.write'));
    await expect(page.getByTestId('trip-story')).toContainText('Stop at the spring.');
});

for (const width of [360, 390, 1280]) {
    test.describe('placing ' + width, () => {
        test.use({ hasTouch: width === 390 });
        test(`parking at ${width} takes three presses, stays private at the start and can be edited and restored`, async ({
            page,
        }) => {
            needDatabase();
            await page.setViewportSize({ width, height: 820 });
            await register(page, t);
            const uuid = randomUUID();
            await seedTrip(page, uuid, 'Lake', routeFrom(START));
            await page.goto('/turer/' + uuid);
            await tripShown(page);
            const press = async (id: string) => {
                const button = page.getByTestId(id);
                if (width === 1280) {
                    await button.focus();
                    await button.press('Enter');
                } else if (width === 390) await button.tap();
                else await button.click();
            };
            await press('add-place');
            await press('kind-parking');
            await expect(page.locator('.map-host[data-placing]')).toBeVisible();
            await expect(page.getByTestId('placing-place').getByRole('checkbox')).not.toBeChecked();
            await press('place-done');
            await expect(page.getByTestId('manage-parking')).toBeVisible();
            await expect(page.locator('[data-stop]')).toHaveCount(1);
            const read = async () => (await page.request.get('/account/trips/' + uuid + '?preview_m=200')).json();
            expect((await read()).places).toBeUndefined();
            await press('manage-parking');
            await page.getByTestId('place-form').locator('input[maxlength]').fill('West gate');
            await page.getByTestId('place-form').locator('textarea').fill('Gravel road');
            await page.getByTestId('place-form').getByRole('checkbox').last().check();
            await press('update-place');
            await expect(page.getByTestId('trip-story')).toContainText('West gate');
            expect((await read()).places[0].note).toBe('Gravel road');
            await press('manage-parking');
            await press('move-place');
            await expect(page.locator('.map-host[data-placing]')).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(page.locator('.map-host[data-placing]')).toHaveCount(0);
            // Opening the details of a saved place while positioning another one releases the map.
            if (width === 1280) {
                await press('add-place');
                await press('kind-toilet');
                await expect(page.locator('.map-host[data-placing]')).toBeVisible();
            }
            await press('manage-parking');
            await expect(page.locator('.map-host[data-placing]')).toHaveCount(0);
            await press('remove-place');
            await expect(page.getByTestId('manage-parking')).toHaveCount(0);
            await press('undo-place');
            await expect(page.getByTestId('trip-story')).toContainText('West gate');
            await expect(page.locator('[data-stop]')).toHaveCount(1);
            expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true);
        });
    });
}

test('a hidden zone blocks a parking place before the request leaves this browser', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Park', routeFrom(START));
    await page.goto('/turer/' + uuid);
    await tripShown(page);
    await hideStart(page);
    let writes = 0;
    page.on('request', (r) => {
        if (r.url().includes('/places/')) writes++;
    });
    await page.getByTestId('add-place').click();
    await page.getByTestId('kind-parking').click();
    await page.getByTestId('place-done').click();
    await expect(page.getByTestId('placing-place')).toContainText(t('trip.page.zone'));
    expect(writes).toBe(0);
});

test('saved corrections recheck a hidden zone added after staging a parking place', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Park', routeFrom(START));
    await page.goto('/turer/' + uuid + '#edit');
    await tripShown(page);
    const url = '/account/trips/' + uuid;
    const writes: string[] = [];
    page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== 'GET' && path.startsWith(url)) writes.push(path);
    });
    await page.getByTestId('add-place').click();
    await page.getByTestId('kind-parking').click();
    // Place the marker just inside the zone we will add. Opening the picker keeps the current camera.
    await mapStill(page);
    const target = await inViewer(
        page,
        (viewer, start) => {
            const map = viewer.getMap();
            const box = map.getCanvas().getBoundingClientRect();
            const point = map.project([start.lon, start.lat + 0.001]);
            return { x: box.left + point.x, y: box.top + point.y };
        },
        START,
    );
    await page.mouse.click(target.x, target.y);
    const parking = page.getByTestId('manage-parking');
    const save = page.getByTestId('fix-save');
    await expect(parking).toBeVisible();
    await expect(save).toBeEnabled();

    await hideStart(page);
    await save.click();
    await expect(page.getByTestId('walk-correction').getByRole('alert')).toHaveText(t('trip.page.zone'));
    await expect(parking).toBeVisible();
    await expect(save).toBeEnabled();
    expect(writes).toEqual([]);
    expect((await (await page.request.get(url)).json()).places ?? []).toEqual([]);
});

test('saved corrections disable save when the title and description return to their original values', async ({
    page,
}) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Lake', routeFrom(START));
    await page.goto('/turer/' + uuid + '#edit');
    await tripShown(page);
    const save = page.getByTestId('fix-save');
    const details = async (title: string, description: string) => {
        await page.getByTestId('write-walk').click();
        await page.getByTestId('walk-name').fill(title);
        await page.getByTestId('walk-description').fill(description);
        await page.getByTestId('apply-text').click();
        await expect(page.getByTestId('walk-text')).toBeHidden();
    };
    await details('Around the lake', 'Follow the shore.');
    await expect(save).toBeEnabled();
    // Typing back the originals keeps both edits in history, but leaves nothing to save or discard.
    await details('Lake', '');
    await expect(page.locator('[data-edit="undo"]')).toBeEnabled();
    await expect(save).toBeDisabled();
    await page.getByTestId('fix-close').click();
    await expect(page.getByTestId('walk-correction')).toHaveCount(0);
    await expect(page.locator('#gpx-trip-title')).toHaveText('Lake');
});

test('saved corrections refuse an incomplete line before accepting point indices', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Lake', routeFrom(START, 39));
    await page.route('**/corrections?editor=1', async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        json.trip.totals.point_count++;
        await route.fulfill({ response, json });
    });
    await page.goto('/turer/' + uuid + '#edit');
    await expect(page.getByTestId('walk-correction').getByRole('alert')).toHaveText(t('trip.page.failed'));
    await expect(page.getByTestId('fix-save')).toHaveCount(0);
});

test('saved corrections drag one visible sample directly in Select and save only that point', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Lake', routeFrom(START, 10));
    const read = async () =>
        (await (await page.request.get('/account/trips/' + uuid + '/corrections?editor=1')).json()).track;
    const original = await read();
    await page.goto('/turer/' + uuid + '#edit');
    await tripShown(page);
    await mapStill(page);
    const grab = await inViewer(
        page,
        (v, point) => {
            const map = v.getMap();
            map.jumpTo({ center: point, zoom: 16 });
            const canvas = map.getCanvas();
            const box = canvas.getBoundingClientRect();
            const p = map.project(point);
            const { lng, lat } = map.unproject([p.x + 64, p.y + 14]);
            return { x: box.left + p.x, y: box.top + p.y, lon: lng, lat };
        },
        [original.lon[5], original.lat[5]],
    );
    await mapStill(page);
    const save = page.getByTestId('fix-save');
    await expect(save).toBeDisabled();
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    await page.mouse.move(grab.x + 64, grab.y + 14, { steps: 6 });
    await page.mouse.up();
    await expect(save).toBeEnabled({ timeout: 5000 });
    await expect(page.getByTestId('fix-selection')).toBeVisible();
    await page.locator('[data-edit="undo"]').click();
    await expect(save).toBeDisabled();
    await page.locator('[data-edit="redo"]').click();
    await expect(save).toBeEnabled();
    expect(await read()).toEqual(original);
    await save.click();
    await expect(page.getByTestId('walk-correction')).toHaveCount(0);
    const after = await read();
    expect(metres(grab, { lon: after.lon[5], lat: after.lat[5] })).toBeLessThan(2);
    original.lon[5] = after.lon[5];
    original.lat[5] = after.lat[5];
    expect(after).toEqual(original);
});

test('saved corrections keep long labels in view and refuse a stale box selection', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Lake', routeFrom(START, 39));
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/es/turer/' + uuid + '#edit');
    await tripShown(page);
    await expect.soft(page.getByTestId('fix-trim')).toBeInViewport({ ratio: 1, timeout: 1500 });
    await page.setViewportSize({ width: 667, height: 375 });
    await page.reload();
    await tripShown(page);
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const toggle = page.locator('[data-graph=toggle]');
    await toggle.click();
    await expect(page.locator('[data-graph=slider]')).toBeVisible();
    const chart = page.locator('[data-graphs=chart]');
    expect(await chart.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(
        true,
    );
    await toggle.click();
    await expect(page.getByTestId('fix-save')).toBeDisabled();
    const tabs = page.locator('.chart .tabs');
    expect.soft(await tabs.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

    const middle = await inViewer(page, (v) => {
        const map = v.getMap();
        const [west, south, , north] = v.getBounds();
        const point = map.project([west, (south + north) / 2]);
        const box = map.getCanvas().getBoundingClientRect();
        return { x: box.left + point.x, y: box.top + point.y };
    });
    await page.mouse.move(middle.x - 28, middle.y - 12);
    await page.mouse.down();
    await page.mouse.move(middle.x + 28, middle.y + 12, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByTestId('fix-selection')).toBeVisible();
    const more = page.locator('[data-edit="more"]');
    if ((await more.getAttribute('aria-expanded')) === 'false') await more.click();
    await page.locator('[data-edit="delete-selected"]').click({ timeout: 5000 });
    const save = page.getByTestId('fix-save');
    await expect(save).toBeEnabled();
    await page.route('**/corrections', (route) => route.fulfill({ status: 412, json: {} }), { times: 1 });
    await save.click();
    await expect(page.getByTestId('walk-correction').getByRole('alert')).toHaveText(t('trip.page.stale', 'es'));
    await expect(save).toBeDisabled();
});

test('a correction opened on desktop keeps its tools clear of the map credits after resizing', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Lake', routeFrom(START, 39));
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto('/turer/' + uuid + '#edit');
    await tripShown(page);
    await expect(page.locator('.drawing-dock')).toBeVisible();
    await expect(page.locator('.kart3d-credits')).toBeVisible();
    for (const width of [1024, 660, 375, 320]) {
        await page.setViewportSize({ width, height: 667 });
        await expect
            .poll(
                () =>
                    page.locator('.map-host').evaluate((host) => {
                        const dock = host.querySelector('.drawing-dock')!.getBoundingClientRect();
                        const credits = host.querySelector('.kart3d-credits')!.getBoundingClientRect();
                        const tools = host.querySelector('.point-dock')!.getBoundingClientRect();
                        return dock.bottom <= credits.top && (tools.bottom <= dock.top || tools.right <= dock.left);
                    }),
                String(width),
            )
            .toBe(true);
    }
});

test('switching languages in a walk correction keeps the draft and its undo history', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Lake', routeFrom(START, 39));
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/turer/' + uuid + '#edit');
    await tripShown(page);
    await plot(page).click();
    await expect(page.getByTestId('fix-selection')).toBeVisible();
    const more = page.locator('[data-edit="more"]');
    if ((await more.getAttribute('aria-expanded')) === 'false') await more.click();
    await page.locator('[data-edit="delete"]').click();
    const undo = page.locator('[data-edit="undo"]');
    const save = page.getByTestId('fix-save');
    await expect(save).toBeEnabled();
    await expect(page.locator('.toolbar [data-theme-switch]')).toBeVisible();
    await page.locator('.toolbar .lang > summary').click();
    await page.locator('.toolbar a[hreflang="en"]').click();
    await expect(page).toHaveURL('/en/turer/' + uuid + '#edit');
    await expect(save).toHaveText(t('walk.edit.save', 'en'));
    await expect(save).toBeEnabled();
    await expect(undo).toHaveAccessibleName(t('gpx.edit.undo', 'en'));
    await undo.click();
    await expect(save).toBeDisabled();
});

for (const width of [390, 844, 1280]) {
    test.describe('saved corrections ' + width, () => {
        test.use({ hasTouch: width !== 1280, viewport: { width, height: width === 844 ? 390 : 820 } });

        /** Exercise the phone's touch targets and the desktop's keyboard path. */
        const press = (button: Locator) => (width !== 1280 ? button.tap() : button.press('Enter'));

        test('the map pencil opens the editor directly, with a reversible preview and a discard guard', async ({
            page,
        }) => {
            needDatabase();
            await register(page, t);
            const uuid = randomUUID();
            await seedTrip(page, uuid, 'Lake', routeFrom(START, 39));
            const url = '/account/trips/' + uuid;
            const read = async () => (await (await page.request.get(url)).json()).track;
            const original = await read();
            await page.goto('/turer/' + uuid + '#edit');
            const editor = page.getByTestId('walk-correction');
            const panel = page.getByTestId('walk-panel');
            const remaining = (count: number) =>
                expect(panel.locator('.walk-stat')).toContainText(
                    t('trip.page.survive').replace('{count}', String(count)),
                );
            const save = page.getByTestId('fix-save');
            const tool = (key: string) => page.locator(`[data-edit="${key}"]`);
            await expect(editor).toBeVisible();
            await expect(page.getByTestId('trip-share')).toHaveCount(0);
            await expect(page.getByTestId('walk-actions')).toHaveCount(0);
            await expect(tool('dock')).toBeVisible();
            await expect(tool('tool-select')).toHaveAttribute('aria-pressed', 'true');
            await expect(tool('dock').locator('[data-edit^="tool-"]')).toHaveCount(2);
            await expect(save).toBeDisabled();
            await expect(tool('undo')).toBeDisabled();
            await expect(tool('redo')).toBeDisabled();
            await tripShown(page);
            await expect(page).toHaveURL('/turer/' + uuid + '#edit');
            await expect(editor.getByTestId('gpx-smooth-note')).toHaveCount(0);

            // A northbound walk must fit above the tool dock, including its very first fix.
            const foot = await inViewer(page, (v) => {
                const map = v.getMap();
                const [west, south] = v.getBounds();
                return map.getContainer().getBoundingClientRect().top + map.project([west, south]).y;
            });
            expect(foot + 8).toBeLessThan((await tool('dock').boundingBox())!.y);
            const marker = page.locator('.dock-selection');
            expect((await marker.boundingBox())!.width).toBeCloseTo(
                (await tool('tool-select').boundingBox())!.width,
                0,
            );
            await expect(editor).not.toContainText('gpx.');

            // Pick a point on the profile, then remove it with the same map tools as in the GPX editor.
            if (width !== 1280) await plot(page).tap();
            else await plot(page).click();
            await expect(page.getByTestId('fix-selection')).toBeVisible();
            if ((await tool('more').getAttribute('aria-expanded')) === 'false') await press(tool('more'));
            await press(tool('delete'));
            await remaining(39);
            await expect(panel).toContainText(t('walk.edit.preview'));
            await expect(save).toBeEnabled();
            await press(tool('undo'));
            await expect(panel.locator('.walk-stat')).toContainText(t('gpx.trip.points').replace('{count}', '40'));
            await expect(save).toBeDisabled();
            await press(tool('redo'));
            await expect(save).toBeEnabled();
            await remaining(39);

            // A second cut uses the visible points of the preview. Undo keeps the first edit.
            await press(page.getByTestId('fix-remove'));
            await expect(editor).toHaveAttribute('data-cut', 'middle');
            await page.getByTestId('fix-last').press('ArrowRight');
            await expect.soft(save).toBeDisabled({ timeout: 1000 });
            if (width === 1280) {
                await tool('tool-select').focus();
                await page.keyboard.press('Delete');
            } else await press(page.getByTestId('fix-apply'));
            await remaining(37);
            await press(tool('undo'));
            await remaining(39);
            expect(await read()).toEqual(original);

            await press(page.getByTestId('fix-close'));
            const dialog = page.getByRole('dialog', { name: t('walk.edit.discard_question') });
            await expect(dialog).toBeVisible();
            await press(dialog.getByRole('button', { name: t('walk.edit.stay') }));
            await expect(dialog).toBeHidden();
            await expect(save).toBeEnabled();
            await press(page.getByTestId('fix-close'));
            await press(page.getByTestId('fix-discard'));
            await expect(editor).toHaveCount(0);
            await tripShown(page);
            expect(await read()).toEqual(original);
            // Reloading a finished review should not open the editor again.
            await expect(page).toHaveURL('/turer/' + uuid);
        });

        test('title, description and a toilet stay in the draft through undo and save with a cut', async ({
            page,
            browserName,
        }) => {
            needDatabase();
            await register(page, t);
            const uuid = randomUUID();
            await seedTrip(page, uuid, 'Lake', routeFrom(START, 39));
            const read = async () => await (await page.request.get('/account/trips/' + uuid)).json();
            const action = (id: string) => press(page.getByTestId(id));
            await page.goto('/turer/' + uuid + '#edit');
            await tripShown(page);
            await action('write-walk');
            await page.getByTestId('walk-name').fill('Around the lake');
            await page.getByTestId('walk-description').fill('Follow the shore.');
            await action('apply-text');
            await press(page.locator('[data-map="host"] [data-edit="add-place"]'));
            await action('kind-toilet');
            const target = await placementTarget(page, 0.4);
            const pressMap = ({ x, y }: typeof target) =>
                width === 1280 ? page.mouse.click(x, y) : page.touchscreen.tap(x, y);
            await pressMap(target);
            await expect(page.getByTestId('manage-toilet')).toBeVisible();
            await press(page.locator('[data-edit="undo"]'));
            await expect(page.getByTestId('manage-toilet')).toHaveCount(0);
            await press(page.locator('[data-edit="redo"]'));
            await expect(page.getByTestId('manage-toilet')).toBeVisible();
            // Undo and redo update the draft before the map worker repaints the icon.
            const iconReady = () =>
                expect
                    .poll(() =>
                        inViewer(
                            page,
                            (v) => v.getMap().queryRenderedFeatures({ layers: ['trip-waypoints-circle'] }).length,
                        ),
                    )
                    .toBeGreaterThan(0);
            const note = page.getByTestId('place-form').locator('textarea');
            await expect(page.locator('[data-edit="tool-select"]')).toHaveAttribute('aria-pressed', 'true');
            await iconReady();
            await pressMap(await placementTarget(page, 0.4));
            await expect(note).toHaveValue('');
            const text = 'Open in summer.';
            await note.fill(text);
            await action('update-place');
            await expect(note).toBeHidden();
            const row = page.getByTestId('manage-toilet');
            await expect(row).toContainText(text);
            await press(page.locator('[data-edit="undo"]'));
            await expect(row).not.toContainText(text);
            await press(page.locator('[data-edit="redo"]'));
            await expect(row).toContainText(text);
            const move = page.locator('[data-edit="tool-translate"]');
            await expect(move).toHaveAccessibleName(t('gpx.edit.tool.translate'));
            await press(move);
            await expect(page.locator('[data-edit="route-menu"]')).toHaveCount(0);
            // Drag a saved-walk place independently, through the same interaction as a local file.
            await expect(move).toHaveAttribute('aria-pressed', 'true');
            await iconReady();
            const source = await placementTarget(page, 0.4);
            const moved = await placementTarget(page, 0.56);
            const location = () =>
                inViewer(page, (v) => {
                    const [lon, lat] = v.getMap().getSource('trip-waypoints').serialize().data.features[0]
                        .geometry.coordinates;
                    return { lat, lon };
                });
            if (width === 390 && browserName === 'chromium') await touchDrag(page, source, { x: moved.x - source.x });
            else {
                await page.mouse.move(source.x, source.y);
                await page.mouse.down();
                await page.mouse.move(moved.x, moved.y, { steps: 6 });
                await page.mouse.up();
            }
            await expect.poll(async () => metres(moved, await location())).toBeLessThan(2);
            await press(page.locator('[data-edit="undo"]'));
            await expect.poll(async () => metres(target, await location())).toBeLessThan(2);
            await press(page.locator('[data-edit="redo"]'));
            await expect.poll(async () => metres(moved, await location())).toBeLessThan(2);
            const before = await read();
            expect(before.trip.name).toBe('Lake');
            expect(before.places ?? []).toEqual([]);
            await action('fix-trim');
            await page.getByTestId('fix-first').press('ArrowRight');
            await action('fix-apply');
            await expect(page.getByTestId('fix-save')).toBeEnabled();
            await action('fix-save');
            await expect(page.getByTestId('walk-correction')).toHaveCount(0);
            const after = await read();
            expect(after.trip.name).toBe('Around the lake');
            expect(after.description).toBe('Follow the shore.');
            expect(after.places).toMatchObject([{ kind: 'toilet', note: text }]);
            expect(metres(moved, after.places[0])).toBeLessThan(2);
            expect(after.track.lat).toEqual(before.track.lat.slice(1));
            await action('correct-walk');
            await expect(page.getByTestId('manage-toilet')).toBeVisible();
            await expect.poll(async () => metres(moved, await location())).toBeLessThan(2);
            await action('manage-toilet');
            await expect(note).toHaveValue(text);
            await page.keyboard.press('Escape');
            await expect(note).toBeHidden();
            await action('write-walk');
            await expect(page.getByTestId('walk-name')).toHaveValue('Around the lake');
            await expect(page.getByTestId('walk-description')).toHaveValue('Follow the shore.');
        });

        test('the owner can retry a cut, undo a saved correction after reload and remove a GPS error', async ({
            page,
        }) => {
            needDatabase();
            await register(page, t);
            const uuid = randomUUID();
            const route = routeFrom(START, 39);
            route[19]!.lon += 0.04;
            await seedTrip(page, uuid, 'Lake', route);
            const url = '/account/trips/' + uuid;
            const read = async () => (await (await page.request.get(url)).json()).track;
            const original = await read();
            const action = (id: string) => press(page.getByTestId(id));
            const editor = page.getByTestId('walk-correction');
            const save = page.getByTestId('fix-save');
            await page.goto('/turer/' + uuid);
            await tripShown(page);
            await expect(page.getByTestId('correct-walk').locator('svg > *').first()).toBeAttached();
            await action('correct-walk');
            await expect(editor).toBeVisible();
            await tripShown(page);
            const firstLat = () =>
                inViewer(
                    page,
                    (v) =>
                        v.getMap().getSource('kart3d-route').serialize().data.features[0].geometry.coordinates[0][0][1],
                );
            await expect.poll(firstLat).toBeCloseTo(route[0]!.lat, 5);
            await action('fix-trim');
            await expect(editor).toHaveAttribute('data-cut', 'ends');
            await expect(page.getByTestId('fix-apply')).toBeDisabled();
            await page.getByTestId('fix-first').press('ArrowRight');
            const preview = () =>
                inViewer(page, (v) => {
                    const map = v.getMap();
                    const data = map.getSource('trip-trim')?.serialize().data.features;
                    return {
                        hidden: map.getLayoutProperty('kart3d-route-line', 'visibility') === 'none',
                        cut:
                            data?.find((f: { properties: { part: string } }) => f.properties.part === 'cut')?.geometry
                                .coordinates.length ?? 0,
                    };
                });
            await expect.poll(preview).toEqual({ hidden: true, cut: 1 });
            await expect(save).toBeDisabled();
            await action('fix-apply');
            await expect.poll(preview).toEqual({ hidden: false, cut: 0 });
            await expect(save).toBeEnabled();
            await expect.poll(firstLat).toBeCloseTo(route[1]!.lat, 5);
            expect(await read()).toEqual(original);

            // A failed save leaves the same draft ready for retry. Only the retry changes the recording.
            await page.route('**' + url + '/corrections', (r) => r.fulfill({ status: 503, json: {} }), { times: 1 });
            await action('fix-save');
            await expect(editor.getByRole('alert')).toHaveText(t('trip.page.failed_edit'));
            await expect(save).toBeEnabled();
            expect(await read()).toEqual(original);
            await action('fix-save');
            await expect(editor).toHaveCount(0);
            expect((await read()).t).toEqual(original.t.slice(1));
            await page.reload();
            await tripShown(page);
            await action('correct-walk');
            await action('fix-undo');
            await expect(editor).toHaveCount(0);
            expect(await read()).toEqual(original);
            await tripShown(page);
            await action('correct-walk');
            await expect(page.getByTestId('fix-spikes')).toContainText('1');
            await action('fix-spikes');
            await expect(save).toBeDisabled();
            await action('fix-errors');
            await expect(page.getByTestId('fix-spikes')).toContainText('0');
            await expect(save).toBeEnabled();
            expect(await read()).toEqual(original);
            await action('fix-save');
            await expect(editor).toHaveCount(0);
            expect((await read()).t).toEqual([...original.t.slice(0, 19), ...original.t.slice(20)]);
        });
    });
}

test('owner export includes stops and offers the uncut original only after a correction', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    const line = routeFrom(START, 20);
    await seedTrip(page, uuid, 'Lake', line);
    const url = '/account/trips/' + uuid;
    const headers = { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' };
    const store = await page.request.put(url + '/places/' + randomUUID(), {
        headers,
        data: { kind: 'water', ...line[9], name: 'Spring', note: 'Below the bridge' },
    });
    expect(store.status()).toBe(200);
    const { revision } = await (await page.request.get(url + '/corrections')).json();
    const cut = await page.request.post(url + '/corrections', {
        headers,
        data: { action: 'trim', revision, first: 2, last: 15 },
    });
    expect(cut.status()).toBe(200);
    await page.goto('/turer/' + uuid);
    await tripShown(page);
    await page.getByTestId('walk-export').click();
    const file = async (key: string) => {
        const [download] = await Promise.all([
            page.waitForEvent('download'),
            page.locator('[data-export="' + key + '"]').click(),
        ]);
        return readFileSync((await download.path())!, 'utf8');
    };
    const gpx = await file('walk-gpx');
    expect(gpx.match(/<trkpt /g)).toHaveLength(14);
    expect(gpx).toContain('<desc>Below the bridge</desc>');
    await page.locator('[data-export="recorded"]').click();
    const geo = JSON.parse(await file('walk-json'));
    expect(geo.features[0].geometry.coordinates).toHaveLength(21);
    expect(geo.features[1].properties.name).toBe('Spring');
    expect((await file('walk-gpx')).match(/<trkpt /g)).toHaveLength(21);
    expect(await file('svg')).not.toContain('Below the bridge');
});

test('one measured pause can be added once or dismissed for this walk', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const places = routeFrom(START, 16);
    places.splice(8, 0, ...Array.from({ length: 33 }, () => places[7]!));
    for (const take of [false, true]) {
        const uuid = randomUUID();
        await seedTrip(page, uuid, 'Pond', places);
        await page.goto('/turer/' + uuid);
        await tripShown(page);
        await expect(page.getByTestId('walk-hint')).toContainText('5 min');
        expect((await (await page.request.get('/account/trips/' + uuid)).json()).places).toBeUndefined();
        await page.getByTestId(take ? 'accept-hint' : 'dismiss-hint').press('Enter');
        await expect(page.getByTestId('walk-hint')).toHaveCount(0);
        if (take) await expect(page.getByTestId('trip-story')).toContainText('5 min');
        // The suggestion goes, and the keyboard goes on from the place, or from where one is added.
        await expect(take ? page.locator('.walk-point') : page.getByTestId('add-place')).toBeFocused();
        await page.reload();
        await tripShown(page);
        await expect(page.getByTestId('add-place')).toBeVisible();
        await expect(page.getByTestId('walk-hint')).toHaveCount(0);
        const result = await (await page.request.get('/account/trips/' + uuid)).json();
        expect(result.places ?? []).toHaveLength(take ? 1 : 0);
    }
});

test('a new plan from a corrected walk is independent and carries no recording or private stops', async ({ page }) => {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    const line = routeFrom(START, 20);
    await seedTrip(page, uuid, 'Lake', line);
    const path = '/account/trips/' + uuid;
    const headers = { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' };
    expect(
        (
            await page.request.put(path + '/places/' + randomUUID(), {
                headers,
                data: { kind: 'water', ...line[9], name: 'Spring', only_for_me: true },
            })
        ).status(),
    ).toBe(200);
    const { revision } = await (await page.request.get(path + '/corrections')).json();
    expect(
        (
            await page.request.post(path + '/corrections', {
                headers,
                data: { action: 'trim', revision, first: 2, last: 15 },
            })
        ).status(),
    ).toBe(200);
    const link = await makeLink(page, uuid, { hide_ends_m: 200, gpx: false, expires_in_days: null });
    const read = async (url: string) => (await (await page.request.get(url)).json()).track;
    const original = await read(path);
    const shared = await read('/api/shared/' + link.code);
    expect(original.count).toBe(14);
    expect(shared.count).toBeLessThan(14);
    await page.goto('/turer/' + uuid);
    await tripShown(page);
    await page.getByTestId('walk-export').click();
    await page.locator('[data-export="plan"]').click();
    await expect(page).toHaveURL('/rediger-kart');
    await expect(status(page)).toContainText('14 punkter');
    await expect(page.locator('[data-edit="tools"]')).toBeVisible();
    await plot(page).click();
    await page.locator('[data-edit="delete"]').click();
    await expect(pointCount(page)).toHaveText('13 punkter');
    const [download] = await Promise.all([page.waitForEvent('download'), pressDownload(page)]);
    const text = readFileSync((await download.path())!, 'utf8');
    expect(text.match(/<trkpt /g)).toHaveLength(13);
    expect(text).not.toMatch(/<time>|<extensions|<wpt|Spring/);
    expect(await read(path)).toEqual(original);
    expect(await read('/api/shared/' + link.code)).toEqual(shared);
});
