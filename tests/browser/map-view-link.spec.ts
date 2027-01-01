// Opening a `/kart` view link in a real browser (`docs/web-map.md`, "Addresses"):
//   * opening a link with location allowed shows the position dot without moving the camera, while the locate button
//     still centres on the person;
//   * opening a 3D link (with custom bearing & tilt, and also tilt 0) switches kart3d to 3D and holds the link's
//     bearing and pitch after kart3d's own easing settles;
//   * opening a link with satellite / details overlay shows those layers without writing them to `localStorage`, and
//     toggling one switch saves that switch alone;
//   * pasting a link (`hashchange`) updates camera, mode and layers without reloading, ends following, and ignores
//     broken fragments;
//   * `#walk=` and `#find` keep working alone and beside a view.
//
// Any test showing the Satellite layer answers the imagery host from the shared stub and fails on any other
// external origin (AGENTS.md).
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { axeViolations, TARGET } from './accessibility';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { steadyGeolocation } from './geolocation';
import { withoutForecast } from './outings-support';
import { emptyCatalogue, liveMapReady, pan, stubImagery, watchForProblems } from './support';

const nb = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;

test.setTimeout(90_000);
test.beforeEach(({ context }) => withoutForecast(context));
test.beforeEach(({ page }) => emptyCatalogue(page));

/** Reads the live map's camera, terrain and layer visibility directly from the MapLibre instance. */
const readMap = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any> | null;
        const map = host?.[Symbol.for('turlink.live-map')]?.map;
        const center = map.getCenter() as { lng: number; lat: number };
        const terrain = map.getTerrain() as { source: string } | null;
        return {
            lat: center.lat,
            lon: center.lng,
            zoom: map.getZoom() as number,
            bearing: map.getBearing() as number,
            pitch: map.getPitch() as number,
            terrain: terrain ? (map.getSource(terrain.source)?.type as string) : null,
            layers: map.getStyle().layers.map((layer: { id: string }) => layer.id) as string[],
            peakVisible: map.getLayoutProperty('peak', 'visibility') !== 'none',
            isMoving: map.isMoving() as boolean,
        };
    });

test('a link from before the map moved opens it with the query and the fragment', async ({ page, baseURL }) => {
    const problems = watchForProblems(page, baseURL!);
    await page.goto('/en/map?from=old#13.5/61.6365/8.3135/25');
    await liveMapReady(page);
    await expect(page).toHaveURL('/en/kart?from=old#13.5/61.6365/8.3135/25');
    expect(problems).toEqual([]);
});

test('returns from the profile and forgets the view on sign-out', async ({ page }) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await register(page, (key) => nb[key]!);
    const link = '/kart#13/61.6/8.4&-huts';
    await page.goto(link);
    await liveMapReady(page);
    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-profile').click();
    await expect(page).toHaveURL('/profil');
    await page.locator('a[href="/kart/"]').click();
    await liveMapReady(page);
    await expect(page).toHaveURL(link);

    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-logout').click();
    await expect(page).toHaveURL('/kart');
    await liveMapReady(page);
    await expect(page).toHaveURL('/kart');
    expect(await page.evaluate(() => sessionStorage.getItem('turlink-map-view'))).toBeNull();
});

