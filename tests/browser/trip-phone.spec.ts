// A trip's page on a phone (R49 of docs/map-screen.md), in the BUILT app on /rediger-kart: below 920 px the page scrolls, from the
// top the map (about 60 % of the screen, the whole route in view), our own play row, the name and numbers and the graphs, and
// no panel of kart3d's lies on the map; the graph's line never leaves its box; from 920 px nothing is changed. The share page
// and the owner's page have the same view (`sharing.spec.ts`). The walk is made up here, round the middle of the example
// trip's box, with a short fast stretch that the speed graph's axis cuts off.
import { expect, test, type Page } from '@playwright/test';
import {
    inViewer,
    mapReady,
    openPage,
    plot,
    readout,
    readSegments,
    showGraph,
    touchDrag,
    watchForProblems,
    ZONE,
} from './support';

test.setTimeout(120_000);

const PHONES = [
    [360, 740],
    [390, 844],
    [412, 915],
] as const;

/** A loop of 900 fixes five seconds apart; six of them are a sprint, far above the axis of the speed graph. */
function walk(name = 'runde') {
    const { box } = readSegments('jotunheimen');
    const [lat0, lon0] = [(box.south + box.north) / 2, (box.west + box.east) / 2];
    let angle = 0;
    const points = Array.from({ length: 900 }, (_, i) => {
        const metres = i >= 600 && i < 606 ? 34 : 6.5 + 2 * Math.sin(i / 40);
        angle += metres / 900;
        const lat = lat0 + (900 * Math.sin(angle)) / 111_195;
        const lon = lon0 + (900 * Math.cos(angle)) / (111_195 * Math.cos((lat0 * Math.PI) / 180));
        const ele = 1100 + 180 * Math.sin(angle);
        const time = new Date(Date.UTC(2026, 8, 12, 9) + i * 5000).toISOString();
        return `<trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"><ele>${ele.toFixed(1)}</ele><time>${time}</time></trkpt>`;
    });
    const gpx = `<?xml version="1.0"?><gpx version="1.1" creator="synthetic" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${name}</name><trkseg>${points.join('')}</trkseg></trk></gpx>`;
    return { name: `${name}.gpx`, mimeType: 'application/gpx+xml', buffer: Buffer.from(gpx) };
}

async function openWalk(page: Page) {
    await openPage(page);
    await page.getByLabel(ZONE).setInputFiles(walk());
    await mapReady(page);
}

const row = (page: Page) => page.getByTestId('trip-play-row');
const play = (page: Page) => page.getByTestId('trip-play');
const flyover = (page: Page) => inViewer(page, (v) => v.getFlyover());
const dock = (page: Page) => page.locator('.kart3d-dock');

/** Where each part of the view is on the PAGE (not the screen), and the screen's height. */
const parts = (page: Page) =>
    page.evaluate(() => {
        const of = (selector: string) => {
            const box = document.querySelector(selector)!.getBoundingClientRect();
            return { top: box.top + scrollY, bottom: box.bottom + scrollY, height: box.height };
        };
        return {
            screen: innerHeight,
            map: of('.work > .map'),
            row: of('[data-testid="trip-play-row"]'),
            info: of('.work > .inspector'),
            chart: of('.work > .chart'),
            plot: of('[data-graph="plot"]'),
        };
    });

/** Whether every point of the route is on the map's canvas, as the camera is now. */
const routeInView = (page: Page) =>
    inViewer(page, (v) => {
        const map = v.getMap();
        const { clientWidth, clientHeight } = map.getContainer();
        const [west, south, east, north] = v.getBounds();
        return [
            [west, south],
            [west, north],
            [east, south],
            [east, north],
        ].every((corner) => {
            const { x, y } = map.project(corner);
            return x >= 0 && y >= 0 && x <= clientWidth && y <= clientHeight;
        });
    });

/** How many sampled places of the graph's line are drawn outside its box: a finger there would hit the line. */
const drawnOutside = (page: Page) =>
    page.locator('[data-graph="plot"]').evaluate((box) => {
        box.scrollIntoView({ block: 'center' });
        const frame = box.getBoundingClientRect();
        let outside = 0;
        for (const path of box.querySelectorAll<SVGPathElement>('path[data-run]')) {
            const length = path.getTotalLength();
            const matrix = path.getScreenCTM()!;
            for (let i = 0; i <= 4000; i++) {
                const at = path.getPointAtLength((length * i) / 4000).matrixTransform(matrix);
                if ((at.y < frame.top - 3 || at.y > frame.bottom + 3) && document.elementFromPoint(at.x, at.y) === path)
                    outside++;
            }
        }
        return outside;
    });

