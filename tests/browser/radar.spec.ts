// The precipitation radar on `/kart` in the BUILT app (R54): what the browser really sends, where the layer lies on
// either base map, in 3D and after a lost graphics context, the hour that plays, the handle by finger and by key, the
// ways to take it off the map, the forecast panel's switch, the strip in the four languages on a small phone, and both
// themes. The server under test has the radar OFF (`start-app.sh`), so that no test can reach MET: a test switches it
// on in the page's own document and answers `/api/radar*` itself with made-up pictures. What the strip says of them is
// `tests/components/RadarHost.test.ts`.
import { expect, test, type Page, type Request } from '@playwright/test';
import { answer, png } from '../unit/radar-pictures';
import { axeViolations, judge } from './accessibility';
import { steadyGeolocation } from './geolocation';
import { pressAndHold, release } from './motion-support';
import { emptyCatalogue, jumpTo, liveLayers, liveMapReady, stubImagery, touchDrag } from './support';
import { nowcast, unseen, week } from './weather-support';

/** Set to a directory to keep pictures there. */
const SHOTS = process.env.TURLINK_SHOTS;
const shot = async (page: Page, name: string) =>
    SHOTS ? void (await page.screenshot({ path: `${SHOTS}/radar-${name}.png` })) : undefined;

/** Precipitation in stripes over the south, dry in the north, and nothing seen in the far west, which is told and not drawn. */
const picture = Buffer.from(png(200, 240, (x, y) => (x < 20 ? 4 : y < 60 ? 0 : 1 + (Math.floor(x / 4) % 3))));

/** The page with the radar switched on and answered here, and every other origin refused but the imagery, which is a stub. */
async function radared(
    page: Page,
    baseURL: string,
    { list = () => answer({}, Date.now()) as object, weather = false }: { list?: () => object; weather?: boolean } = {},
) {
    const asked: Request[] = [];
    const { foreign } = await stubImagery(page, baseURL);
    await emptyCatalogue(page);
    await page.route(
        (url) => url.pathname.startsWith('/api/radar'),
        (route) => {
            asked.push(route.request());
            return route.request().url().endsWith('.png')
                ? route.fulfill({ body: picture, contentType: 'image/png' })
                : route.fulfill({ json: list() });
        },
    );
    await page.route(
        (url) => url.pathname.startsWith('/api/weather'),
        (route) => route.fulfill({ json: route.request().url().includes('/rain') ? nowcast() : week() }),
    );
    await page.route(
        (url) => /^(\/(nn|en|es))?\/kart$/.test(url.pathname),
        async (route) => {
            const response = await route.fetch();
            const body = await response.text();
            expect(body, 'the document no longer says whether the radar is on').toContain('"radar":false');
            const on = body.replace('"radar":false', '"radar":true');
            await route.fulfill({
                response,
                body: weather ? on.replace('"weather":false', '"weather":true') : on,
            });
        },
    );
    return { asked, foreign };
}

async function openMap(page: Page, path = '/kart') {
    await page.goto(`${path}#8/61.5/8.5`);
    await expect(page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(page);
}
const strip = (page: Page) => page.getByTestId('map-radar');
const play = (page: Page) => page.getByTestId('map-radar-play');
const handle = (page: Page) => page.getByTestId('map-radar-at');
const time = (page: Page) => page.getByTestId('map-radar-time').textContent();
const preference = (page: Page) => page.evaluate(() => localStorage.getItem('turlink-radar'));

async function switchOn(page: Page) {
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-radar').click();
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-radar-time')).toBeVisible();
    await expect.poll(() => liveLayers(page).then((layers) => layers.includes('radar'))).toBe(true);
}
const expectUnder = (page: Page, layer: string) =>
    expect
        .poll(() => liveLayers(page).then((layers) => layers[layers.indexOf('radar') + 1]), { timeout: 15_000 })
        .toBe(layer);

/** How much bluer the live map's own canvas is than it is red, on the average of the middle of the map. */
const blue = (page: Page) =>
    page.evaluate(
        () =>
            new Promise<number>((done) => {
                const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
                const { map } = host[Symbol.for('turlink.live-map')];
                map.once('render', () => {
                    const canvas = document.createElement('canvas');
                    [canvas.width, canvas.height] = [40, 40];
                    const context = canvas.getContext('2d')!;
                    const from = map.getCanvas() as HTMLCanvasElement;
                    context.drawImage(
                        from,
                        from.width / 4,
                        from.height / 4,
                        from.width / 2,
                        from.height / 2,
                        0,
                        0,
                        40,
                        40,
                    );
                    const { data } = context.getImageData(0, 0, 40, 40);
                    let sum = 0;
                    for (let at = 0; at < data.length; at += 4) sum += data[at + 2]! - data[at]!;
                    done(sum / 1600);
                });
                map.triggerRepaint();
            }),
    );

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test('reload remembers the radar with or without the controls, until it is turned off or the device is cleared', async ({
    page,
    baseURL,
}) => {
    await radared(page, baseURL!);
    await openMap(page);
    await switchOn(page);
    const tool = page.getByTestId('map-radar-toggle');
    await page.getByTestId('map-radar-hide').click();
    expect(await preference(page)).toBe('hidden');
    await page.reload();
    await liveMapReady(page);
    await expect(tool).toHaveAttribute('aria-expanded', 'false');
    await expect(strip(page)).toHaveCount(0);
    expect(await liveLayers(page)).not.toContain('radar');

    await tool.click();
    await expect.poll(() => liveLayers(page)).toContain('radar');
    expect(await preference(page)).toBe('open');
    await page.reload();
    await expect(page.getByTestId('map-radar-time')).toBeVisible();
    await page.getByTestId('map-radar-off').click();
    expect(await preference(page)).toBeNull();
    await page.reload();
    await liveMapReady(page);
    await expect(tool).toHaveCount(0);
    await switchOn(page);
    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-settings').click();
    await page.getByTestId('map-remove-all').click();
    await page.getByTestId('map-remove-all-confirm').click();
    await expect.poll(() => preference(page)).toBeNull();
    await expect.poll(() => liveLayers(page)).not.toContain('radar');
});

test('a saved radar cannot enable it on a site that has it switched off', async ({ page, baseURL }) => {
    await stubImagery(page, baseURL!);
    await emptyCatalogue(page);
    await page.addInitScript(() => localStorage.setItem('turlink-radar', 'open'));
    const asked: string[] = [];
    await page.route('**/api/radar**', (route) => {
        asked.push(route.request().url());
        return route.abort();
    });
    await openMap(page);
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layer-outdoor')).toBeVisible();
    await expect(page.getByTestId('map-layer-radar')).toHaveCount(0);
    await expect(page.getByTestId('map-radar-toggle')).toHaveCount(0);
    expect(asked).toEqual([]);
});

test('asks nothing before it is pressed on, says nothing of the place, plays the hour once, and is taken off by its own button', async ({
    page,
    baseURL,
}) => {
    // The suite's browser asks for reduced motion.
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { asked, foreign } = await radared(page, baseURL!);
    await openMap(page);
    await page.waitForTimeout(500);
    expect(asked).toEqual([]);
    const plain = await blue(page);
    // What the button says, each time that changes: the hour is over in some seconds.
    await page.evaluate(() => {
        const said: string[] = ((globalThis as any).said = []);
        new MutationObserver(() => {
            const state = document.querySelector<HTMLElement>('[data-testid="map-radar-play"]')?.dataset.state;
            if (state && state !== said.at(-1)) said.push(state);
        }).observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['data-state'],
        });
    });

    await switchOn(page);
    await expectUnder(page, 'contour-minor');
    await expect.poll(() => blue(page)).toBeGreaterThan(plain + 30);
    const newest = await handle(page).getAttribute('max');
    await expect
        .poll(() => page.evaluate(() => ((globalThis as any).said as string[]).slice(-2)), { timeout: 15_000 })
        .toEqual(['on', 'off']);
    await expect(handle(page)).toHaveValue(newest!);
    const urls = asked.map((request) => new URL(request.url()));
    expect(urls.filter(({ pathname }) => pathname === '/api/radar')).toHaveLength(1);
    expect(new Set(urls.map(({ pathname }) => pathname)).size).toBe(14);
    expect(urls.every(({ search }) => !search)).toBe(true);
    for (const request of asked) expect(await request.headerValue('cookie')).toBeNull();
    expect(foreign).toEqual([]);

    // A map that is moved asks for nothing more.
    await jumpTo(page, { lat: 60.5, lon: 9.5 }, 8);
    await page.waitForTimeout(500);
    expect(asked).toHaveLength(14);

    await page.getByTestId('map-radar-off').click();
    await expect(strip(page)).toHaveCount(0);
    await expect.poll(() => liveLayers(page).then((layers) => layers.includes('radar'))).toBe(false);
    await expect(page.getByTestId('map-layers')).toBeFocused();

    // The manifest and the whole hour are still fresh when the switch comes back on.
    await switchOn(page);
    await expectUnder(page, 'contour-minor');
    await expect.poll(() => blue(page)).toBeGreaterThan(plain + 30);
    expect(asked).toHaveLength(14);
});