test.describe('with location allowed', () => {
    const HERE = { latitude: 59.9139, longitude: 10.7522, accuracy: 8 };
    test.use({ permissions: ['geolocation'], geolocation: HERE });
    test.beforeEach(({ context }) => steadyGeolocation(context));

    test('opens on the link’s camera, keeps it across the first GPS fix, and still centres on locate', async ({
        page,
        baseURL,
    }) => {
        const { foreign } = await stubImagery(page, baseURL!);
        const problems = watchForProblems(page, baseURL!);

        await page.goto('/kart#13.5/61.6365/8.3135/25');
        await liveMapReady(page);

        // Position dot arrives from geolocation, yet the camera stays on the link's coordinates.
        await expect(page.getByTestId('map-position')).toBeVisible();
        await page.waitForTimeout(400);
        const opened = await readMap(page);
        expect(opened.lat).toBeCloseTo(61.6365, 3);
        expect(opened.lon).toBeCloseTo(8.3135, 3);
        expect(opened.zoom).toBeCloseTo(13.5, 1);
        expect(opened.bearing).toBeCloseTo(25, 1);
        expect(opened.terrain).toBeNull();
        expect(opened.pitch).toBe(0);

        // The locate button still centres on the person and enters follow.
        await page.getByTestId('map-locate').click();
        await expect
            .poll(async () => Math.abs((await readMap(page)).lat - HERE.latitude), { timeout: 10_000 })
            .toBeLessThan(0.01);
        await expect(page.getByTestId('map-locate')).toHaveAttribute('data-state', 'follow');

        // Pasting a new link (`hashchange`) moves the camera without reloading and ends following.
        const marker = await page.evaluate(() => {
            (window as unknown as Record<string, unknown>).__noReload = true;
            location.hash = '#12/62.1/9.2/-15';
            return true;
        });
        expect(marker).toBe(true);
        await expect.poll(async () => (await readMap(page)).lat, { timeout: 10_000 }).toBeCloseTo(62.1, 2);
        const pasted = await readMap(page);
        expect(pasted.lon).toBeCloseTo(9.2, 2);
        expect(pasted.zoom).toBeCloseTo(12, 1);
        expect(pasted.bearing).toBeCloseTo(-15, 1);
        await expect(page.getByTestId('map-locate')).not.toHaveAttribute('data-state', 'follow');
        expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__noReload)).toBe(true);

        // Broken and out-of-range fragments change nothing (camera, overlay, mode, and follow stay intact).
        await page.getByTestId('map-locate').click();
        await expect(page.getByTestId('map-locate')).toHaveAttribute('data-state', 'follow');
        const beforeBroken = await readMap(page);
        for (const bad of ['#not-a-valid-view', '#99/61.5/8.8', '#14/95/8.8', '#14/61.5/8.8/0/90']) {
            await page.evaluate((hash) => {
                location.hash = hash;
            }, bad);
        }
        await page.waitForTimeout(200);
        const afterBroken = await readMap(page);
        expect(afterBroken.lat).toBeCloseTo(beforeBroken.lat, 3);
        expect(afterBroken.lon).toBeCloseTo(beforeBroken.lon, 3);
        expect(afterBroken.zoom).toBeCloseTo(beforeBroken.zoom, 1);
        expect(afterBroken.bearing).toBeCloseTo(beforeBroken.bearing, 1);
        expect(afterBroken.pitch).toBe(beforeBroken.pitch);
        expect(afterBroken.terrain).toBe(beforeBroken.terrain);
        await expect(page.getByTestId('map-locate')).toHaveAttribute('data-state', 'follow');

        expect(foreign).toEqual([]);
        expect(problems).toEqual([]);
    });

    test('leaves an active recording untouched when links, #walk= or broken fragments are pasted', async ({
        page,
        baseURL,
    }) => {
        const { foreign } = await stubImagery(page, baseURL!);
        const problems = watchForProblems(page, baseURL!);

        const sharedCalls: string[] = [];
        await page.route('**/api/shared/*', (route) => {
            sharedCalls.push(new URL(route.request().url()).pathname);
            return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
        });

        await page.goto('/kart');
        await liveMapReady(page);
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'recording');
        await expect(page.getByTestId('map-numbers')).toBeVisible();

        // Pasting a view link moves the camera without interrupting the recording.
        await page.evaluate(() => {
            location.hash = '#13/61.6/8.4';
        });
        await expect.poll(async () => (await readMap(page)).lat, { timeout: 10_000 }).toBeCloseTo(61.6, 2);
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'recording');

        // Pasting `#walk=` or `#find` during a recording does not start a shared follow, open finder, or stop recording.
        const code = 'AbCdEfGhIjKlMnOpQrStUv';
        await page.evaluate((hash) => {
            location.hash = hash;
        }, `#13/61.6/8.4&walk=${code}&find`);
        await page.waitForTimeout(250);
        expect(sharedCalls).toEqual([]);
        await expect(page.getByTestId('map-finder')).toHaveCount(0);
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'recording');

        // Broken fragment also leaves the recording untouched.
        await page.evaluate(() => {
            location.hash = '#99/999/999';
        });
        await page.waitForTimeout(200);
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'recording');

        expect(foreign).toEqual([]);
        expect(problems).toEqual([]);
    });

    test('returns through the front page in the same tab and language chosen there, even after a quick layer change', async ({
        page,
        context,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        const hash = '#14.2/61.5/8.8/25';
        await page.goto('/kart' + hash);
        await liveMapReady(page);
        await page.getByTestId('map-layers').click();
        // Both changes and the departure fit inside one 400 ms address write interval.
        await page.evaluate(async () => {
            for (const id of ['map-layer-peaks', 'map-layer-huts', 'map-home']) {
                document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click();
                await Promise.resolve();
            }
        });
        await expect(page).toHaveURL('/');
        await page.locator('.lang summary').click();
        await page.locator('.lang [hreflang="en"]').click();
        await page.locator('a[href="/en/kart/"]').click();
        await liveMapReady(page);
        await expect(page).toHaveURL('/en/kart' + hash + '&-huts&-peaks');
        await expect(page.getByTestId('map-position')).toBeVisible();
        const restored = await readMap(page);
        expect(restored.lat).toBeCloseTo(61.5, 3);
        expect(restored.lon).toBeCloseTo(8.8, 3);
        expect(restored.zoom).toBeCloseTo(14.2, 1);
        expect(restored.bearing).toBeCloseTo(25, 1);
        expect(restored.peakVisible).toBe(false);
        await page.getByTestId('map-layers').click();
        await expect(page.getByTestId('map-layer-huts')).toHaveAttribute('data-state', 'off');

        const fresh = await context.newPage();
        await fresh.goto('/en/kart');
        await liveMapReady(fresh);
        await expect(fresh.getByTestId('map-position')).toBeVisible();
        await expect(fresh).toHaveURL('/en/kart');
        await expect.poll(async () => (await readMap(fresh)).lat).toBeCloseTo(HERE.latitude, 2);
        await fresh.close();
        expect(problems).toEqual([]);
    });

    test('recovers a recording before considering a remembered view', async ({ page }) => {
        await page.goto('/kart#14/61.5/8.8&-huts');
        await liveMapReady(page);
        await page.getByTestId('map-home').click();
        await page.locator('a[href="/kart/"]').click();
        await liveMapReady(page);
        await expect(page).toHaveURL('/kart#14/61.5/8.8&-huts');
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'recording');
        await page.getByTestId('map-home').click();
        await page.getByTestId('map-leave-go').click();
        await page.locator('a[href="/kart/"]').click();
        await liveMapReady(page);
        await expect(page.getByTestId('map-screen')).toHaveAttribute('data-walk', 'recording');
        await expect(page).toHaveURL('/kart');
        await expect.poll(async () => (await readMap(page)).lat).toBeCloseTo(HERE.latitude, 2);
    });

    test('keeps an untouched /kart plain across startup and the first automatic GPS fix', async ({ page, baseURL }) => {
        const { foreign } = await stubImagery(page, baseURL!);
        const problems = watchForProblems(page, baseURL!);

        await page.goto('/kart');
        await liveMapReady(page);
        await expect(page.getByTestId('map-position')).toBeVisible();
        // Wait past the 400 ms throttle window after the first GPS fix settles.
        await page.waitForTimeout(600);
        expect(await page.evaluate(() => location.hash)).toBe('');

        expect(foreign).toEqual([]);
        expect(problems).toEqual([]);
    });
});

