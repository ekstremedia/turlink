// The one motion (R43 of docs/map-screen.md): what comes and goes eases both ways. Every other spec runs with reduced motion
// (playwright.config.ts), where everything switches at once; this one has the motion on, and looks halfway.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { encodeRouteId } from '../../resources/js/map/view-link';
import { steadyGeolocation } from './geolocation';
import { halfway, pressAndHold, release } from './motion-support';
import { outings, ROUND, uuid, withoutForecast } from './outings-support';
import { emptyCatalogue, jumpTo, liveMapReady, mapReady, openPage, openTrip } from './support';
import { weather, week } from './weather-support';

test.use({ reducedMotion: 'no-preference' });
test.beforeEach(({ context }) => withoutForecast(context));

/** How far a part has come, read in one go: 0 is away and 1 is there. */
const progress = (part: Locator) => part.evaluate((element) => Number(getComputedStyle(element).opacity));
/** Nothing on the page moves any more. */
const settled = (page: Page) =>
    expect.poll(() => page.evaluate(() => document.getAnimations().length), { timeout: 5000 }).toBe(0);

test('the route profile slides over the map and reverses without a gap', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await openPage(page);
    await openTrip(page, 'loop');
    await mapReady(page);
    const chart = page.locator('[data-graphs=chart]');
    const toggle = page.locator('[data-graph=toggle]');
    const top = () => chart.evaluate((e) => e.getBoundingClientRect().top);
    const expanded = await top();
    for (const fold of [true, false]) {
        await halfway(page, () => toggle.press('Enter'));
        const middle = await top();
        expect(middle).toBeGreaterThan(expanded);
        const host = await page.locator('[data-map=host]').boundingBox();
        expect(host!.y + host!.height).toBeGreaterThanOrEqual(middle - 1);
        const incoming = page.locator(fold ? '.profile-slider' : '.profile-body');
        expect(await progress(incoming)).toBeGreaterThan(0);
        expect(await progress(incoming)).toBeLessThan(1);
        await release(page);
        await expect(page.locator('.work.folding-profile')).toHaveCount(0);
        if (fold) expect(await top()).toBeGreaterThan(middle);
        else expect(await top()).toBe(expanded);
        await expect(toggle).toBeFocused();
    }

    // A second press before the first slide finishes must leave no oversized map or stale overlay.
    await halfway(page, () => toggle.press('Enter'));
    await toggle.press('Enter');
    await release(page);
    await expect(page.locator('.work.folding-profile')).toHaveCount(0);
    await expect(page.locator('[data-graph=slider]')).toHaveCount(0);
    await expect.poll(top).toBe(expanded);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

test.describe('a dialog', () => {
    const about = (page: Page) => page.locator('dialog', { hasText: 'Om TurLink' });
    const open = (page: Page) => page.getByRole('button', { name: 'Hjelp' }).click();

    test('eases in and out, and is out of reach on its way out', async ({ page }) => {
        await page.goto('/rediger-kart');
        await halfway(page, () => open(page));
        expect(await progress(about(page))).toBeGreaterThan(0);
        expect(await progress(about(page))).toBeLessThan(1);
        await release(page);
        await expect.poll(() => progress(about(page))).toBe(1);

        await halfway(page, () => page.keyboard.press('Escape'));
        // Still drawn, on its way, and no longer something to press, to Tab to or to hear.
        await expect(about(page)).toBeVisible();
        expect(await progress(about(page))).toBeLessThan(1);
        expect(await about(page).evaluate((element) => (element as HTMLElement).inert)).toBe(true);
        expect(await about(page).evaluate((element) => getComputedStyle(element).pointerEvents)).toBe('none');
        // The page behind it answers already.
        expect(
            await page.evaluate(
                () => document.elementFromPoint(8, innerHeight - 8)!.closest('dialog, [inert]') === null,
            ),
        ).toBe(true);
        await release(page);
        await expect(about(page)).toBeHidden();
    });

    test('turns round when it is opened again on its way out, and a second Escape does no harm', async ({ page }) => {
        await page.goto('/rediger-kart');
        await open(page);
        await expect.poll(() => progress(about(page))).toBe(1);
        await halfway(page, () => page.keyboard.press('Escape'));
        const before = await progress(about(page));
        await release(page);
        await open(page);
        expect(await progress(about(page))).toBeGreaterThanOrEqual(before - 0.35);
        await expect.poll(() => progress(about(page))).toBe(1);
        expect(await about(page).evaluate((element) => (element as HTMLElement).inert)).toBe(false);

        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await expect(about(page)).toBeHidden();
        await open(page);
        await expect.poll(() => progress(about(page))).toBe(1);
    });

    test('switches at once with reduced motion', async ({ page }) => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto('/rediger-kart');
        await open(page);
        expect(await progress(about(page))).toBe(1);
        // Nor does the veil over the page fade.
        expect(await about(page).evaluate((one) => getComputedStyle(one, '::backdrop').transitionDuration)).toBe('0s');
        await page.keyboard.press('Escape');
        expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
        await expect(about(page)).toBeHidden();
    });

    test('opens again when Enter follows Escape at once', async ({ page }) => {
        await page.goto('/rediger-kart');
        const help = page.getByRole('button', { name: 'Hjelp' });
        await help.focus();
        await page.keyboard.press('Enter');
        await expect(about(page)).toHaveAttribute('open', '');
        for (let turn = 0; turn < 3; turn++) {
            await Promise.all([page.keyboard.press('Escape'), page.keyboard.press('Enter')]);
            await expect(about(page)).toHaveAttribute('open', '');
        }
        await page.keyboard.press('Escape');
        await expect(help).toBeFocused();
    });
});

