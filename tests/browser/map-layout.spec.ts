// Where the parts of the map screen stand (docs/map-screen.md, "The layout"): one row of controls on one line in the navbar, the
// bar under the map on a portrait phone and in the navbar on its side or from 744 px, and nothing over anything else.
// The components' tests (MapScreen.test.ts) know what is there; only a browser knows where.
import { expect, test, type Page } from '@playwright/test';
import { nextFix, steadyGeolocation, walkingClock } from './geolocation';
import { liveMapReady } from './support';
import { weather } from './weather-support';

test.use({ permissions: ['geolocation'], geolocation: { latitude: 61.6365, longitude: 8.3135, accuracy: 12 } });
test.beforeEach(({ context }) => steadyGeolocation(context));

const LANGUAGES = [
    ['nb', '/kart'],
    ['nn', '/nn/kart'],
    ['en', '/en/kart'],
    ['es', '/es/kart'],
] as const;
/** A small phone, phones, phones on their side, the iPad mini on its end, tablets, and desktops, with the edges of each breakpoint. */
const WIDTHS = [
    [320, 568],
    [360, 740],
    [390, 844],
    [430, 932],
    [600, 360],
    [667, 375],
    [740, 360],
    [800, 360],
    [844, 390],
    [743, 1000],
    [744, 1133],
    [799, 1100],
    [820, 1180],
    [919, 1000],
    [920, 1000],
    [1099, 800],
    [1100, 800],
    [1440, 900],
    [1920, 1080],
] as const;

/** The parts that must be whole, on the screen and apart from each other: what a person can press or read. (A toast is not: it goes by itself.) */
const CONTROLS =
    '.map-header .brand, .map-header summary, .map-header button, .map-bar button, .map-bar a, .map-read, .map-tools, .map-scale > *, .map-credits-button > span, ' +
    '.map-review, .map-review button, .map-review-controller, .map-review-controller button, .map-half, .map-half > *, .map-sheet, .map-sheet button';

/** What is wrong with where the controls stand now: over each other, over the window's edge, or with words cut off. */
const wrong = (page: Page) =>
    page.evaluate((controls) => {
        const name = (element: Element) => (element as HTMLElement).dataset.testid ?? element.className.toString();
        const parts = [...document.querySelectorAll<HTMLElement>(controls)]
            .map((element) => ({ element, box: element.getBoundingClientRect() }))
            // A low window scrolls a sheet: what is out of it, or half in, is not there to press.
            .filter(({ element, box }) => {
                const sheet = element.parentElement?.closest('.map-sheet')?.getBoundingClientRect();
                return !sheet || (box.top >= sheet.top && box.bottom <= sheet.bottom);
            })
            // A part that is out (the bar in the review) is hidden where it slid to.
            .filter(({ element, box }) => box.width > 0 && getComputedStyle(element).visibility !== 'hidden');
        const problems: string[] = [];
        for (const [index, { element, box }] of parts.entries()) {
            if (box.left < 0 || box.top < 0 || box.right > innerWidth + 0.5 || box.bottom > innerHeight + 0.5)
                problems.push(`${name(element)} is outside the window`);
            if (element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).display !== 'inline')
                problems.push(`${name(element)} is cut off (${element.scrollWidth} in ${element.clientWidth})`);
            for (const other of parts.slice(index + 1)) {
                if (element.contains(other.element) || other.element.contains(element)) continue;
                const apart =
                    box.right <= other.box.left + 0.5 ||
                    other.box.right <= box.left + 0.5 ||
                    box.bottom <= other.box.top + 0.5 ||
                    other.box.bottom <= box.top + 0.5;
                if (!apart) problems.push(`${name(element)} and ${name(other.element)} overlap`);
            }
        }
        if (document.documentElement.scrollWidth > innerWidth) problems.push('the page is wider than the window');
        return problems;
    }, CONTROLS);

async function record(page: Page) {
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    // The walk's first fix is one that comes after its start: the emulated device moves until there is one.
    let step = 0;
    await expect(async () => {
        const latitude = 61.6365 + 0.0001 * ++step;
        await page.context().setGeolocation({ latitude, longitude: 8.3135, accuracy: 12 });
        await expect(page.getByTestId('map-time')).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 10_000 });
}