test(
    'opens a 3D link with custom bearing and tilt, and also tilt 0, holding both after kart3d settles',
    { tag: '@slow-3d' },
    async ({ page, baseURL }) => {
        // GitHub draws each of these three 3D views without a graphics card.
        test.setTimeout(180_000);
        const { foreign } = await stubImagery(page, baseURL!);
        const problems = watchForProblems(page, baseURL!);

        await page.goto('/kart#14/61.5/8.8/35/42');
        await liveMapReady(page);
        await expect(page.getByTestId('map-3d')).toHaveAttribute('aria-pressed', 'true');
        // Wait longer than kart3d's 600 ms pitch ease to confirm kart3d never overwrites the link's pitch with 60°.
        await page.waitForTimeout(900);
        const tilted = await readMap(page);
        expect(tilted.terrain).toBe('raster-dem');
        expect(tilted.bearing).toBeCloseTo(35, 1);
        expect(tilted.pitch).toBeCloseTo(42, 1);

        // 3D link with pitch 0: still 3D (terrain on), pitch holds at 0.
        await page.goto('/kart#14/61.5/8.8/20/0');
        await liveMapReady(page);
        await expect(page.getByTestId('map-3d')).toHaveAttribute('aria-pressed', 'true');
        await page.waitForTimeout(900);
        const flat3d = await readMap(page);
        expect(flat3d.terrain).toBe('raster-dem');
        expect(flat3d.bearing).toBeCloseTo(20, 1);
        expect(flat3d.pitch).toBeCloseTo(0, 1);

        // Switching back to a flat (2D) link via hashchange turns off terrain and 3D.
        await page.evaluate(() => {
            location.hash = '#13/61.5/8.8';
        });
        await expect(page.getByTestId('map-3d')).toHaveAttribute('aria-pressed', 'false');
        await expect.poll(async () => (await readMap(page)).terrain).toBeNull();
        expect((await readMap(page)).pitch).toBe(0);

        // Switching 2D -> 3D via hashchange turns on terrain and holds the link's bearing and tilt after kart3d settles.
        await page.evaluate(() => {
            location.hash = '#14/61.5/8.8/50/32';
        });
        await expect(page.getByTestId('map-3d')).toHaveAttribute('aria-pressed', 'true');
        await page.waitForTimeout(900);
        const backTo3d = await readMap(page);
        expect(backTo3d.terrain).toBe('raster-dem');
        expect(backTo3d.bearing).toBeCloseTo(50, 1);
        expect(backTo3d.pitch).toBeCloseTo(32, 1);

        expect(foreign).toEqual([]);
        expect(problems).toEqual([]);
    },
);

