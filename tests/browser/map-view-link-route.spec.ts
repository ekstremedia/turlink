// The selected public route in `/kart` view links (`docs/web-map.md`, "Addresses"):
//   * opening a link with `r=<22-char base62>` on desktop and phone lays out the finder before applying the camera so
//     the link's centre lands in the middle of the remaining map area, opens the exact route/outing on the public tab
//     without `leadTo`, without framing to the route's bounds, and without starting follow;
//   * pasting a link (`hashchange`) with `r=` while the finder is closed also lays out the finder before setting the
//     camera;
//   * selecting a public route writes `&r=<22 chars>` to `location.hash`, and closing the preview removes `r=`;
//   * an unknown / 404 route id still opens the link's camera and shows that the route is not there;
//   * during an active recording, pasting a link with `r=` moves the camera without opening the finder or touching the
//     recording;
//   * private trips (own trip in review/follow, or `#walk=` share code) never write `r=` into `location.hash`.
import { expect, test, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { encodeRouteId } from '../../resources/js/map/view-link';
import { stopFollowing } from './follow-support';
import { steadyGeolocation } from './geolocation';
import { notice, outings, ROUND, uuid as outingUuid, withoutForecast } from './outings-support';
import { liveMapReady, pan, stubImagery, watchForProblems } from './support';

test.setTimeout(90_000);
test.beforeEach(({ context }) => withoutForecast(context));

const nb = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;
const HERE = { latitude: 61.6365, longitude: 8.3135, accuracy: 8 };

const ROUTE_A = '0d6f0d0e-7a43-4a2c-9a39-000000000001';
const ROUTE_B = '0d6f0d0e-7a43-4a2c-9a39-000000000002';
const OUTING_A = '0d6f0d0e-7a43-4a2c-9a39-000000000091';
const UNKNOWN_ID = '0d6f0d0e-7a43-4a2c-9a39-000000000999';

const CODE_A = encodeRouteId(ROUTE_A)!;
const CODE_B = encodeRouteId(ROUTE_B)!;
const CODE_UNKNOWN = encodeRouteId(UNKNOWN_ID)!;

/** Route A lives far north-east of the link camera so any accidental framing would move the camera by > 1 degree. */
const ROUTES = new Map<string, { name: string; bounds: number[]; marker: [number, number]; withOutings?: boolean }>([
    [
        ROUTE_A,
        {
            name: 'Prøvestien langt borte',
            bounds: [9.5, 62.5, 9.7, 62.6],
            marker: [9.6, 62.55],
            withOutings: true,
        },
    ],
    [
        ROUTE_B,
        {
            name: 'Testløypa ved leiren',
            bounds: [8.312, 61.635, 8.318, 61.638],
            marker: [8.315, 61.6365],
        },
    ],
]);

function summaryOf(id: string) {
    const info = ROUTES.get(id)!;
    return {
        kind: 'route',
        id,
        label: 'named',
        name: info.name,
        activity: 'walking',
        special_types: [],
        grade_state: 'graded',
        grade: 'easy',
        shape: 'line',
        sections: 1,
        length_m: 1200,
        bounds: info.bounds,
        follow: false,
        follow_reason: 'catalogue.follow.too_long',
        ...(info.withOutings
            ? {
                  outings: [{ id: OUTING_A, covers_route: true, finish: 'loop', total_m: 1200 }],
              }
            : {}),
    };
}

function previewOf(id: string) {
    const info = ROUTES.get(id)!;
    const [west, south, east, north] = info.bounds as [number, number, number, number];
    return {
        revision: '7',
        result: { ...summaryOf(id), end: [east, north], restrictions: [] },
        preview: {
            lines: [
                [
                    [west, south],
                    [east, north],
                ],
            ],
            partial: false,
        },
        notice,
    };
}

function searchPage() {
    return {
        revision: '7',
        results: [...ROUTES.keys()].map((id, idx) => ({
            ...summaryOf(id),
            starts_inside: true,
            marker: ROUTES.get(id)!.marker,
            part: idx,
            drawing: [[0, 0, 120, 200, 240, 240]],
        })),
        notice,
    };
}

async function stubCatalogue(page: Page) {
    const asked: { searches: number; previews: string[] } = { searches: 0, previews: [] };
    await page.route('**/api/routes/**', async (route: Route) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/routes/map') return route.fulfill({ json: {} });
        if (url.pathname === '/api/routes/walkers') return route.fulfill({ json: { routes: [] } });
        if (url.pathname.endsWith('/reports')) return route.fulfill({ json: { reports: [] } });
        if (url.pathname.endsWith('/photos')) return route.fulfill({ json: { photos: [] } });
        if (url.pathname === '/api/routes/search') {
            asked.searches++;
            return route.fulfill({ json: searchPage() });
        }
        const whole = url.pathname.endsWith('/line');
        const id = url.pathname.split('/').at(whole ? -2 : -1)!;
        if (!ROUTES.has(id)) {
            if (!whole) asked.previews.push(id);
            return route.fulfill({ status: 404, json: { message: 'api.error.not_found' } });
        }
        if (whole) {
            const [west, south, east, north] = ROUTES.get(id)!.bounds as [number, number, number, number];
            return route.fulfill({
                json: {
                    revision: '7',
                    id,
                    exact: true,
                    lines: [
                        [
                            [west, south],
                            [east, north],
                        ],
                    ],
                    notice,
                },
            });
        }
        asked.previews.push(id);
        return route.fulfill({ json: previewOf(id) });
    });
    return asked;
}

