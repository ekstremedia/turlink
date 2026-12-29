// The built trip view on desktop and phone. The profile slider and the inspector's key places move the shared
// cursor. Announcements and storage errors reach the visitor with the details sheet down. The file menu opens
// another trip through the real file chooser, including a second file that cannot be read.
import { expect, test, type Page } from '@playwright/test';
import {
    facts,
    fixture,
    graphTab,
    inViewer,
    mapStill,
    openPage,
    openTrip,
    plot,
    pressRoute,
    readout,
    showEditing,
    showGraph,
} from './support';

test.setTimeout(90_000);

const details = (page: Page) => page.locator('[data-trip="details"]');
const place = (page: Page, kind: 'start' | 'peak' | 'finish') => page.locator(`[data-place="${kind}"]`);
/** The distance a row says, as it is written (`6,3 km`). */
const distanceOf = async (page: Page, kind: 'start' | 'peak' | 'finish') =>
    (await place(page, kind).locator('small').innerText()).trim();
/** The menu button that is on screen: the file's name on a desktop, the three dots on a phone. */
const fileMenu = (page: Page) => page.locator('[data-tool="files"]:visible, [data-tool="files-more"]:visible').first();

for (const [label, viewport] of [
    ['1280 px', { width: 1280, height: 800 }],
    ['390 px', { width: 390, height: 844 }],
] as const) {
    test.describe(`the collapsed profile, ${label}`, () => {
        const phone = viewport.width === 390;
        test.use({ viewport, hasTouch: phone });

        test('the slider moves the map cursor and expanding restores the chosen graph', async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'sensors-v1');
            const chosen = phone ? 'temperature' : 'speed';
            await showGraph(page, chosen);
            const total = facts['sensors-v1']!.facts.distanceM as number;
            const chart = page.locator('[data-graphs="chart"]');
            const toggle = page.locator('[data-graph="toggle"]');
            const slider = page.locator('input[type="range"][data-graph="slider"]');
            const mapHeight = () =>
                page.locator('[data-map="host"] canvas.maplibregl-canvas').evaluate((e) => e.clientHeight);
            const cursor = () => inViewer(page, (v) => v.getCursor()?.distance ?? -1);
            await mapStill(page);
            const before = await mapHeight();

            await expect(toggle).toHaveAccessibleName(/\S/);
            await expect(toggle).toHaveAttribute('aria-expanded', 'true');
            await expect(slider).toBeHidden();
            if (phone) await toggle.tap();
            else await toggle.press('Enter');
            await expect(toggle).toHaveAttribute('aria-expanded', 'false');
            await expect(plot(page, chosen)).toBeHidden();
            await expect(slider).toBeVisible();
            await expect(slider).toHaveAccessibleName(/\S/);
            // On a phone the chart lives below the fold. On desktop its space goes back to the map.
            if (phone) {
                await expect.poll(() => chart.evaluate((e) => e.clientHeight)).toBeLessThanOrEqual(80);
                expect(await chart.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
            } else await expect.poll(mapHeight).toBeGreaterThan(before + 80);

            await slider.press('End');
            await expect.poll(cursor).toBeCloseTo(total, -1);
            await slider.press('Home');
            await expect.poll(cursor).toBe(0);
            await slider.press('ArrowRight');
            await expect.poll(cursor).toBeCloseTo(total * 0.01, 1);
            await slider.press('Shift+ArrowRight');
            await expect.poll(cursor).toBeCloseTo(total * 0.11, 1);
            const at = await cursor();
            if (phone) await toggle.tap();
            else await toggle.press('Space');
            await expect(toggle).toHaveAttribute('aria-expanded', 'true');
            await expect(slider).toBeHidden();
            await expect(graphTab(page, chosen)).toHaveAttribute('aria-selected', 'true');
            await expect(plot(page, chosen)).toBeVisible();
            await expect(plot(page, chosen)).toHaveAttribute('aria-valuenow', String(Math.round(at)));
            await expect(graphTab(page, chosen)).toBeInViewport({ ratio: 0.95 });
            if (!phone) await expect.poll(mapHeight).toBe(before);
        });

        test('the compact slider selects a point in Edit without changing the route', async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'sensors-v1');
            await showEditing(page);
            const toggle = page.locator('[data-graph="toggle"]');
            await expect(toggle).toHaveAttribute('aria-expanded', String(!phone));
            if (phone) {
                await page.setViewportSize({ width: 844, height: 390 });
                await expect(toggle).toHaveAttribute('aria-expanded', 'false');
                await page.setViewportSize(viewport);
            } else await toggle.click();
            const slider = page.locator('[data-graph="slider"]');
            if (phone) await slider.tap();
            else await slider.click();
            await expect(page.locator('[data-edit="readout"]')).toContainText('Punkt');
            await expect(page.locator('[data-edit="undo"]')).toBeDisabled();
            await toggle.press('Enter');
            await expect(toggle).toBeFocused();
            await expect(plot(page)).toBeVisible();
            await expect(page.locator('.work.folding-profile')).toHaveCount(0);
        });
    });

    test.describe(`the key places, ${label}`, () => {
        test.use({ viewport });

        /** On a phone the places are in the sheet, which also lies over the graph: lift it to press, put it down to read. */
        async function press(page: Page, kind: 'start' | 'peak' | 'finish') {
            const phone = viewport.width < 920;
            if (phone && (await details(page).getAttribute('aria-expanded')) !== 'true') await details(page).click();
            await place(page, kind).click();
            if (phone) await details(page).click();
        }

        test('start, highest point and finish are buttons that put the cursor there and say how far along they are', async ({
            page,
        }) => {
            await openPage(page);
            await openTrip(page, 'jotunheimen');
            if (viewport.width < 920) await details(page).click();
            await expect(page.locator('[data-places="along"] h2')).toHaveText('Hovedpunkter');
            await expect(page.locator('[data-place]')).toHaveCount(3);
            expect(await distanceOf(page, 'start')).toBe('0 m');
            // The fixture: 13,0 km, the highest point at 1 993,9 m somewhere along it, the finish at the end.
            expect(await distanceOf(page, 'finish')).toBe('13 km');
            if (viewport.width < 920) await details(page).click();

            for (const kind of ['peak', 'finish', 'start'] as const) {
                if (viewport.width < 920) await details(page).click();
                const distance = await distanceOf(page, kind);
                if (viewport.width < 920) await details(page).click();
                await press(page, kind);
                // The graph's readout starts with the distance of the cursor: the row's own.
                await expect(readout(page)).toContainText(distance);
            }
        });

        test('has no row for the highest point when the file has no heights, and never a zero', async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'no-heights');
            if (viewport.width < 920) await details(page).click();

            await expect(place(page, 'start')).toBeVisible();
            await expect(place(page, 'finish')).toBeVisible();
            await expect(place(page, 'peak')).toHaveCount(0);
        });
    });
}