for (const [width, height] of PHONES) {
    test.describe(`at ${width} x ${height}`, () => {
        test.use({ viewport: { width, height }, hasTouch: true, isMobile: true });

        test('the page scrolls: map, play row, numbers, graph, and no panel of the map’s lies on it', async ({
            page,
            baseURL,
        }) => {
            const problems = watchForProblems(page, baseURL!);
            await openWalk(page);
            const at = await parts(page);
            expect(at.map.height / at.screen).toBeGreaterThan(0.57);
            expect(at.map.height / at.screen).toBeLessThan(0.63);
            expect(at.row.top).toBeGreaterThanOrEqual(at.map.bottom - 1);
            expect(at.info.top).toBeGreaterThanOrEqual(at.row.bottom - 1);
            expect(at.chart.top).toBeGreaterThanOrEqual(at.info.bottom - 1);
            expect(at.plot.height).toBeGreaterThanOrEqual(150);
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
            await expect.poll(() => routeInView(page)).toBe(true);

            await expect(row(page)).toBeVisible();
            await expect(play(page)).toHaveAttribute('data-state', 'idle');
            await expect(page.getByTestId('trip-stop')).toBeVisible();
            await expect(page.getByTestId('trip-speed')).toBeVisible();
            await expect(page.getByTestId('trip-follow')).toHaveCount(0);
            await expect(dock(page)).toBeHidden();
            for (const id of ['trip-play', 'trip-stop', 'trip-speed']) {
                const target = (await page.getByTestId(id).boundingBox())!;
                expect(Math.min(target.width, target.height), id).toBeGreaterThanOrEqual(44);
            }
            // One filled button in a view (docs/design.md, 6), and that is Share or Save: play is framed as Stop is.
            const ground = (id: string) =>
                page.getByTestId(id).evaluate((button) => {
                    const { backgroundColor, borderTopWidth, borderTopColor } = getComputedStyle(button);
                    return [backgroundColor, borderTopWidth, borderTopColor];
                });
            expect(await ground('trip-play')).toEqual(await ground('trip-stop'));
            // Safari draws a `select` of its own look 26 px high, whatever height it is given.
            await expect(page.getByTestId('trip-speed')).toHaveCSS('appearance', 'none');

            // Scrolled to the graph's end, the map is still there to see beside it.
            await page.locator('.work > .chart').evaluate((chart) => chart.scrollIntoView({ block: 'end' }));
            const map = (await page.locator('.work > .map').boundingBox())!;
            expect(map.y + map.height).toBeGreaterThanOrEqual(150);
            const plotted = (await plot(page).boundingBox())!;
            expect(plotted.y + plotted.height).toBeLessThanOrEqual(height);
            expect(problems).toEqual([]);
        });
    });
}

for (const viewport of [
    { width: 360, height: 740 },
    { width: 1280, height: 800 },
]) {
    test.describe(`the graph at ${viewport.width} px`, () => {
        test.use({ viewport });

        test('keeps its line inside its box, where a value is off the axis', async ({ page }) => {
            await openWalk(page);
            await showGraph(page, 'speed');
            await expect(page.locator('[data-graph="plot"] [data-clipped]')).not.toHaveCount(0);
            expect(await drawnOutside(page)).toBe(0);
        });
    });
}

