// The recorder on `/kart` in the BUILT app, in a real browser: a walk over a made-up
// route, played into the page with Playwright's own geolocation, and what comes of it.
//
//   * a guest records: the line on the map grows, the numbers on the bar move, Finish and Save trip keep the walk on the device,
//     the GPX file holds every fix, and the server sees neither the trip nor a question about an account;
//   * a reload in the middle of a walk picks it up again, with the line it had;
//   * the location is asked for on the first press of locate, never when the page loads, and a refusal shows the note;
//   * the guest's fourth trip warns before the oldest goes;
//   * a visitor whose "signed in" hint is stale is a guest again, with one plain question to the server;
//   * a signed-in walk through a hidden zone: the fixes of the zone never leave the browser (not in a request, not in the
//     trip read back), and the trip the server holds is the one the device sent;
//   * a signed-in walk that loses the network syncs when the network comes back;
//   * a walk with a pause is a trip of two segments (the pause is a `new_segment`, and the gap is neither drawn
//     nor counted), the name typed in the finish dialog is the trip's name, Discard leaves no trip on the device or the account
//     (also when the network was away and the delete had to wait), full screen hides the header while a walk goes on and Escape
//     brings it back, Fit frames the walk, and a link out of the page while recording asks first (Stay changes nothing);
//   * the page asks Esri for nothing until the Satellite layer is chosen, and then only Esri's tile host (answered by the
//     shared stub, `stubImagery` in `support.ts`, which refuses every other origin).
//
// It exercises what the unit and component tests cannot: the real IndexedDB, the real WebAssembly module (the GPX file and
// the distances are its), the real `watchPosition` (`geolocation.ts` says what a test's move adds to it), the
// real MapLibre and the real server. The spec makes accounts like
// `account.spec.ts` does (it needs the suite's throwaway database and skips without one) and uses a straight line north of
// the middle of the example trip's box, so no real track or home is in it.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { PASSWORD, register } from './accounts-support';
import { captureWalk, setWeight, START } from './trips-support';
import { administrator } from './administrator';
import { databaseMissing, readMarker } from './database';
import { openHalf } from './follow-support';
import { nextFix, steadyGeolocation, walkingClock } from './geolocation';
import { withoutForecast } from './outings-support';
import {
    ESRI_HOST,
    buildManifest,
    jumpTo,
    lineLength,
    liveLayers,
    liveMapReady,
    logRequests,
    emptyCatalogue,
    mapCentre,
    metres,
    showOwnWalks,
    stubImagery,
    watchForProblems,
    zoneMade,
    type Logged,
    type Place,
} from './support';

// A walk takes real seconds (the recorder keeps one fix in each two), and a map on software WebGL is slow to start.
test.setTimeout(180_000);

/** One step of the route in degrees of latitude: about 67 m, so a walk of fourteen fixes is about 870 m. */
const STEP = 0.0006;
/** The place of the walk's `i`th fix: north from the start, drifting a little east, never twice the same. */
const at = (i: number): Place => ({ lat: START.lat + i * STEP, lon: START.lon + i * 0.0002 });

/** The radius of the hidden zone the tests place: what the placing starts at (`map-zone-radius`). */
const ZONE_RADIUS_M = 300;

/** A coordinate cut off (not rounded) after three decimals: the cell of about a hundred metres it lies in. */
const truncated = (degrees: number) => (Math.trunc(degrees * 1000) / 1000).toFixed(3);

/** Every number anywhere in a JSON value. */
function numbersIn(value: unknown): number[] {
    if (typeof value === 'number') return [value];
    if (Array.isArray(value)) return value.flatMap(numbersIn);
    if (value && typeof value === 'object') return Object.values(value).flatMap(numbersIn);
    return [];
}

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
/** A text of the page in Bokmål, so the tests say what a visitor reads. */
const t = (key: string): string => {
    const text = texts[key];
    if (text === undefined) throw new Error(`no text ${key}`);
    return text;
};

/** The settings every test starts with: the shortest gap between fixes, so that a walk does not take a minute. */
const FAST_FIXES = () => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 }));

/** Puts the walker at a place, two seconds on. */
const moveTo = (page: Page, place: Place) => nextFix(page, { latitude: place.lat, longitude: place.lon, accuracy: 8 });

// `moveTo` moves the emulated position and the page's clock, on every test's own context.
test.beforeEach(async ({ context }) => {
    await withoutForecast(context);
    await steadyGeolocation(context);
    await walkingClock(context);
});
// An idle map asks for the two public overviews. The finder also asks for a search when opened.
test.beforeEach(({ page }) => emptyCatalogue(page));

/** A public overview never includes an area, a query or the walk. */
const overview = ({ method, path, body }: Logged) =>
    method === 'GET' && body === null && (path === '/api/routes/map' || path === '/api/routes/walkers');
/** During a recording even public reads, including map tiles, must stop. */
const routeRead = ({ path }: Logged) => /^\/(api\/routes|account\/(favourites|routes-in-review))\b/.test(path);

/** Only the finder opening may send an area. Its first page asks for public paths with the default filters. */
function expectPublicSearch(body: string) {
    const search = JSON.parse(body) as { box: number[] };
    expect(search).toEqual({
        box: [expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number)],
        activities: ['walking'],
        paths: true,
        source: 'all',
        limit: 50,
    });
    for (const edge of search.box) expect(Number(edge.toFixed(3))).toBe(edge);
}

/** Opening Mine offline first tries to load the finder and its static imports, split by the current build. */
function offlineFinder(baseURL: string) {
    const manifest = buildManifest();
    const seen = new Set(['resources/js/app.ts', 'resources/js/pages/Map.vue']);
    const failed = new Set<string>();
    function visit(name: string) {
        if (seen.has(name)) return;
        seen.add(name);
        const entry = manifest[name]!;
        for (const file of [entry.file, ...(entry.css ?? [])]) {
            const url = new URL('/build/' + file, baseURL);
            failed.add(`request failed: ${url} (net::ERR_INTERNET_DISCONNECTED)`);
        }
        for (const part of entry.imports ?? []) visit(part);
    }
    visit('resources/js/components/routes/RouteFinder.vue');
    return failed;
}

