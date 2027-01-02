// The editor's Trim tool in the BUILT app with the real core and map: opened by its name with no point selected, the cut drawn
// before it is made, one undo for both ends, Cancel and Escape, and a phone, where the map stays in sight above the card.
import { expect, test, type Page } from '@playwright/test';
import { axeViolations } from './accessibility';
import { inViewer, openPage, openTrip, showEditing, watchForProblems } from './support';

test.setTimeout(90_000);
const tool = (page: Page, name: string) => page.locator(`[data-edit="${name}"]`);
const undo = (page: Page) => tool(page, 'undo');

/** How many points the preview draws in each part, and whether the ordinary line is away. */
const preview = (page: Page) =>
    inViewer(page, (viewer) => {
        const map = viewer.getMap();
        const data = map.getStyle().sources['trip-trim']?.data;
        const count = (part: string) =>
            data?.features.find((f: any) => f.properties.part === part)?.geometry.coordinates.flat().length ?? 0;
        return {
            cut: count('cut'),
            kept: count('kept'),
            line: map.getLayoutProperty('kart3d-route-line', 'visibility') ?? 'visible',
        };
    });

for (const size of [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'phone', width: 360, height: 640 },
    { name: 'phone on its side', width: 740, height: 360 },
]) {
    test(`trims both ends on a ${size.name}, and one undo brings them back`, async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await page.setViewportSize(size);
        await openPage(page);
        await openTrip(page, 'jotunheimen');
        await showEditing(page);
        await expect(tool(page, 'trim')).toHaveText('Kutt');
        await tool(page, 'trim').click();
        const from = page.getByTestId('trim-handle-from');
        await expect(from).toBeFocused();
        await expect(tool(page, 'dock')).toBeHidden();
        await expect.poll(async () => (await preview(page)).line).toBe('none');
        expect((await preview(page)).cut).toBe(0);

        await page.keyboard.press('PageUp');
        await page.getByTestId('trim-handle-to').press('PageDown');
        await expect.poll(async () => (await preview(page)).cut).toBeGreaterThan(1);
        const map = (await page.locator('[data-map="host"]').boundingBox())!;
        const card = (await tool(page, 'trim-card').boundingBox())!;
        // Beside the card on a wide map, above it on a phone.
        const room = Math.max(card.y - map.y, map.x + map.width - card.x - card.width);
        expect(room, 'room for the map').toBeGreaterThan(170);
        expect(card.x).toBeGreaterThanOrEqual(0);
        expect(card.x + card.width).toBeLessThanOrEqual(size.width);
        await expect(tool(page, 'trim-use')).toBeInViewport({ ratio: 1 });
        expect(await axeViolations(page, '.map-trimmer')).toEqual([]);

        await tool(page, 'trim-use').click();
        await expect(tool(page, 'trim')).toBeFocused();
        await expect(tool(page, 'announcement')).toContainText('Starten og slutten er kuttet.');
        await expect.poll(async () => await preview(page)).toMatchObject({ cut: 0, kept: 0, line: 'visible' });
        await undo(page).click();
        await expect(undo(page)).toBeDisabled();
        expect(problems).toEqual([]);
    });
}

test('Cancel and Escape change nothing and give the focus back', async ({ page }) => {
    await openPage(page);
    await openTrip(page, 'jotunheimen');
    await showEditing(page);
    for (const leave of [() => tool(page, 'trim-cancel').click(), () => page.keyboard.press('Escape')]) {
        await tool(page, 'trim').click();
        await expect(page.getByTestId('trim-handle-from')).toBeFocused();
        await page.keyboard.press('PageUp');
        await leave();
        await expect(tool(page, 'trim-card')).toHaveCount(0);
        await expect(tool(page, 'trim')).toBeFocused();
        await expect(undo(page)).toBeDisabled();
        expect(await preview(page)).toMatchObject({ cut: 0, line: 'visible' });
    }
});
