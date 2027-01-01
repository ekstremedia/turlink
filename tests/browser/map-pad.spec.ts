// Everything a drag and two fingers do on the map can be done by pressing (WCAG 2.5.1 and 2.5.7): buttons that move, turn and
// zoom it, asked for in the settings, and a compass that puts north up again.
import { expect, test, type Page } from '@playwright/test';
import { axeViolations, faintControls } from './accessibility';
import { askForPad, emptyCatalogue, liveMapReady } from './support';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

/** What the address says of the map: zoom, latitude, longitude and how far it is turned. */
const look = (page: Page) =>
    page.evaluate(() => {
        const [zoom, lat, lon, bearing] = location.hash.slice(1).split('/').map(Number);
        return { zoom: zoom!, lat: lat!, lon: lon!, bearing: bearing ?? 0 };
    });

test.beforeEach(async ({ page }) => {
    await emptyCatalogue(page);
    await page.goto('/kart#12/61.5/8.7');
    await liveMapReady(page);
});

test('the map is moved, zoomed and turned with single presses, and the buttons are there again next time', async ({
    page,
}) => {
    await expect(page.getByTestId('map-pad')).toHaveCount(0);
    const pad = await askForPad(page);
    const press = (name: string) => pad.getByRole('button', { name, exact: true }).click();
    const was = await look(page);

    await press('Flytt opp');
    await expect.poll(async () => (await look(page)).lat).toBeGreaterThan(was.lat);
    await press('Flytt til høyre');
    await expect.poll(async () => (await look(page)).lon).toBeGreaterThan(was.lon);
    await press('Zoom inn');
    await expect.poll(async () => (await look(page)).zoom).toBe(was.zoom + 1);
    await press('Drei mot venstre');
    await expect.poll(async () => (await look(page)).bearing).toBe(45);
    await press('Nord opp');
    await expect.poll(async () => (await look(page)).bearing).toBe(0);

    await page.reload();
    await expect(pad).toBeVisible();
});

test('a single tap tilts the 3D map even above the bottom bar at 400% zoom', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 256 });
    const pad = await askForPad(page);
    const mode = page.getByTestId('map-3d');
    await mode.tap();
    await expect(pad.getByRole('status')).toHaveText('60°');
    for (const button of await pad.getByRole('button').all()) await button.tap({ trial: true });
    await pad.getByRole('button', { name: 'Øk helningen på kartet' }).tap();
    await expect(pad.getByRole('status')).toHaveText('70°');
    await pad.getByRole('button', { name: 'Reduser helningen på kartet' }).press('Enter');
    await expect(pad.getByRole('status')).toHaveText('60°');
    await mode.tap();
    await expect(pad.getByTestId('map-tilt-up')).toHaveCount(0);
});

test('a link to a tilted map tells its tilt from the start, and the button can take it back', async ({ page }) => {
    await askForPad(page);
    // Another page first: a changed fragment alone moves the map that is already there.
    await page.goto('about:blank');
    await page.goto('/kart#12/61.5/8.7/0/45');
    await liveMapReady(page);
    const pad = page.getByTestId('map-pad');
    await expect(pad.getByRole('status')).toHaveText('45°');
    await pad.getByTestId('map-tilt-down').tap();
    await expect(pad.getByRole('status')).toHaveText('35°');
});

test('a map that is turned has a compass, which puts north up and hands the focus on', async ({ page }) => {
    const north = page.getByTestId('map-north');
    await expect(north).toHaveCount(0);
    await page.goto('/kart#12/61.5/8.7/90');
    await page.reload();
    await north.focus();
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await look(page)).bearing).toBe(0);
    await expect(north).toHaveCount(0);
    await expect(page.getByTestId('map-layers')).toBeFocused();
});