/** Opens `/kart` and waits for the whole screen: the buttons, and the map behind them. */
async function openMap(page: Page, path = '/kart') {
    await page.goto(path);
    await expect(page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(page);
}

/** A walk is found again after the page, its map and the core have loaded, which takes as long as the machine is busy (`liveMapReady`). */
async function walkRecovered(page: Page) {
    await expect(page.getByTestId('map-numbers')).toBeVisible({ timeout: 30_000 });
}

/** Plays fixes `from` to `to` (inclusive) of the route, with the gap the recorder wants between them. */
async function walk(page: Page, from: number, to: number) {
    for (let i = from; i <= to; i++) await moveTo(page, at(i));
}

/** The walk's distance, in the bar. */
const distance = (page: Page) => page.getByTestId('map-distance');

/** Finishes the walk the way the dialog does: Finish, then Save trip, and waits for its numbers to go. */
async function finishWalk(page: Page) {
    await page.getByTestId('map-finish').click();
    await page.getByTestId('map-finish-save').click();
    await expect(page.getByTestId('map-numbers')).toHaveCount(0);
}

/** Presses record, skips the offer of a hidden zone when it comes (it comes once), and waits for its numbers. */
async function startRecording(page: Page) {
    await page.getByTestId('map-record').click();
    const offer = page.getByTestId('map-zone-offer-skip');
    await offer.waitFor({ state: 'visible', timeout: 3_000 }).then(
        () => offer.click(),
        () => undefined,
    );
    await expect(page.getByTestId('map-numbers')).toBeVisible();
}

/** The trips on the device, as the finder lists them: `{ uuid, state }` for each row. */
async function rows(page: Page) {
    // A second press on Find routes closes the panel, so only a closed one is pressed open.
    const find = page.getByTestId('map-find');
    if ((await find.getAttribute('aria-expanded')) !== 'true') await find.click();
    await showOwnWalks(page);
    await expect(page.getByTestId('map-finder')).toBeVisible();
    return page.locator('[data-testid="map-finder"] button[data-testid^="map-trip-"]').evaluateAll((items) =>
        items.map((item) => ({
            uuid: item.getAttribute('data-testid')!.replace('map-trip-', ''),
            state: item.getAttribute('data-state'),
        })),
    );
}

/** Closes the finder with its own button, so that the dock under it can be pressed. */
async function closeFinder(page: Page) {
    await page.getByTestId('map-finder-close').click();
    await expect(page.getByTestId('map-finder')).toHaveCount(0);
}

/**
 * The GPX file a trip's menu offers, read as text: the finder's row opens the trip's review, the review's menu has the
 * download, and the review is closed again so that the dock is back.
 */
async function downloadGpx(page: Page, uuid: string) {
    await page.getByTestId(`map-trip-${uuid}`).click();
    await page.getByTestId(`map-trip-menu-${uuid}`).click();
    const download = page.waitForEvent('download');
    await page.getByTestId(`map-trip-gpx-${uuid}`).click();
    const file = readFileSync((await (await download).path())!, 'utf8');
    await page.getByTestId('map-review-close').click();
    await expect(page.getByTestId('map-review')).toHaveCount(0);
    return file;
}

const granted = {
    permissions: ['geolocation'],
    geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
};

test.describe('with the location allowed', () => {
    test.use({ ...granted, reducedMotion: 'reduce' });
    test.beforeEach(async ({ page }) => {
        await page.addInitScript(FAST_FIXES);
    });

    test('a guest records a walk, sees the line and numbers grow and saves the trip on this device alone', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        const requests = logRequests(page);
        await openMap(page);

        // An idle guest asks only for the two public overviews, with no location or account.
        await expect(page.getByTestId('map-position')).toBeVisible();
        const api = () => requests.entries.filter(({ path }) => path.startsWith('/account') || path.startsWith('/api'));
        await expect
            .poll(() =>
                api()
                    .filter(overview)
                    .map(({ path }) => path)
                    .sort(),
            )
            .toEqual(['/api/routes/map', '/api/routes/walkers']);
        expect(api().filter((read) => !overview(read))).toEqual([]);
        // Neither the module nor a trip is fetched before a recording is about to start.
        expect(requests.entries.filter(({ path }) => path.endsWith('.wasm'))).toEqual([]);

        await startRecording(page);
        const recording = requests.entries.length;
        await expect(page.getByTestId('map-browser-note')).toContainText(t('map.note.browser_only_open'));
        // Until the first fix the bar says what it waits for, in the place of the numbers.
        await expect(page.getByTestId('map-status')).toHaveText(t('map.status.waiting'));
        await expect(distance(page)).toHaveCount(0);
        await walk(page, 0, 0);
        await expect(distance(page)).toHaveText(/^0[,.]00\D*km$/);

        // Six fixes: the line on the map has all of them, and the numbers move with them.
        await walk(page, 1, 5);
        await expect.poll(() => lineLength(page)).toBe(6);
        await expect(distance(page)).toHaveText(/^0[,.]3\d\D*km$/);
        await expect(page.getByTestId('map-time')).toHaveText(/^00:00:\d\d$/);

        // Finish only opens the dialog (the walk goes on behind it) and Back closes it; Save trip ends the walk, and the toast
        // says it is on this device.
        await page.getByTestId('map-finish').click();
        await expect(page.getByTestId('map-finish-dialog')).toBeVisible();
        await page.getByTestId('map-finish-back').click();
        await expect(page.getByTestId('map-finish-dialog')).toHaveCount(0);
        await expect(page.getByTestId('map-numbers')).toBeVisible();
        expect(requests.entries.slice(recording).filter(routeRead)).toEqual([]);
        await finishWalk(page);
        await expect(page.getByRole('status').getByText(/^Turen er lagret på denne enheten/)).toBeVisible();

        const trips = await rows(page);
        expect(trips).toHaveLength(1);
        expect(trips[0]!.state).toBe('done');
        const gpx = await downloadGpx(page, trips[0]!.uuid);
        expect(gpx.match(/<trkpt /g)).toHaveLength(6);

        // Opening the finder asked once for the marked routes round about (docs/route-catalogue.md, "What leaves the
        // device"): a coarse box and public filters for both sources, and nothing of the walk.
        const searched = requests.entries.filter(({ path }) => path === '/api/routes/search');
        expect(searched).toHaveLength(1);
        expect(searched[0]!.method).toBe('POST');
        expectPublicSearch(searched[0]!.body!);

        // Only the explicit search and public overviews. The guest's trip stayed on this device.
        expect(api().filter((read) => !overview(read))).toEqual(searched);
        expect(problems).toEqual([]);
    });

    test('changing language in Settings keeps the same map and the recording running', async ({ page }) => {
        await openMap(page);
        await startRecording(page);
        await walk(page, 0, 2);
        await expect.poll(() => lineLength(page)).toBe(3);
        const canvas = await page.locator('.maplibregl-canvas').first().elementHandle();

        await page.getByTestId('map-menu').click();
        await page.getByTestId('map-menu-settings').click();
        const language = page.getByTestId('map-setting-language');
        await expect(language).toContainText(t('map.settings.language'));
        const english = language.locator('a[hreflang="en"]');
        await english.click();
        await expect(page.locator('html')).toHaveAttribute('lang', 'en');
        await expect(page).toHaveURL(/\/en\/kart(?:#.*)?$/);
        await expect(page.getByTestId('map-leave')).toHaveCount(0);
        await expect(page.getByTestId('map-settings')).toBeVisible();
        await expect(language).toContainText('Language');
        await expect(english).toHaveAttribute('aria-current', 'page');
        expect(await canvas!.evaluate((node) => node.isConnected)).toBe(true);

        // A new fix joins the same line while Settings is still open.
        await walk(page, 3, 3);
        await expect.poll(() => lineLength(page)).toBe(4);
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-settings')).toBeHidden();
        await expect(page.getByTestId('map-status')).toHaveAttribute('data-state', 'recording');
        await expect(page.getByTestId('map-finish')).toHaveAccessibleName('Finish');
        await finishWalk(page);
    });

    test('a reload in the middle of a walk picks it up again, with the line it had', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openMap(page);
        await startRecording(page);
        await walk(page, 0, 2);
        await expect.poll(() => lineLength(page)).toBe(3);
        const before = await distance(page).textContent();

        const recovery = logRequests(page);
        await page.reload();
        await walkRecovered(page);
        await liveMapReady(page);
        // Its numbers and its line are what they were, and it goes on: the next fix comes after a gap, a segment of its own.
        await expect.poll(() => lineLength(page)).toBe(3);
        expect(Number.parseInt((await distance(page).textContent())!, 10)).toBeGreaterThanOrEqual(
            Number.parseInt(before!, 10),
        );
        await walk(page, 3, 3);
        await expect.poll(() => lineLength(page)).toBe(4);
        expect(recovery.entries.filter(routeRead)).toEqual([]);

        await finishWalk(page);
        // One trip, not two: the walk before the reload and the walk after it are the same trip.
        expect(await rows(page)).toHaveLength(1);
        expect(problems).toEqual([]);
    });

    test('a page from before a release says that there is a new version when its files are gone, and loads it', async ({
        page,
    }) => {
        await openMap(page);
        // The next build has other names: what this page has not fetched yet is a 404 from now on, and so is its own script.
        const build = '**/build/assets/**';
        await page.route(build, (route) => route.fulfill({ status: 404, body: '' }));
        const note = page.getByTestId('map-note-replaced');
        await page.getByTestId('map-record').click();
        await expect(note).toContainText(t('map.error.replaced'));
        await expect(page.getByText(t('map.error.core'))).toHaveCount(0);
        await expect(page.getByTestId('map-numbers')).toHaveCount(0);

        await page.unroute(build);
        await page.getByTestId('map-reload').click();
        await expect(note).toHaveCount(0);
        await liveMapReady(page);
        await startRecording(page);
    });

    test('a walk that loses the position says so and goes on in a segment of its own, with the stretch between not counted', async ({
        page,
        context,
    }) => {
        await openMap(page);
        await startRecording(page);
        await walk(page, 0, 1);
        await expect.poll(() => lineLength(page)).toBe(2);
        const before = (await distance(page).textContent())!;

        await context.setGeolocation(null);
        const note = page.getByText(t('map.note.no_position'), { exact: true });
        await expect(note).toBeVisible();
        // Back 270 m on: the note goes, the fix is kept, and the distance is what it was.
        await walk(page, 5, 5);
        await expect.poll(() => lineLength(page)).toBe(3);
        await expect(note).toHaveCount(0);
        await expect(distance(page)).toHaveText(before);
        await walk(page, 6, 6);
        await finishWalk(page);
        const gpx = await downloadGpx(page, (await rows(page))[0]!.uuid);
        expect(gpx.match(/<trkseg>/g)).toHaveLength(2);
        expect(gpx.match(/<trkpt /g)).toHaveLength(4);
    });

    test('Escape in the finish dialog closes it with the walk going on, and in the discard question it goes back to the form (R37)', async ({
        page,
    }) => {
        await openMap(page);
        await startRecording(page);
        await walk(page, 0, 2);

        await page.getByTestId('map-finish').click();
        await expect(page.getByTestId('map-finish-dialog')).toBeVisible();
        await page.getByTestId('map-finish-discard').click();
        await expect(page.getByTestId('map-discard-dialog')).toBeVisible();

        // A real Escape: the browser closes the <dialog> itself, and the screen must show the form again, not nothing.
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-discard-dialog')).toHaveCount(0);
        await expect(page.getByTestId('map-finish-dialog')).toBeVisible();
        await expect(page.locator('dialog[open]')).toHaveCount(1);

        // The second Escape closes the dialog and the walk goes on; nothing is stuck behind it.
        await Promise.all([page.keyboard.press('Escape'), page.keyboard.press('Enter')]);
        await expect(page.getByTestId('map-finish-dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(page.getByTestId('map-numbers')).toBeVisible();
        await page.getByTestId('map-layers').click();
        await expect(page.getByTestId('map-layers-menu')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-layers-menu')).toBeHidden();
        await page.getByTestId('map-finish').click();
        await expect(page.getByTestId('map-finish-dialog')).toBeVisible();
        await page.getByTestId('map-finish-back').click();
        await expect(page.getByTestId('map-numbers')).toBeVisible();
    });

    test('full screen leaves the map and a red circle while a walk goes on, and Escape brings the rest back without ending or asking anything (R38)', async ({
        page,
    }) => {
        await openMap(page);
        await startRecording(page);
        await walk(page, 0, 1);
        await expect.poll(() => lineLength(page)).toBe(2);

        const dot = page.getByTestId('map-fullscreen-dot');
        await expect(dot).toHaveCount(0);
        await page.getByTestId('map-layers').click();
        await page.getByTestId('map-fullscreen').click();
        await expect(page.getByTestId('map-fullscreen')).toHaveAttribute('data-state', 'on');
        for (const out of ['map-header', 'map-controller', 'map-numbers', 'map-scale'])
            await expect(page.getByTestId(out), out).not.toBeInViewport();
        // The walk goes on, and the circle at the top left says so. It is a sign: a press there is the map's.
        await expect(dot).toHaveAttribute('data-state', 'recording');
        const at = (await dot.boundingBox())!;
        expect([at.width, at.height]).toEqual([16, 16]);
        expect(
            await page.evaluate(
                ([x, y]) => document.elementFromPoint(x!, y!)!.closest('.map-canvas') !== null,
                [at.x + 8, at.y + 8],
            ),
        ).toBe(true);
        await walk(page, 2, 2);
        await expect.poll(() => lineLength(page)).toBe(3);

        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-header')).toBeInViewport({ ratio: 1 });
        await expect(page.getByTestId('map-controller')).toBeInViewport({ ratio: 1 });
        await expect(page.getByTestId('map-fullscreen')).toHaveCount(0);
        await expect(dot).toHaveCount(0);
        // Escape only stepped back: no dialog opened, the walk is still recorded.
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(page.getByTestId('map-status')).toHaveAttribute('data-state', 'recording');
        await walk(page, 3, 3);
        await expect.poll(() => lineLength(page)).toBe(4);
    });

    test('"Show the whole route" frames the route that is followed inside the room the panes leave, however far the map was moved (R38)', async ({
        page,
    }) => {
        await openMap(page);
        // A walk is saved, and followed while another is recorded.
        await startRecording(page);
        await walk(page, 0, 5);
        await expect.poll(() => lineLength(page)).toBe(6);
        await finishWalk(page);
        await page.getByTestId('map-find').click();
        await showOwnWalks(page);
        await page.locator('[data-testid^="map-trip-"]').first().click();
        await expect(page.getByTestId('map-fit')).toBeVisible();
        await page.getByTestId('map-review-follow').click();
        await expect(page.getByTestId('map-fit')).toHaveCount(0);
        await page.getByTestId('map-record').click();
        await expect(page.getByTestId('map-pair-walk')).toBeVisible();

        /** Where the route's ends lie on the screen of the map now, and how big the map is. */
        const view = () =>
            page.evaluate(
                ([first, last]) => {
                    const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
                    const map = host[Symbol.for('turlink.live-map')].map;
                    const [a, b] = [first, last].map((place) => map.project([place!.lon, place!.lat]));
                    const { clientWidth: width, clientHeight: height } = map.getContainer();
                    return {
                        width,
                        height,
                        left: Math.min(a.x, b.x),
                        right: Math.max(a.x, b.x),
                        top: Math.min(a.y, b.y),
                        bottom: Math.max(a.y, b.y),
                    };
                },
                [at(0), at(5)] as const,
            );
        // The map is taken far away and far out: the route is nowhere on it.
        await page.evaluate(
            ([lon, lat]) => {
                const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
                host[Symbol.for('turlink.live-map')].map.jumpTo({ center: [lon!, lat! + 0.5], zoom: 12 });
            },
            [START.lon, START.lat],
        );
        const away = await view();
        expect(away.top < 0 || away.bottom > away.height || away.left < 0 || away.right > away.width).toBe(true);

        await openHalf(page, 'route');
        await page.getByTestId('map-follow-whole').click();
        await expect(page.getByTestId('map-route-sheet')).toHaveCount(0);
        /** The room that is left on the map's canvas between its edges, the tools and the bar, as they stand now. */
        const room = await page.evaluate(() => {
            const at = (part: string) => document.querySelector(part)!.getBoundingClientRect();
            const [ground, tools, bar] = [at('[data-map="host"]'), at('.map-tools-wrap'), at('.map-bar')];
            // From 744 px the bar is in the navbar, over the map.
            const foot = bar.top > ground.top ? bar.top : ground.bottom;
            return { right: tools.left - ground.left, bottom: foot - ground.top };
        });
        // Clear of them all, with air (`PANE_MARGIN` is 20 at the least), and framed, not merely in view: the walk fills at least
        // half of the room it has on its longer way.
        await expect
            .poll(async () => {
                const v = await view();
                const clear = v.left >= 15 && v.top >= 15 && v.right <= room.right && v.bottom <= room.bottom - 15;
                const filled = Math.max((v.right - v.left) / room.right, (v.bottom - v.top) / room.bottom);
                return clear && filled > 0.5;
            })
            .toBe(true);
    });

    test('a link out of the page asks first while a walk is recorded: Stay changes nothing and Leave goes (R34)', async ({
        page,
    }) => {
        await openMap(page);
        // With no walk a link just goes: nothing is asked.
        await page.getByTestId('map-menu').click();
        await page.getByTestId('map-menu-gpx').click();
        await expect(page).toHaveURL(/\/rediger-kart$/);
        await openMap(page);

        await startRecording(page);
        await walk(page, 0, 2);
        await expect.poll(() => lineLength(page)).toBe(3);

        await page.getByTestId('map-menu').click();
        await page.getByTestId('map-menu-gpx').click();
        await expect(page.getByTestId('map-leave')).toBeVisible();
        // The page did not move, and the walk is not touched behind the question.
        await expect(page).toHaveURL(/\/kart$/);
        await expect(page.getByTestId('map-leave-go')).toHaveText(t('map.leave.go'));

        // Stay: the question goes, the focus comes back to what asked, and the walk goes on as if nothing had been pressed.
        await page.getByTestId('map-leave-stay').click();
        await expect(page.getByTestId('map-leave')).toHaveCount(0);
        await expect(page).toHaveURL(/\/kart$/);
        await expect(page.getByTestId('map-menu')).toBeFocused();
        await expect(page.getByTestId('map-status')).toHaveAttribute('data-state', 'recording');
        await walk(page, 3, 3);
        await expect.poll(() => lineLength(page)).toBe(4);

        // Leave: the link is followed, and the walk is kept on the device: it is found again on the map.
        await page.getByTestId('map-menu').click();
        await page.getByTestId('map-menu-gpx').click();
        await expect(page.getByTestId('map-leave')).toBeVisible();
        await page.getByTestId('map-leave-go').click();
        await expect(page).toHaveURL(/\/rediger-kart$/);
        await page.goto('/kart');
        await walkRecovered(page);
        await liveMapReady(page);
        await expect.poll(() => lineLength(page)).toBe(4);
        await finishWalk(page);
        expect(await rows(page)).toHaveLength(1);
    });

    test('the guest’s fourth trip warns before the oldest goes, and carries on when told to', async ({ page }) => {
        await openMap(page);
        for (let trip = 0; trip < 3; trip++) {
            await startRecording(page);
            await walk(page, trip * 2, trip * 2 + 1);
            await expect(distance(page)).toHaveText(/^0[,.](0[1-9]|[1-9]\d)/);
            await finishWalk(page);
        }
        await page.getByTestId('map-find').click();
        await showOwnWalks(page);
        await expect(page.locator('[data-testid="map-finder"] button[data-testid^="map-trip-"]')).toHaveCount(3);
        await closeFinder(page);

        // The fourth: the warning comes first, and nothing is lost until it is answered.
        await page.getByTestId('map-record').click();
        const warning = page.getByTestId('map-guest-limit');
        await expect(warning).toBeVisible();
        await expect(warning.getByTestId('map-guest-limit-signin')).toBeVisible();
        await expect(warning.getByTestId('map-guest-limit-export')).toBeVisible();
        await expect(page.getByTestId('map-numbers')).toHaveCount(0);
        await warning.getByTestId('map-guest-limit-continue').click();
        await expect(page.getByTestId('map-numbers')).toBeVisible();
        await walk(page, 6, 7);
        await finishWalk(page);
        // Still three: the oldest went when the fourth began.
        expect(await rows(page)).toHaveLength(3);
    });

    test('a guest whose hint is stale is asked once, answered 401, and carries on as a guest', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await page.addInitScript(() => localStorage.setItem('turlink-account', '1'));
        const requests = logRequests(page);
        // The one plain 401 of the visit is the question, so the console line it makes is not a problem here.
        const refusals: string[] = [];
        page.on('response', (response) => response.status() === 401 && refusals.push(new URL(response.url()).pathname));
        await openMap(page);

        expect(requests.entries.filter(({ path }) => path.startsWith('/account/'))).toEqual([
            { method: 'GET', path: '/account/me', body: null },
        ]);
        expect(refusals).toEqual(['/account/me']);
        // The hint is gone, the page is a guest's, and the menu offers the way in.
        await expect.poll(() => page.evaluate(() => localStorage.getItem('turlink-account'))).toBeNull();
        await page.getByTestId('map-menu').click();
        await expect(page.getByTestId('map-menu-login')).toBeVisible();
        expect(problems.filter((problem) => !problem.includes('401'))).toEqual([]);
    });
});

test.describe('without the location allowed', () => {
    test('it is asked for on the first press of locate, never when the page loads, and a refusal shows the note', async ({
        page,
    }) => {
        // Count what the page asks of the browser's geolocation.
        await page.addInitScript(() => {
            const asked = { watch: 0, once: 0 };
            (window as unknown as { asked: typeof asked }).asked = asked;
            const geo = navigator.geolocation;
            const watch = geo.watchPosition.bind(geo);
            const once = geo.getCurrentPosition.bind(geo);
            geo.watchPosition = (...args) => (asked.watch++, watch(...args));
            geo.getCurrentPosition = (...args) => (asked.once++, once(...args));
        });
        await openMap(page);
        const asked = () =>
            page.evaluate(() => (window as unknown as { asked: { watch: number; once: number } }).asked);
        expect(await asked()).toEqual({ watch: 0, once: 0 });
        await expect(page.getByTestId('map-permission-note')).toHaveCount(0);

        await page.getByTestId('map-locate').click();
        await expect.poll(async () => (await asked()).watch).toBeGreaterThan(0);
        // The browser said no: the page says how to allow it, and recording does not start.
        await expect(page.getByTestId('map-permission-note')).toContainText(t('map.note.no_permission'));
        await page.getByTestId('map-record').click();
        await expect(page.getByTestId('map-numbers')).toHaveCount(0);
        await expect(page.getByTestId('map-zone-offer')).toHaveCount(0);
    });
});

test.describe('the layers', () => {
    test('nothing but our own origin is asked until Satellite is chosen, and then only Esri’s tile host', async ({
        page,
        baseURL,
    }) => {
        const { imagery, foreign } = await stubImagery(page, baseURL!);
        const hosts = new Set<string>();
        page.on('request', (request) => hosts.add(new URL(request.url()).host));
        const requests = logRequests(page);

        await openMap(page);
        // Settled on the outdoor map: every request so far went to us.
        await expect.poll(() => liveLayers(page).then((layers) => layers.includes('track'))).toBe(true);
        expect([...hosts]).toEqual([new URL(baseURL!).host]);
        expect(imagery).toEqual([]);
        expect(requests.entries.filter(({ path }) => path === '/map/satellite.json')).toEqual([]);

        // Choosing Satellite fetches its style and asks Esri's tile host, and no other.
        await page.getByTestId('map-layers').click();
        await page.getByTestId('map-layer-satellite').click();
        await expect(page.getByTestId('map-layer-satellite')).toHaveAttribute('data-state', 'on');
        await expect.poll(() => imagery.length).toBeGreaterThan(0);
        expect(requests.entries.filter(({ path }) => path === '/map/satellite.json')).toHaveLength(1);
        expect([...hosts].sort()).toEqual([ESRI_HOST, new URL(baseURL!).host].sort());
        // The imagery sits under our tracks and labels, and the contours are drawn over it (below the tracks).
        // The new style takes the map a moment after its tiles are first asked for, so the layers are polled.
        await expect.poll(() => liveLayers(page).then((layers) => layers.includes('imagery'))).toBe(true);
        const layers = await liveLayers(page);
        expect(layers.indexOf('imagery')).toBeLessThan(layers.indexOf('track'));
        expect(foreign).toEqual([]);

        // Back to outdoor: the choice is kept on this device for the next visit.
        await page.getByTestId('map-layer-outdoor').click();
        await expect(page.getByTestId('map-layer-outdoor')).toHaveAttribute('data-state', 'on');
        expect(await page.evaluate(() => JSON.parse(localStorage.getItem('turlink-record') ?? '{}').layer)).toBe(
            'outdoor',
        );
        expect(foreign).toEqual([]);
    });

    test('each detail of the map is drawn only while its switch is on, and the choice is kept', async ({ page }) => {
        /** What the map has drawn of a detail in this view, or -1 while its tiles are on their way. */
        const drawn = (detail: 'contours' | 'huts' | 'peaks') =>
            page.evaluate((what) => {
                const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any> | null;
                const map = host?.[Symbol.for('turlink.live-map')]?.map;
                if (!map?.loaded() || !map.getLayer('contour-minor')) return -1;
                const layers = {
                    contours: ['contour-minor', 'contour-major', 'contour-label'],
                    huts: ['poi'],
                    peaks: ['peak'],
                }[what];
                const found = map.queryRenderedFeatures({ layers }) as Array<{ properties: { subclass?: string } }>;
                return what === 'huts'
                    ? found.filter(({ properties }) => properties.subclass?.endsWith('_hut')).length
                    : found.length;
            }, detail);
        // A view that has the detail: huts are in the tiles from zoom 14, and at 15 none is behind the name of its own place.
        const GJENDESHEIM: Place = { lat: 61.4943, lon: 8.8126 };
        const look = (detail: 'contours' | 'huts' | 'peaks') =>
            detail === 'huts' ? jumpTo(page, GJENDESHEIM, 15) : jumpTo(page, START, 12);
        const DETAILS = ['contours', 'peaks', 'huts'] as const;
        const press = async (detail: string, state: 'on' | 'off') => {
            await page.getByTestId(`map-layer-${detail}`).click();
            await expect(page.getByTestId(`map-layer-${detail}`)).toHaveAttribute('data-state', state);
        };

        // A saved opt-in from an older build cannot restore the retired overlay.
        await page.addInitScript(() => {
            if (!localStorage.getItem('turlink-record')) localStorage.setItem('turlink-record', '{"paths":true}');
        });
        await openMap(page);
        await page.getByTestId('map-layers').click();
        await expect(page.getByTestId('map-layer-paths')).toHaveCount(0);
        const layers = await liveLayers(page);
        expect(layers).toContain('track');
        for (const id of ['trail', 'trail-casing', 'steps']) expect(layers).not.toContain(id);
        for (const detail of DETAILS) {
            await look(detail);
            await expect.poll(() => drawn(detail), { message: detail, timeout: 30_000 }).toBeGreaterThan(0);
            await press(detail, 'off');
            await expect.poll(() => drawn(detail), { message: `${detail}, off` }).toBe(0);
        }

        // As they were left, after a reload; and each comes back.
        await openMap(page);
        await page.getByTestId('map-layers').click();
        for (const detail of DETAILS) {
            await look(detail);
            await expect.poll(() => drawn(detail), { message: `${detail}, still off`, timeout: 30_000 }).toBe(0);
            await press(detail, 'on');
            await expect.poll(() => drawn(detail), { message: `${detail}, on again` }).toBeGreaterThan(0);
        }
    });
});

// ---------------------------------------------------------------------------------------------
// Signed in: these make accounts (the suite's throwaway database), at most one each.

/** What the server holds for the account: the trips of its list, and one trip's track. */
async function serverTrips(page: Page) {
    const reply = await page.request.get('/account/trips?limit=10');
    expect(reply.status()).toBe(200);
    return ((await reply.json()) as { trips: Array<{ uuid: string; ended_at_ms: number | null }> }).trips;
}
async function serverTrack(page: Page, uuid: string) {
    const reply = await page.request.get(`/account/trips/${uuid}`);
    expect(reply.status()).toBe(200);
    return ((await reply.json()) as { track: { count: number; lat: number[]; lon: number[] } }).track;
}
/** One trip of the account as the server holds it: the summary and the track's breaks (`starts`: where a new segment begins). */
async function serverTrip(page: Page, uuid: string) {
    const reply = await page.request.get(`/account/trips/${uuid}`);
    expect(reply.status()).toBe(200);
    return (await reply.json()) as {
        trip: { name?: string; ended_at_ms: number | null; totals: { point_count: number; distance_m: number } };
        track: { count: number; lat: number[]; lon: number[]; starts: number[] };
    };
}
/** The trip the account has once its walk has reached the server (a fresh account has none before): waits for it. */
async function theOnlyServerTrip(page: Page) {
    await expect.poll(async () => (await serverTrips(page)).length, { timeout: 30_000 }).toBe(1);
    return (await serverTrips(page))[0]!;
}
/** The name of the trip on the finder's row, as the person reads it. */
const rowName = (page: Page, uuid: string) => page.getByTestId(`map-trip-${uuid}`).locator('strong');

test.describe('signed in', () => {
    test.use({ ...granted, reducedMotion: 'reduce' });
    test.beforeEach(async ({ page }) => {
        const missing = databaseMissing();
        test.skip(missing !== null, missing ?? '');
        await page.addInitScript(FAST_FIXES);
    });

    test('finishing a synced walk shows its numbers and opens the same recording', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await register(page, t);
        await setWeight(page);
        await openMap(page);
        await startRecording(page);
        for (let i = 0; i < 12; ++i) await moveTo(page, { lat: START.lat + i * 0.00004, lon: START.lon });
        await expect.poll(() => lineLength(page)).toBe(12);
        await finishWalk(page);
        await expect(page.getByTestId('map-note-publish')).toBeVisible();
        const summary = page.getByTestId('map-saved-summary');
        await expect(summary).toContainText(t('stats.walked'));
        await expect(summary).toContainText(t('stats.time'));
        await expect(summary).toContainText(/≈ \d+ kcal/);
        const readings = await summary.locator('strong').allTextContents();
        await expect(summary).toContainText(t('stats.unknown'));
        await captureWalk(page, 'saved');
        await page.getByTestId('map-saved-stats').click();
        await expect(page).toHaveURL(/\/turer\/[a-f0-9-]+$/);
        await expect(page.getByTestId('trip-walk-summary').locator('strong')).toHaveText(readings);
    });
    test('cancelling first use leaves the recorder idle and choosing Never keeps a walk on this device', async ({
        page,
    }) => {
        await register(page, t);
        const requests = logRequests(page);
        await openMap(page);
        await page.getByTestId('map-record').click();
        await expect(page.getByTestId('map-offer-upload')).toHaveValue('live');
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-zone-offer')).toBeHidden();
        await expect(page.getByTestId('map-numbers')).toHaveCount(0);
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-offer-upload').selectOption('never');
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-numbers')).toBeVisible();
        await walk(page, 0, 4);
        await expect.poll(() => lineLength(page)).toBe(5);
        await finishWalk(page);
        expect(await page.evaluate(() => JSON.parse(localStorage.getItem('turlink-record')!).upload)).toBe('never');
        expect(await rows(page)).toHaveLength(1);
        expect(await serverTrips(page)).toEqual([]);
        expect(
            requests.entries.filter(({ method, path }) => method !== 'GET' && path.startsWith('/account/trips')),
        ).toEqual([]);
    });

    test('a walk through a hidden zone: the zone’s fixes never leave the browser, and the trip on the server is what was sent', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await register(page, t);
        const requests = logRequests(page);
        await openMap(page);
        // One question about the account, answered; the sign-in screen's own redirect is not a part of this.
        await expect(page.getByTestId('map-menu')).toBeVisible();
        expect(requests.entries.filter(({ path }) => path === '/account/me')).toHaveLength(1);

        // Locate: the map comes to the position, and a hidden zone is placed there (the offer at the first recording is how
        // it is reached). The zone is where the walk starts, 300 m wide.
        await page.getByTestId('map-locate').click();
        await expect.poll(async () => (await mapCentre(page))?.lat ?? 0).toBeCloseTo(START.lat, 3);
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-add').click();
        await page.getByTestId('map-zone-add').click();
        await expect(page.getByTestId('map-zone-placing')).toBeVisible();
        const centre = (await mapCentre(page))!;
        await page.getByTestId('map-zone-confirm').click();
        await zoneMade(page);
        // What the page asks of the server about trips from here on is after the zone: none of it may say where the zone is.
        const beforeWalk = requests.entries.length;

        // Fourteen fixes, the first five of them inside the zone, and the last four beyond any circle the cut can use.
        await startRecording(page);
        await walk(page, 0, 13);
        await expect.poll(() => lineLength(page)).toBe(14);
        // Nothing about other trips is asked while the walk goes on (the view sits on the walker).
        expect(
            requests.entries.slice(beforeWalk).filter(({ path }) => /\/account\/trips\/(lines|heat)\?/.test(path)),
        ).toEqual([]);
        await finishWalk(page);

        // The device holds the whole walk, hidden fixes included (the person's own file); the server holds less.
        const local = await rows(page);
        expect(local).toHaveLength(1);
        expect((await downloadGpx(page, local[0]!.uuid)).match(/<trkpt /g)).toHaveLength(14);

        await expect.poll(async () => (await serverTrips(page)).find((trip) => trip.ended_at_ms !== null)).toBeTruthy();
        const [trip] = await serverTrips(page);
        expect(trip!.uuid).toBe(local[0]!.uuid);
        const track = await serverTrack(page, trip!.uuid);
        expect(track.count).toBeGreaterThanOrEqual(4);
        expect(track.count).toBeLessThan(14);

        // Nothing inside the 300 m the person drew is on the server, nor in any request that carried points.
        const sent = requests.entries
            .filter(({ method, path }) => method === 'POST' && /\/account\/trips\/[^/]+\/points$/.test(path))
            .flatMap(({ body }) => (JSON.parse(body!) as { points: Array<{ lat: number; lon: number }> }).points);
        expect(sent.length).toBe(track.count);
        const inside = (point: { lat: number; lon: number }) => metres(centre, point) < 300;
        expect(sent.filter(inside)).toEqual([]);
        expect(track.lat.map((lat, i) => ({ lat, lon: track.lon[i]! })).filter(inside)).toEqual([]);
        // No request carried the zone itself: no address or body names its place (latitude AND longitude, truncated to three
        // decimals, a cell of about a hundred metres: a rounded or a shortened copy of the centre is a copy all the same) or
        // its size. The points of the walk are the one thing with coordinates in them, and none is in the centre's cell.
        // A box asked of `trips/lines` or `trips/heat` is a place too: its middle is not the zone's (a box that reaches the zone
        // and is small is not asked at all; a large one is on a 0.25 degree grid, with a zone or without, so that its form
        // does not tell of one).
        for (const { path } of requests.entries.slice(beforeWalk)) {
            const bbox = /\/account\/trips\/(?:lines|heat)\?.*[?&]bbox=([^&]+)/.exec(path)?.[1];
            if (bbox === undefined) continue;
            const [west, south, east, north] = decodeURIComponent(bbox).split(',').map(Number) as [
                number,
                number,
                number,
                number,
            ];
            const middle = { lat: (south + north) / 2, lon: (west + east) / 2 };
            expect(metres(centre, middle), path).toBeGreaterThan(150);
            // A box that holds the zone's circle is at least a grid cell wide: the smallest box a view can send is 0.25 degrees.
            const holdsZone = west <= centre.lon && centre.lon <= east && south <= centre.lat && centre.lat <= north;
            if (holdsZone) expect(Math.min(east - west, north - south), path).toBeGreaterThanOrEqual(0.25 - 1e-6);
        }
        const cell = (place: Place) => `${truncated(place.lat)},${truncated(place.lon)}`;
        const [latitude, longitude] = cell(centre).split(',') as [string, string];
        // The editor shares the recorder's zones module. Only an exact built file name can contain that word.
        // A query, including one on a script request, is still checked in full.
        const manifest = buildManifest();
        const assets = new Set(Object.values(manifest).map(({ file }) => `/build/${file}`));
        for (const { method, path, body } of requests.entries) {
            const where = `${method} ${path}`;
            expect(path, where).not.toContain(latitude);
            expect(path, where).not.toContain(longitude);
            if (method !== 'GET' || !assets.has(path)) expect(path, where).not.toMatch(/radius|zone|shift/i);
            if (body === null) continue;
            expect(body, where).not.toMatch(/radius|zone|shift|bearing|fraction/i);
            expect(numbersIn(JSON.parse(body)), where).not.toContain(ZONE_RADIUS_M);
            if (path === '/api/routes/search') {
                // The one body that says an area: what is on the screen when the finder opens, which may lie over the zone
                // (docs/route-catalogue.md, "What leaves the device"). It is that and the public filters, so
                // nothing says that there is a zone.
                expect(method).toBe('POST');
                expectPublicSearch(body);
            } else if (/\/account\/trips\/[^/]+\/points$/.test(path)) {
                const points = (JSON.parse(body) as { points: Place[] }).points;
                expect(points.map(cell), where).not.toContain(cell(centre));
            } else {
                // Every other body is about the trip itself: its start, its end and its language, no place at all.
                expect(body, where).not.toContain(latitude);
                expect(body, where).not.toContain(longitude);
            }
        }
        expect(problems).toEqual([]);
    });

    test('a walk that loses the network goes on, says so, and syncs when the network is back', async ({
        page,
        context,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await register(page, t);
        await openMap(page);
        const lists: string[] = [];
        page.on(
            'request',
            (request) => /\/account\/(favourites|routes-in-review)/.test(request.url()) && lists.push(request.url()),
        );
        await startRecording(page);
        await walk(page, 0, 2);
        await expect(distance(page)).toHaveText(/^0[,.](0[1-9]|[1-9]\d)/);

        // The network goes: the walk goes on, and the note says it is kept on the device until the network comes back.
        await context.setOffline(true);
        await walk(page, 3, 6);
        await expect(page.getByRole('status').getByText(t('map.note.offline'))).toBeVisible();
        // While the walk is recorded nothing is asked: the lists allowed to fail below are asked for only once it is over.
        expect(lists).toEqual([]);
        await finishWalk(page);
        const uuid = (await rows(page))[0]!.uuid;
        await closeFinder(page);
        // Nothing of the offline stretch can be on the server.
        const during = (await serverTrips(page).catch(() => [])).find((trip) => trip.uuid === uuid);
        expect(during?.ended_at_ms ?? null).toBeNull();

        // The network is back: the page hears it, sends what was kept, and ends the trip.
        await context.setOffline(false);
        await expect
            .poll(async () => (await serverTrips(page)).find((trip) => trip.uuid === uuid)?.ended_at_ms ?? null, {
                timeout: 60_000,
            })
            .not.toBeNull();
        const track = await serverTrack(page, uuid);
        expect(track.count).toBe(7);
        await expect(page.getByRole('status').getByText(t('map.note.offline'))).toHaveCount(0);
        // The only failures are the uploads the offline stretch could not make, the finder's list of trips, favourites,
        // routes in review and its public view's code and texts, since it opens while the network is away, and the map's
        // tiles around the saved trip, which it is framed in (R37) at a zoom not seen before (and the console's line about
        // each of them).
        const finder = offlineFinder(baseURL!);
        const expected =
            /^request failed: \S+\/(?:account\/trips[/?]|account\/(?:favourites|routes-in-review) |tiles\/basemap-[\d-]+\.pmtiles(?:\?lane=\d+)? |map\/route-texts )|^console: Failed to load resource: net::ERR_INTERNET/;
        expect(problems.filter((problem) => !expected.test(problem) && !finder.has(problem))).toEqual([]);
    });

    test('a walk that a ban cuts off stays on the device, and is sent after the unban and a new sign-in', async ({
        page,
        browser,
    }) => {
        test.skip(readMarker() === null, 'no throwaway database of the suite to grant an administrator in');
        const username = await register(page, t);
        // The administrator, in a browser of their own, on the walker's account.
        const office = await browser.newContext({
            reducedMotion: 'reduce',
        });
        const admin = await office.newPage();
        await administrator(admin);
        await admin.goto(`/admin/brukere?q=${username}`);
        await admin.getByRole('link', { name: 'Kari Kartleser' }).click();
        const status = admin.locator('[data-detail="status"] dd');
        await expect(status).toHaveText(t('admin.status.open'));

        await openMap(page);
        await startRecording(page);
        await walk(page, 0, 2);
        const { uuid } = await theOnlyServerTrip(page);

        // Banned in the middle of the walk: it goes on, and the uploads are answered with a plain 401.
        await admin.locator('[data-action="ban"]').click();
        await admin
            .getByRole('dialog')
            .getByRole('button', { name: t('admin.user.ban'), exact: true })
            .click();
        await expect(status).toHaveText(t('admin.status.banned'));
        await walk(page, 3, 6);
        await finishWalk(page);
        await expect(page.getByText(t('map.error.sign_in_again'))).toBeVisible();

        const signIn = async () => {
            await page.goto('/logg-inn');
            await page.getByLabel(t('account.field.email'), { exact: true }).fill(`${username}@example.com`);
            await page.getByLabel(t('account.field.password'), { exact: true }).fill(PASSWORD);
            await page.getByRole('button', { name: t('account.login.submit'), exact: true }).click();
        };
        await signIn();
        // With or without an address to write to, as the server's settings have it.
        await expect(page.getByText(t('account.error.banned'))).toBeVisible();

        await admin.locator('[data-action="unban"]').click();
        await expect(status).toHaveText(t('admin.status.open'));
        await office.close();

        await signIn();
        await expect(page).toHaveURL('/profil');
        await openMap(page);
        await expect
            .poll(async () => (await serverTrips(page)).find((trip) => trip.uuid === uuid)?.ended_at_ms ?? null, {
                timeout: 60_000,
            })
            .not.toBeNull();
        expect((await serverTrack(page, uuid)).count).toBe(7);
    });

    test('a walk with a pause ends as a trip of two segments: the pause is a new segment, and the gap is neither drawn nor counted (R13)', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await register(page, t);
        const requests = logRequests(page);
        await openMap(page);
        await startRecording(page);
        const recording = requests.entries.length;

        // Four fixes, three steps of about 68 m, then Pause.
        await walk(page, 0, 3);
        await expect.poll(() => lineLength(page)).toBe(4);
        const before = await distance(page).textContent();
        await page.getByTestId('map-pause').click();
        await expect(page.getByTestId('map-status')).toHaveAttribute('data-state', 'paused');

        // While paused the walker is carried 470 m on: nothing of it is recorded, and the distance does not move.
        await moveTo(page, at(10));
        await moveTo(page, at(11));
        await expect(distance(page)).toHaveText(before!);
        expect(await lineLength(page)).toBe(4);

        // Continue: the first fix kept after it, at the place the walker was carried to, starts the second segment.
        await page.getByTestId('map-pause').click();
        await expect(page.getByTestId('map-pause')).toHaveAttribute('data-state', 'recording');
        await walk(page, 10, 13);
        await expect.poll(() => lineLength(page)).toBe(8);
        expect(requests.entries.slice(recording).filter(routeRead)).toEqual([]);
        await finishWalk(page);

        // On the device: one trip, two `<trkseg>` in its GPX, all eight fixes.
        const local = await rows(page);
        expect(local).toHaveLength(1);
        const gpx = await downloadGpx(page, local[0]!.uuid);
        expect(gpx.match(/<trkseg>/g)).toHaveLength(2);
        expect(gpx.match(/<trkpt /g)).toHaveLength(8);

        // On the account: the same trip, ended, with its break after the fourth point and the gap between the two segments
        // left out of its distance (two stretches of about 200 m, not the 880 m of the line through the gap).
        const uuid = local[0]!.uuid;
        await expect
            .poll(async () => (await serverTrips(page)).find((trip) => trip.uuid === uuid)?.ended_at_ms ?? null, {
                timeout: 30_000,
            })
            .not.toBeNull();
        const { trip, track } = await serverTrip(page, local[0]!.uuid);
        expect(track.count).toBe(8);
        expect(track.starts).toEqual([4]);
        const gap = metres({ lat: track.lat[3]!, lon: track.lon[3]! }, { lat: track.lat[4]!, lon: track.lon[4]! });
        expect(gap).toBeGreaterThan(400);
        expect(trip.totals.distance_m).toBeGreaterThan(350);
        expect(trip.totals.distance_m).toBeLessThan(450);
        // On the wire the pause is nothing but that flag, on that one point.
        const flagged = requests.entries
            .filter(({ method, path }) => method === 'POST' && /\/account\/trips\/[^/]+\/points$/.test(path))
            .flatMap(({ body }) => (JSON.parse(body!) as { points: Array<{ new_segment?: boolean }> }).points)
            .filter((point) => point.new_segment === true);
        expect(flagged).toHaveLength(1);
        expect(problems).toEqual([]);
    });

    test('the name typed in the finish dialog is the trip’s name, tidied, and the server never replaces it (R16)', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await register(page, t);
        await openMap(page);
        await startRecording(page);
        await walk(page, 0, 3);
        await expect.poll(() => lineLength(page)).toBe(4);

        await page.getByTestId('map-finish').click();
        await expect(page.getByTestId('map-finish-dialog')).toBeVisible();
        // The field starts empty; spaces round the name are the device's to tidy.
        await expect(page.getByTestId('map-finish-name')).toHaveValue('');
        await page.getByTestId('map-finish-name').fill('  Synthetic dusk loop  ');
        await page.getByTestId('map-finish-save').click();
        await expect(page.getByTestId('map-numbers')).toHaveCount(0);

        const uuid = (await theOnlyServerTrip(page)).uuid;
        await expect
            .poll(async () => (await serverTrips(page)).find((trip) => trip.uuid === uuid)?.ended_at_ms ?? null)
            .not.toBeNull();
        // The server named the trip from the tiles and the date for any other walk; this one it leaves as it was typed.
        expect((await serverTrip(page, uuid)).trip.name).toBe('Synthetic dusk loop');
        expect((await serverTrips(page)).find((trip) => trip.uuid === uuid)).toMatchObject({
            name: 'Synthetic dusk loop',
        });
        // And so does the finder on the device.
        await page.getByTestId('map-find').click();
        await showOwnWalks(page);
        await expect(rowName(page, uuid)).toHaveText('Synthetic dusk loop');
        expect(problems).toEqual([]);
    });

    test('Discard leaves no trip on the device and none on the account, and a sync after it brings nothing back (R37)', async ({
        page,
        baseURL,
    }) => {
        let reloading = false;
        const problems = watchForProblems(
            page,
            baseURL!,
            (request) =>
                reloading && request.method() === 'GET' && new URL(request.url()).pathname === '/account/trips/lines',
        );
        await register(page, t);
        const requests = logRequests(page);
        await openMap(page);
        await startRecording(page);
        await walk(page, 0, 3);
        // The walk has reached the server while it runs: the discard has an account's trip to delete.
        const uuid = (await theOnlyServerTrip(page)).uuid;

        await page.getByTestId('map-finish').click();
        await page.getByTestId('map-finish-discard').click();
        // Asked once, and the question says the account goes too; Back changes nothing.
        await expect(page.getByTestId('map-discard-dialog')).toContainText(t('map.finish.discard_body_account'));
        await page.getByTestId('map-discard-back').click();
        await expect(page.getByTestId('map-finish-dialog')).toBeVisible();
        expect((await serverTrips(page)).map((trip) => trip.uuid)).toEqual([uuid]);
        await page.getByTestId('map-finish-discard').click();
        await page.getByTestId('map-discard-confirm').click();
        await expect(page.getByTestId('map-numbers')).toHaveCount(0);

        // The device keeps nothing of it, and the account's trip is deleted (the delete is sent at once, whatever the upload mode).
        expect(await rows(page)).toEqual([]);
        await expect.poll(async () => (await serverTrips(page)).length, { timeout: 30_000 }).toBe(0);
        expect((await page.request.get(`/account/trips/${uuid}`)).status()).toBe(404);
        expect(requests.entries.filter(({ method, path }) => method === 'DELETE' && path.endsWith(uuid))).toHaveLength(
            1,
        );

        // A sync after it: the page is opened again, asks for the account and uploads what it has; nothing comes back.
        requests.clear();
        // Reload can cancel the discarded trip's outstanding line refreshes.
        reloading = true;
        await openMap(page);
        reloading = false;
        await expect.poll(() => requests.entries.some(({ path }) => path === '/account/me')).toBe(true);
        await page.waitForTimeout(3_000);
        expect(
            requests.entries.filter(({ method, path }) => method !== 'GET' && path.includes('/account/trips')),
        ).toEqual([]);
        expect(await rows(page)).toEqual([]);
        expect(await serverTrips(page)).toEqual([]);
        expect(problems).toEqual([]);
    });

    test('a walk discarded with no network is gone from the device at once, and the account’s trip goes when the network is back', async ({
        page,
        context,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await register(page, t);
        await openMap(page);
        await startRecording(page);
        await walk(page, 0, 3);
        const uuid = (await theOnlyServerTrip(page)).uuid;

        await context.setOffline(true);
        await page.getByTestId('map-finish').click();
        await page.getByTestId('map-finish-discard').click();
        await page.getByTestId('map-discard-confirm').click();
        await expect(page.getByTestId('map-numbers')).toHaveCount(0);
        // Gone here, and the note says the account's copy waits for the network.
        expect(await rows(page)).toEqual([]);
        await expect(page.getByRole('status').getByText(t('map.note.discard_waiting'))).toBeVisible();

        // The network is back: the page hears it and sends the delete it kept (it survives a reload as well).
        await context.setOffline(false);
        await expect.poll(async () => (await serverTrips(page)).length, { timeout: 60_000 }).toBe(0);
        expect((await page.request.get(`/account/trips/${uuid}`)).status()).toBe(404);
        await expect(page.getByRole('status').getByText(t('map.note.discard_waiting'))).toHaveCount(0);
        expect(await rows(page)).toEqual([]);
        // The only failures are the requests the offline stretch could not make, the code and texts of the finder's public view
        // among them.
        const finder = offlineFinder(baseURL!);
        const expected =
            /^request failed: \S+\/(?:account\/|map\/route-texts )|^console: Failed to load resource: net::ERR_INTERNET/;
        expect(problems.filter((problem) => !expected.test(problem) && !finder.has(problem))).toEqual([]);
    });
});