test.describe('the weather chip and its panel are one thing', () => {
    type Box = { left: number; top: number; width: number; height: number };
    const panel = (page: Page) => page.getByTestId('map-weather-box');
    const chip = (page: Page) => page.getByTestId('map-weather');
    const CHIP = '[data-testid="map-weather"]';
    const CLOSE = '[data-testid="map-weather-close"]';

    /** Where the parts are seen, and what the chip's ground is. */
    const look = (page: Page) =>
        page.evaluate(() => {
            const box = (selector: string) => {
                const element = document.querySelector(selector);
                if (!element) return null;
                const { left, top, width, height } = element.getBoundingClientRect();
                return { left, top, width, height };
            };
            const chip = document.querySelector('.map-weather');
            return {
                pane: box('.wx-pane'),
                room: box('.wx-room'),
                symbol: box('.wx-now > .wx-symbol'),
                degrees: box('.wx-degrees'),
                chip: box('.map-weather'),
                chipSymbol: box('.map-weather .wx-symbol'),
                map: box('.map-canvas'),
                ground: chip && getComputedStyle(chip).backgroundColor,
            };
        });
    /** Presses `selector` and holds every movement at `ms`, before a frame has gone by. */
    async function press(page: Page, selector: string, ms: number) {
        // Held in the same breath: a slow redraw between two calls could outlast the whole movement.
        await page.evaluate(
            async ([selector, ms]) => {
                document.querySelector<HTMLElement>(selector)!.click();
                await new Promise((done) => setTimeout(done, 0));
                for (const animation of document.getAnimations()) {
                    animation.pause();
                    animation.currentTime = ms;
                }
            },
            [selector, ms] as const,
        );
        await hold(page, ms);
    }
    const hold = (page: Page, ms: number) =>
        page.evaluate((ms) => {
            for (const animation of document.getAnimations()) {
                animation.pause();
                animation.currentTime = ms;
            }
        }, ms);
    const still = (page: Page) => page.waitForFunction(() => document.getAnimations().length === 0);
    function near(seen: Box | null, wanted: Box | null, what: string, within = 1) {
        for (const side of ['left', 'top', 'width', 'height'] as const)
            expect(Math.abs(seen![side] - wanted![side]), `${what}: ${side}`).toBeLessThanOrEqual(within);
    }
    async function open(page: Page, baseURL: string, width: number, height: number, path = '/kart') {
        await emptyCatalogue(page);
        await weather(page, baseURL, { full: true });
        await page.setViewportSize({ width, height });
        await page.goto(path);
        await liveMapReady(page);
        await expect(chip(page)).toBeVisible();
        await still(page);
        // The panel is fetched ahead, so that the press answers at once.
        const texts = page.waitForResponse((answer) => answer.url().endsWith('/map/weather-box-texts'));
        await chip(page).dispatchEvent('pointerenter');
        await texts;
        await page.waitForLoadState('networkidle');
    }

    for (const [width, height] of [
        [1440, 900],
        [744, 900],
        [390, 844],
        [320, 568],
    ] as const)
        test(`${width}x${height}: the panel grows out of the chip and closes round it`, async ({ page, baseURL }) => {
            await open(page, baseURL!, width, height);
            const small = await look(page);

            await press(page, CHIP, 0);
            const begun = await look(page);
            near(begun.pane, small.chip, 'the pane begins on the chip');
            near(begun.symbol, small.chipSymbol, 'the symbol begins on the chip’s');
            // The focus is in the panel already, and must not have scrolled the screen to it.
            expect(await page.getByTestId('map-screen').evaluate((screen) => screen.scrollTop)).toBe(0);
            await hold(page, 160);
            const half = await look(page);
            await release(page);
            await still(page);
            const large = await look(page);
            await expect(chip(page)).toHaveCount(0);
            const whole = (await panel(page).boundingBox())!;
            // The sheet's side and foot hairlines are outside the screen.
            near(large.pane, { left: whole.x, top: whole.y, width: whole.width, height: whole.height }, 'the pane', 2);
            expect(half.room!.width, 'the forecast is laid out once').toBeCloseTo(large.room!.width, 1);
            for (const part of ['pane', 'symbol', 'degrees'] as const) {
                expect(half[part]!.width, part).toBeGreaterThan(begun[part]!.width);
                expect(half[part]!.width, part).toBeLessThan(large[part]!.width);
            }

            // A sheet that is scrolled closes the same way.
            if (height < 600) await page.locator('.wx-room').evaluate((room) => room.scrollTo(0, 60));
            const before = await look(page);
            await press(page, CLOSE, 0);
            near((await look(page)).pane, before.pane, 'the pane goes from where it was');
            await expect(panel(page)).toHaveAttribute('inert', '');
            await hold(page, 319.9);
            const ended = await look(page);
            near(ended.pane, small.chip, 'the pane ends on the chip');
            near(ended.symbol, small.chipSymbol, 'the symbol ends on the chip’s');
            expect(ended.ground, 'one ground at a time').toBe('rgba(0, 0, 0, 0)');
            await release(page);
            await expect(panel(page)).toHaveCount(0);
            // At once, not eased in.
            const back = await look(page);
            near(back.chip, small.chip, 'the chip');
            expect(back.ground).toBe(small.ground);
            await expect(chip(page)).toBeFocused();
        });

    for (const [width, height] of [
        [1440, 900],
        [390, 844],
    ] as const)
        test(`${width}x${height}: it turns round from where it is, and the last press wins`, async ({
            page,
            baseURL,
        }) => {
            await open(page, baseURL!, width, height);
            const small = await look(page);
            for (const [first, then] of [
                [CHIP, CLOSE],
                [CHIP, CHIP],
            ] as const) {
                if (then === CHIP) {
                    // Open, and on its way out.
                    await press(page, first, 0);
                    await release(page);
                    await still(page);
                }
                await press(page, then === CHIP ? CLOSE : first, 130);
                const was = await look(page);
                await press(page, then, 0);
                const now = await look(page);
                near(now.pane, was.pane, `${then}: the pane`, 2);
                near(now.symbol, was.symbol, `${then}: the symbol`, 2);
                await release(page);
                if (then === CLOSE) {
                    await expect(panel(page)).toHaveCount(0);
                    near((await look(page)).chip, small.chip, 'the chip');
                    expect((await look(page)).ground).toBe(small.ground);
                } else {
                    await still(page);
                    await expect(chip(page)).toHaveCount(0);
                    expect(await panel(page).evaluate((element) => (element as HTMLElement).inert)).toBe(false);
                    await expect(panel(page).getByRole('tab').first()).toBeFocused();
                }
            }
        });

    for (const [width, height] of [
        [1440, 900],
        [390, 844],
    ] as const)
        test(`${width}x${height}: with no chip to go back to it leaves as any part does`, async ({ page, baseURL }) => {
            await open(page, baseURL!, width, height);
            const { ground } = await look(page);
            await chip(page).click();
            await expect(chip(page)).toHaveCount(0);
            await still(page);
            const large = await look(page);
            // With the keyboard: a click outside the panel closes it.
            await page.getByTestId('map-layers').press('Enter');
            await still(page);
            await press(page, '[data-testid="map-fullscreen"]', 125);
            await expect(panel(page)).toHaveClass(/comes/);
            await expect(chip(page)).toHaveCount(0);
            const half = await look(page);
            if (width < 744) {
                // Whole, down over the edge it stands at.
                expect(half.pane!.top).toBeGreaterThan(large.pane!.top + 20);
                expect(half.pane!.width).toBe(large.pane!.width);
                expect(await progress(panel(page))).toBe(1);
            } else expect(await progress(panel(page))).toBeLessThan(1);
            await release(page);
            await expect(panel(page)).toHaveCount(0);
            await page.keyboard.press('Escape');
            await expect(chip(page)).toBeVisible();
            await still(page);
            expect((await look(page)).ground, 'the chip has its ground').toBe(ground);
        });

    test('beside the finder it opens from the chip’s place there', async ({ page, baseURL }) => {
        await open(page, baseURL!, 1440, 900, '/kart#14/61.6365/8.3135');
        await page.getByTestId('map-find').click();
        await expect.poll(async () => (await look(page)).chip!.left).toBeCloseTo(392 + 12, 0);
        await still(page);
        const small = await look(page);
        await press(page, CHIP, 0);
        near((await look(page)).pane, small.chip, 'the pane begins on the chip');
        await release(page);
        await still(page);
        expect((await look(page)).pane!.left).toBeCloseTo(small.chip!.left, 0);
    });

    test('a phone’s map keeps its size until the sheet has come, and has its own back from the start', async ({
        page,
        baseURL,
    }) => {
        await open(page, baseURL!, 390, 844);
        const tall = (await look(page)).map!.height;
        await press(page, CHIP, 100);
        expect((await look(page)).map!.height).toBe(tall);
        await release(page);
        await expect.poll(async () => (await look(page)).map!.height).toBeLessThan(tall - 200);
        await still(page);
        await press(page, CLOSE, 0);
        expect((await look(page)).map!.height).toBe(tall);
        await release(page);
        await expect(panel(page)).toHaveCount(0);
        expect((await look(page)).map!.height).toBe(tall);
    });

    test('a day is drawn from left to right, and whole at rest, also with an arrow key held down', async ({
        page,
        baseURL,
    }) => {
        await open(page, baseURL!, 1440, 900);
        const marks = () =>
            page
                .locator('.wx-day .wx-clock .wx-tick')
                .evaluateAll((all) => all.map((mark) => Number(getComputedStyle(mark).opacity)));
        await chip(page).click();
        await still(page);
        expect(new Set(await marks())).toEqual(new Set([1]));
        await press(page, '.wx-days button:nth-child(3)', 120);
        const half = await marks();
        expect(half[0]).toBeGreaterThan(0.5);
        expect(half.at(-1)).toBeLessThan(0.1);
        await release(page);
        await still(page);
        expect(new Set(await marks())).toEqual(new Set([1]));

        await page.locator('.wx-days button:nth-child(3)').focus();
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
        await still(page);
        await expect(page.getByRole('tab').nth(5)).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('.wx-day')).toHaveCount(1);
        expect(new Set(await marks())).toEqual(new Set([1]));
        expect(
            await page.locator('.wx-warmth > svg').evaluate((line) => getComputedStyle(line).clipPath),
            'the line is uncovered',
        ).toBe('inset(-9px)');
    });

    for (const opened of [false, true])
        test(`another weather swipes in where the last one goes out, ${opened ? 'in the panel' : 'on the chip'}`, async ({
            page,
            baseURL,
        }) => {
            await open(page, baseURL!, 1440, 900);
            if (opened) {
                await chip(page).click();
                await still(page);
            }
            await page.route(
                (url) => url.pathname === '/api/weather',
                (route) => route.fulfill({ json: week({ symbols: ['fog', 'clearsky_day', 'snow', 'heavyrain'] }) }),
            );
            // Held halfway the moment it begins.
            const swiped = page.evaluate(
                () =>
                    new Promise<Record<string, number>[][]>((done) => {
                        new MutationObserver((_, observer) => {
                            const gone = [...document.querySelectorAll('.wx-gone')];
                            if (!gone.length) return;
                            observer.disconnect();
                            const both = gone.flatMap((old) => [old, old.parentElement!.querySelector('.wx-came')!]);
                            for (const animation of both.flatMap((part) => part.getAnimations())) {
                                animation.pause();
                                animation.currentTime = 125;
                            }
                            const seen = both.map((part) => {
                                const { opacity, translate } = getComputedStyle(part);
                                return { opacity: Number(opacity), x: parseFloat(translate) };
                            });
                            for (const animation of both.flatMap((part) => part.getAnimations())) animation.play();
                            done(gone.map((_, i) => [seen[2 * i]!, seen[2 * i + 1]!]));
                        }).observe(document.body, { childList: true, subtree: true });
                    }),
            );
            await page.mouse.move(1150, 450);
            await page.mouse.down();
            await page.mouse.move(700, 450, { steps: 10 });
            await page.mouse.up();
            const symbols = await swiped;
            // The panel has more than the one: the weather now, the days and the hours.
            if (opened) expect(symbols.length).toBeGreaterThan(5);
            else expect(symbols).toHaveLength(1);
            for (const [old, next] of symbols) {
                for (const part of [old!, next!]) {
                    expect(part.opacity).toBeGreaterThan(0);
                    expect(part.opacity).toBeLessThan(1);
                }
                expect(old!.x).toBeLessThan(0);
                expect(next!.x).toBeGreaterThan(0);
            }
            await still(page);
            // Nothing of the old one is left, and the new one is whole.
            await expect(page.locator('.wx-gone')).toHaveCount(0);
            const at = opened ? '.wx-now > .wx-symbol' : '.map-weather > .wx-symbol';
            await expect(page.locator(at).locator('.wx-fog')).toHaveCount(1);
            expect(await progress(page.locator(`${at} > svg > g`))).toBe(1);
        });

    test('switches at once with reduced motion, both ways', async ({ page, baseURL }) => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await open(page, baseURL!, 390, 844);
        const { ground } = await look(page);
        await chip(page).click();
        await expect(panel(page)).toBeVisible();
        await expect(chip(page)).toHaveCount(0);
        expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
        const whole = await look(page);
        expect([whole.pane!.left, whole.pane!.width]).toEqual([-1, 392]);
        await page.keyboard.press('Escape');
        await expect(panel(page)).toHaveCount(0);
        expect((await look(page)).ground).toBe(ground);
    });
});