test('lies on the ground of either map, in 3D too, and is drawn again after a lost graphics context', async ({
    page,
    baseURL,
}) => {
    await radared(page, baseURL!);
    await openMap(page);
    const plain = await blue(page);
    await switchOn(page);
    await expect.poll(() => blue(page)).toBeGreaterThan(plain + 30);

    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-satellite').click();
    await expect.poll(() => liveLayers(page).then((layers) => layers.includes('imagery'))).toBe(true);
    await expectUnder(page, 'contour-minor');
    const layers = await liveLayers(page);
    expect(layers.indexOf('radar')).toBeGreaterThan(layers.indexOf('imagery'));
    // The stub's photographs are green all over: over them the rain is what is blue.
    await expect.poll(() => blue(page)).toBeGreaterThan(30);
    await page.getByTestId('map-layer-outdoor').click();
    await expectUnder(page, 'contour-minor');
    await page.getByTestId('map-layers').click();

    await page.getByTestId('map-3d').click();
    await expect(page.getByTestId('map-3d')).toHaveAttribute('data-state', 'on');
    await expect.poll(() => blue(page)).toBeGreaterThan(plain + 30);
    await expectUnder(page, 'contour-minor');
    await page.getByTestId('map-3d').click();

    await page.evaluate(async () => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        const { map } = host[Symbol.for('turlink.live-map')];
        const lost = map.getCanvas().getContext('webgl2').getExtension('WEBGL_lose_context');
        await new Promise<void>((done) => {
            map.once('webglcontextlost', () => done());
            lost.loseContext();
        });
        // It can be had back once the event is over.
        await new Promise((done) => setTimeout(done, 300));
        await new Promise<void>((done) => {
            map.once('style.load', () => done());
            lost.restoreContext();
        });
    });
    await expectUnder(page, 'contour-minor');
    await expect.poll(() => blue(page)).toBeGreaterThan(plain + 30);
});

test('the hour is gone through by key and by finger, and the picture stays where it is put', async ({
    page,
    baseURL,
}) => {
    const { asked } = await radared(page, baseURL!);
    await openMap(page);
    await switchOn(page);
    const newest = await time(page);
    // With reduced motion nothing plays by itself, and only the newest is fetched.
    await page.waitForTimeout(800);
    await expect(play(page)).toHaveAttribute('data-state', 'off');
    expect(asked.filter((request) => request.url().endsWith('.png'))).toHaveLength(1);

    await handle(page).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(handle(page)).toHaveValue('11');
    // The time is the drawn picture's, and this one is fetched first.
    await expect.poll(() => time(page)).not.toBe(newest);
    // With what that picture has here, which is not seen with the eyes shut.
    await expect(handle(page)).toHaveAttribute('aria-valuetext', `${await time(page)}. Kraftig nedbør på det meste`);
    await page.keyboard.press('Home');
    await expect(handle(page)).toHaveValue('0');

    // Taken hold of at its dot, and moved to the middle of the line.
    const line = (await handle(page).boundingBox())!;
    await touchDrag(page, { x: line.x + 7, y: line.y + line.height / 2 }, { x: line.width / 2 - 7 });
    await expect(handle(page)).toHaveValue('6');
    // The map under it has not moved with the finger.
    await expect(strip(page)).toBeInViewport({ ratio: 1 });

    await play(page).focus();
    await page.keyboard.press('Enter');
    await expect(play(page)).toHaveAttribute('data-state', 'on');
    await expect.poll(async () => Number(await handle(page).inputValue()), { timeout: 10_000 }).toBeGreaterThan(7);
    await page.keyboard.press('Enter');
    await expect(play(page)).toHaveAttribute('data-state', 'off');
    const at = await time(page);
    await page.waitForTimeout(1_200);
    expect(await time(page)).toBe(at);
});

