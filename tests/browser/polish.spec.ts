// What is only seen on a screen: that a close button stands as far from the top as from the side, that no
// focus ring is cut off, that nothing breaks over two lines, overlaps, is squeezed or changes shape on its way out. The rules
// are CSS, so only a browser that draws the BUILT app can tell. That things ease at all is `motion.spec.ts`'s; where the map's
// controls stand is `map-layout.spec.ts`'s.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { administrator } from './administrator';
import { databaseMissing, readMarker } from './database';
import { steadyGeolocation } from './geolocation';
import { halfway, release } from './motion-support';
import { withoutForecast } from './outings-support';
import { emptyCatalogue, fixture, liveMapReady, mapReady } from './support';
import { START, routeFrom, seedTrip } from './trips-support';
import { weather } from './weather-support';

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

const SIZES = [
    [320, 568],
    [390, 844],
    [844, 390],
    [1440, 900],
] as const;

function needDatabase() {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
}

/** How far `button` stands from the top and the right edge of what it closes. */
const corner = (box: Locator, button = '.modal-head button') =>
    box.evaluate((element, button) => {
        const [outer, inner] = [element, element.querySelector(button)!].map((one) => one.getBoundingClientRect());
        return { top: Math.round(inner!.top - outer!.top), right: Math.round(outer!.right - inner!.right) };
    }, button);

/** Goes through `scope` with Tab and says which focus rings are cut off by a box that scrolls or clips, and by how much. */
async function cutRings(page: Page, scope: string, most = 60) {
    const cut: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < most; i++) {
        await page.keyboard.press('Tab');
        const stop = await page.evaluate((scope) => {
            const element = document.activeElement as HTMLElement | null;
            if (!element?.closest(scope)) return null;
            const style = getComputedStyle(element);
            const name = element.dataset.testid ?? (element.getAttribute('aria-label') || element.textContent!.trim());
            const box = element.getBoundingClientRect();
            const reach =
                style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
            let most = 0;
            for (let around = element.parentElement; around; around = around.parentElement) {
                const { overflowX, overflowY } = getComputedStyle(around);
                if (overflowX === 'visible' && overflowY === 'visible') continue;
                const outer = around.getBoundingClientRect();
                const [left, top] = [outer.left + around.clientLeft, outer.top + around.clientTop];
                most = Math.max(
                    most,
                    left - box.left + reach,
                    top - box.top + reach,
                    box.right + reach - left - around.clientWidth,
                    box.bottom + reach - top - around.clientHeight,
                );
            }
            return { name: `${name} ${Math.round(box.top)}`, most: Math.round(most * 10) / 10 };
        }, scope);
        if (!stop) continue;
        if (seen.has(stop.name)) break;
        seen.add(stop.name);
        if (stop.most > 0.6) cut.push(`${stop.name}: ${stop.most}`);
    }
    expect(seen.size, 'Tab never reached the part').toBeGreaterThan(0);
    return cut;
}

async function openMap(page: Page, path = '/kart') {
    await emptyCatalogue(page);
    await page.goto(path);
    await liveMapReady(page);
}
async function openSettings(page: Page) {
    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-settings').click();
    await expect(page.getByTestId('map-settings')).toBeVisible();
}
const dialog = (page: Page) => page.locator('dialog[open]');

/** An account with one made-up trip, and its review on the map. */
async function review(page: Page) {
    needDatabase();
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Prøveturen', routeFrom(START, 30));
    const open = async () => {
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        await page.getByTestId(`map-trip-${uuid}`).click();
        await expect(page.getByTestId('map-review-distance')).toBeVisible();
    };
    await openMap(page);
    await open();
    return { uuid, open };
}

test('the finder’s ✕ has the same room above, under and beside it, and its whole ring', async ({ page }) => {
    await openMap(page);
    await page.getByTestId('map-find').click();
    for (const [width, height] of [...SIZES, [1024, 768], [1920, 1080]] as const) {
        await page.setViewportSize({ width, height });
        const room = await page.locator('.map-finder-title').evaluate((head) => {
            const [bar, cross] = [head, head.querySelector('.square')!].map((one) => one.getBoundingClientRect());
            const panel = head.closest('.map-finder')!;
            const right = panel.getBoundingClientRect().left + panel.clientLeft + panel.clientWidth;
            // The line under the head is its border.
            return [cross!.top - bar!.top, bar!.bottom - 1 - cross!.bottom, right - cross!.right].map(Math.round);
        });
        expect(room, `${width}`).toEqual([4, 4, 4]);
    }
    expect(await cutRings(page, '.map-finder-title')).toEqual([]);
});