test.describe('on a desktop', () => {
    test.use({ viewport: { width: 1280, height: 800 } });

    test('the layout is the side panel, with the map’s own play panel and no play row', async ({ page }) => {
        await openWalk(page);
        await expect(row(page)).toBeHidden();
        await expect(dock(page)).toBeVisible();
        // Play is as quiet as the buttons beside it, for Share or Save is the view's filled one.
        await expect(dock(page).locator('.kart3d-play')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        expect(await page.locator('.work').evaluate((work) => getComputedStyle(work).gridTemplateAreas)).toBe(
            '"info map" "info chart"',
        );
        const work = (await page.locator('.work').boundingBox())!;
        expect(work.y + work.height).toBeLessThanOrEqual(801);
    });
});

test.describe('the play row', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test('plays, pauses, changes speed, follows again and stops, by pointer and by keys', async ({ page }) => {
        await openWalk(page);
        await expect(row(page)).toHaveAttribute('aria-label', 'Flyvning');
        await expect(play(page)).toHaveAccessibleName('Spill av');
        await play(page).click();
        await expect(play(page)).toHaveAttribute('data-state', 'playing');
        await expect(play(page)).toHaveAccessibleName('Pause');
        await expect.poll(async () => (await flyover(page)).playing).toBe(true);
        // The graph's cursor follows the playhead.
        await expect(readout(page)).toContainText('·');

        await page.getByRole('combobox', { name: 'Hastighet' }).selectOption('4');
        await expect.poll(async () => (await flyover(page)).speed).toBe(4);

        // The map is moved while it plays: the camera lets go, and "Følg" brings it back.
        const canvas = (await page.locator('[data-map="host"] canvas').first().boundingBox())!;
        await page.mouse.move(canvas.x + 80, canvas.y + 120);
        await page.mouse.down();
        await page.mouse.move(canvas.x + 160, canvas.y + 180, { steps: 5 });
        await page.mouse.up();
        const follow = page.getByRole('button', { name: 'Følg' });
        await expect(follow).toHaveAttribute('data-testid', 'trip-follow');
        await follow.press('Enter');
        await expect.poll(async () => (await flyover(page)).following).toBe(true);
        await expect(follow).toHaveCount(0);
        await expect(play(page)).toBeFocused();

        await page.keyboard.press('Space');
        await expect(play(page)).toHaveAttribute('data-state', 'idle');
        await page.keyboard.press('Tab');
        await expect(page.getByTestId('trip-stop')).toBeFocused();
        await page.keyboard.press('Enter');
        await expect.poll(async () => (await flyover(page)).progress_m).toBe(0);
        await page.keyboard.press('Tab');
        await expect(page.getByTestId('trip-speed')).toBeFocused();
    });

    test('starts idle again when another file is opened', async ({ page }) => {
        await openWalk(page);
        await play(page).click();
        await expect(play(page)).toHaveAttribute('data-state', 'playing');
        await page.getByLabel(ZONE).setInputFiles(walk('neste'));
        await expect(page.locator('#gpx-trip-title')).toContainText('neste');
        await mapReady(page);
        await expect(play(page)).toHaveAttribute('data-state', 'idle');
        expect((await flyover(page)).playing).toBe(false);
    });

    test('is not there while the file is edited, whose layout is as it was', async ({ page }) => {
        await openWalk(page);
        await page.locator('[data-edit="toggle"]').click();
        await expect(row(page)).toBeHidden();
        // Nor has a phone's editing map the map's own play panel (map.spec.ts).
        await expect(dock(page)).toBeHidden();
        const work = (await page.locator('.work').boundingBox())!;
        expect(work.y + work.height).toBeLessThanOrEqual(845);
        await page.locator('[data-mode="overview"]').click();
        await expect(row(page)).toBeVisible();
        await expect(dock(page)).toBeHidden();
    });

    test('the sheet of details lifts over the screen wherever the page is scrolled to', async ({ page }) => {
        await openWalk(page);
        const toggle = page.locator('[data-trip="details"]');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        const sheet = page.locator('.work > .inspector');
        const up = (await sheet.boundingBox())!;
        expect(up.y).toBeGreaterThanOrEqual(64);
        expect(up.y + up.height).toBeLessThanOrEqual(845);
        await expect(toggle).toBeInViewport();
        await expect(row(page)).toHaveAttribute('inert', '');
        await page.keyboard.press('Escape');
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    });

    test('keeps the whole route in view when the phone is turned and when the layout changes', async ({ page }) => {
        await openWalk(page);
        for (const [width, height, phone] of [
            [844, 390, true],
            [390, 844, true],
            [1280, 800, false],
            [360, 740, true],
        ] as const) {
            await page.setViewportSize({ width, height });
            await expect.poll(() => routeInView(page), `${width} x ${height}`).toBe(true);
            await expect(row(page)).toBeVisible({ visible: phone });
            await expect(dock(page)).toBeVisible({ visible: !phone });
        }
    });
});

test.describe('a finger', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    const scrolled = (page: Page) => page.evaluate(() => scrollY);
    const middle = async (page: Page, selector: string) => {
        const box = (await page.locator(selector).boundingBox())!;
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };

    test('scrolls the page over the map and the graph, and moves along the graph sideways', async ({ page }) => {
        await openWalk(page);
        await touchDrag(page, await middle(page, '.work > .map'), { y: -200 });
        await expect.poll(() => scrolled(page)).toBeGreaterThan(100);

        await page.locator('.work > .chart').evaluate((chart) => chart.scrollIntoView({ block: 'end' }));
        const before = await scrolled(page);
        const at = await middle(page, '[data-graph="plot"]');
        await page.touchscreen.tap(at.x, at.y);
        const first = await readout(page).textContent();
        await touchDrag(page, at, { x: 80 });
        await expect.poll(() => readout(page).textContent()).not.toBe(first);
        expect(await scrolled(page)).toBe(before);

        await touchDrag(page, at, { y: 200 });
        await expect.poll(() => scrolled(page)).toBeLessThan(before - 100);
    });
});