test('the forecast pane and its chip glide aside for the finder, and back', async ({ page, baseURL }) => {
    await emptyCatalogue(page);
    await weather(page, baseURL!, { full: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/kart#14/61.6365/8.3135');
    await liveMapReady(page);
    const left = async (testid: string) => (await page.getByTestId(testid).boundingBox())!.x;
    const still = () => page.waitForFunction(() => document.getAnimations().length === 0);
    for (const part of ['map-weather', 'map-weather-box']) {
        if (part === 'map-weather-box') await page.getByTestId('map-weather').click();
        await expect(page.getByTestId(part)).toBeVisible();
        await still();
        const alone = await left(part);
        // The finder's column is 392 px wide from a tablet on.
        for (const [press, from, to] of [
            ['map-find', alone, alone + 392],
            ['map-finder-close', alone + 392, alone],
        ] as const) {
            // Without the pointer: a click outside the panel closes it.
            await pressAndHold(page.getByTestId(press));
            const between = await left(part);
            expect(between, `${part} ${press}`).toBeGreaterThan(Math.min(from, to) + 20);
            expect(between, `${part} ${press}`).toBeLessThan(Math.max(from, to) - 20);
            await release(page);
            await expect.poll(() => left(part)).toBe(to);
            await still();
        }
    }
});

for (const [motion, fades] of [
    ['no-preference', true],
    ['reduce', false],
] as const)
    test(`a new page ${fades ? 'fades in over the last one' : 'is there at once'} (${motion})`, async ({ page }) => {
        await page.emulateMedia({ reducedMotion: motion });
        await page.addInitScript(() =>
            addEventListener('pagereveal', (event) =>
                Object.assign(window, {
                    faded: Boolean((event as PageRevealEvent).viewTransition),
                }),
            ),
        );
        await page.goto('/');
        await page.locator('a[href="/logg-inn"]').first().click();
        await page.waitForURL('**/logg-inn');
        await expect.poll(() => page.evaluate(() => (window as { faded?: boolean }).faded)).toBe(fades);
    });

test('the drawing dock opens from the short toolbar without stretching the pen on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openPage(page);
    await page.getByRole('button', { name: 'Lag en ny rute' }).click();
    const dock = page.locator('[data-edit=dock]');
    await expect(dock.locator('[data-edit=tool-pan]')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => progress(dock)).toBe(1);
    const surface = dock.locator('.dock-surface');
    const start = (await surface.boundingBox())!.width;
    const pen = dock.locator('[data-edit=tool-draw]');
    await halfway(page, () => pen.click());
    const during = (await surface.boundingBox())!.width;
    expect(during).toBeGreaterThan(start);
    expect(during).toBeLessThan((await dock.boundingBox())!.width);
    expect((await pen.locator('svg').boundingBox())!.width).toBeCloseTo(20, 0);
    await expect(pen).toHaveAttribute('aria-pressed', 'true');
    await release(page);
    await expect.poll(async () => (await surface.boundingBox())!.width).toBe((await dock.boundingBox())!.width);
});

for (const width of [1400, 390]) {
    test(`drawing dock follows a second press mid-slide at ${width}px and respects reduced motion`, async ({
        page,
    }) => {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await openPage(page);
        await openTrip(page, 'loop');
        await page.locator('[data-edit=toggle]').click();
        const dock = page.locator('[data-edit=dock]');
        const pointer = dock.locator('[data-edit=tool-select]');
        await dock.locator('[data-edit=tool-draw]').click();
        await pointer.click();
        await expect(pointer).toHaveAttribute('aria-pressed', 'true');
        expect(await dock.evaluate((bar) => bar.getAnimations({ subtree: true }).length)).toBe(0);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        const switchTo = (id: string, fraction: number) =>
            dock.evaluate(
                async (bar, { id, fraction }) => {
                    const button = bar.querySelector<HTMLButtonElement>(`[data-edit="tool-${id}"]`)!;
                    button.click();
                    await new Promise(requestAnimationFrame);
                    for (const animation of bar.getAnimations({ subtree: true })) {
                        animation.pause();
                        animation.currentTime = Number(animation.effect!.getComputedTiming().duration) * fraction;
                    }
                    const highlight = bar.querySelector('.dock-selection')!.getBoundingClientRect();
                    return {
                        active: button.getAttribute('aria-pressed'),
                        left: highlight.left,
                        target: button.getBoundingClientRect().left,
                    };
                },
                { id, fraction },
            );
        const start = (await pointer.boundingBox())!.x;
        const going = await switchTo('freehand', 0.4);
        expect(going.active).toBe('true');
        expect(going.left).toBeGreaterThan(start);
        expect(going.left).toBeLessThan(going.target);
        const back = await switchTo('select', 0);
        expect(back.active).toBe('true');
        expect(back.left).toBeCloseTo(going.left, 0);
        await release(page);
        await expect.poll(() => dock.evaluate((bar) => bar.getAnimations({ subtree: true }).length)).toBe(0);
        await expect(pointer).toHaveAccessibleName('Velg punkt');
        expect((await dock.locator('.dock-selection').boundingBox())!.x).toBeCloseTo(start, 0);
        await pointer.click();
        await expect(pointer).toHaveAccessibleName('Velg flere');
        await expect(dock.locator('.dock-pointer svg').last()).toHaveCSS('opacity', '1');
        await expect(dock.locator('.dock-pointer svg').first()).toHaveCSS('opacity', '0');
        await expect(pointer.locator('.dock-label')).toHaveCSS('display', width === 390 ? 'none' : 'block');
    });
}

test('the details of a trip slide up from their row on a phone, over graphs that fade and a map that keeps its size', async ({
    page,
}) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openPage(page);
    await openTrip(page, 'loop');
    await mapReady(page);
    const tops = () =>
        page.evaluate(() => {
            const [sheet, map, chart] = ['.inspector', '.map', '.chart'].map((part) =>
                document.querySelector<HTMLElement>(`.work > ${part}`)!,
            );
            return {
                sheet: sheet!.getBoundingClientRect().top,
                map: Math.round(map!.getBoundingClientRect().height),
                graphs: Number(getComputedStyle(chart!).opacity),
            };
        });
    const toggle = page.locator('[data-trip="details"]');
    const row = await tops();

    await halfway(page, () => toggle.click());
    const half = await tops();
    await release(page);
    await expect.poll(async () => (await tops()).graphs).toBe(0);
    const up = await tops();
    expect(half.sheet).toBeLessThan(row.sheet);
    expect(half.sheet).toBeGreaterThan(up.sheet);
    expect([half.map, up.map]).toEqual([row.map, row.map]);

    await halfway(page, () => toggle.click());
    expect((await tops()).sheet).toBeGreaterThan(up.sheet);
    expect((await tops()).sheet).toBeLessThan(row.sheet);
    await release(page);
    await expect.poll(tops).toEqual(row);
    await expect(page.locator('.work.details')).toHaveCount(0);
});