for (const path of ['/kart', '/nn/kart', '/en/kart', '/es/kart']) {
    test(`${path}: the phone forecast uses the chart space when radar cannot see the place`, async ({
        page,
        baseURL,
    }) => {
        await radared(page, baseURL!, { weather: true });
        await page.route(
            (url) => url.pathname === '/api/weather/rain',
            (route) => route.fulfill({ json: unseen() }),
        );
        await page.setViewportSize({ width: 375, height: 667 });
        await openMap(page, path);
        await page.getByTestId('map-weather').click();
        const toggle = page.getByTestId('map-weather-radar');
        const words = page.getByTestId('map-weather-nowcast-words');
        await expect(toggle).toHaveAccessibleName(/.+/);
        await expect(words).not.toBeEmpty();
        await page.evaluate(() => document.fonts.ready);
        for (const [width, height, size] of [
            [375, 667, 100],
            [320, 568, 100],
            [359, 740, 100],
            [360, 740, 100],
            [390, 844, 100],
            [440, 844, 100],
            [441, 844, 100],
            [453, 747, 100],
            [390, 844, 200],
        ] as const) {
            await page.setViewportSize({ width, height });
            await page.evaluate((percent) => (document.documentElement.style.fontSize = percent + '%'), size);
            // The phone sheet measures its height again on resize. Wait for the days to stop moving,
            // then read every box in one layout so the gap cannot span two different sheet heights.
            await page.waitForFunction(
                async () => {
                    const days = document.querySelector('[data-testid="map-weather-days"]');
                    if (!days) return false;
                    const top = days.getBoundingClientRect().top;
                    await new Promise(requestAnimationFrame);
                    return days.isConnected && days.getBoundingClientRect().top === top;
                },
                undefined,
                { timeout: 3000 },
            );
            if (SHOTS) await toggle.hover();
            await shot(page, `coverage-${path === '/kart' ? 'nb' : path.split('/')[1]}-${width}-${size}`);
            const { text, button, days, track } = await words.evaluate((element) => {
                const range = document.createRange();
                range.selectNodeContents(element);
                const box = (selector: string) => {
                    const { x, y, width, height } = document.querySelector(selector)!.getBoundingClientRect();
                    return { x, y, width, height };
                };
                return {
                    text: {
                        right: range.getBoundingClientRect().right,
                        bottom: element.getBoundingClientRect().bottom,
                        lines: range.getClientRects().length,
                    },
                    button: box('[data-testid="map-weather-radar"]'),
                    days: box('[data-testid="map-weather-days"]'),
                    track: box('[data-testid="map-weather-radar"] i'),
                };
            });
            const label = `${width}px at ${size}%`;
            expect.soft(button.height, label).toBeGreaterThanOrEqual(44);
            if (width >= 360 && width <= 440) expect.soft(button.width, label).toBeGreaterThanOrEqual(96);
            expect.soft(width - track.x - track.width, label).toBe(16);
            expect.soft(text.right, label).toBeLessThanOrEqual(button.x);
            if ((width >= 360 || path === '/kart') && size === 100) expect.soft(text.lines, label).toBe(1);
            const gap = days.y - Math.max(text.bottom, button.y + button.height);
            expect.soft(gap, label).toBe(height <= 640 ? 5 : 9);
        }
    });
}

test('a late radar reply without coverage moves the days up and leaves the map still', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await radared(page, baseURL!, { weather: true });
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route(
        (url) => url.pathname === '/api/weather/rain',
        async (route) => {
            await held;
            return route.fulfill({ json: { ...unseen(), radar: 'down' } });
        },
    );
    await openMap(page);
    await page.getByTestId('map-weather').click();
    await expect(page.getByTestId('map-weather-radar')).toBeVisible();
    const days = page.getByTestId('map-weather-days');
    const sheet = page.getByTestId('map-weather-box');
    const start = await sheet.boundingBox();
    const top = (await days.boundingBox())!.y;
    const reserved = (await page.locator('.wx-nowcast-row').boundingBox())!.height;
    expect(reserved).toBeGreaterThan(0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const moving = page.waitForFunction(
        () => {
            const slide = document
                .querySelector('.wx-days')
                ?.getAnimations()
                .find((a) => a.id === 'glide');
            if (!slide) return false;
            slide.pause();
            slide.currentTime = Number(slide.effect!.getComputedTiming().duration) / 2;
            return true;
        },
        undefined,
        { timeout: 3000 },
    );
    answer();
    await moving;
    const middle = (await days.boundingBox())!.y;
    expect(middle).toBeLessThan(top);
    expect(middle).toBeGreaterThan(top - reserved);
    await release(page);
    await expect(page.getByTestId('map-weather-nowcast-words')).not.toBeEmpty();
    await expect.poll(async () => (await days.boundingBox())!.y).toBe(top - reserved);
    expect(await sheet.boundingBox()).toEqual(start);
});

test('the forecast panel has a switch for it where there is precipitation, and none where there is not', async ({
    page,
    baseURL,
}) => {
    const { asked } = await radared(page, baseURL!, { weather: true });
    await openMap(page);
    const centre = () =>
        page.evaluate(() => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            return host[Symbol.for('turlink.live-map')].map.getCenter().toArray();
        });
    const before = await centre();
    await page.getByTestId('map-weather').click();
    const button = page.getByTestId('map-weather-radar');
    await expect(button).toHaveAttribute('aria-checked', 'false');
    // To find out took the list and one picture, and nothing is on the map of it.
    expect(asked).toHaveLength(2);
    expect(await liveLayers(page)).not.toContain('radar');
    await button.click();
    // The phone's forecast would cover the controls. Turning the layer on makes room for them.
    await expect(page.getByTestId('map-weather-box')).toHaveCount(0);
    await expect(strip(page)).toBeInViewport({ ratio: 1 });
    await expect.poll(() => liveLayers(page).then((layers) => layers.includes('radar'))).toBe(true);
    // The centre moves as the sheet resizes the map. Back at full size it should be where it started.
    await expect.poll(centre).toEqual(before.map((value: number) => expect.closeTo(value, 6)));
    const yr = page.getByTestId('map-radar-yr');
    await expect(yr).toHaveAttribute('href', 'https://www.yr.no/nb/kart/radar/61.50,8.50');
    await expect(yr.locator('span')).toHaveCSS('border-top-color', 'rgb(0, 185, 241)');
    await expect(yr.locator('span')).toHaveCSS('color', 'rgb(255, 255, 255)');
    await expect(yr).toHaveAttribute('target', '_blank');
    await expect(yr).toHaveAttribute('rel', 'noopener noreferrer');
    await shot(page, 'from-forecast');
    await page.getByTestId('map-weather').click();
    await expect(button).toHaveAttribute('aria-checked', 'true');
    await expect(strip(page)).toHaveCount(0);
    await shot(page, 'panel');
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '.wx-panel'), theme).toEqual([]);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('map-weather-box')).toHaveCount(0);
    await expect(strip(page)).toBeVisible();
    await page.getByTestId('map-weather').click();
    await button.click();
    await expect.poll(() => liveLayers(page).then((layers) => layers.includes('radar'))).toBe(false);
    expect(await preference(page)).toBeNull();
    await expect(page.getByTestId('map-weather-box')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('map-weather-box')).toHaveCount(0);
    await expect(strip(page)).toHaveCount(0);
    // The dry north of the made-up pictures.
    await jumpTo(page, { lat: 65, lon: 12 }, 9);
    await page.getByTestId('map-weather').click();
    await expect(page.getByTestId('map-weather-box')).toBeVisible();
    await page.waitForTimeout(1_000);
    await expect(button).toHaveCount(0);
});

