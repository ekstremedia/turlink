// A shared link works without the interactive additions. No browser should contact a data provider here.
import { expect, test } from '@playwright/test';
import { axeViolations, lowContrast } from './accessibility';

test('sources redirect keeps a shared entry, without scripts', async ({ browser, baseURL }) => {
    const page = await browser.newPage({ javaScriptEnabled: false, baseURL });
    await page.goto('/en/sources#mapterhorn');
    await expect(page).toHaveURL('/en/kilder#mapterhorn');
    await expect(page.locator('#mapterhorn')).toBeInViewport();
    await expect(page.locator('#mapterhorn .reading a').first()).toHaveAttribute('href', 'https://mapterhorn.com/');
    await expect(page.locator('.guide-search')).toBeHidden();
    await expect(page.locator('.replay')).toBeHidden();
    await page.locator('a[href="#top"]').click();
    const github = page.getByRole('link', { name: 'View on GitHub' });
    await expect(github).toHaveAttribute('href', 'https://github.com/ekstremedia/turlink');
    await expect(github.locator('svg')).toBeInViewport();
    await page.close();
});

test('local search narrows the topics, handles empty results and preserves permalinks', async ({ page, baseURL }) => {
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await page.goto('/en/kilder');
    // What the field shows is also what it is called, so that it can be asked for by voice.
    const search = page.getByRole('searchbox');
    await expect(search).toHaveAccessibleName((await search.getAttribute('placeholder'))!);
    await search.fill('no-such-map-layer');
    await expect(page.locator('.guide-empty')).toBeVisible();
    await expect(page.locator('.guide-index nav')).toBeHidden();
    await search.fill('mapTERhorn grid');
    await expect(page.locator('article:visible')).toHaveCount(1);
    await expect(page.locator('.guide-index nav a:visible')).toHaveAttribute('href', '#terrain');
    await page.locator('#mapterhorn h3 a').click();
    await expect(page).toHaveURL('/en/kilder#mapterhorn');
    await search.fill('yr.no');
    await expect(page.locator('#yr')).toBeVisible();
    await search.fill('');
    await expect(page.locator('#rust')).toBeVisible();
    await page.locator('nav [href="#server"]').click();
    await expect(page.locator('#server h2')).toBeInViewport();
    await page.goBack();
    await expect(page.locator('#mapterhorn')).toBeInViewport();
    expect(requests.filter((url) => !url.startsWith(baseURL + '/') || url.includes('sources-motion'))).toEqual([]);
});

test('motion is optional and replayable and stops as soon as the preference changes', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/kilder');
    const replay = page.locator('.replay');
    const path = page.locator('.footpath');
    const flag = page.locator('.summit-flag');
    const remaining = () => path.evaluate((el) => parseFloat(getComputedStyle(el).strokeDashoffset));
    await expect(replay).toBeVisible();
    // A jump from 1 to 0 would pass an endpoint check. Look for the walker partway up, before the flag.
    await expect.poll(remaining).toBeGreaterThan(0.5);
    await expect.poll(remaining, { intervals: [50] }).toBeLessThanOrEqual(0.5);
    expect(await remaining()).toBeGreaterThan(0);
    await expect(flag).toHaveCSS('opacity', '0');
    await expect(page.locator('.walker')).toHaveCSS('opacity', '1');
    await expect(path).toHaveCSS('stroke-dashoffset', '0px');
    await expect(flag).toHaveCSS('opacity', '1');
    await replay.click();
    await expect.poll(remaining).toBeGreaterThan(0.5);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(replay).toBeHidden();
    await expect(path).toHaveCSS('stroke-dashoffset', '0px');
});