test('what the map screen opens with is there in its first picture, and nothing moves while it loads', async ({
    page,
}) => {
    await page.setViewportSize({ width: 412, height: 823 });
    await page.addInitScript(() => {
        const moved: string[] = ((window as unknown as { moved: string[] }).moved = []);
        new PerformanceObserver((list) => {
            for (const { sources } of list.getEntries() as unknown as Array<{ sources: Array<{ node: Node | null }> }>)
                for (const { node } of sources) moved.push((node as HTMLElement | null)?.className ?? '');
        }).observe({ type: 'layout-shift', buffered: true });
    });
    await emptyCatalogue(page);
    await page.goto('/kart');
    await liveMapReady(page);
    await expect(page.getByTestId('map-3d')).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { moved: string[] }).moved)).toEqual([]);
});

test.describe('the map screen', () => {
    test.use({ permissions: ['geolocation'], geolocation: { latitude: 61.6365, longitude: 8.3135, accuracy: 8 } });
    test.beforeEach(({ context }) => steadyGeolocation(context));

    /** Where a place on the ground is on the screen, in px from the window's corner: the map may be resized, and it must not move. */
    const ground = (page: Page) =>
        page.evaluate(() => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            const map = host[Symbol.for('turlink.live-map')].map;
            const point = map.project([8.3135, 61.6365]);
            const box = map.getCanvas().getBoundingClientRect();
            return { x: box.left + point.x, y: box.top + point.y };
        });
    const box = async (part: Locator) => (await part.boundingBox())!;
    async function open(page: Page) {
        await page.goto('/kart');
        await liveMapReady(page);
        await page.evaluate(() => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            host[Symbol.for('turlink.live-map')].map.jumpTo({ center: [8.3135, 61.6365], zoom: 13 });
        });
        await settled(page);
    }

    for (const [name, width, height] of [
        ['a phone', 390, 844],
        ['a laptop', 1280, 800],
    ] as const)
        test(`full screen on ${name}: the parts slide out whole, the map has the room from the start, and the ground stands still`, async ({
            page,
        }) => {
            await page.setViewportSize({ width, height });
            await open(page);
            const still = await ground(page);
            const same = async (when: string) => {
                const now = await ground(page);
                expect(Math.abs(now.x - still.x), when).toBeLessThanOrEqual(2);
                expect(Math.abs(now.y - still.y), when).toBeLessThanOrEqual(2);
            };
            const [header, bar, canvas, tools] = [
                '.map-header',
                '.map-bar',
                '.map-canvas',
                '[data-testid="map-tools"]',
            ].map((part) => page.locator(part)) as [Locator, Locator, Locator, Locator];
            const [headerAt, barAt, toolsAt] = [await box(header), await box(bar), await box(tools)];

            await page.getByTestId('map-layers').click();
            await settled(page);
            await halfway(page, () => page.getByTestId('map-fullscreen').click());
            const half = await box(header);
            expect(half.y, 'on its way over the top').toBeLessThan(0);
            expect(half.y).toBeGreaterThan(-headerAt.height);
            expect(await progress(header), 'without fading').toBe(1);
            expect(await box(canvas), 'the map has the whole window already').toEqual({ x: 0, y: 0, width, height });
            await same('halfway in');
            await release(page);
            await settled(page);
            await expect(header).toBeHidden();
            await expect(bar).toBeHidden();
            await same('in full screen');
            expect((await box(tools)).y).toBeCloseTo(12, 0);

            await halfway(page, () => page.getByTestId('map-fullscreen').click());
            // The bars come in over a map that is as large as it was: no strip of the page's ground is seen.
            expect(await box(canvas)).toEqual({ x: 0, y: 0, width, height });
            await same('halfway out');
            await release(page);
            await settled(page);
            expect([await box(header), await box(bar), await box(tools)]).toEqual([headerAt, barAt, toolsAt]);
            await expect.poll(async () => (await box(canvas)).height).toBeLessThan(height);
            await same('back again');
        });

    test('the credits stand still at the right while the finder comes and goes at the left', async ({ page }) => {
        await emptyCatalogue(page);
        await page.setViewportSize({ width: 1280, height: 800 });
        await open(page);
        const right = async () => {
            const { x, width } = await box(page.getByTestId('map-credits-button'));
            return x + width;
        };
        const still = await right();
        for (const press of ['map-find', 'map-finder-close']) {
            await pressAndHold(page.getByTestId(press));
            expect(Math.abs((await right()) - still), press).toBeLessThanOrEqual(1);
            await release(page);
            await settled(page);
        }
    });

    test('the finder slides in from its edge over a map that stands still, and out again with its rows', async ({
        page,
    }) => {
        await emptyCatalogue(page);
        await page.setViewportSize({ width: 1280, height: 800 });
        await open(page);
        const still = await ground(page);
        const finder = page.getByTestId('map-finder');
        await pressAndHold(page.getByTestId('map-find'));
        const half = await box(finder);
        expect(half.x).toBeLessThan(0);
        expect(half.x).toBeGreaterThan(-half.width);
        await release(page);
        await settled(page);
        expect((await box(finder)).x).toBe(0);
        await expect.poll(async () => (await box(page.locator('.map-canvas'))).x).toBeCloseTo(half.width, 0);
        expect(Math.abs((await ground(page)).x - still.x)).toBeLessThanOrEqual(2);

        await pressAndHold(page.getByTestId('map-finder-close'));
        await expect(finder.locator('h2')).toBeVisible();
        await expect(page.getByTestId('route-tabs')).toBeVisible();
        await expect(page.getByTestId('route-search')).toBeVisible();
        expect(await finder.evaluate((element) => (element as HTMLElement).inert)).toBe(true);
        await release(page);
        await expect(finder).toHaveCount(0);
        expect(Math.abs((await ground(page)).x - still.x)).toBeLessThanOrEqual(2);
    });

    test('the finder’s bar slides to the chosen tab and its activities ease, and neither does with reduced motion', async ({
        page,
    }) => {
        await emptyCatalogue(page);
        await page.setViewportSize({ width: 1280, height: 800 });
        await open(page);
        await page.getByTestId('map-find').click();
        await expect(page.getByTestId('route-activities')).toBeVisible();
        await settled(page);
        const bar = page.locator('.map-finder-bar');
        const from = (await box(bar)).x;

        await halfway(page, () => page.getByTestId('route-tab-mine').click());
        const between = (await box(bar)).x;
        await release(page);
        await settled(page);
        const to = (await box(bar)).x;
        expect(between).toBeGreaterThan(from);
        expect(between).toBeLessThan(to);
        await page.getByTestId('route-tab-public').click();
        await settled(page);

        const sheet = page.getByTestId('route-chips');
        await halfway(page, () => page.getByTestId('route-activities').click());
        expect(await progress(sheet)).toBeGreaterThan(0);
        expect(await progress(sheet)).toBeLessThan(1);
        await release(page);
        await settled(page);
        await halfway(page, () => page.keyboard.press('Escape'));
        await expect(sheet).toBeVisible();
        expect(await sheet.evaluate((element) => (element as HTMLElement).inert)).toBe(true);
        await release(page);
        await expect(sheet).toBeHidden();

        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.getByTestId('route-tab-mine').click();
        expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
        expect((await box(bar)).x).toBe(to);
        await page.getByTestId('route-tab-public').click();
        await page.getByTestId('route-activities').click();
        expect(await progress(sheet)).toBe(1);
        expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    });

    test('the finder’s error eases in and out while the result count stays in the search field', async ({ page }) => {
        await emptyCatalogue(page);
        let fails = false;
        await page.route('**/api/routes/search', (route) =>
            route.fulfill({
                status: fails ? 503 : 200,
                json: {
                    revision: '1',
                    results: [
                        {
                            kind: 'route',
                            id: '0d6f0d0e-7a43-4a2c-9a39-000000000001',
                            label: 'named',
                            name: 'Prøvestien',
                            activity: 'walking',
                            special_types: [],
                            grade_state: 'unknown',
                            shape: 'line',
                            sections: 1,
                            length_m: 640,
                            bounds: [8.3, 61.6, 8.32, 61.65],
                            follow: false,
                            follow_reason: 'catalogue.follow.not_reviewed',
                            starts_inside: true,
                            marker: [8.3135, 61.6365],
                            part: 0,
                            drawing: [[0, 0, 240, 240]],
                        },
                    ],
                    notice: {
                        attribution: '© Kartverket',
                        licence_url: 'https://creativecommons.org/licenses/by/4.0/',
                        source_url:
                            'https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen',
                    },
                },
            }),
        );
        await page.setViewportSize({ width: 1280, height: 800 });
        await open(page);
        await page.getByTestId('map-find').click();
        await expect(page.getByTestId('route-area')).toBeVisible();
        const field = page.getByTestId('route-search');
        await expect(field).toHaveAttribute('placeholder', 'Søk i 1 rute');
        await expect(page.getByTestId('route-line')).toHaveClass(/sr-only/);
        await settled(page);
        const [count, said] = [page.locator('.route-count'), page.getByTestId('route-line-state')];
        const between = async (part: Locator) => {
            expect(await progress(part)).toBeGreaterThan(0);
            expect(await progress(part)).toBeLessThan(1);
        };

        // The fade is short and the answer is there at once: it is stopped at its half from inside the page, on the first
        // frame on which the sentence has it, on its way in or out.
        const fading = (out: boolean) =>
            page.evaluate(
                (out) =>
                    new Promise<void>((stopped) => {
                        const look = () => {
                            const words = document.querySelector('[data-testid="route-line-state"]');
                            if (
                                !words ||
                                words.classList.contains('route-gone') !== out ||
                                !words.getAnimations().length
                            )
                                return void requestAnimationFrame(look);
                            for (const animation of document.getAnimations()) {
                                animation.pause();
                                animation.currentTime = Number(animation.effect!.getComputedTiming().duration) / 2;
                            }
                            stopped();
                        };
                        look();
                    }),
                out,
            );

        fails = true;
        const comes = fading(false);
        await jumpTo(page, { lat: 61.7, lon: 8.45 }, 13);
        await comes;
        await between(count);
        await between(said);
        await release(page);
        await settled(page);
        expect([await progress(count), await progress(said)]).toEqual([0, 1]);
        await expect(field).toHaveAttribute('placeholder', 'Søk i 1 rute');
        await expect(page.getByTestId('route-line')).not.toHaveClass(/sr-only/);

        fails = false;
        const goes = fading(true);
        await page.getByTestId('route-retry').click();
        await goes;
        // Its words stay until they have faded.
        await expect(said).toHaveText(/\S/);
        await between(said);
        await release(page);
        await expect(said).toHaveCount(0);
        await expect(field).toHaveAttribute('placeholder', 'Søk i 1 rute');
        await expect(page.getByTestId('route-line')).toHaveClass(/sr-only/);
    });

    test('the actions and the walk trade places in the bar, and the menu and the layers panel grow out of their buttons', async ({
        page,
    }) => {
        await open(page);
        for (const [button, part] of [
            ['map-layers', page.getByTestId('map-layers-menu')],
            ['map-menu', page.locator('dialog.pane')],
        ] as const) {
            await halfway(page, () => page.getByTestId(button).click());
            expect(await progress(part), button).toBeLessThan(1);
            const scale = await part.evaluate((element) => Number(getComputedStyle(element).scale));
            expect(scale, button).toBeGreaterThan(0.94);
            expect(scale, button).toBeLessThan(1);
            await release(page);
            await settled(page);
            await page.keyboard.press('Escape');
            await settled(page);
        }

        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-controller')).toBeVisible();
        await settled(page);
        await expect(page.getByTestId('map-dock')).toHaveCount(0);
        const [walk, bar] = [await box(page.getByTestId('map-controller')), await box(page.locator('.map-bar'))];
        expect(walk.y).toBeGreaterThanOrEqual(bar.y);
        expect(walk.y + walk.height).toBeLessThanOrEqual(bar.y + bar.height);
    });
});