test('a dialog’s ✕ stands in its corner, stays there when the title wraps and the content scrolls, and no ring is cut', async ({
    page,
}) => {
    await openMap(page);
    await openSettings(page);
    for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height });
        const size = `${width}x${height}`;
        await dialog(page).evaluate((element) => (element.scrollTop = 0));
        const at = await corner(dialog(page));
        expect(at.top, size).toBe(at.right);
        await dialog(page).evaluate((element) => (element.scrollTop = element.scrollHeight));
        expect(await corner(dialog(page)), `${size}, scrolled to the end`).toEqual(at);
        await dialog(page).evaluate((element) => (element.scrollTop = 0));
        expect(await cutRings(page, 'dialog[open]'), size).toEqual([]);
        const title = dialog(page).locator('h2');
        const was = await title.textContent();
        await title.evaluate(
            (element) => (element.textContent = 'En tittel som er så lang at den går over flere linjer her'),
        );
        expect(await corner(dialog(page)), `${size}, a long title`).toEqual(at);
        await title.evaluate((element, was) => (element.textContent = was), was);
    }
});

test('signed-in map settings fit a laptop and stack on a phone without clipping the controls', async ({ page }) => {
    needDatabase();
    await register(page, t);
    await openMap(page);
    await openSettings(page);
    const upload = page.getByTestId('map-setting-upload');
    const interval = page.getByTestId('map-setting-interval');
    const settings = page.getByTestId('map-settings');
    await expect(upload).toBeVisible();
    for (const language of ['nb', 'es']) {
        if (language === 'es') await settings.locator('a[hreflang="es"]').click();
        await expect(page.locator('html')).toHaveAttribute('lang', language);
        await page.evaluate(() => document.fonts.ready);
        for (const [width, height, scale] of [
            [1728, 882, 1],
            [1280, 800, 1],
            [320, 568, 1],
            [390, 844, 2],
        ] as const) {
            await page.setViewportSize({ width, height });
            await page.evaluate((value) => (document.documentElement.style.fontSize = value + '%'), scale * 100);
            const size = `${language} ${width} × ${height}`;
            const [box, left, right] = await Promise.all(
                [settings, upload, interval].map((part) => part.boundingBox()),
            );
            const room = await dialog(page).evaluate((el) => ({
                x: el.scrollWidth - el.clientWidth,
                y: el.scrollHeight - el.clientHeight,
            }));
            expect(room.x, size).toBe(0);
            // A single-line native select can lose a word without increasing the dialog's scroll width.
            const clipped = await settings.evaluate((panel) => {
                const pen = document.createElement('canvas').getContext('2d')!;
                return [...panel.querySelectorAll('select')].flatMap((field) => {
                    const style = getComputedStyle(field);
                    pen.font = style.font;
                    const width = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
                    return [...field.options]
                        .filter((opt) => pen.measureText(opt.text).width > width)
                        .map((opt) => opt.text);
                });
            });
            expect(clipped, size).toEqual([]);
            expect(left!.x, size).toBeCloseTo(box!.x);
            expect(right!.x + right!.width, size).toBeCloseTo(box!.x + box!.width);
            if (width >= 1280) {
                expect(room.y, size).toBe(0);
                expect(left!.y, size).toBeCloseTo(right!.y);
                expect(right!.x - left!.x - left!.width, size).toBeGreaterThanOrEqual(12);
                await expect(page.getByTestId('map-remove-all')).toBeInViewport({ ratio: 1 });
            } else {
                expect(left!.x, size).toBeCloseTo(right!.x);
                expect(left!.y + left!.height, size).toBeLessThan(right!.y);
            }
        }
    }
});