/** Reads the live map's camera and checks where `(lat, lon)` projects inside `.map-terrain`. */
const readCameraAndTerrain = (page: Page, targetLat: number, targetLon: number) =>
    page.evaluate(
        ({ lat, lon }) => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any> | null;
            const terrain = document.querySelector('.map-terrain') as HTMLElement | null;
            const canvas = document.querySelector('.map-canvas') as HTMLElement | null;
            const map = host?.[Symbol.for('turlink.live-map')]?.map;
            const center = map.getCenter() as { lng: number; lat: number };
            const projected = map.project([lon, lat]) as { x: number; y: number };
            const tRect = terrain!.getBoundingClientRect();
            const cRect = canvas!.getBoundingClientRect();
            return {
                lat: center.lat,
                lon: center.lng,
                zoom: map.getZoom() as number,
                // Difference between projected target and middle of `.map-terrain`, in pixels.
                dx: Math.abs(cRect.left + projected.x - (tRect.left + tRect.width / 2)),
                dy: Math.abs(cRect.top + projected.y - (tRect.top + tRect.height / 2)),
                canvasMatchesTerrain:
                    Math.abs(cRect.width - tRect.width) <= 2 && Math.abs(cRect.height - tRect.height) <= 2,
            };
        },
        { lat: targetLat, lon: targetLon },
    );