test('the cloud and crossed-out eye hide the rain, and power off also removes the shortcut', async ({
    page,
    baseURL,
}) => {
    const { asked } = await radared(page, baseURL!, { weather: true });
    await openMap(page);
    const tool = page.getByTestId('map-radar-toggle');
    await expect(tool).toHaveCount(0);
    await switchOn(page);
    await expect(tool).toHaveAttribute('aria-expanded', 'true');
    const newest = await time(page);
    const before = asked.length;
    await page.getByTestId('map-radar-hide').click();
    await expect(strip(page)).toHaveCount(0);
    await expect(tool).toBeFocused();
    await expect(tool).toHaveAttribute('aria-expanded', 'false');
    await expect(tool).toBeInViewport({ ratio: 1 });
    await expect(tool).toHaveAccessibleName('Nedbørradar');
    await expect(page.locator('.map-credits-warned')).toHaveCount(0);
    await expect(page.getByTestId('map-credits-radar')).toHaveCount(0);
    await expect.poll(() => liveLayers(page)).not.toContain('radar');
    await shot(page, 'hidden');

    await page.keyboard.press('Enter');
    await expect(tool).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('map-radar-time')).toHaveText(newest!);
    await expect(page.locator('.map-credits-warned')).toHaveCount(0);
    expect(asked).toHaveLength(before);
    await page.getByTestId('map-radar-off').click();
    await expect(strip(page)).toHaveCount(0);
    await expect(tool).toHaveCount(0);
    await expect(page.getByTestId('map-layers')).toBeFocused();
    await expect.poll(() => liveLayers(page)).not.toContain('radar');

    await page.getByTestId('map-weather').click();
    const button = page.getByTestId('map-weather-radar');
    await expect(button).toHaveAttribute('aria-checked', 'false');
    await button.click();
    await expect(strip(page)).toBeVisible();
    await expect.poll(() => blue(page)).toBeGreaterThan(30);
    await tool.click();
    await expect(strip(page)).toHaveCount(0);
    await shot(page, 'cloud-hidden');
    await expect.poll(() => liveLayers(page)).not.toContain('radar');
    await expect.poll(() => blue(page)).toBeLessThan(30);
    await expect(page.locator('.map-credits-warned')).toHaveCount(0);
    await tool.click();
    await expect(strip(page)).toBeVisible();
    await expect.poll(() => blue(page)).toBeGreaterThan(30);
});

/** Start at rest with the panel fetched and the radar open. Hold only the transitions under test. */
async function withRadar(page: Page, baseURL: string, width: number, height: number) {
    await page.setViewportSize({ width, height });
    await radared(page, baseURL, { weather: true });
    await openMap(page);
    await switchOn(page);
    const chip = page.getByTestId('map-weather');
    const ready = page.waitForResponse((response) => response.url().endsWith('/map/weather-box-texts'));
    await chip.dispatchEvent('pointerenter');
    await ready;
    await page.waitForLoadState('networkidle');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    return chip;
}

test('the radar follows the growing forecast, including when a press reverses it', async ({ page, baseURL }) => {
    const chip = await withRadar(page, baseURL!, 1440, 960);
    const close = page.getByTestId('map-weather-close');
    const position = () =>
        strip(page).evaluate((card) => {
            const at = card.getBoundingClientRect();
            const above = document.querySelector('.wx-pane, .map-weather')!.getBoundingClientRect();
            return { top: at.top, gap: at.top - above.bottom, opacity: Number(getComputedStyle(card).opacity) };
        });
    const start = await position();
    await pressAndHold(chip);
    await shot(page, 'opening');
    const opening = await position();
    expect(opening.gap).toBeCloseTo(12, 0);
    expect(opening.opacity).toBe(1);
    expect(opening.top).toBeGreaterThan(start.top);
    await pressAndHold(close, 0);
    expect((await position()).top).toBeCloseTo(opening.top, 0);
    await release(page);
    await expect(page.locator('.wx-panel')).toHaveCount(0);
    expect(await position()).toEqual(start);

    await chip.click();
    await page.waitForFunction(() => !document.getAnimations().length);
    const end = await position();
    expect(end.top).toBeGreaterThan(opening.top);
    await pressAndHold(close);
    await shot(page, 'closing');
    const closing = await position();
    expect(closing.gap).toBeCloseTo(12, 0);
    expect(closing.opacity).toBe(1);
    expect(closing.top).toBeGreaterThan(start.top);
    expect(closing.top).toBeLessThan(end.top);
    await release(page);
    await expect(page.locator('.wx-panel')).toHaveCount(0);
    expect(await position()).toEqual(start);
    await expect(chip).toBeFocused();
});

test('a scrolled stack folds from the visible position and returns to the chip', async ({ page, baseURL }) => {
    const chip = await withRadar(page, baseURL!, 1280, 640);
    const top = async () => (await strip(page).boundingBox())!.y;
    const start = await top();
    await chip.click();
    await expect(page.locator('.wx-stack')).toHaveAttribute('data-more', '');
    await page.waitForFunction(() => !document.getAnimations().length);
    await strip(page).scrollIntoViewIfNeeded();
    await expect(page.locator('.wx-stack')).toHaveAttribute('data-above', '');
    const from = await top();
    await pressAndHold(page.getByTestId('map-weather-close'), 0);
    expect(await top()).toBeCloseTo(from, 0);
    await page.evaluate(() => {
        for (const animation of document.getAnimations()) {
            animation.currentTime = Number(animation.effect!.getComputedTiming().duration) / 2;
        }
    });
    await shot(page, 'scrolled');
    const middle = await top();
    const pane = (await page.locator('.wx-pane').boundingBox())!;
    expect(middle - pane.y - pane.height).toBeCloseTo(12, 0);
    expect(middle).toBeGreaterThan(start);
    expect(middle).toBeLessThan(from);
    await release(page);
    await expect(page.locator('.wx-panel')).toHaveCount(0);
    expect(await top()).toBe(start);
});