test('the settings’ controls are the site’s: whole boxes in the accent colour, and languages that line up', async ({
    page,
}) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await openMap(page);
    await openSettings(page);
    const check = page.getByTestId('map-setting-screen');
    expect(await check.evaluate((box: HTMLElement) => [box.offsetWidth, box.offsetHeight])).toEqual([22, 22]);
    expect(await check.evaluate((box) => getComputedStyle(box).accentColor)).not.toBe('auto');
    const edges = await page
        .locator('.map-languages a')
        .evaluateAll((links) => links.map((link) => getComputedStyle(link).borderTopColor));
    expect(edges).toHaveLength(4);
    expect(edges).not.toContain('rgba(0, 0, 0, 0)');
});

for (const [path, language] of [
    ['/kart', 'nb'],
    ['/es/kart', 'es'],
] as const)
    test(`the forecast panel (${language}): ✕ in its corner, nothing past its sides, and whole rings, scrolled too`, async ({
        page,
        baseURL,
    }) => {
        await weather(page, baseURL!, { full: true });
        await openMap(page, path);
        await page.getByTestId('map-weather').click();
        await expect(page.getByTestId('map-weather-box')).toBeVisible();
        // The part of the panel that scrolls, inside its hairline.
        const panel = page.locator('.wx-room');
        for (const [width, height] of [...SIZES, [740, 360], [744, 900], [1024, 768]] as const) {
            await page.setViewportSize({ width, height });
            await panel.evaluate((box) => box.scrollTo(0, 0));
            const { gaps, past } = await panel.evaluate((box) => {
                const [outer, cross] = [box, box.querySelector('.wx-close')!].map((one) => one.getBoundingClientRect());
                // On a low window the ✕ is in the corner of the left column.
                const day = box.querySelector('.wx-chosen')!.getBoundingClientRect();
                const inner = outer!.left + box.clientLeft + box.clientWidth;
                const right = day.left > cross!.right ? day.left : inner;
                return {
                    gaps: [cross!.top - outer!.top - box.clientTop, right - cross!.right].map(Math.round),
                    past: [...box.querySelectorAll('*:not(.sr-only)')]
                        .map((part) => [part.className, part.getBoundingClientRect()] as const)
                        .filter(([, at]) => at.width > 0 && (at.left < outer!.left || at.right > inner + 0.5))
                        .map(([name]) => String(name)),
                };
            });
            expect(gaps, `${width}`).toEqual([5, 5]);
            expect(past, `${width}`).toEqual([]);
            // From the top, and from the foot of a panel that scrolls.
            for (const from of [0, 9999]) {
                await panel.evaluate((box, from) => {
                    box.scrollTo(0, from);
                    (document.activeElement as HTMLElement).blur();
                }, from);
                expect(await cutRings(page, '.wx-panel'), `${width} from ${from}`).toEqual([]);
                // The drawing's ring is a part of its own round it (`::after`), 4 px over it and 1 under.
                await page.getByTestId('map-weather-hours').focus();
                const [over, below] = await panel.evaluate((box) => {
                    const plot = document.activeElement!.getBoundingClientRect();
                    const top = box.getBoundingClientRect().top + box.clientTop;
                    return [plot.top - 4 - top, top + box.clientHeight - plot.bottom - 1];
                });
                expect(over, `${width} the drawing, above`).toBeGreaterThanOrEqual(0);
                expect(below, `${width} the drawing, below`).toBeGreaterThanOrEqual(0);
                // At its sides it is clear of the outermost words, and inside the panel.
                const [beside, inside] = await panel.evaluate((box) => {
                    const plot = document.activeElement!;
                    const ring = parseFloat(getComputedStyle(plot, '::after').left);
                    const [at, row] = [plot, plot.querySelector('.wx-row')!].map((one) => one.getBoundingClientRect());
                    const edge = Math.max(
                        box.getBoundingClientRect().left + box.clientLeft,
                        box.querySelector('.wx-chosen')!.getBoundingClientRect().left,
                    );
                    return [row!.left - (at!.left + ring + 3), at!.left + ring - edge];
                });
                expect(beside, `${width} the ring, beside the words`).toBeGreaterThanOrEqual(2);
                expect(inside, `${width} the ring, inside the panel`).toBeGreaterThanOrEqual(0);
            }
        }
    });