for (const [label, viewport] of [
    ['desktop', { width: 1280, height: 800 }],
    ['phone', { width: 390, height: 844 }],
] as const) {
    test.describe(`view link with r= on ${label}`, () => {
        test.use({ viewport, permissions: ['geolocation'], geolocation: HERE });
        test.beforeEach(({ context }) => steadyGeolocation(context));

        test('lays out finder before camera on load and hashchange, keeps camera unframed, and skips leadTo/follow', async ({
            page,
            baseURL,
        }) => {
            const { foreign } = await stubImagery(page, baseURL!);
            const problems = watchForProblems(page, baseURL!);
            const asked = await stubCatalogue(page);

            const LINK_LAT = 61.6365;
            const LINK_LON = 8.3135;
            await page.goto(`/kart#13/${LINK_LAT}/${LINK_LON}&r=${CODE_A}`);
            await liveMapReady(page);

            // Finder is open on the public tab with the exact route previewed (NOT replaced by its outing via leadTo).
            await expect(page.getByTestId('map-finder')).toBeVisible();
            await expect(page.getByTestId('route-preview')).toBeVisible();
            const title = page.getByTestId('route-preview-title');
            await expect(title).toHaveText('Prøvestien langt borte');
            // It has the focus to be read out. With nothing to press it shows no ring, and the Tab key does not stop at it.
            await expect(title).toBeFocused();
            await expect(title).toHaveCSS('outline-style', 'none');
            await page.keyboard.press('Shift+Tab');
            await page.keyboard.press('Tab');
            await expect(title).not.toBeFocused();
            await expect(page.locator(':focus')).toHaveCSS('outline-style', 'solid');
            await expect(page.getByTestId('route-pick')).toHaveCount(0);
            await expect(page.getByTestId('route-card')).toHaveCount(0);
            await expect(page.getByTestId('map-pair')).toHaveCount(0);
            expect(asked.previews).toEqual([ROUTE_A]);

            // Camera stays on the link's coordinates (not framed to ROUTE_A's bounds at 62.55, 9.6)
            // and lands in the middle of the remaining `.map-terrain`.
            await page.waitForTimeout(400);
            const initial = await readCameraAndTerrain(page, LINK_LAT, LINK_LON);
            expect(initial.lat).toBeCloseTo(LINK_LAT, 3);
            expect(initial.lon).toBeCloseTo(LINK_LON, 3);
            expect(initial.zoom).toBeCloseTo(13, 1);
            expect(initial.canvasMatchesTerrain).toBe(true);
            expect(initial.dx).toBeLessThan(4);
            expect(initial.dy).toBeLessThan(4);

            // A link has no list behind it. Close it without sending a search area.
            await page.getByTestId('map-finder-close').click();
            await expect(page.getByTestId('route-preview')).toHaveCount(0);
            await expect(page.getByTestId('map-finder')).toHaveCount(0);
            expect(asked.searches).toBe(0);

            const PASTED_LAT = 61.72;
            const PASTED_LON = 8.45;
            await page.evaluate((hash) => {
                location.hash = hash;
            }, `#12.5/${PASTED_LAT}/${PASTED_LON}&r=${CODE_B}`);

            await expect(page.getByTestId('map-finder')).toBeVisible();
            await expect(page.getByTestId('route-preview')).toBeVisible();
            await expect(page.getByTestId('route-preview-title')).toHaveText('Testløypa ved leiren');

            await expect
                .poll(async () => (await readCameraAndTerrain(page, PASTED_LAT, PASTED_LON)).canvasMatchesTerrain, {
                    timeout: 10_000,
                })
                .toBe(true);
            await expect
                .poll(async () => (await readCameraAndTerrain(page, PASTED_LAT, PASTED_LON)).dx, { timeout: 10_000 })
                .toBeLessThan(4);
            const pasted = await readCameraAndTerrain(page, PASTED_LAT, PASTED_LON);
            expect(pasted.lat).toBeCloseTo(PASTED_LAT, 2);
            expect(pasted.lon).toBeCloseTo(PASTED_LON, 2);
            expect(pasted.zoom).toBeCloseTo(12.5, 1);
            expect(pasted.dy).toBeLessThan(4);

            expect(foreign).toEqual([]);
            expect(problems).toEqual([]);
        });
    });
}

test('a bare link restores the public preview and its camera, but a mailed route takes precedence', async ({
    page,
}) => {
    await stubCatalogue(page);
    const link = `/kart#13/61.6365/8.3135&-huts&r=${CODE_A}`;
    await page.goto(link);
    await expect(page.getByTestId('route-preview-title')).toHaveText('Prøvestien langt borte');
    await page.getByTestId('map-home').click();
    await page.locator('a[href="/kart/"]').click();
    await liveMapReady(page);
    await expect(page).toHaveURL(link);
    await expect(page.getByTestId('route-preview-title')).toHaveText('Prøvestien langt borte');
    const camera = await readCameraAndTerrain(page, 61.6365, 8.3135);
    expect(camera.dx).toBeLessThan(4);
    expect(camera.dy).toBeLessThan(4);
    await page.goto(`/kart?r=${ROUTE_B}`);
    await expect(page.getByTestId('route-preview-title')).toHaveText('Testløypa ved leiren');
});

