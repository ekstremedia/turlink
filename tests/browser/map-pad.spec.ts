// Everything a drag and two fingers do on the map can be done by pressing (WCAG 2.5.1 and 2.5.7): buttons that move, turn and
// zoom it, asked for in the layers panel, and a compass that puts north up again.
import { expect, test, type Page } from '@playwright/test';
import { axeViolations, faintControls } from './accessibility';
import { emptyCatalogue, liveMapReady } from './support';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

/** What the address says of the map: zoom, latitude, longitude and how far it is turned. */
const look = (page: Page) =>
    page.evaluate(() => {
        const [zoom, lat, lon, bearing] = location.hash.slice(1).split('/').map(Number);
        return { zoom: zoom!, lat: lat!, lon: lon!, bearing: bearing ?? 0 };
    });

async function openPad(page: Page) {
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-pad-switch').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('map-layers-menu')).toHaveCount(0);
    return page.getByTestId('map-pad');
}

test.beforeEach(async ({ page }) => {
    await emptyCatalogue(page);
    await page.goto('/kart#12/61.5/8.7');
    await liveMapReady(page);
});

test('the map is moved, zoomed and turned with single presses, and the buttons are there again next time', async ({
    page,
}) => {
    await expect(page.getByTestId('map-pad')).toHaveCount(0);
    const pad = await openPad(page);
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
        const pad = await openPad(page);
        const boxes = await page.evaluate(() => {
            const box = (one: Element) => ({
                what: one.className,
                ...(one.getBoundingClientRect().toJSON() as Record<'left' | 'right' | 'top' | 'bottom', number>),
            });
            return {
                pad: box(document.querySelector('[data-testid="map-pad"]')!),
                others: [...document.querySelectorAll('.map-weather, .map-tools, .map-foot > *, .map-bar')]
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