test('rotating with both cards open immediately gives the forecast the phone sheet', async ({ page, baseURL }) => {
    const chip = await withRadar(page, baseURL!, 844, 390);
    await chip.click();
    const stacked = page.locator('.wx-cards > .map-radar');
    await expect(stacked).toBeVisible();
    await page.waitForFunction(() => !document.getAnimations().length);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => {
        if (!document.querySelector('.map-screen.forecasting')) return false;
        for (const motion of document.getAnimations()) motion.pause();
        return true;
    });
    expect(await stacked.count()).toBe(0);
    expect(await page.locator('.wx-panel').evaluate((panel) => panel.getBoundingClientRect().width)).toBe(390);
    await release(page);
    await expect(strip(page)).toHaveCount(0);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(stacked).toBeVisible();
});

for (const [width, height] of [
    [320, 568],
    [390, 844],
    [740, 360],
] as const)
    test(`${width}×${height} the phone radar fades at the dock while the forecast takes its place`, async ({
        page,
        baseURL,
    }) => {
        const chip = await withRadar(page, baseURL!, width, height);
        const top = async () => (await strip(page).boundingBox())!.y;
        const { y: at, width: cardWidth } = (await strip(page).boundingBox())!;
        await pressAndHold(chip);
        await shot(page, `phone-opening-${width}`);
        await expect(strip(page)).toHaveAttribute('inert', '');
        expect((await strip(page).boundingBox())!.width).toBe(cardWidth);
        expect(Math.abs((await top()) - at)).toBeLessThan(16);
        const opacity = () => strip(page).evaluate((card) => Number(getComputedStyle(card).opacity));
        expect(await opacity()).toBeGreaterThan(0);
        expect(await opacity()).toBeLessThan(1);
        await release(page);
        await expect(strip(page)).toHaveCount(0);
        await expect.poll(() => liveLayers(page)).toContain('radar');
        await pressAndHold(page.getByTestId('map-weather-close'));
        await shot(page, `phone-closing-${width}`);
        const scale = (await page.locator('.map-scale').boundingBox())!;
        expect(scale.y + scale.height).toBeLessThanOrEqual(await top());
        if (height <= 510) {
            const credit = (await page.getByTestId('map-credits-button').boundingBox())!;
            const tools = (await page.locator('.map-tools').first().boundingBox())!;
            expect(credit.x + credit.width).toBeLessThanOrEqual(tools.x);
        }
        expect(Math.abs((await top()) - at)).toBeLessThan(16);
        expect(await opacity()).toBeGreaterThan(0);
        expect(await opacity()).toBeLessThan(1);
        await release(page);
        await expect(page.locator('.wx-panel')).toHaveCount(0);
        await expect.poll(top).toBe(at);
    });

test('the radar stays at the top left under the weather chip before and after expanding it', async ({
    page,
    baseURL,
}) => {
    await page.setViewportSize({ width: 1728, height: 882 });
    await radared(page, baseURL!, { weather: true });
    // Give the finder a zoom prompt when the map moves out, without loading real routes.
    await page.route('**/api/routes/map**', (route) =>
        new URL(route.request().url()).pathname === '/api/routes/map'
            ? route.fulfill({ json: { tiles: '/api/routes/map/t/{z}/{x}/{y}', minzoom: 6, maxzoom: 12 } })
            : route.fulfill({ status: 204 }),
    );
    await openMap(page);
    const chip = page.getByTestId('map-weather');
    await expect(chip).toBeVisible();
    await jumpTo(page, { lat: 61.5, lon: 8.5 }, 12);
    const scale = page.locator('.map-scale');
    const before = (await scale.boundingBox())!;
    await switchOn(page);
    await expect(page.getByTestId('map-radar-zoom')).toBeVisible();
    const belowChip = async () => {
        await expect(strip(page)).toBeInViewport({ ratio: 1 });
        await expect
            .poll(async () => {
                const weather = (await chip.boundingBox())!;
                const radar = (await strip(page).boundingBox())!;
                return [radar.x - weather.x, radar.y - weather.y - weather.height];
            })
            .toEqual([0, 12]);
    };
    await belowChip();
    expect((await scale.boundingBox())!.y).toBe(before.y);
    await shot(page, 'below-chip');
    await chip.click();
    await expect(page.locator('.wx-stack').getByTestId('map-radar')).toBeVisible();
    await page.getByTestId('map-weather-close').click();
    await expect(page.getByTestId('map-weather-box')).toHaveCount(0);
    await belowChip();
    await page.getByTestId('map-radar-hide').click();
    await expect(strip(page)).toHaveCount(0);
    await page.getByTestId('map-radar-toggle').click();
    await belowChip();
    await page.setViewportSize({ width: 744, height: 640 });
    await belowChip();
    await page.getByTestId('map-find').click();
    await expect(page.getByTestId('map-finder')).toBeVisible();
    await belowChip();
    await jumpTo(page, { lat: 61.5, lon: 8.5 }, 7);
    const prompt = page.getByTestId('route-zoom-in');
    await expect(prompt).toBeVisible();
    await expect
        .poll(async () => {
            const pill = (await prompt.boundingBox())!;
            return (await strip(page).boundingBox())!.y - pill.y - pill.height;
        })
        .toBe(12);
    await shot(page, 'below-prompt');
});

test('a wide map without weather gives the radar the top left corner', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await radared(page, baseURL!);
    await openMap(page);
    await switchOn(page);
    const map = (await page.locator('.map-terrain').boundingBox())!;
    await expect
        .poll(async () => {
            const radar = (await strip(page).boundingBox())!;
            return [radar.x - map.x, radar.y - map.y];
        })
        .toEqual([12, 12]);
});