test('the header’s links stand on one line in every language, or are in the menu', async ({ page }) => {
    for (const prefix of ['', '/nn', '/en', '/es']) {
        await page.goto(`${prefix}/finnes-ikke`);
        for (const width of [960, 1024, 1100, 1179, 1180, 1280, 1440]) {
            await page.setViewportSize({ width, height: 800 });
            const heights = await page.locator('.wide-nav > *, .header-end > .login').evaluateAll((links) =>
                links
                    .filter((link) => link.checkVisibility())
                    .map((link) => {
                        const words = document.createRange();
                        words.selectNodeContents(link);
                        return words.getBoundingClientRect().height;
                    }),
            );
            expect(Math.max(0, ...heights), `${prefix} ${width}`).toBeLessThan(30);
            expect(await page.locator('.burger').isVisible(), `${prefix} ${width}`).toBe(heights.length === 0);
            expect(
                await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
                `${prefix} ${width}`,
            ).toBeLessThanOrEqual(0);
        }
    }
});

test('the map itself shows that it has the focus, and has a name in the page’s language', async ({ page }) => {
    const ring = (page: Page) =>
        page.locator('.maplibregl-canvas').evaluate((canvas) => {
            canvas.focus();
            const style = getComputedStyle(canvas);
            // A second ring in the page's own colour inside it: the map can have the colour of the first.
            const inner = getComputedStyle(canvas.closest('.maplibregl-map')!, '::before').boxShadow;
            return [
                style.outlineStyle,
                parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset),
                inner.endsWith(' 3px inset'),
            ];
        });
    await openMap(page);
    await page.keyboard.press('Tab');
    expect(await ring(page)).toEqual(['solid', 0, true]);
    await expect(page.locator('.maplibregl-canvas')).toHaveAttribute('aria-label', 'Kart');

    await page.goto('/rediger-kart');
    await page.setInputFiles('#gpx-file', fixture('spikes-timed'));
    await mapReady(page);
    await page.keyboard.press('Tab');
    expect(await ring(page)).toEqual(['solid', 0, true]);
    await expect(page.locator('.maplibregl-canvas')).toHaveAttribute('aria-label', 'Kart');
});

test('where the system sets the colours, a switch shows whether it is on and a chosen button that it is', async ({
    page,
}) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await openMap(page);
    await page.getByTestId('map-layers').click();
    const panel = page.getByTestId('map-layers-menu');
    const colours = (checked: boolean) =>
        panel
            .locator(`[role="switch"][aria-checked="${checked}"] > i`)
            .first()
            .evaluate((track) => ({
                track: getComputedStyle(track).backgroundColor,
                knob: getComputedStyle(track, '::after').backgroundColor,
            }));
    const [on, off] = [await colours(true), await colours(false)];
    // The track says which, and the knob is seen on both.
    expect(on.track).not.toBe(off.track);
    expect(on.knob).not.toBe(on.track);
    expect(off.knob).not.toBe(off.track);

    const choice = (pressed: boolean) => panel.locator(`.map-base[aria-pressed="${pressed}"]`).first();
    await expect(choice(true)).toHaveCSS('outline-style', 'solid');
    await expect(choice(false)).toHaveCSS('outline-style', 'none');
});

