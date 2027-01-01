// The GPX editor changes only the map beneath an unfinished edit. All imagery is answered locally.
import { expect, test, type Page } from '@playwright/test';
import { inViewer, logRequests, mapStill, openPage, openTrip, pressRoute, showEditing, stubImagery } from './support';

test.setTimeout(90_000);

/** Opening the control itself is never a request for imagery. Both choices fit inside the map, including on a phone. */
async function openLayers(page: Page) {
    const toggle = page.getByTestId('gpx-layers');
    await expect(page.locator('.kart3d-rail button').first()).toHaveAttribute('data-testid', 'gpx-layers');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const menu = page.getByTestId('gpx-layers-menu');
    const bounds = (await page.locator('[data-map="host"]').boundingBox())!;
    const panel = (await menu.boundingBox())!;
    expect(panel.x).toBeGreaterThanOrEqual(bounds.x);
    expect(panel.y).toBeGreaterThanOrEqual(bounds.y);
    expect(panel.x + panel.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    expect(panel.y + panel.height).toBeLessThanOrEqual(bounds.y + bounds.height);
    await expect(menu.getByTestId('map-satellite-notice')).toContainText('Esri');
    await expect(menu.getByRole('link')).toHaveAttribute('href', /\/personvern#satellite$/);
    for (const id of ['gpx-outdoor', 'gpx-satellite']) {
        const button = menu.getByTestId(id);
        await expect(button).toBeInViewport({ ratio: 1 });
        await button.click({ trial: true });
    }
}

async function choose(page: Page, layer: 'satellite' | 'outdoor') {
    await openLayers(page);
    await page.getByTestId('gpx-' + layer).click();
    await expect(page.getByTestId('gpx-layers-menu')).toBeHidden();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
}

/** Check the live style, including removal of the raster source required for map export on Outdoor. */
async function expectLayer(page: Page, satellite: boolean) {
    await expect
        .poll(() =>
            inViewer(page, (viewer) => {
                const map = viewer.getMap();
                return [!!map.getSource('basemap'), !!map.getSource('imagery'), !!map.getLayer('imagery')];
            }),
        )
        .toEqual([true, satellite, satellite]);
}

/** Read the camera and the selected point drawn above the base map, after a change has rendered. */
const editView = (page: Page) =>
    inViewer(page, (viewer) => {
        const map = viewer.getMap();
        const handles = map.queryRenderedFeatures({ layers: ['trip-edit-handles'] });
        return {
            camera: [...map.getCenter().toArray(), map.getZoom(), map.getBearing(), map.getPitch()],
            selected: handles.find((p: GeoJSON.Feature) => p.properties?.role === 'selected')?.properties.index,
        };
    });

test('the GPX editor keeps the edit and camera through consent, Outdoor and withdrawal in another tab', async ({
    page,
    baseURL,
}) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    const requests = logRequests(page);
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    await pressRoute(page);
    const point = page.locator('[data-edit="readout"]');
    await expect(point).toContainText(/\d/);
    const original = await point.getAttribute('title');
    await page.locator('[data-edit="nudge-north"]').click();
    await expect(point).not.toHaveAttribute('title', original!);
    const edited = await point.getAttribute('title');
    await mapStill(page);
    await inViewer(page, (v) => {
        const map = v.getMap();
        map.jumpTo({ bearing: 17, zoom: map.getZoom() - 0.5 });
    });
    await expect.poll(async () => (await editView(page)).selected).toBeDefined();
    const before = await editView(page);

    const credits = page.getByTestId('gpx-satellite-credits');
    await openLayers(page);
    await expect(page.getByTestId('gpx-outdoor')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('gpx-layers-menu')).toBeHidden();
    await expectLayer(page, false);
    expect(requests.entries.some(({ path }) => path === '/map/satellite.json')).toBe(false);
    expect(imagery).toEqual([]);

    await choose(page, 'satellite');
    await expectLayer(page, true);
    await expect.poll(() => imagery.length).toBeGreaterThan(0);
    await expect(credits).toBeVisible();
    await expect(credits).toContainText('Esri');
    await page.getByTestId('gpx-satellite-ok').click();
    await expect(credits).toBeHidden();
    const shortCredit = page.getByTestId('gpx-satellite-credit').filter({ hasText: 'Esri' });
    await expect(shortCredit).toBeVisible();
    await expect.poll(() => editView(page)).toEqual(before);
    await expect(point).toHaveAttribute('title', edited!);

    await choose(page, 'outdoor');
    await expectLayer(page, false);
    await choose(page, 'satellite');
    await expectLayer(page, true);
    const other = await page.context().newPage();
    const stub = await stubImagery(other, baseURL!, false);
    await other.goto('/personvern');
    await other.evaluate(() => localStorage.removeItem('turlink-esri-v1'));
    await other.close();
    await expectLayer(page, false);
    await expect(shortCredit).toBeHidden();
    await expect.poll(() => editView(page)).toEqual(before);
    await page.locator('[data-edit="undo"]').click();
    await expect(point).toHaveAttribute('title', original!);
    expect(stub.foreign).toEqual([]);
    expect(foreign).toEqual([]);
});

test('a delayed satellite style cannot switch the GPX editor back after choosing Outdoor', async ({
    page,
    baseURL,
}) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!);
    const delayed = Promise.withResolvers<void>();
    await page.route('**/map/satellite.json', async (route) => {
        await delayed.promise;
        await route.continue();
    });
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    const request = page.waitForRequest('**/map/satellite.json');
    await choose(page, 'satellite');
    await request;
    const response = page.waitForResponse('**/map/satellite.json');
    try {
        await choose(page, 'outdoor');
        await expectLayer(page, false);
    } finally {
        delayed.resolve();
    }
    await (await response).finished();
    await mapStill(page);
    await expectLayer(page, false);
    await expect(page.getByTestId('gpx-satellite-credits')).toBeHidden();
    expect(imagery).toEqual([]);
    expect(foreign).toEqual([]);
});