test('shows a link’s satellite and detail overlay without writing to localStorage, and toggling one switch saves only it', async ({
    page,
    baseURL,
}) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!);
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`));
    page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()}`));

    await page.goto('/kart#14/61.5/8.8&satellite&paths&-peaks');
    await liveMapReady(page);

    // Map shows Satellite with Esri credits, peaks off. The retired paths word has no effect.
    await expect.poll(async () => (await readMap(page)).layers).toContain('imagery');
    const state = await readMap(page);
    expect(state.layers).not.toContain('trail');
    expect(state.peakVisible).toBe(false);
    await expect(page.getByTestId('map-credits-box')).toContainText('Esri');

    // Layers menu reflects the overlay.
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layer-satellite')).toHaveAttribute('data-state', 'on');
    await expect(page.getByTestId('map-layer-paths')).toHaveCount(0);
    await expect(page.getByTestId('map-layer-peaks')).toHaveAttribute('data-state', 'off');

    // Nothing from the overlay was written to localStorage.
    const storedBefore = await page.evaluate(() => localStorage.getItem('turlink-record'));
    expect(storedBefore).toBeNull();

    // Toggling one switch (peaks -> on) saves peaks=true and leaves the default base map alone.
    await page.getByTestId('map-layer-peaks').click();
    await expect(page.getByTestId('map-layer-peaks')).toHaveAttribute('data-state', 'on');
    const storedAfter = await page.evaluate(() => JSON.parse(localStorage.getItem('turlink-record') || 'null'));
    expect(storedAfter).toMatchObject({ layer: 'outdoor', peaks: true });
    expect(storedAfter).not.toHaveProperty('paths');
    // Satellite stays active in the overlay.
    await expect(page.getByTestId('map-layer-satellite')).toHaveAttribute('data-state', 'on');
    await expect(page.getByTestId('map-layer-paths')).toHaveCount(0);

    expect(imagery.length).toBeGreaterThan(0);
    expect(foreign).toEqual([]);
    expect(problems).toEqual([]);
});