test('the forecast and radar share the top left and scroll together while both are open', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await radared(page, baseURL!, { weather: true });
    await openMap(page);
    await page.getByTestId('map-weather').click();
    const button = page.getByTestId('map-weather-radar');
    const box = page.getByTestId('map-weather-box');
    await expect(button).toBeVisible();
    const before = await button.boundingBox();
    await button.click();
    await expect(button).toHaveAttribute('aria-checked', 'true');
    await expect(strip(page)).toBeVisible();
    await page.waitForTimeout(400);
    await shot(page, 'stack');
    const forecast = (await box.boundingBox())!;
    const radar = (await strip(page).boundingBox())!;
    expect([radar.x, radar.width]).toEqual([forecast.x, forecast.width]);
    expect(radar.y - forecast.y - forecast.height).toBeCloseTo(12, 0);
    expect(await button.boundingBox()).toEqual(before);
    const column = page.locator('.wx-stack');
    await expect(column).toHaveAttribute('data-more', '');
    await strip(page).scrollIntoViewIfNeeded();
    await expect(strip(page)).toBeInViewport({ ratio: 1 });
    await expect(column).not.toHaveAttribute('data-more');
    await shot(page, 'stack-end');
    expect((await box.boundingBox())!.y).toBeLessThan(forecast.y);
    await page.setViewportSize({ width: 1280, height: 1080 });
    await expect(column).not.toHaveAttribute('data-more');
    await expect(box).toBeInViewport({ ratio: 1 });
    await expect(strip(page)).toBeInViewport({ ratio: 1 });
    await shot(page, 'stack-tall');
    await play(page).click();
    await expect(box).toBeVisible();
    await handle(page).click();
    await expect(box).toBeVisible();
    await page.getByTestId('map-radar-hide').click();
    await expect(box).toBeVisible();
    await page.getByTestId('map-radar-toggle').click();
    await expect(box).toBeVisible();
    await page.getByTestId('map-radar-off').click();
    await expect(button).toHaveAttribute('aria-checked', 'false');
    await expect(strip(page)).toHaveCount(0);
    await page.mouse.click(900, 600);
    await expect(box).toHaveCount(0);
});

