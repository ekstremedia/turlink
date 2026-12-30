// Browser tests for the suggested fixes for GPS spikes, in the BUILT app with the real core in its worker and the real
// map: the tests' example trip has one spike (point 1,101), and `spikes-timed` has three. A suggestion is accepted, turned
// down and undone, in Edit, by pointer and by keyboard; it is drawn on the map and the graph while it is
// looked at; it speaks the four languages; and none of it asks the network for anything.
import { expect, test, type Page } from '@playwright/test';
import {
    fixture,
    inViewer,
    mapReady,
    openPage,
    plot,
    showEditing,
    showOverview,
    totals,
    watchForProblems,
    ZONE,
} from './support';

// A real map in software WebGL on a CI machine is slow; a trip needs room.
test.setTimeout(90_000);

const panel = (page: Page) => page.locator('[data-suggest="panel"]');
const items = (page: Page) => page.locator('[data-suggest="item"]');
const tool = (page: Page, name: string) => page.locator(`[data-edit="${name}"]`);
const announcement = (page: Page) => tool(page, 'announcement');

/** Opens the synthetic trip with one spike, at index 1100, and waits for its map; by the input's id, which no language changes. */
async function openSpiked(page: Page) {
    await page.locator('#gpx-file').setInputFiles(fixture('jotunheimen'));
    await mapReady(page);
    await expect(panel(page)).toHaveCount(0);
    await showEditing(page);
}

/** What the page draws on the map for the suggestions: the features of its source. */
const marked = (page: Page) =>
    inViewer(page, (v) => v.getMap().getSource('trip-suggest')?.serialize().data.features ?? []) as Promise<
        Array<{ properties: { first?: number; focused?: number; kind?: string }; geometry: { type: string } }>
    >;

test.describe('the example trip’s spike', () => {
    test('can be fixed and undone only in Edit, with the resulting figures in Overview', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await openSpiked(page);

        await expect(panel(page)).toBeVisible();
        await expect(items(page)).toHaveCount(1);
        await expect(items(page).first()).toHaveAttribute('data-first', '1100');
        await expect(page.locator('[data-suggest="what"]')).toHaveText(/^Punkt 1\u00a0101 ligger 1,5 km fra sporet$/);
        await expect(page.locator('[data-suggest="effect"]')).toHaveText(
            // The manifest: 13,009.2 m with the spike, 10,015.1 m without it. The spike is one point whose place is off
            // and whose height is not, so the smoothed heights (R48) beside it move by less than half a metre without it,
            // and one step up and down of the 3 m threshold falls away: 1550.4 to 1547.4 m up, 1283.2 to 1280.2 m down.
            'Hvis det fjernes: distanse −2,99 km, stigning −3 m, nedstigning −3 m',
        );
        // One suggestion has no “remove all”.
        await expect(page.locator('[data-suggest="accept-all"]')).toHaveCount(0);
        await expect(tool(page, 'toggle')).toHaveAttribute('aria-pressed', 'true');

        await page.locator('[data-suggest="accept"]').click();

        await expect(announcement(page)).toHaveText('Fjernet: punkt 1\u00a0101.');
        await expect(page.locator('[data-edit="compare"]')).toBeVisible();
        await expect(panel(page)).toHaveCount(0);
        await expect(tool(page, 'undo')).toBeEnabled();
        // The visitor's keyboard focus did not fall to the top of the page with the button.
        await expect(tool(page, 'toggle')).toBeFocused();

        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText('10 km');
        await expect(tool(page, 'undo')).toHaveCount(0);
        await page.keyboard.press('Control+z');
        await showEditing(page);
        await expect(tool(page, 'undo')).toBeEnabled();
        await page.keyboard.press('Control+z');
        await expect(panel(page)).toBeVisible();
        await expect(items(page)).toHaveCount(1);
        await expect(page.locator('[data-edit="compare"]')).toHaveCount(0);
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText('13 km');
        await expect(panel(page)).toHaveCount(0);
        expect(problems).toEqual([]);
    });

    test('is turned down with “keep”: no step of undo, and it comes back with the file', async ({ page }) => {
        await openPage(page);
        await openSpiked(page);

        await page.locator('[data-suggest="reject"]').click();

        await expect(panel(page)).toHaveCount(0);
        await expect(announcement(page)).toHaveText('Beholder punkt 1\u00a0101. Forslaget er skjult.');
        await expect(tool(page, 'undo')).toBeDisabled();
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText('13 km');
        await expect(page.locator('[data-edit="compare"]')).toHaveCount(0);

        // Hidden until the file is opened again.
        await page.getByLabel(ZONE).setInputFiles(fixture('jotunheimen'));
        await mapReady(page);
        await showEditing(page);
        await expect(panel(page)).toBeVisible();
    });

    test('is drawn on the map and on the graph while the suggestion is looked at', async ({ page }) => {
        await openPage(page);
        await openSpiked(page);
        await plot(page).scrollIntoViewIfNeeded();
        const band = page.locator('[data-graph-id="elevation"] g[data-suggestion] rect');

        // Marked all the time, stronger when looked at: rings on the map, and a band on the graph.
        await expect.poll(async () => (await marked(page)).filter((f) => f.geometry.type === 'Point').length).toBe(1);
        expect((await marked(page)).some((f) => f.properties.kind === 'legs')).toBe(false);
        const calm = Number(await band.getAttribute('fill-opacity'));

        await items(page).first().hover();

        await expect
            .poll(async () => (await marked(page)).map((f) => f.properties.kind ?? 'point').sort())
            .toEqual(['bridge', 'legs', 'point']);
        expect(Number(await band.getAttribute('fill-opacity'))).toBeGreaterThan(calm);

        await page.mouse.move(2, 2);
        await expect.poll(async () => (await marked(page)).some((f) => f.properties.kind === 'legs')).toBe(false);
        expect(Number(await band.getAttribute('fill-opacity'))).toBe(calm);
    });

    test('is reached and removed with the keyboard alone, and the focus stays on the page’s controls', async ({
        page,
    }) => {
        await openPage(page);
        await openSpiked(page);
        const accept = page.locator('[data-suggest="accept"]');

        await accept.focus();
        // The label names the points, for a screen reader that reads a button on its own.
        await expect(accept).toHaveAttribute('aria-label', 'Fjern punkt 1\u00a0101');
        // Focusing it draws the suggestion stronger, as hovering does.
        await expect.poll(async () => (await marked(page)).some((f) => f.properties.kind === 'legs')).toBe(true);
        await page.keyboard.press('Enter');

        await expect(page.locator('[data-suggest="panel"]')).toHaveCount(0);
        await expect(tool(page, 'toggle')).toBeFocused();
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText('10 km');
    });
});