/** Two more fixes some 40 m apart, with the recorder's own two seconds between them: a line to look at and to follow. */
async function walk(page: Page) {
    for (const latitude of [61.638, 61.6384]) await nextFix(page, { latitude, longitude: 8.3135, accuracy: 6 });
}

for (const [language, path] of LANGUAGES)
    test(`${language}: nothing lies over anything or is cut off, from 320 to 1920 px, idle, recording, in review and following`, async ({
        page,
    }) => {
        await walkingClock(page.context());
        await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
        await page.goto(path);
        await liveMapReady(page);
        // The button is at its widest with a position.
        await page.getByTestId('map-locate').click();
        await expect(page.getByTestId('map-accuracy')).toHaveText(/12/);
        const found: Record<string, string[]> = {};
        const look = async (what: string) => {
            for (const [width, height] of WIDTHS) {
                await page.setViewportSize({ width, height });
                // The page has heard which layout this width has.
                await page.evaluate(
                    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
                );
                const problems = await wrong(page);
                if (problems.length > 0) found[`${what} ${width}x${height}`] = problems;
            }
        };
        await look('idle');
        await record(page);
        await look('recording');
        // Ended, saved on the device and opened again: the review's two panes, and then the bar of the followed route.
        await walk(page);
        await page.getByTestId('map-finish').click();
        await page.getByTestId('map-finish-save').click();
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        await page.locator('[data-testid^="map-trip-"]').first().click();
        await expect(page.getByTestId('map-review-controller')).toBeVisible();
        await expect(page.getByTestId('map-review-date')).toBeVisible();
        // The walk's own “saved” goes first: two notifications at once would measure their stack.
        await expect(page.locator('.map-toast-region .app-toast')).toHaveCount(0, { timeout: 15_000 });
        // Notifications leave the card, playback controls and tools clear.
        for (const [width, height] of [
            [390, 844],
            [600, 360],
            [667, 375],
            [740, 360],
            [844, 390],
        ] as const) {
            await page.setViewportSize({ width, height });
            const over = await page.evaluate(async () => {
                await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
                const toast = Object.assign(document.createElement('p'), { className: 'app-toast' });
                toast.textContent = document.querySelector('.map-review h2')!.textContent!.padEnd(44, ' og');
                document.querySelector('.map-toast-region')!.append(toast);
                const said = toast.getBoundingClientRect();
                toast.remove();
                return [...document.querySelectorAll('.map-review, .map-review-controller, .map-tools')]
                    .map((part) => part.getBoundingClientRect())
                    .some(
                        (part) =>
                            said.left < part.right &&
                            part.left < said.right &&
                            said.top < part.bottom &&
                            part.top < said.bottom,
                    );
            });
            if (over)
                found[`a toast in review ${width}x${height}`] = ['over the card, the playback controls or the tools'];
        }
        await look('in review');
        // Beside the pane of a phone on its side there is little room for the credits' words, open too.
        await page.getByTestId('map-credits-button').press('Enter');
        for (const [width, height] of [
            [600, 360],
            [640, 360],
            [667, 375],
            [740, 360],
            [844, 390],
        ] as const) {
            await page.setViewportSize({ width, height });
            // On a low map the save notification temporarily hides the open credits.
            await expect(page.locator('.map-credits-box')).toBeVisible({ timeout: 10_000 });
            await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
            const over = await page.evaluate(() => {
                const box = document.querySelector('.map-credits-box')!.getBoundingClientRect();
                return [...document.querySelectorAll('.map-review, .map-review-controller, .map-tools')]
                    .map((part) => ({ part, at: part.getBoundingClientRect() }))
                    .filter(
                        ({ at }) =>
                            box.left < at.right - 1 &&
                            at.left < box.right - 1 &&
                            box.top < at.bottom - 1 &&
                            at.top < box.bottom - 1,
                    )
                    .map(({ part }) => part.className);
            });
            if (over.length) found[`the open credits in review ${width}x${height}`] = over;
        }
        await page.locator('.map-credits-box button').first().press('Enter');
        await page.getByTestId('map-review-follow').click();
        await expect(page.getByTestId('map-pair')).toBeVisible();
        await look('following');
        await page.getByTestId('map-pair-route').click();
        await page.getByTestId('map-goal-end').click();
        await look('the route’s sheet, with a goal');
        await page.getByTestId('map-record').click();
        await expect(page.getByTestId('map-pair-walk')).toBeVisible();
        await page.getByTestId('map-pair-walk').click();
        await expect(page.getByTestId('map-walk-sheet')).toBeVisible();
        await look('the walk’s sheet');
        expect(found).toEqual({});
    });