test.describe('a route’s card slides out as it stood, with what it says', () => {
    const LINK = `/kart#14/61.6365/8.3135&r=${encodeRouteId(uuid(ROUND.n))}`;
    /** The panel and the card in it: where they are on the screen, and the card's words. */
    const look = (page: Page) =>
        page.getByTestId('map-finder').evaluate((panel) => {
            const card = [...panel.querySelectorAll('.route-panel')].find((one) =>
                one.checkVisibility({ visibilityProperty: true }),
            )!;
            const [around, own] = [panel, card].map((element) => {
                const { x, y, width, height } = element.getBoundingClientRect();
                return { x, y, width, height };
            });
            return { panel: around!, card: own!, corner: getComputedStyle(panel).borderRadius, says: card.textContent };
        });
    /** The last frame of what `pressAndHold` holds. */
    const toTheEnd = (page: Page) =>
        page.evaluate(() => {
            for (const animation of document.getAnimations())
                animation.currentTime = Number(animation.effect!.getComputedTiming().duration) * 0.999;
        });
    async function shownBehind(page: Page) {
        await expect(page.getByTestId('route-details')).toBeVisible();
        await settled(page);
        return look(page);
    }
    async function shown(page: Page) {
        await expect(page.getByTestId('route-preview-title')).toBeFocused();
        return shownBehind(page);
    }

    for (const [name, size, to] of [
        ['to the left in a wide window', { width: 1280, height: 800 }, 'left'],
        ['to the left on a phone on its side', { width: 844, height: 390 }, 'left'],
        ['down on a phone', { width: 390, height: 844 }, 'down'],
    ] as const) {
        test(name, async ({ page }) => {
            await outings(page);
            await page.setViewportSize(size);
            await page.goto(LINK);
            await liveMapReady(page);
            const still = await shown(page);

            await pressAndHold(page.getByTestId('map-finder-close'));
            const half = await look(page);
            const [x, y] = to === 'left' ? [half.card.x, still.card.y] : [still.card.x, half.card.y];
            expect(half).toEqual({
                ...still,
                panel: { ...still.panel, ...(to === 'left' ? { x: half.panel.x } : { y: half.panel.y }) },
                card: { ...still.card, x, y },
            });
            if (to === 'left') expect(half.card.x).toBeLessThan(still.card.x);
            else expect(half.card.y).toBeGreaterThan(still.card.y);
            // What it drew on the map has gone with the card itself: this is its picture, out of reach.
            await expect(page.getByTestId('route-open')).toHaveCount(0);

            await toTheEnd(page);
            const { card } = await look(page);
            if (to === 'left') expect(card.x + card.width).toBeLessThanOrEqual(0);
            else expect(card.y).toBeGreaterThanOrEqual(size.height - 1);
            await release(page);
            await expect(page.getByTestId('map-finder')).toHaveCount(0);
        });
    }

    test('together with the list it stands beside', async ({ page }) => {
        await outings(page);
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto('/kart#find');
        await liveMapReady(page);
        await page.getByTestId(`route-row-${uuid(ROUND.n)}`).click();
        const still = await shown(page);
        expect(still.card.x).toBeGreaterThan(still.panel.width);

        await pressAndHold(page.getByTestId('route-open').getByTestId('map-finder-close'));
        const half = await look(page);
        const gone = still.panel.x - half.panel.x;
        expect(gone).toBeGreaterThan(0);
        expect(half.card.x).toBeCloseTo(still.card.x - gone, 0);
        expect({ ...half.card, x: 0 }).toEqual({ ...still.card, x: 0 });
        expect({ ...half.panel, x: 0 }).toEqual({ ...still.panel, x: 0 });
        expect(half.says).toBe(still.says);
        await expect(page.getByTestId(`route-row-${uuid(ROUND.n)}`)).toBeVisible();

        await toTheEnd(page);
        const { card } = await look(page);
        expect(card.x + card.width).toBeLessThanOrEqual(0);
        await release(page);
        await expect(page.getByTestId('map-finder')).toHaveCount(0);
    });

    test('in full screen too, where the weather above it leaves as well', async ({ page, baseURL }) => {
        await weather(page, baseURL!, { full: true });
        await outings(page);
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(LINK);
        await liveMapReady(page);
        await expect(page.getByTestId('map-weather')).toBeVisible();
        await page.getByTestId('map-layers').click();
        const still = await shownBehind(page);

        await pressAndHold(page.getByTestId('map-fullscreen'));
        const half = await look(page);
        expect(half.card.x).toBeLessThan(still.card.x);
        expect({ ...half.card, x: 0 }).toEqual({ ...still.card, x: 0 });
        expect(half.says).toBe(still.says);
        await release(page);
        await settled(page);

        await page.keyboard.press('Escape');
        await settled(page);
        expect(await look(page)).toEqual(still);
    });

    test('and comes back from full screen whole, over a map that stood still', async ({ page }) => {
        await outings(page);
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto('/kart#find');
        await liveMapReady(page);
        // Opened from the list, so that the map has framed the route itself, clear of the card.
        await page.getByTestId(`route-row-${uuid(ROUND.n)}`).click();
        await shown(page);
        /** How near the map is, and where on the screen a place on the route stands. */
        const ground = () =>
            page.getByTestId('map-canvas').evaluate((host) => {
                const { map } = (host as unknown as Record<symbol, { map: import('maplibre-gl').Map }>)[
                    Symbol.for('turlink.live-map')
                ]!;
                const [canvas, at] = [map.getCanvas().getBoundingClientRect(), map.project([8.3135, 61.6365])];
                return {
                    zoom: map.getZoom().toFixed(3),
                    x: Math.round(canvas.x + at.x),
                    y: Math.round(canvas.y + at.y),
                };
            });
        // A new frame is asked for when the card has settled, and takes a moment.
        const rested = async () => {
            await settled(page);
            await page.waitForTimeout(900);
            return ground();
        };
        const before = await rested();
        await page.getByTestId('map-layers').click();
        await page.getByTestId('map-fullscreen').click();
        // The header's height is all the room it gets, and the route stays in the middle of it.
        const full = await rested();
        expect(full).toEqual({ ...before, y: full.y });
        expect(before.y - full.y).toBeGreaterThanOrEqual(0);
        expect(before.y - full.y).toBeLessThanOrEqual(28);

        await pressAndHold(page.getByTestId('map-fullscreen'));
        const faint = await page
            .getByTestId('route-open')
            .evaluate((card) =>
                [...card.querySelectorAll('.comes')]
                    .filter((part) => part.getClientRects().length && getComputedStyle(part).opacity !== '1')
                    .map((part) => part.className),
            );
        expect(faint).toEqual([]);
        await release(page);
        expect(await rested()).toEqual(before);
    });

    // The forecast's stylesheet comes with its first opening, after the card's, and may not move the card.
    test('straight down on a phone when the forecast takes its place', async ({ page, baseURL }) => {
        await weather(page, baseURL!, { full: true });
        await outings(page);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/kart#find');
        await liveMapReady(page);
        const finder = page.getByTestId('map-finder');
        const handle = page.getByTestId('route-handle');
        await expect(page.getByTestId(`route-row-${uuid(ROUND.n)}`)).toBeVisible();
        const grip = (await handle.boundingBox())!;
        await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
        await page.mouse.down();
        await page.mouse.move(grip.x + grip.width / 2, grip.y + 160, { steps: 6 });
        await page.mouse.up();
        await expect(finder).toHaveAttribute('data-small');
        await settled(page);
        const still = (await finder.boundingBox())!;
        expect(still.x).toBeGreaterThan(0);

        const seen = finder.evaluate(async (panel) => {
            while (!(panel as HTMLElement).inert) await new Promise(requestAnimationFrame);
            const boxes: { x: number; y: number; width: number }[] = [];
            for (; panel.isConnected; await new Promise(requestAnimationFrame)) {
                const { x, y, width } = panel.getBoundingClientRect();
                boxes.push({ x, y, width });
            }
            return boxes;
        });
        await page.getByTestId('map-weather').click();
        const boxes = await seen;
        expect(boxes.length).toBeGreaterThan(2);
        for (const { x, width } of boxes) expect({ x, width }).toEqual({ x: still.x, width: still.width });
        expect(boxes[0]!.y - still.y).toBeLessThan(40);
        expect(boxes.map(({ y }) => y)).toEqual(boxes.map(({ y }) => y).sort((a, b) => a - b));
    });

    test('and is gone at once when the finder is wanted again on its way out', async ({ page }) => {
        await outings(page);
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto(LINK);
        await liveMapReady(page);
        await shown(page);
        await pressAndHold(page.getByTestId('map-finder-close'));
        await expect(page.locator('.route-still')).toBeVisible();
        await pressAndHold(page.getByTestId('map-find'));
        await expect(page.locator('.route-still')).toHaveCount(0);
        await release(page);
        await settled(page);
        await expect(page.getByTestId(`route-row-${uuid(ROUND.n)}`)).toBeVisible();
        expect((await page.getByTestId('map-finder').boundingBox())!.x).toBe(0);
    });
});