test('the share sheet and the trimmer cut no ring, and the sheet does not jump when the shares come', async ({
    page,
}) => {
    const { uuid } = await review(page);
    for (const [width, height] of [SIZES[0], SIZES[1], SIZES[2]]) {
        await page.setViewportSize({ width, height });
        await page.getByTestId(`map-trip-menu-${uuid}`).click();
        await page.getByTestId(`map-trip-trim-${uuid}`).click();
        await expect(page.getByTestId('trim-kept-distance')).not.toHaveText('–');
        expect(await cutRings(page, '.map-trim'), `trimmer ${width}`).toEqual([]);
        // On a low window too: both ends' buttons are seen without scrolling.
        await page.getByTestId('trim').evaluate((strip) => (strip.scrollTop = 0));
        const hidden = await page.getByTestId('trim').evaluate((strip) => {
            const foot = strip.getBoundingClientRect().bottom;
            return [...strip.querySelectorAll('button')].filter(
                (one) => one.getBoundingClientRect().bottom > foot + 0.5,
            ).length;
        });
        expect(hidden, `trimmer ${width}x${height}`).toBe(0);
        // Nothing of the two ends lies over the other, and the pane is clear of the card with the trip's name.
        const over = await page.locator('.map-screen').evaluate((screen) => {
            const box = (part: string) => screen.querySelector(part)!.getBoundingClientRect();
            const row = [...screen.querySelectorAll('.trim-steps .square')].map((one) => one.getBoundingClientRect());
            const words = [...screen.querySelectorAll('.trim-name')].map((one) => one.getBoundingClientRect());
            return {
                steps: row.slice(1).filter((one, i) => one.left < row[i]!.right).length,
                words: words.filter((word) =>
                    row.some(
                        (one) =>
                            one.left < word.right &&
                            word.left < one.right &&
                            one.top < word.bottom &&
                            word.top < one.bottom,
                    ),
                ).length,
                card: Math.max(0, box('.map-review').bottom - box('.map-review-controller').top),
            };
        });
        expect(over, `trimmer ${width}x${height}`).toEqual({ steps: 0, words: 0, card: 0 });
        await page.getByTestId('map-trim-cancel').click();
    }

    await page.setViewportSize({ width: 390, height: 844 });
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/account/trips/*/shares', async (route) => {
        await held;
        await route.continue();
    });
    await page.goto(`/turer/${uuid}`);
    await page.getByTestId('trip-share').click();
    await expect(page.getByTestId('share-loading')).toBeVisible();
    const before = (await dialog(page).boundingBox())!.height;
    answer();
    await expect(page.getByTestId('share-friends')).toBeVisible();
    const after = (await dialog(page).boundingBox())!.height;
    expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
    expect(await cutRings(page, 'dialog[open]')).toEqual([]);

    // With one sentence to say it is no higher than that.
    await page.unroute('**/account/trips/*/shares');
    await page.route('**/account/trips/*/shares', (route) => route.abort());
    await page.reload();
    await page.getByTestId('trip-share').click();
    await expect(page.getByTestId('share-load-failed')).toBeVisible();
    expect((await dialog(page).boundingBox())!.height).toBeLessThan(after / 2);
});

test('a wide review has one card with the profile and all actions, including at double text size', async ({ page }) => {
    await review(page);
    const card = page.getByTestId('map-review');
    const controls = page.getByTestId('map-review-controller');
    for (const [width, height] of [
        [1440, 900],
        [744, 1024],
        [920, 540],
    ] as const) {
        await page.setViewportSize({ width, height });
        await expect(card.getByTestId('map-review-controller')).toHaveCount(1);
        await expect(page.locator('.map-foot > .map-review-controller')).toHaveCount(0);
        for (const size of ['100%', '200%']) {
            await page.evaluate((size) => (document.documentElement.style.fontSize = size), size);
            if (process.env.TURLINK_SHOTS) {
                await page.screenshot({ path: `${process.env.TURLINK_SHOTS}/review-${width}-${size}.png` });
            }
            const box = (await card.boundingBox())!;
            expect(box.x + box.width).toBeLessThan(width * 0.6);
            expect(box.y + box.height).toBeLessThan(height - 44);
            expect(await card.evaluate((part) => part.scrollWidth - part.clientWidth)).toBeLessThanOrEqual(1);
            for (const name of ['profile', 'play', 'follow', 'edit', 'record', 'publish']) {
                const part = card.getByTestId('map-review-' + name);
                await part.scrollIntoViewIfNeeded();
                await expect(part).toBeInViewport({ ratio: 0.99 });
            }
        }
    }
    await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));
    for (const [width, height] of [
        [390, 844],
        [844, 390],
    ] as const) {
        await page.setViewportSize({ width, height });
        await expect(page.locator('.map-foot > .map-review-controller')).toBeVisible();
        await expect(controls).toHaveCount(1);
        await expect(card.getByTestId('map-review-controller')).toHaveCount(0);
    }
});

test('a review that closes keeps its shape on the way out', async ({ page }) => {
    const { open } = await review(page);
    // `inert` is what a pane is while it leaves (R43), and the screen has let go of its place by then.
    const width = () =>
        page.getByTestId('map-review-controller').evaluate((pane) => pane.getBoundingClientRect().width);
    for (const [w, h] of SIZES) {
        await page.setViewportSize({ width: w, height: h });
        // Layout changes can move the controls between the card and the foot on the next media-query event.
        const parent = w >= 744 && h > 510 ? '.map-review' : '.map-foot';
        await expect(page.locator(parent + ' > .map-review-controller')).toBeVisible();
        // While they move they have no width, so both widths are read in one step after that.
        await expect.poll(width).toBeGreaterThan(0);
        const [stood, left] = await page.locator('.map-screen').evaluate((screen) => {
            const width = () => screen.querySelector('.map-review-controller')!.getBoundingClientRect().width;
            const stood = width();
            screen.classList.remove('has-pane');
            const left = width();
            screen.classList.add('has-pane');
            return [stood, left];
        });
        expect(left, `${w}x${h}`).toBe(stood);
    }
    await page.keyboard.press('Escape');
    await open();
});

test('the rename field is as wide as its form', async ({ page }) => {
    const { uuid } = await review(page);
    await page.locator('.map-review-menu > button').click();
    await page.getByTestId(`map-trip-rename-${uuid}`).click();
    const field = page.getByTestId('map-trip-rename-field');
    await expect(field).toBeVisible();
    const [width, room] = await field.evaluate((input) => [
        input.getBoundingClientRect().width,
        input.closest('form')!.getBoundingClientRect().width,
    ]);
    expect(width).toBe(room);
});

test('the friends’ panel: all of a phone’s width, no higher than what it says, no jump, and the map in view beside it', async ({
    page,
}) => {
    needDatabase();
    await register(page, t);
    await openMap(page);
    let answer!: () => void;
    const held = new Promise<void>((done) => (answer = done));
    await page.route('**/account/friends', async (route) => {
        await held;
        await route.continue();
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('map-friends').click();
    const panel = dialog(page);
    await expect(panel).toBeVisible();
    const waiting = (await panel.boundingBox())!;
    expect([waiting.x, waiting.width]).toEqual([0, 390]);
    answer();
    const toggle = page.getByTestId('friend-add-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('friends-add-field')).toBeHidden();
    await expect(page.locator('#friends-list-title')).toBeVisible();
    const empty = () =>
        panel.evaluate((dialog) => {
            const last = dialog.querySelector('.account-links')!.getBoundingClientRect().bottom;
            return dialog.getBoundingClientRect().bottom - last;
        });
    expect(Math.abs((await panel.boundingBox())!.height - waiting.height)).toBeLessThanOrEqual(2);
    expect(await empty()).toBeLessThan(40);

    for (const width of [790, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const header = (await page.getByTestId('map-header').boundingBox())!;
        expect((await panel.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height);
        expect(await empty()).toBeLessThan(40);
    }
    await toggle.click();
    await expect(page.getByTestId('friends-add-field')).toBeFocused();
    await toggle.click();
    await expect(page.getByTestId('friends-add-field')).toBeHidden();
    expect(await panel.evaluate((element) => getComputedStyle(element, '::backdrop').backdropFilter)).toBe('none');
});

test('the arrow of a select stands inside its edge, as the text does', async ({ page }) => {
    await openMap(page);
    await openSettings(page);
    const looks = await page.locator('.map-field select').evaluateAll((all) =>
        all.map((one) => {
            const style = getComputedStyle(one);
            const right = style.backgroundPositionX.split(', ')[1];
            return [style.appearance, right, style.backgroundImage.startsWith('linear-gradient')];
        }),
    );
    expect(looks.length).toBeGreaterThan(0);
    for (const look of looks) expect(look).toEqual(['none', 'calc(100% - 12px)', true]);
});

test('the finish dialog has Save in sight on a low window', async ({ page }) => {
    await openMap(page);
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    let step = 0;
    await expect(async () => {
        await page
            .context()
            .setGeolocation({ latitude: START.lat + 0.0003 * ++step, longitude: START.lon, accuracy: 6 });
        await expect(page.getByTestId('map-time')).toBeVisible({ timeout: 500 });
        expect(step).toBeGreaterThan(8);
    }).toPass({ timeout: 30_000 });
    await page.getByTestId('map-finish').click();
    await expect(page.getByTestId('map-finish-save')).toBeVisible();
    for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height });
        await dialog(page).evaluate((element) => (element.scrollTop = 0));
        const under = await dialog(page).evaluate(
            (element) =>
                element.querySelector('[data-testid="map-finish-save"]')!.getBoundingClientRect().bottom -
                element.getBoundingClientRect().bottom,
        );
        expect(under, `${width}x${height}`).toBeLessThan(0);
    }
});