for (const [width, height] of [
    [390, 844],
    [320, 568],
    [740, 360],
    [320, 256],
]) {
    test(`the buttons are whole, in sight and over nothing at ${width} x ${height}`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        const pad = await askForPad(page);
        const boxes = await page.evaluate(() => {
            const box = (one: Element) => ({
                what: one.className,
                ...(one.getBoundingClientRect().toJSON() as Record<'left' | 'right' | 'top' | 'bottom', number>),
            });
            return {
                pad: box(document.querySelector('[data-testid="map-pad"]')!),
                others: [...document.querySelectorAll('.map-weather, .map-tools, .map-foot > *, .map-bar')]
                    // Not what is only for a screen reader, nor a place that has nothing to say yet.
                    .filter((one) => !one.matches('.sr-only') && one.getBoundingClientRect().height > 0)
                    .filter((one) => one.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
                    .map(box),
            };
        });
        expect(boxes.pad.left).toBeGreaterThanOrEqual(0);
        expect(boxes.pad.bottom).toBeLessThanOrEqual(height);
        for (const other of boxes.others)
            expect(
                boxes.pad.right <= other.left ||
                    boxes.pad.left >= other.right ||
                    boxes.pad.bottom <= other.top ||
                    boxes.pad.top >= other.bottom,
                JSON.stringify({ pad: boxes.pad, other }),
            ).toBe(true);
        for (const button of await pad.getByRole('button').all()) {
            const size = (await button.boundingBox())!;
            expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(44);
        }
        expect(await axeViolations(page, '[data-testid="map-pad"]')).toEqual([]);
        expect(await faintControls(page, '[data-testid="map-pad"]')).toEqual([]);
    });
}

for (const [width, height, letters] of [
    [320, 568, 16],
    [390, 844, 16],
    [740, 360, 16],
    [320, 256, 16],
    [740, 360, 32],
] as const) {
    test(`the buttons can be pressed while a hidden zone is placed at ${width} x ${height}, letters of ${letters} px`, async ({
        page,
    }) => {
        const browser = await page.context().newCDPSession(page);
        await browser.send('Page.setFontSizes', { fontSizes: { standard: letters } });
        await page.setViewportSize({ width, height });
        await askForPad(page);
        await page.getByTestId('map-menu').click();
        await page.getByTestId('map-menu-settings').click();
        await page.getByTestId('map-zone-add').click();
        const cross = page.locator('.map-crosshair');
        await expect(cross).toBeVisible();
        // On the map, or in the bar where the window has no room for both: never two.
        const pad = page.getByTestId('map-pad').filter({ visible: true });
        await expect(pad).toHaveCount(1);
        for (const button of await pad.getByRole('button').all()) {
            await button.scrollIntoViewIfNeeded();
            const seen = await button.evaluate((one) => {
                const { left, top, width, height } = one.getBoundingClientRect();
                return [0.1, 0.5, 0.9].every((x) =>
                    [0.1, 0.5, 0.9].every((y) =>
                        one.contains(document.elementFromPoint(left + width * x, top + height * y)),
                    ),
                );
            });
            expect(seen, (await button.getAttribute('aria-label'))!).toBe(true);
        }
        const was = await look(page);
        await pad.getByRole('button', { name: 'Flytt ned', exact: true }).click();
        await expect.poll(async () => (await look(page)).lat).toBeLessThan(was.lat);
        // The middle is in sight between the header and the bar, and no button lies on it.
        const [middle, buttons, bar, header] = await Promise.all(
            [cross, pad, page.locator('.map-placing-bar'), page.locator('.map-header')].map(
                async (one) => (await one.boundingBox())!,
            ),
        );
        expect(middle!.y).toBeGreaterThan(header!.y + header!.height);
        expect(middle!.y + middle!.height).toBeLessThan(bar!.y);
        expect(
            buttons!.y >= bar!.y ||
                buttons!.x + buttons!.width <= middle!.x ||
                buttons!.x >= middle!.x + middle!.width ||
                buttons!.y + buttons!.height <= middle!.y,
        ).toBe(true);
    });
}