test('the controls of the navbar stand on one line, and the bar is one, under the map or in the navbar', async ({
    page,
}) => {
    await page.goto('/kart');
    await liveMapReady(page);
    const box = async (testid: string) => (await page.getByTestId(testid).boundingBox())!;
    const line = async (...testids: string[]) => {
        const boxes = await Promise.all(testids.map(box));
        return [...new Set(boxes.map(({ y, height }) => `${y} ${height}`))];
    };
    for (const recording of [false, true]) {
        if (recording) await record(page);
        const inBar = recording ? ['map-pause', 'map-finish'] : ['map-find', 'map-record', 'map-draw'];
        for (const [width, height] of [
            [390, 844],
            [600, 360],
            [667, 375],
            [720, 400],
            [744, 1133],
            [820, 1180],
            [1440, 900],
        ]) {
            await page.setViewportSize({ width: width!, height: height! });
            await expect(page.locator('.map-bar')).toHaveCount(1);
            const where = `${width} px, ${recording ? 'recording' : 'idle'}`;
            if (width! < 744 && height! > 510) {
                expect(await line('map-locate', 'map-menu'), where).toEqual(['4 44']);
                // Docked, edge to edge, with buttons of 48 px.
                const bar = (await page.locator('.map-bar').boundingBox())!;
                expect([bar.x, bar.width, bar.y + bar.height], where).toEqual([0, width, height]);
                expect(await line(...inBar), where).toEqual([`${height! - 56} 48`]);
            } else {
                expect(await line('map-locate', 'map-menu', ...inBar), where).toEqual(['6 44']);
                if (!recording && width! < 744) {
                    for (const id of ['map-find', 'map-draw']) {
                        const action = page.getByTestId(id);
                        await expect(action.locator('svg')).toBeVisible();
                        await expect(action).toHaveAccessibleName(/\S/);
                    }
                }
            }
        }
    }
});

test('the navbar keeps both reading controls reachable over the map and changes language in place', async ({
    page,
}) => {
    await page.goto('/kart');
    await liveMapReady(page);
    const header = page.getByTestId('map-header');
    const languages = header.locator('.lang summary');
    const theme = header.locator('[data-theme-switch]');
    for (const [width, height] of [
        [320, 568],
        [740, 360],
        [744, 1133],
        [1440, 900],
    ] as const) {
        await page.setViewportSize({ width, height });
        for (const control of [languages, theme]) {
            await expect(control).toBeInViewport({ ratio: 1 });
            const box = (await control.boundingBox())!;
            expect(Math.min(box.height, box.width)).toBeGreaterThanOrEqual(44);
        }
        await languages.click();
        const list = header.locator('.lang ul');
        await expect(list).toBeInViewport({ ratio: 1 });
        const open = (await list.boundingBox())!;
        const tools = (await page.getByTestId('map-tools').boundingBox())!;
        expect(open.x + open.width).toBeLessThan(tools.x);
        await languages.press('Escape');
        await expect(languages).toBeFocused();
    }
    await theme.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.getByTestId('map-find').click();
    const finder = page.getByTestId('map-finder');
    await expect(finder).toBeInViewport();
    await languages.click();
    await languages.press('Escape');
    await expect(finder).toBeInViewport();
    await languages.click();
    await header.locator('a[hreflang="es"]').click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(finder).toBeInViewport();
});