test('the administrators’ table keeps its words whole', async ({ page }) => {
    needDatabase();
    test.skip(readMarker() === null, 'no throwaway database of the suite to grant an administrator in');
    await administrator(page);
    for (const width of [820, 1024, 1100, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto('/admin/brukere');
        // An ordinary name: a word of it stands on one line.
        const name = page.locator('tbody .admin-link').first();
        await name.evaluate((link) => (link.textContent = 'Kari Kartleser'));
        const lines = await name.evaluate((link) => {
            const words = document.createRange();
            words.setStart(link.firstChild!, 5);
            words.setEnd(link.firstChild!, 14);
            return words.getClientRects().length;
        });
        expect(lines, `${width}`).toBe(1);
        const heads = await page.locator('[role="columnheader"]:not([data-select])').evaluateAll((cells) =>
            cells.map((cell) => {
                const words = document.createRange();
                words.selectNodeContents(cell);
                return words.getBoundingClientRect().height;
            }),
        );
        expect(Math.max(...heads), `${width}`).toBeLessThan(48);
        expect((await page.locator('.admin-new').boundingBox())!.width, `${width}`).toBeLessThan(300);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    }
});

test('a device’s row has air above and under its words, with large text too', async ({ page }) => {
    needDatabase();
    await page.setViewportSize({ width: 320, height: 700 });
    await register(page, t);
    await page.locator('.me-devices .me-fold').click();
    const row = page.locator('.me-devices .me-key').first();
    const air = () =>
        row.evaluate((one) => {
            const [outer, inner] = [one, one.firstElementChild!].map((part) => part.getBoundingClientRect());
            return Math.min(inner!.top - outer!.top, outer!.bottom - inner!.bottom);
        });
    expect(await air()).toBeGreaterThanOrEqual(8);
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    const lines = await row.evaluate((one) =>
        [...one.querySelectorAll('.key-name, small')].map(
            (part) => parseFloat(getComputedStyle(part).lineHeight) / parseFloat(getComputedStyle(part).fontSize),
        ),
    );
    expect(Math.min(...lines)).toBeGreaterThan(1.2);
});

test.describe('with motion', () => {
    test.use({ reducedMotion: 'no-preference' });

    /** Where the top of `selector` was in each frame while `press` was done, without the repeats. */
    async function film(page: Page, selector: string, press: () => Promise<unknown>) {
        await page.evaluate((selector) => {
            const frames: number[] = ((window as unknown as { frames: number[] }).frames = []);
            const look = () => {
                frames.push(document.querySelector(selector)?.getBoundingClientRect().top ?? -1);
                requestAnimationFrame(look);
            };
            look();
        }, selector);
        await press();
        await page.waitForTimeout(600);
        const frames = await page.evaluate(() => (window as unknown as { frames: number[] }).frames.slice());
        return frames.filter((one, i) => one !== frames[i - 1]);
    }

    test('what stands under a folding list on a phone’s profile glides to its place', async ({ page }) => {
        needDatabase();
        await page.setViewportSize({ width: 390, height: 844 });
        await register(page, t);
        const head = page.locator('.me-devices .me-fold');
        for (const way of ['out', 'in']) {
            const tops = await film(page, '.me-sharing', () => head.click());
            expect(Math.abs(tops.at(-1)! - tops[0]!), way).toBeGreaterThan(40);
            // More places than the first and the last.
            expect(tops.length, way).toBeGreaterThan(3);
        }
    });

    test('the crosshair of a zone and the note of no network fade out', async ({ page }) => {
        await openMap(page);
        await openSettings(page);
        await page.getByTestId('map-zone-add').click();
        await expect(page.locator('.map-crosshair')).toBeVisible();
        // Cancelled before its way in is drawn, it has nothing to fade from and goes at once.
        await page.waitForFunction(() => document.getAnimations().length === 0);
        /** The part is stopped on its way out, where it is seen through, and then goes. A busy machine may draw no frame of it. */
        const fades = async (part: Locator, press?: () => Promise<unknown>) => {
            await halfway(page, press);
            const opacity = await part.evaluate((element) => Number(getComputedStyle(element).opacity));
            expect(opacity).toBeGreaterThan(0);
            expect(opacity).toBeLessThan(1);
            await release(page);
            await expect(part).toHaveCount(0);
        };
        await fades(page.locator('.map-crosshair'), () => page.getByTestId('map-zone-cancel').click());

        await page.goto('/rediger-kart');
        await page.setInputFiles('#gpx-file', fixture('spikes-timed'));
        await mapReady(page);
        await page.context().setOffline(true);
        await expect(page.locator('[data-map="offline"]')).toBeVisible();
        await page.waitForFunction(() => document.getAnimations().length === 0);
        await page.context().setOffline(false);
        await fades(page.locator('[data-map="offline"]'));
    });
});

test('the tool’s panel: numbers on one line, no loose sentence after editing, and no play bar without a line', async ({
    page,
}) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto('/rediger-kart');
    await page.setInputFiles('#gpx-file', fixture('spikes-timed'));
    await mapReady(page);
    const feet = await page
        .locator('.metric dd')
        .evaluateAll((all) =>
            all.filter((one) => one.checkVisibility()).map((one) => Math.round(one.getBoundingClientRect().bottom)),
        );
    expect(new Set(feet).size).toBe(1);

    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator('.kart3d-dock')).toBeVisible();
    await page.locator('[data-edit="toggle"]').click();
    await page.locator('[data-mode="overview"]').click();
    const said = page.locator('[data-edit="announcement"]');
    await expect(said).toHaveText(t('gpx.edit.off'));
    expect((await said.boundingBox())!.height).toBeLessThanOrEqual(1);

    await page.goto('/rediger-kart');
    await page.setInputFiles('#gpx-file', fixture('waypoints-only'));
    await expect(page.locator('.kart3d-dock')).toBeAttached();
    await expect(page.locator('.kart3d-dock')).toBeHidden();
});