test('#find and #walk= still work alone and beside a view', async ({ page, baseURL }) => {
    const { foreign } = await stubImagery(page, baseURL!);
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    // `#find` alone opens the finder.
    await page.goto('/kart#find');
    await expect(page.getByTestId('map-finder')).toBeVisible();

    // `#find` beside a view opens the finder AND sets the camera.
    await page.goto('/kart#13/61.6/8.4&find');
    await liveMapReady(page);
    await expect(page.getByTestId('map-finder')).toBeVisible();
    const withFind = await readMap(page);
    expect(withFind.lat).toBeCloseTo(61.6, 2);
    expect(withFind.lon).toBeCloseTo(8.4, 2);

    // `#walk=` alone strips the fragment and calls `/api/shared/<code>`.
    const sharedCalls: string[] = [];
    await page.route('**/api/shared/*', (route) => {
        sharedCalls.push(new URL(route.request().url()).pathname);
        return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    });
    const code = 'AbCdEfGhIjKlMnOpQrStUv';
    await page.goto(`/kart#walk=${code}`);
    await liveMapReady(page);
    await expect.poll(() => sharedCalls).toContain(`/api/shared/${code}`);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('');

    // `#walk=` beside a view strips `walk=` while keeping the view fragment and calling `/api/shared/<code>`.
    sharedCalls.length = 0;
    await page.goto(`/kart#13/61.6/8.4&walk=${code}`);
    await liveMapReady(page);
    await expect.poll(() => sharedCalls).toContain(`/api/shared/${code}`);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#13/61.6/8.4');
    const withWalk = await readMap(page);
    expect(withWalk.lat).toBeCloseTo(61.6, 2);
    expect(withWalk.lon).toBeCloseTo(8.4, 2);

    // `#find` and `#walk=` also work via `hashchange` without reloading.
    sharedCalls.length = 0;
    await page.evaluate(() => {
        location.hash = '#find';
    });
    await expect(page.getByTestId('map-finder')).toBeVisible();
    const code2 = 'ZyXwVuTsRqPoNmLkJiHgFe';
    await page.evaluate((hash) => {
        location.hash = hash;
    }, `#12.5/61.7/8.5&walk=${code2}`);
    await expect.poll(() => sharedCalls).toContain(`/api/shared/${code2}`);
    await expect.poll(() => page.evaluate(() => location.hash)).toBe('#12.5/61.7/8.5');
    await expect.poll(async () => (await readMap(page)).lat, { timeout: 10_000 }).toBeCloseTo(61.7, 2);

    expect(foreign).toEqual([]);
    expect(pageErrors).toEqual([]);
});