/**
 * Chooses a point of the route by pressing the map where the route is: the graph is out of the way on a phone while
 * editing, and the tools' point card says "Punkt N av M" once one is chosen.
 */
async function choosePoint(page: Page) {
    await pressRoute(page);
    await expect(page.locator('[data-edit="readout"]')).toContainText('Punkt');
    const more = page.locator('[data-edit="more"]');
    if ((await more.getAttribute('aria-expanded')) === 'false') await more.click();
}

test.describe('with the sheet of details down on a tablet', () => {
    test.use({ viewport: { width: 820, height: 1180 } });

    test('leaves the route unchanged in Overview and announces undo after returning to Edit', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        // An edit made earlier, while editing was on...
        await page.locator('[data-edit="toggle"]').click();
        await choosePoint(page);
        await page.locator('[data-edit="trim-end"]').click();
        await expect(page.locator('[data-edit="announcement"]')).toHaveText(/^Slutten er kuttet\./);

        // ...then editing off, the overview and its sheet down (below 920 px the sheet serves the tablet too).
        await page.locator('[data-mode="overview"]').click();
        await expect(details(page)).toHaveAttribute('aria-expanded', 'false');
        await expect(page.locator('[data-edit="toggle"]')).toHaveAttribute('aria-pressed', 'false');
        await expect(page.locator('[data-edit="undo"]')).toBeHidden();

        await page.keyboard.press('Control+z');
        await expect(page.locator('[data-edit="announcement"]')).toHaveText('Redigering er av.');
        await page.locator('[data-edit="toggle"]').click();
        await expect(page.locator('[data-edit="undo"]')).toBeEnabled();
        await page.keyboard.press('Control+z');
        const sentence = 'Angret. Steg som kan angres: 0.';
        await expect(page.locator('[data-edit="announcement"]')).toHaveText(sentence);
        await expect(page.getByRole('status').filter({ hasText: sentence })).toHaveCount(1);
        expect(await page.locator('[data-edit="announcement"]').evaluate((e) => getComputedStyle(e).display)).not.toBe(
            'none',
        );
    });
});

