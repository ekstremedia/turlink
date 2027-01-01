// What goes wrong only on a slow line, without one, on a low or narrow window, or when a press comes twice: the BUILT
// app in a real browser, because the order of a page's loading, what lies over what, and where a second press lands are
// nothing jsdom knows. How things look is `polish.spec.ts`'s, and where the map's controls stand
// `map-layout.spec.ts`'s.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { administrator } from './administrator';
import { databaseMissing, readMarker } from './database';
import { steadyGeolocation } from './geolocation';
import { halfway, release } from './motion-support';
import { withoutForecast } from './outings-support';
import { emptyCatalogue, fixture, liveMapReady, mapReady, sourceData } from './support';
import { START, routeFrom, seedTrip } from './trips-support';

test.setTimeout(120_000);
test.use({
    permissions: ['geolocation'],
    geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
    reducedMotion: 'reduce',
});
test.beforeEach(({ context }) => steadyGeolocation(context));
test.beforeEach(({ context }) => withoutForecast(context));

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string): string => texts[key]!;

const PHONE = { width: 390, height: 844 };

function needDatabase() {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
}

async function openMap(page: Page, path = '/kart') {
    await emptyCatalogue(page);
    await page.goto(path);
    await liveMapReady(page);
}
const dialog = (page: Page) => page.locator('dialog[open]');
/** What has the focus, by its test id, else its tag. */
const focused = (page: Page) =>
    page.evaluate(() => {
        const element = document.activeElement as HTMLElement;
        return element.dataset.testid ?? element.tagName;
    });
const camera = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as any;
        const { zoom, lat, lon } = host[Symbol.for('turlink.live-map')].camera();
        return [zoom, lat, lon].map((one: number) => Math.round(one * 1e5) / 1e5);
    });

/** An account with one made-up trip, and its review on the map. */
async function review(page: Page, prefix = '') {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Prøveturen', routeFrom(START, 30));
    await openMap(page, `${prefix}/kart`);
    await page.getByTestId('map-find').click();
    await page.getByTestId('route-tab-mine').click();
    await page.getByTestId(`map-trip-${uuid}`).click();
    await expect(page.getByTestId('map-review-distance')).toBeVisible();
    return uuid;
}

test('My tracks are on the map also when it starts after the trips have been read (L1)', async ({ page, context }) => {
    await openMap(page);
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    let step = 0;
    await expect(async () => {
        await context.setGeolocation({ latitude: START.lat + 0.0004 * ++step, longitude: START.lon, accuracy: 6 });
        await expect(page.getByTestId('map-time')).toBeVisible({ timeout: 500 });
        expect(step).toBeGreaterThan(10);
    }).toPass({ timeout: 30_000 });
    await page.getByTestId('map-finish').click();
    await page.getByTestId('map-finish-save').click();
    await expect.poll(async () => (await sourceData(page, 'my-tracks'))?.geometry?.coordinates?.length).toBe(1);
    await expect(page.locator('.map-marker')).toHaveCount(0);

    await page.route('**/map/outdoor.json', async (route) => {
        await new Promise((done) => setTimeout(done, 2_000));
        await route.continue();
    });
    await page.reload();
    await liveMapReady(page);
    await expect.poll(async () => (await sourceData(page, 'my-tracks'))?.geometry?.coordinates?.length).toBe(1);
    await expect(page.locator('.map-marker')).toHaveCount(0);
});