test('writes the address on interaction without growing history, preserves Inertia state, restores on reload, and keeps the fragment across language switches', async ({
    page,
    baseURL,
}) => {
    // Without a graphics card, as on GitHub, each of these maps takes many seconds to draw.
    test.setTimeout(180_000);
    const { imagery, foreign } = await stubImagery(page, baseURL!);
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`));
    page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()}`));

    const requestUrls: string[] = [];
    page.on('request', (request) => requestUrls.push(request.url()));

    await page.goto('/kart');
    await liveMapReady(page);

    // An untouched `/kart` stays plain after startup settles.
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => location.hash)).toBe('');

    const historyBefore = await page.evaluate(() => ({
        length: history.length,
        hasState: history.state !== null && typeof history.state === 'object',
        component: (history.state as { page?: { component?: string } } | null)?.page?.component ?? null,
    }));
    expect(historyBefore.hasState).toBe(true);
    expect(historyBefore.component).toBe('Map');

    // Panning and zooming updates `location.hash`.
    await pan(page, 80, -50);
    await expect.poll(() => page.evaluate(() => location.hash), { timeout: 10_000 }).toMatch(/^#\d/);
    const afterPan = await page.evaluate(() => location.hash);

    await page.getByTestId('map-zoom-in').click();
    await expect.poll(() => page.evaluate(() => location.hash), { timeout: 10_000 }).not.toBe(afterPan);

    // Toggling 3D writes the 5-number 3D camera pose (after kart3d eases tilt).
    await page.getByTestId('map-3d').click();
    await expect(page.getByTestId('map-3d')).toHaveAttribute('aria-pressed', 'true');
    await expect
        .poll(() => page.evaluate(() => location.hash), { timeout: 10_000 })
        .toMatch(/^#[\d.]+\/-?[\d.]+\/-?[\d.]+\/-?[\d.]+\/[1-9]\d*/);

    // Toggling Satellite and a map detail updates the fragment.
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-satellite').click();
    await page.getByTestId('map-layer-peaks').click();
    await expect.poll(() => page.evaluate(() => location.hash), { timeout: 10_000 }).toContain('&satellite&-peaks');
    // Close layers panel and wait for any trailing throttled write to settle.
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);

    const writtenHash = await page.evaluate(() => location.hash);
    const beforeReload = await readMap(page);

    // `history.length` stood still and Inertia's `history.state` survived `replaceState`.
    const historyAfter = await page.evaluate(() => ({
        length: history.length,
        component: (history.state as { page?: { component?: string } } | null)?.page?.component ?? null,
    }));
    expect(historyAfter.length).toBe(historyBefore.length);
    expect(historyAfter.component).toBe('Map');

    // Reloading restores the same camera, 3D mode, base layer and detail switches.
    await page.reload();
    await liveMapReady(page);
    await expect(page.getByTestId('map-3d')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await readMap(page)).layers).toContain('imagery');
    await page.waitForTimeout(900);
    const afterReload = await readMap(page);
    expect(afterReload.lat).toBeCloseTo(beforeReload.lat, 2);
    expect(afterReload.lon).toBeCloseTo(beforeReload.lon, 2);
    expect(afterReload.zoom).toBeCloseTo(beforeReload.zoom, 1);
    expect(afterReload.pitch).toBeCloseTo(beforeReload.pitch, 0);
    expect(afterReload.terrain).toBe('raster-dem');
    expect(afterReload.layers).not.toContain('trail');
    expect(afterReload.peakVisible).toBe(false);

    // Language links in `MapMenu.vue` carry the fragment and keep the view on navigation.
    await page.getByTestId('map-menu').click();
    const canvas = await page.locator('.maplibregl-canvas').first().elementHandle();
    const enLink = page.getByTestId('map-language-en');
    await expect(enLink).toBeVisible();
    expect(await enLink.getAttribute('href')).toBe(`/en/kart/${writtenHash}`);
    await enLink.click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    expect(await canvas!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(page.locator('.maplibregl-canvas').first()).toHaveAccessibleName('Map');
    await expect(page).toHaveURL(new RegExp(`/en/kart${writtenHash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    await liveMapReady(page);
    await expect(page.getByTestId('map-3d')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await readMap(page)).layers).toContain('imagery');

    // No network request ever carried the `#` fragment.
    expect(requestUrls.filter((url) => url.includes('#'))).toEqual([]);
    expect(imagery.length).toBeGreaterThan(0);
    expect(foreign).toEqual([]);
    expect(problems).toEqual([]);
});

test('share view button copies on desktop, reports refused clipboard, sits last in map-tools at >= 44px, and passes axe', async ({
    page,
    baseURL,
}) => {
    const { foreign } = await stubImagery(page, baseURL!);
    const problems = watchForProblems(page, baseURL!);

    await page.addInitScript(() => {
        const w = window as unknown as Record<string, unknown>;
        w.__copied = [] as string[];
        w.__denyClipboard = false;
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: async (text: string) => {
                    if (w.__denyClipboard) throw new DOMException('Denied', 'NotAllowedError');
                    (w.__copied as string[]).push(text);
                },
            },
        });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    // The map's two public reads can start after the base map is ready. Count the share gesture separately.
    await Promise.all([
        page.waitForResponse('**/api/routes/map'),
        page.waitForResponse('**/api/routes/walkers'),
        page.goto('/kart'),
    ]);
    await liveMapReady(page);

    // Copying the link needs no request or stored share.
    const apiRequests: string[] = [];
    page.on('request', (request) => {
        if (request.url().includes('/api/') || request.url().includes('/account/')) apiRequests.push(request.url());
    });

    const shareBtn = page.getByTestId('map-view-share');
    await expect(shareBtn).toBeVisible();
    await expect(shareBtn).toHaveAttribute('aria-label', nb['map.tools.share']);

    // Last button in map-tools, inside viewport, >= 44x44 px across desktop, phone portrait and phone landscape.
    for (const [width, height] of [
        [1280, 800],
        [390, 844],
        [375, 667],
        [667, 375],
        [844, 390],
    ] as const) {
        await page.setViewportSize({ width, height });
        const lastTestId = await page.getByTestId('map-tools').locator('button').last().getAttribute('data-testid');
        expect(lastTestId, `${width}x${height}`).toBe('map-view-share');
        await expect(shareBtn, `${width}x${height}`).toBeVisible();
        const box = (await shareBtn.boundingBox())!;
        expect(box.width, `${width}x${height} width`).toBeGreaterThanOrEqual(TARGET);
        expect(box.height, `${width}x${height} height`).toBeGreaterThanOrEqual(TARGET);
        expect(box.x, `${width}x${height} left`).toBeGreaterThanOrEqual(0);
        expect(box.y, `${width}x${height} top`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `${width}x${height} right`).toBeLessThanOrEqual(width + 0.5);
        expect(box.y + box.height, `${width}x${height} bottom`).toBeLessThanOrEqual(height + 0.5);
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    await shareBtn.click();
    await expect(page.getByTestId('map-toast')).toHaveText(nb['map.tools.share_copied']);
    const copied = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
    expect(copied).toHaveLength(1);
    expect(copied[0]).toMatch(new RegExp(`^${baseURL!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/kart#\\d`));
    expect(apiRequests).toEqual([]);

    // Refused clipboard announces the failure.
    await page.evaluate(() => ((window as unknown as { __denyClipboard: boolean }).__denyClipboard = true));
    await shareBtn.click();
    await expect(page.getByTestId('map-toast')).toHaveText([
        nb['map.tools.share_failed'],
        nb['map.tools.share_copied'],
    ]);

    // axe-core in both dark and light themes with the button present.
    for (const theme of ['dark', 'light']) {
        await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
        expect(await axeViolations(page), `axe (${theme})`).toEqual([]);
    }

    expect(foreign).toEqual([]);
    expect(problems).toEqual([]);
});

test.describe('share view button on touch', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    test('uses navigator.share on touch, stays silent on AbortError, and fits portrait and landscape', async ({
        page,
        baseURL,
    }) => {
        const { foreign } = await stubImagery(page, baseURL!);
        const problems = watchForProblems(page, baseURL!);

        await page.addInitScript(() => {
            const w = window as unknown as Record<string, unknown>;
            w.__shared = [] as Array<{ url?: string }>;
            w.__abortShare = false;
            Object.defineProperty(navigator, 'share', {
                configurable: true,
                value: async (data: { url?: string }) => {
                    if (w.__abortShare) throw new DOMException('Cancelled', 'AbortError');
                    (w.__shared as Array<{ url?: string }>).push(data);
                },
            });
        });

        await page.goto('/kart');
        await liveMapReady(page);

        const shareBtn = page.getByTestId('map-view-share');
        for (const [width, height] of [
            [390, 844],
            [375, 667],
            [667, 375],
            [844, 390],
        ] as const) {
            await page.setViewportSize({ width, height });
            const lastTestId = await page.getByTestId('map-tools').locator('button').last().getAttribute('data-testid');
            expect(lastTestId, `${width}x${height}`).toBe('map-view-share');
            const box = (await shareBtn.boundingBox())!;
            expect(box.width, `${width}x${height} width`).toBeGreaterThanOrEqual(TARGET);
            expect(box.height, `${width}x${height} height`).toBeGreaterThanOrEqual(TARGET);
            expect(box.x, `${width}x${height} left`).toBeGreaterThanOrEqual(0);
            expect(box.y, `${width}x${height} top`).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width, `${width}x${height} right`).toBeLessThanOrEqual(width + 0.5);
            expect(box.y + box.height, `${width}x${height} bottom`).toBeLessThanOrEqual(height + 0.5);
        }

        await page.setViewportSize({ width: 390, height: 844 });
        await shareBtn.tap();
        const shared = await page.evaluate(() => (window as unknown as { __shared: Array<{ url?: string }> }).__shared);
        expect(shared).toHaveLength(1);
        expect(shared[0]?.url).toMatch(new RegExp(`^${baseURL!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/kart#\\d`));
        await expect(page.getByTestId('map-toast')).toHaveCount(0);

        // Dismissing the native share sheet is silent.
        await page.evaluate(() => ((window as unknown as { __abortShare: boolean }).__abortShare = true));
        await shareBtn.tap();
        await page.waitForTimeout(200);
        await expect(page.getByTestId('map-toast')).toHaveCount(0);

        expect(foreign).toEqual([]);
        expect(problems).toEqual([]);
    });
});