test.describe('with the sheet of details down on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test('says what an edit did, and when the trip could not be kept, in a way that is seen or heard', async ({
        page,
    }) => {
        // No IndexedDB: the first edit cannot be kept, and the line that says so is a fault.
        await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
        await openPage(page);
        await openTrip(page, 'loop');
        // Editing on a phone: the Edit button is in the toolbar and the tools are under the map (no sheet), and the graph is
        // out of the way, so a point is chosen by pressing the route on the map.
        await page.locator('[data-edit="toggle"]').click();
        await expect(page.locator('[data-edit="tools"]')).toBeVisible();
        await expect(details(page)).toHaveCount(0);
        await choosePoint(page);
        await page.locator('[data-edit="trim-end"]').click();
        // The edit's own sentence ("Slutten er kuttet. Punkter fjernet: 12."), not the viewer's status, which also says
        // "punkter" and used to satisfy a looser match.
        const announcement = page.locator('[data-edit="announcement"]');
        await expect(announcement).toHaveText(/^Slutten er kuttet\. Punkter fjernet: \d+\.$/);
        // Back to the overview: its details button, with the sheet down.
        await page.locator('[data-mode="overview"]').click();
        await expect(details(page)).toHaveAttribute('aria-expanded', 'false');

        await expect(page.locator('[data-edit="undo"]')).toHaveCount(0);
        await page.keyboard.press('Control+z');
        await expect(announcement).toHaveText('Redigering er av.');
        await page.locator('[data-edit="toggle"]').click();
        // Back in Edit each change is announced in the same live region.
        await page.keyboard.press('Control+z');
        await expect(announcement).toHaveText('Angret. Steg som kan angres: 0.');
        await expect(page.getByRole('status').filter({ hasText: 'Angret. Steg som kan angres: 0.' })).toHaveCount(1);
        await page.keyboard.press('Control+Shift+z');
        await expect(announcement).toHaveText('Gjort om. Steg som kan gjøres om: 0.');
        await expect(page.getByRole('status').filter({ hasText: 'Gjort om. Steg som kan gjøres om: 0.' })).toHaveCount(
            1,
        );
        expect(await announcement.evaluate((e) => getComputedStyle(e).display)).not.toBe('none');
        await page.locator('[data-mode="overview"]').click();
        // The fault in keeping the trip stays visible even in Overview.
        await expect(page.locator('.keep-line.fault')).toBeVisible();
        await expect(page.locator('.keep-line.fault')).toContainText('Ikke lagret');
        // The calm lines (what is kept, the privacy sentence) stay in the sheet.
        await expect(page.locator('.sidebar-end .muted-line')).toBeHidden();
    });
});

for (const [label, viewport] of [
    ['1440 px', { width: 1440, height: 900 }],
    ['390 px', { width: 390, height: 844 }],
] as const) {
    test.describe(`"Open another trip" with the file chooser, ${label}`, () => {
        test.use({ viewport });

        test('opens the file that is chosen in place of the trip that was open', async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'loop');
            await expect(page.locator('h1')).toHaveText('loop.gpx');

            await fileMenu(page).click();
            const [chooser] = await Promise.all([
                page.waitForEvent('filechooser'),
                page.locator('[data-menu="pick"]').click(),
            ]);
            expect(chooser.isMultiple()).toBe(false);
            await chooser.setFiles(fixture('meridian-line'));

            await expect(page.locator('h1')).toHaveText('meridian-line.gpx');
            await expect(page.locator('dialog[open]')).toHaveCount(0);
        });

        test('a second file that cannot be read leaves the focus on the page’s file input, not on nothing', async ({
            page,
        }) => {
            await openPage(page);
            await openTrip(page, 'loop');

            await fileMenu(page).click();
            const [chooser] = await Promise.all([
                page.waitForEvent('filechooser'),
                page.locator('[data-menu="pick"]').click(),
            ]);
            await chooser.setFiles(fixture('not-gpx'));

            await expect(page.locator('[data-viewer="error"] p')).toBeVisible();
            await expect(page.locator('#gpx-file')).toBeFocused();
            expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
        });
    });
}