test.describe('satellite on a phone', () => {
    test.use({ viewport: { width: 390, height: 820 }, hasTouch: true });

    test('credits leave the place picker available and restored pages respect withdrawal', async ({
        page,
        baseURL,
    }) => {
        const { imagery, foreign } = await stubImagery(page, baseURL!, false);
        await openPage(page);
        await openTrip(page, 'loop');
        const rail = page.locator('.kart3d-rail');
        await expect(page.getByTestId('gpx-layers')).toBeVisible();
        // Zoom is not for two fingers alone, and all ten buttons stand in one column.
        await expect(rail.locator('.kart3d-zoom:visible')).toHaveCount(2);
        await expect(rail).toHaveCSS('width', '56px');
        await showEditing(page);
        await choose(page, 'satellite');
        await expectLayer(page, true);
        await expect.poll(() => imagery.length).toBeGreaterThan(0);
        await page.getByTestId('gpx-satellite-ok').click();
        const bar = (await rail.boundingBox())!;
        const drawing = (await page.locator('.drawing-dock').boundingBox())!;
        expect(bar.y + bar.height).toBeLessThanOrEqual(drawing.y);
        await page.locator('[data-edit="more"]').click();
        await page.getByTestId('gpx-satellite-credit').click();
        const notice = (await page.locator('.gpx-imagery').boundingBox())!;
        const tools = (await page.locator('.point-dock').boundingBox())!;
        expect(notice.y + notice.height).toBeLessThanOrEqual(tools.y);
        await page.getByTestId('gpx-satellite-ok').click();
        await page.getByTestId('add-place').click();
        await expect(page.getByTestId('kind-parking')).toBeVisible();
        await page.keyboard.press('Escape');
        await page.evaluate(() => {
            localStorage.removeItem('turlink-esri-v1');
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        });
        await expectLayer(page, false);
        expect(foreign).toEqual([]);
    });
});