test('a pasted link opens even when the map writes its own view over it at that moment', async ({ page, baseURL }) => {
    await stubImagery(page, baseURL!);
    await stubCatalogue(page);
    // The browser tells of a new fragment a moment after the paste, and a map that has just come to rest may write in
    // between. This listener is there before the page's own, and writes at that very moment.
    await page.addInitScript(() => {
        addEventListener('hashchange', () => {
            const own = (window as any).ownView as string | undefined;
            if (own) history.replaceState(history.state, '', own);
        });
    });
    await page.goto('/kart#13/61.6365/8.3135');
    await liveMapReady(page);
    // The map writes its view once it has been moved.
    await pan(page, 40, 0);
    await expect.poll(() => page.evaluate(() => location.hash)).not.toBe('#13/61.6365/8.3135');

    await page.evaluate((hash) => {
        (window as any).ownView = location.hash;
        location.hash = hash;
    }, `#12.5/61.72/8.45&r=${CODE_B}`);

    await expect(page.getByTestId('route-preview-title')).toHaveText('Testløypa ved leiren');
    await expect.poll(async () => (await readCameraAndTerrain(page, 61.72, 8.45)).lat).toBeCloseTo(61.72, 2);
    // The address is the link's again too.
    await expect.poll(() => page.evaluate(() => location.hash)).toContain(`&r=${CODE_B}`);
});

test('a route opened by its own link is shown, also when the first position comes before it', async ({
    page,
    context,
    baseURL,
}) => {
    await steadyGeolocation(context);
    await context.grantPermissions(['geolocation']);
    await stubImagery(page, baseURL!);
    await stubCatalogue(page);
    let answer = () => {};
    const held = new Promise<void>((done) => (answer = done));
    await page.route(`**/api/routes/${ROUTE_A}`, async (route) => {
        await held;
        await route.fallback();
    });
    const asked = page.waitForRequest(`**/api/routes/${ROUTE_A}`);
    await page.goto(`/kart?r=${ROUTE_A}`);
    await liveMapReady(page);
    await asked;
    await expect(page.getByTestId('map-finder')).toBeVisible();
    await context.setGeolocation(HERE);
    // The map goes where the person is by itself, once. That is no move of theirs.
    const lat = async () => (await readCameraAndTerrain(page, 62.55, 9.6)).lat;
    await expect.poll(lat).toBeCloseTo(HERE.latitude, 2);
    answer();
    await expect(page.getByTestId('route-preview-title')).toHaveText('Prøvestien langt borte');
    await expect.poll(lat).toBeCloseTo(62.55, 1);
});

test('selecting a public route updates location.hash with r=, and closing the preview removes it', async ({
    page,
    baseURL,
}) => {
    const { foreign } = await stubImagery(page, baseURL!);
    const problems = watchForProblems(page, baseURL!);
    await stubCatalogue(page);

    await page.goto('/kart#13/61.6365/8.3135');
    await liveMapReady(page);

    await page.getByTestId('map-find').click();
    await expect(page.getByTestId(`route-row-${ROUTE_B}`)).toBeVisible();
    await page.getByTestId(`route-row-${ROUTE_B}`).click();
    await expect(page.getByTestId('route-preview')).toBeVisible();

    await expect.poll(() => page.evaluate(() => location.hash), { timeout: 10_000 }).toContain(`&r=${CODE_B}`);

    // Pasting a camera-only link (without `r=`) closes the open public preview (leaving the finder open)
    // and panning afterwards does not resurrect `r=` in `location.hash`.
    await page.evaluate(() => {
        location.hash = '#12.8/61.68/8.38';
    });
    await expect(page.getByTestId('route-preview')).toHaveCount(0);
    await expect(page.getByTestId('map-finder')).toBeVisible();
    await pan(page, 40, 0);
    await page.waitForTimeout(500);
    const afterCameraOnly = await page.evaluate(() => location.hash);
    expect(afterCameraOnly).toMatch(/^#\d/);
    expect(afterCameraOnly).not.toContain('r=');

    // Pasting a link with `r=` while on Mine switches to the public tab and previews the route.
    await page.getByTestId('route-tab-mine').click();
    await expect(page.getByTestId('map-finder-mine-view')).toBeVisible();
    await page.evaluate((hash) => {
        location.hash = hash;
    }, `#13/61.6365/8.3135&r=${CODE_B}`);
    await expect(page.getByTestId('route-preview')).toBeVisible();
    await expect(page.getByTestId('route-preview-title')).toHaveText('Testløypa ved leiren');

    // Closing the preview removes `r=` from `location.hash`.
    await page.getByTestId('map-finder-close').click();
    await expect(page.getByTestId('route-preview')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => location.hash), { timeout: 10_000 }).not.toContain('r=');

    expect(foreign).toEqual([]);
    expect(problems).toEqual([]);
});