test('radar under the forecast remains reachable across resizes, large text and a phone sheet', async ({
    page,
    baseURL,
}) => {
    const errors: Error[] = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.setViewportSize({ width: 1244, height: 882 });
    await radared(page, baseURL!, { weather: true });
    await openMap(page, '/es/kart');
    await switchOn(page);
    await page.getByTestId('map-weather').click();
    const column = page.locator('.wx-stack');
    const box = page.getByTestId('map-weather-box');
    await expect(column.getByTestId('map-radar')).toBeVisible();
    for (const [width, height, font] of [
        [1244, 882, 100],
        [820, 1180, 100],
        [1280, 800, 200],
        [744, 560, 100],
        [844, 390, 100],
    ] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate((size) => (document.documentElement.style.fontSize = size + '%'), font);
        await column.evaluate((element) => element.scrollTo(0, 0));
        for (const theme of ['light', 'dark']) {
            await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
            await page.waitForTimeout(350);
            const forecast = (await box.boundingBox())!;
            const radar = (await strip(page).boundingBox())!;
            expect([forecast.x, forecast.width]).toEqual([12, 420]);
            expect([radar.x, radar.width]).toEqual([forecast.x, forecast.width]);
            expect(radar.y - forecast.y - forecast.height).toBeCloseTo(12, 0);
            const overflow = await column.evaluate((el) => el.scrollHeight - el.clientHeight > 13);
            expect(await column.getAttribute('data-more')).toBe(overflow ? '' : null);
            // The first tick can be just 20% of the row from the start, beside “Ahora”.
            const space = await box.locator('.wx-nowcast-times').evaluate((row) => {
                const [now, tick] = Array.from(row.children, (span) => span.getBoundingClientRect().width);
                return row.clientWidth * 0.2 - now! - tick! / 2;
            });
            expect(space).toBeGreaterThan(2);
            await shot(page, `stack-${width}-${theme}`);
        }
        await page.mouse.move(80, 172);
        await page.mouse.wheel(0, 1800);
        await expect(column).not.toHaveAttribute('data-more');
        await expect(strip(page)).toBeInViewport({ ratio: 1 });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(strip(page)).toHaveCount(0);
    await expect(box).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(column.getByTestId('map-radar')).toBeVisible();
    await page.getByTestId('map-weather-close').click();
    await expect(page.locator('.map-foot > .map-radar')).toBeVisible();
    await expect(box).toHaveCount(0);
    await page.getByTestId('map-weather').click();
    await expect(column.getByTestId('map-radar')).toBeVisible();
    await page.getByTestId('map-radar-off').click();
    await expect(strip(page)).toHaveCount(0);
    await expect(box).toBeVisible();
    expect(errors).toEqual([]);
});

for (const [name, path] of [
    ['Bokmål', '/kart'],
    ['Nynorsk', '/nn/kart'],
    ['English', '/en/kart'],
    ['Spanish', '/es/kart'],
] as const) {
    test(`${name}: on a phone of 320 px all of the strip is there, beside the tools, and in one row in full screen`, async ({
        page,
        baseURL,
    }) => {
        await page.setViewportSize({ width: 320, height: 640 });
        await radared(page, baseURL!, {
            // Everything it can say at once.
            list: () => {
                const now = Date.now() - 24 * 60_000;
                return {
                    ...answer({ state: 'old', out: [{ name: 'Hafjell', at: [10.4, 61.2] }] }, now),
                    next: new Date(Date.now() + 240_000).toISOString(),
                };
            },
        });
        await openMap(page, path);
        await switchOn(page);
        const apart = async (what: string) => {
            await page.waitForTimeout(400);
            const wrong = await strip(page).evaluate((root) => {
                const box = root.getBoundingClientRect();
                const over = (a: DOMRect, b: DOMRect) =>
                    a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
                const seen = [...root.querySelectorAll<HTMLElement>('p:not(.sr-only), button, a, li, input')].filter(
                    (one) => one.getClientRects().length,
                );
                const name = (one: Element) => (one as HTMLElement).dataset.testid ?? one.textContent!.trim();
                const tools = [...document.querySelectorAll('.map-tools button, [data-testid="map-record"]')];
                return [
                    ...seen
                        .filter((one) => {
                            const rect = one.getBoundingClientRect();
                            return (
                                Math.min(
                                    rect.left - box.left,
                                    box.right - rect.right,
                                    rect.top - box.top,
                                    box.bottom - rect.bottom,
                                ) < 12
                            );
                        })
                        .map((one) => `${name(one)} is too close to the card edge`),
                    ...seen
                        .filter(
                            (one) =>
                                one.scrollWidth > one.clientWidth + 1 || one.getBoundingClientRect().right > box.right,
                        )
                        .map((one) => `${name(one)} is cut`),
                    ...seen
                        .filter((one) => /^(A|BUTTON|INPUT)$/.test(one.tagName))
                        .filter((one) => one.offsetHeight < 44 || one.offsetWidth < 44)
                        .map((one) => `${name(one)} is small`),
                    ...tools
                        .filter((one) => over(box, one.getBoundingClientRect()))
                        .map((one) => `lies on ${name(one)}`),
                    ...(box.left < 0 || box.right > innerWidth || box.bottom > innerHeight ? ['outside'] : []),
                    ...(document.documentElement.scrollWidth > innerWidth ? ['the page scrolls sideways'] : []),
                ];
            });
            expect(wrong, what).toEqual([]);
        };
        await expect(page.getByTestId('map-radar-notes').locator('p:not(.sr-only)')).toHaveCount(2);
        await apart('with two notes');
        await shot(page, `320${path.replaceAll('/', '-')}`);
        await jumpTo(page, { lat: 61.5, lon: 8.5 }, 12);
        await expect(page.getByTestId('map-radar-zoom')).toBeVisible();
        await apart('close');
        await page.getByTestId('map-layers').click();
        await page.getByTestId('map-fullscreen').click();
        await expect(strip(page)).toHaveClass(/is-compact/);
        await expect(page.getByTestId('map-radar-key')).toBeHidden();
        await apart('in full screen');
        await shot(page, `320-full${path.replaceAll('/', '-')}`);
        await page.getByTestId('map-radar-zoom').click();
        await expect(page.getByTestId('map-radar-zoom')).toHaveCount(0);
        await page.getByTestId('map-radar-off').click();
        await expect(strip(page)).toHaveCount(0);
    });
}

test('in a window of 1280 px at 400 % zoom nothing on the map lies over anything, near and far (WCAG 1.4.10)', async ({
    page,
    baseURL,
}) => {
    await page.setViewportSize({ width: 1280, height: 1024 });
    await radared(page, baseURL!, { weather: true });
    await openMap(page);
    await expect(page.getByTestId('map-weather')).toBeVisible();
    await switchOn(page);
    await page.setViewportSize({ width: 320, height: 256 });
    const wrong = () =>
        page.evaluate(() => {
            const seen = [
                ...document.querySelectorAll<HTMLElement>(
                    '.map-header, .map-weather, [data-testid="map-radar"], .map-tools, .map-scale, .map-credits-button, .map-bar',
                ),
            ].filter((one) => one.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
            const name = (one: HTMLElement) => one.dataset.testid ?? one.className;
            return seen.flatMap((one, index) => {
                const a = one.getBoundingClientRect();
                return seen.slice(index + 1).flatMap((other) => {
                    const b = other.getBoundingClientRect();
                    const over =
                        a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
                    return over ? [`${name(other)} lies on ${name(one)}`] : [];
                });
            });
        });
    for (const zoom of [8, 12]) {
        await jumpTo(page, { lat: 61.5, lon: 8.5 }, zoom);
        await expect(page.getByTestId('map-radar-zoom')).toHaveCount(zoom === 12 ? 1 : 0);
        await expect.poll(wrong, `zoom ${zoom}`).toEqual([]);
    }
    // What stepped aside for the strip is back without it.
    await page.getByTestId('map-radar-hide').click();
    await expect(page.getByTestId('map-credits-button')).toBeVisible();
    await expect(page.getByTestId('map-weather')).toBeVisible();
    await expect.poll(wrong, 'without the strip').toEqual([]);
});

test('phone radar has matching insets above the dock and keeps the credits within reach', async ({ page, baseURL }) => {
    await radared(page, baseURL!);
    await openMap(page);
    await switchOn(page);
    await jumpTo(page, { lat: 61.5, lon: 8.5 }, 12);
    await expect(page.getByTestId('map-radar-zoom')).toBeVisible();
    const credits = page.getByTestId('map-credits-button');
    const ok = page.getByTestId('map-credits-ok');
    for (const [width, height, size] of [
        [453, 747, 100],
        [390, 844, 100],
        [445, 800, 100],
        [743, 920, 100],
        [320, 568, 100],
        [390, 844, 200],
    ] as const) {
        const label = `${width}-${size}`;
        await page.setViewportSize({ width, height });
        await page.evaluate(
            ({ size, width }) => {
                document.documentElement.style.fontSize = size + '%';
                document.documentElement.dataset.theme = width === 445 ? 'light' : 'dark';
                document
                    .querySelector<HTMLElement>('.map-screen')!
                    .style.setProperty('--safe-bottom', width === 445 ? '24px' : '0px');
            },
            { size, width },
        );
        await expect(strip(page)).toBeInViewport({ ratio: 1 });
        await expect(credits).toBeInViewport({ ratio: 1 });
        const spacing = () =>
            strip(page).evaluate((radar) => {
                const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
                const card = radar.getBoundingClientRect();
                const scale = box('.map-scale');
                const credit = box('.map-credits-button');
                return {
                    outer: [card.left, innerWidth - card.right, box('.map-bar').top - card.bottom],
                    above: [card.top - scale.bottom, card.top - credit.bottom],
                    aligned: [scale.left - card.left, card.right - credit.right],
                    inside: [box('.map-radar-play').left - card.left, card.right - box('.map-radar-hide').right],
                    clear: credit.top >= box('.map-tools').bottom,
                };
            });
        await shot(page, `insets-${label}`);
        const before = await spacing();
        expect.soft(before.outer, label).toEqual([12, 12, 12]);
        expect.soft(before.above, label).toEqual([12, 12]);
        expect.soft(before.aligned, label).toEqual([0, 0]);
        expect.soft(before.inside, label).toEqual([13, 13]);
        expect.soft(before.clear, label).toBe(true);
        await credits.click();
        await expect(ok).toBeInViewport({ ratio: 1 });
        await shot(page, `credits-${label}`);
        const panel = (await page.getByTestId('map-credits-box').boundingBox())!;
        const tools = (await page.getByTestId('map-tools').boundingBox())!;
        const text = (await page.locator('.map-credits-text').boundingBox())!;
        const button = (await ok.boundingBox())!;
        expect.soft([panel.x, width - panel.x - panel.width], label).toEqual([12, 12]);
        expect.soft([text.x - panel.x, panel.x + panel.width - button.x - button.width], label).toEqual([13, 13]);
        expect.soft(panel.y, label).toBeGreaterThanOrEqual(tools.y + tools.height);
        await ok.click();
        await expect(credits).toBeVisible();
        await expect.poll(spacing, { message: label }).toEqual(before);
    }
    await page.getByTestId('map-radar-hide').click();
    await expect(strip(page)).toHaveCount(0);
    const gap = await credits.evaluate(
        (button) =>
            document.querySelector('.map-bar')!.getBoundingClientRect().top - button.getBoundingClientRect().bottom,
    );
    expect(gap).toBe(12);
});

test('on a phone the strip is as wide as the map, steps aside for a list, and MET Norway is named once wherever that leaves it', async ({
    page,
    baseURL,
}) => {
    await radared(page, baseURL!);
    await openMap(page);
    await switchOn(page);
    // What is seen: the closed credits' box has the whole words.
    const named = () =>
        page.evaluate(
            () => document.querySelector<HTMLElement>('.map-foot')!.innerText.match(/MET Norway/g)?.length ?? 0,
        );
    await expect(page.getByTestId('map-radar-key')).toContainText('MET Norway');
    expect(await named()).toBe(1);
    const box = (await strip(page).boundingBox())!;
    expect([box.x, box.width]).toEqual([12, 390 - 24]);

    await page.getByTestId('map-find').click();
    await expect(strip(page)).toHaveCount(0);
    await expect.poll(() => liveLayers(page)).toContain('radar');
    await expect(page.locator('.map-credits-warned')).toHaveText('Radar: MET Norway');
    expect(await named()).toBe(1);

    await page.keyboard.press('Escape');
    await expect(strip(page)).toBeVisible();
    await expect(page.locator('.map-credits-warned')).toHaveCount(0);
});

test('the strip steps aside for the layers panel wherever that reaches it, and is back after it', async ({
    page,
    baseURL,
}) => {
    await radared(page, baseURL!);
    await openMap(page);
    await switchOn(page);
    for (const [width, height, away] of [
        [390, 844, true],
        [844, 390, true],
        [768, 1024, true],
        [1280, 800, false],
    ] as const) {
        await page.setViewportSize({ width, height });
        await expect(strip(page), `${width}, closed`).toBeVisible();
        await page.getByTestId('map-layers').click();
        await expect(page.getByTestId('map-layers-menu')).toBeVisible();
        await expect(strip(page), `${width}, open`).toHaveCount(away ? 0 : 1);
        await page.getByTestId('map-layers').click();
        await expect(page.getByTestId('map-layers-menu')).toHaveCount(0);
    }
});

test('passes accessibility in both themes', async ({ page, baseURL }) => {
    await radared(page, baseURL!);
    await openMap(page);
    await switchOn(page);
    await judge(page, 'the strip');
    await page.getByTestId('map-layers').click();
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page, '.map-layers-menu'), theme).toEqual([]);
        await shot(page, `layers-${theme}`);
    }
});