test('the main button stands on the middle of a wide window', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/kart');
    const box = (await page.getByTestId('map-record').boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - 720)).toBeLessThanOrEqual(1);
});

test('the layers panel has the tools’ upper edge, and both it and the menu are inside a small window', async ({
    page,
    browserName,
}) => {
    for (const [width, height] of [
        [320, 568],
        [667, 375],
        [1280, 800],
    ]) {
        await page.setViewportSize({ width: width!, height: height! });
        await page.goto('/kart');
        await liveMapReady(page);
        await page.getByTestId('map-layers').click();
        const panel = page.getByTestId('map-layers-menu');
        await expect(panel).toBeInViewport({ ratio: 1 });
        const [open, tools] = [(await panel.boundingBox())!, (await page.getByTestId('map-tools').boundingBox())!];
        expect(open.y).toBeCloseTo(tools.y, 0);
        expect(open.x + open.width).toBeLessThan(tools.x);
        // The switches of a group stand in one line, whatever their names need: a long word must not push its own to the side.
        const ends = await panel
            .locator('[role="group"]')
            .evaluateAll((groups) =>
                groups.map((group) =>
                    [...group.querySelectorAll('[role="switch"] i')].map((one) =>
                        Math.round(one.getBoundingClientRect().right),
                    ),
                ),
            );
        // Public routes, My tracks and Heatmap, then Contour lines, Huts and Peaks.
        expect(ends.map((group) => group.length)).toEqual([3, 3]);
        for (const group of ends) expect(new Set(group).size, `the switches end at ${group.join(', ')}`).toBe(1);
        await page.keyboard.press('Escape');

        await page.getByTestId('map-menu').click();
        const menu = page.locator('dialog[open]');
        await expect(menu).toBeInViewport({ ratio: 1 });
        const [pane, button] = [(await menu.boundingBox())!, (await page.getByTestId('map-menu').boundingBox())!];
        expect(pane.width).toBe(244);
        expect(pane.y).toBeGreaterThanOrEqual(button.y + button.height);
        expect(Math.abs(pane.x + pane.width - (button.x + button.width))).toBeLessThanOrEqual(2);
        // A press outside closes it, and the focus is on its button again.
        await page.mouse.click(10, height! - 80);
        await expect(menu).toHaveCount(0);
        // Safari gives a button no focus when it is clicked, so there it has none to get back; a key does, in every browser.
        if (browserName !== 'webkit') await expect(page.getByTestId('map-menu')).toBeFocused();
        await page.getByTestId('map-menu').press('Enter');
        await expect(menu).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);
        await expect(page.getByTestId('map-menu')).toBeFocused();
    }
});

// The corners of the map (R35, R42): the tools, and one line at the foot with the scale and the credits, the same on a phone and a computer.
for (const [width, height] of [
    [390, 844],
    [1280, 800],
] as const)
    test(`${width}x${height}: the tools stand still at the top right, and between the scale and the credits the map is free`, async ({
        page,
    }) => {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto('/kart');
        await liveMapReady(page);
        const at = async (part: string) => (await page.locator(part).boundingBox())!;
        const terrain = await at('.map-terrain');
        const tools = await at('[data-testid="map-tools"]');
        expect([tools.x + tools.width, tools.y - terrain.y]).toEqual([width - 12, 12]);
        const [scale, credits] = [await at('.map-scale > *'), await at('[data-testid="map-credits-button"]')];
        expect([scale.x, credits.x + credits.width]).toEqual([12, width - 12]);
        expect(scale.x + scale.width).toBeLessThan(credits.x);
        const between = [(scale.x + scale.width + credits.x) / 2, credits.y + credits.height - 6] as const;
        expect(
            await page.evaluate(([x, y]) => document.elementFromPoint(x, y)!.closest('.map-canvas') !== null, between),
        ).toBe(true);

        // Over the finder, and in full screen from the screen's own edge.
        await page.getByTestId('map-find').click();
        await expect(page.getByTestId('map-finder')).toBeVisible();
        await expect.poll(() => at('[data-testid="map-tools"]')).toEqual(tools);
        await page.keyboard.press('Escape');
        await page.getByTestId('map-layers').click();
        await page.getByTestId('map-fullscreen').click();
        await expect.poll(async () => (await at('[data-testid="map-tools"]')).y).toBe(12);
        // What full screen adds comes under them.
        const more = await at('.map-tools-wrap > :nth-child(2)');
        expect(more.y).toBe(12 + tools.height + 8);
    });