test('a followable public outing link does not auto-follow, and following keeps r= until stopped', async ({
    page,
    baseURL,
}) => {
    const { foreign } = await stubImagery(page, baseURL!);
    const problems = watchForProblems(page, baseURL!);
    await outings(page);

    const outingId = outingUuid(ROUND.n);
    const outingCode = encodeRouteId(outingId)!;
    await page.goto(`/kart#13/61.6365/8.3135&r=${outingCode}`);
    await liveMapReady(page);

    // Followable outing opens in preview without auto-following.
    await expect(page.getByTestId('route-preview')).toBeVisible();
    await expect(page.getByTestId('route-follow')).toBeVisible();
    await expect(page.getByTestId('map-pair')).toHaveCount(0);

    // Pressing Follow starts following and closes the finder, yet `r=` stays in `location.hash` for the followed outing.
    await page.getByTestId('route-follow').click();
    await expect(page.getByTestId('map-pair')).toBeVisible();
    await expect(page.getByTestId('map-finder')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => location.hash), { timeout: 10_000 }).toContain(`&r=${outingCode}`);

    // Stopping follow removes `r=` from `location.hash`.
    await stopFollowing(page);
    await expect.poll(() => page.evaluate(() => location.hash), { timeout: 10_000 }).not.toContain('r=');

    expect(foreign).toEqual([]);
    expect(problems).toEqual([]);
});

test('unknown / 404 route id still opens the link camera and tells the user the route is not there', async ({
    page,
    baseURL,
}) => {
    const { foreign } = await stubImagery(page, baseURL!);
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await stubCatalogue(page);

    await page.goto(`/kart#13/61.6365/8.3135&r=${CODE_UNKNOWN}`);
    await liveMapReady(page);

    await expect(page.getByTestId('map-finder')).toBeVisible();
    await expect(page.getByTestId('route-preview')).toBeVisible();
    await expect(page.getByTestId('route-preview-state')).toHaveText(nb['routes.state.not_found']!);

    const cam = await readCameraAndTerrain(page, 61.6365, 8.3135);
    expect(cam.lat).toBeCloseTo(61.6365, 3);
    expect(cam.lon).toBeCloseTo(8.3135, 3);
    expect(cam.zoom).toBeCloseTo(13, 1);

    expect(foreign).toEqual([]);
    expect(pageErrors).toEqual([]);
});