test.describe('several spikes', () => {
    test('are all removed by one button in ONE step of undo', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(fixture('spikes-timed'));
        await mapReady(page);
        const distance = await totals(page, 'distance').innerText();
        await showEditing(page);
        await expect(items(page)).toHaveCount(3);

        await page.locator('[data-suggest="accept-all"]').click();

        await expect(panel(page)).toHaveCount(0);
        await expect(page.locator('[data-compare="distance"] [data-compare-cell="edited"]')).not.toHaveText(distance);
        await expect(announcement(page)).toHaveText('Fjernet alle forslag. Punkter fjernet: 7.');

        await page.keyboard.press('Control+z');

        await expect(items(page)).toHaveCount(3);
        await expect(tool(page, 'undo')).toBeDisabled();
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
        expect(problems).toEqual([]);
    });

    test('are found in a file with no times too, by their shape alone', async ({ page }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(fixture('spikes-no-times'));
        await mapReady(page);
        await showEditing(page);

        await expect(items(page)).toHaveCount(2);
    });

    test('are not offered for a clean trip, and not for a file that cannot be edited', async ({ page }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));
        await mapReady(page);
        await showEditing(page);
        await expect(panel(page)).toHaveCount(0);

        await page.getByLabel(ZONE).setInputFiles(fixture('route-only'));
        await expect(panel(page)).toHaveCount(0);
    });

    test('work with a finger: the buttons are at least 44 px, and a tap removes the run', async ({ browser }) => {
        const context = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 800 } });
        const page = await context.newPage();
        try {
            await openPage(page);
            await openSpiked(page);
            await expect(page.locator('[data-trip="details"]')).toHaveCount(0);
            const box = (await page.locator('[data-suggest="accept"]').boundingBox())!;
            expect(box.height).toBeGreaterThanOrEqual(44);
            expect(box.width).toBeGreaterThanOrEqual(44);

            await page.locator('[data-suggest="accept"]').tap();

            await expect(panel(page)).toHaveCount(0);
            await showOverview(page);
            await expect(totals(page, 'distance')).toHaveText('10 km');
        } finally {
            await context.close();
        }
    });
});

test.describe('in each language', () => {
    for (const [path, heading, done] of [
        // The thousands separator is the browser's own (and Spanish does not group four digits): `.?` and the like.
        ['/nn/rediger-kart', 'Moglege GPS-hopp: 1', /^Fjerna: punkt 1.?101\.$/],
        ['/en/rediger-kart', 'Possible GPS jumps: 1', /^Removed: point 1,101\.$/],
        ['/es/rediger-kart', 'Posibles saltos de GPS: 1', /^Eliminación hecha: punto 1.?101\.$/],
    ] as const) {
        test(`${path}: the panel and what it says`, async ({ page }) => {
            await openPage(page, path);
            await openSpiked(page);

            await expect(panel(page).locator('h2')).toHaveText(heading);
            await page.locator('[data-suggest="accept"]').click();

            await expect(announcement(page)).toHaveText(done);
        });
    }
});