/** One photograph per theme, both on a cold load and when the page remembers the choice. */
async function checkPhotographs(page: Page, path: string, dark: string, light: string) {
    const photographs: string[] = [];
    page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.endsWith('.webp')) photographs.push(pathname);
    });
    await page.goto(path, { waitUntil: 'networkidle' });
    expect(photographs).toEqual([dark]);

    photographs.length = 0;
    const loaded = page.waitForResponse(light);
    await page.getByRole('button', { name: t('nav.theme_light') }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    expect((await loaded).ok()).toBe(true);
    expect(photographs).toEqual([light]);

    photographs.length = 0;
    await page.reload({ waitUntil: 'networkidle' });
    expect(photographs).toEqual([light]);
}

for (const path of ['/', '/personvern', '/logg-inn', '/opprett-konto', '/profil', '/profil/rediger']) {
    for (const [width, suffix] of [
        [390, '-phone'],
        [1440, ''],
    ] as const) {
        test(`${path} fetches only its theme's photograph at ${width} px`, async ({ page }) => {
            await page.setViewportSize({ width, height: 844 });
            if (path.startsWith('/profil')) {
                needDatabase();
                await register(page, t);
                // Leave the freshly opened profile and disable its warm image cache before measuring a direct visit.
                await page.goto('about:blank');
                await page.route('**/images/*.webp', (route) => route.continue());
            }
            await checkPhotographs(
                page,
                path,
                `/images/ridge-sunset${suffix}.webp`,
                `/images/ridge-daylight${suffix}.webp`,
            );
        });
    }
}

test.describe('on a wide screen at double density', () => {
    test.use({ viewport: { width: 1728, height: 878 }, deviceScaleFactor: 2 });

    test("/ fetches only its theme's photograph at 3100 pixels wide", async ({ page }) => {
        const dark = '/images/ridge-sunset-hd.webp';
        const light = '/images/ridge-daylight-hd.webp';
        await checkPhotographs(page, '/', dark, light);
        for (const path of [dark, light]) {
            const width = await page.evaluate(async (path) => {
                const image = new Image();
                image.src = path;
                await image.decode();
                return image.naturalWidth;
            }, path);
            expect(width, path).toBe(3100);
        }
    });
});