for (const [width, height] of [
    [844, 390],
    [768, 760],
    [667, 375],
    [1280, 800],
] as const) {
    test(`${width} x ${height}: the strip stands clear of the panes and the bar`, async ({ page, baseURL }) => {
        await page.setViewportSize({ width, height });
        await radared(page, baseURL!, { weather: true });
        await openMap(page);
        await switchOn(page);
        const clear = async (...others: string[]) => {
            await page.waitForTimeout(500);
            const box = (await strip(page).boundingBox())!;
            expect(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height).toBe(true);
            for (const id of others) {
                const other = await page.getByTestId(id).boundingBox();
                if (!other) continue;
                const over =
                    box.x < other.x + other.width - 1 &&
                    other.x < box.x + box.width - 1 &&
                    box.y < other.y + other.height - 1 &&
                    other.y < box.y + box.height - 1;
                expect(over, `the strip lies on ${id}`).toBe(false);
            }
        };
        await clear('map-record', 'map-layers', 'map-weather', 'map-3d', 'map-radar-toggle');
        await shot(page, `${width}`);
        await page.getByTestId('map-weather').click();
        await expect(page.getByTestId('map-weather-box')).toBeVisible();
        if (width < 744) await expect(strip(page)).toHaveCount(0);
        else {
            await expect(strip(page)).toBeVisible();
            await strip(page).scrollIntoViewIfNeeded();
            await clear('map-weather-box', 'map-layers', 'map-3d');
        }
        await shot(page, `${width}-panel`);
        await page.keyboard.press('Escape');
        await page.getByTestId('map-find').click();
        await expect(page.getByTestId('map-finder')).toBeVisible();
        // On a phone the sheet has the map over it to itself, and the credits say whose the rain is.
        if (width < 744) await expect(strip(page)).toHaveCount(0);
        else await clear('map-finder', 'map-layers', 'map-3d');
        await shot(page, `${width}-finder`);
    });
}

test('letters and words set wide apart cut nothing of the strip, and large text moves it under the chip', async ({
    page,
    baseURL,
}) => {
    await page.setViewportSize({ width: 740, height: 360 });
    await radared(page, baseURL!, { weather: true });
    await openMap(page);
    await switchOn(page);
    const height = (await strip(page).boundingBox())!.height;
    // WCAG 1.4.12, "Text Spacing".
    const spaced = await page.addStyleTag({
        content:
            '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important }',
    });
    const cut = () =>
        strip(page).evaluate((strip) =>
            [...strip.querySelectorAll('*:not(.sr-only)')]
                .filter((part) => getComputedStyle(part).overflowX !== 'visible' && part.clientWidth > 0)
                .filter((part) => part.scrollWidth > part.clientWidth + 1 || part.scrollHeight > part.clientHeight + 1)
                .map((part) => part.className),
        );
    expect(await cut()).toEqual([]);
    await expect(strip(page).locator('.map-radar-time > span')).toBeVisible();
    await shot(page, 'spaced');
    await spaced.evaluate((style) => (style as HTMLStyleElement).remove());
    await expect.poll(async () => (await strip(page).boundingBox())!.height).toBe(height);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    const between = async () => {
        const chip = (await page.getByTestId('map-weather').boundingBox())!;
        return (await strip(page).boundingBox())!.y - chip.y - chip.height;
    };
    await expect.poll(between).toBeGreaterThanOrEqual(0);
    await expect.poll(between).toBeLessThan(40);
    await shot(page, 'large');
});

test.describe('through a walk', () => {
    test.use({ permissions: ['geolocation'], geolocation: { latitude: 61.6365, longitude: 8.3135, accuracy: 6 } });

    test('is one row over the walk’s own bar, upright and on its side', async ({ page, context, baseURL }) => {
        await steadyGeolocation(context);
        await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
        await radared(page, baseURL!);
        await openMap(page);
        await switchOn(page);
        await expect(page.getByTestId('map-radar-key')).toBeVisible();
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-finish')).toBeVisible();
        await expect(strip(page)).toHaveClass(/is-compact/);
        await expect(page.getByTestId('map-radar-key')).toBeHidden();
        for (const [width, height] of [
            [390, 844],
            [844, 390],
        ] as const) {
            await page.setViewportSize({ width, height });
            await page.waitForTimeout(600);
            await shot(page, `walk-${width}`);
            await expect(strip(page)).toBeInViewport({ ratio: 1 });
            for (const id of ['map-finish', 'map-pause', 'map-layers', 'map-3d']) {
                const [a, b] = await Promise.all([strip(page).boundingBox(), page.getByTestId(id).boundingBox()]);
                const over =
                    a!.x < b!.x + b!.width - 1 &&
                    b!.x < a!.x + a!.width - 1 &&
                    a!.y < b!.y + b!.height - 1 &&
                    b!.y < a!.y + a!.height - 1;
                expect(over, `${width}: the strip lies on ${id}`).toBe(false);
            }
        }
    });
});