// What moves by itself beside text for more than five seconds needs a button that stops it (WCAG 2.2.2). The drawing has no
// such button: it comes to rest in time.
for (const colorScheme of ['dark', 'light'] as const) {
    test(`the drawing comes to rest within five seconds in ${colorScheme}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme, reducedMotion: 'no-preference' });
        // Starts a clock at the first frame that moves, and stops it at the last. GSAP writes the cloth, CSS the rest.
        await page.addInitScript(() => {
            const moves = { first: 0, last: 0 };
            Object.assign(window, { moves });
            let seen = '';
            const look = (now: number) => {
                const drawing = document.querySelector('.guide-art');
                if (drawing) {
                    const parts = '.clouds path, .reflection, .stars use, .walker, .footpath, .summit-flag, .pennant';
                    const frame = [...drawing.querySelectorAll(parts)]
                        .map((part) => {
                            const { translate, transform, opacity, strokeDashoffset } = getComputedStyle(part);
                            return [translate, transform, opacity, strokeDashoffset, part.getAttribute('d')].join();
                        })
                        .join(';');
                    if (seen && frame !== seen) {
                        moves.first ||= now;
                        moves.last = now;
                    }
                    seen = frame;
                }
                requestAnimationFrame(look);
            };
            requestAnimationFrame(look);
        });
        await page.goto('/kilder');
        await expect(page.locator('.summit-flag')).toHaveCSS('opacity', '1');
        // Two seconds without a change. The first part of the drawing moved long before the flag was planted.
        await expect
            .poll(
                () =>
                    page.evaluate(
                        () => performance.now() - (window as unknown as { moves: { last: number } }).moves.last,
                    ),
                { timeout: 15_000 },
            )
            .toBeGreaterThan(2000);
        const { first, last } = await page.evaluate(
            () => (window as unknown as { moves: { first: number; last: number } }).moves,
        );
        expect(last - first).toBeGreaterThan(1000);
        expect(last - first).toBeLessThanOrEqual(5000);
        // The clouds stay where they came to, so their animation has ended and is still there.
        const running = () => document.getAnimations().filter((one) => one.playState === 'running').length;
        expect(await page.evaluate(running)).toBe(0);
    });
}

test('a gust takes the fluttering flag away and clearing the storm plants it at the summit again', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/kilder');
    const north = page.locator('.north');
    const flag = page.locator('.summit-flag');
    const cloth = flag.locator('.pennant');
    const left = async () => (await cloth.boundingBox())!.x;
    await expect(page.locator('.replay')).toBeVisible();
    await expect(flag).toHaveCSS('opacity', '1');
    const summit = await left();
    const shape = await cloth.getAttribute('d');
    await expect.poll(() => cloth.getAttribute('d')).not.toBe(shape);
    expect(await left()).toBeCloseTo(summit);

    await north.check();
    await expect.poll(left).toBeGreaterThan(summit + 40);
    await expect(flag).toHaveCSS('opacity', '0');
    await north.uncheck();
    const rising = () => flag.evaluate((element) => Number(getComputedStyle(element).opacity));
    await expect.poll(rising, { intervals: [30] }).toBeGreaterThan(0);
    expect(await rising()).toBeLessThan(1);
    await expect(flag).toHaveCSS('opacity', '1');
    expect(await left()).toBeCloseTo(summit);

    // Replanting mid-flight must cancel the gust, including its final fade.
    await north.check();
    await expect.poll(left, { intervals: [50] }).toBeGreaterThan(summit + 15);
    await north.uncheck();
    await expect(flag).toHaveCSS('opacity', '1');
    expect(await left()).toBeCloseTo(summit);
});

for (const colorScheme of ['light', 'dark'] as const) {
    test(`sources in ${colorScheme} have readable links and a keyboard-accessible search`, async ({ page }) => {
        await page.emulateMedia({ colorScheme });
        await page.goto('/es/kilder');
        await page.getByRole('searchbox').focus();
        await page.keyboard.type('laravel');
        await expect(page.locator('#laravel-rust')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('#yr')).toBeVisible();
        expect(await axeViolations(page)).toEqual([]);
        for (const width of [320, 1440]) {
            await page.setViewportSize({ width, height: 800 });
            expect(await lowContrast(page, 'body')).toEqual([]);
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        }
    });
}

test('the whole glow fits above the mountain on phones and wide screens', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.goto('/kilder');
    for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const sky = (await page.locator('.guide-scene').boundingBox())!;
        const glow = (await page.locator('.night-moon circle').boundingBox())!;
        expect(glow.y).toBeGreaterThan(sky.y);
    }
});

test('the mountain follows the theme and the storm stays on through a language change', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
    await page.goto('/kilder');
    const moon = page.locator('.night-moon');
    const sun = page.locator('.day-sun');
    const north = page.getByRole('checkbox');
    await expect(north).toHaveAccessibleName('Nord-Norge');
    await expect(moon).toHaveCSS('opacity', '1');
    await expect(sun).toHaveCSS('opacity', '0');
    await page.locator('[data-theme-switch]').click();
    await expect(moon).toHaveCSS('opacity', '0');
    await expect(sun).toHaveCSS('opacity', '1');

    await north.check();
    await expect(page.locator('.clear-sky')).toHaveCSS('opacity', '0');
    await expect(page.locator('.snowpack')).toHaveCSS('opacity', '1');
    const river = page.locator('.river');
    const pool = page.locator('.puddle').first();
    await expect(river).toHaveCSS('stroke-width', '9px');
    await expect(pool).toHaveCSS('scale', '1');
    for (const selector of ['.rain', '.snowfall', '.storm-front', '.rapids', '.ripple']) {
        await expect(page.locator(selector).first()).not.toHaveCSS('animation-name', 'none');
    }
    const pines = page.locator('.terrain .pines').first();
    const tilt = () => pines.evaluate((tree) => (tree as SVGUseElement).getScreenCTM()!.c);
    const first = await tilt();
    await expect.poll(tilt).not.toBe(first);
    for (const [code, label] of [
        ['nn', 'Nord-Noreg'],
        ['es', 'Norte de Noruega'],
        ['en', 'Northern Norway'],
    ]) {
        await page.locator('header .lang summary').click();
        await page.locator(`header [hreflang="${code}"]`).click();
        await expect(page).toHaveURL(`/${code}/kilder`);
        await expect(north).toHaveAccessibleName(label);
        await expect(north).toBeChecked();
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.locator('.guide-scene')).toBeVisible();
    await expect(page.locator('.rain')).toHaveCSS('animation-name', 'none');
    await expect(page.locator('.snowpack')).toHaveCSS('opacity', '1');
    await expect(page.locator('.summit-flag')).toHaveCSS('opacity', '0');
    await north.uncheck();
    await expect(page.locator('.summit-flag')).toHaveCSS('opacity', '1');
    await expect(river).toHaveCSS('stroke-width', '0px');
    await expect(pool).toHaveCSS('scale', '0');
    await expect(page.locator('.clear-sky')).toHaveCSS('opacity', '1');
    await expect(page.locator('.snowpack')).toHaveCSS('opacity', '0');
    await page.locator('[data-theme-switch]').click();
    await expect(moon).toHaveCSS('opacity', '1');
    await expect(sun).toHaveCSS('opacity', '0');
});

test('rain keeps falling as it clears, and no movement runs out of sight or against the preference', async ({
    page,
}) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
    await page.goto('/kilder');
    const north = page.getByRole('checkbox');
    const rain = page.locator('.rain');
    const clouds = page.locator('.clouds path').first();
    const water = page.locator('.reflection');
    const stars = page.locator('.stars use').first();
    await expect(page.locator('.replay')).toBeVisible();
    for (const element of [clouds, water, stars]) {
        await expect(element).not.toHaveCSS('animation-name', 'none');
    }

    await north.check();
    await expect(page.locator('.puddle').first()).toHaveCSS('scale', '1');
    await north.uncheck();
    const falling = await rain.evaluate(async (drops) => {
        const start = getComputedStyle(drops).strokeDashoffset;
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        return getComputedStyle(drops).strokeDashoffset !== start;
    });
    expect(falling).toBe(true);
    await expect(page.locator('.rain').locator('..')).toHaveCSS('opacity', '0');
    await expect(rain).toHaveCSS('animation-name', 'none');
    await expect(page.locator('.river')).toHaveCSS('stroke-width', '0px');
    await expect(page.locator('.puddle').first()).toHaveCSS('scale', '0');

    await page.locator('nav [href="#server"]').click();
    await expect(clouds).toHaveCSS('animation-name', 'none');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('.guide-scene').scrollIntoViewIfNeeded();
    for (const element of [clouds, water, stars]) {
        await expect(element).toHaveCSS('animation-name', 'none');
    }
});