test('an Android visitor can stay in the browser or explicitly open the same view in the app', async ({
    browser,
    baseURL,
}) => {
    const page = await browser.newPage({
        baseURL,
        userAgent: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
    });
    try {
        await withoutForecast(page.context());
        await page.goto('/en');
        const open = page.getByRole('link', { name: 'Open the map' });
        await expect(open).toHaveAttribute('href', '/en/kart/');
        await open.click();
        await expect(page.getByTestId('map-menu')).toBeVisible();
        await expect(page).toHaveURL('/en/kart');
        await page.goBack();
        await expect(page).toHaveURL('/en');
        await page.goto('/nn/kart/?keep=yes#13.5/61.6365/8.3135/25');
        await page.getByTestId('map-menu').click();
        await expect(page).toHaveURL('/nn/kart?keep=yes#13.5/61.6365/8.3135/25');
        await expect(page.getByTestId('map-menu-open-app')).toHaveAttribute(
            'href',
            /^intent:\/\/turlink\.no\/nn\/kart\?keep=yes#13\.5\/61\.6365\/8\.3135\/25#Intent;scheme=https;package=no\.turlink\.app;/,
        );
        await page.getByTestId('map-language-es').click();
        await expect(page).toHaveURL('/es/kart#13.5/61.6365/8.3135/25');
    } finally {
        await page.close();
    }
});