test.describe('during an active recording and with private trips', () => {
    test.use({ permissions: ['geolocation'], geolocation: HERE });
    test.beforeEach(({ context }) => steadyGeolocation(context));

    test('pasting r= while recording moves the camera without opening the finder or touching the walk', async ({
        page,
        baseURL,
    }) => {
        const { foreign } = await stubImagery(page, baseURL!);
        const problems = watchForProblems(page, baseURL!);
        const asked = await stubCatalogue(page);

        await page.goto('/kart');
        await liveMapReady(page);

        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'recording');

        await page.evaluate((hash) => {
            location.hash = hash;
        }, `#12/62.1/9.2&r=${CODE_A}`);

        await expect
            .poll(async () => (await readCameraAndTerrain(page, 62.1, 9.2)).lat, { timeout: 10_000 })
            .toBeCloseTo(62.1, 2);
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'recording');
        await expect(page.getByTestId('map-finder')).toHaveCount(0);
        expect(asked.previews).toEqual([]);

        // Discard so no recording is left in IndexedDB.
        await page.getByTestId('map-finish').click();
        await page.getByTestId('map-finish-discard').click();
        await page.getByTestId('map-discard-confirm').click();
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'idle');

        expect(foreign).toEqual([]);
        expect(problems).toEqual([]);
    });

    test('private trips (own trip in review/follow and #walk= share code) never write r= to location.hash', async ({
        page,
        baseURL,
    }) => {
        // Use the shortest recording interval (2 s) so saving a local trip takes ~2.2 s instead of waiting for the default.
        await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
        const { foreign } = await stubImagery(page, baseURL!);
        const problems = watchForProblems(page, baseURL!);
        await stubCatalogue(page);
        const shareCode = 'AbCdEfGhIjKlMnOpQrStUv';
        await page.route(`**/api/shared/${shareCode}*`, (route) =>
            route.fulfill({
                status: 200,
                json: {
                    trip: {
                        uuid: '11111111-1111-4111-8111-111111111111',
                        name: 'Delt prøvetur',
                        started_at_ms: 1780300800000,
                        totals: { distance_m: 1200, ascent_m: 40, duration_s: 900 },
                    },
                    track: {
                        lon: [8.3135, 8.316],
                        lat: [61.6365, 61.637],
                        ele: [500, 540],
                        starts: [0],
                    },
                },
            }),
        );

        await page.goto(`/kart#13/61.6365/8.3135&walk=${shareCode}`);
        await liveMapReady(page);
        await expect(page.getByTestId('map-pair')).toBeVisible();
        await pan(page, 60, 0);
        await page.waitForTimeout(500);
        const hashWithSharedWalk = await page.evaluate(() => location.hash);
        expect(hashWithSharedWalk).toMatch(/^#\d/);
        expect(hashWithSharedWalk).not.toContain('r=');
        expect(hashWithSharedWalk).not.toContain('walk=');

        // Stop following the shared walk.
        await stopFollowing(page);

        // 2. Record and save a short local trip, open it in review and follow it: `r=` never appears.
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'recording');
        // Feed walking-speed fixes spaced past the default 2 s recording interval so the trip has >= 2 fixes and can save.
        await page.waitForTimeout(2200);
        await page.context().setGeolocation({ latitude: 61.63665, longitude: 8.3135, accuracy: 8 });
        await page.waitForTimeout(2200);
        await page.context().setGeolocation({ latitude: 61.6368, longitude: 8.3135, accuracy: 8 });
        await page.waitForTimeout(400);
        await page.getByTestId('map-finish').click();
        await expect(page.getByTestId('map-finish-save')).toBeVisible({ timeout: 10_000 });
        await page.getByTestId('map-finish-save').click();
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'idle');

        // Open the saved trip in "Mine and shared" -> Review -> Follow.
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        const ownRow = page.locator('[data-testid^="map-trip-"]').first();
        await expect(ownRow).toBeVisible();
        await ownRow.click();
        await expect(page.getByTestId('map-review')).toBeVisible();
        await page.waitForTimeout(500);
        expect(await page.evaluate(() => location.hash)).not.toContain('r=');

        await page.getByTestId('map-review-follow').click();
        await expect(page.getByTestId('map-pair')).toBeVisible();
        await pan(page, -40, 0);
        await page.waitForTimeout(500);
        const hashWithOwnFollow = await page.evaluate(() => location.hash);
        expect(hashWithOwnFollow).toMatch(/^#\d/);
        expect(hashWithOwnFollow).not.toContain('r=');

        expect(foreign).toEqual([]);
        expect(problems).toEqual([]);
    });
});