for (const prefix of ['', '/es'])
    test(`every row of the review’s menu can be reached on every window (${prefix || 'nb'}, L2)`, async ({ page }) => {
        const uuid = await review(page, prefix);
        for (const [width, height] of [
            // 1280 px at 400 % zoom (WCAG 1.4.10): there the menu scrolls.
            [320, 256],
            [320, 568],
            [390, 844],
            [768, 1024],
            [844, 390],
            [1440, 900],
        ] as const) {
            await page.setViewportSize({ width, height });
            await page.getByTestId(`map-trip-menu-${uuid}`).click();
            const rows = page.locator('.map-review-menu-list :is(a, button)');
            await expect(rows).toHaveCount(6);
            const missed = await rows.evaluateAll((all) =>
                all.flatMap((row) => {
                    row.scrollIntoView({ block: 'nearest' });
                    const box = row.getBoundingClientRect();
                    const at = [0.1, 0.5, 0.9].map((share) =>
                        document.elementFromPoint(box.left + share * box.width, box.top + box.height / 2),
                    );
                    const whole = box.left >= 0 && box.right <= innerWidth && row.scrollWidth <= row.clientWidth;
                    return whole && at.every((one) => one && row.contains(one)) ? [] : [row.textContent!.trim()];
                }),
            );
            expect(missed, `${width}x${height}`).toEqual([]);
            // Whole, and nothing of what it lies over shows through it.
            const menu = page.locator('.map-review-menu-list');
            const hidden = await menu.evaluate((list) => list.scrollHeight - list.clientHeight);
            if (!prefix && height > 256) expect(hidden, `${width}x${height}`).toBe(0);
            expect(await menu.evaluate((list) => getComputedStyle(list).backgroundColor)).toMatch(/^rgb\(/);
            await page.keyboard.press('Escape');
            await expect(rows).toHaveCount(0);
        }
    });

test.describe('with motion', () => {
    test.use({ reducedMotion: 'no-preference' });

    for (const viewport of [PHONE, { width: 320, height: 568 }])
        test(`a trip opened from the finder leaves the screen where it was, ${viewport.width} wide`, async ({
            page,
        }) => {
            await page.setViewportSize(viewport);
            await review(page);
            await page.waitForTimeout(600);
            const at = await page
                .locator('.map-screen')
                .evaluate((screen) => [
                    screen.scrollTop,
                    screen.querySelector('.map-canvas')!.getBoundingClientRect().bottom - innerHeight,
                ]);
            expect(at).toEqual([0, 0]);
        });
});

test('a double press on the finder’s ✕ closes it and leaves the map where it was (L3)', async ({ page }) => {
    await openMap(page);
    for (const size of [PHONE, { width: 1440, height: 900 }]) {
        await page.setViewportSize(size);
        const open = async () => {
            await page.getByTestId('map-find').click();
            await expect(page.getByTestId('map-finder-close')).toBeVisible();
            await page.waitForTimeout(500);
        };
        // What one press comes to: the map has all of its room again.
        await open();
        await page.getByTestId('map-finder-close').click();
        await page.waitForTimeout(500);
        const before = await camera(page);
        await open();
        const cross = (await page.getByTestId('map-finder-close').boundingBox())!;
        await page.mouse.dblclick(cross.x + 22, cross.y + 22);
        await expect(page.getByTestId('map-finder')).toHaveCount(0);
        await page.waitForTimeout(800);
        expect(await camera(page), `${size.width}`).toEqual(before);
    }
    // The map itself still zooms by a double press.
    const before = await camera(page);
    await page.mouse.dblclick(700, 500);
    await expect.poll(async () => (await camera(page))[0]).toBeGreaterThan(before[0]!);
});

test('the place a zone is put on is in sight, and the bar holds its buttons (L4)', async ({ page }) => {
    await openMap(page);
    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-settings').click();
    await page.getByTestId('map-zone-add').click();
    await expect(page.getByTestId('map-zone-placing')).toBeVisible();
    // The map is as light in the dark theme, and the crosshair as dark.
    const drawn = (theme: string) =>
        page.locator('.map-crosshair').evaluate((cross, theme) => {
            document.documentElement.dataset.theme = theme;
            return getComputedStyle(cross).backgroundImage;
        }, theme);
    expect(await drawn('dark')).toBe(await drawn('light'));
    // The browser's own text size, as a person sets it.
    const browser = await page.context().newCDPSession(page);
    for (const [width, height, letters = 16] of [
        // 1280 px at 400 % zoom (WCAG 1.4.10).
        [320, 256],
        [320, 568],
        [320, 640],
        [390, 844],
        [667, 375],
        [844, 390],
        [1440, 900],
        // And the browser's letters at 200 %: what the bar has no room for scrolls.
        [320, 256, 32],
        [740, 360, 32],
        [844, 390, 32],
    ] as [number, number, number?][]) {
        await browser.send('Page.setFontSizes', { fontSizes: { standard: letters } });
        await page.setViewportSize({ width, height });
        // The crosshair follows a bar that grows over the middle of the map at the next frame.
        await expect(async () => {
            const at = await page.getByTestId('map-zone-placing').evaluate((placing) => {
                const box = (part: string) => placing.querySelector(part)!.getBoundingClientRect();
                const bar = box('.map-placing-bar');
                placing.querySelector('.map-placing-bar')!.scrollTop = 9999;
                const cancel = box('[data-testid="map-zone-cancel"]');
                return {
                    // The header stands over the map.
                    seen:
                        box('.map-crosshair').top -
                        document.querySelector('.map-header')!.getBoundingClientRect().bottom,
                    clear: bar.top - box('.map-crosshair').bottom,
                    inside: bar.right - cancel.right,
                    under: bar.bottom - cancel.bottom,
                    slider: box('input[type="range"]').width,
                };
            });
            expect(at.seen, `${width}x${height}`).toBeGreaterThanOrEqual(8);
            expect(at.clear, `${width}x${height}`).toBeGreaterThanOrEqual(12);
            expect(at.inside, `${width}x${height}`).toBeGreaterThanOrEqual(8);
            expect(at.under, `${width}x${height}`).toBeGreaterThanOrEqual(8);
            expect(at.slider, `${width}x${height}`).toBeGreaterThanOrEqual(80);
        }).toPass({ timeout: 5000 });
    }
});

test.describe('with motion', () => {
    test.use({ reducedMotion: 'no-preference' });

    /** The heights the open dialog and what is in it have, together, from the press that closes it until it is gone. */
    async function closing(page: Page) {
        await page.waitForTimeout(500);
        const box = dialog(page);
        await box.evaluate((element) => {
            const heights: string[] = ((window as any).heights = []);
            const look = () => {
                const [box, held] = [element, element.lastElementChild!].map((one) =>
                    Math.round((one as HTMLElement).offsetHeight),
                );
                if (box) heights.push(`${box}/${held}`);
                requestAnimationFrame(look);
            };
            requestAnimationFrame(look);
        });
        // Held on its way out for a few frames, so that a slow machine has drawn some of it too.
        await halfway(page, () => box.locator('> .modal-head button').click());
        const drawn = () => page.evaluate(() => (window as any).heights.length as number);
        const held = await drawn();
        await expect.poll(drawn).toBeGreaterThan(held + 2);
        await release(page);
        await expect(box).toBeHidden();
        const heights = await page.evaluate(() => (window as any).heights as string[]);
        return [...new Set(heights)];
    }

    test('the share sheet and the friends panel keep their size until they have gone (L5)', async ({ page }) => {
        needDatabase();
        await register(page, t);
        const uuid = randomUUID();
        await seedTrip(page, uuid, 'Prøveturen', routeFrom(START, 30));
        for (const width of [390, 1440]) {
            await page.setViewportSize({ width, height: 844 });
            await page.goto(`/turer/${uuid}`);
            await page.getByTestId('trip-share').click();
            await expect(page.getByTestId('share-friends')).toBeVisible();
            expect(await closing(page), `share ${width}`).toHaveLength(1);
            // The next opening starts anew.
            await page.getByTestId('trip-share').click();
            await expect(page.getByTestId('share-friends')).toBeVisible();

            await openMap(page);
            await page.getByTestId('map-friends').click();
            await expect(page.getByTestId('friend-add-toggle')).toBeVisible();
            await expect(page.getByTestId('friends-notice')).toHaveText('');
            expect(await closing(page), `friends ${width}`).toHaveLength(1);
        }
    });

    test('the heatmap’s sign-in prompt eases in, leaves the switch, and is gone at the next opening (L14)', async ({
        page,
    }) => {
        await page.setViewportSize(PHONE);
        await openMap(page);
        await page.getByTestId('map-layers').click();
        await page.waitForTimeout(400);
        const heat = page.getByTestId('map-layer-heatmap');
        const before = (await heat.boundingBox())!.y;
        await page.evaluate(() => {
            const seen: number[] = ((window as any).seen = []);
            const look = () => {
                // Its box stays in the page for the screen reader. What is seen is in it, the sentence and the link.
                const prompt = document.querySelector('[data-testid="map-heat-signin"] a');
                if (prompt) seen.push(Number(getComputedStyle(prompt).opacity));
                requestAnimationFrame(look);
            };
            look();
        });
        await heat.click();
        await expect(page.getByTestId('map-heat-signin')).toBeVisible();
        await page.waitForTimeout(400);
        const seen = await page.evaluate(() => (window as any).seen as number[]);
        expect(seen.some((one) => one > 0 && one < 1)).toBe(true);
        expect(Math.abs((await heat.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-layers-menu')).toHaveCount(0);
        await page.getByTestId('map-layers').click();
        await expect(heat).toBeVisible();
        await expect(page.getByTestId('map-heat-signin')).toHaveCount(0);
    });

    test('the menu of the last row in the users table ends inside the window (L15)', async ({ page }) => {
        needDatabase();
        test.skip(readMarker() === null, 'no throwaway database of the suite to grant an administrator in');
        await administrator(page);
        for (const size of [PHONE, { width: 1440, height: 900 }]) {
            await page.setViewportSize(size);
            await page.goto('/admin/brukere');
            const cog = page.locator('.admin-menu > button').last();
            await cog.click();
            await page.waitForTimeout(500);
            const list = (await page.locator('.admin-menu ul').boundingBox())!;
            expect(list.y + list.height, `${size.width}`).toBeLessThanOrEqual(size.height);
        }
    });
});

test('the administrators’ pages fit a small phone: the table, and both buttons of a dialog (L6, L16)', async ({
    page,
    browser,
    baseURL,
}) => {
    needDatabase();
    test.skip(readMarker() === null, 'no throwaway database of the suite to grant an administrator in');
    // A late profile response can set the session cookie again after clearCookies. Keep the two accounts apart.
    const walker = await browser.newPage({ baseURL });
    const username = `w${Date.now().toString(36)}`.padEnd(24, 'w');
    try {
        await register(walker, t, { username });
    } finally {
        await walker.close();
    }
    await administrator(page);
    for (const prefix of ['', '/nn', '/en', '/es'])
        for (const width of [320, 390]) {
            await page.setViewportSize({ width, height: 700 });
            // Exercise the longest username even when another test has just added a newer account.
            await page.goto(`${prefix}/admin/brukere?q=${username}`);
            const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
            expect(wide, `the table, ${prefix} ${width}`).toBeLessThanOrEqual(0);
            await page.getByRole('checkbox', { name: username }).check();
            await page.locator('.admin-selection .danger, .admin-selection [data-action="delete"]').first().click();
            const out = await dialog(page).evaluate((box) => {
                const outer = box.getBoundingClientRect();
                return [...box.querySelectorAll('.confirm > *')].filter((one) => {
                    const inner = one.getBoundingClientRect();
                    return inner.left < outer.left + 8 || inner.right > outer.right - 8;
                }).length;
            });
            expect(out, `the dialog, ${prefix} ${width}`).toBe(0);
            await page.keyboard.press('Escape');
            // A wider fallback font can also push this label out before the web font arrives.
            const selectAll = await page.locator('thead [data-select]').evaluate((cell) => {
                document.documentElement.style.fontSize = '200%';
                const box = cell.querySelector('input')!.getBoundingClientRect();
                return { fits: cell.scrollWidth <= cell.clientWidth, square: box.width === box.height };
            });
            expect(selectAll, `select all, ${prefix} ${width}`).toEqual({ fits: true, square: true });
        }
});

test('the GPX tool’s bar: the brand and controls stay clear on a phone and a laptop with large text (L7)', async ({
    page,
}) => {
    await page.addInitScript(() => localStorage.setItem('turlink-account', '1'));
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto('/rediger-kart');
    await page.setInputFiles('#gpx-file', fixture('spikes-timed'));
    await mapReady(page);
    for (const [width, size] of [
        [320, '100%'],
        [390, '100%'],
        [390, '200%'],
        [540, '130%'],
        [920, '100%'],
        [1024, '200%'],
    ] as const) {
        await page.setViewportSize({ width, height: 700 });
        await page.evaluate((size) => (document.documentElement.style.fontSize = size), size);
        const at = await page.locator('.toolbar').evaluate((bar) => {
            const parts = [...bar.querySelectorAll('.brand, .file-menu, .mode, .bar-end > *')]
                .filter((one) => one.checkVisibility())
                .map((one) => one.getBoundingClientRect())
                .filter((box) => box.width > 0);
            return {
                over: parts.filter((box, i) =>
                    parts
                        .slice(i + 1)
                        .some(
                            (other) =>
                                box.left < other.right - 0.5 &&
                                other.left < box.right - 0.5 &&
                                box.top < other.bottom - 0.5 &&
                                other.top < box.bottom - 0.5,
                        ),
                ).length,
                wide: document.documentElement.scrollWidth - innerWidth,
                clipped: bar.querySelector('.brand')!.scrollWidth > parts[0]!.width + 1,
            };
        });
        expect(at, `${width} ${size}`).toEqual({ over: 0, wide: 0, clipped: false });
    }
});

test('playing a trip moves the dot and leaves the line on the map alone (L8)', async ({ page }) => {
    await review(page);
    await page.evaluate(() => {
        const { map } = (document.querySelector('[data-map="host"]') as any)[Symbol.for('turlink.live-map')];
        const source = map.getSource('review-line');
        const sent = source.setData;
        (window as any).sent = 0;
        source.setData = function (data: unknown) {
            (window as any).sent++;
            return sent.call(this, data);
        };
    });
    const dot = () => page.locator('.review-dot').boundingBox();
    const before = await dot();
    await page.getByTestId('map-review-play').click();
    await expect.poll(async () => JSON.stringify(await dot())).not.toBe(JSON.stringify(before));
    await page.waitForTimeout(1_000);
    expect(await page.evaluate(() => (window as any).sent)).toBe(0);
});

test('the focus goes into the finder on a phone, and back to the button that opened it (L10)', async ({ page }) => {
    for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        await openMap(page);
        await page.getByTestId('map-find').press('Enter');
        await expect(page.getByTestId('map-finder')).toBeVisible();
        await expect
            .poll(
                () => page.evaluate(() => !!document.activeElement?.closest('.map-finder, [data-testid="map-find"]')),
                `${width}`,
            )
            .toBe(true);
        const heading = await page.evaluate(() => document.activeElement!.tagName);
        if (width < 744) expect(heading).toBe('H2');
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-finder')).toHaveCount(0);
        await expect.poll(() => focused(page), `${width}`).toBe('map-find');
    }
});

test('a double press on Export leaves its dialog open (L17)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/rediger-kart');
    await page.setInputFiles('#gpx-file', fixture('spikes-timed'));
    await mapReady(page);
    await page.locator('.bar-end .export').dblclick();
    await page.waitForTimeout(500);
    await expect(dialog(page)).toHaveCount(1);
});

test('without a connection, logging in and out say so, and nothing unasked for is said (L12)', async ({
    page,
    context,
}) => {
    needDatabase();
    const uncaught: string[] = [];
    page.on('pageerror', (error) => uncaught.push(error.message));
    await page.route('**/login/passkey/options', (route) => route.abort());
    await page.goto('/logg-inn');
    await page.waitForTimeout(500);
    await expect(page.locator('.field-error')).toHaveCount(0);
    await page.getByLabel(t('account.field.email'), { exact: true }).fill('ingen@example.com');
    await page.getByLabel(t('account.field.password'), { exact: true }).fill('feil passord');
    await context.setOffline(true);
    await page.getByRole('button', { name: t('account.login.submit'), exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText(t('error.generic'));
    await context.setOffline(false);

    await register(page, t);
    await context.setOffline(true);
    await page.getByRole('button', { name: t('account.profile.logout') }).click();
    await expect(page.getByRole('alert').filter({ hasText: t('error.generic') })).toBeVisible();
    await context.setOffline(false);
    expect(uncaught).toEqual([]);
});