test.describe('with a finger', () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    test('zoom is in the layers panel, and not among the tools', async ({ page }) => {
        await page.goto('/kart');
        await liveMapReady(page);
        await expect(page.getByTestId('map-zoom-in')).toBeHidden();
        await page.getByTestId('map-layers').tap();
        await expect(page.getByTestId('map-layers-zoom-in')).toBeVisible();
        await expect(page.getByTestId('map-layers-zoom-out')).toBeVisible();
    });
});

test('zoom is among the tools with a mouse, and not in the layers panel', async ({ page }) => {
    await page.goto('/kart');
    await liveMapReady(page);
    await expect(page.getByTestId('map-zoom-in')).toBeVisible();
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layers-zoom-in')).toBeHidden();
});

// The finder and the follow bar leave a strip of map there, which the two zoom buttons do not fit in.
test('on the smallest screen zoom is in the layers panel with a mouse too, and every tool is in sight under the finder', async ({
    page,
}) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/kart');
    await liveMapReady(page);
    await expect(page.getByTestId('map-zoom-in')).toBeHidden();
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layers-zoom-in')).toBeVisible();
    await expect(page.getByTestId('map-layers-zoom-out')).toBeVisible();
});

/** The parts matching `selector` that a press at their middle does not reach: something lies over them. */
const unreached = (page: Page, selector: string) =>
    page.evaluate((selector) => {
        const problems: string[] = [];
        for (const part of document.querySelectorAll<HTMLElement>(selector)) {
            const at = part.getBoundingClientRect();
            // A row of the layers menu that is scrolled out of the menu is not one to press.
            const menu = part.closest('.map-layers-menu')?.getBoundingClientRect();
            const [x, y] = [at.left + at.width / 2, at.top + at.height / 2];
            if (!at.width || (menu && (y < menu.top || y > menu.bottom))) continue;
            if (!part.contains(document.elementFromPoint(x, y)))
                problems.push(`${part.dataset.testid ?? part.className} is covered`);
        }
        return problems;
    }, selector);

// The forecast's pane (R46) on a window too low for all of it, and beside the finder.
for (const [width, height] of [
    [750, 340],
    [812, 375],
    [844, 390],
    [1024, 768],
] as const) {
    for (const finder of [false, true]) {
        const beside = finder ? ' beside the finder' : '';
        test(`${width}x${height}${beside}: the forecast leaves the tools and credits free, and a layers menu lies on it`, async ({
            page,
            baseURL,
        }) => {
            await weather(page, baseURL!, { full: true });
            await page.setViewportSize({ width, height });
            await page.goto('/kart#14/61.6365/8.3135');
            await liveMapReady(page);
            if (finder) {
                await page.getByTestId('map-find').click();
                await expect(page.getByTestId('map-finder')).toBeVisible();
            }
            await page.getByTestId('map-weather').click();
            await expect(page.getByTestId('map-weather-box')).toBeVisible();
            await expect.poll(() => unreached(page, '.map-tools button, .map-credits-button')).toEqual([]);

            // With the keyboard: a click outside the forecast closes it.
            await page.getByTestId('map-layers').press('Enter');
            await expect(page.getByTestId('map-layers-menu')).toBeVisible();
            await expect.poll(() => unreached(page, '.map-layers-menu button')).toEqual([]);
            await page.getByTestId('map-layers').press('Enter');
            await expect(page.getByTestId('map-layers-menu')).toHaveCount(0);

            await page.locator('.map-credits-button').press('Enter');
            await expect.poll(() => unreached(page, '.map-credits-box button')).toEqual([]);
            await expect(page.getByTestId('map-weather-box')).toBeVisible();
        });
    }
}
